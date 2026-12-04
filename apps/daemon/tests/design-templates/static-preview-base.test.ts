// H3 — package HTML served through the static route must resolve its relative
// assets (`../tokens.css`, `./app-shell.css`, `assets/logo/x.svg`) INSIDE the
// package: the dce6 pages ship a `<base href>` pointing at the F14h hidden
// project route, which a locally installed package does not have, so the
// picker thumbnails rendered as bare HTML. The route rewrites (or inserts)
// `<base>` to its own directory on the static route.

import type http from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startServer } from '../../src/server.js';
import { rewriteDesignSystemPreviewBase } from '../../src/design-systems/preview-base.js';

const DS_DIR_ID = 'dce6-h3-static-base';
const DS_ID = `user:${DS_DIR_ID}`;
const STATIC = `/api/design-systems/${encodeURIComponent(DS_ID)}/static`;

function installUserDesignSystem(): void {
  const root = path.join(process.env.OD_DATA_DIR!, 'design-systems', DS_DIR_ID);
  mkdirSync(path.join(root, 'preview', 'components', 'core'), { recursive: true });
  mkdirSync(path.join(root, 'assets', 'logo'), { recursive: true });
  writeFileSync(path.join(root, 'metadata.json'), JSON.stringify({ title: 'dce6 static base', status: 'published' }));
  writeFileSync(path.join(root, 'DESIGN.md'), '# dce6\n\n> Category: Imported\n> Console brand.\n\nBlue.\n');
  writeFileSync(path.join(root, 'tokens.css'), ':root { --accent: #226BDB; }\n');
  writeFileSync(path.join(root, 'icons.css'), '.i-plus::before { content: "+"; }\n');
  writeFileSync(path.join(root, 'assets', 'logo', 'cube.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(path.join(root, 'preview', 'app-shell.css'), '.topbar{}');
  writeFileSync(path.join(root, 'preview', 'app-create.html'), `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<base href="/api/projects/ds-${DS_DIR_ID}/raw/preview/">
<title>DCE · 创建命名空间</title>
<link rel="stylesheet" href="../tokens.css" />
<link rel="stylesheet" href="../icons.css" />
<link rel="stylesheet" href="./app-shell.css" />
</head><body><header data-od-id="topbar"><img src="../assets/logo/cube.svg"></header><main data-od-id="main"><h1>创建命名空间</h1></main></body></html>`);
  writeFileSync(path.join(root, 'preview', 'app.html'), '<!doctype html><html><head><title>列表</title><link rel="stylesheet" href="../tokens.css"></head><body><main data-od-id="main"></main></body></html>');
  writeFileSync(path.join(root, 'preview', 'components', 'core', 'button.html'), '<!doctype html><html><head><title>按钮</title><link rel="stylesheet" href="../../../tokens.css"></head><body><button class="btn">x</button></body></html>');
  writeFileSync(path.join(root, 'components.manifest.json'), JSON.stringify({
    schemaVersion: 'od-components-manifest/v1', brandId: DS_DIR_ID, source: { componentsHtml: 'components.html' },
    fixture: { styleBlockCount: 0, selectorCount: 0, classCount: 0, elementCount: 0 },
    tokens: { declared: [], referenced: [], unusedDeclared: [], undeclaredReferenced: [] }, selectors: [], classes: [], elements: [], groups: [],
    components: [{ name: 'button', tag: 'dao-button', lib: 'core', page: 'preview/components/core/button.html' }],
  }));
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 'od-design-system-project/v1', id: DS_DIR_ID, name: 'dce6 static base', category: 'Imported',
    source: { type: 'local', path: '/tmp/dce6' }, files: { design: 'DESIGN.md', tokens: 'tokens.css' }, assetsDir: 'assets',
    componentsManifest: 'components.manifest.json',
    preview: { dir: 'preview', pages: [{ path: 'preview/app-create.html', role: 'app:create', title: 'App Preview — 创建表单' }] },
  }, null, 2));
}

describe('rewriteDesignSystemPreviewBase (pure)', () => {
  it('replaces an existing <base> and inserts one when missing, right after <head>', () => {
    const replaced = rewriteDesignSystemPreviewBase('<html><head><base href="/api/projects/ds-x/raw/preview/"><title>t</title></head><body></body></html>', '/api/design-systems/x/static/preview/');
    expect(replaced).toBe('<html><head><base href="/api/design-systems/x/static/preview/"><title>t</title></head><body></body></html>');
    const inserted = rewriteDesignSystemPreviewBase('<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body></body></html>', '/api/design-systems/x/static/preview/');
    expect(inserted).toBe('<!doctype html><html><head><base href="/api/design-systems/x/static/preview/"><meta charset="utf-8"><title>t</title></head><body></body></html>');
    // A page without <head> still gets one; a `<base>` inside a comment or <style> is not the document's.
    expect(rewriteDesignSystemPreviewBase('<html><body>x</body></html>', '/s/')).toContain('<head><base href="/s/"></head>');
    const commented = '<html><head><!-- <base href="/nope/"> --><style>a{content:"<base href=/nope/>"}</style></head><body></body></html>';
    expect(rewriteDesignSystemPreviewBase(commented, '/s/')).toContain('<head><base href="/s/"><!-- <base href="/nope/"> -->');
  });

  it('escapes the href', () => {
    expect(rewriteDesignSystemPreviewBase('<html><head></head></html>', '/a"b/')).toContain('<base href="/a&quot;b/">');
  });
});

describe.skipIf(process.platform === 'win32')('design-system static route serves package HTML with an in-package <base>', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    installUserDesignSystem();
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  }, 120_000);
  afterAll(async () => { await new Promise<void>((resolve) => server?.close(() => resolve())); });

  it('rewrites the F14h project <base> to the static route directory and every relative asset then resolves', async () => {
    const page = await fetch(`${baseUrl}${STATIC}/preview/app-create.html`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`<base href="${STATIC}/preview/">`);
    expect(html).not.toContain('/api/projects/ds-');
    expect(html).toContain('<link rel="stylesheet" href="../tokens.css" />');
    // Resolve exactly as the browser would against that base and fetch each.
    const base = new URL(`${STATIC}/preview/`, baseUrl);
    for (const rel of ['../tokens.css', '../icons.css', './app-shell.css', '../assets/logo/cube.svg']) {
      const resolved = new URL(rel, base);
      expect(resolved.pathname.startsWith(`${STATIC}/`)).toBe(true);
      const asset = await fetch(resolved);
      expect(asset.status, rel).toBe(200);
    }
  });

  it('inserts a <base> on a page without one, including H2 component preview pages', async () => {
    const list = await (await fetch(`${baseUrl}${STATIC}/preview/app.html`)).text();
    expect(list).toContain(`<head><base href="${STATIC}/preview/">`);
    const button = await (await fetch(`${baseUrl}${STATIC}/preview/components/core/button.html`)).text();
    expect(button).toContain(`<base href="${STATIC}/preview/components/core/">`);
    expect((await fetch(new URL('../../../tokens.css', new URL(`${STATIC}/preview/components/core/`, baseUrl)))).status).toBe(200);
  });

  it('leaves non-HTML bytes untouched', async () => {
    const css = await (await fetch(`${baseUrl}${STATIC}/tokens.css`)).text();
    expect(css).toBe(':root { --accent: #226BDB; }\n');
  });
});
