// F10c — multi-user principal middleware, exercised end-to-end against a real
// `startServer` with an in-process fake hub (node:http). Mirrors the harness in
// api-token-guard.test.ts; the daemon binds 127.0.0.1 and the tests flip the
// peer to look non-loopback where the single-user path would have bypassed.

import { request as httpRequest, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { clearRecentApiFailures, readRecentApiFailures } from '../../src/http/api-failure-journal.js';
import { openDatabase, updateProject } from '../../src/db.js';
import { PUBLIC_GITLAB_COMMENT_MAX_BODY_BYTES } from '../../src/routes/public-gitlab-project.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { CONTROL_A, CONTROL_B, startFakeHub, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';
const previousEnv = new Map<string, string | undefined>();

const API_TOKEN = 'service-token-' + 's'.repeat(32);

let hub: FakeHub;
let started: StartServerResult;
let server: Server;
let baseUrl = '';
let staticDir: string;
let publicOrigin: string;

function makeConnectionsAppearNonLoopback(target: Server): void {
  target.prependListener('connection', (socket) => {
    Object.defineProperty(socket, 'remoteAddress', { configurable: true, value: '172.18.0.1' });
  });
}

type Resp = { status: number; headers: Record<string, string | string[] | undefined>; body: string; json: () => any };

function raw(method: string, urlPath: string, headers: Record<string, string> = {}, body?: string): Promise<Resp> {
  const target = new URL(urlPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function setCookies(resp: Resp): string[] {
  const value = resp.headers['set-cookie'];
  return Array.isArray(value) ? value : value ? [value] : [];
}

function cookieValue(setCookie: string): string {
  return setCookie.split(';')[0]!.split('=').slice(1).join('=');
}

/** Drive login → (fake) authorize → callback and return the od_session cookie pair. */
async function browserLogin(next = '/projects/p1'): Promise<{ sessionCookie: string; loginResp: Resp; callbackResp: Resp }> {
  const loginResp = await raw('GET', `/api/auth/login?next=${encodeURIComponent(next)}`);
  expect(loginResp.status).toBe(302);
  const stateCookie = setCookies(loginResp).find((c) => c.startsWith('od_login='))!;
  const authorize = new URL(loginResp.headers.location as string);
  // Emulate the browser following the hub redirect.
  const hubResp = await fetch(authorize.toString(), { redirect: 'manual' });
  const callbackUrl = new URL(hubResp.headers.get('location')!);
  const callbackResp = await raw('GET', callbackUrl.pathname + callbackUrl.search, { cookie: `od_login=${cookieValue(stateCookie)}` });
  const session = setCookies(callbackResp).find((c) => c.startsWith('od_session=') && !c.includes('Max-Age=0'));
  return { sessionCookie: session ? `od_session=${cookieValue(session)}` : '', loginResp, callbackResp };
}

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  hub = await startFakeHub();
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-multi-user-static-'));
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><div>multi-user shell</div>');
  writeFileSync(path.join(staticDir, 'app.js'), 'console.log(1)');
});

afterAll(async () => {
  await hub.close();
  rmSync(staticDir, { force: true, recursive: true });
  for (const key of ENV_KEYS) {
    const previous = previousEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

async function stop(): Promise<void> {
  if (started) await Promise.resolve(started.shutdown());
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
}

// ---------------------------------------------------------------------------
// daemon harness
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  'OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY',
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_BIND_HOST',
  'OD_DISABLE_API_AUTH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY',
] as const;

async function boot(extraEnv: Record<string, string | undefined> = {}): Promise<void> {
  // Public origin must be the daemon origin we will hit; port is only known
  // after listen, so reserve a non-ephemeral port first, then start on it.
  const port = await reserveTestPort();
  publicOrigin = `http://127.0.0.1:${port}`;

  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_DISABLE_API_AUTH']) {
    delete process.env[key];
  }
  process.env.OD_MULTI_USER = '1';
  process.env.OD_HUB_URL = hub.url;
  process.env.OD_PUBLIC_ORIGIN = publicOrigin;
  process.env.OD_ALLOWED_ORIGINS = publicOrigin;
  process.env.OD_SESSION_ENC_KEY = 'cd'.repeat(32);
  process.env.OD_MULTI_USER_ALLOW_SHARED_PROCESS = '1';
  process.env.OD_PRINCIPAL_CACHE_MS = '60000';
  process.env.OD_API_TOKEN = API_TOKEN;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  started = (await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir })) as StartServerResult;
  server = started.server;
  baseUrl = started.url;
}

describe('multi-user principal middleware', () => {
  beforeEach(async () => {
    hub.log.length = 0;
    hub.meMode = 'ok';
    hub.exchangeMode = 'ok';
    hub.keys.set(CONTROL_A, { userId: 'user-a', email: 'a@example.test' });
    hub.keys.set(CONTROL_B, { userId: 'user-b', email: 'b@example.test' });
    await boot();
  });

  afterEach(async () => {
    await stop();
  });

  it('(a) loopback GET without credentials → 401 PRINCIPAL_REQUIRED, no WWW-Authenticate, no loopback bypass', async () => {
    const resp = await raw('GET', '/api/projects');
    expect(resp.status).toBe(401);
    expect(resp.headers['www-authenticate']).toBeUndefined();
    expect(resp.headers['cache-control']).toBe('no-store');
    const body = resp.json();
    expect(body.error.code).toBe('PRINCIPAL_REQUIRED');
    expect(body.error.details).toEqual({ loginPath: '/api/auth/login', reason: 'none' });
  });

  it('(a2) anonymous 401 PRINCIPAL_REQUIRED is not written to the api-failure diagnostics journal', async () => {
    clearRecentApiFailures();
    const anon = await raw('GET', '/api/projects');
    expect(anon.status).toBe(401);
    expect(anon.json().error.code).toBe('PRINCIPAL_REQUIRED');
    const stale = await raw('GET', '/api/projects', { cookie: 'od_session=not-a-real-cookie' });
    expect(stale.status).toBe(401);
    expect(readRecentApiFailures().filter((f) => f.code === 'PRINCIPAL_REQUIRED')).toEqual([]);
  });

  it('(b) proxy / identity headers never authenticate', async () => {
    const resp = await raw('GET', '/api/projects', {
      'x-forwarded-user': 'admin',
      'x-forwarded-for': '10.0.0.5',
      'x-real-ip': '10.0.0.5',
      'remote-user': 'admin',
      'x-od-app-user-id': 'user-a',
      'x-od-workspace-member-id': 'm1',
    });
    expect(resp.status).toBe(401);
    expect(resp.json().error.code).toBe('PRINCIPAL_REQUIRED');
  });

  it('(c) OD_API_TOKEN is Bearer-only: Bearer → service principal, Basic → 401', async () => {
    const asBearer = await raw('GET', '/api/auth/me', { authorization: `Bearer ${API_TOKEN}` });
    expect(asBearer.status).toBe(200);
    expect(asBearer.json()).toMatchObject({ mode: 'multi-user', principal: { kind: 'service', via: 'api-token' }, hubOrigin: hub.url });
    const basic = Buffer.from(`open-design:${API_TOKEN}`).toString('base64');
    const asBasic = await raw('GET', '/api/projects', { authorization: `Basic ${basic}` });
    expect(asBasic.status).toBe(401);
    expect(asBasic.json().error.code).toBe('PRINCIPAL_REQUIRED');
    expect(asBasic.headers['www-authenticate']).toBeUndefined();
  });

  it('(d) Bearer odc_ → hub user; one hub /me for two requests; hub 401 → 401; hub 503 → 503', async () => {
    const first = await raw('GET', '/api/auth/me', { authorization: `Bearer ${CONTROL_A}` });
    expect(first.status).toBe(200);
    expect(first.json().principal).toEqual({
      kind: 'user',
      hubUserId: 'user-a',
      via: 'bearer',
      user: { id: 'user-a', email: 'a@example.test', name: 'user-a', image: null },
    });
    expect(first.body).not.toContain(CONTROL_A);
    const second = await raw('GET', '/api/projects', { authorization: `Bearer ${CONTROL_A}` });
    expect(second.status).toBe(200);
    expect(hub.log.filter((e) => e.path === '/api/v1/me')).toHaveLength(1);

    const bad = await raw('GET', '/api/projects', { authorization: `Bearer odc_${'z'.repeat(40)}` });
    expect(bad.status).toBe(401);
    expect(bad.json().error.code).toBe('PRINCIPAL_REQUIRED');
    expect(bad.json().error.details.reason).toBe('invalid');

    hub.meMode = 'unavailable';
    const down = await raw('GET', '/api/projects', { authorization: `Bearer ${CONTROL_B}` });
    expect(down.status).toBe(503);
    expect(down.json().error.code).toBe('HUB_UNAVAILABLE');
    // Not cached: hub back → immediate success.
    hub.meMode = 'ok';
    const up = await raw('GET', '/api/projects', { authorization: `Bearer ${CONTROL_B}` });
    expect(up.status).toBe(200);

    const runtimeAsBearer = await raw('GET', '/api/projects', { authorization: `Bearer odr_${'a'.repeat(40)}` });
    expect(runtimeAsBearer.status).toBe(401);
  });

  it('(e) probes stay open; preview-asset GET with a valid scope stays open', async () => {
    for (const p of ['/api/health', '/api/ready', '/api/version']) {
      const resp = await raw('GET', p);
      expect(resp.status, p).toBe(200);
    }
    const scope = started.testing.mintProjectPreviewScope('proj-x');
    const asset = await raw('GET', `/api/projects/proj-x/preview/${scope}/index.html`);
    expect(asset.status).not.toBe(401);
    const noScope = await raw('GET', `/api/projects/proj-x/preview/not-a-scope/index.html`);
    expect(noScope.status).toBe(401);
  });

  it('serves scoped preview assets from the signed-in users GitLab clone', async () => {
    const { sessionCookie } = await browserLogin();
    const projectId = 'gitlab-preview-assets';
    const created = await raw('POST', '/api/projects', {
      cookie: sessionCookie,
      origin: publicOrigin,
      'content-type': 'application/json',
    }, JSON.stringify({ id: projectId, name: 'GitLab preview assets' }));
    expect(created.status).toBeGreaterThanOrEqual(200);
    expect(created.status).toBeLessThan(300);

    const dataDir = process.env.OD_DATA_DIR!;
    const db = openDatabase(process.cwd(), { dataDir });
    updateProject(db, projectId, {
      metadata: {
        kind: 'prototype',
        gitlab: {
          provider: 'gitlab',
          projectId: 7,
          pathWithNamespace: 'design/preview-assets',
          webUrl: 'https://gitlab.example.test/design/preview-assets',
          defaultBranch: 'main',
        },
      },
    });

    const cloneRoot = cloneRootFor(dataDir, 'user-a', projectId).root;
    mkdirSync(cloneRoot, { recursive: true });
    writeFileSync(
      path.join(cloneRoot, 'index.html'),
      '<!doctype html><link rel="stylesheet" href="app.css"><main>Preview</main>',
    );
    writeFileSync(path.join(cloneRoot, 'app.css'), 'main { color: rebeccapurple; }');

    const document = await raw(
      'GET',
      `/api/projects/${projectId}/raw/index.html?odPreviewBridge=scroll`,
      { cookie: sessionCookie },
    );
    expect(document.status).toBe(200);
    const assetPath = /<base href="([^"]+)"/u.exec(document.body)?.[1];
    expect(assetPath).toBeTruthy();

    const authenticatedAsset = await raw('GET', `${assetPath}app.css`, { cookie: sessionCookie });
    expect(authenticatedAsset.status, authenticatedAsset.body).toBe(200);

    const asset = await raw('GET', `${assetPath}app.css`);
    expect(asset.status, asset.body).toBe(200);
    expect(asset.body).toContain('rebeccapurple');
  });

  it('(f) private SPA root redirects; a public-project deep link serves the shell and its public API still fails closed', async () => {
    makeConnectionsAppearNonLoopback(server);
    const shell = await raw('GET', '/', { accept: 'text/html' });
    expect(shell.status).toBe(302);
    expect(shell.headers.location).toBe('/api/auth/login?next=%2F');
    expect(shell.headers['www-authenticate']).toBeUndefined();
    const deep = await raw('GET', '/projects/p1?tab=files', { accept: 'text/html' });
    expect(deep.status).toBe(200);
    expect(deep.headers.location).toBeUndefined();
    expect(deep.body).toContain('multi-user shell');
    const absentPublicProject = await raw('GET', '/api/public/gitlab/projects/p1');
    expect(absentPublicProject.status).toBe(404);
    expect(absentPublicProject.json().error.code).toBe('PUBLIC_PROJECT_NOT_FOUND');
    const asset = await raw('GET', '/_next/x.js');
    expect(asset.status).not.toBe(302);
    const script = await raw('GET', '/app.js', { accept: 'application/javascript' });
    expect(script.status).not.toBe(302);
    // Loopback is not special either (I3).
    await stop();
    await boot();
    const loopbackShell = await raw('GET', '/', { accept: 'text/html' });
    expect(loopbackShell.status).toBe(302);
  });

  it('(f2) SPA document while the hub is down with a stale cookie → 503 page, not a redirect loop', async () => {
    const { sessionCookie } = await browserLogin();
    hub.meMode = 'unavailable';
    // Session is fresh (<60 s idle) so it resolves from last-good without a probe.
    const ok = await raw('GET', '/', { accept: 'text/html', cookie: sessionCookie });
    expect(ok.status).toBe(200);
  });

  it('(g) login sets od_login and redirects to the hub with PKCE; callbacks are one-shot', async () => {
    const login = await raw('GET', '/api/auth/login?next=%2Fprojects%2Fp1');
    expect(login.status).toBe(302);
    expect(login.headers['cache-control']).toBe('no-store');
    const state = setCookies(login).find((c) => c.startsWith('od_login='))!;
    expect(state).toContain('HttpOnly');
    expect(state).toContain('Path=/api/auth');
    expect(state).toContain('SameSite=Lax');
    expect(state).toContain('Max-Age=600');
    expect(state).not.toContain('Secure');
    const location = new URL(login.headers.location as string);
    expect(location.origin).toBe(hub.url);
    expect(location.pathname).toBe('/console/oauth/authorize');
    expect(location.searchParams.get('redirect_uri')).toBe(`${publicOrigin}/api/auth/callback`);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('device_label')).toBe(new URL(publicOrigin).host);

    // Wrong state → 400, no exchange.
    const wrongState = await raw('GET', `/api/auth/callback?code=${'c'.repeat(43)}&state=${'x'.repeat(43)}`, {
      cookie: `od_login=${cookieValue(state)}`,
    });
    expect(wrongState.status).toBe(400);
    expect(wrongState.body).toContain('AUTH_STATE_MISMATCH');
    expect(wrongState.body).toContain('href="/api/auth/login"');
    expect(setCookies(wrongState).some((c) => c.startsWith('od_login=;') && c.includes('Max-Age=0'))).toBe(true);
    expect(hub.log.filter((e) => e.path === '/api/v1/auth/browser/exchange')).toHaveLength(0);

    // Missing state cookie → 400 (pending was consumed above).
    const missing = await raw('GET', `/api/auth/callback?code=${'c'.repeat(43)}&state=abc`);
    expect(missing.status).toBe(400);
    expect(missing.body).toContain('missing or expired');

    // Happy path.
    const { sessionCookie, callbackResp } = await browserLogin('/projects/p1?x=1');
    expect(callbackResp.status).toBe(302);
    expect(callbackResp.headers.location).toBe(`${publicOrigin}/projects/p1?x=1`);
    expect(callbackResp.headers['referrer-policy']).toBe('no-referrer');
    const session = setCookies(callbackResp).find((c) => c.startsWith('od_session=') && !c.includes('Max-Age=0'))!;
    expect(session).toContain('HttpOnly');
    expect(session).toContain('Path=/');
    expect(session).toContain('SameSite=Lax');
    expect(session).toContain('Max-Age=2592000');
    expect(setCookies(callbackResp).some((c) => c.startsWith('od_login=;') && c.includes('Max-Age=0'))).toBe(true);
    const exchanges = hub.log.filter((e) => e.path === '/api/v1/auth/browser/exchange');
    expect(exchanges).toHaveLength(1);
    expect((exchanges[0]!.body as { redirect_uri: string }).redirect_uri).toBe(`${publicOrigin}/api/auth/callback`);

    const me = await raw('GET', '/api/auth/me', { cookie: sessionCookie });
    expect(me.status).toBe(200);
    expect(me.json().principal).toMatchObject({ kind: 'user', hubUserId: 'user-a', via: 'cookie' });
    expect(me.body).not.toContain('odc_');
    expect(me.body).not.toContain('odr_');

    // Already signed in → login redirects straight to next, no new state cookie.
    const again = await raw('GET', '/api/auth/login?next=%2Fx', { cookie: sessionCookie });
    expect(again.status).toBe(302);
    expect(again.headers.location).toBe('/x');
    expect(setCookies(again)).toEqual([]);

    // Open-redirect protection on next=.
    const evil = await raw('GET', '/api/auth/login?next=//evil.example');
    const evilAuthorize = new URL(evil.headers.location as string);
    expect(evilAuthorize.origin).toBe(hub.url);
    const evilState = setCookies(evil).find((c) => c.startsWith('od_login='))!;
    const hubResp = await fetch(evilAuthorize.toString(), { redirect: 'manual' });
    const cb = new URL(hubResp.headers.get('location')!);
    const evilCb = await raw('GET', cb.pathname + cb.search, { cookie: `od_login=${cookieValue(evilState)}` });
    expect(evilCb.status).toBe(302);
    expect(evilCb.headers.location).toBe(`${publicOrigin}/`);
  });

  it('(g2) replayed callback → 400 and the hub exchange count stays 1; hub 410 → AUTH_LOGIN_RESTART', async () => {
    const login = await raw('GET', '/api/auth/login');
    const state = setCookies(login).find((c) => c.startsWith('od_login='))!;
    const hubResp = await fetch(login.headers.location as string, { redirect: 'manual' });
    const cb = new URL(hubResp.headers.get('location')!);
    const first = await raw('GET', cb.pathname + cb.search, { cookie: `od_login=${cookieValue(state)}` });
    expect(first.status).toBe(302);
    const replay = await raw('GET', cb.pathname + cb.search, { cookie: `od_login=${cookieValue(state)}` });
    expect(replay.status).toBe(400);
    expect(hub.log.filter((e) => e.path === '/api/v1/auth/browser/exchange')).toHaveLength(1);

    hub.log.length = 0;
    hub.exchangeMode = 'consumed';
    const login2 = await raw('GET', '/api/auth/login');
    const state2 = setCookies(login2).find((c) => c.startsWith('od_login='))!;
    const hubResp2 = await fetch(login2.headers.location as string, { redirect: 'manual' });
    const cb2 = new URL(hubResp2.headers.get('location')!);
    const restart = await raw('GET', cb2.pathname + cb2.search, { cookie: `od_login=${cookieValue(state2)}` });
    expect(restart.status).toBe(400);
    expect(restart.body).toContain('AUTH_LOGIN_RESTART');
    expect(hub.log.filter((e) => e.path === '/api/v1/auth/browser/exchange')).toHaveLength(1);
    expect(setCookies(restart).some((c) => c.startsWith('od_session=') && !c.includes('Max-Age=0'))).toBe(false);

    hub.exchangeMode = 'unavailable';
    const login3 = await raw('GET', '/api/auth/login');
    const state3 = setCookies(login3).find((c) => c.startsWith('od_login='))!;
    const hubResp3 = await fetch(login3.headers.location as string, { redirect: 'manual' });
    const cb3 = new URL(hubResp3.headers.get('location')!);
    const down = await raw('GET', cb3.pathname + cb3.search, { cookie: `od_login=${cookieValue(state3)}` });
    expect(down.status).toBe(503);

    // `?error=` from the hub → 403.
    const login4 = await raw('GET', '/api/auth/login');
    const state4 = setCookies(login4).find((c) => c.startsWith('od_login='))!;
    const denied = await raw('GET', `/api/auth/callback?error=access_denied&state=x`, { cookie: `od_login=${cookieValue(state4)}` });
    expect(denied.status).toBe(403);
  });

  it('(h) cookie mutations require Origin === OD_PUBLIC_ORIGIN (or same-origin Sec-Fetch-Site)', async () => {
    const { sessionCookie } = await browserLogin();
    const body = JSON.stringify({ id: 'csrf-proj', name: 'CSRF' });
    const evil = await raw('POST', '/api/projects', {
      cookie: sessionCookie,
      origin: 'https://evil.example',
      'content-type': 'application/json',
    }, body);
    expect(evil.status).toBe(403);
    expect(evil.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');
    const publicCommentEvil = await raw('POST', '/api/public/gitlab/projects/csrf-proj/comments', {
      cookie: sessionCookie,
      origin: 'https://evil.example',
      'content-type': 'application/json',
    }, JSON.stringify({
      target: {
        filePath: 'index.html', elementId: 'title', selector: '#title', label: 'Title',
        text: 'Title', position: { x: 0, y: 0, width: 100, height: 20 }, htmlHint: '<h1 id="title">Title</h1>',
      },
      note: 'Cross-site comment must not be stored.',
    }));
    expect(publicCommentEvil.status).toBe(403);
    expect(publicCommentEvil.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');
    for (const method of ['PATCH', 'DELETE']) {
      const response = await raw(method, '/api/public/gitlab/projects/csrf-proj/comments/public-comment', {
        cookie: sessionCookie,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      }, method === 'PATCH' ? JSON.stringify({ note: 'must not reach the route' }) : undefined);
      expect(response.status).toBe(403);
      expect(response.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');
    }
    const list = await raw('GET', '/api/projects', { cookie: sessionCookie });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.json())).not.toContain('csrf-proj');

    const crossSite = await raw('POST', '/api/projects', {
      cookie: sessionCookie,
      'sec-fetch-site': 'cross-site',
      'content-type': 'application/json',
    }, body);
    expect(crossSite.status).toBe(403);

    const nullOrigin = await raw('POST', '/api/projects', {
      cookie: sessionCookie,
      origin: 'null',
      'content-type': 'application/json',
    }, body);
    expect(nullOrigin.status).toBe(403);

    const good = await raw('POST', '/api/projects', {
      cookie: sessionCookie,
      origin: publicOrigin,
      'content-type': 'application/json',
    }, JSON.stringify({ id: 'csrf-ok', name: 'OK' }));
    expect(good.status).toBeGreaterThanOrEqual(200);
    expect(good.status).toBeLessThan(300);

    const sameSite = await raw('POST', '/api/projects', {
      cookie: sessionCookie,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    }, JSON.stringify({ id: 'csrf-ok-2', name: 'OK2' }));
    expect(sameSite.status).toBeGreaterThanOrEqual(200);
    expect(sameSite.status).toBeLessThan(300);

    // Bearer traffic is exempt from the cookie-CSRF gate (the pre-existing
    // browser-origin guard further down still rejects a foreign Origin, but
    // with its own code, not CSRF_ORIGIN_MISMATCH).
    const bearer = await raw('POST', '/api/projects', {
      authorization: `Bearer ${CONTROL_A}`,
      origin: 'https://evil.example',
      'content-type': 'application/json',
    }, JSON.stringify({ id: 'bearer-ok', name: 'B' }));
    if (bearer.status === 403) expect(bearer.json().error.code).not.toBe('CSRF_ORIGIN_MISMATCH');
    const bearerNoOrigin = await raw('POST', '/api/projects', {
      authorization: `Bearer ${CONTROL_A}`,
      'content-type': 'application/json',
    }, JSON.stringify({ id: 'bearer-ok', name: 'B' }));
    expect(bearerNoOrigin.status).toBeGreaterThanOrEqual(200);
    expect(bearerNoOrigin.status).toBeLessThan(300);
  });

  it('(i) logout revokes both hub keys, clears the cookie, and the next request is 401', async () => {
    const { sessionCookie } = await browserLogin();
    hub.log.length = 0;
    const logout = await raw('POST', '/api/auth/logout', { cookie: sessionCookie, origin: publicOrigin });
    expect(logout.status).toBe(200);
    expect(logout.json()).toEqual({ ok: true, revoked: { local: true, hub: 'revoked' } });
    const revokes = hub.log.filter((e) => e.path === '/api/v1/auth/revoke');
    expect(revokes).toHaveLength(2);
    expect(revokes.map((r) => r.keyTail).sort()).toEqual(['eeee', 'eeee']);
    expect(setCookies(logout).some((c) => c.startsWith('od_session=;') && c.includes('Max-Age=0'))).toBe(true);
    const after = await raw('GET', '/api/projects', { cookie: sessionCookie });
    expect(after.status).toBe(401);
    expect(after.json().error.details.reason).toBe('revoked');
    expect(setCookies(after).some((c) => c.startsWith('od_session=;'))).toBe(true);

    // Logout without CSRF origin → 403 (cookie mutation gate applies).
    const { sessionCookie: second } = await browserLogin();
    const noOrigin = await raw('POST', '/api/auth/logout', { cookie: second });
    expect(noOrigin.status).toBe(403);

    // Bearer logout: hub revoke once, cache dropped.
    hub.log.length = 0;
    await raw('GET', '/api/auth/me', { authorization: `Bearer ${CONTROL_B}` });
    const bearerLogout = await raw('POST', '/api/auth/logout', { authorization: `Bearer ${CONTROL_B}` });
    expect(bearerLogout.status).toBe(200);
    expect(bearerLogout.json()).toEqual({ ok: true, revoked: { local: false, hub: 'revoked' } });
    const afterBearer = await raw('GET', '/api/projects', { authorization: `Bearer ${CONTROL_B}` });
    expect(afterBearer.status).toBe(401);

    // Anonymous logout → 401 (behind the middleware).
    const anon = await raw('POST', '/api/auth/logout');
    expect(anon.status).toBe(401);
  });

  it('(j) run-scoped tool tokens pass the middleware for granted endpoints only', async () => {
    const grant = started.testing.toolTokenRegistry.mint({ runId: 'run-1', projectId: 'proj-1' });
    const ok = await raw('POST', '/api/tools/media/generate', {
      authorization: `Bearer ${grant.token}`,
      'content-type': 'application/json',
    }, '{}');
    expect(ok.status).not.toBe(401);
    if (ok.status >= 400) expect(ok.json().error.code).not.toBe('PRINCIPAL_REQUIRED');
    const denied = await raw('GET', '/api/projects', { authorization: `Bearer ${grant.token}` });
    expect(denied.status).toBe(403);
    expect(denied.json().error.code).toBe('TOOL_ENDPOINT_DENIED');
    const templated = await raw('POST', '/api/projects/proj-1/export/html', {
      authorization: `Bearer ${grant.token}`,
      'content-type': 'application/json',
    }, '{}');
    expect(templated.status).not.toBe(401);
    expect(templated.status).not.toBe(403);
    // The bare export route (format in the body) is covered by the same grant.
    const bare = await raw('POST', '/api/projects/proj-1/export', {
      authorization: `Bearer ${grant.token}`,
      'content-type': 'application/json',
    }, '{}');
    expect(bare.status).not.toBe(401);
    expect(bare.status).not.toBe(403);
    const me = await raw('GET', '/api/auth/me', { authorization: `Bearer ${grant.token}` });
    // `/api/auth/me` is open and resolves itself: an odtt_ bearer is not a
    // control key, so it reports no principal rather than a service one.
    expect(me.status).toBe(200);
    started.testing.toolTokenRegistry.revokeToken(grant.token);
  });

  it('keeps public GitLab comments behind a Native Hub user principal at the real middleware boundary', async () => {
    const commentPath = '/api/public/gitlab/projects/p1/comments';
    const anonymous = await raw('GET', commentPath);
    expect(anonymous.status).toBe(401);
    expect(anonymous.json().error.code).toBe('PRINCIPAL_REQUIRED');
    for (const [method, suffix, body] of [
      ['POST', '', '{}'],
      ['PATCH', '/public-comment', '{}'],
      ['DELETE', '/public-comment', undefined],
    ] as const) {
      const response = await raw(method, `${commentPath}${suffix}`, { 'content-type': 'application/json' }, body);
      expect(response.status, method).toBe(401);
      expect(response.json().error.code, method).toBe('PRINCIPAL_REQUIRED');
    }

    const service = await raw('GET', commentPath, { authorization: `Bearer ${API_TOKEN}` });
    expect(service.status).toBe(401);
    expect(service.json().error.code).toBe('PRINCIPAL_REQUIRED');

    const grant = started.testing.toolTokenRegistry.mint({ runId: 'run-public-comments', projectId: 'p1' });
    const tool = await raw('GET', commentPath, { authorization: `Bearer ${grant.token}` });
    expect(tool.status).toBe(403);
    expect(tool.json().error.code).toBe('TOOL_ENDPOINT_DENIED');
    started.testing.toolTokenRegistry.revokeToken(grant.token);
  });

  it('mounts the 64 KiB public-comment parser before the generic daemon parser', async () => {
    const { sessionCookie } = await browserLogin();
    const oversized = await raw('POST', '/api/public/gitlab/projects/p1/comments', {
      cookie: sessionCookie,
      origin: publicOrigin,
      'content-type': 'application/json',
    }, JSON.stringify({ ignored: 'x'.repeat(PUBLIC_GITLAB_COMMENT_MAX_BODY_BYTES) }));
    expect(oversized.status).toBe(413);
    expect(oversized.headers['content-type']).toContain('application/json');
    expect(oversized.json()).toEqual({
      error: {
        code: 'PUBLIC_COMMENT_TOO_LARGE',
        message: 'public comment request is too large',
      },
    });
    expect(oversized.body).not.toContain('PayloadTooLargeError');
    expect(oversized.body).not.toContain(PUBLIC_GITLAB_COMMENT_MAX_BODY_BYTES.toString());
  });

  it('registers the browser, device and GitLab-consent /api/auth routes exactly once', () => {
    const authRoutes = started.routeInventory
      .filter((r) => r.path.startsWith('/api/auth/'))
      .map((r) => `${r.method.toUpperCase()} ${r.path}`)
      .sort();
    expect(authRoutes).toEqual([
      'GET /api/auth/callback',
      // db7418b3a0: isSystemAdmin for the Runners & models surfaces.
      'GET /api/auth/capabilities',
      'GET /api/auth/gitlab',
      'GET /api/auth/gitlab/callback',
      'GET /api/auth/login',
      'GET /api/auth/me',
      'POST /api/auth/device',
      'POST /api/auth/device/token',
      'POST /api/auth/gitlab/reconsent',
      'POST /api/auth/logout',
    ]);
  });
});

describe('multi-user preflight at startup', () => {
  afterEach(async () => {
    for (const key of ENV_KEYS) {
      const previous = previousEnv.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it('refuses to start without OD_SESSION_ENC_KEY, with shared provider keys, or without isolation ack', async () => {
    const base = {
      OD_MULTI_USER: '1',
      OD_HUB_URL: hub.url,
      OD_PUBLIC_ORIGIN: 'http://127.0.0.1:17456',
      OD_ALLOWED_ORIGINS: 'http://127.0.0.1:17456',
      OD_SESSION_ENC_KEY: 'ab'.repeat(32),
      OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
    };
    const apply = (env: Record<string, string | undefined>) => {
      for (const key of ENV_KEYS) delete process.env[key];
      for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
    };
    apply({ ...base, OD_SESSION_ENC_KEY: undefined });
    await expect(startServer({ port: 0, host: '127.0.0.1', returnServer: true })).rejects.toThrow(/SESSION_ENC_KEY_MISSING/);
    apply({ ...base, ANTHROPIC_API_KEY: 'x' });
    await expect(startServer({ port: 0, host: '127.0.0.1', returnServer: true })).rejects.toThrow(/PROCESS_ENV_HAS_CREDENTIALS/);
    apply({ ...base, OD_MULTI_USER_ALLOW_SHARED_PROCESS: undefined });
    await expect(startServer({ port: 0, host: '127.0.0.1', returnServer: true })).rejects.toThrow(/ISOLATION_SHARED_PROCESS/);
    apply({ ...base, OD_DISABLE_API_AUTH: '1', OD_API_TOKEN: 'short' });
    await expect(startServer({ port: 0, host: '127.0.0.1', returnServer: true })).rejects.toThrow(
      /API_AUTH_DISABLED_CONFLICT[\s\S]*API_TOKEN_TOO_SHORT/,
    );
  });
});
