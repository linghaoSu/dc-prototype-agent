import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  DESIGN_TEMPLATE_PAGE_ATTRIBUTE,
  buildDesignTemplatePages,
  designTemplateSkeletonIds,
  inferDesignTemplatePages,
  isDesignTemplatePagePath,
  missingDesignTemplateRegions,
  readDesignTemplatePageMarker,
  summarizeDesignTemplateStructure,
} from '../src/design-systems/template-pages.js';
import { DESIGN_TEMPLATE_DIRECTIVE_LIMITS, DESIGN_TEMPLATE_PAGE_HEADING, renderDesignTemplatePageDirective } from '../src/prompts/design-template-page.js';
import { composeSystemPrompt } from '../src/prompts/system.js';
import { composeOdNextStrategyStableRequestContextV2 } from '../src/prompts/od-next-strategy.js';
import { isPageBasedOn } from '../src/api/design-templates.js';

const appCreateHtml = readFileSync(
  fileURLToPath(new URL('./fixtures/design-templates/dce6.app-create.html', import.meta.url)),
  'utf8',
);

describe('template page inference', () => {
  it('recognises preview/app*.html as template page candidates only', () => {
    expect(isDesignTemplatePagePath('preview/app.html')).toBe(true);
    expect(isDesignTemplatePagePath('preview/app-create.html')).toBe(true);
    expect(isDesignTemplatePagePath('preview/components/core/button.html')).toBe(false);
    expect(isDesignTemplatePagePath('preview/colors.html')).toBe(false);
    expect(isDesignTemplatePagePath('preview/app-shell.css')).toBe(false);
  });

  it('infers id, designer-facing name and kind from the dce6 create page', () => {
    const [page] = inferDesignTemplatePages([
      { path: 'preview/app-create.html', html: appCreateHtml, role: 'app:create', title: 'App Preview — 创建表单（创建命名空间：modal-layout + 资源配额表 + 底部操作栏）' },
      { path: 'preview/app-shell.css' },
    ]);
    expect(page).toMatchObject({
      id: 'app-create',
      displayName: '创建命名空间',
      page: 'preview/app-create.html',
      kind: 'form',
      source: 'inferred',
    });
    expect(page!.description).toContain('创建表单');
  });

  it('falls back to the title and file-name heuristics without html', () => {
    const pages = inferDesignTemplatePages([
      { path: 'preview/app-steps.html', html: '<title>DCE · 创建实例（多 Step 表单）</title>' },
      { path: 'preview/app-tabs.html' },
      { path: 'preview/app-detail.html', role: 'app:detail' },
      { path: 'preview/app.html', title: 'App Preview — 列表页' },
      { path: 'preview/app-card-layout.html' },
      { path: 'preview/app-third-level.html' },
    ]);
    expect(Object.fromEntries(pages.map((page) => [page.id, page.kind]))).toEqual({
      'app': 'list',
      'app-card-layout': 'cards',
      'app-detail': 'detail',
      'app-steps': 'wizard',
      'app-tabs': 'tabs',
      'app-third-level': 'shell',
    });
    expect(pages.find((page) => page.id === 'app-steps')!.displayName).toBe('创建实例（多 Step 表单）');
    expect(pages.find((page) => page.id === 'app-tabs')!.displayName).toBe('app-tabs');
  });

  it('prefers a declared templates[] layer and drops broken entries', () => {
    const pages = buildDesignTemplatePages(
      {
        templates: [
          { id: 'app-create', displayName: '应用创建', page: 'preview/app-create.html', kind: 'form', tags: ['创建', '表单'] },
          { id: 'app-create', displayName: 'dup', page: 'preview/x.html' },
          { id: '', displayName: 'broken', page: 'preview/y.html' },
          { id: 'css', displayName: 'not a page', page: 'preview/app-shell.css' },
          { id: 'outside', displayName: 'not in preview', page: 'components.html' },
          { id: 'traversal', displayName: 'escapes', page: 'preview/../DESIGN.md.html' },
          { id: 'detail', displayName: '详情页', page: 'preview/app-detail.html' },
        ],
      },
      [{ path: 'preview/app-steps.html', html: '<h1>steps</h1>' }],
    );
    expect(pages.map((page) => page.id)).toEqual(['app-create', 'detail']);
    expect(pages[0]).toMatchObject({ displayName: '应用创建', kind: 'form', tags: ['创建', '表单'], source: 'declared' });
    expect(pages[1]!.kind).toBe('detail');
  });

  it('infers when the declared layer is absent or empty', () => {
    expect(buildDesignTemplatePages({ templates: [] }, [{ path: 'preview/app.html' }])).toHaveLength(1);
    expect(buildDesignTemplatePages(null, [{ path: 'preview/app.html' }])).toHaveLength(1);
  });
});

describe('template page structure summary', () => {
  const structure = summarizeDesignTemplateStructure(appCreateHtml);

  it('reads the dce6 create page skeleton: top bar, sidebar, main with form sections and footer', () => {
    expect(structure.title).toContain('创建命名空间');
    const top = structure.regions.map((region) => `${region.tag}#${region.odId ?? ''}`);
    expect(top).toEqual(['header#topbar', 'aside#sidebar', 'main#main']);
    const main = structure.regions[2]!;
    expect(main.children.map((region) => `${region.tag}#${region.odId ?? ''}`)).toEqual([
      'header#modal-head',
      'form#create-form',
      'footer#form-footer',
    ]);
    expect(main.children[0]!.heading).toBe('创建命名空间');
    const form = main.children[1]!;
    expect(form.children.map((region) => region.odId)).toEqual(['group-basic', 'group-quota']);
    expect(form.children[0]!.heading).toBeTruthy();
    expect(form.children[1]!.children.some((region) => region.role === 'table')).toBe(true);
    expect(main.children[2]!.role).toBe('toolbar');
    expect(main.children[2]!.controls.buttons).toBeGreaterThan(0);
  });

  it('exposes the skeleton ids a derived page must keep and reports the missing ones', () => {
    const ids = designTemplateSkeletonIds(structure);
    expect(ids).toEqual(['topbar', 'sidebar', 'main', 'modal-head', 'create-form', 'form-footer']);
    const derived = '<body data-od-template-page="app-create"><header data-od-id="topbar"></header><main data-od-id="main"><form data-od-id="create-form"></form></main></body>';
    expect(missingDesignTemplateRegions(structure, derived)).toEqual(['sidebar', 'modal-head', 'form-footer']);
    expect(missingDesignTemplateRegions(structure, appCreateHtml)).toEqual([]);
  });

  it('collects component refs and control counts per region without nesting leaks', () => {
    const html = `
      <body>
        <header data-od-id="bar"><button data-od-component="core/button">A</button><button>B</button></header>
        <main data-od-id="main"><section data-od-id="s1"><h2>第一区</h2><input><a href="#">x</a><dao-tag data-od-component="core/tag"></dao-tag></section></main>
      </body>`;
    const summary = summarizeDesignTemplateStructure(html);
    expect(summary.componentRefs).toEqual(['core/button', 'core/tag']);
    expect(summary.regions[0]).toMatchObject({ odId: 'bar', components: ['core/button'], controls: { buttons: 1, inputs: 0, links: 0 } });
    const section = summary.regions[1]!.children[0]!;
    expect(section).toMatchObject({ odId: 's1', heading: '第一区', components: ['core/tag'], controls: { buttons: 0, inputs: 1, links: 1 } });
    expect(summary.regions[1]!.components).toEqual([]);
  });

  it('closes regions by matching tag so unclosed <li>/<p> cannot swallow a sibling region', () => {
    const html = `
      <body>
        <main data-od-id="main">
          <section data-od-id="sec1"><ul><li>one<li>two</ul><p>loose
          </section>
          <section data-od-id="sec2"><h2>第二区</h2></section>
        </main>
        <footer data-od-id="foot"></footer>
      </body>`;
    const summary = summarizeDesignTemplateStructure(html);
    expect(summary.regionIds).toEqual(['main', 'sec1', 'sec2', 'foot']);
    expect(summary.regions.map((region) => region.odId)).toEqual(['main', 'foot']);
    expect(summary.regions[0]!.children.map((region) => region.odId)).toEqual(['sec1', 'sec2']);
    expect(designTemplateSkeletonIds(summary)).toEqual(['main', 'sec1', 'sec2', 'foot']);
    expect(missingDesignTemplateRegions(summary, '<main data-od-id="main"><section data-od-id="sec1"></section></main>')).toEqual(['sec2', 'foot']);
    // A stray closing tag is ignored instead of popping a region.
    expect(summarizeDesignTemplateStructure('<body></div><main data-od-id="m"></span></main><aside data-od-id="a"></aside></body>').regionIds).toEqual(['m', 'a']);
  });

  it('reads and ignores the template marker on body', () => {
    expect(readDesignTemplatePageMarker(`<html><body class="x" ${DESIGN_TEMPLATE_PAGE_ATTRIBUTE}="app-create">`)).toBe('app-create');
    expect(readDesignTemplatePageMarker('<html><body><div data-od-template-page="nope">')).toBeNull();
  });
});

describe('template page prompt directive', () => {
  const structure = summarizeDesignTemplateStructure(appCreateHtml);
  const context = {
    designSystemId: 'user:dce6-cloud-console',
    template: { id: 'app-create', displayName: '创建命名空间', page: 'preview/app-create.html', kind: 'form' as const, tags: [], source: 'inferred' as const },
    structure,
  };

  it('describes the skeleton, never the page html, and asks for the marker and region ids', () => {
    const directive = renderDesignTemplatePageDirective(context)!;
    expect(directive.startsWith(DESIGN_TEMPLATE_PAGE_HEADING)).toBe(true);
    expect(directive).toContain('"创建命名空间"');
    expect(directive).toContain(`${DESIGN_TEMPLATE_PAGE_ATTRIBUTE}="app-create"`);
    expect(directive).toContain('<header data-od-id="topbar"> header');
    expect(directive).toContain('  - <form data-od-id="create-form"> form');
    expect(directive).toContain('`topbar`, `sidebar`, `main`');
    expect(directive).not.toContain('<link');
    expect(directive).not.toContain('class=');
    expect(directive.length).toBeLessThan(DESIGN_TEMPLATE_DIRECTIVE_LIMITS.totalBytes);
    expect(renderDesignTemplatePageDirective(null)).toBeNull();
  });

  it('caps every text it carries so a hostile template cannot blow the prompt up', () => {
    const regions = Array.from({ length: 60 }, (_, index) => `
      <section data-od-id="s${index}"><h2>${'标题很长'.repeat(60)}</h2>
        ${Array.from({ length: 50 }, (_, c) => `<i data-od-component="lib/comp-${c}-${'x'.repeat(40)}"></i>`).join('')}
      </section>`).join('');
    const html = `<body><main data-od-id="main">${regions}</main></body>`;
    const directive = renderDesignTemplatePageDirective({
      designSystemId: 'ds',
      template: { id: 'big', displayName: 'N'.repeat(1000), description: 'D'.repeat(2000), page: 'preview/app-big.html', kind: 'other', tags: [], source: 'declared' },
      structure: summarizeDesignTemplateStructure(html),
    })!;
    expect(new TextEncoder().encode(directive).length).toBeLessThanOrEqual(DESIGN_TEMPLATE_DIRECTIVE_LIMITS.totalBytes);
    expect(directive).not.toContain('N'.repeat(201));
    expect(directive).not.toContain('D'.repeat(201));
    const headingLine = directive.split('\n').find((line) => line.includes('data-od-id="s0"'))!;
    expect(headingLine).toContain('+38 more');
    expect(headingLine.match(/"([^"]*)" —/)?.[1]?.length ?? 0).toBeLessThanOrEqual(DESIGN_TEMPLATE_DIRECTIVE_LIMITS.heading);
    expect(directive).toContain('+');
    expect(directive.startsWith(DESIGN_TEMPLATE_PAGE_HEADING)).toBe(true);
  });

  it('reaches the API/BYOK composer and the OD Next stable context from the one renderer', () => {
    const directive = renderDesignTemplatePageDirective(context)!;
    const legacy = composeSystemPrompt({ designSystemBody: '# dce6', designTemplatePage: context });
    expect(legacy).toContain(directive);
    expect(composeSystemPrompt({ designSystemBody: '# dce6' })).not.toContain(DESIGN_TEMPLATE_PAGE_HEADING);
    expect(composeSystemPrompt({ designSystemBody: '# dce6', designTemplatePage: context, metadata: { intent: 'web-clone' } as never }))
      .not.toContain(DESIGN_TEMPLATE_PAGE_HEADING);

    const odNext = composeOdNextStrategyStableRequestContextV2({ designSystemBody: '# dce6', designTemplatePage: context });
    expect(odNext).toContain('<od-next-context kind="instruction" name="design-template-page">');
    expect(odNext).toContain('data-od-template-page=');
    expect(odNext).toContain('<header data-od-id="topbar"> header');
    expect(composeOdNextStrategyStableRequestContextV2({ designSystemBody: '# dce6' })).not.toContain('design-template-page');
  });
});

describe('PageBasedOn guard', () => {
  it('accepts the v1 record shape only', () => {
    expect(isPageBasedOn({ version: 1, designSystemId: 'a', templateId: 'b', templatePage: 'preview/app.html', at: '2026-01-01T00:00:00.000Z' })).toBe(true);
    expect(isPageBasedOn({ version: 2, designSystemId: 'a', templateId: 'b', templatePage: 'p', at: 'x' })).toBe(false);
    expect(isPageBasedOn(null)).toBe(false);
  });
});
