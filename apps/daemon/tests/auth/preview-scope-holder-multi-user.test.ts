// B1/B2 — a preview scope is a capability bound to the holder that minted it.
// Renewal needs that same signed-in holder with current read access, and a
// holder who lost access can no longer have documents served through the
// scope (which is revoked). Exercised end-to-end against a real multi-user
// `startServer` with the in-process fake hub (same harness shape as
// multi-user-directory.test.ts).

import { request as httpRequest, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { identityKeyForControlKey } from '../../src/auth/principal.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { CONTROL_A, CONTROL_B, personalRowFor, startFakeHub, type DirectoryRow, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

const API_TOKEN = 'service-token-' + 's'.repeat(32);
const ENV_KEYS = [
  'OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY',
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_BIND_HOST',
  'OD_DISABLE_API_AUTH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT',
] as const;
const previousEnv = new Map<string, string | undefined>();

const teamRow = (memberId: string, role: DirectoryRow['role']): DirectoryRow => ({
  workspaceId: 'team-t',
  workspaceName: 'Team T',
  workspaceType: 'team',
  workspaceMemberId: memberId,
  role,
  gitlabAccessLevel: 40 as const,
  memberStatus: 'active',
  lifecycleState: 'active',
});

let hub: FakeHub;
let started: StartServerResult;
let server: Server;
let baseUrl = '';
let staticDir: string;

type Resp = { status: number; body: string; json: () => any };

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
          resolve({ status: res.statusCode ?? 0, body: text, json: () => JSON.parse(text) });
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
const renewHeaders = { 'x-od-preview-scope-renewal': '1' };
const teamPairA = { 'x-od-workspace-id': 'team-t', 'x-od-workspace-member-id': 'memA-T' };

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  hub = await startFakeHub();
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-preview-holder-static-'));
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

async function boot(): Promise<void> {
  const port = await reserveTestPort();
  const publicOrigin = `http://127.0.0.1:${port}`;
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

/** A team project created by A with an HTML page; returns A's minted scope root. */
async function teamProjectWithScope(id: string): Promise<{ root: string; scope: string }> {
  const created = await raw('POST', '/api/projects', asA(teamPairA), JSON.stringify({ id, name: `preview ${id}` }));
  expect(created.status).toBe(200);
  const wrote = await raw('POST', `/api/projects/${id}/files`, asA(teamPairA), JSON.stringify({ name: 'index.html', content: '<!doctype html><h1>secret</h1>' }));
  expect(wrote.status).toBe(200);
  const minted = await raw('GET', `/api/projects/${id}/preview-url?file=index.html`, asA(teamPairA));
  expect(minted.status).toBe(200);
  const url = minted.json().url as string;
  const match = /^(\/api\/projects\/[^/]+\/preview\/([^/]+)\/)/u.exec(url)!;
  return { root: match[1]!, scope: match[2]! };
}

/** Membership changed upstream: drop A's cached directory so the next read is fresh. */
function removeAFromTeam(): void {
  hub.directories.set('user-a', [personalRowFor('user-a')]);
  started.testing.workspaceAuthorities.evict(identityKeyForControlKey(CONTROL_A));
}

describe('preview scope holder binding (B1/B2)', () => {
  beforeEach(async () => {
    hub.log.length = 0;
    hub.meMode = 'ok';
    hub.keys.set(CONTROL_A, { userId: 'user-a', email: 'a@example.test' });
    hub.keys.set(CONTROL_B, { userId: 'user-b', email: 'b@example.test' });
    hub.directories.clear();
    hub.directories.set('user-a', [personalRowFor('user-a'), teamRow('memA-T', 'admin')]);
    hub.directories.set('user-b', [personalRowFor('user-b'), teamRow('memB-T', 'member')]);
    await boot();
  });

  afterEach(async () => {
    if (started) await Promise.resolve(started.shutdown());
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('the holder renews its own scope and the scope serves while the holder has access', async () => {
    const { root } = await teamProjectWithScope('holder-own');
    const renewed = await raw('POST', `${root}renew`, asA(renewHeaders));
    expect(renewed.status).toBe(200);
    expect(typeof renewed.json().expiresAt).toBe('number');
    const page = await raw('GET', `${root}index.html`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('secret');
  });

  it('#68: the holder renews under the pair the scope was minted with (here: the request\'s own), and a different pair is refused', async () => {
    const created = await raw('POST', '/api/projects', asA(), JSON.stringify({ id: 'holder-no-ws', name: 'preview no ws' }));
    expect(created.status).toBe(200);
    const wrote = await raw('POST', '/api/projects/holder-no-ws/files', asA(), JSON.stringify({ name: 'index.html', content: '<!doctype html><h1>mine</h1>' }));
    expect(wrote.status).toBe(200);
    const minted = await raw('GET', '/api/projects/holder-no-ws/preview-url?file=index.html', asA());
    expect(minted.status).toBe(200);
    const root = /^(\/api\/projects\/[^/]+\/preview\/[^/]+\/)/u.exec(minted.json().url as string)![1]!;
    const renewed = await raw('POST', `${root}renew`, asA(renewHeaders));
    expect(renewed.status, renewed.body).toBe(200);
    // A request naming another workspace pair cannot renew it.
    const crossed = await raw('POST', `${root}renew`, asA({ ...renewHeaders, ...teamPairA }));
    expect(crossed.status).toBe(403);
    // B cannot renew A's scope either way.
    expect((await raw('POST', `${root}renew`, asB(renewHeaders))).status).toBe(403);
  });

  it('another signed-in user (even a teammate) cannot renew the scope', async () => {
    const { root } = await teamProjectWithScope('holder-other');
    const renewed = await raw('POST', `${root}renew`, asB(renewHeaders));
    expect(renewed.status).toBe(403);
  });

  it('the holder cannot renew after being removed from the workspace', async () => {
    const { root } = await teamProjectWithScope('holder-removed-renew');
    removeAFromTeam();
    const renewed = await raw('POST', `${root}renew`, asA(renewHeaders));
    expect(renewed.status).toBe(403);
  });

  it('a document load through the scope is refused, and the scope revoked, once the holder lost access', async () => {
    const { root } = await teamProjectWithScope('holder-removed-serve');
    removeAFromTeam();
    const page = await raw('GET', `${root}index.html`);
    expect(page.status).toBe(403);
    expect(page.body).not.toContain('secret');
    const again = await raw('GET', `${root}index.html`);
    expect([401, 403, 404]).toContain(again.status);
    expect(again.body).not.toContain('secret');
  });

  it('a daemon-internal capture scope has no HTTP holder: nobody can renew it', async () => {
    await teamProjectWithScope('holder-daemon');
    const scope = started.testing.mintProjectPreviewScope('holder-daemon');
    const renewed = await raw('POST', `/api/projects/holder-daemon/preview/${scope}/renew`, asA(renewHeaders));
    expect(renewed.status).toBe(403);
  });
});
