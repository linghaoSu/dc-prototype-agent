import type { WorkspaceCollabContext } from '@open-design/contracts';
import type { Project } from '../types';

/** Answers "is this project shared to the workspace?" for one project id. */
export type SharedProjectPredicate = (projectId: string) => boolean;

/**
 * The ONE answer to "is this project shared?".
 *
 * The invariant: **a project is shared if its authoritative row in the
 * current workspace says `team`, OR we shared it in this session; and it is
 * not shared if we unshared it in this session.** The session layer makes the
 * state flip immediately instead of waiting for the next workspace list.
 *
 * Every reader of that answer must call this predicate — the card's 共享 badge
 * AND the 全部项目 / 草稿 partition below. Do not re-derive this union at a call
 * site; pass the predicate down instead.
 *
 * The hub team-project catalog used to be a third witness; it was retired with
 * the hub-shared project lane (Q-A, 2026-11-16). Team projects are
 * GitLab-backed and carry `workspaceVisibility: 'team'` on their local row.
 */
export function createSharedProjectPredicate(input: {
  /** Local card rows carrying the daemon-authoritative workspace visibility. */
  localProjects?: readonly Project[];
  /** Exact workspace whose local visibility may be used as evidence. */
  workspaceContext?: WorkspaceCollabContext | null;
  /** Ids shared in this session, before the workspace list caught up. */
  sharedThisSession?: ReadonlySet<string>;
  /** Ids unshared in this session, before the workspace list caught up. */
  unsharedThisSession?: ReadonlySet<string>;
}): SharedProjectPredicate {
  const { sharedThisSession, unsharedThisSession } = input;
  const workspaceContext = input.workspaceContext ?? null;
  const locallyTeamVisible = new Set(
    (workspaceContext ? input.localProjects ?? [] : [])
      .filter(
        (project) =>
          project.workspaceVisibility === 'team' &&
          project.workspaceId === workspaceContext?.workspaceId,
      )
      .map((project) => project.id),
  );
  return (projectId: string) => {
    if (unsharedThisSession?.has(projectId) === true) return false;
    return (
      locallyTeamVisible.has(projectId) ||
      sharedThisSession?.has(projectId) === true
    );
  };
}

/**
 * Answers "does this project belong to the workspace we are looking at?".
 *
 * The invariant: **a project belongs to exactly one workspace, and a grid may
 * only show the projects belonging to the workspace the user is in.** That is
 * the 2026-07-21 product ruling — 「草稿和分享的方案都是和 workspace 绑定的」 —
 * so switching workspaces has to change which drafts you see.
 *
 * Evidence-gated, deliberately. A project is excluded ONLY on positive evidence
 * that it belongs somewhere else: `workspaceId` present AND different. Absent
 * means the daemon has not bound it yet (a pre-workspace project awaiting
 * adoption) or the row came from a reader that does not carry the binding — in
 * both cases hiding it would be worse than showing it, because a project the
 * user can see in no workspace at all is indistinguishable from a lost one.
 *
 * A null `workspaceContext` (signed out, or a purely local client) has no
 * workspace to compare against, so nothing is excluded.
 */
export function belongsToWorkspace(
  project: Project,
  workspaceContext: WorkspaceCollabContext | null,
): boolean {
  if (!workspaceContext) return true;
  const projectWorkspaceId = project.workspaceId;
  if (typeof projectWorkspaceId !== 'string' || projectWorkspaceId.length === 0) return true;
  return projectWorkspaceId === workspaceContext.workspaceId;
}

/**
 * The card list behind the 全部项目 grid.
 *
 * The invariant: **only SHARED projects appear here.** A project becomes shared
 * when the user takes the share action; until then it lives in 草稿 and nowhere
 * else. That is a product decision, recorded on the acceptance doc
 * (2026-07-20): "项目要用户点击共享动作才会共享，不然默认是会到草稿里". A previous
 * change read the grid's name literally and let every local project in — do not
 * redo that without checking with product first.
 *
 * Workspace type does NOT change this rule: a personal workspace's projects
 * split across the two grids exactly like a team workspace's do.
 */
export function buildAllProjectsList(input: {
  projects: Project[];
  workspaceContext: WorkspaceCollabContext | null;
  /**
   * The shared-state answer, so this grid and the card badge cannot disagree.
   * Defaults to local visibility alone; callers that own an optimistic session
   * layer pass {@link createSharedProjectPredicate}'s result instead.
   */
  isShared?: SharedProjectPredicate;
}): Project[] {
  const { projects, workspaceContext } = input;
  // No workspace context at all (signed out, or a purely local client): there is
  // no sharing concept to partition by, so fall back to the local list rather
  // than render an empty grid.
  if (!workspaceContext) return projects;
  const isShared = input.isShared ?? createSharedProjectPredicate({
    localProjects: projects,
    workspaceContext,
  });
  // Only this workspace's projects, so the grid cannot render another
  // workspace's local rows while a switch is still in flight.
  return projects.filter(
    (project) => belongsToWorkspace(project, workspaceContext) && isShared(project.id),
  );
}

/**
 * The card list behind the 草稿 grid: the member's own projects that are NOT
 * shared yet.
 *
 * 草稿 and 全部项目 are complements, not overlapping views — sharing is the
 * explicit action that moves a project from one to the other. A shared project
 * lingering in 草稿 reads as "it did not move".
 *
 * Both halves must therefore read the SAME shared-state answer as the card's
 * 共享 badge; see {@link createSharedProjectPredicate}. And, like 全部项目, the
 * split applies to a personal workspace too — its projects can be shared.
 *
 * The two grids partition **the local projects belonging to the current
 * workspace** — see {@link belongsToWorkspace}. They never partitioned the whole
 * local list in a meaningful sense: before the workspace filter, a draft created
 * in workspace A sat in workspace B's 草稿 too, which is the bug the 2026-07-21
 * ruling ended. A project bound elsewhere now belongs to neither grid here, and
 * appears in exactly one grid in the workspace that owns it.
 */
export function buildDraftsList(input: {
  projects: Project[];
  workspaceContext: WorkspaceCollabContext | null;
  /** See {@link buildAllProjectsList}'s `isShared`; pass the same predicate. */
  isShared?: SharedProjectPredicate;
}): Project[] {
  const { projects, workspaceContext } = input;
  // No workspace context: nothing can be shared, so every project is a draft.
  if (!workspaceContext) return projects;
  const isShared = input.isShared ?? createSharedProjectPredicate({
    localProjects: projects,
    workspaceContext,
  });
  return projects.filter(
    (project) => belongsToWorkspace(project, workspaceContext) && !isShared(project.id),
  );
}
