/**
 * The only module that calls hub auth and per-user settings/secret endpoints
 * (F10c §2, F11c §5).
 *
 * Every method resolves (never throws on HTTP status): `{ status, body }` for
 * an HTTP answer, `{ status: 0, error }` for a network/timeout failure. The
 * resolver maps `status === 0` and 5xx to `hub_unavailable` (I9).
 *
 * `redirect: 'error'` — an auth endpoint that redirects is misconfigured (or a
 * captive portal); following it could post the key elsewhere. Node's fetch has
 * no HTTP cache, so `cache: 'no-store'` is expressed as request headers.
 */

import {
  NATIVE_HUB_WORKSPACE_HEADER,
  NATIVE_HUB_INVOCATION_SOURCE_HEADER,
  parseNativeHubCapabilities,
  type WorkspaceMemberGrantItem,
} from '@open-design/contracts';

export type HubHttpResult =
  | { status: number; body: unknown }
  | { status: 0; error: 'network' | 'timeout' };

export interface HubRevealBody {
  names: string[];
  purpose: {
    kind: string;
    daemonInstanceId: string;
    runId?: string;
    agentId?: string;
    /** F14b lease claims (`kind:'gitlab'` only). Types only here — the daemon lease client is F14c. */
    operation?: string;
    projectId?: string;
    ref?: string;
    rejectedTokenTail?: string;
    /** #27 read-lease claims (`operation:'read'` only). */
    verb?: string;
    targetRepositoryId?: number;
    targetRepositoryPath?: string;
  };
}

/** F14b: whitelisted query of `GET /api/v1/me/gitlab/groups`. */
export interface HubGitLabGroupsQuery {
  minAccessLevel?: number;
  page?: number;
  perPage?: number;
  refresh?: boolean;
}

/**
 * P1 credential scopes (`/api/v1/me/credentials*`, `/credential-bindings`,
 * `/credential-route`). Values travel only in `create` / `update` bodies
 * (odc_) and come back only from `reveal` / `route{reveal:true}` (odr_).
 */
export interface HubCredentialsApi {
  list(key: string, timeoutMs: number): Promise<HubHttpResult>;
  create(controlKey: string, body: Record<string, unknown>): Promise<HubHttpResult>;
  update(controlKey: string, id: string, body: Record<string, unknown>): Promise<HubHttpResult>;
  remove(controlKey: string, id: string): Promise<HubHttpResult>;
  putVerification(controlKey: string, id: string, body: { ok: boolean; error?: string | null; models?: string[] }): Promise<HubHttpResult>;
  reveal(runtimeKey: string, id: string, body: { purpose: HubRevealBody['purpose'] }, timeoutMs: number): Promise<HubHttpResult>;
  audit(key: string, id: string, limit: number): Promise<HubHttpResult>;
  bindings(key: string, scope: string, workspaceId: string | null): Promise<HubHttpResult>;
  bind(controlKey: string, body: Record<string, unknown>): Promise<HubHttpResult>;
  unbind(controlKey: string, bindingId: string): Promise<HubHttpResult>;
  /** One binding (+ `canEdit`); 404 when unknown or not visible. */
  binding(key: string, bindingId: string): Promise<HubHttpResult>;
  /** Replace a binding's `modelMapping` in place (creator or admin). */
  setModelMapping(controlKey: string, bindingId: string, body: { modelMapping: Record<string, string> | null }): Promise<HubHttpResult>;
  route(key: string, body: HubCredentialRouteBody, timeoutMs: number): Promise<HubHttpResult>;
  loginWriteBack(runtimeKey: string, id: string, body: { route: Omit<HubCredentialRouteBody, 'reveal' | 'purpose'>; fileKey: string; value: string; expectedRevision: number; purpose: HubRevealBody['purpose'] }, timeoutMs: number): Promise<HubHttpResult>;
  /**
   * A live run may have lost its grant: the hub re-checks the run's binding
   * (or explicit pick) as the run actor (odr_) and answers `{revoked:false}`
   * or `{revoked:true, reason}` (auditing `credential_revoked_running`).
   * Optional: an older hub has no such endpoint.
   */
  revokedRunning?(runtimeKey: string, id: string, body: { route: Omit<HubCredentialRouteBody, 'reveal' | 'purpose'>; bindingId: string | null; runId: string; purpose: HubRevealBody['purpose'] }, timeoutMs: number): Promise<HubHttpResult>;
  /** Owner sweep on demand (hub administrator's control key). Optional: an older hub has none. */
  ownerSweep?(controlKey: string): Promise<HubHttpResult>;
}

export interface HubCredentialRouteBody {
  projectId: string | null;
  workspaceId: string | null;
  runner: string;
  explicitCredentialId?: string | null;
  reveal?: boolean;
  purpose?: HubRevealBody['purpose'];
}

export interface HubClient {
  readonly hubUrl: string;
  /** P1: credential scopes. Optional so older fakes keep compiling; absent = the hub has no credential scopes. */
  credentials?: HubCredentialsApi;
  me(controlKey: string): Promise<HubHttpResult>;
  /** Native authority read with the pinned runtime bearer, no control identity conversion. */
  runtimeDirectory?(runtimeKey: string): Promise<HubHttpResult>;
  runtimeMe?(runtimeKey: string): Promise<HubHttpResult>;
  controlDirectory?(controlKey: string): Promise<HubHttpResult>;
  exchange(input: { code: string; code_verifier: string; redirect_uri: string }): Promise<HubHttpResult>;
  revoke(key: string): Promise<HubHttpResult>;
  healthz(): Promise<HubHttpResult>;
  /** Native protocol discovery is public and carries no user credential. */
  capabilities?(): Promise<HubHttpResult>;
  deviceStart?(): Promise<HubHttpResult>;
  devicePoll?(deviceCode: string): Promise<HubHttpResult>;
  /** F11c: `GET /api/v1/me/settings` with an odc_/odr_ bearer. The key is an argument, never a field. */
  settings(runtimeKey: string, timeoutMs: number): Promise<HubHttpResult>;
  /** F11c: `POST /api/v1/me/secrets/reveal` with an odr_ bearer. Never cached by callers. */
  reveal(runtimeKey: string, body: HubRevealBody, timeoutMs: number): Promise<HubHttpResult>;
  /** F12a: `PUT /api/v1/me/settings` (revision CAS) with an odc_ bearer. */
  settingsPut(controlKey: string, body: { settings: unknown; revision: number }): Promise<HubHttpResult>;
  /** F12a: `PUT /api/v1/me/secrets/<name>` `{value}`. The value is forwarded, never retained. */
  secretPut(controlKey: string, name: string, value: string): Promise<HubHttpResult>;
  /** F12a: `DELETE /api/v1/me/secrets/<name>`. */
  secretDelete(controlKey: string, name: string): Promise<HubHttpResult>;
  /** F15: `PUT /api/v1/me/credential-files/<agent>/<fileKey>` `{value, method}` with an odc_ bearer. Forwarded, never retained. */
  credentialFilePut(controlKey: string, agent: string, fileKey: string, body: { value: string; method?: string }): Promise<HubHttpResult>;
  /** F15: `DELETE /api/v1/me/credential-files/<agent>/<fileKey>`. */
  credentialFileDelete(controlKey: string, agent: string, fileKey: string): Promise<HubHttpResult>;
  /** F15: `POST /api/v1/me/credential-files/reveal` with an odr_ bearer. Never cached by callers. */
  credentialFilesReveal(runtimeKey: string, body: { agent: string; purpose: HubRevealBody['purpose'] }, timeoutMs: number): Promise<HubHttpResult>;
  /** F15: odr_ write-back with revision CAS; the value dies in the caller's closure. */
  credentialFileWriteBack(runtimeKey: string, agent: string, fileKey: string, body: { value: string; expectedRevision: number; purpose: HubRevealBody['purpose'] }, timeoutMs: number): Promise<HubHttpResult>;
  /** F12a: `GET /api/v1/me/keys`. */
  keys(controlKey: string): Promise<HubHttpResult>;
  /** F12a: `DELETE /api/v1/me/keys/<id>`. */
  keyDelete(controlKey: string, id: string): Promise<HubHttpResult>;
  /** F14a: `POST /api/v1/auth/reconsent` with an odc_ bearer; the hub answers `{ authorizationUrl, scope }`. */
  reconsent(controlKey: string, body: { redirect_uri: string }): Promise<HubHttpResult>;
  /** F14b: `GET /api/v1/workspaces/<id>/settings`. */
  workspaceSettings(controlKey: string, workspaceId: string): Promise<HubHttpResult>;
  /** F14b: `PUT /api/v1/workspaces/<id>/settings` (revision CAS) with an odc_ bearer. */
  workspaceSettingsPut(controlKey: string, workspaceId: string, body: { mergePolicy: string; requiredApprovals?: number; revision: number }): Promise<HubHttpResult>;
  /** F14b: `GET /api/v1/me/gitlab/groups`. Never a token on either hop. */
  gitlabGroups(controlKey: string, query: HubGitLabGroupsQuery): Promise<HubHttpResult>;
  /** #27: `GET /api/v1/me/gitlab-reads` — the caller's own agent read leases. Optional: older hubs have none. */
  gitlabReads?(controlKey: string, query: { limit?: number; cursor?: string }): Promise<HubHttpResult>;
  /**
   * docs/next/feishu.md: the caller's own Feishu link (`/api/v1/me/feishu`,
   * `/link`, `/callback`) with an odc_ bearer. Optional so older fakes keep
   * compiling; absent = the hub has no Feishu surface. Bodies never carry a token.
   */
  feishu?(controlKey: string, request: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: '' | '/link' | '/callback' | '/onboard' | `/onboard/${string}` | '/authorize' | `/authorize/${string}` | `/docs/${string}` | `/projects/${string}/target` | `/projects/${string}/target?labels=1` | '/bot/notify' | `/intake?chat_id=${string}` | `/intake/${string}/ack` | '/im/chats' | '/im/messages' | '/tickets' | `/tickets/${string}`; body?: Record<string, unknown> }): Promise<HubHttpResult>;
  /** specs/current/feishu-requirements.md §3a: the write allow-list (hub admins). */
  feishuWriteAllowlist?(controlKey: string, request: { method: 'GET' | 'POST' | 'DELETE'; body?: Record<string, unknown> }): Promise<HubHttpResult>;
  /** Self-hosted team creation: the hub creates the backing GitLab group. */
  workspaceCreate?(controlKey: string, body: { name: string; path: string; visibility?: 'private' | 'internal' | 'public'; parentId?: number } | { groupId: number }): Promise<HubHttpResult>;
  /** Add or raise an existing GitLab user in the exact backing Group. */
  workspaceMemberGrant(controlKey: string, workspaceId: string, body: WorkspaceMemberGrantItem): Promise<HubHttpResult>;
  /** Native workspace roster. The workspace scope is explicit on the request. */
  workspaceMembers(controlKey: string, workspaceId: string): Promise<HubHttpResult>;
  /**
   * F14h §2.4: `POST /api/v1/resources/design_system/:id/versions` with the
   * version-tag facts (`gitlab { tag, commit, digest }`, never a token). The
   * hub appends `design-system-version-published` to the workspace outbox.
   * Optional so older fakes keep compiling; the daemon treats an absent
   * method as "hub notification unavailable" and logs.
   */
  designSystemVersionPublish?(controlKey: string, workspaceId: string, designSystemId: string, body: { version: string; gitlab: { tag: string; commit: string; digest: string } }): Promise<HubHttpResult>;
  /** F14f §5.2: `POST /api/v1/collab/projects/<projectId>/review-events` with an odc_ bearer and the workspace header; best-effort. */
  postReviewEvent(controlKey: string, workspaceId: string, projectId: string, body: Record<string, unknown>): Promise<HubHttpResult>;
}

/** The slice of the hub client the credential source needs. F15 adds the two odr_ file calls (both optional for older fakes). */
export type HubSecretsClient = Pick<HubClient, 'settings' | 'reveal'> & Partial<Pick<HubClient, 'credentialFilesReveal' | 'credentialFileWriteBack' | 'credentials'>>;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const ME_TIMEOUT_MS = 5_000;
const EXCHANGE_TIMEOUT_MS = 10_000;
const REVOKE_TIMEOUT_MS = 5_000;
const HEALTHZ_TIMEOUT_MS = 5_000;
const SETTINGS_PUT_TIMEOUT_MS = 10_000;
const SECRET_WRITE_TIMEOUT_MS = 10_000;
const KEYS_TIMEOUT_MS = 5_000;
/** The hub may page GitLab and ask per-group membership; give it room. */
const GROUPS_TIMEOUT_MS = 15_000;
const WORKSPACE_MEMBER_MUTATION_TIMEOUT_MS = 10_000;
const CREDENTIAL_TIMEOUT_MS = 10_000;

export function isHubUnavailable(result: HubHttpResult): boolean {
  return result.status === 0 || result.status >= 500;
}

export function createHubClient(hubUrl: string, fetchImpl: FetchLike = fetch, options: { requireNativeProtocol?: boolean } = {}): HubClient {
  const origin = new URL(hubUrl).origin;
  let protocol: Promise<boolean> | null = null;

  async function call(path: string, init: RequestInit, timeoutMs: number): Promise<HubHttpResult> {
    if (options.requireNativeProtocol && new Headers(init.headers).has('authorization')) {
      protocol ??= rawCall('/api/v1/capabilities', { method: 'GET', headers: { accept: 'application/json' } }, HEALTHZ_TIMEOUT_MS)
        .then((result) => result.status === 200 && 'body' in result && parseNativeHubCapabilities(result.body) !== null);
      if (!(await protocol)) return { status: 501, body: { error: 'native_hub_capability_unavailable' } };
    }
    return rawCall(path, init, timeoutMs);
  }

  async function rawCall(path: string, init: RequestInit, timeoutMs: number): Promise<HubHttpResult> {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(`${origin}${path}`, {
        ...init,
        headers: { 'cache-control': 'no-store', pragma: 'no-cache', [NATIVE_HUB_INVOCATION_SOURCE_HEADER]: 'design-loom-daemon', ...(init.headers as Record<string, string> | undefined) },
        redirect: 'error',
        signal,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      return { status: 0, error: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network' };
    }
    let body: unknown = null;
    try {
      const text = await response.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body };
  }

  const jsonCall = (path: string, method: string, key: string, body: unknown, timeoutMs: number) => call(
    path,
    {
      method,
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    timeoutMs,
  );
  const credentials: HubCredentialsApi = {
    list: (key, timeoutMs) => jsonCall('/api/v1/me/credentials', 'GET', key, undefined, timeoutMs),
    create: (controlKey, body) => jsonCall('/api/v1/me/credentials', 'POST', controlKey, body, CREDENTIAL_TIMEOUT_MS),
    update: (controlKey, id, body) => jsonCall(`/api/v1/me/credentials/${encodeURIComponent(id)}`, 'PATCH', controlKey, body, CREDENTIAL_TIMEOUT_MS),
    remove: (controlKey, id) => jsonCall(`/api/v1/me/credentials/${encodeURIComponent(id)}`, 'DELETE', controlKey, undefined, CREDENTIAL_TIMEOUT_MS),
    putVerification: (controlKey, id, body) => jsonCall(`/api/v1/me/credentials/${encodeURIComponent(id)}/verification`, 'PUT', controlKey, body, CREDENTIAL_TIMEOUT_MS),
    reveal: (runtimeKey, id, body, timeoutMs) => jsonCall(`/api/v1/me/credentials/${encodeURIComponent(id)}/reveal`, 'POST', runtimeKey, body, timeoutMs),
    audit: (key, id, limit) => jsonCall(`/api/v1/me/credentials/${encodeURIComponent(id)}/audit?limit=${encodeURIComponent(String(limit))}`, 'GET', key, undefined, CREDENTIAL_TIMEOUT_MS),
    bindings: (key, scope, workspaceId) => {
      const qs = new URLSearchParams({ scope, ...(workspaceId ? { workspaceId } : {}) });
      return jsonCall(`/api/v1/credential-bindings?${qs.toString()}`, 'GET', key, undefined, CREDENTIAL_TIMEOUT_MS);
    },
    bind: (controlKey, body) => jsonCall('/api/v1/credential-bindings', 'PUT', controlKey, body, CREDENTIAL_TIMEOUT_MS),
    unbind: (controlKey, bindingId) => jsonCall(`/api/v1/credential-bindings/${encodeURIComponent(bindingId)}`, 'DELETE', controlKey, undefined, CREDENTIAL_TIMEOUT_MS),
    binding: (key, bindingId) => jsonCall(`/api/v1/credential-bindings/${encodeURIComponent(bindingId)}`, 'GET', key, undefined, CREDENTIAL_TIMEOUT_MS),
    setModelMapping: (controlKey, bindingId, body) => jsonCall(`/api/v1/credential-bindings/${encodeURIComponent(bindingId)}`, 'PATCH', controlKey, body, CREDENTIAL_TIMEOUT_MS),
    route: (key, body, timeoutMs) => jsonCall('/api/v1/credential-route', 'POST', key, body, timeoutMs),
    loginWriteBack: (runtimeKey, id, body, timeoutMs) => jsonCall(`/api/v1/credentials/${encodeURIComponent(id)}/login-file`, 'PUT', runtimeKey, body, timeoutMs),
    revokedRunning: (runtimeKey, id, body, timeoutMs) => jsonCall(`/api/v1/credentials/${encodeURIComponent(id)}/revoked-running`, 'POST', runtimeKey, body, timeoutMs),
    // The sweep asks GitLab about every owner: give it room.
    ownerSweep: (controlKey) => jsonCall('/api/v1/admin/credentials/owner-sweep', 'POST', controlKey, {}, 120_000),
  };

  return {
    hubUrl: origin,
    credentials,
    me(controlKey) {
      return call(
        '/api/v1/me',
        { method: 'GET', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' } },
        ME_TIMEOUT_MS,
      );
    },
    runtimeDirectory(runtimeKey) {
      return call('/api/v1/workspaces?fresh=required', {
        method: 'GET', headers: { authorization: `Bearer ${runtimeKey}`, accept: 'application/json' },
      }, GROUPS_TIMEOUT_MS);
    },
    runtimeMe(runtimeKey) {
      return call('/api/v1/me', { method: 'GET', headers: { authorization: `Bearer ${runtimeKey}`, accept: 'application/json' } }, ME_TIMEOUT_MS);
    },
    controlDirectory(controlKey) {
      return call('/api/v1/workspaces?fresh=required', {
        method: 'GET', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' },
      }, GROUPS_TIMEOUT_MS);
    },
    exchange(input) {
      return call(
        '/api/v1/auth/browser/exchange',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(input),
        },
        EXCHANGE_TIMEOUT_MS,
      );
    },
    revoke(key) {
      return call(
        '/api/v1/auth/revoke',
        { method: 'POST', headers: { authorization: `Bearer ${key}`, accept: 'application/json' } },
        REVOKE_TIMEOUT_MS,
      );
    },
    healthz() {
      return call('/healthz', { method: 'GET', headers: { accept: 'application/json' } }, HEALTHZ_TIMEOUT_MS);
    },
    capabilities() {
      return call('/api/v1/capabilities', { method: 'GET', headers: { accept: 'application/json' } }, HEALTHZ_TIMEOUT_MS);
    },
    deviceStart() {
      return call('/api/v1/auth/device', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}' }, EXCHANGE_TIMEOUT_MS);
    },
    devicePoll(deviceCode) {
      return call('/api/v1/auth/device/token', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ deviceCode }) }, EXCHANGE_TIMEOUT_MS);
    },
    settings(runtimeKey, timeoutMs) {
      return call(
        '/api/v1/me/settings',
        { method: 'GET', headers: { authorization: `Bearer ${runtimeKey}`, accept: 'application/json' } },
        timeoutMs,
      );
    },
    reveal(runtimeKey, body, timeoutMs) {
      return call(
        '/api/v1/me/secrets/reveal',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${runtimeKey}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(body),
        },
        timeoutMs,
      );
    },
    settingsPut(controlKey, body) {
      return call(
        '/api/v1/me/settings',
        {
          method: 'PUT',
          headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        SETTINGS_PUT_TIMEOUT_MS,
      );
    },
    secretPut(controlKey, name, value) {
      return call(
        `/api/v1/me/secrets/${encodeURIComponent(name)}`,
        {
          method: 'PUT',
          headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ value }),
        },
        SECRET_WRITE_TIMEOUT_MS,
      );
    },
    credentialFilePut(controlKey, agent, fileKey, body) {
      return call(
        `/api/v1/me/credential-files/${encodeURIComponent(agent)}/${encodeURIComponent(fileKey)}`,
        {
          method: 'PUT',
          headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        SECRET_WRITE_TIMEOUT_MS,
      );
    },
    credentialFileDelete(controlKey, agent, fileKey) {
      return call(
        `/api/v1/me/credential-files/${encodeURIComponent(agent)}/${encodeURIComponent(fileKey)}`,
        { method: 'DELETE', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' } },
        SECRET_WRITE_TIMEOUT_MS,
      );
    },
    credentialFilesReveal(runtimeKey, body, timeoutMs) {
      return call(
        '/api/v1/me/credential-files/reveal',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${runtimeKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        timeoutMs,
      );
    },
    credentialFileWriteBack(runtimeKey, agent, fileKey, body, timeoutMs) {
      return call(
        `/api/v1/me/credential-files/${encodeURIComponent(agent)}/${encodeURIComponent(fileKey)}`,
        {
          method: 'PUT',
          headers: { authorization: `Bearer ${runtimeKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        timeoutMs,
      );
    },
    secretDelete(controlKey, name) {
      return call(
        `/api/v1/me/secrets/${encodeURIComponent(name)}`,
        { method: 'DELETE', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' } },
        SECRET_WRITE_TIMEOUT_MS,
      );
    },
    keys(controlKey) {
      return call(
        '/api/v1/me/keys',
        { method: 'GET', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' } },
        KEYS_TIMEOUT_MS,
      );
    },
    keyDelete(controlKey, id) {
      return call(
        `/api/v1/me/keys/${encodeURIComponent(id)}`,
        { method: 'DELETE', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' } },
        KEYS_TIMEOUT_MS,
      );
    },
    workspaceSettings(controlKey, workspaceId) {
      return call(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/settings`,
        { method: 'GET', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' } },
        KEYS_TIMEOUT_MS,
      );
    },
    workspaceSettingsPut(controlKey, workspaceId, body) {
      return call(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/settings`,
        {
          method: 'PUT',
          headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        SETTINGS_PUT_TIMEOUT_MS,
      );
    },
    gitlabGroups(controlKey, query) {
      const params = new URLSearchParams();
      if (query.minAccessLevel !== undefined) params.set('minAccessLevel', String(query.minAccessLevel));
      if (query.page !== undefined) params.set('page', String(query.page));
      if (query.perPage !== undefined) params.set('perPage', String(query.perPage));
      if (query.refresh) params.set('refresh', '1');
      const qs = params.toString();
      return call(
        `/api/v1/me/gitlab/groups${qs ? `?${qs}` : ''}`,
        { method: 'GET', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' } },
        GROUPS_TIMEOUT_MS,
      );
    },
    feishu(controlKey, request) {
      const headers: Record<string, string> = { authorization: `Bearer ${controlKey}`, accept: 'application/json' };
      if (request.body !== undefined) headers['content-type'] = 'application/json';
      return call(
        `/api/v1/me/feishu${request.path}`,
        { method: request.method, headers, ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}) },
        // The callback waits on two Feishu round trips (token, identity), 10 s each at most;
        // device authorization one; a document operation many (paged reads, section writes, backoff).
        request.path === '/callback' ? 25_000 : request.path === '/authorize' ? 15_000 : request.path.startsWith('/docs/') ? 180_000 : request.path.startsWith('/projects/') ? 30_000 : (request.path === '/bot/notify' || request.path.startsWith('/im/') || request.path.startsWith('/tickets')) ? 15_000 : KEYS_TIMEOUT_MS,
      );
    },
    feishuWriteAllowlist(controlKey, request) {
      const headers: Record<string, string> = { authorization: `Bearer ${controlKey}`, accept: 'application/json' };
      if (request.body !== undefined) headers['content-type'] = 'application/json';
      return call('/api/v1/admin/feishu/write-allowlist', { method: request.method, headers, ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}) }, KEYS_TIMEOUT_MS);
    },
    gitlabReads(controlKey, query) {
      const params = new URLSearchParams();
      if (query.limit !== undefined) params.set('limit', String(query.limit));
      if (query.cursor !== undefined) params.set('cursor', query.cursor);
      const qs = params.toString();
      return call(
        `/api/v1/me/gitlab-reads${qs ? `?${qs}` : ''}`,
        { method: 'GET', headers: { authorization: `Bearer ${controlKey}`, accept: 'application/json' } },
        GROUPS_TIMEOUT_MS,
      );
    },
    workspaceCreate(controlKey, body) {
      return call(
        '/api/v1/workspaces',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        GROUPS_TIMEOUT_MS,
      );
    },
    workspaceMemberGrant(controlKey, workspaceId, body) {
      return call(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        WORKSPACE_MEMBER_MUTATION_TIMEOUT_MS,
      );
    },
    workspaceMembers(controlKey, workspaceId) {
      return call(
        '/api/v1/collab/members',
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${controlKey}`,
            [NATIVE_HUB_WORKSPACE_HEADER]: workspaceId,
            accept: 'application/json',
          },
        },
        GROUPS_TIMEOUT_MS,
      );
    },
    designSystemVersionPublish(controlKey, workspaceId, designSystemId, body) {
      return call(
        `/api/v1/resources/design_system/${encodeURIComponent(designSystemId)}/versions`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${controlKey}`, [NATIVE_HUB_WORKSPACE_HEADER]: workspaceId, 'content-type': 'application/json', accept: 'application/json' },
          // An empty manifest: the version's bytes live in GitLab; the hub row is the event carrier.
          body: JSON.stringify({ manifest: [], metadata: { version: body.version }, gitlab: body.gitlab }),
        },
        SETTINGS_PUT_TIMEOUT_MS,
      );
    },
    postReviewEvent(controlKey, workspaceId, projectId, body) {
      return call(
        `/api/v1/collab/projects/${encodeURIComponent(projectId)}/review-events`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${controlKey}`, [NATIVE_HUB_WORKSPACE_HEADER]: workspaceId, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        KEYS_TIMEOUT_MS,
      );
    },
    reconsent(controlKey, body) {
      return call(
        '/api/v1/auth/reconsent',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        },
        EXCHANGE_TIMEOUT_MS,
      );
    },
  };
}
