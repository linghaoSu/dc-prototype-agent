/**
 * The workspace's default design system: the design system a NEW project in
 * this workspace starts with (the composer's design-system chip is preselected
 * with it; a project can still pick another). One per workspace, shared by
 * every member, kept by the daemon.
 *
 *   GET /api/workspaces/:workspaceId/design-system-default   any member
 *   PUT /api/workspaces/:workspaceId/design-system-default   team: owner/admin
 *                                                            (GitLab Maintainer+)
 *                                                            or a hub operator;
 *                                                            personal: its owner
 *
 * Only the design system's identity is stored. Which version a new project
 * gets is decided at project creation like any explicit pick (a team design
 * system resolves its latest published version), so publishing a new version
 * needs no change here. A default that is no longer in the caller's catalogue
 * (deleted, or not visible) is reported as stored but not applied by clients.
 */
export interface WorkspaceDesignSystemDefaultResponse {
  workspaceId: string;
  /** `null` when no default is set. */
  designSystemId: string | null;
  updatedAt: number | null;
  /** hub user id of whoever set it last. */
  updatedBy: string | null;
  /** Whether the caller may change it (the server's answer, never re-derived). */
  canEdit: boolean;
}

export interface PutWorkspaceDesignSystemDefaultRequest {
  /** `null` clears the default. */
  designSystemId: string | null;
}

/** Design-system ids the default may name: catalogue ids such as `dao-style` or `user:abc`. */
export const WORKSPACE_DEFAULT_DESIGN_SYSTEM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,199}$/;

export const WORKSPACE_DESIGN_SYSTEM_DEFAULT_ROUTE = '/api/workspaces/:workspaceId/design-system-default';
export const WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH = (workspaceId: string): string =>
  `/api/workspaces/${encodeURIComponent(workspaceId)}/design-system-default`;

/**
 * Whether a design system may be a workspace's default. A GROUP workspace's
 * default must be one every member can use: a built-in/preset system, or a team
 * design system of that workspace. A personal workspace may use any design
 * system its owner can see. The daemon enforces this on PUT; the UI offers
 * only these. Pure: `system` is a catalogue summary.
 */
export function isWorkspaceDefaultDesignSystemCandidate(
  system: {
    source?: string;
    status?: string;
    title?: string;
    teamSynced?: boolean;
    gitlab?: { workspaceId?: string | null } | null;
  },
  workspace: { workspaceId: string; workspaceType: 'personal' | 'team' | string },
): boolean {
  if (!system.title) return false;
  if ((system.status ?? 'published') !== 'published') return false;
  if (workspace.workspaceType !== 'team') return true;
  if (system.source === 'built-in' || system.source === 'installed') return true;
  if (system.gitlab?.workspaceId === workspace.workspaceId) return true;
  return system.teamSynced === true;
}

/** How a project creation used the workspace default (`CreateProjectResponse`). */
export interface ProjectCreateDesignSystemDefault {
  source: 'workspace';
  designSystemId: string;
  /** false: the default is no longer available here; the project got none. */
  applied: boolean;
}
