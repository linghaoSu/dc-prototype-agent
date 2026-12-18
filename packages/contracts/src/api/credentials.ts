/**
 * Credential scopes (P1): credential entities, scope bindings, run routing and
 * audit. Shared by the daemon routes (`/api/credentials*`,
 * `/api/credential-bindings`, `/api/credential-route`), `od credential …` and
 * the web settings UI. Model and rules: `specs/current/credential-scopes.md`.
 *
 * No DTO here ever carries a secret value. A secret enters once through
 * `CreateCredentialRequest.secret` (or `RotateCredentialSecretRequest.secret`)
 * and is never read back: responses carry metadata, a 4-char tail and the
 * verification summary only.
 */
import type { ProviderKind } from './providers.js';

export const CREDENTIALS_PATH = '/api/credentials'; // + `/:id`, `/:id/verify`, `/:id/audit`
export const CREDENTIAL_BINDINGS_PATH = '/api/credential-bindings'; // + `/:id`
export const CREDENTIAL_ROUTE_PATH = '/api/credential-route';
/** Hub owner sweep on demand (`OD_ADMIN_USERS`); the hub also runs it daily (`HUB_CREDENTIAL_OWNER_SWEEP_MS`). */
export const CREDENTIAL_OWNER_SWEEP_PATH = '/api/admin/credentials/owner-sweep';

/**
 * One owner-sweep pass: every credential owner's GitLab standing was asked;
 * the credentials of a blocked owner (`owner_blocked`) or a removed one
 * (`owner_deleted`) are disabled. Undecidable owners are skipped, never
 * disabled.
 */
export interface CredentialOwnerSweepResponse {
  ownersQueried: number;
  disabledBlocked: number;
  disabledDeleted: number;
  skippedOwners: number;
  disabledCredentialIds: string[];
  durationMs: number;
}

export const CREDENTIAL_KINDS = ['native-api-key', 'native-login-json', 'copilot', 'custom-provider'] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export function isCredentialKind(value: unknown): value is CredentialKind {
  return typeof value === 'string' && (CREDENTIAL_KINDS as readonly string[]).includes(value);
}

/** Runners a binding can name (the shipped agents). Copilot / custom-provider credentials drive codex and claude only. */
export const CREDENTIAL_RUNNERS = ['codex', 'claude', 'cursor-agent', 'antigravity'] as const;
export type CredentialRunner = (typeof CREDENTIAL_RUNNERS)[number];
export const PROVIDER_CREDENTIAL_RUNNERS: readonly CredentialRunner[] = ['codex', 'claude'];

export function isCredentialRunner(value: unknown): value is CredentialRunner {
  return typeof value === 'string' && (CREDENTIAL_RUNNERS as readonly string[]).includes(value);
}

export type CredentialStatus = 'active' | 'disabled';

/**
 * Where the row lives. `stored` rows are first-class credentials; the two
 * `legacy-*` origins are a read-only migration view of the owner's existing
 * hub secrets (F11) and login files (F15): bindable, never editable here.
 */
export type CredentialRowOrigin = 'stored' | 'legacy-secret' | 'legacy-login-file';

export interface CredentialVerification {
  lastVerifiedAt: string | null;
  ok: boolean | null;
  /** Short, value-free summary of the last failure. */
  error: string | null;
  models?: string[];
}

export interface CredentialSummary {
  id: string;
  ownerHubUserId: string;
  name: string;
  kind: CredentialKind;
  /** Runners a native credential serves; empty for copilot / custom-provider (they are not pre-assigned). */
  agents: string[];
  status: CredentialStatus;
  /** Set when the hub disabled the row (`owner_blocked`, …) or the owner did (`owner`). */
  disabledReason: string | null;
  /** native-api-key only: the env name the value is injected as. */
  envName: string | null;
  /** Last 4 characters of the secret (empty for short secrets and login files). */
  tail: string;
  /** Non-secret provider settings (custom-provider endpoint/protocol, …). */
  settings: Record<string, unknown>;
  verification: CredentialVerification;
  origin: CredentialRowOrigin;
  /** Migration-view rows cannot be renamed, disabled or deleted through this API. */
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CredentialListResponse {
  credentials: CredentialSummary[];
}

export interface CreateCredentialRequest {
  name: string;
  kind: CredentialKind;
  /** Required for native-* kinds. */
  agents?: string[];
  /** native-api-key: env name; defaults to the runner's primary credential env. */
  envName?: string;
  settings?: Record<string, unknown>;
  /** The secret (API key, login JSON text, provider token). Never echoed. */
  secret: string;
}

export interface UpdateCredentialRequest {
  name?: string;
  status?: CredentialStatus;
  agents?: string[];
  settings?: Record<string, unknown>;
}

export interface RotateCredentialSecretRequest {
  secret: string;
}

export interface VerifyCredentialRequest {
  /** Runner to probe a native credential with; defaults to its first agent. */
  agent?: string;
}

export interface VerifyCredentialResponse {
  credentialId: string;
  verification: CredentialVerification;
  /** False for migration-view rows: the result was computed but not stored. */
  persisted: boolean;
}

// ---- scopes -------------------------------------------------------------------------------

export type CredentialScopeKind = 'project' | 'workspace' | 'system';
/** `project:<projectId>` | `workspace:<workspaceId>` | `system`. */
export type CredentialScope = string;

export interface ParsedCredentialScope {
  kind: CredentialScopeKind;
  /** Project or workspace id; empty for `system`. */
  ref: string;
}

const SCOPE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function parseCredentialScope(raw: unknown): ParsedCredentialScope | null {
  if (typeof raw !== 'string') return null;
  if (raw === 'system') return { kind: 'system', ref: '' };
  const colon = raw.indexOf(':');
  if (colon <= 0) return null;
  const kind = raw.slice(0, colon);
  const ref = raw.slice(colon + 1);
  if ((kind !== 'project' && kind !== 'workspace') || !SCOPE_REF.test(ref)) return null;
  return { kind, ref };
}

export function formatCredentialScope(scope: ParsedCredentialScope): CredentialScope {
  return scope.kind === 'system' ? 'system' : `${scope.kind}:${scope.ref}`;
}

/**
 * Display facts of a credential's owner, from the hub user table (never the
 * email). Null when the owner's user row is gone.
 */
export interface CredentialOwnerView {
  hubUserId: string;
  /** Display name (GitLab name; falls back to the username, then the id). */
  name: string;
  /** GitLab username, when known. */
  username: string | null;
  avatarUrl: string | null;
}

export interface CredentialBindingView {
  id: string;
  scope: CredentialScope;
  /** Workspace whose membership governs a project / workspace binding; null for system. */
  workspaceId: string | null;
  runner: string;
  credentialId: string;
  /** Lower first; the first binding of a (scope, runner) is the one that routes. */
  order: number;
  createdBy: string;
  createdAt: string;
  modelMapping: Record<string, string> | null;
  /** Metadata of the bound credential, or null when it no longer exists. */
  credential: Pick<CredentialSummary, 'id' | 'name' | 'kind' | 'ownerHubUserId' | 'status' | 'origin' | 'tail'> | null;
  /** Who owns the bound credential; null when the credential or its owner is gone. */
  owner: CredentialOwnerView | null;
  /** Whether the caller may remove this binding (own binding, or Maintainer+/admin). */
  canUnbind: boolean;
}

export interface CredentialBindingListResponse {
  scope: CredentialScope;
  bindings: CredentialBindingView[];
  /** Whether the caller may add a binding at this scope. */
  canBind: boolean;
}

export interface PutCredentialBindingRequest {
  scope: CredentialScope;
  runner: string;
  credentialId: string;
  modelMapping?: Record<string, string> | null;
}

export interface PutCredentialBindingResponse {
  binding: CredentialBindingView;
  created: boolean;
  /**
   * #89 `shared_login_serialized`: a codex / claude sign-in login
   * (`native-login-json`) was bound above personal scope. Its refresh token is
   * single-use, so the daemon admits one live run of that login at a time
   * across all members; the others fail with `CREDENTIAL_LOGIN_IN_USE` and retry.
   */
  warning?: 'shared_login_serialized';
}

// ---- routing ------------------------------------------------------------------------------

export type CredentialRouteLayer = 'explicit' | 'project' | 'workspace' | 'system';

export const CREDENTIAL_ROUTE_DENIED_REASONS = [
  'no_binding',
  'credential_disabled',
  'credential_missing',
  'owner_not_member',
  'owner_not_manager',
  'actor_not_member',
  'explicit_not_allowed',
  'runner_mismatch',
  'route_unavailable',
] as const;
export type CredentialRouteDeniedReason = (typeof CREDENTIAL_ROUTE_DENIED_REASONS)[number];

export function isCredentialRouteDeniedReason(value: unknown): value is CredentialRouteDeniedReason {
  return typeof value === 'string' && (CREDENTIAL_ROUTE_DENIED_REASONS as readonly string[]).includes(value);
}

/** Run failure code for a refused route; `run.errorCode` is `BLOCKED_CREDENTIAL_SCOPE:<reason>`. */
export const BLOCKED_CREDENTIAL_SCOPE = 'BLOCKED_CREDENTIAL_SCOPE';

/** i18n key (in `apps/web/src/i18n/types.ts`) that tells the user how to fix a refused route. */
export const CREDENTIAL_ROUTE_HINT_KEYS: Record<CredentialRouteDeniedReason, string> = {
  no_binding: 'credentialRoute.hint.noBinding',
  credential_disabled: 'credentialRoute.hint.credentialDisabled',
  credential_missing: 'credentialRoute.hint.credentialMissing',
  owner_not_member: 'credentialRoute.hint.ownerNotMember',
  owner_not_manager: 'credentialRoute.hint.ownerNotManager',
  actor_not_member: 'credentialRoute.hint.actorNotMember',
  explicit_not_allowed: 'credentialRoute.hint.explicitNotAllowed',
  runner_mismatch: 'credentialRoute.hint.runnerMismatch',
  route_unavailable: 'credentialRoute.hint.routeUnavailable',
};

export interface CredentialRouteOk {
  ok: true;
  layer: CredentialRouteLayer;
  scope: CredentialScope | null;
  bindingId: string | null;
  credential: CredentialSummary | Pick<CredentialSummary, 'id' | 'name' | 'kind' | 'ownerHubUserId' | 'status' | 'origin' | 'tail'>;
  modelMapping: Record<string, string> | null;
  /** Who owns the routed credential; null when the hub has no user row for them. */
  owner: CredentialOwnerView | null;
}

export interface CredentialRouteDenied {
  ok: false;
  code: typeof BLOCKED_CREDENTIAL_SCOPE;
  reason: CredentialRouteDeniedReason;
  /** Layer whose top binding was refused; null for `no_binding`. */
  layer: CredentialRouteLayer | null;
  retryable: boolean;
  hintKey: string;
}

export type CredentialRouteResult = CredentialRouteOk | CredentialRouteDenied;

/**
 * `GET /api/credential-route?projectId=&agent=` answer. `mode` is the daemon's
 * routing switch (`OD_CREDENTIAL_SCOPES`); under `prefer`, a `no_binding`
 * result means the run falls back to the actor's own keys (`fallback: 'personal'`).
 */
export interface CredentialRouteResponse {
  projectId: string | null;
  workspaceId: string | null;
  agent: string;
  mode: CredentialScopesMode;
  route: CredentialRouteResult;
  fallback: 'personal' | null;
  /**
   * The model mapping a run on this route injects: for a Copilot / custom
   * provider credential, the binding's stored slots over the built-in
   * suggestions, with unset Claude family slots following the main model —
   * the same mapping the provider runtime launches with. Null for native
   * credentials, a refused route, or a mapping the run would refuse (a custom
   * provider without its main model).
   */
  effectiveModelMapping: Record<string, string> | null;
}

/**
 * `OD_CREDENTIAL_SCOPES`: `off` = no routing (pre-P1 behaviour); `prefer`
 * (default) = a bound credential wins, no binding anywhere falls back to the
 * actor's own hub keys and login files; `enforce` = no binding fails the run.
 */
export type CredentialScopesMode = 'off' | 'prefer' | 'enforce';

export function parseCredentialScopesMode(raw: string | undefined): CredentialScopesMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value) return 'prefer';
  if (value === 'off' || value === 'prefer' || value === 'enforce') return value;
  throw new Error(`Invalid OD_CREDENTIAL_SCOPES "${raw}", expected one of: off, prefer, enforce`);
}

/** Maps a credential kind onto the P2 `ProviderKind`. */
export function providerKindOf(kind: CredentialKind): ProviderKind {
  if (kind === 'copilot') return 'copilot';
  if (kind === 'custom-provider') return 'custom';
  return 'native';
}

// ---- audit --------------------------------------------------------------------------------

export const CREDENTIAL_AUDIT_ACTIONS = [
  'credential_created',
  'credential_updated',
  'credential_rotated',
  'credential_disabled',
  'credential_enabled',
  'credential_deleted',
  'credential_verified',
  'credential_bound',
  'credential_unbound',
  'credential_used',
  'credential_denied',
  'credential_mapping_set',
  /** A live run's grant was found revoked; the daemon stopped the run. */
  'credential_revoked_running',
] as const;
export type CredentialAuditAction = (typeof CREDENTIAL_AUDIT_ACTIONS)[number];

export interface CredentialAuditEntry {
  id: number;
  at: string;
  action: CredentialAuditAction | string;
  credentialId: string;
  actorHubUserId: string | null;
  ownerHubUserId: string | null;
  bindingId: string | null;
  scope: CredentialScope | null;
  runner: string | null;
  runId: string | null;
  reason: string | null;
}

export interface CredentialAuditResponse {
  credentialId: string;
  entries: CredentialAuditEntry[];
}
