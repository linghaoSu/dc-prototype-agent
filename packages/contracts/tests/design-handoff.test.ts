import { describe, expect, it } from 'vitest';

import {
  absolutizeBundleUrls,
  buildDesignHandoffContent,
  buildDesignManifestContent,
  componentMapFromBundle,
  designHandoffFactsFromBundle,
  handoffScreenshotPath,
  localizeBundleScreenshots,
  type DesignHandoffFacts,
} from '../src/handoff/design-handoff.js';
import type { DevHandoffBundle } from '../src/api/dev-handoff.js';

const facts: DesignHandoffFacts = {
  designSystem: { id: 'user:dce6-cloud-console', title: 'dce6 cloud console' },
  libs: [{ id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000', gitlab: 'example-org/dao-style' }],
  components: [
    { ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button', previewPage: 'preview/components/core/button.html', docsUrl: 'http://192.0.2.100:30000', known: true, count: 5, pages: [{ file: 'index.html', count: 3, elementIds: ['create', 'refresh'] }, { file: 'pages/detail.html', count: 2, elementIds: [] }] },
    { ref: 'biz/cluster-card', lib: 'biz', name: 'cluster-card', displayName: 'cluster-card', libDisplayName: 'biz', known: false, count: 1, pages: [{ file: 'index.html', count: 1, elementIds: ['card'] }] },
  ],
  tokens: [
    { name: '--accent', value: '#226BDB', category: 'color' },
    { name: '--fg-2', value: 'var(--fg)', resolved: '#333333', category: 'color' },
    { name: '--space-4', value: '16px', category: 'spacing' },
  ],
  spec: { screens: 2, outdatedSections: 1 },
  conformance: { checked: 2, pagesWithIssues: 1, issues: 3, ok: false },
  pages: [
    { file: 'index.html', title: '集群列表', componentCount: 4, specScreenId: 'screen.cluster-list', screenshot: { imageUrl: '/api/projects/p/flow/images/a.png', imagePath: 'od-flow/images/a.png', status: 'fresh' }, conformance: { ok: false, issueCount: 3 } },
    { file: 'pages/detail.html', title: null, componentCount: 2, specScreenId: null, screenshot: null, conformance: { ok: true, issueCount: 0 } },
  ],
};

describe('design handoff renderer (single source for export zip, web zip and od handoff bundle)', () => {
  it('renders the design-system facts for a coding agent, in design-system identities only', () => {
    const md = buildDesignHandoffContent({ title: 'Console', entryFile: 'index.html', files: ['index.html', 'pages/detail.html', 'styles.css'], handoff: facts });
    expect(md).toContain('## Design system');
    expect(md).toContain('`dce6 cloud console` (`user:dce6-cloud-console`)');
    expect(md).toContain('Library `core`: dao-style — docs http://192.0.2.100:30000 — repo example-org/dao-style');
    // A lib without `llms` gets no LLM docs mention.
    expect(md).not.toContain('LLM docs');
    expect(md).toContain('## Design system components used');
    expect(md).toContain('| `core/button` | dao-style | 按钮 | `dao-button` | 5 | `index.html` ×3, `pages/detail.html` ×2 | `preview/components/core/button.html` |');
    expect(md).toContain('| `biz/cluster-card` | biz | cluster-card | — | 1 |');
    expect(md).toContain('known: false');
    expect(md).toContain('## Design tokens');
    expect(md).toContain('| `--fg-2` | `var(--fg)` | `#333333` | color |');
    expect(md).toContain('## Requirement spec');
    expect(md).toContain('holds 2 screens');
    expect(md).toContain('1 section is marked outdated');
    expect(md).toContain('## Design conformance');
    expect(md).toContain('3 issues on 1 page');
    expect(md).toContain('- `index.html`: 3 issues');
    expect(md).toContain('## Screenshots');
    expect(md).toContain('- `index.html` — 集群列表: `od-flow/images/a.png`');
    // Design-system identities only: no code path ever appears.
    expect(md).not.toMatch(/src\/components/);
    // The generic contract that always shipped is still there, after the facts.
    expect(md.indexOf('## Design system')).toBeLessThan(md.indexOf('## Entry points'));
    expect(md).toContain('## Coding checklist for AI tools');
  });

  it('puts the same facts in the manifest, and omits them without a design system', () => {
    const withFacts = JSON.parse(buildDesignManifestContent({ title: 'Console', entryFile: 'index.html', files: ['index.html'], handoff: facts })) as Record<string, unknown>;
    expect(withFacts.designSystem).toEqual({ id: 'user:dce6-cloud-console', title: 'dce6 cloud console' });
    expect((withFacts.components as Array<Record<string, unknown>>)[0]).toMatchObject({ ref: 'core/button', tag: 'dao-button', count: 5, attribute: 'data-od-component="core/button"' });
    expect((withFacts.designTokens as Array<Record<string, unknown>>)[1]).toEqual({ name: '--fg-2', value: 'var(--fg)', resolved: '#333333', category: 'color' });
    expect(withFacts.requirementSpec).toEqual({ file: 'docs/project.spec.json', screens: 2, outdatedSections: 1 });
    expect(withFacts.designConformance).toEqual({ checked: 2, pagesWithIssues: 1, issues: 3, ok: false });
    expect((withFacts.pageFacts as Array<Record<string, unknown>>)[0]).toMatchObject({ file: 'index.html', specScreenId: 'screen.cluster-list', conformance: { ok: false, issueCount: 3 } });

    const plain = JSON.parse(buildDesignManifestContent({ title: 'Console', entryFile: 'index.html', files: ['index.html'] })) as Record<string, unknown>;
    for (const key of ['designSystem', 'components', 'designTokens', 'requirementSpec', 'designConformance', 'pageFacts']) expect(plain).not.toHaveProperty(key);
    expect(plain.schema).toBe('open-design.design-manifest.v1');
    const plainMd = buildDesignHandoffContent({ title: 'Console', entryFile: 'index.html', files: ['index.html'] });
    expect(plainMd).not.toContain('## Design system');
    expect(plainMd).toContain('## Entry points');
  });

  it('derives the facts from a handoff bundle', () => {
    const bundle: DevHandoffBundle = {
      version: 1, projectId: 'p', projectName: 'Console', generatedAt: '2026-11-04T00:00:00.000Z',
      designSystem: facts.designSystem, entryFile: 'index.html', files: ['index.html'],
      pages: [{ file: 'index.html', title: '集群列表', role: 'entry', componentCount: 4, conformance: { ok: true, issueCount: 0, bySeverity: { error: 0, warning: 0, info: 0 }, byKind: {}, coverage: { elements: 10, declarations: 20, tokenBound: 18 } } as never, specScreenId: null, screenshot: null }],
      libs: facts.libs, components: facts.components, tokens: facts.tokens, tokensCss: ':root{}',
      spec: { screens: [{}, {}, {}] } as never, specOutdated: { sections: [{ reasons: [{}] }, { reasons: [] }] } as never,
      conformance: facts.conformance,
      skipped: [{ file: 'pages/huge.html', reason: 'too-large' }, { file: 'index.html', reason: 'conformance-too-deep' }],
    };
    const derived = designHandoffFactsFromBundle(bundle);
    expect(derived.skipped).toEqual(bundle.skipped);
    const md = buildDesignHandoffContent({ title: 'Console', entryFile: 'index.html', files: ['index.html'], handoff: derived });
    expect(md).toContain('## Pages not covered');
    expect(md).toContain('- `pages/huge.html`: larger than one handoff reads');
    expect(md).toContain('- `index.html`: listed, but nested too deeply');
    expect(JSON.parse(buildDesignManifestContent({ title: 'Console', entryFile: 'index.html', files: ['index.html'], handoff: derived })).skippedPages).toEqual(bundle.skipped);
    expect(derived.spec).toEqual({ screens: 3, outdatedSections: 1 });
    expect(derived.pages[0]).toMatchObject({ file: 'index.html', conformance: { ok: true, issueCount: 0 } });

    const map = componentMapFromBundle(bundle);
    expect(map).toMatchObject({ version: 1, projectId: 'p', designSystemId: 'user:dce6-cloud-console', pages: ['index.html'], total: 6 });
    expect(map.components).toBe(bundle.components);
    // Conformance skips are about the check, not the scan: components.json keeps only scan skips.
    expect(map.skipped).toEqual([{ file: 'pages/huge.html', reason: 'too-large' }]);
  });

  it('absolutizes daemon-relative preview and screenshot URLs for a bundle leaving the daemon', () => {
    const bundle: DevHandoffBundle = {
      version: 1, projectId: 'p', projectName: 'Console', generatedAt: '2026-11-04T00:00:00.000Z', designSystem: null, entryFile: 'index.html', files: ['index.html'],
      pages: [{ file: 'index.html', title: null, role: 'entry', componentCount: 0, conformance: null, specScreenId: null, screenshot: { imageUrl: '/api/projects/p/flow/images/a.png', status: 'fresh' } }],
      libs: [], components: [{ ...facts.components[0]!, previewUrl: '/api/design-systems/u/static/preview/components/core/button.html' }, facts.components[1]!],
      tokens: [], tokensCss: null, spec: null, specOutdated: null, conformance: null, skipped: [],
    };
    const absolute = absolutizeBundleUrls(bundle, 'http://127.0.0.1:17456/');
    expect(absolute.pages[0]!.screenshot?.imageUrl).toBe('http://127.0.0.1:17456/api/projects/p/flow/images/a.png');
    expect(absolute.components[0]!.previewUrl).toBe('http://127.0.0.1:17456/api/design-systems/u/static/preview/components/core/button.html');
    expect(absolute.components[1]).toBe(bundle.components[1]);
    expect(bundle.pages[0]!.screenshot?.imageUrl).toBe('/api/projects/p/flow/images/a.png');
  });

  it('names and localizes per-page screenshots for a written bundle', () => {
    expect(handoffScreenshotPath('pages/order-list.html')).toBe('screenshots/pages-order-list.png');
    expect(handoffScreenshotPath('index.htm')).toBe('screenshots/index.png');
    expect(handoffScreenshotPath('/.html')).toBe('screenshots/page.png');
    const bundle: DevHandoffBundle = {
      version: 1, projectId: 'p', projectName: 'Console', generatedAt: '2026-11-04T00:00:00.000Z', designSystem: null, entryFile: 'index.html', files: ['index.html'],
      pages: [
        { file: 'index.html', title: null, role: 'entry', componentCount: 0, conformance: null, specScreenId: null, screenshot: { imageUrl: '/api/projects/p/flow/images/a.png', imagePath: 'od-flow/images/a.png', status: 'fresh' } },
        { file: 'pages/b.html', title: null, role: 'screen', componentCount: 0, conformance: null, specScreenId: null, screenshot: { imageUrl: '/api/projects/p/flow/images/b.png', status: 'stale' } },
      ],
      libs: [], components: [], tokens: [], tokensCss: null, spec: null, specOutdated: null, conformance: null, skipped: [],
    };
    const localized = localizeBundleScreenshots(bundle, new Set(['index.html']));
    expect(localized.pages[0]!.screenshot?.imagePath).toBe('screenshots/index.png');
    expect(localized.pages[1]!.screenshot).toEqual(bundle.pages[1]!.screenshot);
    expect(bundle.pages[0]!.screenshot?.imagePath).toBe('od-flow/images/a.png');
  });
});

describe('design handoff renderer — page states (H5 V3)', () => {
  const summary = (issueCount: number) => ({ ok: issueCount === 0, issueCount, bySeverity: { error: 0, warning: issueCount, info: 0 }, byKind: {}, coverage: {} }) as unknown as NonNullable<DesignHandoffFacts['pages'][number]['variants']>[number]['conformance'];
  const withStates: DesignHandoffFacts = {
    ...facts,
    pages: [
      { ...facts.pages[0]!, variants: [
        { state: 'data:empty', label: '空列表', axes: { data: 'empty' }, apply: 'page', source: 'agent', conformance: summary(0), conformanceScope: 'page', screenshot: { imageUrl: '/api/projects/p/flow/images/b.png', imagePath: 'od-flow/images/b.png', status: 'fresh' } },
        { state: 'ro:on', label: '只读', axes: null, apply: 'copy', source: 'promoted', file: 'index.variants/ro-on.html', conformance: summary(2) },
        { state: 'loading', label: null, axes: null, apply: 'page', source: 'page', conformance: null },
      ] },
      facts.pages[1]!,
    ],
  };

  it('writes a "Page states" section naming each state, how to reach it, where it came from and its conformance', () => {
    const md = buildDesignHandoffContent({ title: 'Console', entryFile: 'index.html', files: ['index.html'], handoff: withStates });
    const section = md.slice(md.indexOf('## Page states'), md.indexOf('## Pages not covered') > 0 ? md.indexOf('## Pages not covered') : undefined);
    expect(section).toContain('A page can be opened in a named state with `?od-state=<state>`');
    expect(section).toContain('- `index.html` — 集群列表');
    expect(section).toContain('  - `data:empty` (空列表): page state, built by the agent, page-level check (shared by the page\'s states): on spec, screenshot `od-flow/images/b.png`');
    expect(section).toContain('  - `ro:on` (只读): copy `index.variants/ro-on.html`, promoted from the states grid, 2 design issues');
    expect(section).toContain('  - `loading`: page state, declared by the page');
    expect(section).not.toContain('pages/detail.html');
    // No states → no section.
    expect(buildDesignHandoffContent({ title: 'Console', entryFile: 'index.html', files: ['index.html'], handoff: facts })).not.toContain('## Page states');
  });

  it('puts the same states under pageFacts[].states in the manifest', () => {
    const manifest = JSON.parse(buildDesignManifestContent({ title: 'Console', entryFile: 'index.html', files: ['index.html'], handoff: withStates })) as { pageFacts: Array<{ file: string; states?: unknown }> };
    expect(manifest.pageFacts[0]!.states).toEqual([
      { state: 'data:empty', label: '空列表', apply: 'page', source: 'agent', conformance: { ok: true, issueCount: 0, scope: 'page' }, screenshot: { imageUrl: '/api/projects/p/flow/images/b.png', imagePath: 'od-flow/images/b.png', status: 'fresh' } },
      { state: 'ro:on', label: '只读', apply: 'copy', source: 'promoted', file: 'index.variants/ro-on.html', conformance: { ok: false, issueCount: 2 } },
      { state: 'loading', apply: 'page', source: 'page' },
    ]);
    expect(manifest.pageFacts[1]).not.toHaveProperty('states');
  });
});
