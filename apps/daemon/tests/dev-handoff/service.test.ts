// H6 review item 1 — the bundle prepares the design system once and reads each
// page once, whatever the page count; the per-page design-system check runs on
// the HTML already in hand. Fake deps count every call.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { createDevHandoffService, type DevHandoffContext, type DevHandoffServiceDeps } from '../../src/services/dev-handoff/index.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-components/', import.meta.url));
const CTX: DevHandoffContext = { projectId: 'p1', metadata: null, actor: null, workspace: null };

const PAGE = (n: number) => `<!doctype html><html><head><title>Page ${n}</title></head><body>
<button data-od-component="core/button" data-od-id="b${n}" style="color:#ff00aa">go</button>
<dao-select data-od-component="core/select"></dao-select>
</body></html>`;

function fakeDeps(pageCount: number, extra: Partial<DevHandoffServiceDeps> = {}) {
  const calls = { listFiles: 0, readTextFile: 0, loadDesignSystem: 0, readSpec: 0, flowStatus: 0 };
  const pages = Array.from({ length: pageCount }, (_, i) => `pages/p${i}.html`);
  const deps: DevHandoffServiceDeps = {
    getProject: () => ({ id: 'p1', name: 'Counted', designSystemId: 'user:dce6' }),
    listFiles: async () => { calls.listFiles += 1; return [...pages.map((name) => ({ name, size: 300 })), { name: 'styles.css', size: 10 }]; },
    readTextFile: async (_ctx, name) => { calls.readTextFile += 1; const i = pages.indexOf(name); return i >= 0 ? PAGE(i) : null; },
    loadDesignSystem: async () => {
      calls.loadDesignSystem += 1;
      return {
        id: 'user:dce6', title: 'dce6',
        sources: {
          tokensCss: ':root { --accent: #226BDB; --fg: #333333; }',
          componentsManifestJson: readFileSync(`${FIXTURE_DIR}dce6.components.manifest.json`, 'utf8'),
          componentsHtml: readFileSync(`${FIXTURE_DIR}dce6.components.html`, 'utf8'),
        },
      };
    },
    readSpec: async () => { calls.readSpec += 1; return null; },
    flowStatus: async () => { calls.flowStatus += 1; return null; },
    previewUrlFor: (id, page) => `/api/design-systems/${encodeURIComponent(id)}/static/${page}`,
    ...extra,
  };
  return { deps, calls, pages };
}

describe('dev handoff service — one design system load for N pages', () => {
  it('loads the design system once and reads each page once while checking every page', async () => {
    const { deps, calls } = fakeDeps(25);
    const bundle = await createDevHandoffService(deps).bundle(CTX);
    expect(calls).toEqual({ listFiles: 1, readTextFile: 25, loadDesignSystem: 1, readSpec: 1, flowStatus: 1 });
    expect(bundle.pages).toHaveLength(25);
    expect(bundle.conformance).toMatchObject({ checked: 25 });
    // The raw #ff00aa is a conformance issue on every page, so the check really ran.
    expect(bundle.pages.every((page) => page.conformance && page.conformance.issueCount > 0)).toBe(true);
    expect(bundle.components.map((component) => component.ref)).toEqual(['core/button', 'core/select']);
    expect(bundle.components[0]!.count).toBe(25);
    // #88: no Flow captures, so every page is named as having no screenshot.
    expect(bundle.skipped).toEqual(bundle.pages.map((page) => ({ file: page.file, reason: 'no-screenshot' })));
  });

  it('the component map does not prepare conformance at all and still reads once per page', async () => {
    const { deps, calls } = fakeDeps(6);
    const map = await createDevHandoffService(deps).componentMap(CTX);
    expect(calls).toMatchObject({ listFiles: 1, readTextFile: 6, loadDesignSystem: 1, readSpec: 0, flowStatus: 0 });
    expect(map.total).toBe(12);
  });

  it('names what it could not cover instead of dropping it silently', async () => {
    const { deps, pages } = fakeDeps(3, {
      listFiles: async () => [
        ...['pages/p0.html', 'pages/p1.html', 'pages/p2.html'].map((name) => ({ name, size: 300 })),
        { name: 'pages/huge.html', size: 5 * 1024 * 1024 },
        { name: 'pages/gone.html', size: 100 },
      ],
      readTextFile: async (_ctx, name) => {
        const i = pages.indexOf(name);
        if (i >= 0) return PAGE(i);
        if (name === 'pages/gone.html') return null;
        return null;
      },
    });
    const bundle = await createDevHandoffService(deps).bundle(CTX);
    expect(bundle.pages.map((page) => page.file)).toEqual(['pages/p0.html', 'pages/p1.html', 'pages/p2.html']);
    expect(bundle.skipped).toEqual([
      { file: 'pages/huge.html', reason: 'too-large' },
      { file: 'pages/gone.html', reason: 'unreadable' },
      // #88: listed pages without a capture are named too.
      ...bundle.pages.map((page) => ({ file: page.file, reason: 'no-screenshot' })),
    ]);
    // The oversize page was never read.
    const map = await createDevHandoffService(deps).componentMap(CTX);
    expect(map.skipped).toEqual(bundle.skipped.filter((entry) => entry.reason !== 'no-screenshot'));
    expect(map.pages).toEqual(bundle.pages.map((page) => page.file));
  });

  it('a page the design-system check declines is listed but not counted as checked', async () => {
    const deep = `<!doctype html><html><head><title>Deep</title></head><body>${'<div>'.repeat(300)}<button data-od-component="core/button">x</button>${'</div>'.repeat(300)}</body></html>`;
    const { deps } = fakeDeps(1, {
      listFiles: async () => [{ name: 'index.html', size: deep.length }, { name: 'pages/ok.html', size: 300 }],
      readTextFile: async (_ctx, name) => (name === 'index.html' ? deep : name === 'pages/ok.html' ? PAGE(1) : null),
    });
    const bundle = await createDevHandoffService(deps).bundle(CTX);
    expect(bundle.pages.map((page) => [page.file, page.conformance === null])).toEqual([['index.html', true], ['pages/ok.html', false]]);
    expect(bundle.conformance).toMatchObject({ checked: 1 });
    expect(bundle.skipped.filter((entry) => entry.reason !== 'no-screenshot')).toEqual([{ file: 'index.html', reason: 'conformance-too-deep' }]);
    expect(bundle.components[0]).toMatchObject({ ref: 'core/button', count: 2 });
  });
});

describe('dev handoff service — page states (H5 V3)', () => {
  const STATE_PAGE = `<!doctype html><html><head><title>States</title></head><body>
<button data-od-component="core/button">go</button>
<script>var state = new URLSearchParams(location.search).get('od-state'); if (state === 'declared-only') {}</script>
</body></html>`;
  function statefulDeps(extra: Partial<DevHandoffServiceDeps> = {}) {
    const base = fakeDeps(1).deps;
    const calls = { readTextFile: 0, flowStatus: 0 };
    const deps: DevHandoffServiceDeps = {
      ...base,
      listFiles: async () => [{
        name: 'pages/p0.html', size: 300,
        artifactManifest: { metadata: { variants: { version: 1, states: [
          { state: 'data:empty', label: '空', axes: { data: 'empty' }, source: 'agent', at: 'x', conformance: { ok: true, issueCount: 0, bySeverity: { error: 0, warning: 0, info: 0 }, byKind: {}, coverage: {} } },
          { state: 'ro:on', label: '只读', source: 'promoted', at: 'x' },
        ], copies: [{ state: 'ro:on', file: 'pages/p0.variants/ro-on.html' }] } } },
      }, { name: 'pages/p0.variants/ro-on.html', size: 200 }],
      readTextFile: async () => { calls.readTextFile += 1; return STATE_PAGE; },
      flowStatus: async () => {
        calls.flowStatus += 1;
        return { nodes: [
          { id: 'n1', file: 'pages/p0.html', state: null, retired: false, viewport: { width: 1280, height: 960 }, capture: { imageUrl: '/api/x/base.png', status: 'fresh', capturedAt: 1 } },
          { id: 'n2', file: 'pages/p0.html', state: 'data:empty', retired: false, viewport: { width: 1280, height: 960 }, capture: { imageUrl: '/api/x/' + 'a'.repeat(64) + '.png', status: 'stale', capturedAt: 2 } },
        ] } as never;
      },
      ...extra,
    };
    return { deps, calls };
  }

  it('lists the indexed states by default from the listing sidecar — no second read per page — with copy/page, source, conformance and the Flow capture of the state', async () => {
    const { deps, calls } = statefulDeps();
    const bundle = await createDevHandoffService(deps).bundle(CTX);
    // Two HTML files are listed (the page and its copy); each is read exactly once, the sidecar not at all.
    expect(calls).toEqual({ readTextFile: 2, flowStatus: 1 });
    const page = bundle.pages.find((entry) => entry.file === 'pages/p0.html')!;
    expect(page.variants).toEqual([
      expect.objectContaining({ state: 'data:empty', label: '空', axes: { data: 'empty' }, apply: 'page', source: 'agent', conformance: expect.objectContaining({ ok: true }), screenshot: expect.objectContaining({ imagePath: `od-flow/images/${'a'.repeat(64)}.png`, status: 'stale' }) }),
      expect.objectContaining({ state: 'ro:on', apply: 'copy', file: 'pages/p0.variants/ro-on.html', source: 'promoted', conformance: null, screenshot: null }),
    ]);
    // The base-state capture stays the page screenshot; the state capture never replaces it.
    expect(page.screenshot?.imageUrl).toBe('/api/x/base.png');
  });

  it('variants=all adds the states the page declares but never indexed; variants=none omits the field', async () => {
    const all = await createDevHandoffService(statefulDeps().deps).bundle(CTX, { variants: 'all' });
    const page = all.pages.find((entry) => entry.file === 'pages/p0.html')!;
    expect(page.variants!.map((variant) => [variant.state, variant.source])).toEqual([['data:empty', 'agent'], ['ro:on', 'promoted'], ['declared-only', 'page']]);
    const none = await createDevHandoffService(statefulDeps().deps).bundle(CTX, { variants: 'none' });
    expect(none.pages.find((entry) => entry.file === 'pages/p0.html')!.variants).toBeUndefined();
  });
});
