import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import {
  buildWorkspacePermissions,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { runNativeHubResourceCommand } from '../src/collab/native-hub-resource-adapter.js';
import {
  createCollabRuntime,
  type CollabRuntime,
} from '../src/collab/runtime.js';
import { contextToResourceHubPrincipal } from '../src/collab/resource-principal.js';
import type { WorkspaceContextProvider } from '../src/collab/workspace-context.js';
import { readNativeHubControlApiContext } from '../src/integrations/native-hub-context.js';
import { projectResourceIdFor } from '../src/integrations/native-hub-team-projects.js';
import {
  registerCollabSyncRoutes,
  type RegisterCollabSyncRoutesDeps,
} from '../src/routes/collab-sync.js';

// The collab runtime (explicit team share/unshare, still used by the
// design-system library share) and the slim `GET /collab/status` route. The
// hub-shared project pull lane these routes used to carry (`/collab/pull`,
// `/collab/bootstrap`, team mirrors, first-open placeholders) was retired in
// Q-A (2026-11-16).

vi.mock('../src/collab/native-hub-resource-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/collab/native-hub-resource-adapter.js')>();
  return {
    ...actual,
    runNativeHubResourceCommand: vi.fn(),
  };
});

vi.mock('../src/integrations/native-hub-context.js', () => ({
  readNativeHubControlApiContext: vi.fn(() => null),
}));

/** A fixed team context whose `canShareProjects` bit is forced to the tested
 *  value, served by a minimal provider (no `set` seam). */
function fixedShareContextProvider(canShareProjects: boolean): WorkspaceContextProvider {
  const context: WorkspaceCollabContext = {
    workspaceId: 'ws-1',
    workspaceType: 'team',
    teamId: 'team-1',
    workspaceMemberId: 'wm-1',
    role: 'member',
    gitlabAccessLevel: 30,
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: {
      ...buildWorkspacePermissions({ role: 'member', gitlabAccessLevel: 30 as const, lifecycleState: 'active' }),
      canShareProjects,
    },
  };
  return { current: async () => context };
}

function teamContext(
  workspaceId: string,
  workspaceMemberId: string,
): WorkspaceCollabContext {
  return {
    workspaceId,
    workspaceType: 'team',
    teamId: workspaceId,
    workspaceMemberId,
    role: 'owner',
    gitlabAccessLevel: 50,
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: buildWorkspacePermissions({
      role: 'owner',
      gitlabAccessLevel: 50 as const,
      lifecycleState: 'active',
    }),
  };
}

let server: http.Server | null = null;
let runtime: CollabRuntime | null = null;

afterEach(async () => {
  vi.mocked(runNativeHubResourceCommand).mockReset();
  vi.mocked(readNativeHubControlApiContext).mockReturnValue(null);
  runtime?.dispose(); // cancel any pending debounce timers
  runtime = null;
  if (server) {
    const toClose = server;
    server = null;
    await new Promise<void>((resolve) => toClose.close(() => resolve()));
  }
});

async function startStatusServer(
  context: WorkspaceCollabContext,
  extraDeps: Omit<RegisterCollabSyncRoutesDeps, 'collab'> = {},
) {
  const app = express();
  app.use(express.json());
  runtime = createCollabRuntime({ workspaceContext: { current: async () => context } });
  registerCollabSyncRoutes(app, {
    collab: runtime,
    verifyWorkspaceReadRequest: async (req: express.Request) =>
      req.get('x-od-workspace-id') === context.workspaceId
      && req.get('x-od-workspace-member-id') === context.workspaceMemberId
        ? context
        : null,
    ...extraDeps,
  });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind to a TCP port');
  const base = `http://127.0.0.1:${address.port}`;
  return {
    async status(projectId: string, headers?: Record<string, string> | null) {
      const response = await fetch(`${base}/api/projects/${projectId}/collab/status`, {
        headers: headers === null
          ? {}
          : headers ?? {
              'x-od-workspace-id': context.workspaceId,
              'x-od-workspace-member-id': context.workspaceMemberId,
            },
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    },
  };
}

describe('collab runtime team share', () => {
  it('keeps publish callbacks scoped to every workspace sharing the same project', async () => {
    const onPublished = vi.fn();
    const publish = vi.fn(async (input: { principal?: { memberId?: string } }) => ({
      version: input.principal?.memberId === 'member-a' ? 11 : 22,
    }));
    runtime = createCollabRuntime({
      adapter: { publish },
      onPublished,
    });
    const projectId = 'shared-project';
    const workspaceA = {
      memberId: 'member-a',
      teamId: 'workspace-a',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };
    const workspaceB = {
      memberId: 'member-b',
      teamId: 'workspace-b',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };

    runtime.requestTeamShare(projectId, workspaceA);
    runtime.requestTeamShare(projectId, workspaceB);

    for (let i = 0; i < 40 && (publish.mock.calls.length < 2 || onPublished.mock.calls.length < 2); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((publish.mock.calls as unknown as Array<[Record<string, unknown>]>).map((call) => call[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId, principal: workspaceA }),
        expect.objectContaining({ projectId, principal: workspaceB }),
      ]),
    );
    expect(onPublished.mock.calls.map((call) => call[0]?.principal)).toEqual(
      expect.arrayContaining([workspaceA, workspaceB]),
    );
    expect(runtime.publishedVersion(projectId, workspaceA)).toBe(11);
    expect(runtime.publishedVersion(projectId, workspaceB)).toBe(22);
    expect(runtime.projectOwnerMemberId(projectId, workspaceA)).toBe('member-a');
    expect(runtime.projectOwnerMemberId(projectId, workspaceB)).toBe('member-b');

    publish.mockClear();
    onPublished.mockClear();
    runtime.scheduler.notifyChanged(projectId, 'save');
    runtime.scheduler.runBoundary(projectId);

    for (
      let i = 0;
      i < 40 &&
      (publish.mock.calls.length < 2 ||
        runtime.publishedVersion(projectId, workspaceA) === null ||
        runtime.publishedVersion(projectId, workspaceB) === null);
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((publish.mock.calls as unknown as Array<[Record<string, unknown>]>).map((call) => call[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId, reason: 'save', principal: workspaceA }),
        expect.objectContaining({ projectId, reason: 'save', principal: workspaceB }),
      ]),
    );
    expect(onPublished.mock.calls.map((call) => call[0]?.principal)).toEqual(
      expect.arrayContaining([workspaceA, workspaceB]),
    );
    expect(runtime.publishedVersion(projectId, workspaceA)).toBe(11);
    expect(runtime.publishedVersion(projectId, workspaceB)).toBe(22);
  });

  it('unshares only the requested workspace and keeps other workspace state live', async () => {
    const publish = vi.fn(async (input: { principal?: { memberId?: string } }) => ({
      version: input.principal?.memberId === 'member-a' ? 11 : 22,
    }));
    const unpublish = vi.fn(async () => undefined);
    const teamProjectCatalog = {
      upsert: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    runtime = createCollabRuntime({
      adapter: { publish, unpublish },
      teamProjectCatalog,
    });
    const projectId = 'shared-project';
    const workspaceA = {
      memberId: 'member-a',
      teamId: 'workspace-a',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };
    const workspaceB = {
      memberId: 'member-b',
      teamId: 'workspace-b',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };

    await runtime.requestTeamShare(projectId, workspaceA);
    await runtime.requestTeamShare(projectId, workspaceB);
    await runtime.requestTeamUnshare(projectId, workspaceA);

    expect(unpublish).toHaveBeenCalledWith({ projectId, principal: workspaceA });
    expect(teamProjectCatalog.remove).toHaveBeenCalledWith(projectId, workspaceA);
    expect(runtime.publishedVersion(projectId, workspaceA)).toBeNull();
    expect(runtime.projectSyncState(projectId, workspaceA)).toBe('local_only');
    expect(runtime.projectOwnerMemberId(projectId, workspaceA)).toBeNull();
    expect(runtime.publishedVersion(projectId, workspaceB)).toBe(22);
    expect(runtime.projectSyncState(projectId, workspaceB)).toBe('synced');
    expect(runtime.projectOwnerMemberId(projectId, workspaceB)).toBe('member-b');
    expect(runtime.publishedVersion(projectId)).toBe(22);
    expect(runtime.projectSyncState(projectId)).toBe('synced');

    publish.mockClear();
    runtime.scheduler.notifyChanged(projectId, 'save');
    runtime.scheduler.runBoundary(projectId);
    for (let i = 0; i < 40 && publish.mock.calls.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith({
      projectId,
      reason: 'save',
      principal: workspaceB,
    });
  });

  it('reports ordinary publish failures to every workspace sharing the same project', async () => {
    let failPublish = false;
    const onError = vi.fn();
    const publish = vi.fn(async (input: { principal?: { memberId?: string } }) => {
      if (failPublish) throw new Error('resource hub unavailable');
      return { version: input.principal?.memberId === 'member-a' ? 11 : 22 };
    });
    runtime = createCollabRuntime({
      adapter: { publish },
      onError,
    });
    const projectId = 'shared-project';
    const workspaceA = {
      memberId: 'member-a',
      teamId: 'workspace-a',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };
    const workspaceB = {
      memberId: 'member-b',
      teamId: 'workspace-b',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };

    runtime.requestTeamShare(projectId, workspaceA);
    runtime.requestTeamShare(projectId, workspaceB);

    for (
      let i = 0;
      i < 40 &&
      (publish.mock.calls.length < 2 ||
        runtime.publishedVersion(projectId, workspaceA) === null ||
        runtime.publishedVersion(projectId, workspaceB) === null);
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    publish.mockClear();
    onError.mockClear();

    failPublish = true;
    runtime.scheduler.notifyChanged(projectId, 'change');
    runtime.scheduler.runBoundary(projectId);

    for (
      let i = 0;
      i < 40 &&
      (onError.mock.calls.length < 2 ||
        runtime.projectSyncState(projectId, workspaceA) !== 'sync_failed' ||
        runtime.projectSyncState(projectId, workspaceB) !== 'sync_failed');
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(onError.mock.calls.map((call) => call[0]?.principal)).toEqual(
      expect.arrayContaining([workspaceA, workspaceB]),
    );
    expect(runtime.projectSyncState(projectId, workspaceA)).toBe('sync_failed');
    expect(runtime.projectSyncState(projectId, workspaceB)).toBe('sync_failed');
  });

  it('does not recreate a failed catalog row when a publish error arrives after unshare', async () => {
    let publishCalls = 0;
    const teamProjectCatalog = {
      upsert: vi.fn(async () => null),
      remove: vi.fn(async () => null),
    };
    const workspace = {
      memberId: 'wm-1',
      teamId: 'ws-1',
      role: 'member' as const,
      lifecycleState: 'active' as const,
    };
    runtime = createCollabRuntime({
      adapter: {
        publish: async () => {
          publishCalls += 1;
          if (publishCalls === 1) return { version: 1 };
          throw new Error('project directory removed after unshare');
        },
        unpublish: async () => {},
      },
      workspaceContext: fixedShareContextProvider(true),
      teamProjectCatalog,
    });

    await runtime.requestTeamShare('landing', workspace);
    for (let i = 0; i < 40 && teamProjectCatalog.upsert.mock.calls.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    teamProjectCatalog.upsert.mockClear();

    await runtime.requestTeamUnshare('landing', workspace);
    runtime.scheduler.notifyChanged('landing', 'save');
    runtime.scheduler.runBoundary('landing');
    for (let i = 0; i < 40 && teamProjectCatalog.upsert.mock.calls.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(runtime.projectSyncState('landing', workspace)).toBe('local_only');
    expect(teamProjectCatalog.upsert).not.toHaveBeenCalled();
  });

  it('never re-publishes a fully-unshared project when a stale file-watcher notification arrives after unshare', async () => {
    // Regression for "unshare silently reverts to shared" (recvpTXk3liiya):
    // the (since retired, Q7) publish watcher's chokidar subscription was
    // only torn down when the project was deleted locally, never when it was
    // merely unshared, so a file touched after the unshare still fired
    // `scheduler.notifyChanged`. The scheduler must stay safe against any
    // such late notification. Before the fix, the scheduler adapter found
    // no remaining principal for the project and fell through to publishing
    // it anyway under an unscoped resource id — durably re-sharing it for
    // the window before `onPublished`'s `unshared` guard noticed and issued
    // a compensating unpublish. A status read landing in that window saw the
    // project as shared again.
    const publish = vi.fn(async () => ({ version: 1 }));
    const unpublish = vi.fn(async () => undefined);
    runtime = createCollabRuntime({
      adapter: { publish, unpublish },
    });
    const projectId = 'stale-watcher-project';
    const workspace = {
      memberId: 'wm-1',
      teamId: 'ws-1',
      role: 'member' as const,
      lifecycleState: 'active' as const,
    };

    await runtime.requestTeamShare(projectId, workspace);
    expect(publish).toHaveBeenCalledTimes(1);

    await runtime.requestTeamUnshare(projectId, workspace);
    publish.mockClear();

    // Simulate a late scheduler notification arriving after unshare.
    runtime.scheduler.notifyChanged(projectId, 'file-change');
    runtime.scheduler.runBoundary(projectId);
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(publish).not.toHaveBeenCalled();
    expect(runtime.projectOwnerMemberId(projectId, workspace)).toBeNull();
    expect(runtime.projectSyncState(projectId, workspace)).toBe('local_only');
  });

  it('preserves existing sync state when rememberTeamShare only seeds ownership', () => {
    runtime = createCollabRuntime();
    const workspace = {
      memberId: 'member-a',
      teamId: 'workspace-a',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };
    runtime.rememberTeamShare('p1', workspace, 'sync_failed');
    runtime.rememberTeamShare('p1', workspace);
    expect(runtime.projectSyncState('p1', workspace)).toBe('sync_failed');
  });

  it('keeps team-project catalog resource ids scoped per workspace principal', async () => {
    const teamProjectCatalog = {
      list: vi.fn(),
      upsert: vi.fn(async () => null),
    };
    runtime = createCollabRuntime({
      teamProjectCatalog,
    });
    const projectId = 'landing';
    const workspaceA = {
      memberId: 'member-a',
      teamId: 'workspace-a',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };
    const workspaceB = {
      memberId: 'member-b',
      teamId: 'workspace-b',
      role: 'admin' as const,
      lifecycleState: 'active' as const,
    };

    runtime.requestTeamShare(projectId, workspaceA);
    runtime.requestTeamShare(projectId, workspaceB);

    for (let i = 0; i < 40 && teamProjectCatalog.upsert.mock.calls.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const resourceIds = (
      teamProjectCatalog.upsert.mock.calls as unknown as Array<[{
        resourceId?: string;
      }]>
    ).map((call) => call[0]?.resourceId);
    expect(resourceIds).toEqual(
      expect.arrayContaining([
        projectResourceIdFor(projectId, workspaceA),
        projectResourceIdFor(projectId, workspaceB),
      ]),
    );
    expect(projectResourceIdFor(projectId, workspaceA)).not.toBe(projectResourceIdFor(projectId, workspaceB));
  });

  it('writes project discovery metadata when publishing a team share through the runtime', async () => {
    const descriptor = {
      name: 'Electric Studio 2',
      skillId: 'deck-builder',
      designSystemId: 'ds-emerald',
      createdAt: 1719820800000,
      updatedAt: 1719907200000,
      metadata: { kind: 'deck', entryFile: 'index.html' },
    };
    const teamProjectCatalog = {
      upsert: vi.fn(async () => null),
    };
    const workspace = {
      memberId: 'member-owner',
      teamId: 'workspace-team',
      role: 'owner' as const,
      lifecycleState: 'active' as const,
    };
    runtime = createCollabRuntime({
      adapter: { publish: async () => ({ version: 1 }) },
      describeProject: () => descriptor,
      teamProjectCatalog,
    });

    await runtime.requestTeamShare('landing', workspace);
    for (let i = 0; i < 40 && teamProjectCatalog.upsert.mock.calls.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(teamProjectCatalog.upsert).toHaveBeenCalledWith(
      {
        projectId: 'landing',
        resourceId: projectResourceIdFor('landing', workspace),
        displayName: 'Electric Studio 2',
        syncState: 'synced',
        metadata: descriptor,
      },
      workspace,
    );
  });

  it('restores persisted team-share principals after runtime restart', async () => {
    const projectId = 'shared-after-restart';
    const workspace = {
      memberId: 'member-owner',
      teamId: 'workspace-restart',
      role: 'member' as const,
      lifecycleState: 'active' as const,
    };
    const initialPublish = vi.fn(async () => ({ version: 1 }));
    runtime = createCollabRuntime({
      adapter: { publish: initialPublish },
    });
    runtime.requestTeamShare(projectId, workspace);
    for (let i = 0; i < 40 && initialPublish.mock.calls.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    runtime.dispose();

    const publish = vi.fn(async () => ({ version: 2 }));
    runtime = createCollabRuntime({
      adapter: { publish },
    });
    runtime.rememberTeamShare(projectId, workspace, 'synced');

    expect(runtime.projectOwnerMemberId(projectId, workspace)).toBe('member-owner');
    runtime.scheduler.notifyChanged(projectId, 'change');
    runtime.scheduler.runBoundary(projectId);

    for (let i = 0; i < 40 && publish.mock.calls.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      projectId,
      principal: workspace,
    }));
  });

});

describe('GET /api/projects/:id/collab/status', () => {
  it('fails closed when workspace verification fails', async () => {
    const context = teamContext('workspace-status', 'member-status');
    const resolveOwnLineWriter = vi.fn(async () => true);
    const api = await startStatusServer(context, { resolveOwnLineWriter });

    const missing = await api.status('secret-project', null);
    expect(missing.status).toBe(403);
    expect(missing.body.error).toBe('WORKSPACE_PROJECT_STATUS_DENIED');

    const spoofed = await api.status('secret-project', {
      'x-od-workspace-id': 'workspace-spoofed',
      'x-od-workspace-member-id': 'member-spoofed',
    });
    expect(spoofed.status).toBe(403);
    expect(resolveOwnLineWriter).not.toHaveBeenCalled();
  });

  it('answers 503 retryable when the authority read throws', async () => {
    const context = teamContext('workspace-status', 'member-status');
    const api = await startStatusServer(context, {
      verifyWorkspaceReadRequest: async () => {
        throw new Error('directory down');
      },
    });
    const result = await api.status('p1');
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('WORKSPACE_AUTHORITY_UNAVAILABLE');
    expect(result.body.retryable).toBe(true);
  });

  it('reports local_only with no hub-lane fields for an unshared project', async () => {
    const api = await startStatusServer(teamContext('ws-1', 'wm-1'));
    const result = await api.status('p1');
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      publishedVersion: null,
      materializedVersion: null,
      syncState: 'local_only',
      ownerMemberId: null,
    });
  });

  it('carries the GitLab own-line answer and its read-only reason', async () => {
    const context = teamContext('ws-1', 'wm-1');
    const answers = new Map<string, unknown>([
      ['writer', true],
      ['reporter', { ownLineWriter: false, readOnlyReason: 'gitlab_role_below_developer', gitlabAccessLevel: 20 }],
      ['preparing', { ownLineWriter: false, readOnlyReason: 'repository_preparing', gitlabAccessLevel: 20 }],
    ]);
    const resolveOwnLineWriter = vi.fn(async (projectId: string) => answers.get(projectId) as never);
    const api = await startStatusServer(context, { resolveOwnLineWriter });

    expect((await api.status('writer')).body.ownLineWriter).toBe(true);
    const reporter = (await api.status('reporter')).body;
    expect(reporter.ownLineWriter).toBeUndefined();
    expect(reporter.readOnlyReason).toBe('gitlab_role_below_developer');
    expect(reporter.gitlabAccessLevel).toBe(20);
    const preparing = (await api.status('preparing')).body;
    expect(preparing.readOnlyReason).toBe('repository_preparing');
    expect(preparing.gitlabAccessLevel).toBeUndefined();
    expect(resolveOwnLineWriter).toHaveBeenCalledWith('writer', expect.anything(), {
      workspaceId: 'ws-1',
      workspaceMemberId: 'wm-1',
    });
  });

  it('reports a failed own-line lookup as not a writer', async () => {
    const api = await startStatusServer(teamContext('ws-1', 'wm-1'), {
      resolveOwnLineWriter: async () => {
        throw new Error('gitlab down');
      },
    });
    const result = await api.status('p1');
    expect(result.status).toBe(200);
    expect(result.body.ownLineWriter).toBeUndefined();
  });

  it('answers 404 for a revoked team mirror', async () => {
    const api = await startStatusServer(teamContext('ws-1', 'wm-1'), {
      isTeamProjectRevoked: (projectId) => projectId === 'gone',
    });
    expect((await api.status('gone')).status).toBe(404);
    expect((await api.status('kept')).status).toBe(200);
  });

  it('names the share owner on a later poll without holding the response open', async () => {
    const context = teamContext('ws-1', 'wm-viewer');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const resolveOwnerDisplayName = vi.fn(async () => {
      await gate;
      return { displayName: 'Owner Name', role: 'admin' as const };
    });
    const api = await startStatusServer(context, { resolveOwnerDisplayName });
    runtime!.rememberTeamShare('shared', {
      ...contextToResourceHubPrincipal(context)!,
      memberId: 'wm-owner',
    }, 'synced');

    const first = await api.status('shared');
    expect(first.body.ownerMemberId).toBe('wm-owner');
    expect(first.body.syncState).toBe('synced');
    expect(first.body.ownerDisplayName).toBeUndefined();
    release();
    await gate;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await api.status('shared');
    expect(second.body.ownerDisplayName).toBe('Owner Name');
    expect(second.body.ownerRole).toBe('admin');
    expect(resolveOwnerDisplayName).toHaveBeenCalledTimes(1);
  });
});
