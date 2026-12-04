// H6 — `od handoff bundle` reads `GET /api/projects/:id/dev-handoff` (the same
// route MCP get_handoff and the "开发交付包" export use) and writes the package
// a coding agent consumes; `--json` echoes the bundle verbatim.

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path, { dirname, resolve as pathResolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { DevHandoffBundle } from '@open-design/contracts';

import { formatHandoffSummary, runHandoffCli } from '../../src/cli/handoff.js';
import { describeSubprocess, runOdCli } from '../helpers/subprocess.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = pathResolve(__dirname, '../../../..');

const PROJECT = 'p-console';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

const BUNDLE: DevHandoffBundle = {
  version: 1, projectId: PROJECT, projectName: 'Console', generatedAt: '2026-11-04T00:00:00.000Z',
  designSystem: { id: 'user:dce6', title: 'dce6 cloud console' }, entryFile: 'index.html',
  files: ['index.html', 'pages/detail.html', 'styles.css', 'docs/project.spec.json'],
  pages: [
    { file: 'index.html', title: '集群列表', role: 'launcher-overview', componentCount: 3, conformance: { ok: false, issueCount: 2 } as never, specScreenId: 'screen.cluster-list', screenshot: { imageUrl: `/api/projects/${PROJECT}/flow/images/${'a'.repeat(64)}.png`, imagePath: `od-flow/images/${'a'.repeat(64)}.png`, width: 1440, height: 900, status: 'fresh' } },
    { file: 'pages/detail.html', title: null, role: 'screen', componentCount: 1, conformance: { ok: true, issueCount: 0 } as never, specScreenId: null, screenshot: { imageUrl: `/api/projects/${PROJECT}/flow/images/${'b'.repeat(64)}.png`, status: 'stale' } },
  ],
  libs: [{ id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000' }],
  components: [
    { ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button', previewPage: 'preview/components/core/button.html', known: true, count: 3, pages: [{ file: 'index.html', count: 2, elementIds: ['create', 'refresh'] }, { file: 'pages/detail.html', count: 1, elementIds: [] }] },
    { ref: 'biz/card', lib: 'biz', name: 'card', displayName: 'card', libDisplayName: 'biz', known: false, count: 1, pages: [{ file: 'index.html', count: 1, elementIds: ['c1'] }] },
  ],
  tokens: [{ name: '--accent', value: '#226BDB', category: 'color' }], tokensCss: ':root { --accent: #226BDB; }',
  spec: { version: 1, screens: [{ id: 'screen.cluster-list', file: 'index.html' }] } as never,
  specOutdated: { sections: [{ id: 'screen.cluster-list.fields', reasons: [{ kind: 'page-changed' }] }] } as never,
  conformance: { checked: 2, pagesWithIssues: 1, issues: 2, ok: false },
  skipped: [],
};

interface Captured { method: string; url: string; headers: http.IncomingHttpHeaders }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, headers: req.headers });
      if (req.method === 'GET' && url === `/api/projects/${PROJECT}/dev-handoff`) {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify(BUNDLE));
      }
      if (req.method === 'GET' && url === `/api/projects/${PROJECT}/flow/images/${'a'.repeat(64)}.png`) {
        res.setHeader('content-type', 'image/png');
        return res.end(PNG);
      }
      res.setHeader('content-type', 'application/json');
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function harness(baseUrl: string, cwd: string) {
  let stdout = '';
  let stderr = '';
  const deps = {
    baseUrl: async () => baseUrl,
    cwd,
    env: { OD_TOOL_TOKEN: 'tool-token-1' },
    stdout: (text: string) => { stdout += text; },
    stderr: (text: string) => { stderr += text; },
  };
  return { deps, out: () => stdout, err: () => stderr };
}

describe('od handoff bundle', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function tmpDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-handoff-cli-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it('writes the package: bundle, component map, spec, DESIGN-HANDOFF pair and per-page screenshots', async () => {
    const stub = await startStub();
    cleanups.push(stub.close);
    const cwd = await tmpDir();
    const h = harness(stub.baseUrl, cwd);
    const code = await runHandoffCli(['bundle', PROJECT, '--out', 'pkg', '--workspace', 'ws-1', '--workspace-member', 'm-1'], h.deps);
    expect(h.err()).toBe('');
    expect(code).toBe(0);

    const read = stub.requests.find((r) => r.url.endsWith('/dev-handoff'))!;
    expect(read.headers.authorization).toBe('Bearer tool-token-1');
    expect(read.headers['x-od-workspace-id']).toBe('ws-1');
    expect(read.headers['x-od-workspace-member-id']).toBe('m-1');
    // Both captures were asked for; only the first exists on the daemon.
    expect(stub.requests.filter((r) => r.url.includes('/flow/images/'))).toHaveLength(2);

    const dir = path.join(cwd, 'pkg');
    expect((await readdir(dir)).sort()).toEqual(['DESIGN-HANDOFF.md', 'DESIGN-MANIFEST.json', 'components.json', 'handoff.json', 'screenshots', 'spec.json']);
    expect(await readdir(path.join(dir, 'screenshots'))).toEqual(['index.png']);
    expect(await readFile(path.join(dir, 'screenshots', 'index.png'))).toEqual(PNG);

    const written = JSON.parse(await readFile(path.join(dir, 'handoff.json'), 'utf8')) as DevHandoffBundle;
    expect(written.pages[0]!.screenshot).toMatchObject({ imagePath: 'screenshots/index.png', status: 'fresh' });
    // Off-daemon copies carry absolute URLs: the capture that could not be saved, and preview pages.
    expect(written.pages[1]!.screenshot).toEqual({ ...BUNDLE.pages[1]!.screenshot, imageUrl: `${stub.baseUrl}${BUNDLE.pages[1]!.screenshot!.imageUrl}` });
    expect(written.pages[0]!.screenshot?.imageUrl).toBe(`${stub.baseUrl}${BUNDLE.pages[0]!.screenshot!.imageUrl}`);
    expect(written.components.map((component) => component.ref)).toEqual(BUNDLE.components.map((component) => component.ref));

    const map = JSON.parse(await readFile(path.join(dir, 'components.json'), 'utf8')) as { total: number; pages: string[]; components: unknown[] };
    expect(map).toMatchObject({ total: 4, pages: ['index.html', 'pages/detail.html'] });
    expect(map.components).toHaveLength(2);
    expect(JSON.parse(await readFile(path.join(dir, 'spec.json'), 'utf8'))).toEqual(BUNDLE.spec);

    const md = await readFile(path.join(dir, 'DESIGN-HANDOFF.md'), 'utf8');
    expect(md).toContain('## Design system components used');
    expect(md).toContain('| `core/button` | dao-style | 按钮 | `dao-button` | 3 |');
    expect(md).toContain('- `index.html` — 集群列表: `screenshots/index.png`');
    expect(md).not.toMatch(/src\//);
    const manifest = JSON.parse(await readFile(path.join(dir, 'DESIGN-MANIFEST.json'), 'utf8')) as Record<string, unknown>;
    expect(manifest.designSystem).toEqual({ id: 'user:dce6', title: 'dce6 cloud console' });

    expect(h.out()).toContain('Console — 2 pages');
    expect(h.out()).toContain('Components: 2 kinds, 4 instances');
    expect(h.out()).toContain('Requirement spec: 1 screen, 1 outdated section');
    expect(h.out()).toContain('Screenshots: 1 of 2 pages');
    expect(h.out()).toContain(`Written to ${dir}:`);
    expect(h.out()).toContain('  handoff.json');
  });

  it('--json prints the bundle verbatim and writes nothing; --no-screenshots skips the image reads', async () => {
    const stub = await startStub();
    cleanups.push(stub.close);
    const cwd = await tmpDir();
    const h = harness(stub.baseUrl, cwd);
    expect(await runHandoffCli(['bundle', PROJECT, '--json'], h.deps)).toBe(0);
    expect(JSON.parse(h.out())).toEqual(BUNDLE);
    expect(await readdir(cwd)).toEqual([]);

    const quiet = harness(stub.baseUrl, cwd);
    expect(await runHandoffCli(['bundle', PROJECT, '--no-screenshots'], quiet.deps)).toBe(0);
    expect(stub.requests.filter((r) => r.url.includes('/flow/images/'))).toHaveLength(0);
    expect(await readdir(cwd)).toEqual([`handoff-${PROJECT}`]);
    expect(await readdir(path.join(cwd, `handoff-${PROJECT}`))).not.toContain('screenshots');
  });

  it('exits 3 for an unknown project, 2 on usage errors', async () => {
    const stub = await startStub();
    cleanups.push(stub.close);
    const cwd = await tmpDir();
    const missing = harness(stub.baseUrl, cwd);
    expect(await runHandoffCli(['bundle', 'nope'], missing.deps)).toBe(3);
    expect(missing.err()).toContain('project not found');
    expect(await readdir(cwd)).toEqual([]);

    const usage = harness(stub.baseUrl, cwd);
    expect(await runHandoffCli(['bundle'], usage.deps)).toBe(2);
    expect(await runHandoffCli(['bundle', PROJECT, '--json', '--out', 'x'], usage.deps)).toBe(2);
    expect(await runHandoffCli(['zip', PROJECT], usage.deps)).toBe(2);
    expect(await runHandoffCli(['bundle', PROJECT, '--bogus'], usage.deps)).toBe(2);
    expect(await runHandoffCli([], usage.deps)).toBe(2);
    expect(await runHandoffCli(['--help'], usage.deps)).toBe(0);
    expect(usage.out()).toContain(' handoff bundle <projectId> [--out <dir> | --json]');
  });

  it('is reachable as `od handoff bundle` through the real CLI entry', async () => {
    const stub = await startStub();
    cleanups.push(stub.close);
    const env: NodeJS.ProcessEnv = { ...process.env, OD_DAEMON_URL: stub.baseUrl };
    const outcome = await runOdCli(['handoff', 'bundle', PROJECT, '--json', '--daemon-url', stub.baseUrl], { localBudgetMs: 60_000, env });
    expect(outcome.code, describeSubprocess(outcome)).toBe(0);
    expect(JSON.parse(outcome.stdout)).toMatchObject({ projectId: PROJECT, projectName: 'Console' });
  }, 90_000);

  it('summary speaks in design-system terms and nudges when nothing is marked', () => {
    const text = formatHandoffSummary({ ...BUNDLE, components: [], designSystem: null, spec: null, conformance: null }, null);
    expect(text).toContain('Design system: none');
    expect(text).toContain('page annotate');
    expect(text).toContain('Requirement spec: none yet');
    expect(text).not.toContain('Design conformance');
  });
});
