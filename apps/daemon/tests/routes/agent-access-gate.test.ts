// docs/next/agent-access.md step 3 — every user-requested run start resolves
// its agent through one rule (`selectRunAgent`): an explicit agent must be
// connected for the requester, a default falls back to a connected one, and a
// user with no connected agent gets 424 AGENT_NOT_CONNECTED (details carry the
// integrate path and the agent list) before any run exists. `GET
// /api/agents/access` answers signed-in users and, inside a run, the run's actor.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { closeDatabase, insertProject, openDatabase } from '../../src/db.js';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { registerAgentAccessRoutes } from '../../src/routes/agent-access.js';
import { computeAgentAccess, createAgentAccessService, selectRunAgent, type AgentAccessFacts } from '../../src/services/agent-access.js';
import { createUserPrincipal, sealRunActor, type Principal, type RunActor } from '../../src/auth/principal.js';

const PROJECT = 'p-agent-gate';
const KEY_A = 'odr_' + 'a'.repeat(40);
const KEY_B = 'odr_' + 'b'.repeat(40);

let server: http.Server | null = null;
let tempDir: string | null = null;

afterEach(async () => {
  if (server) {
    const toClose = server;
    server = null;
    await new Promise<void>((resolve) => toClose.close(() => resolve()));
  }
  closeDatabase();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

function sendApiError(res: any, status: number, code: string, message: string, details: Record<string, unknown> = {}) {
  return res.status(status).json({ error: { code, message, ...details } });
}

function actorFor(user: string, key: string): RunActor {
  return sealRunActor({ hubUserId: user, runtimeKey: key, hubUrl: 'https://hub.example', username: `${user}@x`, origin: 'principal' });
}

function principalFromHeader(value: string | undefined): Principal | undefined {
  if (!value) return undefined;
  if (value === 'service') return { kind: 'service', via: 'api-token' };
  const [user, kind] = value.split(':');
  return createUserPrincipal({
    kind: 'user', hubUserId: user!, user: { id: user!, email: `${user}@x` },
    source: kind === 'bearer' ? { via: 'bearer' } : { via: 'cookie', sessionId: 's' },
    hubUrl: 'https://hub.example', controlKey: 'odc_' + 'c'.repeat(40),
    runtimeKey: kind === 'bearer' ? null : user === 'user-a' ? KEY_A : KEY_B,
  });
}

function createRunsStub(started: Array<{ meta: any; run: any }>) {
  const runs = new Map<string, any>();
  let seq = 0;
  const service: any = {
    create(meta: any) {
      const run = {
        id: `run-${++seq}`, projectId: meta.projectId ?? null, conversationId: null,
        assistantMessageId: meta.assistantMessageId ?? null, agentId: meta.agentId ?? null,
        clientRequestId: meta.clientRequestId ?? null, requestFingerprint: meta.requestFingerprint ?? null,
        workspaceScope: meta.workspaceScope ?? null, status: 'queued', createdAt: Date.now(), updatedAt: Date.now(),
        events: [], clients: new Set(),
      };
      runs.set(run.id, run);
      return run;
    },
    createOrReuse(meta: any) {
      const existing = typeof meta.clientRequestId === 'string'
        ? [...runs.values()].find((c) => c.clientRequestId === meta.clientRequestId) : null;
      if (existing) return { kind: 'reused' as const, run: existing };
      return { kind: 'created' as const, run: service.create(meta) };
    },
    get: (id: string) => runs.get(id) ?? null,
    list: () => [...runs.values()],
    statusBody: (run: any) => ({ ...run }),
    stream: (run: any, req: any, res: any) => { res.status(202).json({ runId: run.id }); },
    start: (run: any, starter: () => Promise<unknown>) => { void starter(); return run; },
    prepareRestart: (run: any) => run,
    drop: () => {},
    fail: () => {},
    wait: async () => ({ status: 'succeeded' }),
    cancel: async (run: any) => run,
    isTerminal: (status: string) => status === 'succeeded' || status === 'failed' || status === 'canceled',
    persistState: () => {},
  };
  service.__started = started;
  return service;
}

async function boot(options: { multiUser: boolean; agents?: Record<string, unknown>; agentAccessGate?: unknown }) {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-agent-gate-'));
  const db = openDatabase(tempDir);
  const now = Date.now();
  insertProject(db, { id: PROJECT, name: PROJECT, createdAt: now, updatedAt: now });
  const started: Array<{ meta: any; run: any }> = [];
  const runs = createRunsStub(started);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const principal = principalFromHeader(req.get('x-test-principal'));
    if (principal) (req as any).principal = principal;
    next();
  });
  registerRunRoutes(app, {
    db,
    design: { runs, analytics: { capture: () => {} }, getAppVersion: () => 'test' },
    http: { createSseResponse: () => ({ send() {}, end() {}, cleanup() {} }), sendApiError },
    paths: { PROJECTS_DIR: tempDir, RUNTIME_DATA_DIR: tempDir },
    agents: options.agents ?? { detectAgents: async () => [], getAgentDef: () => null },
    chat: { startChatRun: async (meta: any, run: any) => { started.push({ meta, run }); } },
    lifecycle: { isDaemonShuttingDown: () => false },
    plugins: {
      detectSkillPluginCandidateOnRunSuccess: () => {}, firePipelineForRun: () => {},
      loadPluginRegistryView: async () => ({} as any), renderPluginBriefTemplate: (t: string) => t,
    },
    telemetry: {
      reportRunCompletionTelemetryFallback: () => {}, resolveRunProjectKindForAnalytics: () => null,
      runArtifactBaselines: { take: () => undefined }, runRetryEventsForAnalytics: () => [],
    },
    messages: {
      pinAssistantMessageOnRunCreate: (_db: any, _run: any, o?: any) => { o?.beforeClaimCommit?.(); return { ok: true }; },
      reconcileAssistantMessageOnRunEnd: () => {},
    },
    multiUser: options.multiUser,
    ...(options.agentAccessGate ? { agentAccessGate: options.agentAccessGate } : {}),
    runActorForRequest: (req: any) => {
      if (!options.multiUser) return null;
      const p = req.principal as Principal | undefined;
      if (!p || p.kind !== 'user' || p.runtimeKey === null) return null;
      return actorFor(p.hubUserId, p.runtimeKey);
    },
  } as any);
  const created = http.createServer(app);
  server = created;
  await new Promise<void>((resolve) => created.listen(0, resolve));
  const address = created.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}`, started, runs };
}

async function post(baseUrl: string, route: string, body: Record<string, unknown>, principal?: string) {
  const resp = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(principal ? { 'x-test-principal': principal } : {}) },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  return { status: resp.status, body: text ? JSON.parse(text) : null };
}


const none: AgentAccessFacts = { secretNames: [], credentialFiles: [], routes: {}, enforce: false, loginHealth: [], complete: true };
const onlyCursor = computeAgentAccess({ ...none, secretNames: ['CURSOR_API_KEY'] });
const nothing = computeAgentAccess(none);
const gateWith = (access: ReturnType<typeof computeAgentAccess> | null) =>
  async (_req: unknown, input: { requested: string | null; explicit: boolean; preferred: string | null }) => selectRunAgent(access, input);
const agents = {
  detectAgents: async () => [{ id: 'claude', available: true }, { id: 'codex', available: true }, { id: 'cursor-agent', available: true }],
  getAgentDef: (id: string) => (['claude', 'codex', 'cursor-agent'].includes(id) ? { id, name: id } : null),
};

describe('run starts refuse a user with no connected agent (424 AGENT_NOT_CONNECTED)', () => {
  it.each(['/api/runs', '/api/chat'])('%s: nothing connected → 424 with the integrate path and the agent list; no run', async (route) => {
    const { baseUrl, started } = await boot({ multiUser: true, agents, agentAccessGate: gateWith(nothing) });
    const r = await post(baseUrl, route, { projectId: PROJECT, message: 'hi' }, 'user-a:cookie');
    expect(r.status).toBe(424);
    expect(r.body.error.code).toBe('AGENT_NOT_CONNECTED');
    expect(r.body.error.details).toMatchObject({ agent: null, integratePath: '/settings/agents' });
    expect(r.body.error.details.agents.map((a: { agent: string }) => a.agent)).toEqual(['codex', 'claude', 'cursor-agent', 'antigravity']);
    expect(started).toHaveLength(0);
  });

  it.each(['/api/runs', '/api/chat'])('%s: an explicit agent that is not connected → 424 naming it', async (route) => {
    const { baseUrl, started } = await boot({ multiUser: true, agents, agentAccessGate: gateWith(onlyCursor) });
    const r = await post(baseUrl, route, { projectId: PROJECT, agentId: 'codex', message: 'hi' }, 'user-a:cookie');
    expect(r.status).toBe(424);
    expect(r.body.error.details.agent).toBe('codex');
    expect(started).toHaveLength(0);
  });

  it.each(['/api/runs', '/api/chat'])('%s: no agent, or a removed one from stale settings, runs on the connected agent', async (route) => {
    for (const body of [{ projectId: PROJECT, message: 'hi' }, { projectId: PROJECT, agentId: 'byok-opencode', message: 'hi' }]) {
      const { baseUrl, started } = await boot({ multiUser: true, agents, agentAccessGate: gateWith(onlyCursor) });
      const r = await post(baseUrl, route, body, 'user-a:cookie');
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      await vi.waitFor(() => expect(started).toHaveLength(1));
      expect(started[0]!.meta.agentId).toBe('cursor-agent');
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
      closeDatabase();
    }
  });

  it('an unreadable access answer never blocks a run', async () => {
    const { baseUrl, started } = await boot({ multiUser: true, agents, agentAccessGate: gateWith({ ...nothing, complete: false }) });
    const r = await post(baseUrl, '/api/runs', { projectId: PROJECT, agentId: 'claude', message: 'hi' }, 'user-a:cookie');
    expect(r.status).toBe(202);
    await vi.waitFor(() => expect(started).toHaveLength(1));
  });
});

describe('GET /api/agents/access authentication', () => {
  async function bootAccess(options: { signedIn: boolean; toolTokenActor: boolean }) {
    const settings = vi.fn(async () => ({ status: 200, body: { secrets: [{ name: 'ANTHROPIC_API_KEY' }], credentialFiles: [] } }));
    const preview = vi.fn(async () => ({ result: { status: 200 }, route: { ok: false } }));
    const access = createAgentAccessService({ multiUser: true, credentialRouter: { mode: 'prefer', preview } as never, loginHealth: () => null, detectLocal: async () => [] });
    const target = (key: string) => ({ hub: { settings }, controlKey: key, hubUserId: 'user-a', onUnauthorized: () => {}, onSelfRevoked: () => {} }) as never;
    const app = express();
    registerAgentAccessRoutes(app, {
      multiUser: true,
      access,
      hubTargetFor: () => (options.signedIn
        ? { ok: true, target: target('odc_x'), principal: { via: 'cookie', sessionId: 's' } }
        : { ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED', message: 'sign in' }) as never,
      actorTargetFor: () => (options.toolTokenActor ? target('odr_run') : null),
      // The caller may read `p-team` (workspace g1000) only.
      projectScope: async (_req, res, projectId) => {
        if (projectId !== 'p-team') {
          res.status(403).json({ error: { code: 'FORBIDDEN', message: 'no access' } });
          return null;
        }
        return { projectId, workspaceId: 'g1000' };
      },
      sendApiError: (res, status, code, message) => res.status(status).json({ error: { code, message } }),
    });
    const created = http.createServer(app);
    server = created;
    await new Promise<void>((resolve) => created.listen(0, resolve));
    const address = created.address();
    return { baseUrl: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`, settings, preview };
  }

  it('a signed-in user gets the access answer read with their control key', async () => {
    const { baseUrl, settings } = await bootAccess({ signedIn: true, toolTokenActor: false });
    const resp = await fetch(`${baseUrl}/api/agents/access`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ usable: true, complete: true });
    expect(settings).toHaveBeenCalledWith('odc_x', 5_000);
  });

  it('inside a run (tool token) the run actor is read with its runtime key', async () => {
    const { baseUrl, settings } = await bootAccess({ signedIn: false, toolTokenActor: true });
    const resp = await fetch(`${baseUrl}/api/agents/access`);
    expect(resp.status).toBe(200);
    expect(settings).toHaveBeenCalledWith('odr_run', 5_000);
  });

  it('?projectId= reads that project in its workspace, and only when the caller may read the project', async () => {
    const { baseUrl, settings, preview } = await bootAccess({ signedIn: true, toolTokenActor: false });
    expect((await fetch(`${baseUrl}/api/agents/access?projectId=p-team`)).status).toBe(200);
    expect(preview).toHaveBeenCalledWith('odc_x', 'claude', { projectId: 'p-team', workspaceId: 'g1000' });
    preview.mockClear(); settings.mockClear();
    const refused = await fetch(`${baseUrl}/api/agents/access?projectId=p-other`);
    expect(refused.status).toBe(403);
    expect(settings).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
  });

  it('no user and no run actor → the hub-target refusal', async () => {
    const { baseUrl, settings } = await bootAccess({ signedIn: false, toolTokenActor: false });
    const resp = await fetch(`${baseUrl}/api/agents/access`);
    expect(resp.status).toBe(403);
    expect(((await resp.json()) as { error: { code: string } }).error.code).toBe('USER_PRINCIPAL_REQUIRED');
    expect(settings).not.toHaveBeenCalled();
  });
});
