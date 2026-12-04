// F10d invariant I-E: with OD_MULTI_USER unset (and no OD_WORKSPACE_CONTEXT_SOURCE)
// the daemon behaves exactly as before the per-principal directory layer:
// headerless creates stay unbound, the dev PUT /api/workspace/context still
// answers, /frames and /artifacts are served anonymously, GET /api/projects
// lists unbound projects, and the route inventory carries no new auth routes.
// Kept apart from single-user-unchanged.test.ts so the F10c oracle stays
// byte-identical.

import { existsSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWorkspaceProjectByProjectId, openDatabase } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';

const ENV_KEYS = ['OD_MULTI_USER', 'OD_API_TOKEN', 'OD_BIND_HOST', 'OD_DISABLE_API_AUTH', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_MAX_ACTIVE_PRINCIPALS'] as const;
const previous = new Map<string, string | undefined>();

let started: StartServerResult | undefined;
let server: Server | undefined;
let baseUrl = '';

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

beforeEach(async () => {
  for (const key of ENV_KEYS) previous.set(key, process.env[key]);
  for (const key of ENV_KEYS) delete process.env[key];
  started = (await startServer({ port: 0, host: '127.0.0.1', returnServer: true })) as StartServerResult;
  server = started.server;
  baseUrl = started.url;
  // Each case boots a whole daemon; a loaded CI Runner needs more than the 10 s default.
}, 60_000);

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
}, 60_000);

const json = { 'content-type': 'application/json' };

describe('single-user mode is unchanged by the F10d directory/selector layer', () => {
  it('headerless create stays unbound and is listed by GET /api/projects', async () => {
    const id = `su-unbound-${Date.now()}`;
    const created = await raw('POST', '/api/projects', json, JSON.stringify({ id, name: 'unbound' }));
    expect(created.status).toBe(200);
    const db = openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
    expect(getWorkspaceProjectByProjectId(db, id)).toBeFalsy();
    const scope = await raw('GET', `/api/projects/${id}/workspace-scope`);
    expect(scope.status).toBe(200);
    expect(JSON.parse(scope.body).scope).toMatchObject({ kind: 'unbound' });
    const list = await raw('GET', '/api/projects');
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body).projects.some((p: { id: string }) => p.id === id)).toBe(true);
    const patched = await raw('PATCH', `/api/projects/${id}`, json, JSON.stringify({ name: 'renamed' }));
    expect(patched.status).toBe(200);
  });

  it("the dev PUT /api/workspace/context still answers today's way", async () => {
    const cleared = await raw('PUT', '/api/workspace/context', json, JSON.stringify({}));
    expect(cleared.status).toBe(200);
    expect(JSON.parse(cleared.body)).toEqual({ context: null });
    const invalid = await raw('PUT', '/api/workspace/context', json, JSON.stringify({ nonsense: true }));
    expect(invalid.status).toBe(400);
  });

  it('the singleton authority is the process credential (no multi-user stripping), and no partitions exist', () => {
    const registry = started!.testing.workspaceAuthorities;
    expect(registry.size()).toBe(0);
    expect(registry.singleton.principalKind).toBe('singleton');
    expect(registry.singleton.identityKey).toBe('__singleton__');
    expect(registry.for({ kind: 'local-implicit' })).toBe(registry.singleton);
  });

  it('/frames and /artifacts are served anonymously with the flat layout', async () => {
    const saved = await raw('POST', '/api/artifacts/save', json, JSON.stringify({ title: 'flat', html: '<!doctype html><h1>x</h1>' }));
    expect(saved.status).toBe(200);
    const { url, path: file } = JSON.parse(saved.body);
    expect(url).toMatch(/^\/artifacts\/[^/]+\/index\.html$/);
    expect(url).not.toContain('/users/');
    expect(file.startsWith(path.join(process.env.OD_DATA_DIR!, 'artifacts'))).toBe(true);
    expect(existsSync(file)).toBe(true);
    const served = await raw('GET', url);
    expect(served.status).toBe(200);
    const frame = await raw('GET', '/frames/nothing-here.html');
    expect(frame.status).toBe(404);
    expect(frame.headers.location).toBeUndefined();
  });

  it('route inventory adds no auth-flavoured routes beyond the single-user set', () => {
    const authRoutes = started!.routeInventory
      .filter((r) => r.path.startsWith('/api/auth/'))
      .map((r) => `${r.method.toUpperCase()} ${r.path}`)
      .sort();
    // Same inventory as single-user-unchanged.test.ts: the GitLab/device login
    // routes are registered in every mode since e6f5e3ce64 (they answer locally),
    // and capabilities since db7418b3a0.
    expect(authRoutes).toEqual([
      'GET /api/auth/callback',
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
