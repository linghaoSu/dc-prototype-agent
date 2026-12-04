// F13e §10 — `od project history|show|restore|compare` speak to the same
// `/history*` routes as the UI, `--json` echoes the DTOs verbatim, human history
// rows print the version id (so it can be passed to show/compare/restore) but
// never git vocabulary, and `restore` without `--yes` on a
// non-TTY prints the plan, exits 2, and changes nothing.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { exampleProjectHistoryResponse, exampleProjectVersionSummary } from '@open-design/contracts';

import { formatCompare, formatHistory, formatRestorePlan, formatVersionRow } from '../../src/services/project-history/cli-format.js';
import { runOdCli } from '../helpers/subprocess.js';

const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout)\b/iu;
const V = exampleProjectVersionSummary.versionId;
const V2 = 'fedcba9876543210fedcba9876543210fedcba98';

interface Captured { method: string; url: string; body: string }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (url === '/api/projects/p1/history' || url.startsWith('/api/projects/p1/history?')) return send(200, exampleProjectHistoryResponse);
      if (url === `/api/projects/p1/history/${V}`) return send(200, { version: exampleProjectVersionSummary, prompt: 'Add a pricing page.', files: [{ path: 'pricing.html', status: 'added', kind: 'html' }] });
      if (url === `/api/projects/p1/history/${V}/files`) return send(200, { version: exampleProjectVersionSummary, files: [{ name: 'create.html', path: 'create.html', type: 'file', size: 12, mtime: 1, kind: 'html', mime: 'text/html' }, { name: 'detail.html', path: 'detail.html', type: 'file', size: 9, mtime: 1, kind: 'html', mime: 'text/html' }] });
      if (url === `/api/projects/p1/history/${V}/file?path=pricing.html`) { res.setHeader('content-type', 'text/html'); res.statusCode = 200; res.end('<h1>pricing at version</h1>'); return; }
      if (url.startsWith('/api/projects/p1/history/compare?')) {
        return send(200, { from: exampleProjectVersionSummary, to: { working: true }, files: [{ path: 'pricing.html', status: 'modified', kind: 'html' }, { path: 'new.html', status: 'added', kind: 'html' }, { path: 'gone.html', status: 'deleted', kind: 'html' }] });
      }
      if (req.method === 'POST' && url === `/api/projects/p1/history/${V}/restore`) {
        return send(200, { version: { ...exampleProjectVersionSummary, versionId: V2, kind: 'restore' }, previousVersionId: V, restoredFiles: ['pricing.html'] });
      }
      if (url === '/api/projects/p1/history/HEAD') return send(400, { error: { code: 'HISTORY_INVALID_VERSION_ID', message: 'invalid version id' } });
      send(404, { error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 30_000 });
  return { stdout, stderr, code };
}

describe('project history CLI formatting (pure)', () => {
  it('renders rows with the version id (to pass to show/compare/restore) and no git vocabulary', () => {
    const row = formatVersionRow(exampleProjectVersionSummary, exampleProjectVersionSummary.createdAt);
    expect(row).toContain('Linghao');
    expect(row).toContain('Run');
    expect(row).toContain('Add pricing page');
    expect(row).toContain('pricing.html');
    expect(row).toContain('current');
    expect(row).toContain(exampleProjectVersionSummary.versionId);
    expect(row).not.toMatch(GIT_WORDS);
    const text = formatHistory(exampleProjectHistoryResponse);
    expect(text).not.toMatch(GIT_WORDS);
    expect(formatHistory({ available: false, reason: 'git-missing', versions: [], nextCursor: null, current: null })).toMatch(/needs git/u);
    expect(formatHistory({ available: true, readOnly: false, versions: [], nextCursor: null, current: null })).toMatch(/No versions yet/u);
    const compare = formatCompare({ from: exampleProjectVersionSummary, to: { working: true }, files: [{ path: 'a.html', status: 'modified', kind: 'html' }] });
    expect(compare).toContain('changed  a.html');
    expect(compare).not.toMatch(GIT_WORDS);
    const plan = formatRestorePlan([
      { path: 'a.html', status: 'modified', kind: 'html' },
      { path: 'new.html', status: 'added', kind: 'html' },
      { path: 'gone.html', status: 'deleted', kind: 'html' },
    ], exampleProjectVersionSummary);
    expect(plan).toContain('1 page(s) will change, 1 will be removed, 1 will come back');
    expect(plan).not.toMatch(GIT_WORDS);
  });
});

describe('od project history CLI (stub daemon)', () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('history/show/compare hit the history routes; --json echoes DTOs; human history rows carry the version id', async () => {
    stub = await startStub();
    const history = await runCli(['project', 'history', 'p1', '--limit', '10', '--daemon-url', stub.baseUrl]);
    expect(history.code).toBe(0);
    expect(history.stdout).toContain('Add pricing page');
    expect(history.stdout).toContain(V);
    expect(history.stdout).not.toMatch(GIT_WORDS);
    expect(stub.requests[0]!.url).toBe('/api/projects/p1/history?limit=10');

    const json = await runCli(['project', 'history', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(exampleProjectHistoryResponse);

    const show = await runCli(['project', 'show', 'p1', V, '--daemon-url', stub.baseUrl]);
    expect(show.code).toBe(0);
    expect(show.stdout).toContain('Add a pricing page.');
    expect(show.stdout).toContain('added    pricing.html');

    const files = await runCli(['project', 'show', 'p1', V, '--files', '--daemon-url', stub.baseUrl]);
    expect(files.code).toBe(0);
    expect(files.stdout.trim().split('\n')).toEqual(['create.html', 'detail.html']);
    const filesJson = await runCli(['project', 'show', 'p1', V, '--files', '--json', '--daemon-url', stub.baseUrl]);
    expect(filesJson.code).toBe(0);
    expect(JSON.parse(filesJson.stdout).files.map((f: { name: string }) => f.name)).toEqual(['create.html', 'detail.html']);

    const page = await runCli(['project', 'show', 'p1', V, '--path', 'pricing.html', '--daemon-url', stub.baseUrl]);
    expect(page.code).toBe(0);
    expect(page.stdout).toBe('<h1>pricing at version</h1>');

    const compare = await runCli(['project', 'compare', 'p1', V, 'working', '--daemon-url', stub.baseUrl]);
    expect(compare.code).toBe(0);
    expect(compare.stdout).toContain('changed  pricing.html');
    expect(compare.stdout).toContain('current files');
    expect(compare.stdout).not.toMatch(GIT_WORDS);

    const bad = await runCli(['project', 'show', 'p1', 'HEAD', '--json', '--daemon-url', stub.baseUrl]);
    expect(bad.code).not.toBe(0);
  });

  it('restore without --yes prints the plan and exits 2 without a POST; --yes restores', async () => {
    stub = await startStub();
    const plan = await runCli(['project', 'restore', 'p1', V, '--daemon-url', stub.baseUrl]);
    expect(plan.code).toBe(2);
    expect(plan.stdout).toContain('1 page(s) will change, 1 will be removed, 1 will come back');
    expect(plan.stdout).toContain('--yes');
    expect(plan.stdout).not.toMatch(GIT_WORDS);
    expect(stub.requests.some((r) => r.method === 'POST')).toBe(false);

    const yes = await runCli(['project', 'restore', 'p1', V, '--yes', '--expect-current', V, '--json', '--daemon-url', stub.baseUrl]);
    expect(yes.code).toBe(0);
    const post = stub.requests.find((r) => r.method === 'POST');
    expect(post?.url).toBe(`/api/projects/p1/history/${V}/restore`);
    expect(JSON.parse(post!.body)).toEqual({ expectedCurrentVersionId: V });
    expect(JSON.parse(yes.stdout).previousVersionId).toBe(V);

    const page = await runCli(['project', 'restore', 'p1', V, '--path', 'pricing.html', '--yes', '--daemon-url', stub.baseUrl]);
    expect(page.code).toBe(0);
    expect(page.stdout).toContain('Page restored');
    const pagePost = stub.requests.filter((r) => r.method === 'POST').at(-1);
    expect(JSON.parse(pagePost!.body)).toEqual({ path: 'pricing.html' });
  });
});
