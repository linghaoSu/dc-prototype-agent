import type { ProjectMetadata } from '@open-design/contracts';

import { NativeWorkspaceAuthorityError } from './services/native-workspace-authority.js';

/**
 * The catalogue partition a run may resolve Skill-like entries from.
 *
 * `workspaceMemberId` is nullable on purpose: the project binding can name a
 * Workspace before it names the member who created the project, and a run must
 * still see that Workspace's Skills rather than fall back to the unscoped
 * local roots.
 */
export interface SkillCatalogScope {
  workspaceId: string;
  workspaceMemberId: string | null;
}

/** The project-row shape this resolver reads; deliberately structural. */
export interface SkillCatalogWorkspaceBinding {
  workspaceId?: unknown;
  createdByWorkspaceMemberId?: unknown;
}

function stagedLocalCatalogScope(value: unknown): SkillCatalogScope | null {
  const scope = value as { workspaceId?: unknown; workspaceMemberId?: unknown } | undefined;
  const workspaceId = typeof scope?.workspaceId === 'string' ? scope.workspaceId.trim() : '';
  const workspaceMemberId = typeof scope?.workspaceMemberId === 'string'
    ? scope.workspaceMemberId.trim()
    : '';
  return workspaceId && workspaceMemberId ? { workspaceId, workspaceMemberId } : null;
}

/**
 * Resolve the Skill catalogue partition for one project's run.
 *
 * The invariant this exists to hold: **every surface that resolves a
 * user-selected Skill for a run resolves it from the same partition.** The
 * system-prompt composer and OD Next's frozen-package capture both answer
 * "which Skills can this run see", and a run that admits a Skill through one
 * and cannot find it through the other would silently drop the user's
 * selection.
 *
 * Resource provenance is intentionally independent from project attribution. A
 * Home selection can be staged while Workspace identity is still transitioning,
 * so a staged local catalogue partition wins over the project's Workspace
 * binding: the first run then reads the same local record without waiting for
 * identity discovery, and without treating the staged value as remote
 * membership authority.
 */
export function resolveSkillCatalogScope(input: {
  metadata?: ProjectMetadata | null | undefined;
  workspaceBinding?: SkillCatalogWorkspaceBinding | null | undefined;
  /**
   * Multi-user daemons pass the result of `verifyStagedCatalogScopeForRun`
   * here so the persisted value is never read unverified. `undefined` (the
   * single-user lane) reads the persisted staged scope as before.
   */
  verifiedStagedScope?: SkillCatalogScope | null | undefined;
}): SkillCatalogScope | null {
  const staged = input.verifiedStagedScope !== undefined
    ? input.verifiedStagedScope
    : stagedLocalCatalogScope(
      (input.metadata as { localCatalogScopes?: { skill?: unknown } } | null | undefined)
        ?.localCatalogScopes?.skill,
    );
  if (staged) return staged;
  const binding = input.workspaceBinding;
  if (!binding?.workspaceId) return null;
  return {
    workspaceId: String(binding.workspaceId),
    workspaceMemberId: typeof binding.createdByWorkspaceMemberId === 'string'
      ? binding.createdByWorkspaceMemberId
      : null,
  };
}

/** One row of the run actor's fresh Workspace directory. */
export interface RunActorWorkspaceMembership {
  workspaceId: string;
  workspaceMemberId: string;
  memberStatus?: string;
  lifecycleState?: string;
}

/**
 * Multi-user run start: decide whether a persisted staged catalogue scope may
 * be read for THIS run actor.
 *
 * The staged pair is client provenance captured at project creation; on a
 * shared daemon it must never become read authority on its own. It is
 * honoured only when
 *  - it equals the project binding's creator pair (exactly what an unstaged
 *    project already resolves, so it widens nothing and needs no Hub read), or
 *  - the run actor's fresh directory names that exact pair as an active
 *    membership in an active Workspace.
 *
 * Anything else is ignored: the run reads the project's bound Workspace as the
 * actor's own member there, or team-visible resources only when the actor has
 * no such pair or the directory cannot be read. An unbound project has no
 * Workspace to fall back to, and reading the unscoped catalogue would widen
 * access further, so that case is refused.
 *
 * Returns `null` when nothing was staged; the caller then keeps its ordinary
 * binding resolution.
 */
export async function verifyStagedCatalogScopeForRun(input: {
  staged: unknown;
  workspaceBinding: SkillCatalogWorkspaceBinding | null | undefined;
  readActorMemberships: () => Promise<readonly RunActorWorkspaceMembership[]>;
}): Promise<SkillCatalogScope | null> {
  const staged = stagedLocalCatalogScope(input.staged);
  if (!staged) return null;
  const bindingWorkspaceId = typeof input.workspaceBinding?.workspaceId === 'string'
    ? input.workspaceBinding.workspaceId.trim()
    : '';
  const bindingCreatorMemberId =
    typeof input.workspaceBinding?.createdByWorkspaceMemberId === 'string'
      ? input.workspaceBinding.createdByWorkspaceMemberId.trim()
      : '';
  if (
    bindingWorkspaceId
    && bindingCreatorMemberId
    && staged.workspaceId === bindingWorkspaceId
    && staged.workspaceMemberId === bindingCreatorMemberId
  ) {
    return staged;
  }
  let memberships: readonly RunActorWorkspaceMembership[] = [];
  try {
    memberships = (await input.readActorMemberships()).filter(
      (item) => item.memberStatus === 'active' && item.lifecycleState === 'active',
    );
  } catch {
    // Unverifiable is unauthorized: fall through to the narrowest fallback.
  }
  if (memberships.some((item) =>
    item.workspaceId === staged.workspaceId
    && item.workspaceMemberId === staged.workspaceMemberId)) {
    return staged;
  }
  if (!bindingWorkspaceId) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
  const actorMember = memberships.find((item) => item.workspaceId === bindingWorkspaceId);
  return {
    workspaceId: bindingWorkspaceId,
    workspaceMemberId: actorMember?.workspaceMemberId ?? null,
  };
}
