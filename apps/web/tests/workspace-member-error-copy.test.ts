import { describe, expect, it } from 'vitest';
import { workspaceMemberErrorMessageKey } from '../src/collab/workspace-member-error-copy';
import { en } from '../src/i18n/locales/en';
import { zhCN } from '../src/i18n/locales/zh-CN';

describe('workspaceMemberErrorMessageKey', () => {
  it.each([
    ['gitlab_user_not_found', 'workspaceInvite.errorUserNotFound'],
    ['gitlab_user_inactive', 'workspaceInvite.errorUserInactive'],
    ['gitlab_group_not_found', 'workspaceInvite.errorGroupNotFound'],
    ['forbidden', 'workspaceInvite.errorForbidden'],
    ['workspace_forbidden', 'workspaceInvite.errorForbidden'],
    ['gitlab_unavailable', 'workspaceInvite.errorGitLabUnavailable'],
    ['member_grant_unreachable', 'workspaceInvite.errorGitLabUnavailable'],
    ['no_session', 'workspaceInvite.errorNoSession'],
    ['gitlab_session_revoked', 'workspaceInvite.errorNoSession'],
    ['no_workspace', 'workspaceInvite.errorNoWorkspace'],
  ] as const)('maps %s to actionable copy', (code, key) => {
    expect(workspaceMemberErrorMessageKey(code)).toBe(key);
    for (const dict of [en, zhCN]) {
      expect(dict[key]).not.toBe(dict['workspaceInvite.submitFailed']);
    }
  });

  it.each([undefined, 'member_grant_409', 'some_future_code'])(
    'falls back for unrecognized code %s',
    (code) => {
      expect(workspaceMemberErrorMessageKey(code)).toBe('workspaceInvite.submitFailed');
    },
  );
});
