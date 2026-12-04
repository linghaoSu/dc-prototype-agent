// #71 — on a multi-user daemon a preview scope held by a signed-in user
// survives a restart, and keeps its holder binding while doing so. The row
// stores only the cookie session id; the restarted daemon rebuilds the holder
// from the encrypted session, so the first load after the restart re-checks
// the holder's access with that session's own key — and a holder who lost
// access in the meantime is refused exactly as before the restart.
//
// A bearer-key (CLI) holder has no stored credential to rebuild from, so its
// scope stays memory-only, as before #71.

import { request as httpRequest, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { identityKeyForControlKey } from '../../src/auth/principal.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import {
  CONTROL_A,
  SESSION_CONTROL_A,
  personalRowFor,
  startFakeHub,
  type DirectoryRow,
  type FakeHub,
} from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

const API_TOKEN = 'service-token-' + 's'.repeat(32);
const ENV_KEYS = [
  'OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY',
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_BIND_HOST', 'OD_DATA_DIR',
  'OD_DISABLE_API_AUTH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT',
] as const;
const previousEnv = new Map<string, string | undefined>();

const teamRow = (memberId: string): DirectoryRow => ({
  workspaceId: 'team-t',
  workspaceName: 'Team T',
  workspaceType: 'team',
  workspaceMemberId: memberId,
  role: 'admin',
  gitlabAccessLevel: 40 as const,
  memberStatus: 'active',
  lifecycleState: 'active',
});

let hub: FakeHub;
let started: StartServerResult | null = null;
let baseUrl = '';
let staticDir: string;
let dataDir: string;
let port = 0;

type Resp = { status: number; body: string; json: () => any; headers: Record<string, string | string[] | undefined> };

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
          resolve({ status: res.statusCode ?? 0, body: text, json: () => JSON.parse(text), headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const teamPairA = { 'x-od-workspace-id': 'team-t', 'x-od-workspace-member-id': 'memA-T' };
const asA = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${CONTROL_A}`, 'content-type': 'application/json', ...extra });

function setCookies(resp: Resp): string[] {
  const value = resp.headers['set-cookie'];
  return Array.isArray(value) ? value : value ? [value] : [];
}

function cookieValue(setCookie: string): string {
  return setCookie.split(';')[0]!.split('=').slice(1).join('=');
}

/** login → (fake) hub authorize → callback; returns the `od_session` cookie pair for user-a. */
async function browserLogin(): Promise<string> {
  const loginResp = await raw('GET', `/api/auth/login?next=${encodeURIComponent('/')}`);
  expect(loginResp.status).toBe(302);
  const stateCookie = setCookies(loginResp).find((c) => c.startsWith('od_login='))!;
  const hubResp = await fetch(new URL(loginResp.headers.location as string).toString(), { redirect: 'manual' });
  const callbackUrl = new URL(hubResp.headers.get('location')!);
  const callbackResp = await raw('GET', callbackUrl.pathname + callbackUrl.search, { cookie: `od_login=${cookieValue(stateCookie)}` });
  const session = setCookies(callbackResp).find((c) => c.startsWith('od_session=') && !c.includes('Max-Age=0'));
  expect(session).toBeTruthy();
  return `od_session=${cookieValue(session!)}`;
}

async function boot(): Promise<void> {
  process.env.OD_MULTI_USER = '1';
  process.env.OD_HUB_URL = hub.url;
  process.env.OD_PUBLIC_ORIGIN = `http://127.0.0.1:${port}`;
  process.env.OD_ALLOWED_ORIGINS = `http://127.0.0.1:${port}`;
  process.env.OD_SESSION_ENC_KEY = 'cd'.repeat(32);
  process.env.OD_MULTI_USER_ALLOW_SHARED_PROCESS = '1';
  process.env.OD_PRINCIPAL_CACHE_MS = '60000';
  process.env.OD_API_TOKEN = API_TOKEN;
  process.env.OD_DATA_DIR = dataDir;
  started = (await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir })) as StartServerResult;
  baseUrl = started.url;
}

async function shutdown(): Promise<void> {
  const current = started;
  started = null;
  if (!current) return;
  await Promise.resolve(current.shutdown());
  current.server.closeAllConnections?.();
  await new Promise<void>((resolve) => current.server.close(() => resolve()));
}

/** A team project created by A (bearer) with a page and its stylesheet. */
async function teamProject(id: string): Promise<void> {
  expect((await raw('POST', '/api/projects', asA(teamPairA), JSON.stringify({ id, name: `restart ${id}` }))).status).toBe(200);
  for (const [name, content] of [
    ['index.html', '<!doctype html><link rel="stylesheet" href="style.css"><h1>secret</h1>'],
    ['style.css', 'h1 { color: teal; }'],
  ] as const) {
    expect((await raw('POST', `/api/projects/${id}/files`, asA(teamPairA), JSON.stringify({ name, content }))).status).toBe(200);
  }
}

async function mintRoot(id: string, auth: Record<string, string>): Promise<string> {
  const minted = await raw('GET', `/api/projects/${id}/preview-url?file=index.html`, { ...auth, ...teamPairA });
  expect(minted.status, minted.body).toBe(200);
  return /^(\/api\/projects\/[^/]+\/preview\/[^/]+\/)/u.exec(minted.json().url as string)![1]!;
}

/** No scope behind the path: the authenticated route answers instead (a cookie-less load is 401), never the file. */
function expectGone(resp: Resp): void {
  expect([401, 404]).toContain(resp.status);
  expect(resp.body).not.toContain('teal');
}

const sessionKeyChecks = () => hub.log.filter((entry) => entry.keyTail === SESSION_CONTROL_A.slice(-4)).length;

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_DISABLE_API_AUTH', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT']) {
    delete process.env[key];
  }
  hub = await startFakeHub();
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-preview-restart-static-'));
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><div>shell</div>');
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

describe('preview scopes across a multi-user daemon restart (#71)', () => {
  beforeEach(async () => {
    hub.log.length = 0;
    hub.meMode = 'ok';
    hub.authorizeUserId = 'user-a';
    hub.keys.set(CONTROL_A, { userId: 'user-a', email: 'a@example.test' });
    hub.directories.clear();
    hub.directories.set('user-a', [personalRowFor('user-a'), teamRow('memA-T')]);
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'od-preview-restart-data-'));
    port = await reserveTestPort();
    await boot();
  });

  afterEach(async () => {
    await shutdown();
    rmSync(dataDir, { force: true, recursive: true });
  });

  it('a cookie holder\'s scope serves after the restart, re-checked with the restored session\'s key, and renews', async () => {
    await teamProject('restart-cookie');
    const cookie = await browserLogin();
    const root = await mintRoot('restart-cookie', { cookie });
    expect((await raw('GET', `${root}style.css`)).status).toBe(200);

    await shutdown();
    await boot();

    const checksBefore = sessionKeyChecks();
    const style = await raw('GET', `${root}style.css`);
    expect(style.status, style.body).toBe(200);
    expect(style.body).toContain('teal');
    // Never re-checked by this process: the first load asked the hub with the session's own key.
    expect(sessionKeyChecks()).toBeGreaterThan(checksBefore);
    const page = await raw('GET', `${root}index.html`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('secret');

    const renewed = await raw('POST', `${root}renew`, { cookie, origin: `http://127.0.0.1:${port}`, ...teamPairA, 'x-od-preview-scope-renewal': '1' });
    expect(renewed.status, renewed.body).toBe(200);
    expect(typeof renewed.json().expiresAt).toBe('number');
  });

  it('a holder removed from the team while the daemon was down is refused after the restart', async () => {
    await teamProject('restart-removed');
    const cookie = await browserLogin();
    const root = await mintRoot('restart-removed', { cookie });

    await shutdown();
    hub.directories.set('user-a', [personalRowFor('user-a')]);
    await boot();
    started!.testing.workspaceAuthorities.evict(identityKeyForControlKey(SESSION_CONTROL_A));

    const page = await raw('GET', `${root}index.html`);
    expect(page.status).toBe(403);
    expect(page.body).not.toContain('secret');
  });

  it('a holder who logged out before the restart does not get the scope back', async () => {
    await teamProject('restart-logout');
    const cookie = await browserLogin();
    const root = await mintRoot('restart-logout', { cookie });
    const logout = await raw('POST', '/api/auth/logout', { cookie, origin: `http://127.0.0.1:${port}` });
    expect([200, 204, 302]).toContain(logout.status);

    await shutdown();
    await boot();

    expectGone(await raw('GET', `${root}style.css`));
  });

  it('a bearer-key holder\'s scope stays memory-only: gone after the restart, as before #71', async () => {
    await teamProject('restart-bearer');
    const root = await mintRoot('restart-bearer', asA());
    expect((await raw('GET', `${root}style.css`)).status).toBe(200);

    await shutdown();
    await boot();

    expectGone(await raw('GET', `${root}style.css`));
  });
});
