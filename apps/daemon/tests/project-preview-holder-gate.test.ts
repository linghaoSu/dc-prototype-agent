// B1 — the preview-scope gate in isolation: a `user` holder's access decision
// is reused for subresources for at most sixty seconds, re-checked on every
// document load, and a denial revokes the scope. The access check itself is a
// stub here; preview-scope-holder-multi-user.test.ts drives the real one.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Express, Request, Response } from 'express';

import { registerProjectFileRoutes } from '../src/routes/project/index.js';
import type { UserPrincipal } from '../src/auth/principal.js';
import {
  createProjectPreviewScopeRegistry,
  type PreviewHolderAccessDecision,
} from '../src/services/project-preview-scopes.js';

const principal = { kind: 'user', hubUserId: 'user-a' } as unknown as UserPrincipal;
const VERSION = 'a'.repeat(40);
const ASSET_ROUTE = String(/^\/api\/projects\/([^/]+)\/preview\/([^/]+)\/(.+)$/u);

function fixture(options: { access?: boolean; historyVersionIds?: string[] } = {}) {
  const routes: Array<{ method: string; path: string | RegExp; handler: Function }> = [];
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].map((method) => [
    method,
    (path: string | RegExp, ...handlers: Function[]) => { routes.push({ method, path, handler: handlers.at(-1)! }); },
  ]));
  const decisions: PreviewHolderAccessDecision[] = [];
  const access = vi.fn(async () => decisions.shift() ?? 'allowed');
  const authorize = vi.fn(async () => true);
  const scopes = createProjectPreviewScopeRegistry();
  const scope = scopes.mint('p', { workspaceId: 'team', workspaceMemberId: 'member-a' }, {
    holder: { kind: 'user', hubUserId: 'user-a', principal },
    ...(options.historyVersionIds ? { historyVersionIds: options.historyVersionIds } : {}),
  });
  const blob = vi.fn(async () => ({ buffer: Buffer.from('history bytes') }));
  registerProjectFileRoutes(app as unknown as Express, {
    db: {},
    http: { sendApiError: (res: Response, status: number, code: string) => res.status(status).json({ code }) },
    paths: {},
    uploads: { upload: { array: () => () => {} } },
    node: { fs: {} },
    projectStore: { getProject: () => ({ id: 'p', metadata: {} }) },
    projectFiles: {},
    documents: {},
    artifacts: {},
    projectPreviewScopes: scopes,
    projectHistory: { blob },
    authorizeProjectRequest: authorize,
    ...(options.access === false ? {} : { previewHolderAccess: access }),
  } as never);
  const route = routes.find((row) => row.method === 'get' && String(row.path) === ASSET_ROUTE)!;
  async function load(relPath: string) {
    const req = {
      params: { 0: 'p', 1: scope, 2: relPath },
      query: {},
      headers: {},
      get: () => undefined,
    };
    const res = {
      statusCode: 200,
      body: undefined as unknown,
      status(n: number) { this.statusCode = n; return this; },
      json(body: unknown) { this.body = body; return this; },
      send(body: unknown) { this.body = body; return this; },
      setHeader() {},
      header() {},
    };
    await route.handler(req as unknown as Request, res as unknown as Response);
    return res;
  }
  return { load, access, decisions, scopes, scope, authorize, blob };
}

afterEach(() => vi.useRealTimers());

describe('preview scope holder gate', () => {
  it('reuses a positive decision for subresources for at most sixty seconds', async () => {
    vi.useFakeTimers();
    const f = fixture({ historyVersionIds: [VERSION] });
    const css = `.od-history/${VERSION}/style.css`;
    expect((await f.load(css)).statusCode).toBe(200);
    expect(f.access).not.toHaveBeenCalled(); // the mint itself was authorized
    f.decisions.push('denied');
    await vi.advanceTimersByTimeAsync(59_999);
    expect((await f.load(css)).statusCode).toBe(200);
    await vi.advanceTimersByTimeAsync(1);
    expect((await f.load(css)).statusCode).toBe(403);
    expect(f.scopes.validate('p', f.scope)).toBe(false);
  });

  it('re-checks access on every document load and revokes on denial', async () => {
    const f = fixture({ historyVersionIds: [VERSION] });
    const page = `.od-history/${VERSION}/index.html`;
    expect((await f.load(page)).statusCode).toBe(200);
    expect((await f.load(page)).statusCode).toBe(200);
    expect(f.access).toHaveBeenCalledTimes(2);
    f.decisions.push('denied');
    expect((await f.load(page)).statusCode).toBe(403);
    expect(f.scopes.validate('p', f.scope)).toBe(false);
  });

  it('answers 503 without revoking when membership authority is unavailable', async () => {
    const f = fixture({ historyVersionIds: [VERSION] });
    f.decisions.push('unavailable');
    expect((await f.load(`.od-history/${VERSION}/index.html`)).statusCode).toBe(503);
    expect(f.scopes.validate('p', f.scope)).toBe(true);
  });

  it('fails closed for a user-held scope when no access check is wired', async () => {
    const f = fixture({ access: false, historyVersionIds: [VERSION] });
    expect((await f.load(`.od-history/${VERSION}/index.html`)).statusCode).toBe(403);
  });

  it('never reads history the scope was not minted for', async () => {
    const f = fixture();
    expect((await f.load(`.od-history/${VERSION}/style.css`)).statusCode).toBe(403);
    expect(f.blob).not.toHaveBeenCalled();
  });

  it('does not let a preview acquire adopt another holder\'s scope', () => {
    const scopes = createProjectPreviewScopeRegistry();
    const a = scopes.acquire('p', null, { holder: { kind: 'user', hubUserId: 'user-a', principal } });
    expect(scopes.acquire('p', null, { holder: { kind: 'user', hubUserId: 'user-a', principal } })).toBe(a);
    expect(scopes.acquire('p', null, { holder: { kind: 'user', hubUserId: 'user-b', principal: { ...principal, hubUserId: 'user-b' } as UserPrincipal } })).not.toBe(a);
    expect(scopes.acquire('p', null, { holder: { kind: 'local' } })).not.toBe(a);
  });
});
