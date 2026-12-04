// F13b D5 — routine routes per-route owner authorization table (§4) on a
// multi-user daemon, plus the local-mode byte-identical guarantees.
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createUserPrincipal, sealRunActor, type Principal, type RunActor } from '../src/auth/principal.js';
import { createSessionCipher } from '../src/auth/session-cipher.js';
import { createSessionStore, type SessionStore } from '../src/auth/session-store.js';
import {
  closeDatabase,
  getRoutine,
  insertRoutine,
  insertRoutineRun,
  openDatabase,
  refreshRoutineOwnerUser,
} from '../src/db.js';
import { registerRoutineRoutes } from '../src/routes/routine.js';
import { createRoutineOwnerActorResolver } from '../src/services/routine-owner-actor.js';
import { userRuntimeHomes } from '../src/services/user-runtime-homes.js';
import { listAutomationProposals } from '../src/automation-proposals.js';
import { listAutomationSourcePackets } from '../src/automation-ingestions.js';

const HUB = 'https://hub.example.test';
const KEY = Buffer.alloc(32, 5);

type Who = 'A' | 'B' | 'admin' | 'service' | 'A-bearer';

const USERS = {
  A: { id: 'u_a', email: 'a@example.test', name: 'A' },
  B: { id: 'u_b', email: 'b@example.test', name: 'B' },
  admin: { id: 'u_admin', email: 'admin@example.test', name: 'Admin' },
};

function principalFor(who: Who): Principal {
  if (who === 'service') return { kind: 'service', via: 'api-token' };
  if (who === 'A-bearer') {
    return createUserPrincipal({
      kind: 'user', hubUserId: 'u_a', user: USERS.A, source: { via: 'bearer' }, hubUrl: HUB,
      controlKey: 'odc_a', runtimeKey: null,
    });
  }
  const u = USERS[who];
  return createUserPrincipal({
    kind: 'user', hubUserId: u.id, user: u, source: { via: 'cookie', sessionId: `sess-${u.id}` }, hubUrl: HUB,
    controlKey: `odc_${u.id}`, runtimeKey: `odr_${u.id}_key_000000000000`,
  });
}

describe('routine routes — owner binding (F13b D5)', () => {
  let tempDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'od-routine-owner-routes-'));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function listen(app: express.Express) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return { server, port: address.port, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  function buildApp(options: { multiUser: boolean }) {
    const db = openDatabase(tempDir, { dataDir: tempDir });
    store = createSessionStore(db, createSessionCipher(KEY));
    const runNow = vi.fn(async (routineId: string, opts: { actor: RunActor | null }) => {
      insertRoutineRun(db, {
        id: `run-${Math.random().toString(36).slice(2, 8)}`,
        routineId,
        trigger: 'manual',
        status: 'queued',
        projectId: 'proj-run',
        conversationId: 'conv-run',
        agentRunId: 'agent-run-1',
        startedAt: Date.now(),
        actorUserId: opts.actor?.hubUserId ?? null,
      });
      return {
        projectId: 'proj-run',
        conversationId: 'conv-run',
        agentRunId: 'agent-run-1',
        completion: Promise.resolve({ status: 'queued' }),
      };
    });
    const rescheduleOne = vi.fn();
    const unschedule = vi.fn();

    const app = express();
    app.use(express.json());
    // Test principal injection: `x-test-who` selects the principal.
    app.use((req, _res, next) => {
      const who = req.get('x-test-who') as Who | undefined;
      if (who && options.multiUser) req.principal = principalFor(who);
      next();
    });
    const resolveOwnerActor = createRoutineOwnerActorResolver({
      sessions: () => store,
      hubUrl: HUB,
    });
    registerRoutineRoutes(app, {
      db,
      paths: { RUNTIME_DATA_DIR: tempDir },
      routines: { routineService: { nextRunAt: () => null, rescheduleOne, runNow, unschedule } },
      ...(options.multiUser
        ? {
            owner: {
              multiUser: true,
              runActorForRequest: (req: express.Request) => {
                const p = req.principal;
                if (!p || p.kind !== 'user' || p.runtimeKey === null) return null;
                return sealRunActor({
                  hubUserId: p.hubUserId, hubUrl: HUB, username: p.user.email,
                  origin: 'principal', runtimeKey: p.runtimeKey,
                });
              },
              resolveOwnerActor,
              hasLiveSessionForUser: (id: string) => store.hasLiveSessionForUser(id, Date.now()),
              isAdminUser: (id: string) => id === 'u_admin',
            },
            automationDataDirForRequest: (req: express.Request) => req.principal?.kind === 'user'
              ? userRuntimeHomes(tempDir, req.principal.hubUserId).HOME : null,
          }
        : {}),
    } as any);
    return { app, db, runNow, rescheduleOne, unschedule };
  }

  function seed(db: any, id: string, owner: { hubUserId: string; user: any } | null) {
    const now = Date.now();
    insertRoutine(db, {
      id, name: id, prompt: `Run ${id}`,
      scheduleKind: 'daily', scheduleValue: '09:00',
      scheduleJson: JSON.stringify({ kind: 'daily', time: '09:00', timezone: 'UTC' }),
      projectMode: 'create_each_run', projectId: null, skillId: null, agentId: null,
      contextJson: '{}', enabled: true, createdAt: now, updatedAt: now,
      ...(owner ? { ownerHubUserId: owner.hubUserId, ownerUserJson: JSON.stringify(owner.user), ownerClaimedAt: now } : {}),
    });
  }

  function loginBrowser(hubUserId: keyof typeof USERS extends never ? never : 'u_a' | 'u_b' | 'u_admin') {
    const user = Object.values(USERS).find((u) => u.id === hubUserId)!;
    return store.create({ hubUserId, controlKey: `odc_${hubUserId}`, runtimeKey: `odr_${hubUserId}_session_key_0000`, user });
  }

  const json = (method: string, who: Who | null, body?: unknown) => ({
    method,
    headers: {
      'content-type': 'application/json',
      ...(who ? { 'x-test-who': who } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const createBody = {
    name: 'Daily digest', prompt: 'Summarize.',
    schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' }, target: { mode: 'create_each_run' },
  };

  it('POST creates as the requester; body.owner → 400; service principal → 403 USER_PRINCIPAL_REQUIRED', async () => {
    const { app, db } = buildApp({ multiUser: true });
    const { port, close } = await listen(app);
    try {
      loginBrowser('u_a');
      const res = await fetch(`http://127.0.0.1:${port}/api/routines`, json('POST', 'A', createBody));
      expect(res.status).toBe(201);
      const { routine } = await res.json() as any;
      expect(routine.owner).toMatchObject({ hubUserId: 'u_a', user: USERS.A });
      expect(typeof routine.owner.claimedAt).toBe('number');
      expect(routine.ownerState).toBe('present');
      expect(routine.lastSkip).toBeNull();
      expect(getRoutine(db, routine.id)).toMatchObject({ ownerHubUserId: 'u_a' });

      const bad = await fetch(`http://127.0.0.1:${port}/api/routines`, json('POST', 'A', { ...createBody, owner: { hubUserId: 'u_b' } }));
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as any).error.code).toBe('VALIDATION_FAILED');

      const svc = await fetch(`http://127.0.0.1:${port}/api/routines`, json('POST', 'service', createBody));
      expect(svc.status).toBe(403);
      expect(((await svc.json()) as any).error.code).toBe('USER_PRINCIPAL_REQUIRED');
    } finally {
      await close();
    }
  });

  it('GET is open to every visible principal and carries owner/ownerState/lastSkip; legacy rows read absent', async () => {
    const { app, db } = buildApp({ multiUser: true });
    seed(db, 'owned', { hubUserId: 'u_a', user: USERS.A });
    seed(db, 'legacy', null);
    const { port, close } = await listen(app);
    try {
      for (const who of ['A', 'B', 'admin', 'service'] as Who[]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/routines`, json('GET', who));
        expect(res.status).toBe(200);
        const { routines } = await res.json() as any;
        const owned = routines.find((r: any) => r.id === 'owned');
        const legacy = routines.find((r: any) => r.id === 'legacy');
        expect(owned.owner).toMatchObject({ hubUserId: 'u_a' });
        expect(owned.ownerState).toBe('signed_out');
        expect(legacy.owner).toBeNull();
        expect(legacy.ownerState).toBe('absent');
      }
      const one = await fetch(`http://127.0.0.1:${port}/api/routines/legacy`, json('GET', 'B'));
      expect(one.status).toBe(200);
      const runs = await fetch(`http://127.0.0.1:${port}/api/routines/legacy/runs`, json('GET', 'B'));
      expect(runs.status).toBe(200);
    } finally {
      await close();
    }
  });

  it('PATCH: owner 200, admin 403 ROUTINE_NOT_OWNER, other 403, legacy 409 ROUTINE_NO_OWNER, body.owner 400', async () => {
    const { app, db } = buildApp({ multiUser: true });
    seed(db, 'owned', { hubUserId: 'u_a', user: USERS.A });
    seed(db, 'legacy', null);
    const { port, close } = await listen(app);
    try {
      const ok = await fetch(`http://127.0.0.1:${port}/api/routines/owned`, json('PATCH', 'A', { name: 'renamed' }));
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as any).routine.owner.hubUserId).toBe('u_a');

      const admin = await fetch(`http://127.0.0.1:${port}/api/routines/owned`, json('PATCH', 'admin', { name: 'x' }));
      expect(admin.status).toBe(403);
      expect(((await admin.json()) as any).error).toMatchObject({ code: 'ROUTINE_NOT_OWNER', details: { routineId: 'owned', ownerHubUserId: 'u_a' } });

      const other = await fetch(`http://127.0.0.1:${port}/api/routines/owned`, json('PATCH', 'B', { name: 'x' }));
      expect(other.status).toBe(403);

      const legacy = await fetch(`http://127.0.0.1:${port}/api/routines/legacy`, json('PATCH', 'A', { name: 'x' }));
      expect(legacy.status).toBe(409);
      expect(((await legacy.json()) as any).error).toMatchObject({ code: 'ROUTINE_NO_OWNER', details: { routineId: 'legacy', ownerHubUserId: null } });

      const bodyOwner = await fetch(`http://127.0.0.1:${port}/api/routines/owned`, json('PATCH', 'A', { owner: { hubUserId: 'u_b' } }));
      expect(bodyOwner.status).toBe(400);

      const svc = await fetch(`http://127.0.0.1:${port}/api/routines/owned`, json('PATCH', 'service', { name: 'x' }));
      expect(svc.status).toBe(403);
      expect(((await svc.json()) as any).error.code).toBe('USER_PRINCIPAL_REQUIRED');
      expect(getRoutine(db, 'owned')!.name).toBe('renamed');
    } finally {
      await close();
    }
  });

  it('POST /run: owner runs as the requester actor; others 403; legacy 409; bearer-only owner falls back to own browser session', async () => {
    const { app, db, runNow } = buildApp({ multiUser: true });
    seed(db, 'owned', { hubUserId: 'u_a', user: USERS.A });
    seed(db, 'legacy', null);
    const { port, close } = await listen(app);
    try {
      const ok = await fetch(`http://127.0.0.1:${port}/api/routines/owned/run`, json('POST', 'A'));
      expect(ok.status).toBe(202);
      expect(runNow).toHaveBeenCalledTimes(1);
      const [, opts] = runNow.mock.calls[0]!;
      expect(opts.actor).toMatchObject({ hubUserId: 'u_a', origin: 'principal' });
      expect(opts.actor!.runtimeKey).toBe('odr_u_a_key_000000000000');
      const body = await ok.json() as any;
      expect(body.run.actorUserId).toBe('u_a');

      const b = await fetch(`http://127.0.0.1:${port}/api/routines/owned/run`, json('POST', 'B'));
      expect(b.status).toBe(403);
      expect(((await b.json()) as any).error.code).toBe('ROUTINE_NOT_OWNER');
      const admin = await fetch(`http://127.0.0.1:${port}/api/routines/owned/run`, json('POST', 'admin'));
      expect(admin.status).toBe(403);
      const legacy = await fetch(`http://127.0.0.1:${port}/api/routines/legacy/run`, json('POST', 'A'));
      expect(legacy.status).toBe(409);
      expect(((await legacy.json()) as any).error.code).toBe('ROUTINE_NO_OWNER');
      const svc = await fetch(`http://127.0.0.1:${port}/api/routines/owned/run`, json('POST', 'service'));
      expect(svc.status).toBe(403);
      expect(runNow).toHaveBeenCalledTimes(1);

      // Bearer-only owner without any browser session → 409, runNow not called.
      const bearerNoSession = await fetch(`http://127.0.0.1:${port}/api/routines/owned/run`, json('POST', 'A-bearer'));
      expect(bearerNoSession.status).toBe(409);
      expect(((await bearerNoSession.json()) as any).error.code).toBe('ROUTINE_OWNER_SIGNED_OUT');
      expect(runNow).toHaveBeenCalledTimes(1);

      // Bearer-only owner WITH a browser session → runs with that session's key.
      loginBrowser('u_a');
      const bearerWithSession = await fetch(`http://127.0.0.1:${port}/api/routines/owned/run`, json('POST', 'A-bearer'));
      expect(bearerWithSession.status).toBe(202);
      expect(runNow).toHaveBeenCalledTimes(2);
      expect(runNow.mock.calls[1]![1].actor!.runtimeKey).toBe('odr_u_a_session_key_0000');
      expect(runNow.mock.calls[1]![1].actor!.hubUserId).toBe('u_a');
    } finally {
      await close();
    }
  });

  it('crystallize: only the owner (403 / 409 otherwise)', async () => {
    const { app, db } = buildApp({ multiUser: true });
    seed(db, 'owned', { hubUserId: 'u_a', user: USERS.A });
    seed(db, 'legacy', null);
    const { port, close } = await listen(app);
    try {
      const b = await fetch(`http://127.0.0.1:${port}/api/routines/owned/runs/nope/crystallize`, json('POST', 'B'));
      expect(b.status).toBe(403);
      expect(((await b.json()) as any).error.code).toBe('ROUTINE_NOT_OWNER');
      const legacy = await fetch(`http://127.0.0.1:${port}/api/routines/legacy/runs/nope/crystallize`, json('POST', 'A'));
      expect(legacy.status).toBe(409);
      // Owner reaches the run lookup (404 = past the owner gate).
      const owner = await fetch(`http://127.0.0.1:${port}/api/routines/owned/runs/nope/crystallize`, json('POST', 'A'));
      expect(owner.status).toBe(404);
    } finally {
      await close();
    }
  });

  it('crystallizes successful owner runs into the same personal packets and proposals without changing claim policy', async () => {
    const { app, db } = buildApp({ multiUser: true });
    seed(db, 'owned', { hubUserId: 'u_a', user: USERS.A });
    insertRoutineRun(db, { id: 'success', routineId: 'owned', trigger: 'manual', status: 'succeeded',
      projectId: 'project', conversationId: 'conversation', agentRunId: 'agent-run', startedAt: Date.now(),
      completedAt: Date.now(), summary: 'Owner A reusable result', actorUserId: 'u_a' });
    const { port, close } = await listen(app);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/routines/owned/runs/success/crystallize`, json('POST', 'A'));
      expect(response.status).toBe(200);
      const body = await response.json() as any;
      expect(body.packet.bodyMarkdown).toContain('Owner A reusable result');
      const ownRoot = userRuntimeHomes(tempDir, 'u_a').HOME;
      expect(await listAutomationSourcePackets(ownRoot)).toHaveLength(1);
      expect(await listAutomationProposals(ownRoot)).toHaveLength(2);
      expect(await listAutomationSourcePackets(userRuntimeHomes(tempDir, 'u_b').HOME)).toEqual([]);
      expect(await listAutomationProposals(tempDir)).toEqual([]);
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/owned/runs/success/crystallize`, json('POST', 'B'))).status).toBe(403);
      // Existing visible takeover remains explicit consent to spend B's keys.
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/owned/claim`, json('POST', 'B'))).status).toBe(200);
      expect(getRoutine(db, 'owned')?.ownerHubUserId).toBe('u_b');
    } finally { await close(); }
  });

  it('DELETE: owner 204, admin 204, other 403, legacy: admin 204 / others 409', async () => {
    const { app, db } = buildApp({ multiUser: true });
    seed(db, 'owned-1', { hubUserId: 'u_a', user: USERS.A });
    seed(db, 'owned-2', { hubUserId: 'u_a', user: USERS.A });
    seed(db, 'legacy-1', null);
    seed(db, 'legacy-2', null);
    const { port, close } = await listen(app);
    try {
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/owned-1`, json('DELETE', 'B'))).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/owned-1`, json('DELETE', 'service'))).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/owned-1`, json('DELETE', 'A'))).status).toBe(204);
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/owned-2`, json('DELETE', 'admin'))).status).toBe(204);
      const legacyOther = await fetch(`http://127.0.0.1:${port}/api/routines/legacy-1`, json('DELETE', 'A'));
      expect(legacyOther.status).toBe(409);
      expect(((await legacyOther.json()) as any).error.code).toBe('ROUTINE_NO_OWNER');
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/legacy-2`, json('DELETE', 'admin'))).status).toBe(204);
      expect(getRoutine(db, 'legacy-1')).not.toBeNull();
      expect(getRoutine(db, 'legacy-2')).toBeNull();
    } finally {
      await close();
    }
  });

  it('claim: anyone visible → owner := me (admin included); service 403; idempotent; clears lastSkip; warns without browser session', async () => {
    const { app, db, rescheduleOne } = buildApp({ multiUser: true });
    seed(db, 'owned', { hubUserId: 'u_a', user: USERS.A });
    seed(db, 'legacy', null);
    db.prepare(`UPDATE routines SET last_skip_at = 5, last_skip_slot_at = 4, last_skip_reason = 'no_owner' WHERE id = 'legacy'`).run();
    const { port, close } = await listen(app);
    try {
      const svc = await fetch(`http://127.0.0.1:${port}/api/routines/legacy/claim`, json('POST', 'service', {}));
      expect(svc.status).toBe(403);
      expect(((await svc.json()) as any).error.code).toBe('USER_PRINCIPAL_REQUIRED');

      // B claims a legacy row; no browser session yet → warning + signed_out.
      const b = await fetch(`http://127.0.0.1:${port}/api/routines/legacy/claim`, json('POST', 'B', {}));
      expect(b.status).toBe(200);
      const bJson = await b.json() as any;
      expect(bJson.routine.owner).toMatchObject({ hubUserId: 'u_b', user: USERS.B });
      expect(bJson.routine.ownerState).toBe('signed_out');
      expect(bJson.routine.lastSkip).toBeNull();
      expect(bJson.warnings).toEqual(['owner_has_no_browser_session']);
      expect(rescheduleOne).toHaveBeenCalledWith('legacy');

      // With a browser session: present, no warnings.
      loginBrowser('u_b');
      const again = await fetch(`http://127.0.0.1:${port}/api/routines/legacy/claim`, json('POST', 'B', {}));
      const againJson = await again.json() as any;
      expect(againJson.routine.ownerState).toBe('present');
      expect(againJson.warnings).toBeUndefined();

      // Admin claiming A's routine takes it over (spends admin's own keys).
      const admin = await fetch(`http://127.0.0.1:${port}/api/routines/owned/claim`, json('POST', 'admin', {}));
      expect(admin.status).toBe(200);
      expect(((await admin.json()) as any).routine.owner.hubUserId).toBe('u_admin');
      // Now A is no longer the owner.
      const aPatch = await fetch(`http://127.0.0.1:${port}/api/routines/owned`, json('PATCH', 'A', { name: 'x' }));
      expect(aPatch.status).toBe(403);
      // 404 for a missing routine.
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/missing/claim`, json('POST', 'A', {}))).status).toBe(404);
    } finally {
      await close();
    }
  });

  it('ownerState flips present → signed_out after revokeAllForUser(A)', async () => {
    const { app, db } = buildApp({ multiUser: true });
    seed(db, 'owned', { hubUserId: 'u_a', user: USERS.A });
    loginBrowser('u_a');
    const { port, close } = await listen(app);
    try {
      const before = await (await fetch(`http://127.0.0.1:${port}/api/routines/owned`, json('GET', 'B'))).json() as any;
      expect(before.routine.ownerState).toBe('present');
      store.revokeAllForUser('u_a', 'hub_401');
      const after = await (await fetch(`http://127.0.0.1:${port}/api/routines/owned`, json('GET', 'B'))).json() as any;
      expect(after.routine.ownerState).toBe('signed_out');
    } finally {
      await close();
    }
  });

  it('local mode: owner null, ownerState not_applicable, claim → 409 NOT_AVAILABLE_IN_LOCAL_MODE, run uses runNow with actor null', async () => {
    const { app, db, runNow } = buildApp({ multiUser: false });
    seed(db, 'local', null);
    const { port, close } = await listen(app);
    try {
      const created = await fetch(`http://127.0.0.1:${port}/api/routines`, json('POST', null, createBody));
      expect(created.status).toBe(201);
      const { routine } = await created.json() as any;
      expect(routine.owner).toBeNull();
      expect(routine.ownerState).toBe('not_applicable');
      expect(routine.lastSkip).toBeNull();

      const claim = await fetch(`http://127.0.0.1:${port}/api/routines/local/claim`, json('POST', null, {}));
      expect(claim.status).toBe(409);
      expect(((await claim.json()) as any).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');

      const run = await fetch(`http://127.0.0.1:${port}/api/routines/local/run`, json('POST', null));
      expect(run.status).toBe(202);
      expect(runNow).toHaveBeenCalledWith('local', { actor: null });

      expect((await fetch(`http://127.0.0.1:${port}/api/routines/local`, json('PATCH', null, { name: 'x' }))).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/api/routines/local`, json('DELETE', null))).status).toBe(204);
    } finally {
      await close();
    }
  });

  it('refreshRoutineOwnerUser (F13b §4): rewrites owner_user_json for the current owner only, never the owner id', () => {
    const { db } = buildApp({ multiUser: true });
    seed(db, 'owned', { hubUserId: 'u_a', user: USERS.A });
    const fresh = { ...USERS.A, name: 'A renamed', email: 'a-new@example.test' };
    refreshRoutineOwnerUser(db, 'owned', { hubUserId: 'u_a', userJson: JSON.stringify(fresh) });
    expect(getRoutine(db, 'owned')).toMatchObject({ ownerHubUserId: 'u_a', ownerUserJson: JSON.stringify(fresh) });
    // Owner changed meanwhile (stale in-flight run of the previous owner) → no-op.
    refreshRoutineOwnerUser(db, 'owned', { hubUserId: 'u_b', userJson: JSON.stringify(USERS.B) });
    expect(getRoutine(db, 'owned')).toMatchObject({ ownerHubUserId: 'u_a', ownerUserJson: JSON.stringify(fresh) });
  });
});
