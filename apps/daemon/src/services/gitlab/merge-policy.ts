// F14d §5 step 3 — where the publish approval policy comes from, fail-CLOSED.
//
// A personal-namespace project is always `direct_merge` (F14b fixes personal
// policy). A group project's policy lives on the hub workspace bound to that
// GitLab group. The daemon never accepts a workspace id from a client body; it
// resolves `groupId → workspaceId` through the hub's `/gitlab/groups` answer
// at create time AND again at publish time (a hub-side rebinding is honoured).
// Any hub miss — non-200, exception, unknown group, no bound workspace — is
// `GITLAB_UNAVAILABLE` 503, never "assume direct".

import { canCreateProjectInGroup, normalizeGitLabProjectCreationLevel } from '@open-design/contracts';

import { ProjectHistoryError } from '../project-history/git.js';

export interface MergePolicy { mergePolicy: 'direct_merge' | 'requires_approval'; requiredApprovals: number }

export type HubResult = { status: number; body?: unknown };

export interface MergePolicyHub {
  gitlabGroups(controlKey: string, query: { minAccessLevel?: number; refresh?: boolean }): Promise<HubResult>;
  workspaceSettings(controlKey: string, workspaceId: string): Promise<HubResult>;
}

export class MergePolicyError extends ProjectHistoryError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('GITLAB_UNAVAILABLE', 503, message, { retryable: true, ...(details ?? {}) });
    this.name = 'MergePolicyError';
  }
}

export const DIRECT_MERGE: MergePolicy = { mergePolicy: 'direct_merge', requiredApprovals: 0 };

/** Parses a hub `/workspaces/:id/settings` body; unknown shapes are the stricter policy. */
export function parseWorkspacePolicy(body: unknown): MergePolicy {
  const b = (body ?? {}) as { mergePolicy?: unknown; requiredApprovals?: unknown };
  const mergePolicy = b.mergePolicy === 'direct_merge' ? 'direct_merge' : 'requires_approval';
  const required = mergePolicy === 'direct_merge' ? 0 : Math.max(1, Math.min(10, Number(b.requiredApprovals) || 1));
  return { mergePolicy, requiredApprovals: required };
}

/**
 * `groupId → workspaceId` through the hub's groups listing (membership floor
 * `minAccessLevel`, 30 = every member the hub lists). The Maintainer check for
 * create is NOT done here: the scaffold's `verify_access` step asks GitLab live
 * (J3/D5) and records `failed{verify_access, GITLAB_MAINTAINER_REQUIRED}`.
 * Throws GITLAB_UNAVAILABLE on any miss — the caller must not persist or publish.
 */
export async function workspaceIdForGroup(hub: MergePolicyHub | null, controlKey: string | null, groupId: number, minAccessLevel: number): Promise<string> {
  return (await listedGroup(hub, controlKey, groupId, minAccessLevel)).workspaceId;
}

/**
 * `groupId → workspaceId` for a destination the caller puts a NEW repository
 * in — a design system created in a group, a project or design system moved
 * into one. The rule is the one creating a project follows: the group's own
 * GitLab `project_creation_level` (`canCreateProjectInGroup`), so a Developer
 * may use a group that lets Developers create projects. Below it →
 * `GITLAB_MAINTAINER_REQUIRED` 403 (the code every reader already maps);
 * any hub miss stays `GITLAB_UNAVAILABLE`.
 */
export async function creatableWorkspaceIdForGroup(hub: MergePolicyHub | null, controlKey: string | null, groupId: number): Promise<string> {
  const hit = await listedGroup(hub, controlKey, groupId, 30);
  const accessLevel = Number(hit.accessLevel) || 0;
  if (!canCreateProjectInGroup({ accessLevel, projectCreationLevel: normalizeGitLabProjectCreationLevel(hit.projectCreationLevel) })) {
    throw new ProjectHistoryError('GITLAB_MAINTAINER_REQUIRED', 403, 'this team does not let you create projects in it', { groupId, accessLevel });
  }
  return hit.workspaceId;
}

async function listedGroup(hub: MergePolicyHub | null, controlKey: string | null, groupId: number, minAccessLevel: number): Promise<{ workspaceId: string; accessLevel?: unknown; projectCreationLevel?: unknown }> {
  if (!hub || !controlKey) throw new MergePolicyError('the team workspace could not be resolved');
  let result: HubResult;
  try {
    result = await hub.gitlabGroups(controlKey, { minAccessLevel, refresh: true });
  } catch {
    throw new MergePolicyError('the team workspace could not be resolved');
  }
  if (result.status !== 200) throw new MergePolicyError('the team workspace could not be resolved', { hubStatus: result.status });
  const items = ((result.body as { items?: Array<{ id?: unknown; workspaceId?: unknown; accessLevel?: unknown; projectCreationLevel?: unknown }> } | null)?.items ?? []);
  const hit = items.find((g) => Number(g.id) === groupId);
  if (!hit || typeof hit.workspaceId !== 'string' || !hit.workspaceId) throw new MergePolicyError('this team has no workspace bound to it', { groupId });
  return { workspaceId: hit.workspaceId, accessLevel: hit.accessLevel, projectCreationLevel: hit.projectCreationLevel };
}

export interface PolicyProjectGitLab { namespaceKind?: string; groupId?: number | null; workspaceId?: string | null }

/**
 * The publish-time policy. Personal → direct. Group → re-resolve the workspace
 * by `groupId` (falling back to the persisted `workspaceId` only when the
 * project predates F14d and has no `groupId`), then read its settings. A
 * group project with neither is refused — it is never `direct_merge`.
 */
export async function mergePolicyFor(hub: MergePolicyHub | null, controlKey: string | null, gitlab: PolicyProjectGitLab): Promise<MergePolicy> {
  if (gitlab.namespaceKind === 'personal') return DIRECT_MERGE;
  if (gitlab.namespaceKind !== 'group') {
    // Pre-F14d connected project: no namespace facts. A bound workspace decides; nothing bound → direct (as before F14d).
    if (!gitlab.workspaceId) return DIRECT_MERGE;
  }
  if (!hub || !controlKey) throw new MergePolicyError('the workspace policy is unavailable');
  let workspaceId: string | null = null;
  if (typeof gitlab.groupId === 'number' && gitlab.groupId > 0) {
    workspaceId = await workspaceIdForGroup(hub, controlKey, gitlab.groupId, 30);
  } else if (gitlab.workspaceId) {
    workspaceId = gitlab.workspaceId;
  }
  if (!workspaceId) throw new MergePolicyError('this team has no workspace bound to it');
  let result: HubResult;
  try {
    result = await hub.workspaceSettings(controlKey, workspaceId);
  } catch {
    throw new MergePolicyError('the workspace policy is unavailable');
  }
  if (result.status !== 200) throw new MergePolicyError('the workspace policy is unavailable', { hubStatus: result.status });
  return parseWorkspacePolicy(result.body);
}
