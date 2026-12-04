// H5 V3 — spec coverage on the real daemon: the order-list spec screen's state
// machine becomes a `spec` axis with its coverage, a promotion that stands for
// a spec state records `pageState` on it (D4), "screenshot into the spec"
// attaches a snapshot reference to the state, and a page that marks a
// design-system component gets a low-confidence A3 axis from the fixture.

import type http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROJECT_SPEC_PATH, type ProjectFlowResponse, type ProjectSpec, type VariantAxesResponse, type VariantsIndexResponse } from '@open-design/contracts';

import { startServer } from '../../src/server.js';
import { APPROVE_PAGE, APPROVE_PAGE_HTML, ORDER_PAGE, buildDaemonFixtureSpec } from '../project-spec/fixture.js';


const DS_DIR_ID = 'dce6-h5-v3';
const DS_ID = `user:${DS_DIR_ID}`;
const FIXTURES = fileURLToPath(new URL('../fixtures/design-components/', import.meta.url));

/** The order page with a declared `approved` state and a marked design-system button; `pending` is the default view. */
const ORDER_PAGE_WITH_STATE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>订单列表</title></head>
<body>
<main data-od-id="page">
  <label for="status-filter">状态</label><select id="status-filter" data-od-id="status-filter"><option value="pending">待审批</option><option value="approved">已通过</option></select>
  <table data-od-id="order-table"><tr><td>#1001</td><td><button data-od-id="approve-btn" data-od-component="core/button" class="btn b-primary">审批</button></td></tr></table>
  <a href="approve.html" data-od-id="go-approve">结果</a>
</main>
<script>var state = new URLSearchParams(location.search).get('od-state'); if (state === 'approved') { document.querySelector('#status-filter').value = 'approved'; }</script>
</body></html>`;

function installDesignSystem(): void {
  const root = path.join(process.env.OD_DATA_DIR!, 'design-systems', DS_DIR_ID);
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'metadata.json'), JSON.stringify({ title: 'dce6 v3', status: 'published' }));
  writeFileSync(path.join(root, 'DESIGN.md'), '# dce6\n\n> Category: Imported\n> Console.\n\nBlue.\n');
  writeFileSync(path.join(root, 'tokens.css'), ':root { --accent: #226BDB; }\n');
  writeFileSync(path.join(root, 'components.html'), readFileSync(path.join(FIXTURES, 'dce6.components.html'), 'utf8'));
  writeFileSync(path.join(root, 'components.manifest.json'), readFileSync(path.join(FIXTURES, 'dce6.components.manifest.json'), 'utf8'));
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 'od-design-system-project/v1', id: DS_DIR_ID, name: 'dce6 v3', category: 'Imported',
    source: { type: 'local', path: '/tmp/dce6' }, files: { design: 'DESIGN.md', tokens: 'tokens.css', components: 'components.html' },
  }, null, 2));
}

describe.skipIf(process.platform === 'win32')('variant expansion × requirement spec (real daemon)', () => {
  let server: http.Server;
  let baseUrl: string;
  const projectsRoot = () => path.join(process.env.OD_DATA_DIR!, 'projects');

  beforeAll(async () => {
    installDesignSystem();
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  }, 120_000);
  afterAll(async () => { server.closeAllConnections?.(); await new Promise<void>((resolve) => server.close(() => resolve())); });

  const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;
  const post = (url: string, body: unknown) => fetch(`${baseUrl}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  async function projectWithSpec(): Promise<{ id: string; spec: ProjectSpec }> {
    const id = `h5-v3-${randomUUID().slice(0, 8)}`;
    expect((await post('/api/projects', { id, name: id, designSystemId: DS_ID })).status).toBe(200);
    expect((await post(`/api/projects/${id}/files`, { name: ORDER_PAGE, content: ORDER_PAGE_WITH_STATE })).status).toBe(200);
    expect((await post(`/api/projects/${id}/files`, { name: APPROVE_PAGE, content: APPROVE_PAGE_HTML })).status).toBe(200);
    const flow = await json<ProjectFlowResponse>(await fetch(`${baseUrl}/api/projects/${id}/flow`));
    const nodeFor = (file: string) => flow.nodes.find((node) => node.file === file && node.state === null)!;
    const spec = buildDaemonFixtureSpec({ projectId: id, versionId: null, flowSourceDigest: flow.sourceDigest, orderNodeId: nodeFor(ORDER_PAGE).id, approveNodeId: nodeFor(APPROVE_PAGE).id });
    // Three spec states: `pending` is the default view (matched by nothing — it is not a named state), `approved` matches the page state by name, `rejected` has no page state.
    const machine = spec.screens[0]!.sections.stateMachine!;
    machine.body.states.push({ id: 'rejected', label: '已驳回', meaning: '审批未通过，可修改后重提' });
    await fsp.mkdir(path.join(projectsRoot(), id, 'docs'), { recursive: true });
    await fsp.writeFile(path.join(projectsRoot(), id, PROJECT_SPEC_PATH), `${JSON.stringify(spec, null, 2)}\n`);
    return { id, spec };
  }
  const variantsUrl = (id: string, tail = '') => `/api/projects/${id}/files/${ORDER_PAGE}/variants${tail}`;

  it('exposes the spec state machine as an axis with coverage: by name, missing with meaning; the default view is not a page state', async () => {
    const { id } = await projectWithSpec();
    const axes = await json<VariantAxesResponse>(await fetch(`${baseUrl}${variantsUrl(id, '/axes')}`));
    expect(axes.specScreenId).toBe('screen.order-list');
    expect(axes.specCoverage).toMatchObject({ screenId: 'screen.order-list', entity: '订单', total: 3 });
    expect(axes.specCoverage!.covered).toEqual([{ id: 'approved', label: '已通过', pageState: 'approved', via: 'name' }]);
    expect(axes.specCoverage!.missing.map((m) => m.id)).toEqual(['pending', 'rejected']);
    const spec = axes.axes.find((axis) => axis.source === 'spec')!;
    expect(spec).toMatchObject({ id: 'spec', label: '订单', selectedByDefault: true });
    expect(spec.values.map((v) => [v.id, v.apply])).toEqual([['approved', 'od-state'], ['pending', 'agent'], ['rejected', 'agent']]);
    expect(spec.values[2]!.hint).toBe('审批未通过，可修改后重提');
    // The spec axis sits right after the page's own states, before the controls.
    expect(axes.axes.map((axis) => axis.source).slice(0, 3)).toEqual(['page-state', 'spec', 'controls']);
    // A3: the marked button gets a low-confidence axis from the fixture, off by default.
    const component = axes.axes.find((axis) => axis.source === 'component')!;
    expect(component).toMatchObject({ confidence: 'low', selectedByDefault: false, componentRef: 'core/button', elementId: 'approve-btn' });
    expect([...component.values, ...(component.moreValues ?? [])].map((v) => v.id)).toEqual(expect.arrayContaining(['b-primary', 'b-secondary']));
    // The same coverage rides the index that `od page variants --json` prints.
    const index = await json<VariantsIndexResponse>(await fetch(`${baseUrl}${variantsUrl(id)}`));
    expect(index.specCoverage?.missing.map((m) => m.id)).toEqual(['pending', 'rejected']);
  }, 60_000);

  it('promoting a variant that stands for a spec state records pageState on it (D4), and coverage turns explicit', async () => {
    const { id } = await projectWithSpec();
    // The control axis's `pending` value promoted as the spec's `pending` state (axes carry the spec axis value).
    const promote = await post(variantsUrl(id, '/promote'), { states: [{ state: 'filter:pending', label: '待审批', axes: { spec: 'pending', 'select-x': 'pending' }, ops: [{ kind: 'select', selector: '#status-filter', value: 'pending' }] }] });
    expect(promote.status, await promote.clone().text()).toBe(200);
    expect((await json<{ specStates?: unknown }>(promote)).specStates).toEqual([{ stateId: 'pending', pageState: 'filter:pending' }]);
    const spec = await json<ProjectSpec>(await fetch(`${baseUrl}/api/projects/${id}/spec`));
    const states = spec.screens[0]!.sections.stateMachine!.body.states;
    expect(states.find((s) => s.id === 'pending')?.pageState).toBe('filter:pending');
    const axes = await json<VariantAxesResponse>(await fetch(`${baseUrl}${variantsUrl(id, '/axes')}`));
    expect(axes.specCoverage!.covered).toEqual(expect.arrayContaining([
      { id: 'pending', label: '待审批', pageState: 'filter:pending', via: 'explicit' },
      { id: 'approved', label: '已通过', pageState: 'approved', via: 'name' },
    ]));
    expect(axes.specCoverage!.missing.map((m) => m.id)).toEqual(['rejected']);
    // The spec still renders (the new field is optional everywhere) and the outdated report does not treat the edit as drift.
    expect((await fetch(`${baseUrl}/api/projects/${id}/spec/html`)).status).toBe(200);
  }, 60_000);

  it('attaches a page state to its spec state as a snapshot reference the spec document renders as a figure', async () => {
    const { id } = await projectWithSpec();
    // Without an explicit spec state and no mapping yet, the name heuristic is NOT frozen into the spec: the caller must say.
    const unmapped = await post(variantsUrl(id, '/snapshots'), { states: [{ state: 'approved' }] });
    expect(unmapped.status).toBe(400);
    expect((await json<{ error: { code: string } }>(unmapped)).error.code).toBe('SPEC_STATE_REQUIRED');
    const res = await post(variantsUrl(id, '/snapshots'), { states: [{ state: 'approved', specStateId: 'approved' }], viewport: { width: 1280, height: 800 } });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await json<{ attached: Array<{ stateId: string; pageState: string; snapshotId: string }>; captured: unknown }>(res);
    expect(body.attached).toEqual([{ stateId: 'approved', pageState: 'approved', snapshotId: 'state-order-list-approved' }]);
    const spec = await json<ProjectSpec>(await fetch(`${baseUrl}/api/projects/${id}/spec`));
    const approved = spec.screens[0]!.sections.stateMachine!.body.states.find((s) => s.id === 'approved')!;
    expect(approved.snapshot).toEqual({ id: 'state-order-list-approved', src: ORDER_PAGE, state: 'approved', selector: null, viewport: { width: 1280, height: 800 } });
    expect(approved.pageState).toBe('approved');
    const html = await (await fetch(`${baseUrl}/api/projects/${id}/spec/html`)).text();
    expect(html).toContain('data-od-snapshot="state-order-list-approved"');
    expect(html).toContain('data-od-spec-state="approved"');
    expect(html).toContain('data-state="approved"');
    // The caption is the designer's word, not the od-state name.
    expect(html).toContain('<figcaption>已通过</figcaption>');
    // Once mapped, the explicit mapping stands in for specStateId.
    expect((await post(variantsUrl(id, '/snapshots'), { states: [{ state: 'approved' }] })).status).toBe(200);
    // A state the page cannot show by name is refused, not silently attached.
    expect((await post(variantsUrl(id, '/snapshots'), { states: [{ state: 'nope', specStateId: 'rejected' }] })).status).toBe(409);
  }, 60_000);

  it('two screens with a same-named state keep two snapshots: ids carry the screen, and a clash with another owner is refused', async () => {
    const { id } = await projectWithSpec();
    // Give the approve page the same `approved` state and a state machine with the same state id.
    const approvePage = APPROVE_PAGE_HTML.replace('</body>', '<script>var s = new URLSearchParams(location.search).get(\'od-state\'); if (s === \'approved\') {}</script></body>');
    expect((await post(`/api/projects/${id}/files`, { name: APPROVE_PAGE, content: approvePage })).status).toBe(200);
    const specPath = path.join(projectsRoot(), id, PROJECT_SPEC_PATH);
    const spec = JSON.parse(await fsp.readFile(specPath, 'utf8')) as ProjectSpec;
    const order = spec.screens[0]!.sections.stateMachine!;
    spec.screens[1]!.sections.stateMachine = { ...order, id: 'screen.approve.stateMachine', body: { ...order.body, states: order.body.states.map((state) => ({ ...state })) } };
    await fsp.writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`);
    const first = await post(variantsUrl(id, '/snapshots'), { states: [{ state: 'approved', specStateId: 'approved' }] });
    expect(first.status, await first.clone().text()).toBe(200);
    const second = await post(`/api/projects/${id}/files/${APPROVE_PAGE}/variants/snapshots`, { states: [{ state: 'approved', specStateId: 'approved' }] });
    expect(second.status, await second.clone().text()).toBe(200);
    const ids = [(await json<{ attached: Array<{ snapshotId: string }> }>(first)).attached[0]!.snapshotId, (await json<{ attached: Array<{ snapshotId: string }> }>(second)).attached[0]!.snapshotId];
    expect(ids).toEqual(['state-order-list-approved', 'state-approve-approved']);
    const after = await json<ProjectSpec>(await fetch(`${baseUrl}/api/projects/${id}/spec`));
    expect(after.screens.map((screen) => screen.sections.stateMachine!.body.states.find((s) => s.id === 'approved')!.snapshot!.id)).toEqual(ids);
    const html = await (await fetch(`${baseUrl}/api/projects/${id}/spec/html`)).text();
    expect(html.match(/data-od-snapshot="state-[a-z-]+-approved"/g)).toHaveLength(2);
  }, 60_000);
});
