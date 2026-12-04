import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { startServer } from '../src/server.js';

/*
 * Design Loom acceptance 2026-10-27 (run ad02cf5e): an OD Next continuation
 * Run's assistant row read `runStatus: "queued"` from
 * GET …/conversations/:cid/messages for its whole 7-minute life, flipping only
 * to `succeeded` at the end. The daemon claims the row at `queued` and only
 * ever wrote the terminal status itself; `running` used to arrive solely from
 * the web client's own PUT — and nobody PUTs a daemon-created continuation row.
 * The run itself was running. Invariant: once the daemon starts a Run, the
 * Run's own assistant row says `running`.
 */

type StartedServer = { url: string; server: Server; shutdown?: () => Promise<void> | void };

describe('a started Run marks its assistant row running', () => {
  let started: StartedServer | null = null;
  let binDir: string | null = null;
  afterEach(async () => {
    await Promise.resolve(started?.shutdown?.());
    if (started?.server) await new Promise<void>((resolve) => started?.server.close(() => resolve()));
    started = null;
    if (binDir) await rm(binDir, { recursive: true, force: true });
    binDir = null;
  });

  it('reads running (not queued) from the messages API while the Run is live', async () => {
    binDir = await mkdtemp(path.join(os.tmpdir(), 'od-run-running-'));
    const bin = path.join(binDir, 'claude-slow');
    await writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('claude-code 1.0.0-slow'); process.exit(0); }
if (process.argv.includes('--help')) { console.log('Usage: claude -p'); process.exit(0); }
const W = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
W({ type: 'system', subtype: 'init', model: 'slow-test-model' });
setTimeout(() => {
  W({ type: 'assistant', message: { id: 'm-slow', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } });
  setTimeout(() => process.exit(0), 20);
}, 2500);
`, 'utf8');
    await chmod(bin, 0o755);

    started = (await startServer({ port: 0, returnServer: true })) as StartedServer;
    const config = await fetch(`${started.url}/api/app-config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'claude', agentCliEnv: { claude: { CLAUDE_BIN: bin } }, privacyDecisionAt: Date.now() }),
    });
    expect(config.status).toBe(200);
    const projectId = `run_running_${randomUUID()}`;
    const project = await fetch(`${started.url}/api/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: projectId, name: 'Run running', metadata: { kind: 'prototype' }, skipDiscoveryBrief: true }),
    });
    expect(project.status).toBe(200);
    const { conversationId } = (await project.json()) as { conversationId: string };
    const assistantMessageId = `daemon_row_${randomUUID()}`;
    const run = await fetch(`${started.url}/api/runs`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId, conversationId, assistantMessageId, clientRequestId: `c_${randomUUID()}`,
        agentId: 'claude', message: 'go', currentPrompt: 'go',
      }),
    });
    expect(run.status).toBe(202);
    const { runId } = (await run.json()) as { runId: string };

    const rowStatus = async () => {
      const response = await fetch(`${started!.url}/api/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(conversationId)}/messages`);
      const body = (await response.json()) as { messages: Array<{ id: string; runStatus?: string }> };
      return body.messages.find((m) => m.id === assistantMessageId)?.runStatus;
    };
    const runStatus = async () => ((await (await fetch(`${started!.url}/api/runs/${runId}`)).json()) as { status: string }).status;

    await expect.poll(runStatus, { timeout: 10_000, interval: 50 }).toBe('running');
    await expect.poll(rowStatus, { timeout: 2_000, interval: 50 }).toBe('running');
    await expect.poll(runStatus, { timeout: 15_000, interval: 100 }).toBe('succeeded');
    await expect.poll(rowStatus, { timeout: 5_000, interval: 50 }).toBe('succeeded');
  }, 60_000);
});
