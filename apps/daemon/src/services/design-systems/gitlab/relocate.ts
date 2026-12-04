import type { GitLabProjectMetadata } from '@open-design/contracts';

import type { RunActor } from '../../../auth/principal.js';
import {
  deleteProjectGitLabRelocation,
  getDesignSystemGitLab,
  getProject,
  getProjectGitLabRelocation,
  getProjectGitLabRelocationByRemoteId,
  getWorkspaceProjectByProjectId,
  getWorkspaceResourceByResourceId,
  insertProjectGitLabRelocation,
  rebindWorkspaceProject,
  rebindWorkspaceResource,
  updateProject,
  upsertDesignSystemGitLab,
  type ProjectGitLabRelocationRow,
} from '../../../db.js';
import {
  createGitLabRelocationService,
  GitLabRelocationError,
  relocatedProjectMetadata,
  type GitLabRelocationIntent,
  type GitLabRelocationTarget,
} from '../../gitlab/relocate.js';
import type { GitLabApi } from '../../gitlab/gitlab-api.js';
import type { TokenLeaseService } from '../../gitlab/token-lease.js';
import { designSystemIdFromCloneId, type DesignSystemGitLabRecord } from './layout.js';

type DesignSystemGitLabProjectMetadata = GitLabProjectMetadata & { kind: 'design-system' };

export interface DesignSystemGitLabRelocationDeps {
  db: Parameters<typeof getProject>[0];
  api: Pick<GitLabApi, 'project' | 'transferProject'>;
  lease: TokenLeaseService;
  now?: () => number;
}

export interface DesignSystemGitLabRelocationService {
  move(
    actor: RunActor,
    designSystem: DesignSystemGitLabRecord,
    target: GitLabRelocationTarget,
  ): Promise<GitLabProjectMetadata>;
}

function intentFromRow(row: ProjectGitLabRelocationRow): GitLabRelocationIntent {
  return {
    projectId: row.projectId,
    gitlabProjectId: row.gitlabProjectId,
    actorHubUserId: row.actorHubUserId,
    previous: row.sourceGitLab as unknown as GitLabProjectMetadata,
    target: {
      workspaceId: row.destinationWorkspaceId,
      workspaceMemberId: row.destinationWorkspaceMemberId,
      workspaceType: 'team',
      groupId: row.destinationGroupId,
    },
    createdAt: row.createdAt,
  };
}

/**
 * Design-system relocation owns the same durable provider intent as a normal
 * project, but finalizes all three local authorities in one transaction: the
 * hidden backing project, the canonical design-system resource, and the
 * design_system_gitlab read model.
 */
export function createDesignSystemGitLabRelocationService(
  deps: DesignSystemGitLabRelocationDeps,
): DesignSystemGitLabRelocationService {
  const now = deps.now ?? Date.now;
  const service = createGitLabRelocationService({
    api: deps.api,
    lease: deps.lease,
    prepare: ({ actor, project, previous, target }) => deps.db.transaction(() => {
      const designSystemId = designSystemIdFromCloneId(project.id);
      if (!designSystemId
        || (project.metadata.gitlab as DesignSystemGitLabProjectMetadata).kind !== 'design-system') {
        throw new GitLabRelocationError(
          'DESIGN_SYSTEM_GITLAB_ROUTE_REQUIRED',
          409,
          'design systems must use the design-system relocation endpoint',
        );
      }
      const active = getProjectGitLabRelocation(deps.db, project.id);
      if (active) {
        if (active.gitlabProjectId !== previous.projectId
          || active.destinationGroupId !== target.groupId
          || active.destinationWorkspaceId !== target.workspaceId
          || active.destinationWorkspaceMemberId !== target.workspaceMemberId) {
          throw new GitLabRelocationError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'this design system already has a different GitLab transfer in progress');
        }
        return intentFromRow(active);
      }
      const remoteClaim = getProjectGitLabRelocationByRemoteId(deps.db, previous.projectId);
      if (remoteClaim && remoteClaim.projectId !== project.id) {
        throw new GitLabRelocationError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'this GitLab repository already has a transfer in progress');
      }

      const current = getProject(deps.db, project.id);
      const gitlab = current?.metadata?.gitlab as DesignSystemGitLabProjectMetadata | undefined;
      const hidden = getWorkspaceProjectByProjectId(deps.db, project.id);
      const canonical = getWorkspaceResourceByResourceId(
        deps.db,
        'design_system',
        `user:${designSystemId}`,
      );
      const row = getDesignSystemGitLab(deps.db, designSystemId);
      if (!current || !gitlab || gitlab.kind !== 'design-system'
        || !hidden || !canonical || !row
        || typeof previous.workspaceId !== 'string'
        || previous.workspaceId.length === 0
        || gitlab.projectId !== previous.projectId
        || gitlab.pathWithNamespace !== previous.pathWithNamespace
        || gitlab.workspaceId !== previous.workspaceId
        || hidden.workspaceId !== previous.workspaceId
        || hidden.visibility !== 'team'
        || hidden.resourceState !== 'active'
        || canonical.workspaceId !== previous.workspaceId
        || canonical.visibility !== 'team'
        || canonical.resourceState !== 'active'
        || canonical.createdByWorkspaceMemberId !== hidden.createdByWorkspaceMemberId
        || row.workspaceId !== previous.workspaceId
        || row.gitlabProjectId !== previous.projectId
        || row.pathWithNamespace !== previous.pathWithNamespace) {
        throw new GitLabRelocationError('GITLAB_TRANSFER_STALE', 409, 'the design system or its workspace changed; refresh and try again');
      }
      const at = now();
      return intentFromRow(insertProjectGitLabRelocation(deps.db, {
        projectId: project.id,
        gitlabProjectId: previous.projectId,
        actorHubUserId: actor.hubUserId,
        sourceGitLab: previous as unknown as Record<string, unknown>,
        sourceWorkspaceId: previous.workspaceId,
        destinationWorkspaceId: target.workspaceId,
        destinationWorkspaceMemberId: target.workspaceMemberId,
        destinationGroupId: target.groupId,
        createdAt: at,
        updatedAt: at,
      }));
    })(),
    finalize: ({ intent, remote }) => deps.db.transaction(() => {
      const active = getProjectGitLabRelocation(deps.db, intent.projectId);
      const designSystemId = designSystemIdFromCloneId(intent.projectId);
      const current = getProject(deps.db, intent.projectId);
      const gitlab = current?.metadata?.gitlab as DesignSystemGitLabProjectMetadata | undefined;
      const hidden = getWorkspaceProjectByProjectId(deps.db, intent.projectId);
      const canonical = designSystemId
        ? getWorkspaceResourceByResourceId(deps.db, 'design_system', `user:${designSystemId}`)
        : null;
      const row = designSystemId ? getDesignSystemGitLab(deps.db, designSystemId) : null;
      if (!active || !designSystemId || !current || !gitlab || gitlab.kind !== 'design-system'
        || !hidden || !canonical || !row
        || active.gitlabProjectId !== intent.gitlabProjectId
        || active.destinationGroupId !== intent.target.groupId
        || active.destinationWorkspaceId !== intent.target.workspaceId
        || active.destinationWorkspaceMemberId !== intent.target.workspaceMemberId
        || gitlab.projectId !== intent.gitlabProjectId
        || gitlab.pathWithNamespace !== active.sourceGitLab.pathWithNamespace
        || gitlab.workspaceId !== active.sourceWorkspaceId
        || hidden.workspaceId !== active.sourceWorkspaceId
        || hidden.resourceState !== 'active'
        || canonical.workspaceId !== active.sourceWorkspaceId
        || canonical.resourceState !== 'active'
        || row.workspaceId !== active.sourceWorkspaceId
        || row.gitlabProjectId !== intent.gitlabProjectId
        || remote.id !== intent.gitlabProjectId) {
        throw new GitLabRelocationError('GITLAB_TRANSFER_STALE', 409, 'the design system changed during transfer; retry the same destination to reconcile');
      }

      const target = intentFromRow(active).target;
      const metadata = relocatedProjectMetadata(
        current.metadata as Record<string, unknown>,
        remote,
        target,
      );
      const at = now();
      updateProject(
        deps.db,
        intent.projectId,
        { metadata, updatedAt: at },
        { allowGitLabRelocationMetadata: true },
      );
      rebindWorkspaceProject(deps.db, intent.projectId, {
        workspaceId: target.workspaceId,
        visibility: 'team',
        createdByWorkspaceMemberId: target.workspaceMemberId,
        updatedByWorkspaceMemberId: target.workspaceMemberId,
        resourceState: 'active',
        resourceHubResourceId: null,
        cloudTombstonedAt: null,
        syncState: 'local_only',
        updatedAt: at,
      }, { allowGitLabRelocation: true });
      rebindWorkspaceResource(deps.db, 'design_system', `user:${designSystemId}`, {
        workspaceId: target.workspaceId,
        visibility: 'team',
        createdByWorkspaceMemberId: target.workspaceMemberId,
        updatedByWorkspaceMemberId: target.workspaceMemberId,
        resourceState: 'active',
        resourceHubResourceId: null,
        cloudTombstonedAt: null,
        syncState: 'local_only',
        updatedAt: at,
      });
      const relocatedGitLab = metadata.gitlab as GitLabProjectMetadata;
      upsertDesignSystemGitLab(deps.db, {
        designSystemId,
        gitlabProjectId: relocatedGitLab.projectId,
        pathWithNamespace: relocatedGitLab.pathWithNamespace,
        defaultBranch: relocatedGitLab.defaultBranch,
        workspaceId: target.workspaceId,
        updatedAt: at,
      });
      if (!deleteProjectGitLabRelocation(deps.db, intent.projectId)) {
        throw new GitLabRelocationError('GITLAB_TRANSFER_STALE', 409, 'the transfer intent changed during reconciliation');
      }
      return relocatedGitLab;
    })(),
  });

  return {
    async move(actor, designSystem, target) {
      const result = await service.move(actor, designSystem, target);
      return result.gitlab;
    },
  };
}
