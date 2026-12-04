// H5 V2 — the agent path on the real daemon: `POST …/variants/expand` starts a
// run whose child prompt carries the page-states directive; the run-end hook
// reads the page back, records the states it finds (sidecar `variants`,
// `source: 'agent'`), reports the one it does not (`variant_state_missing`),
// and copy-page variants are served through `/raw/<page>?od-state=<s>`.
// `server.ts` is `@ts-nocheck`, so the wiring there is only ever proven by
// driving it.

import type http from 'node:http';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { delimiter } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { variantCopyFile, type VariantExpandResponse, type VariantsIndexResponse } from '@open-design/contracts';

import { startServer } from '../../src/server.js';

const LIST_PAGE = `<!doctype html><html><head><title>Policies</title></head>
<body><nav><a data-od-nav="detail.html">Open</a></nav><main data-od-id="main"><table data-od-id="list"><tr><td>row</td></tr></table></main></body></html>`;

/**
 * The fake agent reads its stdin (the composed prompt), then does half the job
 * on purpose: for `add-state` it adds a branch for the FIRST requested state
 * only; for `copy-page` it writes the first copy only. The second state is what
 * `variant_state_missing` must report.
 */
function installFakeOpencode(captureDir: string): { dir: string; restore: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'od-h5-run-bin-'));
  const script = `#!/usr/bin/env node
// A fake cursor-agent: answers the detection probes, then reads the prompt on stdin.
if (process.argv.includes('--version')) { console.log('2026.11.17-test'); process.exit(0); }
if (process.argv.includes('--help')) { console.log('Usage: cursor-agent [options]'); process.exit(0); }
if (process.argv[2] === 'models') { console.log('auto'); process.exit(0); }
const fs = require('node:fs');
const path = require('node:path');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(${JSON.stringify(captureDir)}, Date.now() + '.txt'), input);
  const section = input.slice(input.indexOf('## Page states to add'));
  const states = [...section.matchAll(/^- \\x60([^\\x60]+)\\x60 —/gm)].map((m) => m[1]);
  const first = states[0];
  const pageMatch = /page \\x60([^\\x60]+)\\x60/.exec(section);
  const page = pageMatch ? pageMatch[1] : 'policies.html';
  if (/Do NOT edit/.test(section)) {
    const copyMatch = new RegExp('\\x60' + first.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') + '\\x60[^\\n]*→ \\x60([^\\x60]+)\\x60').exec(section);
    const copy = copyMatch[1];
    fs.mkdirSync(path.dirname(path.join(process.cwd(), copy)), { recursive: true });
    const html = fs.readFileSync(path.join(process.cwd(), page), 'utf8').replace('<body>', '<body data-od-variant-of="' + first + '">').replace('<tr><td>row</td></tr>', '<tr><td>no data</td></tr>');
    fs.writeFileSync(path.join(process.cwd(), copy), html);
  } else {
    const html = fs.readFileSync(path.join(process.cwd(), page), 'utf8');
    const branch = '<script>(function(){var state=new URLSearchParams(location.search).get("od-state");if(state==="' + first + '"){document.querySelector("[data-od-id=list]").innerHTML="<tr><td>no data</td></tr>";}})();</script>';
    fs.writeFileSync(path.join(process.cwd(), page), html.replace('</body>', branch + '</body>'));
  }
  console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'fixture' }));
  console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'added ' + first }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', usage: { inputTokens: 1, outputTokens: 1 } }));
  process.exit(0);
});
`;
  const bin = path.join(dir, 'cursor-agent');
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
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
        }
      } catch { /* none */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe.skipIf(process.platform === 'win32')('variant expansion agent runs (real daemon)', () => {
  let server: http.Server;
  let baseUrl: string;
  let fakeAgent: ReturnType<typeof installFakeOpencode>;
  let captureDir: string;

  beforeAll(async () => {
    captureDir = mkdtempSync(path.join(tmpdir(), 'od-h5-capture-'));
    fakeAgent = installFakeOpencode(captureDir);
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  }, 120_000);

  afterAll(async () => {
    fakeAgent?.restore();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (url: string, body: unknown) => fetch(`${baseUrl}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  async function createProject(id: string, metadata?: Record<string, unknown>): Promise<void> {
    const res = await post('/api/projects', { id, name: id, ...(metadata ? { metadata } : {}) });
    if (res.status !== 200) throw new Error(`create failed: ${res.status} ${await res.text()}`);
    const w = await post(`/api/projects/${id}/files`, { name: 'policies.html', content: LIST_PAGE });
    if (w.status !== 200) throw new Error(`write failed: ${w.status} ${await w.text()}`);
  }
  async function waitForRun(runId: string, timeoutMs = 60_000): Promise<{ status: string }> {
    const startedAt = Date.now();
    for (;;) {
      const status = (await (await fetch(`${baseUrl}/api/runs/${runId}`)).json()) as { status: string };
      if (['succeeded', 'failed', 'canceled'].includes(status.status)) return status;
      if (Date.now() - startedAt > timeoutMs) throw new Error(`run ${runId} did not end (${status.status})`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  async function runEvents(runId: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const res = await fetch(`${baseUrl}/api/runs/${runId}/events`, { signal: controller.signal });
      return await res.text();
    } catch (err) {
      if ((err as Error).name === 'AbortError') return '';
      throw err;
    } finally { clearTimeout(timer); }
  }
  const latestPrompt = () => {
    const files = readdirSync(captureDir).sort();
    return files.length > 0 ? readFileSync(path.join(captureDir, files[files.length - 1]!), 'utf8') : '';
  };
  const expandUrl = (id: string) => `/api/projects/${id}/files/policies.html/variants/expand`;
  const states = [
    { state: 'data:empty', label: '空列表', axes: { data: 'empty' }, hint: '没有数据时的空态' },
    { state: 'data:error', label: '加载失败', axes: { data: 'error' } },
  ];

  it('add-state: the child prompt carries the directive; the state the agent added is recorded, the one it skipped is reported', async () => {
    const id = `h5-expand-${randomUUID().slice(0, 8)}`;
    await createProject(id);
    const res = await post(expandUrl(id), { states, agentId: 'cursor-agent' });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as VariantExpandResponse;
    expect(body).toMatchObject({ file: 'policies.html', mode: 'add-state', states: ['data:empty', 'data:error'] });
    expect(typeof body.runId).toBe('string');
    const status = await waitForRun(body.runId);
    expect(status.status).toBe('succeeded');

    const prompt = latestPrompt();
    expect(prompt).toContain('## Page states to add');
    expect(prompt).toContain('`data:empty` — "空列表" (data = empty): 没有数据时的空态');
    expect(prompt).toContain('The default page (no parameter) must render exactly as before');
    // The user row names the page and the states in the designer's words.
    expect(prompt).toContain('Add 2 named states to the page `policies.html`');

    const html = await (await fetch(`${baseUrl}/api/projects/${id}/files/policies.html`)).text();
    expect(html).toContain('state==="data:empty"');
    const index = (await (await fetch(`${baseUrl}/api/projects/${id}/files/policies.html/variants`)).json()) as VariantsIndexResponse;
    expect(index.discoveredStates).toEqual(['data:empty']);
    expect(index.index?.states).toEqual([expect.objectContaining({ state: 'data:empty', label: '空列表', axes: { data: 'empty' }, source: 'agent', runId: body.runId })]);
    expect(index.index?.states.some((entry) => entry.state === 'data:error')).toBe(false);

    const events = await runEvents(body.runId);
    expect(events).toContain('variant_state_missing');
    expect(events).toContain('"state":"data:error"');
    expect(events).toContain('variant_states_recorded');
    expect(events).not.toContain('variant_states_failed');
  }, 90_000);

  it('copy-page: the copy lands under <page>.variants/, gets variantOf, and /raw?od-state serves it for the original page', async () => {
    const id = `h5-copy-${randomUUID().slice(0, 8)}`;
    await createProject(id, { importedFrom: 'folder' });
    // An imported folder's pages are never rewritten: add-state is refused, copy-page is the way.
    const refused = await post(expandUrl(id), { states });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('VARIANT_MODE_UNSUPPORTED');

    const res = await post(expandUrl(id), { states, mode: 'copy-page', agentId: 'cursor-agent' });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as VariantExpandResponse;
    const copyStatus = await waitForRun(body.runId);
    expect(copyStatus.status, await runEvents(body.runId)).toBe('succeeded');
    expect(latestPrompt()).toContain('Do NOT edit `policies.html`');

    const index = (await (await fetch(`${baseUrl}/api/projects/${id}/files/policies.html/variants`)).json()) as VariantsIndexResponse;
    const copyFile = variantCopyFile('policies.html', 'data:empty');
    expect(index.index?.copies).toEqual([{ state: 'data:empty', file: copyFile }]);
    expect(index.index?.states).toEqual([expect.objectContaining({ state: 'data:empty', source: 'agent' })]);
    const listing = (await (await fetch(`${baseUrl}/api/projects/${id}/files`)).json()) as { files: Array<{ name: string; artifactManifest?: { metadata?: Record<string, unknown> } }> };
    const copy = listing.files.find((file) => file.name === copyFile);
    expect(copy?.artifactManifest?.metadata?.variantOf).toMatchObject({ version: 1, file: 'policies.html', state: 'data:empty', axes: { data: 'empty' }, runId: body.runId });
    // The original is untouched; the state is reachable at the original's address.
    expect(await (await fetch(`${baseUrl}/api/projects/${id}/files/policies.html`)).text()).toBe(LIST_PAGE);
    const served = await fetch(`${baseUrl}/api/projects/${id}/raw/policies.html?od-state=data%3Aempty`);
    expect(served.status).toBe(200);
    expect(await served.text()).toContain('no data');
    expect(await (await fetch(`${baseUrl}/api/projects/${id}/raw/policies.html?od-state=data%3Aerror`)).text()).not.toContain('no data');
    expect(await runEvents(body.runId)).toContain('"state":"data:error"');

    // Q5: deleting the page deletes the copies that only exist as its states.
    expect((await fetch(`${baseUrl}/api/projects/${id}/raw/${copyFile}`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/projects/${id}/files/policies.html`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/projects/${id}/raw/${copyFile}`)).status).toBe(404);
    const after = (await (await fetch(`${baseUrl}/api/projects/${id}/files`)).json()) as { files: Array<{ name: string }> };
    expect(after.files.map((file) => file.name)).not.toContain(copyFile);
  }, 90_000);

  it('refuses more than the per-run cap, states the page already has, a bad name, and the generic chat route', async () => {
    const id = `h5-expand-gates-${randomUUID().slice(0, 8)}`;
    await createProject(id);
    const many = Array.from({ length: 9 }, (_, i) => ({ state: `s${i}`, label: `s${i}`, axes: {} }));
    expect((await post(expandUrl(id), { states: many })).status).toBe(400);
    expect((await post(expandUrl(id), { states: [{ state: 'bad name!', label: 'x', axes: {} }] })).status).toBe(400);
    expect((await post(expandUrl(id), { states: [] })).status).toBe(400);
    expect((await post(expandUrl(id), { states, mode: 'teleport' })).status).toBe(400);
    const chat = await post('/api/chat', { agentId: 'cursor-agent', projectId: id, message: 'x', variantExpansion: { file: 'policies.html', mode: 'add-state', states } });
    expect(chat.status).toBe(400);
    expect(await chat.text()).toContain('variants/expand');
    // The variants matcher only takes HTML; a stylesheet path falls through to the plain file routes.
    expect([400, 404]).toContain((await post(`/api/projects/${id}/files/style.css/variants/expand`, { states })).status);
  });
});
