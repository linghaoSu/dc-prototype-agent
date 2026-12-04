// F10d §5 — the workspace selector middleware, in an isolated express app with a
// stub principal and a fake per-principal authority.

import express, { type Express, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkspaceDirectoryItem } from '@open-design/contracts';
import { createUserPrincipal, type Principal, type UserPrincipal } from '../../src/auth/principal.js';
import {
  createWorkspaceSelectorMiddleware,
  WORKSPACE_SELECTOR_HEADERS,
} from '../../src/collab/default-workspace-headers.js';
import type { WorkspaceDirectoryFetchResult } from '../../src/collab/native-hub-workspace-context.js';
import {
  enforceWorkspaceResourceMutation,
  workspaceResourceContextFromRequest,
} from '../../src/collab/workspace-resource-mutation.js';

const KEY_A = 'odc_' + 'a'.repeat(40);
const KEY_B = 'odc_' + 'b'.repeat(40);

function row(partial: Partial<WorkspaceDirectoryItem> & Pick<WorkspaceDirectoryItem, 'workspaceId' | 'workspaceMemberId' | 'workspaceType'>): WorkspaceDirectoryItem {
  return {
    workspaceName: partial.workspaceId,
    role: partial.workspaceType === 'personal' ? 'owner' : 'member',
    gitlabAccessLevel: partial.workspaceType === 'personal' ? 50 : 30,
    memberStatus: 'active',
    lifecycleState: 'active',
    ...partial,
  };
}

const DIR_A: WorkspaceDirectoryItem[] = [
  row({ workspaceId: 'uA', workspaceMemberId: 'memA', workspaceType: 'personal' }),
  row({ workspaceId: 'T', workspaceMemberId: 'memA-T', workspaceType: 'team', role: 'admin' }),
];
const DIR_B: WorkspaceDirectoryItem[] = [
  row({ workspaceId: 'uB', workspaceMemberId: 'memB', workspaceType: 'personal' }),
];

function user(id: 'A' | 'B', via: 'cookie' | 'bearer' = 'cookie'): UserPrincipal {
  return createUserPrincipal({
    kind: 'user',
    hubUserId: id,
    user: { id, email: `${id.toLowerCase()}@example.test` },
    source: via === 'cookie' ? { via: 'cookie', sessionId: `sess-${id}` } : { via: 'bearer' },
    hubUrl: 'http://hub.test',
    controlKey: id === 'A' ? KEY_A : KEY_B,
    runtimeKey: null,
  });
}

type Fixture = {
  app: Express;
  server: Server;
  url: string;
  principal: Principal | null;
  directories: Map<string, () => Promise<WorkspaceDirectoryFetchResult>>;
  reads: string[];
  invalidateSession: ReturnType<typeof vi.fn>;
  clearSessionCookie: ReturnType<typeof vi.fn>;
  warnings: string[];
  captured: { headers: Record<string, unknown>; selector: unknown; ambientCalled: boolean } | null;
};

let f: Fixture;

async function start(): Promise<Fixture> {
  const fixture: Partial<Fixture> = {
    principal: null,
    directories: new Map(),
    reads: [],
    warnings: [],
    captured: null,
    invalidateSession: vi.fn(),
    clearSessionCookie: vi.fn((res: Response) => res.append('Set-Cookie', 'od_session=; Max-Age=0')),
  };
  const app = express();
  app.use('/api', (req, _res, next) => {
    if (fixture.principal) req.principal = fixture.principal;
    next();
  });
  app.use('/api', createWorkspaceSelectorMiddleware({
    authorityFor: (p) => ({
      identityKey: p.kind === 'user' ? p.identityKey : '__singleton__',
      directory: {
        read: async () => {
          fixture.reads!.push(p.kind === 'user' ? p.hubUserId : 'singleton');
          const fetch = fixture.directories!.get(p.kind === 'user' ? p.hubUserId : 'singleton');
          return fetch ? fetch() : { ok: true, items: [] };
        },
      } as never,
    }),
    sendApiError: (res, status, code, message, init) =>
      res.status(status).json({ error: { code, message, ...(init?.details ? { details: init.details } : {}) } }),
    invalidateSession: fixture.invalidateSession as (id: string) => void,
    clearSessionCookie: fixture.clearSessionCookie as (res: Response) => void,
    warn: (line) => fixture.warnings!.push(line),
    projectWorkspaceId: (id) => ({ 'team-proj': 'T', 'other-team-proj': 'X' } as Record<string, string>)[id] ?? null,
  }));
  app.all('/api/*splat', (req: Request, res: Response) => {
    const headers: Record<string, unknown> = {};
    for (const name of WORKSPACE_SELECTOR_HEADERS) headers[name] = req.headers[name];
    const ambient = vi.fn(() => null);
    let ambientCalled = false;
    if (req.get('x-od-workspace-id')) {
      enforceWorkspaceResourceMutation(
        'skill', req, res, () => undefined, () => null, () => ({ workspaceId: 'other' }) as never, {}, 'r1', 'rename', undefined,
        () => { ambientCalled = true; return ambient(); },
      );
    }
    fixture.captured = {
      headers,
      selector: req.workspaceSelector ?? null,
      ambientCalled,
    };
    if (!res.headersSent) res.json({ ok: true, context: workspaceResourceContextFromRequest(req) });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  return Object.assign(fixture, { app, server, url: `http://127.0.0.1:${port}` }) as Fixture;
}

type Resp = { status: number; headers: Record<string, string | string[] | undefined>; json: any };
function call(method: string, urlPath: string, headers: Record<string, string> = {}): Promise<Resp> {
  const target = new URL(urlPath, f.url);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

beforeEach(async () => {
  f = await start();
  f.directories.set('A', async () => ({ ok: true, items: DIR_A }));
  f.directories.set('B', async () => ({ ok: true, items: DIR_B }));
});

afterEach(async () => {
  await new Promise<void>((resolve) => f.server.close(() => resolve()));
});

describe('workspace selector middleware', () => {
  it('headerless user → all 10 headers from the personal row', async () => {
    f.principal = user('B');
    const resp = await call('GET', '/api/things');
    expect(resp.status).toBe(200);
    expect(f.captured?.headers).toEqual({
      'x-od-workspace-id': 'uB',
      'x-od-workspace-member-id': 'memB',
      'x-od-workspace-type': 'personal',
      'x-od-workspace-role': 'owner',
      'x-od-workspace-lifecycle-state': 'active',
      'x-od-workspace-member-status': 'active',
      'x-od-workspace-can-share-projects': 'true',
      'x-od-workspace-can-write-synced-files': 'true',
      'x-od-workspace-write-enabled': 'true',
      'x-od-app-user-id': 'B',
    });
    expect(f.captured?.selector).toEqual({ workspaceId: 'uB', workspaceMemberId: 'memB', source: 'default' });
    expect(resp.json.context).toMatchObject({ workspaceId: 'uB', workspaceMemberId: 'memB', workspaceType: 'personal', appUserId: 'B', role: 'owner' });
  });

  it('headerless project requests select the project\'s own workspace when the principal is a member', async () => {
    f.principal = user('A');
    const team = await call('HEAD', '/api/projects/team-proj/raw/index.html');
    expect(team.status).toBe(200);
    expect(f.captured?.selector).toEqual({ workspaceId: 'T', workspaceMemberId: 'memA-T', source: 'default' });

    // Not a member of the bound workspace: falls back to Personal, so the
    // project authority still refuses it downstream.
    await call('GET', '/api/projects/other-team-proj/preview-url');
    expect(f.captured?.selector).toEqual({ workspaceId: 'uA', workspaceMemberId: 'memA', source: 'default' });
    await call('GET', '/api/projects/unbound/files');
    expect(f.captured?.selector).toEqual({ workspaceId: 'uA', workspaceMemberId: 'memA', source: 'default' });
  });

  it('client-asserted role/type/write-enabled on an own pair are overwritten', async () => {
    f.principal = user('A');
    const resp = await call('GET', '/api/things', {
      'x-od-workspace-id': 'T',
      'x-od-workspace-member-id': 'memA-T',
      'x-od-workspace-role': 'owner',
      'x-od-workspace-type': 'personal',
      'x-od-workspace-write-enabled': 'true',
      'x-od-workspace-lifecycle-state': 'active',
      'x-od-app-user-id': 'B',
    });
    expect(resp.status).toBe(200);
    expect(f.captured?.headers).toMatchObject({
      'x-od-workspace-role': 'admin',
      'x-od-workspace-type': 'team',
      'x-od-app-user-id': 'A',
    });
    expect(f.captured?.headers['x-od-workspace-write-enabled']).toBe(f.captured?.headers['x-od-workspace-can-write-synced-files']);
    expect(f.captured?.selector).toMatchObject({ source: 'header' });
  });

  it("B naming A's team pair or a made-up member id → 403 WORKSPACE_ACCESS_DENIED", async () => {
    f.principal = user('B');
    const foreign = await call('GET', '/api/things', { 'x-od-workspace-id': 'T', 'x-od-workspace-member-id': 'memA-T' });
    expect(foreign.status).toBe(403);
    expect(foreign.json.error.code).toBe('WORKSPACE_ACCESS_DENIED');
    expect(foreign.headers['cache-control']).toBe('no-store');
    const invented = await call('GET', '/api/things', { 'x-od-workspace-id': 'T', 'x-od-workspace-member-id': 'memB-T' });
    expect(invented.status).toBe(403);
    expect(invented.json.error.code).toBe('WORKSPACE_ACCESS_DENIED');
    expect(f.warnings.some((l) => /\[authority\] workspace_selector_denied .* reason=not_member/.test(l))).toBe(true);
    for (const line of f.warnings) {
      expect(line).not.toContain('odc_');
      expect(line).not.toContain('@');
    }
  });

  it('half a pair → 400 WORKSPACE_CONTEXT_INCOMPLETE; garbage → 400 without echo', async () => {
    f.principal = user('A');
    const half = await call('GET', '/api/things', { 'x-od-workspace-id': 'uA' });
    expect(half.status).toBe(400);
    expect(half.json.error.code).toBe('WORKSPACE_CONTEXT_INCOMPLETE');
    const long = await call('GET', '/api/things', { 'x-od-workspace-id': 'x'.repeat(129), 'x-od-workspace-member-id': 'memA' });
    expect(long.status).toBe(400);
    expect(long.json.error.code).toBe('WORKSPACE_CONTEXT_INCOMPLETE');
    expect(JSON.stringify(long.json)).not.toContain('x'.repeat(129));
    const nul = await call('GET', '/api/things?workspaceId=a%00b&workspaceMemberId=memA');
    expect(nul.status).toBe(400);
    expect(f.reads).toEqual([]);
  });

  it('query pair is honoured and mirrored into the two id headers; header/query mismatch → 400 CONFLICT', async () => {
    f.principal = user('A');
    const viaQuery = await call('GET', '/api/things?workspaceId=T&workspaceMemberId=memA-T');
    expect(viaQuery.status).toBe(200);
    expect(f.captured?.headers).toMatchObject({ 'x-od-workspace-id': 'T', 'x-od-workspace-member-id': 'memA-T', 'x-od-workspace-type': 'team' });
    expect(f.captured?.selector).toMatchObject({ source: 'query' });
    const conflict = await call('GET', '/api/things?workspaceId=uA&workspaceMemberId=memA', {
      'x-od-workspace-id': 'T', 'x-od-workspace-member-id': 'memA-T',
    });
    expect(conflict.status).toBe(400);
    expect(conflict.json.error.code).toBe('WORKSPACE_CONTEXT_CONFLICT');
    const agree = await call('GET', '/api/things?workspaceId=T&workspaceMemberId=memA-T', {
      'x-od-workspace-id': 'T', 'x-od-workspace-member-id': 'memA-T',
    });
    expect(agree.status).toBe(200);
  });

  it('directory unauthorized for a cookie principal → 401 PRINCIPAL_REQUIRED, session invalidated, cookie cleared', async () => {
    f.principal = user('A', 'cookie');
    f.directories.set('A', async () => ({ ok: false, items: [], reason: 'unauthorized', status: 401 }));
    const resp = await call('GET', '/api/things');
    expect(resp.status).toBe(401);
    expect(resp.json.error.code).toBe('PRINCIPAL_REQUIRED');
    expect(f.invalidateSession).toHaveBeenCalledWith('sess-A');
    expect(f.clearSessionCookie).toHaveBeenCalledTimes(1);
    expect(String(resp.headers['set-cookie'])).toContain('Max-Age=0');
  });

  it('directory unauthorized for a bearer principal → 401 without touching sessions', async () => {
    f.principal = user('A', 'bearer');
    f.directories.set('A', async () => ({ ok: false, items: [], reason: 'unauthorized', status: 403 }));
    const resp = await call('GET', '/api/things');
    expect(resp.status).toBe(401);
    expect(f.invalidateSession).not.toHaveBeenCalled();
  });

  it('directory outage → 503 retryable; thrown read → 503 too', async () => {
    f.principal = user('A');
    f.directories.set('A', async () => ({ ok: false, items: [], reason: 'network' }));
    const resp = await call('GET', '/api/things');
    expect(resp.status).toBe(503);
    expect(resp.json.error).toMatchObject({ code: 'WORKSPACE_AUTHORITY_UNAVAILABLE', details: { retryable: true } });
    f.directories.set('A', async () => { throw new Error('boom'); });
    expect((await call('GET', '/api/things')).status).toBe(503);
  });

  it('no personal row → 403 personal_workspace_missing (never a team fallback)', async () => {
    f.principal = user('A');
    f.directories.set('A', async () => ({ ok: true, items: [DIR_A[1]!] }));
    const resp = await call('GET', '/api/things');
    expect(resp.status).toBe(403);
    expect(resp.json.error).toMatchObject({ code: 'WORKSPACE_ACCESS_DENIED', details: { reason: 'personal_workspace_missing' } });
  });

  it('service principals and anonymous requests pass untouched', async () => {
    f.principal = { kind: 'service', via: 'api-token' };
    const resp = await call('GET', '/api/things', { 'x-od-workspace-type': 'team', 'x-od-workspace-id': 'T', 'x-od-workspace-member-id': 'm' });
    expect(resp.status).toBe(200);
    expect(f.captured?.headers['x-od-workspace-type']).toBe('team');
    expect(f.captured?.selector).toBeNull();
    f.principal = null;
    expect((await call('GET', '/api/things')).status).toBe(200);
    expect(f.reads).toEqual([]);
  });

  it('skips the directory read for /auth/*, /health, GET /app-config', async () => {
    f.principal = user('A');
    for (const p of ['/api/auth/me', '/api/health', '/api/app-config']) {
      expect((await call('GET', p)).status).toBe(200);
    }
    expect(f.reads).toEqual([]);
    expect(f.captured?.headers['x-od-workspace-id']).toBeUndefined();
  });

  it('an injected request never reaches the ambient-workspace fallback', async () => {
    f.principal = user('A');
    await call('POST', '/api/things');
    expect(f.captured?.ambientCalled).toBe(false);
  });
});

describe('workspace selector middleware — partial client header sets', () => {
  it('a non-id header alone (type/role only) is not a pair: personal is injected and the stray values are overwritten', async () => {
    f.principal = user('A');
    const resp = await call('GET', '/api/things', { 'x-od-workspace-type': 'team', 'x-od-workspace-role': 'owner', 'x-od-workspace-can-write-synced-files': 'true' });
    expect(resp.status).toBe(200);
    expect(f.captured?.headers).toMatchObject({
      'x-od-workspace-id': 'uA',
      'x-od-workspace-member-id': 'memA',
      'x-od-workspace-type': 'personal',
      'x-od-workspace-role': 'owner',
    });
    expect(f.captured?.selector).toMatchObject({ source: 'default' });
  });

  it('injection is idempotent: two requests with different partial sets converge on the same ten values', async () => {
    f.principal = user('A');
    await call('GET', '/api/things', { 'x-od-workspace-id': 'T', 'x-od-workspace-member-id': 'memA-T', 'x-od-app-user-id': 'Z' });
    const first = { ...f.captured!.headers };
    await call('GET', '/api/things?workspaceId=T&workspaceMemberId=memA-T', { 'x-od-workspace-lifecycle-state': 'deleted', 'x-od-workspace-member-status': 'removed' });
    expect(f.captured?.headers).toEqual(first);
    expect(Object.keys(first).sort()).toEqual([...WORKSPACE_SELECTOR_HEADERS].sort());
  });

  it('duplicate id headers (comma-joined by Node) fail syntax, never match a row', async () => {
    f.principal = user('A');
    const target = new URL('/api/things', f.url);
    const resp = await new Promise<Resp>((resolve, reject) => {
      const req = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'GET', headers: { 'x-od-workspace-id': ['uA', 'T'], 'x-od-workspace-member-id': 'memA' } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(resp.status).toBe(400);
    expect(resp.json.error.code).toBe('WORKSPACE_CONTEXT_INCOMPLETE');
  });
});
