// F10d I-I: the selector-denied and static-denied paths emit no control key,
// runtime key, cookie value, or email. Kept apart from log-redaction.test.ts so
// the F10c oracle stays byte-identical.

import { request as httpRequest, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { clearRecentApiFailures, readRecentApiFailures } from '../../src/http/api-failure-journal.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { CONTROL_A, CONTROL_B, startFakeHub, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

const ENC_KEY = 'ef'.repeat(32);
const previousEnv = new Map<string, string | undefined>();

let hub: FakeHub;
let started: StartServerResult;
let server: Server;
let baseUrl = '';
let publicOrigin = '';

type Resp = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function raw(method: string, urlPath: string, headers: Record<string, string> = {}, body?: string): Promise<Resp> {
  const target = new URL(urlPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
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
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH', 'OD_WORKSPACE_CONTEXT_SOURCE',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY',
] as const;

describe('F10d authority log redaction', () => {
  it('selector-denied and static-denied lines carry no odc_/odr_/cookie/email', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'info').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    clearRecentApiFailures();

    const login = await raw('GET', '/api/auth/login?next=%2Fprojects%2Fp1');
    const stateCookie = cookieValue(setCookies(login).find((c) => c.startsWith('od_login='))!);
    const hubResp = await fetch(login.headers.location as string, { redirect: 'manual' });
    const cb = new URL(hubResp.headers.get('location')!);
    const callback = await raw('GET', cb.pathname + cb.search, { cookie: `od_login=${stateCookie}` });
    const sessionCookie = cookieValue(setCookies(callback).find((c) => c.startsWith('od_session=') && !c.includes('Max-Age=0'))!);

    // selector denials: not_member, incomplete, conflict, invalid
    const asB = { authorization: `Bearer ${CONTROL_B}`, 'content-type': 'application/json' };
    await raw('GET', '/api/workspace/context', { ...asB, 'x-od-workspace-id': 'uuser-a', 'x-od-workspace-member-id': 'mem-user-a' });
    await raw('GET', '/api/workspace/context', { ...asB, 'x-od-workspace-id': 'uuser-b' });
    await raw('GET', '/api/workspace/context?workspaceId=x&workspaceMemberId=y', { ...asB, 'x-od-workspace-id': 'uuser-b', 'x-od-workspace-member-id': 'mem-user-b' });
    await raw('GET', '/api/workspace/context', { ...asB, 'x-od-workspace-id': 'bad id!', 'x-od-workspace-member-id': 'mem-user-b' });
    // cookie principal naming a foreign pair
    await raw('GET', '/api/workspace/context', { cookie: `od_session=${sessionCookie}`, 'x-od-workspace-id': 'uuser-b', 'x-od-workspace-member-id': 'mem-user-b' });

    // static denials
    const saved = await raw('POST', '/api/artifacts/save', { authorization: `Bearer ${CONTROL_A}`, 'content-type': 'application/json' }, JSON.stringify({ title: 'x', html: '<p>x</p>' }));
    const { url } = JSON.parse(saved.body);
    await raw('GET', url, asB);
    await raw('GET', url);
    await raw('GET', url, { cookie: `od_session=${sessionCookie}` });
    await raw('GET', '/artifacts/legacy/index.html', asB);

    const output = lines.join('\n') + '\n' + JSON.stringify(readRecentApiFailures());
    expect(output).toMatch(/\[authority\] workspace_selector_denied principal=user-b identityKey=[0-9a-f]{12} method=GET path=\/workspace\/context reason=not_member/);
    expect(output).toMatch(/reason=incomplete/);
    expect(output).toMatch(/reason=conflict/);
    expect(output).toMatch(/reason=invalid/);
    expect(output).toMatch(/\[authority\] static_denied mount=\/artifacts principal=user-b reason=foreign_tenant/);
    expect(output).toMatch(/\[authority\] static_denied mount=\/artifacts principal=none reason=unauthenticated/);
    expect(output).toMatch(/\[authority\] static_denied mount=\/artifacts principal=user-b reason=legacy/);
    for (const secret of [sessionCookie, stateCookie, ENC_KEY, CONTROL_A, CONTROL_B, 'odc_', 'odr_', 'a@example.test', 'b@example.test', '@']) {
      expect(output, `leaked ${secret.slice(0, 6)}…`).not.toContain(secret);
    }
  });
});
