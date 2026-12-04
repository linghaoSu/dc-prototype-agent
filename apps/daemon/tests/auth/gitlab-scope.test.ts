// F14a §4.2 — `requireGitLabScope`: the one emitter of 428 GITLAB_SCOPE_UPGRADE_REQUIRED,
// exercised against an express app with a scripted hub client. Also pins the
// reconsent result page's return link to a path the web router actually routes.

import express from 'express';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { AUTH_GITLAB_RECONSENT_PATH } from '@open-design/contracts';

import { createRequireGitLabScope, fetchGitLabAccess, type GitLabScopeDeps } from '../../src/auth/gitlab-scope.js';
import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import { createUserPrincipal, type Principal } from '../../src/auth/principal.js';
import type { PrincipalResolver } from '../../src/auth/resolve-principal.js';
import type { SessionStore } from '../../src/auth/session-store.js';
import { AUTH_GITLAB_CALLBACK_RETURN_PATH, registerAuthRoutes } from '../../src/routes/auth.js';

const CONTROL = 'odc_' + 'c'.repeat(40);
const SUFFICIENT = { url: 'https://gitlab.example.test', pagesUrl: null, id: 7, username: 'alice', scope: ['api', 'read_user', 'write_repository'], scopeSufficient: true };
const INSUFFICIENT = { ...SUFFICIENT, scope: ['read_user'], scopeSufficient: false };

type ErrorBody = { error: { code: string; details?: unknown; retryable?: boolean } };
const errorBody = async (resp: Response) => (await resp.json()) as ErrorBody;

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

type Harness = {
  url: string;
  hubCalls: number;
  invalidatedBearers: string[];
  revokedSessions: string[];
};

async function harness(options: { me: () => HubHttpResult; principal: Principal | null; multiUser?: boolean; ready?: boolean }): Promise<Harness> {
  const state: Harness = { url: '', hubCalls: 0, invalidatedBearers: [], revokedSessions: [] };
  const hub = {
    hubUrl: 'https://hub.example.test',
    me: async () => { state.hubCalls++; return options.me(); },
  } as unknown as HubClient;
  const resolver = {
    invalidateBearer: (t: string) => state.invalidatedBearers.push(t),
    invalidateSession: () => {},
  } as unknown as PrincipalResolver;
  const sessions = { revoke: (id: string) => state.revokedSessions.push(id) } as unknown as SessionStore;
  const deps: GitLabScopeDeps = {
    multiUser: options.multiUser ?? true,
    context: () => (options.ready === false ? null : { hub, sessions, resolver }),
    secure: false,
  };
  const requireGitLabScope = createRequireGitLabScope(deps);
  const app = express();
  app.use((req, _res, next) => { if (options.principal) req.principal = options.principal; next(); });
  app.get('/feature', async (req, res) => {
    const access = await requireGitLabScope(req, res);
    if (!access) return;
    res.json({ ok: true, username: access.username });
  });
  app.get('/status', async (req, res) => {
    const outcome = await fetchGitLabAccess(req, res, deps);
    if (!outcome.ok) return;
    res.json(outcome.access);
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  servers.push(server);
  state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return state;
}

const bearerUser = createUserPrincipal({
  kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@x' }, source: { via: 'bearer' },
  hubUrl: 'https://hub.example.test', controlKey: CONTROL, runtimeKey: null,
});
const cookieUser = createUserPrincipal({
  kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@x' }, source: { via: 'cookie', sessionId: 'sess-1' },
  hubUrl: 'https://hub.example.test', controlKey: CONTROL, runtimeKey: 'odr_' + 'r'.repeat(40),
});

describe('requireGitLabScope (F14a §4.2)', () => {
  it('lets a sufficient grant through and hands the route the access summary', async () => {
    const h = await harness({ me: () => ({ status: 200, body: { user: { id: 'user-a' }, gitlab: SUFFICIENT } }), principal: bearerUser });
    const resp = await fetch(`${h.url}/feature`);
    expect(resp.status).toBe(200);
    expect(resp.headers.get('cache-control')).toBe('no-store');
    expect(await resp.json()).toEqual({ ok: true, username: 'alice' });
    expect(h.hubCalls).toBe(1);
  });

  it('answers 428 GITLAB_SCOPE_UPGRADE_REQUIRED with the reconsent path for an insufficient grant (A5)', async () => {
    const h = await harness({ me: () => ({ status: 200, body: { user: { id: 'user-a' }, gitlab: INSUFFICIENT } }), principal: bearerUser });
    const resp = await fetch(`${h.url}/feature`);
    expect(resp.status).toBe(428);
    const body = await errorBody(resp);
    expect(body.error.code).toBe('GITLAB_SCOPE_UPGRADE_REQUIRED');
    expect(body.error.details).toEqual({ reconsentPath: AUTH_GITLAB_RECONSENT_PATH, scope: ['read_user'] });
    expect(JSON.stringify(body)).not.toContain(CONTROL);
    // Never cached: each gate call asks the hub again.
    await fetch(`${h.url}/feature`);
    expect(h.hubCalls).toBe(2);
  });

  it('the status probe stays 200 for the same insufficient grant — the 428 is for feature routes only', async () => {
    const h = await harness({ me: () => ({ status: 200, body: { user: { id: 'user-a' }, gitlab: INSUFFICIENT } }), principal: bearerUser });
    const resp = await fetch(`${h.url}/status`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual(INSUFFICIENT);
  });

  it('service and tool principals → 403 USER_PRINCIPAL_REQUIRED; anonymous too; hub never asked', async () => {
    for (const principal of [{ kind: 'service', via: 'api-token' } as Principal, null]) {
      const h = await harness({ me: () => ({ status: 200, body: { gitlab: SUFFICIENT } }), principal });
      const resp = await fetch(`${h.url}/feature`);
      expect(resp.status).toBe(403);
      expect((await errorBody(resp)).error.code).toBe('USER_PRINCIPAL_REQUIRED');
      expect(h.hubCalls).toBe(0);
    }
  });

  it('single-user → 404 NOT_AVAILABLE_IN_LOCAL_MODE; auth layer not ready → 503 HUB_UNAVAILABLE', async () => {
    const local = await harness({ me: () => ({ status: 200, body: {} }), principal: bearerUser, multiUser: false });
    const localResp = await fetch(`${local.url}/feature`);
    expect(localResp.status).toBe(404);
    expect((await errorBody(localResp)).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    const notReady = await harness({ me: () => ({ status: 200, body: {} }), principal: bearerUser, ready: false });
    const notReadyResp = await fetch(`${notReady.url}/feature`);
    expect(notReadyResp.status).toBe(503);
    expect((await errorBody(notReadyResp)).error.code).toBe('HUB_UNAVAILABLE');
  });

  it('hub without GitLab → 404 GITLAB_NOT_CONFIGURED; hub down → 503 retryable', async () => {
    const none = await harness({ me: () => ({ status: 200, body: { user: { id: 'user-a' } } }), principal: bearerUser });
    const noneResp = await fetch(`${none.url}/feature`);
    expect(noneResp.status).toBe(404);
    expect((await errorBody(noneResp)).error.code).toBe('GITLAB_NOT_CONFIGURED');
    const down = await harness({ me: () => ({ status: 0, error: 'network' }), principal: bearerUser });
    const downResp = await fetch(`${down.url}/feature`);
    expect(downResp.status).toBe(503);
    expect((await errorBody(downResp)).error).toMatchObject({ code: 'HUB_UNAVAILABLE', retryable: true });
  });

  it('hub 401 drops the credential that produced it (I7): bearer invalidated, cookie session revoked + cleared', async () => {
    const bearer = await harness({ me: () => ({ status: 401, body: { error: 'invalid_api_key' } }), principal: bearerUser });
    const bearerResp = await fetch(`${bearer.url}/feature`);
    expect(bearerResp.status).toBe(401);
    expect((await errorBody(bearerResp)).error.code).toBe('PRINCIPAL_REQUIRED');
    expect(bearer.invalidatedBearers).toEqual([CONTROL]);

    const cookie = await harness({ me: () => ({ status: 401, body: { error: 'invalid_api_key' } }), principal: cookieUser });
    const cookieResp = await fetch(`${cookie.url}/feature`);
    expect(cookieResp.status).toBe(401);
    expect(cookie.revokedSessions).toEqual(['sess-1']);
    expect(cookieResp.headers.get('set-cookie')).toMatch(/od_session=;.*Max-Age=0/);
  });
});

describe('GET /api/auth/gitlab/callback result page (F14a §4.2)', () => {
  it('links back to a path the web router resolves to the personal Settings view', async () => {
    // `/settings` is the pathname `apps/web/src/router.ts` maps to the personal
    // Settings view (the router reads no hash/query); the web side pins the
    // same literal in apps/web/tests/router.test.ts.
    expect(AUTH_GITLAB_CALLBACK_RETURN_PATH).toBe('/settings');

    const app = express();
    registerAuthRoutes(app, {
      multiUser: true,
      publicOrigin: 'http://127.0.0.1',
      hub: null,
      sessions: () => null,
      resolver: () => null,
      isolation: { kind: 'process', sharedProcessAcknowledged: true },
      pendingLogins: new Map() as never,
      log: { info: () => {}, warn: () => {} },
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const ok = await fetch(`${url}/api/auth/gitlab/callback?reconsent=ok`);
    expect(ok.status).toBe(200);
    const html = await ok.text();
    expect(html).toContain(`href="${AUTH_GITLAB_CALLBACK_RETURN_PATH}"`);
    expect(html).toContain('Back to Account &amp; keys');
    expect(html).not.toContain('#settings=account');
    const failed = await fetch(`${url}/api/auth/gitlab/callback?reconsent=error`);
    expect(failed.status).toBe(403);
    expect(await failed.text()).toContain(`href="${AUTH_GITLAB_CALLBACK_RETURN_PATH}"`);
  });
});
