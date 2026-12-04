// F14d T-routes — `/api/projects/:id/gitlab/{scaffold/retry,push,branches}` and
// `/publish{,/preflight}` gates: every mutation without actor → 403; single-user
// → 409; not-ready scaffold → 409 PROJECT_SCAFFOLD_PENDING; busy → 409;
// `/gitlab/branches` never touches the network; bodies carry no host path or
// token; ref/slug grammar refused before any service call; `POST /api/projects
// { gitlab }` on a single-user daemon → 409 before a row is written.

import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import express from 'express';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { getProject, openDatabase } from '../../src/db.js';
import { registerProjectGitLabPublishRoutes, type ProjectGitLabPublishRouteDeps } from '../../src/routes/project/gitlab-publish.js';
import { startServer } from '../../src/server.js';

const HOST = '/data/users/user-u/clones/p1';
const TOKEN = 'glpat-SECRET-token-value';
const gitlabReady = { provider: 'gitlab' as const, projectId: 7, pathWithNamespace: 'g/p', webUrl: 'https://gitlab.example.test/g/p', defaultBranch: 'main', scaffold: { state: 'ready', step: 'probe_pages', code: null, attempt: 1, updatedAt: 1 }, scaffoldedBy: 'user-u' };
const gitlabPending = { ...gitlabReady, projectId: 0, pathWithNamespace: '', scaffold: { state: 'pending', step: 'bootstrap', code: null, attempt: 1, updatedAt: 1 } };
const gitlabFailed = { ...gitlabReady, scaffold: { state: 'failed', step: 'protect', code: 'GITLAB_UNAVAILABLE', attempt: 1, updatedAt: 1 } };

function actor(id: string, gitlabId = 42): RunActor {
  return sealRunActor({ hubUserId: id, hubUrl: 'https://hub.example.test', username: id, origin: 'principal', runtimeKey: 'odr_x', gitlab: { id: gitlabId, username: id } });
}

interface Harness {
  url: string;
  close(): Promise<void>;
  calls: string[];
  state: { actor: RunActor | null; busy: boolean; scopeOk: boolean; running: boolean; admin: boolean; canVersion: boolean };
}

async function harness(opts: { multiUser: boolean }): Promise<Harness> {
  const app = express();
  app.use(express.json());
  const calls: string[] = [];
  const state: Harness['state'] = { actor: actor('user-u'), busy: false, scopeOk: true, running: false, admin: false, canVersion: true };
  const projects: Record<string, { id: string; metadata: Record<string, unknown> }> = {
    p1: { id: 'p1', metadata: { kind: 'prototype', gitlab: gitlabReady } },
    pp: { id: 'pp', metadata: { kind: 'prototype', gitlab: gitlabPending } },
    pf: { id: 'pf', metadata: { kind: 'prototype', gitlab: gitlabFailed } },
    m1: { id: 'm1', metadata: { kind: 'prototype' } },
    'ds-acme': { id: 'ds-acme', metadata: { kind: 'design-system', gitlab: { ...gitlabReady, kind: 'design-system' } } },
  };
  const deps: ProjectGitLabPublishRouteDeps = {
    multiUser: opts.multiUser,
    getProject: (id) => projects[id] ?? null,
    sendApiError: (res, status, code, message, extra) => { res.status(status).json({ error: { code, message, ...(extra ?? {}) } }); },
    authorizeProjectRequest: async () => true,
    enforceWriteFiles: async () => true,
    runActorForRequest: () => state.actor,
    controlKeyForRequest: () => 'odc_test',
    requireGitLabScope: opts.multiUser
      ? (async (_req, res) => {
          if (state.scopeOk) return { url: 'https://gitlab.example.test', pagesUrl: null, id: 42, username: 'user-u', scope: ['api'], scopeSufficient: true };
          res.status(428).json({ error: { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'wider access needed', details: { reconsentPath: '/api/auth/gitlab/reconsent' } } });
          return null;
        })
      : null,
    isCloneBusy: () => state.busy,
    git: { async run() { calls.push('git'); return { stdout: Buffer.from('a'.repeat(40)), stderr: Buffer.alloc(0), exitCode: 0 }; }, calls: [], config: {} } as never,
    scaffold: {
      isRunning: () => state.running,
      retry: async (a: RunActor, id: string) => { calls.push(`retry:${a.hubUserId}:${id}`); },
      start: async () => {}, settle: async () => {}, reconcileOnBoot: () => [],
    } as never,
    ownLine: {
      ensure: async (a: RunActor, project: { id: string }, slug?: string) => { calls.push(`ensure:${a.hubUserId}:${project.id}:${slug ?? 'main'}`); return { ref: { ref: `refs/heads/od/42-user-u/${slug ?? 'main'}`, slug: slug ?? 'main', gitlabId: 42, username: 'user-u' }, created: true, repo: { root: HOST, gitDir: `${HOST}.git`, layout: 'external', ref: `refs/heads/od/42-user-u/${slug ?? 'main'}` } }; },
      push: async (a: RunActor, project: { id: string }, o: { ref?: string }) => { calls.push(`push:${a.hubUserId}:${project.id}:${o.ref ?? 'current'}`); return { kind: 'pushed', lines: [] }; },
      listLines: async (a: RunActor | null) => { calls.push(`list:${a?.hubUserId ?? 'none'}`); return { team: { head: 'b'.repeat(40), updatedAt: 1 }, mine: [{ slug: 'main', ref: 'refs/heads/od/42-user-u/main', head: 'a'.repeat(40), ahead: 1, behind: 0, review: null, isCurrent: true }], teammates: [] }; },
      ownRepo: async () => ({ root: HOST, gitDir: `${HOST}.git`, layout: 'external' }),
    } as never,
    publish: {
      preflight: async (a: RunActor) => { calls.push(`preflight:${a.hubUserId}`); return { ownHead: 'a'.repeat(40), teamHead: 'b'.repeat(40), mergeBase: 'b'.repeat(40), aheadOfTeam: 1, behindTeam: 0, changes: [], clashes: [], policy: { mergePolicy: 'direct_merge', requiredApprovals: 0 }, review: null, pagesUrl: null }; },
      publish: async (a: RunActor, _p: unknown, _c: unknown, input: { expectedOwnHead: string }) => { calls.push(`publish:${a.hubUserId}:${input.expectedOwnHead.slice(0, 4)}`); return { kind: 'merged', iid: 1, mergeCommit: 'c'.repeat(40), webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/1', pagesUrl: null }; },
    } as never,
    canRetryScaffold: async () => state.admin,
    publishDesignSystemVersion: async (a, project, _ctx, input) => {
      calls.push(`ds-version:${a.hubUserId}:${project.id}:${input.version}:${input.notes ?? ''}:${input.title ?? ''}:${input.expectedOwnHead.slice(0, 4)}`);
      return { kind: 'in_review', iid: 3, webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/3', approvals: { required: 1, current: 0 }, pagesUrl: null, version: input.version };
    },
    canPublishDesignSystemVersion: async () => state.canVersion,
    log: () => {},
  };
  registerProjectGitLabPublishRoutes(app, deps);
  const server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
    calls,
    state,
  };
}

const post = (url: string, body?: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const MUTATIONS = (base: string) => [
  ['scaffold/retry', () => post(`${base}/api/projects/pf/gitlab/scaffold/retry`)],
  ['push', () => post(`${base}/api/projects/p1/gitlab/push`)],
  ['branches', () => post(`${base}/api/projects/p1/gitlab/branches`, { slug: 'x' })],
  ['preflight', () => post(`${base}/api/projects/p1/publish/preflight`)],
  ['publish', () => post(`${base}/api/projects/p1/publish`, { expectedOwnHead: 'a'.repeat(40) })],
] as const;

describe('GitLab publish routes (T-routes)', () => {
  it('single-user → 409 on every route; unknown → 404; non-GitLab → 404', async () => {
    const h = await harness({ multiUser: false });
    try {
      for (const [name, call] of MUTATIONS(h.url)) {
        const r = await call();
        expect(r.status, name).toBe(409);
        expect(((await r.json()) as any).error.code).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
      }
      expect((await fetch(`${h.url}/api/projects/p1/gitlab/branches`)).status).toBe(409);
      expect((await fetch(`${h.url}/api/projects/nope/gitlab/branches`)).status).toBe(404);
      expect(h.calls).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('multi-user: no actor → 403 on every mutation; 428 from the scope gate; busy → 409; pending scaffold → 409 PROJECT_SCAFFOLD_PENDING; nothing reaches a service', async () => {
    const h = await harness({ multiUser: true });
    try {
      expect((await fetch(`${h.url}/api/projects/m1/gitlab/branches`)).status).toBe(404);
      h.state.actor = null;
      for (const [name, call] of MUTATIONS(h.url)) {
        const r = await call();
        expect(r.status, name).toBe(403);
        expect(((await r.json()) as any).error.code).toBe('GITLAB_ACTOR_REQUIRED');
      }
      h.state.actor = actor('user-u');
      h.state.scopeOk = false;
      for (const [name, call] of MUTATIONS(h.url)) expect((await call()).status, name).toBe(428);
      h.state.scopeOk = true;
      h.state.busy = true;
      for (const [name, call] of MUTATIONS(h.url)) {
        const r = await call();
        expect(r.status, name).toBe(409);
        expect(((await r.json()) as any).error.code).toBe('WORK_LINE_BUSY');
      }
      h.state.busy = false;
      for (const path of ['gitlab/push', 'publish/preflight', 'publish']) {
        const r = await post(`${h.url}/api/projects/pp/${path}`, { expectedOwnHead: 'a'.repeat(40) });
        expect(r.status, path).toBe(409);
        expect(((await r.json()) as any).error.code).toBe('PROJECT_SCAFFOLD_PENDING');
      }
      expect(h.calls).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('publish with designSystemVersion: a design-system project sends ONE review carrying the version; other projects / bad versions / no change rights are refused before any call', async () => {
    const h = await harness({ multiUser: true });
    try {
      const head = 'a'.repeat(40);
      const ok = await post(`${h.url}/api/projects/ds-acme/publish`, { expectedOwnHead: head, title: 'Warmer', designSystemVersion: { version: '1.1.0', notes: 'n' } });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ kind: 'in_review', iid: 3, version: '1.1.0' });
      expect(h.calls).toEqual(['ds-version:user-u:ds-acme:1.1.0:n:Warmer:aaaa']);
      h.calls.length = 0;
      const notDs = await post(`${h.url}/api/projects/p1/publish`, { expectedOwnHead: head, designSystemVersion: { version: '1.1.0' } });
      expect(notDs.status).toBe(400);
      for (const bad of [{ version: 'v1.1.0' }, { version: '1.1' }, { version: '1.1.0', extra: true }, 'x']) {
        const r = await post(`${h.url}/api/projects/ds-acme/publish`, { expectedOwnHead: head, designSystemVersion: bad });
        expect(r.status, JSON.stringify(bad)).toBe(400);
      }
      h.state.canVersion = false;
      const denied = await post(`${h.url}/api/projects/ds-acme/publish`, { expectedOwnHead: head, designSystemVersion: { version: '1.1.0' } });
      expect(denied.status).toBe(403);
      expect(h.calls).toEqual([]);
      // Without the option the design-system project publishes content as before.
      const plain = await post(`${h.url}/api/projects/ds-acme/publish`, { expectedOwnHead: head });
      expect(plain.status).toBe(200);
      expect(h.calls).toEqual(['publish:user-u:aaaa']);
    } finally {
      await h.close();
    }
  });

  it('retry: pending/running → SCAFFOLD_IN_PROGRESS; ready → 409; failed by another user → 403 unless admin; creator → 202', async () => {
    const h = await harness({ multiUser: true });
    try {
      // A `pending` row with a running machine → 409; a `pending` row with NO machine is an orphan the service flips and resumes (202).
      h.state.running = true;
      expect(((await (await post(`${h.url}/api/projects/pp/gitlab/scaffold/retry`)).json()) as any).error.code).toBe('SCAFFOLD_IN_PROGRESS');
      h.state.running = false;
      expect((await post(`${h.url}/api/projects/pp/gitlab/scaffold/retry`)).status).toBe(202);
      expect(h.calls.at(-1)).toBe('retry:user-u:pp');
      expect(((await (await post(`${h.url}/api/projects/p1/gitlab/scaffold/retry`)).json()) as any).error.code).toBe('SCAFFOLD_IN_PROGRESS');
      h.state.running = true;
      expect(((await (await post(`${h.url}/api/projects/pf/gitlab/scaffold/retry`)).json()) as any).error.code).toBe('SCAFFOLD_IN_PROGRESS');
      h.state.running = false;
      h.state.actor = actor('user-v', 43);
      const denied = await post(`${h.url}/api/projects/pf/gitlab/scaffold/retry`);
      expect(denied.status).toBe(403);
      h.state.admin = true;
      expect((await post(`${h.url}/api/projects/pf/gitlab/scaffold/retry`)).status).toBe(202);
      h.state.admin = false;
      h.state.actor = actor('user-u');
      const ok = await post(`${h.url}/api/projects/pf/gitlab/scaffold/retry`);
      expect(ok.status).toBe(202);
      expect(((await ok.json()) as any).scaffold).toBeDefined();
      expect(h.calls).toEqual(['retry:user-u:pp', 'retry:user-v:pf', 'retry:user-u:pf']);
    } finally {
      await h.close();
    }
  });

  it('push/branches/publish: ref & slug grammar refused before any call; other user\'s ref → 403; ok bodies carry no host path/token; GET branches never fetches', async () => {
    const h = await harness({ multiUser: true });
    try {
      for (const ref of ['refs/heads/main', 'main', 'refs/tags/v1', '+refs/heads/od/42-user-u/main']) {
        const r = await post(`${h.url}/api/projects/p1/gitlab/push`, { ref });
        expect(r.status, ref).toBe(400);
        expect(((await r.json()) as any).error.code).toBe('GITLAB_REF_INVALID');
      }
      const foreign = await post(`${h.url}/api/projects/p1/gitlab/push`, { ref: 'od/43-user-v/main' });
      expect(foreign.status).toBe(403);
      expect(((await foreign.json()) as any).error.code).toBe('GITLAB_BRANCH_NOT_OWNED');
      for (const slug of ['Bad', 'a b', '-x', 'x'.repeat(64)]) {
        const r = await post(`${h.url}/api/projects/p1/gitlab/branches`, { slug });
        expect(r.status, slug).toBe(400);
      }
      expect((await post(`${h.url}/api/projects/p1/publish`, {})).status).toBe(400);
      expect((await post(`${h.url}/api/projects/p1/publish`, { expectedOwnHead: 'zzz' })).status).toBe(400);
      expect(h.calls).toEqual([]);
      // Happy paths.
      const pushed = await post(`${h.url}/api/projects/p1/gitlab/push`, { ref: 'od/42-user-u/main' });
      expect(pushed.status).toBe(200);
      const pushedText = await pushed.text();
      expect(JSON.parse(pushedText)).toMatchObject({ pushed: true, versionId: 'a'.repeat(40) });
      expect(pushedText).not.toContain(HOST);
      const line = await post(`${h.url}/api/projects/p1/gitlab/branches`, { slug: 'hero-v2' });
      expect([200, 201]).toContain(line.status);
      expect(h.calls).toContain('push:user-u:p1:refs/heads/od/42-user-u/hero-v2');
      const before = h.calls.length;
      const listed = await fetch(`${h.url}/api/projects/p1/gitlab/branches`);
      expect(listed.status).toBe(200);
      const listedText = await listed.text();
      expect(JSON.parse(listedText).mine[0].slug).toBe('main');
      expect(h.calls.slice(before)).toEqual(['list:user-u']);
      expect(listedText).not.toContain(HOST);
      const pre = await post(`${h.url}/api/projects/p1/publish/preflight`);
      expect(pre.status).toBe(200);
      expect(((await pre.json()) as any).policy.mergePolicy).toBe('direct_merge');
      const pub = await post(`${h.url}/api/projects/p1/publish`, { expectedOwnHead: 'a'.repeat(40), title: 'T' });
      expect(pub.status).toBe(200);
      const pubText = await pub.text();
      expect(JSON.parse(pubText).kind).toBe('merged');
      expect(pubText).not.toContain(TOKEN);
      expect(pubText).not.toContain(HOST);
    } finally {
      await h.close();
    }
  });
});

describe('POST /api/projects gitlab mode on a single-user daemon', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('→ 409 GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE before any row exists; a plain create is byte-identical (200, no gitlab metadata)', async () => {
    const id = `gl-create-${randomUUID()}`;
    const refused = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: 'x', gitlab: { namespace: 'personal' } }) });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).error.code).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
    const db = openDatabase(process.cwd(), { dataDir: process.env.OD_DATA_DIR! });
    expect(getProject(db, id)).toBeNull();
    const plain = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: 'x', metadata: { kind: 'prototype' } }) });
    expect(plain.status).toBe(200);
    const body = (await plain.json()) as any;
    expect(body.project.metadata.gitlab).toBeUndefined();
    expect(body.project.metadata.history).toBeUndefined();
    await fetch(`${baseUrl}/api/projects/${id}`, { method: 'DELETE' }).catch(() => {});
  });
});
