import { describe, expect, it } from 'vitest';

import { buildWorkspacePermissions } from '../src/api/collab.js';

describe('buildWorkspacePermissions GitLab authority', () => {
  it.each([
    { access: 50 as const, role: 'owner' as const, members: true, invite: true, shared: true, share: true, write: true },
    { access: 40 as const, role: 'admin' as const, members: false, invite: false, shared: true, share: true, write: true },
    { access: 30 as const, role: 'member' as const, members: false, invite: false, shared: false, share: true, write: true },
    { access: 20 as const, role: 'member' as const, members: false, invite: false, shared: false, share: false, write: false },
  ])('maps exact GitLab level $access without elevating Reporter', ({ access, role, members, invite, shared, share, write }) => {
    expect(buildWorkspacePermissions({ role, gitlabAccessLevel: access, lifecycleState: 'active' })).toEqual({
      canManageMembers: members,
      canInviteMembers: invite,
      canShareProjects: share,
      canWriteSyncedFiles: write,
      canViewWorkspaceSettings: true,
      canManageSharedResources: shared,
    });
  });

  it('does not elevate a Reporter from the coarse display role', () => {
    expect(buildWorkspacePermissions({ role: 'admin', gitlabAccessLevel: 20 as const, lifecycleState: 'active' })).toMatchObject({
      canManageMembers: false,
      canInviteMembers: false,
      canManageSharedResources: false,
      canShareProjects: false,
      canWriteSyncedFiles: false,
    });
  });
});
