// ---------------------------------------------------------------------------
// Per-user hub settings (F11a/F11b) as the daemon reads them (F11c).
//
// The hub is a zero-dependency tool and cannot import this package, so the
// wire shape is mirrored here and parity is asserted over the wire in e2e
// (`hub-secret-catalog-parity.test.ts`). Nothing in this file carries a
// secret VALUE: `secrets[]` is names + 4-char tails, and a reveal result is
// consumed inside the daemon's `run-credentials` closure only.
// ---------------------------------------------------------------------------

/**
 * Id grammar for `BYOK_API_KEY:<id>` / `MEDIA_API_KEY:<id>` secret names and
 * `byokProfiles[].id`. Must equal the hub's `SECRET_ID_PATTERN.source`.
 */
export const BYOK_PROFILE_ID_PATTERN = /^[a-z0-9-]{1,32}$/;

/**
 * F14b L4 — fixed secret names the hub REVEALS but never STORES and which must
 * never join `CREDENTIAL_ENV_NAMES` (that set feeds agent env through
 * `run-credentials.ts`, `app-config.ts` and `od config set-credential`). The
 * hub's `catalog.fixed` equals `CREDENTIAL_ENV_NAMES ∪ HUB_ONLY_REVEAL_NAMES`
 * (asserted in `hub-secret-catalog-parity.test.ts`). `pnpm guard`'s
 * "gitlab token never in agent env" check keeps the literal out of every
 * daemon module that touches the agent-env seam.
 */
export const HUB_ONLY_REVEAL_NAMES: readonly string[] = ['GITLAB_ACCESS_TOKEN'];

export type HubByokProfileProtocol = 'anthropic' | 'openai' | 'openai-responses';

export interface HubByokProfile {
  id: string;
  label: string;
  protocol: HubByokProfileProtocol;
  baseUrl: string;
  model: string;
  apiVersion?: string;
  requiresApiKey: boolean;
}

/** Non-secret per-user settings document (hub `GET /api/v1/me/settings` → `settings`). */
export interface HubUserSettingsDoc {
  schemaVersion: 1;
  /** `agentEnv[agentId][ENV_NAME]` — non-secret keys only (base URLs, link URLs). */
  agentEnv: Record<string, Record<string, string>>;
  agentModels: Record<string, Record<string, unknown>>;
  defaultAgentId?: string;
  byokProfiles: HubByokProfile[];
  defaultByokProfileId?: string;
  mediaProviders?: Record<string, Record<string, unknown>>;
}

export interface HubSecretMeta {
  name: string;
  /** Last 4 chars of an 8+ char value, else ''. Never the value. */
  tail: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface HubSettingsCatalog {
  fixed: string[];
  prefixes: string[];
  idPattern: string;
}

// ---------------------------------------------------------------------------
// F15 — user-owned agent login files. Metadata only on every surface below;
// bytes travel only hub → daemon `run-credentials` (reveal) and daemon → hub
// (write-back), never through this package's types.
// ---------------------------------------------------------------------------

export type HubCredentialFileAgent = 'codex' | 'claude' | 'cursor-agent' | 'antigravity';
export type HubCredentialFileMethod = 'oauth_file' | 'config';

/** Mirrors hub `credential-file-names.ts` CREDENTIAL_FILE_TABLE (L4 fixed allowlist). */
export const HUB_CREDENTIAL_FILE_TABLE: ReadonlyArray<{ agent: HubCredentialFileAgent; fileKey: string; method: HubCredentialFileMethod }> = [
  { agent: 'codex', fileKey: 'auth.json', method: 'oauth_file' },
  { agent: 'claude', fileKey: '.credentials.json', method: 'oauth_file' },
  // Cursor CLI ≥ 2026.11 on Linux keeps its login in `$XDG_CONFIG_HOME/cursor/auth.json`.
  { agent: 'cursor-agent', fileKey: 'auth.json', method: 'oauth_file' },
  // Antigravity CLI (`agy`) with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 writes `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`.
  { agent: 'antigravity', fileKey: 'antigravity-oauth-token', method: 'oauth_file' },
];

/** Plaintext cap, UTF-8 bytes; mirrors hub `CREDENTIAL_FILE_MAX_BYTES`. */
export const LOGIN_FILE_MAX_BYTES = 65536;

export function lookupHubCredentialFile(agent: string, fileKey: string): { agent: HubCredentialFileAgent; fileKey: string; method: HubCredentialFileMethod } | null {
  return HUB_CREDENTIAL_FILE_TABLE.find((r) => r.agent === agent && r.fileKey === fileKey) ?? null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/**
 * Shape-only “present” predicate (F15 G10). Hub PUT does not require this.
 * Unknown pairs are false. Shared by daemon materialize and the F15b sheet warn.
 */
export function loginFilePresent(agent: string, fileKey: string, json: unknown): boolean {
  if (agent === 'codex' && fileKey === 'auth.json') {
    return isRecord(json) && ((isRecord(json.tokens) && isNonEmptyString(json.tokens.access_token)) || isNonEmptyString(json.OPENAI_API_KEY));
  }
  if (agent === 'claude' && fileKey === '.credentials.json') {
    return isRecord(json) && isRecord(json.claudeAiOauth) && isNonEmptyString(json.claudeAiOauth.accessToken);
  }
  if (agent === 'cursor-agent' && fileKey === 'auth.json') {
    return isRecord(json) && (isNonEmptyString(json.accessToken) || isNonEmptyString(json.apiKey));
  }
  if (agent === 'antigravity' && fileKey === 'antigravity-oauth-token') {
    return isRecord(json) && (
      isNonEmptyString(json.access_token)
      || isNonEmptyString(json.refresh_token)
      || (isRecord(json.token) && (isNonEmptyString(json.token.access_token) || isNonEmptyString(json.token.refresh_token)))
    );
  }
  return false;
}

/** == hub `toCredentialFileMetaWire`. Never a value; never the full fingerprint. */
export interface HubCredentialFileMeta {
  agent: HubCredentialFileAgent;
  fileKey: string;
  method: HubCredentialFileMethod;
  bytes: number;
  /** Last 4 hex chars of the plaintext sha256. */
  fingerprintTail: string;
  revision: number;
  updatedAt: string;
  updatedBy: 'control' | 'run';
  disabledReason: 'owner_blocked' | 'owner_deleted' | 'unavailable' | null;
}

/** `GET /api/v1/me/settings` body. */
export interface HubUserSettingsSnapshot {
  settings: HubUserSettingsDoc | Record<string, unknown>;
  revision: number;
  updatedAt: string | null;
  secrets: HubSecretMeta[];
  catalog: HubSettingsCatalog;
  /** F15; absent on a hub older than migration 0012. */
  credentialFiles?: HubCredentialFileMeta[];
}

export type HubRevealPurposeKind = 'run' | 'sync' | 'routine' | 'media' | 'memory';

/** `POST /api/v1/me/secrets/reveal` request body. */
export interface HubRevealBody {
  names: string[];
  purpose: {
    kind: HubRevealPurposeKind;
    daemonInstanceId: string;
    runId?: string;
    agentId?: string;
  };
}

/** `POST /api/v1/me/secrets/reveal` 200 body. `values` is consumed and dropped by the daemon. */
export interface HubRevealResult {
  values: Record<string, string>;
  unavailable: string[];
  reasons: Record<string, 'not_set' | 'unavailable'>;
}

// ---------------------------------------------------------------------------
// F12a — daemon `/api/user/*` passthrough (HTTP + `od settings|secret|keys`).
// The hub stays authoritative for secret-name grammar and the settings
// schema; the daemon pre-checks only the value grammar below (I3).
// ---------------------------------------------------------------------------

export const USER_SETTINGS_PATH = '/api/user/settings';
export const USER_SECRETS_PATH = '/api/user/secrets'; // + `/:name`
export const USER_KEYS_PATH = '/api/user/keys'; // + `/:id`
/** F15 daemon passthrough: PUT/DELETE + `/:agent/:fileKey` with the user's own odc_ key. */
export const USER_CREDENTIAL_FILES_PATH = '/api/user/credential-files';

/** PUT /api/user/credential-files/:agent/:fileKey — `value` is the JSON text of the local file. */
export interface UserCredentialFilePutRequest { value: string; method?: HubCredentialFileMethod }
export type UserCredentialFilePutResponse = HubCredentialFileMeta & { created: boolean };

/** Mirrors hub `secret-names.ts` MAX_SECRET_VALUE. Value grammar only — name grammar stays hub-side. */
export const USER_SECRET_VALUE_MAX = 4096;
// eslint-disable-next-line no-control-regex
export const USER_SECRET_VALUE_CONTROL_CHARS = /[\x00-\x1f\x7f]/;
export function isUserSecretValue(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= USER_SECRET_VALUE_MAX && !USER_SECRET_VALUE_CONTROL_CHARS.test(v);
}

/** GET /api/user/settings — hub GET /me/settings forwarded verbatim (names + tails only). */
export type UserSettingsGetResponse = HubUserSettingsSnapshot;
/** PUT /api/user/settings — forwarded verbatim to hub PUT /me/settings (revision CAS). */
export interface UserSettingsPutRequest { settings: HubUserSettingsDoc; revision: number }
export interface UserSettingsPutResponse { revision: number; updatedAt: string }

/** GET /api/user/secrets — explicit pick of the snapshot; never a value. */
export interface UserSecretsListResponse { secrets: HubSecretMeta[]; catalog: HubSettingsCatalog }
export interface UserSecretPutRequest { value: string }
export interface UserSecretPutResponse { name: string; tail: string; createdAt: string; updatedAt: string; created: boolean }

/** == hub `toKeyWire`. */
export interface UserKeySummary {
  id: string;
  kind: 'control' | 'runtime';
  deviceLabel: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  expiresAt: string | null;
  current: boolean;
}
export interface UserKeysListResponse { keys: UserKeySummary[] }
/** DELETE /api/user/keys/:id — 200 with a body so clients can say "that was this device". */
export interface UserKeyRevokeResponse { ok: true; id: string; current: boolean }

/** `details` on every mapped hub error. */
export interface HubErrorDetails {
  hubError?: string;
  hubStatus: number;
  retryable?: boolean;
  path?: string;
  revision?: number;
  /** Hub `429 rate_limited` (F15 G6 budgets): seconds until the window admits another request. */
  retryAfterSec?: number;
}

// ---------------------------------------------------------------------------
// Interactive agent login: the daemon runs the agent's own login command in a
// throwaway Pod that mounts only the requester's runtime home, streams
// the terminal to the browser/CLI, and on success stores the resulting login
// file on the hub exactly like `PUT /api/user/credential-files` would.
// ---------------------------------------------------------------------------

/** `POST|GET|DELETE /api/user/agent-logins/:agent`, `GET …/stream` (SSE), `POST …/input`. */
export const USER_AGENT_LOGINS_PATH = '/api/user/agent-logins';
/** Agents with an interactive login (a login Pod running the agent's own sign-in). */
export const AGENT_LOGIN_AGENTS = ['codex', 'claude', 'cursor-agent', 'antigravity'] as const;
export type AgentLoginAgent = (typeof AGENT_LOGIN_AGENTS)[number];
export function isAgentLoginAgent(value: unknown): value is AgentLoginAgent {
  return typeof value === 'string' && (AGENT_LOGIN_AGENTS as readonly string[]).includes(value);
}

export type AgentLoginStatus = 'running' | 'saving' | 'succeeded' | 'failed' | 'cancelled' | 'expired';

export interface AgentLoginView {
  agent: AgentLoginAgent;
  status: AgentLoginStatus;
  startedAt: string;
  expiresAt: string;
  /** Present once the session ended unsuccessfully: a value-free reason. */
  failure?: { code: 'login_not_completed' | 'login_file_invalid' | 'hub_rejected' | 'subject_failed'; message: string };
  /** Present on `succeeded`: the stored file's metadata (never a value). */
  file?: UserCredentialFilePutResponse;
}

/** POST /api/user/agent-logins/:agent — optional size of the client terminal (the TUI's pty follows it). */
export interface AgentLoginStartRequest { cols?: number; rows?: number }

/** POST …/input — raw keystrokes for the login terminal. */
export interface AgentLoginInputRequest { data: string }

/** SSE union of `GET /api/user/agent-logins/:agent/stream`; `Last-Event-ID` replays `data`. */
export type AgentLoginSseEvent =
  | { event: 'data'; data: { data: string } }
  | { event: 'status'; data: AgentLoginView };

