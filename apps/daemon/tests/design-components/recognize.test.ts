import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildDesignComponentCatalog, extractComponentsManifest, type ComponentsManifest } from '@open-design/contracts';
import {
  domPathSelector,
  recognizeDesignComponents,
  summarizePageComponents,
} from '../../src/services/design-components/index.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-components/', import.meta.url));
const manifest = JSON.parse(readFileSync(`${FIXTURE_DIR}dce6.components.manifest.json`, 'utf8')) as ComponentsManifest;
const fixtureHtml = readFileSync(`${FIXTURE_DIR}dce6.components.html`, 'utf8');
const catalog = buildDesignComponentCatalog(manifest, { fixtureHtml });

/** A console page using five dce6 components, partly marked by the model. */
const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>集群列表</title>
<style>.btn { color: red } .tag { color: blue }</style>
<script>const x = '<button class="btn">not markup</button>';</script>
</head>
<body>
<main data-od-id="page">
  <header class="toolbar" data-od-id="toolbar">
    <button class="btn b-primary" data-od-id="create-cluster" data-od-component="core/button">创建集群</button>
    <button class="btn b-tertiary" data-od-id="refresh">刷新</button>
    <input class="input" placeholder="搜索集群" data-od-id="search">
  </header>
  <dao-select data-od-id="region"><option>华东</option></dao-select>
  <div class="dao-tabs" data-od-id="tabs"><button class="tab-btn">概览</button></div>
  <section data-od-id="list">
    <span class="tag">Running</span>
    <span class="tag is-danger">Failed <span class="tag">nested-part</span></span>
    <span data-od-component="biz/cluster-card" data-od-id="card">custom</span>
  </section>
  <img class="btn" src="x.png"/>
  <button class="btn" data-od-id="broken" data-od-component="">空标记</button>
  <a class="btn" data-od-id="link" href=/clusters/>链接</a>
</main>
</body>
</html>`;

describe('design component recognizer', () => {
  it('keeps authored marks, backfills by tag and fixture class, and ignores parts and script text', () => {
    const result = recognizeDesignComponents(PAGE, catalog);
    const byId = new Map(result.elements.map((entry) => [entry.element.attribs['data-od-id'] ?? entry.element.tagName, entry]));

    expect(byId.get('create-cluster')).toMatchObject({ ref: 'core/button', existing: true });
    expect(byId.get('refresh')).toMatchObject({ ref: 'core/button', existing: false });
    expect(byId.get('search')).toMatchObject({ ref: 'core/input', existing: false });
    expect(byId.get('region')).toMatchObject({ ref: 'core/select', existing: false });
    expect(byId.get('tabs')).toMatchObject({ ref: 'core/tabs', existing: false });
    expect(byId.get('card')).toMatchObject({ ref: 'biz/cluster-card', existing: true });
    // The `.tag` nested inside a `.tag` is a part, not a second instance.
    const tags = result.elements.filter((entry) => entry.ref === 'core/tag');
    expect(tags).toHaveLength(2);
    // Two authored, the rest added (refresh, search, region, tabs, 2 tags, img.btn, a.btn).
    expect(result.existing).toBe(2);
    expect(result.added).toBe(8);

    const html = result.annotatedHtml;
    expect(html).toContain('<button data-od-component="core/button" class="btn b-tertiary" data-od-id="refresh">');
    expect(html).toContain('<input data-od-component="core/input" class="input" placeholder="搜索集群" data-od-id="search">');
    expect(html).toContain('<dao-select data-od-component="core/select" data-od-id="region">');
    expect(html).toContain('<img data-od-component="core/button" class="btn" src="x.png"/>');
    // Unquoted attribute values keep their trailing slash.
    expect(html).toContain('<a data-od-component="core/button" class="btn" data-od-id="link" href=/clusters/>链接</a>');
    // An existing empty mark is left alone, never doubled.
    expect(html).toContain('<button class="btn" data-od-id="broken" data-od-component="">空标记</button>');
    // Authored marks are never duplicated and script text is untouched.
    expect(html.match(/data-od-component="core\/button"/g)).toHaveLength(4);
    expect(html).toContain(`const x = '<button class="btn">not markup</button>';`);
    // Everything else is byte-identical.
    expect(html.replace(/ data-od-component="[^"]+"/g, '')).toBe(PAGE.replace(/ data-od-component="[^"]+"/g, ''));
    // A second pass is a no-op.
    const again = recognizeDesignComponents(html, catalog);
    expect(again.added).toBe(0);
    expect(again.existing).toBe(10);
    expect(again.annotatedHtml).toBe(html);
  });

  it('reads only authored marks when no catalog is given', () => {
    const result = recognizeDesignComponents(PAGE, null);
    expect(result.elements.map((entry) => entry.ref)).toEqual(['core/button', 'biz/cluster-card']);
    expect(result.added).toBe(0);
    expect(result.annotatedHtml).toBe(PAGE);
  });

  it('summarizes instances per component with designer names, counts, preview links and dev info', () => {
    const result = recognizeDesignComponents(PAGE, catalog);
    const summary = summarizePageComponents(result.elements, catalog, {
      previewUrlFor: (page) => `/api/design-systems/dce6/static/${page}`,
    });
    expect(summary.total).toBe(10);
    expect(summary.libs).toEqual([
      { id: 'core', displayName: 'dao-style', gitlab: 'example-org/dao-style', docsUrl: 'http://192.0.2.100:30000' },
      // A declared lib with no component entry for cluster-card: the library is known, the component is not.
      { id: 'biz', displayName: 'dao-style-biz', gitlab: 'example-org/dao-style-biz', docsUrl: 'http://192.0.2.100:30003' },
    ]);
    const button = summary.components.find((component) => component.ref === 'core/button')!;
    expect(button).toMatchObject({
      lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button',
      previewPage: 'preview/components/core/button.html',
      previewUrl: '/api/design-systems/dce6/static/preview/components/core/button.html',
      docsUrl: 'http://192.0.2.100:30000', count: 4, known: true,
    });
    expect(button.elements[0]).toEqual({ odId: 'create-cluster', selector: 'body > main:nth-child(1) > header:nth-child(1) > button:nth-child(1)' });
    expect(button.elements[2]).toEqual({ selector: 'body > main:nth-child(1) > img:nth-child(5)' });
    // Components sort by lib order, then count.
    expect(summary.components.map((component) => component.ref)).toEqual([
      'core/button', 'core/tag', 'core/input', 'core/select', 'core/tabs', 'biz/cluster-card',
    ]);
    const unknown = summary.components.find((component) => component.ref === 'biz/cluster-card')!;
    expect(unknown).toMatchObject({ displayName: 'cluster-card', libDisplayName: 'dao-style-biz', gitlab: 'example-org/dao-style-biz', known: false, count: 1 });
    expect(unknown.previewUrl).toBeUndefined();
  });

  it("in 'declared' mode marks only manifest tags/selectors: no fixture hints, no group stand-ins", () => {
    const declared = recognizeDesignComponents(PAGE, catalog, { strictness: 'declared' });
    const refs = declared.elements.filter((entry) => !entry.existing).map((entry) => [entry.element.attribs['data-od-id'], entry.ref]);
    // dao-select / dao-tabs are declared tags; `.btn`, `.input`, `.tag` are fixture hints and stay unmarked.
    expect(refs).toEqual([['region', 'core/select'], ['tabs', 'core/tabs']]);
    const groups = buildDesignComponentCatalog(extractComponentsManifest({ brandId: 'dce6-cloud-console', fixtureHtml }));
    expect(recognizeDesignComponents(PAGE, groups, { strictness: 'declared' }).added).toBe(0);
  });

  it('falls back to derived groups for a bundled design system', () => {
    const bundled = extractComponentsManifest({ brandId: 'dce6-cloud-console', fixtureHtml });
    const groupCatalog = buildDesignComponentCatalog(bundled);
    const result = recognizeDesignComponents(PAGE, groupCatalog);
    const refs = new Set(result.elements.map((entry) => entry.ref));
    expect(refs.has('dce6-cloud-console/buttons')).toBe(true);
    expect(refs.has('dce6-cloud-console/badges')).toBe(true);
    expect(result.annotatedHtml).toContain('data-od-component="dce6-cloud-console/buttons"');
  });

  it('builds host-resolvable DOM path selectors', () => {
    const result = recognizeDesignComponents('<html><body><div><p>a</p><button class="btn">b</button></div></body></html>', catalog);
    const button = result.elements.find((entry) => entry.ref === 'core/button')!;
    expect(domPathSelector(button.element)).toBe('body > div:nth-child(1) > button:nth-child(2)');
  });
});
