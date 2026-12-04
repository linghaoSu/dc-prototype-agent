/**
 * F12b §2.2 — typed wrappers over the daemon's `/api/user/*` passthrough
 * (F12a). Every call is `cache: 'no-store'`; the daemon's error envelope
 * `{ error: { code, message, details } }` becomes a `UserAccountError`.
 *
 * Nothing here ever returns a secret VALUE: the hub answers with names and
 * 4-char tails only. The two requests that carry a value (`putUserSecret`,
 * `putUserCredentialFile`) send it and forget it.
 */
import {
  DAEMON_ISOLATION_SUBJECTS_PATH,
  daemonIsolationSubjectActionPath,
  type DaemonIsolationSubjectAction,
  type DaemonIsolationSubjectActionResponse,
  type DaemonIsolationSubjectsResponse,
  USER_AGENT_LOGINS_PATH,
  type AgentLoginAgent,
  type AgentLoginView,
  USER_CREDENTIAL_FILES_PATH,
  USER_KEYS_PATH,
  USER_SECRETS_PATH,
  USER_SETTINGS_PATH,
  lookupHubCredentialFile,
  type HubErrorDetails,
  type HubUserSettingsDoc,
  type UserCredentialFilePutResponse,
  type UserKeyRevokeResponse,
  type UserKeysListResponse,
  type UserSecretPutResponse,
  type UserSettingsGetResponse,
  type UserSettingsPutResponse,
  AUTH_GITLAB_PATH,
  AUTH_GITLAB_RECONSENT_PATH,
  type AuthGitLabReconsentResponse,
  type AuthGitLabResponse,
  GITLAB_GROUPS_PATH,
  WORKSPACE_CREATE_PATH,
  WORKSPACE_SETTINGS_PATH,
  type GitLabGroupsResponse,
  type WorkspaceCreateRequest,
  type WorkspaceCreateResponse,
  type WorkspaceSettingsPutRequest,
  type WorkspaceSettingsPutResponse,
  type WorkspaceSettingsResponse,
} from '@open-design/contracts';

export class UserAccountError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Partial<HubErrorDetails> & Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'UserAccountError';
    this.status = status;
    this.code = code;
    this.details = (details ?? {}) as Partial<HubErrorDetails> & Record<string, unknown>;
  }
}

/** `status === 0` marks a network-level failure (no HTTP response at all). */
export function isNetworkError(error: unknown): boolean {
  return error instanceof UserAccountError && error.status === 0;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let resp: Response;
  try {
    resp = await fetch(path, { ...init, cache: 'no-store' });
  } catch (error) {
    throw new UserAccountError(0, 'NETWORK', error instanceof Error ? error.message : 'network error');
  }
  if (resp.status === 204) return undefined as T;
  let body: unknown = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  if (!resp.ok) {
    const err = (body as { error?: { code?: unknown; message?: unknown; details?: unknown } } | null)?.error;
    const code = typeof err?.code === 'string' ? err.code : `HTTP_${resp.status}`;
    const message = typeof err?.message === 'string' ? err.message : `HTTP ${resp.status}`;
    const details = err?.details && typeof err.details === 'object' ? (err.details as Record<string, unknown>) : undefined;
    throw new UserAccountError(resp.status, code, message, details);
  }
  return body as T;
}

export function getUserSettings(): Promise<UserSettingsGetResponse> {
  return request<UserSettingsGetResponse>(USER_SETTINGS_PATH);
}

export function putUserSettings(settings: HubUserSettingsDoc, revision: number): Promise<UserSettingsPutResponse> {
  return request<UserSettingsPutResponse>(USER_SETTINGS_PATH, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings, revision }),
  });
}

/** The colon in `BYOK_API_KEY:acme` must be percent-encoded in the path. */
export function userSecretPath(name: string): string {
  return `${USER_SECRETS_PATH}/${encodeURIComponent(name)}`;
}

export function putUserSecret(name: string, value: string): Promise<UserSecretPutResponse> {
  return request<UserSecretPutResponse>(userSecretPath(name), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value }),
  });
}

export function deleteUserSecret(name: string): Promise<void> {
  return request<void>(userSecretPath(name), { method: 'DELETE' });
}

/** F15b: PUT one agent login file. Body is `{value, method}` like `od auth push`. */
export function putUserCredentialFile(agent: string, fileKey: string, value: string): Promise<UserCredentialFilePutResponse> {
  const row = lookupHubCredentialFile(agent, fileKey);
  if (!row) {
    return Promise.reject(new UserAccountError(400, 'VALIDATION_FAILED', 'unknown login file', { hubError: 'unknown_login_file' }));
  }
  return request<UserCredentialFilePutResponse>(
    `${USER_CREDENTIAL_FILES_PATH}/${encodeURIComponent(agent)}/${encodeURIComponent(fileKey)}`,
    { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value, method: row.method }) },
  );
}

/** F15: remove one agent login file from the hub account. */
export function deleteUserCredentialFile(agent: string, fileKey: string): Promise<void> {
  return request<void>(`${USER_CREDENTIAL_FILES_PATH}/${encodeURIComponent(agent)}/${encodeURIComponent(fileKey)}`, { method: 'DELETE' });
}

export function getUserKeys(): Promise<UserKeysListResponse> {
  return request<UserKeysListResponse>(USER_KEYS_PATH);
}

export function deleteUserKey(id: string): Promise<UserKeyRevokeResponse> {
  return request<UserKeyRevokeResponse>(`${USER_KEYS_PATH}/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// F13c §6 — `/api/daemon/isolation/*` (execution-isolation subjects). Same
// error envelope and `no-store` rule as the `/api/user/*` calls above.
// ---------------------------------------------------------------------------

export function getIsolationSubjects(): Promise<DaemonIsolationSubjectsResponse> {
  return request<DaemonIsolationSubjectsResponse>(DAEMON_ISOLATION_SUBJECTS_PATH);
}

export function postIsolationSubjectAction(
  hubUserId: string,
  action: DaemonIsolationSubjectAction,
): Promise<DaemonIsolationSubjectActionResponse> {
  return request<DaemonIsolationSubjectActionResponse>(daemonIsolationSubjectActionPath(hubUserId, action), { method: 'POST' });
}

// ---------------------------------------------------------------------------
// F14a — `/api/auth/gitlab*` (GitLab grant status + consent). Multi-user only;
// a single-user daemon answers 404 and the store records `unavailable`.
// ---------------------------------------------------------------------------

export function getGitLabAccess(): Promise<AuthGitLabResponse> {
  return request<AuthGitLabResponse>(AUTH_GITLAB_PATH);
}

export function postGitLabReconsent(): Promise<AuthGitLabReconsentResponse> {
  return request<AuthGitLabReconsentResponse>(AUTH_GITLAB_RECONSENT_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
}

// ---------------------------------------------------------------------------
// F14b — workspace publishing policy + eligible groups passthrough. A 428
// `GITLAB_SCOPE_UPGRADE_REQUIRED` surfaces as `GitLabScopeRequiredError` so the
// Settings section can reuse the F14a consent block inline.
// ---------------------------------------------------------------------------

export class GitLabScopeRequiredError extends UserAccountError {
  readonly reconsentPath: string | null;

  constructor(error: UserAccountError) {
    super(error.status, error.code, error.message, error.details);
    this.name = 'GitLabScopeRequiredError';
    this.reconsentPath = typeof error.details.reconsentPath === 'string' ? error.details.reconsentPath : null;
  }
}

function upgradeScopeError(error: unknown): never {
  if (error instanceof UserAccountError && error.status === 428 && error.code === 'GITLAB_SCOPE_UPGRADE_REQUIRED') throw new GitLabScopeRequiredError(error);
  throw error;
}

export function fetchWorkspaceSettings(workspaceId: string): Promise<WorkspaceSettingsResponse> {
  return request<WorkspaceSettingsResponse>(WORKSPACE_SETTINGS_PATH(workspaceId)).catch(upgradeScopeError);
}

export function putWorkspaceSettings(workspaceId: string, body: WorkspaceSettingsPutRequest): Promise<WorkspaceSettingsPutResponse> {
  return request<WorkspaceSettingsPutResponse>(WORKSPACE_SETTINGS_PATH(workspaceId), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(upgradeScopeError);
}

export function fetchGitLabGroups(query: { minAccessLevel?: number; refresh?: boolean } = {}): Promise<GitLabGroupsResponse> {
  const params = new URLSearchParams();
  if (query.minAccessLevel !== undefined) params.set('minAccessLevel', String(query.minAccessLevel));
  if (query.refresh) params.set('refresh', '1');
  const qs = params.toString();
  return request<GitLabGroupsResponse>(`${GITLAB_GROUPS_PATH}${qs ? `?${qs}` : ''}`).catch(upgradeScopeError);
}

export function createWorkspace(body: WorkspaceCreateRequest): Promise<WorkspaceCreateResponse> {
  return request<WorkspaceCreateResponse>(WORKSPACE_CREATE_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(upgradeScopeError);
}

/** Interactive agent login: start (or re-attach to) the daemon-side session. */
export function startAgentLogin(agent: AgentLoginAgent, size?: { cols: number; rows: number }): Promise<AgentLoginView> {
  return request<AgentLoginView>(`${USER_AGENT_LOGINS_PATH}/${agent}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(size ?? {}),
  });
}

export function cancelAgentLogin(agent: AgentLoginAgent): Promise<AgentLoginView> {
  return request<AgentLoginView>(`${USER_AGENT_LOGINS_PATH}/${agent}`, { method: 'DELETE' });
}

export function sendAgentLoginInput(agent: AgentLoginAgent, data: string): Promise<void> {
  return request<void>(`${USER_AGENT_LOGINS_PATH}/${agent}/input`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data }),
  });
}

export function agentLoginStreamUrl(agent: AgentLoginAgent): string {
  return `${USER_AGENT_LOGINS_PATH}/${agent}/stream`;
}

/** The shared `/api/*` JSON request used by sibling providers (`credentials.ts`). */
export { request as daemonJsonRequest };
