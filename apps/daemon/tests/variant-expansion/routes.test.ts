// H5 V1 — variant expansion routes on the real daemon: axis discovery on the
// dce6 alert-policy list page, the pruned plan, a per-variant conformance
// report, the deterministic "promote to page state" rewrite, and the gates
// (read authority, revoked mirror 404, non-HTML 400).

import type http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VariantAxesResponse, VariantPlanResponse, VariantsIndexResponse } from '@open-design/contracts';

import { startServer } from '../../src/server.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-templates/dce6/preview/', import.meta.url));
const DS_DIR_ID = 'dce6-h5-variants';
const DS_ID = `user:${DS_DIR_ID}`;
const LIST_PAGE = readFileSync(path.join(FIXTURE_DIR, 'app.html'), 'utf8');

function installUserDesignSystem(): void {
  const root = path.join(process.env.OD_DATA_DIR!, 'design-systems', DS_DIR_ID);
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'metadata.json'), JSON.stringify({ title: 'dce6 variants', status: 'published' }));
  writeFileSync(path.join(root, 'DESIGN.md'), '# dce6\n\n> Category: Imported\n> Console brand.\n\nBlue.\n');
  writeFileSync(path.join(root, 'tokens.css'), ':root { --accent: #226BDB; --bg: #ffffff; --fg: #1f2329; }\n');
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 'od-design-system-project/v1', id: DS_DIR_ID, name: 'dce6 variants', category: 'Imported',
    source: { type: 'local', path: '/tmp/dce6' }, files: { design: 'DESIGN.md', tokens: 'tokens.css' },
  }, null, 2));
}

describe.skipIf(process.platform === 'win32')('variant expansion routes (real daemon)', () => {
  let server: http.Server;
  let baseUrl: string;
  let projectId: string;

  async function createProject(id: string, metadata?: Record<string, unknown>, designSystemId: string | null = DS_ID): Promise<void> {
    const res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, name: id, designSystemId, ...(metadata ? { metadata } : {}) }),
    });
    if (res.status !== 200) throw new Error(`create failed: ${res.status} ${await res.text()}`);
  }
  async function writeFile(id: string, name: string, content: string): Promise<void> {
    const res = await fetch(`${baseUrl}/api/projects/${id}/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, content }) });
    if (res.status !== 200) throw new Error(`write failed: ${res.status} ${await res.text()}`);
  }
  const url = (id: string, file: string, tail = '') => `${baseUrl}/api/projects/${id}/files/${file}/variants${tail}`;

  beforeAll(async () => {
    installUserDesignSystem();
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
    projectId = `h5-variants-${randomUUID().slice(0, 8)}`;
    await createProject(projectId);
    await writeFile(projectId, 'policies.html', LIST_PAGE);
  }, 120_000);

  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  it('discovers the dce6 list page axes: card tabs and the toolbar dropdowns, in designer words', async () => {
    const res = await fetch(url(projectId, 'policies.html', '/axes'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as VariantAxesResponse;
    expect(body.file).toBe('policies.html');
    expect(body.axes.map((axis) => axis.label)).toEqual(['告警策略分类', '集群', '命名空间', '10 条 / 页']);
    const tabs = body.axes[0]!;
    expect(tabs.values.map((value) => value.label)).toEqual(['告警策略', '内置告警策略', '告警模版']);
    expect(tabs.elementId).toBe('policy-tabs');
    expect(body.pageStates).toEqual([]);
  });

  it('plans the grid for chosen values and reports overflow as groups', async () => {
    const axes = ((await (await fetch(url(projectId, 'policies.html', '/axes'))).json()) as VariantAxesResponse).axes;
    const [tabs, cluster] = axes;
    const plan = await fetch(url(projectId, 'policies.html', '/plan'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ axes: [{ id: tabs!.id, values: tabs!.values.map((v) => v.id) }, { id: cluster!.id, values: cluster!.values.slice(0, 2).map((v) => v.id) }] }),
    });
    expect(plan.status).toBe(200);
    const body = (await plan.json()) as VariantPlanResponse;
    expect(body.variants).toHaveLength(6);
    expect(body.layout).toEqual({ rowsAxis: tabs!.id, colsAxis: cluster!.id });
    expect(body.variants[0]).toMatchObject({ apply: 'dom', label: '告警策略 · 全部集群' });
    expect(body.variants[0]!.ops).toHaveLength(2);
    expect(body.overflow).toBeUndefined();

    const capped = (await (await fetch(url(projectId, 'policies.html', '/plan'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ axes: [{ id: tabs!.id, values: tabs!.values.map((v) => v.id) }, { id: cluster!.id, values: cluster!.values.map((v) => v.id) }], limits: { variants: 8 } }),
    })).json()) as VariantPlanResponse;
    expect(capped.variants).toHaveLength(12);
    expect(capped.overflow).toEqual({ total: 12, cap: 8, suggestion: 'group' });
    expect(capped.groups!.map((group) => group.variants.length)).toEqual([4, 4, 4]);

    const bad = await fetch(url(projectId, 'policies.html', '/plan'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ axes: 'nope' }) });
    expect(bad.status).toBe(400);
  });

  it('checks a variant DOM against the project design system (H1) and refuses bad input', async () => {
    const variantHtml = '<!doctype html><html><head><style>:root{--accent:#226BDB;--bg:#ffffff;--fg:#1f2329}.x{color:#ff00aa}</style></head><body><main data-od-id="main"><span class="x">off-token</span></main></body></html>';
    const res = await fetch(url(projectId, 'policies.html', '/check'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'tabs:builtin', html: variantHtml }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; report: { summary: { ok: boolean; issueCount: number }; file?: string } | null };
    expect(body.state).toBe('tabs:builtin');
    expect(body.report).not.toBeNull();
    expect(body.report!.summary.issueCount).toBeGreaterThan(0);
    expect(body.report!.file).toBe('policies.html?od-state=tabs:builtin');

    expect((await fetch(url(projectId, 'policies.html', '/check'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: 'bad state!', html: '<p/>' }) })).status).toBe(400);
    expect((await fetch(url(projectId, 'policies.html', '/check'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: 'ok' }) })).status).toBe(400);
  });

  it('promotes variants into a replayable page state, records them in the sidecar, and lists them', async () => {
    const id = `h5-promote-${randomUUID().slice(0, 8)}`;
    await createProject(id);
    await writeFile(id, 'list.html', '<!doctype html><html><head><title>t</title></head><body><label for="d">数据量</label><select id="d"><option value="empty">空</option><option value="many">多</option></select><main data-od-id="main"></main></body></html>');
    const before = (await (await fetch(url(id, 'list.html'))).json()) as VariantsIndexResponse;
    expect(before.index).toBeNull();
    expect(before.discoveredStates).toEqual([]);

    const promote = await fetch(url(id, 'list.html', '/promote'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ states: [{ state: 'data:empty', label: '空', axes: { d: 'empty' }, ops: [{ kind: 'select', selector: '#d', value: 'empty' }] }] }),
    });
    expect(promote.status, await promote.clone().text()).toBe(200);
    const promoted = (await promote.json()) as { written: boolean; states: Array<{ state: string; source: string }> };
    expect(promoted.written).toBe(true);
    expect(promoted.states).toEqual([expect.objectContaining({ state: 'data:empty', source: 'promoted' })]);

    const html = await (await fetch(`${baseUrl}/api/projects/${id}/files/list.html`)).text();
    expect(html).toContain('<script data-od-variant-states>');
    expect(html).toContain('case "data:empty":');
    // Flow edge discovery reads `data-od-state` as "the region's state"; promotion must not write it on <body>.
    expect(html).not.toContain('data-od-state=');

    const after = (await (await fetch(url(id, 'list.html'))).json()) as VariantsIndexResponse;
    expect(after.discoveredStates).toEqual(['data:empty']);
    expect(after.index?.states[0]).toMatchObject({ state: 'data:empty', source: 'promoted' });
    // The promoted state now shows up as a page-state axis for the next expansion.
    expect(after.axes[0]).toMatchObject({ source: 'page-state', values: [{ id: 'data:empty', apply: 'od-state' }] });

    // A second promotion merges rather than clobbering.
    await fetch(url(id, 'list.html', '/promote'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ states: [{ state: 'data:many', ops: [{ kind: 'select', selector: '#d', value: 'many' }] }] }) });
    const merged = await (await fetch(`${baseUrl}/api/projects/${id}/files/list.html`)).text();
    expect(merged.match(/data-od-variant-states/g)).toHaveLength(1);
    expect(merged).toContain('case "data:empty": case "data:many":');
  });

  it('refuses a revoked team mirror (404), a non-page (400) and an unknown project (404)', async () => {
    const revoked = `h5-revoked-${randomUUID().slice(0, 8)}`;
    await createProject(revoked, { teamMirrorRevokedAt: Date.now() });
    await writeFile(revoked, 'page.html', '<html><body><main data-od-id="m"></main></body></html>');
    expect((await fetch(url(revoked, 'page.html', '/axes'))).status).toBe(404);
    // The variants matcher only takes HTML; a stylesheet path falls through to the plain file reader (no such file).
    await writeFile(projectId, 'style.css', 'body{}');
    expect([400, 404]).toContain((await fetch(`${baseUrl}/api/projects/${projectId}/files/style.css/variants/axes`)).status);
    expect((await fetch(url('does-not-exist', 'page.html', '/axes'))).status).toBe(404);
  });
});
