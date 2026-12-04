import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer, type StartServerResult } from '../../src/server.js';
import { writeAppConfig } from '../../src/app-config.js';
import { createHubClient, type HubClient } from '../../src/auth/hub-client.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type NativeGitLabHubFixture, type NativeGitLabLogin } from '../helpers/native-gitlab-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';
const saved = new Map<string, string | undefined>();
const fixtureSecrets = { a: 'native-routine-fixture-a', b: 'native-routine-fixture-b' };
let native: NativeGitLabHubFixture, hub: HubClient, started: StartServerResult;
let temporary: string, dumpFile: string, origin: string, cookieA: string, cookieB: string;
let loginA: NativeGitLabLogin, loginB: NativeGitLabLogin;
let tracking = false;
const reveals: Array<{ purpose: unknown; names: unknown }> = [];
const settingsFor = (owner: 'a' | 'b', model = `owner-${owner}`) => ({ schemaVersion: 1, agentEnv: {}, agentModels: {}, defaultByokProfileId: 'work', byokProfiles: [{ id: 'work', label: `Owner ${owner}`, protocol: 'openai', baseUrl: 'https://provider.example.test/v1', model, requiresApiKey: true }] });
async function saveSelection(login: NativeGitLabLogin, owner: 'a' | 'b', model?: string) {
  const current = await hub.settings(login.controlKey, 5_000);
  expect(current.status).toBe(200);
  const value = 'body' in current ? current.body as { revision: number } : null;
  expect((await hub.settingsPut(login.controlKey, { revision: value!.revision, settings: settingsFor(owner, model) })).status).toBe(200);
  expect((await hub.secretPut(login.controlKey, 'BYOK_API_KEY:work', fixtureSecrets[owner])).status).toBe(200);
}
async function request(method: string, route: string, cookie = cookieA, body?: unknown) {
  return fetch(origin + route, { method, headers: { origin, cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function pair(id: number) {
  const begin = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  expect(begin.status).toBe(200); const login = await begin.json() as { loginId: string; userCode: string };
  native.gitlab.approve(login.userCode, id);
  const paired = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
  expect(paired.status).toBe(200); return 'od_session=' + (await paired.json() as { session: { cookieValue: string } }).session.cookieValue;
}
async function createRoutine(cookie: string) {
  const response = await request('POST', '/api/routines', cookie, { name: 'Native owner selection', prompt: 'Write a small HTML artifact.', schedule: { kind: 'daily', time: '23:59', timezone: 'UTC' }, target: { mode: 'create_each_run' }, enabled: false });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json() as { routine: { id: string } }).routine.id;
}
function dumps(): Array<{ model: string; ownerA: boolean; ownerB: boolean; cwd: string }> {
  try { return readFileSync(dumpFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; }
}
async function terminal(routineId: string, cookie: string) {
  let final: { status: string; error?: string; errorCode?: string; actorUserId?: string } | undefined;
  await vi.waitFor(async () => {
    const response = await request('GET', `/api/routines/${routineId}/runs`, cookie);
    expect(response.status, await response.clone().text()).toBe(200);
    const latest = (await response.json() as { runs: Array<typeof final> }).runs[0];
    expect(latest?.status).toMatch(/^(succeeded|failed|cancelled|canceled)$/);
    final = latest;
  }, { timeout: 20_000, interval: 100 });
  return final!;
}

beforeAll(async () => {
  for (const key of keys) { saved.set(key, process.env[key]); if (key !== 'PATH') delete process.env[key]; }
  native = await startGitLabHub();
  const rawFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const response = await rawFetch(input, init);
    const url = String(input), method = init?.method ?? 'GET';
    if (tracking && url.startsWith(native.hubUrl) && url.endsWith('/api/v1/me/secrets/reveal')) {
      const body = JSON.parse(String(init?.body)) as { purpose?: { kind?: unknown }; names?: unknown };
      reveals.push({ purpose: body.purpose?.kind, names: body.names });
    }
    return response;
  });
  hub = createHubClient(native.hubUrl, fetch, { requireNativeProtocol: true });
  loginA = await loginViaHttp(native, ALICE.id); loginB = await loginViaHttp(native, BOB.id);
  temporary = mkdtempSync(path.join(os.tmpdir(), 'loom-native-routine-')); dumpFile = path.join(temporary, 'child-selection.jsonl');
  const binDir = path.join(temporary, 'bin'); mkdirSync(binDir);
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('1.17.7'); process.exit(0); }
if (argv.includes('--help')) { console.log('opencode run [message..]'); process.exit(0); }
if (argv[0] === 'models') { console.log('fixture/default'); process.exit(0); }
let done = false;
function finish() {
  if (done) return; done = true;
  const model = argv[argv.indexOf('-m') + 1] || '';
  const key = process.env.OPEN_DESIGN_BYOK_API_KEY;
  fs.appendFileSync(${JSON.stringify(dumpFile)}, JSON.stringify({ model, ownerA: key === ${JSON.stringify(fixtureSecrets.a)}, ownerB: key === ${JSON.stringify(fixtureSecrets.b)}, cwd: process.cwd() }) + '\\n');
  fs.writeFileSync('index.html', '<!doctype html><h1>Routine artifact</h1>');
  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_native_routine', part: { type: 'text', text: 'Created index.html' } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_native_routine', part: { type: 'step-finish', tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }));
}
process.stdin.on('data', () => {}); process.stdin.on('end', finish); setTimeout(finish, 150);
`;
  for (const name of ['opencode', 'opencode-cli']) writeFileSync(path.join(binDir, name), script, { mode: 0o755 });
  process.env.PATH = binDir + path.delimiter + saved.get('PATH');
  writeFileSync(path.join(temporary, 'index.html'), '<p>Native routine witness</p>');
  const port = await reserveTestPort(); origin = `http://127.0.0.1:${port}`;
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'ab'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000' });
  await writeAppConfig(process.env.OD_DATA_DIR!, { agentId: 'byok-opencode', agentModels: { 'byok-opencode': { model: 'ambient-machine-model' } }, onboardingCompleted: true });
  started = await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir: temporary }) as StartServerResult;
  cookieA = await pair(ALICE.id); cookieB = await pair(BOB.id);
}, 60_000);
beforeEach(async () => {
  tracking = false; reveals.length = 0;
  rmSync(dumpFile, { force: true }); await saveSelection(loginA, 'a'); await saveSelection(loginB, 'b');
});
afterAll(async () => {
  tracking = false;
  if (started) { await Promise.resolve(started.shutdown()); await new Promise<void>(resolve => started.server.close(() => resolve())); }
  vi.restoreAllMocks(); await native.close(); rmSync(temporary, { recursive: true, force: true });
  for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

const keys = ['PATH', 'OD_MULTI_USER', 'OD_HUB_URL', 'OD_HUB_CONTROL_KEY', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPEN_DESIGN_BYOK_API_KEY'] as const;

describe('native routine selection through the real daemon handler and agent child', () => {
  it.each([['a', ALICE.id], ['b', BOB.id]] as const)('uses owner %s saved profile instead of ambient machine preferences with routine purpose', async (owner, id) => {
    const cookie = owner === 'a' ? cookieA : cookieB, routine = await createRoutine(cookie);
    tracking = true;
    const accepted = await request('POST', `/api/routines/${routine}/run`, cookie);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const result = await terminal(routine, cookie);
    expect(result.actorUserId).toBe(String(id));
    expect(result.status).toBe('succeeded');
    expect(dumps()).toEqual([{ model: `open-design-byok/owner-${owner}`, ownerA: owner === 'a', ownerB: owner === 'b', cwd: expect.stringContaining('routine-') }]);
    expect(reveals).toEqual([{ purpose: 'routine', names: ['BYOK_API_KEY:work'] }]);
    expect(JSON.stringify(result) + JSON.stringify(dumps())).not.toContain(fixtureSecrets[owner]);
  });
});
