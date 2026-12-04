// H6 — `GET /api/projects/:id/components` and `GET /api/projects/:id/dev-handoff`
// against a real daemon: a dce6-style design system, two marked pages, a
// written spec. The archive's DESIGN-HANDOFF.md carries the same facts.

import type http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import type { DevHandoffBundle, ProjectComponentMapResponse } from '@open-design/contracts';

import { startServer } from '../../src/server.js';
import { APPROVE_PAGE, APPROVE_PAGE_HTML, ORDER_PAGE, ORDER_PAGE_HTML, buildDaemonFixtureSpec } from '../project-spec/fixture.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-components/', import.meta.url));
const DS_DIR_ID = 'dce6-h6-handoff';
const DS_ID = `user:${DS_DIR_ID}`;

function installUserDesignSystem(): void {
  const root = path.join(process.env.OD_DATA_DIR!, 'design-systems', DS_DIR_ID);
  mkdirSync(path.join(root, 'preview', 'components', 'core'), { recursive: true });
  writeFileSync(path.join(root, 'metadata.json'), JSON.stringify({ title: 'dce6 cloud console', status: 'published' }));
  writeFileSync(path.join(root, 'DESIGN.md'), '# dce6 cloud console\n\n> Category: Imported\n> Console brand.\n\nBlue console.\n');
  writeFileSync(path.join(root, 'tokens.css'), ':root { --accent: #226BDB; --fg: #333333; --fg-2: var(--fg); --space-4: 16px; }\n');
  writeFileSync(path.join(root, 'components.html'), readFileSync(`${FIXTURE_DIR}dce6.components.html`, 'utf8'));
  // The owner's repository carries each lib's llms.txt; give every lib one, as the real manifest does.
  const componentsManifest = JSON.parse(readFileSync(`${FIXTURE_DIR}dce6.components.manifest.json`, 'utf8')) as { libs: Array<{ docs: string; llms?: string }> };
  for (const lib of componentsManifest.libs) lib.llms = `${lib.docs}/llms.txt`;
  writeFileSync(path.join(root, 'components.manifest.json'), JSON.stringify(componentsManifest, null, 2));
  writeFileSync(path.join(root, 'preview', 'components', 'core', 'button.html'), '<!doctype html><html><body><button class="btn">Button</button></body></html>');
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 'od-design-system-project/v1', id: DS_DIR_ID, name: 'dce6 cloud console', category: 'Imported',
    source: { type: 'local', path: '/tmp/dce6' }, files: { design: 'DESIGN.md', tokens: 'tokens.css', components: 'components.html' },
    componentsManifest: 'components.manifest.json',
  }, null, 2));
}

async function json<T>(resp: Response): Promise<T> {
  if (!resp.ok) throw new Error(`${resp.status} ${await resp.text()}`);
  return (await resp.json()) as T;
}

describe('developer handoff routes', () => {
  let server: http.Server;
  let baseUrl: string;
  let projectId: string;
  let plainProjectId: string;

  beforeAll(async () => {
    installUserDesignSystem();
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
    const post = (url: string, body: unknown) => fetch(`${baseUrl}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    projectId = `h6-handoff-${Date.now()}`;
    await json(await post('/api/projects', { id: projectId, name: 'H6 console', designSystemId: DS_ID }));
    await json(await post(`/api/projects/${projectId}/files`, { name: ORDER_PAGE, content: ORDER_PAGE_HTML }));
    await json(await post(`/api/projects/${projectId}/files`, { name: APPROVE_PAGE, content: APPROVE_PAGE_HTML }));
    await json(await post(`/api/projects/${projectId}/files`, { name: 'frames/device-frame.html', content: '<html><body><button data-od-component="core/button">wrapper</button></body></html>' }));
    await json(await post(`/api/projects/${projectId}/files`, { name: 'styles.css', content: ':root{--accent:#226BDB}' }));
    // The spec is written by the merger in production; the daemon-owned file is seeded on disk here.
    const spec = buildDaemonFixtureSpec({ projectId, versionId: 'a'.repeat(40), flowSourceDigest: 'digest-1', orderNodeId: 'n1', approveNodeId: 'n2' });
    const docs = path.join(process.env.OD_DATA_DIR!, 'projects', projectId, 'docs');
    mkdirSync(docs, { recursive: true });
    writeFileSync(path.join(docs, 'project.spec.json'), JSON.stringify(spec, null, 2));

    plainProjectId = `h6-plain-${Date.now()}`;
    await json(await post('/api/projects', { id: plainProjectId, name: 'plain' }));
    await json(await post(`/api/projects/${plainProjectId}/files`, { name: 'index.html', content: '<html><body><button data-od-component="core/button" data-od-id="go">go</button></body></html>' }));
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('maps every component the project uses with design-system names, per page, skipping frame wrappers', async () => {
    const map = await json<ProjectComponentMapResponse>(await fetch(`${baseUrl}/api/projects/${projectId}/components`));
    expect(map).toMatchObject({ version: 1, projectId, designSystemId: DS_ID, total: 4, skipped: [] });
    expect(map.pages).toEqual([APPROVE_PAGE, ORDER_PAGE]);
    expect(map.libs[0]).toMatchObject({ id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000', llmsUrl: 'http://192.0.2.100:30000/llms.txt' });
    const button = map.components.find((component) => component.ref === 'core/button')!;
    expect(button).toMatchObject({
      displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button', known: true, count: 2,
      previewPage: 'preview/components/core/button.html',
      previewUrl: `/api/design-systems/${encodeURIComponent(DS_ID)}/static/preview/components/core/button.html`,
      llmsUrl: 'http://192.0.2.100:30000/llms.txt',
    });
    expect(button.pages).toEqual([{ file: ORDER_PAGE, count: 2, elementIds: ['approve-btn', 'agree-btn'] }]);
    expect(map.components.map((component) => component.ref)).toEqual(['core/button', 'core/select', 'core/drawer']);
    // No code path anywhere in the response.
    expect(JSON.stringify(map)).not.toMatch(/src\//);
  });

  it('assembles the one-read bundle: pages with conformance, spec, tokens, components', async () => {
    const bundle = await json<DevHandoffBundle>(await fetch(`${baseUrl}/api/projects/${projectId}/dev-handoff`));
    expect(bundle).toMatchObject({ version: 1, projectId, projectName: 'H6 console', designSystem: { id: DS_ID, title: 'dce6 cloud console' } });
    expect(bundle.files).toEqual(expect.arrayContaining([ORDER_PAGE, APPROVE_PAGE, 'styles.css', 'docs/project.spec.json']));
    expect(bundle.pages.map((page) => page.file)).toEqual([APPROVE_PAGE, ORDER_PAGE]);
    const order = bundle.pages.find((page) => page.file === ORDER_PAGE)!;
    expect(order).toMatchObject({ title: '订单列表', componentCount: 4, specScreenId: 'screen.order-list', screenshot: null });
    expect(order.conformance).toMatchObject({ ok: expect.any(Boolean), issueCount: expect.any(Number) });
    expect(bundle.spec?.screens.map((screen) => screen.id)).toEqual(['screen.order-list', 'screen.approve']);
    expect(bundle.tokens).toEqual(expect.arrayContaining([
      { name: '--accent', value: '#226BDB', category: 'color' },
      { name: '--fg-2', value: 'var(--fg)', resolved: '#333333', category: 'color' },
      { name: '--space-4', value: '16px', category: 'spacing' },
    ]));
    expect(bundle.tokensCss).toContain('--accent: #226BDB');
    expect(bundle.conformance).toMatchObject({ checked: 2 });
    expect(bundle.components.map((component) => component.ref)).toEqual(['core/button', 'core/select', 'core/drawer']);
    expect(bundle.libs).toEqual([expect.objectContaining({ id: 'core', llmsUrl: 'http://192.0.2.100:30000/llms.txt' })]);
    expect(bundle.components.every((component) => component.llmsUrl === 'http://192.0.2.100:30000/llms.txt')).toBe(true);
    // #88: pages with no Flow capture are named rather than left out silently.
    expect(bundle.skipped).toEqual([{ file: APPROVE_PAGE, reason: 'no-screenshot' }, { file: ORDER_PAGE, reason: 'no-screenshot' }]);
    expect(bundle.sources?.files).toEqual(expect.arrayContaining([ORDER_PAGE, APPROVE_PAGE, 'styles.css']));
  });

  it('folds the same facts into the exported archive pair', async () => {
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/archive`);
    expect(resp.status).toBe(200);
    const zip = await JSZip.loadAsync(Buffer.from(await resp.arrayBuffer()));
    const handoff = await zip.file('DESIGN-HANDOFF.md')!.async('string');
    expect(handoff).toContain('## Design system components used');
    expect(handoff).toContain('| `core/button` | dao-style | 按钮 | `dao-button` | 2 |');
    expect(handoff).toContain('- Library `core`: dao-style — docs http://192.0.2.100:30000 — LLM docs http://192.0.2.100:30000/llms.txt (read this first)');
    expect(handoff).toContain('## Design tokens');
    expect(handoff).toContain('## Requirement spec');
    const manifest = JSON.parse(await zip.file('DESIGN-MANIFEST.json')!.async('string')) as Record<string, unknown>;
    expect(manifest.designSystem).toEqual({ id: DS_ID, title: 'dce6 cloud console' });
    expect((manifest.components as Array<{ ref: string }>).map((component) => component.ref)).toContain('core/button');
    expect(manifest.components).toEqual(expect.arrayContaining([expect.objectContaining({ ref: 'core/button', llmsUrl: 'http://192.0.2.100:30000/llms.txt' })]));
  });

  it('still answers for a project without a design system, naming raw refs and no tokens', async () => {
    const map = await json<ProjectComponentMapResponse>(await fetch(`${baseUrl}/api/projects/${plainProjectId}/components`));
    expect(map.designSystemId).toBeNull();
    expect(map.components).toEqual([expect.objectContaining({ ref: 'core/button', displayName: 'button', libDisplayName: 'core', known: false, count: 1 })]);
    const bundle = await json<DevHandoffBundle>(await fetch(`${baseUrl}/api/projects/${plainProjectId}/dev-handoff`));
    expect(bundle.designSystem).toBeNull();
    expect(bundle.tokens).toEqual([]);
    expect(bundle.conformance).toBeNull();
    expect(bundle.spec).toBeNull();
    expect(bundle.pages[0]).toMatchObject({ file: 'index.html', role: 'entry', conformance: null });
    const missing = await fetch(`${baseUrl}/api/projects/nope-${Date.now()}/dev-handoff`);
    expect(missing.status).toBe(404);
  });
});
