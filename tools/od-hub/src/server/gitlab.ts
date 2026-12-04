/**
 * Injectable GitLab HTTP client (PLAN §5.1). The server depends only on this
 * interface; tests supply a fake backed by `tests/helpers/fake-gitlab.ts`
 * (node:http) or an in-process stub. Response shapes follow GitLab 17.2+
 * OAuth Device Authorization Grant (RFC 8628) and REST v4.
 */

export interface GitLabDeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

export interface GitLabTokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  expires_in?: number;
  created_at?: number;
  scope?: string;
}

/** RFC 8628 §3.5 + RFC 6749 §5.2 error codes surfaced by the token endpoint. */
export type GitLabTokenErrorCode =
  | 'authorization_pending'
  | 'slow_down'
  | 'access_denied'
  | 'expired_token'
  | 'invalid_grant'
  | 'invalid_client'
  | 'invalid_request'
  | 'unsupported_grant_type'
  | (string & {});

export class GitLabTokenError extends Error {
  constructor(readonly code: GitLabTokenErrorCode, readonly status: number, description?: string) {
    super(description ?? code);
  }
}

export class GitLabHttpError extends Error {
  constructor(readonly status: number, readonly url: string, body?: string) {
    super(`GitLab ${url} -> ${status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
}

export interface GitLabUser {
  id: number;
  username: string;
  name: string;
  email?: string | null;
  public_email?: string | null;
  avatar_url?: string | null;
  state?: string;
}

export interface GitLabGroup {
  id: number;
  name: string;
  full_name: string;
  full_path: string;
  path: string;
  parent_id: number | null;
  avatar_url?: string | null;
  /** GitLab 15.x+ exposes `marked_for_deletion_on` (date string) and 17.x `archived`. */
  marked_for_deletion_on?: string | null;
  archived?: boolean;
  visibility?: 'private' | 'internal' | 'public';
  web_url?: string;
  /** Who may create projects in the group (`noone|owner|maintainer|developer|administrator`). */
  project_creation_level?: string | null;
}

export interface GitLabGroupMember {
  id: number;
  username: string;
  name: string;
  access_level: number;
  state?: string;
  avatar_url?: string | null;
}

export type GitLabGroupMemberGrantOutcome = 'added' | 'updated' | 'unchanged';

/** Result of the current operator granting direct GitLab Group membership. */
export interface GitLabGroupMemberGrant {
  member: GitLabGroupMember;
  outcome: GitLabGroupMemberGrantOutcome;
}

export interface GitLabClient {
  authorizeDevice(input: { scope: string }): Promise<GitLabDeviceAuthorization>;
  /** Throws GitLabTokenError for every non-2xx token response. */
  pollDeviceToken(input: { deviceCode: string }): Promise<GitLabTokenResponse>;
  refreshToken(input: { refreshToken: string }): Promise<GitLabTokenResponse>;
  /** Browser redirect target for the authorization-code grant (RFC 6749 §4.1.1 + PKCE S256). */
  authorizationUrl(input: { redirectUri: string; state: string; scope: string; codeChallenge: string }): string;
  /** `grant_type=authorization_code` exchange with the PKCE verifier; throws GitLabTokenError on non-2xx. */
  exchangeAuthorizationCode(input: { code: string; redirectUri: string; codeVerifier: string }): Promise<GitLabTokenResponse>;
  getCurrentUser(accessToken: string): Promise<GitLabUser>;
  /** Exact existing-account lookup used by the GitLab-native member picker. */
  findUserByUsername(accessToken: string, username: string): Promise<GitLabUser | null>;
  /** GET /api/v4/groups?min_access_level=N (all pages); `topLevelOnly` adds top_level_only=true. */
  listGroups(accessToken: string, input: { minAccessLevel: number; topLevelOnly: boolean }, signal?: AbortSignal): Promise<GitLabGroup[]>;
  /** POST /api/v4/groups — the created top-level group is the Workspace authority. */
  /** `parent_id` creates a subgroup (needs Maintainer on the parent, or Owner per instance setting). */
  createGroup(accessToken: string, input: { name: string; path: string; visibility: 'private' | 'internal' | 'public'; parent_id?: number }): Promise<GitLabGroup>;
  /** GET /api/v4/groups/:id/members/all/:userId — the caller's effective membership; null when 404. */
  getGroupMember(accessToken: string, groupId: number, userId: number, signal?: AbortSignal): Promise<GitLabGroupMember | null>;
  /** GET /api/v4/groups/:id — null when 404 (deleted or no longer visible). */
  getGroup(accessToken: string, groupId: number): Promise<GitLabGroup | null>;
  /**
   * Set the target's direct role to the requested access level with the current
   * operator's OAuth token. Existing direct membership is updated exactly,
   * including role reductions.
   */
  grantGroupMember(accessToken: string, groupId: number, userId: number, accessLevel: number): Promise<GitLabGroupMemberGrant>;
}

export interface HttpGitLabClientOptions {
  baseUrl: string;
  clientId: string;
  clientSecret?: string | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Concrete client over `fetch`. All calls time out (default 8s) so a stalled GitLab never blocks the daemon. */
export function createHttpGitLabClient(options: HttpGitLabClientOptions): GitLabClient {
  const fetchImpl = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 8_000;
  const memberGrantLocks = new Map<string, Promise<void>>();

  async function request(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const signal = init.signal
        ? AbortSignal.any([controller.signal, init.signal])
        : controller.signal;
      return await fetchImpl(`${base}${path}`, { ...init, signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function form<T>(path: string, fields: Record<string, string>): Promise<T> {
    const body = new URLSearchParams({ client_id: options.clientId, ...fields });
    if (options.clientSecret) body.set('client_secret', options.clientSecret);
    const res = await request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // handled below
    }
    if (!res.ok) {
      const code = typeof parsed.error === 'string' ? parsed.error : `http_${res.status}`;
      const description = typeof parsed.error_description === 'string' ? parsed.error_description : undefined;
      throw new GitLabTokenError(code, res.status, description);
    }
    return parsed as T;
  }

  async function api<T>(path: string, accessToken: string, signal?: AbortSignal): Promise<T> {
    const res = await request(`/api/v4${path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal,
    });
    if (!res.ok) throw new GitLabHttpError(res.status, path, await res.text().catch(() => ''));
    return (await res.json()) as T;
  }

  async function apiWrite<T>(path: string, accessToken: string, body: Record<string, unknown>): Promise<T> {
    const res = await request(`/api/v4${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new GitLabHttpError(res.status, path, await res.text().catch(() => ''));
    return (await res.json()) as T;
  }

  async function apiMutation<T>(method: 'POST' | 'PUT', path: string, accessToken: string, body: Record<string, unknown>): Promise<T> {
    const res = await request(`/api/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new GitLabHttpError(res.status, path, await res.text().catch(() => ''));
    return (await res.json()) as T;
  }

  async function directGroupMember(accessToken: string, groupId: number, userId: number): Promise<GitLabGroupMember | null> {
    try {
      return await api<GitLabGroupMember>(`/groups/${groupId}/members/${userId}`, accessToken);
    } catch (error) {
      if (error instanceof GitLabHttpError && error.status === 404) return null;
      throw error;
    }
  }

  async function withMemberGrantLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = memberGrantLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => current);
    memberGrantLocks.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (memberGrantLocks.get(key) === tail) memberGrantLocks.delete(key);
    }
  }

  async function apiPaged<T>(path: string, accessToken: string, signal?: AbortSignal): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 50; page += 1) {
      const sep = path.includes('?') ? '&' : '?';
      const res = await request(`/api/v4${path}${sep}per_page=100&page=${page}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        signal,
      });
      if (!res.ok) throw new GitLabHttpError(res.status, path, await res.text().catch(() => ''));
      const items = (await res.json()) as T[];
      out.push(...items);
      const next = res.headers.get('x-next-page');
      if (!next || items.length === 0) break;
    }
    return out;
  }

  return {
    authorizeDevice: ({ scope }) => form('/oauth/authorize_device', { scope }),
    pollDeviceToken: ({ deviceCode }) =>
      form('/oauth/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }),
    refreshToken: ({ refreshToken }) => form('/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken }),
    authorizationUrl: ({ redirectUri, state, scope, codeChallenge }) => {
      const params = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        state,
        scope,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      return `${base}/oauth/authorize?${params.toString()}`;
    },
    exchangeAuthorizationCode: ({ code, redirectUri, codeVerifier }) =>
      form('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier }),
    getCurrentUser: (token) => api<GitLabUser>('/user', token),
    async findUserByUsername(token, username) {
      const users = await apiPaged<GitLabUser>(`/users?username=${encodeURIComponent(username)}`, token);
      const exact = users.filter((user) => user.username.toLocaleLowerCase('en-US') === username.toLocaleLowerCase('en-US'));
      return exact.length === 1 ? exact[0]! : null;
    },
    listGroups: (token, { minAccessLevel, topLevelOnly }, signal) =>
      apiPaged<GitLabGroup>(`/groups?min_access_level=${minAccessLevel}${topLevelOnly ? '&top_level_only=true' : ''}`, token, signal),
    createGroup: (token, input) => apiWrite<GitLabGroup>('/groups', token, input),
    async getGroupMember(token, groupId, userId, signal) {
      try {
        return await api<GitLabGroupMember>(`/groups/${groupId}/members/all/${userId}`, token, signal);
      } catch (error) {
        if (error instanceof GitLabHttpError && error.status === 404) return null;
        throw error;
      }
    },
    async getGroup(token, groupId) {
      try {
        return await api<GitLabGroup>(`/groups/${groupId}?with_projects=false`, token);
      } catch (error) {
        if (error instanceof GitLabHttpError && error.status === 404) return null;
        throw error;
      }
    },
    grantGroupMember(token, groupId, userId, accessLevel) {
      return withMemberGrantLock(`${groupId}:${userId}`, async () => {
        const direct = await directGroupMember(token, groupId, userId);
        if (direct) {
          if (direct.access_level === accessLevel) return { member: direct, outcome: 'unchanged' as const };
          const member = await apiMutation<GitLabGroupMember>('PUT', `/groups/${groupId}/members/${userId}`, token, { access_level: accessLevel });
          return { member, outcome: 'updated' as const };
        }

        // No direct row exists. Always ask GitLab to add the account to this
        // exact Group/subgroup, even when it already has inherited access from
        // an ancestor. This mirrors the selected Group's Invite members action
        // instead of silently treating inherited access as a direct join.
        try {
          const member = await apiMutation<GitLabGroupMember>('POST', `/groups/${groupId}/members`, token, { user_id: userId, access_level: accessLevel });
          return { member, outcome: 'added' as const };
        } catch (error) {
          // A concurrent writer may have inserted the direct membership after
          // our read. Re-read under the local key lock and set the exact role.
          if (!(error instanceof GitLabHttpError) || error.status !== 409) throw error;
          const raced = await directGroupMember(token, groupId, userId);
          // A 409 is successful only when the exact Group now has a direct
          // member row. Inherited `/members/all` access is not a completed
          // invite to this Group and must never be reported as one.
          if (!raced) throw error;
          if (raced.access_level === accessLevel) return { member: raced, outcome: 'unchanged' as const };
          const member = await apiMutation<GitLabGroupMember>('PUT', `/groups/${groupId}/members/${userId}`, token, { access_level: accessLevel });
          return { member, outcome: 'updated' as const };
        }
      });
    },
  };
}
