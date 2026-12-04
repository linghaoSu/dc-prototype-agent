// B18 — the review page's selection model over the page-centric layout
// (`reviewChangeLayout` in contracts, the same grouping `od project review
// show` prints). The list is the compare view's selector: the first changed
// page opens without a click, ↑/↓ step through the pages that can be opened
// (a removed page has no "after" to show), and each selection maps onto one
// `VersionCompareView` (from / to / path / old name). The component only draws.

import { reviewChangeLayout, reviewViaHint, type ProjectReview, type ProjectVersionId, type ReviewChangeLayout } from '@open-design/contracts';

export type { ReviewViaHint } from '@open-design/contracts';

export function reviewLayout(review: ProjectReview): ReviewChangeLayout {
  return reviewChangeLayout(review.changes);
}

/** The pages ↑/↓ walk, in list order. */
export function openablePages(layout: ReviewChangeLayout): string[] {
  return layout.pages.filter((p) => p.status !== 'D').map((p) => p.path);
}

/** What opens first: the first page, else (a styles-only review) the first changed file. */
export function firstReviewPath(layout: ReviewChangeLayout): string | null {
  const page = openablePages(layout)[0];
  if (page) return page;
  return [...layout.files.stylesAndScripts, ...layout.files.resources].find((f) => f.status !== 'D')?.path ?? null;
}

/** ↑/↓: the neighbouring page, clamped at the ends; from a file row (or nothing) the first page. */
export function stepReviewPage(layout: ReviewChangeLayout, current: string | null, delta: 1 | -1): string | null {
  const pages = openablePages(layout);
  if (pages.length === 0) return current;
  const at = current ? pages.indexOf(current) : -1;
  if (at < 0) return pages[0]!;
  return pages[Math.min(pages.length - 1, Math.max(0, at + delta))]!;
}

/** The small hint on a page that changed only because a shared file it loads changed. */
export const viaHint = reviewViaHint;

export interface ReviewCompareTarget {
  from: ProjectVersionId;
  to: ProjectVersionId;
  path: string;
  /** A renamed page's name on the before side. */
  beforePath: string | null;
}

/**
 * The compare for a selection: a changed file uses its own handles (an added
 * one starts from the merge base, where it does not exist yet); a page that
 * changed only through a shared file compares merge base → line head; a
 * removed file has nothing to show.
 */
export function reviewCompareTarget(review: ProjectReview, path: string | null): ReviewCompareTarget | null {
  if (!path) return null;
  const change = review.changes.find((c) => c.path === path);
  if (change) {
    if (change.status === 'D' || !change.compare.to) return null;
    return { from: change.compare.from ?? review.mergeBase, to: change.compare.to, path, beforePath: change.status === 'R' ? change.renamedFrom ?? null : null };
  }
  if (review.changes.some((c) => c.affectsPages?.includes(path))) return { from: review.mergeBase, to: review.lineHead, path, beforePath: null };
  return null;
}
