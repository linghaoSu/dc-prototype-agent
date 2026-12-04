// @vitest-environment jsdom
//
// Opening a team project showed "You are not a member of this project's
// GitLab repository…" for the second or two before the viewer's authority
// had resolved, then the project turned editable. The reason a surface
// states must wait for the authority it describes: no `/collab/status`
// answer yet, or the project's own workspace scope still being read, is an
// unresolved authority, and an unresolved authority has no reason to state.
// Surfaces still DISABLE from the fail-closed flag meanwhile.
//
// Rendered through the same hook + claim pair ProjectView uses, so the
// assertion is on what reaches the DOM, not on an intermediate flag.

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { buildWorkspacePermissions, type WorkspaceCollabContext } from '@open-design/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useProjectCollab } from '../../src/collab/useProjectCollab';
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

const t = (key: string) => key;

/** A `/collab/status` the test answers when it decides to; every other route answers `{}` at once. */
function deferredStatus() {
  let answer!: (body: Record<string, unknown>) => void;
  const pending = new Promise<Record<string, unknown>>((resolve) => { answer = resolve; });
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input), 'http://d.local').pathname;
    const body = pathname.endsWith('/collab/status') ? await pending : {};
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, answer };
}

/** What ProjectView derives for the banner / composer placeholder, and whether the project is editable. */
function Probe({ fetchImpl, scopeLoading = false, seen }: { fetchImpl: typeof fetch; scopeLoading?: boolean; seen: string[] }) {
  const collab = useProjectCollab(PROJECT_ID, {
    workspaceContext: CONTEXT,
    workspaceContextLoading: scopeLoading,
    fetch: fetchImpl,
    baseUrl: 'http://d.local',
    heartbeatMs: 3_600_000,
    statusPollMs: 3_600_000,
  });
  const reason = projectReadOnlyClaim({
    isSharedNonOwner: collab.isSharedNonOwner,
    ownerDisplayName: collab.ownerDisplayName,
    readOnlyReason: collab.readOnlyReason,
    gitlabAccessLevel: collab.gitlabAccessLevel,
    authorityPending: collab.authorityPending,
    t,
  });
  // Every rendered value, so a one-render flash cannot hide between two assertions.
  if (reason) seen.push(reason);
  return (
    <div>
      <p data-testid="reason">{reason ?? ''}</p>
      <p data-testid="editable">{String(!collab.viewerOnly)}</p>
    </div>
  );
}

afterEach(() => { cleanup(); });

describe('read-only reason waits for the viewer authority it describes', () => {
  it('pending → member: nothing is claimed while status is pending, then the project is editable with no notice', async () => {
    const { fetchImpl, answer } = deferredStatus();
    const seen: string[] = [];
    render(<Probe fetchImpl={fetchImpl} seen={seen} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    expect(screen.getByTestId('reason').textContent).toBe('');
    expect(screen.getByTestId('editable').textContent).toBe('false');
    await act(async () => {
      answer({ publishedVersion: 3, syncState: 'synced', ownerMemberId: CREATOR_A, ownerDisplayName: '麻薯', ownLineWriter: true });
    });
    await waitFor(() => expect(screen.getByTestId('editable').textContent).toBe('true'));
    expect(screen.getByTestId('reason').textContent).toBe('');
    expect(seen).toEqual([]);
  });

  it('pending → non-member: the not-member line appears only once status has answered', async () => {
    const { fetchImpl, answer } = deferredStatus();
    const seen: string[] = [];
    render(<Probe fetchImpl={fetchImpl} seen={seen} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    expect(screen.getByTestId('reason').textContent).toBe('');
    expect(seen).toEqual([]);
    await act(async () => {
      answer({ publishedVersion: 3, syncState: 'synced', ownerMemberId: CREATOR_A, ownerDisplayName: '麻薯', readOnlyReason: 'not_member' });
    });
    await waitFor(() => expect(screen.getByTestId('reason').textContent).toBe('workspace.readonlyReasonNotMember'));
    expect(screen.getByTestId('editable').textContent).toBe('false');
    expect(new Set(seen)).toEqual(new Set(['workspace.readonlyReasonNotMember']));
  });

  // The project's workspace scope read and the status poll race on open; a
  // status that answers first describes a scope the page has not settled yet.
  it('a status answer that lands while the project scope is still loading states nothing until the scope settles', async () => {
    const { fetchImpl, answer } = deferredStatus();
    const seen: string[] = [];
    const view = render(<Probe fetchImpl={fetchImpl} scopeLoading seen={seen} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    await act(async () => {
      answer({ publishedVersion: 3, syncState: 'synced', ownerMemberId: CREATOR_A, ownerDisplayName: '麻薯', readOnlyReason: 'not_member' });
    });
    // Status has answered (the poll generation moved); the scope has not.
    await waitFor(() => expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('reason').textContent).toBe('');
    expect(screen.getByTestId('editable').textContent).toBe('false');
    expect(seen).toEqual([]);
    view.rerender(<Probe fetchImpl={fetchImpl} scopeLoading={false} seen={seen} />);
    await waitFor(() => expect(screen.getByTestId('reason').textContent).toBe('workspace.readonlyReasonNotMember'));
  });
});
