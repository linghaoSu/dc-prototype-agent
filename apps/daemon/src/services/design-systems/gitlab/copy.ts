import type { DesignSystemGitLabMutationResponse } from '@open-design/contracts';
import path from 'node:path';

import type { RunActor } from '../../../auth/principal.js';
import {
  deleteUserDesignSystem,
  importUserDesignSystemArchive,
} from '../../../design-systems/index.js';
import {
  deleteWorkspaceResourceByResourceId,
  ensureWorkspaceResource,
} from '../../../db.js';
import { slugifyProjectName } from '../../gitlab/scaffold-index.js';
import { GitLabRelocationError, type GitLabRelocationTarget } from '../../gitlab/relocate.js';
import { resolveGitLabDesignSystemCatalogueRoot } from './catalogue-refresh.js';
import { designSystemCloneId, type DesignSystemGitLabRecord } from './layout.js';
import type { DesignSystemGitLabRegistry } from './registry.js';

type Db = Parameters<typeof ensureWorkspaceResource>[0];

export interface DesignSystemGitLabCopyServiceDeps {
  db: Db;
  userDesignSystemsRoot: string;
  registry: Pick<DesignSystemGitLabRegistry, 'create'>;
  titleFor: (designSystemId: string) => string;
  reservedResourceIds: () => Iterable<string>;
  persistWorkspaceClaim: (designSystemId: string, workspaceId: string) => Promise<void>;
  scaffoldFiles: (designSystemId: string, title: string) => Promise<Array<{ name: string; content: string | Buffer }>>;
}

export interface DesignSystemGitLabCopyService {
  copy(
    actor: RunActor,
    source: Pick<DesignSystemGitLabRecord, 'designSystemId'>,
    input: { title?: string; slug?: string },
    target: GitLabRelocationTarget,
  ): Promise<DesignSystemGitLabMutationResponse>;
}

/**
 * Copies the filesystem package first, then establishes the canonical
 * Workspace resource and the one ds-<id> GitLab backing project. Any failure
 * before the scaffold hand-off removes the new package and binding; the source
 * design system and its repository are never mutated.
 */
export function createDesignSystemGitLabCopyService(
  deps: DesignSystemGitLabCopyServiceDeps,
): DesignSystemGitLabCopyService {
  return {
    async copy(actor, source, input, target) {
      if (target.workspaceType !== 'team') {
        throw new GitLabRelocationError(
          'GITLAB_TRANSFER_DESTINATION_INVALID',
          400,
          'a Team workspace is required',
        );
      }
      // A design system in GitLab reads its catalogue from where the refresh
      // writes it (its Team materialization when there is one), not from a
      // same-id canonical directory that may hold an older copy (B13).
      const record = (source as Partial<DesignSystemGitLabRecord>).metadata?.gitlab
        ? source as DesignSystemGitLabRecord
        : null;
      const sourceRoot = path.join(
        record ? resolveGitLabDesignSystemCatalogueRoot(deps.db, deps.userDesignSystemsRoot, record) : deps.userDesignSystemsRoot,
        source.designSystemId,
      );
      const reserved = deps.db.prepare(`
        SELECT design_system_id AS id FROM design_system_gitlab
        UNION SELECT substr(id, 4) AS id FROM projects WHERE id GLOB 'ds-*'
        UNION SELECT substr(project_id, 4) AS id FROM project_gitlab_scaffold WHERE project_id GLOB 'ds-*'
      `).all() as Array<{ id: string }>;
      const imported = await importUserDesignSystemArchive(
        deps.userDesignSystemsRoot,
        sourceRoot,
        {
          name: input.title ?? `${deps.titleFor(source.designSystemId)} copy`,
          reservedResourceIds: [...deps.reservedResourceIds(), ...reserved.map((row) => row.id)],
        },
      );
      const bare = imported.id.startsWith('user:')
        ? imported.id.slice('user:'.length)
        : imported.id;
      let bound = false;
      try {
        await deps.persistWorkspaceClaim(bare, target.workspaceId);
        const binding = ensureWorkspaceResource(
          deps.db,
          'design_system',
          target.workspaceId,
          imported.id,
          {
            visibility: 'team',
            resourceState: 'active',
            createdByWorkspaceMemberId: target.workspaceMemberId,
            updatedByWorkspaceMemberId: target.workspaceMemberId,
            syncState: 'local_only',
          },
        );
        if (!binding
          || binding.workspaceId !== target.workspaceId
          || binding.visibility !== 'team'
          || binding.resourceState !== 'active') {
          throw new GitLabRelocationError(
            'DESIGN_SYSTEM_ID_CONFLICT',
            409,
            'the copied design-system id is already owned by another workspace',
          );
        }
        bound = true;
        const templateFiles = await deps.scaffoldFiles(bare, imported.title);
        const gitlab = await deps.registry.create(actor, {
          designSystemId: bare,
          title: imported.title,
          groupId: target.groupId,
          destination: target,
          slug: input.slug ?? slugifyProjectName(imported.title),
          templateFiles,
        });
        return {
          designSystemId: bare,
          backingProjectId: designSystemCloneId(bare),
          gitlab,
        };
      } catch (error) {
        if (bound) {
          deleteWorkspaceResourceByResourceId(deps.db, 'design_system', imported.id);
        }
        await deleteUserDesignSystem(deps.userDesignSystemsRoot, imported.id).catch(() => false);
        throw error;
      }
    },
  };
}
