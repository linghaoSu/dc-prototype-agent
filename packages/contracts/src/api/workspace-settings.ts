// ---------------------------------------------------------------------------
// F14b — workspace publishing policy ("merge policy") and eligible GitLab
// groups, as the daemon passes them through (`routes/workspace-settings.ts`)
// and the web/CLI consume them. The hub is a zero-dependency tool and cannot
// import this package; its `workspace-settings-service.ts` is the source of
// the grammar, mirrored here.
// ---------------------------------------------------------------------------

import type { WorkspaceDirectoryItem } from './collab.js';

export const WORKSPACE_MERGE_POLICIES = ['direct_merge', 'requires_approval'] as const;
export type WorkspaceMergePolicy = (typeof WORKSPACE_MERGE_POLICIES)[number];

/** `requiredApprovals` bounds under `requires_approval`. */
export const WORKSPACE_REQUIRED_APPROVALS_MIN = 1;
export const WORKSPACE_REQUIRED_APPROVALS_MAX = 10;

export function isWorkspaceMergePolicy(value: unknown): value is WorkspaceMergePolicy {
  return typeof value === 'string' && (WORKSPACE_MERGE_POLICIES as readonly string[]).includes(value);
}

/** CLI input aliases (`direct`, `requires-approval`) normalised to the wire enum; null when unknown. */
export function normalizeWorkspaceMergePolicy(input: string): WorkspaceMergePolicy | null {
  const v = input.trim().toLowerCase().replace(/-/g, '_');
  if (v === 'direct' || v === 'direct_merge') return 'direct_merge';
  if (v === 'requires_approval' || v === 'approval') return 'requires_approval';
  return null;
}

/**
 * Hub workspace-id grammar — mirrors `WORKSPACE_ID_PATTERN` in
 * `tools/od-hub/src/shared/wire.ts` (the hub cannot import this package).
 * The daemon rejects anything else with 400 before it reaches the hub, and the
 * fake hub 404s exactly what the real hub 404s; conformance pins the two.
 */
export const HUB_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export type WorkspaceSettingsSource = 'personal' | 'default' | 'stored';

/** GET /api/workspaces/:id/settings — hub GET /workspaces/:id/settings forwarded verbatim. */
export interface WorkspaceSettingsResponse {
  mergePolicy: WorkspaceMergePolicy;
  /** 0 under `direct_merge`; 1..10 otherwise. */
  requiredApprovals: number;
  /** 0 = no stored row (default or personal). */
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
  source: WorkspaceSettingsSource;
  /** Server truth (owner/admin or hub operator); never re-derived client-side. */
  canEdit: boolean;
}

/** PUT /api/workspaces/:id/settings — CAS on `revision`. */
export interface WorkspaceSettingsPutRequest {
  mergePolicy: WorkspaceMergePolicy;
  /** Required 1..10 under `requires_approval`; absent or 0 under `direct_merge`. */
  requiredApprovals?: number;
  revision: number;
}
export interface WorkspaceSettingsPutResponse { revision: number; updatedAt: string }

/** One eligible group on GET /api/gitlab/groups. */
export interface GitLabGroupItem {
  id: number;
  fullPath: string;
  fullName: string;
  accessLevel: number;
  workspaceId: string;
  /** Exact current membership identity. Null only for a listed subgroup that is not yet a Workspace. */
  workspaceMemberId: string | null;
  /** Current GitLab-backed lifecycle used to reject locked/deleting destinations. */
  lifecycleState: WorkspaceDirectoryItem['lifecycleState'];
  mergePolicy: WorkspaceMergePolicy;
  /** Effective count folded with the policy: 0 under `direct_merge`, 1..10 otherwise. */
  requiredApprovals: number;
  /** Parent GitLab group id; null for a top-level group. */
  parentId: number | null;
  /** Already a Workspace for the caller. A subgroup not yet used through OD is `false`. */
  isWorkspace: boolean;
  /**
   * The group's GitLab `project_creation_level` — who may create projects in it.
   * Null when the hub or GitLab did not say (treated as GitLab's default, Maintainer).
   * Ask `canCreateProjectInGroup` rather than comparing `accessLevel` yourself.
   */
  projectCreationLevel: GitLabProjectCreationLevel | null;
}

/** GitLab group `project_creation_level` values. */
export type GitLabProjectCreationLevel = 'noone' | 'owner' | 'maintainer' | 'developer' | 'administrator';

const PROJECT_CREATION_LEVELS: readonly GitLabProjectCreationLevel[] = ['noone', 'owner', 'maintainer', 'developer', 'administrator'];

export function normalizeGitLabProjectCreationLevel(value: unknown): GitLabProjectCreationLevel | null {
  return typeof value === 'string' && (PROJECT_CREATION_LEVELS as readonly string[]).includes(value)
    ? value as GitLabProjectCreationLevel
    : null;
}

/**
 * The minimum GitLab access level that may create a project in a group with
 * this `project_creation_level`; null = nobody through Design Loom (`noone`, or
 * `administrator`, which is an instance role no member level grants). Unknown
 * falls back to GitLab's default, Maintainer.
 */
export function projectCreationMinAccessLevel(level: GitLabProjectCreationLevel | null | undefined): number | null {
  switch (level) {
    case 'developer': return 30;
    case 'owner': return 50;
    case 'noone':
    case 'administrator': return null;
    default: return 40;
  }
}

/** Can a member at `accessLevel` create a project in this group? The one rule every surface asks. */
export function canCreateProjectInGroup(group: { accessLevel: number; projectCreationLevel?: GitLabProjectCreationLevel | null }): boolean {
  const floor = projectCreationMinAccessLevel(group.projectCreationLevel);
  return floor !== null && group.accessLevel >= floor;
}

/**
 * Why a member cannot create a project in this group, as a stable code the UI
 * and `od project create` both show — or null when they can. `requiredAccessLevel`
 * is the lowest GitLab role the group lets create (30 Developer, 40 Maintainer, 50 Owner).
 */
export type ProjectCreationRefusal =
  | { code: 'PROJECT_CREATION_ROLE_REQUIRED'; requiredAccessLevel: 30 | 40 | 50 }
  | { code: 'PROJECT_CREATION_DISABLED' };

export function projectCreationRefusal(group: { accessLevel: number; projectCreationLevel?: GitLabProjectCreationLevel | null }): ProjectCreationRefusal | null {
  if (canCreateProjectInGroup(group)) return null;
  const floor = projectCreationMinAccessLevel(group.projectCreationLevel);
  return floor === null ? { code: 'PROJECT_CREATION_DISABLED' } : { code: 'PROJECT_CREATION_ROLE_REQUIRED', requiredAccessLevel: floor as 30 | 40 | 50 };
}

export interface GitLabGroupsResponse {
  personal: { workspaceId: string; fullPath: string | null; mergePolicy: 'direct_merge' };
  items: GitLabGroupItem[];
  page: number;
  perPage: number;
  total: number;
}

export type WorkspaceGitLabVisibility = 'private' | 'internal' | 'public';

/**
 * POST /api/workspaces — one GitLab group backs every Workspace. Exactly one of:
 *  - `{ groupId }` use an existing group the caller belongs to;
 *  - `{ parentId, name, path }` create a subgroup under an existing group;
 *  - `{ name, path }` create a new top-level group.
 */
export interface WorkspaceCreateRequest {
  name?: string;
  path?: string;
  visibility?: WorkspaceGitLabVisibility;
  groupId?: number;
  parentId?: number;
}

export interface WorkspaceCreateResponse {
  workspace: WorkspaceDirectoryItem;
  gitlab: {
    id: number;
    fullPath: string;
    webUrl: string;
    visibility: WorkspaceGitLabVisibility;
  };
}

export const WORKSPACE_SETTINGS_PATH = (workspaceId: string): string => `/api/workspaces/${encodeURIComponent(workspaceId)}/settings`;
export const WORKSPACE_SETTINGS_ROUTE = '/api/workspaces/:workspaceId/settings';
export const GITLAB_GROUPS_PATH = '/api/gitlab/groups';
export const WORKSPACE_CREATE_PATH = '/api/workspaces';
