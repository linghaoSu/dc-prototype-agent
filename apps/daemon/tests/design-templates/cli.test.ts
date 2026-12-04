// H3 — `od ds templates`, `od page create --template`, `od page based-on`
// speak to the same routes as the picker, the composer and the viewer chip;
// `--json` echoes the DTOs verbatim; human output is designer-facing.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { DesignTemplatePagesResponse, PageBasedOnResponse } from '@open-design/contracts';

import { formatBasedOn, formatTemplatePages } from '../../src/services/design-templates/cli-format.js';
import { runOdCli } from '../helpers/subprocess.js';

const TEMPLATES: DesignTemplatePagesResponse = {
  designSystemId: 'user:dce6',
  templates: [
    { id: 'app-create', displayName: '创建命名空间', description: '创建表单', page: 'preview/app-create.html', kind: 'form', tags: [], source: 'inferred', previewUrl: '/api/design-systems/user%3Adce6/static/preview/app-create.html' },
    { id: 'app', displayName: '告警策略', page: 'preview/app.html', kind: 'list', tags: [], source: 'inferred', previewUrl: '/api/design-systems/user%3Adce6/static/preview/app.html' },
  ],
};

const BASED_ON: PageBasedOnResponse = {
  file: 'cluster-create.html',
  basedOn: { version: 1, designSystemId: 'user:dce6', templateId: 'app-create', templatePage: 'preview/app-create.html', displayName: '创建命名空间', at: '2026-11-02T08:00:00.000Z', runId: 'run-1' },
  template: TEMPLATES.templates[0]!,
  missingRegions: ['form-footer'],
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
      if (req.method === 'GET' && url === '/api/design-systems/user%3Adce6/templates') return send(200, TEMPLATES);
      if (req.method === 'GET' && url === '/api/projects/p1/files/cluster-create.html/based-on') return send(200, BASED_ON);
      if (req.method === 'GET' && url === '/api/projects/p1/files/notes.html/based-on') return send(200, { file: 'notes.html', basedOn: null, template: null });
      if (req.method === 'POST' && url === '/api/runs') {
        if (body.includes('"templateId":"missing"')) return send(400, { error: { code: 'VALIDATION_FAILED', message: 'the design system has no template page "missing"', details: { reason: 'not_found' } } });
        return send(200, { runId: 'run-9' });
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
async function runCli(args: string[], stdin?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 30_000, ...(stdin !== undefined ? { stdin } : {}) });
  return { stdout, stderr, code };
}

describe('template page CLI formatting (pure)', () => {
  it('groups templates by kind with names and preview links, without element names', () => {
    const text = formatTemplatePages(TEMPLATES, { daemonUrl: 'http://127.0.0.1:1' });
    expect(text).toContain('Template pages of user:dce6 (2)');
    expect(text).toContain('Form');
    expect(text).toContain('app-create');
    expect(text).toContain('创建命名空间 — 创建表单');
    expect(text).toContain('http://127.0.0.1:1/api/design-systems/user%3Adce6/static/preview/app-create.html');
    expect(text).toContain('List');
    expect(text).not.toContain('data-od-id');
  });

  it('describes a based-on record and the missing areas without ids', () => {
    const text = formatBasedOn(BASED_ON, { daemonUrl: 'http://127.0.0.1:1' });
    expect(text).toContain('cluster-create.html: based on template page "创建命名空间" (user:dce6)');
    expect(text).toContain('Preview: http://127.0.0.1:1/api/design-systems/user%3Adce6/static/preview/app-create.html');
    expect(text).toContain("no longer has 1 of the template's main areas");
    expect(text).not.toContain('form-footer');
    expect(formatBasedOn({ file: 'notes.html', basedOn: null, template: null })).toContain('not started from a template page');
    expect(formatBasedOn({ ...BASED_ON, template: null })).toContain('no longer lists this template page');
  });
});

describe('od ds templates / od page create / od page based-on (CLI against a stub daemon)', () => {
  const stubs: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => { for (const stub of stubs.splice(0)) await stub.close(); });

  it('ds templates --json echoes the route DTO', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['ds', 'templates', 'user:dce6', '--json', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(TEMPLATES);
    expect(stub.requests.map((request) => request.url)).toContain('/api/design-systems/user%3Adce6/templates');
  });

  it('page based-on renders the record by default and the DTO with --json', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const human = await runCli(['page', 'based-on', 'p1', 'cluster-create.html', '--daemon-url', stub.baseUrl]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('based on template page "创建命名空间"');
    const json = await runCli(['page', 'based-on', 'p1', 'cluster-create.html', '--json', '--daemon-url', stub.baseUrl]);
    expect(JSON.parse(json.stdout)).toEqual(BASED_ON);
    const none = await runCli(['page', 'based-on', 'p1', 'notes.html', '--daemon-url', stub.baseUrl]);
    expect(none.stdout).toContain('not started from a template page');
  });

  it('page create posts the brief from stdin with designTemplate on the run request', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'create', 'p1', '--template', 'app-create', '--prompt-file', '-', '--json', '--daemon-url', stub.baseUrl], '做一个创建集群的表单页\n');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ runId: 'run-9' });
    const post = stub.requests.find((request) => request.method === 'POST')!;
    expect(post.url).toBe('/api/runs');
    expect(JSON.parse(post.body)).toEqual({ projectId: 'p1', message: '做一个创建集群的表单页\n', designTemplate: { templateId: 'app-create' } });
  });

  it('page create fails loudly when the daemon refuses the template', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const result = await runCli(['page', 'create', 'p1', '--template', 'missing', '--message', 'x', '--daemon-url', stub.baseUrl]);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('[run] started');
    expect(result.stderr).toContain('no template page "missing"');
  });

  it('page create refuses without a template or a brief', async () => {
    const stub = await startStub();
    stubs.push(stub);
    const noTemplate = await runCli(['page', 'create', 'p1', '--message', 'x', '--daemon-url', stub.baseUrl]);
    expect(noTemplate.code).toBe(2);
    const noBrief = await runCli(['page', 'create', 'p1', '--template', 'app-create', '--daemon-url', stub.baseUrl]);
    expect(noBrief.code).toBe(2);
    expect(noBrief.stderr).toContain('--prompt-file');
    expect(stub.requests).toEqual([]);
  });
});
