// F13c §6 — `/api/daemon/isolation/*` routes: self-or-admin authorization,
// multi-user only, 409 while the target user has a live run.
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createUserPrincipal, type Principal } from '../src/auth/principal.js';
import { registerDaemonIsolationRoutes, type RegisterDaemonIsolationRoutesDeps } from '../src/routes/daemon-isolation.js';
import { IsolationError, type ExecutionIsolation, type IsolationSubjectStatus } from '../src/services/execution-isolation/index.js';

const HUB = 'https://hub.example.test';
type Who = 'A' | 'B' | 'admin' | 'service';

function principalFor(who: Who): Principal {
  if (who === 'service') return { kind: 'service', via: 'api-token' };
  const id = who === 'admin' ? 'u_admin' : who === 'A' ? 'u_a' : 'u_b';
  return createUserPrincipal({
    kind: 'user', hubUserId: id, user: { id, email: `${id}@example.test` }, source: { via: 'bearer' }, hubUrl: HUB,
    controlKey: `odc_${id}`, runtimeKey: null,
  });
}

function subject(hubUserId: string, liveRuns = 0): IsolationSubjectStatus {
  return { subjectId: `od-user-${hubUserId}`, hubUserId, projectId: null, state: 'running', liveRuns, lastActivityAt: 1 };
}

function fakeIsolation(subjects: IsolationSubjectStatus[]) {
  const stop = vi.fn(async (hubUserId: string) => {
    const s = subjects.find((x) => x.hubUserId === hubUserId);
    if (s && s.liveRuns > 0) throw new IsolationError('ISOLATION_SUBJECT_BUSY', 'busy');
    return { removed: s ? [s.subjectId] : [], leaseReleased: false };
  });
  const purge = vi.fn(async (hubUserId: string) => {
    const s = subjects.find((x) => x.hubUserId === hubUserId);
    if (s && s.liveRuns > 0) throw new IsolationError('ISOLATION_SUBJECT_BUSY', 'busy');
    return { removed: s ? [s.subjectId] : [], leaseReleased: true };
  });
  const isolation = { kind: 'kubernetes', subjects: () => subjects, stop, purge } as unknown as ExecutionIsolation;
  return { isolation, stop, purge };
}

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!();
});

async function serve(deps: Partial<RegisterDaemonIsolationRoutesDeps> & { isolation: ExecutionIsolation }) {
  const app = express();
  app.use((req, _res, next) => {
    const who = req.get('x-test-who') as Who | undefined;
    if (who) req.principal = principalFor(who);
    next();
  });
  registerDaemonIsolationRoutes(app, {
    multiUser: true,
    isAdminUser: (id) => id === 'u_admin',
    image: () => ({ ref: 'od-agent:1', digest: 'sha256:abc' }),
    liveRunCountForUser: () => 0,
    ...deps,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  servers.push(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${address.port}`;
  return {
    get: (who?: Who) => fetch(`${base}/api/daemon/isolation/subjects`, { headers: who ? { 'x-test-who': who } : {} }),
    post: (user: string, action: 'stop' | 'purge', who?: Who) =>
      fetch(`${base}/api/daemon/isolation/subjects/${encodeURIComponent(user)}/${action}`, { method: 'POST', headers: who ? { 'x-test-who': who } : {} }),
  };
}

describe('daemon isolation routes (F13c §6)', () => {
  it('local mode → 404 NOT_AVAILABLE_IN_LOCAL_MODE for every route', async () => {
    const { isolation } = fakeIsolation([]);
    const s = await serve({ isolation, multiUser: false });
    for (const resp of [await s.get(), await s.post('u_a', 'stop'), await s.post('u_a', 'purge')]) {
      expect(resp.status).toBe(404);
      expect(((await resp.json()) as any).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    }
  });

  it('GET: a user sees only their own subjects; an admin sees all with admin:true; service → 403', async () => {
    const { isolation } = fakeIsolation([subject('u_a'), subject('u_b', 1)]);
    const s = await serve({ isolation });
    const mine = (await (await s.get('A')).json()) as any;
    expect(mine.kind).toBe('kubernetes');
    expect(mine.admin).toBe(false);
    expect(mine.image).toEqual({ ref: 'od-agent:1', digest: 'sha256:abc' });
    expect(mine.subjects.map((x: any) => x.hubUserId)).toEqual(['u_a']);
    const all = (await (await s.get('admin')).json()) as any;
    expect(all.admin).toBe(true);
    expect(all.subjects.map((x: any) => x.hubUserId).sort()).toEqual(['u_a', 'u_b']);
    const svc = await s.get('service');
    expect(svc.status).toBe(403);
    expect(((await svc.json()) as any).error.code).toBe('USER_PRINCIPAL_REQUIRED');
    const anon = await s.get();
    expect(anon.status).toBe(403);
  });

  it('POST stop/purge: self ok, other user → 403 FORBIDDEN unless admin; live run → 409 ISOLATION_SUBJECT_BUSY', async () => {
    const { isolation, stop, purge } = fakeIsolation([subject('u_a'), subject('u_b', 1)]);
    const s = await serve({ isolation, liveRunCountForUser: (id) => (id === 'u_b' ? 1 : 0) });
    const self = await s.post('u_a', 'stop', 'A');
    expect(self.status).toBe(200);
    expect(await self.json()).toEqual({ ok: true, action: 'stop', hubUserId: 'u_a', removed: ['od-user-u_a'] });
    expect(stop).toHaveBeenCalledWith('u_a');

    const other = await s.post('u_b', 'purge', 'A');
    expect(other.status).toBe(403);
    expect(((await other.json()) as any).error.code).toBe('FORBIDDEN');
    expect(purge).not.toHaveBeenCalled();

    const busy = await s.post('u_b', 'purge', 'admin');
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as any).error.code).toBe('ISOLATION_SUBJECT_BUSY');
    // the route refuses from the run registry before touching the isolation layer
    expect(purge).not.toHaveBeenCalled();

    const ok = await s.post('u_a', 'purge', 'admin');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, action: 'purge', hubUserId: 'u_a', removed: ['od-user-u_a'], leaseReleased: true });
  });

  it('POST: an invalid hub user id is 400 VALIDATION_FAILED; isolation-layer busy maps to 409', async () => {
    const { isolation } = fakeIsolation([subject('u_a', 2)]);
    const s = await serve({ isolation });
    const bad = await s.post('a b', 'stop', 'admin');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.code).toBe('VALIDATION_FAILED');
    const busy = await s.post('u_a', 'stop', 'A');
    expect(busy.status).toBe(409);
  });
});
