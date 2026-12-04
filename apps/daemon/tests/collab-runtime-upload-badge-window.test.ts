import { describe, expect, it, vi } from 'vitest';
import { createCollabRuntime, type CollabRuntime } from '../src/collab/runtime.js';

// recvqghymxqQQq follow-up: characterizes how long `syncState` actually stays
// 'pending_upload' after a local (owner-side) file edit on an already-shared
// project, per `markLocalChangePending` in ../src/collab/runtime.ts. The web
// client (apps/web/src/collab/collab-client.ts) only learns the current
// syncState via a fixed 5s poll unless something calls `checkStatusNow()`
// sooner — this test proves the transient window the poll has to land in is,
// with the default debounce and a fast (stub) publish, an order of magnitude
// shorter than that poll interval, so a blind 5s poll will usually observe
// 'synced' on both sides of the edit and never catch 'pending_upload'.
describe('collab runtime — owner upload-badge transient window', () => {
  it('flips pending_upload -> synced well inside the web client\'s 5s status-poll cadence', async () => {
    const runtime: CollabRuntime = createCollabRuntime({
      adapter: { publish: async () => ({ version: 2 }) },
    });
    try {
      const projectId = 'shared-project';
      const principal = {
        memberId: 'owner-1',
        teamId: 'team-1',
        role: 'admin' as const,
        lifecycleState: 'active' as const,
      };

      await runtime.requestTeamShare(projectId, principal);
      expect(runtime.projectSyncState(projectId, principal)).toBe('synced');

      // Simulate a scheduler change notification (the retired Q7 publish
      // watcher used to send one on every file edit).
      runtime.scheduler.notifyChanged(projectId, 'file-change');
      expect(runtime.projectSyncState(projectId, principal)).toBe('pending_upload');

      // Wait past the scheduler's default 400ms debounce plus a fast publish
      // — comfortably under CollabClient's 5_000ms DEFAULT_STATUS_POLL_MS.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(runtime.projectSyncState(projectId, principal)).toBe('synced');
    } finally {
      runtime.dispose();
    }
  });
});

// The explicit share path the design-system backing project still uses
// (`requestTeamShare` → `publishNow`, Q-B): the row reads pending_upload while
// the publish is in flight and synced once the hub answers.
describe('collab runtime — explicit team share publish', () => {
  it('reports pending_upload while the share publishes and synced after', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const publish = vi.fn(async () => {
      await gate;
      return { version: 1 };
    });
    const runtime: CollabRuntime = createCollabRuntime({ adapter: { publish } });
    try {
      const projectId = 'ds-backing-project';
      const principal = {
        memberId: 'owner-1',
        teamId: 'team-1',
        role: 'admin' as const,
        lifecycleState: 'active' as const,
      };
      const share = runtime.requestTeamShare(projectId, principal);
      expect(runtime.projectSyncState(projectId, principal)).toBe('pending_upload');
      release();
      await share;
      expect(publish).toHaveBeenCalledTimes(1);
      expect(runtime.projectSyncState(projectId, principal)).toBe('synced');
      expect(runtime.publishedVersion(projectId, principal)).toBe(1);
    } finally {
      runtime.dispose();
    }
  });
});
