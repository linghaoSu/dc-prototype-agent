// Home hero "Save to" (2026-10-29). Where a new project lives is a first-class
// choice on the hero: it follows the CURRENT workspace — a team workspace lands
// on its GitLab group (a private deployment is one team), a personal one on
// "Only me" (a local managed project, as before) — until the user picks
// something else. The repo name is never required: without one the create body
// carries no slug and the daemon derives it from the project name, suffixing a
// path the group already has.

import { useCallback, useEffect, useState } from 'react';
import { canCreateProjectInGroup, projectCreationRefusal } from '@open-design/contracts';
import type { GitLabGroupItem, GitLabGroupsResponse, ProjectCreationRefusal, WorkspaceType } from '@open-design/contracts';

import { fetchGitLabGroups, GitLabScopeRequiredError } from '../../providers/user-account';
import { effectiveGitLabSlug } from '../GitLabDestinationPreview';
import type { GitLabNamespaceChoice } from './GitLabNamespacePicker';

/** A team the requester belongs to but cannot create projects in, and why. */
export interface BlockedTeam {
  group: GitLabGroupItem;
  refusal: ProjectCreationRefusal;
}

export type HomeDestinationGroups =
  | { kind: 'loading' }
  | { kind: 'ready'; groups: GitLabGroupItem[]; blocked?: BlockedTeam[] }
  | { kind: 'scope' }
  | { kind: 'unavailable' };

export interface HomeDestinationWorkspace {
  workspaceId: string;
  workspaceType: WorkspaceType;
}

/** The `gitlab` part of a create body (same contract as the New project panel). */
export type HomeDestinationGitLabBody = {
  namespace: 'personal' | { groupId: number };
  slug?: string;
  teamName: string | null;
  mergePolicy: 'direct_merge' | 'requires_approval';
  requiredApprovals: number;
};

export function choiceFromGroup(g: GitLabGroupItem): GitLabNamespaceChoice {
  return { kind: 'group', groupId: g.id, fullPath: g.fullPath, fullName: g.fullName || g.fullPath, mergePolicy: g.mergePolicy, requiredApprovals: g.requiredApprovals };
}

/**
 * The minimum membership the groups request asks for: Developer. Whether a
 * member may actually create there is the group's own `project_creation_level`.
 */
export const CREATE_GROUPS_MIN_ACCESS_LEVEL = 30;

/** Teams the requester can create a project in: allowed by the group's creation level, and already a Workspace. */
export function creatableGroups(resp: GitLabGroupsResponse): GitLabGroupItem[] {
  return resp.items.filter((g) => canCreateProjectInGroup(g) && g.isWorkspace !== false);
}

/**
 * Teams (already Workspaces) the requester is in but whose `project_creation_level`
 * does not let them create — shown disabled with the reason instead of hidden,
 * so a team missing from the list is never a mystery.
 */
export function blockedGroups(resp: GitLabGroupsResponse): BlockedTeam[] {
  const out: BlockedTeam[] = [];
  for (const group of resp.items) {
    if (group.isWorkspace === false) continue;
    const refusal = projectCreationRefusal(group);
    if (refusal) out.push({ group, refusal });
  }
  return out;
}

/** The destination before the user picks: the current team's group when they can create there, else Only me. */
export function defaultHomeDestination(groups: HomeDestinationGroups, workspace: HomeDestinationWorkspace | null): GitLabNamespaceChoice {
  if (groups.kind !== 'ready' || workspace?.workspaceType !== 'team') return { kind: 'managed' };
  const own = groups.groups.find((g) => g.workspaceId === workspace.workspaceId);
  return own ? choiceFromGroup(own) : { kind: 'managed' };
}

/** `undefined` = a plain managed project. A repo name is sent only when the user typed one. */
export function homeDestinationGitLabBody(choice: GitLabNamespaceChoice, repoName: string | null): HomeDestinationGitLabBody | undefined {
  const slug = repoName?.trim() ? { slug: effectiveGitLabSlug(repoName, '') } : {};
  if (choice.kind === 'personal') return { namespace: 'personal', ...slug, teamName: null, mergePolicy: 'direct_merge', requiredApprovals: 0 };
  if (choice.kind === 'group') return { namespace: { groupId: choice.groupId }, ...slug, teamName: choice.fullName, mergePolicy: choice.mergePolicy, requiredApprovals: choice.requiredApprovals };
  return undefined;
}

export interface UseHomeDestination {
  value: GitLabNamespaceChoice;
  groups: HomeDestinationGroups;
  /** A team workspace is still resolving its group: Run would otherwise land on Only me. */
  pending: boolean;
  choose: (choice: GitLabNamespaceChoice) => void;
  /** Back to following the current workspace (after a create, or a workspace switch). */
  reset: () => void;
}

export function useHomeDestination({ enabled, workspace, fetchGroups = fetchGitLabGroups }: {
  enabled: boolean;
  workspace: HomeDestinationWorkspace | null;
  /** Test seam. */
  fetchGroups?: typeof fetchGitLabGroups;
}): UseHomeDestination {
  const [groups, setGroups] = useState<HomeDestinationGroups>({ kind: 'loading' });
  const [explicit, setExplicit] = useState<GitLabNamespaceChoice | null>(null);
  const workspaceId = workspace?.workspaceId ?? null;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setGroups({ kind: 'loading' });
    fetchGroups({ minAccessLevel: CREATE_GROUPS_MIN_ACCESS_LEVEL, refresh: true })
      .then((resp) => { if (!cancelled) setGroups({ kind: 'ready', groups: creatableGroups(resp), blocked: blockedGroups(resp) }); })
      .catch((err: unknown) => { if (!cancelled) setGroups({ kind: err instanceof GitLabScopeRequiredError ? 'scope' : 'unavailable' }); });
    return () => { cancelled = true; };
  }, [enabled, fetchGroups, workspaceId]);

  // Switching workspace re-follows the new one.
  useEffect(() => { setExplicit(null); }, [workspaceId]);

  const choose = useCallback((choice: GitLabNamespaceChoice) => setExplicit(choice), []);
  const reset = useCallback(() => setExplicit(null), []);
  if (!enabled) return { value: { kind: 'managed' }, groups, pending: false, choose, reset };
  return {
    value: explicit ?? defaultHomeDestination(groups, workspace),
    groups,
    pending: explicit === null && groups.kind === 'loading' && workspace?.workspaceType === 'team',
    choose,
    reset,
  };
}
