// F14f — review, approve and publish inside Design Loom. `get` derives the
// review DTO from live GitLab facts plus the requester's own clone (one `api`
// lease); the four actions re-derive the same predicates server-side (R1),
// refuse the author before any network call (R2), lease with the requester's
// actor per action (R4), compare against the merge base (R5), let conflicts
// block only *Publish now* (R6), and merge through the F14d
// `mergeWithPrecondition` choke point only (R3). Nothing here reads another
// user's clone; teammate facts come from `refs/remotes/origin/*`.

import type {
  ProjectReview,
  ProjectReviewList,
  ProjectReviewListItem,
  ProjectVersionId,
  ReviewApprover,
  ReviewChange,
  ReviewEventKind,
  WorkReviewState,
} from '@open-design/contracts';
import { reviewChangeLayout } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { deleteProjectReviewApproval, getProjectGitLabSync, listProjectReviewApprovals, recordProjectReviewApproval, upsertProjectGitLabSync } from '../../db.js';
import { GIT_TIMEOUTS, ProjectHistoryError, splitNul, type GitTool } from '../project-history/git.js';
import { dependentPages } from '../project-history/dependent-pages.js';
import { readHead, repoRunOpts, type RepoHandle } from '../project-history/repo.js';
import type { CloneService, GitLabProjectRecord } from './clone.js';
import type { GitRemote } from './git-remote.js';
import type { GitLabApi, GitLabApprovals, GitLabMergeRequest, GitLabNote } from './gitlab-api.js';
import { computeMergeTree, providerOnlyClashes } from './clashes.js';
import { pagesUrlForRef } from './pages-ci.js';
import { assertTargetsDefaultBranch, PublishError, type MergePolicy, type PublishContext, type PublishService } from './publish.js';
import { parseOwnBranch, remoteTrackingRef } from './refs.js';
import { REQUEST_CHANGES_MARKER, assessApprovals, lineOwnerId, loadApprovalEvidence, type ApprovalAssessment, type ApprovalEvidence } from './review-approvals.js';
import type { GitLabTokenRejected, RetrySignal, TokenLeaseService } from './token-lease.js';

const SHA_RE = /^[0-9a-f]{40}$/u;
export type ReviewChangedReason = 'opened' | 'updated' | 'approved' | 'unapproved' | 'changes-requested' | 'merged';
export { REQUEST_CHANGES_MARKER };
/** GitLab access level from which the daemon shows *Publish now* (D-d); GitLab has the last word. */
export const MERGE_HINT_ACCESS_LEVEL = 30;

export class ReviewError extends ProjectHistoryError {
  constructor(code: 'REVIEW_SELF_APPROVAL' | 'REVIEW_NOT_FOUND' | 'REVIEW_ALREADY_APPROVED' | 'REVIEW_NOT_APPROVED_BY_YOU' | 'BAD_REQUEST', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'ReviewError';
  }
}

/**
 * D-b: the one approval count lives in `review-approvals.ts` (`assessApprovals`):
 * only approvals proven for the current head, never the author or the line owner.
 */

export interface ReviewDeps {
  db: Parameters<typeof getProjectGitLabSync>[0];
  git: GitTool;
  api: GitLabApi;
  remote: Pick<GitRemote, 'mergeBase' | 'fetchAllWithToken' | 'isAncestor'>;
  lease: TokenLeaseService;
  clones: Pick<CloneService, 'ensureUserClone' | 'cloneRootFor'>;
  publish: Pick<PublishService, 'mergeWithPrecondition'>;
  /**
   * F14h §3.4 — the same hook `PublishDeps.onMerged` receives on the direct
   * path: called INSIDE the merging lease with the MERGER's token, after
   * `mergeWithPrecondition` and the post-merge fetch. `versions.ts` tags the
   * design-system version here when the approval flow finished the publish.
   */
  onMerged?: (input: { actor: RunActor; project: GitLabProjectRecord; iid: number; mergeCommit: string; token: string }) => Promise<void>;
  mergePolicyFor: (project: GitLabProjectRecord, ctx: PublishContext) => Promise<MergePolicy>;
  emit: (projectId: string, payload: { type: 'review-changed'; projectId: string; iid: number; state: 'opened' | 'merged' | 'closed'; approvals: { required: number; current: number }; at: number; reason?: ReviewChangedReason } | { type: 'work-changed'; projectId: string; at: number }) => void;
  /** §5.2: best-effort report to the hub; never throws into an action. */
  reportReviewEvent?: (actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, event: { iid: number; kind: ReviewEventKind; title: string; authorGitlabId: number; lineTitle: string; approverGitlabIds?: number[] }) => Promise<void>;
  /** GitLab display names by numeric id when the daemon knows them; falls back to the username. */
  displayNameFor?: (gitlabId: number, username: string) => string | null;
  /** D-g: `mr.author.id → hubUserId` through the hub member directory; null when unknown. */
  hubUserIdForGitLabId?: (gitlabId: number) => string | null;
  gitVersion?: () => Promise<[number, number] | null>;
  now?: () => number;
  log?: (message: string) => void;
}

export interface ReviewService {
  get(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number): Promise<ProjectReview>;
  list(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext): Promise<ProjectReviewList>;
  /** `expectedLineHead`: the head the reviewer looked at; a different current head is 409 `{moved}`. */
  approve(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number, expectedLineHead?: string): Promise<ProjectReview>;
  unapprove(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number): Promise<ProjectReview>;
  requestChanges(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number, note: string): Promise<ProjectReview>;
  merge(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number, expectedLineHead: string): Promise<ProjectReview>;
  /**
   * F14e `work.ts` feed: open reviews by short source ref for the switcher
   * (`in review · View review` on a teammate line). One `api` lease per call,
   * memoized per (project, requester) for `WORK_REVIEWS_TTL_MS`; a failure
   * degrades to an empty map (the switcher is decoration, K2).
   */
  openReviewsByRef(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext): Promise<Map<string, WorkReviewState>>;
  /** Drop the memo for a project (after an action changed a review). */
  forgetOpenReviews(projectId: string): void;
  /**
   * The requester's GitLab level on the project's group (the same lookup the
   * merge check uses): 40 in a personal namespace, null when it could not be read.
   * Used by the requirements document's direct confirm (Developer+).
   */
  requesterLevel(actor: RunActor, project: GitLabProjectRecord): Promise<number | null>;
}

export const WORK_REVIEWS_TTL_MS = 15_000;

function kindOf(p: string): ReviewChange['kind'] {
  if (/\.html?$/iu.test(p)) return 'page';
  if (/\.(?:css|js|mjs|ts|tsx|jsx|json|md)$/iu.test(p)) return 'code';
  return 'asset';
}

export function createReviewService(deps: ReviewDeps): ReviewService {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));

  function cloneRepo(actor: RunActor, project: GitLabProjectRecord): RepoHandle {
    const { root, gitDir } = deps.clones.cloneRootFor(actor.hubUserId, project.id);
    return { root, gitDir, layout: 'external', remote: { name: 'origin', defaultBranch: project.metadata.gitlab.defaultBranch, ownRef: null } };
  }

  function nameOf(id: number, username: string | undefined, name: string | undefined): string {
    return deps.displayNameFor?.(id, username ?? '') ?? (name?.trim() || username || `user-${id}`);
  }

  /** The source branch must parse under the F14c grammar, else it is not a review (§3.1). */
  function lineOf(mr: GitLabMergeRequest): { title: string; slug: string; gitlabId: number; username: string; short: string } {
    const parsed = parseOwnBranch(mr.source_branch);
    if (!parsed) throw new ReviewError('REVIEW_NOT_FOUND', 404, 'that is not a Design Loom review');
    const owner = nameOf(parsed.gitlabId, parsed.username, undefined);
    const title = parsed.slug === 'main' ? `${owner}'s work` : `${owner}'s work · ${parsed.slug}`;
    return { title, slug: parsed.slug, gitlabId: parsed.gitlabId, username: parsed.username, short: mr.source_branch };
  }

  async function fetchWithToken(actor: RunActor, project: GitLabProjectRecord, token: string, retry: RetrySignal | null): Promise<RepoHandle> {
    const clone = await deps.clones.ensureUserClone(actor, project);
    try {
      await deps.remote.fetchAllWithToken(clone.repo, project.metadata.gitlab.pathWithNamespace, token, retry);
    } catch (err) {
      if (retry && (err as GitLabTokenRejected).name === 'GitLabTokenRejected') throw err;
      if ((err as { code?: unknown }).code === 'GITLAB_FORBIDDEN') throw err;
      throw new PublishError('GITLAB_UNAVAILABLE', 503, 'could not check the team version', { retryable: true });
    }
    const at = now();
    upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, lastFetchAt: at, updatedAt: at });
    return clone.repo;
  }

  async function count(repo: RepoHandle, from: string, to: string): Promise<number> {
    if (from === to) return 0;
    const r = await deps.git.run('rev-list', ['--count', '--end-of-options', `${from}..${to}`], { ...repoRunOpts(repo), okExitCodes: [0, 128], timeoutMs: GIT_TIMEOUTS.read });
    const n = Number(r.stdout.toString('utf8').trim());
    return Number.isFinite(n) ? n : 0;
  }

  /** R5: `diff-tree mergeBase..lineHead` with F13e compare handles per status. */
  async function changeSet(repo: RepoHandle, mergeBase: string, lineHead: string): Promise<ReviewChange[]> {
    const r = await deps.git.run('diff-tree', ['-r', '-z', '--name-status', '-M', '--end-of-options', mergeBase, lineHead], repoRunOpts(repo));
    const fields = splitNul(r.stdout);
    const out: ReviewChange[] = [];
    const base = mergeBase as ProjectVersionId;
    const head = lineHead as ProjectVersionId;
    for (let i = 0; i < fields.length;) {
      const status = fields[i]!;
      if (status.startsWith('R')) {
        const from = fields[i + 1]!;
        const to = fields[i + 2] ?? from;
        out.push({ path: to, status: 'R', kind: kindOf(to), compare: { from: base, to: head }, renamedFrom: from });
        i += 3;
      } else {
        const p = fields[i + 1]!;
        const s = status[0];
        if (s === 'A') out.push({ path: p, status: 'A', kind: kindOf(p), compare: { from: null, to: head } });
        else if (s === 'D') out.push({ path: p, status: 'D', kind: kindOf(p), compare: { from: base, to: null } });
        else out.push({ path: p, status: 'M', kind: kindOf(p), compare: { from: base, to: head } });
        i += 2;
      }
    }
    return withDependentPages(repo, out, mergeBase, lineHead);
  }

  /** B17: name the pages that load each changed non-page file (best effort). */
  async function withDependentPages(repo: RepoHandle, changes: ReviewChange[], mergeBase: string, lineHead: string): Promise<ReviewChange[]> {
    const removed = changes.filter((c) => c.kind !== 'page' && c.status === 'D').map((c) => c.path);
    const present = changes.filter((c) => c.kind !== 'page' && c.status !== 'D').map((c) => c.path);
    if (removed.length + present.length === 0) return changes;
    try {
      const [atHead, atBase] = await Promise.all([dependentPages(deps.git, repo, lineHead, present), dependentPages(deps.git, repo, mergeBase, removed)]);
      return changes.map((c) => {
        if (c.kind === 'page') return c;
        const pages = (c.status === 'D' ? atBase : atHead).get(c.path);
        return pages && pages.length > 0 ? { ...c, affectsPages: pages } : c;
      });
    } catch {
      return changes;
    }
  }

  /**
   * F14d `merge-tree --write-tree` on `lineHead × teamHead`; conflicted paths only.
   * B5: plus every path the daemon would keep as "yours" through the `merge=ours`
   * driver but GitLab's own merge (no such driver) would refuse — Publish now
   * must not be offered for a merge the provider is going to fail; the author
   * combines first (the resolver lists those paths as kept).
   */
  async function conflictsOf(repo: RepoHandle, lineHead: string, teamHead: string, mergeBase: string): Promise<string[]> {
    try {
      const mt = await computeMergeTree(deps.git, repo, lineHead, teamHead, mergeBase);
      const providerOnly = await providerOnlyClashes(deps.git, repo, lineHead, teamHead, mergeBase, mt.clashes);
      return Array.from(new Set([...mt.clashes, ...providerOnly])).sort();
    } catch (err) {
      if (err instanceof ProjectHistoryError && err.code === 'GITLAB_CONFLICTS_GIT_TOO_OLD') {
        throw new PublishError('GITLAB_CONFLICTS_GIT_TOO_OLD', 501, 'checking for pages changed on both sides needs a newer git on the daemon host');
      }
      throw err;
    }
  }

  function approvers(approvals: GitLabApprovals, assessment: ApprovalAssessment): ReviewApprover[] {
    return approvals.approved_by.map((a) => {
      const approvedAt = typeof a.approved_at === 'string' ? a.approved_at : null;
      return {
        gitlabId: a.user.id,
        username: a.user.username ?? `user-${a.user.id}`,
        displayName: nameOf(a.user.id, a.user.username, a.user.name),
        approvedAt,
        // Not proven for the current line head (D-f, batch 1 item 4).
        staleApproval: assessment.stale.has(a.user.id),
      };
    });
  }

  function requestedChangesOf(open: GitLabNote[]): ProjectReview['requestedChanges'] {
    return open.map((n) => ({
      by: { gitlabId: n.author.id, username: n.author.username ?? `user-${n.author.id}`, displayName: nameOf(n.author.id, n.author.username, n.author.name), approvedAt: null, staleApproval: false },
      note: n.body.slice(REQUEST_CHANGES_MARKER.length).trim(),
      at: n.created_at,
    }));
  }

  interface Facts {
    mr: GitLabMergeRequest;
    approvals: GitLabApprovals;
    policy: MergePolicy;
    line: ReturnType<typeof lineOf>;
    repo: RepoHandle;
    lineHead: string;
    teamHead: string;
    mergeBase: string;
    conflicts: string[];
    /** GitLab access level of the requester; `null` when the lookup failed (distinct from "below 30"). */
    requesterLevel: number | null;
    /** MR notes (request-changes markers among them). */
    notes: GitLabNote[];
    /** Which approvals are for `lineHead` (batch 1 item 4). */
    evidence: ApprovalEvidence;
  }

  /** §3 steps 1–6 inside one lease: MR, fetch, heads, approvals, policy, conflicts, member level. */
  async function facts(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number, token: string, retry: RetrySignal | null): Promise<Facts> {
    const g = project.metadata.gitlab;
    let mr: GitLabMergeRequest;
    try {
      mr = await deps.api.mergeRequest(token, g.projectId, iid, retry);
    } catch (err) {
      if ((err as { httpStatus?: number }).httpStatus === 404) throw new ReviewError('REVIEW_NOT_FOUND', 404, 'that review does not exist');
      throw err;
    }
    const line = lineOf(mr);
    // Finding 1: predicates below are against the default branch; the MR must merge into it.
    assertTargetsDefaultBranch(mr, g.defaultBranch);
    const repo = await fetchWithToken(actor, project, token, retry);
    const lineHead = await readHead(deps.git, { ...repo, ref: `refs/remotes/origin/${line.short}` });
    const teamHead = await readHead(deps.git, { ...repo, ref: remoteTrackingRef(g.defaultBranch) });
    if (!teamHead) throw new PublishError('GITLAB_UNAVAILABLE', 503, 'the team version has no content yet');
    // Fail closed: an open review whose line is gone from GitLab has nothing the daemon can
    // diff or conflict-check, so it is never "no conflicts" — it is `moved` until the line is back.
    if (mr.state === 'opened' && !lineHead) throw new PublishError('GITLAB_MERGE_BLOCKED', 409, `${line.title} is no longer there; refresh to review the latest`, { reason: 'moved' });
    const head = lineHead ?? (SHA_RE.test(mr.sha) ? mr.sha : teamHead);
    const mergeBase = (await deps.remote.mergeBase(repo, head, teamHead).catch(() => null)) ?? teamHead;
    const [approvals, policy, notes] = await Promise.all([deps.api.approvals(token, g.projectId, iid, retry), deps.mergePolicyFor(project, ctx), deps.api.listNotes(token, g.projectId, iid, retry)]);
    const evidence = await loadApprovalEvidence({ api: deps.api, db: deps.db, log }, token, retry, project, iid, head);
    let conflicts: string[] = [];
    if (mr.state === 'opened' && lineHead && (await count(repo, lineHead, teamHead)) > 0 && (await count(repo, teamHead, lineHead)) > 0) {
      conflicts = await conflictsOf(repo, lineHead, teamHead, mergeBase);
    }
    let requesterLevel: number | null = 0;
    if (actor.gitlab && typeof g.groupId === 'number' && g.groupId > 0) {
      try {
        const member = await deps.api.groupMember(token, g.groupId, actor.gitlab.id, retry);
        requesterLevel = member?.access_level ?? 0;
      } catch (err) {
        if (retry && (err as GitLabTokenRejected).name === 'GitLabTokenRejected') throw err;
        requesterLevel = null;
        log(`[gitlab-review] member level unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (g.namespaceKind === 'personal') {
      requesterLevel = 40;
    }
    return { mr, approvals, policy, line, repo, lineHead: head, teamHead, mergeBase, conflicts, requesterLevel, notes, evidence };
  }

  interface Predicates { author: boolean; owner: boolean; self: boolean; selfCounted: boolean; count: number; assessment: ApprovalAssessment; policySatisfied: boolean; changesRequested: boolean; moved: boolean; canApprove: boolean; canUnapprove: boolean; canMerge: boolean; mergeBlockedBy: ProjectReview['mergeBlockedBy'] }

  function assess(f: Facts): ApprovalAssessment {
    return assessApprovals({ mr: f.mr, head: f.lineHead, approvals: f.approvals, evidence: f.evidence, notes: f.notes });
  }

  /** §3.6 — server-side predicates; also re-run inside every action (R1). */
  function predicates(actor: RunActor, f: Facts): Predicates {
    const me = actor.gitlab?.id ?? null;
    const author = me !== null && f.mr.author.id === me;
    const owner = me !== null && lineOwnerId(f.mr) === me;
    const self = me !== null && f.approvals.approved_by.some((a) => a.user.id === me);
    const assessment = assess(f);
    const selfCounted = me !== null && assessment.counted.has(me);
    const c = assessment.count;
    const opened = f.mr.state === 'opened';
    const policySatisfied = f.policy.mergePolicy === 'direct_merge' || c >= f.policy.requiredApprovals;
    const changesRequested = assessment.openChangeRequests.length > 0;
    const moved = !SHA_RE.test(f.mr.sha) || f.mr.sha !== f.lineHead;
    const allowed = f.requesterLevel !== null && f.requesterLevel >= MERGE_HINT_ACCESS_LEVEL;
    const canMerge = opened && policySatisfied && !changesRequested && f.conflicts.length === 0 && !moved && allowed;
    let mergeBlockedBy: ProjectReview['mergeBlockedBy'] = null;
    if (!canMerge) {
      if (!opened) mergeBlockedBy = 'merged';
      else if (moved) mergeBlockedBy = 'moved';
      else if (f.conflicts.length > 0) mergeBlockedBy = 'conflicts';
      else if (changesRequested) mergeBlockedBy = 'changes-requested';
      else if (!policySatisfied) mergeBlockedBy = 'approvals';
      else mergeBlockedBy = 'not-allowed';
    }
    // A stale approval of your own can be renewed for the current head; the author and line owner never approve.
    const canApprove = opened && !author && !owner && !selfCounted && me !== null;
    return { author, owner, self, selfCounted, count: c, assessment, policySatisfied, changesRequested, moved, canApprove, canUnapprove: opened && self, canMerge, mergeBlockedBy };
  }

  async function toDto(actor: RunActor, project: GitLabProjectRecord, f: Facts, token: string, retry: RetrySignal | null): Promise<ProjectReview> {
    const g = project.metadata.gitlab;
    const p = predicates(actor, f);
    const changes = f.mr.state === 'opened' ? await changeSet(f.repo, f.mergeBase, f.lineHead) : [];
    const updatedAt = f.mr.updated_at ? Date.parse(f.mr.updated_at) || now() : now();
    return {
      iid: f.mr.iid,
      state: f.mr.state === 'locked' ? 'opened' : f.mr.state,
      title: f.mr.title ?? '',
      note: f.mr.description ?? '',
      author: { kind: 'user', displayName: nameOf(f.mr.author.id, f.line.username, undefined), gitlabId: f.mr.author.id },
      line: { title: f.line.title, slug: f.line.slug },
      mergeBase: f.mergeBase as ProjectVersionId,
      lineHead: f.lineHead as ProjectVersionId,
      teamHead: f.teamHead as ProjectVersionId,
      changes,
      // B18: the page-centric grouping the review page and `od project review show` print.
      layout: reviewChangeLayout(changes),
      approvals: { required: f.policy.requiredApprovals, policy: f.policy.mergePolicy, approvedBy: approvers(f.approvals, p.assessment), count: p.count, self: p.self, author: p.author },
      requestedChanges: requestedChangesOf(p.assessment.openChangeRequests),
      conflicts: { blocked: f.conflicts.length > 0, paths: f.conflicts },
      canApprove: p.canApprove,
      canUnapprove: p.canUnapprove,
      canMerge: p.canMerge,
      mergeBlockedBy: p.mergeBlockedBy,
      webUrl: f.mr.web_url,
      pagesUrl: pagesUrlForRef(g.pagesUrl ?? null, `refs/heads/${f.line.short}`),
      updatedAt,
      mergedAt: f.mr.merged_at ? Date.parse(f.mr.merged_at) || null : null,
    };
  }

  async function get(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number): Promise<ProjectReview> {
    return deps.lease.withGitLabToken(actor, { operation: 'api', projectId: project.id }, async (lease, retry) => {
      const f = await facts(actor, project, ctx, iid, lease.token, retry);
      return toDto(actor, project, f, lease.token, retry);
    });
  }

  async function list(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext): Promise<ProjectReviewList> {
    return listWithRefs(actor, project, ctx, null);
  }

  /** `changesRequested`: when given, also read each review's notes and record the iids with an open request for changes. */
  async function listWithRefs(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, refs: Map<number, string> | null, changesRequested: Set<number> | null = null): Promise<ProjectReviewList> {
    const g = project.metadata.gitlab;
    return deps.lease.withGitLabToken(actor, { operation: 'api', projectId: project.id }, async (lease, retry) => {
      const [mrs, policy] = await Promise.all([deps.api.mergeRequests(lease.token, g.projectId, 'opened', retry), deps.mergePolicyFor(project, ctx)]);
      const reviews: ProjectReviewListItem[] = [];
      for (const mr of mrs) {
        const parsed = parseOwnBranch(mr.source_branch);
        if (!parsed || mr.target_branch !== g.defaultBranch) continue;
        refs?.set(mr.iid, mr.source_branch);
        const approvals = await deps.api.approvals(lease.token, g.projectId, mr.iid, retry);
        const head = SHA_RE.test(mr.sha) ? mr.sha : '';
        const evidence = head ? await loadApprovalEvidence({ api: deps.api, db: deps.db, log }, lease.token, retry, project, mr.iid, head) : { recorded: [], headPushedAt: null };
        const notes = changesRequested ? await deps.api.listNotes(lease.token, g.projectId, mr.iid, retry) : undefined;
        const assessment = assessApprovals({ mr, head, approvals, evidence, ...(notes ? { notes } : {}) });
        if (changesRequested && assessment.openChangeRequests.length > 0) changesRequested.add(mr.iid);
        const me = actor.gitlab?.id ?? null;
        const owner = nameOf(parsed.gitlabId, parsed.username, undefined);
        reviews.push({
          iid: mr.iid,
          state: mr.state === 'locked' ? 'opened' : mr.state,
          title: mr.title ?? '',
          author: { kind: 'user', displayName: owner, gitlabId: mr.author.id },
          line: { title: parsed.slug === 'main' ? `${owner}'s work` : `${owner}'s work · ${parsed.slug}`, slug: parsed.slug },
          approvals: { required: policy.requiredApprovals, policy: policy.mergePolicy, approvedBy: approvers(approvals, assessment), count: assessment.count, self: me !== null && approvals.approved_by.some((a) => a.user.id === me), author: me !== null && mr.author.id === me },
          updatedAt: mr.updated_at ? Date.parse(mr.updated_at) || now() : now(),
          webUrl: mr.web_url,
        });
      }
      reviews.sort((a, b) => b.updatedAt - a.updatedAt);
      return { reviews };
    });
  }

  function emitChanged(project: GitLabProjectRecord, f: Facts, state: 'opened' | 'merged', reason: ReviewChangedReason, current: number): void {
    deps.emit(project.id, { type: 'review-changed', projectId: project.id, iid: f.mr.iid, state, approvals: { required: f.policy.requiredApprovals, current }, at: now(), reason });
  }

  async function report(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, f: Facts, kind: ReviewEventKind, approverGitlabIds?: number[]): Promise<void> {
    if (!deps.reportReviewEvent) return;
    try {
      await deps.reportReviewEvent(actor, project, ctx, { iid: f.mr.iid, kind, title: f.mr.title ?? '', authorGitlabId: f.mr.author.id, lineTitle: f.line.title, ...(approverGitlabIds ? { approverGitlabIds } : {}) });
    } catch (err) {
      log(`[gitlab-review] event report failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function approve(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number, expectedLineHead?: string): Promise<ProjectReview> {
    const g = project.metadata.gitlab;
    if (expectedLineHead !== undefined && (typeof expectedLineHead !== 'string' || !SHA_RE.test(expectedLineHead))) throw new ReviewError('BAD_REQUEST', 400, 'expectedLineHead must be a version id');
    return deps.lease.withGitLabToken(actor, { operation: 'approve', projectId: project.id }, async (lease, retry) => {
      const f = await facts(actor, project, ctx, iid, lease.token, retry);
      const p = predicates(actor, f);
      if (f.mr.state !== 'opened') throw new PublishError('GITLAB_MERGE_BLOCKED', 409, 'this work is already the team version', { reason: 'merged' });
      // R2: refused before any GitLab call — the author and the owner of the line alike.
      if (p.author || p.owner) throw new ReviewError('REVIEW_SELF_APPROVAL', 403, 'someone else needs to approve your work');
      if (p.moved || (expectedLineHead !== undefined && expectedLineHead !== f.lineHead)) {
        throw new PublishError('GITLAB_MERGE_BLOCKED', 409, `${f.line.title} moved since you opened this; refresh to review the latest`, { reason: 'moved' });
      }
      if (p.selfCounted) throw new ReviewError('REVIEW_ALREADY_APPROVED', 409, 'you already approved this');
      const me = actor.gitlab!.id;
      // Write phase: no replay under a re-lease (one approve per request). A stale approval of
      // yours is withdrawn first so GitLab records this head's approval with a fresh clock.
      if (p.self) await deps.api.unapprove(lease.token, g.projectId, iid, null);
      // `sha`: GitLab refuses if the line moved after the daemon read it — the record below is exact.
      f.approvals = await deps.api.approve(lease.token, g.projectId, iid, null, { sha: f.lineHead });
      recordProjectReviewApproval(deps.db, project.id, iid, me, f.lineHead, now());
      f.evidence = { ...f.evidence, recorded: listProjectReviewApprovals(deps.db, project.id, iid) };
      const c = assess(f).count;
      forgetOpenReviews(project.id);
      emitChanged(project, f, 'opened', 'approved', c);
      await report(actor, project, ctx, f, 'approved');
      return toDto(actor, project, f, lease.token, null);
    });
  }

  async function unapprove(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number): Promise<ProjectReview> {
    const g = project.metadata.gitlab;
    return deps.lease.withGitLabToken(actor, { operation: 'approve', projectId: project.id }, async (lease, retry) => {
      const f = await facts(actor, project, ctx, iid, lease.token, retry);
      const p = predicates(actor, f);
      if (!p.self) throw new ReviewError('REVIEW_NOT_APPROVED_BY_YOU', 409, 'you have not approved this');
      const after = await deps.api.unapprove(lease.token, g.projectId, iid, null);
      if (after) f.approvals = after;
      else f.approvals = await deps.api.approvals(lease.token, g.projectId, iid, null);
      if (actor.gitlab) deleteProjectReviewApproval(deps.db, project.id, iid, actor.gitlab.id);
      f.evidence = { ...f.evidence, recorded: listProjectReviewApprovals(deps.db, project.id, iid) };
      forgetOpenReviews(project.id);
      emitChanged(project, f, 'opened', 'unapproved', assess(f).count);
      return toDto(actor, project, f, lease.token, null);
    });
  }

  async function requestChanges(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number, note: string): Promise<ProjectReview> {
    const g = project.metadata.gitlab;
    const text = typeof note === 'string' ? note.trim() : '';
    if (!text || text.length > 16_000) throw new ReviewError('BAD_REQUEST', 400, 'note must be 1–16000 characters');
    return deps.lease.withGitLabToken(actor, { operation: 'api', projectId: project.id }, async (lease, retry) => {
      const f = await facts(actor, project, ctx, iid, lease.token, retry);
      const p = predicates(actor, f);
      if (f.mr.state !== 'opened') throw new PublishError('GITLAB_MERGE_BLOCKED', 409, 'this work is already the team version', { reason: 'merged' });
      const created = await deps.api.createNote(lease.token, g.projectId, iid, `${REQUEST_CHANGES_MARKER} ${text}`, null);
      if (created && typeof created.body === 'string') f.notes = [...f.notes, created];
      if (p.self) {
        // Asking for changes withdraws your OK.
        const after = await deps.api.unapprove(lease.token, g.projectId, iid, null);
        f.approvals = after ?? (await deps.api.approvals(lease.token, g.projectId, iid, null));
      }
      if (actor.gitlab) deleteProjectReviewApproval(deps.db, project.id, iid, actor.gitlab.id);
      f.evidence = { ...f.evidence, recorded: listProjectReviewApprovals(deps.db, project.id, iid) };
      forgetOpenReviews(project.id);
      emitChanged(project, f, 'opened', 'changes-requested', assess(f).count);
      await report(actor, project, ctx, f, 'changes_requested');
      return toDto(actor, project, f, lease.token, null);
    });
  }

  async function merge(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, iid: number, expectedLineHead: string): Promise<ProjectReview> {
    if (typeof expectedLineHead !== 'string' || !SHA_RE.test(expectedLineHead)) throw new ReviewError('BAD_REQUEST', 400, 'expectedLineHead is required');
    return deps.lease.withGitLabToken(actor, { operation: 'merge', projectId: project.id }, async (lease, retry) => {
      const f = await facts(actor, project, ctx, iid, lease.token, retry);
      if (f.mr.state !== 'opened') throw new PublishError('GITLAB_MERGE_BLOCKED', 409, 'this work is already the team version', { reason: 'merged' });
      if (expectedLineHead !== f.lineHead) throw new PublishError('GITLAB_MERGE_BLOCKED', 409, `${f.line.title} moved since you opened this; refresh to review the latest`, { reason: 'moved' });
      if (f.conflicts.length > 0) throw new PublishError('GITLAB_MERGE_BLOCKED', 409, 'some pages changed on both sides; they need combining first', { reason: 'conflicts', paths: f.conflicts });
      // R1: the `requesterAllowed` predicate the DTO advertises is enforced here too — a
      // hand-crafted POST never reaches GitLab with a level the daemon already knows is
      // below the hint. An unknown level (lookup failed) is not "below 30": 503, retry later.
      if (f.requesterLevel === null) throw new PublishError('GITLAB_UNAVAILABLE', 503, 'could not check whether you may publish; try again', { retryable: true, reason: 'member-level-unknown' });
      if (f.requesterLevel < MERGE_HINT_ACCESS_LEVEL) throw new PublishError('GITLAB_MERGE_BLOCKED', 409, 'publishing the team version needs a Developer or higher on this team', { reason: 'not-allowed' });
      // R3: the F14d choke point — count ≥ required, sha well-formed and equal, one PUT /merge.
      const merged = await deps.publish.mergeWithPrecondition(lease.token, null, project, iid, f.policy, expectedLineHead);
      // Re-fetch in the same lease so the local team pointer is current; best-effort.
      try { await fetchWithToken(actor, project, lease.token, null); } catch (err) { log(`[gitlab-review] post-merge fetch failed: ${err instanceof Error ? err.message : String(err)}`); }
      // F14h §3.4: the version tag is cut with the merger's token, inside this lease.
      if (deps.onMerged) await deps.onMerged({ actor, project, iid, mergeCommit: merged.merged.merge_commit_sha ?? merged.merged.sha, token: lease.token });
      // D-g: clear the author's open review pointer when the daemon can name the author.
      const authorHubUserId = f.mr.author.id === actor.gitlab?.id ? actor.hubUserId : deps.hubUserIdForGitLabId?.(f.mr.author.id) ?? null;
      if (authorHubUserId) {
        const row = getProjectGitLabSync(deps.db, project.id, authorHubUserId);
        if (row && row.openMrIid === iid) upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: authorHubUserId, openMrIid: null, updatedAt: now() });
      }
      f.mr = merged.merged;
      f.teamHead = merged.merged.merge_commit_sha && SHA_RE.test(merged.merged.merge_commit_sha) ? merged.merged.merge_commit_sha : f.teamHead;
      f.conflicts = [];
      forgetOpenReviews(project.id);
      emitChanged(project, f, 'merged', 'merged', merged.approvals);
      deps.emit(project.id, { type: 'work-changed', projectId: project.id, at: now() });
      await report(actor, project, ctx, f, 'merged', merged.approverGitlabIds);
      return toDto(actor, project, f, lease.token, null);
    });
  }

  const openMemo = new Map<string, { at: number; value: Map<string, WorkReviewState> }>();
  function forgetOpenReviews(projectId: string): void {
    for (const key of [...openMemo.keys()]) if (key.startsWith(`${projectId}\0`)) openMemo.delete(key);
  }

  async function openReviewsByRef(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext): Promise<Map<string, WorkReviewState>> {
    const key = `${project.id}\0${actor.hubUserId}`;
    const hit = openMemo.get(key);
    if (hit && now() - hit.at < WORK_REVIEWS_TTL_MS) return hit.value;
    const out = new Map<string, WorkReviewState>();
    try {
      const refs = new Map<number, string>();
      const changesRequested = new Set<number>();
      const { reviews } = await listWithRefs(actor, project, ctx, refs, changesRequested);
      for (const r of reviews) {
        const short = refs.get(r.iid);
        if (!short) continue;
        // An open request for changes blocks publishing whatever the count says (same order as `mergeBlockedBy`).
        const state: WorkReviewState['state'] = changesRequested.has(r.iid)
          ? 'changes-requested'
          : r.approvals.policy === 'direct_merge' || r.approvals.count >= r.approvals.required ? 'approved' : 'in-review';
        out.set(short, { iid: r.iid, state, approvals: r.approvals.count, required: r.approvals.required, canMerge: state === 'approved', webUrl: r.webUrl, updatedAt: r.updatedAt });
      }
    } catch (err) {
      log(`[gitlab-review] open reviews unavailable for ${project.id}/${actor.hubUserId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    openMemo.set(key, { at: now(), value: out });
    return out;
  }

  async function requesterLevel(actor: RunActor, project: GitLabProjectRecord): Promise<number | null> {
    const g = project.metadata.gitlab;
    if (g.namespaceKind === 'personal') return 40;
    if (!actor.gitlab || typeof g.groupId !== 'number' || g.groupId <= 0) return 0;
    try {
      return await deps.lease.withGitLabToken(actor, { operation: 'api', projectId: project.id }, async (lease, retry) => {
        const member = await deps.api.groupMember(lease.token, g.groupId as number, actor.gitlab!.id, retry);
        return member?.access_level ?? 0;
      });
    } catch (err) {
      log(`[gitlab-review] member level unavailable: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  return { get, list, approve, unapprove, requestChanges, merge, openReviewsByRef, forgetOpenReviews, requesterLevel };
}
