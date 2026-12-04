/**
 * Startup self-checks for `OD_MULTI_USER=1` (F10c §6).
 *
 * `evaluateMultiUserPreflight` is pure over its inputs (env + injected
 * healthz probe + allowed origins) so every code can be unit-tested alone.
 * `prepareMultiUserAuth` runs config checks first and the network check last,
 * logs warnings, and throws ONE aggregated Error listing every failure so an
 * operator fixes the whole environment in one round-trip.
 *
 * Nothing here logs a key, cookie, bearer, code, verifier, state, or email.
 */
import { CREDENTIAL_ENV_NAMES, parseNativeHubCapabilities, SUPPORTED_ISOLATION_KINDS } from '@open-design/contracts';
import type { AuthIsolationSummary } from '@open-design/contracts';


import { isTruthyEnvFlag } from '../api-token-auth.js';
import { isLoopbackHostname } from '../http/local-daemon-request.js';
import { configuredAllowedOrigins, isPrivateIpv4 } from '../origin-validation.js';
import { createHubClient, type FetchLike, type HubClient, type HubHttpResult } from './hub-client.js';
import { createSessionCipher, parseSessionEncKey, SESSION_ENC_KEY_HELP, type SessionCipher } from './session-cipher.js';

export type MultiUserPreflightCode =
  | 'SESSION_ENC_KEY_MISSING'
  | 'SESSION_ENC_KEY_INVALID'
  | 'HUB_URL_MISSING'
  | 'HUB_URL_INVALID'
  | 'PUBLIC_ORIGIN_MISSING'
  | 'PUBLIC_ORIGIN_INVALID'
  | 'PUBLIC_ORIGIN_INSECURE'
  | 'PUBLIC_ORIGIN_NOT_ALLOWED'
  | 'PROCESS_ENV_HAS_CREDENTIALS'
  | 'ISOLATION_SHARED_PROCESS'
  | 'ISOLATION_MODE_UNSUPPORTED'
  | 'API_AUTH_DISABLED_CONFLICT'
  | 'API_TOKEN_TOO_SHORT'
  | 'WORKSPACE_CONTEXT_SOURCE_INVALID'
  | 'HUB_UNREACHABLE'
  | 'HUB_PROTOCOL_INCOMPATIBLE';

export interface MultiUserPreflightFailure {
  code: MultiUserPreflightCode;
  message: string;
}

export interface MultiUserPreflightConfig {
  hubUrl: string;
  publicOrigin: string;
  cipher: SessionCipher;
  isolation: AuthIsolationSummary;
  cacheMs: number;
  graceMs: number;
}

export type MultiUserPreflightResult =
  | { ok: true; config: MultiUserPreflightConfig; warnings: string[] }
  | { ok: false; failures: MultiUserPreflightFailure[]; warnings: string[] };

export const HUB_HEALTHZ_ATTEMPTS = 5;
export const HUB_HEALTHZ_BACKOFF_MS = 2_000;

/** Origin-only URL check: parses, `origin === input` (no path/query/hash/creds). */
function parseOriginOnly(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.origin !== raw) return null;
  return url;
}

function parsePositiveMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

/**
 * Hosts a plain-http `OD_HUB_URL` may name under
 * `OD_MULTI_USER_ALLOW_INSECURE_HUB_URL=1` — the daemon-side mirror of the
 * hub's `HUB_ALLOW_INSECURE_DAEMON_REDIRECTS` (private IPv4 literals) widened
 * by one shape the daemon needs and the hub does not: a dotless single-label
 * name, which is how a compose service (`od-hub`) is addressed on a shared
 * bridge and which no public DNS resolver answers. Public IPs and dotted DNS
 * names stay https-only even with the flag set, so the opt-in cannot be
 * repurposed to talk to a hub across the internet in clear.
 */
export function isIntranetHubHostname(hostname: string): boolean {
  if (isPrivateIpv4(hostname)) return true;
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(hostname);
}

export interface EvaluateMultiUserPreflightOptions {
  /** Resolved healthz probe result (already retried by the caller). `null` skips the network check. */
  hubHealthz: HubHttpResult | null;
  /** Human-readable reason to include when `hubHealthz` is not 2xx. */
  hubHealthzReason?: string;
  allowedOrigins: readonly string[];
  credentialEnvNames?: ReadonlySet<string>;
}

export function evaluateMultiUserPreflight(
  env: NodeJS.ProcessEnv,
  options: EvaluateMultiUserPreflightOptions,
): MultiUserPreflightResult {
  const failures: MultiUserPreflightFailure[] = [];
  const warnings: string[] = [];
  const credentialEnvNames = options.credentialEnvNames ?? CREDENTIAL_ENV_NAMES;

  // --- session cipher -------------------------------------------------------
  let cipher: SessionCipher | null = null;
  const rawKey = env.OD_SESSION_ENC_KEY;
  if (rawKey === undefined || rawKey.trim() === '') {
    failures.push({
      code: 'SESSION_ENC_KEY_MISSING',
      message: 'OD_SESSION_ENC_KEY is missing; generate with `openssl rand -hex 32`',
    });
  } else {
    try {
      cipher = createSessionCipher(parseSessionEncKey(rawKey));
    } catch {
      failures.push({ code: 'SESSION_ENC_KEY_INVALID', message: SESSION_ENC_KEY_HELP });
    }
  }

  // --- hub url ---------------------------------------------------------------
  let hubUrl: string | null = null;
  const rawHub = (env.OD_HUB_URL ?? '').trim();
  if (!rawHub) {
    failures.push({ code: 'HUB_URL_MISSING', message: 'OD_HUB_URL is missing' });
  } else {
    const parsed = parseOriginOnly(rawHub);
    if (!parsed) {
      failures.push({
        code: 'HUB_URL_INVALID',
        message: `OD_HUB_URL must be an https origin with no path (got ${rawHub})`,
      });
    } else if (parsed.protocol === 'https:' || isLoopbackHostname(parsed.hostname)) {
      hubUrl = parsed.origin;
    } else if (env.OD_MULTI_USER_ALLOW_INSECURE_HUB_URL === '1' && isIntranetHubHostname(parsed.hostname)) {
      hubUrl = parsed.origin;
      warnings.push(
        `[multi-user] OD_MULTI_USER_ALLOW_INSECURE_HUB_URL=1: hub ${parsed.origin} is plain http on an intranet host; `
        + 'session lookups, login codes and hub tokens travel unencrypted on that network. Intranet trials only; put TLS in front for production',
      );
    } else {
      failures.push({
        code: 'HUB_URL_INVALID',
        message:
          `OD_HUB_URL must be an https origin with no path (got ${rawHub}). `
          + 'For a plain-http hub on a private IPv4 address or a compose service name, set OD_MULTI_USER_ALLOW_INSECURE_HUB_URL=1',
      });
    }
  }

  // --- public origin ---------------------------------------------------------
  let publicOrigin: string | null = null;
  const rawPublic = (env.OD_PUBLIC_ORIGIN ?? '').trim();
  if (!rawPublic) {
    failures.push({ code: 'PUBLIC_ORIGIN_MISSING', message: 'OD_PUBLIC_ORIGIN is missing' });
  } else {
    const parsed = parseOriginOnly(rawPublic);
    if (!parsed) {
      failures.push({
        code: 'PUBLIC_ORIGIN_INVALID',
        message: `OD_PUBLIC_ORIGIN must be an origin with no path (got ${rawPublic})`,
      });
    } else {
      publicOrigin = parsed.origin;
      if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
        const message =
          'OD_PUBLIC_ORIGIN uses http on a non-loopback host; session cookies would travel in clear. '
          + 'Set OD_MULTI_USER_ALLOW_INSECURE_ORIGIN=1 to override';
        if (env.OD_MULTI_USER_ALLOW_INSECURE_ORIGIN === '1') warnings.push(`[multi-user] ${message}`);
        else failures.push({ code: 'PUBLIC_ORIGIN_INSECURE', message });
      }
      if (!options.allowedOrigins.includes(parsed.origin)) {
        failures.push({
          code: 'PUBLIC_ORIGIN_NOT_ALLOWED',
          message:
            `OD_PUBLIC_ORIGIN ${parsed.origin} is not in OD_ALLOWED_ORIGINS; isLocalSameOrigin and the `
            + 'browser-origin guard would reject the web UI. Add it to OD_ALLOWED_ORIGINS',
        });
      }
    }
  }

  // --- workspace-context source ---------------------------------------------
  // Multi-user has one workspace authority. Reject retired aliases instead of
  // silently accepting a configuration the daemon will not honor.
  const contextSource = (env.OD_WORKSPACE_CONTEXT_SOURCE ?? '').trim();
  if (contextSource && contextSource !== 'hub') {
    failures.push({
      code: 'WORKSPACE_CONTEXT_SOURCE_INVALID',
      message: `OD_WORKSPACE_CONTEXT_SOURCE must be hub in multi-user mode (got ${contextSource})`,
    });
  }

  // --- shared provider credentials in process env ----------------------------
  const presentCredentialNames = [...credentialEnvNames, 'OD_HUB_CONTROL_KEY']
    .filter((name, index, all) => all.indexOf(name) === index)
    .filter((name) => typeof env[name] === 'string' && env[name]!.trim().length > 0)
    .sort();
  if (presentCredentialNames.length > 0) {
    const message =
      `process env contains provider credentials (${presentCredentialNames.join(', ')}); `
      + 'multi-user daemons must not hold shared keys. Unset them or set OD_MULTI_USER_ALLOW_PROCESS_KEYS=1';
    if (env.OD_MULTI_USER_ALLOW_PROCESS_KEYS === '1') warnings.push(`[multi-user] ${message}`);
    else failures.push({ code: 'PROCESS_ENV_HAS_CREDENTIALS', message });
  }

  // --- execution isolation ---------------------------------------------------
  const isolationRaw = (env.OD_EXECUTION_ISOLATION ?? '').trim();
  let isolation: AuthIsolationSummary;
  if (isolationRaw === 'kubernetes') {
    isolation = { kind: isolationRaw, sharedProcessAcknowledged: false };
  } else if (isolationRaw && isolationRaw !== 'process') {
    // A stale value (notably the retired `uid` mode) must never fall back to
    // shared process silently, even with the shared-process acknowledgement.
    isolation = { kind: 'process', sharedProcessAcknowledged: false };
    failures.push({
      code: 'ISOLATION_MODE_UNSUPPORTED',
      message:
        `OD_EXECUTION_ISOLATION=${isolationRaw} is not supported`
        + (isolationRaw === 'uid' ? ' (the uid mode was removed)' : '')
        + `. Supported modes: ${SUPPORTED_ISOLATION_KINDS.join(', ')}`,
    });
  } else if (env.OD_MULTI_USER_ALLOW_SHARED_PROCESS === '1' && (!isolationRaw || isolationRaw === 'process')) {
    isolation = { kind: 'process', sharedProcessAcknowledged: true };
    warnings.push('[multi-user] execution isolation: shared process (UNSAFE for untrusted co-tenants)');
  } else {
    isolation = { kind: 'process', sharedProcessAcknowledged: false };
    failures.push({
      code: 'ISOLATION_SHARED_PROCESS',
      message:
        `OD_EXECUTION_ISOLATION must be kubernetes (got ${isolationRaw || 'unset'}). `
        + 'Set OD_MULTI_USER_ALLOW_SHARED_PROCESS=1 to acknowledge shared-process mode',
    });
  }

  // --- api auth knobs --------------------------------------------------------
  if (isTruthyEnvFlag(env.OD_DISABLE_API_AUTH)) {
    failures.push({
      code: 'API_AUTH_DISABLED_CONFLICT',
      message: 'OD_DISABLE_API_AUTH cannot be combined with OD_MULTI_USER=1',
    });
  }
  const apiToken = (env.OD_API_TOKEN ?? '').trim();
  if (apiToken.length > 0 && apiToken.length < 32) {
    failures.push({
      code: 'API_TOKEN_TOO_SHORT',
      message:
        'OD_API_TOKEN must be at least 32 characters when OD_MULTI_USER=1 (it is a network-reachable service principal)',
    });
  }

  // --- hub reachability (network, last) --------------------------------------
  if (hubUrl && options.hubHealthz !== null) {
    const result = options.hubHealthz;
    const healthy = result.status >= 200 && result.status < 300;
    if (!healthy) {
      const reason = options.hubHealthzReason
        ?? ('error' in result ? result.error : `HTTP ${result.status}`);
      failures.push({
        code: 'HUB_UNREACHABLE',
        message:
          `hub ${hubUrl}/healthz unreachable after ${HUB_HEALTHZ_ATTEMPTS} attempts: ${reason}. `
          + `Also ensure the hub's HUB_ALLOWED_DAEMON_REDIRECTS includes ${publicOrigin ?? 'OD_PUBLIC_ORIGIN'}`,
      });
    }
  }

  if (failures.length > 0 || !cipher || !hubUrl || !publicOrigin) {
    return { ok: false, failures, warnings };
  }
  return {
    ok: true,
    warnings,
    config: {
      hubUrl,
      publicOrigin,
      cipher,
      isolation,
      cacheMs: parsePositiveMs(env.OD_PRINCIPAL_CACHE_MS, 60_000),
      graceMs: parsePositiveMs(env.OD_HUB_GRACE_MS, 60_000),
    },
  };
}

export function formatPreflightError(failures: readonly MultiUserPreflightFailure[]): string {
  return `[od] OD_MULTI_USER=1 preflight failed:\n${failures.map((f) => ` - ${f.code}: ${f.message}`).join('\n')}`;
}

export interface PreparedMultiUserAuth extends MultiUserPreflightConfig {
  hub: HubClient;
}

/**
 * Probe `${hubUrl}/healthz` up to `attempts` times with a fixed backoff. Returns
 * the last result; the caller decides what a non-2xx means.
 */
export async function probeHubHealthz(
  hub: Pick<HubClient, 'healthz'>,
  options: { attempts?: number | undefined; backoffMs?: number | undefined; sleep?: (ms: number) => Promise<void> } = {},
): Promise<HubHttpResult> {
  const attempts = options.attempts ?? HUB_HEALTHZ_ATTEMPTS;
  const backoffMs = options.backoffMs ?? HUB_HEALTHZ_BACKOFF_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let last: HubHttpResult = { status: 0, error: 'network' };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    last = await hub.healthz();
    if (last.status >= 200 && last.status < 300) return last;
    if (attempt < attempts) await sleep(backoffMs);
  }
  return last;
}

export async function prepareMultiUserAuth(input: {
  env: NodeJS.ProcessEnv;
  allowedOrigins?: readonly string[];
  fetch?: FetchLike;
  log?: { info: (message: string) => void; warn: (message: string) => void };
  healthzAttempts?: number;
  healthzBackoffMs?: number;
}): Promise<PreparedMultiUserAuth> {
  const log = input.log ?? { info: (m: string) => console.info(m), warn: (m: string) => console.warn(m) };
  const allowedOrigins = input.allowedOrigins ?? configuredAllowedOrigins(input.env);

  const ambient = {
  };
  // Config checks first: if they fail we never touch the network.
  const configOnly = evaluateMultiUserPreflight(input.env, { hubHealthz: null, allowedOrigins, ...ambient });
  if (!configOnly.ok) {
    for (const warning of configOnly.warnings) log.warn(warning);
    throw new Error(formatPreflightError(configOnly.failures));
  }

  const hub = createHubClient(configOnly.config.hubUrl, input.fetch ?? fetch);
  const healthz = await probeHubHealthz(hub, {
    attempts: input.healthzAttempts,
    backoffMs: input.healthzBackoffMs,
  });
  const full = evaluateMultiUserPreflight(input.env, { hubHealthz: healthz, allowedOrigins, ...ambient });
  for (const warning of full.warnings) log.warn(warning);
  if (!full.ok) throw new Error(formatPreflightError(full.failures));

  // A reachable server is insufficient: a cloud/old endpoint cannot become
  // the self-host authority through a successful /healthz response.
  const discovery = await hub.capabilities!();
  const capabilities = 'body' in discovery && discovery.status === 200
    ? parseNativeHubCapabilities(discovery.body) : null;
  const required = ['gitlab-authority-v1', 'user-settings-cas-v1', 'user-secrets-v1', 'resources-cas-v1', 'collaboration-v1', 'review-events-v1'];
  if (!capabilities || !required.every((name) => capabilities.capabilities.includes(name))) {
    throw new Error(formatPreflightError([{ code: 'HUB_PROTOCOL_INCOMPATIBLE', message: `hub ${full.config.hubUrl} does not advertise the native Design Loom control-plane protocol and required capabilities` }]));
  }

  log.info(
    `[auth] mode=multi-user hub=${full.config.hubUrl} publicOrigin=${full.config.publicOrigin} `
    + `isolation=${full.config.isolation.kind} cipherKeyId=${full.config.cipher.keyId}`,
  );
  return { ...full.config, hub };
}
