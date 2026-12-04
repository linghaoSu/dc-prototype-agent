// Review inbox rows name the review: the body carries the review title and the
// line; a `merged` row sent to an approver reads as work they reviewed, not as
// "your work"; older rows without the new fields render as before.

import { describe, expect, it } from 'vitest';

import { en } from '../../src/i18n/locales/en';
import { parseReviewNotificationPayload, reviewNotificationSentence } from '../../src/runtime/review/review-notification';

const t = ((key: string, vars?: Record<string, string>) => {
  let out = (en as unknown as Record<string, string>)[key] ?? key;
  for (const [k, v] of Object.entries(vars ?? {})) out = out.replaceAll(`{${k}}`, v);
  return out;
}) as never;

const base = { projectId: 'p1', projectName: 'Checkout redesign', lineTitle: "Bob's work", actorName: 'Alice', iid: 12 };

describe('review notification rows', () => {
  it('body = review title · line; CTA opens the review', () => {
    const s = reviewNotificationSentence({ ...base, kind: 'opened', reviewTitle: 'Pricing & new hero' }, t);
    expect(s).toEqual({ title: 'Alice sent work for review in Checkout redesign', body: '“Pricing & new hero” · Bob\'s work', ctaLabel: 'View review' });
  });

  it('merged to an approver reads as work they reviewed; to the author as their work', () => {
    expect(reviewNotificationSentence({ ...base, kind: 'merged', audience: 'approver', reviewTitle: 'Hero' }, t)!.title).toBe('Alice published work you reviewed as the team version of Checkout redesign');
    expect(reviewNotificationSentence({ ...base, kind: 'merged', audience: 'author', reviewTitle: 'Hero' }, t)!.title).toBe('Alice published your work as the team version of Checkout redesign');
    expect(parseReviewNotificationPayload({ ...base, kind: 'merged', audience: 'nope' })!.audience).toBe('author');
  });

  it('a row without a review title keeps the old shape (no body)', () => {
    expect(reviewNotificationSentence({ ...base, kind: 'approved' }, t)!.body).toBeNull();
  });
});
