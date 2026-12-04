import { describe, expect, it } from 'vitest';

import {
  buildDesignComponentCatalog,
  designComponentLibDisplayName,
  designComponentLibDocsUrl,
  formatDesignComponentRef,
  indexFixtureSections,
  parseDesignComponentRef,
} from '../src/design-systems/component-catalog.js';
import { extractComponentsManifest, type ComponentsManifest } from '../src/design-systems/components-manifest.js';
import { renderDesignComponentMarksDirective, DESIGN_COMPONENT_MARKS_HEADING } from '../src/prompts/design-components.js';

const FIXTURE_HTML = `<!doctype html><html><head><title>dce6</title><style>.btn{color:red}
[data-od-id="fx-tags"] .tag { color: blue } /* scoped rule: must not be mistaken for the section */
</style></head><body>
<main data-od-id="fixture-root">
  <section class="card" data-od-id="fx-buttons">
    <h2>按钮 Button</h2>
    <p class="spec">72×30 r6</p>
    <div class="row"><span class="lbl">主要</span>
      <button class="btn b-primary">Button</button>
      <button class="btn b-primary is-hover">Button</button>
      <button class="btn b-secondary">Button</button>
    </div>
  </section>
  <section class="card" data-od-id="fx-tags">
    <h2>标签 Tag</h2>
    <div class="row"><span class="tag">Running</span><span class="tag is-danger">Failed</span></div>
  </section>
  <section class="card" data-od-id="fx-dialog">
    <h2>对话框 Dialog / 抽屉 Drawer</h2>
    <div class="row"><div class="dlg"><div class="dlg-head">Title <button class="btn b-ghost">×</button></div></div></div>
  </section>
</main></body></html>`;

function refinedManifest(): ComponentsManifest {
  const derived = extractComponentsManifest({ brandId: 'dce6-cloud-console', fixtureHtml: FIXTURE_HTML, tokensCss: ':root{--accent:#226BDB}' });
  return {
    ...derived,
    libs: [
      { id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000' },
      { id: 'extend', displayName: 'dao-style-extend', docsUrl: 'http://192.0.2.100:30001' },
    ],
    components: [
      { name: 'button', tag: 'dao-button', lib: 'core', fixture: 'fx-buttons', page: 'preview/components/core/button.html' },
      { name: 'tag', tag: 'dao-tag', lib: 'core', fixture: 'fx-tags', page: 'preview/components/core/tag.html' },
      { name: 'dialog', tag: 'dao-dialog', lib: 'core', fixture: 'fx-dialog', page: 'preview/components/core/dialog.html' },
      { name: 'select', tag: 'dao-select', lib: 'core', fixture: null, page: 'preview/components/core/select.html' },
      { name: 'stepper', tag: 'dao-stepper', lib: 'extend', fixture: null, page: 'preview/components/extend/stepper.html', displayName: '步骤条', selectors: ['.steps'] },
      { name: 'loading', tag: 'v-loading / useLoading', lib: 'extend', fixture: null, page: 'preview/components/extend/loading.html' },
    ],
  };
}

describe('design component catalog', () => {
  it('formats and parses <lib>/<name> refs strictly', () => {
    expect(formatDesignComponentRef('core', 'button')).toBe('core/button');
    expect(parseDesignComponentRef('core/button')).toEqual({ lib: 'core', name: 'button' });
    expect(parseDesignComponentRef(' extend/step-layout ')).toEqual({ lib: 'extend', name: 'step-layout' });
    expect(parseDesignComponentRef('button')).toBeNull();
    expect(parseDesignComponentRef('core/')).toBeNull();
    expect(parseDesignComponentRef('/button')).toBeNull();
    expect(parseDesignComponentRef('core/bad name')).toBeNull();
    expect(parseDesignComponentRef(undefined)).toBeNull();
  });

  it('reads headings and root classes off fixture sections', () => {
    const index = indexFixtureSections(FIXTURE_HTML);
    expect(index.get('fx-buttons')).toEqual({ heading: '按钮', rootClass: 'btn' });
    expect(index.get('fx-tags')).toEqual({ heading: '标签', rootClass: 'tag' });
    // The dialog section heading keeps only the first designer-language part.
    expect(index.get('fx-dialog')?.heading).toBe('对话框');
  });

  it('prefers the outermost recurring class as the root over more frequent inner parts', () => {
    const html = `<html><body>
      <section data-od-id="fx-table"><h2>表格 Table</h2>
        <div class="tbl"><table><tr><td><i class="dot"></i></td><td><i class="dot"></i></td></tr></table></div>
        <div class="tbl compact"><table><tr><td><i class="dot"></i></td></tr></table></div>
      </section></body></html>`;
    expect(indexFixtureSections(html).get('fx-table')).toEqual({ heading: '表格', rootClass: 'tbl' });
  });

  it('builds one entry per refined component with designer names, lib metadata and selectors', () => {
    const catalog = buildDesignComponentCatalog(refinedManifest(), { fixtureHtml: FIXTURE_HTML });
    expect(catalog.brandId).toBe('dce6-cloud-console');
    expect(catalog.libs.map((lib) => lib.id)).toEqual(['core', 'extend']);
    expect(designComponentLibDisplayName(catalog, 'core')).toBe('dao-style');
    expect(designComponentLibDisplayName(catalog, 'biz')).toBe('biz');
    expect(designComponentLibDocsUrl(catalog, 'extend')).toBe('http://192.0.2.100:30001');

    const byRef = new Map(catalog.entries.map((entry) => [entry.ref, entry]));
    expect([...byRef.keys()]).toEqual([
      'core/button', 'core/tag', 'core/dialog', 'core/select', 'extend/stepper', 'extend/loading',
    ]);
    expect(byRef.get('core/button')).toMatchObject({
      lib: 'core', name: 'button', displayName: '按钮', tag: 'dao-button',
      previewPage: 'preview/components/core/button.html', fixture: 'fx-buttons', source: 'components',
    });
    // tag element and tag class; the fixture-derived root class is a weaker hint.
    expect(byRef.get('core/button')?.selectors).toEqual(['dao-button', '.dao-button']);
    expect(byRef.get('core/button')?.hintSelectors).toEqual(['.btn']);
    expect(byRef.get('core/tag')?.hintSelectors).toEqual(['.tag']);
    // No fixture: tag only. No heading: name stands in for the display name.
    expect(byRef.get('core/select')).toMatchObject({ displayName: 'select', selectors: ['dao-select', '.dao-select'] });
    // Explicit displayName / selectors win and suppress fixture-derived ones.
    expect(byRef.get('extend/stepper')).toMatchObject({ displayName: '步骤条', selectors: ['.steps', 'dao-stepper', '.dao-stepper'], hintSelectors: [] });
    // A tag that is not an element name contributes no selector.
    expect(byRef.get('extend/loading')?.selectors).toEqual([]);
    // A class seen once in its fixture section is not a root-class hint.
    expect(byRef.get('core/dialog')?.selectors).toEqual(['dao-dialog', '.dao-dialog']);
  });

  it('does not let two components claim the same fixture class', () => {
    const manifest = refinedManifest();
    manifest.components = [
      { name: 'stepper', lib: 'extend', fixture: 'fx-buttons', tag: 'dao-stepper' },
      { name: 'step-layout', lib: 'extend', fixture: 'fx-buttons', tag: 'dao-step-layout' },
    ];
    const catalog = buildDesignComponentCatalog(manifest, { fixtureHtml: FIXTURE_HTML });
    for (const entry of catalog.entries) expect(entry.hintSelectors).not.toContain('.btn');
  });

  it('falls back to present groups for a derived-only manifest', () => {
    const derived = extractComponentsManifest({ brandId: 'cursor', fixtureHtml: FIXTURE_HTML });
    const catalog = buildDesignComponentCatalog(derived);
    const refs = catalog.entries.map((entry) => entry.ref);
    expect(refs).toContain('cursor/buttons');
    expect(refs).toContain('cursor/badges');
    expect(refs).toContain('cursor/cards');
    expect(refs).not.toContain('cursor/typography');
    expect(refs).not.toContain('cursor/layout');
    const buttons = catalog.entries.find((entry) => entry.ref === 'cursor/buttons')!;
    expect(buttons.source).toBe('groups');
    expect(buttons.displayName).toBe('Buttons and calls to action');
    expect(buttons.selectors).toEqual(expect.arrayContaining(['.btn', 'button']));
    expect(buttons.selectors).not.toContain('.b-primary');
    expect(catalog.libs).toEqual([]);
  });

  it('renders the shared component-marks directive only for a catalog with entries', () => {
    expect(renderDesignComponentMarksDirective(null)).toBeNull();
    expect(renderDesignComponentMarksDirective({ brandId: 'x', libs: [], entries: [] })).toBeNull();
    const directive = renderDesignComponentMarksDirective(buildDesignComponentCatalog(refinedManifest(), { fixtureHtml: FIXTURE_HTML }))!;
    expect(directive.startsWith(DESIGN_COMPONENT_MARKS_HEADING)).toBe(true);
    expect(directive).toContain('data-od-component="<lib>/<name>"');
    expect(directive).toContain('- `core/button` — 按钮 — (dao-button, .dao-button, .btn)');
    expect(directive).toContain('- `extend/stepper` — 步骤条 — (.steps, dao-stepper, .dao-stepper)');
    expect(directive).toMatch(/^- `extend\/loading`$/m);
    expect(directive).toContain('ROOT element only');
  });

  it('names every ref even past the detailed-row cap, so the model can still write them', () => {
    const entries = Array.from({ length: 85 }, (_, index) => ({
      ref: `core/c${index}`, lib: 'core', name: `c${index}`, displayName: `c${index}`, selectors: [], hintSelectors: [], source: 'components' as const,
    }));
    const directive = renderDesignComponentMarksDirective({ brandId: 'big', libs: [], entries })!;
    expect(directive).toContain('- `core/c79`');
    expect(directive).toContain('- Also: `core/c80`, `core/c81`, `core/c82`, `core/c83`, `core/c84`');
    expect(directive).not.toContain('and 5 more');
  });
});
