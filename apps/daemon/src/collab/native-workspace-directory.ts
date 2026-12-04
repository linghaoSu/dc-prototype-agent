import type {
  CollabMemberRole,
  WorkspaceDirectoryItem,
  WorkspaceLifecycleState,
  WorkspaceType,
} from '@open-design/contracts';

const WORKSPACE_TYPES = new Set<WorkspaceType>(['personal', 'team']);
const ROLES = new Set<CollabMemberRole>(['owner', 'admin', 'member']);
const LIFECYCLE_STATES = new Set<WorkspaceLifecycleState>([
  'active',
  'locked',
  'deleting',
  'deleted',
]);
const GITLAB_ACCESS_LEVELS = new Set([20, 30, 40, 50]);

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseDirectoryItem(input: unknown): WorkspaceDirectoryItem | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const workspaceId = stringValue(raw.workspaceId);
  const workspaceName = stringValue(raw.workspaceName);
  const workspaceMemberId = stringValue(raw.workspaceMemberId);
  if (!workspaceId || !workspaceName || !workspaceMemberId) return null;
  if (!WORKSPACE_TYPES.has(raw.workspaceType as WorkspaceType)) return null;
  if (!ROLES.has(raw.role as CollabMemberRole)) return null;
  if (!GITLAB_ACCESS_LEVELS.has(raw.gitlabAccessLevel as number)) return null;
  if (raw.memberStatus !== 'active') return null;
  if (!LIFECYCLE_STATES.has(raw.lifecycleState as WorkspaceLifecycleState)) return null;

  const item: WorkspaceDirectoryItem = {
    workspaceId,
    workspaceName,
    workspaceType: raw.workspaceType as WorkspaceType,
    workspaceMemberId,
    role: raw.role as CollabMemberRole,
    gitlabAccessLevel: raw.gitlabAccessLevel as 20 | 30 | 40 | 50,
    memberStatus: 'active',
    lifecycleState: raw.lifecycleState as WorkspaceLifecycleState,
  };
  const workspaceIconKey = stringValue(raw.workspaceIconKey);
  if (workspaceIconKey) item.workspaceIconKey = workspaceIconKey;
  return item;
}

/**
 * Strictly validate a native Hub directory envelope. Native authority callers
 * reject the whole response when one row is malformed instead of silently
 * granting authority from a partial directory.
 */
export function parseNativeHubWorkspaceDirectory(
  input: unknown,
): WorkspaceDirectoryItem[] | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as { items?: unknown };
  if (!Array.isArray(raw.items)) return null;
  const items: WorkspaceDirectoryItem[] = [];
  for (const entry of raw.items) {
    const item = parseDirectoryItem(entry);
    if (!item) return null;
    items.push(item);
  }
  return items;
}
