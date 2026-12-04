// F14b §6 — `/api/workspaces/:id/settings` + `/api/gitlab/groups` passthrough
// (T5-k): local mode 404 ×4; service principal 403; insufficient scope → all
// GitLab-dependent routes 428 with `reconsentPath`; hub 409/403/409 → the three F14b codes;
// hub 401 → cookie cleared; bodies never carry a key; contracts constants.

import express from 'express';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { AUTH_GITLAB_RECONSENT_PATH, GITLAB_GROUPS_PATH, WORKSPACE_CREATE_PATH, WORKSPACE_SETTINGS_PATH, WORKSPACE_SETTINGS_ROUTE } from '@open-design/contracts';

import type { GitLabScopeDeps } from '../../src/auth/gitlab-scope.js';
import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import { createUserPrincipal, type Principal } from '../../src/auth/principal.js';
import type { PrincipalResolver } from '../../src/auth/resolve-principal.js';
import type { SessionStore } from '../../src/auth/session-store.js';
import { registerWorkspaceSettingsRoutes } from '../../src/routes/workspace-settings.js';

const CONTROL = 'odc_' + 'c'.repeat(40);
const RUNTIME = 'odr_' + 'r'.repeat(40);
const SUFFICIENT = { url: 'https://gitlab.example.test', pagesUrl: null, id: 7, username: 'alice', scope: ['api', 'read_user', 'write_repository'], scopeSufficient: true };
const INSUFFICIENT = { ...SUFFICIENT, scope: ['read_user'], scopeSufficient: false };
const SETTINGS = { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 3, updatedAt: 'u', updatedBy: 'user-a', source: 'stored', canEdit: true };
const GROUPS = { personal: { workspaceId: 'u7', fullPath: 'alice', mergePolicy: 'direct_merge' }, items: [{ id: 1000, fullPath: 'design', fullName: 'Design Team', accessLevel: 50, workspaceId: 'g1000', workspaceMemberId: 'member-1000', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: 'developer' }], page: 1, perPage: 100, total: 1 };

type ErrorBody = { error: { code: string; message?: string; details?: Record<string, unknown>; retryable?: boolean } };
type Call = { method: string; args: unknown[] };

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

type Harness = {
  url: string;
  calls: Call[];
  respond: Partial<Record<'me' | 'workspaceSettings' | 'workspaceSettingsPut' | 'gitlabGroups' | 'workspaceCreate', HubHttpResult>>;
  invalidatedBearers: string[];
  revokedSessions: string[];
};

async function harness(options: { principal: Principal | null; multiUser?: boolean; gitlab?: typeof SUFFICIENT | null; ready?: boolean }): Promise<Harness> {
  const state: Harness = { url: '', calls: [], respond: {}, invalidatedBearers: [], revokedSessions: [] };
  const defaults: Record<string, HubHttpResult> = {
    me: { status: 200, body: { user: { id: 'user-a' }, ...(options.gitlab === null ? {} : { gitlab: options.gitlab ?? SUFFICIENT }) } },
    workspaceSettings: { status: 200, body: { ...SETTINGS, secret: 'never' } },
    workspaceSettingsPut: { status: 200, body: { revision: 4, updatedAt: 'u2', extra: 'no' } },
    gitlabGroups: { status: 200, body: GROUPS },
    workspaceCreate: { status: 201, body: { workspace: { workspaceId: 'g1001', workspaceName: 'AI Platform', workspaceType: 'team', workspaceMemberId: 'g1001:user-a', role: 'owner' }, gitlab: { id: 1001, fullPath: 'ai-platform', webUrl: 'https://gitlab.example.test/groups/ai-platform', visibility: 'private' } } },
  };
  const hub = { hubUrl: 'https://hub.example.test' } as unknown as Record<string, unknown>;
  for (const method of Object.keys(defaults)) {
    hub[method] = async (...args: unknown[]) => {
      state.calls.push({ method, args });
      return state.respond[method as keyof Harness['respond']] ?? defaults[method]!;
    };
  }
  const resolver = { invalidateBearer: (t: string) => state.invalidatedBearers.push(t), invalidateSession: () => {} } as unknown as PrincipalResolver;
  const sessions = { revoke: (id: string) => state.revokedSessions.push(id) } as unknown as SessionStore;
  const deps: GitLabScopeDeps = {
    multiUser: options.multiUser ?? true,
    context: () => (options.ready === false ? null : { hub: hub as unknown as HubClient, sessions, resolver }),
    secure: false,
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (options.principal) req.principal = options.principal; next(); });
  registerWorkspaceSettingsRoutes(app, deps);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  servers.push(server);
  state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return state;
}

const bearerUser = createUserPrincipal({
  kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@x' }, source: { via: 'bearer' },
  hubUrl: 'https://hub.example.test', controlKey: CONTROL, runtimeKey: null,
});
const cookieUser = createUserPrincipal({
  kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@x' }, source: { via: 'cookie', sessionId: 'sess-1' },
  hubUrl: 'https://hub.example.test', controlKey: CONTROL, runtimeKey: RUNTIME,
});
const servicePrincipal = { kind: 'service', source: { via: 'bearer' } } as unknown as Principal;

const json = async (r: Response) => (await r.json()) as ErrorBody & Record<string, unknown>;
const getSettings = (h: Harness, ws = 'g1000') => fetch(`${h.url}${WORKSPACE_SETTINGS_PATH(ws)}`);
const putSettings = (h: Harness, body: unknown, ws = 'g1000') => fetch(`${h.url}${WORKSPACE_SETTINGS_PATH(ws)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const groups = (h: Harness, q = '') => fetch(`${h.url}${GITLAB_GROUPS_PATH}${q}`);
const createWorkspace = (h: Harness, body: unknown) => fetch(`${h.url}${WORKSPACE_CREATE_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('workspace settings passthrough (F14b §6)', () => {
  it('contracts paths', () => {
    expect(WORKSPACE_SETTINGS_ROUTE).toBe('/api/workspaces/:workspaceId/settings');
    expect(WORKSPACE_SETTINGS_PATH('g 1')).toBe('/api/workspaces/g%201/settings');
    expect(GITLAB_GROUPS_PATH).toBe('/api/gitlab/groups');
    expect(WORKSPACE_CREATE_PATH).toBe('/api/workspaces');
  });

  it('local mode: all three routes answer 404 NOT_AVAILABLE_IN_LOCAL_MODE without touching a hub', async () => {
    const h = await harness({ principal: null, multiUser: false });
    for (const r of [await getSettings(h), await putSettings(h, { mergePolicy: 'direct_merge', revision: 0 }), await groups(h), await createWorkspace(h, { name: 'X', path: 'x' })]) {
      expect(r.status).toBe(404);
      expect((await json(r)).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    }
    expect(h.calls).toEqual([]);
  });

  it('service principal → 403 USER_PRINCIPAL_REQUIRED on all three', async () => {
    const h = await harness({ principal: servicePrincipal });
    for (const r of [await getSettings(h), await putSettings(h, { mergePolicy: 'direct_merge', revision: 0 }), await groups(h), await createWorkspace(h, { name: 'X', path: 'x' })]) {
      expect(r.status).toBe(403);
      expect((await json(r)).error.code).toBe('USER_PRINCIPAL_REQUIRED');
    }
    expect(h.calls).toEqual([]);
  });

  it('GET checks current GitLab consent, forwards with the control key, picks fields explicitly, and is no-store', async () => {
    const h = await harness({ principal: bearerUser, gitlab: SUFFICIENT });
    const r = await getSettings(h);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual(SETTINGS);
    expect(h.calls).toEqual([
      { method: 'me', args: [CONTROL] },
      { method: 'workspaceSettings', args: [CONTROL, 'g1000'] },
    ]);
    // Malformed ids never reach the hub — the hub grammar exactly (HUB_WORKSPACE_ID_PATTERN):
    // a dot and a leading '-' are 400; a 128-char id is fine (the old 64-char cap was wrong).
    expect((await getSettings(h, 'not%20a%20ws')).status).toBe(400);
    expect((await getSettings(h, 'a.b')).status).toBe(400);
    expect((await getSettings(h, '-lead')).status).toBe(400);
    expect((await getSettings(h, `g${'1'.repeat(128)}`)).status).toBe(400);
    expect(h.calls).toHaveLength(2);
    expect((await getSettings(h, `g${'1'.repeat(127)}`)).status).toBe(200);
    expect(h.calls).toHaveLength(4);
  });

  it('every GitLab-dependent route requires current scope: insufficient scope → 428 with reconsentPath, nothing forwarded', async () => {
    const h = await harness({ principal: bearerUser, gitlab: INSUFFICIENT });
    for (const r of [await getSettings(h), await putSettings(h, { mergePolicy: 'direct_merge', revision: 3 }), await groups(h), await createWorkspace(h, { name: 'X', path: 'x' })]) {
      expect(r.status).toBe(428);
      const body = await json(r);
      expect(body.error.code).toBe('GITLAB_SCOPE_UPGRADE_REQUIRED');
      expect(body.error.details).toMatchObject({ reconsentPath: AUTH_GITLAB_RECONSENT_PATH });
    }
    expect(h.calls.map((c) => c.method)).toEqual(['me', 'me', 'me', 'me']);
  });

  it('creates a Workspace through the hub and returns only the shared contract fields', async () => {
    const h = await harness({ principal: bearerUser });
    const r = await createWorkspace(h, { name: ' AI Platform ', path: 'ai-platform', visibility: 'internal', ignored: true });
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ workspace: { workspaceId: 'g1001', workspaceName: 'AI Platform', workspaceType: 'team', workspaceMemberId: 'g1001:user-a', role: 'owner' }, gitlab: { id: 1001, fullPath: 'ai-platform', webUrl: 'https://gitlab.example.test/groups/ai-platform', visibility: 'private' } });
    expect(h.calls.at(-1)).toEqual({ method: 'workspaceCreate', args: [CONTROL, { name: 'AI Platform', path: 'ai-platform', visibility: 'internal' }] });
    expect((await createWorkspace(h, { name: '', path: 'bad path' })).status).toBe(400);
    expect(h.calls.filter((call) => call.method === 'workspaceCreate')).toHaveLength(1);
  });

  it('PUT forwards the validated body with the control key and answers {revision, updatedAt} only', async () => {
    const h = await harness({ principal: bearerUser });
    const r = await putSettings(h, { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 3, junk: 1 });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ revision: 4, updatedAt: 'u2' });
    expect(h.calls.at(-1)).toEqual({ method: 'workspaceSettingsPut', args: [CONTROL, 'g1000', { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 3 }] });
    // Daemon pre-checks the shape; the hub owns the finer grammar.
    expect((await putSettings(h, { mergePolicy: 'nope', revision: 3 })).status).toBe(400);
    expect((await putSettings(h, { mergePolicy: 'direct_merge' })).status).toBe(400);
    expect((await putSettings(h, { mergePolicy: 'direct_merge', revision: -1 })).status).toBe(400);
    expect(h.calls.filter((c) => c.method === 'workspaceSettingsPut')).toHaveLength(1);
  });

  it('hub 409 conflict / 403 / 409 personal map to the three F14b codes', async () => {
    const h = await harness({ principal: bearerUser });
    h.respond.workspaceSettingsPut = { status: 409, body: { error: 'resource_version_conflict', revision: 7 } };
    let r = await putSettings(h, { mergePolicy: 'direct_merge', revision: 3 });
    expect(r.status).toBe(409);
    let body = await json(r);
    expect(body.error.code).toBe('WORKSPACE_SETTINGS_CONFLICT');
    expect(body.error.details).toMatchObject({ revision: 7, hubError: 'resource_version_conflict' });

    h.respond.workspaceSettingsPut = { status: 403, body: { error: 'workspace_forbidden' } };
    r = await putSettings(h, { mergePolicy: 'direct_merge', revision: 3 });
    expect(r.status).toBe(403);
    expect((await json(r)).error.code).toBe('WORKSPACE_MANAGE_REQUIRED');

    h.respond.workspaceSettingsPut = { status: 409, body: { error: 'personal_workspace_fixed_policy' } };
    r = await putSettings(h, { mergePolicy: 'direct_merge', revision: 0 });
    expect(r.status).toBe(409);
    expect((await json(r)).error.code).toBe('WORKSPACE_PERSONAL_FIXED_POLICY');

    h.respond.workspaceSettings = { status: 403, body: { error: 'workspace_forbidden' } };
    r = await getSettings(h);
    expect(r.status).toBe(403);
    expect((await json(r)).error.code).toBe('WORKSPACE_ACCESS_DENIED');

    h.respond.workspaceSettingsPut = { status: 400, body: { error: 'invalid_required_approvals' } };
    r = await putSettings(h, { mergePolicy: 'direct_merge', revision: 3 });
    expect(r.status).toBe(400);
    body = await json(r);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details).toMatchObject({ hubError: 'invalid_required_approvals' });

    h.respond.workspaceSettings = { status: 0, error: 'timeout' };
    r = await getSettings(h);
    expect(r.status).toBe(503);
    expect((await json(r)).error.code).toBe('HUB_UNAVAILABLE');
  });

  it('a hub 401 on the data call clears the cookie session and answers PRINCIPAL_REQUIRED', async () => {
    const h = await harness({ principal: cookieUser });
    h.respond.workspaceSettings = { status: 401, body: { error: 'invalid_api_key' } };
    const r = await getSettings(h);
    expect(r.status).toBe(401);
    expect((await json(r)).error.code).toBe('PRINCIPAL_REQUIRED');
    expect(r.headers.get('set-cookie')).toMatch(/od_session=;/);
    expect(h.revokedSessions).toEqual(['sess-1']);
    const raw = JSON.stringify(await getSettings(h).then((x) => x.text()));
    expect(raw).not.toContain(CONTROL);
    expect(raw).not.toContain(RUNTIME);
  });

  it('groups forwards the whitelisted query with the control key and returns the hub body field-by-field', async () => {
    const h = await harness({ principal: bearerUser });
    const r = await groups(h, '?minAccessLevel=40&refresh=1&page=2&perPage=50&evil=1');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(GROUPS);
    expect(h.calls.at(-1)).toEqual({ method: 'gitlabGroups', args: [CONTROL, { minAccessLevel: 40, refresh: true, page: 2, perPage: 50 }] });
    expect(JSON.stringify(h.calls)).not.toContain('evil');
  });

  it('groups carries each group\'s project creation level; an older hub without it reads as unknown (null)', async () => {
    const h = await harness({ principal: bearerUser });
    const { projectCreationLevel: _drop, ...older } = GROUPS.items[0]!;
    h.respond.gitlabGroups = { status: 200, body: { ...GROUPS, items: [older, { ...older, id: 1001, projectCreationLevel: 'bogus' }] } };
    const body = await (await groups(h)).json() as { items: Array<{ projectCreationLevel: unknown }> };
    expect(body.items.map((i) => i.projectCreationLevel)).toEqual([null, null]);
  });

  it('answers 503 while the auth layer is not ready', async () => {
    const h = await harness({ principal: bearerUser, ready: false });
    expect((await getSettings(h)).status).toBe(503);
  });
});
