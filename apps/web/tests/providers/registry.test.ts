import { afterEach, describe, expect, it, vi } from 'vitest';
import { advanceWorkspaceAccountGeneration } from '../../src/collab/workspace-identity';
import {
  buildWorkspacePermissions,
  type WorkspaceCollabContext,
} from '@open-design/contracts';

import {
  deleteDesignSystemDraft,
  uninstallDesignSystem,
  DesignSystemDeleteError,
  deletePreviewComment,
  createDesignSystemDraft,
  fetchAgentsStream,
  fetchDesignSystemsResult,
  fetchAppVersionInfo,
  fetchPluginExampleHtml,
  fetchPluginAssetText,
  fetchPluginPreviewHtml,
  fetchProjectDesignSystemPackageAudit,
  fetchProjectFiles,
  fetchProjectFileText,
  fetchLiveArtifacts,
  fetchSkillExample,
  invalidateProjectFilesCache,
  importSkill,
  installSkill,
  openFolderDialog,
  patchPreviewCommentSortKey,
  patchPreviewCommentStatus,
  uploadProjectFiles,
  upsertPreviewComment,
  fetchPreviewComments,
  PreviewCommentRequestError,
  writeProjectTextFileDetailed,
} from '../../src/providers/registry';

describe('skill operation diagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('preserves the top-level remote-install error code and status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: 'Skill download failed',
      code: 'FETCH_FAILED',
    }), { status: 502 })));

    await expect(installSkill({ source: 'github:owner/repo' })).resolves.toEqual({
      error: {
        code: 'FETCH_FAILED',
        message: 'Skill download failed',
        status: 502,
      },
    });
  });

  it('preserves a nested import error envelope', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'VALIDATION_FAILED', message: 'Invalid SKILL.md' },
    }), { status: 400 })));

    await expect(importSkill({ name: 'broken', body: 'broken' })).resolves.toEqual({
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Invalid SKILL.md',
        status: 400,
      },
    });
  });

  it('drops a syntactically valid but unknown import error code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'UPSTREAM_abc123', message: 'Unknown upstream failure' },
    }), { status: 503 })));

    await expect(importSkill({ name: 'broken', body: 'broken' })).resolves.toEqual({
      error: {
        message: 'Unknown upstream failure',
        status: 503,
      },
    });
  });
});

function personalWorkspaceContext(): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-personal',
    workspaceType: 'personal',
    workspaceMemberId: 'wm-1',
    role: 'owner',
    gitlabAccessLevel: 50,
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: buildWorkspacePermissions({ role: 'owner', gitlabAccessLevel: 50 as const, lifecycleState: 'active' }),
  };
}

function teamWorkspaceContext(): WorkspaceCollabContext {
  return {
    ...personalWorkspaceContext(),
    workspaceId: 'ws-team-a',
    workspaceType: 'team',
    workspaceMemberId: 'wm-team-a',
  };
}

function agentStreamResponse(text: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('design-system Workspace scope', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches the captured Workspace/member identity to catalog reads', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ designSystems: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const context = personalWorkspaceContext();

    await expect(fetchDesignSystemsResult(context)).resolves.toEqual({
      ok: true,
      designSystems: [],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(fetchMock).toHaveBeenCalledWith('/api/design-systems', {
      headers: expect.objectContaining({
        'x-od-workspace-id': context.workspaceId,
        'x-od-workspace-member-id': context.workspaceMemberId,
      }),
    });
  });

  it('preserves the permission code from a denied design-system delete', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      error: 'WORKSPACE_RESOURCE_MANAGE_DENIED',
    }), { status: 403, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const context = teamWorkspaceContext();

    await expect(deleteDesignSystemDraft('user:team-brand', context)).rejects.toEqual(
      expect.objectContaining<Partial<DesignSystemDeleteError>>({
        name: 'DesignSystemDeleteError',
        status: 403,
        code: 'WORKSPACE_RESOURCE_MANAGE_DENIED',
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith('/api/design-systems/user%3Ateam-brand', {
      method: 'DELETE',
      headers: expect.objectContaining({
        'x-od-workspace-id': context.workspaceId,
        'x-od-workspace-member-id': context.workspaceMemberId,
      }),
    });
  });

  it('materializes the exact team Workspace catalog before listing design systems', async () => {
    const context = teamWorkspaceContext();
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/workspace/design-systems/team') {
        return new Response(JSON.stringify({ ids: ['user:team-brand'] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        designSystems: [{
          id: 'user:team-brand',
          title: 'Team Brand',
          category: 'Custom',
          summary: 'Shared by the team.',
          swatches: [],
          surface: 'web',
          source: 'user',
          status: 'published',
          isEditable: true,
        }],
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDesignSystemsResult(context)).resolves.toMatchObject({
      ok: true,
      designSystems: [expect.objectContaining({ id: 'user:team-brand', teamShared: true })],
    });

    expect(calls).toEqual([
      '/api/workspace/design-systems/team',
      '/api/design-systems',
    ]);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/workspace/design-systems/team', {
      cache: 'no-store',
      headers: expect.objectContaining({
        'x-od-workspace-id': context.workspaceId,
        'x-od-workspace-member-id': context.workspaceMemberId,
      }),
    });
  });

  it('reuses an exact Team-index witness instead of materializing the same scope twice', async () => {
    const context = {
      ...teamWorkspaceContext(),
      workspaceId: 'ws-team-index-already-materialized',
      teamId: 'ws-team-index-already-materialized',
    };
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      return new Response(JSON.stringify({
        designSystems: [{
          id: 'user:already-materialized',
          title: 'Already Materialized',
          category: 'Custom',
          summary: 'The Team index was read by the caller.',
          source: 'user',
          status: 'published',
        }],
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDesignSystemsResult(context, {
      materializedTeamIds: ['user:already-materialized'],
    })).resolves.toMatchObject({
      ok: true,
      designSystems: [expect.objectContaining({
        id: 'user:already-materialized',
        teamShared: true,
      })],
    });

    expect(calls).toEqual(['/api/design-systems']);
  });

  it('forces a fresh Team materialization after a remote resource invalidation', async () => {
    const context = {
      ...teamWorkspaceContext(),
      workspaceId: 'ws-team-force-refresh',
    };
    let teamReadCount = 0;
    let sharedIds = ['user:old-team-brand'];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/workspace/design-systems/team') {
        teamReadCount += 1;
        return new Response(JSON.stringify({ ids: sharedIds }), { status: 200 });
      }
      return new Response(JSON.stringify({
        designSystems: [
          {
            id: 'user:old-team-brand',
            title: 'Old Team Brand',
            category: 'Custom',
            summary: 'Removed remotely.',
            source: 'user',
            status: 'published',
          },
          {
            id: 'user:new-team-brand',
            title: 'New Team Brand',
            category: 'Custom',
            summary: 'Shared remotely.',
            source: 'user',
            status: 'published',
          },
        ],
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDesignSystemsResult(context)).resolves.toMatchObject({
      ok: true,
      designSystems: [
        expect.objectContaining({ id: 'user:old-team-brand', teamShared: true }),
        expect.objectContaining({ id: 'user:new-team-brand' }),
      ],
    });

    sharedIds = ['user:new-team-brand'];
    await expect(fetchDesignSystemsResult(context, {
      forceTeamMaterialization: true,
    })).resolves.toMatchObject({
      ok: true,
      designSystems: [
        expect.not.objectContaining({ teamShared: true }),
        expect.objectContaining({ id: 'user:new-team-brand', teamShared: true }),
      ],
    });
    expect(teamReadCount).toBe(2);
  });

  it('does not merge two forced Team materializations inside the burst window', async () => {
    const context = {
      ...teamWorkspaceContext(),
      workspaceId: 'ws-team-two-rapid-mutations',
    };
    const teamA = deferred<Response>();
    const teamB = deferred<Response>();
    let teamReadCount = 0;
    const catalog = {
      designSystems: [
        { id: 'user:brand-a', title: 'A', source: 'user', status: 'published' },
        { id: 'user:brand-b', title: 'B', source: 'user', status: 'published' },
      ],
    };
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input) === '/api/workspace/design-systems/team') {
        teamReadCount += 1;
        return teamReadCount === 1 ? teamA.promise : teamB.promise;
      }
      return Promise.resolve(new Response(JSON.stringify(catalog), { status: 200 }));
    }));

    const resultA = fetchDesignSystemsResult(context, { forceTeamMaterialization: true });
    expect(teamReadCount).toBe(1);
    const resultB = fetchDesignSystemsResult(context, { forceTeamMaterialization: true });
    expect(teamReadCount).toBe(2);

    teamB.resolve(new Response(JSON.stringify({ ids: ['user:brand-b'] }), { status: 200 }));
    await expect(resultB).resolves.toMatchObject({
      ok: true,
      designSystems: [
        expect.not.objectContaining({ teamShared: true }),
        expect.objectContaining({ id: 'user:brand-b', teamShared: true }),
      ],
    });

    teamA.resolve(new Response(JSON.stringify({ ids: ['user:brand-a'] }), { status: 200 }));
    await expect(resultA).resolves.toMatchObject({
      ok: true,
      designSystems: [
        expect.objectContaining({ id: 'user:brand-a', teamShared: true }),
        expect.not.objectContaining({ teamShared: true }),
      ],
    });
  });

  it('keeps personal and official systems available when team materialization fails', async () => {
    const context = {
      ...teamWorkspaceContext(),
      workspaceId: 'ws-team-offline',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/workspace/design-systems/team') {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(JSON.stringify({
        designSystems: [{
          id: 'user:local-brand',
          title: 'Local Brand',
          category: 'Custom',
          summary: 'Still available.',
          swatches: [],
          surface: 'web',
          source: 'user',
          status: 'published',
          isEditable: true,
        }],
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDesignSystemsResult(context)).resolves.toMatchObject({
      ok: true,
      designSystems: [expect.objectContaining({
        id: 'user:local-brand',
      })],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('partitions team materialization when the Workspace changes', async () => {
    const contexts = [
      teamWorkspaceContext(),
      {
        ...teamWorkspaceContext(),
        workspaceId: 'ws-team-b',
        workspaceMemberId: 'wm-team-b',
      },
    ];
    const teamRequestHeaders: Array<{ workspaceId: string | null; memberId: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/workspace/design-systems/team') {
        const headers = new Headers(init?.headers);
        teamRequestHeaders.push({
          workspaceId: headers.get('x-od-workspace-id'),
          memberId: headers.get('x-od-workspace-member-id'),
        });
        return new Response(JSON.stringify({ ids: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ designSystems: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await Promise.all(contexts.map((context) => fetchDesignSystemsResult(context)));

    expect(teamRequestHeaders).toEqual([
      { workspaceId: 'ws-team-a', memberId: 'wm-team-a' },
      { workspaceId: 'ws-team-b', memberId: 'wm-team-b' },
    ]);
  });

  it('attaches the same identity to design-system creation', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({
        designSystem: {
          id: 'user:brand-a',
          title: 'Brand A',
          category: 'Custom',
          summary: '',
          swatches: [],
          surface: 'web',
          body: '# Brand A',
          source: 'user',
          status: 'draft',
          isEditable: true,
        },
      }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    const context = personalWorkspaceContext();

    await createDesignSystemDraft({ title: 'Brand A' }, context);

    expect(fetchMock).toHaveBeenCalledWith('/api/design-systems', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({
        'x-od-workspace-id': context.workspaceId,
        'x-od-workspace-member-id': context.workspaceMemberId,
      }),
    }));
  });

  it('collapses concurrent catalog reads for one identity into a single request', async () => {
    // Bootstrap, the workspace-identity effect and the home-route effect all
    // want the catalog on the same launch pass, and LibrarySection /
    // DesignSystemsSection / DesignSystemSwitchPicker each read it again as
    // they mount. Every one of those owns its own latest-wins bookkeeping, so
    // none can drop its read — but on the wire they are one request.
    const context = personalWorkspaceContext();
    const gate = deferred<Response>();
    let catalogReads = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input) === '/api/workspace/design-systems/team') {
        return Promise.resolve(new Response(JSON.stringify({ ids: [] }), { status: 200 }));
      }
      catalogReads += 1;
      return gate.promise;
    }));

    const reads = [
      fetchDesignSystemsResult(context),
      fetchDesignSystemsResult(context),
      fetchDesignSystemsResult(context),
    ];
    await vi.waitFor(() => expect(catalogReads).toBeGreaterThan(0));
    expect(catalogReads).toBe(1);

    gate.resolve(new Response(
      JSON.stringify({ designSystems: [{ id: 'user:brand', title: 'Brand', source: 'user', status: 'published' }] }),
      { status: 200 },
    ));
    for (const read of reads) {
      await expect(read).resolves.toMatchObject({
        ok: true,
        designSystems: [expect.objectContaining({ id: 'user:brand' })],
      });
    }
  });

  it('re-reads the catalog for a read issued after the previous one settled', async () => {
    // Single-flight ONLY: several call sites exist precisely to observe a
    // change that just happened out of band — returning home re-reads so an
    // in-project brand extraction shows up. Sharing a settled answer for even
    // a second would hand those reads the state they were fired to replace.
    const context = personalWorkspaceContext();
    let catalogReads = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input) === '/api/workspace/design-systems/team') {
        return Promise.resolve(new Response(JSON.stringify({ ids: [] }), { status: 200 }));
      }
      catalogReads += 1;
      return Promise.resolve(new Response(JSON.stringify({ designSystems: [] }), { status: 200 }));
    }));

    await fetchDesignSystemsResult(context);
    await fetchDesignSystemsResult(context);
    expect(catalogReads).toBe(2);
  });

  it('starts a fresh catalog read when a local mutation lands mid-flight', async () => {
    // Review catch. `DesignSystemsTab` awaits `deleteDesignSystemDraft` (and
    // `updateDesignSystemDraft` for publish/unpublish) and then calls its plain
    // `onSystemsRefresh()` — no `forceTeamMaterialization`, because nothing
    // remote changed. That refresh is precisely the caller that must not join a
    // GET issued before the mutation: `ttl = 0` stops settled-result reuse, not
    // in-flight joining, so the tab would commit the pre-mutation rows and leave
    // the deleted system on screen.
    const context = personalWorkspaceContext();
    const pending = deferred<Response>();
    let rows = [{ id: 'user:doomed', title: 'Doomed', source: 'user', status: 'published' }];
    let catalogGets = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/workspace/design-systems/team') {
        return Promise.resolve(new Response(JSON.stringify({ ids: [] }), { status: 200 }));
      }
      if ((init?.method ?? 'GET') === 'DELETE') {
        rows = [];
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      catalogGets += 1;
      if (catalogGets === 1) return pending.promise;
      return Promise.resolve(new Response(JSON.stringify({ designSystems: rows }), { status: 200 }));
    }));

    const inFlightBeforeMutation = fetchDesignSystemsResult(context);
    await vi.waitFor(() => expect(catalogGets).toBe(1));
    await expect(deleteDesignSystemDraft('user:doomed', context)).resolves.toBeTruthy();

    const afterMutation = fetchDesignSystemsResult(context);
    pending.resolve(new Response(
      JSON.stringify({ designSystems: [{ id: 'user:doomed', title: 'Doomed', source: 'user', status: 'published' }] }),
      { status: 200 },
    ));

    await expect(afterMutation).resolves.toMatchObject({ ok: true, designSystems: [] });
    await inFlightBeforeMutation;
  });

  it('starts a fresh catalog read after an uninstall, including on an empty 204', async () => {
    // `uninstallDesignSystem` sends the same `DELETE /api/design-systems/:id` as
    // the draft-delete helper, so it is a catalog mutation and the generation
    // must advance for it too. It has no callers today; the spec exists so the
    // invariant holds the moment one is wired up.
    //
    // The 204 is the load-bearing half: the function used to `await resp.json()`
    // before checking `resp.ok`, so an empty success body threw straight into
    // the catch and the success path — and therefore any bump placed on it —
    // was unreachable.
    const context = personalWorkspaceContext();
    const pending = deferred<Response>();
    let rows = [{ id: 'user:installed', title: 'Installed', source: 'user', status: 'published' }];
    let catalogGets = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/workspace/design-systems/team') {
        return Promise.resolve(new Response(JSON.stringify({ ids: [] }), { status: 200 }));
      }
      if ((init?.method ?? 'GET') === 'DELETE') {
        rows = [];
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      catalogGets += 1;
      if (catalogGets === 1) return pending.promise;
      return Promise.resolve(new Response(JSON.stringify({ designSystems: rows }), { status: 200 }));
    }));

    const inFlightBeforeMutation = fetchDesignSystemsResult(context);
    await vi.waitFor(() => expect(catalogGets).toBe(1));
    await expect(uninstallDesignSystem('user:installed', context)).resolves.toEqual({ ok: true });

    const afterMutation = fetchDesignSystemsResult(context);
    pending.resolve(new Response(
      JSON.stringify({ designSystems: [{ id: 'user:installed', title: 'Installed', source: 'user', status: 'published' }] }),
      { status: 200 },
    ));

    await expect(afterMutation).resolves.toMatchObject({ ok: true, designSystems: [] });
    await inFlightBeforeMutation;
  });

  it('starts a fresh catalog read when the caller brings a newer Team witness', async () => {
    // Review catch, and a regression this PR introduced: before coalescing, this
    // path always made its own catalog request.
    //
    // `DesignSystemsTab.refreshTeamShared` passes `materializedTeamIds` — never
    // `forceTeamMaterialization` — and it only does so when the fresh `/team`
    // read disagrees with the catalog it holds, or right after a share/unshare
    // (`refreshSystems: true`). So supplying that witness always means "what I
    // hold is out of date", and joining a catalog GET issued before the
    // share/unshare would omit the newly shared system or keep a retired mirror.
    const context = teamWorkspaceContext();
    const pending = deferred<Response>();
    let catalogGets = 0;
    const rowsAfterShare = [
      { id: 'user:brand', title: 'Brand', source: 'user', status: 'published' },
      { id: 'user:newly-shared', title: 'Newly shared', source: 'user', status: 'published' },
    ];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/workspace/design-systems/team') {
        // Must not be reached: the caller already has the witness.
        return Promise.resolve(new Response(JSON.stringify({ ids: [] }), { status: 200 }));
      }
      catalogGets += 1;
      if (catalogGets === 1) return pending.promise;
      return Promise.resolve(new Response(JSON.stringify({ designSystems: rowsAfterShare }), { status: 200 }));
    }));

    const issuedBeforeShare = fetchDesignSystemsResult(context);
    await vi.waitFor(() => expect(catalogGets).toBe(1));

    const afterShare = fetchDesignSystemsResult(context, {
      materializedTeamIds: ['user:newly-shared'],
    });
    pending.resolve(new Response(
      JSON.stringify({ designSystems: [{ id: 'user:brand', title: 'Brand', source: 'user', status: 'published' }] }),
      { status: 200 },
    ));

    await expect(afterShare).resolves.toMatchObject({
      ok: true,
      designSystems: [
        expect.objectContaining({ id: 'user:brand' }),
        expect.objectContaining({ id: 'user:newly-shared', teamShared: true }),
      ],
    });
    await issuedBeforeShare;
  });

  it('never lets a pre-account-boundary catalog read answer a post-boundary one', async () => {
    // A sign-out/sign-in cycle can leave every context field identical while the
    // authority behind them has changed — that is exactly why the app keys the
    // catalog on [accountGeneration, workspaceIdentity] and the team-project
    // catalog carries a request generation. `ttl = 0` does not cover this: it
    // disables settled-result reuse, but a post-boundary reader could still JOIN
    // the promise of a request issued before the boundary and adopt its answer.
    const context = personalWorkspaceContext();
    const gates: Array<ReturnType<typeof deferred<Response>>> = [];
    let catalogReads = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input) === '/api/workspace/design-systems/team') {
        return Promise.resolve(new Response(JSON.stringify({ ids: [] }), { status: 200 }));
      }
      catalogReads += 1;
      const gate = deferred<Response>();
      gates.push(gate);
      return gate.promise;
    }));

    const beforeBoundary = fetchDesignSystemsResult(context);
    await vi.waitFor(() => expect(catalogReads).toBe(1));

    advanceWorkspaceAccountGeneration('account-boundary');

    const afterBoundary = fetchDesignSystemsResult(context);
    await vi.waitFor(() => expect(catalogReads).toBe(2));

    for (const gate of gates) {
      gate.resolve(new Response(JSON.stringify({ designSystems: [] }), { status: 200 }));
    }
    await Promise.all([beforeBoundary, afterBoundary]);
  });

  it('never lets a pre-boundary Team witness decorate a post-boundary catalog', async () => {
    // The catalog key carries the account generation, but the Team-index read it
    // awaits first did not. A `/team` request still in flight across a
    // sign-out/sign-in would be joined by the post-boundary caller, so the fresh
    // catalog got decorated with the previous account's Team-share flags — the
    // account-boundary guarantee held for the rows and not for the flags.
    const context = teamWorkspaceContext();
    const firstTeamRead = deferred<Response>();
    let teamReads = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input) === '/api/workspace/design-systems/team') {
        teamReads += 1;
        if (teamReads === 1) return firstTeamRead.promise;
        return Promise.resolve(new Response(JSON.stringify({ ids: ['user:b'] }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({
        designSystems: [
          { id: 'user:a', title: 'A', source: 'user', status: 'published' },
          { id: 'user:b', title: 'B', source: 'user', status: 'published' },
        ],
      }), { status: 200 }));
    }));

    const beforeBoundary = fetchDesignSystemsResult(context);
    await vi.waitFor(() => expect(teamReads).toBe(1));

    advanceWorkspaceAccountGeneration('team-witness-boundary');

    const afterBoundary = fetchDesignSystemsResult(context);
    await vi.waitFor(() => expect(teamReads).toBe(2));

    firstTeamRead.resolve(new Response(JSON.stringify({ ids: ['user:a'] }), { status: 200 }));

    await expect(afterBoundary).resolves.toMatchObject({
      ok: true,
      designSystems: [
        expect.not.objectContaining({ teamShared: true }),
        expect.objectContaining({ id: 'user:b', teamShared: true }),
      ],
    });
    await beforeBoundary;
  });

  it('never lets a headerless catalog read answer a Workspace-scoped one', async () => {
    // A read issued before `/api/workspace/context` settles carries no identity
    // headers, and `/api/design-systems` is fail-closed on a missing scope — it
    // is a different, smaller catalog, not a cheaper copy of the scoped answer.
    const context = personalWorkspaceContext();
    const scopedIds: string[] = [];
    let headerlessReads = 0;
    // Each read gets its own Response: a shared body can only be read once, so
    // reusing one would hide a join behind a parse error instead of a count.
    const gates: Array<ReturnType<typeof deferred<Response>>> = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/workspace/design-systems/team') {
        return Promise.resolve(new Response(JSON.stringify({ ids: [] }), { status: 200 }));
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const workspaceId = headers['x-od-workspace-id'];
      if (workspaceId) scopedIds.push(workspaceId);
      else headerlessReads += 1;
      const gate = deferred<Response>();
      gates.push(gate);
      return gate.promise;
    }));

    const headerless = fetchDesignSystemsResult(null);
    const scoped = fetchDesignSystemsResult(context);
    await vi.waitFor(() => expect(headerlessReads + scopedIds.length).toBe(2));
    expect(headerlessReads).toBe(1);
    expect(scopedIds).toEqual([context.workspaceId]);

    for (const gate of gates) {
      gate.resolve(new Response(JSON.stringify({ designSystems: [] }), { status: 200 }));
    }
    await Promise.all([headerless, scoped]);
  });

});

describe('fetchAgentsStream', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('collects streamed agents only after the terminal done event', async () => {
    const agent = {
      id: 'codex',
      name: 'Codex CLI',
      bin: 'codex',
      available: true,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => agentStreamResponse(
        `event: agent\ndata: ${JSON.stringify(agent)}\n\n` +
          'event: done\ndata: {}\n\n',
      )),
    );
    const onAgent = vi.fn();

    await expect(fetchAgentsStream({ onAgent })).resolves.toEqual([agent]);
    expect(onAgent).toHaveBeenCalledWith(agent);
  });

  it('throws when the stream emits an error event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => agentStreamResponse(
        'event: error\ndata: {"error":"agent probe failed"}\n\n',
      )),
    );

    await expect(fetchAgentsStream({ onAgent: vi.fn() }))
      .rejects.toThrow('agent probe failed');
  });

  it('throws when the stream closes before the terminal done event', async () => {
    const agent = {
      id: 'codex',
      name: 'Codex CLI',
      bin: 'codex',
      available: true,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => agentStreamResponse(
        `event: agent\ndata: ${JSON.stringify(agent)}\n\n`,
      )),
    );

    await expect(fetchAgentsStream({ onAgent: vi.fn() }))
      .rejects.toThrow('agents stream ended before done');
  });
});

describe('fetchAppVersionInfo', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns version info from the daemon response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({
        version: { version: '1.2.3', channel: 'beta', packaged: true, platform: 'darwin', arch: 'arm64' },
      }), { status: 200 })),
    );

    await expect(fetchAppVersionInfo()).resolves.toEqual({
      version: '1.2.3',
      channel: 'beta',
      packaged: true,
      platform: 'darwin',
      arch: 'arm64',
    });
  });

  it('returns null when version info is unavailable or malformed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ version: { version: '1.2.3' } }), { status: 200 })),
    );

    await expect(fetchAppVersionInfo()).resolves.toBeNull();
  });
});

describe('fetchProjectFiles after an external write', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const file = (name: string) => ({
    name, path: name, kind: 'image', mime: 'image/png', size: 1, mtime: 1,
  });
  const response = (files: ReturnType<typeof file>[]) => Response.json({ files });

  it.each([0, 249])('replaces a settled forced snapshot after a write %ims later', async (elapsed) => {
    vi.useFakeTimers();
    const before = [file('before.png')];
    const after = [...before, file('generated.png')];
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(before))
      .mockResolvedValueOnce(response(after));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchProjectFiles('post-write-settled', { fresh: true })).resolves.toEqual(before);
    await vi.advanceTimersByTimeAsync(elapsed);
    await expect(fetchProjectFiles('post-write-settled', {
      fresh: true, afterChange: true, requireAuthoritative: true,
    })).resolves.toEqual(after);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fences an older in-flight read and shares the post-write request with ordinary readers', async () => {
    vi.useFakeTimers();
    const before = [file('before.png')];
    const after = [...before, file('generated.png')];
    const oldResponse = deferred<Response>();
    const newResponse = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => oldResponse.promise)
      .mockImplementationOnce(() => newResponse.promise);
    vi.stubGlobal('fetch', fetchMock);

    const earlier = fetchProjectFiles('post-write-inflight', { fresh: true });
    await vi.advanceTimersByTimeAsync(95);
    const completion = fetchProjectFiles('post-write-inflight', {
      fresh: true, afterChange: true, requireAuthoritative: true,
    });
    const ordinary = fetchProjectFiles('post-write-inflight');
    newResponse.resolve(response(after));
    oldResponse.resolve(response(before));

    await expect(Promise.all([earlier, completion, ordinary])).resolves.toEqual([after, after, after]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries an overtaken write-boundary read without declaring another write', async () => {
    vi.useFakeTimers();
    const firstFiles = [file('first.png')];
    const latestFiles = [...firstFiles, file('second.png')];
    const firstResponse = deferred<Response>();
    const latestResponse = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce(() => latestResponse.promise)
      // A retry that mistakenly declares another write still settles, but its
      // extra network request is rejected by the count below.
      .mockImplementation(async () => response(latestFiles));
    vi.stubGlobal('fetch', fetchMock);

    const first = fetchProjectFiles('post-write-overtaken', { fresh: true, afterChange: true });
    await vi.advanceTimersByTimeAsync(1);
    const second = fetchProjectFiles('post-write-overtaken', { fresh: true, afterChange: true });
    latestResponse.resolve(response(latestFiles));
    await Promise.resolve();
    firstResponse.resolve(response(firstFiles));

    await expect(Promise.all([first, second])).resolves.toEqual([latestFiles, latestFiles]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('preserves ordinary and broadcast-forced concurrent read coalescing', async () => {
    vi.useFakeTimers();
    const files = [file('shared.png')];
    const gate = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>(() => gate.promise);
    vi.stubGlobal('fetch', fetchMock);

    const readers = [
      fetchProjectFiles('post-write-burst', { fresh: true }),
      fetchProjectFiles('post-write-burst', { fresh: true }),
      fetchProjectFiles('post-write-burst'),
    ];
    gate.resolve(response(files));
    await expect(Promise.all(readers)).resolves.toEqual([files, files, files]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('invalidates only the written project and Workspace authority', async () => {
    vi.useFakeTimers();
    const workspaceA = personalWorkspaceContext();
    const workspaceB = { ...workspaceA, workspaceId: 'ws-other', workspaceMemberId: 'wm-other' };
    const before = [file('before.png')];
    const after = [...before, file('generated.png')];
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(before))
      .mockResolvedValueOnce(response(before))
      .mockResolvedValueOnce(response(before))
      .mockResolvedValueOnce(response(after));
    vi.stubGlobal('fetch', fetchMock);

    await fetchProjectFiles('post-write-scoped', { workspaceContext: workspaceA, fresh: true });
    await fetchProjectFiles('post-write-scoped', { workspaceContext: workspaceB, fresh: true });
    await fetchProjectFiles('post-write-other-project', { workspaceContext: workspaceA, fresh: true });
    await expect(fetchProjectFiles('post-write-scoped', {
      workspaceContext: workspaceA, fresh: true, afterChange: true,
    })).resolves.toEqual(after);
    await expect(fetchProjectFiles('post-write-scoped', { workspaceContext: workspaceB })).resolves.toEqual(before);
    await expect(fetchProjectFiles('post-write-other-project', { workspaceContext: workspaceA })).resolves.toEqual(before);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('fetchProjectFiles', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('bypasses the HTTP cache for dynamic project file lists', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ files: [] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchProjectFiles('project-dynamic-list', { fresh: true }))
      .resolves.toEqual([]);

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/project-dynamic-list/files',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('does not make a foreground reopen join a cancellable background read', async () => {
    const files = [{
      name: 'index.html',
      path: 'index.html',
      kind: 'html',
      mtime: 1,
      size: 1,
      mime: 'text/html',
    }];
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce((_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ files }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const background = fetchProjectFiles('project-reopen', {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    const foreground = fetchProjectFiles('project-reopen');

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await expect(background).resolves.toEqual([]);
    await expect(foreground).resolves.toEqual(files);
  });

  it('rejects an HTTP failure instead of publishing a non-authoritative empty list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'temporarily unavailable' } }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    )));

    await expect(fetchProjectFiles('project-http-failure', {
      fresh: true,
      requireAuthoritative: true,
    }))
      .rejects.toThrow('Project files request failed (503)');
  });

  it('rejects a network failure instead of publishing a non-authoritative empty list', async () => {
    const networkError = new TypeError('Failed to fetch');
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw networkError;
    }));

    await expect(fetchProjectFiles('project-network-failure', {
      fresh: true,
      requireAuthoritative: true,
    }))
      .rejects.toBe(networkError);
  });

  it('preserves the historical empty fallback when strict authority is not requested', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchProjectFiles('project-default-http-failure', { fresh: true }))
      .resolves.toEqual([]);
    await expect(fetchProjectFiles('project-default-network-failure', { fresh: true }))
      .resolves.toEqual([]);
  });

  it('still accepts an authoritative successful empty file list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ files: [] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));

    await expect(fetchProjectFiles('project-authoritative-empty', { fresh: true }))
      .resolves.toEqual([]);
  });

  it('re-reads after a successful mutation overtakes an in-flight file list', async () => {
    const workspaceContext = personalWorkspaceContext();
    const staleFiles = [{
      name: 'stale.html',
      path: 'stale.html',
      kind: 'html',
      mtime: 1,
      size: 1,
      mime: 'text/html',
    }];
    const freshFiles = [{
      name: 'fresh.html',
      path: 'fresh.html',
      kind: 'html',
      mtime: 2,
      size: 2,
      mime: 'text/html',
    }];
    let resolveStaleRead!: (response: Response) => void;
    const staleRead = new Promise<Response>((resolve) => {
      resolveStaleRead = resolve;
    });
    let fileListReads = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === '/api/projects/project-mutation-race/files') {
        fileListReads += 1;
        if (fileListReads === 1) return staleRead;
        return new Response(JSON.stringify({ files: freshFiles }), { status: 200 });
      }
      if (url === '/api/projects/project-mutation-race/upload' && init?.method === 'POST') {
        return new Response(JSON.stringify({
          files: [{ name: 'fresh.html', path: 'fresh.html', size: 2 }],
        }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const initialRead = fetchProjectFiles('project-mutation-race', { workspaceContext });
    await vi.waitFor(() => expect(fileListReads).toBe(1));

    const upload = new File(['ok'], 'fresh.html', { type: 'text/html' });
    await expect(
      uploadProjectFiles('project-mutation-race', [upload], undefined, workspaceContext),
    ).resolves.toMatchObject({ uploaded: [{ path: 'fresh.html' }], failed: [] });

    resolveStaleRead(new Response(JSON.stringify({ files: staleFiles }), { status: 200 }));

    await expect(initialRead).resolves.toEqual(freshFiles);
    expect(fileListReads).toBe(2);
  });

  it('re-reads after an external file event invalidates settled and in-flight scoped lists', async () => {
    const workspaceContext = personalWorkspaceContext();
    const firstFiles = [{
      name: 'first.html',
      path: 'first.html',
      kind: 'html',
      mtime: 1,
      size: 1,
      mime: 'text/html',
    }];
    const staleFiles = [{
      name: 'stale.html',
      path: 'stale.html',
      kind: 'html',
      mtime: 2,
      size: 2,
      mime: 'text/html',
    }];
    const freshFiles = [{
      name: 'fresh.html',
      path: 'fresh.html',
      kind: 'html',
      mtime: 3,
      size: 3,
      mime: 'text/html',
    }];
    let resolveStaleRead!: (response: Response) => void;
    const staleRead = new Promise<Response>((resolve) => {
      resolveStaleRead = resolve;
    });
    let fileListReads = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toBe('/api/projects/project-event-race/files');
      fileListReads += 1;
      if (fileListReads === 1) {
        return new Response(JSON.stringify({ files: firstFiles }), { status: 200 });
      }
      if (fileListReads === 2) return staleRead;
      return new Response(JSON.stringify({ files: freshFiles }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchProjectFiles('project-event-race', { workspaceContext }))
      .resolves.toEqual(firstFiles);
    await expect(fetchProjectFiles('project-event-race', { workspaceContext }))
      .resolves.toEqual(firstFiles);
    expect(fileListReads).toBe(1);

    invalidateProjectFilesCache('project-event-race', workspaceContext);
    const invalidatedRead = fetchProjectFiles('project-event-race', { workspaceContext });
    await vi.waitFor(() => expect(fileListReads).toBe(2));

    invalidateProjectFilesCache('project-event-race', workspaceContext);
    resolveStaleRead(new Response(JSON.stringify({ files: staleFiles }), { status: 200 }));

    await expect(invalidatedRead).resolves.toEqual(freshFiles);
    expect(fileListReads).toBe(3);
  });

  it('keeps ordinary live-artifact reads independent from cancellable card scans', async () => {
    const artifacts = [{
      id: 'artifact-1',
      projectId: 'project-reopen',
      name: 'Dashboard',
      createdAt: 1,
      updatedAt: 2,
    }];
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce((_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ liveArtifacts: artifacts }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const background = fetchLiveArtifacts('project-reopen', {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    const foreground = fetchLiveArtifacts('project-reopen');

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await expect(background).resolves.toEqual([]);
    await expect(foreground).resolves.toEqual(artifacts);
  });
});

describe('writeProjectTextFileDetailed', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('surfaces daemon save errors instead of collapsing them to null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({
        error: { code: 'ARTIFACT_REGRESSION', message: 'new artifact is smaller than the prior version' },
      }), { status: 422, headers: { 'Content-Type': 'application/json' } })),
    );

    await expect(writeProjectTextFileDetailed('project-1', 'preview.html', '<html></html>')).resolves.toEqual({
      ok: false,
      status: 422,
      code: 'ARTIFACT_REGRESSION',
      message: 'new artifact is smaller than the prior version',
    });
  });

  it('attaches workspace identity headers when a workspace context is passed', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ file: { name: 'preview.html', path: 'preview.html', size: 0, mtime: 0 } }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await writeProjectTextFileDetailed(
      'project-1',
      'preview.html',
      '<html></html>',
      undefined,
      personalWorkspaceContext(),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/project-1/files',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'x-od-workspace-id': 'ws-personal',
          'x-od-workspace-member-id': 'wm-1',
        }),
      }),
    );
  });

  it('omits workspace headers when there is no workspace context (legacy local mode)', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ file: { name: 'preview.html', path: 'preview.html', size: 0, mtime: 0 } }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await writeProjectTextFileDetailed('project-1', 'preview.html', '<html></html>');

    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });
});

// A minimal PreviewCommentTarget — only the fields the contract requires,
// the values themselves are irrelevant to the header-attachment behavior
// under test here.
const PREVIEW_COMMENT_TARGET = {
  filePath: 'index.html',
  elementId: 'el-1',
  selector: '#el-1',
  label: 'Hero',
  text: '',
  position: { x: 0, y: 0, width: 10, height: 10 },
  htmlHint: '<div>hero</div>',
};

function previewCommentResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      comment: {
        id: 'cmt_1',
        projectId: 'project-1',
        conversationId: 'conv-1',
        ...PREVIEW_COMMENT_TARGET,
        note: 'hi',
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
      },
    }),
    { status: 200 },
  );
}

describe('upsertPreviewComment', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // recvq5BVsolIxi follow-up: this call used to omit `x-od-workspace-*`
  // entirely, so a team-bound project's daemon-side
  // `enforceCommentWorkspaceMutation` gate 401'd with
  // `WORKSPACE_CONTEXT_REQUIRED` on every real click — silently, since the
  // caller collapsed any non-ok response to `null`. Reproduced against the
  // real dogfood daemon via curl before this fix landed.
  it('attaches workspace identity headers when a workspace context is passed', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => previewCommentResponse());
    vi.stubGlobal('fetch', fetchMock);

    await upsertPreviewComment(
      'project-1',
      'conv-1',
      { target: PREVIEW_COMMENT_TARGET, note: 'hi' },
      personalWorkspaceContext(),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/project-1/conversations/conv-1/comments',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'x-od-workspace-id': 'ws-personal',
          'x-od-workspace-member-id': 'wm-1',
        }),
      }),
    );
  });

  it('omits workspace headers when there is no workspace context (legacy local mode)', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => previewCommentResponse());
    vi.stubGlobal('fetch', fetchMock);

    await upsertPreviewComment('project-1', 'conv-1', { target: PREVIEW_COMMENT_TARGET, note: 'hi' });

    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });
});

describe('preview comment scoped mutations', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches workspace identity headers to status updates', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => previewCommentResponse());
    vi.stubGlobal('fetch', fetchMock);

    await patchPreviewCommentStatus(
      'project-1',
      'conv-1',
      'cmt_1',
      'applying',
      personalWorkspaceContext(),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/project-1/conversations/conv-1/comments/cmt_1',
      expect.objectContaining({
        method: 'PATCH',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'x-od-workspace-id': 'ws-personal',
          'x-od-workspace-member-id': 'wm-1',
        }),
      }),
    );
  });

  it('attaches workspace identity headers to deletes', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ ok: true }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await deletePreviewComment(
      'project-1',
      'conv-1',
      'cmt_1',
      personalWorkspaceContext(),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/project-1/conversations/conv-1/comments/cmt_1',
      expect.objectContaining({
        method: 'DELETE',
        headers: expect.objectContaining({
          'x-od-workspace-id': 'ws-personal',
          'x-od-workspace-member-id': 'wm-1',
        }),
      }),
    );
  });
});

describe('patchPreviewCommentSortKey', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches workspace identity headers when a workspace context is passed', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => previewCommentResponse({ sortKey: 42 }));
    vi.stubGlobal('fetch', fetchMock);

    await patchPreviewCommentSortKey('project-1', 'conv-1', 'cmt_1', 42, personalWorkspaceContext());

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/project-1/conversations/conv-1/comments/cmt_1/reorder',
      expect.objectContaining({
        method: 'PATCH',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'x-od-workspace-id': 'ws-personal',
          'x-od-workspace-member-id': 'wm-1',
        }),
      }),
    );
  });

  it('omits workspace headers when there is no workspace context (legacy local mode)', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => previewCommentResponse({ sortKey: 42 }));
    vi.stubGlobal('fetch', fetchMock);

    await patchPreviewCommentSortKey('project-1', 'conv-1', 'cmt_1', 42);

    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });
});

describe('openFolderDialog', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps the legacy fail-soft behavior unless throwOnError is requested', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(
        JSON.stringify({ error: 'Could not open folder picker: zenity is not installed' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      )),
    );

    await expect(openFolderDialog()).resolves.toBeNull();
  });

  it('throws daemon picker messages when throwOnError is requested', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(
        JSON.stringify({ error: 'Could not open folder picker: zenity is not installed' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      )),
    );

    await expect(openFolderDialog({ throwOnError: true }))
      .rejects.toThrow('Could not open folder picker: zenity is not installed');
  });
});

describe('fetchSkillExample', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // Regression coverage for nexu-io/open-design#897. Skills declared with
  // a non-html `od.preview.type` ship no fetchable HTML — the daemon's
  // /example endpoint only resolves HTML files and 404s for everything
  // else, which left the gallery stuck on a misleading "Couldn't load
  // this example. The example HTML failed to fetch." state. The dispatch
  // now short-circuits at the data layer so the modal can render a calm
  // "no shipped preview" placeholder without firing a doomed network
  // call.
  it('short-circuits without a fetch when previewType is not html', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSkillExample('hatch-pet', 'image')).resolves.toEqual({
      unavailable: true,
      kind: 'image',
    });
    await expect(
      fetchSkillExample('dcf-valuation', 'markdown'),
    ).resolves.toEqual({ unavailable: true, kind: 'markdown' });

    // The doomed-call is the bug we're fixing — assert no network call
    // was made for either non-html dispatch.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to html fetch when previewType is omitted (legacy callers)', async () => {
    const fetchMock = vi.fn(
      async () => new Response('<html><body>ok</body></html>', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSkillExample('blog-post')).resolves.toEqual({
      html: '<html><body>ok</body></html>',
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/skills/blog-post/example');
  });

  it('treats missing html previews as unavailable instead of an error', async () => {
    const fetchMock = vi.fn(
      async () => new Response('not found', { status: 404 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSkillExample('design-brief', 'html')).resolves.toEqual({
      unavailable: true,
      kind: 'html',
    });
    // Confirm the dispatch did call through to the daemon for the html
    // path (i.e. the short-circuit above only catches non-html types).
    expect(fetchMock).toHaveBeenCalledWith('/api/skills/design-brief/example');
  });

  it('forwards real html preview fetch failures as discriminated errors', async () => {
    const fetchMock = vi.fn(
      async () => new Response('server error', { status: 500 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSkillExample('design-brief', 'html')).resolves.toEqual({
      error: 'HTTP 500',
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/skills/design-brief/example');
  });
});

// Plugin previews use the same daemon contract as skill examples (the
// daemon returns 404 when the manifest declares a preview entry but no
// file ships at that path). Skills already map that 404 to
// { unavailable: true, kind: 'html' } per #897 so the modal renders a
// calm "no shipped preview" placeholder instead of "Couldn't load this
// example. The example HTML failed to fetch." Plugins lacked the
// symmetric treatment, so bundled plugins like `example-live-artifact`
// surfaced the misleading error from the Home Community grid even
// though the catalog simply ships no example HTML for that plugin.
describe('fetchPluginPreviewHtml', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('treats missing previews as unavailable instead of an error', async () => {
    const fetchMock = vi.fn(
      async () => new Response('preview not found', { status: 404 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchPluginPreviewHtml('example-live-artifact'),
    ).resolves.toEqual({ unavailable: true, kind: 'html' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/plugins/example-live-artifact/preview',
    );
  });

  it('forwards real preview fetch failures as discriminated errors', async () => {
    const fetchMock = vi.fn(
      async () => new Response('server error', { status: 500 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchPluginPreviewHtml('example-live-artifact'),
    ).resolves.toEqual({ error: 'HTTP 500' });
  });

  it('returns html on success', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('<html><body>preview</body></html>', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchPluginPreviewHtml('example-live-artifact'),
    ).resolves.toEqual({ html: '<html><body>preview</body></html>' });
  });
});

describe('fetchPluginExampleHtml', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('treats missing example stems as unavailable instead of an error', async () => {
    const fetchMock = vi.fn(
      async () => new Response('example not found', { status: 404 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchPluginExampleHtml('example-live-artifact', 'index'),
    ).resolves.toEqual({ unavailable: true, kind: 'html' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/plugins/example-live-artifact/example/index',
    );
  });

  it('forwards real example fetch failures as discriminated errors', async () => {
    const fetchMock = vi.fn(
      async () => new Response('server error', { status: 500 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchPluginExampleHtml('example-live-artifact', 'index'),
    ).resolves.toEqual({ error: 'HTTP 500' });
  });
});

describe('Workspace-scoped resource reads', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends the exact Workspace/member headers on skill, plugin and asset fetches', async () => {
    const context = personalWorkspaceContext();
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('<html>ok</html>', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchSkillExample('skill-a', 'html', context);
    await fetchPluginPreviewHtml('plugin-a', context);
    await fetchPluginExampleHtml('plugin-a', 'example-a', context);
    await fetchPluginAssetText('plugin-a', './DESIGN.md', context);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [, init] of fetchMock.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-od-workspace-id')).toBe(context.workspaceId);
      expect(headers.get('x-od-workspace-member-id')).toBe(context.workspaceMemberId);
    }
  });
});

describe('fetchProjectFileText', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('can bypass caches when fetching source text', async () => {
    const fetchMock = vi.fn(async () => new Response('<svg />', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchProjectFileText('project-1', 'diagram.svg', {
        cache: 'no-store',
        cacheBustKey: '1710000000-2',
      }),
    ).resolves.toBe('<svg />');

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/project-1/raw/diagram.svg?cacheBust=1710000000-2',
      { cache: 'no-store' },
    );
  });

  it('logs HTTP failure context before returning null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404, statusText: 'Not Found' })));

    await expect(fetchProjectFileText('project-1', 'missing.svg')).resolves.toBeNull();

    expect(warn).toHaveBeenCalledWith(
      '[fetchProjectFileText] failed:',
      expect.objectContaining({
        name: 'missing.svg',
        projectId: 'project-1',
        status: 404,
        statusText: 'Not Found',
        url: '/api/projects/project-1/raw/missing.svg',
      }),
    );
  });

  it('does not request a legitimately absent optional file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      files: [{ name: 'DESIGN.md', size: 12 }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchProjectFileText('optional-missing-project', 'brand.json', {
      optional: true,
    })).resolves.toBeNull();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/optional-missing-project/files',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads an optional file after the shared manifest proves it exists', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/files')
      ? new Response(JSON.stringify({ files: [{ name: 'brand.json', size: 10 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      : new Response('{"name":"DCE"}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchProjectFileText('optional-present-project', 'brand.json', {
      optional: true,
    })).resolves.toBe('{"name":"DCE"}');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      '/api/projects/optional-present-project/raw/brand.json',
    );
  });

  it('logs thrown fetch errors before returning null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = new Error('network down');
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw error;
    }));

    await expect(fetchProjectFileText('project-1', 'diagram.svg')).resolves.toBeNull();

    expect(warn).toHaveBeenCalledWith(
      '[fetchProjectFileText] failed:',
      expect.objectContaining({
        error,
        name: 'diagram.svg',
        projectId: 'project-1',
        url: '/api/projects/project-1/raw/diagram.svg',
      }),
    );
  });

  it('silently returns null when a background source read is aborted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted', 'AbortError')),
        { once: true },
      );
    })));

    const pending = fetchProjectFileText('project-1', 'brand.json', {
      cache: 'no-store',
      signal: controller.signal,
    });
    controller.abort();

    await expect(pending).resolves.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('fetchProjectDesignSystemPackageAudit', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns the daemon package audit for a project', async () => {
    const audit = {
      ok: false,
      projectPath: '/tmp/project',
      filesInspected: 4,
      errors: [{
        severity: 'error',
        code: 'ui_kit_index_missing_runtime_bootstrap',
        message: 'UI kit must mount.',
        path: 'ui_kits/app/index.html',
      }],
      warnings: [],
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ audit }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchProjectDesignSystemPackageAudit('ds acme')).resolves.toEqual(audit);

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/ds%20acme/design-system-package-audit',
      { cache: 'no-store' },
    );
  });

  it('returns null when the audit endpoint is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })));

    await expect(fetchProjectDesignSystemPackageAudit('missing')).resolves.toBeNull();
  });
});

describe('uploadProjectFiles', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('treats every response entry as a success regardless of originalName drift', async () => {
    // Simulates an encoding edge case: the browser File.name carries a
    // composed CJK name (NFC) but multer round-trips it through latin1 and
    // returns a slightly different decoded form. The old name-equality
    // matching marked these as failed even though the server stored them.
    const composed = '测试.pdf';
    const decomposed = '测试.pdf'; // pretend the server returned a normalized variant
    const file = new File(['hello'], composed, { type: 'application/pdf' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({
        files: [
          {
            name: 'mxk7-test.pdf',
            path: 'mxk7-test.pdf',
            size: 5,
            originalName: decomposed,
          },
        ],
      }), { status: 200 })),
    );

    const result = await uploadProjectFiles('project-1', [file]);

    expect(result.failed).toEqual([]);
    expect(result.uploaded).toHaveLength(1);
    expect(result.uploaded[0]).toMatchObject({
      path: 'mxk7-test.pdf',
      name: decomposed,
      size: 5,
    });
  });

  it('marks the unmatched tail as failed when the server drops files mid-flight', async () => {
    const a = new File(['a'], 'a.txt', { type: 'text/plain' });
    const b = new File(['b'], 'b.txt', { type: 'text/plain' });
    const c = new File(['c'], 'c.txt', { type: 'text/plain' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({
        files: [
          { name: 't1-a.txt', path: 't1-a.txt', size: 1, originalName: 'a.txt' },
          { name: 't2-b.txt', path: 't2-b.txt', size: 1, originalName: 'b.txt' },
        ],
      }), { status: 200 })),
    );

    const result = await uploadProjectFiles('project-1', [a, b, c]);

    expect(result.uploaded).toHaveLength(2);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ name: 'c.txt' });
  });

  it('attaches workspace identity headers when a workspace context is passed', async () => {
    const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      files: [{ name: 'hello.txt', path: 'hello.txt', size: 5, originalName: 'hello.txt' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await uploadProjectFiles('project-1', [file], undefined, personalWorkspaceContext());

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/project-1/upload',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-od-workspace-id': 'ws-personal',
          'x-od-workspace-member-id': 'wm-1',
        }),
      }),
    );
  });

  it('omits workspace headers when there is no workspace context (legacy local mode)', async () => {
    const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      files: [{ name: 'hello.txt', path: 'hello.txt', size: 5, originalName: 'hello.txt' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await uploadProjectFiles('project-1', [file]);

    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(init.headers).toBeUndefined();
  });

  it('invalidates the shared file list after an upload succeeds', async () => {
    const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
    let uploaded = false;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === '/api/projects/project-1/upload' && init?.method === 'POST') {
        uploaded = true;
        return new Response(JSON.stringify({
          files: [{ name: 'hello.txt', path: 'hello.txt', size: 5, originalName: 'hello.txt' }],
        }), { status: 200 });
      }
      if (url === '/api/projects/project-1/files') {
        return new Response(JSON.stringify({
          files: uploaded
            ? [{ name: 'hello.txt', path: 'hello.txt', type: 'file', size: 5, mtime: 1 }]
            : [],
        }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchProjectFiles('project-1')).resolves.toEqual([]);
    await expect(uploadProjectFiles('project-1', [file])).resolves.toMatchObject({
      uploaded: [{ path: 'hello.txt' }],
      failed: [],
    });
    await expect(fetchProjectFiles('project-1')).resolves.toEqual([
      expect.objectContaining({ name: 'hello.txt', path: 'hello.txt' }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

// B10: an authority failure is not "no comments". Collapsing 403/503 into an
// empty list made a revoked or offline team member see a silently empty
// panel and believe nobody had commented.
describe('preview comment authority failures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function errorResponse(status: number, code: string): Response {
    return new Response(JSON.stringify({ error: { code, message: code } }), { status });
  }

  it.each([
    [403, 'forbidden'],
    [401, 'forbidden'],
    [503, 'unavailable'],
    [500, 'failed'],
  ] as const)('fetchPreviewComments rejects a %i as a %s error instead of an empty list', async (status, kind) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => errorResponse(status, 'E')));
    const error = await fetchPreviewComments('project-1', 'conv-1').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PreviewCommentRequestError);
    expect(error).toMatchObject({ status, kind });
  });

  it('fetchPreviewComments reads every line by default and one line only when asked', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ comments: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchPreviewComments('project-1', 'conv-1');
    await fetchPreviewComments('project-1', 'conv-1', null, { ref: 'od/42-alice/main' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/projects/project-1/conversations/conv-1/comments',
      '/api/projects/project-1/conversations/conv-1/comments?ref=od%2F42-alice%2Fmain',
    ]);
  });

  it.each([
    [403, 'forbidden'],
    [503, 'unavailable'],
  ] as const)('upsertPreviewComment rejects a %i as a %s error instead of null', async (status, kind) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => errorResponse(status, 'E')));
    const error = await upsertPreviewComment('project-1', 'conv-1', { target: PREVIEW_COMMENT_TARGET, note: 'hi' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PreviewCommentRequestError);
    expect(error).toMatchObject({ status, kind });
  });
});
