// H4 — the two run-end hooks must run on the real run path (`server.ts` is
// `@ts-nocheck`, and H2's hook once failed silently on a scope bug). A fake
// agent CLI drives a real run:
//   1. The run edits a page the spec references → after the version is
//      recorded, the outdated report is recomputed against that version, the
//      project receives `spec-outdated-changed`, the run stream carries
//      `project_spec_outdated_refreshed` and no `_failed` diagnostic.
//   2. The run writes `docs/project.spec.json` directly → the bytes are put
//      back to the recorded version before the run's version is committed, and
//      the run stream says so (`project_spec_write_reverted`).

import type http from 'node:http';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { delimiter } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROJECT_SPEC_PATH, type ProjectFlowResponse, type ProjectSpec, type SpecOutdatedReport } from '@open-design/contracts';

import { startServer } from '../../src/server.js';
import { gitAvailable } from '../project-history/helpers.js';
import { APPROVE_PAGE, APPROVE_PAGE_HTML, ORDER_PAGE, ORDER_PAGE_HTML, buildDaemonFixtureSpec } from './fixture.js';

const EDITED_PAGE = ORDER_PAGE_HTML.replace('data-od-id="approve-note-input"', 'data-od-id="note-input"');

function installFakeOpencode(): { dir: string; restore: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'od-h4-run-end-bin-'));
  // The prompt decides what the "agent" does: a tamper request writes the spec file directly.
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  fs.mkdirSync(path.join(process.cwd(), 'pages'), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(ORDER_PAGE)}), ${JSON.stringify(EDITED_PAGE)});
  if (prompt.includes('TAMPER-SPEC')) {
    fs.mkdirSync(path.join(process.cwd(), 'docs'), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(PROJECT_SPEC_PATH)}), '{"version":2,"tampered":true}');
  }
  console.log(JSON.stringify({ type: 'step_start' }));
  console.log(JSON.stringify({ type: 'text', part: { text: 'edited the order list' } }));
  if (prompt.includes('FAIL-RUN')) { console.error('agent crashed'); process.exit(1); }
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

type Version = { versionId: string; kind: string; title: string };

describe.skipIf(process.platform === 'win32' || !gitAvailable())('requirement spec run-end hooks (real run path)', () => {
  let server: http.Server;
  let baseUrl: string;
  let fakeAgent: ReturnType<typeof installFakeOpencode>;
  const projectsRoot = () => path.join(process.env.OD_DATA_DIR!, 'projects');

  beforeAll(async () => {
    fakeAgent = installFakeOpencode();
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    fakeAgent?.restore();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;
  const history = async (id: string) => json<{ versions: Version[]; current: string | null }>(await fetch(`${baseUrl}/api/projects/${id}/history`));

  async function recordVersion(id: string, name: string, content: string): Promise<string> {
    const before = new Set((await history(id)).versions.map((v) => v.versionId));
    const w = await fetch(`${baseUrl}/api/projects/${id}/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, content }) });
    expect(w.status).toBe(200);
    const startedAt = Date.now();
    for (;;) {
      const fresh = (await history(id)).versions.find((v) => !before.has(v.versionId));
      if (fresh) return fresh.versionId;
      if (Date.now() - startedAt > 8_000) throw new Error(`no version recorded for ${name}`);
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  async function waitForEditVersion(id: string, seen: Set<string>): Promise<Version> {
    const startedAt = Date.now();
    for (;;) {
      const fresh = (await history(id)).versions.find((v) => !seen.has(v.versionId) && v.kind === 'edit');
      if (fresh) return fresh;
      if (Date.now() - startedAt > 8_000) throw new Error('no edit version recorded');
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  async function setUpProject(): Promise<{ id: string; dir: string; spec: ProjectSpec; specVersionId: string }> {
    const id = `h4-run-end-${randomUUID().slice(0, 8)}`;
    const created = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: id }) });
    expect(created.status).toBe(200);
    await recordVersion(id, ORDER_PAGE, ORDER_PAGE_HTML);
    const versionId = await recordVersion(id, APPROVE_PAGE, APPROVE_PAGE_HTML);
    const flow = await json<ProjectFlowResponse>(await fetch(`${baseUrl}/api/projects/${id}/flow`));
    const nodeFor = (file: string) => flow.nodes.find((node) => node.file === file && node.state === null)!;
    const dir = path.join(projectsRoot(), id);
    const spec = buildDaemonFixtureSpec({ projectId: id, versionId, flowSourceDigest: flow.sourceDigest, orderNodeId: nodeFor(ORDER_PAGE).id, approveNodeId: nodeFor(APPROVE_PAGE).id });
    await mkdir(path.join(dir, 'docs'), { recursive: true });
    await writeFile(path.join(dir, PROJECT_SPEC_PATH), `${JSON.stringify(spec, null, 2)}\n`);
    // A manual question edit is the sanctioned way to get the spec into history (the file API refuses it).
    const seen = new Set((await history(id)).versions.map((v) => v.versionId));
    const patched = await fetch(`${baseUrl}/api/projects/${id}/spec/questions/g1`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'dropped' }) });
    expect(patched.status).toBe(200);
    const edit = await waitForEditVersion(id, seen);
    const current = await json<ProjectSpec>(await fetch(`${baseUrl}/api/projects/${id}/spec`));
    return { id, dir, spec: current, specVersionId: edit.versionId };
  }

  function listenForProjectEvents(id: string, type: string): { seen: Promise<Record<string, unknown>>; stop: () => void } {
    const controller = new AbortController();
    const seen = (async () => {
      const response = await fetch(`${baseUrl}/api/projects/${id}/events`, { signal: controller.signal, headers: { accept: 'text/event-stream' } });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('event stream ended');
        buffer += decoder.decode(value, { stream: true });
        const marker = buffer.indexOf(`event: ${type}\n`);
        if (marker >= 0) {
          const data = /data: (.*)\n/.exec(buffer.slice(marker));
          if (data) return JSON.parse(data[1]!) as Record<string, unknown>;
        }
      }
    })();
    seen.catch(() => undefined);
    return { seen, stop: () => controller.abort() };
  }

  async function runChat(id: string, message: string): Promise<string> {
    const response = await fetch(`${baseUrl}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'opencode', projectId: id, message }) });
    expect(response.ok).toBe(true);
    return response.text();
  }

  it('recomputes the outdated report against the run version and tells the project', async () => {
    const project = await setUpProject();
    const events = listenForProjectEvents(project.id, 'spec-outdated-changed');
    try {
      const body = await runChat(project.id, '把订单列表的审批意见输入框改个 id');
      expect(body).toContain('"status":"succeeded"');
      expect(body).not.toContain('project_spec_outdated_failed');
      expect(body).not.toContain('project_spec_guard_failed');
      expect(body).not.toContain('ReferenceError');
      expect(body).toContain('project_spec_outdated_refreshed');
      expect(body).not.toContain('project_spec_write_reverted');
      const event = await events.seen;
      expect(event).toMatchObject({ type: 'spec-outdated-changed', projectId: project.id });
      expect(event.count as number).toBeGreaterThan(0);
    } finally {
      events.stop();
    }
    // The cached report is the post-run one: keyed on the run's version, with the page's sections stale.
    const current = (await history(project.id)).current!;
    const report = await json<SpecOutdatedReport>(await fetch(`${baseUrl}/api/projects/${project.id}/spec/outdated`));
    expect(report.workingVersionId).toBe(current);
    expect(report.sections.find((row) => row.id === 'screen.order-list.fields')?.reasons.map((r) => r.kind).sort()).toEqual(['element-missing', 'page-changed']);
    expect(report.sections.some((row) => row.id.startsWith('screen.approve.'))).toBe(false);
    const cache = JSON.parse(await readFile(path.join(project.dir, 'od-spec', 'outdated.json'), 'utf8')) as { key: { workingVersionId: string } };
    expect(cache.key.workingVersionId).toBe(current);
  });

  it('puts an agent-written spec.json back to its recorded bytes before the run version is committed', async () => {
    const project = await setUpProject();
    const recordedBytes = await readFile(path.join(project.dir, PROJECT_SPEC_PATH), 'utf8');
    const body = await runChat(project.id, 'TAMPER-SPEC: 顺便改写需求说明');
    expect(body).toContain('"status":"succeeded"');
    expect(body).toContain('project_spec_write_reverted');
    expect(body).toContain(`"reverted":["${PROJECT_SPEC_PATH}"]`);
    expect(body).not.toContain('project_spec_guard_failed');
    expect(await readFile(path.join(project.dir, PROJECT_SPEC_PATH), 'utf8')).toBe(recordedBytes);
    expect(await json<ProjectSpec>(await fetch(`${baseUrl}/api/projects/${project.id}/spec`))).toEqual(project.spec);
    // The run's version carries the page edit, not the tampered spec.
    const versions = (await history(project.id)).versions;
    const runVersion = versions.find((v) => v.kind === 'run');
    expect(runVersion).toBeDefined();
    const files = await json<{ files: Array<{ path: string }> }>(await fetch(`${baseUrl}/api/projects/${project.id}/history/${runVersion!.versionId}`));
    expect(files.files.map((f) => f.path)).toContain(ORDER_PAGE);
    expect(files.files.map((f) => f.path)).not.toContain(PROJECT_SPEC_PATH);
  });

  it('puts an agent-written spec.json back even when the run fails', async () => {
    const project = await setUpProject();
    const recordedBytes = await readFile(path.join(project.dir, PROJECT_SPEC_PATH), 'utf8');
    const before = (await history(project.id)).versions.length;
    const body = await runChat(project.id, 'TAMPER-SPEC FAIL-RUN: 改写需求说明然后崩溃');
    expect(body).toContain('"status":"failed"');
    expect(body).toContain('project_spec_write_reverted');
    expect(body).not.toContain('project_spec_guard_failed');
    // The work tree, and therefore GET /spec, still show the recorded spec; no version was added.
    expect(await readFile(path.join(project.dir, PROJECT_SPEC_PATH), 'utf8')).toBe(recordedBytes);
    expect(await json<ProjectSpec>(await fetch(`${baseUrl}/api/projects/${project.id}/spec`))).toEqual(project.spec);
    expect((await history(project.id)).versions.length).toBe(before);
  });
});
