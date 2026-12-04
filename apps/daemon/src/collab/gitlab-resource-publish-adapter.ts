// F14c §7 — honest stub of `ResourcePublishAdapter` for GitLab-backed
// projects. F14c never publishes through the CAS hub: `publish` answers null
// and logs `team_sync_skipped{reason:'f14d'}`; `syncLatest` reports the remote
// default-branch head through `ls-remote` (a lease, op `'fetch'`); `pull`
// fetches + materializes the requester's clone; `unpublish` is a no-op. The
// scheduler never ticks a GitLab project (should-publish is false), so these
// run only on explicit, actor-carrying calls.

import type { RunActor } from '../auth/principal.js';
import type { CloneService, GitLabProjectRecord } from '../services/gitlab/clone.js';
import type { GitRemote } from '../services/gitlab/git-remote.js';
import { GitLabCloneError } from '../services/gitlab/clone.js';
import type { PublishedResourceVersion, ResourcePublishAdapter, ResourcePublishInput } from './publish-scheduler.js';

export interface GitLabResourcePublishAdapterDeps {
  remote: GitRemote;
  clones: CloneService;
  getProject: (projectId: string) => GitLabProjectRecord | null;
  /** The actor a scheduler/route call acts for; `null` → GITLAB_ACTOR_REQUIRED on pull. */
  actorFor: (input: ResourcePublishInput) => RunActor | null;
  log?: (message: string) => void;
}

/** 40-hex → a monotonic-ish integer version for the scheduler's `version` field (first 12 hex digits). */
export function versionNumberForSha(sha: string): number {
  return Number.parseInt(sha.slice(0, 12), 16);
}

export function createGitLabResourcePublishAdapter(deps: GitLabResourcePublishAdapterDeps): ResourcePublishAdapter {
  const log = deps.log ?? ((m: string) => console.warn(m));
  return {
    async publish(input): Promise<PublishedResourceVersion | null> {
      log(`[collab] team_sync_skipped ${JSON.stringify({ projectId: input.projectId, reason: 'f14d' })}`);
      return null;
    },
    async syncLatest(input): Promise<PublishedResourceVersion | null> {
      const project = deps.getProject(input.projectId);
      if (!project) return null;
      const actor = deps.actorFor(input);
      const { root, gitDir } = deps.clones.cloneRootFor(actor?.hubUserId ?? '_', project.id);
      if (!actor) throw new GitLabCloneError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in user');
      const heads = await deps.remote.lsRemoteHeads(actor, { root, gitDir, layout: 'external' }, project.metadata.gitlab.pathWithNamespace, project.id);
      const sha = heads.get(project.metadata.gitlab.defaultBranch);
      return sha ? { version: versionNumberForSha(sha), versionId: sha } : null;
    },
    async pull(input): Promise<PublishedResourceVersion | null> {
      const project = deps.getProject(input.projectId);
      if (!project) return null;
      const actor = deps.actorFor(input);
      if (!actor) throw new GitLabCloneError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in user');
      const r = await deps.clones.fetchUserClone(actor, project, { force: true });
      return r.head ? { version: versionNumberForSha(r.head), versionId: r.head } : null;
    },
    async unpublish(): Promise<void> {
      // GitLab owns the repo; nothing to unshare locally.
    },
  };
}
