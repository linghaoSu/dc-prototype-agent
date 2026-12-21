// docs/next/feishu.md — `/api/user/feishu*` passthrough and `od feishu`:
// status/link/unlink forward the caller's own control key; hub errors map to
// the FEISHU_* codes; the browser callback always redirects into Settings with
// a result word and the matching Workbench project selection, if any. It
// never echoes the code or state, and responses only pick known hub fields.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import { runFeishuCli } from '../../src/cli/feishu.js';
import { registerFeishuLinkRoutes } from '../../src/routes/feishu-link.js';
import type { HubTargetOutcome } from '../../src/routes/user-settings.js';

const CONTROL = 'odc_' + 'f'.repeat(40);
const STATUS = {
  configured: true, methods: ['qr', 'oauth'], method: 'oauth', tenantBrand: 'feishu', appId: null,
  canConfigure: false, setupIssue: null, linked: true, status: 'linked', name: 'Alice', avatarUrl: 'https://a.test/x.png',
  email: 'alice@corp.test', gitlabEmail: 'alice@example.test', emailMismatch: true, scopes: ['offline_access'],
  linkedAt: '2026-11-19T00:00:00.000Z', reauthReason: null,
  userAuth: { status: 'authorized', reason: null, scopes: ['docx:document:readonly'], missingScopes: [], authorizedAt: '2026-11-19T00:01:00.000Z' },
};

type FeishuRequest = { method: string; path: string; body?: Record<string, unknown> };

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); })));
});

async function start(respond: (req: FeishuRequest) => HubHttpResult, options: { signedIn?: boolean; withFeishu?: boolean; multiUser?: boolean; projectAllowed?: (id: string, mode: 'read' | 'manage') => boolean } = {}) {
  const calls: Array<{ key: string; req: FeishuRequest }> = [];
  const hub = { hubUrl: 'https://hub.test' } as unknown as HubClient;
  if (options.withFeishu !== false) {
    (hub as { feishu?: HubClient['feishu'] }).feishu = async (key, req) => {
      calls.push({ key, req });
      return respond(req);
    };
    (hub as { feishuWriteAllowlist?: HubClient['feishuWriteAllowlist'] }).feishuWriteAllowlist = async (key, req) => {
      calls.push({ key, req: { method: req.method, path: '@allowlist', ...(req.body ? { body: req.body } : {}) } });
      return respond({ method: req.method, path: '@allowlist', ...(req.body ? { body: req.body } : {}) });
    };
  }
  const onUnauthorized = vi.fn();
  const hubTargetFor = (req: express.Request): HubTargetOutcome => options.signedIn === false
    ? { ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED', message: 'sign in' }
    : {
        ok: true,
        principal: { via: 'cookie', sessionId: req.get('x-test-session') ?? 's1' },
        target: { hub, controlKey: CONTROL, hubUserId: req.get('x-test-user') ?? 'u1', onUnauthorized, onSelfRevoked: vi.fn() },
      };
  const app = express();
  const authorizeProject = async (_req: unknown, res: express.Response, id: string, mode: 'read' | 'manage') => {
    if ((options.projectAllowed ?? (() => true))(id, mode)) return true;
    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'no' } });
    return false;
  };
  registerFeishuLinkRoutes(app, { multiUser: options.multiUser ?? true, hubTargetFor, isLocalSameOrigin: () => true, clearSessionCookie: vi.fn(), authorizeProject });
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method, redirect: 'manual',
      headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, location: res.headers.get('location'), text, json: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
  };
  return { base, calls, call, onUnauthorized };
}

describe('/api/user/feishu', () => {
  it('status, link and unlink forward the caller\'s control key and pick the status', async () => {
    const h = await start((req) => req.path === '/link'
      ? { status: 200, body: { authorizeUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?x=1', expiresAt: 'e', extra: 'drop' } }
      : { status: 200, body: { ...STATUS, accessToken: 'MUST-NOT-LEAK' } });
    const status = await h.call('GET', '/api/user/feishu');
    expect(status.status).toBe(200);
    expect(status.json).toEqual(STATUS);
    expect(status.text).not.toContain('MUST-NOT-LEAK');
    const link = await h.call('POST', '/api/user/feishu/link', {});
    expect(link.json).toEqual({ authorizeUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?x=1', expiresAt: 'e' });
    const unlink = await h.call('DELETE', '/api/user/feishu');
    expect(unlink.status).toBe(200);
    expect(h.calls.map((c) => [c.key, c.req.method, c.req.path])).toEqual([[CONTROL, 'GET', ''], [CONTROL, 'POST', '/link'], [CONTROL, 'DELETE', '']]);
    expect((await h.call('POST', '/api/user/feishu/link', { scopeGroups: ['../x'] })).status).toBe(400);
  });

  it('maps hub errors to FEISHU_* codes and refuses when the hub has no Feishu surface', async () => {
    const h = await start(() => ({ status: 404, body: { error: 'feishu_not_configured' } }));
    const res = await h.call('POST', '/api/user/feishu/link', {});
    expect(res.status).toBe(404);
    expect(res.json.error.code).toBe('FEISHU_NOT_CONFIGURED');
    const none = await start(() => ({ status: 200, body: {} }), { withFeishu: false });
    expect((await none.call('GET', '/api/user/feishu')).json.error.code).toBe('FEISHU_NOT_CONFIGURED');
  });

  it('callback forwards code and state once and redirects with a result word only', async () => {
    const h = await start(() => ({ status: 200, body: STATUS }));
    const res = await h.call('GET', '/api/user/feishu/callback?code=CODE-SECRET&state=STATE-SECRET');
    expect(res.status).toBe(302);
    expect(res.location).toBe('/settings?feishu=linked');
    expect(res.text).not.toMatch(/CODE-SECRET|STATE-SECRET/);
    expect(h.calls).toEqual([{ key: CONTROL, req: { method: 'POST', path: '/callback', body: { state: 'STATE-SECRET', code: 'CODE-SECRET' } } }]);

    const elsewhere = await start(() => ({ status: 409, body: { error: 'feishu_account_linked_elsewhere' } }));
    expect((await elsewhere.call('GET', '/api/user/feishu/callback?code=c&state=s')).location).toBe('/settings?feishu=linked_elsewhere');
    const denied = await start(() => ({ status: 400, body: { error: 'feishu_denied' } }));
    expect((await denied.call('GET', '/api/user/feishu/callback?error=access_denied&state=s')).location).toBe('/settings?feishu=denied');
    expect(denied.calls[0]!.req.body).toEqual({ state: 's', error: 'access_denied' });
    const missing = await start(() => ({ status: 200, body: STATUS }));
    expect((await missing.call('GET', '/api/user/feishu/callback?code=c')).location).toBe('/settings?feishu=state_invalid');
    expect(missing.calls).toEqual([]);
    const anon = await start(() => ({ status: 200, body: STATUS }), { signedIn: false });
    expect((await anon.call('GET', '/api/user/feishu/callback?code=c&state=s')).location).toBe('/settings?feishu=sign_in_required');
    const down = await start(() => ({ status: 0, error: 'timeout' } as unknown as HubHttpResult));
    expect((await down.call('GET', '/api/user/feishu/callback?code=c&state=s')).location).toBe('/settings?feishu=unavailable');
  });

  it('restores the Workbench project only once for the matching OAuth flow and browser session', async () => {
    const h = await start((req) => req.path === '/link'
      ? { status: 200, body: { authorizeUrl: 'https://accounts.feishu.cn/authorize?state=WORKBENCH-STATE', expiresAt: new Date(Date.now() + 60_000).toISOString() } }
      : { status: 200, body: STATUS });
    const linkPath = '/api/user/feishu/link';
    const callback = '/api/user/feishu/callback?code=AUTHORIZATION-CODE&state=WORKBENCH-STATE';
    expect((await h.call('POST', linkPath, { returnProjectId: '//outside.test' })).status).toBe(400);
    expect(h.calls).toEqual([]);
    expect((await h.call('POST', linkPath, { returnProjectId: 'team-project', scopeGroups: ['im'] })).status).toBe(200);
    expect(h.calls[0]!.req.body).toEqual({ scopeGroups: ['im'] });

    expect((await h.call('GET', callback.replace('WORKBENCH-STATE', 'OTHER-STATE'))).location).toBe('/settings?feishu=linked');
    expect((await h.call('GET', callback, undefined, { 'x-test-user': 'u2' })).location).toBe('/settings?feishu=linked');
    expect((await h.call('GET', callback, undefined, { 'x-test-session': 's2' })).location).toBe('/settings?feishu=linked');
    const scoped = await h.call('GET', callback);
    expect(scoped.location).toBe('/settings?feishu=linked&section=feishu&projectId=team-project');
    expect(scoped.text).not.toMatch(/AUTHORIZATION-CODE|WORKBENCH-STATE/u);
    expect((await h.call('GET', callback)).location).toBe('/settings?feishu=linked');
  });
});

describe('single-user daemon', () => {
  it('refuses every Feishu route: a loopback agent child must not link or unlink the machine owner', async () => {
    const h = await start(() => ({ status: 200, body: STATUS }), { multiUser: false });
    for (const [method, path] of [['GET', '/api/user/feishu'], ['POST', '/api/user/feishu/onboard'], ['DELETE', '/api/user/feishu'], ['POST', '/api/user/feishu/link'], ['GET', `/api/user/feishu/onboard/${'c'.repeat(32)}`], ['POST', '/api/user/feishu/authorize'], ['POST', '/api/user/feishu/docs/read']] as const) {
      const res = await h.call(method, path);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.json.error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    }
    expect((await h.call('GET', '/api/user/feishu/callback?code=c&state=s')).location).toBe('/settings?feishu=not_configured');
    expect(h.calls).toEqual([]);
  });
});

describe('/api/user/feishu/onboard', () => {
  it('begins, reads and cancels a session; ids are validated; the device code never appears', async () => {
    const ID = 'b'.repeat(32);
    const view = { id: ID, status: 'pending', qrUrl: 'https://open.feishu.cn/page/launcher?user_code=Y&from=onboard', expiresAt: 'e', intervalSec: 5, error: null, deviceCode: 'MUST-NOT-LEAK' };
    const h = await start(() => ({ status: 200, body: view }));
    const begun = await h.call('POST', '/api/user/feishu/onboard');
    expect(begun.json).toEqual({ id: ID, status: 'pending', qrUrl: view.qrUrl, expiresAt: 'e', intervalSec: 5, error: null });
    expect(begun.text).not.toContain('MUST-NOT-LEAK');
    expect((await h.call('GET', `/api/user/feishu/onboard/${ID}`)).status).toBe(200);
    expect((await h.call('DELETE', `/api/user/feishu/onboard/${ID}`)).status).toBe(200);
    const bad = await h.call('GET', '/api/user/feishu/onboard/..%2Fx');
    expect(bad.status).toBe(404);
    expect(h.calls.map((c) => `${c.req.method} ${c.req.path}`)).toEqual(['POST /onboard', `GET /onboard/${ID}`, `DELETE /onboard/${ID}`]);
    const missing = await start(() => ({ status: 404, body: { error: 'feishu_onboard_not_found' } }));
    expect((await missing.call('GET', `/api/user/feishu/onboard/${ID}`)).json.error.code).toBe('FEISHU_ONBOARD_NOT_FOUND');
  });
});

// specs/current/feishu-requirements.md — the second scan and the document
// operations: forwarded with the caller's own control key, typed errors, no
// token in any answer, a run's tool token (no user principal) refused.
describe('/api/user/feishu/authorize and /api/user/feishu/docs/:op', () => {
  it('authorize begins, reads and cancels a session with an explicit pick', async () => {
    const ID = 'd'.repeat(32);
    const view = { id: ID, status: 'pending', qrUrl: 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=1', expiresAt: 'e', intervalSec: 5, error: null, deviceCode: 'MUST-NOT-LEAK' };
    const h = await start(() => ({ status: 200, body: view }));
    const begun = await h.call('POST', '/api/user/feishu/authorize');
    expect(begun.json).toEqual({ id: ID, status: 'pending', qrUrl: view.qrUrl, expiresAt: 'e', intervalSec: 5, error: null });
    expect(begun.text).not.toContain('MUST-NOT-LEAK');
    expect((await h.call('GET', `/api/user/feishu/authorize/${ID}`)).status).toBe(200);
    expect((await h.call('DELETE', `/api/user/feishu/authorize/${ID}`)).status).toBe(200);
    expect((await h.call('GET', '/api/user/feishu/authorize/zz')).status).toBe(404);
    expect(h.calls.map((c) => [c.key, `${c.req.method} ${c.req.path}`])).toEqual([[CONTROL, 'POST /authorize'], [CONTROL, `GET /authorize/${ID}`], [CONTROL, `DELETE /authorize/${ID}`]]);
    const notLinked = await start(() => ({ status: 409, body: { error: 'feishu_not_linked' } }));
    expect((await notLinked.call('POST', '/api/user/feishu/authorize')).json.error.code).toBe('FEISHU_NOT_LINKED');
    // A foreign QR target is dropped.
    const evil = await start(() => ({ status: 200, body: { ...view, qrUrl: 'https://evil.example/x' } }));
    expect((await evil.call('POST', '/api/user/feishu/authorize')).json.qrUrl).toBeNull();
  });

  it('docs/:op forwards a named operation and maps typed errors; unknown ops and signed-out callers never reach the hub', async () => {
    const h = await start((req) => req.path === '/docs/read'
      ? { status: 200, body: { doc: { docToken: 'Dox1' }, markdown: '# A', sections: [] } }
      : req.path === '/docs/write'
        ? { status: 409, body: { error: 'feishu_needs_auth', reason: 'missing_scope', missing: ['docx:document:write_only'] } }
        : { status: 429, body: { error: 'feishu_rate_limited', retryAfterSec: 4 } });
    const read = await h.call('POST', '/api/user/feishu/docs/read', { doc: 'Dox1' });
    expect(read.json).toEqual({ doc: { docToken: 'Dox1' }, markdown: '# A', sections: [] });
    const write = await h.call('POST', '/api/user/feishu/docs/write', { doc: 'Dox1', markdown: '# A' });
    expect(write.status).toBe(409);
    expect(write.json.error).toMatchObject({ code: 'FEISHU_NEEDS_AUTH', details: { reason: 'missing_scope', missing: ['docx:document:write_only'] } });
    const limited = await h.call('POST', '/api/user/feishu/docs/comments', { doc: 'Dox1' });
    expect(limited.status).toBe(429);
    expect(limited.json.error).toMatchObject({ code: 'FEISHU_RATE_LIMITED', details: { retryAfterSec: 4 } });
    expect((await h.call('POST', '/api/user/feishu/docs/rm-rf', {})).status).toBe(404);
    // A browser page cannot reach the debug surface (product routes come with step 3).
    const fromPage = await fetch(`${h.base}/api/user/feishu/docs/read`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://web.test' }, body: '{"doc":"Dox1"}' });
    expect(fromPage.status).toBe(403);
    const fromSameOriginBrowser = await fetch(`${h.base}/api/user/feishu/docs/read`, { method: 'POST', headers: { 'content-type': 'application/json', origin: h.base, 'sec-fetch-site': 'same-origin' }, body: '{"doc":"Dox1"}' });
    expect(fromSameOriginBrowser.status).toBe(403);
    // A CLI cookie-session caller (`OD_SESSION_COOKIE_FILE` / `verify-wiki.py`) sends the daemon's own Origin for CSRF with no Sec-Fetch-* headers.
    const fromCliCookieSession = await fetch(`${h.base}/api/user/feishu/docs/read`, { method: 'POST', headers: { 'content-type': 'application/json', origin: h.base }, body: '{"doc":"Dox1"}' });
    expect(fromCliCookieSession.status).toBe(200);
    expect(h.calls.map((c) => [c.key, c.req.path, c.req.body])).toEqual([
      [CONTROL, '/docs/read', { doc: 'Dox1' }],
      [CONTROL, '/docs/write', { doc: 'Dox1', markdown: '# A' }],
      [CONTROL, '/docs/comments', { doc: 'Dox1' }],
      [CONTROL, '/docs/read', { doc: 'Dox1' }],
    ]);
    // A run's tool token is a service principal: hubTargetFor refuses it before the hub is called.
    const tool = await start(() => ({ status: 200, body: {} }), { signedIn: false });
    expect((await tool.call('POST', '/api/user/feishu/docs/read', { doc: 'Dox1' })).json.error.code).toBe('USER_PRINCIPAL_REQUIRED');
    expect((await tool.call('POST', '/api/user/feishu/authorize')).json.error.code).toBe('USER_PRINCIPAL_REQUIRED');
    expect(tool.calls).toEqual([]);
  });
});

describe('write allow-list and project location (spec §3a, §4)', () => {
  it('forwards the admin allow-list calls and maps admin refusals', async () => {
    const view = { entries: [{ spaceId: 'space_t', parentNodeToken: 'wikcnT', source: 'admin', addedBy: 'u1', addedAt: 'a' }], dryRunForced: true };
    const h = await start(() => ({ status: 200, body: view }));
    expect((await h.call('GET', '/api/admin/feishu/write-allowlist')).json).toEqual(view);
    expect((await h.call('POST', '/api/admin/feishu/write-allowlist', { spaceId: 'space_t', parentNodeToken: 'wikcnT' })).status).toBe(200);
    expect(h.calls.map((c) => [c.key, c.req.method, c.req.body ?? null])).toEqual([[CONTROL, 'GET', null], [CONTROL, 'POST', { spaceId: 'space_t', parentNodeToken: 'wikcnT' }]]);
    const denied = await start(() => ({ status: 403, body: { error: 'admin_required' } }));
    expect((await denied.call('GET', '/api/admin/feishu/write-allowlist')).json.error.code).toBe('FORBIDDEN');
  });

  it('project location: read needs project read, set needs project-level authority; missing location is typed', async () => {
    const h = await start((req) => req.method === 'GET'
      ? { status: 200, body: { projectKey: 'p1', target: null } }
      : { status: 403, body: { error: 'feishu_write_not_allowed', reason: 'outside_allowlist' } }, { projectAllowed: (_id, mode) => mode === 'read' });
    expect((await h.call('GET', '/api/projects/p1/feishu/target')).json).toEqual({ projectKey: 'p1', target: null });
    expect((await h.call('PUT', '/api/projects/p1/feishu/target', { spaceId: 's', parentNodeToken: 'n' })).status).toBe(403);
    expect(h.calls.map((c) => `${c.req.method} ${c.req.path}`)).toEqual(['GET /projects/p1/target?labels=1']);
    const ok = await start(() => ({ status: 403, body: { error: 'feishu_write_not_allowed', reason: 'outside_allowlist' } }));
    const refused = await ok.call('PUT', '/api/projects/p1/feishu/target', { spaceId: 's', parentNodeToken: 'n' });
    expect(refused.json.error).toMatchObject({ code: 'FEISHU_WRITE_NOT_ALLOWED', details: { reason: 'outside_allowlist' } });
    expect((await ok.call('PUT', '/api/projects/p1/feishu/target', { spaceId: 's' })).status).toBe(400);
    const missing = await start(() => ({ status: 409, body: { error: 'feishu_project_target_missing', reason: 'project_target_missing' } }));
    expect((await missing.call('POST', '/api/user/feishu/docs/create', { project: 'p1', title: 'x' })).json.error.code).toBe('FEISHU_PROJECT_TARGET_MISSING');
  });
});

describe('od feishu', () => {
  async function cli(args: string[], base: string, extra: { isTTY?: boolean } = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runFeishuCli(args, {
      baseUrl: async () => base,
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      sleep: async () => {},
      renderQr: async (text) => `[QR ${text}]`,
      ...extra,
    });
    return { code, out: out.join(''), err: err.join('') };
  }

  it('status --json, link prints the URL, unlink needs --yes on a non-TTY', async () => {
    const h = await start((req) => req.path === '/link'
      ? { status: 200, body: { authorizeUrl: 'https://accounts.feishu.cn/authorize?s=1', expiresAt: '2026-11-19T00:10:00.000Z' } }
      : { status: 200, body: STATUS });
    const status = await cli(['status', '--json'], h.base);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out)).toEqual(STATUS);
    const link = await cli(['link', '--method', 'oauth'], h.base);
    expect(link.code).toBe(0);
    expect(link.out).toContain('https://accounts.feishu.cn/authorize?s=1');
    expect(h.calls.find((call) => call.req.path === '/link')?.req.body).toEqual({});
    const refused = await cli(['unlink'], h.base, { isTTY: false });
    expect(refused.code).toBe(2);
    expect(h.calls.filter((c) => c.req.method === 'DELETE')).toEqual([]);
    expect((await cli(['unlink', '--yes', '--json'], h.base)).code).toBe(0);
    expect(h.calls.filter((c) => c.req.method === 'DELETE')).toHaveLength(1);
    expect((await cli(['frob'], h.base)).code).toBe(2);
  });

  it('requests group-notification consent only when explicitly selected for OAuth', async () => {
    const consent = { authorizeUrl: 'https://accounts.feishu.cn/authorize?s=1', expiresAt: '2026-11-19T00:10:00.000Z' };
    const h = await start((req) => ({ status: 200, body: req.path === '/link' ? consent : STATUS }));
    const status = await cli(['status'], h.base);
    expect(status.out).toContain('feishu link --method oauth --group-notifications');

    const optIn = await cli(['link', '--method', 'oauth', '--group-notifications', '--json'], h.base);
    expect(optIn.code).toBe(0);
    expect(JSON.parse(optIn.out)).toEqual(consent);
    expect(h.calls[1]).toEqual({ key: CONTROL, req: { method: 'POST', path: '/link', body: { scopeGroups: ['im'] } } });

    const qr = await cli(['link', '--method', 'qr', '--group-notifications'], h.base);
    expect(qr).toMatchObject({ code: 2, err: expect.stringContaining('feishu link --method oauth') });
    expect(h.calls).toHaveLength(2);
  });

  it('link (QR) prints the code, waits for the session and reports the result', async () => {
    const ID = 'a'.repeat(32);
    let reads = 0;
    const session = (status: string, error: string | null = null) => ({ status: 200, body: { id: ID, status, qrUrl: status === 'pending' ? 'https://open.feishu.cn/page/launcher?user_code=X&from=onboard' : null, expiresAt: 'e', intervalSec: 5, error } });
    const h = await start((req) => {
      if (req.method === 'POST' && req.path === '/onboard') return session('pending');
      reads += 1;
      return reads < 2 ? session('pending') : session('completed');
    });
    const ok = await cli(['link'], h.base);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('[QR https://open.feishu.cn/page/launcher?user_code=X&from=onboard]');
    expect(ok.out).toContain('Feishu account linked.');
    expect(h.calls.map((c) => `${c.req.method} ${c.req.path}`)).toEqual(['POST /onboard', `GET /onboard/${ID}`, `GET /onboard/${ID}`]);

    const elsewhere = await start((req) => (req.method === 'POST' ? session('pending') : session('failed', 'linked_elsewhere')));
    const refused = await cli(['link', '--json'], elsewhere.base);
    expect(refused.code).toBe(7);
    expect(JSON.parse(refused.out)).toMatchObject({ status: 'failed', error: 'linked_elsewhere' });
    expect(refused.err).toContain('[QR ');
    const expired = await start((req) => (req.method === 'POST' ? session('pending') : session('expired')));
    expect((await cli(['link'], expired.base)).code).toBe(3);
    const linked = await start(() => ({ status: 409, body: { error: 'feishu_already_linked' } }));
    expect((await cli(['link'], linked.base)).code).toBe(2);
    const relink = await start((req) => (req.method === 'POST' ? session('pending') : session('completed')));
    expect((await cli(['link', '--relink'], relink.base)).code).toBe(0);
    expect(relink.calls[0]!.req.body).toEqual({ relink: true });
    const noWait = await start(() => session('pending'));
    expect((await cli(['link', '--no-wait'], noWait.base)).code).toBe(0);
    expect(noWait.calls).toHaveLength(1);
  });

  it('authorize waits for the second scan; doc runs one operation; typed exit codes', async () => {
    const ID = 'e'.repeat(32);
    let reads = 0;
    const session = (status: string, error: string | null = null) => ({ status: 200, body: { id: ID, status, qrUrl: status === 'pending' ? 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=2' : null, expiresAt: 'e', intervalSec: 5, error } });
    const h = await start((req) => {
      if (req.path === '/authorize') return session('pending');
      if (req.path.startsWith('/authorize/')) { reads += 1; return reads < 2 ? session('pending') : session('completed'); }
      if (req.path === '/docs/read') return { status: 200, body: { markdown: '# 背景\n\n内容', sections: [] } };
      if (req.path === '/docs/create') return { status: 200, body: { docToken: 'Dox9', title: req.body?.title } };
      return { status: 409, body: { error: 'feishu_needs_auth', reason: 'not_authorized' } };
    });
    const ok = await cli(['authorize'], h.base);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('[QR https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=2]');
    expect(ok.out).toContain('Document access authorized.');
    const wrong = await start((req) => (req.path === '/authorize' ? session('pending') : session('failed', 'wrong_person')));
    const refused = await cli(['authorize', '--json'], wrong.base);
    expect(refused.code).toBe(7);
    expect(refused.err).toContain('Someone other than the linked Feishu account');

    const read = await cli(['doc', 'read', '--doc', 'https://x.feishu.cn/wiki/wikcnA'], h.base);
    expect(read).toMatchObject({ code: 0, out: '# 背景\n\n内容\n' });
    const created = await cli(['doc', 'create', '--space', 'my_library', '--title', '需求 X', '--json'], h.base);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.out)).toEqual({ docToken: 'Dox9', title: '需求 X' });
    expect(h.calls.find((c) => c.req.path === '/docs/create')!.req.body).toEqual({ spaceId: 'my_library', title: '需求 X' });
    expect((await cli(['doc', 'comments', '--doc', 'Dox9'], h.base)).code).toBe(8);
    expect((await cli(['doc', 'frob'], h.base)).code).toBe(2);
    expect((await cli(['doc', 'write', '--doc', 'Dox9'], h.base)).code).toBe(2);
    expect((await cli(['doc', 'read', '--bogus', 'x'], h.base)).code).toBe(2);
  });

  it('target, admin allowlist and doc --dry-run; guard refusals exit 9', async () => {
    const h = await start((req) => {
      if (req.path === '/projects/p1/target' || req.path === '/projects/p1/target?labels=1') return { status: 200, body: { projectKey: 'p1', target: req.method === 'PUT' ? { spaceId: 's', parentNodeToken: 'n', setAt: 'a' } : null } };
      if (req.path === '@allowlist') return { status: 200, body: { entries: [], dryRunForced: false } };
      if (req.path === '/docs/write') return { status: 200, body: { dryRun: true, plan: [{ action: 'insert_blocks', section: 'A', blocks: 2 }] } };
      return { status: 403, body: { error: 'feishu_write_not_allowed', reason: 'unregistered_doc' } };
    });
    expect((await cli(['target', 'p1'], h.base)).code).toBe(3);
    const set = await cli(['target', 'p1', '--space', 's', '--parent', 'n', '--json'], h.base);
    expect(set.code).toBe(0);
    expect(h.calls.find((c) => c.req.method === 'PUT')!.req.body).toEqual({ spaceId: 's', parentNodeToken: 'n' });
    expect((await cli(['target', 'p1', '--space', 's'], h.base)).code).toBe(2);
    const list = await cli(['admin', 'allowlist'], h.base);
    expect(list.out).toContain('every Feishu write is refused');
    expect((await cli(['admin', 'allowlist', 'add', '--space', 'space_t', '--parent', 'wikcnT'], h.base)).code).toBe(0);
    expect(h.calls.find((c) => c.req.path === '@allowlist' && c.req.method === 'POST')!.req.body).toEqual({ spaceId: 'space_t', parentNodeToken: 'wikcnT' });
    expect((await cli(['admin', 'allowlist', 'add'], h.base)).code).toBe(2);
    const { writeFile, mkdtemp } = await import('node:fs/promises');
    const dir = await mkdtemp(`${(await import('node:os')).tmpdir()}/od-feishu-`);
    await writeFile(`${dir}/r.md`, '# A\n\na\n');
    const dry = await cli(['doc', 'write', '--doc', 'Dox1', '--markdown-file', `${dir}/r.md`, '--dry-run'], h.base);
    expect(dry.code).toBe(0);
    expect(h.calls.find((c) => c.req.path === '/docs/write')!.req.body).toEqual({ doc: 'Dox1', markdown: '# A\n\na\n', dryRun: true });
    expect((await cli(['doc', 'status', '--doc', 'Dox1', '--state', 'draft'], h.base)).code).toBe(9);
  });

  it('exit codes: not linked 3, not configured 6', async () => {
    const unlinked = await start(() => ({ status: 200, body: { ...STATUS, linked: false, status: null } }));
    expect((await cli(['status'], unlinked.base)).code).toBe(3);
    const off = await start(() => ({ status: 404, body: { error: 'feishu_not_configured' } }));
    expect((await cli(['link', '--json'], off.base)).code).toBe(6);
  });
});
