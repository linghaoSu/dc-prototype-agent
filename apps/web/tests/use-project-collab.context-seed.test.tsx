// @vitest-environment jsdom
//
// Project collaboration accepts only a project-bound Workspace context. The
// navigation shell's cached selection must never become authority for a project whose persisted scope was not supplied.

import { cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  buildWorkspacePermissions,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useProjectCollab } from '../src/collab/useProjectCollab';
import {
  resetWorkspaceContextCache,
  useWorkspaceContext,
} from '../src/collab/useWorkspaceContext';

function teamContext(): WorkspaceCollabContext {
  const role = 'member' as const;
  const lifecycleState = 'active' as const;
  return {
    workspaceId: 'ws-1',
    workspaceType: 'team',
    workspaceMemberId: 'wm-1',
    role,
    gitlabAccessLevel: ({ owner: 50, admin: 40, member: 30 } as const)[role],
    memberStatus: 'active',
    lifecycleState,
    permissions: buildWorkspacePermissions({ role, gitlabAccessLevel: ({ owner: 50, admin: 40, member: 30 } as const)[role], lifecycleState }),
    displayName: 'Ma Shu',
  };
}

const TEAM_CONTEXT = teamContext();

/**
 * Context AND collab status both hang, so the project's status stays UNKNOWN
 * and only the project-bound context passed in can answer.
 */
function installFullyHangingFetch() {
  globalThis.fetch = vi.fn(async () => new Promise<Response>(() => {})) as typeof fetch;
}

/** A context read that never settles, so the only context available is the seed. */
function installNeverResolvingContextFetch() {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input), 'http://d.local').pathname;
    if (pathname.endsWith('/workspace/context')) return new Promise<Response>(() => {});
    return {
      ok: true,
      status: 200,
      json: async () => ({ publishedVersion: 1, syncState: 'local_only' }),
    } as unknown as Response;
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  resetWorkspaceContextCache();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  resetWorkspaceContextCache();
  vi.restoreAllMocks();
});

describe('useProjectCollab workspace-context seeding', () => {
  it('does not borrow a context the navigation shell already resolved', async () => {
    // The shell resolves the context once…
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(String(input), 'http://d.local').pathname;
      if (pathname.endsWith('/workspace/directory')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [teamContext()] }),
        } as unknown as Response;
      }
      if (pathname.endsWith('/workspace/context')) {
        return { ok: true, status: 200, json: async () => ({ context: teamContext() }) } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    }) as typeof fetch;

    const shell = renderHook(() => useWorkspaceContext());
    await waitFor(() => {
      expect(shell.result.current.loading).toBe(false);
    });
    shell.unmount();

    // Opening a project without persisted scope stays fail-closed even though
    // the shell cache is warm.
    installNeverResolvingContextFetch();
    const project = renderHook(() => useProjectCollab('p-private'));

    expect(project.result.current.viewerOnly).toBe(true);
  });

  // The UNKNOWN status window fails closed for any project this session did
  // not create: the hub catalog that used to relax it for unlisted or
  // viewer-owned projects was retired with the hub-shared project lane (Q-A).
  it('fails closed while status is unknown for a project this session did not create', async () => {
    installFullyHangingFetch();
    const project = renderHook(() => useProjectCollab('p-private', {
      workspaceContext: TEAM_CONTEXT,
    }));
    expect(project.result.current.viewerOnly).toBe(true);
    expect(project.result.current.writerAuthority).toBe('pending');
    expect(project.result.current.isEffectiveOwner).toBe(false);
  });

  it('does not infer shared non-owner from a status without ownerMemberId', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(String(input), 'http://d.local').pathname;
      if (pathname.endsWith('/collab/status')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ publishedVersion: 2, syncState: 'synced' }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    }) as typeof fetch;

    const project = renderHook(() => useProjectCollab('p-owner-unknown', {
      workspaceContext: TEAM_CONTEXT,
    }));
    await waitFor(() => {
      expect(project.result.current.syncState).toBe('synced');
    });

    // Missing owner identity must remain fail-closed for mutations, but it is
    // not positive evidence that this viewer is someone else's project member.
    expect(project.result.current.viewerOnly).toBe(true);
    expect(project.result.current.writerAuthority).toBe('denied');
    expect(project.result.current.isEffectiveOwner).toBe(false);
    expect(project.result.current.isSharedNonOwner).toBe(false);
  });

  it('does not mark a project shared non-owner before status names an owner', async () => {
    installFullyHangingFetch();
    const project = renderHook(() => useProjectCollab('p-theirs', {
      workspaceContext: TEAM_CONTEXT,
    }));
    expect(project.result.current.isEffectiveOwner).toBe(false);
    expect(project.result.current.isSharedNonOwner).toBe(false);
  });

  it('still fails closed on the first read of a session, before any context is known', async () => {
    installNeverResolvingContextFetch();
    const project = renderHook(() => useProjectCollab('p-private'));

    expect(project.result.current.viewerOnly).toBe(true);
  });

  it('does not inherit the shell cache when a test injects its own daemon', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(String(input), 'http://d.local').pathname;
      if (pathname.endsWith('/workspace/directory')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [teamContext()] }),
        } as unknown as Response;
      }
      if (pathname.endsWith('/workspace/context')) {
        return { ok: true, status: 200, json: async () => ({ context: teamContext() }) } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    }) as typeof fetch;

    const shell = renderHook(() => useWorkspaceContext());
    await waitFor(() => {
      expect(shell.result.current.loading).toBe(false);
    });
    shell.unmount();

    const injected = (async () => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const project = renderHook(() => useProjectCollab('p-private', { fetch: injected }));

    expect(project.result.current.viewerOnly).toBe(true);
  });
});
