// H2 — `od page components|annotate` speak to the same `…/files/<file>/components`
// routes as the viewer's "components on this page" list, `--json` echoes the
// DTOs verbatim, and human output stays designer-facing (no tag or id unless
// `--dev`).

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { AnnotatePageComponentsResponse, PageComponentsResponse } from '@open-design/contracts';

import { formatAnnotateResult, formatPageComponents } from '../../src/services/design-components/cli-format.js';
import { runOdCli } from '../helpers/subprocess.js';

const LISTING: PageComponentsResponse = {
  file: 'pages/clusters.html',
  designSystemId: 'user:dce6',
  libs: [{ id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000' }],
  components: [
    {
      ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button',
      previewPage: 'preview/components/core/button.html', previewUrl: '/api/design-systems/user%3Adce6/static/preview/components/core/button.html',
      docsUrl: 'http://192.0.2.100:30000', count: 3, known: true,
      elements: [{ odId: 'create', selector: 'body > main:nth-child(1) > button:nth-child(1)' }],
    },
    { ref: 'biz/cluster-card', lib: 'biz', name: 'cluster-card', displayName: 'cluster-card', libDisplayName: 'biz', count: 1, known: false, elements: [{ selector: 'body > span:nth-child(1)' }] },
  ],
  total: 4,
};

const ANNOTATED: AnnotatePageComponentsResponse = {
  file: 'pages/clusters.html', designSystemId: 'user:dce6', added: 2, existing: 2, components: LISTING.components, total: 4, written: true,
};

interface Captured { method: string; url: string }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (req.method === 'GET' && url === '/api/projects/p1/files/pages/clusters.html/components') return send(200, LISTING);
      if (req.method === 'POST' && url === '/api/projects/p1/files/pages/clusters.html/components/annotate') return send(200, ANNOTATED);
      if (req.method === 'POST' && url === '/api/projects/plain/files/index.html/components/annotate') {
        return send(409, { error: { code: 'CONFLICT', message: 'this project has no design system with a component catalogue to recognize against' } });
      }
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

describe('page components CLI formatting (pure)', () => {
  it('lists libraries, designer names, counts and links; dev info only behind --dev', () => {
    const text = formatPageComponents(LISTING, { daemonUrl: 'http://127.0.0.1:1' });
    expect(text).toContain('pages/clusters.html: 4 component instances across 2 components');
    expect(text).toContain('dao-style — http://192.0.2.100:30000');
    expect(text).toContain('按钮 ×3');
    expect(text).toContain('preview: http://127.0.0.1:1/api/design-systems/user%3Adce6/static/preview/components/core/button.html');
    expect(text).toContain('cluster-card ×1  (not in the design system)');
    expect(text).not.toContain('dao-button');
    expect(text).not.toContain('[core/button]');
    const dev = formatPageComponents(LISTING, { dev: true });
    expect(dev).toContain('<dao-button>');
    expect(dev).toContain('[core/button]');
  });

  it('explains an empty page', () => {
    expect(formatPageComponents({ ...LISTING, components: [], total: 0 })).toContain('Run `od page annotate <project> pages/clusters.html`');
    expect(formatPageComponents({ ...LISTING, designSystemId: null, components: [], total: 0 })).toContain('no design system');
    expect(formatAnnotateResult({ ...ANNOTATED, added: 0, written: false })).toContain('nothing new to mark (2 already marked)');
    expect(formatAnnotateResult(ANNOTATED)).toContain('marked 2 new component instances (2 already marked).');
  });
});

describe('od page (CLI against a stub daemon)', () => {
  const stubs: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => { for (const stub of stubs.splice(0)) await stub.close(); });

  it('components --json echoes the route DTO and hits the same URL the viewer uses', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'components', 'p1', 'pages/clusters.html', '--json', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(LISTING);
    expect(stub.requests).toEqual([{ method: 'GET', url: '/api/projects/p1/files/pages/clusters.html/components' }]);
  });

  it('components renders the designer listing by default', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'components', 'p1', 'pages/clusters.html', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('按钮 ×3');
    expect(result.stdout).toContain(`${stub.baseUrl}/api/design-systems/user%3Adce6/static/preview/components/core/button.html`);
    expect(result.stdout).not.toContain('dao-button');
  });

  it('annotate POSTs and reports what it marked', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'annotate', 'p1', 'pages/clusters.html', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('marked 2 new component instances');
    expect(stub.requests).toEqual([{ method: 'POST', url: '/api/projects/p1/files/pages/clusters.html/components/annotate' }]);
  });

  it('surfaces the daemon error for a project without a design system', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'annotate', 'plain', 'index.html', '--json', '--daemon-url', stub.baseUrl]);
    expect(result.code).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('no design system');
  });

  it('prints usage and exits 2 without arguments', async () => {
    const result = await runCli(['page']);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('od page components <projectId> <file>');
  });
});
