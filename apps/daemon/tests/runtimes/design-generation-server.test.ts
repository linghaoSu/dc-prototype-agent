import type { Server } from 'node:http';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { register } from 'prom-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeAgentDef } from '../../src/runtimes/defs/claude.js';

/** Real daemon and file writes, following the run-failure telemetry smoke lifecycle. */
describe('project completion without design certification', () => {
  const originalData = process.env.OD_DATA_DIR;
  let root: string | undefined;
  let started: { url: string; server: Server; shutdown?: () => Promise<void> | void } | undefined;
  afterEach(async () => {
    await started?.shutdown?.(); started?.server.closeAllConnections();
    if (started) await new Promise<void>((resolve) => started!.server.close(() => resolve()));
    started = undefined;
    if (root) await rm(root, { recursive: true, force: true }); root = undefined;
    if (originalData === undefined) delete process.env.OD_DATA_DIR; else process.env.OD_DATA_DIR = originalData;
    register.clear(); vi.resetModules();
  });

  it.each(['prototype', 'question-only'] as const)('completes %s without a generation directive, report, or repair run', async (scenario) => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-design-generation-'));
    const binary = path.join(root, 'claude-fixture');
    await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('claude-code 1.0.0-fixture'); process.exit(0); }
if (process.argv.includes('--help')) { console.log(${JSON.stringify(Object.keys(claudeAgentDef.capabilityFlags).join(' '))}); process.exit(0); }
let input = ''; process.stdin.on('data', async (chunk) => { input += chunk; if (!input.includes('\\n')) return; process.stdin.removeAllListeners('data');
const wrapped = JSON.parse(input.trim()); const prompt = typeof wrapped.message?.content === 'string' ? wrapped.message.content : wrapped.message?.content?.[0]?.text ?? '';
fs.appendFileSync(${JSON.stringify(path.join(root, 'invocations.jsonl'))}, JSON.stringify({ prompt, args:process.argv.slice(2) })+'\\n');
${scenario === 'question-only' ? '' : `fs.writeFileSync('index.html', '<!doctype html><html><body><main style="color:#ff0000">Generated prototype</main></body></html>');`}
console.log(JSON.stringify({type:'assistant',message:{role:'assistant',content:[{type:'text',text:${JSON.stringify(scenario.startsWith('question') ? '<question-form>Which option?</question-form>' : 'Created index.html.')}}]}}));
console.log(JSON.stringify({type:'result',subtype:'success',result:${JSON.stringify(scenario.startsWith('question') ? 'Please choose an option.' : 'Created index.html.')},is_error:false}));
process.exit(0);
});
`, 'utf8'); await chmod(binary, 0o755);
    process.env.OD_DATA_DIR = root; register.clear(); vi.resetModules();
    const { startServer } = await import('../../src/server.js');
    started = await startServer({ port: 0, returnServer: true }) as typeof started;
    const request = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${started!.url}${route}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      if (!response.headers.get('content-type')?.includes('application/json')) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 150)}`);
      return { status: response.status, body: JSON.parse(text) as any };
    };
    expect((await request('PUT', '/api/app-config', { agentId: 'claude', agentCliEnv: { claude: { CLAUDE_BIN: binary } }, odNextStrategyMode: 'off', telemetry: { metrics: false, content: false, artifactManifest: false }, privacyDecisionAt: Date.now() })).status).toBe(200);
    const projectId = 'generation-guided';
    const project = await request('POST', '/api/projects', { id: projectId, name: 'Generation gate', metadata: { kind: 'prototype' }, skipDiscoveryBrief: true });
    expect(project.status).toBe(200);
    const created = await request('POST', '/api/runs', { projectId, conversationId: project.body.conversationId,
      assistantMessageId: 'assistant-generation', clientRequestId: 'request-generation', agentId: 'claude', sessionMode: scenario.startsWith('question') ? 'chat' : 'design',
      message: scenario.startsWith('question') ? 'Explain the available options.' : 'Create the prototype in index.html.', currentPrompt: scenario.startsWith('question') ? 'Explain the available options.' : 'Create the prototype in index.html.' });
    expect(created.status).toBe(202);
    const events = await fetch(`${started!.url}/api/runs/${created.body.runId}/events`, { signal: AbortSignal.timeout(20_000) });
    expect(events.status).toBe(200);
    expect(await events.text()).not.toContain('"type":"design_generation"');
    const run = (await request('GET', `/api/runs/${created.body.runId}`)).body;
    expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe('succeeded');
    expect(run).not.toHaveProperty('designGeneration');
    expect(run).not.toHaveProperty('designGenerationTask');
    const invocations = (await readFile(path.join(root, 'invocations.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(invocations).toHaveLength(1);
    expect(invocations[0].prompt).not.toContain('## Host design generation policy');
    expect(invocations[0].prompt).not.toContain('od design-runtime');
    if (scenario === 'prototype') expect(run.versionId).toMatch(/^[0-9a-f]{40}$/u);
  }, 60_000);
});
