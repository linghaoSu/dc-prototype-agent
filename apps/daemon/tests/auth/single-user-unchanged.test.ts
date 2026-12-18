// F10c invariant I1: with OD_MULTI_USER unset the daemon behaves exactly as
// before — loopback bypass, Basic auth, API_TOKEN_REQUIRED + WWW-Authenticate —
// and the only observable additions are the four /api/auth routes.

import { request as httpRequest, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startServer, type StartServerResult } from '../../src/server.js';
const previous = new Map<string, string | undefined>();

let started: StartServerResult | undefined;
let server: Server | undefined;
let baseUrl = '';

function makeConnectionsAppearNonLoopback(target: Server): void {
  target.prependListener('connection', (socket) => {
    Object.defineProperty(socket, 'remoteAddress', { configurable: true, value: '172.18.0.1' });
  });
}

type Resp = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function raw(method: string, urlPath: string, headers: Record<string, string> = {}): Promise<Resp> {
  const target = new URL(urlPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

afterEach(async () => {
  if (started) await Promise.resolve(started.shutdown());
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  started = undefined;
  server = undefined;
  for (const key of ENV_KEYS) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function boot(): Promise<void> {
  started = (await startServer({ port: 0, host: '127.0.0.1', returnServer: true })) as StartServerResult;
  server = started.server;
  baseUrl = started.url;
}

const ENV_KEYS = ['OD_MULTI_USER', 'OD_API_TOKEN', 'OD_BIND_HOST', 'OD_DISABLE_API_AUTH', 'OD_HUB_URL', 'OD_HUB_CONTROL_KEY'] as const;

describe('single-user mode is unchanged by the F10c principal layer', () => {
  it('keeps API_TOKEN_REQUIRED + Basic challenge, loopback bypass, Basic acceptance; ignores od_session', async () => {
    process.env.OD_API_TOKEN = 'secret-test-token';
    await boot();

    const loopback = await raw('GET', '/api/plugins', { connection: 'close' });
    expect(loopback.status).toBe(200);

    makeConnectionsAppearNonLoopback(server!);
    const denied = await raw('GET', '/api/plugins');
    expect(denied.status).toBe(401);
    expect(denied.headers['www-authenticate']).toBe('Basic realm="Design Loom", charset="UTF-8"');
    expect(JSON.parse(denied.body).error.code).toBe('API_TOKEN_REQUIRED');

    const basic = Buffer.from('open-design:secret-test-token').toString('base64');
    const viaBasic = await raw('GET', '/api/plugins', { authorization: `Basic ${basic}` });
    expect(viaBasic.status).toBe(200);

    const withCookie = await raw('GET', '/api/plugins', { cookie: 'od_session=anything' });
    expect(withCookie.status).toBe(401);
    expect(JSON.parse(withCookie.body).error.code).toBe('API_TOKEN_REQUIRED');
    expect(withCookie.headers['set-cookie']).toBeUndefined();
  });

  it('exposes the static local /api/auth/me and 404s the browser-login routes', async () => {
    await boot();
    const me = await raw('GET', '/api/auth/me');
    expect(me.status).toBe(200);
    expect(JSON.parse(me.body)).toEqual({
      principal: { kind: 'local-implicit' },
      mode: 'local',
      isolation: { kind: 'process', sharedProcessAcknowledged: true },
      hubOrigin: null,
      loginPath: '/api/auth/login',
    });
    expect(me.headers['cache-control']).toBe('no-store');

    const login = await raw('GET', '/api/auth/login?next=%2F');
    expect(login.status).toBe(404);
    expect(login.headers.location).toBeUndefined();
    expect(JSON.parse(login.body).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');

    const callback = await raw('GET', '/api/auth/callback?code=x&state=y');
    expect(callback.status).toBe(404);
    const logout = await raw('POST', '/api/auth/logout');
    expect(logout.status).toBe(404);
    expect(JSON.parse(logout.body).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    for (const path of ['/api/auth/device', '/api/auth/device/token']) {
      const device = await raw('POST', path, { 'content-type': 'application/json' });
      expect(device.status).toBe(404);
      expect(JSON.parse(device.body).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    }

    // F14a A7: the GitLab consent surface is multi-user only.
    const gitlab = await raw('GET', '/api/auth/gitlab');
    expect(gitlab.status).toBe(404);
    expect(JSON.parse(gitlab.body).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    const reconsent = await raw('POST', '/api/auth/gitlab/reconsent');
    expect(reconsent.status).toBe(404);
    expect(JSON.parse(reconsent.body).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    const gitlabCallback = await raw('GET', '/api/auth/gitlab/callback?reconsent=ok');
    expect(gitlabCallback.status).toBe(404);

    // Device routes retain the same local-mode 404 boundary as browser login.
    const authRoutes = started!.routeInventory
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

    // F14b: Workspace/GitLab routes exist in single-user mode but answer 404 NOT_AVAILABLE_IN_LOCAL_MODE.
    const f14b = started!.routeInventory
      .filter((r) => r.path === '/api/workspaces' || r.path === '/api/workspaces/:workspaceId/settings' || r.path === '/api/gitlab/groups')
      .map((r) => `${r.method.toUpperCase()} ${r.path}`)
      .sort();
    expect(f14b).toEqual(['GET /api/gitlab/groups', 'GET /api/workspaces/:workspaceId/settings', 'POST /api/workspaces', 'PUT /api/workspaces/:workspaceId/settings']);
    for (const [method, path] of [['GET', '/api/workspaces/g1/settings'], ['PUT', '/api/workspaces/g1/settings'], ['GET', '/api/gitlab/groups'], ['POST', '/api/workspaces']] as const) {
      const resp = await raw(method, path, method === 'PUT' ? { 'content-type': 'application/json' } : {});
      expect(resp.status).toBe(404);
      expect(JSON.parse(resp.body).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    }
  });

  it('reports only the configured native Hub origin through the local authority without changing the principal', async () => {
    process.env.OD_HUB_URL = 'http://127.0.0.1:1';
    process.env.OD_HUB_CONTROL_KEY = 'odc_' + 'l'.repeat(40);
    await boot();
    const response = await raw('GET', '/api/auth/me');
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body);
    expect(body).toMatchObject({ principal: { kind: 'local-implicit' }, mode: 'local', hubOrigin: 'http://127.0.0.1:1' });
    expect(response.body).not.toContain(process.env.OD_HUB_CONTROL_KEY);
  });
});
