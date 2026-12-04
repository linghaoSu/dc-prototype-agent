import type { OdNextRolloutMode } from './strategy-rollout.js';

export interface AgentModelPrefs {
  model?: string;
  reasoning?: string;
  serviceTier?: string;
}

export type AgentCliEnvPrefs = Record<string, Record<string, string>>;
export type AgentCliEnvIntentPrefs = Record<string, { apiKeyOverride?: boolean }>;

export interface TelemetryPrefs {
  metrics?: boolean;
  content?: boolean;
  artifactManifest?: boolean;
}

export interface AutomationWorkspaceScope {
  workspaceId: string;
  workspaceMemberId: string;
}

export interface ProjectLocationPrefs {
  id: string;
  name: string;
  path: string;
}

export interface AppConfigPrefs {
  onboardingCompleted?: boolean;
  agentId?: string | null;
  agentModels?: Record<string, AgentModelPrefs>;
  agentCliEnv?: AgentCliEnvPrefs;
  agentCliEnvIntent?: AgentCliEnvIntentPrefs;
  skillId?: string | null;
  designSystemId?: string | null;
  disabledSkills?: string[];
  disabledDesignSystems?: string[];
  installationId?: string | null;
  telemetry?: TelemetryPrefs;
  /**
   * Unix-millis timestamp of when the user resolved the first-run privacy
   * consent surface (Share or Decline). Set on first decision and on
   * subsequent toggles in Settings → Privacy. Independent of
   * installationId so that "Delete my data" can rotate the id without
   * re-popping the consent banner.
   */
  privacyDecisionAt?: number | null;
  allowSilentUpdates?: boolean;
  customInstructions?: string | null;
  /** External project library roots. The daemon adds its built-in .od/projects location at read time. */
  projectLocations?: ProjectLocationPrefs[];
  /** Project location id used for new projects when the create request does not choose one explicitly. */
  defaultProjectLocationId?: string | null;
  /**
   * Which mode this installation runs the OD Next design strategy in.
   *
   * OD Next is the default route: an installation that never chose runs the
   * strategy, so absent (and `null`) mean `active`. Setting this to `'off'` is
   * the whole opt-out step — the next run takes the ordinary route without
   * restarting the daemon, because the run route reads this field per request
   * rather than latching it at boot.
   *
   * A packaged install has no other control: the packaged child environment
   * allowlist carries no `OD_NEXT_*` key, so this field is what the Labs
   * switch writes and the only thing standing between an opted-out user and
   * the default.
   *
   * `OD_NEXT_STRATEGY_ROLLOUT` still outranks this when it is set, so an
   * operator, a packaged smoke run, or a test can pin a mode for one process
   * without overwriting what the user saved.
   */
  odNextStrategyMode?: OdNextRolloutMode | null;
  /**
   * Most-recently-used local working directories the user granted the agent
   * read access to (via the Home composer's working-directory picker). These
   * become a new project's `metadata.linkedDirs` — the agent perceives them
   * through `--add-dir`; they are NOT imported into Design Files. Stored
   * most-recent-first and capped by the daemon.
   */
  recentLinkedDirs?: string[];
}

// ---------------------------------------------------------------------------
// Credential masking (F10a)
//
// A credential stored under `agentCliEnv[agent][name]` never leaves the daemon
// over HTTP in plaintext. The daemon substitutes `od:masked:<tail>`, and a
// client that sends that placeholder back is asking the daemon to keep what it
// already holds. Everything a client, the daemon, and `od` need to agree on
// for that round-trip lives here; the daemon's `doWrite` is the single place
// placeholders are turned back into stored values.
// ---------------------------------------------------------------------------

/**
 * Env names whose stored values are credentials. This is the MASKING set: the
 * daemon never returns these in plaintext over HTTP. It is deliberately wider
 * than the daemon's private AGENT_CLI_AUTH_ENV_KEYS (intent inference), which
 * stays in apps/daemon/src/app-config.ts. Drift between the two is guarded by
 * apps/daemon/tests/app-config.test.ts.
 */
export const CREDENTIAL_ENV_NAMES: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CODEX_API_KEY',
  'CURSOR_API_KEY',
  'OPENAI_API_KEY',
]);

export function isCredentialEnvName(name: string): boolean {
  return CREDENTIAL_ENV_NAMES.has(name);
}

/**
 * Placeholder the daemon substitutes for a stored credential in every HTTP
 * response. Sending a placeholder back in PUT means "keep what you have".
 * A genuine credential equal to `od:masked:xxxx` is unsupported (accepted risk).
 */
export const MASKED_CREDENTIAL_PREFIX = 'od:masked:';
const MASKED_CREDENTIAL_RE = /^od:masked:[^\s]{0,4}$/;

/** tail = last 4 chars when value.length > 8, else '' (same rule as media/config.ts readMaskedConfig). */
export function maskedCredentialPlaceholder(value: string): string {
  return `${MASKED_CREDENTIAL_PREFIX}${value.length > 8 ? value.slice(-4) : ''}`;
}

/**
 * Strict parse. Anything that is not exactly `od:masked:` plus at most four
 * non-space characters is a plaintext value — so `od:masked:k9Qzsk-new`
 * (a user typing after a stale placeholder) becomes a NEW key, never a keep.
 */
export function parseMaskedCredentialPlaceholder(value: unknown): { tail: string } | null {
  if (typeof value !== 'string' || !MASKED_CREDENTIAL_RE.test(value)) return null;
  return { tail: value.slice(MASKED_CREDENTIAL_PREFIX.length) };
}

/**
 * Where a masked credential is resolved from. `app-config` is what the daemon
 * emits today; `hub` / `local-fallback` / `process-env` are reserved for the
 * F12b web badge (derived client-side until the daemon emits them).
 */
export type CredentialSource = 'app-config' | 'hub' | 'local-fallback' | 'process-env';
export type AgentCliCredentialSourcePrefs = Record<string, Record<string, CredentialSource>>;

/** Read-only view of AppConfigPrefs as returned over HTTP. Never a legal PUT shape. */
export type AppConfigReadPrefs = AppConfigPrefs & {
  /** Present only for agent/key pairs that were masked. Ignored (not in ALLOWED_KEYS) if echoed in PUT. */
  credentialSource?: AgentCliCredentialSourcePrefs;
};

const UNSAFE_AGENT_IDS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Pure. Returns the SAME `agentCliEnv` reference and no `credentialSource`
 * when nothing was masked. Skips prototype-polluting agent ids and agent
 * entries that are not plain objects (those are the daemon validator's job).
 */
export function maskAgentCliEnv(env: AgentCliEnvPrefs | undefined): {
  agentCliEnv: AgentCliEnvPrefs | undefined;
  credentialSource: AgentCliCredentialSourcePrefs | undefined;
} {
  if (!isPlainRecord(env)) return { agentCliEnv: env, credentialSource: undefined };
  let masked: AgentCliEnvPrefs | null = null;
  let credentialSource: AgentCliCredentialSourcePrefs | null = null;
  for (const agentId of Object.keys(env)) {
    if (UNSAFE_AGENT_IDS.has(agentId)) continue;
    const agentEnv = env[agentId];
    if (!isPlainRecord(agentEnv)) continue;
    for (const name of Object.keys(agentEnv)) {
      const value = agentEnv[name];
      if (!isCredentialEnvName(name) || typeof value !== 'string') continue;
      masked ??= {};
      credentialSource ??= {};
      masked[agentId] ??= { ...agentEnv };
      credentialSource[agentId] ??= {};
      masked[agentId][name] = maskedCredentialPlaceholder(value);
      credentialSource[agentId][name] = 'app-config';
    }
  }
  if (!masked || !credentialSource) return { agentCliEnv: env, credentialSource: undefined };
  const agentCliEnv: AgentCliEnvPrefs = {};
  for (const agentId of Object.keys(env)) {
    if (UNSAFE_AGENT_IDS.has(agentId)) continue;
    const agentEnv = masked[agentId] ?? env[agentId];
    if (agentEnv !== undefined) agentCliEnv[agentId] = agentEnv;
  }
  return { agentCliEnv, credentialSource };
}

/**
 * Pure. For each incoming[agent][name] with isCredentialEnvName(name) and a
 * value that parses as a placeholder: substitute stored[agent][name] if present,
 * else delete the key (drop the agent object if empty). Returns the SAME
 * reference when nothing changed. Skips __proto__/constructor. Non-object input
 * is returned untouched for validateAgentCliEnv to reject.
 */
export function restoreMaskedCredentials(
  incoming: unknown,
  stored: AgentCliEnvPrefs | undefined,
): unknown {
  if (!isPlainRecord(incoming)) return incoming;
  const storedMap = isPlainRecord(stored) ? stored : undefined;
  let restored: Record<string, unknown> | null = null;
  for (const agentId of Object.keys(incoming)) {
    if (UNSAFE_AGENT_IDS.has(agentId)) continue;
    const agentEnv = incoming[agentId];
    if (!isPlainRecord(agentEnv)) continue;
    let nextAgentEnv: Record<string, unknown> | null = null;
    for (const name of Object.keys(agentEnv)) {
      if (!isCredentialEnvName(name) || !parseMaskedCredentialPlaceholder(agentEnv[name])) continue;
      nextAgentEnv ??= { ...agentEnv };
      const storedAgentEnv = storedMap?.[agentId];
      const storedValue =
        isPlainRecord(storedAgentEnv) && typeof storedAgentEnv[name] === 'string'
          ? storedAgentEnv[name]
          : undefined;
      if (storedValue !== undefined) nextAgentEnv[name] = storedValue;
      else delete nextAgentEnv[name];
    }
    if (!nextAgentEnv) continue;
    restored ??= { ...incoming };
    if (Object.keys(nextAgentEnv).length > 0) restored[agentId] = nextAgentEnv;
    else delete restored[agentId];
  }
  return restored ?? incoming;
}

export interface AppConfigResponse {
  /** Credential values in config.agentCliEnv are placeholders (see MASKED_CREDENTIAL_PREFIX). */
  config: AppConfigReadPrefs;
}

/** `credentialSource` is NOT a legal key here; the daemon ignores it if echoed. */
export type UpdateAppConfigRequest = Partial<AppConfigPrefs>;

/** Response body for `GET /api/recent-dirs` — recent working directories
 *  pruned to those that still exist on disk, most-recent-first. */
export interface RecentLinkedDirsResponse {
  dirs: string[];
}
