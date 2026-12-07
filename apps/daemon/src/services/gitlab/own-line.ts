// F14d §4.1 — the requester's own work line on a GitLab-backed project:
// `ensure` (local ref, no network), `push` (one `push` lease, never force,
// never fetch-and-merge — F14g owns combining), `listLines` (for-each-ref
// over the last fetched state, no network). Push failures are bookkeeping on
// `project_gitlab_sync` (`push_failures`, `last_error_code`) plus a
// `gitlab-sync-changed` event; the run that produced the version already
// succeeded (J5).

import path from 'node:path';

import type { GitLabPagesMode, ProjectBranches } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { getProjectGitLabSync, upsertProjectGitLabSync } from '../../db.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import { GIT_TIMEOUTS, ProjectHistoryError, type GitTool } from '../project-history/git.js';
import { formatCommitMessage } from '../project-history/message.js';
import { readBlob } from '../project-history/read.js';
import { changedLinesFor, commitStaged, limitsFromEnv, readHead, repoRunOpts, stagePaths, withRepoLock, type RepoHandle } from '../project-history/repo.js';
import type { CloneService, GitLabProjectRecord } from './clone.js';
import type { GitRemote, PushOutcome } from './git-remote.js';
import { ciFileFor, PROJECT_HISTORY_GITLAB_CI_V1 } from './pages-ci.js';
import { assertOwnBranchRef, ownBranchFor, parseOwnBranch, pushRefspec, remoteTrackingRef, type OwnBranch } from './refs.js';

const ZERO_SHA = '0'.repeat(40);
const SHA_RE = /^[0-9a-f]{40}$/u;

export interface OwnLineDeps {
  db: Parameters<typeof getProjectGitLabSync>[0];
  git: GitTool;
  remote: GitRemote;
  clones: Pick<CloneService, 'ensureUserClone' | 'cloneRootFor'>;
  verifyRepository?: (actor: RunActor, project: GitLabProjectRecord) => Promise<void>;
  /** Synchronous durable relocation-intent gate. Called while the repo lock is held. */
  assertProjectAvailable?: (projectId: string) => void;
  emit: (projectId: string, payload: { type: 'gitlab-sync-changed'; projectId: string; at: number }) => void;
  now?: () => number;
  log?: (message: string) => void;
}

export type OwnLinePushTrigger = 'run' | 'edit' | 'manual' | 'scaffold' | 'publish';

export interface OwnLineService {
  /** Local ref for the actor's line; created from `refs/remotes/origin/<line>` or the team head. NO network. */
  ensure(actor: RunActor, project: GitLabProjectRecord, slug?: string): Promise<{ ref: OwnBranch; created: boolean; repo: RepoHandle }>;
  /** `push --porcelain -- <url> <own>:<own>` under the repo lock; one `push` lease. */
  push(actor: RunActor, project: GitLabProjectRecord, opts: { versionId: string | null; trigger: OwnLinePushTrigger; ref?: string }): Promise<PushOutcome>;
  /** Work lines as of the last fetch; NO network. */
  listLines(actor: RunActor | null, project: GitLabProjectRecord): Promise<ProjectBranches>;
  /** Resolve the current own ref from the actor and the daemon's recorded selection. */
  currentBranch(actor: RunActor, projectId: string): OwnBranch;
  /** The repo handle whose `ref` is the actor's current own line (for reads/commits). */
  ownRepo(actor: RunActor, project: GitLabProjectRecord): Promise<RepoHandle>;
}

export function createOwnLineService(deps: OwnLineDeps): OwnLineService {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));

  async function lockKey(repo: RepoHandle): Promise<string> {
    const { realpath } = await import('node:fs/promises');
    try { return await realpath(repo.gitDir); } catch { return repo.gitDir; }
  }

  async function shaOf(repo: RepoHandle, ref: string): Promise<string | null> {
    return readHead(deps.git, { ...repo, ref });
  }

  function currentBranch(actor: RunActor, projectId: string): OwnBranch {
    const row = getProjectGitLabSync(deps.db, projectId, actor.hubUserId);
    const parsed = row?.currentRef ? parseOwnBranch(row.currentRef.replace(/^refs\/heads\//u, '')) : null;
    return ownBranchFor(actor, parsed && parsed.gitlabId === actor.gitlab?.id ? parsed.slug : 'main');
  }

  async function ensure(actor: RunActor, project: GitLabProjectRecord, slug?: string): Promise<{ ref: OwnBranch; created: boolean; repo: RepoHandle }> {
    const own = slug === undefined ? currentBranch(actor, project.id) : ownBranchFor(actor, slug);
    const clone = await deps.clones.ensureUserClone(actor, project);
    const repo: RepoHandle = { ...clone.repo, ref: own.ref, remote: { ...clone.repo.remote!, ownRef: own.ref } };
    const existing = await shaOf(repo, own.ref);
    if (existing) return { ref: own, created: false, repo };
    const short = own.ref.slice('refs/heads/'.length);
    const fromRemote = await shaOf(repo, `refs/remotes/origin/${short}`);
    const base = fromRemote ?? (await shaOf(repo, remoteTrackingRef(project.metadata.gitlab.defaultBranch)));
    // No team version fetched yet: the scaffold has not landed its bootstrap (or the clone has never fetched).
    if (!base) throw new ProjectHistoryError('PROJECT_SCAFFOLD_PENDING', 409, 'the team space is still being set up; check for team changes once it is ready');
    await deps.git.run('update-ref', ['--end-of-options', own.ref, base, ZERO_SHA], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
    return { ref: own, created: true, repo };
  }

  async function ownRepo(actor: RunActor, project: GitLabProjectRecord): Promise<RepoHandle> {
    return (await ensure(actor, project)).repo;
  }

  /**
   * Invariant: every line pushed to GitLab carries the CURRENT daemon-owned
   * `.gitlab-ci.yml`. The file is written once at scaffold/connect, so a line
   * recorded under an older daemon keeps publishing with an outdated Pages job
   * (wrong image, missing asset types) until something rewrites it. When the
   * line's copy differs, one `chore` version refreshing only that file is
   * recorded on the line before it is pushed. Design-system projects carry no
   * CI file and are left alone. Caller holds the repo lock.
   */
  async function refreshPagesCi(actor: RunActor, project: GitLabProjectRecord, repo: RepoHandle, ref: string): Promise<void> {
    if (repo.remote?.kind === 'design-system') return;
    const head = await shaOf(repo, ref);
    if (!head) return;
    const wanted = Buffer.from(ciFileFor((project.metadata.gitlab.pagesMode as GitLabPagesMode | undefined) ?? 'unknown'));
    const current = await readBlob(deps.git, repo, head, '.gitlab-ci.yml').then((b) => b.buffer, () => null);
    if (current?.equals(wanted)) return;
    if (project.metadata.gitlab.association && current && !Object.values(PROJECT_HISTORY_GITLAB_CI_V1).some(ci => current.equals(Buffer.from(ci)))) throw new ProjectHistoryError('GITLAB_ASSOCIATION_UNSUPPORTED', 409, 'the current work line contains an existing CI pipeline that will not be overwritten');
    await writeManagedProjectFileNoFollow(path.join(repo.root, '.gitlab-ci.yml'), wanted);
    const staging = await stagePaths(deps.git, repo, ['.gitlab-ci.yml'], limitsFromEnv(), new Set());
    const message = formatCommitMessage({
      type: 'chore',
      title: 'refresh Pages publishing job',
      kind: 'chore',
      actor: actor.hubUserId,
      work: ref.split('/').pop() ?? 'main',
      changed: changedLinesFor(staging.staged),
      skipped: staging.skipped,
    });
    const at = Math.floor(now() / 1000);
    const identity = { name: actor.displayName ?? actor.username, email: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, date: at };
    await commitStaged(deps.git, { repo, staged: staging.staged, message, author: identity, committer: identity, parent: head, indexTag: 'pages-ci', ref });
  }

  async function push(actor: RunActor, project: GitLabProjectRecord, opts: { versionId: string | null; trigger: OwnLinePushTrigger; ref?: string }): Promise<PushOutcome> {
    await deps.verifyRepository?.(actor, project);
    const own = opts.ref ? assertOwnBranchRef(actor, opts.ref) : currentBranch(actor, project.id);
    const { repo } = await ensure(actor, project, own.slug);
    const key = await lockKey(repo);
    return withRepoLock(key, async () => {
      deps.assertProjectAvailable?.(project.id);
      const at = now();
      try {
        await refreshPagesCi(actor, project, repo, own.ref);
        const outcome = await deps.remote.push(actor, repo, project.metadata.gitlab.pathWithNamespace, pushRefspec(actor, own.ref), project.id);
        const head = await shaOf(repo, own.ref);
        if (head) await deps.git.run('update-ref', ['--end-of-options', `refs/remotes/origin/${own.ref.slice('refs/heads/'.length)}`, head], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
        upsertProjectGitLabSync(deps.db, {
          projectId: project.id,
          userId: actor.hubUserId,
          currentRef: own.ref,
          lastPushAt: at,
          // What is on GitLab now is the line's head at push time, not the version
          // that asked for the push: two queued pushes (run-1, run-2) may drain in
          // either order and the later record must not roll the row back.
          lastPushVersionId: head ?? (opts.versionId && SHA_RE.test(opts.versionId) ? opts.versionId : null),
          pushFailures: 0,
          lastErrorCode: null,
          updatedAt: at,
        });
        deps.emit(project.id, { type: 'gitlab-sync-changed', projectId: project.id, at });
        return outcome;
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        const row = getProjectGitLabSync(deps.db, project.id, actor.hubUserId);
        try {
          upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, currentRef: own.ref, pushFailures: (row?.pushFailures ?? 0) + 1, lastErrorCode: typeof code === 'string' ? code : 'GITLAB_UNAVAILABLE', updatedAt: at });
        } catch (storeErr) {
          log(`[gitlab-own-line] ${project.id}/${actor.hubUserId}: could not record the push failure: ${storeErr instanceof Error ? storeErr.message : String(storeErr)}`);
        }
        deps.emit(project.id, { type: 'gitlab-sync-changed', projectId: project.id, at });
        throw err;
      }
    });
  }

  async function listLines(actor: RunActor | null, project: GitLabProjectRecord): Promise<ProjectBranches> {
    const empty: ProjectBranches = { team: { head: null, updatedAt: null }, mine: [], teammates: [] };
    if (!actor) return empty;
    const { root, gitDir } = deps.clones.cloneRootFor(actor.hubUserId, project.id);
    const repo: RepoHandle = { root, gitDir, layout: 'external', remote: { name: 'origin', defaultBranch: project.metadata.gitlab.defaultBranch, ownRef: null } };
    const { gitDirState } = await import('../project-history/repo.js');
    if ((await gitDirState(repo)) !== 'directory') return empty;
    const teamHead = await shaOf(repo, remoteTrackingRef(project.metadata.gitlab.defaultBranch));
    const row = getProjectGitLabSync(deps.db, project.id, actor.hubUserId);
    const remoteLines = await deps.remote.forEachRef(repo, 'refs/remotes/origin/od/');
    const localLines = await deps.remote.forEachRef(repo, 'refs/heads/od/');
    const mine: ProjectBranches['mine'] = [];
    const teammates: ProjectBranches['teammates'] = [];
    const seenMine = new Set<string>();
    const counts = async (from: string, to: string): Promise<number> => {
      if (!SHA_RE.test(from) || !SHA_RE.test(to)) return 0;
      const r = await deps.git.run('rev-list', ['--count', '--end-of-options', `${from}..${to}`], { ...repoRunOpts(repo), okExitCodes: [0, 128] });
      const n = Number(r.stdout.toString('utf8').trim());
      return Number.isFinite(n) ? n : 0;
    };
    const lineFor = async (short: string, head: string): Promise<void> => {
      const parsed = parseOwnBranch(short);
      if (!parsed) return;
      if (actor.gitlab && parsed.gitlabId === actor.gitlab.id) {
        if (seenMine.has(parsed.slug)) return;
        seenMine.add(parsed.slug);
        const ahead = teamHead ? await counts(teamHead, head) : 0;
        const behind = teamHead ? await counts(head, teamHead) : 0;
        mine.push({ slug: parsed.slug, ref: parsed.ref, head, ahead, behind, review: row?.openMrIid && row.currentRef === parsed.ref ? { iid: row.openMrIid } : null, isCurrent: (row?.currentRef ?? ownBranchFor(actor).ref) === parsed.ref });
      } else {
        teammates.push({ owner: { gitlabId: parsed.gitlabId, username: parsed.username }, slug: parsed.slug, head });
      }
    };
    // Local own lines first (they may be ahead of the remote); then remote lines not seen locally.
    for (const l of localLines) await lineFor(l.ref.slice('refs/heads/'.length), l.sha);
    for (const r of remoteLines) {
      const short = r.ref.slice('refs/remotes/origin/'.length);
      const parsed = parseOwnBranch(short);
      if (parsed && actor.gitlab && parsed.gitlabId === actor.gitlab.id && seenMine.has(parsed.slug)) continue;
      await lineFor(short, r.sha);
    }
    return { team: { head: teamHead, updatedAt: row?.lastFetchAt ?? null }, mine, teammates };
  }

  return { ensure, push, listLines, currentBranch, ownRepo };
}
