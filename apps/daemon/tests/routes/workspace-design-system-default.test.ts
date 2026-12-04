// The workspace's default design system:
// `GET|PUT /api/workspaces/:id/design-system-default`. Members read it; only a
// workspace owner/admin (the hub's `canEdit`) — or the owner of a personal
// workspace — may change it; the value is the daemon's, shared by everyone.

import express from 'express';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH, WORKSPACE_DESIGN_SYSTEM_DEFAULT_ROUTE } from '@open-design/contracts';

import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import { createUserPrincipal, type Principal } from '../../src/auth/principal.js';
import type { PrincipalResolver } from '../../src/auth/resolve-principal.js';
import type { SessionStore } from '../../src/auth/session-store.js';
import type { WorkspaceDirectoryFetchResult } from '../../src/collab/native-hub-workspace-context.js';
import type { WorkspaceDesignSystemDefaultRow } from '../../src/db.js';
import { registerWorkspaceDesignSystemDefaultRoutes } from '../../src/routes/workspace-design-system-default.js';

const CONTROL = 'odc_' + 'c'.repeat(40);
const GITLAB = { url: 'https://gitlab.example.test', pagesUrl: null, id: 7, username: 'alice', scope: ['api', 'read_user', 'write_repository'], scopeSufficient: true };

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

const user = createUserPrincipal({
  kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@x' }, source: { via: 'bearer' },
  hubUrl: 'https://hub.example.test', controlKey: CONTROL, runtimeKey: null,
});

async function harness(options: { settings: HubHttpResult; principal?: Principal | null; multiUser?: boolean; directory?: WorkspaceDirectoryFetchResult }) {
  const rows = new Map<string, WorkspaceDesignSystemDefaultRow>();
  const hubCalls: string[] = [];
  const catalogCalls: Array<{ workspaceId: string; workspaceMemberId: string }> = [];
  const hub = {
    hubUrl: 'https://hub.example.test',
    me: async () => ({ status: 200, body: { user: { id: 'user-a' }, gitlab: GITLAB } }),
    workspaceSettings: async (_key: string, workspaceId: string) => {
      hubCalls.push(workspaceId);
      return options.settings;
    },
  } as unknown as HubClient;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const principal = options.principal === undefined ? user : options.principal;
    if (principal) req.principal = principal;
    next();
  });
  registerWorkspaceDesignSystemDefaultRoutes(app, {
    multiUser: options.multiUser ?? true,
    context: () => ({
      hub,
      sessions: { revoke: () => {} } as unknown as SessionStore,
      resolver: { invalidateBearer: () => {}, invalidateSession: () => {} } as unknown as PrincipalResolver,
    }),
    secure: false,
    now: () => 1_700_000_000_000,
    workspaceDirectory: async () => options.directory ?? {
      ok: true,
      items: [
        { workspaceId: 'g1000', workspaceName: 'Team', workspaceType: 'team', workspaceMemberId: 'team-member', role: 'owner', gitlabAccessLevel: 50, memberStatus: 'active', lifecycleState: 'active' },
        { workspaceId: 'u7', workspaceName: 'Personal', workspaceType: 'personal', workspaceMemberId: 'personal-member', role: 'owner', gitlabAccessLevel: 50, memberStatus: 'active', lifecycleState: 'active' },
      ],
    },
    catalog: async (scope) => {
      catalogCalls.push(scope);
      return [
        { id: 'dao-style', title: 'Dao', source: 'built-in', status: 'published' },
        { id: 'user:dce-design-system', title: 'dce', source: 'user', status: 'published', gitlab: { workspaceId: 'g1000' } },
        { id: 'user:admins-own', title: 'Mine', source: 'user', status: 'published' },
        { id: 'user:draft', title: 'Draft', source: 'user', status: 'draft' },
      ];
    },
    read: (workspaceId) => rows.get(workspaceId) ?? null,
    write: ({ workspaceId, designSystemId, updatedBy, now }) => {
      if (designSystemId === null) rows.delete(workspaceId);
      else rows.set(workspaceId, { workspaceId, designSystemId, updatedBy, updatedAt: now });
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = (ws = 'g1000') => fetch(`${url}${WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH(ws)}`);
  const put = (body: unknown, ws = 'g1000') => fetch(`${url}${WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH(ws)}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { get, put, rows, hubCalls, catalogCalls };
}

const TEAM_ADMIN = { status: 200, body: { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 1, source: 'stored', canEdit: true } } as HubHttpResult;
const TEAM_MEMBER = { status: 200, body: { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 1, source: 'default', canEdit: false } } as HubHttpResult;
const PERSONAL = { status: 200, body: { mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 0, source: 'personal', canEdit: false } } as HubHttpResult;

describe('workspace default design system', () => {
  it('names its route in contracts', () => {
    expect(WORKSPACE_DESIGN_SYSTEM_DEFAULT_ROUTE).toBe('/api/workspaces/:workspaceId/design-system-default');
    expect(WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH('g 1')).toBe('/api/workspaces/g%201/design-system-default');
  });

  it('lets an owner/admin set and clear it, and every member read it', async () => {
    const h = await harness({ settings: TEAM_ADMIN });
    expect(await (await h.get()).json()).toMatchObject({ workspaceId: 'g1000', designSystemId: null, canEdit: true });
    const set = await h.put({ designSystemId: 'user:dce-design-system' });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ designSystemId: 'user:dce-design-system', updatedBy: 'user-a', canEdit: true });
    expect(h.rows.get('g1000')?.designSystemId).toBe('user:dce-design-system');
    const cleared = await h.put({ designSystemId: null });
    expect(await cleared.json()).toMatchObject({ designSystemId: null });
    expect(h.hubCalls).toEqual(['g1000', 'g1000', 'g1000']);
  });

  it('refuses a plain member, who still reads the value', async () => {
    const h = await harness({ settings: TEAM_MEMBER });
    h.rows.set('g1000', { workspaceId: 'g1000', designSystemId: 'dao-style', updatedBy: 'owner', updatedAt: 1 });
    const refused = await h.put({ designSystemId: 'other' });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as any).error.code).toBe('WORKSPACE_MANAGE_REQUIRED');
    expect(h.rows.get('g1000')?.designSystemId).toBe('dao-style');
    expect(await (await h.get()).json()).toMatchObject({ designSystemId: 'dao-style', canEdit: false });
  });

  it('lets the owner of a personal workspace set it', async () => {
    const h = await harness({ settings: PERSONAL });
    const set = await h.put({ designSystemId: 'dao-style' }, 'u7');
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ workspaceId: 'u7', canEdit: true });
  });

  it('refuses a non-member with the hub’s answer and writes nothing', async () => {
    const h = await harness({ settings: { status: 403, body: { error: 'workspace_forbidden' } } as HubHttpResult });
    const read = await h.get();
    expect(read.status).toBe(403);
    const write = await h.put({ designSystemId: 'dao-style' });
    expect(write.status).toBe(403);
    expect(h.rows.size).toBe(0);
  });

  it('refuses a group default members cannot use, or one that does not exist', async () => {
    const h = await harness({ settings: TEAM_ADMIN });
    for (const id of ['user:admins-own', 'user:draft']) {
      const r = await h.put({ designSystemId: id });
      expect(r.status).toBe(422);
      expect(((await r.json()) as any).error.code).toBe('DESIGN_SYSTEM_NOT_SHARED');
    }
    const missing = await h.put({ designSystemId: 'user:gone' });
    expect(missing.status).toBe(404);
    expect(h.rows.size).toBe(0);
  });

  it('lets a personal workspace use its owner’s own published design system', async () => {
    const h = await harness({ settings: PERSONAL });
    expect((await h.put({ designSystemId: 'user:admins-own' }, 'u7')).status).toBe(200);
    expect(h.catalogCalls).toEqual([{ workspaceId: 'u7', workspaceMemberId: 'personal-member' }]);
    expect((await h.put({ designSystemId: 'user:draft' }, 'u7')).status).toBe(422);
  });

  it('leaves the default unchanged when the directory cannot verify membership', async () => {
    const missing = await harness({ settings: PERSONAL, directory: { ok: true, items: [] } });
    expect((await missing.put({ designSystemId: 'user:admins-own' }, 'u7')).status).toBe(403);
    expect(missing.catalogCalls).toEqual([]);
    expect(missing.rows.size).toBe(0);

    const offline = await harness({ settings: PERSONAL, directory: { ok: false, items: [], reason: 'network' } });
    expect((await offline.put({ designSystemId: 'user:admins-own' }, 'u7')).status).toBe(503);
    expect(offline.catalogCalls).toEqual([]);
    expect(offline.rows.size).toBe(0);
  });

  it('validates the body before asking the hub', async () => {
    const h = await harness({ settings: TEAM_ADMIN });
    for (const body of [{}, { designSystemId: '' }, { designSystemId: 7 }, { designSystemId: '../etc' }]) {
      const r = await h.put(body);
      expect(r.status).toBe(400);
    }
    expect(h.hubCalls).toEqual([]);
  });

  it('is not available on a single-user daemon and needs a signed-in user', async () => {
    const local = await harness({ settings: TEAM_ADMIN, multiUser: false });
    expect((await local.get()).status).toBe(404);
    const anonymous = await harness({ settings: TEAM_ADMIN, principal: null });
    expect((await anonymous.get()).status).toBe(403);
  });
});
