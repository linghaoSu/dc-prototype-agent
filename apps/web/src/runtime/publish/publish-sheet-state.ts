// F14d §8.3 — pure state of the Publish sheet: the mode, CTA label key, and
// policy sentence key are a function of `PublishPreflight` (plus the transient
// request/error phases). The component only draws what this decides. The
// vocabulary is the product's (version / your work / team version / publish /
// send for review / in review) — never sha, commit, branch, MR, push, repo.

import type { PublishPreflight, PublishResult, WorkReviewState } from '@open-design/contracts';

export type PublishSheetPhase =
  | { kind: 'preflight'; retry?: boolean }
  | { kind: 'ready'; preflight: PublishPreflight }
  | { kind: 'publishing'; preflight: PublishPreflight }
  | { kind: 'done'; result: PublishResult }
  | { kind: 'error'; code: string; message: string; details?: Record<string, unknown> | null; preflight: PublishPreflight | null };

export type PublishSheetMode =
  | 'checking'          // 1
  | 'clean-direct'      // 2
  | 'clean-approval'    // 3
  | 'in-review'         // 4
  | 'approved'          // 4b
  | 'clashes'           // 6
  | 'requirement-collision' // a requirement id created on both sides (REQ_ID_COLLISION)
  | 'nothing'           // 7
  | 'merged'            // 8
  | 'sent-for-review'   // 9
  | 'gitlab-refused'    // 10
  | 'moved'             // 11
  | 'error';

export interface PublishSheetView {
  mode: PublishSheetMode;
  /** i18n key of the primary button; null → no primary action (Close only). */
  ctaKey: 'publish.cta.publish' | 'publish.cta.sendForReview' | 'resolve.cta.open' | 'teamWork.retry' | 'publish.cta.renumberRequirements' | null;
  ctaDisabled: boolean;
  /** i18n key of the policy / status sentence. */
  sentenceKey:
    | 'publish.sentence.checking'
    | 'publish.sentence.direct'
    | 'publish.sentence.approval'
    | 'publish.sentence.inReview'
    | 'publish.sentence.approved'
    | 'publish.sentence.combineFirst'
    | 'publish.sentence.clashes'
    | 'publish.sentence.requirementCollision'
    | 'publish.sentence.nothing'
    | 'publish.sentence.merged'
    | 'publish.sentence.sentForReview'
    | 'publish.sentence.refused'
    | 'publish.sentence.moved'
    | 'publish.sentence.error';
  /** Show the title/note form. */
  showForm: boolean;
  /** `behindTeam > 0` and clean → state 5's extra sentence. */
  showCombineNote: boolean;
  /** Auto re-preflight once (state 11). */
  autoRepreflight: boolean;
  /** GitLab's own message, verbatim, for state 10. */
  gitlabMessage: string | null;
  clashes: string[];
  /** Requirement ids created on both sides (mode `requirement-collision`): the CTA moves the requester's to new ids. */
  requirementCollisions: string[];
  /** Whitelisted server wait for a retryable lease denial, never a timer. */
  retryAfterSec: number | null;
}

export function publishSheetView(phase: PublishSheetPhase): PublishSheetView {
  const base: PublishSheetView = { mode: 'checking', ctaKey: null, ctaDisabled: true, sentenceKey: 'publish.sentence.checking', showForm: false, showCombineNote: false, autoRepreflight: false, gitlabMessage: null, clashes: [], requirementCollisions: [], retryAfterSec: null };
  switch (phase.kind) {
    case 'preflight':
      return phase.retry ? { ...base, ctaKey: 'teamWork.retry' } : base;
    case 'ready':
    case 'publishing': {
      const p = phase.preflight;
      const busy = phase.kind === 'publishing';
      // F14g: the clash sentence carries a real CTA — Resolve clashes (`onResolve`).
      if (p.clashes.length > 0) return { ...base, mode: 'clashes', ctaKey: 'resolve.cta.open', ctaDisabled: false, sentenceKey: 'publish.sentence.clashes', clashes: p.clashes };
      if (p.aheadOfTeam === 0) return { ...base, mode: 'nothing', sentenceKey: 'publish.sentence.nothing' };
      const combine = p.behindTeam > 0;
      // One re-submit home: with a review open the sheet reports its status and links to the
      // review page, where "Update from your work" and "Publish now" live.
      if (p.review) {
        if (p.review.canMerge) return { ...base, mode: 'approved', sentenceKey: 'publish.sentence.approved', showCombineNote: combine };
        return { ...base, mode: 'in-review', sentenceKey: 'publish.sentence.inReview', showCombineNote: combine };
      }
      if (p.policy.mergePolicy === 'requires_approval') return { ...base, mode: 'clean-approval', ctaKey: 'publish.cta.sendForReview', ctaDisabled: busy, sentenceKey: 'publish.sentence.approval', showForm: true, showCombineNote: combine };
      return { ...base, mode: 'clean-direct', ctaKey: 'publish.cta.publish', ctaDisabled: busy, sentenceKey: 'publish.sentence.direct', showForm: true, showCombineNote: combine };
    }
    case 'done':
      if (phase.result.kind === 'merged') return { ...base, mode: 'merged', sentenceKey: 'publish.sentence.merged', ctaDisabled: true };
      if (phase.result.kind === 'nothing_to_publish') return { ...base, mode: 'nothing', sentenceKey: 'publish.sentence.nothing' };
      // Followed live (`withLiveReview`): the review just sent may collect its approvals while the sheet is open.
      if (phase.result.approvals.required > 0 && phase.result.approvals.current >= phase.result.approvals.required) return { ...base, mode: 'approved', sentenceKey: 'publish.sentence.approved' };
      return { ...base, mode: 'sent-for-review', sentenceKey: 'publish.sentence.sentForReview' };
    case 'error': {
      const details = phase.details ?? {};
      if (phase.code === 'GITLAB_LEASE_RATE_LIMITED' && details.retryable === true) {
        const seconds = details.retryAfterSec;
        const retryAfterSec = typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 60 ? seconds : null;
        return { ...base, mode: 'error', ctaKey: 'teamWork.retry', ctaDisabled: false, sentenceKey: 'publish.sentence.error', retryAfterSec };
      }
      if (phase.code === 'REQ_ID_COLLISION') {
        const ids = Array.isArray(details.requirements) ? (details.requirements as unknown[]).filter((x): x is string => typeof x === 'string') : [];
        return { ...base, mode: 'requirement-collision', ctaKey: ids.length > 0 ? 'publish.cta.renumberRequirements' : null, ctaDisabled: false, sentenceKey: 'publish.sentence.requirementCollision', requirementCollisions: ids };
      }
      if (phase.code === 'PUBLISH_HAS_CLASHES') return { ...base, mode: 'clashes', ctaKey: 'resolve.cta.open', ctaDisabled: false, sentenceKey: 'publish.sentence.clashes', clashes: Array.isArray(details.clashes) ? (details.clashes as string[]) : [] };
      if (phase.code === 'HISTORY_REF_MOVED') return { ...base, mode: 'moved', sentenceKey: 'publish.sentence.moved', autoRepreflight: true };
      if (phase.code === 'GITLAB_FORBIDDEN' || phase.code === 'GITLAB_MERGE_BLOCKED' || phase.code === 'PUBLISH_APPROVALS_REQUIRED') {
        return { ...base, mode: 'gitlab-refused', sentenceKey: 'publish.sentence.refused', gitlabMessage: typeof details.gitlabMessage === 'string' ? details.gitlabMessage : phase.message };
      }
      return { ...base, mode: 'error', sentenceKey: 'publish.sentence.error', gitlabMessage: phase.message };
    }
    default:
      return base;
  }
}

/**
 * The open sheet follows the review live: the own line's review from the shared
 * `/work` store (re-read on `review-changed`) replaces the preflight's snapshot
 * of the same review — and, after "Send for review", the publish result's
 * snapshot — so a teammate's approval shows without reopening.
 */
export function withLiveReview(phase: PublishSheetPhase, live: WorkReviewState | null): PublishSheetPhase {
  if (!live) return phase;
  if (phase.kind === 'done') {
    const result = phase.result;
    if ((result.kind !== 'in_review' && result.kind !== 'review_updated') || result.iid !== live.iid) return phase;
    // A request for changes is not "approved" whatever the count says (same order as the review page).
    const current = live.state === 'changes-requested' ? Math.min(live.approvals, Math.max(0, live.required - 1)) : live.approvals;
    return { ...phase, result: { ...result, approvals: { current, required: live.required } } };
  }
  if (phase.kind !== 'ready' && phase.kind !== 'publishing') return phase;
  const review = phase.preflight.review;
  if (!review || review.iid !== live.iid) return phase;
  const canMerge = live.state === 'approved' || (live.canMerge && live.state !== 'changes-requested');
  return { ...phase, preflight: { ...phase.preflight, review: { ...review, approvals: live.approvals, required: live.required, canMerge, updatedAt: Math.max(review.updatedAt, live.updatedAt) } } };
}

/** Count of approvals for the review strip: "0 of 1 approvals". */
export function approvalsLabel(current: number, required: number): { current: number; required: number } {
  return { current: Math.max(0, current), required: Math.max(0, required) };
}
