// H5 V1 — `od page expand` / `od page variants` talk to the same `/variants*`
// routes as the grid; `--json` echoes the DTOs; human output uses the names
// the page gives its controls, never selectors.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { VariantAxesResponse, VariantPlanResponse, VariantsIndexResponse } from '@open-design/contracts';

import { formatVariantAxes, formatVariantPlan, formatVariantsIndex } from '../../src/services/variant-expansion/cli-format.js';
import { runOdCli } from '../helpers/subprocess.js';

const AXES: VariantAxesResponse = {
  file: 'pages/policies.html',
  pageStates: ['empty'],
  axes: [
    { id: 'page-state', label: '', source: 'page-state', selectedByDefault: true, values: [{ id: 'empty', label: 'empty', apply: 'od-state' }] },
    { id: 'tabs-分类', label: '告警策略分类', source: 'controls', selectedByDefault: true, elementId: 'policy-tabs', values: [
      { id: 'custom', label: '告警策略', apply: 'dom', op: { kind: 'tab', selector: '[data-od-id="policy-tabs"] [role="tab"]:nth-of-type(1)' } },
      { id: 'builtin', label: '内置告警策略', apply: 'dom', op: { kind: 'tab', selector: '[data-od-id="policy-tabs"] [role="tab"]:nth-of-type(2)' } },
    ] },
  ],
};
const PLAN: VariantPlanResponse = {
  file: 'pages/policies.html', axes: [AXES.axes[1]!], layout: { rowsAxis: 'tabs-分类' },
  variants: [
    { file: 'pages/policies.html', state: 'tabs-分类:custom', label: '告警策略', axes: { 'tabs-分类': 'custom' }, apply: 'dom', ops: [AXES.axes[1]!.values[0]!.op!] },
    { file: 'pages/policies.html', state: 'tabs-分类:builtin', label: '内置告警策略', axes: { 'tabs-分类': 'builtin' }, apply: 'dom', ops: [AXES.axes[1]!.values[1]!.op!] },
  ],
};
/** A plan with one state only the agent can build (a spec state with no page branch). */
const AGENT_PLAN: VariantPlanResponse = {
  file: 'pages/policies.html', layout: { rowsAxis: 'spec' },
  axes: [{ id: 'spec', label: '审批状态', source: 'spec', selectedByDefault: true, values: [{ id: 'draft', label: '草稿', apply: 'od-state' }, { id: 'submitted', label: '已提交', apply: 'agent' }] }],
  variants: [
    { file: 'pages/policies.html', state: 'draft', label: '草稿', axes: { spec: 'draft' }, apply: 'od-state' },
    { file: 'pages/policies.html', state: 'spec:submitted', label: '已提交', axes: { spec: 'submitted' }, apply: 'agent' },
  ],
};
const TOO_MANY: VariantPlanResponse = { file: 'pages/policies.html', axes: [], variants: [], layout: {}, overflow: { total: 125, cap: 64, suggestion: 'too-many' } };
const INDEX: VariantsIndexResponse = {
  file: 'pages/policies.html', discoveredStates: ['empty', 'tabs-分类:builtin'], axes: AXES.axes,
  index: { version: 1, states: [{ state: 'tabs-分类:builtin', label: '内置告警策略', source: 'promoted', at: '2026-11-04T00:00:00.000Z' }] },
  specCoverage: { screenId: 'screen.policies', screenTitle: '告警策略', entity: '告警策略', total: 3, covered: [{ id: 'approved', label: '已通过', pageState: 'tabs-分类:builtin', via: 'explicit' }], missing: [{ id: 'pending', label: '待审批', meaning: '' }, { id: 'rejected', label: '已驳回', meaning: '' }] },
};

interface Captured { method: string; url: string; body: string }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, payload: unknown) => { res.statusCode = status; res.end(JSON.stringify(payload)); };
      if (req.method === 'GET' && url === '/api/projects/p1/files/pages/policies.html/variants/axes') return send(200, AXES);
      if (req.method === 'GET' && url === '/api/projects/p1/files/pages/policies.html/variants') return send(200, INDEX);
      if (req.method === 'POST' && url === '/api/projects/p1/files/pages/policies.html/variants/snapshots') {
        if (!body.includes('specStateId')) return send(400, { error: { code: 'SPEC_STATE_REQUIRED', message: 'say which spec state' } });
        return send(200, { file: 'pages/policies.html', screenId: 'screen.policies', attached: [{ stateId: 'approved', pageState: 'tabs-分类:builtin', snapshotId: 'state-policies-approved' }], captured: { error: 'no browser' } });
      }
      if (req.method === 'POST' && url === '/api/projects/p1/files/pages/policies.html/variants/plan') {
        return send(200, body.includes('"id":"huge"') ? TOO_MANY : body.includes('"id":"spec"') ? AGENT_PLAN : PLAN);
      }
      if (req.method === 'POST' && url === '/api/projects/p1/files/pages/policies.html/variants/expand') {
        if (body.includes('"mode":"add-state"') && body.includes('imported')) return send(409, { error: { code: 'VARIANT_MODE_UNSUPPORTED', message: 'imported folder' } });
        return send(200, { file: 'pages/policies.html', mode: body.includes('copy-page') ? 'copy-page' : 'add-state', runId: 'run-1', conversationId: 'c-1', assistantMessageId: 'a-1', states: ['spec:submitted'] });
      }
      send(404, { error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 30_000 });
  return { stdout, stderr, code };
}

describe('variant CLI formatting (pure)', () => {
  it('lists axes with the page’s own labels and no selectors', () => {
    const text = formatVariantAxes(AXES);
    expect(text).toContain('告警策略分类 — 告警策略 / 内置告警策略');
    expect(text).toContain('a state the page declares');
    expect(text).not.toContain('data-od-id');
    expect(text).not.toContain('nth-of-type');
    expect(formatVariantAxes({ ...AXES, axes: [] })).toContain('no switchable controls');
  });
  it('describes a plan and a too-large plan', () => {
    expect(formatVariantPlan(PLAN)).toContain('2 states across 告警策略分类');
    expect(formatVariantPlan(TOO_MANY)).toContain('125 combinations is more than the limit of 64');
  });
  it('describes the states index', () => {
    const text = formatVariantsIndex(INDEX);
    expect(text).toContain('2 named states on the page');
    expect(text).toContain('promoted from the grid');
  });
});

describe('od page expand / variants (CLI against a stub daemon)', () => {
  const stubs: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => { for (const stub of stubs.splice(0)) await stub.close(); });

  it('expand without --axis lists axes; --json echoes the DTO', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'expand', 'p1', 'pages/policies.html', '--json', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(AXES);
    expect(stub.requests).toEqual([expect.objectContaining({ method: 'GET', url: '/api/projects/p1/files/pages/policies.html/variants/axes' })]);
  });

  it('expand with repeated --axis posts the selection to /plan and prints the grid', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'expand', 'p1', 'pages/policies.html', '--axis', 'tabs-分类=custom,builtin', '--axis', 'page-state=empty', '--plan', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(0);
    const post = stub.requests.find((request) => request.method === 'POST')!;
    expect(JSON.parse(post.body)).toEqual({ axes: [{ id: 'tabs-分类', values: ['custom', 'builtin'] }, { id: 'page-state', values: ['empty'] }] });
    expect(result.stdout).toContain('2 states across 告警策略分类');
    expect(result.stdout).toContain('内置告警策略');
  });

  it('exits 3 when the combination is too large', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'expand', 'p1', 'pages/policies.html', '--axis', 'huge=1,2,3,4,5', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain('more than the limit');
  });

  it('--generate posts only the states that need the agent to /expand, as add-state by default and copy-page with --copy', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'expand', 'p1', 'pages/policies.html', '--axis', 'spec=draft,submitted', '--generate', '--json', '--daemon-url', stub.baseUrl]);
    expect(result.code, result.stderr).toBe(0);
    const expand = stub.requests.find((request) => request.url.endsWith('/variants/expand'))!;
    expect(JSON.parse(expand.body)).toEqual({ mode: 'add-state', states: [{ state: 'spec:submitted', label: '已提交', axes: { spec: 'submitted' } }] });
    expect(JSON.parse(result.stdout)).toMatchObject({ runId: 'run-1', states: ['spec:submitted'] });

    const copy = await runCli(['page', 'expand', 'p1', 'pages/policies.html', '--axis', 'spec=draft,submitted', '--generate', '--copy', '--daemon-url', stub.baseUrl]);
    expect(copy.code).toBe(0);
    expect(JSON.parse(stub.requests.filter((request) => request.url.endsWith('/variants/expand'))[1]!.body).mode).toBe('copy-page');
    expect(copy.stdout).toContain('started run-1: 已提交 (as copies)');
    expect(copy.stdout).not.toContain('spec:submitted');

    // Nothing for the agent when every state is the page's own; --states picks explicitly.
    const nothing = await runCli(['page', 'expand', 'p1', 'pages/policies.html', '--axis', 'tabs-分类=custom,builtin', '--generate', '--daemon-url', stub.baseUrl]);
    expect(nothing.code).toBe(0);
    expect(nothing.stdout).toContain('nothing for the agent to build');
    const unknown = await runCli(['page', 'expand', 'p1', 'pages/policies.html', '--axis', 'tabs-分类=custom,builtin', '--generate', '--states', 'nope', '--daemon-url', stub.baseUrl]);
    expect(unknown.code).toBe(2);
    // A label picks the state too.
    const byLabel = await runCli(['page', 'expand', 'p1', 'pages/policies.html', '--axis', 'tabs-分类=custom,builtin', '--generate', '--states', '内置告警策略', '--json', '--daemon-url', stub.baseUrl]);
    expect(byLabel.code, byLabel.stderr).toBe(0);
    const last = stub.requests.filter((request) => request.url.endsWith('/variants/expand')).at(-1)!;
    expect(JSON.parse(last.body).states.map((entry: { state: string }) => entry.state)).toEqual(['tabs-分类:builtin']);
  });

  it('variants prints the index, --json echoes it', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const json = await runCli(['page', 'variants', 'p1', 'pages/policies.html', '--json', '--daemon-url', stub.baseUrl]);
    expect(JSON.parse(json.stdout)).toEqual(INDEX);
    const human = await runCli(['page', 'variants', 'p1', 'pages/policies.html', '--daemon-url', stub.baseUrl]);
    expect(human.stdout).toContain('promoted from the grid');
    expect(human.stdout).toContain('Requirement spec states covered 1/3 (告警策略) · no page yet: 待审批, 已驳回');
  });

  it('snapshot posts the page state (and spec state) to /variants/snapshots; without a mapping it asks for --spec-state', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const ok = await runCli(['page', 'snapshot', 'p1', 'pages/policies.html', '--state', 'tabs-分类:builtin', '--spec-state', 'approved', '--viewport', '1280x800', '--daemon-url', stub.baseUrl]);
    expect(ok.code, ok.stderr).toBe(0);
    const posted = JSON.parse(stub.requests.find((request) => request.url.endsWith('/variants/snapshots'))!.body);
    expect(posted).toEqual({ states: [{ state: 'tabs-分类:builtin', specStateId: 'approved' }], viewport: { width: 1280, height: 800 } });
    expect(ok.stdout).toContain('1 state attached to the requirement spec (screen.policies)');
    expect(ok.stdout).toContain('approved');
    expect(ok.stdout).toContain('Screenshots not captured yet');
    const unmapped = await runCli(['page', 'snapshot', 'p1', 'pages/policies.html', '--state', 'tabs-分类:builtin', '--daemon-url', stub.baseUrl]);
    expect(unmapped.code).toBe(4);
    expect(unmapped.stderr).toContain('--spec-state');
    expect((await runCli(['page', 'snapshot', 'p1', 'pages/policies.html', '--daemon-url', stub.baseUrl])).code).toBe(2);
  });
});
