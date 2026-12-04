// F14g routes — `/api/projects/:id/resolve*` gates: single-user → 409; no
// GitLab identity → 403; 428 from the scope gate; busy clone → 409 WORK_LINE_BUSY on combine/accept only;
// pending scaffold → 409; sha-shaped bodies validated before the service;
// service codes (RESOLVE_*) pass through with details; DELETE → 204; bodies
// never carry a host path.

import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import express from 'express';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { registerProjectResolveRoutes, type ProjectResolveRouteDeps } from '../../src/routes/project/resolve.js';
import { ResolveError } from '../../src/services/gitlab/resolve.js';

const gitlabReady = { provider: 'gitlab' as const, projectId: 7, pathWithNamespace: 'g/p', webUrl: 'https://gitlab.example.test/g/p', defaultBranch: 'main', scaffold: { state: 'ready', step: 'probe_pages', code: null, attempt: 1, updatedAt: 1 }, scaffoldedBy: 'user-u' };
const gitlabPending = { ...gitlabReady, projectId: 0, scaffold: { state: 'pending', step: 'bootstrap', code: null, attempt: 1, updatedAt: 1 } };
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

function actor(id: string, gitlab = true): RunActor {
  return sealRunActor({ hubUserId: id, hubUrl: 'https://hub.example.test', username: id, origin: 'principal', runtimeKey: 'odr_x', ...(gitlab ? { gitlab: { id: 42, username: id } } : {}) });
}

const session = { id: '00000000-0000-4000-8000-000000000000', projectId: 'p1', ownHead: A, teamHead: B, mergeBase: B, clashes: [{ path: 'index.html', kind: 'both-changed', fileKind: 'page', mine: { blob: A, mode: '100644', size: 1 }, theirs: { blob: B, mode: '100644', size: 1 }, binary: false, large: false, prompts: { mine: null, theirs: null } }], autoKept: [], picks: { 'index.html': { choice: 'mine' } }, staging: A, pending: 0, state: 'ready', extraWrites: [], createdAt: 1, updatedAt: 1, expiresAt: 2 };

interface H { url: string; close(): Promise<void>; calls: string[]; state: { actor: RunActor | null; busy: boolean; scopeOk: boolean; fail: ResolveError | null } }

async function harness(multiUser: boolean): Promise<H> {
  const app = express();
  app.use(express.json());
  const calls: string[] = [];
  const state: H['state'] = { actor: actor('user-u'), busy: false, scopeOk: true, fail: null };
  const projects: Record<string, { id: string; metadata: Record<string, unknown> }> = {
    p1: { id: 'p1', metadata: { kind: 'prototype', gitlab: gitlabReady } },
    pp: { id: 'pp', metadata: { kind: 'prototype', gitlab: gitlabPending } },
    m1: { id: 'm1', metadata: { kind: 'prototype' } },
  };
  const maybeFail = () => { if (state.fail) throw state.fail; };
  const deps: ProjectResolveRouteDeps = {
    multiUser,
    getProject: (id) => projects[id] ?? null,
    sendApiError: (res, status, code, message, extra) => { res.status(status).json({ error: { code, message, ...(extra ?? {}) } }); },
    authorizeProjectRequest: async () => true,
    enforceWriteFiles: async () => true,
    runActorForRequest: () => state.actor,
    controlKeyForRequest: () => 'odc_test',
    requireGitLabScope: multiUser ? (async (_req, res) => { if (state.scopeOk) return { url: 'x', pagesUrl: null, id: 42, username: 'user-u', scope: ['api'], scopeSufficient: true }; res.status(428).json({ error: { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'x' } }); return null; }) : null,
    isCloneBusy: () => state.busy,
    resolve: {
      open: async (a: RunActor) => { calls.push(`open:${a.hubUserId}`); maybeFail(); return session as never; },
      get: async (a: RunActor) => { calls.push(`get:${a.hubUserId}`); maybeFail(); return session as never; },
      pick: async (a: RunActor, _p: unknown, input: { path: string; choice: string }) => { calls.push(`pick:${a.hubUserId}:${input.path}:${input.choice}`); maybeFail(); return session as never; },
      combine: async (a: RunActor, _p: unknown, input: { path: string; note?: string }) => { calls.push(`combine:${a.hubUserId}:${input.path}:${input.note ?? ''}`); maybeFail(); return { runId: 'run-1', conversationId: 'c-1', session } as never; },
      accept: async (a: RunActor, _p: unknown, _c: unknown, input: { expectedOwnHead: string; expectedTeamHead: string }) => { calls.push(`accept:${a.hubUserId}:${input.expectedOwnHead.slice(0, 2)}${input.expectedTeamHead.slice(0, 2)}`); maybeFail(); return { version: { versionId: A }, pushed: true, materialized: ['index.html'] } as never; },
      discard: async (a: RunActor) => { calls.push(`discard:${a.hubUserId}`); maybeFail(); },
    } as never,
    log: () => {},
  };
  registerProjectResolveRoutes(app, deps);
  const server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }), calls, state };
}

const json = (method: string, url: string, body?: unknown) => fetch(url, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const MUTATIONS = (base: string, id = 'p1') => [
  ['open', () => json('POST', `${base}/api/projects/${id}/resolve`, {})],
  ['pick', () => json('PUT', `${base}/api/projects/${id}/resolve/picks`, { path: 'index.html', choice: 'theirs' })],
  ['combine', () => json('POST', `${base}/api/projects/${id}/resolve/combine`, { path: 'index.html' })],
  ['accept', () => json('POST', `${base}/api/projects/${id}/resolve/accept`, { expectedOwnHead: A, expectedTeamHead: B })],
  ['discard', () => json('DELETE', `${base}/api/projects/${id}/resolve`)],
] as const;

describe('resolve routes (F14g §7)', () => {
  let single: H;
  let multi: H;
  beforeAll(async () => { single = await harness(false); multi = await harness(true); });
  afterAll(async () => { await single.close(); await multi.close(); });

  it('single-user → 409 GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE everywhere; nothing reaches the service', async () => {
    for (const [name, call] of MUTATIONS(single.url)) {
      const r = await call();
      expect(r.status, name).toBe(409);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
    }
    expect((await fetch(`${single.url}/api/projects/p1/resolve`)).status).toBe(409);
    expect(single.calls).toEqual([]);
  });

  it('multi-user gates: non-GitLab 404; no actor / no GitLab identity 403; scope 428; busy 409; pending 409; service untouched', async () => {
    const h = multi;
    expect((await json('POST', `${h.url}/api/projects/m1/resolve`, {})).status).toBe(404);
    expect((await json('POST', `${h.url}/api/projects/nope/resolve`, {})).status).toBe(404);
    for (const a of [null, actor('user-u', false)]) {
      h.state.actor = a;
      for (const [name, call] of MUTATIONS(h.url)) {
        const r = await call();
        expect(r.status, name).toBe(403);
        expect(((await r.json()) as { error: { code: string } }).error.code).toBe('GITLAB_ACTOR_REQUIRED');
      }
      expect((await fetch(`${h.url}/api/projects/p1/resolve`)).status).toBe(403);
    }
    h.state.actor = actor('user-u');
    h.state.scopeOk = false;
    for (const [name, call] of MUTATIONS(h.url)) expect((await call()).status, name).toBe(428);
    h.state.scopeOk = true;
    // Item 9: only combine and accept refuse on a busy clone; open/pick/discard take the repo lock in the service.
    h.state.busy = true;
    for (const [name, call] of MUTATIONS(h.url)) {
      const r = await call();
      if (/combine|accept/u.test(name)) {
        expect(r.status, name).toBe(409);
        expect(((await r.json()) as { error: { code: string } }).error.code).toBe('WORK_LINE_BUSY');
      } else {
        expect(r.status, name).not.toBe(409);
      }
    }
    expect(h.calls.map((c) => c.split(':')[0]).sort()).toEqual(['discard', 'open', 'pick']);
    h.calls.length = 0;
    h.state.busy = false;
    for (const [name, call] of MUTATIONS(h.url, 'pp')) {
      const r = await call();
      expect(r.status, name).toBe(409);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('PROJECT_SCAFFOLD_PENDING');
    }
    expect(h.calls).toEqual([]);
  });

  it('body validation before the service; happy paths reach it with the actor; DELETE → 204', async () => {
    const h = multi;
    expect((await json('PUT', `${h.url}/api/projects/p1/resolve/picks`, { path: '', choice: 'mine' })).status).toBe(400);
    expect((await json('PUT', `${h.url}/api/projects/p1/resolve/picks`, { path: 'index.html', choice: 'combined' })).status).toBe(400);
    expect((await json('POST', `${h.url}/api/projects/p1/resolve/combine`, { path: 'index.html', note: 'x'.repeat(5000) })).status).toBe(400);
    expect((await json('POST', `${h.url}/api/projects/p1/resolve/accept`, { expectedOwnHead: 'nope', expectedTeamHead: B })).status).toBe(400);
    expect((await json('POST', `${h.url}/api/projects/p1/resolve/accept`, { expectedOwnHead: A })).status).toBe(400);
    expect(h.calls).toEqual([]);
    const opened = await json('POST', `${h.url}/api/projects/p1/resolve`, {});
    expect(opened.status).toBe(200);
    expect(await opened.json()).toEqual(session);
    expect((await fetch(`${h.url}/api/projects/p1/resolve`)).status).toBe(200);
    expect((await json('PUT', `${h.url}/api/projects/p1/resolve/picks`, { path: 'index.html', choice: 'theirs' })).status).toBe(200);
    const combined = await json('POST', `${h.url}/api/projects/p1/resolve/combine`, { path: 'index.html', note: 'keep red' });
    expect(combined.status).toBe(202);
    expect(await combined.json()).toMatchObject({ runId: 'run-1', conversationId: 'c-1' });
    const accepted = await json('POST', `${h.url}/api/projects/p1/resolve/accept`, { expectedOwnHead: A, expectedTeamHead: B });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ pushed: true, materialized: ['index.html'] });
    expect((await json('DELETE', `${h.url}/api/projects/p1/resolve`)).status).toBe(204);
    expect(h.calls).toEqual(['open:user-u', 'get:user-u', 'pick:user-u:index.html:theirs', 'combine:user-u:index.html:keep red', 'accept:user-u:aabb', 'discard:user-u']);
    const text = JSON.stringify([session]);
    expect(text).not.toMatch(/\/users\/|\/clones\/|glpat-/u);
  });

  it('service codes pass through with details', async () => {
    const h = multi;
    const cases: Array<[ConstructorParameters<typeof ResolveError>[0], number, Record<string, unknown> | undefined]> = [
      ['RESOLVE_NO_SESSION', 404, undefined],
      ['RESOLVE_NO_CLASHES', 409, undefined],
      ['RESOLVE_INCOMPLETE', 409, { unresolved: ['index.html'] }],
      ['RESOLVE_PICK_UNSUPPORTED', 409, { path: 'a.png' }],
      ['RESOLVE_RUN_ACTIVE', 409, undefined],
      ['RESOLVE_TEAM_MOVED', 409, { sessionId: 's' }],
      ['RESOLVE_UNSAVED_EDITS', 409, { paths: ['index.html'] }],
      ['RESOLVE_ALREADY_ACCEPTED', 409, undefined],
      ['HISTORY_REF_MOVED', 409, undefined],
      ['GITLAB_CONFLICTS_GIT_TOO_OLD', 501, undefined],
    ];
    for (const [code, status, details] of cases) {
      h.state.fail = new ResolveError(code, status, 'msg', details);
      const r = await json('POST', `${h.url}/api/projects/p1/resolve/accept`, { expectedOwnHead: A, expectedTeamHead: B });
      expect(r.status, code).toBe(status);
      const body = (await r.json()) as { error: { code: string; details?: unknown } };
      expect(body.error.code).toBe(code);
      if (details) expect(body.error.details).toEqual(details);
    }
    h.state.fail = null;
  });
});
