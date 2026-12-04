export interface WorkspaceDesignSystemBindingWitness {
  workspaceId: string;
  visibility: string;
  resourceState: string | null;
  createdByWorkspaceMemberId: string | null;
}

export function ownedDesignSystemSourceIsReady(input: {
  ownerMemberId: string | null | undefined;
  currentMemberId: string;
  workspaceId: string;
  localSourceExists: boolean;
  binding: WorkspaceDesignSystemBindingWitness | null | undefined;
}): boolean {
  if (input.ownerMemberId !== input.currentMemberId) return false;
  const { binding } = input;
  return input.localSourceExists
    && binding?.workspaceId === input.workspaceId
    && binding.visibility === 'personal'
    && binding.resourceState !== 'deleted'
    && binding.createdByWorkspaceMemberId === input.currentMemberId;
}

/**
 * F14h (A9): a design system that lives in GitLab has exactly one source — its
 * repository. The Hub team-share materialization writes into the same Team
 * root as the GitLab catalogue refresh, so pulling a Hub snapshot over it
 * would replace newer published content and drop the catalogue's recorded
 * team commit. Such design systems are never materialized from the Hub.
 */
export function designSystemLivesInGitLab(
  lookup: (bareDesignSystemId: string) => unknown,
  resourceId: string,
): boolean {
  const bare = resourceId.startsWith('user:') ? resourceId.slice('user:'.length) : resourceId;
  if (!bare || bare.includes('/') || bare.includes('\\') || bare === '.' || bare === '..') return false;
  return Boolean(lookup(bare));
}
