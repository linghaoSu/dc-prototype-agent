import express, { type Request, type Response, type NextFunction } from 'express';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMemoryRoutes, type RegisterMemoryRoutesDeps } from '../../src/routes/memory.js';
import { createSseResponse } from '../../src/server.js';
import { userRuntimeHomes } from '../../src/services/user-runtime-homes.js';
import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import type { RunCredentialSource } from '../../src/services/run-credentials.js';
import { listMemoryEntries, readMemoryConfig, upsertMemoryEntry, writeMemoryConfig } from '../../src/memory.js';
import { __resetExtractionsForTests, listExtractions, recordHeuristic } from '../../src/memory-extractions.js';
import { __resetVerificationsForTests, enforceVerify, recordVerify } from '../../src/memory-verify.js';

const servers: Server[] = [], dirs: string[] = [], aborts: AbortController[] = [];
const actualFetch = globalThis.fetch;
const actor = (id: string): RunActor => sealRunActor({ hubUserId: id, username: id, hubUrl: 'https://hub.test', origin: 'principal', runtimeKey: 'odr_' + id.repeat(40) });
const alice = actor('alice'), bob = actor('bob');

beforeEach(() => { __resetExtractionsForTests(); __resetVerificationsForTests(); });
afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  globalThis.fetch = actualFetch;
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const runtime = await mkdtemp(path.join(tmpdir(), 'loom-memory-owner-')); dirs.push(runtime);
  const aliceRoot = userRuntimeHomes(runtime, 'alice').HOME, bobRoot = userRuntimeHomes(runtime, 'bob').HOME;
  let activeActor: RunActor | null = alice;
  let ownerId: string | null = 'alice';
  const app = express(); app.use(express.json());
  const resolveByok = vi.fn(async (owner: RunActor | null) => ({ protocol: 'openai' as const, apiKey: 'private-' + owner?.hubUserId, baseUrl: 'https://provider.test/v1', model: 'saved-model' }));
  const credentials = { policy: 'strict', resolveByok, resolve: vi.fn(), revealOne: vi.fn(), forgetUser: vi.fn() } as unknown as RunCredentialSource;
  registerMemoryRoutes(app, {
    paths: { RUNTIME_DATA_DIR: runtime, PROJECT_ROOT: runtime, PROJECTS_DIR: path.join(runtime, 'projects') } as RegisterMemoryRoutesDeps['paths'],
    appConfig: { readAppConfig: async () => ({}) },
    http: { createSseResponse, requireLocalDaemonRequest: (_req: Request, _res: Response, next: NextFunction) => next() } as RegisterMemoryRoutesDeps['http'],
    multiUser: true,
    memoryDataDirForRequest: (_req: unknown) => ownerId ? userRuntimeHomes(runtime, ownerId).HOME : null,
    runActorForRequest: (_req: unknown) => activeActor,
    credentials: () => credentials,
  });
  const server = createServer(app); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  type JsonResponse = Omit<globalThis.Response, 'json'> & { json(): Promise<Record<string, any>> };
  const request = (suffix = '', init?: RequestInit) => actualFetch(origin + '/api/memory' + suffix, init) as Promise<JsonResponse>;
  const write = (suffix: string, body: unknown, method = 'POST') => request(suffix, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { runtime, aliceRoot, bobRoot, resolveByok, request, write,
    setActor: (a: RunActor | null) => { activeActor = a; ownerId = a?.hubUserId ?? null; },
    setReadOnlyUser: (id: string) => { activeActor = null; ownerId = id; },
  };
}

describe('native memory owner isolation', () => {
  it('keeps entries, profile, rules, index, configuration and composed prompt in the existing user HOME', async () => {
    const f = await fixture();
    await upsertMemoryEntry(f.runtime, { name: 'Legacy unowned', type: 'user', body: 'Do not adopt.' }, undefined);
    expect((await (await f.request()).json()).entries).toEqual([]);
    expect((await f.write('', { name: 'Alice profile', type: 'profile', body: 'Alice only.' })).status).toBe(200);
    expect((await f.write('', { name: 'Alice rule', type: 'rule', body: 'Assertion: Alice only\nCheck: Alice color' })).status).toBe(200);
    expect((await f.write('/config', { chatExtractionEnabled: true, verifyEnabled: false }, 'PATCH')).status).toBe(200);
    expect((await (await f.request('/system-prompt')).json()).body).toContain('Alice only');
    f.setActor(bob);
    expect((await (await f.request()).json()).entries).toEqual([]);
    expect((await (await f.request()).json()).verifyEnabled).toBe(true);
    expect((await (await f.request('/tree')).json()).tree).not.toContainEqual(expect.objectContaining({ name: 'Alice profile' }));
    expect((await (await f.request('/system-prompt')).json()).body).not.toContain('Alice');
    await f.write('', { name: 'Bob only', type: 'user', body: 'Bob memory.' });
    await f.write('/index', { index: '# Bob custom index\n' }, 'PUT');
    expect((await (await f.request()).json()).index).toBe('# Bob custom index\n');
    f.setActor(alice);
    expect((await (await f.request()).json()).index).not.toContain('Bob');
    expect((await listMemoryEntries(f.runtime)).map(entry => entry.name)).toEqual(['Legacy unowned']);
    expect((await readMemoryConfig(f.aliceRoot)).verifyEnabled).toBe(false);
    expect((await readMemoryConfig(f.bobRoot)).verifyEnabled).toBe(true);
    f.setActor(null);
    for (const suffix of ['', '/tree', '/system-prompt', '/events', '/extractions', '/verifications']) expect((await f.request(suffix)).status).toBe(403);
    expect((await f.write('', { name: 'Service injection', type: 'user', body: 'No owner.' })).status).toBe(403);
  });

  it('scopes both history rings and all deletion/clear operations to the requester', async () => {
    const f = await fixture();
    const a = recordHeuristic({ userMessage: 'Alice', writtenCount: 1, writtenIds: ['alice'], ownerScope: f.aliceRoot });
    recordHeuristic({ userMessage: 'Bob', writtenCount: 1, writtenIds: ['bob'], ownerScope: f.bobRoot });
    const result = enforceVerify({ assistantOutput: '', activeRules: [{ name: 'Private Alice rule' }], hadArtifact: true, verifyEnabled: true });
    const verify = recordVerify(result, { runId: 'run-a', ownerScope: f.aliceRoot })!;
    recordVerify(result, { runId: 'run-b', ownerScope: f.bobRoot });
    expect((await (await f.request('/extractions')).json()).extractions.map((r: { id: string }) => r.id)).toEqual([a]);
    f.setActor(bob);
    expect(await (await f.request('/extractions/' + a, { method: 'DELETE' })).json()).toEqual({ removed: 0 });
    expect(await (await f.request('/verifications/' + verify.id, { method: 'DELETE' })).json()).toEqual({ removed: 0 });
    expect(await (await f.request('/extractions', { method: 'DELETE' })).json()).toEqual({ removed: 1 });
    expect(await (await f.request('/verifications', { method: 'DELETE' })).json()).toEqual({ removed: 1 });
    f.setActor(alice);
    expect((await (await f.request('/extractions')).json()).extractions).toHaveLength(1);
    expect((await (await f.request('/verifications')).json()).verifications).toHaveLength(1);
    expect(listExtractions()).toEqual([]);
  });

  it('rejects client provider secrets and malformed model choices before writing or queuing extraction', async () => {
    const f = await fixture();
    await writeMemoryConfig(f.aliceRoot, { chatExtractionEnabled: true });
    const raw = { userMessage: 'Remember: private preference', assistantMessage: 'Done', chatProvider: { provider: 'openai', apiKey: 'raw-secret', baseUrl: 'https://client.test' } };
    for (const suffix of ['/extract', '/rules/suggest', '/connectors/suggest', '/connectors/extract']) expect((await f.write(suffix, raw)).status).toBe(400);
    expect((await f.write('/config', { extraction: { provider: 'openai', apiKey: 'raw-secret' } }, 'PATCH')).status).toBe(400);
    expect((await f.write('/extract', { userMessage: 'Remember: secret', byokProfileId: 'p', apiKey: 'smuggled' })).status).toBe(400);
    expect(await listMemoryEntries(f.aliceRoot)).toEqual([]);
    expect(f.resolveByok).not.toHaveBeenCalled();
    expect(listExtractions(f.aliceRoot)).toEqual([]);
  });

  it('allows own read-only native control identity but never grants it provider execution or host CLI spawn', async () => {
    const f = await fixture();
    await writeMemoryConfig(f.aliceRoot, { chatExtractionEnabled: true });
    f.setReadOnlyUser('alice');
    expect((await f.request()).status).toBe(200);
    const profile = await f.write('/extract', { userMessage: 'Alice preference', assistantMessage: 'Done', byokProfileId: 'p' });
    expect(profile.status).toBe(400);
    expect(await profile.json()).toEqual({ error: 'memory_execution_identity_required' });
    const upstream = vi.fn(); globalThis.fetch = upstream;
    expect((await f.write('/rules/suggest', { annotations: [{ note: 'Always use quiet colors.' }], chatAgentId: 'claude' })).status).toBe(200);
    expect(f.resolveByok).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    expect(await listMemoryEntries(f.aliceRoot)).toEqual([]);
  });

  it('late Alice extraction uses her fixed actor/root and never reaches Bob history or SSE', async () => {
    const f = await fixture();
    await writeMemoryConfig(f.aliceRoot, { chatExtractionEnabled: true });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let requested!: () => void;
    const started = new Promise<void>(resolve => { requested = resolve; });
    f.resolveByok.mockImplementation(async owner => {
      requested(); await gate;
      return { protocol: 'openai', apiKey: 'private-' + owner?.hubUserId, baseUrl: 'https://provider.test/v1', model: 'saved-model' };
    });
    const upstream = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(JSON.stringify(init?.headers)).toContain('private-alice');
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ entries: [{ type: 'user', name: 'Alice late preference', description: 'Alice personal', body: 'Always use Alice blue.' }] }) } }] }), { status: 200 });
    });
    globalThis.fetch = upstream as typeof fetch;
    const extraction = await f.write('/extract', { userMessage: 'Remember Alice private color preference', assistantMessage: 'Alice blue', byokProfileId: 'alice-profile' });
    expect(extraction.status).toBe(200);
    await started;
    f.setActor(bob);
    const abort = new AbortController(); aborts.push(abort);
    const response = await f.request('/events', { signal: abort.signal });
    const reader = response.body!.getReader();
    let frames = '';
    const pump = (async () => { try { while (true) { const chunk = await reader.read(); if (chunk.done) break; frames += new TextDecoder().decode(chunk.value); } } catch {} })();
    release();
    await vi.waitFor(() => expect(listExtractions(f.aliceRoot)[0]?.phase).toBe('success'));
    recordVerify(enforceVerify({ assistantOutput: '', activeRules: [{ name: 'Alice private rule' }], hadArtifact: true, verifyEnabled: true }), { ownerScope: f.aliceRoot });
    await upsertMemoryEntry(f.bobRoot, { name: 'Bob marker', type: 'user', body: 'Bob SSE barrier' }, undefined);
    await vi.waitFor(() => expect(frames).toContain('Bob marker'));
    expect(frames).not.toContain('Alice');
    expect(frames).not.toContain('private-alice');
    expect(frames).not.toContain('event: extraction');
    expect(frames).not.toContain('event: verify');
    expect(frames).not.toContain(f.aliceRoot);
    expect((await (await f.request('/extractions')).json()).extractions).toEqual([]);
    expect((await (await f.request()).json()).entries.map((entry: { name: string }) => entry.name)).toEqual(['Bob marker']);
    expect((await listMemoryEntries(f.aliceRoot)).map(entry => entry.name)).toEqual(['Alice late preference']);
    expect(f.resolveByok).toHaveBeenCalledExactlyOnceWith(alice, 'alice-profile', { purpose: 'memory' });
    abort.abort(); await pump;
  });
});
