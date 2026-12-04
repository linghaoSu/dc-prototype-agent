// F14i T-conn-g — `POST /api/projects/:id/gitlab/connect` refusals. Every one
// is typed and happens before any row is written (M9): the refusal table, the
// two ownership rules (M8), the single-user and actor/scope gates, and the
// Maintainer check (which is the machine's `verify_access`, so a Developer
// never reaches `POST /projects`).

import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import express from 'express';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { preflightConnect, type ConnectSource } from '../../src/services/gitlab/connect.js';
import { registerProjectGitLabConnectRoutes, type ConnectPreflightOutcome, type ProjectGitLabConnectRouteDeps } from '../../src/routes/project/gitlab-connect.js';

const HEAD = 'a'.repeat(40);

function actor(id = 'user-u', gitlabId: number | null = 42): RunActor {
  return sealRunActor({ hubUserId: id, hubUrl: 'https://hub.example.test', username: id, origin: 'principal', runtimeKey: 'odr_x', ...(gitlabId === null ? {} : { gitlab: { id: gitlabId, username: id } }) });
}

const gitlabReady = { provider: 'gitlab' as const, projectId: 7, pathWithNamespace: 'g/p', webUrl: 'https://gl.test/g/p', defaultBranch: 'main', scaffoldedBy: 'user-u' };

interface Harness {
  url: string;
  close(): Promise<void>;
  calls: string[];
  state: {
    actor: RunActor | null;
    scopeOk: boolean;
    relocationActive: boolean;
    workspaceId: string | null;
    preflight: (project: { id: string }) => Promise<ConnectPreflightOutcome>;
  };
}

async function harness(opts: {
  multiUser?: boolean;
  startFails?: { code: string; status: number };
  resetOutcome?: 'reset' | 'unsafe' | 'not-failed';
} = {}): Promise<Harness> {
  const app = express();
  app.use(express.json());
  const calls: string[] = [];
  const projects: Record<string, { id: string; metadata: Record<string, unknown> }> = {
    m1: { id: 'm1', metadata: { kind: 'prototype', name: 'Checkout redesign', history: { mode: 'managed' } } },
    gl: { id: 'gl', metadata: { kind: 'prototype', name: 'Team one', gitlab: gitlabReady } },
    imp: { id: 'imp', metadata: { kind: 'prototype', name: 'Imported', baseDir: '/somewhere/else' } },
  };
  const state: Harness['state'] = {
    actor: actor(),
    scopeOk: true,
    relocationActive: false,
    workspaceId: 'ws-1',
    preflight: async () => ({ source: { kind: 'existing', priorHead: HEAD, cas: null }, kind: 'managed', binding: { workspaceId: 'source-space', workspaceMemberId: 'm-u', createdByWorkspaceMemberId: 'm-u' } }),
  };
  const deps: ProjectGitLabConnectRouteDeps = {
    multiUser: opts.multiUser !== false,
    getProject: (id) => projects[id] ?? null,
    sendApiError: (res, status, code, message, extra) => { res.status(status).json({ error: { code, message, ...(extra ?? {}) } }); },
    authorizeProjectRequest: async () => true,
    enforceWriteFiles: async () => true,
    runActorForRequest: () => state.actor,
    requireGitLabScope: opts.multiUser !== false
      ? (async (_req, res) => {
          if (state.scopeOk) return { url: 'https://gl.test', pagesUrl: null, id: 42, username: 'user-u', scope: ['api'], scopeSufficient: true };
          res.status(428).json({ error: { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'wider access needed' } });
          return null;
        })
      : null,
    preflight: async (_req, project) => { calls.push(`preflight:${project.id}`); return state.preflight(project); },
    destinationWorkspace: async (_req, namespace, minAccessLevel) => {
      if (namespace !== 'personal') { calls.push(`ws:${namespace.groupId}:${minAccessLevel}`); if (!state.workspaceId) throw Object.assign(new Error('workspace unavailable'), { code: 'GITLAB_UNAVAILABLE', status: 503 }); }
      return { workspaceId: namespace === 'personal' ? 'personal-u' : state.workspaceId!, workspaceMemberId: 'm-u', workspaceType: namespace === 'personal' ? 'personal' : 'team' };
    },
    beginConnect: (id) => { calls.push(`begin:${id}`); },
    abortConnect: (id) => { calls.push(`abort:${id}`); },
    ...(opts.resetOutcome ? { resetFailedConnect: (id: string) => { calls.push(`reset:${id}`); return opts.resetOutcome!; } } : {}),
    start: async (a, id, input) => {
      calls.push(`start:${a.hubUserId}:${id}:${input.slug}:${input.source.priorHead.slice(0, 4)}`);
      if (opts.startFails) throw Object.assign(new Error(opts.startFails.code), opts.startFails);
    },
    scaffoldStatus: () => ({ state: 'pending', step: 'verify_access', code: null, attempt: 1, updatedAt: 1 }),
    projectBody: (id) => ({ id, name: 'x' }) as never,
    isRelocationActive: () => state.relocationActive,
    slugify: (n) => n.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/(^-|-$)/gu, ''),
    log: () => {},
  };
  registerProjectGitLabConnectRoutes(app, deps);
  const server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
    calls,
    state,
  };
}

const connect = (base: string, id: string, body: unknown = { namespace: { groupId: 100 } }) =>
  fetch(`${base}/api/projects/${id}/gitlab/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const resetConnect = (base: string, id: string) =>
  fetch(`${base}/api/projects/${id}/gitlab/connect/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

describe('connect refusals (F14i T-conn-g)', () => {
  let h: Harness | null = null;
  afterEach(async () => { if (h) await h.close(); h = null; });

  it('single-user → 409 before anything; unknown project → 404; bad namespace/slug → 400', async () => {
    h = await harness({ multiUser: false });
    const local = await connect(h.url, 'm1');
    expect(local.status).toBe(409);
    expect((await local.json() as any).error.code).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
    expect((await connect(h.url, 'nope')).status).toBe(404);
    expect(h.calls).toEqual([]);
    await h.close();
    h = await harness();
    expect((await connect(h.url, 'm1', {})).status).toBe(400);
    expect((await connect(h.url, 'm1', { namespace: { groupId: 0 } })).status).toBe(400);
    expect((await connect(h.url, 'm1', { namespace: 'personal', slug: 'NOT OK' })).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it('no actor → 403 GITLAB_ACTOR_REQUIRED; no GitLab identity → 403; scope gate → 428; nothing reaches preflight or start', async () => {
    h = await harness();
    h.state.actor = null;
    let r = await connect(h.url, 'm1');
    expect(r.status).toBe(403);
    expect((await r.json() as any).error.code).toBe('GITLAB_ACTOR_REQUIRED');
    h.state.actor = actor('user-u', null);
    expect((await connect(h.url, 'm1')).status).toBe(403);
    h.state.actor = actor();
    h.state.scopeOk = false;
    r = await connect(h.url, 'm1');
    expect(r.status).toBe(428);
    expect((await r.json() as any).error.code).toBe('GITLAB_SCOPE_UPGRADE_REQUIRED');
    expect(h.calls).toEqual([]);
  });

  it('a durable relocation intent blocks connect and reset before either can mutate authority', async () => {
    h = await harness({ resetOutcome: 'reset' });
    h.state.relocationActive = true;
    for (const response of [await connect(h.url, 'm1'), await resetConnect(h.url, 'm1')]) {
      expect(response.status).toBe(409);
      expect((await response.json() as any).error.code).toBe('GITLAB_TRANSFER_IN_PROGRESS');
    }
    expect(h.calls).toEqual([]);
  });

  it('preflight refusals surface with their code and status, and never start the machine', async () => {
    h = await harness();
    const cases: Array<[string, number, string, Record<string, unknown> | undefined]> = [
      ['GITLAB_CONNECT_ALREADY_GITLAB', 409, 'gl', undefined],
      ['GITLAB_CONNECT_IMPORTED_FOLDER', 409, 'imp', undefined],
      ['GITLAB_CONNECT_NOT_OWNER_COPY', 409, 'm1', undefined],
      ['GITLAB_CONNECT_HISTORY_INVALID', 409, 'm1', { reason: 'read-only' }],
      ['GITLAB_CONNECT_FORBIDDEN', 403, 'm1', undefined],
      ['SCAFFOLD_IN_PROGRESS', 409, 'm1', undefined],
    ];
    for (const [code, status, id, details] of cases) {
      h.state.preflight = async () => { throw Object.assign(new Error(code), { code, status, ...(details ? { details } : {}) }); };
      const r = await connect(h.url, id);
      expect(r.status, code).toBe(status);
      const body = await r.json() as any;
      expect(body.error.code).toBe(code);
      if (details) expect(body.error.details).toEqual(details);
    }
    expect(h.calls.filter((c) => c.startsWith('start:'))).toEqual([]);
    expect(h.calls.filter((c) => c.startsWith('begin:'))).toEqual([]);
  });

  it('a group with no hub workspace → 503, before begin/start; personal needs none', async () => {
    h = await harness();
    h.state.workspaceId = null;
    const r = await connect(h.url, 'm1');
    expect(r.status).toBe(503);
    expect((await r.json() as any).error.code).toBe('GITLAB_UNAVAILABLE');
    expect(h.calls).toEqual(['preflight:m1', 'ws:100:30']);
    const ok = await connect(h.url, 'm1', { namespace: 'personal' });
    expect(ok.status).toBe(202);
    expect(h.calls.filter((c) => c.startsWith('ws:'))).toEqual(['ws:100:30']);
  });

  it('happy path → 202 with the pending scaffold and the prior version id; the slug defaults from the name; start comes after begin', async () => {
    h = await harness();
    const r = await connect(h.url, 'm1');
    expect(r.status).toBe(202);
    const body = await r.json() as any;
    expect(body.scaffold).toMatchObject({ state: 'pending', step: 'verify_access' });
    expect(body.source).toEqual({ kind: 'managed', priorVersionId: HEAD });
    // M4: the route answers with the row as it is — no `metadata.gitlab`.
    expect(body.project.metadata?.gitlab).toBeUndefined();
    expect(h.calls).toEqual(['preflight:m1', 'ws:100:30', 'begin:m1', 'start:user-u:m1:checkout-redesign:aaaa']);
  });

  it('a refusal from the machine rolls the pending record back and surfaces the code', async () => {
    h = await harness({ startFails: { code: 'SCAFFOLD_IN_PROGRESS', status: 409 } });
    const r = await connect(h.url, 'm1');
    expect(r.status).toBe(409);
    expect((await r.json() as any).error.code).toBe('SCAFFOLD_IN_PROGRESS');
    expect(h.calls).toEqual(['preflight:m1', 'ws:100:30', 'begin:m1', 'start:user-u:m1:checkout-redesign:aaaa', 'abort:m1']);
  });

  it('resets only a failed plan with no remote repository and keeps unsafe plans bound to same-plan retry', async () => {
    h = await harness({ resetOutcome: 'reset' });
    let response = await resetConnect(h.url, 'm1');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reset: true });
    expect(h.calls).toEqual(['reset:m1']);

    await h.close();
    h = await harness({ resetOutcome: 'unsafe' });
    response = await resetConnect(h.url, 'm1');
    expect(response.status).toBe(409);
    expect((await response.json() as any).error.code).toBe('GITLAB_CONNECT_REBIND_UNSAFE');
    expect(h.calls).toEqual(['reset:m1']);

    await h.close();
    h = await harness({ resetOutcome: 'not-failed' });
    response = await resetConnect(h.url, 'm1');
    expect(response.status).toBe(409);
    expect((await response.json() as any).error.code).toBe('GITLAB_CONNECT_NOT_FAILED');
    expect(h.calls).toEqual(['reset:m1']);
  });

  it('M8: preflight accepts only managed local projects and rejects prelaunch shared data', async () => {
    const base = {
      project: { id: 'p', metadata: { name: 'P', history: { mode: 'managed' } } },
      classify: async () => ({ kind: 'managed' as const, repoRoot: '/r' }),
      ensureHistory: async () => HEAD,
      readHead: async () => HEAD,
      sharedOwnerMemberId: async () => null,
      managedMoveAllowed: () => true,
      isNotOwnerCopy: () => false,
      scaffoldBusy: () => false,
    };
    await expect(preflightConnect(base)).resolves.toEqual({ source: { kind: 'existing', priorHead: HEAD } });
    await expect(preflightConnect({ ...base, sharedOwnerMemberId: async () => 'm-owner' })).rejects.toMatchObject({
      code: 'GITLAB_CONNECT_HISTORY_INVALID',
      status: 409,
      details: { reason: 'prelaunch-shared-project' },
    });
    // V connecting U's personal managed project: the move permission says no.
    await expect(preflightConnect({ ...base, managedMoveAllowed: () => false })).rejects.toMatchObject({ code: 'GITLAB_CONNECT_FORBIDDEN' });
    // An unmaterialized placeholder / revoked mirror is never content authority.
    await expect(preflightConnect({ ...base, isNotOwnerCopy: () => true })).rejects.toMatchObject({ code: 'GITLAB_CONNECT_NOT_OWNER_COPY', status: 409 });
    await expect(preflightConnect({ ...base, project: { id: 'p', metadata: { name: 'P', teamMirrorRevokedAt: 12 } } })).rejects.toMatchObject({ code: 'GITLAB_CONNECT_NOT_OWNER_COPY' });
    // A read-only / outside / invalid F13e repo names its reason.
    for (const reason of ['read-only', 'invalid', 'outside'] as const) {
      await expect(preflightConnect({ ...base, classify: async () => ({ kind: reason }) })).rejects.toMatchObject({ code: 'GITLAB_CONNECT_HISTORY_INVALID', details: { reason } });
    }
    // Imported folders and already-GitLab projects never reach classify.
    await expect(preflightConnect({ ...base, project: { id: 'p', metadata: { baseDir: '/x' } } })).rejects.toMatchObject({ code: 'GITLAB_CONNECT_IMPORTED_FOLDER' });
    await expect(preflightConnect({ ...base, project: { id: 'p', metadata: { gitlab: gitlabReady } } })).rejects.toMatchObject({ code: 'GITLAB_CONNECT_ALREADY_GITLAB' });
  });
});
