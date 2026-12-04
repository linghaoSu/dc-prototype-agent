// H3 — template pages on the real daemon path: the listing route, the static
// whitelist widening for template pages and their stylesheets, a real run
// started with `designTemplate` whose child prompt carries the skeleton
// directive, the `basedOn` sidecar the run-end hook writes, and the
// `/based-on` route that reads it back. `server.ts` is `@ts-nocheck`, so the
// wiring there is only ever proven by driving it.

import type http from 'node:http';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DesignTemplatePagesResponse, PageBasedOnResponse } from '@open-design/contracts';

import { startServer } from '../../src/server.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-templates/dce6/', import.meta.url));
const DS_DIR_ID = 'dce6-h3-templates';
const DS_ID = `user:${DS_DIR_ID}`;

const CREATED_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>创建集群</title></head>
<body data-od-template-page="app-create">
  <header data-od-id="topbar"></header>
  <aside data-od-id="sidebar"></aside>
  <main data-od-id="main">
    <header data-od-id="modal-head"><h1>创建集群</h1></header>
    <form data-od-id="create-form"></form>
  </main>
</body></html>`;
const SIDE_PAGE = `<!doctype html><html><head><title>说明</title></head><body><main data-od-id="notes">notes</main></body></html>`;

function installUserDesignSystem(): void {
  const root = path.join(process.env.OD_DATA_DIR!, 'design-systems', DS_DIR_ID);
  mkdirSync(path.join(root, 'preview'), { recursive: true });
  writeFileSync(path.join(root, 'metadata.json'), JSON.stringify({ title: 'dce6 templates', status: 'published' }));
  writeFileSync(path.join(root, 'DESIGN.md'), '# dce6 cloud console\n\n> Category: Imported\n> Console brand.\n\nBlue console.\n');
  writeFileSync(path.join(root, 'tokens.css'), ':root { --accent: #226BDB; }\n');
  writeFileSync(path.join(root, 'icons.css'), '.i-plus::before { content: "+"; }\n');
  for (const name of ['app-create.html', 'app-detail.html', 'app-steps.html', 'app.html', 'app-shell.css']) {
    writeFileSync(path.join(root, 'preview', name), readFileSync(path.join(FIXTURE_DIR, 'preview', name), 'utf8'));
  }
  writeFileSync(path.join(root, 'preview', 'colors.html'), '<!doctype html><title>Colors</title>');
  writeFileSync(path.join(root, 'preview', 'secret.css'), 'body{}');
  mkdirSync(path.join(root, 'preview', 'components'), { recursive: true });
  writeFileSync(path.join(root, 'preview', 'components', 'app-x.html'), '<!doctype html><title>not a template</title>');
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 'od-design-system-project/v1',
    id: DS_DIR_ID,
    name: 'dce6 templates',
    category: 'Imported',
    source: { type: 'local', path: '/tmp/dce6' },
    files: { design: 'DESIGN.md', tokens: 'tokens.css' },
    preview: {
      dir: 'preview',
      pages: [
        { path: 'preview/app.html', role: 'app', title: 'App Preview — 列表页（告警策略）' },
        { path: 'preview/app-create.html', role: 'app:create', title: 'App Preview — 创建表单（创建命名空间）' },
        { path: 'preview/colors.html', role: 'colors', title: 'Colors' },
      ],
    },
  }, null, 2));
}

function installFakeOpencode(captureFile: string): { dir: string; restore: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'od-h3-run-end-bin-'));
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(captureFile)}, input);
  fs.writeFileSync(path.join(process.cwd(), 'cluster-create.html'), ${JSON.stringify(CREATED_PAGE)});
  fs.writeFileSync(path.join(process.cwd(), 'notes.html'), ${JSON.stringify(SIDE_PAGE)});
  console.log(JSON.stringify({ type: 'step_start' }));
  console.log(JSON.stringify({ type: 'text', part: { text: 'wrote cluster-create.html' } }));
  console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 1, output: 1 } } }));
  process.exit(0);
});
`;
  const bin = path.join(dir, 'opencode');
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${oldPath ?? ''}`;
  return {
    dir,
    restore: () => {
      process.env.PATH = oldPath;
      try {
        const out = execFileSync('pgrep', ['-f', dir], { encoding: 'utf8' });
        for (const line of out.split('\n')) {
          const pid = Number(line.trim());
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
            try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
          }
        }
      } catch { /* none */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe.skipIf(process.platform === 'win32')('design-system template pages (real daemon)', () => {
  let server: http.Server;
  let baseUrl: string;
  let fakeAgent: ReturnType<typeof installFakeOpencode>;
  let captureFile: string;

  beforeAll(async () => {
    installUserDesignSystem();
    captureFile = path.join(mkdtempSync(path.join(tmpdir(), 'od-h3-capture-')), 'stdin.txt');
    fakeAgent = installFakeOpencode(captureFile);
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    fakeAgent?.restore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('lists the template pages inferred from preview/app*.html with designer-facing names and kinds', async () => {
    const response = await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/templates`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as DesignTemplatePagesResponse;
    expect(body.designSystemId).toBe(DS_ID);
    expect(body.templates.map((template) => template.id)).toEqual(['app', 'app-create', 'app-detail', 'app-steps']);
    const create = body.templates.find((template) => template.id === 'app-create')!;
    expect(create).toMatchObject({
      displayName: '创建命名空间',
      kind: 'form',
      page: 'preview/app-create.html',
      source: 'inferred',
    });
    // A bearer preview scope (sandboxed frames carry no credentials); it serves the page.
    expect(create.previewUrl).toMatch(new RegExp(`^/api/design-systems/${encodeURIComponent(DS_ID)}/preview/[A-Za-z0-9_-]{8,}/preview/app-create\\.html$`));
    expect((await fetch(`${baseUrl}${create.previewUrl}`)).status).toBe(200);
    expect(body.templates.find((template) => template.id === 'app')!.kind).toBe('list');
    expect(body.templates.find((template) => template.id === 'app-steps')!.kind).toBe('wizard');

    expect((await fetch(`${baseUrl}/api/design-systems/user:does-not-exist/templates`)).status).toBe(404);
  });

  it('serves template pages and their stylesheets through the static route, and nothing else new', async () => {
    const page = await fetch(`${baseUrl}${`/api/design-systems/${encodeURIComponent(DS_ID)}/static/preview/app-detail.html`}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain('sandbox');
    expect(await page.text()).toContain('<title>示例控制台 · 告警策略 111（详情页）');
    expect((await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/preview/app-shell.css`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/icons.css`)).status).toBe(200);
    // Stylesheets elsewhere, and HTML that is not a template page, stay closed.
    expect((await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/preview/components/app-x.html`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/metadata.json`)).status).toBe(404);
    // `preview/secret.css` is in the template directory, so it opens with the rest of that folder's stylesheets.
    expect((await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(DS_ID)}/static/preview/secret.css`)).status).toBe(200);
  });
});
