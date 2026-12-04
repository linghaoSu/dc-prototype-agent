import { describe, expect, it } from 'vitest';
import {
  buildWorkspacePermissions,
  type CollabMemberRole,
  type WorkspaceCollabContext,
  type WorkspaceLifecycleState,
} from '@open-design/contracts';
import {
  canShowWorkspaceSettings,
} from '../src/collab/settings-access';

// The Settings shell gates the Workspace region on the folded permission bits
// (never a role re-derivation), so these tests build a real context via the
// contract's `buildWorkspacePermissions` — the same fold B ships — and assert on
// what the shell shows. If B's fold changes, these move with it by construction.
function teamContext(opts: {
  role: CollabMemberRole;
  lifecycleState?: WorkspaceLifecycleState;
  teamId?: string | null;
  workspaceType?: 'team' | 'personal';
}): WorkspaceCollabContext {
  const lifecycleState = opts.lifecycleState ?? 'active';
  const teamId = opts.teamId === undefined ? 'team-1' : opts.teamId;
  return {
    workspaceId: 'ws-1',
    workspaceType: opts.workspaceType ?? 'team',
    workspaceMemberId: 'm-1',
    role: opts.role,
    gitlabAccessLevel: opts.role === 'owner' ? 50 as const : opts.role === 'admin' ? 40 as const : 30 as const,
    memberStatus: 'active',
    lifecycleState,
    permissions: buildWorkspacePermissions({ role: opts.role, gitlabAccessLevel: opts.role === 'owner' ? 50 as const : opts.role === 'admin' ? 40 as const : 30 as const, lifecycleState }),
    ...(teamId ? { teamId } : {}),
  };
}

describe('workspace settings shell gating (D4.3)', () => {
  it('shows the region for any active team member (read-level bit)', () => {
    expect(canShowWorkspaceSettings(teamContext({ role: 'owner' }))).toBe(true);
    expect(canShowWorkspaceSettings(teamContext({ role: 'member' }))).toBe(true);
  });

  it('shows the region for a personal workspace but hides it without context', () => {
    expect(canShowWorkspaceSettings(teamContext({ role: 'owner', workspaceType: 'personal' }))).toBe(true);
    expect(canShowWorkspaceSettings(null)).toBe(false);
    expect(canShowWorkspaceSettings(undefined)).toBe(false);
  });

  it('keeps the region visible while a workspace is locked', () => {
    const locked = teamContext({ role: 'owner', lifecycleState: 'locked' });
    expect(canShowWorkspaceSettings(locked)).toBe(true);
  });
});
