// F11c §3.3 / §6 — `routes/runs.ts` on a multi-user daemon: the run actor is
// derived per request (403 RUNTIME_KEY_REQUIRED / RUN_ACTOR_REQUIRED when none),
// an idempotent replay by another user is RUN_ACTOR_MISMATCH, a client-held
// BYOK key is refused, a hub profile id reaches `startChatRun` as
// `byokProfileRef` (never a key), body `actor` fields are dropped, and the local
// client path is unchanged.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { closeDatabase, insertProject, openDatabase } from '../../src/db.js';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { createUserPrincipal, sealRunActor, type Principal, type RunActor } from '../../src/auth/principal.js';

const PROJECT = 'p-byok-run';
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

async function boot(options: { multiUser: boolean; agents?: Record<string, unknown> }) {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-runs-byok-'));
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

const base = { projectId: PROJECT, agentId: 'claude', message: 'hi' };

describe('multi-user run creation (F11c)', () => {
  it.each(['/api/runs', '/api/chat'])('%s: client apiKey → 400 BYOK_CLIENT_KEY_REFUSED', async (route) => {
    const { baseUrl } = await boot({ multiUser: true });
    const r = await post(baseUrl, route, { ...base, byokProvider: { protocol: 'anthropic', apiKey: 'sk-client' } }, 'user-a:cookie');
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('BYOK_CLIENT_KEY_REFUSED');
  });

  it('service principal → 403 RUN_ACTOR_REQUIRED; bare bearer user → 403 RUNTIME_KEY_REQUIRED; no principal → 403 RUN_ACTOR_REQUIRED', async () => {
    const { baseUrl, started } = await boot({ multiUser: true });
    const service = await post(baseUrl, '/api/runs', base, 'service');
    expect(service.status).toBe(403);
    expect(service.body.error.code).toBe('RUN_ACTOR_REQUIRED');
    const bearer = await post(baseUrl, '/api/runs', base, 'user-a:bearer');
    expect(bearer.status).toBe(403);
    expect(bearer.body.error.code).toBe('RUNTIME_KEY_REQUIRED');
    const none = await post(baseUrl, '/api/chat', base);
    expect(none.status).toBe(403);
    expect(none.body.error.code).toBe('RUN_ACTOR_REQUIRED');
    expect(started).toHaveLength(0);
  });

  it('user-b replaying user-a clientRequestId → 403 RUN_ACTOR_MISMATCH; user-a replay is reused', async () => {
    const { baseUrl } = await boot({ multiUser: true });
    const first = await post(baseUrl, '/api/runs', { ...base, clientRequestId: 'req-1' }, 'user-a:cookie');
    expect(first.status).toBe(202);
    const replayB = await post(baseUrl, '/api/runs', { ...base, clientRequestId: 'req-1' }, 'user-b:cookie');
    expect(replayB.status).toBe(403);
    expect(replayB.body.error.code).toBe('RUN_ACTOR_MISMATCH');
    const replayA = await post(baseUrl, '/api/runs', { ...base, clientRequestId: 'req-1' }, 'user-a:cookie');
    expect(replayA.status).toBe(202);
    expect(replayA.body.runId).toBe(first.body.runId);
  });

  it('body actor / actorUserId / runtimeKey fields are dropped from the run meta', async () => {
    const { baseUrl, started } = await boot({ multiUser: true });
    const r = await post(baseUrl, '/api/runs', { ...base, actor: { hubUserId: 'user-z' }, actorUserId: 'user-z', runtimeKey: KEY_B }, 'user-a:cookie');
    expect(r.status).toBe(202);
    await new Promise((res) => setTimeout(res, 10));
    expect(started[0]!.meta.actor).toBeUndefined();
    expect(started[0]!.meta.actorUserId).toBeUndefined();
    expect(started[0]!.meta.runtimeKey).toBeUndefined();
    expect(started[0]!.run.actorUserId).toBe('user-a');
  });
});

// Run preferences: a run that names no runner resolves project / workspace
// (teamRunner) before the caller's personal runner (hub settings), before the
// app-config / first-available fallback.
describe('runner fallback order for a run that names none', () => {
  const agents = (team: string | null, personal: string | null) => ({
    detectAgents: async () => [],
    getAgentDef: (id: string) => (['claude', 'codex'].includes(id) ? { id } : null),
    teamRunner: () => team,
    personalRunner: async () => personal,
  });
  const { agentId: _omit, ...noAgent } = base;

  it.each([
    ['team over personal', 'codex', 'claude', 'codex'],
    ['personal when no team layer sets one', null, 'claude', 'claude'],
  ] as const)('%s', async (_name, team, personal, expected) => {
    const { baseUrl, started } = await boot({ multiUser: true, agents: agents(team, personal) });
    const r = await post(baseUrl, '/api/runs', noAgent, 'user-a:cookie');
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await new Promise((res) => setTimeout(res, 10));
    expect(started[0]!.meta.agentId).toBe(expected);
  });

  it('an explicit agentId still wins over both', async () => {
    const { baseUrl, started } = await boot({ multiUser: true, agents: agents('codex', 'codex') });
    const r = await post(baseUrl, '/api/runs', base, 'user-a:cookie');
    expect(r.status).toBe(202);
    await new Promise((res) => setTimeout(res, 10));
    expect(started[0]!.meta.agentId).toBe('claude');
  });
});
