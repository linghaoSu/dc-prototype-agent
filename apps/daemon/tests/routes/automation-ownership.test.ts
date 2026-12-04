import express, { type Request } from 'express';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHubClient } from '../../src/auth/hub-client.js';
import { createUserPrincipal, principalForToolGrant, sealRunActor } from '../../src/auth/principal.js';
import { registerAutomationRoutes } from '../../src/routes/automation.js';
import { registerRoutineRoutes } from '../../src/routes/routine.js';
import { userRuntimeHomes } from '../../src/services/user-runtime-homes.js';
import { createAutomationProposal, listAutomationProposals } from '../../src/automation-proposals.js';
import { ingestAutomationSource, listAutomationSourcePackets } from '../../src/automation-ingestions.js';
import { listMemoryEntries, readMemoryEntry } from '../../src/memory.js';
import { upsertUserAutomationTemplate } from '../../src/automation-templates.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub } from '../helpers/native-gitlab-hub.js';

afterEach(() => vi.restoreAllMocks());
const proposal = { title: 'Private knowledge', summary: 'Owner only', targetKind: 'memory-node' as const,
  action: 'create' as const, patch: { format: 'json' as const, after: JSON.stringify({ name: 'Private preference', type: 'user', body: 'Owner private content' }) } };
const template = { id: 'owner-template', title: 'Owner template', description: 'Personal recipe', purpose: 'Personal automation',
  triggerKinds: ['manual'], sourceKinds: ['chat'], stages: [{ id: 'capture', kind: 'ingest', title: 'Capture' }], outputSinks: ['memory'], reviewPolicy: 'always', tokenCompression: 'off' };

async function fixture(multiUser = true, wireScope = true) {
  const native = await startGitLabHub();
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'loom-automation-owner-'));
  try {
    const a = await loginViaHttp(native, ALICE.id), b = await loginViaHttp(native, BOB.id);
    const hub = createHubClient(native.hubUrl, fetch, { requireNativeProtocol: true });
    const keys = new Map([[a.controlKey, a], [b.controlKey, b]]);
    const live = new Set([a.user.id, b.user.id]);
    let unavailable = false;
    const runActor = sealRunActor({ hubUserId: a.user.id, runtimeKey: a.runtimeKey, hubUrl: native.hubUrl,
      username: 'owner-a', origin: 'principal' });
    const app = express(); app.use(express.json());
    app.use(async (req, res, next) => {
      if (!multiUser) { next(); return; }
      const key = req.get('authorization')?.replace(/^Bearer /, '') ?? '';
      if (key === 'fixture-run-tool') {
        req.principal = principalForToolGrant({ runId: 'original-a-run' } as never, () => runActor);
        next(); return;
      }
      const login = keys.get(key);
      const result = await hub.me(key);
      if (!login || result.status !== 200) { res.status(401).json({ error: 'unauthorized' }); return; }
      req.principal = createUserPrincipal({ kind: 'user', hubUserId: login.user.id,
        user: { id: login.user.id, email: 'fixture-owner@example.test' }, source: { via: 'bearer' },
        hubUrl: native.hubUrl, controlKey: key, runtimeKey: null });
      next();
    });
    const automationDataDirForRequest = (input: unknown) => {
      if (unavailable) throw new Error('identity temporarily unavailable');
      const principal = (input as Request).principal;
      const id = principal?.kind === 'user' ? principal.hubUserId
        : principal?.kind === 'service' && principal.via === 'tool-token' ? runActor.hubUserId : null;
      return id && live.has(id) ? userRuntimeHomes(root, id).HOME : null;
    };
    const scope = wireScope ? { automationDataDirForRequest } : {};
    registerAutomationRoutes(app, { paths: { RUNTIME_DATA_DIR: root }, multiUser, ...scope });
    registerRoutineRoutes(app, { db: null as never, routines: { routineService: null as never },
      paths: { RUNTIME_DATA_DIR: root }, owner: { multiUser }, ...scope });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    type JsonResponse = Omit<globalThis.Response, 'json'> & { json(): Promise<Record<string, any>> };
    const request = (url: string, key = a.controlKey, method = 'GET', body?: unknown) => fetch(origin + url, {
      method, headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }) as Promise<JsonResponse>;
    return { root, a, b, aRoot: userRuntimeHomes(root, a.user.id).HOME, bRoot: userRuntimeHomes(root, b.user.id).HOME,
      request, revoke: async (id: string) => {
        live.delete(id);
        const login = id === a.user.id ? a : b;
        await native.store.revokeApiKey(login.controlKey, native.clock.now);
      },
      setUnavailable: (value: boolean) => { unavailable = value; },
      close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        await native.close(); await fsp.rm(root, { recursive: true, force: true }); },
    };
  } catch (error) { await native.close(); await fsp.rm(root, { recursive: true, force: true }); throw error; }
}

describe('personal automation owner scope', () => {
  it('keeps actual native A/B packets, proposals, apply/reject and memory in their own existing HOME without adopting global data', async () => {
    const f = await fixture();
    try {
      await createAutomationProposal(f.root, { ...proposal, id: 'legacy-global' });
      await ingestAutomationSource(f.root, { sourceKind: 'chat', title: 'Legacy global', bodyMarkdown: 'Unowned legacy source' });
      const legacyBytes = await fsp.readFile(path.join(f.root, 'automation-proposals', 'proposals.json'), 'utf8');
      expect((await (await f.request('/api/automation-proposals')).json()).proposals).toEqual([]);
      expect((await (await f.request('/api/automation-source-packets')).json()).packets).toEqual([]);
      const ingest = await f.request('/api/automation-ingestions', f.a.controlKey, 'POST', { sourceKind: 'chat', title: 'A private packet', bodyMarkdown: 'A private source' });
      expect(ingest.status).toBe(200);
      const ingested = await ingest.json();
      expect((await f.request('/api/automation-source-packets/' + ingested.packet.id, f.b.controlKey)).status).toBe(404);
      const created = await f.request('/api/automation-proposals', f.a.controlKey, 'POST', { ...proposal, id: 'same' });
      expect(created.status).toBe(200);
      expect((await f.request('/api/automation-proposals/same', f.b.controlKey)).status).toBe(404);
      expect((await f.request('/api/automation-proposals/same/apply', f.b.controlKey, 'POST', {})).status).toBe(404);
      expect((await f.request('/api/automation-proposals/same/reject', f.b.controlKey, 'POST', {})).status).toBe(404);
      expect((await f.request('/api/automation-proposals/same/apply', f.a.controlKey, 'POST', {})).status).toBe(200);
      const entries = await listMemoryEntries(f.aRoot);
      expect(entries).toHaveLength(1);
      expect((await readMemoryEntry(f.aRoot, entries[0]!.id))?.body).toContain('Owner private content');
      expect(await listMemoryEntries(f.bRoot)).toEqual([]);
      expect(await listMemoryEntries(f.root)).toEqual([]);
      expect((await f.request('/api/automation-proposals', f.b.controlKey, 'POST', { ...proposal, id: 'same', title: 'B private' })).status).toBe(200);
      expect((await f.request('/api/automation-proposals/same/reject', f.b.controlKey, 'POST', { reason: 'B rejects' })).status).toBe(200);
      expect((await (await f.request('/api/automation-proposals/same')).json()).proposal.status).toBe('applied');
      expect((await (await f.request('/api/automation-proposals/same', f.b.controlKey)).json()).proposal.status).toBe('rejected');
      expect(await fsp.readFile(path.join(f.root, 'automation-proposals', 'proposals.json'), 'utf8')).toBe(legacyBytes);
    } finally { await f.close(); }
  });

  it('applies and consumes personal templates through the same owner list/get and ingestion endpoints', async () => {
    const f = await fixture();
    try {
      await upsertUserAutomationTemplate(f.root, { ...template, id: 'legacy-template' });
      expect((await (await f.request('/api/automation-templates')).json()).templates.some((item: { id: string }) => item.id === 'legacy-template')).toBe(false);
      expect((await f.request('/api/automation-templates/legacy-template')).status).toBe(404);
      expect((await f.request('/api/automation-proposals', f.a.controlKey, 'POST', { ...proposal, id: 'template-proposal',
        targetKind: 'automation-template', patch: { format: 'json', after: JSON.stringify(template) } })).status).toBe(200);
      expect((await f.request('/api/automation-proposals/template-proposal/apply', f.a.controlKey, 'POST', {})).status).toBe(200);
      expect((await (await f.request('/api/automation-templates/owner-template')).json()).template.id).toBe('owner-template');
      expect((await f.request('/api/automation-templates/owner-template', f.b.controlKey)).status).toBe(404);
      expect((await (await f.request('/api/automation-templates', f.b.controlKey)).json()).templates.some((item: { id: string }) => item.id === 'owner-template')).toBe(false);
      const response = await f.request('/api/automation-ingestions', f.a.controlKey, 'POST', { templateId: 'owner-template', sourceKind: 'chat', bodyMarkdown: 'New source' });
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.packet.metadata.templateId).toBe('owner-template');
      expect(body.compressionReport.mode).toBe('off');
    } finally { await f.close(); }
  });

  it('binds the granted Run tool owner and fails closed when native scope wiring is absent', async () => {
    const f = await fixture();
    try {
      expect((await f.request('/api/automation-proposals', 'fixture-run-tool', 'POST', { ...proposal, id: 'tool-original-a' })).status).toBe(200);
      expect((await f.request('/api/automation-proposals/tool-original-a', f.b.controlKey)).status).toBe(404);
      expect((await listAutomationProposals(f.aRoot))[0]?.id).toBe('tool-original-a');
      expect(await listAutomationProposals(f.bRoot)).toEqual([]);
    } finally { await f.close(); }
    const unwired = await fixture(true, false);
    try {
      for (const url of ['/api/automation-proposals', '/api/automation-source-packets', '/api/automation-templates']) {
        expect((await unwired.request(url)).status).toBe(403);
      }
      expect((await unwired.request('/api/automation-ingestions', unwired.a.controlKey, 'POST', { sourceKind: 'chat', bodyMarkdown: 'Refuse' })).status).toBe(403);
      expect(await listAutomationProposals(unwired.root)).toEqual([]);
    } finally { await unwired.close(); }
  });

  it('keeps a delayed A read on its captured scope across B requests, then suppresses private response after original-owner revocation', async () => {
    const f = await fixture();
    try {
      await ingestAutomationSource(f.aRoot, { sourceKind: 'chat', title: 'A delayed private', bodyMarkdown: 'A sensitive source' });
      const file = path.join(f.aRoot, 'automation-source-packets', 'packets.json');
      const before = await fsp.readFile(file, 'utf8');
      const readFile = fsp.readFile.bind(fsp);
      let release!: () => void, started!: () => void;
      let pending = new Promise<void>(resolve => { release = resolve; });
      let read = new Promise<void>(resolve => { started = resolve; });
      let delay = true;
      vi.spyOn(fsp, 'readFile').mockImplementation(async (...args: Parameters<typeof fsp.readFile>) => {
        const result = await readFile(...args);
        if (delay && String(args[0]) === file) { delay = false; started(); await pending; }
        return result;
      });
      const aRead = f.request('/api/automation-source-packets'); await read;
      expect((await (await f.request('/api/automation-source-packets', f.b.controlKey)).json()).packets).toEqual([]);
      release();
      expect((await (await aRead).json()).packets[0].title).toBe('A delayed private');
      delay = true;
      pending = new Promise<void>(resolve => { release = resolve; });
      read = new Promise<void>(resolve => { started = resolve; });
      const revokedRead = f.request('/api/automation-source-packets'); await read;
      await f.revoke(f.a.user.id); release();
      const refused = await revokedRead;
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain('A sensitive source');
      expect(await readFile(file, 'utf8')).toBe(before);
      expect(await listAutomationSourcePackets(f.bRoot)).toEqual([]);
    } finally { await f.close(); }
  });

  it('preserves existing bytes through temporary owner-resolution failure and malformed apply, then permits retry', async () => {
    const f = await fixture();
    try {
      await createAutomationProposal(f.aRoot, { ...proposal, id: 'bad', patch: { format: 'json', after: '{' } });
      const file = path.join(f.aRoot, 'automation-proposals', 'proposals.json');
      const before = await fsp.readFile(file, 'utf8');
      f.setUnavailable(true);
      expect((await f.request('/api/automation-proposals/bad/apply', f.a.controlKey, 'POST', {})).status).toBe(403);
      expect(await fsp.readFile(file, 'utf8')).toBe(before);
      f.setUnavailable(false);
      expect((await f.request('/api/automation-proposals/bad/apply', f.a.controlKey, 'POST', {})).status).toBe(400);
      expect(await fsp.readFile(file, 'utf8')).toBe(before);
      expect((await f.request('/api/automation-proposals/bad/reject', f.a.controlKey, 'POST', {})).status).toBe(200);
    } finally { await f.close(); }
  });

  it('retains the old global local-mode store and template consumption', async () => {
    const f = await fixture(false);
    try {
      expect((await f.request('/api/automation-proposals', '', 'POST', { ...proposal, id: 'local' })).status).toBe(200);
      expect((await listAutomationProposals(f.root))[0]?.id).toBe('local');
      expect(await listAutomationProposals(f.aRoot)).toEqual([]);
      await upsertUserAutomationTemplate(f.root, template);
      expect((await f.request('/api/automation-templates/owner-template', '')).status).toBe(200);
    } finally { await f.close(); }
  });
});
