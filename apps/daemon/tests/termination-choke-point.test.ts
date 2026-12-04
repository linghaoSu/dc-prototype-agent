// F13c §10 server-level — every teardown of a physical attempt (cancel, the
// inactivity watchdog + same-run retry, daemon shutdown) reaches
// `ExecutionIsolation.signal` with the ownership captured for THAT attempt and
// never a successor's. `startServer({ isolationFactory })` wraps the process
// implementation in a recorder; mock CLIs keep the daemon single-user.
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { startServer } from '../src/server.js';
import {
  createExecutionIsolation,
  type CreateExecutionIsolationDeps,
  type ExecutionIsolation,
  type RunOwnership,
} from '../src/services/execution-isolation/index.js';

type StartedServer = { url: string; server: Server; shutdown?: () => Promise<void> | void };
type RunStatus = { id: string; status: string; exitCode: number | null; signal: string | null; processGroupId: number | string | null; isolation?: { kind: string; subjectId: string } | null };

type Recorded = {
  spawns: Array<{ runId: string; attempt: number; ownership: RunOwnership }>;
  signals: Array<{ ownership: RunOwnership; signal: string }>;
  releases: Array<{ runId: string }>;
  kinds: string[];
};

function recorderFactory(recorded: Recorded) {
  return async (deps: CreateExecutionIsolationDeps): Promise<ExecutionIsolation> => {
    recorded.kinds.push(deps.kind);
    const inner = await createExecutionIsolation(deps);
    return {
      ...inner,
      spawn(handle, invocation, opts) {
        const r = inner.spawn(handle, invocation, opts);
        recorded.spawns.push({ runId: opts.runId, attempt: opts.attempt, ownership: r.ownership });
        return r;
      },
      async signal(ownership, signal) {
        recorded.signals.push({ ownership, signal });
        return inner.signal(ownership, signal);
      },
      async release(handle, runId) {
        recorded.releases.push({ runId });
        return inner.release(handle, runId);
      },
    };
  };
}

describe.skipIf(process.platform === 'win32')('termination choke point (F13c)', () => {
  const originalEnv = snapshotEnv();
  let started: StartedServer | null = null;
  let binDir: string | null = null;
  let leakedPids: number[] = [];

  afterEach(async () => {
    for (const pid of leakedPids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    leakedPids = [];
    await Promise.resolve(started?.shutdown?.());
    if (started?.server) await new Promise<void>((resolve) => started?.server.close(() => resolve()));
    started = null;
    if (binDir) await rm(binDir, { recursive: true, force: true });
    binDir = null;
    restoreEnv(originalEnv);
  });

  it('cancel reaches isolation.signal with the attempt ownership; process kind; single-user constructs process', async () => {
    binDir = await mkdtemp(path.join(os.tmpdir(), 'od-choke-bin-'));
    const fakeClaude = await writeStallingClaude(binDir);
    quietTelemetry();
    const recorded: Recorded = { spawns: [], signals: [], releases: [], kinds: [] };
    started = (await startServer({ port: 0, returnServer: true, isolationFactory: recorderFactory(recorded) })) as StartedServer;
    expect(recorded.kinds).toEqual(['process']);
    await putConfig(started.url, {
      agentId: 'claude',
      agentCliEnv: { claude: { CLAUDE_BIN: fakeClaude } },
      telemetry: { metrics: false, content: false, artifactManifest: false },
      privacyDecisionAt: Date.now(),
    });
    const { runId } = await createRun(started.url, 'stall then get canceled');
    // wait for the spawn
    await waitFor(() => recorded.spawns.length === 1, 10_000, 'spawn');
    const spawned = recorded.spawns[0]!;
    expect(spawned.runId).toBe(runId);
    expect(spawned.attempt).toBe(0);
    expect(spawned.ownership.kind).toBe('process');
    const pgid = (spawned.ownership as { pgid: number }).pgid;
    expect(Number.isInteger(pgid)).toBe(true);
    leakedPids.push(pgid);
    const status0 = await getRun(started.url, runId);
    expect(status0.processGroupId).toBe(pgid);
    expect(status0.isolation).toEqual({ kind: 'process', subjectId: 'process' });

    const cancel = await fetch(`${started.url}/api/runs/${runId}/cancel`, { method: 'POST' });
    expect(cancel.status).toBe(200);
    const final = await waitForRun(started.url, runId);
    expect(final.status).toBe('canceled');
    const sigs = recorded.signals.filter((s) => (s.ownership as { pgid: number }).pgid === pgid);
    expect(sigs.length).toBeGreaterThan(0);
    expect(sigs[0]!.signal).toBe('SIGTERM');
    // every signal that fired targeted this attempt's ownership
    for (const s of recorded.signals) expect(s.ownership).toEqual(spawned.ownership);
    await waitFor(() => recorded.releases.some((r) => r.runId === runId), 5_000, 'release');
  });

  it('watchdog retry: the failed attempt is signalled with its own ownership, never the successor; shutdown signals the live one', async () => {
    binDir = await mkdtemp(path.join(os.tmpdir(), 'od-choke-bin-'));
    const { bin: fakeClaude, pidsPath } = await writeRetryingClaude(binDir);
    quietTelemetry();
    process.env.OD_CHAT_RUN_INACTIVITY_TIMEOUT_MS = '1200';
    const recorded: Recorded = { spawns: [], signals: [], releases: [], kinds: [] };
    started = (await startServer({ port: 0, returnServer: true, isolationFactory: recorderFactory(recorded) })) as StartedServer;
    await putConfig(started.url, {
      agentId: 'claude',
      agentCliEnv: { claude: { CLAUDE_BIN: fakeClaude } },
      telemetry: { metrics: false, content: false, artifactManifest: false },
      privacyDecisionAt: Date.now(),
    });
    const { runId } = await createRun(started.url, 'stall, retry, then hang until shutdown');
    await waitFor(() => recorded.spawns.length === 2, 15_000, 'two spawns (watchdog retry)');
    const [gen0, gen1] = recorded.spawns as [Recorded['spawns'][number], Recorded['spawns'][number]];
    expect(gen0.attempt).toBe(0);
    expect(gen1.attempt).toBe(1);
    const pg0 = (gen0.ownership as { pgid: number }).pgid;
    const pg1 = (gen1.ownership as { pgid: number }).pgid;
    expect(pg0).not.toBe(pg1);
    leakedPids.push(pg0, pg1);
    const pids = (await readFile(pidsPath, 'utf8')).trim().split('\n').map(Number);
    expect(pids).toContain(pg0);
    // the failed generation was torn down through isolation with ITS ownership
    await waitFor(() => recorded.signals.some((s) => (s.ownership as { pgid: number }).pgid === pg0), 5_000, 'gen0 signal');
    // the successor has not been signalled by the retry teardown
    expect(recorded.signals.filter((s) => (s.ownership as { pgid: number }).pgid === pg1)).toEqual([]);
    // daemon shutdown terminates the live attempt through isolation
    await Promise.resolve(started.shutdown?.());
    await waitFor(() => recorded.signals.some((s) => (s.ownership as { pgid: number }).pgid === pg1), 5_000, 'gen1 signal on shutdown');
    for (const s of recorded.signals) expect([pg0, pg1]).toContain((s.ownership as { pgid: number }).pgid);
  });
});

function quietTelemetry() {
  delete process.env.POSTHOG_KEY;
  delete process.env.POSTHOG_HOST;
  delete process.env.LANGFUSE_PUBLIC_KEY;
  delete process.env.LANGFUSE_SECRET_KEY;
  delete process.env.LANGFUSE_BASE_URL;
  delete process.env.OPEN_DESIGN_TELEMETRY_RELAY_URL;
}

async function writeStallingClaude(dir: string): Promise<string> {
  const bin = path.join(dir, 'claude');
  await writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { fs.writeSync(1, 'claude-code 1.0.0-choke\\n'); process.exit(0); }
if (process.argv.includes('--help')) { fs.writeSync(1, 'Usage: claude -p\\n'); process.exit(0); }
if (!process.argv.includes('--session-id') && !process.argv.includes('--resume')) { fs.writeSync(1, '{"entries":[]}'); process.exit(0); }
fs.writeSync(1, JSON.stringify({ type: 'system', subtype: 'init', model: 'choke' }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'working…' }], stop_reason: null } }) + '\\n');
setInterval(() => {}, 1000);
`, 'utf8');
  await chmod(bin, 0o755);
  return bin;
}

async function writeRetryingClaude(dir: string): Promise<{ bin: string; pidsPath: string }> {
  const bin = path.join(dir, 'claude');
  const counterPath = path.join(dir, 'attempts');
  const pidsPath = path.join(dir, 'pids');
  await writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { fs.writeSync(1, 'claude-code 1.0.0-choke\\n'); process.exit(0); }
if (process.argv.includes('--help')) { fs.writeSync(1, 'Usage: claude -p\\n'); process.exit(0); }
if (!process.argv.includes('--session-id') && !process.argv.includes('--resume')) { fs.writeSync(1, '{"entries":[]}'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(pidsPath)}, process.pid + '\\n');
let attempts = 0;
try { attempts = Number(fs.readFileSync(${JSON.stringify(counterPath)}, 'utf8')) || 0; } catch {}
fs.writeFileSync(${JSON.stringify(counterPath)}, String(attempts + 1));
if (attempts === 0) {
  // silent stall → inactivity watchdog → retryable first-token failure
  setTimeout(() => process.exit(0), 120000);
} else {
  fs.writeSync(1, JSON.stringify({ type: 'system', subtype: 'init', model: 'choke' }) + '\\n');
  fs.writeSync(1, JSON.stringify({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'recovered, still working…' }], stop_reason: null } }) + '\\n');
  setInterval(() => { fs.writeSync(1, JSON.stringify({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: '.' }], stop_reason: null } }) + '\\n'); }, 500);
}
`, 'utf8');
  await chmod(bin, 0o755);
  return { bin, pidsPath };
}

function snapshotEnv(): Record<string, string | undefined> {
  const keys = ['LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_BASE_URL', 'OPEN_DESIGN_TELEMETRY_RELAY_URL', 'POSTHOG_KEY', 'POSTHOG_HOST', 'OD_CHAT_RUN_INACTIVITY_TIMEOUT_MS'];
  return Object.fromEntries(keys.map((k) => [k, process.env[k]]));
}

function restoreEnv(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function putConfig(url: string, patch: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${url}/api/app-config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  expect(response.status).toBe(200);
}

async function createRun(url: string, message: string): Promise<{ runId: string }> {
  const projectId = `choke_${randomUUID()}`;
  const projectResponse = await fetch(`${url}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: projectId, name: 'Termination choke point', metadata: { kind: 'prototype' }, skipDiscoveryBrief: true }),
  });
  expect(projectResponse.status).toBe(200);
  const { conversationId } = (await projectResponse.json()) as { conversationId: string };
  const runResponse = await fetch(`${url}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-od-analytics-device-id': 'choke-test', 'x-od-analytics-session-id': 'choke-session', 'x-od-analytics-client-type': 'web' },
    body: JSON.stringify({ projectId, conversationId, assistantMessageId: `assistant_${randomUUID()}`, clientRequestId: `client_${randomUUID()}`, agentId: 'claude', message, currentPrompt: message }),
  });
  expect(runResponse.status).toBe(202);
  return (await runResponse.json()) as { runId: string };
}

async function getRun(url: string, runId: string): Promise<RunStatus> {
  const response = await fetch(`${url}/api/runs/${encodeURIComponent(runId)}`);
  expect(response.status).toBe(200);
  return (await response.json()) as RunStatus;
}

async function waitForRun(url: string, runId: string): Promise<RunStatus> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 15_000) {
    const run = await getRun(url, runId);
    if (run.status === 'failed' || run.status === 'succeeded' || run.status === 'canceled') return run;
    await delay(100);
  }
  throw new Error(`run ${runId} did not finish`);
}

async function waitFor(pred: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (pred()) return;
    await delay(50);
  }
  if (!pred()) throw new Error(`timed out waiting for ${label}`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
