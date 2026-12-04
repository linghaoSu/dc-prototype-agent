import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildWorkspacePermissions,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import {
  registerCollabContextRoutes,
  type RegisterCollabContextRoutesDeps,
} from '../src/routes/collab-context.js';
import {
  createDevWorkspaceContextProvider,
  parseWorkspaceCollabContext,
} from '../src/collab/workspace-context.js';
import { createActiveWorkspaceSelectionStore } from '../src/collab/active-workspace-selection.js';

let server: http.Server | null = null;
const roots: string[] = [];

afterEach(async () => {
  if (server) {
    const toClose = server;
    server = null;
    await new Promise<void>((resolve) => toClose.close(() => resolve()));
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** The minimal payload a dev/demo run PUTs — only enum + identity fields. */
const TEAM_CONTEXT = {
  workspaceType: 'team',
  workspaceMemberId: 'wm-1',
  role: 'member',
  gitlabAccessLevel: 30 as const,
  memberStatus: 'active',
  lifecycleState: 'active',
  displayName: 'Ma Shu',
};

const ADMIN_CONTEXT = {
  ...TEAM_CONTEXT,
  role: 'admin',
};

const TEAM_DIRECTORY_ITEM = {
  workspaceId: 'wm-1',
  workspaceName: 'Workspace 1',
  workspaceType: 'team' as const,
  workspaceMemberId: 'wm-1',
  role: 'member' as const,
  gitlabAccessLevel: 30 as const,
  memberStatus: 'active' as const,
  lifecycleState: 'active' as const,
};

const TEAM_HEADERS = {
  'x-od-workspace-id': 'wm-1',
  'x-od-workspace-member-id': 'wm-1',
};

/** What `parseWorkspaceCollabContext` returns: the minimal input enriched with the
 *  fields it derives — workspaceId fallback and permissions derived through
 *  the shared contract helper. */
const TEAM_CONTEXT_PARSED: WorkspaceCollabContext = {
  workspaceId: 'wm-1',
  workspaceType: 'team',
  workspaceMemberId: 'wm-1',
  role: 'member',
  gitlabAccessLevel: 30,
  memberStatus: 'active',
  lifecycleState: 'active',
  permissions: buildWorkspacePermissions({ role: 'member', gitlabAccessLevel: 30 as const, lifecycleState: 'active' }),
  // Invariant: a team context always carries teamId (the workspace IS the
  // team scope) — collab gates on it, so the parser pins it when omitted.
  teamId: 'wm-1',
  displayName: 'Ma Shu',
};

async function startContextServer(
  overrides: Partial<Omit<RegisterCollabContextRoutesDeps, 'workspaceContext'>> = {},
) {
  const app = express();
  app.use(express.json());
  registerCollabContextRoutes(app, {
    workspaceContext: createDevWorkspaceContextProvider(),
    ...overrides,
  });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind to a TCP port');
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    async req(
      route: string,
      options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
    ) {
      const init: RequestInit = { method: options.method ?? 'GET' };
      if (options.headers) init.headers = options.headers;
      if (options.body !== undefined) {
        init.headers = { ...options.headers, 'content-type': 'application/json' };
        init.body = JSON.stringify(options.body);
      }
      const response = await fetch(`${base}${route}`, init);
      return {
        status: response.status,
        headers: response.headers,
        body: (await response.json()) as Record<string, any>,
      };
    },
  };
}

describe('parseWorkspaceCollabContext', () => {
  it('accepts a well-formed team context and derives permissions/seats', () => {
    expect(parseWorkspaceCollabContext(TEAM_CONTEXT)).toEqual(TEAM_CONTEXT_PARSED);
  });

  it('rejects a bad enum or a missing member id', () => {
    expect(parseWorkspaceCollabContext({ ...TEAM_CONTEXT, role: 'viewer' })).toBeNull();
    expect(parseWorkspaceCollabContext({ ...TEAM_CONTEXT, lifecycleState: 'frozen' })).toBeNull();
    expect(parseWorkspaceCollabContext({ ...TEAM_CONTEXT, workspaceMemberId: '' })).toBeNull();
  });
});

describe('collab context routes', () => {

  it('returns a Native Hub login error when no message-center target exists', async () => {
    const api = await startContextServer();
    const response = await api.req('/api/message-center/messages');
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({
      error: { code: 'HUB_LOGIN_REQUIRED', retryable: false },
    });
  });

  it('requires an explicit workspace/member pair before any context is set', async () => {
    const api = await startContextServer();
    const response = await api.req('/api/workspace/context');
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('WORKSPACE_CONTEXT_REQUIRED');
  });

  it('round-trips a context set via the dev PUT for an explicit directory membership', async () => {
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => ({
        ok: true,
        items: [TEAM_DIRECTORY_ITEM],
      }),
    });
    const put = await api.req('/api/workspace/context', { method: 'PUT', body: TEAM_CONTEXT });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ context: TEAM_CONTEXT_PARSED });
    expect((await api.req('/api/workspace/context', {
      headers: TEAM_HEADERS,
    })).body).toEqual({ context: TEAM_CONTEXT_PARSED });
  });

  it('uses the settled read verifier for the pure context GET without changing its body', async () => {
    const fetchWorkspaceDirectory = vi.fn(async () => {
      throw new Error('fresh directory should not run');
    });
    const verifyWorkspaceReadAuthority = vi.fn(async () => ({
      ok: true as const,
      context: TEAM_CONTEXT_PARSED,
    }));
    const api = await startContextServer({
      fetchWorkspaceDirectory,
      verifyWorkspaceReadAuthority,
    });
    await api.req('/api/workspace/context', {
      method: 'PUT',
      body: TEAM_CONTEXT,
    });

    const response = await api.req('/api/workspace/context', {
      headers: TEAM_HEADERS,
    });

    expect(response).toMatchObject({ status: 200, body: { context: TEAM_CONTEXT_PARSED } });
    expect(verifyWorkspaceReadAuthority).toHaveBeenCalledTimes(1);
    expect(fetchWorkspaceDirectory).not.toHaveBeenCalled();
  });

  it('does not let exact-context enrichment downgrade directory-verified Team authority', async () => {
    const verifiedTeamContext: WorkspaceCollabContext = {
      ...TEAM_CONTEXT_PARSED,
      role: 'admin',
      permissions: buildWorkspacePermissions({ role: 'admin', gitlabAccessLevel: 40 as const, lifecycleState: 'active' }),
    };
    const api = await startContextServer({
      verifyWorkspaceReadAuthority: async () => ({
        ok: true as const,
        context: verifiedTeamContext,
      }),
    });
    await api.req('/api/workspace/context', {
      method: 'PUT',
      body: {
        workspaceId: verifiedTeamContext.workspaceId,
        workspaceType: 'personal',
        workspaceMemberId: verifiedTeamContext.workspaceMemberId,
        role: 'member',
        gitlabAccessLevel: 30 as const,
        memberStatus: 'active',
        lifecycleState: 'active',
      },
    });

    const response = await api.req('/api/workspace/context', {
      headers: TEAM_HEADERS,
    });

    expect(response.status).toBe(200);
    expect(response.body.context).toMatchObject({
      workspaceId: verifiedTeamContext.workspaceId,
      workspaceMemberId: verifiedTeamContext.workspaceMemberId,
      workspaceType: 'team',
      role: 'admin',
      permissions: verifiedTeamContext.permissions,
      teamId: verifiedTeamContext.workspaceId,
    });
  });

  it('observes authoritative workspace size without sending names or member identity', async () => {
    const observeWorkspace = vi.fn();
    const api = await startContextServer({
      observeWorkspace,
      fetchWorkspaceDirectory: async () => ({
        ok: true,
        items: [TEAM_DIRECTORY_ITEM],
      }),
    });

    const put = await api.req('/api/workspace/context', {
      method: 'PUT',
      body: TEAM_CONTEXT,
    });
    expect(put.status).toBe(200);
    observeWorkspace.mockClear();
    const response = await api.req('/api/workspace/context', {
      headers: TEAM_HEADERS,
    });

    expect(response.status).toBe(200);
    expect(observeWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      TEAM_CONTEXT_PARSED,
      {
        workspace_type: 'team',
        workspace_lifecycle: 'active',
      },
    );
    expect(observeWorkspace.mock.calls[0]?.[2]).not.toHaveProperty('displayName');
    expect(observeWorkspace.mock.calls[0]?.[2]).not.toHaveProperty('workspaceMemberId');
  });

  it('clears dev enrichment but retains directory-authorized exact context', async () => {
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => ({
        ok: true,
        items: [TEAM_DIRECTORY_ITEM],
      }),
    });
    await api.req('/api/workspace/context', { method: 'PUT', body: TEAM_CONTEXT });
    const cleared = await api.req('/api/workspace/context', { method: 'PUT', body: {} });
    expect(cleared.body).toEqual({ context: null });
    const exact = await api.req('/api/workspace/context', {
      headers: TEAM_HEADERS,
    });
    expect(exact.status).toBe(200);
    expect(exact.body.context).toMatchObject({
      workspaceId: 'wm-1',
      workspaceMemberId: 'wm-1',
      role: 'member',
    });
  });

  it('rejects an invalid context body', async () => {
    const api = await startContextServer();
    const res = await api.req('/api/workspace/context', { method: 'PUT', body: { workspaceType: 'team' } });
    expect(res.status).toBe(400);
  });

  it('requires an explicit workspace/member pair instead of borrowing daemon current state', async () => {
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => ({
        ok: true,
        items: [
          {
            workspaceId: 'ws-a',
            workspaceName: 'Workspace A',
            workspaceType: 'team',
            workspaceMemberId: 'wm-a',
            role: 'member',
            gitlabAccessLevel: 30 as const,
            memberStatus: 'active',
            lifecycleState: 'active',
          },
          {
            workspaceId: 'ws-b',
            workspaceName: 'Workspace B',
            workspaceType: 'team',
            workspaceMemberId: 'wm-b',
            role: 'owner',
            gitlabAccessLevel: 50 as const,
            memberStatus: 'active',
            lifecycleState: 'active',
          },
        ],
      }),
    });
    await api.req('/api/workspace/context', {
      method: 'PUT',
      body: {
        ...TEAM_CONTEXT,
        workspaceId: 'ws-b',
        workspaceMemberId: 'wm-b',
        role: 'owner',
      },
    });

    const missing = await api.req('/api/workspace/context');
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('WORKSPACE_CONTEXT_REQUIRED');

    const explicitA = await api.req('/api/workspace/context', {
      headers: {
        'x-od-workspace-id': 'ws-a',
        'x-od-workspace-member-id': 'wm-a',
      },
    });
    expect(explicitA.status).toBe(200);
    expect(explicitA.body.context).toMatchObject({
      workspaceId: 'ws-a',
      workspaceMemberId: 'wm-a',
      role: 'member',
    });
  });

  it('fails retryably when the membership authority cannot verify an explicit context', async () => {
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => ({ ok: false, items: [] }),
    });
    const response = await api.req('/api/workspace/context', {
      headers: {
        'x-od-workspace-id': 'ws-a',
        'x-od-workspace-member-id': 'wm-a',
      },
    });
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      error: 'WORKSPACE_AUTHORITY_UNAVAILABLE',
      retryable: true,
    });
  });

  it('returns the same structured native Hub auth failure from the directory bootstrap endpoint', async () => {
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => ({
        ok: false,
        items: [],
        reason: 'unauthorized',
        status: 401,
      }),
    });
    const response = await api.req('/api/workspace/directory');
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({
      error: { code: 'HUB_LOGIN_REQUIRED', retryable: false },
    });
  });

  it('returns HUB_LOGIN_REQUIRED when workspace selection encounters a rejected local Hub credential', async () => {
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => ({
        ok: false,
        items: [],
        reason: 'unauthorized',
        status: 401,
      }),
    });
    const response = await api.req('/api/workspace/active', {
      method: 'PUT',
      body: { workspaceId: 'ws-a', workspaceMemberId: 'wm-a' },
    });
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({
      error: { code: 'HUB_LOGIN_REQUIRED', retryable: false },
    });
  });

  it('persists the restart default after verifying the request-local selection', async () => {
    const setActive = vi.fn(async () => {});
    const api = await startContextServer({
      activeWorkspace: {
        get: () => 'ws-a',
        set: setActive,
        clear: async () => {},
        clearIf: async () => true,
      },
      fetchWorkspaceDirectory: async () => ({
        ok: true,
        items: [{
          workspaceId: 'ws-b',
          workspaceName: 'Workspace B',
          workspaceType: 'team',
          workspaceMemberId: 'wm-b',
          role: 'owner',
          gitlabAccessLevel: 50 as const,
          memberStatus: 'active',
          lifecycleState: 'active',
        }],
      }),
    });

    const response = await api.req('/api/workspace/active', {
      method: 'PUT',
      body: { workspaceId: 'ws-b', workspaceMemberId: 'wm-b' },
    });
    expect(response.status).toBe(200);
    expect(response.body.context).toMatchObject({
      workspaceId: 'ws-b',
      workspaceMemberId: 'wm-b',
    });
    expect(setActive).toHaveBeenCalledOnce();
    expect(setActive).toHaveBeenCalledWith('ws-b');
  });

  it('keeps the previous directory default when selection persistence fails', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'od-workspace-selection-route-'));
    roots.push(root);
    const activeWorkspace = createActiveWorkspaceSelectionStore(root);
    await activeWorkspace.set('ws-a');
    await rm(root, { recursive: true });
    await writeFile(root, 'not a directory', 'utf8');
    const directoryItems = [
      {
        workspaceId: 'ws-a',
        workspaceName: 'Workspace A',
        workspaceType: 'team' as const,
        workspaceMemberId: 'wm-a',
        role: 'member' as const,
        gitlabAccessLevel: 30 as const,
        memberStatus: 'active' as const,
        lifecycleState: 'active' as const,
      },
      {
        workspaceId: 'ws-b',
        workspaceName: 'Workspace B',
        workspaceType: 'team' as const,
        workspaceMemberId: 'wm-b',
        role: 'owner' as const,
        gitlabAccessLevel: 50 as const,
        memberStatus: 'active' as const,
        lifecycleState: 'active' as const,
      },
    ];
    const api = await startContextServer({
      activeWorkspace,
      fetchWorkspaceDirectory: async () => ({ ok: true, items: directoryItems }),
    });

    const failedSwitch = await api.req('/api/workspace/active', {
      method: 'PUT',
      body: { workspaceId: 'ws-b', workspaceMemberId: 'wm-b' },
    });
    const directory = await api.req('/api/workspace/directory');

    expect(failedSwitch.status).toBe(500);
    expect(activeWorkspace.get()).toBe('ws-a');
    expect(directory).toEqual({
      status: 200,
      body: { items: directoryItems, activeWorkspaceId: 'ws-a' },
      headers: expect.any(Headers),
    });
  });

  it('does not let stale directory cleanup erase a concurrent workspace switch', async () => {
    let pinned: string | null = 'ws-a';
    let markClearStarted!: () => void;
    let resumeClear!: () => void;
    const clearStarted = new Promise<void>((resolve) => {
      markClearStarted = resolve;
    });
    const clearMayFinish = new Promise<void>((resolve) => {
      resumeClear = resolve;
    });
    const directoryItems = [{
      workspaceId: 'ws-b',
      workspaceName: 'Workspace B',
      workspaceType: 'team' as const,
      workspaceMemberId: 'wm-b',
      role: 'owner' as const,
      gitlabAccessLevel: 50 as const,
      memberStatus: 'active' as const,
      lifecycleState: 'active' as const,
    }];
    const api = await startContextServer({
      activeWorkspace: {
        get: () => pinned,
        set: async (workspaceId) => {
          pinned = workspaceId;
        },
        clear: async () => {
          pinned = null;
        },
        clearIf: async (workspaceId) => {
          markClearStarted();
          await clearMayFinish;
          if (pinned !== workspaceId) return false;
          pinned = null;
          return true;
        },
      },
      fetchWorkspaceDirectory: async () => ({ ok: true, items: directoryItems }),
    });

    const staleDirectoryPromise = api.req('/api/workspace/directory');
    await clearStarted;
    const switched = await api.req('/api/workspace/active', {
      method: 'PUT',
      body: { workspaceId: 'ws-b', workspaceMemberId: 'wm-b' },
    });
    resumeClear();
    const staleDirectory = await staleDirectoryPromise;

    expect(switched.status).toBe(200);
    expect(pinned).toBe('ws-b');
    expect(staleDirectory).toEqual({
      status: 200,
      body: { items: directoryItems, activeWorkspaceId: 'ws-b' },
      headers: expect.any(Headers),
    });
  });
});

describe('POST /api/workspace/members', () => {
  const headers = {
    'x-od-workspace-id': 'wm-1',
    'x-od-workspace-member-id': 'wm-1',
    'x-od-workspace-role': 'owner',
  };
  const directory = (role: 'owner' | 'admin' | 'member' = 'owner') => ({
    ok: true as const,
    items: [{
      workspaceId: 'wm-1',
      workspaceName: 'Team One',
      workspaceType: 'team' as const,
      workspaceMemberId: 'wm-1',
      role,
      gitlabAccessLevel: role === 'owner' ? 50 as const : role === 'admin' ? 40 as const : 30 as const,
      memberStatus: 'active' as const,
      lifecycleState: 'active' as const,
    }],
  });
  const nativeHub = (
    grant: (controlKey: string, workspaceId: string, item: any) => Promise<any>,
  ) => ({
    controlKey: 'odc_owner',
    hub: {
      hubUrl: 'https://hub.example.test',
      workspaceMemberGrant: vi.fn(grant),
      workspaceMembers: vi.fn(async () => ({ status: 200, body: { members: [] } })),
    },
  });

  it('adds existing GitLab users with exact Reporter/Developer/Maintainer roles', async () => {
    const refreshWorkspaceDirectoryAfterMutation = vi.fn(async () => directory());
    const target = nativeHub(async (_key, workspaceId, item) => ({
      status: item.accessRole === 'reporter' ? 201 : 200,
      body: {
        outcome: item.accessRole === 'reporter' ? 'added' : 'updated',
        member: {
          gitlabUserId: item.accessRole === 'reporter' ? 101 : 102,
          gitlabUsername: item.target.username,
          displayName: item.target.username,
          accessRole: item.accessRole,
          accessLevel: item.accessRole === 'reporter' ? 20 : 40,
        },
      },
    }));
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => directory(),
      nativeHubForRequest: () => target,
      refreshWorkspaceDirectoryAfterMutation,
    });
    const response = await api.req('/api/workspace/members', {
      method: 'POST',
      headers,
      body: {
        members: [
          { target: { kind: 'username', username: '@alice' }, accessRole: 'reporter' },
          { target: { kind: 'username', username: 'bob' }, accessRole: 'maintainer' },
        ],
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.body.results).toEqual([
      {
        target: { kind: 'username', username: 'alice' },
        ok: true,
        outcome: 'added',
        member: { gitlabUserId: 101, gitlabUsername: 'alice', displayName: 'alice', accessRole: 'reporter', accessLevel: 20 },
      },
      {
        target: { kind: 'username', username: 'bob' },
        ok: true,
        outcome: 'updated',
        member: { gitlabUserId: 102, gitlabUsername: 'bob', displayName: 'bob', accessRole: 'maintainer', accessLevel: 40 },
      },
    ]);
    expect(target.hub.workspaceMemberGrant).toHaveBeenNthCalledWith(
      1,
      'odc_owner',
      'wm-1',
      { target: { kind: 'username', username: 'alice' }, accessRole: 'reporter' },
    );
    expect(refreshWorkspaceDirectoryAfterMutation).toHaveBeenCalledOnce();
  });

  it('rejects invalid membership payloads', async () => {
    const api = await startContextServer();
    for (const body of [
      { members: [{ target: { kind: 'username', username: 'alice' }, accessRole: 'owner' }] },
      { members: [] },
    ]) {
      const response = await api.req('/api/workspace/members', { method: 'POST', body });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'invalid_members' });
    }
  });

  it('requires an explicit team authority', async () => {
    const target = nativeHub(async () => ({ status: 500, body: {} }));
    const noScope = await (await startContextServer({ nativeHubForRequest: () => target })).req(
      '/api/workspace/members',
      { method: 'POST', body: { members: [{ target: { kind: 'username', username: 'alice' }, accessRole: 'developer' }] } },
    );
    expect(noScope.status).toBe(400);
    expect(noScope.body.error).toBe('WORKSPACE_CONTEXT_REQUIRED');
  });

  it('requires an Owner membership', async () => {
    const target = nativeHub(async () => ({ status: 500, body: {} }));
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => directory('member'),
      nativeHubForRequest: () => target,
    });
    const forbidden = await api.req('/api/workspace/members', {
      method: 'POST',
      headers,
      body: { members: [{ target: { kind: 'username', username: 'alice' }, accessRole: 'developer' }] },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toEqual({ error: 'forbidden' });
    expect(target.hub.workspaceMemberGrant).not.toHaveBeenCalled();
  });

  it('preserves earlier successes and marks current and remaining rows when the GitLab session is revoked', async () => {
    const target = nativeHub(async (_key, _workspace, item) => item.target.username === 'added'
      ? {
          status: 201,
          body: {
            outcome: 'added',
            member: {
              gitlabUserId: 101,
              gitlabUsername: 'added',
              displayName: 'Added',
              accessRole: 'developer',
              accessLevel: 30,
            },
          },
        }
      : { status: 401, body: { error: 'gitlab_session_revoked' } });
    const refreshWorkspaceDirectoryAfterMutation = vi.fn(async () => directory());
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => directory(),
      nativeHubForRequest: () => target,
      refreshWorkspaceDirectoryAfterMutation,
    });
    const response = await api.req('/api/workspace/members', {
      method: 'POST',
      headers,
      body: {
        members: [
          { target: { kind: 'username', username: 'added' }, accessRole: 'developer' },
          { target: { kind: 'username', username: 'revoked' }, accessRole: 'developer' },
          { target: { kind: 'username', username: 'not-attempted' }, accessRole: 'reporter' },
        ],
      },
    });
    expect(response.status).toBe(200);
    expect(response.body.results).toEqual([
      {
        target: { kind: 'username', username: 'added' },
        ok: true,
        outcome: 'added',
        member: {
          gitlabUserId: 101,
          gitlabUsername: 'added',
          displayName: 'Added',
          accessRole: 'developer',
          accessLevel: 30,
        },
      },
      { target: { kind: 'username', username: 'revoked' }, ok: false, error: 'gitlab_session_revoked' },
      { target: { kind: 'username', username: 'not-attempted' }, ok: false, error: 'gitlab_session_revoked' },
    ]);
    expect(target.hub.workspaceMemberGrant).toHaveBeenCalledTimes(2);
    expect(refreshWorkspaceDirectoryAfterMutation).toHaveBeenCalledOnce();
  });

  it('keeps a valid batch at HTTP 200 when one GitLab user is unknown', async () => {
    const target = nativeHub(async () => ({ status: 404, body: { error: 'gitlab_user_not_found' } }));
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => directory(),
      nativeHubForRequest: () => target,
    });
    const response = await api.req('/api/workspace/members', {
      method: 'POST',
      headers,
      body: { members: [{ target: { kind: 'username', username: 'missing' }, accessRole: 'developer' }] },
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      results: [{ target: { kind: 'username', username: 'missing' }, ok: false, error: 'gitlab_user_not_found' }],
    });
  });
});

describe('GET /api/workspace/members', () => {
  it('passes the directory-verified Workspace context to the member service', async () => {
    const contexts: unknown[] = [];
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => ({
        ok: true,
        items: [{
          workspaceId: 'team-a',
          workspaceName: 'Team A',
          workspaceType: 'team',
          workspaceMemberId: 'member-a',
          role: 'member',
          gitlabAccessLevel: 30 as const,
          memberStatus: 'active',
          lifecycleState: 'active',
        }],
      }),
      listMembers: async (context) => {
        contexts.push(context);
        return [{ memberId: 'member-a', displayName: 'A', role: 'member' }];
      },
    });

    const response = await api.req('/api/workspace/members', {
      headers: {
        'x-od-workspace-id': 'team-a',
        'x-od-workspace-member-id': 'member-a',
        'x-od-workspace-role': 'owner',
      },
    });

    expect(response.status).toBe(200);
    expect(response.body.members).toEqual([
      { memberId: 'member-a', displayName: 'A', role: 'member' },
    ]);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      workspaceId: 'team-a',
      workspaceMemberId: 'member-a',
      role: 'member',
    });
  });

  it('reports a transient directory failure instead of returning an authoritative empty roster', async () => {
    const api = await startContextServer({
      fetchWorkspaceDirectory: async () => ({
        ok: true,
        items: [{
          workspaceId: 'team-a',
          workspaceName: 'Team A',
          workspaceType: 'team',
          workspaceMemberId: 'member-a',
          role: 'member',
          gitlabAccessLevel: 30 as const,
          memberStatus: 'active',
          lifecycleState: 'active',
        }],
      }),
      listMembers: async () => {
        throw new Error('member directory unavailable');
      },
    });

    const response = await api.req('/api/workspace/members', {
      headers: {
        'x-od-workspace-id': 'team-a',
        'x-od-workspace-member-id': 'member-a',
      },
    });

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      error: {
        code: 'UPSTREAM_UNAVAILABLE',
        retryable: true,
      },
    });
  });
});
