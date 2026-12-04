import { describe, expect, it } from 'vitest';
import { parseNativeHubWorkspaceDirectory } from '../../src/collab/native-workspace-directory.js';

const row = {
  workspaceId: 'group-1',
  workspaceName: 'Design systems',
  workspaceIconKey: 'design-systems',
  workspaceType: 'team',
  workspaceMemberId: 'member-1',
  role: 'admin',
  gitlabAccessLevel: 40 as const,
  memberStatus: 'active',
  lifecycleState: 'active',
} as const;

describe('parseNativeHubWorkspaceDirectory', () => {
  it('maps a complete native Hub directory without a legacy profile dependency', () => {
    expect(parseNativeHubWorkspaceDirectory({ items: [row] })).toEqual([row]);
  });

  it('trims native string fields and omits a blank optional icon', () => {
    expect(parseNativeHubWorkspaceDirectory({
      items: [{ ...row, workspaceId: ' group-1 ', workspaceIconKey: ' ' }],
    })).toEqual([{
      workspaceId: 'group-1',
      workspaceName: 'Design systems',
      workspaceType: 'team',
      workspaceMemberId: 'member-1',
      role: 'admin',
      gitlabAccessLevel: 40 as const,
      memberStatus: 'active',
      lifecycleState: 'active',
    }]);
  });

  it('rejects the entire authority envelope when any row is malformed', () => {
    expect(parseNativeHubWorkspaceDirectory({
      items: [row, { ...row, workspaceId: '', role: 'owner' }],
    })).toBeNull();
    expect(parseNativeHubWorkspaceDirectory({ items: [{ ...row, role: 'viewer' }] })).toBeNull();
    expect(parseNativeHubWorkspaceDirectory({ items: [{ ...row, gitlabAccessLevel: undefined }] })).toBeNull();
    expect(parseNativeHubWorkspaceDirectory({})).toBeNull();
  });
});
