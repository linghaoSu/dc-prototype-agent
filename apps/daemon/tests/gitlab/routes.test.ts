// T-routes — F14c §8: `/api/projects/:id/gitlab/{status,fetch}` gates and
// shapes (409 local; 404 non-GitLab; status without actor 200 with
// `clone.state:'absent'`; fetch without actor 403; busy 409; 428 from the
// scope gate; no host path in any body; `gitlab-sync-changed` emitted on a
// real fetch and not on a throttled one), plus the single-user daemon's
// `POST/PATCH /api/projects` refusal of `metadata.gitlab`.

import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import express from 'express';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { getProject, insertProject, openDatabase } from '../../src/db.js';
import { registerProjectGitLabRoutes, type ProjectGitLabRouteDeps } from '../../src/routes/project/gitlab.js';
import { GitLabCloneError } from '../../src/services/gitlab/clone.js';
import { GitLabApiError } from '../../src/services/gitlab/gitlab-api.js';
import { GitCommandError } from '../../src/services/project-history/git.js';
import { startServer } from '../../src/server.js';

const gitlab = { provider: 'gitlab' as const, projectId: 7, pathWithNamespace: 'g/p', webUrl: 'https://gitlab.example.test/g/p', defaultBranch: 'main', visibility: 'internal' as const, namespaceKind: 'group' as const, namespaceId: 100, groupId: 100, workspaceId: 'g100' };
const HOST = '/data/users/user-u/clones/p1';

function actor(id: string): RunActor {
  return sealRunActor({ hubUserId: id, hubUrl: 'https://hub.example.test', username: id, origin: 'principal', runtimeKey: 'odr_x', gitlab: { id: 42, username: id } });
}

interface Harness {
  url: string;
  close(): Promise<void>;
  events: string[];
  calls: string[];
  state: { actor: RunActor | null; busy: boolean; scopeOk: boolean; throttled: boolean; failWith: unknown; scaffoldRunning: boolean; relocationBusy: boolean; relocationAuthorized: boolean; writeAllowed: boolean; visibilityFail: unknown; remoteVisibility: 'private' | 'internal' | 'public' };
}

async function harness(opts: { multiUser: boolean }): Promise<Harness> {
  const app = express();
  app.use(express.json());
  const events: string[] = [];
  const calls: string[] = [];
  const state: Harness['state'] = { actor: actor('user-u'), busy: false, scopeOk: true, throttled: false, failWith: null, scaffoldRunning: false, relocationBusy: false, relocationAuthorized: true, writeAllowed: true, visibilityFail: null, remoteVisibility: 'internal' };
  const projects: Record<string, { id: string; metadata: Record<string, unknown> }> = {
    p1: { id: 'p1', metadata: { kind: 'prototype', gitlab } },
    pp: { id: 'pp', metadata: { kind: 'prototype', gitlab: { ...gitlab, scaffold: { state: 'pending', step: 'bootstrap', code: null, attempt: 1, updatedAt: 1 } } } },
    pf: { id: 'pf', metadata: { kind: 'prototype', gitlab: { ...gitlab, scaffold: { state: 'failed', step: 'protect', code: 'GITLAB_UNAVAILABLE', attempt: 1, updatedAt: 1 } } } },
    ds: { id: 'ds', metadata: { kind: 'design-system', gitlab: { ...gitlab, kind: 'design-system' } } },
    m1: { id: 'm1', metadata: { kind: 'prototype' } },
  };
  const deps: ProjectGitLabRouteDeps = {
    multiUser: opts.multiUser,
    clones: {
      async cloneStatus(a: RunActor | null, project: { id: string }, scopeSufficient: boolean) {
        calls.push(`status:${a?.hubUserId ?? 'none'}`);
        return { projectId: project.id, gitlab, clone: { state: a ? 'ready' : 'absent', bytes: a ? 1234 : null, lastFetchAt: a ? 1 : null, lastPushAt: null, pushFailures: 0, lastErrorCode: null }, defaultBranchHead: a ? 'a'.repeat(40) : null, ownBranch: a ? 'refs/heads/od/42-user-u/main' : null, scopeSufficient };
      },
      async ensureUserClone(a: RunActor | null) {
        calls.push(`ensure:${a?.hubUserId}`);
        if (state.failWith) throw state.failWith;
        return { repo: { root: HOST, gitDir: `${HOST}.git`, layout: 'external' }, state: {} } as never;
      },
      async fetchUserClone(a: RunActor | null) {
        calls.push(`fetch:${a?.hubUserId}`);
        if (state.failWith) throw state.failWith;
        return { head: 'b'.repeat(40), updatedRefs: state.throttled ? [] : ['refs/remotes/origin/main'], throttled: state.throttled, materializedFiles: state.throttled ? 0 : 3, fetchedAt: 42 };
      },
    } as unknown as ProjectGitLabRouteDeps['clones'],
    getProject: (id) => projects[id] ?? null,
    sendApiError: (res, status, code, message, extra) => { res.status(status).json({ error: { code, message, ...(extra ?? {}) } }); },
    authorizeProjectRequest: async () => true,
    enforceWriteFiles: async (_req, res) => {
      if (state.writeAllowed) return true;
      res.status(403).json({ error: { code: 'WORKSPACE_ACCESS_DENIED', message: 'read-only' } });
      return false;
    },
    runActorForRequest: () => state.actor,
    visibility: {
      async current(a, projectId) {
        calls.push(`visibility-read:${a.hubUserId}:${projectId}`);
        return { visibility: state.remoteVisibility, gitlab: { ...gitlab, visibility: state.remoteVisibility } };
      },
      async set(a, projectId, value) {
        calls.push(`visibility-write:${a.hubUserId}:${projectId}:${value}`);
        if (state.visibilityFail) throw state.visibilityFail;
        state.remoteVisibility = value;
        return { visibility: value, gitlab: { ...gitlab, visibility: value } };
      },
    },
    requireGitLabScope: opts.multiUser
      ? (async (_req, res) => {
          if (state.scopeOk) return { url: 'https://gitlab.example.test', pagesUrl: null, id: 42, username: 'user-u', scope: ['api'], scopeSufficient: true };
          res.status(428).json({ error: { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'wider access needed', details: { reconsentPath: '/api/auth/gitlab/reconsent' } } });
          return null;
        })
      : null,
    isCloneBusy: () => state.busy,
    isScaffoldRunning: () => state.scaffoldRunning,
    relocation: {
      async move(_actor, project, target) {
        calls.push(`relocate:${project.id}:${target.groupId}`);
        return { projectId: project.id, gitlab: { ...gitlab, pathWithNamespace: 'g200/p', namespaceId: target.groupId, groupId: target.groupId, workspaceId: target.workspaceId }, destination: target };
      },
    },
    destinationWorkspace: async (_req, groupId) => {
      calls.push(`destination:${groupId}`);
      return { workspaceId: `g${groupId}`, workspaceMemberId: 'm1', workspaceType: 'team' };
    },
    authorizeRelocation: async (_req, res) => {
      calls.push('authorize-relocation');
      if (state.relocationAuthorized) return true;
      res.status(403).json({ error: { code: 'GITLAB_TRANSFER_FORBIDDEN', message: 'forbidden' } });
      return false;
    },
    isRelocationBusy: () => state.relocationBusy,
    onSyncChanged: (projectId) => events.push(projectId),
    log: () => {},
  };
  registerProjectGitLabRoutes(app, deps);
  const server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
    events,
    calls,
    state,
  };
}

describe('GitLab project routes (T-routes)', () => {
  it('single-user daemon → 409 GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE on both routes; unknown project 404', async () => {
    const h = await harness({ multiUser: false });
    try {
      const status = await fetch(`${h.url}/api/projects/p1/gitlab/status`);
      expect(status.status).toBe(409);
      expect(((await status.json()) as any).error.code).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
      const fetchRes = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST' });
      expect(fetchRes.status).toBe(409);
      expect((await fetch(`${h.url}/api/projects/nope/gitlab/status`)).status).toBe(404);
      expect(h.calls).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('multi-user: non-GitLab → 404 PROJECT_NOT_GITLAB; status without actor → 200 absent; with actor → ready, scope verdict, no host path', async () => {
    const h = await harness({ multiUser: true });
    try {
      const nonGit = await fetch(`${h.url}/api/projects/m1/gitlab/status`);
      expect(nonGit.status).toBe(404);
      expect(((await nonGit.json()) as any).error.code).toBe('PROJECT_NOT_GITLAB');
      h.state.actor = null;
      const anon = await fetch(`${h.url}/api/projects/p1/gitlab/status`);
      expect(anon.status).toBe(200);
      expect(anon.headers.get('cache-control')).toBe('no-store');
      const anonBody = (await anon.json()) as any;
      expect(anonBody.clone.state).toBe('absent');
      expect(anonBody.scopeSufficient).toBe(false);
      h.state.actor = actor('user-u');
      const ok = await fetch(`${h.url}/api/projects/p1/gitlab/status`);
      const text = await ok.text();
      const body = JSON.parse(text);
      expect(body.clone.state).toBe('ready');
      expect(body.scopeSufficient).toBe(true);
      expect(body.ownBranch).toBe('refs/heads/od/42-user-u/main');
      expect(text).not.toContain(HOST);
      expect(text).not.toContain('/data/');
      h.state.scopeOk = false;
      const narrow = await fetch(`${h.url}/api/projects/p1/gitlab/status`);
      expect(narrow.status).toBe(200); // status never answers 428
      expect(((await narrow.json()) as any).scopeSufficient).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('fetch: no actor → 403; scope insufficient → 428 with reconsentPath; busy → 409 WORK_LINE_BUSY; ok → body + SSE; throttled → no SSE; typed errors, never argv', async () => {
    const h = await harness({ multiUser: true });
    try {
      h.state.actor = null;
      const noActor = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST' });
      expect(noActor.status).toBe(403);
      expect(((await noActor.json()) as any).error.code).toBe('GITLAB_ACTOR_REQUIRED');
      h.state.actor = actor('user-u');
      h.state.scopeOk = false;
      const narrow = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST' });
      expect(narrow.status).toBe(428);
      expect(((await narrow.json()) as any).error.details.reconsentPath).toBe('/api/auth/gitlab/reconsent');
      h.state.scopeOk = true;
      h.state.busy = true;
      const busy = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST' });
      expect(busy.status).toBe(409);
      expect(((await busy.json()) as any).error.code).toBe('WORK_LINE_BUSY');
      h.state.busy = false;
      expect(h.calls.filter((c) => c.startsWith('ensure') || c.startsWith('fetch'))).toEqual([]);
      const ok = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force: true }) });
      expect(ok.status).toBe(200);
      const text = await ok.text();
      expect(JSON.parse(text)).toEqual({ fetched: true, throttled: false, head: 'b'.repeat(40), updatedRefs: ['refs/remotes/origin/main'], materializedFiles: 3, fetchedAt: 42 });
      expect(text).not.toContain(HOST);
      expect(h.events).toEqual(['p1']);
      h.state.throttled = true;
      const throttled = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST' });
      expect(((await throttled.json()) as any).throttled).toBe(true);
      expect(h.events).toEqual(['p1']);
      // Typed errors pass through with their status; GitCommandError never leaks stderr.
      h.state.failWith = new GitLabCloneError('GITLAB_CLONE_QUOTA', 413, 'your GitLab clones exceed the per-user quota', { maxBytes: 1 });
      const quota = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST' });
      expect(quota.status).toBe(413);
      expect(((await quota.json()) as any).error.code).toBe('GITLAB_CLONE_QUOTA');
      h.state.failWith = new GitCommandError('fetch', 128, 'fatal: token glpat-SECRET rejected at https://oauth2:glpat-SECRET@x');
      const gitErr = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST' });
      expect(gitErr.status).toBe(503);
      const gitText = await gitErr.text();
      expect(JSON.parse(gitText).error.code).toBe('GITLAB_UNAVAILABLE');
      expect(gitText).not.toContain('glpat-SECRET');
      expect(gitText).not.toContain('fatal');
    } finally {
      await h.close();
    }
  });

  it('transfer: validates the group, rechecks authority after destination lookup, refuses busy work, and returns verified metadata', async () => {
    const h = await harness({ multiUser: true });
    try {
      const invalid = await fetch(`${h.url}/api/projects/p1/gitlab/transfer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupId: 0 }) });
      expect(invalid.status).toBe(400);
      expect(((await invalid.json()) as any).error.code).toBe('BAD_REQUEST');

      h.state.relocationAuthorized = false;
      const forbidden = await fetch(`${h.url}/api/projects/p1/gitlab/transfer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupId: 200 }) });
      expect(forbidden.status).toBe(403);
      expect(((await forbidden.json()) as any).error.code).toBe('GITLAB_TRANSFER_FORBIDDEN');

      h.state.relocationAuthorized = true;
      h.state.relocationBusy = true;
      const busy = await fetch(`${h.url}/api/projects/p1/gitlab/transfer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupId: 200 }) });
      expect(busy.status).toBe(409);
      expect(((await busy.json()) as any).error.code).toBe('WORK_LINE_BUSY');

      h.state.relocationBusy = false;
      const moved = await fetch(`${h.url}/api/projects/p1/gitlab/transfer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupId: 200 }) });
      expect(moved.status).toBe(200);
      const body = await moved.json() as any;
      expect(body.gitlab.pathWithNamespace).toBe('g200/p');
      expect(body.destination).toEqual({ workspaceId: 'g200', workspaceMemberId: 'm1', workspaceType: 'team', groupId: 200 });
      expect(h.calls.slice(-4)).toEqual(['authorize-relocation', 'destination:200', 'authorize-relocation', 'relocate:p1:200']);
      expect(h.events).toContain('p1');
    } finally {
      await h.close();
    }
  });

  it('transfer: sends hidden design-system projects through their dedicated lifecycle', async () => {
    const h = await harness({ multiUser: true });
    try {
      const response = await fetch(`${h.url}/api/projects/ds/gitlab/transfer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ groupId: 200 }),
      });
      expect(response.status).toBe(409);
      expect(((await response.json()) as any).error.code).toBe('DESIGN_SYSTEM_GITLAB_ROUTE_REQUIRED');
      expect(h.calls.some((call) => call.startsWith('relocate:'))).toBe(false);
    } finally {
      await h.close();
    }
  });
});

describe('GitLab repository visibility routes (F16b)', () => {
  const put = (url: string, body: unknown) => fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('GET answers GitLab\'s current value through the authenticated refresh; unlinked → 409 GITLAB_NOT_CONNECTED', async () => {
    const h = await harness({ multiUser: true });
    try {
      const unlinked = await fetch(`${h.url}/api/projects/m1/gitlab/visibility`);
      expect(unlinked.status).toBe(409);
      expect(((await unlinked.json()) as any).error.code).toBe('GITLAB_NOT_CONNECTED');
      h.state.remoteVisibility = 'public';
      const ok = await fetch(`${h.url}/api/projects/p1/gitlab/visibility`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('cache-control')).toBe('no-store');
      const body = await ok.json() as any;
      expect(body).toMatchObject({ projectId: 'p1', visibility: 'public', gitlab: { visibility: 'public' } });
      expect(h.calls).toContain('visibility-read:user-u:p1');
    } finally {
      await h.close();
    }
  });

  it('PUT validates the body, needs write authority and a GitLab actor, refuses unlinked/pending/design-system rows', async () => {
    const h = await harness({ multiUser: true });
    try {
      for (const bad of [{}, { visibility: 'team' }, { visibility: 'public', extra: 1 }]) {
        const r = await put(`${h.url}/api/projects/p1/gitlab/visibility`, bad);
        expect(r.status).toBe(400);
        expect(((await r.json()) as any).error.code).toBe('BAD_REQUEST');
      }
      const unlinked = await put(`${h.url}/api/projects/m1/gitlab/visibility`, { visibility: 'public' });
      expect(unlinked.status).toBe(409);
      expect(((await unlinked.json()) as any).error.code).toBe('GITLAB_NOT_CONNECTED');
      const pending = await put(`${h.url}/api/projects/pp/gitlab/visibility`, { visibility: 'public' });
      expect(((await pending.json()) as any).error.code).toBe('PROJECT_SCAFFOLD_PENDING');
      const ds = await put(`${h.url}/api/projects/ds/gitlab/visibility`, { visibility: 'public' });
      expect(((await ds.json()) as any).error.code).toBe('DESIGN_SYSTEM_GITLAB_ROUTE_REQUIRED');
      h.state.writeAllowed = false;
      const readOnly = await put(`${h.url}/api/projects/p1/gitlab/visibility`, { visibility: 'public' });
      expect(readOnly.status).toBe(403);
      h.state.writeAllowed = true;
      h.state.actor = null;
      const anon = await put(`${h.url}/api/projects/p1/gitlab/visibility`, { visibility: 'public' });
      expect(anon.status).toBe(403);
      expect(((await anon.json()) as any).error.code).toBe('GITLAB_ACTOR_REQUIRED');
      h.state.actor = actor('user-u');
      h.state.scopeOk = false;
      expect((await put(`${h.url}/api/projects/p1/gitlab/visibility`, { visibility: 'public' })).status).toBe(428);
      expect(h.calls.some((c) => c.startsWith('visibility-write'))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('PUT writes through the service, emits a sync change, and passes GitLab\'s 403 / 409 verdicts through', async () => {
    const h = await harness({ multiUser: true });
    try {
      const ok = await put(`${h.url}/api/projects/p1/gitlab/visibility`, { visibility: 'public' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ projectId: 'p1', visibility: 'public', gitlab: { visibility: 'public' } });
      expect(h.calls).toContain('visibility-write:user-u:p1:public');
      expect(h.events).toEqual(['p1']);

      h.state.visibilityFail = new GitLabApiError('GITLAB_VISIBILITY_FORBIDDEN', 403, 'you need to be a Maintainer of this GitLab repository to change its visibility', 403);
      const forbidden = await put(`${h.url}/api/projects/p1/gitlab/visibility`, { visibility: 'private' });
      expect(forbidden.status).toBe(403);
      expect(((await forbidden.json()) as any).error.code).toBe('GITLAB_VISIBILITY_FORBIDDEN');

      h.state.visibilityFail = new GitLabApiError('GITLAB_VISIBILITY_REJECTED', 409, 'GitLab: public is not allowed in a internal group.', 400);
      const capped = await put(`${h.url}/api/projects/p1/gitlab/visibility`, { visibility: 'public' });
      expect(capped.status).toBe(409);
      const cappedBody = await capped.json() as any;
      expect(cappedBody.error.code).toBe('GITLAB_VISIBILITY_REJECTED');
      expect(cappedBody.error.message).toContain('not allowed in a internal group');
    } finally {
      await h.close();
    }
  });
});

describe('metadata.gitlab is daemon-owned (single-user startServer)', () => {
  let server: http.Server;
  let baseUrl: string;
  const cleanup: string[] = [];

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    for (const id of cleanup.splice(0)) await fetch(`${baseUrl}/api/projects/${id}`, { method: 'DELETE' }).catch(() => {});
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('T-scaffold-state (fetch): fetch while the scaffold machine runs → 409 WORK_LINE_BUSY; fetch on a pending/failed scaffold → 409 PROJECT_SCAFFOLD_PENDING; no clone call either way', async () => {
    const h = await harness({ multiUser: true });
    try {
      h.state.scaffoldRunning = true;
      const busy = await fetch(`${h.url}/api/projects/p1/gitlab/fetch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(busy.status).toBe(409);
      expect(((await busy.json()) as any).error.code).toBe('WORK_LINE_BUSY');
      h.state.scaffoldRunning = false;
      for (const id of ['pp', 'pf']) {
        const r = await fetch(`${h.url}/api/projects/${id}/gitlab/fetch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        expect(r.status, id).toBe(409);
        expect(((await r.json()) as any).error.code).toBe('PROJECT_SCAFFOLD_PENDING');
      }
      expect(h.calls.filter((c) => c.startsWith('fetch:'))).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('POST refuses metadata.gitlab; PATCH refuses setting it; the real routes answer 409 on a single-user daemon', async () => {
    const id = `gl-routes-${randomUUID()}`;
    const rejected = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: 'x', metadata: { kind: 'prototype', gitlab } }) });
    expect(rejected.status).toBe(400);
    const created = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: 'x', metadata: { kind: 'prototype' } }) });
    expect(created.status).toBe(200);
    cleanup.push(id);
    const patched = await fetch(`${baseUrl}/api/projects/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { kind: 'prototype', gitlab } }) });
    expect(patched.status).toBe(400);
    const status = await fetch(`${baseUrl}/api/projects/${id}/gitlab/status`);
    expect(status.status).toBe(409);
    expect(((await status.json()) as any).error.code).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
    const fetched = await fetch(`${baseUrl}/api/projects/${id}/gitlab/fetch`, { method: 'POST' });
    expect(fetched.status).toBe(409);
  });

  it('M5: PATCH preserves an existing metadata.gitlab when omitted and refuses changing or dropping it', async () => {
    const id = `gl-owned-${randomUUID()}`;
    // Seeded the way the daemon does it (F14d connect): straight into the shared DB.
    const db = openDatabase(process.cwd(), { dataDir: process.env.OD_DATA_DIR! });
    insertProject(db, { id, name: 'owned', metadata: { kind: 'prototype', gitlab }, createdAt: 1, updatedAt: 1 });
    cleanup.push(id);
    // Client pattern `{ metadata: { kind, linkedDirs } }` must not strip `gitlab`.
    const omitted = await fetch(`${baseUrl}/api/projects/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { kind: 'prototype', linkedDirs: [] } }) });
    expect(omitted.status).toBe(200);
    expect(getProject(db, id)?.metadata?.gitlab).toEqual(gitlab);
    const changed = await fetch(`${baseUrl}/api/projects/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { kind: 'prototype', gitlab: { ...gitlab, pathWithNamespace: 'evil/other' } } }) });
    expect(changed.status).toBe(400);
    const dropped = await fetch(`${baseUrl}/api/projects/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { kind: 'prototype', gitlab: null } }) });
    expect(dropped.status).toBe(400);
    const cleared = await fetch(`${baseUrl}/api/projects/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: null }) });
    expect(cleared.status).toBe(400);
    const metadataOmitted = await fetch(`${baseUrl}/api/projects/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'owned renamed' }) });
    expect(metadataOmitted.status).toBe(200);
    expect(getProject(db, id)?.metadata?.gitlab).toEqual(gitlab);
    // Same value echoed back is a no-op, not a refusal.
    const same = await fetch(`${baseUrl}/api/projects/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { kind: 'prototype', gitlab } }) });
    expect(same.status).toBe(200);

    const pendingId = `gl-pending-owned-${randomUUID()}`;
    const gitlabConnect = { provider: 'gitlab', workspaceId: 'g100', scaffoldedBy: 'user-u' };
    insertProject(db, { id: pendingId, name: 'pending', metadata: { kind: 'prototype', gitlabConnect }, createdAt: 1, updatedAt: 1 });
    cleanup.push(pendingId);
    const pendingOmitted = await fetch(`${baseUrl}/api/projects/${pendingId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { kind: 'prototype', linkedDirs: [] } }) });
    expect(pendingOmitted.status).toBe(200);
    expect(getProject(db, pendingId)?.metadata?.gitlabConnect).toEqual(gitlabConnect);
    const pendingCleared = await fetch(`${baseUrl}/api/projects/${pendingId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: null }) });
    expect(pendingCleared.status).toBe(400);
    const pendingChanged = await fetch(`${baseUrl}/api/projects/${pendingId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { kind: 'prototype', gitlabConnect: { ...gitlabConnect, workspaceId: 'g200' } } }) });
    expect(pendingChanged.status).toBe(400);
    expect(getProject(db, pendingId)?.metadata?.gitlabConnect).toEqual(gitlabConnect);
  });
});
