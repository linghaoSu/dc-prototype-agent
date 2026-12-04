import type { WorkspaceDirectoryItem } from '@open-design/contracts';
import { ProjectHistoryError } from '../project-history/git.js';

export type GitLabWorkspaceDestination = Pick<WorkspaceDirectoryItem, 'workspaceId' | 'workspaceMemberId' | 'workspaceType'>;

/** A remote namespace selects its authenticated destination, independently of the active source space. */
export function gitLabWorkspaceDestination(items: readonly WorkspaceDirectoryItem[], namespace: 'personal' | { groupId: number }, groupWorkspaceId: string | null): GitLabWorkspaceDestination {
  const candidates = items.filter(item => namespace === 'personal'
    ? item.workspaceType === 'personal'
    : item.workspaceType === 'team' && item.workspaceId === groupWorkspaceId);
  const item = candidates.length === 1 ? candidates[0] : null;
  if (!item || item.memberStatus !== 'active' || item.lifecycleState !== 'active' || !item.workspaceMemberId) {
    throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'the repository destination could not be verified', { retryable: true });
  }
  return { workspaceId: item.workspaceId, workspaceMemberId: item.workspaceMemberId, workspaceType: item.workspaceType };
}
