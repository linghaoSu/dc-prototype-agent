// Run preferences at run start: a project layer fills the runner, model and
// reasoning the request leaves out; an explicit request field still wins.
// (Provider routing blanks `--model` separately: `providerRouted` in server.ts,
// covered by the route-level effective test.)
import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { promises as fsp, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startServer } from '../src/server.js';
import { writeMemoryConfig } from '../src/memory.js';

const FAKE_CODEX = (argsPath: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models') { console.log('[]'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in'); process.exit(0); }
if (args[0] === '--version') { console.log('codex-cli 0.200.0'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(args));
console.log(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }));
process.exit(0);
`;

describe('run preferences at run start', () => {
  let server: http.Server;
  let baseUrl: string;
  let binDir: string;
  const originalPath = process.env.PATH;
  const originalTransport = process.env.OD_CODEX_TRANSPORT;

  beforeAll(async () => {
    if (process.env.OD_DATA_DIR) await writeMemoryConfig(process.env.OD_DATA_DIR, { enabled: false, extraction: null });
    binDir = await fsp.mkdtemp(join(tmpdir(), 'od-run-prefs-bin-'));
    process.env.OD_CODEX_TRANSPORT = 'exec-json';
    const started = await startServer({ port: 0, returnServer: true }) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    process.env.PATH = originalPath;
    if (originalTransport == null) delete process.env.OD_CODEX_TRANSPORT;
    else process.env.OD_CODEX_TRANSPORT = originalTransport;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(binDir, { recursive: true, force: true });
  });

  async function runArgs(body: Record<string, unknown>): Promise<string[]> {
    const argsPath = join(binDir, `args-${randomUUID()}.json`);
    const bin = join(binDir, 'codex');
    await fsp.writeFile(bin, FAKE_CODEX(argsPath));
    await fsp.chmod(bin, 0o755);
    process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`;
    const created = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello', ...body }),
    });
    expect(created.status).toBe(202);
    const { runId } = await created.json() as { runId: string };
    for (let i = 0; i < 400; i += 1) {
      const status = await (await fetch(`${baseUrl}/api/runs/${runId}`)).json() as { status: string; agentId?: string };
      if (status.status !== 'queued' && status.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return JSON.parse(readFileSync(argsPath, 'utf8')) as string[];
  }

  it('uses the project layer for missing fields and the request for explicit ones', async () => {
    const projectId = `proj-${randomUUID()}`;
    const created = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: projectId, name: 'prefs' }),
    });
    expect(created.ok).toBe(true);
    const put = await fetch(`${baseUrl}/api/run-preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ scope: `project:${projectId}`, preferences: { runner: 'codex', agents: { codex: { model: 'gpt-5.4-team', reasoningEffort: 'high' } } } }),
    });
    expect(put.status).toBe(200);

    // No agentId, no model, no reasoning: the project decides all three.
    const inherited = await runArgs({ projectId });
    expect(inherited).toContain('gpt-5.4-team');
    expect(inherited.some((arg) => arg === 'model_reasoning_effort="high"')).toBe(true);

    // Explicit model and reasoning win over the project layer, field by field.
    const explicit = await runArgs({ projectId, agentId: 'codex', model: 'gpt-5.5', reasoning: 'low' });
    expect(explicit).toContain('gpt-5.5');
    expect(explicit).not.toContain('gpt-5.4-team');
    expect(explicit.some((arg) => arg === 'model_reasoning_effort="low"')).toBe(true);
  });
});
