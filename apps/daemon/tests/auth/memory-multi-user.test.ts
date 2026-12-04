import { createServer, type ServerResponse, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryExtractionRecord } from '@open-design/contracts';
import { startServer, type StartServerResult } from '../../src/server.js';
import * as browserSessions from '../../src/browser-sessions.js';
import * as runServices from '../../src/runtimes/runs.js';
import * as memory from '../../src/memory.js';
import { __resetVerificationsForTests, listVerifications } from '../../src/memory-verify.js';
import { __resetExtractionsForTests, listExtractions } from '../../src/memory-extractions.js';
import { userRuntimeHomes } from '../../src/services/user-runtime-homes.js';
import { CONTROL_A, CONTROL_B, SESSION_RUNTIME_A, startFakeHub, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';
const previous = new Map<string, string | undefined>();
const root = process.env.OD_DATA_DIR!;
const staticDir = path.join(root, 'memory-integration-static');
const secretA = 'native-memory-provider-a', secretB = 'native-memory-provider-b';
const serviceToken = 'memory-service-' + 's'.repeat(32);
let hub: FakeHub, provider: Server, started: StartServerResult, origin: string, providerOrigin: string;
let cookieA: string, cookieB: string, runs: ReturnType<typeof runServices.createChatRunService>;
let projectId: string;
let heldProvider: ServerResponse | null = null;
let holdProvider = false;
const providerCalls: Array<{ path: string; authorization: string; model: unknown }> = [];
const profileRootCalls: string[] = [];
const responseContent = () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ entries: [{ type: 'feedback', name: 'Alice late preference', description: 'Personal preference', body: 'Always use quiet blue for Alice.' }] }) } }] });
function request(method: string, route: string, auth: string, body?: unknown, signal?: AbortSignal) {
  return fetch(origin + route, { method, headers: { origin, ...(auth.startsWith('od_session=') ? { cookie: auth } : { authorization: 'Bearer ' + auth }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}) });
}
async function pairedCookie(user: 'user-a' | 'user-b') {
  hub.authorizeUserId = user;
  const beginning = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  expect(beginning.status).toBe(200);
  const flow = await beginning.json() as { loginId: string };
  const result = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: flow.loginId }) });
  expect(result.status).toBe(200);
  return 'od_session=' + (await result.json() as { session: { cookieValue: string } }).session.cookieValue;
}
function snapshot(user: 'a' | 'b') {
  return { revision: user === 'a' ? 3 : 7, settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, defaultByokProfileId: 'same', byokProfiles: [{ id: 'same', label: 'Personal provider', protocol: 'openai', baseUrl: providerOrigin, model: 'saved-' + user, requiresApiKey: true }] }, secrets: [{ name: 'BYOK_API_KEY:same', tail: user }] };
}
async function entries(auth: string) { return await (await request('GET', '/api/memory', auth)).json() as { entries: Array<{ id: string; name: string; description: string }>; index: string; chatExtractionEnabled: boolean }; }
async function seedOwnMemory(bobBarrier = false) {
  expect((await request('POST', '/api/memory', cookieA, { id: 'alice_manual', type: 'user', name: 'Alice manual memory', body: 'Only Alice sees this.' })).status).toBe(200);
  expect((await request('PATCH', '/api/memory/config', cookieA, { chatExtractionEnabled: true })).status).toBe(200);
  if (bobBarrier) expect((await request('POST', '/api/memory', cookieB, { id: 'bob_barrier', type: 'user', name: 'Bob barrier', body: 'Only Bob sees this.' })).status).toBe(200);
}

beforeEach(async () => {
  previous.clear(); providerCalls.length = 0; profileRootCalls.length = 0; heldProvider = null; holdProvider = false;
  __resetVerificationsForTests(); __resetExtractionsForTests();
  for (const user of ['user-a', 'user-b']) rmSync(memory.memoryDir(userRuntimeHomes(root, user).HOME), { recursive: true, force: true });
  for (const key of envKeys) { previous.set(key, process.env[key]); delete process.env[key]; }
  process.env.PATH = previous.get('PATH');
  mkdirSync(staticDir, { recursive: true }); writeFileSync(path.join(staticDir, 'index.html'), '<p>memory integration</p>');
  await memory.writeMemoryConfig(root, { chatExtractionEnabled: true });
  await memory.upsertMemoryEntry(root, { id: 'legacy_global', name: 'Legacy global memory', type: 'user', body: 'Never adopt this for a native user.' }, undefined);
  hub = await startFakeHub();
  provider = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += String(chunk);
    providerCalls.push({ path: req.url ?? '', authorization: req.headers.authorization ?? '', model: (JSON.parse(text) as { model?: unknown }).model });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (holdProvider) heldProvider = res;
    else res.end(responseContent());
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  providerOrigin = 'http://127.0.0.1:' + (provider.address() as { port: number }).port;
  const port = await reserveTestPort();
  origin = 'http://127.0.0.1:' + port;
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: hub.url, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'ab'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000', OD_API_TOKEN: serviceToken });
  for (const user of ['a', 'b'] as const) { hub.settings.set('user-' + user, snapshot(user)); hub.secrets.set('user-' + user, { 'BYOK_API_KEY:same': user === 'a' ? secretA : secretB }); }
  const browserFactory = browserSessions.createBrowserSessionService;
  vi.spyOn(browserSessions, 'createBrowserSessionService').mockImplementation(profileRoot => { profileRootCalls.push(profileRoot); return browserFactory(profileRoot); });
  const runFactory = runServices.createChatRunService;
  vi.spyOn(runServices, 'createChatRunService').mockImplementation(options => { runs = runFactory(options); return runs; });
  started = await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir }) as StartServerResult;
  cookieA = await pairedCookie('user-a'); cookieB = await pairedCookie('user-b');
  projectId = 'memory-integration-' + randomUUID();
  expect((await request('POST', '/api/projects', cookieA, { id: projectId, name: 'Native memory integration' })).status).toBe(200);
}, 60_000);
afterEach(async () => {
  heldProvider?.end(responseContent());
  if (started) { await Promise.resolve(started.shutdown()); await new Promise<void>(resolve => started.server.close(() => resolve())); }
  if (provider) { provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); }
  if (hub) await hub.close();
  vi.restoreAllMocks(); rmSync(staticDir, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

const envKeys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_HUB_CONTROL_KEY', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH', 'PATH', 'OPENCODE_BIN', 'OD_OPENCODE_BIN'] as const;

describe('memory and browser ownership through actual daemon composition', () => {
  it('passes the resolved browser profile root and cleans a real session created through authorized HTTP', async () => {
    expect(profileRootCalls).toEqual([path.join(root, 'browser-sessions')]);
    const result = await request('POST', '/api/projects/' + projectId + '/browser-sessions', cookieA, {});
    expect(result.status).toBe(200);
    const { browserSession } = await result.json() as { browserSession: { id: string; websocketUrl: string } };
    expect(browserSession.websocketUrl).toMatch(/^ws:\/\/127\.0\.0\.1:/);
    const profiles = readdirSync(path.join(root, 'browser-sessions')); expect(profiles).toHaveLength(1); expect(profiles[0]).toMatch(/^session-/);
    const closed = await request('DELETE', '/api/projects/' + projectId + '/browser-sessions/' + browserSession.id, cookieA);
    expect(await closed.json()).toEqual({ closed: true }); expect(readdirSync(path.join(root, 'browser-sessions'))).toEqual([]);
  });

  it('keeps bare-control reads, manual writes and config under each owner without adopting or cleaning legacy global memory', async () => {
    expect((await memory.readMemoryConfig(root)).chatExtractionEnabled).toBe(true);
    expect(existsSync(path.join(memory.memoryDir(root), '.cleanup_auto_extracted_v1.json'))).toBe(false);
    expect(await memory.readMemoryEntry(root, 'legacy_global')).not.toBeNull();
    for (const auth of [CONTROL_A, CONTROL_B]) expect((await entries(auth)).entries).toEqual([]);
    const write = await request('POST', '/api/memory', CONTROL_A, { id: 'alice_manual', type: 'user', name: 'Alice manual memory', body: 'Only Alice sees this.', hubUserId: 'user-b' }); expect(write.status).toBe(200);
    expect((await entries(CONTROL_A)).entries.map(entry => entry.id)).toEqual(['alice_manual']); expect((await entries(CONTROL_B)).entries).toEqual([]);
    expect((await request('PATCH', '/api/memory/config', CONTROL_A, { chatExtractionEnabled: true })).status).toBe(200);
    expect((await entries(CONTROL_A)).chatExtractionEnabled).toBe(true); expect((await entries(CONTROL_B)).chatExtractionEnabled).toBe(false);
    expect((await request('GET', '/api/memory', serviceToken)).status).toBe(403);
    const orphan = started.testing.toolTokenRegistry.mint({ runId: 'missing-memory-owner', projectId, allowedEndpoints: ['/api/memory'] });
    expect((await request('GET', '/api/memory', orphan.token)).status).toBe(403);
    const bareExtraction = await request('POST', '/api/memory/extract', CONTROL_A, { userMessage: 'Prefer blue', assistantMessage: 'Saved', byokProfileId: 'same' });
    expect(bareExtraction.status).toBe(400); expect(await bareExtraction.text()).toContain('memory_execution_identity_required');
  });

  it('seals native saved-profile extraction before async work and keeps late Alice results out of Bob stores, rings and SSE', async () => {
    await seedOwnMemory();
    const controller = new AbortController(); let frames = '';
    const eventResponse = await request('GET', '/api/memory/events', cookieB, undefined, controller.signal); expect(eventResponse.status).toBe(200);
    const reader = eventResponse.body!.getReader();
    const pump = (async () => { try { while (true) { const { value, done } = await reader.read(); if (done) break; frames += new TextDecoder().decode(value); } } catch { /* abort closes SSE */ } })();
    try {
      holdProvider = true;
      const result = await request('POST', '/api/memory/extract', cookieA, { userMessage: 'Always use quiet blue for Alice.', assistantMessage: 'I will apply that preference.', byokProfileId: 'same' });
      expect(await result.json()).toEqual({ changed: [], attemptedLLM: true });
      await vi.waitFor(() => expect(heldProvider).not.toBeNull());
      expect(providerCalls).toEqual([{ path: '/v1/chat/completions', authorization: 'Bearer ' + secretA, model: 'saved-a' }]);
      expect((await entries(cookieB)).entries).toEqual([]);
      heldProvider!.end(responseContent()); heldProvider = null; holdProvider = false;
      await vi.waitFor(async () => expect((await entries(cookieA)).entries.some(entry => entry.name === 'Alice late preference')).toBe(true));
      const barrier = await request('POST', '/api/memory', cookieB, { id: 'bob_barrier', type: 'user', name: 'Bob barrier', body: 'Only Bob sees this.' }); expect(barrier.status).toBe(200);
      await vi.waitFor(() => expect(frames).toContain('bob_barrier'));
      expect(frames).not.toContain('Alice'); expect(frames).not.toContain('saved-a'); expect(frames).not.toContain(root);
      expect((await entries(cookieB)).entries.map(entry => entry.id)).toEqual(['bob_barrier']);
      expect(listExtractions(userRuntimeHomes(root, 'user-b').HOME)).toEqual([]);
      const history = await (await request('GET', '/api/memory/extractions', cookieA)).text();
      expect(history).toContain('saved-a'); expect(history).not.toContain(secretA); expect(history).not.toContain(secretB); expect(history).not.toContain(root);
      expect(listExtractions()).toEqual([]);
    } finally { controller.abort(); await pump; holdProvider = false; heldProvider?.end(responseContent()); heldProvider = null; }
  });
});
