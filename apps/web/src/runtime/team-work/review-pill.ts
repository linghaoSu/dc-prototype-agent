// Review status pill — pure state for the work bar. The requester's own line
// with an open review reads as "in review N/M", "approved, ready to publish" or
// "changes requested"; once that review was published (the review disappears
// from `/work` and the line has reached the team version) it reads "team
// version updated" until the line has work of its own again. `/work` is
// re-read on the project SSE `review-changed`, so the pill follows teammates'
// approvals live without a poll of its own. Clicking opens the review page.

import { lineReviewStatus, type ProjectWorkResponse, type WorkLine } from '@open-design/contracts';

import { currentOwnLine } from './work-switcher';

export type ReviewPillState =
  | { kind: 'in-review'; iid: number; approvals: number; required: number }
  | { kind: 'approved'; iid: number }
  | { kind: 'changes-requested'; iid: number }
  | { kind: 'published'; iid: number };

/** What the bar remembers between `/work` reads: the own review last seen open, and the one seen published. */
export interface OwnReviewMemory {
  open: { iid: number; ref: string } | null;
  published: { iid: number; ref: string } | null;
}

export const EMPTY_REVIEW_MEMORY: OwnReviewMemory = { open: null, published: null };

/** Fold one `/work` read into the memory (the own line only). */
export function rememberOwnReview(memory: OwnReviewMemory, work: ProjectWorkResponse | null): OwnReviewMemory {
  const own = currentOwnLine(work);
  if (!own) return memory;
  const review = own.publish;
  if (review && review.state !== 'published') return { open: { iid: review.iid, ref: own.ref }, published: null };
  const settled = Boolean(own.mergedInto) && own.aheadOfTeam === 0;
  if (memory.open && memory.open.ref === own.ref && settled) return { open: null, published: memory.open };
  if (memory.published && memory.published.ref === own.ref && settled) return { open: null, published: memory.published };
  return EMPTY_REVIEW_MEMORY;
}

/** The pill for the own line; null while another line is pinned or there is nothing to say. */
export function reviewPillState(work: ProjectWorkResponse | null, viewingLine: WorkLine | null, memory: OwnReviewMemory): ReviewPillState | null {
  if (!work) return null;
  if (viewingLine && viewingLine.kind !== 'mine') return null;
  const own = viewingLine ?? currentOwnLine(work);
  if (!own) return null;
  const { status, review } = lineReviewStatus(own);
  if (review) {
    if (status === 'approved' || status === 'changes-requested' || status === 'published') return { kind: status, iid: review.iid };
    return { kind: 'in-review', iid: review.iid, approvals: review.approvals, required: review.required };
  }
  if (memory.published && memory.published.ref === own.ref && own.mergedInto && own.aheadOfTeam === 0) return { kind: 'published', iid: memory.published.iid };
  return null;
}

/** Review page of a line in the switcher menu: an open review on an own or teammate line. */
export function lineReviewIid(line: WorkLine): number | null {
  if (line.kind === 'team' || line.mergedInto || !line.publish || line.publish.state === 'published') return null;
  return line.publish.iid;
}
