// @vitest-environment jsdom
//
// 2026-10-29 product decision: a member with GitLab Developer access works on
// their OWN LINE in a GitLab-backed team project someone else created. The
// live bug: ProjectView showed "This is a shared project created by … — you
// can view and comment", disabled chat and editing and hid "Update from team",
// while the daemon already accepted that member's own-line writes. The web
// must follow the daemon's answer (`/collab/status` `ownLineWriter`): with it,
// no read-only banner (`isSharedNonOwner` false), composer/editing enabled
// (`viewerOnly` false → FileWorkspace gets `onUpdateFromTeam`), writer
// authority allowed; without it (non-GitLab share, GitLab Reporter), the
// single-writer read-only view stays exactly as before.

import { cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  buildWorkspacePermissions,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveProjectWriterAuthority, useProjectCollab } from '../../src/collab/useProjectCollab';
import { projectReadOnlyClaim } from '../../src/components/project-readonly-claim';

const PROJECT_ID = 'gitlab-team-project';
const MEMBER_B = 'wm-member-b';
const CREATOR_A = 'wm-creator-a';

const CONTEXT: WorkspaceCollabContext = {
  workspaceId: 'g1000',
  workspaceType: 'team',
  workspaceMemberId: MEMBER_B,
  role: 'member',
  gitlabAccessLevel: 30,
  memberStatus: 'active',
  lifecycleState: 'active',
  permissions: buildWorkspacePermissions({ role: 'member', gitlabAccessLevel: 30 as const, lifecycleState: 'active' }),
  displayName: 'Member B',
};

function statusFetch(status: Record<string, unknown>): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input), 'http://d.local').pathname;
    const body = pathname.endsWith('/collab/status') ? status : {};
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  }) as unknown as typeof fetch;
}

function renderCollab(status: Record<string, unknown>) {
  return renderHook(() => useProjectCollab(PROJECT_ID, {
    workspaceContext: CONTEXT,
    workspaceContextLoading: false,
    fetch: statusFetch(status),
    baseUrl: 'http://d.local',
    heartbeatMs: 3_600_000,
    statusPollMs: 3_600_000,
  }));
}

const t = (key: string) => key;

afterEach(() => cleanup());

describe('own-line writers follow the daemon answer', () => {
  it('a Developer member in a GitLab team project someone else created is not read-only', async () => {
    const { result } = renderCollab({
      publishedVersion: null,
      syncState: 'synced',
      ownerMemberId: CREATOR_A,
      ownerDisplayName: 'Creator A',
      ownLineWriter: true,
    });
    await waitFor(() => expect(result.current.syncState).toBe('synced'));
    expect(result.current.isOwner).toBe(false);
    expect(result.current.ownLineWriter).toBe(true);
    // Composer, editing, upload and FileWorkspace's Update from team / Publish key off this.
    expect(result.current.viewerOnly).toBe(false);
    expect(result.current.writerAuthority).toBe('allowed');
    // The "shared project created by … view and comment" banner keys off this.
    expect(result.current.isSharedNonOwner).toBe(false);
    expect(projectReadOnlyClaim({ isSharedNonOwner: result.current.isSharedNonOwner, ownerDisplayName: result.current.ownerDisplayName, t })).toBeUndefined();
  });

  it('without the daemon grant (non-GitLab share, GitLab Reporter) the member keeps the read-only view', async () => {
    const { result } = renderCollab({
      publishedVersion: null,
      syncState: 'synced',
      ownerMemberId: CREATOR_A,
      ownerDisplayName: 'Creator A',
    });
    await waitFor(() => expect(result.current.syncState).toBe('synced'));
    expect(result.current.ownLineWriter).toBe(false);
    expect(result.current.viewerOnly).toBe(true);
    expect(result.current.writerAuthority).toBe('denied');
    expect(result.current.isSharedNonOwner).toBe(true);
    expect(projectReadOnlyClaim({ isSharedNonOwner: result.current.isSharedNonOwner, ownerDisplayName: result.current.ownerDisplayName, t })).toBe('workspace.readonlyNoticeBy');
  });

  it('a GitLab Reporter is told why they are read-only (the daemon names the reason and role)', async () => {
    const { result } = renderCollab({
      publishedVersion: null,
      syncState: 'synced',
      ownerMemberId: CREATOR_A,
      ownerDisplayName: 'Creator A',
      readOnlyReason: 'gitlab_role_below_developer',
      gitlabAccessLevel: 20,
    });
    await waitFor(() => expect(result.current.readOnlyReason).toBe('gitlab_role_below_developer'));
    expect(result.current.viewerOnly).toBe(true);
    const tv = (key: string, vars?: Record<string, string>) => (vars ? `${key}:${JSON.stringify(vars)}` : key);
    expect(projectReadOnlyClaim({
      isSharedNonOwner: result.current.isSharedNonOwner,
      ownerDisplayName: result.current.ownerDisplayName,
      readOnlyReason: result.current.readOnlyReason,
      gitlabAccessLevel: result.current.gitlabAccessLevel,
      t: tv,
    })).toBe('workspace.readonlyReasonGitLabRole:{"role":"Reporter"}');
  });

  it('authority stays pending until /collab/status answers, so no read-only reason is stated before it', async () => {
    let answer!: (body: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>((resolve) => { answer = resolve; });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(String(input), 'http://d.local').pathname;
      const body = pathname.endsWith('/collab/status') ? await pending : {};
      return { ok: true, status: 200, json: async () => body } as unknown as Response;
    }) as unknown as typeof fetch;
    const { result } = renderHook(() => useProjectCollab(PROJECT_ID, {
      workspaceContext: CONTEXT,
      workspaceContextLoading: false,
      fetch: fetchImpl,
      baseUrl: 'http://d.local',
      heartbeatMs: 3_600_000,
      statusPollMs: 3_600_000,
    }));
    expect(result.current.authorityPending).toBe(true);
    answer({ publishedVersion: null, syncState: 'synced', ownerMemberId: CREATOR_A, readOnlyReason: 'not_member' });
    await waitFor(() => expect(result.current.authorityPending).toBe(false));
    expect(projectReadOnlyClaim({
      isSharedNonOwner: result.current.isSharedNonOwner,
      readOnlyReason: result.current.readOnlyReason,
      authorityPending: result.current.authorityPending,
      t,
    })).toBe('workspace.readonlyReasonNotMember');
  });

  it('a failing /collab/status still ends the pending window (the read-only reason is not hidden forever)', async () => {
    for (const failure of ['403', 'network'] as const) {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const pathname = new URL(String(input), 'http://d.local').pathname;
        if (pathname.endsWith('/collab/status')) {
          if (failure === 'network') throw new TypeError('fetch failed');
          return { ok: false, status: 403, json: async () => ({ error: { code: 'FORBIDDEN' } }) } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
      }) as unknown as typeof fetch;
      const { result, unmount } = renderHook(() => useProjectCollab(PROJECT_ID, {
        workspaceContext: CONTEXT,
        workspaceContextLoading: false,
        fetch: fetchImpl,
        baseUrl: 'http://d.local',
        heartbeatMs: 3_600_000,
        statusPollMs: 3_600_000,
      }));
      await waitFor(() => expect(result.current.authorityPending).toBe(false));
      unmount();
    }
  });

  it('the writer-authority rule: a settled shared status allows the owner or a daemon-granted own-line writer only', () => {
    const base = {
      workspaceReadOnly: false,
      workspaceContextReadOnly: false,
      lostAccessAfterUnshare: false,
      shared: true,
      isOwner: false,
      createdByViewerThisSession: false,
      syncState: 'synced' as const,
    };
    expect(resolveProjectWriterAuthority(base)).toBe('denied');
    expect(resolveProjectWriterAuthority({ ...base, ownLineWriter: true })).toBe('allowed');
    // A workspace-level freeze still wins over the own-line grant.
    expect(resolveProjectWriterAuthority({ ...base, ownLineWriter: true, workspaceReadOnly: true })).toBe('denied');
  });
});
