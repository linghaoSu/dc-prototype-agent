// F10c invariant I8: no cookie value, bearer, authorization code, PKCE
// verifier, state nonce, encryption key, or email reaches console output or the
// api-failure journal across login / failure / logout.

import { request as httpRequest, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { clearRecentApiFailures, readRecentApiFailures } from '../../src/http/api-failure-journal.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { CONTROL_A, startFakeHub, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

const ENC_KEY = 'ef'.repeat(32);
const previousEnv = new Map<string, string | undefined>();

let hub: FakeHub;
let started: StartServerResult;
let server: Server;
let baseUrl = '';
let publicOrigin = '';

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

function setCookies(resp: Resp): string[] {
  const value = resp.headers['set-cookie'];
  return Array.isArray(value) ? value : value ? [value] : [];
}
const cookieValue = (setCookie: string) => setCookie.split(';')[0]!.split('=').slice(1).join('=');

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  hub = await startFakeHub();
  const port = await reserveTestPort();
  publicOrigin = `http://127.0.0.1:${port}`;
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.OD_MULTI_USER = '1';
  process.env.OD_HUB_URL = hub.url;
  process.env.OD_PUBLIC_ORIGIN = publicOrigin;
  process.env.OD_ALLOWED_ORIGINS = publicOrigin;
  process.env.OD_SESSION_ENC_KEY = ENC_KEY;
  process.env.OD_MULTI_USER_ALLOW_SHARED_PROCESS = '1';
  started = (await startServer({ port, host: '127.0.0.1', returnServer: true })) as StartServerResult;
  server = started.server;
  baseUrl = started.url;
});

afterAll(async () => {
  await Promise.resolve(started.shutdown());
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await hub.close();
  for (const key of ENV_KEYS) {
    const value = previousEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ENV_KEYS = [
  'OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY',
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY',
] as const;

describe('auth log redaction', () => {
  it('never logs secrets across login, failure, and logout', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'info').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    clearRecentApiFailures();

    // login → authorize → callback
    const login = await raw('GET', '/api/auth/login?next=%2Fprojects%2Fp1');
    const stateCookie = cookieValue(setCookies(login).find((c) => c.startsWith('od_login='))!);
    const authorize = new URL(login.headers.location as string);
    const state = authorize.searchParams.get('state')!;
    const challenge = authorize.searchParams.get('code_challenge')!;
    const hubResp = await fetch(authorize.toString(), { redirect: 'manual' });
    const cb = new URL(hubResp.headers.get('location')!);
    const code = cb.searchParams.get('code')!;
    const callback = await raw('GET', cb.pathname + cb.search, { cookie: `od_login=${stateCookie}` });
    expect(callback.status).toBe(302);
    const sessionCookie = cookieValue(setCookies(callback).find((c) => c.startsWith('od_session=') && !c.includes('Max-Age=0'))!);
    const exchange = hub.log.find((e) => e.path === '/api/v1/auth/browser/exchange')!;
    const verifier = (exchange.body as { code_verifier: string }).code_verifier;

    // failures: bad bearer, replayed callback, CSRF, stale cookie
    await raw('GET', '/api/projects', { authorization: `Bearer ${CONTROL_A}x` });
    await raw('GET', cb.pathname + cb.search, { cookie: `od_login=${stateCookie}` });
    await raw('POST', '/api/projects', { cookie: `od_session=${sessionCookie}`, origin: 'https://evil.example' });
    await raw('GET', '/api/projects', { cookie: 'od_session=stale-cookie-value-1234567890' });

    // logout
    const logout = await raw('POST', '/api/auth/logout', { cookie: `od_session=${sessionCookie}`, origin: publicOrigin });
    expect(logout.status).toBe(200);
    await raw('GET', '/api/projects', { cookie: `od_session=${sessionCookie}` });

    const output = lines.join('\n') + '\n' + JSON.stringify(readRecentApiFailures());
    expect(output).toContain('[auth] login_started');
    expect(output).toContain('[auth] session_created hubUserId=user-a');
    expect(output).toContain('[auth] session_revoked');
    expect(output).toContain('[auth] csrf_rejected');
    for (const secret of [sessionCookie, stateCookie, code, verifier, state, challenge, ENC_KEY, CONTROL_A, 'a@example.test', 'stale-cookie-value-1234567890', 'odc_eeee', 'odr_eeee']) {
      expect(output, `leaked ${secret.slice(0, 6)}…`).not.toContain(secret);
    }
    // The journal stores the route template, never the concrete path.
    for (const failure of readRecentApiFailures()) {
      expect(failure.path).not.toContain(code);
      expect(failure.path).not.toContain(state);
    }
  });
});
