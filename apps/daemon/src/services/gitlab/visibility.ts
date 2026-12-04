// F16b — GitLab-owned repository visibility for GitLab-backed projects and
// design systems. GitLab is the authority: a write goes out with the
// requester's own leased token (GitLab enforces the Maintainer role, the
// namespace cap and instance policy), and the daemon only caches what GitLab
// reports back, through the one provider-metadata persistence seam
// (`persistGitLabProviderMetadataRefresh`). There is no separate visibility
// store and no fallback identity.
//
// `createAuthenticatedGitLabProjectMetadataRefresh` is the clone service's
// authenticated immutable-id refresh (fetch/open convergence). It lives here
// so the visibility read (`GET …/gitlab/visibility`) and the clone fetch adopt
// a GitLab-side change through exactly the same rules.

import type { GitLabProjectMetadata, GitLabVisibility } from '@open-design/contracts';
import { isGitLabVisibility } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { getProject, getProjectGitLabRelocation, updateProject } from '../../db.js';
import { isGitLabBacked } from '../../projects.js';
import { ProjectHistoryError } from '../project-history/git.js';
import type { GitLabProjectRecord } from './clone.js';
import { projectRecordForScaffold } from './connect.js';
import type { GitLabApi } from './gitlab-api.js';
import {
  boundGitLabNamespaceId,
  gitLabProviderMetadataChanged,
  refreshGitLabProviderMetadata,
} from './project-metadata.js';
import { persistGitLabProviderMetadataRefresh } from './project-metadata-persistence.js';
import type { TokenLeaseService } from './token-lease.js';

type Db = Parameters<typeof getProject>[0];

/**
 * F14i M4 — while a connect/associate scaffold is in flight the row keeps NO
 * `metadata.gitlab`; the scaffold machine reads its pending record projected
 * into that place (`projectRecordForScaffold`). Until READY that machine is
 * the only writer of the binding, and `projectId` is the immutable fact it
 * learnt from GitLab at `create_repo` / `inspect_repo`, so a clone
 * (`own_line`, `import_history`) must not re-derive the binding from the row
 * and judge it stale. Returns the row's current pending record (the machine
 * may have patched fields since the caller read it), or null when the row is
 * not a pending binding for the same created GitLab project — a pending
 * record that has no repository yet (`projectId: 0`) is never one.
 */
function pendingConnectBinding(current: ReturnType<typeof getProject>, project: GitLabProjectRecord): GitLabProjectRecord | null {
  if (!current || isGitLabBacked(current.metadata)) return null;
  const pending = projectRecordForScaffold(current as { id: string; metadata?: Record<string, unknown> | null });
  if (!pending) return null;
  const projectId = pending.metadata.gitlab.projectId;
  if (!Number.isSafeInteger(projectId) || projectId <= 0 || projectId !== project.metadata.gitlab.projectId) return null;
  return { id: pending.id, metadata: pending.metadata as GitLabProjectRecord['metadata'] };
}

export interface GitLabMetadataServiceDeps {
  db: Db;
  api: Pick<GitLabApi, 'project' | 'setProjectVisibility'>;
  lease: TokenLeaseService;
}

/**
 * Authenticated immutable-project-id refresh of the GitLab-owned fields of a
 * GitLab-backed project. Design systems are skipped (their three-authority
 * refresh lives in `design-systems/gitlab/refresh.ts`).
 */
export function createAuthenticatedGitLabProjectMetadataRefresh(deps: GitLabMetadataServiceDeps) {
  const { db } = deps;
  return async function refreshAuthenticatedGitLabProjectMetadata(
    actor: RunActor,
    project: GitLabProjectRecord,
  ): Promise<GitLabProjectRecord> {
    if ((project.metadata.gitlab as { kind?: unknown }).kind === 'design-system') return project;
    const pending = pendingConnectBinding(getProject(db, project.id), project);
    if (pending) return pending;
    if (getProjectGitLabRelocation(db, project.id)) {
      throw new ProjectHistoryError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'finish the repository transfer before syncing this project');
    }
    const remote = await deps.lease.withGitLabToken(
      actor,
      { operation: 'api', projectId: project.id },
      (lease, retry) => deps.api.project(lease.token, project.metadata.gitlab.projectId, retry),
    );
    if (!remote) {
      throw new ProjectHistoryError('GITLAB_PROJECT_NOT_FOUND', 404, 'the GitLab project no longer exists');
    }
    const current = getProject(db, project.id);
    const gitlab = current && isGitLabBacked(current.metadata)
      ? current.metadata.gitlab as GitLabProjectMetadata
      : null;
    if (!current || !gitlab || gitlab.projectId !== project.metadata.gitlab.projectId) {
      throw new ProjectHistoryError('GITLAB_PROJECT_STALE', 409, 'the project binding changed; refresh and try again');
    }
    if (getProjectGitLabRelocation(db, project.id)) {
      throw new ProjectHistoryError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'finish the repository transfer before syncing this project');
    }
    // Rename/default-branch/visibility changes inside the bound namespace are
    // safe to adopt by immutable project id. A namespace move changes
    // Workspace authority and must go through the relocation transaction.
    const boundNamespaceId = boundGitLabNamespaceId(gitlab, remote);
    if (boundNamespaceId === null
      || (gitlab.namespaceKind === 'group'
        && (remote.namespace?.kind !== 'group' || remote.namespace.id !== gitlab.groupId || remote.namespace.id !== boundNamespaceId))
      || (gitlab.namespaceKind === 'personal'
        && (remote.namespace?.kind !== 'user' || remote.namespace.id !== boundNamespaceId))) {
      throw new ProjectHistoryError('GITLAB_TRANSFER_CONFLICT', 409, 'the GitLab project moved outside its bound namespace; move it through Design Loom');
    }
    const providerMetadata = refreshGitLabProviderMetadata(gitlab, remote);
    // Legacy bindings gain the namespace they were just verified against.
    const refreshed = providerMetadata && { ...providerMetadata, namespaceId: boundNamespaceId };
    if (!refreshed) {
      throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'GitLab returned invalid project metadata');
    }
    if (!gitLabProviderMetadataChanged(gitlab, refreshed)) {
      return { id: current.id, metadata: current.metadata as GitLabProjectRecord['metadata'] };
    }
    const updated = updateProject(db, current.id, {
      metadata: { ...(current.metadata ?? {}), gitlab: refreshed },
      updatedAt: Date.now(),
    });
    if (!updated || !isGitLabBacked(updated.metadata)) {
      throw new ProjectHistoryError('GITLAB_PROJECT_STALE', 409, 'the project binding changed; refresh and try again');
    }
    return { id: updated.id, metadata: updated.metadata as GitLabProjectRecord['metadata'] };
  };
}

export interface GitLabVisibilityService {
  /** GitLab's current visibility for a GitLab-backed project, adopted into `metadata.gitlab`. */
  current(actor: RunActor, projectId: string): Promise<{ visibility: GitLabVisibility; gitlab: GitLabProjectMetadata }>;
  /**
   * Writes `visibility` to the backing repository of `projectId` (a project or
   * a design system's hidden `ds-<id>` row) with the requester's token and
   * persists the value GitLab reports. Returns the persisted metadata.
   */
  set(actor: RunActor, projectId: string, visibility: GitLabVisibility): Promise<{ visibility: GitLabVisibility; gitlab: GitLabProjectMetadata }>;
}

export function createGitLabVisibilityService(deps: GitLabMetadataServiceDeps): GitLabVisibilityService {
  const { db } = deps;
  const refresh = createAuthenticatedGitLabProjectMetadataRefresh(deps);

  /** The persisted, created GitLab binding of `projectId`, or a typed refusal. */
  function binding(projectId: string): { project: GitLabProjectRecord; gitlab: GitLabProjectMetadata } {
    const current = getProject(db, projectId);
    if (!current) throw new ProjectHistoryError('PROJECT_NOT_FOUND', 404, 'project not found');
    if (!isGitLabBacked(current.metadata)) {
      throw new ProjectHistoryError('GITLAB_NOT_CONNECTED', 409, 'connect this to GitLab first; until then it stays private');
    }
    const gitlab = current.metadata!.gitlab as GitLabProjectMetadata;
    if (!(gitlab.projectId > 0)) {
      throw new ProjectHistoryError('PROJECT_SCAFFOLD_PENDING', 409, 'the team space is still being set up');
    }
    if (getProjectGitLabRelocation(db, projectId)) {
      throw new ProjectHistoryError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'finish the repository transfer before changing its visibility');
    }
    return { project: { id: current.id, metadata: current.metadata as GitLabProjectRecord['metadata'] }, gitlab };
  }

  return {
    async current(actor, projectId) {
      const { project } = binding(projectId);
      const refreshed = await refresh(actor, project);
      const gitlab = refreshed.metadata.gitlab;
      if (!isGitLabVisibility(gitlab.visibility)) {
        throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'GitLab did not report a repository visibility');
      }
      return { visibility: gitlab.visibility, gitlab };
    },

    async set(actor, projectId, visibility) {
      const { gitlab } = binding(projectId);
      const remote = await deps.lease.withGitLabToken(
        actor,
        { operation: 'api', projectId },
        (lease, retry) => deps.api.setProjectVisibility(lease.token, gitlab.projectId, visibility, retry),
      );
      if (remote.id !== gitlab.projectId || !isGitLabVisibility(remote.visibility)) {
        throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'GitLab returned invalid project metadata');
      }
      // Cache exactly what GitLab reported, and nothing else: every other
      // provider field keeps its persisted value (a rename or namespace move
      // converges through the authenticated refresh / relocation instead).
      const latest = getProject(db, projectId);
      const persisted = latest && isGitLabBacked(latest.metadata)
        ? latest.metadata!.gitlab as GitLabProjectMetadata
        : null;
      if (!persisted || persisted.projectId !== gitlab.projectId) {
        throw new ProjectHistoryError('GITLAB_PROJECT_STALE', 409, 'the project binding changed; refresh and try again');
      }
      const next: GitLabProjectMetadata = { ...persisted, visibility: remote.visibility };
      if (persisted.visibility !== next.visibility
        && !persistGitLabProviderMetadataRefresh(db, projectId, next)) {
        const kind = (persisted as { kind?: unknown }).kind;
        throw new ProjectHistoryError(
          kind === 'design-system' ? 'DS_GITLAB_AUTHORITY_STALE' : 'GITLAB_PROJECT_STALE',
          409,
          'GitLab changed the visibility, but the local binding changed meanwhile; refresh to see it',
        );
      }
      const stored = getProject(db, projectId)?.metadata?.gitlab as GitLabProjectMetadata | undefined;
      return { visibility: remote.visibility, gitlab: stored ?? next };
    },
  };
}
