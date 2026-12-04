// D8 — the run-success hook: a successful run records exactly one version and
// stamps it on the terminal frame, the run status, and the assistant message;
// failed and canceled runs record nothing (including a run failed by the HTML
// snapshot, which runs strictly before the commit); a contended baseline is
// recorded from the tool stream with OD-Contended; a git failure degrades to a
// diagnostic while the run still succeeds.

import type { Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { startServer } from '../../src/server.js';
import { gitAvailable } from './helpers.js';

type StartedServer = { url: string; server: Server; shutdown?: () => Promise<void> | void };
type RunStatus = { id: string; status: string; versionId?: string };

describe.skipIf(process.platform === 'win32' || !gitAvailable())('project history server hook (D8)', () => {
  let started: StartedServer | null = null;
  let binDir: string | null = null;
  const savedEnv = { ...process.env };

  afterEach(async () => {
    await Promise.resolve(started?.shutdown?.());
    if (started?.server) {
      const server = started.server;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    started = null;
    if (binDir) await rm(binDir, { recursive: true, force: true });
    binDir = null;
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }, 30_000);

  async function boot(mode: 'ok' | 'fail' | 'stall'): Promise<{ url: string; projectsRoot: string }> {
    binDir = await mkdtemp(path.join(os.tmpdir(), 'od-hist-bin-'));
    const bin = await writeFakeClaude(binDir, mode);
    quietTelemetry();
    started = (await startServer({ port: 0, returnServer: true })) as StartedServer;
    await putConfig(started.url, {
      agentId: 'claude',
      agentCliEnv: { claude: { CLAUDE_BIN: bin } },
      telemetry: { metrics: false, content: false, artifactManifest: false },
      privacyDecisionAt: Date.now(),
    });
    return { url: started.url, projectsRoot: path.join(process.env.OD_DATA_DIR!, 'projects') };
  }

  it('records files the agent changed without a tool event, such as data files edited from the shell', async () => {
    const { url, projectsRoot } = await boot('ok');
    const { projectId, conversationId } = await createProject(url);
    // The first run creates the repository (its bootstrap imports every file already present).
    const first = await runToEnd(url, projectId, conversationId, 'Build the landing page.');
    expect((await waitForRun(url, first.runId)).status).toBe('succeeded');
    const { runId, end } = await runToEnd(url, projectId, conversationId, 'SHELLDATA register the fonts in manifest.json');
    expect((await waitForRun(url, runId)).status).toBe('succeeded');
    expect(end.versionId).toMatch(/^[0-9a-f]{40}$/u);
    const dir = path.join(projectsRoot, projectId);
    expect(git(dir, ['show', '--name-only', '--format=', 'main'])).toContain('manifest.json');
    expect(git(dir, ['ls-tree', '-r', '--name-only', 'main']).split('\n')).toContain('manifest.json');
    expect(JSON.parse(git(dir, ['show', 'main:manifest.json'])).name).toBe('shell edited');
  });

  it('success → one version on the terminal frame, run status, message row, and history-changed', async () => {
    const { url, projectsRoot } = await boot('ok');
    const { projectId, conversationId } = await createProject(url);
    const events: Array<Record<string, unknown>> = [];
    const stop = subscribeProjectEvents(url, projectId, events);
    const { runId, assistantMessageId, end } = await runToEnd(url, projectId, conversationId, 'Build the landing page.');
    const final = await waitForRun(url, runId);
    expect(final.status).toBe('succeeded');
    expect(end.versionId).toMatch(/^[0-9a-f]{40}$/u);
    expect(final.versionId).toBe(end.versionId);

    const dir = path.join(projectsRoot, projectId);
    const log = git(dir, ['log', '-1', '--format=%B', 'main']);
    expect(log).toContain(`OD-Run-Id: ${runId}`);
    expect(log).toContain('OD-Kind: run');
    expect(log.split('\n')[0]).toMatch(/^feat\(index\): Build the landing page/u);
    expect(git(dir, ['ls-tree', '-r', '--name-only', 'main']).split('\n')).toContain('index.html');

    const { messages } = await (await fetch(`${url}/api/projects/${projectId}/conversations/${conversationId}/messages`)).json() as { messages: Array<{ id: string; historyVersionId?: string }> };
    expect(messages.find((m) => m.id === assistantMessageId)?.historyVersionId).toBe(end.versionId);
    await waitFor(() => events.some((e) => e.type === 'history-changed' && e.versionId === end.versionId), 5_000, 'history-changed');
    stop();

    // A second success → a second version.
    const second = await runToEnd(url, projectId, conversationId, 'Tweak the headline.');
    await waitForRun(url, second.runId);
    expect(second.end.versionId).toMatch(/^[0-9a-f]{40}$/u);
    expect(second.end.versionId).not.toBe(end.versionId);
    // bootstrap + 2 runs
    expect(git(dir, ['rev-list', '--count', 'main'])).toBe('3');

    // GET /history sees both as `run` kind, newest first, current on HEAD.
    const history = await (await fetch(`${url}/api/projects/${projectId}/history`)).json() as { versions: Array<{ versionId: string; kind: string; isCurrent: boolean; run?: { runId: string } }>; current: string };
    // Newest first; the project scaffold that existed before the first run
    // shows as one trailing `import` ("Existing files").
    expect(history.versions.slice(0, 2).map((v) => v.versionId)).toEqual([second.end.versionId, end.versionId]);
    expect(history.versions.slice(2).every((v) => v.kind === 'import')).toBe(true);
    expect(history.versions[0]!.isCurrent).toBe(true);
    expect(history.versions[0]!.run?.runId).toBe(second.runId);
    expect(history.current).toBe(second.end.versionId);
  });

  it('exit 1 → no version; the dirty tree stays', async () => {
    const { url, projectsRoot } = await boot('fail');
    const { projectId, conversationId } = await createProject(url);
    const { runId, end } = await runToEnd(url, projectId, conversationId, 'Fail on purpose.');
    const final = await waitForRun(url, runId);
    expect(final.status).toBe('failed');
    expect(end.versionId).toBeUndefined();
    const dir = path.join(projectsRoot, projectId);
    await expect(stat(path.join(dir, 'index.html'))).resolves.toBeTruthy();
    await expect(stat(path.join(dir, '.git'))).rejects.toThrow();
    const history = await (await fetch(`${url}/api/projects/${projectId}/history`)).json() as { versions: unknown[] };
    expect(history.versions).toEqual([]);
  });

  it('canceled while stalled → no version, even though index.html was written', async () => {
    const { url, projectsRoot } = await boot('stall');
    const { projectId, conversationId } = await createProject(url);
    const runId = await startRun(url, projectId, conversationId, 'Stall after writing.');
    const dir = path.join(projectsRoot, projectId);
    await waitFor(() => existsSync(path.join(dir, 'index.html')), 10_000, 'index.html written');
    const cancel = await fetch(`${url}/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
    expect(cancel.status).toBe(200);
    const final = await waitForRun(url, runId);
    expect(final.status).toBe('canceled');
    expect(final.versionId).toBeUndefined();
    await expect(stat(path.join(dir, '.git'))).rejects.toThrow();
    const history = await (await fetch(`${url}/api/projects/${projectId}/history`)).json() as { versions: unknown[] };
    expect(history.versions).toEqual([]);
  });

  it('HTML snapshot failure → run fails and no version is recorded (commit strictly after the snapshot)', async () => {
    const { url, projectsRoot } = await boot('ok');
    const { projectId, conversationId } = await createProject(url);
    const dir = path.join(projectsRoot, projectId);
    await mkdir(dir, { recursive: true });
    // `.file-versions` as a regular FILE makes the legacy snapshot writer throw.
    await writeFile(path.join(dir, '.file-versions'), 'not a directory');
    const { runId, end, frames } = await runToEnd(url, projectId, conversationId, 'Build the page.');
    const final = await waitForRun(url, runId);
    expect(final.status).toBe('failed');
    expect(frames.filter((f) => f.event === 'error').map((f) => (f.data as { error: { code: string } }).error.code)).toEqual(['HTML_VERSION_SNAPSHOT_FAILED']);
    expect(end.versionId).toBeUndefined();
    expect(final.versionId).toBeUndefined();
    await expect(stat(path.join(dir, '.git'))).rejects.toThrow();
  });

  it('two runs sharing one cwd → the overlapping success carries OD-Contended and the DTO flag', async () => {
    const { url, projectsRoot } = await boot('ok');
    const { projectId, conversationId } = await createProject(url);
    const dir = path.join(projectsRoot, projectId);
    // A sibling run that writes then stalls keeps its baseline open on this cwd.
    const stalled = await startRun(url, projectId, conversationId, 'Please STALL here.');
    await waitFor(() => existsSync(path.join(dir, 'index.html')), 10_000, 'sibling wrote');
    const { runId, end } = await runToEnd(url, projectId, conversationId, 'Overlapping success.');
    const final = await waitForRun(url, runId);
    expect(final.status).toBe('succeeded');
    expect(end.versionId).toMatch(/^[0-9a-f]{40}$/u);
    const log = git(dir, ['log', '-1', '--format=%B', 'main']);
    expect(log).toContain('OD-Contended: true');
    const history = await (await fetch(`${url}/api/projects/${projectId}/history`)).json() as { versions: Array<{ versionId: string; contended: boolean }> };
    expect(history.versions.find((v) => v.versionId === end.versionId)?.contended).toBe(true);
    await fetch(`${url}/api/runs/${encodeURIComponent(stalled)}/cancel`, { method: 'POST' });
    expect((await waitForRun(url, stalled)).versionId).toBeUndefined();
  });

  it('a user upload during an active run is recorded as its own chore right after the run ends', async () => {
    const { url, projectsRoot } = await boot('stall');
    const { projectId, conversationId } = await createProject(url);
    const runId = await startRun(url, projectId, conversationId, 'Stall so a user can upload.');
    const dir = path.join(projectsRoot, projectId);
    await waitFor(() => existsSync(path.join(dir, 'index.html')), 10_000, 'index.html written');
    const upload = await fetch(`${url}/api/projects/${projectId}/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'notes.md', content: '# mid-run upload' }) });
    expect(upload.status).toBe(200);
    // Nothing is recorded while the run is alive.
    await new Promise((r) => setTimeout(r, 900));
    await expect(stat(path.join(dir, '.git'))).rejects.toThrow();
    await fetch(`${url}/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
    expect((await waitForRun(url, runId)).status).toBe('canceled');
    // Held chore lands once the run is over.
    const deadline = Date.now() + 8_000;
    let history: { versions: Array<{ kind: string; title: string }> } = { versions: [] };
    while (Date.now() < deadline) {
      history = await (await fetch(`${url}/api/projects/${projectId}/history`)).json() as typeof history;
      if (history.versions.some((v) => v.kind === 'chore')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(history.versions.filter((v) => v.kind === 'chore').map((v) => v.title)).toEqual(['add notes.md']);
    expect(git(dir, ['ls-tree', '-r', '--name-only', 'main']).split('\n')).toContain('notes.md');
  });

  it('git failure → run still succeeds with a history_commit_failed diagnostic', async () => {
    const { url, projectsRoot } = await boot('ok');
    const { projectId, conversationId } = await createProject(url);
    // Poison the repo location: a FILE named .git makes init fail.
    const dir = path.join(projectsRoot, projectId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, '.git'), 'not a repo');
    const { runId, end, frames } = await runToEnd(url, projectId, conversationId, 'Build anyway.');
    const final = await waitForRun(url, runId);
    expect(final.status).toBe('succeeded');
    expect(end.versionId).toBeUndefined();
    expect(frames.some((f) => f.event === 'diagnostic' && (f.data as { type?: string }).type === 'history_commit_failed')).toBe(true);
    const entries = await readdir(dir);
    expect(entries).toContain('index.html');
  });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
}

function quietTelemetry() {
  delete process.env.POSTHOG_KEY;
  delete process.env.POSTHOG_HOST;
  delete process.env.LANGFUSE_PUBLIC_KEY;
  delete process.env.LANGFUSE_SECRET_KEY;
  delete process.env.LANGFUSE_BASE_URL;
  delete process.env.OPEN_DESIGN_TELEMETRY_RELAY_URL;
}

async function writeFakeClaude(dir: string, mode: 'ok' | 'fail' | 'stall'): Promise<string> {
  const bin = path.join(dir, 'claude');
  await writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { fs.writeSync(1, 'claude-code 1.0.0-hist\\n'); process.exit(0); }
if (process.argv.includes('--help')) { fs.writeSync(1, 'Usage: claude -p\\n'); process.exit(0); }
if (!process.argv.includes('--session-id') && !process.argv.includes('--resume')) { fs.writeSync(1, '{"entries":[]}'); process.exit(0); }
// stdin stays open under --input-format stream-json: read just the first line.
let stdinText = '';
const chunk = Buffer.alloc(65536);
try { for (;;) { const n = fs.readSync(0, chunk, 0, chunk.length, null); if (n <= 0) break; stdinText += chunk.toString('utf8', 0, n); if (stdinText.includes('\\n')) break; } } catch {}
const stall = ${JSON.stringify(mode)} === 'stall' || /STALL/.test(stdinText);
fs.writeFileSync(path.join(process.cwd(), 'index.html'), '<!doctype html><html><body><h1>Landing ' + Date.now() + '</h1></body></html>');
// A shell-side edit (no Write tool event): data files must still be recorded.
if (/SHELLDATA/.test(stdinText)) fs.writeFileSync(path.join(process.cwd(), 'manifest.json'), JSON.stringify({ name: 'shell edited', fonts: ['assets/fonts/x.woff2'] }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'system', subtype: 'init', model: 'hist' }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Wrote index.html' }, { type: 'tool_use', id: 'tu_1', name: 'Write', input: { file_path: path.join(process.cwd(), 'index.html'), content: 'x' } }], stop_reason: 'tool_use' } }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', is_error: false }] } }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' } }) + '\\n');
if (${JSON.stringify(mode)} === 'fail') {
  fs.writeSync(2, 'fatal: intentional failure\\n');
  fs.writeSync(1, JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'failed', usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0, duration_ms: 1 }) + '\\n');
  process.exit(1);
}
fs.writeSync(1, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0, duration_ms: 1, stop_reason: 'end_turn' }) + '\\n');
if (stall) { setInterval(() => {}, 1000); }
else process.exit(0);
`, 'utf8');
  await chmod(bin, 0o755);
  return bin;
}

async function putConfig(url: string, patch: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${url}/api/app-config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  expect(response.status).toBe(200);
}

async function createProject(url: string): Promise<{ projectId: string; conversationId: string }> {
  const projectId = `hist_${randomUUID()}`;
  const response = await fetch(`${url}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: projectId, name: 'History hook', metadata: { kind: 'prototype' }, skipDiscoveryBrief: true }),
  });
  expect(response.status).toBe(200);
  const { conversationId } = (await response.json()) as { conversationId: string };
  return { projectId, conversationId };
}

async function runToEnd(url: string, projectId: string, conversationId: string, message: string) {
  const assistantMessageId = `assistant_${randomUUID()}`;
  const userId = `user_${randomUUID()}`;
  await fetch(`${url}/api/projects/${projectId}/conversations/${conversationId}/messages/${userId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: userId, role: 'user', content: message, createdAt: Date.now() }),
  });
  await fetch(`${url}/api/projects/${projectId}/conversations/${conversationId}/messages/${assistantMessageId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: assistantMessageId, role: 'assistant', content: '', createdAt: Date.now(), runStatus: 'running', agentId: 'claude' }),
  });
  const runResponse = await fetch(`${url}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-od-analytics-device-id': 'hist-test', 'x-od-analytics-session-id': 'hist-session', 'x-od-analytics-client-type': 'web' },
    body: JSON.stringify({ projectId, conversationId, assistantMessageId, clientRequestId: `client_${randomUUID()}`, agentId: 'claude', message, currentPrompt: message }),
  });
  expect(runResponse.status).toBe(202);
  const { runId } = (await runResponse.json()) as { runId: string };
  const frames = await collectRunFrames(url, runId);
  const endFrame = frames.find((f) => f.event === 'end');
  expect(endFrame).toBeDefined();
  return { runId, assistantMessageId, end: endFrame!.data as { versionId?: string; status?: string }, frames };
}

async function startRun(url: string, projectId: string, conversationId: string, message: string): Promise<string> {
  const assistantMessageId = `assistant_${randomUUID()}`;
  await fetch(`${url}/api/projects/${projectId}/conversations/${conversationId}/messages/${assistantMessageId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: assistantMessageId, role: 'assistant', content: '', createdAt: Date.now(), runStatus: 'running', agentId: 'claude' }),
  });
  const runResponse = await fetch(`${url}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-od-analytics-device-id': 'hist-test', 'x-od-analytics-session-id': 'hist-session', 'x-od-analytics-client-type': 'web' },
    body: JSON.stringify({ projectId, conversationId, assistantMessageId, clientRequestId: `client_${randomUUID()}`, agentId: 'claude', message, currentPrompt: message }),
  });
  expect(runResponse.status).toBe(202);
  return ((await runResponse.json()) as { runId: string }).runId;
}

async function collectRunFrames(url: string, runId: string): Promise<Array<{ event: string; data: unknown }>> {
  const response = await fetch(`${url}/api/runs/${encodeURIComponent(runId)}/events`);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const frames: Array<{ event: string; data: unknown }> = [];
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      let data = '';
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      try { frames.push({ event, data: JSON.parse(data) }); } catch { frames.push({ event, data }); }
      if (event === 'end') { reader.cancel().catch(() => {}); return frames; }
    }
  }
  reader.cancel().catch(() => {});
  return frames;
}

function subscribeProjectEvents(url: string, projectId: string, sink: Array<Record<string, unknown>>): () => void {
  const controller = new AbortController();
  (async () => {
    try {
      const response = await fetch(`${url}/api/projects/${projectId}/events`, { signal: controller.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'));
          if (!dataLine) continue;
          try { sink.push(JSON.parse(dataLine.slice(5).trim())); } catch { /* ignore */ }
        }
      }
    } catch { /* aborted */ }
  })();
  return () => controller.abort();
}

async function waitForRun(url: string, runId: string): Promise<RunStatus> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 20_000) {
    const response = await fetch(`${url}/api/runs/${encodeURIComponent(runId)}`);
    const run = (await response.json()) as RunStatus;
    if (run.status === 'failed' || run.status === 'succeeded' || run.status === 'canceled') return run;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`run ${runId} did not finish`);
}

async function waitFor(pred: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!pred()) throw new Error(`timed out waiting for ${label}`);
}
