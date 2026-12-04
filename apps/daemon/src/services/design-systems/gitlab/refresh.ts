import type { DesignSystemGitLabMutationResponse, GitLabProjectMetadata } from '@open-design/contracts';

import type { RunActor } from '../../../auth/principal.js';
import {
  getDesignSystemGitLab,
  getProject,
  getProjectGitLabRelocation,
  getWorkspaceProjectByProjectId,
  getWorkspaceResourceByResourceId,
} from '../../../db.js';
import type { GitLabApi } from '../../gitlab/gitlab-api.js';
import {
  boundGitLabNamespaceId,
  gitLabProviderMetadataChanged,
  refreshGitLabProviderMetadata,
} from '../../gitlab/project-metadata.js';
import { persistGitLabProviderMetadataRefresh } from '../../gitlab/project-metadata-persistence.js';
import type { TokenLeaseService } from '../../gitlab/token-lease.js';
import { ProjectHistoryError } from '../../project-history/git.js';
import { personalDesignSystemGitLabBinding } from './authority.js';
import type { DesignSystemGitLabRecord } from './layout.js';
import type { DesignSystemGitLabRegistry } from './registry.js';

type Db = Parameters<typeof getProject>[0];

export interface DesignSystemGitLabRefreshServiceDeps {
  db: Db;
  api: Pick<GitLabApi, 'project'>;
  lease: TokenLeaseService;
  registry: Pick<DesignSystemGitLabRegistry, 'metadata'>;
}

export interface DesignSystemGitLabRefreshService {
  refresh(actor: RunActor, designSystem: DesignSystemGitLabRecord): Promise<DesignSystemGitLabMutationResponse>;
}

/**
 * Refreshes only GitLab-owned repository fields. Local Group/Workspace
 * authority is a three-way CAS across the hidden project, canonical resource
 * and design_system_gitlab row. An out-of-band namespace move is never
 * adopted; it must use the relocation lifecycle. A design system in its
 * owner's personal namespace is held to the same CAS against its personal
 * workspace (`personalDesignSystemGitLabBinding`).
 */
export function createDesignSystemGitLabRefreshService(
  deps: DesignSystemGitLabRefreshServiceDeps,
): DesignSystemGitLabRefreshService {
  async function refreshPersonal(actor: RunActor, designSystem: DesignSystemGitLabRecord): Promise<DesignSystemGitLabMutationResponse> {
    const binding = personalDesignSystemGitLabBinding(deps.db, designSystem.designSystemId);
    if (!binding || binding.gitlab.projectId !== designSystem.metadata.gitlab.projectId) {
      throw new ProjectHistoryError('DS_GITLAB_AUTHORITY_STALE', 409, 'the design-system GitLab binding changed; refresh and try again');
    }
    const { gitlab, workspaceId } = binding;
    const remote = await deps.lease.withGitLabToken(
      actor,
      { operation: 'api', projectId: designSystem.id },
      (lease, retry) => deps.api.project(lease.token, gitlab.projectId, retry),
    );
    if (!remote) {
      throw new ProjectHistoryError('GITLAB_PROJECT_NOT_FOUND', 404, 'the GitLab design-system repository no longer exists');
    }
    const boundNamespaceId = boundGitLabNamespaceId(gitlab, remote);
    if (remote.id !== gitlab.projectId
      || boundNamespaceId === null
      || remote.namespace?.kind !== 'user'
      || remote.namespace.id !== boundNamespaceId) {
      throw new ProjectHistoryError('GITLAB_TRANSFER_CONFLICT', 409, 'the GitLab design-system repository moved outside its personal namespace; move it through Design Loom');
    }
    const refreshed = refreshGitLabProviderMetadata(gitlab, remote);
    if (!refreshed) {
      throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'GitLab returned invalid design-system metadata');
    }
    if (gitLabProviderMetadataChanged(gitlab, refreshed)
      && !persistGitLabProviderMetadataRefresh(deps.db, designSystem.id, refreshed)) {
      throw new ProjectHistoryError('DS_GITLAB_AUTHORITY_STALE', 409, 'the design-system authorities changed during refresh; try again');
    }
    const metadata = deps.registry.metadata(designSystem.designSystemId);
    if (!metadata || metadata.projectId !== gitlab.projectId
      || (metadata.groupId !== null && metadata.groupId !== undefined)
      || metadata.workspaceId !== workspaceId) {
      throw new ProjectHistoryError('DS_GITLAB_AUTHORITY_STALE', 409, 'the design-system GitLab binding could not be read back atomically');
    }
    return {
      designSystemId: designSystem.designSystemId,
      backingProjectId: designSystem.id,
      gitlab: metadata,
    };
  }

  return {
    async refresh(actor, designSystem) {
      if (getProjectGitLabRelocation(deps.db, designSystem.id)) {
        throw new ProjectHistoryError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'finish the repository transfer before refreshing this design system');
      }
      const local = getProject(deps.db, designSystem.id);
      const gitlab = local?.metadata?.gitlab as GitLabProjectMetadata | undefined;
      if (gitlab?.namespaceKind === 'personal') return refreshPersonal(actor, designSystem);
      const groupId = gitlab?.groupId;
      const row = getDesignSystemGitLab(deps.db, designSystem.designSystemId);
      const backing = getWorkspaceProjectByProjectId(deps.db, designSystem.id);
      const canonical = getWorkspaceResourceByResourceId(
        deps.db,
        'design_system',
        `user:${designSystem.designSystemId}`,
      );
      if (!local || local.designSystemId !== `user:${designSystem.designSystemId}`
        || !gitlab || gitlab.provider !== 'gitlab'
        || (gitlab as { kind?: unknown }).kind !== 'design-system'
        || gitlab.projectId !== designSystem.metadata.gitlab.projectId
        || gitlab.namespaceKind !== 'group'
        || !Number.isSafeInteger(groupId) || (groupId ?? 0) <= 0
        || gitlab.namespaceId !== groupId
        || !row
        || row.gitlabProjectId !== gitlab.projectId
        || row.pathWithNamespace !== gitlab.pathWithNamespace
        || row.defaultBranch !== gitlab.defaultBranch
        || row.workspaceId !== gitlab.workspaceId
        || backing?.workspaceId !== row.workspaceId
        || backing.visibility !== 'team'
        || backing.resourceState !== 'active'
        || canonical?.workspaceId !== row.workspaceId
        || canonical.visibility !== 'team'
        || canonical.resourceState !== 'active') {
        throw new ProjectHistoryError('DS_GITLAB_AUTHORITY_STALE', 409, 'the design-system GitLab binding changed; refresh and try again');
      }
      const remote = await deps.lease.withGitLabToken(
        actor,
        { operation: 'api', projectId: designSystem.id },
        (lease, retry) => deps.api.project(lease.token, gitlab.projectId, retry),
      );
      if (!remote) {
        throw new ProjectHistoryError('GITLAB_PROJECT_NOT_FOUND', 404, 'the GitLab design-system repository no longer exists');
      }
      if (remote.id !== gitlab.projectId
        || remote.namespace?.kind !== 'group'
        || remote.namespace.id !== groupId
        || remote.namespace.id !== gitlab.namespaceId) {
        throw new ProjectHistoryError('GITLAB_TRANSFER_CONFLICT', 409, 'the GitLab design-system repository moved outside its bound Group; move it through Design Loom');
      }
      const refreshed = refreshGitLabProviderMetadata(gitlab, remote);
      if (!refreshed) {
        throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'GitLab returned invalid design-system metadata');
      }
      if (gitLabProviderMetadataChanged(gitlab, refreshed)
        && !persistGitLabProviderMetadataRefresh(deps.db, designSystem.id, refreshed)) {
        throw new ProjectHistoryError('DS_GITLAB_AUTHORITY_STALE', 409, 'the design-system authorities changed during refresh; try again');
      }
      const metadata = deps.registry.metadata(designSystem.designSystemId);
      if (!metadata || metadata.projectId !== gitlab.projectId
        || metadata.groupId !== groupId
        || metadata.workspaceId !== gitlab.workspaceId) {
        throw new ProjectHistoryError('DS_GITLAB_AUTHORITY_STALE', 409, 'the design-system GitLab binding could not be read back atomically');
      }
      return {
        designSystemId: designSystem.designSystemId,
        backingProjectId: designSystem.id,
        gitlab: metadata,
      };
    },
  };
}
