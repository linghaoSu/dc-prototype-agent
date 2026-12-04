import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Fake GitLab over node:http covering exactly the surface od-hub touches:
 *   POST /oauth/authorize_device            RFC 8628 §3.2
 *   GET  /oauth/authorize                   authorization-code redirect (browser leg; PKCE S256)
 *   POST /oauth/token                       device_code + refresh_token + authorization_code grants
 *   GET  /api/v4/user
 *   GET  /api/v4/users?username=
 *   GET  /api/v4/groups?min_access_level=&top_level_only=
 *   POST /api/v4/groups
 *   GET  /api/v4/groups/:id
 *   GET  /api/v4/groups/:id/members/all/:userId
 *   GET  /api/v4/groups/:id/members/all
 *   POST /api/v4/groups/:id/members         current operator OAuth (Owner)
 *   PUT  /api/v4/groups/:id/members/:userId current operator OAuth (Owner)
 *   GET  /api/v4/projects/:id/members/all/:userId  inherited group access (+ direct project rows)
 *
 * Authorization state is driven by the test (`approve`, `deny`, `expire`), so the
 * pending -> success sequence the CLI must survive is deterministic.
 */
export interface FakeGitLabUser {
  id: number;
  username: string;
  name: string;
  email?: string | null;
  public_email?: string | null;
  avatar_url?: string | null;
}

export interface FakeGitLabGroup {
  id: number;
  project_creation_level?: 'noone' | 'owner' | 'maintainer' | 'developer' | 'administrator';
  name: string;
  full_name: string;
  full_path: string;
  path: string;
  parent_id: number | null;
  avatar_url?: string | null;
  marked_for_deletion_on?: string | null;
  archived?: boolean;
  visibility?: 'private' | 'internal' | 'public';
  web_url?: string;
  /** user id -> access_level */
  members: Record<number, number>;
}

interface DeviceState {
  userCode: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  userId: number | null;
  polls: number;
  /** When >0 the next N polls answer slow_down. */
  slowDownPolls: number;
  /** Scope the hub asked for; echoed back on the token (F14a). */
  scope: string;
}

interface TokenState {
  userId: number;
  expiresIn: number;
  scope: string;
}

/** The current scope accepted on authorize_device / authorize. */
export const FAKE_GITLAB_ACCEPTED_SCOPES = new Set(['read_user api write_repository']);

export interface FakeGitLabOptions {
  clientId?: string;
  clientSecret?: string | null;
  interval?: number;
  expiresIn?: number;
  /** access_token lifetime reported to the hub (seconds). */
  accessTokenTtlS?: number;
}

export class FakeGitLab {
  readonly users = new Map<number, FakeGitLabUser>();
  readonly groups = new Map<number, FakeGitLabGroup>();
  /** Repositories the daemon checks own-line access on: project id -> owning group (+ direct members). */
  readonly projects = new Map<number, { id: number; groupId: number; members?: Record<number, number> }>();
  readonly devices = new Map<string, DeviceState>();
  readonly accessTokens = new Map<string, TokenState>();
  readonly refreshTokens = new Map<string, number>(); // refresh -> userId
  private readonly refreshScopes = new Map<string, string>(); // refresh -> granted scope
  readonly revokedRefreshTokens = new Set<string>();
  /** authorization-code grant: code -> {userId, redirectUri, codeChallenge, used}. */
  readonly authCodes = new Map<string, { userId: number; redirectUri: string; codeChallenge: string | null; used: boolean; scope: string }>();
  /** Every scope string requested on authorize_device / authorize, in order (F14a). */
  readonly requestedScopes: string[] = [];
  /** When set, refresh_token responses omit `scope` (GitLab builds that do not echo it). */
  omitScopeOnRefresh = false;
  readonly requests: Array<{ method: string; path: string; auth: string | null; body: string }> = [];
  private server: Server | null = null;
  private counter = 0;
  url = '';
  /** Set to make the next refresh_token grant fail (user revoked the app in GitLab). */
  failRefresh = false;
  /** GitLab users an administrator blocked: their tokens get 403 on the API and their refresh grants fail. */
  readonly blockedUsers = new Set<number>();
  /** When set, every refresh_token grant answers this status with an opaque body (GitLab outage). */
  refreshOutageStatus: number | null = null;
  /** When set, every `GET /api/v4/*` answers this status with an opaque body (GitLab REST outage; OAuth endpoints unaffected). */
  apiOutageStatus: number | null = null;
  /**
   * Who the browser "is" when it lands on /oauth/authorize: the fake redirects
   * straight back with a code for this user (null = user denies -> error=access_denied).
   */
  browserUserId: number | null = null;
  private controlEndpoint = false;

  constructor(private readonly options: FakeGitLabOptions = {}) {}

  addUser(user: FakeGitLabUser): this {
    this.users.set(user.id, user);
    return this;
  }

  addGroup(group: FakeGitLabGroup): this {
    this.groups.set(group.id, group);
    return this;
  }

  addProject(project: { id: number; groupId: number; members?: Record<number, number> }): this {
    this.projects.set(project.id, project);
    return this;
  }

  /** Simulate the user approving in the browser. */
  approve(userCode: string, userId: number): void {
    const device = this.deviceByUserCode(userCode);
    device.status = 'approved';
    device.userId = userId;
  }

  deny(userCode: string): void {
    this.deviceByUserCode(userCode).status = 'denied';
  }

  expire(userCode: string): void {
    this.deviceByUserCode(userCode).status = 'expired';
  }

  slowDown(userCode: string, polls: number): void {
    this.deviceByUserCode(userCode).slowDownPolls = polls;
  }

  pollCount(userCode: string): number {
    return this.deviceByUserCode(userCode).polls;
  }

  /** Make every access token issued so far expire immediately (hub must refresh). */
  expireAccessTokens(): void {
    for (const state of this.accessTokens.values()) state.expiresIn = 0;
  }

  /**
   * Expose `POST /__fake/approve {userCode,userId}` so an out-of-process driver
   * (the smoke script) can play the user approving in the browser. Off by
   * default: the in-process tests call `approve()` directly.
   */
  enableControlEndpoint(): void {
    this.controlEndpoint = true;
  }

  latestUserCode(): string {
    const codes = [...this.devices.values()];
    if (codes.length === 0) throw new Error('no device authorization yet');
    return codes[codes.length - 1]!.userCode;
  }

  private deviceByUserCode(userCode: string): DeviceState {
    for (const device of this.devices.values()) if (device.userCode === userCode) return device;
    throw new Error(`unknown user_code ${userCode}`);
  }

  /** Listens on an ephemeral port the first time; a restart after `stop()` reuses the same port so a hub keeps reaching it. */
  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'fake_gitlab_crash', message: String(error) }));
      });
    });
    const preferredPort = this.url ? Number(new URL(this.url).port) : 0;
    await new Promise<void>((resolve) => this.server!.listen(preferredPort, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => this.server!.close((e) => (e ? reject(e) : resolve())));
    this.server = null;
  }

  private json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  private userForToken(req: IncomingMessage): FakeGitLabUser | null {
    const header = req.headers.authorization ?? '';
    const token = /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? '';
    const state = this.accessTokens.get(token);
    if (!state || state.expiresIn <= 0) return null;
    return this.users.get(state.userId) ?? null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake-gitlab');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    this.requests.push({ method: req.method ?? 'GET', path: `${url.pathname}${url.search}`, auth: req.headers.authorization ?? null, body });

    if (this.controlEndpoint && req.method === 'POST' && url.pathname === '/__fake/approve') {
      const input = JSON.parse(body || '{}') as { userCode?: string; userId?: number };
      const userCode = input.userCode ?? this.latestUserCode();
      if (!this.users.has(input.userId ?? -1)) return this.json(res, 400, { error: 'unknown_user' });
      this.approve(userCode, input.userId!);
      return this.json(res, 200, { ok: true, userCode });
    }

    if (req.method === 'POST' && url.pathname === '/oauth/authorize_device') {
      const form = new URLSearchParams(body);
      if (this.options.clientId && form.get('client_id') !== this.options.clientId) {
        return this.json(res, 401, { error: 'invalid_client' });
      }
      if (this.options.clientSecret && form.get('client_secret') !== this.options.clientSecret) {
        return this.json(res, 401, { error: 'invalid_client' });
      }
      const scope = form.get('scope') ?? '';
      if (!FAKE_GITLAB_ACCEPTED_SCOPES.has(scope)) {
        return this.json(res, 400, { error: 'invalid_scope' });
      }
      this.requestedScopes.push(scope);
      this.counter += 1;
      const deviceCode = `gl-device-${this.counter}-${Math.random().toString(36).slice(2, 10)}`;
      const userCode = `ABCD-${String(this.counter).padStart(4, '0')}`;
      this.devices.set(deviceCode, { userCode, status: 'pending', userId: null, polls: 0, slowDownPolls: 0, scope });
      return this.json(res, 200, {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: `${this.url}/-/oauth/device`,
        verification_uri_complete: `${this.url}/-/oauth/device?user_code=${userCode}`,
        expires_in: this.options.expiresIn ?? 600,
        interval: this.options.interval ?? 5,
      });
    }

    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      // Browser leg of the authorization-code grant: validate the request, then
      // bounce back to redirect_uri with a code (or an error) exactly as GitLab would.
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      const state = url.searchParams.get('state') ?? '';
      if (this.options.clientId && url.searchParams.get('client_id') !== this.options.clientId) return this.json(res, 401, { error: 'invalid_client' });
      if (url.searchParams.get('response_type') !== 'code' || !redirectUri) return this.json(res, 400, { error: 'invalid_request' });
      // Tests that drive the fake directly may omit `scope`; the hub never does.
      const scope = url.searchParams.get('scope') ?? 'read_user api write_repository';
      if (!FAKE_GITLAB_ACCEPTED_SCOPES.has(scope)) return this.json(res, 400, { error: 'invalid_scope' });
      if (url.searchParams.has('scope')) this.requestedScopes.push(scope);
      const target = new URL(redirectUri);
      if (state) target.searchParams.set('state', state);
      if (this.browserUserId === null || !this.users.has(this.browserUserId)) {
        target.searchParams.set('error', 'access_denied');
      } else {
        this.counter += 1;
        const code = `gl-code-${this.counter}-${Math.random().toString(36).slice(2, 10)}`;
        this.authCodes.set(code, { userId: this.browserUserId, redirectUri, codeChallenge: url.searchParams.get('code_challenge'), used: false, scope });
        target.searchParams.set('code', code);
      }
      res.writeHead(302, { location: target.toString() });
      res.end();
      return;
    }

    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const form = new URLSearchParams(body);
      const grant = form.get('grant_type');
      if (grant === 'authorization_code') {
        if (this.options.clientId && form.get('client_id') !== this.options.clientId) return this.json(res, 401, { error: 'invalid_client' });
        const record = this.authCodes.get(form.get('code') ?? '');
        if (!record || record.used) return this.json(res, 400, { error: 'invalid_grant' });
        if (record.redirectUri !== form.get('redirect_uri')) return this.json(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
        if (record.codeChallenge) {
          const verifier = form.get('code_verifier') ?? '';
          const expected = createHash('sha256').update(verifier).digest('base64url');
          if (expected !== record.codeChallenge) return this.json(res, 400, { error: 'invalid_grant', error_description: 'code_verifier mismatch' });
        }
        record.used = true;
        return this.json(res, 200, this.issueTokens(record.userId, record.scope));
      }
      if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
        const device = this.devices.get(form.get('device_code') ?? '');
        if (!device) return this.json(res, 400, { error: 'invalid_grant' });
        device.polls += 1;
        if (device.slowDownPolls > 0) {
          device.slowDownPolls -= 1;
          return this.json(res, 400, { error: 'slow_down' });
        }
        if (device.status === 'pending') return this.json(res, 400, { error: 'authorization_pending' });
        if (device.status === 'denied') return this.json(res, 400, { error: 'access_denied' });
        if (device.status === 'expired') return this.json(res, 400, { error: 'expired_token' });
        return this.json(res, 200, this.issueTokens(device.userId!, device.scope));
      }
      if (grant === 'refresh_token') {
        if (this.refreshOutageStatus !== null) {
          res.writeHead(this.refreshOutageStatus, { 'content-type': 'text/html' });
          res.end('<html>502 Bad Gateway</html>');
          return;
        }
        const refresh = form.get('refresh_token') ?? '';
        const userId = this.refreshTokens.get(refresh);
        const previousScope = this.refreshScopes.get(refresh) ?? 'read_user api write_repository';
        if (this.failRefresh || userId === undefined || this.revokedRefreshTokens.has(refresh) || this.blockedUsers.has(userId)) {
          return this.json(res, 400, { error: 'invalid_grant', error_description: 'refresh token revoked' });
        }
        // GitLab rotates refresh tokens: the old one dies with the exchange.
        this.refreshTokens.delete(refresh);
        this.revokedRefreshTokens.add(refresh);
        const refreshed = this.issueTokens(userId, previousScope);
        if (this.omitScopeOnRefresh) delete refreshed.scope;
        return this.json(res, 200, refreshed);
      }
      return this.json(res, 400, { error: 'unsupported_grant_type' });
    }

    // Group member writes use the current operator's OAuth token and follow
    // GitLab Group semantics: only an Owner can manage membership.
    const memberWrite = /^\/api\/v4\/groups\/(\d+)\/members(?:\/(\d+))?$/.exec(url.pathname);
    if (memberWrite && (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' || req.method === 'GET')) {
      const groupId = Number(memberWrite[1]);
      const group = this.groups.get(groupId);
      if (!group) return this.json(res, 404, { message: '404 Group Not Found' });
      const operator = this.userForToken(req);
      const oauthAuthorized = !!operator && (group.members[operator.id] ?? 0) >= 50;
      if (!oauthAuthorized) {
        return this.json(res, operator ? 403 : 401, { message: operator ? '403 Forbidden' : '401 Unauthorized' });
      }
      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
      const input = contentType.includes('application/json')
        ? JSON.parse(body || '{}') as { user_id?: number; access_level?: number }
        : Object.fromEntries(new URLSearchParams(body));
      if (req.method === 'POST') {
        const userId = Number(input.user_id);
        const level = Number(input.access_level);
        if (!this.users.has(userId) || !Number.isInteger(level)) return this.json(res, 400, { message: '400 Bad request' });
        if (group.members[userId] !== undefined) return this.json(res, 409, { message: 'Member already exists' });
        group.members[userId] = level;
        return this.json(res, 201, { id: userId, username: this.users.get(userId)!.username, name: this.users.get(userId)!.name, access_level: level, state: 'active' });
      }
      const userId = Number(memberWrite[2]);
      const current = group.members[userId];
      if (current === undefined) return this.json(res, 404, { message: '404 Not found' });
      if (req.method === 'DELETE') {
        delete group.members[userId];
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'PUT') {
        const level = Number(input.access_level);
        if (!Number.isInteger(level)) return this.json(res, 400, { message: '400 Bad request' });
        group.members[userId] = level;
      }
      const member = this.users.get(userId);
      return this.json(res, 200, { id: userId, username: member?.username ?? `u${userId}`, name: member?.name ?? '', access_level: group.members[userId], state: 'active' });
    }

    if (req.method === 'POST' && url.pathname === '/api/v4/groups') {
      if (this.apiOutageStatus !== null) return this.json(res, this.apiOutageStatus, { message: 'GitLab unavailable' });
      const user = this.userForToken(req);
      if (!user) return this.json(res, 401, { message: '401 Unauthorized' });
      const input = JSON.parse(body || '{}') as { name?: string; path?: string; visibility?: 'private' | 'internal' | 'public'; parent_id?: number };
      if (!input.name?.trim() || !input.path?.trim()) return this.json(res, 400, { message: 'name and path are required' });
      const parent = input.parent_id ? this.groups.get(input.parent_id) : null;
      if (input.parent_id && !parent) return this.json(res, 404, { message: '404 Group Not Found' });
      // GitLab: a subgroup needs Maintainer (40) or above on its parent.
      if (parent && (parent.members[user.id] ?? 0) < 40) return this.json(res, 403, { message: '403 Forbidden' });
      const fullPath = parent ? `${parent.full_path}/${input.path.trim()}` : input.path.trim();
      if ([...this.groups.values()].some((group) => group.full_path === fullPath)) {
        return this.json(res, 400, { message: { path: ['has already been taken'] } });
      }
      const id = Math.max(0, ...this.groups.keys()) + 1;
      const group: FakeGitLabGroup = {
        id,
        name: input.name.trim(),
        full_name: parent ? `${parent.full_name} / ${input.name.trim()}` : input.name.trim(),
        full_path: fullPath,
        path: input.path.trim(),
        parent_id: parent ? parent.id : null,
        visibility: input.visibility ?? 'private',
        web_url: `${this.url}/${fullPath}`,
        // A subgroup inherits the parent's members; the creator becomes Owner.
        members: { ...(parent ? parent.members : {}), [user.id]: 50 },
      };
      this.groups.set(id, group);
      const { members: _members, ...response } = group;
      return this.json(res, 201, response);
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/v4/')) {
      if (this.apiOutageStatus !== null) {
        res.writeHead(this.apiOutageStatus, { 'content-type': 'text/html' });
        res.end('<html>502 Bad Gateway</html>');
        return;
      }
      const user = this.userForToken(req);
      if (!user) return this.json(res, 401, { message: '401 Unauthorized' });
      if (this.blockedUsers.has(user.id)) return this.json(res, 403, { message: '403 Forbidden - Your account has been blocked.' });
      if (url.pathname === '/api/v4/user') {
        return this.json(res, 200, { ...user, state: 'active' });
      }
      if (url.pathname === '/api/v4/users') {
        const username = (url.searchParams.get('username') ?? '').trim().toLocaleLowerCase('en-US');
        const items = [...this.users.values()]
          .filter((candidate) => candidate.username.toLocaleLowerCase('en-US') === username)
          .map((candidate) => ({ ...candidate, state: 'active' }));
        return this.json(res, 200, items, { 'x-next-page': '', 'x-total': String(items.length) });
      }
      if (url.pathname === '/api/v4/groups') {
        const min = Number.parseInt(url.searchParams.get('min_access_level') ?? '0', 10);
        const topOnly = url.searchParams.get('top_level_only') === 'true';
        const items = [...this.groups.values()]
          .filter((g) => (g.members[user.id] ?? 0) >= min)
          .filter((g) => !topOnly || g.parent_id === null)
          .map(({ members: _members, ...rest }) => ({ visibility: 'private' as const, ...rest }));
        return this.json(res, 200, items, { 'x-next-page': '', 'x-total': String(items.length) });
      }
      const memberOne = /^\/api\/v4\/groups\/(\d+)\/members\/all\/(\d+)$/.exec(url.pathname);
      if (memberOne) {
        const group = this.groups.get(Number(memberOne[1]));
        const target = Number(memberOne[2]);
        const level = group?.members[target];
        if (!group || level === undefined) return this.json(res, 404, { message: '404 Not found' });
        const member = this.users.get(target);
        return this.json(res, 200, { id: target, username: member?.username ?? `u${target}`, name: member?.name ?? '', access_level: level, state: 'active' });
      }
      const projectMember = /^\/api\/v4\/projects\/(\d+)\/members\/all\/(\d+)$/.exec(url.pathname);
      if (projectMember) {
        const project = this.projects.get(Number(projectMember[1]));
        const target = Number(projectMember[2]);
        // `members/all` is the effective level: direct project rows win over the owning group's.
        const level = project ? (project.members?.[target] ?? this.groups.get(project.groupId)?.members[target]) : undefined;
        if (!project || level === undefined) return this.json(res, 404, { message: '404 Not found' });
        const member = this.users.get(target);
        return this.json(res, 200, { id: target, username: member?.username ?? `u${target}`, name: member?.name ?? '', access_level: level, state: 'active' });
      }
      const memberAll = /^\/api\/v4\/groups\/(\d+)\/members\/all$/.exec(url.pathname);
      if (memberAll) {
        const group = this.groups.get(Number(memberAll[1]));
        if (!group) return this.json(res, 404, { message: '404 Not found' });
        return this.json(res, 200, Object.entries(group.members).map(([id, level]) => ({ id: Number(id), access_level: level })));
      }
      const groupOne = /^\/api\/v4\/groups\/(\d+)$/.exec(url.pathname);
      if (groupOne) {
        const group = this.groups.get(Number(groupOne[1]));
        if (!group || (group.members[user.id] ?? 0) <= 0) return this.json(res, 404, { message: '404 Group Not Found' });
        const { members: _members, ...rest } = group;
        // Real GitLab always reports a group's visibility; the daemon scaffold
        // copies it onto the repository it creates.
        return this.json(res, 200, { visibility: 'private', ...rest });
      }
    }
    this.json(res, 404, { message: '404 Not Found' });
  }

  private issueTokens(userId: number, scope = 'read_user api write_repository'): Record<string, unknown> {
    this.counter += 1;
    const access = `gl-access-${this.counter}-${Math.random().toString(36).slice(2, 12)}`;
    const refresh = `gl-refresh-${this.counter}-${Math.random().toString(36).slice(2, 12)}`;
    const expiresIn = this.options.accessTokenTtlS ?? 7200;
    this.accessTokens.set(access, { userId, expiresIn, scope });
    this.refreshTokens.set(refresh, userId);
    this.refreshScopes.set(refresh, scope);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: expiresIn,
      refresh_token: refresh,
      scope,
      created_at: Math.floor(Date.now() / 1000),
    };
  }
}
