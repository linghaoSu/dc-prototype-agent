// A Kubernetes subject sees the project under its own mount path, not the
// daemon host's. The Codex app-server child stores the `cwd` it receives on
// `thread/start` inside its durable thread, and a resumed thread ignores any
// cwd repeated on `thread/resume`. So, under a projecting isolation backend:
//   1. `thread/start` must carry the PROJECTED cwd (the path the child can
//      actually open), never the host path;
//   2. the persisted resume identity (`agent_sessions.cwd`) must be that same
//      projected path, so the next turn resumes the thread instead of
//      invalidating it on a host/subject cwd mismatch.
//
// Driven end to end through a real single-user daemon: the isolation factory
// wraps the process implementation, reports the `kubernetes` kind and maps the
// project root to `/workspace/…` the way the Kubernetes backend does, while the
// fake app-server still runs locally and records every frame it is sent.
// (Replaces a source-text count of `cwd: agentSessionCwd` sites that broke
// each time the run start moved files — #24b step 5.1.)

import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { startServer } from '../src/server.js';
import {
  createExecutionIsolation,
  type CreateExecutionIsolationDeps,
  type ExecutionIsolation,
} from '../src/services/execution-isolation/index.js';

type StartedServer = { url: string; server: Server; shutdown?: () => Promise<void> | void };
type RunStatus = { id: string; status: string; error: string | null; errorCode: string | null };
type Frame = { method: string; params?: Record<string, unknown>; childCwd: string };

const THREAD_ID = '019f0000-0000-7000-8000-00000000c0de';
const SUBJECT_ROOT = '/workspace/od-projects';

/**
 * The process implementation, presented as the Kubernetes kind with its path
 * projection: anything under the daemon's projects root maps under
 * `SUBJECT_ROOT`. Spawning stays local (the inner `spawn` uses the host cwd).
 */
function projectingFactory(projectsRoot: () => string) {
  return async (deps: CreateExecutionIsolationDeps): Promise<ExecutionIsolation> => {
    const inner = await createExecutionIsolation(deps);
    return {
      ...inner,
      kind: 'kubernetes',
      mapPath(handle, hostPath) {
        const root = projectsRoot();
        const relative = path.relative(root, hostPath);
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
          return path.posix.join(SUBJECT_ROOT, ...relative.split(path.sep));
        }
        return inner.mapPath(handle, hostPath);
      },
    } as ExecutionIsolation;
  };
}

describe.skipIf(process.platform === 'win32')('codex app-server cwd under a projecting isolation backend', () => {
  const originalEnv = snapshotEnv();
  let started: StartedServer | null = null;
  let binDir: string | null = null;

  afterEach(async () => {
    await Promise.resolve(started?.shutdown?.());
    if (started?.server) await new Promise<void>((resolve) => started?.server.close(() => resolve()));
    started = null;
    if (binDir) await rm(binDir, { recursive: true, force: true });
    binDir = null;
    restoreEnv(originalEnv);
  });

  it('sends thread/start the projected cwd, persists the resume identity under it, and resumes the thread on the next turn', async () => {
    binDir = await mkdtemp(path.join(os.tmpdir(), 'od-codex-projected-cwd-'));
    const { bin, framesPath } = await writeFakeAppServer(binDir);
    process.env.OD_CODEX_TRANSPORT = 'app-server';
    process.env.OD_NEXT_STRATEGY_ROLLOUT = 'off';
    clearTelemetryEnv();
    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('tests/setup.ts provides OD_DATA_DIR');
    const projectsRoot = () => path.join(dataDir, 'projects');

    started = (await startServer({ port: 0, returnServer: true, isolationFactory: projectingFactory(projectsRoot) })) as StartedServer;
    await putConfig(started.url, {
      agentId: 'codex',
      agentCliEnv: { codex: { CODEX_BIN: bin, CODEX_HOME: binDir } },
      telemetry: { metrics: false, content: false, artifactManifest: false },
      privacyDecisionAt: Date.now(),
    });
    const { projectId, conversationId } = await createConversation(started.url);
    const hostCwd = path.join(projectsRoot(), projectId);
    const subjectCwd = `${SUBJECT_ROOT}/${projectId}`;

    const turn1 = await sendRunAndWait(started.url, projectId, conversationId, 'first request');
    expect(turn1.status, turn1.error ?? '').toBe('succeeded');
    const turn2 = await sendRunAndWait(started.url, projectId, conversationId, 'second request');
    expect(turn2.status, turn2.error ?? '').toBe('succeeded');

    // This conversation's chat turns: the child ran in the host project dir.
    // `process.cwd()` in the child is the real path (macOS: /var → /private/var).
    const hostCwdReal = await realpath(hostCwd);
    const frames = (await readFrames(framesPath)).filter((frame) => frame.childCwd === hostCwdReal);
    const opened = frames.filter((frame) => frame.method === 'thread/start' || frame.method === 'thread/resume');
    expect(opened.map((frame) => frame.method)).toEqual(['thread/start', 'thread/resume']);
    const [start, resume] = opened as [Frame, Frame];

    // (1) The child is told the path it can open, never the daemon host path.
    expect(start.params?.cwd).toBe(subjectCwd);
    expect(JSON.stringify(start.params)).not.toContain(hostCwd);

    // (2) The durable resume identity is keyed by that projected cwd …
    const db = new Database(path.join(dataDir, 'app.sqlite'), { readonly: true });
    try {
      const row = db
        .prepare('SELECT session_id, cwd FROM agent_sessions WHERE conversation_id = ? AND agent_id = ?')
        .get(conversationId, 'codex') as { session_id: string; cwd: string } | undefined;
      expect(row).toEqual({ session_id: THREAD_ID, cwd: subjectCwd });
    } finally {
      db.close();
    }
    // … which is why turn 2 resumes the same thread instead of reseeding.
    expect(resume.params?.threadId).toBe(THREAD_ID);
    expect(resume.params?.cwd).toBe(subjectCwd);
  }, 60_000);
});

async function writeFakeAppServer(dir: string): Promise<{ bin: string; framesPath: string }> {
  const bin = path.join(dir, 'codex');
  const framesPath = path.join(dir, 'frames.jsonl');
  await writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('codex-cli 0.147.0'); process.exit(0); }
if (argv.includes('--help')) { console.log('Usage: codex app-server'); process.exit(0); }
if (!argv.includes('app-server')) process.exit(0);
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const thread = { id: ${JSON.stringify(THREAD_ID)} };
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(framesPath)}, JSON.stringify({ method: frame.method, params: frame.params, childCwd: process.cwd() }) + '\\n');
  if (frame.method === 'initialize') send({ id: frame.id, result: { userAgent: 'codex/0.147.0' } });
  else if (frame.method === 'thread/start' || frame.method === 'thread/resume') send({ id: frame.id, result: { thread } });
  else if (frame.method === 'turn/start') {
    send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'turn/started', params: { threadId: thread.id, turn: { id: 'turn-1', status: 'inProgress' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: thread.id, turnId: 'turn-1', itemId: 'answer', delta: 'done.' } });
    send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'turn-1', status: 'completed', items: [] } } });
  } else if (frame.method === 'turn/interrupt') process.exit(130);
  else if (frame.id !== undefined) send({ id: frame.id, result: {} });
});
`, 'utf8');
  await chmod(bin, 0o755);
  return { bin, framesPath };
}

async function readFrames(framesPath: string): Promise<Frame[]> {
  let raw = '';
  try {
    raw = await readFile(framesPath, 'utf8');
  } catch {
    return [];
  }
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Frame);
}

async function createConversation(url: string): Promise<{ projectId: string; conversationId: string }> {
  const projectId = `codex_projected_${randomUUID()}`;
  const response = await fetch(`${url}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: projectId, name: 'Codex projected cwd', metadata: { kind: 'prototype' }, skipDiscoveryBrief: true }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { conversationId: string };
  return { projectId, conversationId: body.conversationId };
}

async function sendRunAndWait(url: string, projectId: string, conversationId: string, message: string): Promise<RunStatus> {
  const response = await fetch(`${url}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      projectId,
      conversationId,
      assistantMessageId: `assistant_${randomUUID()}`,
      clientRequestId: `client_${randomUUID()}`,
      agentId: 'codex',
      message,
      currentPrompt: message,
    }),
  });
  expect(response.status).toBe(202);
  const { runId } = (await response.json()) as { runId: string };
  const startedAt = Date.now();
  while (Date.now() - startedAt < 20_000) {
    const status = await fetch(`${url}/api/runs/${encodeURIComponent(runId)}`);
    const run = (await status.json()) as RunStatus;
    if (run.status === 'failed' || run.status === 'succeeded' || run.status === 'canceled') return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`run ${runId} did not finish`);
}

async function putConfig(url: string, patch: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${url}/api/app-config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  expect(response.status).toBe(200);
}

function snapshotEnv(): Record<string, string | undefined> {
  const keys = ['OD_CODEX_TRANSPORT', 'OD_NEXT_STRATEGY_ROLLOUT', 'POSTHOG_KEY', 'POSTHOG_HOST', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_BASE_URL', 'OPEN_DESIGN_TELEMETRY_RELAY_URL'];
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function clearTelemetryEnv(): void {
  for (const key of ['POSTHOG_KEY', 'POSTHOG_HOST', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_BASE_URL', 'OPEN_DESIGN_TELEMETRY_RELAY_URL']) {
    delete process.env[key];
  }
}
