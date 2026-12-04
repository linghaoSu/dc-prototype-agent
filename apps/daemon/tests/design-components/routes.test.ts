import type http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnnotatePageComponentsResponse, PageComponentsResponse } from '@open-design/contracts';

import { startServer } from '../../src/server.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-components/', import.meta.url));
const DS_DIR_ID = 'dce6-h2-route';
const DS_ID = `user:${DS_DIR_ID}`;

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>集群</title></head>
<body>
<main data-od-id="page">
  <button class="btn b-primary" data-od-id="create" data-od-component="core/button">创建</button>
  <button class="btn b-tertiary" data-od-id="refresh">刷新</button>
  <input class="input" data-od-id="search">
  <span class="tag" data-od-id="state">Running</span>
</main>
</body></html>`;

function installUserDesignSystem(): void {
  const root = path.join(process.env.OD_DATA_DIR!, 'design-systems', DS_DIR_ID);
  mkdirSync(path.join(root, 'preview', 'components', 'core'), { recursive: true });
  writeFileSync(path.join(root, 'metadata.json'), JSON.stringify({ title: 'dce6 cloud console', status: 'published' }));
  writeFileSync(path.join(root, 'DESIGN.md'), '# dce6 cloud console\n\n> Category: Imported\n> Console brand.\n\nBlue console.\n');
  writeFileSync(path.join(root, 'tokens.css'), ':root { --accent: #226BDB; }\n');
  writeFileSync(path.join(root, 'components.html'), readFileSync(`${FIXTURE_DIR}dce6.components.html`, 'utf8'));
  writeFileSync(path.join(root, 'components.manifest.json'), readFileSync(`${FIXTURE_DIR}dce6.components.manifest.json`, 'utf8'));
  writeFileSync(path.join(root, 'preview', 'components', 'core', 'button.html'), '<!doctype html><html><head><link rel="stylesheet" href="../../../tokens.css"></head><body><button class="btn">Button</button></body></html>');
  // Named only by components.manifest.json (`page`), not by manifest.json's preview index.
  writeFileSync(path.join(root, 'preview', 'components', 'core', 'tag.html'), '<!doctype html><html><body><span class="tag">Tag</span></body></html>');
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 'od-design-system-project/v1',
    id: DS_DIR_ID,
    name: 'dce6 cloud console',
    category: 'Imported',
    source: { type: 'local', path: '/tmp/dce6' },
    files: { design: 'DESIGN.md', tokens: 'tokens.css', components: 'components.html' },
    componentsManifest: 'components.manifest.json',
    preview: { dir: 'preview', pages: [{ path: 'preview/components/core/button.html', title: 'Button' }] },
  }, null, 2));
}

describe('page component routes', () => {
  let server: http.Server;
  let baseUrl: string;
  let projectId: string;

  beforeAll(async () => {
    installUserDesignSystem();
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
    const id = `h2-components-${Date.now()}`;
    const created = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name: id, designSystemId: DS_ID }),
    });
    if (created.status !== 200) throw new Error(`create failed: ${created.status} ${await created.text()}`);
    const body = (await created.json()) as { project: { id: string; designSystemId: string | null } };
    expect(body.project.designSystemId).toBe(DS_ID);
    projectId = body.project.id;
    const wrote = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'clusters.html', content: PAGE }),
    });
    expect(wrote.status).toBe(200);
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('lists only the authored marks before annotation, with designer names from the catalogue', async () => {
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/files/clusters.html/components`);
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as PageComponentsResponse;
    expect(body).toMatchObject({ file: 'clusters.html', designSystemId: DS_ID, total: 1 });
    expect(body.libs).toEqual([{ id: 'core', displayName: 'dao-style', gitlab: 'example-org/dao-style', docsUrl: 'http://192.0.2.100:30000' }]);
    expect(body.components).toHaveLength(1);
    expect(body.components[0]).toMatchObject({
      ref: 'core/button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button', count: 1, known: true,
      docsUrl: 'http://192.0.2.100:30000',
    });
    // A bearer preview scope, so the sandboxed card frame loads it without credentials.
    expect(body.components[0]!.previewUrl).toMatch(new RegExp(`^/api/design-systems/${encodeURIComponent(DS_ID).replace(/[%]/g, '%')}/preview/[A-Za-z0-9_-]{8,}/preview/components/core/button\\.html$`));
    expect((await fetch(`${baseUrl}${body.components[0]!.previewUrl}`)).status).toBe(200);
    expect(body.components[0]!.elements).toEqual([{ odId: 'create', selector: 'body > main:nth-child(1) > button:nth-child(1)' }]);
  });

  it('serves the preview page and its relative assets through the path-style static route', async () => {
    const page = await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/preview/components/core/button.html`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('../../../tokens.css');
    expect(page.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(page.headers.get('content-security-policy')).toContain("base-uri 'self'");
    const tokens = await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/tokens.css`);
    expect(tokens.status).toBe(200);
    expect(await tokens.text()).toContain('--accent');
    expect(tokens.headers.get('content-security-policy')).toBeNull();
    // A component's `page` from components.manifest.json is served even when manifest.json's preview index omits it.
    const tagPage = await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/preview/components/core/tag.html`);
    expect(tagPage.status).toBe(200);
    // Package files the manifest never names stay out of reach.
    writeFileSync(path.join(process.env.OD_DATA_DIR!, 'design-systems', DS_DIR_ID, 'preview', 'secret.html'), '<p>no</p>');
    const undeclared = await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/preview/secret.html`);
    expect(undeclared.status).toBe(404);
    const outside = await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/../manifest.json`);
    expect(outside.status).toBe(404);
  });

  it('annotates the page in place and then lists every instance', async () => {
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/files/clusters.html/components/annotate`, { method: 'POST' });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as AnnotatePageComponentsResponse;
    expect(body).toMatchObject({ file: 'clusters.html', added: 3, existing: 1, total: 4, written: true });
    // The rewrite is on the page's version timeline.
    expect(body.version).toMatchObject({ source: 'manual', label: 'Recognize components' });
    const versions = (await (await fetch(`${baseUrl}/api/projects/${projectId}/files/clusters.html/versions`)).json()) as { versions: Array<{ source: string }> };
    expect(versions.versions.length).toBeGreaterThanOrEqual(1);
    expect(body.components.map((component) => [component.ref, component.count])).toEqual([
      ['core/button', 2], ['core/input', 1], ['core/tag', 1],
    ]);

    const raw = await fetch(`${baseUrl}/api/projects/${projectId}/files/clusters.html`);
    const html = await raw.text();
    expect(html).toContain('<button data-od-component="core/button" class="btn b-tertiary" data-od-id="refresh">');
    expect(html).toContain('<span data-od-component="core/tag" class="tag" data-od-id="state">');
    expect(html.replace(/ data-od-component="[^"]+"/g, '')).toBe(PAGE.replace(/ data-od-component="[^"]+"/g, ''));

    const again = await fetch(`${baseUrl}/api/projects/${projectId}/files/clusters.html/components/annotate`, { method: 'POST' });
    expect((await again.json()) as AnnotatePageComponentsResponse).toMatchObject({ added: 0, existing: 4, written: false });

    const listed = (await (await fetch(`${baseUrl}/api/projects/${projectId}/files/clusters.html/components`)).json()) as PageComponentsResponse;
    expect(listed.total).toBe(4);
    expect(listed.components.find((component) => component.ref === 'core/input')).toMatchObject({ displayName: '输入控件', count: 1 });
  });

  it('refuses non-HTML files and unknown files', async () => {
    await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'notes.md', content: '# hi' }),
    });
    const md = await fetch(`${baseUrl}/api/projects/${projectId}/files/notes.md/components`);
    expect(md.status).toBe(400);
    const missing = await fetch(`${baseUrl}/api/projects/${projectId}/files/nope.html/components`);
    expect(missing.status).toBe(404);
  });

  it('reports no components for a project without a design system, and refuses to annotate', async () => {
    const id = `h2-no-ds-${Date.now()}`;
    const created = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, name: id }),
    });
    const plain = ((await created.json()) as { project: { id: string } }).project.id;
    await fetch(`${baseUrl}/api/projects/${plain}/files`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'index.html', content: PAGE }),
    });
    const listed = (await (await fetch(`${baseUrl}/api/projects/${plain}/files/index.html/components`)).json()) as PageComponentsResponse;
    expect(listed.designSystemId).toBeNull();
    // The authored mark is still reported, with the raw ids as names.
    expect(listed.components).toEqual([expect.objectContaining({ ref: 'core/button', displayName: 'button', libDisplayName: 'core', known: false })]);
    const annotate = await fetch(`${baseUrl}/api/projects/${plain}/files/index.html/components/annotate`, { method: 'POST' });
    expect(annotate.status).toBe(409);
  });
});
