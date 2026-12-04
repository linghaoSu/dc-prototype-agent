import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path, { delimiter } from 'node:path';
import { register } from 'prom-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { claudeAgentDef } from '../../src/runtimes/defs/claude.js';
import { classifyRunFailure } from '../../src/run-failure-classification.js';
import { summarizeRunDiagnosticsForAnalytics } from '../../src/run-diagnostics.js';
import { deriveRunErrorCode, runResultFromStatus } from '../../src/run-result.js';

type StartedServer = {
  url: string;
  server: Server;
  shutdown?: () => Promise<void> | void;
};

type RunStatus = {
  id: string;
  projectId: string;
  conversationId: string;
  assistantMessageId: string;
  agentId: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  errorCode: string | null;
  /** The daemon's own settled verdict, published on the terminal run status. */
  failureCategory: string | null;
  failureDetail: string | null;
  eventsLogPath: string;
};

type RunEvent = {
  event: string;
  data: unknown;
};

type IngestionEvent = { type: string; body: Record<string, any> };

/**
 * One Run's place in the OD Next task hierarchy as Langfuse received it: the
 * `strategy-task:<taskExecutionId>` trace plus the `strategy-stage:<stage>`
 * child span that owns this `runId`.
 */
type TaskRunObservation = {
  trace: IngestionEvent;
  span: IngestionEvent;
  taskExecutionId: string;
};

describe('run failure telemetry smoke', () => {
  const originalEnv = snapshotEnv();
  let started: StartedServer | null = null;
  let binDir: string | null = null;
  let dataDirs: string[] = [];
  let ingestion: Awaited<ReturnType<typeof startLangfuseIngestion>> | null = null;
  let restoreSetTimeout: (() => void) | null = null;

  afterEach(async () => {
    restoreSetTimeout?.();
    restoreSetTimeout = null;
    await stopDaemon();
    await Promise.resolve(ingestion?.close());
    ingestion = null;
    if (binDir) await rm(binDir, { recursive: true, force: true });
    binDir = null;
    for (const root of dataDirs) await removeDataDir(root);
    dataDirs = [];
    restoreEnv(originalEnv);
    // server.ts registers prom-client metrics on the shared default registry
    // at import time, so the registry has to be emptied before the next case
    // re-imports it against its own data root.
    register.clear();
    vi.resetModules();
  });

  async function stopDaemon(): Promise<void> {
    const current = started;
    started = null;
    if (!current) return;
    await Promise.resolve(current.shutdown?.());
    current.server.closeAllConnections?.();
    current.server.closeIdleConnections?.();
    await new Promise<void>((resolve) => current.server.close(() => resolve()));
  }

  /**
   * Each case owns its daemon data root.
   *
   * `server.ts` resolves `OD_DATA_DIR` into `RUNTIME_DATA_DIR` once at module
   * import time, so a fresh root only takes effect behind `vi.resetModules()`
   * plus a dynamic import. Sharing one root across cases let the first case's
   * failures latch the OD Next rollout stop in SQLite, which silently pushed
   * later cases onto the legacy single-Run reporter and made their telemetry
   * assertions pass against a path they were not meant to exercise.
   */
  async function startIsolatedServer(): Promise<StartedServer> {
    await stopDaemon();
    // A second daemon in the same worker would re-register the prom-client
    // metrics that server.ts owns, so drop the previous registration first.
    register.clear();
    vi.resetModules();
    const root = await mkdtemp(path.join(os.tmpdir(), 'od-run-failure-smoke-data-'));
    dataDirs.push(root);
    process.env.OD_DATA_DIR = root;
    const serverModule = await import('../../src/server.js') as unknown as {
      startServer(options: { port: number; returnServer: true }): Promise<StartedServer>;
    };
    return await serverModule.startServer({ port: 0, returnServer: true });
  }

  it('reports the terminal Langfuse fallback for headerless run requests', async () => {
    binDir = await mkdtemp(path.join(os.tmpdir(), 'od-run-failure-fallback-bin-'));
    await writeFakeClaude(binDir, 'claude-terminal-failure', 'terminal fallback smoke failure');

    ingestion = await startLangfuseIngestion();
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
    process.env.LANGFUSE_SECRET_KEY = 'sk-test';
    process.env.LANGFUSE_BASE_URL = ingestion.url;
    delete process.env.OPEN_DESIGN_TELEMETRY_RELAY_URL;
    delete process.env.POSTHOG_KEY;

    started = await startIsolatedServer();
    await putConfig(started.url, {
      agentId: 'claude',
      agentCliEnv: { claude: { CLAUDE_BIN: path.join(binDir, 'claude-terminal-failure') } },
      telemetry: { metrics: true, content: true, artifactManifest: false },
      privacyDecisionAt: Date.now(),
      // Task-hierarchy reporting only exists for an admitted Run.
      odNextStrategyMode: 'active',
    });

    // Create the project before accelerating 15s timers: POST /api/projects
    // races its own 15s preparation deadline, and the blunt setTimeout stub
    // would fire that deadline immediately and answer 504 instead of 200.
    const project = await createSmokeProject(started.url, 'headerless_terminal_fallback');
    restoreSetTimeout = accelerateLangfuseTerminalFallbackDelay();
    const run = await startAndWaitForRun(started.url, project, {
      caseId: 'headerless_terminal_fallback',
      agentId: 'claude',
      message: 'od-failure-smoke-headerless-terminal-fallback',
    });

    const observed = await ingestion.waitForTaskRunObservation(run.id);
    expect(observed.trace.body.id).toBe(`strategy-task:${observed.taskExecutionId}`);
    expect(observed.trace.body.name).toBe('open-design-strategy-task');
    expect(observed.span.body.id).toBe(`task-run:${observed.taskExecutionId}:${run.id}`);
    expect(observed.span.body.metadata.errorCode).toBe(deriveRunErrorCode(run));
  }, 60_000);

  it('reports terminal fallback with buffered content when final telemetry never arrives', async () => {
    binDir = await mkdtemp(path.join(os.tmpdir(), 'od-run-failure-buffered-fallback-bin-'));
    await writeFakeClaude(binDir, 'claude-buffered-fallback', 'buffered fallback smoke failure');

    ingestion = await startLangfuseIngestion();
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
    process.env.LANGFUSE_SECRET_KEY = 'sk-test';
    process.env.LANGFUSE_BASE_URL = ingestion.url;
    delete process.env.OPEN_DESIGN_TELEMETRY_RELAY_URL;
    delete process.env.POSTHOG_KEY;

    started = await startIsolatedServer();
    await putConfig(started.url, {
      agentId: 'claude',
      agentCliEnv: { claude: { CLAUDE_BIN: path.join(binDir, 'claude-buffered-fallback') } },
      telemetry: { metrics: true, content: true, artifactManifest: false },
      privacyDecisionAt: Date.now(),
      // Task-hierarchy reporting only exists for an admitted Run.
      odNextStrategyMode: 'active',
    });

    // Same ordering as above: keep the create's own 15s deadline out of the
    // accelerated window so a cold catalogue read cannot answer 504.
    const project = await createSmokeProject(started.url, 'buffered_unfinalized_failed_message');
    restoreSetTimeout = accelerateLangfuseTerminalFallbackDelay(1000);
    const run = await startAndWaitForRun(started.url, project, {
      caseId: 'buffered_unfinalized_failed_message',
      agentId: 'claude',
      message: 'od-failure-smoke-buffered-unfinalized-message',
    });
    const bufferedContent = 'buffered unfinalized failed assistant content';

    await saveAssistantMessage(started.url, run, {
      content: bufferedContent,
      producedFiles: [{ name: 'buffered-fallback.html', kind: 'html', size: 42 }],
    });
    const observed = await ingestion.waitForTaskRunObservation(run.id);
    expect(observed.span.body.output).toBe(bufferedContent);
  }, 60_000);
});

/**
 * OD Next freezes its Run input snapshots to 0o555/0o444, so a plain recursive
 * remove of the data root can hit EACCES. Restore write permission on the way
 * down before retrying.
 */
async function removeDataDir(root: string): Promise<void> {
  try {
    await rm(root, { recursive: true, force: true });
    return;
  } catch {
    // fall through to the permission-restoring retry
  }
  const { chmodSync, readdirSync, statSync } = await import('node:fs');
  const restore = (target: string): void => {
    try {
      chmodSync(target, 0o700);
      if (!statSync(target).isDirectory()) return;
      for (const entry of readdirSync(target)) restore(path.join(target, entry));
    } catch {
      // best effort
    }
  };
  restore(root);
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

function snapshotEnv(): Record<string, string | undefined> {
  return {
    LANGFUSE_PUBLIC_KEY: process.env.LANGFUSE_PUBLIC_KEY,
    LANGFUSE_SECRET_KEY: process.env.LANGFUSE_SECRET_KEY,
    LANGFUSE_BASE_URL: process.env.LANGFUSE_BASE_URL,
    OPEN_DESIGN_TELEMETRY_RELAY_URL: process.env.OPEN_DESIGN_TELEMETRY_RELAY_URL,
    POSTHOG_KEY: process.env.POSTHOG_KEY,
    OD_CHAT_RUN_INACTIVITY_TIMEOUT_MS: process.env.OD_CHAT_RUN_INACTIVITY_TIMEOUT_MS,
    OD_DATA_DIR: process.env.OD_DATA_DIR,
    PATH: process.env.PATH,
  };
}

function restoreEnv(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function accelerateLangfuseTerminalFallbackDelay(delayMs = 0): () => void {
  const originalSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout');
  spy.mockImplementation(((
    handler: Parameters<typeof globalThis.setTimeout>[0],
    timeout: Parameters<typeof globalThis.setTimeout>[1],
    ...args: any[]
  ) => {
    const delay = timeout === 15_000 ? delayMs : timeout;
    return originalSetTimeout(handler, delay, ...args);
  }) as typeof globalThis.setTimeout);
  return () => spy.mockRestore();
}

/**
 * Help text the fake Claude CLI advertises, derived from the runtime def so it
 * can never drift from what the daemon probes for.
 *
 * This is not cosmetic. `detectAgents` parses `claude -p --help` for each flag
 * in `capabilityFlags` and caches the result on `agentCapabilities`. Once a
 * physical Run is mapped to an OD Next strategy task, `buildArgs` sets
 * `observeNativeChildBehavior`, and it THROWS when the probe never saw
 * `--forward-subagent-text`. A fake that omits the flag therefore fails the Run
 * inside the daemon before the agent is ever spawned: the Run reports that
 * host-side TypeError (classified `process_exit`) instead of the auth /
 * rate-limit / timeout failure the case scripted, and whether it does depends
 * on when the task mapping becomes visible to `startChatRun`. Advertising the
 * full probed flag set removes that ordering dependence — the fake always
 * spawns and always produces its intended failure.
 */
const FAKE_CLAUDE_HELP = `Usage: claude -p ${
  Object.keys(claudeAgentDef.capabilityFlags).map((flag) => `[${flag}]`).join(' ')
}`;

async function writeFakeClaude(dir: string, name: string, stderr: string | null): Promise<void> {
  const bin = path.join(dir, name);
  const body = stderr === null
    ? `setInterval(() => {}, 1000);\n`
    : `process.stderr.write(${JSON.stringify(`${stderr}\n`)});\nsetTimeout(() => process.exit(1), 100);\n`;
  await writeFile(bin, `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('claude-code 1.0.0-smoke');
  process.exit(0);
}
if (process.argv.includes('--help')) {
  console.log(${JSON.stringify(FAKE_CLAUDE_HELP)});
  process.exit(0);
}
${body}`, 'utf8');
  await chmod(bin, 0o755);
}

async function writeFakeDeepseek(dir: string, name: string): Promise<void> {
  const bin = path.join(dir, name);
  await writeFile(bin, `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('deepseek 0.0.0-smoke');
  process.exit(0);
}
console.log('DeepSeek fake should not be spawned for prompt-too-large smoke.');
process.exit(0);
`, 'utf8');
  await chmod(bin, 0o755);
}

async function writeFakeAntigravity(dir: string): Promise<void> {
  const bin = path.join(dir, 'agy');
  await writeFile(bin, `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('agy 1.107.0-smoke');
  process.exit(0);
}
if (process.argv.includes('--help')) {
  console.log('Usage: agy -p [--dangerously-skip-permissions]');
  process.exit(0);
}
process.stdout.write('Example assistant output before the policy failure.\\n');
process.stderr.write('[code=model_limit_exceeded] model usage limit exceeded\\n');
process.exit(1);
`, 'utf8');
  await chmod(bin, 0o755);
}

async function startLangfuseIngestion(): Promise<{
  url: string;
  batches: Array<{ batch: IngestionEvent[] }>;
  traces: IngestionEvent[];
  close: () => Promise<void>;
  waitForTaskRunObservation: (runId: string) => Promise<TaskRunObservation>;
  waitForSingleRunTrace: (runId: string) => Promise<IngestionEvent>;
}> {
  const batches: Array<{ batch: IngestionEvent[] }> = [];
  const server = await new Promise<Server>((resolve) => {
    const srv = createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        if (req.url === '/api/public/ingestion' && req.method === 'POST') {
          batches.push(JSON.parse(raw));
          res.writeHead(207, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ successes: [], errors: [] }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing ingestion address');
  const events = () => batches.flatMap((batch) => batch.batch);
  const traces = () => events().filter((item) => item.type === 'trace-create');
  /**
   * Locate the task-hierarchy observation that owns one Run.
   *
   * PR #7016 replaced the per-Run trace with a task trace
   * (`strategy-task:<taskExecutionId>`) whose `strategy-stage:<stage>` child
   * spans are keyed by `runId`, so a Run is found through its span rather than
   * by looking up a trace whose id is the run id.
   */
  const findTaskRunObservation = (runId: string): TaskRunObservation | null => {
    const span = events().find((item) => (
      item.type === 'span-create' &&
      typeof item.body.name === 'string' &&
      item.body.name.startsWith('strategy-stage:') &&
      item.body.metadata?.runId === runId
    ));
    if (!span) return null;
    const trace = traces().find((item) => item.body.id === span.body.traceId);
    if (!trace) return null;
    return { trace, span, taskExecutionId: span.body.metadata.taskExecutionId };
  };
  /**
   * Summarize everything ingestion actually received.
   *
   * A bare "timed out" tells you nothing about whether the daemon delivered a
   * different representation, delivered nothing at all, or delivered the right
   * span under a different Run — so every timeout carries this instead.
   */
  const describeReceived = (): string => JSON.stringify(events().map((item) => ({
    type: item.type,
    id: item.body.id,
    name: item.body.name,
    runId: item.body.metadata?.runId,
  })));
  return {
    url: `http://127.0.0.1:${address.port}`,
    batches,
    get traces() {
      return traces();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    waitForTaskRunObservation: async (runId: string) => {
      const started = Date.now();
      while (Date.now() - started < 3000) {
        const found = findTaskRunObservation(runId);
        if (found) return found;
        await delay(50);
      }
      throw new Error(
        `timed out waiting for the task observation owning run ${runId}; `
        + `ingestion received ${describeReceived()}`,
      );
    },
    // Compatibility single-Run trace, still used by Runs the OD Next rollout
    // does not own (for example a runtime outside its capability gate).
    waitForSingleRunTrace: async (runId: string) => {
      const started = Date.now();
      while (Date.now() - started < 3000) {
        const found = traces().find((item) => item.body.id === runId);
        if (found) return found;
        await delay(50);
      }
      throw new Error(
        `timed out waiting for the single-Run trace ${runId}; `
        + `ingestion received ${describeReceived()}`,
      );
    },
  };
}

async function putConfig(url: string, patch: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${url}/api/app-config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  expect(response.status).toBe(200);
}

type SmokeProject = { projectId: string; conversationId: string };

async function createSmokeProject(url: string, caseId: string): Promise<SmokeProject> {
  const projectId = `failure_smoke_${caseId}_${randomUUID()}`;
  const projectResponse = await fetch(`${url}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: projectId,
      name: `Failure smoke ${caseId}`,
      metadata: { kind: 'prototype' },
      skipDiscoveryBrief: true,
    }),
  });
  expect(projectResponse.status).toBe(200);
  const projectBody = await projectResponse.json() as { conversationId: string };
  return { projectId, conversationId: projectBody.conversationId };
}

async function createAndWaitForRun(url: string, input: {
  caseId: string;
  agentId: string;
  message: string;
}): Promise<RunStatus> {
  const project = await createSmokeProject(url, input.caseId);
  return await startAndWaitForRun(url, project, input);
}

async function startAndWaitForRun(url: string, project: SmokeProject, input: {
  caseId: string;
  agentId: string;
  message: string;
}): Promise<RunStatus> {
  const { projectId } = project;
  const assistantMessageId = `assistant_${input.caseId}_${randomUUID()}`;
  const runResponse = await fetch(`${url}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      projectId,
      conversationId: project.conversationId,
      assistantMessageId,
      clientRequestId: `client_${input.caseId}_${randomUUID()}`,
      agentId: input.agentId,
      message: input.message,
      currentPrompt: input.message,
    }),
  });
  expect(runResponse.status).toBe(202);
  const runBody = await runResponse.json() as { runId: string };
  return await waitForRun(url, runBody.runId);
}

async function waitForRun(url: string, runId: string): Promise<RunStatus> {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    const response = await fetch(`${url}/api/runs/${encodeURIComponent(runId)}`);
    expect(response.status).toBe(200);
    const run = await response.json() as RunStatus;
    if (run.status === 'failed' || run.status === 'succeeded' || run.status === 'canceled') {
      return run;
    }
    await delay(100);
  }
  throw new Error(`run ${runId} did not finish`);
}

async function readRunEvents(file: string): Promise<RunEvent[]> {
  const raw = await readFile(file, 'utf8');
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RunEvent);
}

/**
 * Read a Run's durable event log once it is complete.
 *
 * The daemon emits `end` as a Run's final event and only then closes the log
 * write stream, so a log that already carries an `end` record carries every
 * earlier record too. Terminal Run status is published to `GET /api/runs/:id`
 * before that buffered write has necessarily reached disk, so sampling the file
 * the instant the status flips can classify a log whose error record is still
 * in flight. This waits for the log's own completion marker — not for the
 * assertion to pass, and not for a fixed delay.
 */
async function readCompletedRunEvents(file: string): Promise<RunEvent[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const events = await readRunEvents(file);
    if (events.some((event) => event.event === 'end')) return events;
    if (Date.now() >= deadline) {
      throw new Error(`run log ${file} never recorded a terminal end event`);
    }
    await delay(25);
  }
}

async function saveAssistantMessage(
  url: string,
  run: RunStatus,
  patch: Record<string, unknown> = {},
  telemetryFinalized = false,
): Promise<void> {
  const response = await fetch(
    `${url}/api/projects/${encodeURIComponent(run.projectId)}/conversations/${encodeURIComponent(run.conversationId)}/messages/${encodeURIComponent(run.assistantMessageId)}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: run.assistantMessageId,
        role: 'assistant',
        content: run.error ?? '',
        agentId: run.agentId,
        runId: run.id,
        runStatus: run.status,
        startedAt: run.createdAt,
        endedAt: run.updatedAt,
        ...patch,
        ...(telemetryFinalized ? { telemetryFinalized: true } : {}),
      }),
    },
  );
  expect(response.status).toBe(200);
}

async function finalizeAssistantMessage(
  url: string,
  run: RunStatus,
  patch: Record<string, unknown> = {},
): Promise<void> {
  await saveAssistantMessage(url, run, patch, true);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
