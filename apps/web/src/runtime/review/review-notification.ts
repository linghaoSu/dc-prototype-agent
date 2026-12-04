// F14f §5.2 (D-e) — the hub stores a locale-neutral `payload` for
// `typeName:'review'` inbox rows; the web renders the sentence from
// `review.notify.*` (approvers of a merged review get `mergedReviewer`) and
// names the review in the body. Returns null when the payload is missing or
// malformed so the row falls back to the hub's plain `title`/`body`.

import type { ReviewEventKind, ReviewNotificationPayload } from '@open-design/contracts';

const KINDS: ReadonlySet<ReviewEventKind> = new Set(['opened', 'updated', 'approved', 'changes_requested', 'merged']);

type NotifyKey = 'review.notify.opened' | 'review.notify.updated' | 'review.notify.approved' | 'review.notify.changesRequested' | 'review.notify.merged' | 'review.notify.mergedReviewer';
const KEY: Record<ReviewEventKind, NotifyKey> = {
  opened: 'review.notify.opened',
  updated: 'review.notify.updated',
  approved: 'review.notify.approved',
  changes_requested: 'review.notify.changesRequested',
  merged: 'review.notify.merged',
};

export interface ReviewNotificationI18n {
  (key: NotifyKey, vars: { name: string; project: string }): string;
  (key: 'review.viewReview' | 'review.openTeamVersion'): string;
}

export function parseReviewNotificationPayload(raw: Record<string, unknown> | null): ReviewNotificationPayload | null {
  if (!raw) return null;
  const kind = typeof raw.kind === 'string' && KINDS.has(raw.kind as ReviewEventKind) ? (raw.kind as ReviewEventKind) : null;
  const iid = Number(raw.iid);
  if (!kind || typeof raw.projectId !== 'string' || !Number.isSafeInteger(iid)) return null;
  return {
    kind,
    projectId: raw.projectId,
    iid,
    projectName: typeof raw.projectName === 'string' ? raw.projectName : '',
    lineTitle: typeof raw.lineTitle === 'string' ? raw.lineTitle : '',
    ...(typeof raw.reviewTitle === 'string' && raw.reviewTitle.trim() ? { reviewTitle: raw.reviewTitle } : {}),
    ...(kind === 'merged' ? { audience: raw.audience === 'approver' ? 'approver' as const : 'author' as const } : {}),
    actorName: typeof raw.actorName === 'string' ? raw.actorName : '',
  };
}

/** Title from `review.notify.*`; body names the review: `“<review title>” · <line>` (none on rows that predate it). */
export function reviewNotificationSentence(raw: Record<string, unknown> | null, t: ReviewNotificationI18n): { title: string; body: string | null; ctaLabel: string } | null {
  const payload = parseReviewNotificationPayload(raw);
  if (!payload) return null;
  const key = payload.kind === 'merged' && payload.audience === 'approver' ? 'review.notify.mergedReviewer' : KEY[payload.kind];
  return {
    title: t(key, { name: payload.actorName, project: payload.projectName }),
    body: payload.reviewTitle ? [`“${payload.reviewTitle}”`, payload.lineTitle].filter(Boolean).join(' · ') : null,
    ctaLabel: payload.kind === 'merged' ? t('review.openTeamVersion') : t('review.viewReview'),
  };
}
