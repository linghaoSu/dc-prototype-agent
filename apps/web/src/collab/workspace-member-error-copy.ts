import type { Dict } from '../i18n/types';

/** Map direct GitLab Group membership failures to actionable UI copy. */
export function workspaceMemberErrorMessageKey(code: string | undefined): keyof Dict {
  switch (code) {
    case 'gitlab_user_not_found':
      return 'workspaceInvite.errorUserNotFound';
    case 'gitlab_user_inactive':
      return 'workspaceInvite.errorUserInactive';
    case 'gitlab_group_not_found':
      return 'workspaceInvite.errorGroupNotFound';
    case 'forbidden':
    case 'workspace_forbidden':
      return 'workspaceInvite.errorForbidden';
    case 'no_session':
    case 'gitlab_session_revoked':
      return 'workspaceInvite.errorNoSession';
    case 'no_workspace':
      return 'workspaceInvite.errorNoWorkspace';
    case 'gitlab_unavailable':
    case 'member_grant_unreachable':
      return 'workspaceInvite.errorGitLabUnavailable';
    default:
      return 'workspaceInvite.submitFailed';
  }
}
