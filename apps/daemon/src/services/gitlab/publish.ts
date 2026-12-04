// F14d §5 — publish the requester's own line to the team version: preflight
// (one `fetch` lease), the publish call (one `publish` lease: preflight again,
// combine commit ON MY LINE when behind, push, MR create/update, then
// `mergeWithPrecondition`). Every `PUT …/merge` carries the `sha` the daemon
// read in the same lease and is called at most once per request (J4); under
// `requires_approval` the daemon counts only approvals proven for the head
// being merged, never the author or the line owner, and an open "request
// changes" blocks (D12, batch 1 item 4 — `review-approvals.ts`; CE reports
// `approvals_required: 0`). A clean combine at publish is written into the
// requester's work tree (batch 1 item 5). Never porcelain `merge`.

import { pendingReviewRequirementsVersions, requirementIdCollisions } from '../requirements-doc/line-versions.js';
import { gitlabUrls, isFlowInternalFilePath, type ProjectVersionSummary, type PublishChange, type PublishPreflight, type PublishResult, type WorkAutoUpdateHold, type WorkUpdateResult } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { getProjectGitLabSync, upsertProjectGitLabSync } from '../../db.js';
import { GIT_TIMEOUTS, GitCommandError, ProjectHistoryError, parseGitVersion, splitNul, type GitTool } from '../project-history/git.js';
import { PRODUCT_GIT_IDENTITY } from '../project-history/index.js';
import { formatCommitMessage } from '../project-history/message.js';
import { compareToWorking, readCommit, type ReadDeps } from '../project-history/read.js';
import { readHead, repoRunOpts, withRepoLock, type RepoHandle, type RepoLimits } from '../project-history/repo.js';
import { computeMergeTree } from './clashes.js';
import type { CloneService, GitLabProjectRecord } from './clone.js';
import type { GitRemote } from './git-remote.js';
import { GitLabApiError, type GitLabApi, type GitLabMergeRequest } from './gitlab-api.js';
import type { OwnLineService } from './own-line.js';
import { pagesUrlForRef } from './pages-ci.js';
import { ownBranchFor, remoteTrackingRef } from './refs.js';
import { changedPathsBetween, materializeTreeInto } from './materialize-tree.js';
import { assessApprovals, loadApprovalEvidence, type ApprovalAssessment } from './review-approvals.js';
import { GitLabTokenRejected, type RetrySignal, type TokenLeaseService } from './token-lease.js';

const SHA_RE = /^[0-9a-f]{40}$/u;

export class PublishError extends ProjectHistoryError {
  constructor(code: 'REQ_ID_COLLISION' | 'PUBLISH_HAS_CLASHES' | 'WORK_UPDATE_HAS_CLASHES' | 'HISTORY_REF_MOVED' | 'WORK_LINE_BUSY' | 'PUBLISH_APPROVALS_REQUIRED' | 'GITLAB_MERGE_BLOCKED' | 'REVIEW_TARGET_MISMATCH' | 'GITLAB_CONFLICTS_GIT_TOO_OLD' | 'GITLAB_UNAVAILABLE' | 'GITLAB_PUSH_REJECTED', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'PublishError';
  }
}

/**
 * Every predicate the daemon computes (team head, merge base, conflicts,
 * changes) is against the project's default branch, and GitLab merges into
 * whatever `target_branch` the MR carries. An `od/*` MR someone re-targeted in
 * the GitLab UI is therefore never a Design Loom review: refuse it before any
 * write so "Publish now" can only ever change the team version. The branch
 * name itself never ships in the message (T-rv-n).
 */
export function assertTargetsDefaultBranch(mr: Pick<GitLabMergeRequest, 'target_branch'>, defaultBranch: string): void {
  if (mr.target_branch !== defaultBranch) {
    throw new PublishError('REVIEW_TARGET_MISMATCH', 409, 'this review does not target the team version; open it in GitLab', { reason: 'target' });
  }
}

export interface MergePolicy { mergePolicy: 'direct_merge' | 'requires_approval'; requiredApprovals: number }

const MERGEABILITY_PENDING = new Set(['checking', 'preparing', 'unchecked', 'approvals_syncing']);
const MERGEABILITY_WAIT_MS = 20_000;
const MERGEABILITY_POLL_MS = 1_000;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface PublishDeps {
  db: Parameters<typeof getProjectGitLabSync>[0];
  git: GitTool;
  api: GitLabApi;
  remote: GitRemote;
  lease: TokenLeaseService;
  clones: Pick<CloneService, 'fetchUserClone' | 'ensureUserClone'>;
  ownLine: OwnLineService;
  /** Item 5 / F14e §4.3: a combine or an update from the team is written into the work tree; files above `maxFileBytes` are skipped like the resolver does. */
  limits: Pick<RepoLimits, 'maxFileBytes'>;
  /** Item 5 / F14e §4.3: a live run OF THIS USER on the project refuses the combine or the update (409 WORK_LINE_BUSY) before anything is written. */
  hasActiveRun: (projectId: string, actor: RunActor) => boolean;
  gitlabUrl: () => string | null;
  verifyRepository?: (token: string, project: GitLabProjectRecord, retry: RetrySignal | null) => Promise<void>;
  /** Hub workspace policy; hub 5xx → throws GITLAB_UNAVAILABLE (never assume direct). Personal namespace → direct. */
  mergePolicyFor: (project: GitLabProjectRecord, ctx: PublishContext) => Promise<MergePolicy>;
  emit: (projectId: string, payload: { type: 'review-changed'; projectId: string; iid: number; state: 'opened' | 'merged' | 'closed'; approvals: { required: number; current: number }; at: number; reason?: 'opened' | 'updated' | 'approved' | 'unapproved' | 'changes-requested' | 'merged' } | { type: 'gitlab-sync-changed'; projectId: string; at: number } | { type: 'work-changed'; projectId: string; at: number }) => void;
  gitVersion?: () => Promise<[number, number] | null>;
  /** F14f §5.2: best-effort hub report for `opened` / `updated` / `merged`; never fails a publish. */
  reportReviewEvent?: (actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, event: { iid: number; kind: 'opened' | 'updated' | 'merged'; title: string; authorGitlabId: number; lineTitle: string; approverGitlabIds?: number[] }) => Promise<void>;
  now?: () => number;
  /** Test seam for the mergeability wait. */
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  /** F14g §4.5: the live resolution session for this line, carried on `PUBLISH_HAS_CLASHES.details.sessionId`. */
  liveResolveSessionId?: (actor: RunActor, project: GitLabProjectRecord, ownRef: string) => string | null;
  /**
   * F14h §3.4 — called INSIDE the lease that performed the merge, after
   * `mergeWithPrecondition` returned and the post-merge fetch ran, with that
   * lease's token. The one product consumer is `versions.ts` `tagVersion` for
   * `kind:'design-system'` records; the review UI files are untouched. A
   * throw propagates as the publish failure (the merge already happened).
   */
  onMerged?: (input: { actor: RunActor; project: GitLabProjectRecord; iid: number; mergeCommit: string; token: string }) => Promise<void>;
  /** F14e §4.3: the own line's head moved (history re-read). */
  onVersion?: (projectId: string, versionId: string, kind: 'chore') => void;
}

/** Per-request facts the route resolved (the hub control key never rides on `RunActor`). */
export interface PublishContext {
  controlKey: string | null;
}

/** F14h: design-system repos fetch their version tags along with heads. */
function isDesignSystemRepo(project: GitLabProjectRecord): boolean {
  return (project.metadata.gitlab as { kind?: string }).kind === 'design-system';
}

export interface PublishService {
  preflight(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext): Promise<PublishPreflight>;
  /** `requireReview`: stop at the review even on a direct-merge workspace (requirements "confirm through a review"). */
  publish(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, input: { title?: string; note?: string; expectedOwnHead: string; requireReview?: boolean }): Promise<PublishResult>;
  /** F14f R3: the ONLY path to `PUT …/merge`; the review `merge` action calls this with `retry: null`. */
  mergeWithPrecondition(token: string, retry: RetrySignal | null, project: GitLabProjectRecord, iid: number, policy: MergePolicy, expectedHead: string): Promise<{ merged: GitLabMergeRequest; approvals: number; approverGitlabIds: number[] }>;
  /** F14e §4.3: bring the team version into the requester's own line (never publishes). */
  updateFromTeam(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, input: { expectedOwnHead?: string | null }): Promise<WorkUpdateResult>;
  /** F14e §4.3 automatic sync: local fast-forward of an own line with nothing ahead (no fetch, no lease unless it saves). */
  autoSyncFromTeam(actor: RunActor, project: GitLabProjectRecord): Promise<AutoSyncOutcome>;
}

/**
 * F14e §4.3 automatic team sync. `not_needed`: in sync, no own line / team
 * head yet, or the own line has versions of its own (a combine is the manual
 * button's job). `held`: the work tree is not free (a running task of this
 * user, unsaved edits on a page the move changes) and nothing moved.
 */
export type AutoSyncOutcome =
  | { kind: 'not_needed' }
  | { kind: 'held'; hold: WorkAutoUpdateHold }
  | { kind: 'fast_forwarded'; version: ProjectVersionSummary; behindBefore: number; materialized: string[]; pushed: boolean };

function kindOf(p: string): PublishChange['kind'] {
  if (/\.html?$/iu.test(p)) return 'page';
  if (/\.(?:css|js|mjs|ts|tsx|jsx|json|md)$/iu.test(p)) return 'code';
  return 'asset';
}

export function createPublishService(deps: PublishDeps): PublishService {
  const now = deps.now ?? Date.now;
  const readDeps: ReadDeps = { git: deps.git, productName: PRODUCT_GIT_IDENTITY.name, productEmail: PRODUCT_GIT_IDENTITY.email };
  const log = deps.log ?? ((m: string) => console.warn(m));

  async function lockKey(repo: RepoHandle): Promise<string> {
    const { realpath } = await import('node:fs/promises');
    try { return await realpath(repo.gitDir); } catch { return repo.gitDir; }
  }

  async function gitVersion(): Promise<[number, number] | null> {
    if (deps.gitVersion) return deps.gitVersion();
    return null;
  }

  // Facts about two commit ids never change once both exist, and the automatic
  // sync asks the same question on every /work read; remember them per git dir.
  const shaFacts = new Map<string, Promise<unknown>>();
  const SHA_FACT_CACHE_LIMIT = 4000;
  function shaFact<T>(repo: RepoHandle, key: string, load: () => Promise<T>): Promise<T> {
    const k = `${repo.gitDir}\0${key}`;
    const hit = shaFacts.get(k);
    if (hit) {
      shaFacts.delete(k);
      shaFacts.set(k, hit);
      return hit as Promise<T>;
    }
    const value = load();
    shaFacts.set(k, value);
    value.catch(() => { if (shaFacts.get(k) === value) shaFacts.delete(k); });
    while (shaFacts.size > SHA_FACT_CACHE_LIMIT) {
      const oldest = shaFacts.keys().next().value;
      if (oldest === undefined) break;
      shaFacts.delete(oldest);
    }
    return value;
  }

  async function isAncestor(repo: RepoHandle, ancestor: string, descendant: string): Promise<boolean> {
    return SHA_RE.test(ancestor) && SHA_RE.test(descendant)
      ? shaFact(repo, `ancestor\0${ancestor}\0${descendant}`, () => deps.remote.isAncestor(repo, ancestor, descendant))
      : deps.remote.isAncestor(repo, ancestor, descendant);
  }

  async function count(repo: RepoHandle, from: string, to: string): Promise<number> {
    const load = async () => {
      const r = await deps.git.run('rev-list', ['--count', '--end-of-options', `${from}..${to}`], repoRunOpts(repo));
      const n = Number(r.stdout.toString('utf8').trim());
      return Number.isFinite(n) ? n : 0;
    };
    return SHA_RE.test(from) && SHA_RE.test(to) ? shaFact(repo, `count\0${from}\0${to}`, load) : load();
  }

  /**
   * #9: versions in `from..to` whose every change is a Flow snapshot file.
   * They stay in what is published (B9); the sheet only says how many of the
   * versions ahead they are.
   */
  async function countCanvasSnapshots(repo: RepoHandle, from: string, to: string): Promise<number> {
    const r = await deps.git.run('log', ['-z', '--no-renames', '--name-only', '--format=%x1e', '--end-of-options', `${from}..${to}`], repoRunOpts(repo));
    const inProject = (p: string) => (repo.subdir ? (p.startsWith(repo.subdir) ? p.slice(repo.subdir.length) : null) : p);
    return r.stdout.toString('utf8').split('\x1e').slice(1).filter((chunk) => {
      const paths = chunk.split('\0').map((p) => p.trim()).filter(Boolean).map(inProject);
      return paths.length > 0 && paths.every((p) => p !== null && isFlowInternalFilePath(p));
    }).length;
  }

  async function changesBetween(repo: RepoHandle, base: string, head: string): Promise<PublishChange[]> {
    const r = await deps.git.run('diff-tree', ['-r', '-z', '--name-status', '-M', '--end-of-options', base, head], repoRunOpts(repo));
    const fields = splitNul(r.stdout);
    const out: PublishChange[] = [];
    for (let i = 0; i < fields.length;) {
      const status = fields[i]!;
      if (status.startsWith('R')) {
        const to = fields[i + 2] ?? fields[i + 1]!;
        out.push({ path: to, status: 'R', kind: kindOf(to) });
        i += 3;
      } else {
        const p = fields[i + 1]!;
        const s = status[0] as PublishChange['status'];
        out.push({ path: p, status: s === 'A' || s === 'M' || s === 'D' ? s : 'M', kind: kindOf(p) });
        i += 2;
      }
    }
    return out;
  }

  /** F14g: `merge-tree` lives in clashes.ts (shared with the resolver); TOO_OLD keeps its PublishError shape here. */
  async function mergeTree(repo: RepoHandle, ours: string, theirs: string, base: string): Promise<{ tree: string; clashes: string[] }> {
    try {
      return await computeMergeTree(deps.git, repo, ours, theirs, base);
    } catch (err) {
      if (err instanceof ProjectHistoryError && err.code === 'GITLAB_CONFLICTS_GIT_TOO_OLD') throw new PublishError('GITLAB_CONFLICTS_GIT_TOO_OLD', 501, err.message);
      throw err;
    }
  }

  interface Facts {
    repo: RepoHandle;
    ownRef: string;
    ownHead: string;
    teamHead: string;
    mergeBase: string;
    aheadOfTeam: number;
    aheadOfTeamCanvasSnapshots: number;
    behindTeam: number;
    changes: PublishChange[];
    clashes: string[];
    combinedTree: string | null;
    /** Requirements created independently on both sides since they diverged (never combined). */
    requirementCollisions: string[];
  }

  /** Two requirements with one id are never combined (`requirementIdCollisions`). */
  function assertNoRequirementCollisions(facts: Facts): void {
    if (facts.requirementCollisions.length === 0) return;
    throw new PublishError('REQ_ID_COLLISION', 409, `a requirement with the same id (${facts.requirementCollisions.join(', ')}) was created on your work and on the team version; they are different requirements and cannot be combined — renumber yours (POST /api/projects/:id/requirements/<id>/reid, \`od doc req <id> reid\`): it moves to a new id on your work, versions and page links included, and the team's stays`, { requirements: facts.requirementCollisions, action: 'reid' });
  }

  /** Local facts after the fetch (no lease of its own): heads, counts, changes, merge-tree. */
  async function localFacts(actor: RunActor, project: GitLabProjectRecord): Promise<Facts> {
    const { repo, ref } = await deps.ownLine.ensure(actor, project);
    const ownHead = await readHead(deps.git, repo);
    const teamHead = await readHead(deps.git, { ...repo, ref: remoteTrackingRef(project.metadata.gitlab.defaultBranch) });
    if (!ownHead || !teamHead) throw new PublishError('GITLAB_UNAVAILABLE', 503, 'the team version or your work has no content yet');
    const mergeBase = (await deps.remote.mergeBase(repo, ownHead, teamHead)) ?? teamHead;
    const [aheadOfTeam, behindTeam] = await Promise.all([count(repo, teamHead, ownHead), count(repo, ownHead, teamHead)]);
    const changes = await changesBetween(repo, mergeBase, ownHead);
    const aheadOfTeamCanvasSnapshots = aheadOfTeam > 0 ? await countCanvasSnapshots(repo, teamHead, ownHead) : 0;
    let clashes: string[] = [];
    let combinedTree: string | null = null;
    let requirementCollisions: string[] = [];
    if (behindTeam > 0 && aheadOfTeam > 0) {
      requirementCollisions = await requirementIdCollisions(deps.git, repo, mergeBase, ownHead, teamHead);
      const v = await gitVersion();
      if (v && (v[0] < 2 || (v[0] === 2 && v[1] < 38))) throw new PublishError('GITLAB_CONFLICTS_GIT_TOO_OLD', 501, 'combining with the team version needs git 2.38 or newer on the daemon host');
      const mt = await mergeTree(repo, ownHead, teamHead, mergeBase);
      clashes = mt.clashes;
      combinedTree = mt.clashes.length === 0 ? mt.tree : null;
    }
    return { repo, ownRef: ref.ref, ownHead, teamHead, mergeBase, aheadOfTeam, aheadOfTeamCanvasSnapshots, behindTeam, changes, clashes, combinedTree, requirementCollisions };
  }

  /** Approvals proven for `head` (author and line owner excluded) plus open change requests. */
  async function assessFor(token: string, retry: RetrySignal | null, project: GitLabProjectRecord, mr: GitLabMergeRequest, head: string): Promise<ApprovalAssessment> {
    const g = project.metadata.gitlab;
    const [approvals, notes] = await Promise.all([deps.api.approvals(token, g.projectId, mr.iid, retry), deps.api.listNotes(token, g.projectId, mr.iid, retry)]);
    const evidence = await loadApprovalEvidence({ api: deps.api, db: deps.db, log }, token, retry, project, mr.iid, head);
    return assessApprovals({ mr, head, approvals, evidence, notes });
  }

  /**
   * The two-parent "combine with team version" version (own head, team head)
   * over the clean merge-tree; objects only — the caller moves the ref under
   * the repo lock. Shared by Publish and Update from team (never porcelain merge).
   */
  async function writeCombineCommit(actor: RunActor, facts: Facts): Promise<string> {
    const message = formatCommitMessage({
      type: 'chore',
      title: 'combine with team version',
      kind: 'merge',
      actor: actor.hubUserId,
      work: facts.ownRef.split('/').pop() ?? 'main',
      mergeBase: facts.mergeBase,
    });
    const at = Math.floor(now() / 1000);
    const env = { GIT_AUTHOR_NAME: actor.displayName ?? actor.username, GIT_AUTHOR_EMAIL: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, GIT_COMMITTER_NAME: actor.displayName ?? actor.username, GIT_COMMITTER_EMAIL: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at} +0000` };
    const c = await deps.git.run('commit-tree', ['-p', facts.ownHead, '-p', facts.teamHead, '-F', '-', '--end-of-options', facts.combinedTree!], { ...repoRunOpts(facts.repo), env, stdin: message, timeoutMs: GIT_TIMEOUTS.commit });
    return c.stdout.toString('utf8').trim();
  }

  /**
   * Item 5 / F14e §4.3 — the work tree is about to receive `ownTree..newTree`,
   * so refuse (409 WORK_LINE_BUSY) before any commit or ref move when a run of
   * this user could be writing there (`reason: 'run'`) or unsaved edits sit on
   * a path the move changes (`reason: 'unsaved'`, `paths`). Call under the
   * repo lock. Shared by Publish's combine and Update from team.
   */
  async function assertWorkTreeFree(actor: RunActor, project: GitLabProjectRecord, repo: RepoHandle, ownHead: string, ownTree: string, newTree: string): Promise<void> {
    const hold = await workTreeHold(actor, project, repo, ownHead, ownTree, newTree);
    if (hold?.reason === 'run') throw new PublishError('WORK_LINE_BUSY', 409, 'wait for the running task to finish', { reason: 'run' });
    if (hold) throw new PublishError('WORK_LINE_BUSY', 409, 'save or discard your unsaved edits first', { reason: 'unsaved', paths: hold.paths });
  }

  /** What keeps the work tree from receiving `ownTree..newTree`, or null when it is free. */
  async function workTreeHold(actor: RunActor, project: GitLabProjectRecord, repo: RepoHandle, ownHead: string, ownTree: string, newTree: string): Promise<WorkAutoUpdateHold | null> {
    if (deps.hasActiveRun(project.id, actor)) return { reason: 'run', paths: [] };
    const changed = new Set(await changedPathsBetween(deps.git, repo, ownTree, newTree));
    const working = await compareToWorking(readDeps, repo, ownHead);
    const unsaved = working.filter((w) => changed.has(w.path) || (w.from ? changed.has(w.from) : false)).map((w) => w.path);
    return unsaved.length > 0 ? { reason: 'unsaved', paths: unsaved } : null;
  }

  type LocalFastForward = Exclude<AutoSyncOutcome, { kind: 'fast_forwarded' }> | { kind: 'fast_forwarded'; repo: RepoHandle; ownRef: string; version: ProjectVersionSummary; behindBefore: number; materialized: string[] };

  /**
   * F14e §4.3 automatic sync, local half: under the repo lock, when the own
   * line's head is a strict ancestor of the team head the clone already
   * fetched (nothing of its own ahead), the work tree is free (same checks as
   * Update from team) → CAS `update-ref` to the team head and the changed
   * files written into the work tree. No network, no lease, no new version.
   */
  async function fastForwardOwnLine(actor: RunActor, project: GitLabProjectRecord): Promise<LocalFastForward> {
    const { repo, ref } = await deps.ownLine.ensure(actor, project);
    return withRepoLock(await lockKey(repo), async () => {
      const ownHead = await readHead(deps.git, repo);
      const teamHead = await readHead(deps.git, { ...repo, ref: remoteTrackingRef(project.metadata.gitlab.defaultBranch) });
      if (!ownHead || !teamHead || ownHead === teamHead) return { kind: 'not_needed' as const };
      if (!(await isAncestor(repo, ownHead, teamHead))) return { kind: 'not_needed' as const };
      const ownTree = await treeOf(repo, ownHead);
      const newTree = await treeOf(repo, teamHead);
      const hold = await workTreeHold(actor, project, repo, ownHead, ownTree, newTree);
      if (hold) return { kind: 'held' as const, hold };
      const behindBefore = await count(repo, ownHead, teamHead);
      try {
        await deps.git.run('update-ref', ['--end-of-options', ref.ref, teamHead, ownHead], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
      } catch (err) {
        // Moved under us (a commit outside this lock): the next read decides again.
        if (err instanceof GitCommandError) return { kind: 'not_needed' as const };
        throw err;
      }
      const materialized = await materializeTreeInto({ git: deps.git, limits: deps.limits }, repo, ownTree, newTree, repo.root, { skipDaemonOwned: true });
      const version = (await readCommit(readDeps, { ...repo, ref: ref.ref }, teamHead)).summary as ProjectVersionSummary;
      return { kind: 'fast_forwarded' as const, repo, ownRef: ref.ref, version, behindBefore, materialized };
    });
  }

  /** The own line exists on GitLab (someone with write access saved it before); a line never saved stays local. */
  async function savedToTeamSpace(repo: RepoHandle, ownRef: string): Promise<boolean> {
    return (await readHead(deps.git, { ...repo, ref: `refs/remotes/origin/${ownRef.slice('refs/heads/'.length)}` })) !== null;
  }

  async function autoSyncFromTeam(actor: RunActor, project: GitLabProjectRecord): Promise<AutoSyncOutcome> {
    const local = await fastForwardOwnLine(actor, project);
    if (local.kind !== 'fast_forwarded') return local;
    deps.onVersion?.(project.id, local.version.versionId, 'chore');
    deps.emit(project.id, { type: 'work-changed', projectId: project.id, at: now() });
    // Only a line already on GitLab is saved again (its own `push` lease); a viewer who
    // never saved keeps the move local, so a Reporter's read never records a push failure.
    let pushed = false;
    if (await savedToTeamSpace(local.repo, local.ownRef)) {
      try {
        await deps.ownLine.push(actor, project, { versionId: local.version.versionId, trigger: 'manual' });
        pushed = true;
      } catch (err) {
        log(`[gitlab-auto-update] ${project.id}/${actor.hubUserId}: saving the updated work failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { kind: 'fast_forwarded', version: local.version, behindBefore: local.behindBefore, materialized: local.materialized, pushed };
  }

  async function treeOf(repo: RepoHandle, sha: string): Promise<string> {
    return (await deps.git.run('rev-parse', ['--verify', '--end-of-options', `${sha}^{tree}`], repoRunOpts(repo))).stdout.toString('utf8').trim();
  }

  async function reviewFor(token: string, retry: RetrySignal, project: GitLabProjectRecord, ownRef: string, head: string): Promise<{ mr: GitLabMergeRequest; approvals: number; changesRequested: boolean } | null> {
    const g = project.metadata.gitlab;
    const short = ownRef.slice('refs/heads/'.length);
    const mr = await deps.api.openMergeRequest(token, g.projectId, short, g.defaultBranch, retry);
    if (!mr) return null;
    const a = await assessFor(token, retry, project, mr, head);
    return { mr, approvals: a.count, changesRequested: a.openChangeRequests.length > 0 };
  }

  function summarizeReview(r: { mr: GitLabMergeRequest; approvals: number; changesRequested: boolean } | null, policy: MergePolicy): PublishPreflight['review'] {
    if (!r || r.mr.state !== 'opened') return null;
    const required = policy.requiredApprovals;
    const approved = policy.mergePolicy === 'direct_merge' || r.approvals >= required;
    return { iid: r.mr.iid, state: 'opened', approvals: r.approvals, required, webUrl: r.mr.web_url, updatedAt: r.mr.updated_at ? Date.parse(r.mr.updated_at) || now() : now(), canMerge: approved && !r.changesRequested };
  }

  async function pagesFor(project: GitLabProjectRecord, ownRef: string): Promise<string | null> {
    return pagesUrlForRef(project.metadata.gitlab.pagesUrl ?? null, ownRef);
  }

  async function preflightLeased(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, token: string, retry: RetrySignal): Promise<{ facts: Facts; policy: MergePolicy; review: PublishPreflight['review']; reviewRaw: { mr: GitLabMergeRequest; approvals: number; changesRequested: boolean } | null; body: PublishPreflight }> {
    await deps.verifyRepository?.(token, project, retry);
    // The fetch inside the same lease: `fetchUserClone` leases on its own (op 'fetch'); to keep one
    // lease per request the caller performs the fetch through the remote with THIS token.
    const facts = await localFacts(actor, project);
    const policy = await deps.mergePolicyFor(project, ctx);
    const reviewRaw = await reviewFor(token, retry, project, facts.ownRef, facts.ownHead);
    const review = summarizeReview(reviewRaw, policy);
    const body: PublishPreflight = {
      ownHead: facts.ownHead,
      teamHead: facts.teamHead,
      mergeBase: facts.mergeBase,
      aheadOfTeam: facts.aheadOfTeam,
      aheadOfTeamCanvasSnapshots: facts.aheadOfTeamCanvasSnapshots,
      behindTeam: facts.behindTeam,
      changes: facts.changes,
      clashes: facts.clashes,
      policy,
      review,
      pagesUrl: await pagesFor(project, facts.ownRef),
    };
    return { facts, policy, review, reviewRaw, body };
  }

  /** Fetches origin with the already-leased token (so preflight/publish hold ONE lease). */
  async function fetchWithToken(actor: RunActor, project: GitLabProjectRecord, token: string, retry: RetrySignal | null): Promise<void> {
    const clone = await deps.clones.ensureUserClone(actor, project);
    const g = project.metadata.gitlab;
    try {
      await deps.remote.fetchAllWithToken(clone.repo, g.pathWithNamespace, token, retry, { tags: isDesignSystemRepo(project) });
    } catch (err) {
      if (retry && err instanceof GitLabTokenRejected) throw err;
      const code = (err as { code?: unknown }).code;
      if (code === 'GITLAB_FORBIDDEN') throw err;
      throw new PublishError('GITLAB_UNAVAILABLE', 503, 'could not check the team version', { retryable: true });
    }
    // Keep the local default-branch pointer aligned with origin (fast-forward only), like a fetch does.
    const remoteHead = await readHead(deps.git, { ...clone.repo, ref: remoteTrackingRef(g.defaultBranch) });
    const local = await readHead(deps.git, { ...clone.repo, ref: `refs/heads/${g.defaultBranch}` });
    if (remoteHead && local && local !== remoteHead && (await deps.remote.isAncestor(clone.repo, local, remoteHead))) {
      await deps.git.run('update-ref', ['--end-of-options', `refs/heads/${g.defaultBranch}`, remoteHead, local], { ...repoRunOpts(clone.repo), okExitCodes: [0, 128] });
    }
    const at = now();
    upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, lastFetchAt: at, updatedAt: at });
  }

  async function report(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, event: { iid: number; kind: 'opened' | 'updated' | 'merged'; title: string; authorGitlabId: number; lineTitle: string; approverGitlabIds?: number[] }): Promise<void> {
    if (!deps.reportReviewEvent) return;
    try { await deps.reportReviewEvent(actor, project, ctx, event); } catch (err) { log(`[gitlab-publish] review event report failed: ${err instanceof Error ? err.message : String(err)}`); }
  }

  async function preflight(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext): Promise<PublishPreflight> {
    return deps.lease.withGitLabToken(actor, { operation: 'fetch', projectId: project.id }, async (lease, retry) => {
      await fetchWithToken(actor, project, lease.token, retry);
      return (await preflightLeased(actor, project, ctx, lease.token, retry)).body;
    });
  }

  /**
   * GitLab recomputes an MR's mergeability asynchronously after every push;
   * until that finishes (`checking`/`preparing`/`unchecked`/`approvals_syncing`)
   * `PUT /merge` answers 405 even though the MR is about to be mergeable. The
   * push that precedes a publish always triggers it, so wait (bounded) for the
   * check to settle on the head we pushed before the one merge call.
   */
  async function settledMergeRequest(token: string, retry: RetrySignal | null, projectId: number, iid: number, ownHead: string): Promise<GitLabMergeRequest> {
    const deadline = now() + MERGEABILITY_WAIT_MS;
    for (;;) {
      const mr = await deps.api.mergeRequest(token, projectId, iid, retry);
      // A different head is a later push of this line ("moved"), decided by the caller — never waited on.
      const pending = mr.sha === ownHead && MERGEABILITY_PENDING.has(mr.detailed_merge_status ?? '');
      if (!pending || now() >= deadline) return mr;
      await (deps.sleep ?? defaultSleep)(MERGEABILITY_POLL_MS);
    }
  }

  /**
   * §5.3 — exact CE sequence; ONE `PUT /merge` at most. `ownHead` is the head
   * THIS request preflighted and pushed: GitLab's live `mr.sha` may already be
   * a later push of the same line (run-finish / edit hooks are not serialized
   * with publish), and a head the daemon never diffed is never merged (J4).
   */
  async function mergeWithPrecondition(token: string, retry: RetrySignal | null, project: GitLabProjectRecord, iid: number, policy: MergePolicy, ownHead: string): Promise<{ merged: GitLabMergeRequest; approvals: number; approverGitlabIds: number[] }> {
    await deps.verifyRepository?.(token, project, retry);
    const g = project.metadata.gitlab;
    const mr = await settledMergeRequest(token, retry, g.projectId, iid, ownHead);
    assertTargetsDefaultBranch(mr, g.defaultBranch);
    // Item 4: only approvals proven for `ownHead` — the head this merge carries — count.
    const assessed = await assessFor(token, retry, project, mr, ownHead);
    const current = assessed.count;
    if (policy.mergePolicy === 'requires_approval' && current < policy.requiredApprovals) {
      throw new PublishError('PUBLISH_APPROVALS_REQUIRED', 409, 'this team needs approval before the team version changes', { required: policy.requiredApprovals, current });
    }
    if (assessed.openChangeRequests.length > 0) {
      throw new PublishError('GITLAB_MERGE_BLOCKED', 409, 'a teammate asked for changes; they need to approve the latest version first', { reason: 'changes-requested' });
    }
    if (!SHA_RE.test(mr.sha)) throw new PublishError('GITLAB_MERGE_BLOCKED', 409, 'the review has no head to merge', { reason: 'blocked' });
    if (mr.sha !== ownHead) throw new PublishError('GITLAB_MERGE_BLOCKED', 409, 'your work moved while this was open; check again and publish', { reason: 'moved' });
    // Mergeability/approvals may have awaited the provider; refresh the R3a
    // compatibility profile at the actual merge boundary as well.
    await deps.verifyRepository?.(token, project, retry);
    const merged = await deps.api.merge(token, g.projectId, iid, ownHead, retry);
    // The approvers proven for the merged head: the merged notice goes to them too.
    return { merged, approvals: current, approverGitlabIds: [...assessed.counted] };
  }

  async function followTeamAfterMerge(actor: RunActor, project: GitLabProjectRecord, token: string): Promise<void> {
    try {
      const local = await fastForwardOwnLine(actor, project);
      if (local.kind !== 'fast_forwarded') return;
      deps.onVersion?.(project.id, local.version.versionId, 'chore');
      deps.emit(project.id, { type: 'work-changed', projectId: project.id, at: now() });
      await withRepoLock(await lockKey(local.repo), async () => {
        const head = await readHead(deps.git, local.repo);
        if (head !== local.version.versionId) return;
        await deps.remote.pushWithToken(local.repo, project.metadata.gitlab.pathWithNamespace, actor, local.ownRef, token, null);
        await deps.git.run('update-ref', ['--end-of-options', `refs/remotes/origin/${local.ownRef.slice('refs/heads/'.length)}`, head], { ...repoRunOpts(local.repo), okExitCodes: [0, 128] });
        const at = now();
        upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, currentRef: local.ownRef, lastPushAt: at, lastPushVersionId: head, pushFailures: 0, lastErrorCode: null, updatedAt: at });
        deps.emit(project.id, { type: 'gitlab-sync-changed', projectId: project.id, at });
      });
    } catch (err) {
      log(`[gitlab-publish] ${project.id}/${actor.hubUserId}: following the team version after the merge failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function publish(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, input: { title?: string; note?: string; expectedOwnHead: string; requireReview?: boolean }): Promise<PublishResult> {
    const g = project.metadata.gitlab;
    return deps.lease.withGitLabToken(actor, { operation: 'publish', projectId: project.id }, async (lease, retry) => {
      await fetchWithToken(actor, project, lease.token, retry);
      const pre = await preflightLeased(actor, project, ctx, lease.token, retry);
      const { facts, policy } = pre;
      assertNoRequirementCollisions(facts);
      if (facts.clashes.length > 0) {
        const sessionId = deps.liveResolveSessionId?.(actor, project, facts.ownRef) ?? null;
        throw new PublishError('PUBLISH_HAS_CLASHES', 409, 'some pages changed on both sides; resolve the clashes first', { clashes: facts.clashes, ...(sessionId ? { sessionId } : {}) });
      }
      if (input.expectedOwnHead !== facts.ownHead) throw new PublishError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again');
      if (facts.aheadOfTeam === 0) return { kind: 'nothing_to_publish' };
      let ownHead = facts.ownHead;
      // Behind but clean → combine commit ON MY LINE (two parents, never porcelain merge).
      if (facts.behindTeam > 0 && facts.combinedTree) {
        const key = await lockKey(facts.repo);
        ownHead = await withRepoLock(key, async () => {
          // Item 5: the combine is written into the work tree below, so refuse first —
          // before any commit — when a run of this user could be writing there, or when
          // unsaved edits sit on a page the combine changes.
          const ownTree = await treeOf(facts.repo, facts.ownHead);
          await assertWorkTreeFree(actor, project, facts.repo, facts.ownHead, ownTree, facts.combinedTree!);
          const sha = await writeCombineCommit(actor, facts);
          await deps.git.run('update-ref', ['--end-of-options', facts.ownRef, sha, facts.ownHead], { ...repoRunOpts(facts.repo), timeoutMs: GIT_TIMEOUTS.commit });
          // Still under the lock: the work tree now holds the combined bytes, so the next
          // run or edit commits on top of the teammate's changes instead of reverting them.
          await materializeTreeInto({ git: deps.git, limits: deps.limits }, facts.repo, ownTree, facts.combinedTree!, facts.repo.root, { skipDaemonOwned: true });
          return sha;
        });
      }
      // Write phase. From the push on, a 401 must not replay this closure (the combine commit and
      // push already happened; a second pass would see a moved head or call /merge twice): the
      // remote/API calls below run with `retry: null`, so a rejected token surfaces as GITLAB_FORBIDDEN.
      const noRetry: RetrySignal | null = null;
      try {
        await deps.remote.pushWithToken(facts.repo, g.pathWithNamespace, actor, facts.ownRef, lease.token, noRetry);
        const short = facts.ownRef.slice('refs/heads/'.length);
        await deps.git.run('update-ref', ['--end-of-options', `refs/remotes/origin/${short}`, ownHead], { ...repoRunOpts(facts.repo), okExitCodes: [0, 128] });
        const at = now();
        upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, currentRef: facts.ownRef, lastPushAt: at, lastPushVersionId: ownHead, pushFailures: 0, lastErrorCode: null, updatedAt: at });
        deps.emit(project.id, { type: 'gitlab-sync-changed', projectId: project.id, at });
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code === 'GITLAB_PUSH_REJECTED') throw new PublishError('GITLAB_PUSH_REJECTED', 409, 'your work changed elsewhere; check again and publish');
        if (code === 'GITLAB_FORBIDDEN' || err instanceof PublishError) throw err;
        throw new PublishError('GITLAB_UNAVAILABLE', 503, 'could not save your work to the team space', { retryable: true });
      }
      // MR: create or update.
      const short = facts.ownRef.slice('refs/heads/'.length);
      const title = (input.title ?? '').trim() || `${String(project.metadata.name ?? 'Project')} — ${short}`;
      const description = (input.note ?? '').trim();
      let mr: GitLabMergeRequest;
      let updated = false;
      if (pre.reviewRaw && pre.reviewRaw.mr.state === 'opened') {
        // GitLab refuses an update naming no field; "Publish now" on an approved
        // review carries neither a new title nor a note, so it only re-reads.
        const changes = { ...(input.title ? { title } : {}), ...(input.note !== undefined ? { description } : {}) };
        mr = Object.keys(changes).length > 0
          ? await deps.api.updateMergeRequest(lease.token, g.projectId, pre.reviewRaw.mr.iid, changes, noRetry)
          : await deps.api.mergeRequest(lease.token, g.projectId, pre.reviewRaw.mr.iid, noRetry);
        updated = true;
      } else {
        mr = await deps.api.createMergeRequest(lease.token, g.projectId, { source_branch: short, target_branch: g.defaultBranch, title, ...(description ? { description } : {}), squash: false, remove_source_branch: false }, noRetry);
      }
      upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, openMrIid: mr.iid, updatedAt: now() });
      const pagesUrl = await pagesFor(project, facts.ownRef);
      const webUrl = mr.web_url || (deps.gitlabUrl() ? gitlabUrls({ gitlabUrl: deps.gitlabUrl()! }).mr(g.pathWithNamespace, mr.iid) : '');
      // Approvals proven for the head just pushed (author / line owner excluded) and no open
      // request for changes decide whether /merge is called at all (item 4).
      const assessed = updated ? await assessFor(lease.token, noRetry, project, mr, ownHead) : null;
      const approvalsNow = assessed ? assessed.count : 0;
      const changesRequested = Boolean(assessed && assessed.openChangeRequests.length > 0);
      const lineTitle = `${actor.displayName ?? actor.username}'s work${short.split('/').pop() === 'main' ? '' : ` · ${short.split('/').pop()}`}`;
      // Document-first: a requirements version submitted "through a review" keeps this line in review
      // whatever button published it; only a review merge may confirm it (`requirements-doc/line-versions.ts`).
      const requirementsReview = (await pendingReviewRequirementsVersions(deps.git, facts.repo, ownHead, facts.teamHead).catch(() => [] as unknown[])).length > 0;
      if ((policy.mergePolicy === 'requires_approval' && approvalsNow < policy.requiredApprovals) || changesRequested || input.requireReview === true || requirementsReview) {
        deps.emit(project.id, { type: 'review-changed', projectId: project.id, iid: mr.iid, state: 'opened', approvals: { required: policy.requiredApprovals, current: approvalsNow }, at: now(), reason: updated ? 'updated' : 'opened' });
        await report(actor, project, ctx, { iid: mr.iid, kind: updated ? 'updated' : 'opened', title: mr.title ?? title, authorGitlabId: mr.author.id, lineTitle });
        return { kind: updated ? 'review_updated' : 'in_review', iid: mr.iid, webUrl, approvals: { required: policy.requiredApprovals, current: approvalsNow }, pagesUrl };
      }
      let merged: { merged: GitLabMergeRequest; approvals: number; approverGitlabIds: number[] };
      try {
        merged = await mergeWithPrecondition(lease.token, noRetry, project, mr.iid, policy, ownHead);
      } catch (err) {
        if (err instanceof GitLabApiError || err instanceof PublishError) {
          deps.emit(project.id, { type: 'review-changed', projectId: project.id, iid: mr.iid, state: 'opened', approvals: { required: policy.requiredApprovals, current: approvalsNow }, at: now() });
        }
        throw err;
      }
      // origin/<default> advances: re-fetch inside the same lease so the local view is current.
      try { await fetchWithToken(actor, project, lease.token, noRetry); } catch (err) { log(`[gitlab-publish] post-merge fetch failed: ${err instanceof Error ? err.message : String(err)}`); }
      upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, openMrIid: null, updatedAt: now() });
      const mergeCommit = merged.merged.merge_commit_sha ?? merged.merged.sha;
      // F14e §4.3: the merged head is an ancestor of the new team head, so the author's own
      // line follows it here — they never see "team moved" because of their own merge. Saved
      // inside this lease (no second lease, no replay). Best effort: a held or failed move is
      // left to the next `/work` read.
      await followTeamAfterMerge(actor, project, lease.token);
      // F14h §3.4: same lease, same token — the tag rides in the publish closure (J6).
      if (deps.onMerged) await deps.onMerged({ actor, project, iid: mr.iid, mergeCommit, token: lease.token });
      deps.emit(project.id, { type: 'review-changed', projectId: project.id, iid: mr.iid, state: 'merged', approvals: { required: policy.requiredApprovals, current: merged.approvals }, at: now(), reason: 'merged' });
      await report(actor, project, ctx, { iid: mr.iid, kind: 'merged', title: mr.title ?? title, authorGitlabId: mr.author.id, lineTitle, approverGitlabIds: merged.approverGitlabIds });
      return { kind: 'merged', iid: mr.iid, mergeCommit, webUrl, pagesUrl: pagesUrlForRef(g.pagesUrl ?? null, g.defaultBranch) };
    });
  }

  /**
   * F14e §4.3 — Update from team. One `fetch` lease: fetch, facts, then under
   * the repo lock: own head re-read (CAS), no live run of this user, the new
   * head (the team head when only behind; the shared combine version when
   * also ahead), no unsaved work-tree edit on a path it changes, CAS
   * `update-ref` on the own line, and the changed files written into the
   * clone's work tree. Clashes go to the F14g resolver exactly as Publish
   * hands them. The own-line save to the team space runs afterwards under its
   * own `push` lease; its failure is a diagnostic (the next save carries it).
   * Nothing here touches the team version.
   */
  async function updateFromTeam(actor: RunActor, project: GitLabProjectRecord, _ctx: PublishContext, input: { expectedOwnHead?: string | null }): Promise<WorkUpdateResult> {
    const expected = input.expectedOwnHead ?? null;
    if (expected !== null && !SHA_RE.test(expected)) throw new ProjectHistoryError('HISTORY_INVALID_VERSION_ID', 400, 'invalid version id');
    if (deps.hasActiveRun(project.id, actor)) throw new PublishError('WORK_LINE_BUSY', 409, 'wait for the running task to finish', { reason: 'run' });
    const outcome = await deps.lease.withGitLabToken(actor, { operation: 'fetch', projectId: project.id }, async (lease, retry) => {
      await fetchWithToken(actor, project, lease.token, retry);
      await deps.verifyRepository?.(lease.token, project, retry);
      const facts = await localFacts(actor, project);
      if (expected !== null && expected !== facts.ownHead) throw new PublishError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again');
      if (facts.behindTeam === 0) return { kind: 'up_to_date' as const, aheadOfTeam: facts.aheadOfTeam };
      assertNoRequirementCollisions(facts);
      if (facts.clashes.length > 0) {
        const sessionId = deps.liveResolveSessionId?.(actor, project, facts.ownRef) ?? null;
        throw new PublishError('WORK_UPDATE_HAS_CLASHES', 409, 'some pages changed on both sides; resolve the clashes first', { clashes: facts.clashes, ...(sessionId ? { sessionId } : {}) });
      }
      return withRepoLock(await lockKey(facts.repo), async () => {
        const ownHead = await readHead(deps.git, facts.repo);
        if (ownHead !== facts.ownHead) throw new PublishError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again');
        // Fast-forward when the own line has nothing of its own (no new version);
        // otherwise the same two-parent combine version Publish writes.
        const fastForward = facts.aheadOfTeam === 0;
        const ownTree = await treeOf(facts.repo, ownHead);
        const newTree = fastForward ? await treeOf(facts.repo, facts.teamHead) : facts.combinedTree!;
        await assertWorkTreeFree(actor, project, facts.repo, ownHead, ownTree, newTree);
        const newHead = fastForward ? facts.teamHead : await writeCombineCommit(actor, facts);
        try {
          await deps.git.run('update-ref', ['--end-of-options', facts.ownRef, newHead, ownHead], { ...repoRunOpts(facts.repo), timeoutMs: GIT_TIMEOUTS.commit });
        } catch (err) {
          if (err instanceof GitCommandError) throw new PublishError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again');
          throw err;
        }
        const materialized = await materializeTreeInto({ git: deps.git, limits: deps.limits }, facts.repo, ownTree, newTree, facts.repo.root, { skipDaemonOwned: true });
        const version = (await readCommit(readDeps, { ...facts.repo, ref: facts.ownRef }, newHead)).summary as ProjectVersionSummary;
        const aheadOfTeam = fastForward ? 0 : await count(facts.repo, facts.teamHead, newHead);
        return { kind: fastForward ? 'fast_forwarded' as const : 'combined' as const, version, behindBefore: facts.behindTeam, aheadOfTeam, materialized };
      });
    });
    if (outcome.kind === 'up_to_date') return outcome;
    const at = now();
    deps.onVersion?.(project.id, outcome.version.versionId, 'chore');
    deps.emit(project.id, { type: 'work-changed', projectId: project.id, at });
    let pushed = false;
    try {
      await deps.ownLine.push(actor, project, { versionId: outcome.version.versionId, trigger: 'manual' });
      pushed = true;
    } catch (err) {
      log(`[gitlab-update] ${project.id}/${actor.hubUserId}: saving the updated work failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ...outcome, pushed };
  }

  return { preflight, publish, mergeWithPrecondition, updateFromTeam, autoSyncFromTeam };
}

export { parseGitVersion };
