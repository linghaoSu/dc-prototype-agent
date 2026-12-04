import type { GitLabProjectMetadata } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { ProjectHistoryError } from '../project-history/git.js';
import type { GitLabProject } from './gitlab-api.js';
import type { GitLabApi } from './gitlab-api.js';
import type { TokenLeaseService } from './token-lease.js';

export interface GitLabRelocationTarget {
  workspaceId: string;
  workspaceMemberId: string;
  workspaceType: 'team';
  groupId: number;
}

export interface GitLabRelocationProject {
  id: string;
  metadata: { gitlab: GitLabProjectMetadata } & Record<string, unknown>;
}

export interface GitLabRelocationResult {
  projectId: string;
  gitlab: GitLabProjectMetadata;
  destination: GitLabRelocationTarget;
}

export interface GitLabRelocationIntent {
  projectId: string;
  gitlabProjectId: number;
  actorHubUserId: string;
  previous: GitLabProjectMetadata;
  target: GitLabRelocationTarget;
  createdAt: number;
}

export interface GitLabRelocationPrepareInput {
  actor: RunActor;
  project: GitLabRelocationProject;
  previous: GitLabProjectMetadata;
  target: GitLabRelocationTarget;
}

export interface GitLabRelocationFinalizeInput {
  intent: GitLabRelocationIntent;
  remote: GitLabProject;
}

export class GitLabRelocationError extends ProjectHistoryError {
  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'GitLabRelocationError';
  }
}

export interface GitLabRelocationService {
  move(actor: RunActor, project: GitLabRelocationProject, target: GitLabRelocationTarget): Promise<GitLabRelocationResult>;
}

export interface GitLabRelocationDeps {
  api: Pick<GitLabApi, 'project' | 'transferProject'>;
  lease: TokenLeaseService;
  /** Atomically validates local source authority and durably claims the move. */
  prepare: (input: GitLabRelocationPrepareInput) => Promise<GitLabRelocationIntent> | GitLabRelocationIntent;
  /** Atomically applies the verified remote identity, rebinds, and deletes the intent. */
  finalize: (input: GitLabRelocationFinalizeInput) => Promise<GitLabProjectMetadata> | GitLabProjectMetadata;
}

/**
 * Move a GitLab-backed project as one recoverable daemon operation. GitLab is
 * first read without mutating either side, so deterministic refusals never
 * strand a durable intent. The intent is committed immediately before the
 * remote transfer; a retry after an ambiguous timeout/crash can then observe
 * the destination by immutable project id and finish without a second move.
 * Calls in this process are serialized; the durable claim is the
 * cross-process/restart lock.
 */
export function createGitLabRelocationService(deps: GitLabRelocationDeps): GitLabRelocationService {
  const tails = new Map<string, Promise<void>>();

  async function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => current);
    tails.set(key, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  }

  async function move(actor: RunActor, project: GitLabRelocationProject, target: GitLabRelocationTarget): Promise<GitLabRelocationResult> {
    return serialized(project.id, async () => {
      const previous = project.metadata.gitlab;
      if (previous.provider !== 'gitlab' || !Number.isSafeInteger(previous.projectId) || previous.projectId <= 0) {
        throw new GitLabRelocationError('PROJECT_NOT_GITLAB', 404, 'this project is not backed by GitLab');
      }
      if (target.workspaceType !== 'team' || !Number.isSafeInteger(target.groupId) || target.groupId <= 0) {
        throw new GitLabRelocationError('GITLAB_TRANSFER_DESTINATION_INVALID', 400, 'a verified destination group is required');
      }

      return deps.lease.withGitLabToken(actor, { operation: 'api', projectId: project.id }, async (lease, retry) => {
        const beforeRemote = await deps.api.project(lease.token, previous.projectId, retry);
        if (!beforeRemote) {
          throw new GitLabRelocationError('GITLAB_PROJECT_NOT_FOUND', 404, 'the GitLab project no longer exists');
        }
        if (beforeRemote.archived) {
          throw new GitLabRelocationError('GITLAB_PROJECT_ARCHIVED', 409, 'an archived GitLab project cannot be moved');
        }

        const alreadyAtTarget = beforeRemote.namespace?.kind === 'group'
          && beforeRemote.namespace.id === target.groupId;
        if (beforeRemote.id !== previous.projectId
          || (!alreadyAtTarget && beforeRemote.path_with_namespace !== previous.pathWithNamespace)) {
          throw new GitLabRelocationError('GITLAB_TRANSFER_CONFLICT', 409, 'the GitLab project moved or was renamed outside Design Loom; resolve it in GitLab before retrying');
        }

        // Everything above is a read-only preflight. Only now claim the durable
        // mutation intent, immediately before the first possible remote write.
        const intent = await deps.prepare({ actor, project, previous, target });
        if (intent.projectId !== project.id || intent.gitlabProjectId !== previous.projectId
          || intent.target.groupId !== target.groupId
          || intent.target.workspaceId !== target.workspaceId
          || intent.target.workspaceMemberId !== target.workspaceMemberId) {
          throw new GitLabRelocationError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'this project already has a different GitLab transfer in progress');
        }

        if (!alreadyAtTarget) {
          await deps.api.transferProject(lease.token, intent.gitlabProjectId, intent.target.groupId, retry);
        }

        const remote = await deps.api.project(lease.token, intent.gitlabProjectId, retry);
        if (!remote) {
          throw new GitLabRelocationError('GITLAB_TRANSFER_UNVERIFIED', 503, 'GitLab moved the project but its new location could not be verified', { retryable: true });
        }
        if (remote.id !== intent.gitlabProjectId
          || remote.namespace?.kind !== 'group'
          || remote.namespace.id !== intent.target.groupId) {
          throw new GitLabRelocationError('GITLAB_TRANSFER_UNVERIFIED', 503, 'GitLab did not report the requested destination group', { retryable: true });
        }
        const gitlab = await deps.finalize({ intent, remote });
        return {
          projectId: project.id,
          gitlab,
          destination: intent.target,
        };
      });
    });
  }

  return { move };
}

/**
 * A duplicate is a new project. Remote repository identity and imported-folder
 * location data belong to the source and must never leak into the copy.
 * Keeping them makes two project rows write to the same GitLab repository.
 */
export function duplicateProjectMetadata(
  metadata: Record<string, unknown> | null | undefined,
  source: { id: string; name: string },
): Record<string, unknown> {
  const copy = metadata && typeof metadata === 'object' ? { ...metadata } : {};
  delete copy.baseDir;
  delete copy.projectLocationId;
  delete copy.fromTrustedPicker;
  delete copy.orchestratorWorkspace;
  delete copy.gitlab;
  delete copy.gitlabConnect;
  if ((copy.history as { mode?: unknown } | undefined)?.mode === 'gitlab') delete copy.history;
  return {
    ...copy,
    sourceProjectId: source.id,
    sourceProjectName: source.name,
  };
}

/** Apply the verified GitLab transfer result without trusting client paths. */
export function relocatedProjectMetadata(
  metadata: Record<string, unknown>,
  project: GitLabProject,
  target: GitLabRelocationTarget,
): Record<string, unknown> {
  const previous = metadata.gitlab && typeof metadata.gitlab === 'object'
    ? metadata.gitlab as GitLabProjectMetadata
    : null;
  if (!previous || previous.provider !== 'gitlab') {
    throw new Error('project is not connected to GitLab');
  }
  if (project.namespace?.kind !== 'group' || project.namespace.id !== target.groupId) {
    throw new Error('GitLab transfer did not reach the requested group');
  }
  if (!['private', 'internal', 'public'].includes(project.visibility ?? '')) {
    throw new Error('GitLab transfer did not return project visibility');
  }
  const { gitlabConnect: _pendingConnect, ...rest } = metadata;
  return {
    ...rest,
    gitlab: {
      ...previous,
      projectId: project.id,
      pathWithNamespace: project.path_with_namespace,
      webUrl: project.web_url,
      defaultBranch: project.default_branch || previous.defaultBranch || 'main',
      visibility: project.visibility as GitLabProjectMetadata['visibility'],
      namespaceKind: 'group',
      namespaceId: project.namespace.id,
      groupId: target.groupId,
      workspaceId: target.workspaceId,
      pagesMode: 'unknown',
      pagesUrl: null,
    },
  };
}
