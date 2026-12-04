// B18 — the review page's selection model over the page-centric layout:
// the first changed page opens by default, ↑/↓ step through the openable
// pages (never a removed one), a page changed only through a shared file says
// "via styles / scripts", and each selection maps to the right compare.

import { describe, expect, it } from 'vitest';

import { firstReviewPath, reviewCompareTarget, reviewLayout, stepReviewPage, viaHint } from '../../src/runtime/review/review-changes';
import { BASE, LINE_HEAD, liveReview, review } from './fixtures';

describe('review-changes (B18)', () => {
  it('the live review opens its first page; ↑/↓ walk the three pages and stop at the ends', () => {
    const layout = reviewLayout(liveReview());
    expect(layout.pages.map((p) => p.path)).toEqual(['checkout.html', 'index.html', 'pricing.html']);
    // #9: the Flow save is folded out of the file count.
    expect(layout.files).toMatchObject({ count: 10, affectedPages: 3 });
    expect(layout.snapshots.map((f) => f.path)).toEqual(['od-flow/flow.json']);
    expect(firstReviewPath(layout)).toBe('checkout.html');
    expect(stepReviewPage(layout, 'checkout.html', 1)).toBe('index.html');
    expect(stepReviewPage(layout, 'pricing.html', 1)).toBe('pricing.html');
    expect(stepReviewPage(layout, 'checkout.html', -1)).toBe('checkout.html');
    // From a file row, ↓ lands on the first page.
    expect(stepReviewPage(layout, 'tokens.css', 1)).toBe('checkout.html');
  });

  it('removed pages are skipped; a review without pages opens its first changed file', () => {
    const r = review({ changes: [
      { path: 'a.html', status: 'M', kind: 'page', compare: { from: BASE, to: LINE_HEAD } },
      { path: 'b.html', status: 'D', kind: 'page', compare: { from: BASE, to: null } },
    ] });
    const layout = reviewLayout(r);
    expect(stepReviewPage(layout, 'a.html', 1)).toBe('a.html');
    const cssOnly = reviewLayout(review({ changes: [{ path: 'site.css', status: 'M', kind: 'code', compare: { from: BASE, to: LINE_HEAD } }] }));
    expect(firstReviewPath(cssOnly)).toBe('site.css');
    expect(firstReviewPath(reviewLayout(review({ changes: [] })))).toBeNull();
  });

  it('viaHint names the kind of shared file', () => {
    expect(viaHint(['a.css', 'b.css'])).toBe('styles');
    expect(viaHint(['a.js'])).toBe('scripts');
    expect(viaHint(['a.css', 'a.js', 'font.otf'])).toBe('styles-scripts');
    expect(viaHint(['logo.svg'])).toBe('resources');
    expect(viaHint([])).toBeNull();
  });

  it('compare targets: added page from the merge base, renamed page with its old name, a "via" page merge base → line head', () => {
    const r = review({ changes: [
      { path: 'new.html', status: 'A', kind: 'page', compare: { from: null, to: LINE_HEAD } },
      { path: 'plans.html', status: 'R', kind: 'page', compare: { from: BASE, to: LINE_HEAD }, renamedFrom: 'old.html' },
      { path: 'gone.html', status: 'D', kind: 'page', compare: { from: BASE, to: null } },
      { path: 'site.css', status: 'M', kind: 'code', compare: { from: BASE, to: LINE_HEAD }, affectsPages: ['about.html'] },
    ] });
    expect(reviewCompareTarget(r, 'new.html')).toEqual({ from: BASE, to: LINE_HEAD, path: 'new.html', beforePath: null });
    expect(reviewCompareTarget(r, 'plans.html')).toEqual({ from: BASE, to: LINE_HEAD, path: 'plans.html', beforePath: 'old.html' });
    expect(reviewCompareTarget(r, 'about.html')).toEqual({ from: BASE, to: LINE_HEAD, path: 'about.html', beforePath: null });
    expect(reviewCompareTarget(r, 'site.css')).toEqual({ from: BASE, to: LINE_HEAD, path: 'site.css', beforePath: null });
    expect(reviewCompareTarget(r, 'gone.html')).toBeNull();
    expect(reviewCompareTarget(r, 'unknown.html')).toBeNull();
    expect(reviewCompareTarget(r, null)).toBeNull();
  });
});
