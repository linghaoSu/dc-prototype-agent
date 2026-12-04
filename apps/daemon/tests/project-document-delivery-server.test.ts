import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { startServer } from '../src/server.js';
import { FAKE_AGENT_FIXTURE_JS } from './helpers/subprocess.js';

const doc = 'docs/project.spec.html', summary = 'docs/project.flow-summary.json';
let server: http.Server, baseUrl: string, shutdown: (() => Promise<void> | void) | undefined, fixtureBin: string;
beforeAll(async () => {
  const bins = path.join(process.env.OD_DATA_DIR!, 'local-document-mock');
  await mkdir(bins, { recursive: true }); fixtureBin = path.join(bins, 'cursor-agent-fixture');
  const started = await startServer({ port: 0, host: '127.0.0.1', returnServer: true }) as { url: string; server: http.Server; shutdown?: () => Promise<void> | void };
  server = started.server; baseUrl = started.url; shutdown = started.shutdown;
  const response = await fetch(baseUrl + '/api/app-config', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'cursor-agent', agentCliEnv: { 'cursor-agent': { CURSOR_AGENT_BIN: fixtureBin } },
      telemetry: { metrics: false, content: false, artifactManifest: false }, privacyDecisionAt: Date.now() }) });
  expect(response.status).toBe(200);
}, 60_000);
afterAll(async () => {
  try { await shutdown?.(); if (server) await new Promise<void>(done => server.close(() => done())); }
  finally { isolation.restore(); }
});
async function jsonGet(endpoint: string): Promise<any> {
  const response = await fetch(baseUrl + endpoint); expect(response.status).toBe(200); return response.json();
}
async function terminal(runId: string): Promise<{ status: any; stream: string }> {
  // Real child IO is observed through its terminal SSE event; no fixed sleep.
  const response = await fetch(baseUrl + `/api/runs/${runId}/events`, { signal: AbortSignal.timeout(25_000) });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader(); let text = '';
  try { while (true) { const next = await reader.read(); if (next.done) break; text += new TextDecoder().decode(next.value); if (/event: end\r?\n/u.test(text)) break; } }
  finally { await reader.cancel(); }
  return { status: await jsonGet(`/api/runs/${runId}`), stream: text };
}
/**
 * Why a fake-CLI run did not succeed, for the assertion message: the error
 * frames the daemon sent (its `detail` carries the child's stderr tail, so an
 * uncaught throw in the fixture program names itself) and the fixture's own
 * `FIXTURE_FAILURE=` line when it managed to write one.
 */
function explainRun(status: any, stream: string): string {
  const errors = [...stream.matchAll(/event: error\r?\ndata: (.*)\r?\n/gu)].map((m) => m[1]);
  const fixture = /FIXTURE_FAILURE=([\s\S]*?)=FIXTURE_FAILURE/u.exec(stream)?.[1];
  return JSON.stringify({ status: status.status, exitCode: status.exitCode, error: status.error ?? null, errorCode: status.errorCode ?? null, fixtureFailure: fixture ?? null, errorFrames: errors }, null, 2);
}
async function project() {
  const projectId = 'local-document-' + randomUUID();
  const response = await fetch(baseUrl + '/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: projectId, name: 'Isolated document delivery', sessionMode: 'chat' }) });
  expect(response.status).toBe(200); const { conversationId } = await response.json() as { conversationId: string };
  const seed = await fetch(baseUrl + `/api/projects/${projectId}/files`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'index.html', content: '<!doctype html><html><head><title>Fixture</title></head><body><button>Submit</button></body></html>' }) });
  expect(seed.status).toBe(200); return { projectId, conversationId };
}
async function run(owner: { projectId: string; conversationId: string }, writeTargets: boolean, intent = true) {
  await writeFile(fixtureBin, mockProgram(writeTargets), { mode: 0o700 });
  let runId: string, assistantMessageId: string;
  if (intent) {
    // H4: a document run is started only through the spec endpoint, which composes and locks it.
    const response = await fetch(baseUrl + `/api/projects/${owner.projectId}/spec/update`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full', baseFingerprint: null, agentId: 'cursor-agent', conversationId: owner.conversationId }) });
    expect(response.status, await response.clone().text()).toBe(202);
    ({ runId, assistantMessageId } = await response.json() as { runId: string; assistantMessageId: string });
  } else {
    assistantMessageId = randomUUID();
    const response = await fetch(baseUrl + '/api/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...owner, assistantMessageId, agentId: 'cursor-agent', message: `Generate ${doc} and ${summary}`, sessionMode: 'design', skillIds: ['prototype-spec-doc'] }) });
    expect(response.status).toBe(202); ({ runId } = await response.json() as { runId: string });
  }
  const { status, stream } = await terminal(runId);
  if (process.env.OD_TEST_DEBUG) console.log('[document-fixture]', /LOCAL_DOCUMENT_WITNESS=([\s\S]*?)=LOCAL_DOCUMENT_WITNESS/u.exec(stream)?.[1] ?? explainRun(status, stream));
  expect(status, explainRun(status, stream)).toMatchObject({ status: 'succeeded', exitCode: 0, childExited: true });
  const messages = await jsonGet(`/api/projects/${owner.projectId}/conversations/${owner.conversationId}/messages`);
  return { status, message: messages.messages.find((row: any) => row.id === assistantMessageId) };
}
function mockProgram(writeTargets: boolean): string {
  return `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('2026.11.17-f532c45'); process.exit(0); }
if (process.argv.includes('models')) { console.log('fixture/local'); process.exit(0); }
${FAKE_AGENT_FIXTURE_JS}
const fs = require('node:fs'), path = require('node:path');
const { createHash } = require('node:crypto');
let prompt = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => prompt += chunk);
// A fixture failure must say what happened (shared prelude, tests/helpers/subprocess.ts).
const fail = __odFixture.fail;
process.stdin.on('end', () => {
  const root = process.env.OD_PROJECT_DIR;
  if (!root || !root.includes('od-daemon-vitest-')) fail('Expected isolated project cwd', { root });
  const hashes = {}; let flowCliExit = null, flowCliMs = null, writeMs = null;
  if (${JSON.stringify(writeTargets)}) {
    const writeStartedAt = Date.now();
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'original.png'), Buffer.alloc(9 * 1024 * 1024, 0xff));
    fs.appendFileSync(path.join(root, 'index.html'), '<img src="original.png">');
    fs.writeFileSync(path.join(root, ${JSON.stringify(doc)}), '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Local fixture companion</title></head><body><h1>Local fixture companion</h1><p>The sole prototype button submits the fixture request. Approval and retry requirements remain unresolved.</p></body></html>');
    fs.writeFileSync(path.join(root, ${JSON.stringify(doc + '.artifact.json')}), JSON.stringify({ version:1, kind:'html', renderer:'html', title:'Local fixture companion', entry:${JSON.stringify(doc)}, exports:['html'], sourceSkillId:'prototype-spec-doc' }));
    // The host CLI cold-starts a second Node process; a loaded CI runner has
    // taken several seconds for that alone (job 2933504 hit the old 8 s cap).
    // The shared prelude doubles the local budget under CI (22.5 s → the 45 s
    // this call already had there) and fails with start / timeout / signal /
    // exit, the elapsed time and both stream tails.
    const startedAt = Date.now();
    const result = __odFixture.runHostCli(['project', 'flow', 'status', '--project', process.env.OD_PROJECT_ID, '--json'], { localMs: 22500, okCodes: [0, 3], cwd: root });
    flowCliExit = result.status; flowCliMs = Date.now() - startedAt; writeMs = startedAt - writeStartedAt;
    let flow;
    try { flow = JSON.parse(result.stdout); } catch (error) { fail('Flow status CLI printed no JSON', { stdout: String(result.stdout || '').slice(0, 2000), stderr: String(result.stderr || '').slice(0, 2000) }); }
    if (!/^[a-f0-9]{64}$/.test(flow.sourceDigest)) fail('Expected current source-only digest', { sourceDigest: flow.sourceDigest });
    fs.writeFileSync(path.join(root, ${JSON.stringify(summary)}), JSON.stringify({ version:1, sourceDigest:flow.sourceDigest, relations:[] }));
    for (const name of [${JSON.stringify(doc)}, ${JSON.stringify(doc + '.artifact.json')}, ${JSON.stringify(summary)}]) hashes[name] = createHash('sha256').update(fs.readFileSync(path.join(root,name))).digest('hex');
  }
  const witness = { pid:process.pid, cwdLiteralMatchesProject:process.cwd()===root, cwdMatchesProject:fs.realpathSync(process.cwd())===fs.realpathSync(root), requestedDoc:prompt.includes(${JSON.stringify(doc)}), requestedSummary:prompt.includes(${JSON.stringify(summary)}), writeTargets:${JSON.stringify(writeTargets)}, flowCliExit, flowCliMs, writeMs, hashes };
  console.log(JSON.stringify({ type:'system', subtype:'init', model:'fixture/local' }));
  console.log(JSON.stringify({ type:'assistant', message:{ role:'assistant', content:[{ type:'text', text:'LOCAL_DOCUMENT_WITNESS='+JSON.stringify(witness)+'=LOCAL_DOCUMENT_WITNESS' }] } }));
  console.log(JSON.stringify({ type:'result', subtype:'success', usage:{ inputTokens:1, outputTokens:1 } }));
  process.exit(0);
});
`;
}


// Identity and network isolation must precede the first daemon import.
const isolation = await vi.hoisted(async () => {
  const { mkdirSync } = await import('node:fs');
  const { default: path } = await import('node:path');
  const root = process.env.OD_DATA_DIR!;
  if (!root.includes('od-daemon-vitest-')) throw new Error('Expected isolated test data root');
  const keys = ['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'OD_HUB_URL',
    'OD_MULTI_USER', 'OD_HUB_CONTROL_KEY', 'OD_AUTH_PROFILE', 'OD_CONTROL_KEY', 'OD_API_TOKEN'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  for (const key of ['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
    process.env[key] = path.join(root, 'document-fixture-homes', key.toLowerCase());
    mkdirSync(process.env[key]!, { recursive: true, mode: 0o700 });
  }
  process.env.OD_HUB_URL = 'http://127.0.0.1:1';
  const original = globalThis.fetch;
  let blocked = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) { blocked++; throw new Error('Non-loopback fixture request refused'); }
    return original(input, init);
  };
  return { blocked: () => blocked, restore: () => {
    globalThis.fetch = original;
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  } };
});

it('persists explicit incomplete delivery while an ordinary successful Run stays unchanged', async () => {
  const owner = await project();
  // A client cannot declare the intent on /api/runs at all: a document run comes only from /spec/update (locked, draft-bound).
  for (const deliveryIntent of ['custom-document', 'project-document']) {
    const invalid = await fetch(baseUrl + '/api/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...owner, agentId: 'cursor-agent', message: 'No inferred intent', deliveryIntent }) });
    expect(invalid.status).toBe(400);
  }
  const explicit = await run(owner, false);
  // H4: a document run that wrote no draft is incomplete for that reason; the verdict is the daemon's, never the client's.
  expect(explicit.status.projectDocumentDelivery).toMatchObject({ ...owner, runId: explicit.status.id, status: 'incomplete', issues: ['missing_draft'] });
  expect(explicit.message.projectDocumentDelivery).toEqual(explicit.status.projectDocumentDelivery);
  const forged = await fetch(baseUrl + `/api/projects/${owner.projectId}/conversations/${owner.conversationId}/messages/${explicit.message.id}`,
    { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...explicit.message,
      projectDocumentDelivery: { ...explicit.status.projectDocumentDelivery, status: 'delivered', issues: [] } }) });
  expect(forged.status).toBe(200);
  expect((await forged.json() as { message: any }).message.projectDocumentDelivery).toEqual(explicit.status.projectDocumentDelivery);
  const reloaded = await jsonGet(`/api/projects/${owner.projectId}/conversations/${owner.conversationId}/messages`);
  expect(reloaded.messages.find((row: any) => row.id === explicit.message.id).projectDocumentDelivery).toEqual(explicit.status.projectDocumentDelivery);
  const generic = await run(owner, false, false);
  expect(generic.status.projectDocumentDelivery).toBeUndefined(); expect(generic.message.projectDocumentDelivery).toBeUndefined();
  expect(isolation.blocked()).toBe(0);
}, 60_000);
it('an agent that writes the old HTML document directly delivers nothing: the spec stays absent and the HTML is a legacy read', async () => {
  const owner = await project();
  const produced = await run(owner, true);
  // §9.7: the model-written `docs/project.spec.html` path is retired; only a merged draft delivers.
  expect(produced.status.projectDocumentDelivery).toMatchObject({ ...owner, runId: produced.status.id, status: 'incomplete', issues: ['missing_draft'] });
  expect(produced.message.projectDocumentDelivery).toEqual(produced.status.projectDocumentDelivery);
  // Without a spec.json the HTML is not daemon-owned yet: it stays as the legacy document the viewer can still open.
  const spec = await fetch(baseUrl + `/api/projects/${owner.projectId}/spec`);
  expect(spec.status).toBe(404);
  expect(await spec.json()).toMatchObject({ error: { code: 'SPEC_NOT_FOUND' }, legacyHtml: true });
  expect((await jsonGet(`/api/projects/${owner.projectId}/flow`)).semanticSummary).toMatchObject({ status: 'ready', relations: [] });
  expect(isolation.blocked()).toBe(0);
}, 60_000);
