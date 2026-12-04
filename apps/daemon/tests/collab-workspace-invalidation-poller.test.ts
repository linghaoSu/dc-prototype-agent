import { describe, expect, it, vi } from 'vitest';
import type {
  NativeHubMemberDirectoryEntry,
  WorkspaceCollabContext,
  WorkspaceInvalidationSsePayload,
} from '@open-design/contracts';
import { createWorkspaceInvalidationPoller } from '../src/collab/workspace-invalidation-poller.js';

// The poller diffs the workspace context and (on a team) the member roster.
// The team-project catalog diff and its missing-project recovery floor were
// retired with the hub-shared project lane (Q-A, 2026-11-16): it must never
// emit `team-projects-changed` again.

// Minimal team context — `isTeamContext` only reads `workspaceType`/`teamId`,
// and `contextSignature` stringifies the whole object, so a partial cast is a
// faithful stand-in for the diff logic under test.
function teamContext(overrides: Partial<WorkspaceCollabContext> = {}): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-1',
    workspaceType: 'team',
    teamId: 'team-1',
    workspaceMemberId: 'wm-1',
    role: 'member',
    gitlabAccessLevel: 30 as const,
    memberStatus: 'active',
    lifecycleState: 'active',
    ...overrides,
  } as WorkspaceCollabContext;
}

function personalContext(): WorkspaceCollabContext {
  return { workspaceId: 'ws-1', workspaceType: 'personal', workspaceMemberId: 'wm-1', role: 'member' } as WorkspaceCollabContext;
}

function member(id: string, extra: Partial<NativeHubMemberDirectoryEntry> = {}): NativeHubMemberDirectoryEntry {
  return { memberId: id, displayName: id, role: 'member', ...extra } as NativeHubMemberDirectoryEntry;
}

interface Harness {
  emitted: WorkspaceInvalidationSsePayload[];
  types: () => string[];
  context: WorkspaceCollabContext | null;
  members: NativeHubMemberDirectoryEntry[] | null; // null simulates a transient read failure
  contextCalls: number;
  memberListCalls: number;
  errors: unknown[];
  poller: ReturnType<typeof createWorkspaceInvalidationPoller>;
}

function harness(initial: {
  context?: WorkspaceCollabContext | null;
  members?: NativeHubMemberDirectoryEntry[] | null;
  pollIntervalMs?: number;
  realtimePollFloorMs?: number;
  onPollSuppressed?: () => void;
}): Harness {
  const h: Harness = {
    emitted: [],
    types: () => h.emitted.map((e) => e.type),
    context: initial.context === undefined ? teamContext() : initial.context,
    members: initial.members === undefined ? [] : initial.members,
    contextCalls: 0,
    memberListCalls: 0,
    errors: [],
    poller: null as unknown as ReturnType<typeof createWorkspaceInvalidationPoller>,
  };
  h.poller = createWorkspaceInvalidationPoller({
    getWorkspaceContext: async () => {
      h.contextCalls += 1;
      return h.context;
    },
    listMembers: async () => {
      h.memberListCalls += 1;
      if (h.members === null) throw new Error('members read failed');
      return h.members;
    },
    emit: (payload) => {
      h.emitted.push(payload);
    },
    onError: (error) => h.errors.push(error),
    ...(initial.onPollSuppressed
      ? { onPollSuppressed: initial.onPollSuppressed }
      : {}),
    ...(initial.pollIntervalMs != null
      ? { pollIntervalMs: initial.pollIntervalMs }
      : {}),
    ...(initial.realtimePollFloorMs != null
      ? { realtimePollFloorMs: initial.realtimePollFloorMs }
      : {}),
  });
  return h;
}

describe('workspace invalidation poller', () => {
  it('establishes a baseline on the first cycle without emitting', async () => {
    const h = harness({ members: [member('m1')] });
    await h.poller.pollOnce();
    expect(h.types()).toEqual([]);
  });

  it('emits only members-changed when the roster changes', async () => {
    const h = harness({ members: [member('m1')] });
    await h.poller.pollOnce();
    h.members = [member('m1'), member('m2')];
    await h.poller.pollOnce();
    expect(h.types()).toEqual(['members-changed']);
  });

  it('emits workspace-context-changed when the context changes', async () => {
    const h = harness({ context: teamContext({ role: 'member' }) });
    await h.poller.pollOnce();
    h.context = teamContext({ role: 'admin' });
    await h.poller.pollOnce();
    expect(h.types()).toEqual(['workspace-context-changed']);
  });

  it('never reads members while off-team', async () => {
    const h = harness({ context: personalContext() });
    await h.poller.pollOnce();
    await h.poller.pollOnce();
    expect(h.memberListCalls).toBe(0);
  });

  it('folds members to empty when leaving a team and never emits team-projects-changed', async () => {
    const h = harness({ context: teamContext(), members: [member('m1')] });
    await h.poller.pollOnce();
    h.context = personalContext();
    await h.poller.pollOnce();
    expect(h.types().sort()).toEqual(
      ['members-changed', 'workspace-context-changed'].sort(),
    );
  });

  it('does not turn a transient member-directory failure into members-changed, but accepts a real empty roster', async () => {
    const h = harness({ members: [member('m1')] });
    await h.poller.pollOnce(); // baseline

    h.members = null;
    await h.poller.pollOnce();
    expect(h.types()).toEqual([]);

    // Recovery with the same roster proves the failed cycle did not replace
    // the baseline with a synthetic empty signature.
    h.members = [member('m1')];
    await h.poller.pollOnce();
    expect(h.types()).toEqual([]);

    // A successful empty response is authoritative (the final member left),
    // so it must still converge and notify clients.
    h.members = [];
    await h.poller.pollOnce();
    expect(h.types()).toEqual(['members-changed']);
  });

  it('uses the realtime poll floor only while healthy and resumes immediately on disconnect', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const onPollSuppressed = vi.fn();
    const h = harness({
      pollIntervalMs: 10,
      realtimePollFloorMs: 100,
      onPollSuppressed,
    });

    try {
      h.poller.start();
      await vi.advanceTimersByTimeAsync(10);
      expect(h.contextCalls).toBe(1);

      h.poller.setRealtimeHealthy(true);
      await vi.advanceTimersByTimeAsync(99);
      expect(h.contextCalls).toBe(1);
      expect(onPollSuppressed).toHaveBeenCalledTimes(9);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.contextCalls).toBe(2);

      h.poller.setRealtimeHealthy(false);
      await vi.runAllTicks();
      expect(h.contextCalls).toBe(3);
    } finally {
      h.poller.stop();
      vi.useRealTimers();
    }
  });
});
