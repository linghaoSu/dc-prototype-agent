// B18 — the review's page-centric layout: pages first (each once, with the
// changed files it loads), every non-page file in one group split into
// "styles & scripts" and "resources", each naming the pages it affects. The
// 14-file fixture is the 2026-10-28 live acceptance review that listed nine
// "Changed (via …)" groups repeating the same three pages.

import { describe, expect, it } from 'vitest';

import { reviewChangeLayout, type ProjectVersionId, type ReviewChange } from '../src/index.js';

const BASE = 'b'.repeat(40) as ProjectVersionId;
const HEAD = 'c'.repeat(40) as ProjectVersionId;
const PAGES = ['checkout.html', 'index.html', 'pricing.html'];

const added = (path: string, kind: ReviewChange['kind'], affectsPages?: string[]): ReviewChange => ({
  path, status: 'A', kind, compare: { from: null, to: HEAD }, ...(affectsPages ? { affectsPages } : {}),
});

/** The live review: a 3-page prototype added with its shared styles, scripts, fonts, logos and flow. */
const LIVE_CHANGES: ReviewChange[] = [
  added('assets/fonts/inter.otf', 'asset', PAGES),
  added('assets/fonts/inter.svg', 'asset'),
  added('assets/logo/logo.svg', 'asset', PAGES),
  added('checkout.html', 'page'),
  added('cloud-host.css', 'code', PAGES),
  added('cloud-host.js', 'code', PAGES),
  added('icons.css', 'code', PAGES),
  added('index.html', 'page'),
  added('interactions.css', 'code', PAGES),
  added('interactions.js', 'code', PAGES),
  added('od-flow/flow.json', 'code'),
  added('preview/app-shell.css', 'code', PAGES),
  added('pricing.html', 'page'),
  added('tokens.css', 'code', PAGES),
];

describe('reviewChangeLayout (B18)', () => {
  it('the 14-file live review is 3 pages + one collapsed files group affecting 3 pages + one canvas snapshot row', () => {
    const layout = reviewChangeLayout(LIVE_CHANGES);
    expect(layout.pages.map((p) => [p.path, p.status])).toEqual([
      ['checkout.html', 'A'], ['index.html', 'A'], ['pricing.html', 'A'],
    ]);
    // Each page names the changed files it loads; no page is repeated per file.
    expect(layout.pages[0]!.via).toEqual([
      'assets/fonts/inter.otf', 'assets/logo/logo.svg', 'cloud-host.css', 'cloud-host.js', 'icons.css',
      'interactions.css', 'interactions.js', 'preview/app-shell.css', 'tokens.css',
    ]);
    // The Flow snapshot is folded out of the file count into its own group.
    expect(layout.files.count).toBe(10);
    expect(layout.snapshots).toEqual([{ path: 'od-flow/flow.json', status: 'A', affectsPages: [] }]);
    expect(layout.files.affectedPages).toBe(3);
    expect(layout.files.stylesAndScripts.map((f) => f.path)).toEqual([
      'cloud-host.css', 'cloud-host.js', 'icons.css', 'interactions.css', 'interactions.js', 'preview/app-shell.css', 'tokens.css',
    ]);
    expect(layout.files.resources.map((f) => f.path)).toEqual([
      'assets/fonts/inter.otf', 'assets/fonts/inter.svg', 'assets/logo/logo.svg',
    ]);
    expect(layout.files.stylesAndScripts[0]).toEqual({ path: 'cloud-host.css', status: 'A', affectsPages: PAGES });
    expect(layout.files.resources[1]).toEqual({ path: 'assets/fonts/inter.svg', status: 'A', affectsPages: [] });
  });

  it('a page changed only through a stylesheet is listed once as "via"; changed pages come first, removed pages last', () => {
    const layout = reviewChangeLayout([
      { path: 'about.html', status: 'D', kind: 'page', compare: { from: BASE, to: null } },
      { path: 'home.html', status: 'A', kind: 'page', compare: { from: null, to: HEAD } },
      { path: 'index.html', status: 'M', kind: 'page', compare: { from: BASE, to: HEAD } },
      { path: 'plans.html', status: 'R', kind: 'page', compare: { from: BASE, to: HEAD }, renamedFrom: 'old-plans.html' },
      { path: 'site.css', status: 'M', kind: 'code', compare: { from: BASE, to: HEAD }, affectsPages: ['contact.html', 'index.html'] },
      { path: 'site.js', status: 'M', kind: 'code', compare: { from: BASE, to: HEAD }, affectsPages: ['contact.html'] },
    ]);
    expect(layout.pages).toEqual([
      { path: 'index.html', status: 'M', via: ['site.css'] },
      { path: 'plans.html', status: 'R', renamedFrom: 'old-plans.html', via: [] },
      { path: 'home.html', status: 'A', via: [] },
      { path: 'contact.html', status: 'via', via: ['site.css', 'site.js'] },
      { path: 'about.html', status: 'D', via: [] },
    ]);
    expect(layout.files).toMatchObject({ count: 2, affectedPages: 2 });
  });

  it('no changes → no pages, an empty files group', () => {
    expect(reviewChangeLayout([])).toEqual({ pages: [], files: { count: 0, affectedPages: 0, stylesAndScripts: [], resources: [] }, snapshots: [] });
  });
});
