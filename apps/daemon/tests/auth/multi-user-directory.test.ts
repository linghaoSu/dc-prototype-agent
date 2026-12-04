// F10d — per-principal directory/selector layer, exercised end-to-end against
// a real `startServer` in multi-user mode with the in-process fake hub serving
// `GET /api/v1/workspaces` per control key. Same harness shape as
// multi-user-middleware.test.ts (kept separate so that F10c oracle stays
// unedited).

import { request as httpRequest, type Server } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { identityKeyForControlKey } from '../../src/auth/principal.js';
import { ensureWorkspaceProject, getWorkspaceProjectByProjectId, insertProject, openDatabase } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { CONTROL_A, CONTROL_B, personalRowFor, startFakeHub, type DirectoryRow, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';
const previousEnv = new Map<string, string | undefined>();
const API_TOKEN = 'service-token-' + 's'.repeat(32);

const TEAM: DirectoryRow = {
  workspaceId: 'team-t',
  workspaceName: 'Team T',
  workspaceType: 'team',
  workspaceMemberId: 'memA-T',
  role: 'admin',
  gitlabAccessLevel: 40 as const,
  memberStatus: 'active',
  lifecycleState: 'active',
};

let hub: FakeHub;
let started: StartServerResult;
let server: Server;
let baseUrl = '';
let staticDir: string;
let publicOrigin: string;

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
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json: () => JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const asA = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${CONTROL_A}`, 'content-type': 'application/json', ...extra });
const asB = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${CONTROL_B}`, 'content-type': 'application/json', ...extra });
const asService = () => ({ authorization: `Bearer ${API_TOKEN}`, 'content-type': 'application/json' });

function setCookies(resp: Resp): string[] {
  const value = resp.headers['set-cookie'];
  return Array.isArray(value) ? value : value ? [value] : [];
}
function cookieValue(setCookie: string): string {
  return setCookie.split(';')[0]!.split('=').slice(1).join('=');
}
async function browserLogin(): Promise<{ sessionCookie: string; controlKey: string }> {
  const loginResp = await raw('GET', `/api/auth/login?next=${encodeURIComponent('/projects/p1')}`);
  const stateCookie = setCookies(loginResp).find((c) => c.startsWith('od_login='))!;
  const hubResp = await fetch(loginResp.headers.location as string, { redirect: 'manual' });
  const callbackUrl = new URL(hubResp.headers.get('location')!);
  const callbackResp = await raw('GET', callbackUrl.pathname + callbackUrl.search, { cookie: `od_login=${cookieValue(stateCookie)}` });
  const session = setCookies(callbackResp).find((c) => c.startsWith('od_session=') && !c.includes('Max-Age=0'))!;
  return { sessionCookie: `od_session=${cookieValue(session)}`, controlKey: 'odc_' + 'e'.repeat(40) };
}

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  hub = await startFakeHub();
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-multi-user-dir-static-'));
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

async function stop(): Promise<void> {
  if (started) await Promise.resolve(started.shutdown());
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
}

const dataDir = () => process.env.OD_DATA_DIR!;
const db = () => openDatabase(dataDir(), { dataDir: dataDir() });

function seedLegacyProject(id: string): void {
  const now = Date.now();
  insertProject(db(), { id, name: `legacy ${id}`, createdAt: now, updatedAt: now });
}

const ENV_KEYS = [
  'OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY',
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_BIND_HOST',
  'OD_DISABLE_API_AUTH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT',
] as const;

async function boot(): Promise<void> {
  const port = await reserveTestPort();
  publicOrigin = `http://127.0.0.1:${port}`;
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_DISABLE_API_AUTH', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT']) {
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
  started = (await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir })) as StartServerResult;
  server = started.server;
  baseUrl = started.url;
}

describe('multi-user per-principal directory + selector (F10d)', () => {
  beforeEach(async () => {
    hub.log.length = 0;
    hub.meMode = 'ok';
    hub.keys.set(CONTROL_A, { userId: 'user-a', email: 'a@example.test' });
    hub.keys.set(CONTROL_B, { userId: 'user-b', email: 'b@example.test' });
    hub.directories.clear();
    hub.directories.set('user-a', [personalRowFor('user-a'), TEAM]);
    await boot();
  });

  afterEach(async () => {
    await stop();
  });

  it('startup makes no hub directory call; the singleton is signed out', () => {
    expect(hub.log.filter((e) => e.path === '/api/v1/workspaces')).toEqual([]);
    expect(started.testing.workspaceAuthorities.singleton.nativeHubSession()).toBeNull();
    expect(started.testing.workspaceAuthorities.size()).toBe(0);
  });

  it('headerless create binds to the personal workspace; PATCH across tenants is denied', async () => {
    const created = await raw('POST', '/api/projects', asA(), JSON.stringify({ id: 'proj-a-1', name: 'A one' }));
    expect(created.status).toBe(200);
    const scope = await raw('GET', '/api/projects/proj-a-1/workspace-scope', asA());
    expect(scope.status).toBe(200);
    expect(scope.json().scope).toMatchObject({ workspaceId: 'uuser-a' });
    const row = getWorkspaceProjectByProjectId(db(), 'proj-a-1');
    expect(row).toMatchObject({ workspaceId: 'uuser-a', createdByWorkspaceMemberId: 'mem-user-a' });

    // B with A's pair → selector denies; B headerless → project authz denies.
    const foreign = await raw('PATCH', '/api/projects/proj-a-1', asB({ 'x-od-workspace-id': 'uuser-a', 'x-od-workspace-member-id': 'mem-user-a' }), JSON.stringify({ name: 'stolen' }));
    expect(foreign.status).toBe(403);
    expect(foreign.json().error.code).toBe('WORKSPACE_ACCESS_DENIED');
    const headerless = await raw('PATCH', '/api/projects/proj-a-1', asB(), JSON.stringify({ name: 'stolen' }));
    expect(headerless.status).toBe(403);
    expect(headerless.json().error.code).toBe('WORKSPACE_PROJECT_PERMISSION_DENIED');
    const still = await raw('GET', '/api/projects/proj-a-1', asA());
    expect(still.status).toBe(200);
    expect(still.json().name ?? still.json().project?.name).toBe('A one');

    // Each user's hub directory reads carried only their own key.
    for (const entry of hub.log.filter((e) => e.path === '/api/v1/workspaces')) {
      expect(entry.keyTail).not.toBeNull();
    }
    const tails = new Set(hub.log.filter((e) => e.path === '/api/v1/workspaces').map((e) => e.keyTail));
    expect(tails).toEqual(new Set([CONTROL_A.slice(-4), CONTROL_B.slice(-4)]));
  });

  it('legacy unbound projects are nobody\'s: not listed, 404 on read, 403 on mutation, never adopted', async () => {
    seedLegacyProject('legacy-1');
    const list = await raw('GET', '/api/projects', asA());
    expect(list.status).toBe(200);
    expect(list.json()).toEqual({ projects: [] });
    const read = await raw('GET', '/api/projects/legacy-1', asA());
    expect(read.status).toBe(404);
    const patch = await raw('PATCH', '/api/projects/legacy-1', asA(), JSON.stringify({ name: 'mine now' }));
    expect(patch.status).toBe(403);
    const personalList = await raw('GET', '/api/workspaces/uuser-a/projects', asA());
    expect(personalList.status).toBe(200);
    expect(getWorkspaceProjectByProjectId(db(), 'legacy-1')).toBeFalsy();
  });

  it('PUT /api/workspace/context → 403 NOT_AVAILABLE_IN_MULTI_USER', async () => {
    const resp = await raw('PUT', '/api/workspace/context', asA(), JSON.stringify({ workspaceId: 'x' }));
    expect(resp.status).toBe(403);
    expect(resp.json().error.code).toBe('NOT_AVAILABLE_IN_MULTI_USER');
    expect(resp.headers['cache-control']).toBe('no-store');
  });

  it('active-workspace pin is per principal; client-asserted type is overwritten', async () => {
    const pin = await raw('PUT', '/api/workspace/active', asA(), JSON.stringify({ workspaceId: 'team-t', workspaceMemberId: 'memA-T' }));
    expect(pin.status).toBe(200);
    expect(pin.json().activeWorkspaceId).toBe('team-t');
    const dirB = await raw('GET', '/api/workspace/directory', asB());
    expect(dirB.status).toBe(200);
    expect(dirB.json().activeWorkspaceId).toBe('uuser-b');
    expect(dirB.json().items.map((i: DirectoryRow) => i.workspaceId)).toEqual(['uuser-b']);
    const dirA = await raw('GET', '/api/workspace/directory', asA());
    expect(dirA.json().activeWorkspaceId).toBe('team-t');
    const ctx = await raw('GET', '/api/workspace/context', asB({ 'x-od-workspace-type': 'team', 'x-od-workspace-role': 'owner' }));
    expect(ctx.status).toBe(200);
    expect(ctx.json().context).toMatchObject({ workspaceId: 'uuser-b', workspaceType: 'personal' });
  });

  it('/frames stays anonymous; /artifacts is partitioned per hub user', async () => {
    const frame = await raw('GET', '/frames/iphone-15-pro.html');
    expect([200, 404]).toContain(frame.status); // asset may be absent in a bare checkout; never 401/302
    expect(frame.status).not.toBe(401);

    const saved = await raw('POST', '/api/artifacts/save', asA(), JSON.stringify({ title: 'deck', html: '<!doctype html><h1>A</h1>' }));
    expect(saved.status).toBe(200);
    const { url, path: file } = saved.json();
    expect(url).toMatch(/^\/artifacts\/users\/user-a\/[^/]+\/index\.html$/);
    expect(file.startsWith(path.join(dataDir(), 'artifacts', 'users', 'user-a'))).toBe(true);
    expect(existsSync(file)).toBe(true);

    expect((await raw('GET', url, asA())).status).toBe(200);
    expect((await raw('GET', url, asB())).status).toBe(404);
    const anon = await raw('GET', url);
    expect(anon.status).toBe(401);
    const anonHtml = await raw('GET', url, { accept: 'text/html' });
    expect(anonHtml.status).toBe(302);
    expect(String(anonHtml.headers.location)).toMatch(/^\/api\/auth\/login\?next=/);
    expect((await raw('GET', '/artifacts/x/index.html', asA())).status).toBe(404);
    expect((await raw('GET', url, asService())).status).toBe(404);
    expect((await raw('POST', '/api/artifacts/save', asService(), JSON.stringify({ title: 'x', html: '<p>x</p>' }))).status).toBe(403);
  });

  it('OD_API_TOKEN service principal: empty directory, 403 on workspace-scoped mutation', async () => {
    const dir = await raw('GET', '/api/workspace/directory', asService());
    expect(dir.status).toBe(200);
    expect(dir.json().items).toEqual([]);
    const created = await raw('POST', '/api/projects', asA(), JSON.stringify({ id: 'proj-a-2', name: 'A two' }));
    expect(created.status).toBe(200);
    const patch = await raw('PATCH', '/api/projects/proj-a-2', asService(), JSON.stringify({ name: 'svc' }));
    expect(patch.status).toBe(403);
  });

  it('selector denials: incomplete pair, foreign pair, directory outage (per partition)', async () => {
    const half = await raw('GET', '/api/workspace/directory', asA({ 'x-od-workspace-id': 'uuser-a' }));
    expect(half.status).toBe(400);
    expect(half.json().error.code).toBe('WORKSPACE_CONTEXT_INCOMPLETE');
    // Syntax denials never read the directory.
    expect(hub.log.filter((e) => e.path === '/api/v1/workspaces')).toEqual([]);

    // B has no lease yet: a hub outage on B's first read is a 503 for B only.
    hub.directories.set('user-b', null);
    const outage = await raw('GET', '/api/workspace/directory', asB());
    expect(outage.status).toBe(503);
    expect(outage.json().error.code).toBe('WORKSPACE_AUTHORITY_UNAVAILABLE');
    expect(outage.json().error.details).toEqual({ retryable: true });
    expect((await raw('GET', '/api/workspace/directory', asA())).status).toBe(200);

    // A foreign pair is denied from A's (healthy) partition regardless.
    const foreign = await raw('GET', '/api/workspace/context', asA({ 'x-od-workspace-id': 'uuser-b', 'x-od-workspace-member-id': 'mem-user-b' }));
    expect(foreign.status).toBe(403);
    expect(foreign.json().error.code).toBe('WORKSPACE_ACCESS_DENIED');
    // A's successful read seeded a lease; a hub outage now is absorbed by it.
    hub.directories.set('user-a', null);
    expect((await raw('GET', '/api/workspace/directory', asA())).status).toBe(200);
  });

  it('logout evicts the principal\'s authority partition', async () => {
    const { sessionCookie, controlKey } = await browserLogin();
    const identityKey = identityKeyForControlKey(controlKey);
    const me = await raw('GET', '/api/workspace/directory', { cookie: sessionCookie });
    expect(me.status).toBe(200);
    expect(started.testing.workspaceAuthorities.forIdentityKey(identityKey)).not.toBeNull();
    const logout = await raw('POST', '/api/auth/logout', { cookie: sessionCookie, origin: publicOrigin });
    expect(logout.status).toBe(200);
    expect(started.testing.workspaceAuthorities.forIdentityKey(identityKey)).toBeNull();
    // Bearer path too.
    await raw('GET', '/api/workspace/directory', asB());
    expect(started.testing.workspaceAuthorities.forIdentityKey(identityKeyForControlKey(CONTROL_B))).not.toBeNull();
    const bearerLogout = await raw('POST', '/api/auth/logout', asB());
    expect(bearerLogout.status).toBe(200);
    expect(started.testing.workspaceAuthorities.forIdentityKey(identityKeyForControlKey(CONTROL_B))).toBeNull();
  });
});

function multipart(fields: Record<string, string>, file: { field: string; name: string; content: string }): { body: string; contentType: string } {
  const boundary = 'odf10d' + Math.random().toString(16).slice(2);
  let body = '';
  for (const [name, value] of Object.entries(fields)) {
    body += `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  body += `--${boundary}\r\ncontent-disposition: form-data; name="${file.field}"; filename="${file.name}"\r\ncontent-type: text/plain\r\n\r\n${file.content}\r\n--${boundary}--\r\n`;
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

describe('F10d review must-fixes (multi-user)', () => {
  let warnings: string[] = [];
  let warnSpy!: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    hub.log.length = 0;
    hub.meMode = 'ok';
    hub.keys.set(CONTROL_A, { userId: 'user-a', email: 'a@example.test' });
    hub.keys.set(CONTROL_B, { userId: 'user-b', email: 'b@example.test' });
    hub.directories.clear();
    hub.directories.set('user-a', [personalRowFor('user-a'), TEAM]);
    warnings = [];
    warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });
    await boot();
  });

  afterEach(async () => {
    warnSpy.mockRestore();
    await stop();
  });

  it('(2) unbound legacy projects are never adopted by move / batch-move / batch-delete', async () => {
    seedLegacyProject('legacy-2');
    const move = await raw('POST', '/api/workspaces/uuser-a/projects/legacy-2/move', asA(), JSON.stringify({ visibility: 'personal' }));
    expect([403, 404]).toContain(move.status);
    expect(getWorkspaceProjectByProjectId(db(), 'legacy-2')).toBeFalsy();
    const batchMove = await raw('POST', '/api/workspaces/uuser-a/projects/batch-move', asA(), JSON.stringify({ projectIds: ['legacy-2'], visibility: 'personal' }));
    expect([403, 404]).toContain(batchMove.status);
    expect(getWorkspaceProjectByProjectId(db(), 'legacy-2')).toBeFalsy();
    const batchDelete = await raw('POST', '/api/workspaces/uuser-a/projects/batch-delete', asA(), JSON.stringify({ projectIds: ['legacy-2'] }));
    expect([403, 404]).toContain(batchDelete.status);
    expect(getWorkspaceProjectByProjectId(db(), 'legacy-2')).toBeFalsy();
    // Duplicate of an unbound project must not claim it either.
    const dup = await raw('POST', '/api/projects/legacy-2/duplicate', asA(), '{}');
    expect([403, 404]).toContain(dup.status);
    expect(getWorkspaceProjectByProjectId(db(), 'legacy-2')).toBeFalsy();
    expect((await raw('GET', '/api/projects/legacy-2', asA())).status).toBe(404);
  });

  it('(4) multipart routes keep the request principal (no singleton escape after multer)', async () => {
    const created = await raw('POST', '/api/projects', asA(), JSON.stringify({ id: 'proj-up-1', name: 'Up' }));
    expect(created.status).toBe(200);
    warnings.length = 0;
    const part = multipart({ name: 'notes.txt' }, { field: 'file', name: 'notes.txt', content: 'hello' });
    const upload = await raw('POST', '/api/projects/proj-up-1/files', asA({ 'content-type': part.contentType }), part.body);
    expect(upload.status).toBe(200);
    const generic = multipart({}, { field: 'images', name: 'a.png', content: 'png' });
    const uploaded = await raw('POST', '/api/upload', asA({ 'content-type': generic.contentType }), generic.body);
    expect(uploaded.status).toBe(200);
    expect(warnings.filter((w) => w.includes('singleton_used_in_multi_user'))).toEqual([]);
    // B may not write into A's project through the multipart route either.
    const foreign = await raw('POST', '/api/projects/proj-up-1/files', asB({ 'content-type': part.contentType }), part.body);
    expect(foreign.status).toBe(403);
  });

  it('(5) a logged-out cookie principal cannot rebuild its partition from a stale timer closure', async () => {
    const { sessionCookie, controlKey } = await browserLogin();
    const identityKey = identityKeyForControlKey(controlKey);
    expect((await raw('GET', '/api/workspace/directory', { cookie: sessionCookie })).status).toBe(200);
    const live = started.testing.workspaceAuthorities.forIdentityKey(identityKey);
    expect(live).not.toBeNull();
    const { boundPrincipalOf } = await import('../../src/collab/workspace-authority-registry.js');
    const frozen = boundPrincipalOf(live!)!;
    expect(frozen.kind).toBe('user');
    // Before logout, `for(frozen)` is the live partition.
    expect(started.testing.workspaceAuthorities.for(frozen)).toBe(live);
    const logout = await raw('POST', '/api/auth/logout', { cookie: sessionCookie, origin: publicOrigin });
    expect(logout.status).toBe(200);
    expect(started.testing.workspaceAuthorities.forIdentityKey(identityKey)).toBeNull();
    // A timer that captured `frozen` now resolves to the signed-out singleton.
    const after = started.testing.workspaceAuthorities.for(frozen);
    expect(after).toBe(started.testing.workspaceAuthorities.singleton);
    expect(started.testing.workspaceAuthorities.forIdentityKey(identityKey)).toBeNull();
    const before = hub.log.filter((e) => e.path === '/api/v1/workspaces' && e.keyTail === controlKey.slice(-4)).length;
    await after.directory.read();
    expect(hub.log.filter((e) => e.path === '/api/v1/workspaces' && e.keyTail === controlKey.slice(-4)).length).toBe(before);
  });

  it('(#12) startup with a team-shared project never reads the signed-out singleton (publish watcher)', async () => {
    // A materialized, team-bound, non-GitLab project already on disk: the CAS
    // publish watcher's first reconcile runs synchronously inside startServer,
    // with no request principal, and used to ask the daemon-global directory
    // whether "this daemon's member" owns it.
    seedLegacyProject('team-shared-1');
    ensureWorkspaceProject(db(), {
      projectId: 'team-shared-1',
      workspaceId: TEAM.workspaceId,
      visibility: 'team',
      createdByWorkspaceMemberId: TEAM.workspaceMemberId,
      syncState: 'synced',
    });
    await stop();
    warnings.length = 0;
    hub.log.length = 0;
    await boot();
    expect(warnings.filter((w) => w.includes('singleton_used_in_multi_user'))).toEqual([]);
    expect(hub.log.filter((e) => e.path === '/api/v1/workspaces')).toEqual([]);
  });

  it('(11) a service principal claiming a workspace pair on create → 403 WORKSPACE_ACCESS_DENIED', async () => {
    const resp = await raw('POST', '/api/projects', { ...asService(), 'x-od-workspace-id': 'uuser-a', 'x-od-workspace-member-id': 'mem-user-a' }, JSON.stringify({ id: 'proj-svc-1', name: 'svc' }));
    expect(resp.status).toBe(403);
    expect(resp.json().error.code).toBe('WORKSPACE_ACCESS_DENIED');
    expect(getWorkspaceProjectByProjectId(db(), 'proj-svc-1')).toBeFalsy();
    // A service principal forging A's pair on a bound project is also refused.
    expect((await raw('POST', '/api/projects', asA(), JSON.stringify({ id: 'proj-a-3', name: 'A three' }))).status).toBe(200);
    const forged = await raw('PATCH', '/api/projects/proj-a-3', { ...asService(), 'x-od-workspace-id': 'uuser-a', 'x-od-workspace-member-id': 'mem-user-a' }, JSON.stringify({ name: 'forged' }));
    expect(forged.status).toBe(403);
    const forgedRead = await raw('GET', '/api/projects/proj-a-3', { ...asService(), 'x-od-workspace-id': 'uuser-a', 'x-od-workspace-member-id': 'mem-user-a' });
    expect(forgedRead.status).toBe(404);
  });

  it('(10) headerless OD_TOOL_TOKEN children of a bound project keep working (daemonVouched)', async () => {
    expect((await raw('POST', '/api/projects', asA(), JSON.stringify({ id: 'proj-tool-1', name: 'Tool' }))).status).toBe(200);
    const grant = started.testing.toolTokenRegistry.mint({ runId: 'run-tool-1', projectId: 'proj-tool-1' });
    const resp = await raw('POST', '/api/projects/proj-tool-1/export/html', { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' }, '{}');
    expect(resp.status).not.toBe(401);
    expect(resp.status).not.toBe(403);
    expect(resp.status).not.toBe(404);
    started.testing.toolTokenRegistry.revokeToken(grant.token);
  });

  it('(12) GET /api/workspace/directory reads the per-principal pin when the selector is the default', async () => {
    expect((await raw('PUT', '/api/workspace/active', asA(), JSON.stringify({ workspaceId: 'team-t', workspaceMemberId: 'memA-T' }))).status).toBe(200);
    const hubCallsBefore = hub.log.filter((e) => e.path === '/api/v1/workspaces' && e.keyTail === CONTROL_A.slice(-4)).length;
    // The PUT ran refreshAfterMutation inside the request with A's key.
    expect(hubCallsBefore).toBeGreaterThanOrEqual(2);
    const headerless = await raw('GET', '/api/workspace/directory', asA());
    expect(headerless.json().activeWorkspaceId).toBe('team-t');
    const explicit = await raw('GET', '/api/workspace/directory', asA({ 'x-od-workspace-id': 'uuser-a', 'x-od-workspace-member-id': 'mem-user-a' }));
    expect(explicit.json().activeWorkspaceId).toBe('uuser-a');
  });

  it('(15) /artifacts gate: traversal and case variants never cross tenants', async () => {
    const saved = await raw('POST', '/api/artifacts/save', asA(), JSON.stringify({ title: 'deck', html: '<p>A</p>' }));
    const url: string = saved.json().url;
    const dir = url.split('/')[4]!;
    expect((await raw('GET', url, asB())).status).toBe(404);
    expect((await raw('GET', `/artifacts/users/user-b/../user-a/${dir}/index.html`, asB())).status).toBe(404);
    expect((await raw('GET', `/artifacts/users/user-b/%2e%2e/user-a/${dir}/index.html`, asB())).status).toBe(404);
    expect((await raw('GET', `/artifacts/users/USER-A/${dir}/index.html`, asB())).status).toBe(404);
    // A `.`/`..` segment is normalized away by the client URL parser before it
    // reaches the daemon, so the surviving request names A's own artifact and
    // must still be served to A (the gate's own `.`-segment rule is unit-tested
    // against a synthetic path in the middleware spec).
    expect((await raw('GET', `/artifacts/users/user-a/${dir}/index.html`, asA())).status).toBe(200);
    expect((await raw('GET', `/artifacts/users/user-a/%2e%2e/user-a/${dir}/index.html`, asB())).status).toBe(404);
  });
});
