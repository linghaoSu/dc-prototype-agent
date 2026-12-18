/**
 * `RunCredentialSource` — THE seam that turns an agent id into the
 * credential-bearing env of a child process (F11c invariant C1).
 *
 * Three policies:
 *   - `local`    — single-user daemon, no hub login: today's behaviour verbatim
 *                  (app-config `agentCliEnv`), no hub HTTP, no per-user homes.
 *   - `strict`   — `OD_MULTI_USER=1`: a credential name is present in the run env
 *                  iff its value came from `POST /api/v1/me/secrets/reveal` with
 *                  THIS run's actor runtime key (C2). App-config / process env /
 *                  inherited credential values are stripped BEFORE merge and a post-condition
 *                  re-checks after. Hub trouble fails the run closed (C4).
 *   - `fallback` — single-user daemon whose owner is logged into a hub (F11d):
 *                  hub value overrides app-config per name; hub trouble degrades
 *                  to app-config, never fails the run.
 *
 * Reveal results live only in the resolution object handed back to the caller
 * (`startChatRun` closure → child env). Nothing here caches, logs, or emits a
 * value; the settings cache holds names + tails only (C3).
 *
 * No Express, no db. Imports app-config and the hub client only.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  CREDENTIAL_ENV_NAMES,
  type ByokChatProviderConfig,
  type CredentialOrigin,
  type CredentialSourceKind,
  type HubByokProfile,
  type HubUserSettingsDoc,
  type HubUserSettingsSnapshot,
  type ProviderRuntime,
  type ProviderRuntimeHandle,
  providerKindOf,
} from '@open-design/contracts';

import type { RunActor } from '../auth/principal.js';
import { isHubUnavailable, type HubHttpResult, type HubSecretsClient } from '../auth/hub-client.js';
import {
  agentCliEnvForAgent,
  agentCliEnvKeysForAgent,
  baseUrlEnvNamesForAgent,
  credentialEnvNamesForAgent,
  stripCredentialEnv,
  type AgentModelPrefs,
  type AppConfigPrefs,
} from '../app-config.js';
import { DAEMON_IDENTITY_ENV_KEYS } from '../collab/principal-native-hub-context.js';
import { redactSecrets } from '../redact.js';

import {
  isRotatingLogin,
  loginFileLockSubject,
  loginFileSpec,
  loginFileSpecsFor,
  materializeLoginFiles,
  type HomeAccess,
  type MaterializedLoginFile,
  type ReadBack,
  type RevealedLoginFile,
} from './login-files.js';
import { RunCredentialError } from './run-credentials-error.js';
import { envNameForRunner } from './credentials/agents.js';
import { ProviderRuntimeUnavailableError } from './credentials/provider-runtime.js';
import { isProviderError } from './providers/errors.js';
import { materializeProviderHandle } from './providers/runtime.js';
import type { CredentialRouter, RoutedCredential, RunRouteInput } from './credentials/router.js';
import type { CredentialSecretVault } from './credentials/secret-vault.js';
import { ensureUserRuntimeHomes, type UserRuntimeHomes } from './user-runtime-homes.js';

export { loginInvalidRecode, RunCredentialError } from './run-credentials-error.js';
export type { RunCredentialErrorCode } from './run-credentials-error.js';
export type { CredentialOrigin, CredentialSourceKind } from '@open-design/contracts';

export type RunCredentialPurpose = 'run' | 'routine' | 'media' | 'memory' | 'sync';
export type RunCredentialPolicy = 'strict' | 'fallback' | 'local';

export interface RunCredentialContext {
  runId?: string;
  purpose: RunCredentialPurpose;
  /** F11d SECRET_INVALID retry: names whose hub value the provider rejected; take the local value this time. */
  forceLocalNames?: readonly string[];
  /**
   * F13a: caller tag forwarded as hub `purpose.agentId` so audit rows distinguish
   * surfaces (`media:generate`, `research:tavily`, …). `resolve()` keeps passing
   * the agent id and ignores this field.
   */
  agentId?: string;
  /** F15: same-run retry counter, used to name the materialize tmp file. */
  attempt?: number;
  /** F15: how the daemon may touch this user's home (from the isolation kind). Default: daemon-owned, no swap. */
  homeAccess?: HomeAccess;
  /**
   * #89 admission for a rotating login (codex / claude oauth file): may this
   * run put the login `subject` (`loginFileLockSubject`) into the actor's
   * home? `false` → `CREDENTIAL_LOGIN_IN_USE` and nothing is materialized.
   * Absent → no cross-home check (single-user, connection tests).
   */
  claimLoginFile?: (subject: string) => boolean;
  /**
   * P1: where the run happens. Present → the credential route
   * (`explicit > project > workspace > system`) is consulted before the
   * actor's own keys (strict / fallback, run and routine purposes only).
   */
  route?: RunRouteInput;
}

/** P1: value-free description of the routed credential, safe on `run.*` and events. */
export interface RunCredentialRouteInfo {
  credentialId: string;
  kind: RoutedCredential['credential']['kind'];
  layer: RoutedCredential['layer'];
  scope: string | null;
  bindingId: string | null;
  ownerHubUserId: string;
}

/** F13a: per-provider non-secret hub settings (`settings.mediaProviders[id]`). */
export type HubMediaProviderSettings = Record<string, { baseUrl?: string; model?: string }>;

/** F13a: names-only settings snapshot for the media credential seam. Never a value. */
export type RunCredentialSettingsNames =
  | { kind: 'ok'; secretNames: ReadonlySet<string>; secretTails: Readonly<Record<string, string>>; mediaProviders: HubMediaProviderSettings; fromCache: boolean }
  | { kind: 'unavailable' | 'rejected' | 'none' };

export interface RunCredentialResolution {
  /** Drop-in for `configuredAgentEnv`; bypasses `validateAgentCliEnv`. */
  agentCliEnv: Record<string, string>;
  agentModels?: AppConfigPrefs['agentModels'];
  source: CredentialSourceKind;
  /** Names only. */
  origin: CredentialOrigin;
  hubNames: string[];
  localNames: string[];
  unavailable: string[];
  /** Names for which app-config held a value that a hub value overrode (fallback only). */
  localFallbackAvailable: ReadonlySet<string>;
  fallbackReason?: 'hub_unavailable' | 'hub_auth_rejected';
  /** null = hub not consulted. */
  hubReachable: boolean | null;
  homes?: Omit<UserRuntimeHomes, 'root'>;
  /** F15: value-free metadata of the login files materialized for this attempt (strict only). */
  loginFiles?: MaterializedLoginFile[];
  /** P1: the routed credential this attempt runs with; absent = the actor's own keys (or local). */
  route?: RunCredentialRouteInfo;
  /**
   * P1: provider runtime lease of a copilot / custom-provider route. The run
   * owner calls `release()` exactly once when the attempt ends. `verify()`
   * asks the provider runtime about the same routed credential (the
   * connection test uses it instead of spawning the agent).
   */
  provider?: { release(): Promise<void>; verify(): Promise<{ ok: boolean; models?: string[]; error?: string }> };
}

/** F15 L7: outcome of one write-back; never carries bytes. */
export type LoginFileWriteBackResult = { kind: 'ok' | 'conflict' | 'unavailable' | 'skipped' | 'invalid' };

export interface RunCredentialSource {
  readonly policy: RunCredentialPolicy;
  resolve(actor: RunActor | null, agentId: string, ctx: RunCredentialContext): Promise<RunCredentialResolution>;
  resolveByok(actor: RunActor | null, profileId: string, ctx: RunCredentialContext): Promise<ByokChatProviderConfig>;
  /**
   * F13a seam. Strict: throws `RunCredentialError` for no actor / hub trouble,
   * `null` for a name the hub does not hold. Fallback: never throws — hub
   * trouble or an absent name is `null`. Local: always `null`.
   */
  revealOne(actor: RunActor | null, name: string, ctx: RunCredentialContext): Promise<string | null>;
  /**
   * F13a: names-only settings snapshot (60 s cache). Never throws; never a
   * value. Local source and `actor === null` → `{kind:'none'}`.
   */
  settingsNamesFor(actor: RunActor | null): Promise<RunCredentialSettingsNames>;
  /** Drops the settings cache entry. */
  forgetUser(hubUserId: string): void;
  /**
   * F15 L6/L7: push a CLI-refreshed login file back to the hub with revision
   * CAS. Strict: real; fallback/local: `{kind:'skipped'}`. `file.value` is
   * consumed here and never retained.
   */
  writeBackLoginFile(actor: RunActor | null, file: ReadBack, ctx: { runId?: string; purpose?: RunCredentialPurpose }): Promise<LoginFileWriteBackResult>;
}

/** Names-only projection for events/logs. Asserted in tests to contain no value. */
export function credentialSourceEventFields(r: RunCredentialResolution): {
  source: CredentialSourceKind;
  hubNames: string[];
  localNames: string[];
  unavailable: string[];
  origin: CredentialOrigin;
  fallbackReason?: 'hub_unavailable' | 'hub_auth_rejected';
  hub_reachable: boolean | null;
  route?: RunCredentialRouteInfo;
} {
  return {
    source: r.source,
    hubNames: [...r.hubNames],
    localNames: [...r.localNames],
    unavailable: [...r.unavailable],
    origin: { ...r.origin },
    ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}),
    hub_reachable: r.hubReachable,
    ...(r.route ? { route: { ...r.route } } : {}),
  };
}

/** F15 rollout flag: `OD_LOGIN_FILES=on` enables hub login files in strict mode (default off). */
export function loginFilesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.OD_LOGIN_FILES ?? '').trim().toLowerCase() === 'on';
}

export const STRICT_HUB_TIMEOUT_MS = 5_000;
export const FALLBACK_HUB_TIMEOUT_MS = 2_000;
const SETTINGS_CACHE_MS_DEFAULT = 60_000;
const SETTINGS_CACHE_MAX = 256;
const HUB_WARN_THROTTLE_MS = 60_000;

// ---------------------------------------------------------------------------
// local (app-config) source
// ---------------------------------------------------------------------------

export interface LocalCredentialSource extends RunCredentialSource {
  readonly policy: 'local';
  /** Whether app-config holds a value for any of `names` under `agentId`. */
  hasAny(agentId: string, names: readonly string[]): Promise<boolean>;
}

function localResolution(appConfig: AppConfigPrefs, agentId: string): RunCredentialResolution {
  const agentCliEnv = agentCliEnvForAgent(appConfig.agentCliEnv, agentId);
  const localNames = Object.keys(agentCliEnv).filter((name) => CREDENTIAL_ENV_NAMES.has(name)).sort();
  const origin: CredentialOrigin = {};
  for (const name of localNames) origin[name] = 'local';
  return {
    agentCliEnv,
    ...(appConfig.agentModels ? { agentModels: appConfig.agentModels } : {}),
    source: localNames.length > 0 ? 'local' : 'none',
    origin,
    hubNames: [],
    localNames,
    unavailable: [],
    localFallbackAvailable: new Set(),
    hubReachable: null,
  };
}

export function createLocalCredentialSource(deps: {
  readAppConfig: (dataDir: string) => Promise<AppConfigPrefs>;
  dataDir: string;
}): LocalCredentialSource {
  const read = async (): Promise<AppConfigPrefs> => {
    try {
      return await deps.readAppConfig(deps.dataDir);
    } catch {
      return {};
    }
  };
  return {
    policy: 'local',
    async resolve(_actor, agentId) {
      return localResolution(await read(), agentId);
    },
    async resolveByok() {
      throw new RunCredentialError('BYOK_PROFILE_UNKNOWN', 'BYOK profiles require a hub account', []);
    },
    async revealOne() {
      return null;
    },
    async settingsNamesFor() {
      return { kind: 'none' };
    },
    forgetUser() {},
    async writeBackLoginFile() {
      return { kind: 'skipped' };
    },
    async hasAny(agentId, names) {
      const env = agentCliEnvForAgent((await read()).agentCliEnv, agentId);
      return names.some((name) => typeof env[name] === 'string' && env[name]!.length > 0);
    },
  };
}

// ---------------------------------------------------------------------------
// hub source (strict / fallback)
// ---------------------------------------------------------------------------

interface CachedSettings {
  doc: {
    revision: number | null;
    settings: HubUserSettingsDoc;
    secretNames: ReadonlySet<string>;
    secretTails: Record<string, string>;
    /** F13a: `settings.mediaProviders` reduced to `{baseUrl?, model?}` strings. */
    mediaProviders: HubMediaProviderSettings;
  };
  at: number;
}

export interface HubCredentialSourceDeps {
  policy: 'strict' | 'fallback';
  hub: HubSecretsClient;
  local: LocalCredentialSource;
  dataDir: string;
  daemonInstanceId: string;
  now?: () => number;
  settingsCacheMs?: number;
  timeoutMs?: number;
  warn?: (message: string) => void;
  /** F15 rollout flag; default reads `OD_LOGIN_FILES`. */
  loginFiles?: boolean;
  /** P1: credential route client; absent = no routing (pre-P1 behaviour). */
  router?: CredentialRouter;
  /** P1: the P2 provider runtime (read per call so P2 can install it late). */
  providerRuntime?: () => ProviderRuntime;
  /** P1: hand-off of provider secrets to the runtime by opaque ref. */
  vault?: CredentialSecretVault;
}

type SettingsOutcome =
  | { kind: 'ok'; doc: CachedSettings['doc']; fromCache: boolean }
  | { kind: 'unavailable' }
  | { kind: 'rejected' };

type RevealOutcome =
  | { kind: 'ok'; values: Record<string, string>; unavailable: string[] }
  | { kind: 'unavailable' }
  | { kind: 'rejected' };

type FileRevealOutcome =
  | { kind: 'ok'; files: RevealedLoginFile[] }
  | { kind: 'unavailable' }
  | { kind: 'rejected' }
  | { kind: 'disabled' };

const EMPTY_SETTINGS: HubUserSettingsDoc = { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] };

function parseSettingsBody(body: unknown): CachedSettings['doc'] {
  const snapshot = (body && typeof body === 'object' ? body : {}) as Partial<HubUserSettingsSnapshot>;
  const raw = snapshot.settings && typeof snapshot.settings === 'object' ? snapshot.settings as Record<string, unknown> : {};
  const settings: HubUserSettingsDoc = {
    schemaVersion: 1,
    agentEnv: isPlainRecord(raw.agentEnv) ? (raw.agentEnv as HubUserSettingsDoc['agentEnv']) : {},
    agentModels: isPlainRecord(raw.agentModels) ? (raw.agentModels as HubUserSettingsDoc['agentModels']) : {},
    byokProfiles: Array.isArray(raw.byokProfiles) ? (raw.byokProfiles as HubByokProfile[]) : [],
    ...(typeof raw.defaultByokProfileId === 'string' ? { defaultByokProfileId: raw.defaultByokProfileId } : {}),
    ...(typeof raw.defaultAgentId === 'string' ? { defaultAgentId: raw.defaultAgentId } : {}),
  };
  const secretNames = new Set<string>();
  const secretTails: Record<string, string> = {};
  if (Array.isArray(snapshot.secrets)) {
    for (const entry of snapshot.secrets) {
      if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
        const name = (entry as { name: string; tail?: unknown }).name;
        secretNames.add(name);
        secretTails[name] = typeof (entry as { tail?: unknown }).tail === 'string' ? (entry as { tail: string }).tail : '';
      }
    }
  }
  return { revision: Number.isSafeInteger(snapshot.revision) && Number(snapshot.revision) >= 0 ? Number(snapshot.revision) : null, settings, secretNames, secretTails, mediaProviders: parseMediaProviders(raw.mediaProviders) };
}

/**
 * F13a: keep only `{ [id]: { baseUrl?: string; model?: string } }` — every
 * other key (the hub already rejects credential-shaped ones) is dropped so the
 * cache doc stays names/URLs only.
 */
function parseMediaProviders(raw: unknown): HubMediaProviderSettings {
  const out: HubMediaProviderSettings = {};
  if (!isPlainRecord(raw)) return out;
  for (const [id, entry] of Object.entries(raw)) {
    if (!isPlainRecord(entry)) continue;
    const parsed: { baseUrl?: string; model?: string } = {};
    if (typeof entry.baseUrl === 'string' && entry.baseUrl.trim()) parsed.baseUrl = entry.baseUrl.trim();
    if (typeof entry.model === 'string' && entry.model.trim()) parsed.model = entry.model.trim();
    out[id] = parsed;
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAuthRejected(result: HubHttpResult): boolean {
  return result.status === 401 || result.status === 403;
}

/** F11c §2.2: agent-level any-of sets. */
function anyOfSatisfied(names: readonly string[], env: Record<string, string>): boolean {
  return names.some((name) => typeof env[name] === 'string' && env[name]!.length > 0);
}

function modelsFor(raw: Record<string, unknown> | undefined): AgentModelPrefs | undefined {
  if (!raw) return undefined;
  const out: AgentModelPrefs = {};
  for (const key of ['model', 'reasoning', 'serviceTier'] as const) {
    if (typeof raw[key] === 'string') out[key] = raw[key] as string;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Hub `ByokProfile.protocol` → daemon `ByokChatProtocol`; `null` for unmapped values. */
export function mapHubProtocol(protocol: string): ByokChatProviderConfig['protocol'] | null {
  if (protocol === 'anthropic') return 'anthropic';
  if (protocol === 'openai' || protocol === 'openai-responses') return 'openai';
  return null;
}

const PROVIDER_RUN_CODES: ReadonlySet<string> = new Set([
  'PROVIDER_AUTH_FAILED',
  'PROVIDER_UNREACHABLE',
  'PROVIDER_CREDENTIAL_UNUSABLE',
  'PROVIDER_MODEL_UNAVAILABLE',
  'PROVIDER_UNSUPPORTED',
]);

/**
 * Hand a provider file (or its directory) the runtime wrote to the
 * `HomeAccess.ownFile` hook, fd-based like the F15 login files. No isolation
 * kind provides the hook since the uid mode was retired.
 */
async function ownProviderFile(target: string, ownFile: NonNullable<HomeAccess['ownFile']>): Promise<void> {
  const handle = await fs.open(target, 'r');
  try {
    await ownFile(handle);
  } finally {
    await handle.close();
  }
}

export function createHubCredentialSource(deps: HubCredentialSourceDeps): RunCredentialSource {
  const { policy, hub, local, dataDir, daemonInstanceId } = deps;
  const now = deps.now ?? Date.now;
  const settingsCacheMs = deps.settingsCacheMs ?? SETTINGS_CACHE_MS_DEFAULT;
  const timeoutMs = deps.timeoutMs ?? (policy === 'strict' ? STRICT_HUB_TIMEOUT_MS : FALLBACK_HUB_TIMEOUT_MS);
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const loginFilesOn = deps.loginFiles ?? loginFilesEnabled();
  // Positive-only insertion-order LRU keyed by hubUserId; values are names + tails.
  const settingsCache = new Map<string, CachedSettings>();
  let lastHubWarnAt = 0;

  const throttledWarn = (message: string): void => {
    const at = now();
    if (at - lastHubWarnAt < HUB_WARN_THROTTLE_MS) return;
    lastHubWarnAt = at;
    warn(redactSecrets(message));
  };

  const cacheGet = (key: string): CachedSettings | null => {
    const entry = settingsCache.get(key);
    if (!entry) return null;
    if (now() - entry.at >= settingsCacheMs) {
      settingsCache.delete(key);
      return null;
    }
    settingsCache.delete(key);
    settingsCache.set(key, entry);
    return entry;
  };

  const cacheSet = (key: string, entry: CachedSettings): void => {
    settingsCache.delete(key);
    settingsCache.set(key, entry);
    while (settingsCache.size > SETTINGS_CACHE_MAX) {
      const oldest = settingsCache.keys().next().value;
      if (oldest === undefined) break;
      settingsCache.delete(oldest);
    }
  };

  async function settingsFor(actor: RunActor, fresh = false): Promise<SettingsOutcome> {
    const cached = fresh ? null : cacheGet(actor.hubUserId);
    if (cached) return { kind: 'ok', doc: cached.doc, fromCache: true };
    const result = await hub.settings(actor.runtimeKey, timeoutMs);
    if (isHubUnavailable(result)) return { kind: 'unavailable' };
    if (isAuthRejected(result)) return { kind: 'rejected' };
    if (result.status !== 200) return { kind: 'unavailable' };
    const doc = parseSettingsBody(result.body);
    cacheSet(actor.hubUserId, { doc, at: now() });
    return { kind: 'ok', doc, fromCache: false };
  }

  async function reveal(actor: RunActor, names: readonly string[], ctx: RunCredentialContext, agentId: string | undefined = ctx.agentId): Promise<RevealOutcome> {
    const result = await hub.reveal(
      actor.runtimeKey,
      {
        names: [...names],
        purpose: {
          kind: ctx.purpose,
          daemonInstanceId,
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          ...(agentId ? { agentId } : {}),
        },
      },
      timeoutMs,
    );
    if (isHubUnavailable(result)) return { kind: 'unavailable' };
    if (isAuthRejected(result)) return { kind: 'rejected' };
    if (result.status !== 200) return { kind: 'unavailable' };
    const body = (result.body && typeof result.body === 'object' ? result.body : {}) as { values?: unknown; unavailable?: unknown };
    const values: Record<string, string> = {};
    if (isPlainRecord(body.values)) {
      for (const [name, value] of Object.entries(body.values)) {
        if (typeof value === 'string' && value.length > 0) values[name] = value;
      }
    }
    const unavailable = Array.isArray(body.unavailable)
      ? body.unavailable.filter((name): name is string => typeof name === 'string')
      : [];
    return { kind: 'ok', values, unavailable };
  }

  /**
   * F15: one reveal of every hub login file for `agentId` (strict only, never
   * cached). Bytes live in the returned array until `materializeLoginFiles`
   * has written them; the caller drops the array right after.
   */
  async function revealLoginFiles(actor: RunActor, agentId: string, ctx: RunCredentialContext): Promise<FileRevealOutcome> {
    const specs = loginFileSpecsFor(agentId);
    if (specs.length === 0 || !hub.credentialFilesReveal) return { kind: 'ok', files: [] };
    const result = await hub.credentialFilesReveal(
      actor.runtimeKey,
      { agent: specs[0]!.agent, purpose: { kind: ctx.purpose, daemonInstanceId, ...(ctx.runId ? { runId: ctx.runId } : {}), agentId } },
      timeoutMs,
    );
    if (isHubUnavailable(result)) return { kind: 'unavailable' };
    if (isAuthRejected(result)) return { kind: 'rejected' };
    if (result.status === 409) return { kind: 'disabled' };
    if (result.status !== 200) return { kind: 'unavailable' };
    const body = (result.body && typeof result.body === 'object' ? result.body : {}) as { files?: unknown };
    const files: RevealedLoginFile[] = [];
    if (isPlainRecord(body.files)) {
      for (const [fileKey, entry] of Object.entries(body.files)) {
        const spec = loginFileSpec(specs[0]!.agent, fileKey);
        if (!spec || !isPlainRecord(entry) || typeof entry.value !== 'string' || typeof entry.fingerprint !== 'string' || typeof entry.revision !== 'number') continue;
        files.push({ spec, value: Buffer.from(entry.value, 'utf8'), fingerprint: entry.fingerprint, revision: entry.revision });
      }
    }
    return { kind: 'ok', files };
  }

  function strictFail(outcome: { kind: 'unavailable' | 'rejected' }, what: string): never {
    if (outcome.kind === 'rejected') {
      throw new RunCredentialError('RUNTIME_KEY_REJECTED', `hub rejected the run actor runtime key while reading ${what}`, []);
    }
    throw new RunCredentialError('HUB_UNAVAILABLE', `hub unavailable while reading ${what}`, []);
  }

  async function resolve(actor: RunActor | null, agentId: string, ctx: RunCredentialContext): Promise<RunCredentialResolution> {
    // 1. actor
    if (actor === null) {
      if (policy === 'strict') {
        throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'a run actor is required to resolve credentials on a multi-user daemon', []);
      }
      return local.resolve(null, agentId, ctx);
    }

    // 2. base from app-config, secrets and daemon/Hub identity stripped before merge
    const base = await local.resolve(null, agentId, ctx);
    const localRouting: Record<string, string> = {};
    if (policy === 'fallback') {
      for (const name of baseUrlEnvNamesForAgent(agentId)) {
        const value = base.agentCliEnv[name];
        if (typeof value === 'string' && value.trim()) localRouting[name] = value.trim();
      }
    }
    const nonSecretBase: Record<string, string> = stripCredentialEnv({ ...base.agentCliEnv });
    for (const key of DAEMON_IDENTITY_ENV_KEYS) delete nonSecretBase[key];
    const localSecrets: Record<string, string> = {};
    for (const [name, value] of Object.entries(base.agentCliEnv)) {
      if (CREDENTIAL_ENV_NAMES.has(name) && typeof value === 'string' && value.length > 0) localSecrets[name] = value;
    }

    // 3. settings
    let settingsDoc: CachedSettings['doc'] = { revision: null, settings: EMPTY_SETTINGS, secretNames: new Set(), secretTails: {}, mediaProviders: {} };
    let hubDown = false;
    let fallbackReason: RunCredentialResolution['fallbackReason'];
    const settings = await settingsFor(actor);
    if (settings.kind === 'ok') {
      settingsDoc = settings.doc;
    } else if (policy === 'strict') {
      strictFail(settings, 'user settings');
    } else {
      hubDown = true;
      fallbackReason = settings.kind === 'rejected' ? 'hub_auth_rejected' : 'hub_unavailable';
    }

    // 3b. P1 credential route — the ONE entry for scoped credentials. A routed
    // credential replaces the actor's own keys and login files entirely; a
    // refused route throws `BLOCKED_CREDENTIAL_SCOPE` (never falls through).
    let routed: RoutedCredential | null = null;
    if (deps.router && ctx.route && !hubDown && (ctx.purpose === 'run' || ctx.purpose === 'routine')) {
      const outcome = await deps.router.resolveForRun(actor, agentId, ctx.route, { ...(ctx.runId ? { runId: ctx.runId } : {}), purpose: ctx.purpose });
      if (outcome.kind === 'routed') routed = outcome;
    }

    // 4. reveal
    const required = credentialEnvNamesForAgent(agentId);
    const forceLocal = new Set(ctx.forceLocalNames ?? []);
    const wanted = routed ? [] : required.names
      .filter((name) => !forceLocal.has(name))
      .filter((name) => settingsDoc.secretNames.has(name));
    const secrets: Record<string, string> = {};
    const hubNames: string[] = [];
    const localNames: string[] = [];
    const unavailable: string[] = [];
    const origin: CredentialOrigin = {};
    const localFallbackAvailable = new Set<string>();

    let revealed: RevealOutcome = { kind: 'ok', values: {}, unavailable: [] };
    if (!hubDown && wanted.length > 0) {
      revealed = await reveal(actor, wanted, ctx, agentId);
      if (revealed.kind !== 'ok') {
        if (policy === 'strict') strictFail(revealed, 'secrets');
        hubDown = true;
        fallbackReason = revealed.kind === 'rejected' ? 'hub_auth_rejected' : 'hub_unavailable';
        revealed = { kind: 'ok', values: {}, unavailable: [] };
      }
    }
    const hubValues = revealed.kind === 'ok' ? revealed.values : {};
    const hubUnavailable = revealed.kind === 'ok' ? revealed.unavailable : [];

    // 7 (F15, flag on only: homes are created here so login files are on disk
    // before spawn; with the flag off they are created at step 7 below, AFTER
    // the satisfied-check, exactly as before F15 — a failing resolve creates no
    // `users/<id>` tree (M10)).
    let homes: RunCredentialResolution['homes'];
    let homesFull: UserRuntimeHomes | undefined;
    const ensureHomes = (): UserRuntimeHomes => {
      if (!homesFull) {
        homesFull = ensureUserRuntimeHomes(dataDir, actor.hubUserId);
        const { root: _root, ...rest } = homesFull;
        homes = rest;
      }
      return homesFull;
    };

    // F15: hub login files (strict + flag only). `fallback`/`local` make zero file calls (L3/L8).
    let materialized: MaterializedLoginFile[] = [];
    if (!routed && policy === 'strict' && loginFilesOn && (ctx.purpose === 'run' || ctx.purpose === 'routine')) {
      const filesOutcome = await revealLoginFiles(actor, agentId, ctx);
      if (filesOutcome.kind === 'disabled') {
        throw new RunCredentialError('LOGIN_DISABLED', `the hub has disabled the ${agentId} login for this account`, [agentId]);
      }
      if (filesOutcome.kind !== 'ok') strictFail(filesOutcome, 'login files');
      claimRotatingLogin(filesOutcome.files, actor.hubUserId, agentId, ctx);
      materialized = await materializeLoginFiles(ensureHomes(), filesOutcome.files, {
        hubUserId: actor.hubUserId,
        runId: ctx.runId ?? 'no-run',
        attempt: ctx.attempt ?? 1,
        access: ctx.homeAccess ?? { readableOwners: [process.getuid?.() ?? 0] },
      });
      // Bytes are on disk; nothing below may see them.
      filesOutcome.files.length = 0;
    }

    // P1: the routed credential's own material. Native keys and logins reuse the
    // F11/F15 injection; copilot / custom go through the P2 provider runtime.
    let providerLease: { handle: ProviderRuntimeHandle | null; secretRef: string | null; credential: { id: string; kind: ReturnType<typeof providerKindOf> } } | null = null;
    const providerEnv: Record<string, string> = {};
    if (routed) {
      const { credential, secret } = routed;
      if (credential.kind === 'native-api-key') {
        const envName = secret.type === 'value' ? envNameForRunner(agentId, secret.envName ?? credential.envName) : null;
        if (!envName || secret.type !== 'value') {
          throw new RunCredentialError('BLOCKED_CREDENTIAL_SCOPE', `the routed credential cannot drive ${agentId}`, ['runner_mismatch']);
        }
        secrets[envName] = secret.value;
        hubNames.push(envName);
        origin[envName] = 'hub';
      } else if (credential.kind === 'native-login-json') {
        if (policy !== 'strict') {
          throw new RunCredentialError('BLOCKED_CREDENTIAL_SCOPE', 'a routed login credential needs a multi-user daemon', ['runner_mismatch']);
        }
        const credentialRef = { credentialId: credential.id, route: { projectId: ctx.route!.projectId, workspaceId: ctx.route!.workspaceId, runner: agentId }, ownerHubUserId: credential.ownerHubUserId };
        const revealedFiles: RevealedLoginFile[] = [];
        if (secret.type === 'value') {
          const spec = loginFileSpecsFor(agentId).find((candidate) => candidate.method === 'oauth_file');
          if (spec) revealedFiles.push({ spec, value: Buffer.from(secret.value, 'utf8'), fingerprint: secret.fingerprint, revision: secret.revision, credentialRef });
        } else {
          for (const [fileKey, entry] of Object.entries(secret.files)) {
            const spec = loginFileSpec(agentId, fileKey);
            if (spec) revealedFiles.push({ spec, value: Buffer.from(entry.value, 'utf8'), fingerprint: entry.fingerprint, revision: entry.revision, credentialRef });
          }
        }
        if (!revealedFiles.some((file) => file.spec.method === 'oauth_file')) {
          throw new RunCredentialError('BLOCKED_CREDENTIAL_SCOPE', `the routed login credential has no ${agentId} login file`, ['runner_mismatch']);
        }
        claimRotatingLogin(revealedFiles, actor.hubUserId, agentId, ctx);
        materialized = await materializeLoginFiles(ensureHomes(), revealedFiles, {
          hubUserId: actor.hubUserId,
          runId: ctx.runId ?? 'no-run',
          attempt: ctx.attempt ?? 1,
          access: ctx.homeAccess ?? { readableOwners: [process.getuid?.() ?? 0] },
        });
        revealedFiles.length = 0;
        if (!materialized.some((m) => m.spec.method === 'oauth_file' && m.present)) {
          throw new RunCredentialError('LOGIN_FILE_INVALID', `the routed ${agentId} login is not usable; its owner must refresh it`, [agentId]);
        }
      } else {
        if (agentId !== 'codex' && agentId !== 'claude') {
          throw new RunCredentialError('BLOCKED_CREDENTIAL_SCOPE', `${credential.kind} credentials drive codex and claude only`, ['runner_mismatch']);
        }
        if (secret.type !== 'value') throw new RunCredentialError('BLOCKED_CREDENTIAL_SCOPE', 'the routed provider credential is unreadable', ['credential_missing']);
        const runtime = deps.providerRuntime?.();
        if (!runtime) throw new RunCredentialError('PROVIDER_RUNTIME_UNAVAILABLE', 'no provider runtime is installed on this daemon', [credential.kind]);
        const secretRef = deps.vault ? deps.vault.put({ credentialId: credential.id, kind: credential.kind, settings: credential.settings, value: secret.value }) : null;
        if (!secretRef) throw new RunCredentialError('PROVIDER_RUNTIME_UNAVAILABLE', 'no provider secret vault is configured', [credential.kind]);
        providerLease = { handle: null, secretRef, credential: { id: credential.id, kind: providerKindOf(credential.kind) } };
        let materializedEnv: Record<string, string>;
        try {
          providerLease.handle = await runtime.prepare({
            runId: ctx.runId ?? 'no-run',
            agent: agentId,
            credential: { id: credential.id, kind: providerKindOf(credential.kind), secretRef },
            ...(routed.modelMapping ? { modelMapping: routed.modelMapping } : {}),
          });
          // Provider files (Codex `config.toml`) land under the actor's own agent
          // home, which every isolation kind already mounts and maps (F13c); the
          // placeholder in `env` becomes that host path and `mapEnv` translates it.
          const agentHomes = ensureHomes();
          const ownFile = ctx.homeAccess?.ownFile;
          materializedEnv = await materializeProviderHandle(providerLease.handle, {
            agentHome: agentId === 'codex' ? agentHomes.CODEX_HOME : agentHomes.CLAUDE_CONFIG_DIR,
            ...(ownFile ? { ownFile: (target: string) => ownProviderFile(target, ownFile) } : {}),
          });
        } catch (error) {
          await providerLease.handle?.release().catch(() => {});
          deps.vault?.drop(secretRef);
          providerLease = null;
          if (error instanceof ProviderRuntimeUnavailableError) {
            throw new RunCredentialError('PROVIDER_RUNTIME_UNAVAILABLE', error.message, [credential.kind]);
          }
          if (isProviderError(error) && PROVIDER_RUN_CODES.has(error.code)) {
            throw new RunCredentialError(error.code as RunCredentialError['code'], error.message, [credential.kind], { retryable: error.retryable });
          }
          throw error;
        }
        for (const [name, value] of Object.entries(materializedEnv)) {
          if (typeof value !== 'string') continue;
          if (CREDENTIAL_ENV_NAMES.has(name)) {
            secrets[name] = value;
            hubNames.push(name);
            origin[name] = 'hub';
          } else {
            providerEnv[name] = value;
          }
        }
      }
      // The routed secret is in `secrets` / on disk / in the vault; drop the parsed copy.
      routed.secret = { type: 'value', value: '', envName: null, fingerprint: '', revision: 0 };
    }
    const verifyProvider = async (): Promise<{ ok: boolean; models?: string[]; error?: string }> => {
      const lease = providerLease;
      const runtime = deps.providerRuntime?.();
      if (!lease?.secretRef || !runtime) return { ok: false, error: 'the provider lease was already released' };
      return runtime.verify({ id: lease.credential.id, kind: lease.credential.kind, secretRef: lease.secretRef });
    };
    const releaseProvider = async (): Promise<void> => {
      const lease = providerLease;
      providerLease = null;
      if (!lease) return;
      try {
        await lease.handle?.release();
      } finally {
        if (lease.secretRef) deps.vault?.drop(lease.secretRef);
      }
    };

    try {
      if (routed) {
        // The route is the authority: no personal any-of check applies.
      } else if (policy === 'strict') {
        for (const name of required.names) {
          const value = hubValues[name];
          if (typeof value === 'string' && value.length > 0) {
            secrets[name] = value;
            hubNames.push(name);
            origin[name] = 'hub';
          } else if (hubUnavailable.includes(name)) {
            unavailable.push(name);
          }
        }
        const revealable = required.names;
        const loginSatisfies = materialized.some((m) => m.spec.method === 'oauth_file' && m.present);
        if (revealable.length > 0 && !anyOfSatisfied(revealable, secrets) && !loginSatisfies) {
          if (materialized.some((m) => m.spec.method === 'oauth_file')) {
            throw new RunCredentialError('LOGIN_FILE_INVALID', `the ${agentId} login file on the hub is not usable; re-push it from a signed-in machine`, [agentId]);
          }
          if (loginFilesOn && loginFileSpecsFor(agentId).length > 0) {
            throw new RunCredentialError('LOGIN_MISSING', `no hub secret and no login file for ${agentId}`, [agentId]);
          }
          const primary = required.primary ?? revealable[0]!;
          throw new RunCredentialError(
            'SECRET_MISSING',
            `no hub secret is set for ${primary} (needed by ${agentId})`,
            [primary],
          );
        }
      } else {
        for (const name of required.names) {
          const hubValue = hubValues[name];
          const localValue = localSecrets[name];
          if (!forceLocal.has(name) && typeof hubValue === 'string' && hubValue.length > 0) {
            secrets[name] = hubValue;
            hubNames.push(name);
            origin[name] = 'hub';
            if (typeof localValue === 'string' && localValue.length > 0) localFallbackAvailable.add(name);
          } else if (typeof localValue === 'string' && localValue.length > 0) {
            secrets[name] = localValue;
            localNames.push(name);
            origin[name] = 'local';
          } else if (hubUnavailable.includes(name) || wanted.includes(name)) {
            unavailable.push(name);
          }
        }
      }

      // 5. merge: non-secret base + per-user routing endpoints + secrets.
      // Strict mode never inherits daemon app-config endpoints; fallback preserves
      // the legitimate single-user local source when the user's Hub is absent.
      const agentEnvFromHub = settingsDoc.settings.agentEnv?.[agentId] ?? {};
      const baseUrls: Record<string, string> = { ...localRouting };
      for (const name of baseUrlEnvNamesForAgent(agentId)) {
        const value = agentEnvFromHub[name];
        if (typeof value === 'string' && value.trim()) baseUrls[name] = value.trim();
      }
      const env: Record<string, string> = { ...nonSecretBase, ...baseUrls, ...stripCredentialEnv(providerEnv), ...secrets };

      // 6. per-user homes (strict only)
      if (policy === 'strict') {
        ensureHomes();
        env.CLAUDE_CONFIG_DIR = homes!.CLAUDE_CONFIG_DIR;
        env.CODEX_HOME = homes!.CODEX_HOME;
        env.HOME = homes!.HOME;
        if (loginFilesOn || (routed && materialized.length > 0)) {
          // F15: pin XDG under HOME so Cursor reads the materialized `~/.config/cursor/auth.json`, not an inherited desktop `XDG_*`.
          // Flag off keeps the strict env byte-identical to before F15 (§9).
          env.XDG_DATA_HOME = `${homes!.HOME}/.local/share`;
          env.XDG_CONFIG_HOME = `${homes!.HOME}/.config`;
          if (agentId === 'antigravity') {
            env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
            env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
          }
        }
      }
      // P1: provider env (e.g. the per-credential Codex `CODEX_HOME`) wins over the
      // per-user home defaults; credential names already came through `secrets`.
      Object.assign(env, stripCredentialEnv(providerEnv));

      // 8. models
      let agentModels: AppConfigPrefs['agentModels'];
      if (policy === 'strict') {
        const fromHub: Record<string, AgentModelPrefs> = {};
        for (const [id, prefs] of Object.entries(settingsDoc.settings.agentModels ?? {})) {
          const parsed = modelsFor(isPlainRecord(prefs) ? prefs : undefined);
          if (parsed) fromHub[id] = parsed;
        }
        agentModels = fromHub;
      } else {
        const merged: Record<string, AgentModelPrefs> = { ...(base.agentModels ?? {}) };
        const hubAgentPrefs = settingsDoc.settings.agentModels?.[agentId];
        const hubPrefs = modelsFor(isPlainRecord(hubAgentPrefs) ? hubAgentPrefs : undefined);
        if (hubPrefs) merged[agentId] = hubPrefs;
        agentModels = merged;
      }

      // 9. source
      const source: CredentialSourceKind = policy === 'strict'
        ? 'hub'
        : hubNames.length > 0 && localNames.length > 0
          ? 'hub+local'
          : hubNames.length > 0
            ? 'hub'
            : localNames.length > 0
              ? 'local'
              : 'none';

      // 10. post-condition C2
      if (policy === 'strict') {
        for (const name of CREDENTIAL_ENV_NAMES) {
          if (env[name] === undefined) continue;
          if (hubNames.includes(name)) continue;
          throw new Error('run-credentials invariant C2 violated');
        }
      }

      if (hubDown) {
        throttledWarn(`[credentials] hub unreachable (${fallbackReason}); using local app-config (names: ${localNames.join(', ') || '-'})`);
      }

      const routeInfo: RunCredentialRouteInfo | undefined = routed
        ? { credentialId: routed.credential.id, kind: routed.credential.kind, layer: routed.layer, scope: routed.scope, bindingId: routed.bindingId, ownerHubUserId: routed.credential.ownerHubUserId }
        : undefined;
      return {
        agentCliEnv: env,
        agentModels,
        source,
        origin,
        hubNames: hubNames.sort(),
        localNames: localNames.sort(),
        unavailable: unavailable.sort(),
        localFallbackAvailable,
        ...(fallbackReason ? { fallbackReason } : {}),
        hubReachable: !hubDown,
        ...(homes ? { homes } : {}),
        ...(materialized.length > 0 ? { loginFiles: materialized } : {}),
        ...(routeInfo ? { route: routeInfo } : {}),
        ...(providerLease ? { provider: { release: releaseProvider, verify: verifyProvider } } : {}),
      };
    } catch (error) {
      await releaseProvider().catch(() => {});
      throw error;
    }
  }

  /**
   * #89: one live home per rotating login. A codex / claude refresh token is
   * single-use; the same login live in two homes (a shared binding's borrower
   * and its owner, or two borrowers) lets one refresh replay a token the other
   * already rotated, and the provider then revokes the whole token family.
   */
  function claimRotatingLogin(files: readonly RevealedLoginFile[], hubUserId: string, agentId: string, ctx: RunCredentialContext): void {
    if (!ctx.claimLoginFile) return;
    for (const file of files) {
      if (!isRotatingLogin(file.spec)) continue;
      if (!ctx.claimLoginFile(loginFileLockSubject(hubUserId, file.credentialRef))) {
        const shared = file.credentialRef?.ownerHubUserId && file.credentialRef.ownerHubUserId !== hubUserId;
        throw new RunCredentialError(
          'CREDENTIAL_LOGIN_IN_USE',
          shared
            ? `the shared ${agentId} login is in use by another member's run; one run at a time can use a shared login — retry when it finishes`
            : `your ${agentId} login is in use by another member's run through a shared binding; retry when it finishes`,
          [agentId],
        );
      }
    }
  }

  /** F15 L6: CAS write-back of one refreshed login file. Only `changed` read-backs are uploaded. */
  async function writeBackLoginFile(actor: RunActor | null, file: ReadBack, ctx: { runId?: string; purpose?: RunCredentialPurpose }): Promise<LoginFileWriteBackResult> {
    if (policy !== 'strict' || actor === null) return { kind: 'skipped' };
    // P1 routed logins write back through the route whatever the F15 flag says; personal files need the flag.
    if (!file.credentialRef && (!loginFilesOn || !hub.credentialFileWriteBack)) return { kind: 'skipped' };
    if (file.outcome !== 'changed' || !file.value) return { kind: file.outcome === 'invalid' ? 'invalid' : 'skipped' };
    const value = file.value.toString('utf8');
    delete file.value;
    if (file.credentialRef) {
      // P1: a routed login goes back through the route; the hub re-resolves it before writing.
      if (!hub.credentials) return { kind: 'skipped' };
      const routed = await hub.credentials.loginWriteBack(
        actor.runtimeKey,
        file.credentialRef.credentialId,
        { route: file.credentialRef.route, fileKey: file.spec.fileKey, value, expectedRevision: file.revision, purpose: { kind: ctx.purpose ?? 'run', daemonInstanceId, ...(ctx.runId ? { runId: ctx.runId } : {}), agentId: file.spec.agent } },
        timeoutMs,
      );
      if (routed.status === 200) return { kind: 'ok' };
      if (routed.status === 409) return { kind: 'conflict' };
      if (routed.status === 400 || routed.status === 403) return { kind: 'invalid' };
      return { kind: 'unavailable' };
    }
    if (!hub.credentialFileWriteBack) return { kind: 'skipped' };
    const result = await hub.credentialFileWriteBack(
      actor.runtimeKey,
      file.spec.agent,
      file.spec.fileKey,
      { value, expectedRevision: file.revision, purpose: { kind: ctx.purpose ?? 'run', daemonInstanceId, ...(ctx.runId ? { runId: ctx.runId } : {}), agentId: file.spec.agent } },
      timeoutMs,
    );
    if (result.status === 200) return { kind: 'ok' };
    if (result.status === 409) return { kind: 'conflict' };
    if (result.status === 400) return { kind: 'invalid' };
    return { kind: 'unavailable' };
  }

  async function resolveByok(actor: RunActor | null, profileId: string, ctx: RunCredentialContext): Promise<ByokChatProviderConfig> {
    if (actor === null) {
      throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'a run actor is required to resolve a BYOK profile', []);
    }
    const settings = await settingsFor(actor, false);
    if (settings.kind !== 'ok') strictFail(settings, 'user settings');
    const profile = settings.doc.settings.byokProfiles.find((candidate: HubByokProfile) => candidate && candidate.id === profileId);
    if (!profile) {
      throw new RunCredentialError('BYOK_PROFILE_UNKNOWN', `BYOK profile ${profileId} is not defined in the hub account settings`, [profileId]);
    }
    const protocol = mapHubProtocol(profile.protocol);
    if (!protocol) {
      throw new RunCredentialError('BYOK_PROFILE_UNKNOWN', `BYOK profile ${profileId} uses an unsupported protocol`, [profileId]);
    }
    const secretName = `BYOK_API_KEY:${profileId}`;
    let apiKey = '';
    if (settings.doc.secretNames.has(secretName)) {
      const revealed = await reveal(actor, [secretName], ctx);
      if (revealed.kind !== 'ok') strictFail(revealed, 'BYOK secret');
      apiKey = revealed.values[secretName] ?? '';
    }
    if (!apiKey && profile.requiresApiKey !== false) {
      throw new RunCredentialError('SECRET_MISSING', `no hub secret is set for ${secretName}`, [secretName]);
    }
    return {
      protocol,
      apiKey,
      baseUrl: profile.baseUrl,
      ...(profile.apiVersion ? { apiVersion: profile.apiVersion } : {}),
      requiresApiKey: profile.requiresApiKey !== false,
      model: profile.model,
    };
  }

  /**
   * F13a: one named secret. Strict throws (`RUN_ACTOR_REQUIRED`, `HUB_UNAVAILABLE`,
   * `RUNTIME_KEY_REJECTED`) and answers `null` for a name the hub does not hold;
   * fallback never throws — hub trouble is one throttled warn and `null`, so the
   * caller takes its local value (F11d rule). The reveal is never cached.
   */
  async function revealOne(actor: RunActor | null, name: string, ctx: RunCredentialContext): Promise<string | null> {
    if (actor === null) {
      if (policy === 'strict') {
        throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'a run actor is required to reveal a secret', [name]);
      }
      return null;
    }
    const settings = await settingsFor(actor);
    if (settings.kind !== 'ok') {
      if (policy === 'strict') strictFail(settings, 'user settings');
      throttledWarn(`[credentials] hub unreachable (${settings.kind}) for ${name}; using local value`);
      return null;
    }
    if (!settings.doc.secretNames.has(name)) return null;
    const revealed = await reveal(actor, [name], ctx);
    if (revealed.kind !== 'ok') {
      if (policy === 'strict') strictFail(revealed, name);
      throttledWarn(`[credentials] hub unreachable (${revealed.kind}) for ${name}; using local value`);
      return null;
    }
    const value = revealed.values[name];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  async function settingsNamesFor(actor: RunActor | null): Promise<RunCredentialSettingsNames> {
    if (actor === null) return { kind: 'none' };
    const settings = await settingsFor(actor);
    if (settings.kind !== 'ok') return { kind: settings.kind };
    return {
      kind: 'ok',
      secretNames: settings.doc.secretNames,
      secretTails: settings.doc.secretTails,
      mediaProviders: settings.doc.mediaProviders,
      fromCache: settings.fromCache,
    };
  }

  return {
    policy,
    resolve,
    resolveByok,
    revealOne,
    settingsNamesFor,
    forgetUser(hubUserId) {
      settingsCache.delete(hubUserId);
    },
    writeBackLoginFile,
  };
}
