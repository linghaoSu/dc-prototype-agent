import type { GitLabProjectMetadata } from '@open-design/contracts';

import {
  getDesignSystemGitLab,
  getProject,
  getProjectGitLabRelocation,
  getWorkspaceProjectByProjectId,
  getWorkspaceResourceByResourceId,
  updateProject,
  upsertDesignSystemGitLab,
} from '../../db.js';
import { personalDesignSystemGitLabBinding } from '../design-systems/gitlab/authority.js';
import { designSystemIdFromCloneId } from '../design-systems/gitlab/layout.js';

type Db = Parameters<typeof getProject>[0];

/**
 * Persist GitLab-owned metadata observed through an immutable project-id read.
 * Workspace/group authority always remains local. A design-system backing row
 * additionally updates its canonical GitLab read model in the same SQLite
 * transaction so the two authorities cannot diverge.
 */
export function persistGitLabProviderMetadataRefresh(
  db: Db,
  projectId: string,
  observed: GitLabProjectMetadata,
  now = Date.now(),
): boolean {
  return db.transaction(() => {
    // Relocation owns every provider field until its three-way finalize commits.
    if (getProjectGitLabRelocation(db, projectId)) return false;

    const current = getProject(db, projectId);
    const gitlab = current?.metadata?.gitlab as GitLabProjectMetadata | undefined;
    if (!current || !gitlab || gitlab.projectId !== observed.projectId) return false;

    const refreshed: GitLabProjectMetadata = {
      ...gitlab,
      pathWithNamespace: observed.pathWithNamespace,
      webUrl: observed.webUrl,
      defaultBranch: observed.defaultBranch,
      visibility: observed.visibility,
    };
    const at = now;

    if ((gitlab as { kind?: unknown }).kind === 'design-system') {
      const designSystemId = designSystemIdFromCloneId(projectId);
      const row = designSystemId ? getDesignSystemGitLab(db, designSystemId) : null;
      const backing = getWorkspaceProjectByProjectId(db, projectId);
      const canonical = designSystemId
        ? getWorkspaceResourceByResourceId(db, 'design_system', `user:${designSystemId}`)
        : null;
      // This is a CAS across both local authorities. A stale or incomplete
      // design-system binding must be repaired by its dedicated lifecycle.
      // A design system in its owner's personal namespace is held to the same
      // CAS against that personal workspace (no Group).
      const personal = gitlab.namespaceKind === 'personal';
      if (personal
        ? (!designSystemId || !row
          || !personalDesignSystemGitLabBinding(db, designSystemId)
          || observed.namespaceKind !== 'personal'
          || (observed.groupId !== null && observed.groupId !== undefined)
          || observed.namespaceId !== gitlab.namespaceId
          || observed.workspaceId !== gitlab.workspaceId)
        : (!designSystemId || !row
          || gitlab.namespaceKind !== 'group'
          || !Number.isSafeInteger(gitlab.groupId) || (gitlab.groupId ?? 0) <= 0
          || gitlab.namespaceId !== gitlab.groupId
          || observed.namespaceKind !== 'group'
          || observed.namespaceId !== gitlab.namespaceId
          || observed.groupId !== gitlab.groupId
          || observed.workspaceId !== gitlab.workspaceId
          || row.gitlabProjectId !== gitlab.projectId
          || row.pathWithNamespace !== gitlab.pathWithNamespace
          || row.defaultBranch !== gitlab.defaultBranch
          || row.workspaceId !== gitlab.workspaceId
          || backing?.workspaceId !== row.workspaceId
          || backing.visibility !== 'team'
          || backing.resourceState !== 'active'
          || canonical?.workspaceId !== row.workspaceId
          || canonical.visibility !== 'team'
          || canonical.resourceState !== 'active')) return false;
      if (!designSystemId || !row) return false;

      const updated = updateProject(db, projectId, {
        metadata: { ...(current.metadata ?? {}), gitlab: refreshed },
        updatedAt: at,
      });
      if (!updated) return false;
      upsertDesignSystemGitLab(db, {
        designSystemId,
        gitlabProjectId: row.gitlabProjectId,
        pathWithNamespace: observed.pathWithNamespace,
        defaultBranch: observed.defaultBranch,
        workspaceId: row.workspaceId,
        updatedAt: at,
      });
      return true;
    }

    return Boolean(updateProject(db, projectId, {
      metadata: { ...(current.metadata ?? {}), gitlab: refreshed },
      updatedAt: at,
    }));
  })();
}
