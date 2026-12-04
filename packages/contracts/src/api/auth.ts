/**
 * Daemon principal-layer contracts (self-hosted hub slice F10c).
 *
 * `GET /api/auth/me` answers "who am I to this daemon" for both the web UI
 * and `od auth whoami`. In single-user mode the principal is the static
 * `local-implicit` value; in multi-user mode it is a hub user (cookie or
 * bearer) or a service principal (OD_API_TOKEN / run-scoped tool token).
 * Key material never appears on the wire.
 */

export type AuthMode = 'multi-user' | 'local';
export type AuthIsolationKind = 'process' | 'kubernetes';

/**
 * Every value `OD_EXECUTION_ISOLATION` may take. The retired `uid` mode (and
 * any other value) is refused at daemon startup with this list in the message.
 */
export const SUPPORTED_ISOLATION_KINDS: readonly AuthIsolationKind[] = ['process', 'kubernetes'];

export const DAEMON_SESSION_COOKIE_NAME = 'od_session';
/** Default (unsuffixed) names of every authentication cookie the daemon and hub set. */
export const DAEMON_STATE_COOKIE_NAME = 'od_login';
export const HUB_OAUTH_COOKIE_NAME = 'od_hub_oauth';
export const HUB_CONSOLE_COOKIE_NAME = 'od_hub_console';

/**
 * Browsers scope cookies by host, not port, so two deployments on one host
 * (legacy and next) must not share cookie names or each overwrites/clears the
 * other's login. `OD_COOKIE_SUFFIX` (read once at startup by daemon and hub)
 * names a deployment's cookies; unset or empty keeps today's names exactly.
 */
export const AUTH_COOKIE_SUFFIX_RE = /^[A-Za-z0-9_-]{1,16}$/;

/** `''` for unset/empty; throws on anything that is not `[A-Za-z0-9_-]{1,16}`. */
export function parseAuthCookieSuffix(raw: string | undefined | null): string {
  if (raw === undefined || raw === null || raw === '') return '';
  if (!AUTH_COOKIE_SUFFIX_RE.test(raw)) {
    throw new Error('OD_COOKIE_SUFFIX must be empty or match [A-Za-z0-9_-]{1,16}');
  }
  return raw;
}

export function authCookieName(base: string, suffix: string): string {
  return `${base}${parseAuthCookieSuffix(suffix)}`;
}

/** CLI authentication artifact: opaque daemon session only, never Hub keys. */
export interface DaemonCliSessionDocument {
  schemaVersion: 1;
  daemonOrigin: string;
  cookieValue: string;
  /**
   * Present only when the daemon runs with `OD_COOKIE_SUFFIX`: the exact
   * session cookie name the CLI must send. Absent → `od_session`.
   */
  cookieName?: string;
}

export const AUTH_DEVICE_PATH = '/api/auth/device';
export const AUTH_DEVICE_TOKEN_PATH = '/api/auth/device/token';
/** Opaque daemon login authority; no Hub code, control key or runtime key. */
export interface AuthDeviceStartResponse {
  loginId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  interval: number;
  expiresIn: number;
}
export type AuthDevicePollResponse =
  | { status: 'pending'; interval: number }
  | { status: 'complete'; session: DaemonCliSessionDocument };

export interface AuthHubUser {
  id: string;
  email: string;
  name?: string;
  image?: string | null;
}

export type WirePrincipal =
  | { kind: 'user'; hubUserId: string; user: AuthHubUser; via: 'cookie' | 'bearer' }
  | { kind: 'service'; via: 'api-token' | 'tool-token' }
  | { kind: 'local-implicit' };

export interface AuthIsolationSubject {
  subjectId: string;
  hubUserId: string;
  projectId: string | null;
  state: 'running' | 'stopped' | 'missing';
  liveRuns: number;
  lastActivityAt: number;
  imageDigest?: string;
}

export interface AuthIsolationSummary {
  kind: AuthIsolationKind;
  sharedProcessAcknowledged: boolean;
  /** F13c: pinned agent image (Kubernetes mode). */
  image?: { ref: string; digest: string } | null;
  /** F13c: `user` (whole projects tree per subject) or `project` (one subject per project). */
  subjectScope?: 'user' | 'project';
  /** F13c: the caller's own subjects (admins see all). */
  subjects?: AuthIsolationSubject[];
  /** F13c: documented weaknesses of the active mode (preflight warnings, shared-process note). */
  notes?: string[];
}

export interface AuthMeResponse {
  principal: WirePrincipal | null;
  mode: AuthMode;
  isolation: AuthIsolationSummary;
  hubOrigin: string | null;
  loginPath: '/api/auth/login';
}

/** `GET /api/auth/capabilities`: what the signed-in caller may administer. */
export const AUTH_CAPABILITIES_PATH = '/api/auth/capabilities';

export interface AuthCapabilitiesResponse {
  /**
   * `OD_ADMIN_USERS` on this daemon AND `HUB_ADMIN_USERS` on the hub — the
   * pair every system-scope action needs (system credential bindings, …).
   * The UI's system-administration entries read this, never infer it.
   */
  isSystemAdmin: boolean;
  /** The caller is in this daemon's `OD_ADMIN_USERS`. */
  daemonAdmin: boolean;
  /** The hub's answer about the caller (`HUB_ADMIN_USERS`); null when the hub could not say. */
  hubAdmin: boolean | null;
}

export interface AuthLogoutResponse {
  ok: true;
  revoked: { local: boolean; hub: 'revoked' | 'unavailable' | 'skipped' };
}

/**
 * F14a — what the hub knows about the signed-in user's GitLab grant
 * (`GET /api/v1/me` → `gitlab`, copied field-by-field by the daemon onto
 * `GET /api/auth/gitlab`). Never a token. `scopeSufficient` is the hub's one
 * sufficiency rule; clients must not re-derive it from `scope`.
 */
export interface AuthGitLabAccess {
  /** GitLab base URL (origin + optional relative root), the seed of `gitlabUrls()`. */
  url: string;
  /** GitLab Pages origin when the hub knows it. */
  pagesUrl: string | null;
  /** Numeric GitLab user id (authority for F14 branch grammar); null for dev-seed accounts. */
  id: number | null;
  /** GitLab username as of the last login; display only. */
  username: string | null;
  /** Granted OAuth scopes, deduplicated and sorted. Empty when the account has no grant. */
  scope: string[];
  /** True when the grant carries what F14 features need (`api` + `write_repository`). */
  scopeSufficient: boolean;
}

/** `GET /api/auth/gitlab` (multi-user only; local answers 404 NOT_AVAILABLE_IN_LOCAL_MODE). */
export interface AuthGitLabResponse extends AuthGitLabAccess {
  reconsentPath: typeof AUTH_GITLAB_RECONSENT_PATH;
}

/** `POST /api/auth/gitlab/reconsent` — open `authorizationUrl` in a browser; GitLab asks for `scope`. */
export interface AuthGitLabReconsentResponse {
  authorizationUrl: string;
  scope: string[];
}

export const AUTH_GITLAB_PATH = '/api/auth/gitlab';
export const AUTH_GITLAB_RECONSENT_PATH = '/api/auth/gitlab/reconsent';
export const AUTH_GITLAB_CALLBACK_PATH = '/api/auth/gitlab/callback';

export const AUTH_LOGIN_PATH = '/api/auth/login';
export const AUTH_SESSION_COOKIE = 'od_session';
export const AUTH_STATE_COOKIE = 'od_login';
