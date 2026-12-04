// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetCoalescedGet } from '../src/lib/coalesced-get';
import {
  resetWorkspaceContextCache,
  useWorkspaceContext,
} from '../src/collab/useWorkspaceContext';
import {
  workspaceContextFixture,
  workspaceDirectoryFixture,
} from './helpers/workspace-context';

// A resolved workspace context. Shape is intentionally partial — the hook
// round-trips `body.context` verbatim, so the test only cares that the same
// value comes back.
const SIGNED_IN = workspaceContextFixture({
  workspaceId: 'ws-1',
  workspaceMemberId: 'member-1',
  teamName: 'Acme',
  workspaceName: 'Acme',
});

function stubContextFetch(context: typeof SIGNED_IN): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      new Response(JSON.stringify(
        String(input) === '/api/workspace/directory'
          ? workspaceDirectoryFixture([context])
          : { context },
      ), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
}

describe('useWorkspaceContext revalidation identity', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetWorkspaceContextCache();
    resetCoalescedGet();
  });

  it('keeps the same state object when an ambient re-read returns an equal context', async () => {
    stubContextFetch(SIGNED_IN);
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const hook = renderHook(() => useWorkspaceContext());
    await waitFor(() => expect(hook.result.current.context).toEqual(SIGNED_IN));
    await waitFor(() => expect(hook.result.current.resourceReadIdentity?.context).toEqual(SIGNED_IN));
    const settled = hook.result.current;
    const readsBefore = fetchMock.mock.calls.length;

    // Outside the coalescing window so the ambient pass reaches the network.
    resetCoalescedGet();
    window.dispatchEvent(new Event('pageshow'));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(readsBefore));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Every workspace-scoped reader keys its effects on these references; a
    // fresh-but-equal object would re-run the whole shell's reads.
    expect(hook.result.current).toBe(settled);
    expect(hook.result.current.context).toBe(settled.context);
    expect(hook.result.current.resourceReadIdentity).toBe(settled.resourceReadIdentity);
  });
});

describe('useWorkspaceContext module cache', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetWorkspaceContextCache();
  });

  it('seeds a remount from the last resolved context so returning home never flashes signed-out', async () => {
    stubContextFetch(SIGNED_IN);

    // First visit: starts null + loading, then resolves to the signed-in context.
    const first = renderHook(() => useWorkspaceContext());
    expect(first.result.current.context).toBeNull();
    await waitFor(() => expect(first.result.current.context).toEqual(SIGNED_IN));
    first.unmount();

    // Returning home remounts the hook. Its VERY FIRST render must already carry
    // the cached context — not null/loading — so the nav rail never paints the
    // signed-out state while the background revalidation is in flight.
    const second = renderHook(() => useWorkspaceContext());
    expect(second.result.current.context).toEqual(SIGNED_IN);
    expect(second.result.current.loading).toBe(false);
    second.unmount();
  });

  it('restores the daemon-saved workspace when a new client session has no tab selection', async () => {
    const personal = workspaceContextFixture({
      workspaceId: 'ws-personal',
      workspaceMemberId: 'member-personal',
      workspaceType: 'personal',
      workspaceName: 'Personal',
    });
    const lastUsed = workspaceContextFixture({
      workspaceId: 'ws-last-used',
      workspaceMemberId: 'member-last-used',
      workspaceName: 'Last used team',
    });
    const contextScopes: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/workspace/directory') {
          const directory = workspaceDirectoryFixture([personal, lastUsed]);
          return new Response(JSON.stringify({
            ...directory,
            activeWorkspaceId: lastUsed.workspaceId,
          }), { status: 200 });
        }
        const headers = new Headers(init?.headers);
        contextScopes.push(headers.get('x-od-workspace-id') ?? '');
        return new Response(JSON.stringify({ context: lastUsed }), { status: 200 });
      }),
    );

    const result = renderHook(() => useWorkspaceContext());

    await waitFor(() => expect(result.result.current.context).toEqual(lastUsed));
    expect(contextScopes).toEqual([lastUsed.workspaceId]);
    expect(window.sessionStorage.getItem('od.workspaceSelection.v1')).toContain(
      lastUsed.workspaceId,
    );
  });

  // Removed (test-debt cleanup 2026-10-31): the legacy name back-fill left with e6f5e3ce64; native daemon contexts always carry workspaceName (the directory parser requires it).

  it('keeps a verified context when a legacy directory row omits workspaceName', async () => {
    const legacyContext = workspaceContextFixture({
      workspaceId: 'ws-legacy-no-name',
      workspaceMemberId: 'member-legacy-no-name',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        new Response(JSON.stringify(
          String(input) === '/api/workspace/directory'
            ? {
                items: [{
                  workspaceId: 'ws-legacy-no-name',
                  workspaceType: 'team',
                  workspaceMemberId: 'member-legacy-no-name',
                  role: 'member',
                  gitlabAccessLevel: 30 as const,
                  memberStatus: 'active',
                  lifecycleState: 'active',
                }],
                activeWorkspaceId: null,
              }
            : { context: legacyContext },
        ), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const result = renderHook(() => useWorkspaceContext());
    await waitFor(() => expect(result.result.current.loading).toBe(false));
    expect(result.result.current.context).toEqual(legacyContext);
    expect(result.result.current.failure).toBeUndefined();
  });
});
