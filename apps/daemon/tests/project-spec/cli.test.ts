// H4 acceptance 3 — `od doc spec show|outdated|remove-screen|question` speak
// to the same `/api/projects/:id/spec*` routes as the viewer, `--json` echoes
// the DTOs verbatim, `outdated` exits 3 when a section is stale, `show` exits 3
// on a project that only has the old HTML document, and the two writes send
// the right method and body.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { SpecOutdatedReport } from '@open-design/contracts';

import { buildDaemonFixtureSpec } from './fixture.js';
import { runOdCli } from '../helpers/subprocess.js';

const SPEC = buildDaemonFixtureSpec({ projectId: 'p1', versionId: 'a'.repeat(40), flowSourceDigest: 'd', orderNodeId: 'n1', approveNodeId: 'n2' });
const STALE: SpecOutdatedReport = {
  specFingerprint: SPEC.fingerprint, workingVersionId: 'b'.repeat(40), flowSourceDigest: 'd', computedAt: '2026-11-03T00:00:00.000Z', newScreens: [],
  sections: [{ id: 'screen.order-list.fields', screenId: 'screen.order-list', kind: 'fields', reasons: [{ kind: 'element-missing', file: 'pages/order-list.html', elementIds: ['approve-note-input'] }], suggestedWith: ['screen.order-list.acceptance'] }],
};
const FRESH: SpecOutdatedReport = { ...STALE, sections: [] };

interface Captured { method: string; url: string; body: string }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, payload: unknown) => { res.statusCode = status; res.end(JSON.stringify(payload)); };
      if (req.method === 'GET' && url === '/api/projects/p1/spec') return send(200, SPEC);
      if (req.method === 'GET' && url === '/api/projects/p1/spec?section=screen.order-list.fields') return send(200, { version: 2, projectId: 'p1', fingerprint: SPEC.fingerprint, section: SPEC.screens[0]!.sections.fields });
      if (req.method === 'GET' && url === '/api/projects/p1/spec/outdated') return send(200, STALE);
      if (req.method === 'GET' && url === '/api/projects/p1/spec/outdated?refresh=1') return send(200, FRESH);
      if (req.method === 'DELETE' && url === '/api/projects/p1/spec/screens/screen.approve') return send(200, { ...SPEC, screens: SPEC.screens.slice(0, 1) });
      if (req.method === 'PATCH' && url === '/api/projects/p1/spec/questions/g1') return send(200, SPEC);
      if (req.method === 'GET' && url === '/api/projects/legacy/spec') return send(404, { error: { code: 'SPEC_NOT_FOUND', message: 'this project has no requirement spec' }, legacyHtml: true });
      if (req.method === 'GET' && url === '/api/projects/p1/spec?section=nope.x') return send(404, { error: { code: 'SPEC_SECTION_NOT_FOUND', message: 'section nope.x is not in the spec' } });
      send(404, { error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[], input?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.OD_PROJECT_ID;
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 30_000, env, ...(input !== undefined ? { stdin: input } : {}) });
  return { stdout, stderr, code };
}

describe('od doc spec (CLI against a stub daemon)', () => {
  const stubs: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => { for (const stub of stubs.splice(0)) await stub.close(); });

  it('show --json echoes GET /spec verbatim; --section narrows the query', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const full = await runCli(['doc', 'spec', 'show', '--project', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(full.code).toBe(0);
    expect(JSON.parse(full.stdout)).toEqual(SPEC);
    const section = await runCli(['doc', 'spec', 'show', '--project', 'p1', '--section', 'screen.order-list.fields', '--json', '--daemon-url', stub.baseUrl]);
    expect(section.code).toBe(0);
    expect(JSON.parse(section.stdout).section.kind).toBe('fields');
    const human = await runCli(['doc', 'spec', 'show', '--project', 'p1', '--daemon-url', stub.baseUrl]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('订单审批 · draft · 2 screens');
    expect(human.stdout).toContain('screen.order-list.fields');
    expect(stub.requests.map((r) => r.url)).toEqual(['/api/projects/p1/spec', '/api/projects/p1/spec?section=screen.order-list.fields', '/api/projects/p1/spec']);
  });

  it('outdated exits 3 with stale sections (JSON verbatim), 0 when everything is fresh, and forwards --refresh', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const stale = await runCli(['doc', 'spec', 'outdated', '--project', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(stale.code).toBe(3);
    expect(JSON.parse(stale.stdout)).toEqual(STALE);
    const human = await runCli(['doc', 'spec', 'outdated', '--project', 'p1', '--daemon-url', stub.baseUrl]);
    expect(human.code).toBe(3);
    expect(human.stdout).toContain('screen.order-list.fields\tpages/order-list.html: missing approve-note-input\t(suggest: screen.order-list.acceptance)');
    const fresh = await runCli(['doc', 'spec', 'outdated', '--project', 'p1', '--refresh', '--daemon-url', stub.baseUrl]);
    expect(fresh.code).toBe(0);
    expect(fresh.stdout).toContain('every section is up to date');
    expect(stub.requests.map((r) => r.url)).toEqual(['/api/projects/p1/spec/outdated', '/api/projects/p1/spec/outdated', '/api/projects/p1/spec/outdated?refresh=1']);
  });

  it('show exits 3 with the legacy hint when only the old HTML document exists', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['doc', 'spec', 'show', '--project', 'legacy', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('old-style docs/project.spec.html');
    const asJson = await runCli(['doc', 'spec', 'show', '--project', 'legacy', '--json', '--daemon-url', stub.baseUrl]);
    expect(asJson.code).toBe(3);
    expect(JSON.parse(asJson.stdout)).toMatchObject({ error: { code: 'SPEC_NOT_FOUND' }, legacyHtml: true });
    // An unknown section is a different message and exit code: the spec exists.
    const unknown = await runCli(['doc', 'spec', 'show', '--project', 'p1', '--section', 'nope.x', '--daemon-url', stub.baseUrl]);
    expect(unknown.code).toBe(4);
    expect(unknown.stderr).toContain('section nope.x is not in the spec');
    expect(unknown.stderr).not.toContain('no requirement spec');
  });

  it('remove-screen needs --yes off a TTY and then DELETEs; question PATCHes status and answer (stdin with -)', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const plan = await runCli(['doc', 'spec', 'remove-screen', '--project', 'p1', 'screen.approve', '--daemon-url', stub.baseUrl]);
    expect(plan.code).toBe(2);
    expect(plan.stderr).toContain('pass --yes');
    expect(stub.requests).toEqual([]);
    const removed = await runCli(['doc', 'spec', 'remove-screen', '--project', 'p1', 'screen.approve', '--yes', '--daemon-url', stub.baseUrl]);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain('removed screen.approve; 1 screens remain');
    const answered = await runCli(['doc', 'spec', 'question', '--project', 'p1', 'g1', '--status', 'answered', '--answer', '-', '--json', '--daemon-url', stub.baseUrl], '否，逐单审批。\n');
    expect(answered.code).toBe(0);
    expect(JSON.parse(answered.stdout)).toEqual(SPEC);
    expect(stub.requests.map((r) => [r.method, r.url, r.body])).toEqual([
      ['DELETE', '/api/projects/p1/spec/screens/screen.approve', ''],
      ['PATCH', '/api/projects/p1/spec/questions/g1', JSON.stringify({ status: 'answered', answer: '否，逐单审批。' })],
    ]);
  });
});
