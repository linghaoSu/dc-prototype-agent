// F14f §6 — pure state of the review page. `reviewView` maps the fetched DTO
// plus the transient phase (loading / busy / refused / error) onto one of the
// nine modes, the actions that may render (R1: a button appears only when the
// matching `can*` is true — the server re-derives everything anyway) and the
// sentence key. The component only draws. Vocabulary is the product's
// (review / approve / ask for changes / publish now / team version / Mei's
// work); no ref ever enters a label.

import type { ProjectReview, ProjectVersionId } from '@open-design/contracts';

export type ReviewActionName = 'approve' | 'unapprove' | 'request-changes' | 'merge' | 'update';

export type ReviewPhase =
  | { kind: 'loading' }
  | { kind: 'loaded'; review: ProjectReview; busy: ReviewActionName | null; refused: { code: string; message: string } | null }
  | { kind: 'error'; code: string; message: string };

export type ReviewMode =
  | 'loading'
  | 'needs-review'
  | 'you-approved'
  | 'ready-to-publish'
  | 'author-view'
  | 'conflicts'
  | 'changes-requested'
  | 'moved'
  | 'merged'
  | 'refused'
  | 'not-found'
  | 'error';

export type ReviewSentenceKey =
  | 'review.busy'
  | 'review.approveHint'
  | 'review.waitingMore'
  | 'review.publishNowHint'
  | 'review.someoneElse'
  | 'review.authorReady'
  | 'review.conflictsHint'
  | 'review.conflictsAuthor'
  | 'review.changesRequestedBy'
  | 'review.moved'
  | 'review.published'
  | 'review.refused'
  | 'review.busyLine'
  | 'review.notFound'
  | 'review.error';

export interface ReviewActions {
  approve: boolean;
  unapprove: boolean;
  requestChanges: boolean;
  merge: boolean;
  refresh: boolean;
  updateFromYourWork: boolean;
  openTeamVersion: boolean;
  /** F14g: author-only "Resolve clashes" when the server says `mergeBlockedBy:'conflicts'`. */
  resolve: boolean;
}

export interface ReviewViewState {
  mode: ReviewMode;
  sentenceKey: ReviewSentenceKey;
  sentenceVars: Record<string, string | number>;
  actions: ReviewActions;
  approvals: { current: number; required: number } | null;
  /** Head the reviewer looked at; sent as `expectedLineHead` on merge. */
  expectedLineHead: ProjectVersionId | null;
  /** GitLab's own message, verbatim, for `refused` / `error`. */
  gitlabMessage: string | null;
  busy: ReviewActionName | null;
}

const NONE: ReviewActions = { approve: false, unapprove: false, requestChanges: false, merge: false, refresh: false, updateFromYourWork: false, openTeamVersion: false, resolve: false };

export function reviewView(phase: ReviewPhase): ReviewViewState {
  const base: ReviewViewState = { mode: 'loading', sentenceKey: 'review.busy', sentenceVars: {}, actions: { ...NONE }, approvals: null, expectedLineHead: null, gitlabMessage: null, busy: null };
  if (phase.kind === 'loading') return base;
  if (phase.kind === 'error') {
    if (phase.code === 'REVIEW_NOT_FOUND' || phase.code === 'REVIEW_TARGET_MISMATCH' || phase.code === 'PROJECT_NOT_GITLAB') return { ...base, mode: 'not-found', sentenceKey: 'review.notFound' };
    return { ...base, mode: 'error', sentenceKey: 'review.error', gitlabMessage: phase.message };
  }
  const r = phase.review;
  const a = r.approvals;
  const name = r.author.displayName;
  const state: ReviewViewState = {
    ...base,
    approvals: { current: a.count, required: a.required },
    expectedLineHead: r.lineHead,
    busy: phase.busy,
    // R1: only the `can*` the server sent; `request-changes` is open to anyone on an opened review (a self-note is harmless).
    actions: { ...NONE, approve: r.canApprove, unapprove: r.canUnapprove, requestChanges: r.state === 'opened', merge: r.canMerge, updateFromYourWork: r.state === 'opened' && a.author },
  };
  let view: ReviewViewState;
  if (r.state !== 'opened') {
    view = { ...state, mode: 'merged', sentenceKey: 'review.published', sentenceVars: { name }, actions: { ...NONE, openTeamVersion: r.state === 'merged' } };
  } else if (r.mergeBlockedBy === 'moved') {
    view = { ...state, mode: 'moved', sentenceKey: 'review.moved', sentenceVars: { name }, actions: { ...NONE, refresh: true } };
  } else if (r.conflicts.blocked) {
    // F14g: the author resolves (server-said `mergeBlockedBy`, never re-derived); a reviewer only reads the sentence.
    view = a.author
      ? { ...state, mode: 'conflicts', sentenceKey: 'review.conflictsAuthor', sentenceVars: {}, actions: { ...state.actions, merge: false, updateFromYourWork: false, resolve: true } }
      : { ...state, mode: 'conflicts', sentenceKey: 'review.conflictsHint', sentenceVars: { name }, actions: { ...state.actions, merge: false } };
  } else if (r.requestedChanges.length > 0) {
    view = { ...state, mode: 'changes-requested', sentenceKey: 'review.changesRequestedBy', sentenceVars: { name: r.requestedChanges[r.requestedChanges.length - 1]!.by.displayName } };
  } else if (a.author) {
    // Approvals met: the author is waiting on nobody — say so instead of "someone else needs to approve".
    view = { ...state, mode: 'author-view', sentenceKey: a.count >= a.required ? 'review.authorReady' : 'review.someoneElse' };
  } else if (r.canMerge) {
    view = { ...state, mode: 'ready-to-publish', sentenceKey: 'review.publishNowHint' };
  } else if (a.self) {
    view = { ...state, mode: 'you-approved', sentenceKey: 'review.waitingMore', sentenceVars: { n: Math.max(0, a.required - a.count) } };
  } else {
    view = { ...state, mode: 'needs-review', sentenceKey: 'review.approveHint', sentenceVars: { required: a.required } };
  }
  if (phase.refused) {
    // GITLAB_FORBIDDEN → the GitLab sentence; WORK_LINE_BUSY → the daemon's own plain sentence (no "GitLab did not allow").
    view = phase.refused.code === 'WORK_LINE_BUSY'
      ? { ...view, mode: 'refused', sentenceKey: 'review.busyLine', sentenceVars: {}, gitlabMessage: null }
      : { ...view, mode: 'refused', sentenceKey: 'review.refused', sentenceVars: {}, gitlabMessage: phase.refused.message };
  }
  if (phase.busy) view = { ...view, actions: { ...NONE } };
  return view;
}

/** Group the change list for the body: Added / Changed (incl. renamed) / Removed. */
export function groupReviewChanges(review: ProjectReview): { added: ProjectReview['changes']; changed: ProjectReview['changes']; removed: ProjectReview['changes'] } {
  return {
    added: review.changes.filter((c) => c.status === 'A'),
    changed: review.changes.filter((c) => c.status === 'M' || c.status === 'R'),
    removed: review.changes.filter((c) => c.status === 'D'),
  };
}

/** The first page worth opening in the compare view: a changed page, else an added page. */
export function defaultComparePath(review: ProjectReview): string | null {
  const page = (s: ProjectReview['changes'][number]['status']) => review.changes.find((c) => c.kind === 'page' && c.status === s)?.path ?? null;
  return page('M') ?? page('R') ?? page('A') ?? null;
}
