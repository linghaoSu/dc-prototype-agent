import { afterEach, describe, expect, it } from 'vitest';

import { decodeAuditCursor } from '../src/server/audit-query.js';
import type { AuditRow, HubStore } from '../src/server/store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * F13d `/console/admin/audit`: operator identity from `HUB_ADMIN_USERS`, a
 * sealed GET-only console cookie or a Bearer, the shared audit query, and a
 * page that renders audit rows as stored and never a secret value.
 */
const CONSOLE_ORIGIN = 'https://hub.example.test';
const CIPHER_KEY = Buffer.alloc(32, 7);
const noRedirect = { redirect: 'manual' as const };
const ALICE_ID = String(ALICE.id);
const BOB_ID = String(BOB.id);

const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

async function fx(options: Parameters<typeof startGitLabHub>[0] = {}): Promise<GitLabHubFixture> {
  const created = await startGitLabHub({
    ...options,
    env: { HUB_ADMIN_USERS: ALICE_ID, HUB_CONSOLE_URL: CONSOLE_ORIGIN, ...options.env },
  });
  fixtures.push(created);
  return created;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const page = (f: GitLabHubFixture, query = '', headers: Record<string, string> = {}) =>
  fetch(`${f.hubUrl}/console/admin/audit${query}`, { ...noRedirect, headers });
const auditOf = async (store: HubStore, action: string): Promise<AuditRow[]> => (await store.listAudit()).filter((row) => row.action === action);

/** Drive /console/admin/login -> fake GitLab -> callback like a browser; returns the callback response and the flow cookie. */
async function consoleLogin(f: GitLabHubFixture, asUser: number | null) {
  f.gitlab.browserUserId = asUser;
  const start = await fetch(`${f.hubUrl}/console/admin/login`, noRedirect);
  if (start.status !== 302) return { start, callback: null as Response | null };
  const flowCookie = (start.headers.get('set-cookie') ?? '').split(';')[0]!;
  const gitlab = await fetch(start.headers.get('location')!, noRedirect);
  expect(gitlab.status).toBe(302);
  const back = new URL(gitlab.headers.get('location')!);
  expect(back.origin).toBe(CONSOLE_ORIGIN);
  const callback = await fetch(`${f.hubUrl}${back.pathname}${back.search}`, { ...noRedirect, headers: { cookie: flowCookie } });
  return { start, callback };
}

function consoleCookieFrom(res: Response): string | null {
  const all = res.headers.getSetCookie();
  const hit = all.find((c) => c.startsWith('od_hub_console='));
  return hit ? hit.split(';')[0]! : null;
}

const reveal = (f: GitLabHubFixture, key: string, names: string[], purpose: Record<string, unknown>) =>
  fetch(`${f.hubUrl}/api/v1/me/secrets/reveal`, { method: 'POST', headers: { ...bearer(key), 'content-type': 'application/json' }, body: JSON.stringify({ names, purpose }) });
const putSecret = (f: GitLabHubFixture, key: string, name: string, value: string) =>
  fetch(`${f.hubUrl}/api/v1/me/secrets/${name}`, { method: 'PUT', headers: { ...bearer(key), 'content-type': 'application/json' }, body: JSON.stringify({ value }) });

describe.each([['memory'], ['sqlite']] as const)('admin audit console (%s)', (storeKind) => {
  it('P1 anonymous is sent to /console/admin/login without a cookie; with GitLab disabled the page is a 401 error page but Bearer still works', async () => {
    const f = await fx({ store: storeKind });
    const anon = await page(f);
    expect(anon.status).toBe(302);
    expect(anon.headers.get('location')).toBe('/console/admin/login');
    expect(anon.headers.get('set-cookie')).toBeNull();

    // Auth-disabled hub: no GitLab, an operator seeded with a control key.
    const { createHubServer } = await import('../src/server/http.js');
    const { MemoryHubStore } = await import('../src/server/memory-store.js');
    const { parseHubConfig } = await import('../src/server/config.js');
    const store = new MemoryHubStore({});
    await store.createUser({ id: 'op1', email: 'op@example.test', name: 'Op' });
    await store.issueApiKey({ userId: 'op1', kind: 'control', secret: 'odc_operator_key' });
    const hub = createHubServer({ store, config: parseHubConfig({ HUB_ADMIN_USERS: 'op1' }), cipher: createTokenCipher(CIPHER_KEY) });
    const { url } = await hub.listen(0);
    try {
      const noAuth = await fetch(`${url}/console/admin/audit`, noRedirect);
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers.get('content-type')).toContain('text/html');
      expect(await noAuth.text()).toContain('sign_in_required');
      expect((await fetch(`${url}/console/admin/login`, noRedirect)).status).toBe(501);
      const withBearer = await fetch(`${url}/console/admin/audit`, { ...noRedirect, headers: bearer('odc_operator_key') });
      expect(withBearer.status).toBe(200);
      expect(await withBearer.text()).toContain('Audit console');
    } finally {
      await hub.close();
      await store.close();
    }
  });

  it('P2 Alice (operator) logs in: sealed console cookie bound to /console/admin, console_login audited, 302 to the fixed page; flow cookies of other kinds never yield a console cookie', async () => {
    const f = await fx({ store: storeKind });
    const { start, callback } = await consoleLogin(f, ALICE.id);
    expect(start.status).toBe(302);
    expect(start.headers.get('set-cookie')).toMatch(/^od_hub_oauth=[A-Za-z0-9_-]+; Path=\/console\/oauth; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
    expect(new URL(start.headers.get('location')!).origin).toBe(f.gitlab.url);
    expect(callback!.status).toBe(302);
    expect(callback!.headers.get('location')).toBe('/console/admin/audit');
    const cookies = callback!.headers.getSetCookie();
    const consoleCookie = cookies.find((c) => c.startsWith('od_hub_console='))!;
    expect(consoleCookie).toMatch(/^od_hub_console=[A-Za-z0-9_-]+; Path=\/console\/admin; HttpOnly; SameSite=Lax; Max-Age=28800; Secure$/);
    // The flow cookie is cleared in the same response.
    expect(cookies.some((c) => c.startsWith('od_hub_oauth=;') && c.includes('Max-Age=0'))).toBe(true);
    const login = await auditOf(f.store, 'console_login');
    expect(login).toHaveLength(1);
    expect(login[0]).toMatchObject({ actorUserId: ALICE_ID, workspaceId: null });
    // The cookie opens the page.
    const res = await page(f, '', { cookie: consoleCookie.split(';')[0]! });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Audit console');
    expect(body).toContain(ALICE.name);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    // A daemon-flow cookie presented as the console cookie is garbage to the console handler: back to login, never 500.
    const forged = createTokenCipher(CIPHER_KEY).encrypt(JSON.stringify({ kind: 'daemon', state: 's', verifier: 'v', at: Date.now(), daemon: { redirectUri: 'https://x/', state: 's', challenge: 'c', deviceLabel: null } })).toString('base64url');
    const wrongKind = await page(f, '', { cookie: `od_hub_console=${forged}` });
    expect(wrongKind.status).toBe(302);
    expect(wrongKind.headers.get('location')).toBe('/console/admin/login');
    // And a console payload in the OAuth callback's flow cookie is not a console login.
    const consoleAsFlow = createTokenCipher(CIPHER_KEY).encrypt(JSON.stringify({ kind: 'console', userId: ALICE_ID, at: Date.now() })).toString('base64url');
    const cb = await fetch(`${f.hubUrl}/console/oauth/callback?code=x&state=y`, { ...noRedirect, headers: { cookie: `od_hub_oauth=${consoleAsFlow}` } });
    expect(cb.status).toBe(400);
    expect(consoleCookieFrom(cb)).toBeNull();
  });

  it('P3 Bob (not an operator) is 403 admin_required via cookie flow and via Bearer, audited console_admin_denied, no console cookie; a forged cookie is a 302 to login', async () => {
    const f = await fx({ store: storeKind });
    const { callback } = await consoleLogin(f, BOB.id);
    expect(callback!.status).toBe(403);
    expect(await callback!.text()).toContain('admin_required');
    expect(consoleCookieFrom(callback!)).toBeNull();
    const denied = await auditOf(f.store, 'console_admin_denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ actorUserId: BOB_ID, workspaceId: null });
    const bob = await loginViaHttp(f, BOB.id);
    const viaBearer = await page(f, '', bearer(bob.controlKey));
    expect(viaBearer.status).toBe(403);
    expect(await viaBearer.text()).toContain('admin_required');
    expect(consoleCookieFrom(viaBearer)).toBeNull();
    // Sealed under a different key: unreadable, treated as absent.
    const forged = createTokenCipher(Buffer.alloc(32, 9)).encrypt(JSON.stringify({ kind: 'console', userId: ALICE_ID, at: Date.now() })).toString('base64url');
    const res = await page(f, '', { cookie: `od_hub_console=${forged}` });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/console/admin/login');
    expect((await page(f, '', { cookie: 'od_hub_console=!!!not-base64!!!' })).status).toBe(302);
    // Expired console cookie (older than 8h) is absent too.
    const stale = createTokenCipher(CIPHER_KEY).encrypt(JSON.stringify({ kind: 'console', userId: ALICE_ID, at: f.clock.now.getTime() - 9 * 3600_000 })).toString('base64url');
    expect((await page(f, '', { cookie: `od_hub_console=${stale}` })).status).toBe(302);
    // Empty HUB_ADMIN_USERS: even Alice is refused, nothing is issued.
    const none = await fx({ store: storeKind, env: { HUB_ADMIN_USERS: '' } });
    const alice = await loginViaHttp(none, ALICE.id);
    expect((await page(none, '', bearer(alice.controlKey))).status).toBe(403);
    const cb = await consoleLogin(none, ALICE.id);
    expect(cb.callback!.status).toBe(403);
    expect(consoleCookieFrom(cb.callback!)).toBeNull();
  });

  it('P3b an operator\'s odr_ runtime key never opens the console: 403 control_key_required, audited reveal_denied-style, no console cookie', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const res = await page(f, '', bearer(alice.runtimeKey));
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain('control_key_required');
    expect(body).not.toContain('Audit console');
    expect(consoleCookieFrom(res)).toBeNull();
    const denied = await auditOf(f.store, 'reveal_denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ actorUserId: ALICE_ID, workspaceId: null, details: { reason: 'runtime_key', kind: 'runtime', surface: '/console/admin/audit' } });
    // The same odr_ against the JSON export is refused identically.
    const api = await fetch(`${f.hubUrl}/api/v1/admin/audit`, { headers: bearer(alice.runtimeKey) });
    expect(api.status).toBe(403);
    expect(await api.json()).toEqual({ error: 'control_key_required' });
    expect(await auditOf(f.store, 'reveal_denied')).toHaveLength(2);
    // The control key still works.
    expect((await page(f, '', bearer(alice.controlKey))).status).toBe(200);
  });

  it('P4 filters: action shows both users\' secret_read rows only; actor/daemon/run/since/until narrow; other actions listed', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    expect((await putSecret(f, alice.controlKey, 'OPENAI_API_KEY', 'sk-alice-value-a1b2')).status).toBe(200);
    expect((await putSecret(f, bob.controlKey, 'OPENAI_API_KEY', 'sk-bob-value-c3d4')).status).toBe(200);
    f.clock.now = new Date(f.clock.now.getTime() + 60_000);
    expect((await reveal(f, alice.runtimeKey, ['OPENAI_API_KEY'], { kind: 'run', daemonInstanceId: 'daemon-alice', runId: 'run-alice' })).status).toBe(200);
    f.clock.now = new Date(f.clock.now.getTime() + 60_000);
    expect((await reveal(f, bob.runtimeKey, ['OPENAI_API_KEY', 'CODEX_API_KEY'], { kind: 'run', daemonInstanceId: 'daemon-bob', runId: 'run-bob' })).status).toBe(200);
    // secret_unavailable: corrupt Bob's row, reveal again.
    const row = (await f.store.getUserSecrets(BOB_ID, ['OPENAI_API_KEY']))[0]!;
    await f.store.putUserSecret({ ...row, valueEnc: Buffer.alloc(5) }, f.clock.now, () => ({}));
    f.clock.now = new Date(f.clock.now.getTime() + 60_000);
    await reveal(f, bob.runtimeKey, ['OPENAI_API_KEY'], { kind: 'run', daemonInstanceId: 'daemon-bob', runId: 'run-bob-2' });
    const ids = (body: string) => [...body.matchAll(/<td class="mono">(\d+)<\/td>\s*<td class="mono">20/g)].map((m) => Number(m[1]));
    const rowsOf = async (query: string) => {
      const res = await page(f, query, bearer(alice.controlKey));
      expect(res.status).toBe(200);
      return res.text();
    };
    const all = await f.store.listAudit();
    const secretReads = all.filter((r) => r.action === 'secret_read').map((r) => r.id);
    expect(secretReads).toHaveLength(3);
    const byAction = await rowsOf('?action=secret_read');
    expect(ids(byAction)).toEqual(secretReads);
    expect(byAction).toContain(ALICE_ID);
    expect(byAction).toContain(BOB_ID);
    expect(byAction).not.toContain('secret_unavailable</td>');
    expect(ids(await rowsOf('?action=secret_read&actor=' + BOB_ID))).toEqual(all.filter((r) => r.action === 'secret_read' && r.actorUserId === BOB_ID).map((r) => r.id));
    expect(ids(await rowsOf('?daemon=daemon-alice'))).toEqual(all.filter((r) => r.details?.daemonInstanceId === 'daemon-alice').map((r) => r.id));
    expect(ids(await rowsOf('?run=run-bob-2'))).toEqual(all.filter((r) => r.details?.runId === 'run-bob-2').map((r) => r.id));
    const unavailable = all.filter((r) => r.action === 'secret_unavailable');
    expect(unavailable).toHaveLength(1);
    expect(ids(await rowsOf('?action=secret_unavailable,login'))).toEqual(all.filter((r) => r.action === 'secret_unavailable' || r.action === 'login').map((r) => r.id));
    // since/until window: only rows at exactly the middle minute.
    const mid = all.find((r) => r.details?.runId === 'run-bob')!;
    const from = encodeURIComponent(mid.at);
    const to = encodeURIComponent(new Date(Date.parse(mid.at) + 60_000).toISOString());
    expect(ids(await rowsOf(`?since=${from}&until=${to}`))).toEqual(all.filter((r) => r.at >= mid.at && r.at < new Date(Date.parse(mid.at) + 60_000).toISOString()).map((r) => r.id));
    // Default window is the last 24h: with the clock moved 2 days on, the unfiltered page is empty; an explicit since shows rows again.
    f.clock.now = new Date(f.clock.now.getTime() + 2 * 24 * 3600_000);
    expect(ids(await rowsOf(''))).toEqual([]);
    expect(await rowsOf('')).toMatch(/No audit rows/);
    expect(ids(await rowsOf('?since=2026-09-01T00:00:00Z')).length).toBe(all.length);
    // Every checkbox action from the spec list is offered.
    const form = await rowsOf('');
    for (const a of ['secret_read', 'secret_unavailable', 'reveal_denied', 'secrets_rewrapped', 'secret_rewrap_failed', 'secret_set', 'secret_delete', 'settings_put', 'session_issued', 'session_revoked', 'key_revoked', 'login', 'console_login', 'console_admin_denied']) {
      expect(form).toContain(`value="${a}"`);
    }
  });

  it('P5 pagination: limit=3 over 7 rows yields 3 rows + an Older link whose cursor is the last id and keeps the action filter; following twice ends without a link', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    for (let i = 0; i < 7; i += 1) await f.store.appendAudit({ actorUserId: 'x', workspaceId: null, action: 'probe_event', target: `t${i}` });
    const ids = (body: string) => [...body.matchAll(/<td class="mono">(\d+)<\/td>\s*<td class="mono">20/g)].map((m) => Number(m[1]));
    const olderHref = (body: string) => {
      const m = /href="([^"]*cursor&#61;[^"]*)">Older/.exec(body);
      return m ? m[1]!.replace(/&amp;/g, '&').replace(/&#61;/g, '=') : null;
    };
    const first = await (await page(f, '?action=probe_event&limit=3', bearer(alice.controlKey))).text();
    const firstIds = ids(first);
    expect(firstIds).toHaveLength(3);
    const href1 = olderHref(first)!;
    expect(href1).toBeTruthy();
    const q1 = new URL(href1, f.hubUrl);
    expect(q1.pathname).toBe('/console/admin/audit');
    expect(q1.searchParams.get('action')).toBe('probe_event');
    expect(q1.searchParams.get('limit')).toBe('3');
    expect(decodeAuditCursor(q1.searchParams.get('cursor'))).toBe(firstIds[2]);
    const second = await (await page(f, q1.search, bearer(alice.controlKey))).text();
    const secondIds = ids(second);
    expect(secondIds).toHaveLength(3);
    expect(secondIds[0]).toBeGreaterThan(firstIds[2]!);
    const href2 = olderHref(second)!;
    const third = await (await page(f, new URL(href2, f.hubUrl).search, bearer(alice.controlKey))).text();
    expect(ids(third)).toHaveLength(1);
    expect(olderHref(third)).toBeNull();
    expect([...firstIds, ...secondIds, ...ids(third)]).toEqual([...firstIds, ...secondIds, ...ids(third)].slice().sort((a, b) => a - b));
    // limit out of range / invalid cursor / invalid since are 400 error pages.
    for (const q of ['?limit=201', '?limit=0', '?cursor=!!!', '?since=yesterday', '?until=never', '?action=Bad!']) {
      const bad = await page(f, q, bearer(alice.controlKey));
      expect(bad.status, q).toBe(400);
      expect(bad.headers.get('content-type')).toContain('text/html');
    }
  });

  it('P6 value-free: a revealed sentinel never appears on the page under any filter; the tail appears only inside the escaped details block; no script; CSP set', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const sentinel = 'SENTINEL-plaintext-Zq9x7Kp2';
    expect((await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', sentinel)).status).toBe(200);
    expect((await reveal(f, alice.runtimeKey, ['ANTHROPIC_API_KEY'], { kind: 'run', daemonInstanceId: 'd1', runId: 'r1' })).status).toBe(200);
    for (const q of ['', '?action=secret_read', '?action=secret_set', '?actor=' + ALICE_ID, '?daemon=d1', '?run=r1', '?since=2026-09-01T00:00:00Z&limit=200']) {
      const res = await page(f, q, bearer(alice.controlKey));
      expect(res.status, q).toBe(200);
      const body = await res.text();
      expect(body, q).not.toContain(sentinel);
      expect(body.toLowerCase(), q).not.toContain('<script');
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    }
    const body = await (await page(f, '?action=secret_set', bearer(alice.controlKey))).text();
    const tail = sentinel.slice(-4);
    // Tail is stored metadata (S1) and may show, but only inside the <details> block.
    const details = body.slice(body.indexOf('<details'), body.lastIndexOf('</details>'));
    const outside = body.replace(/<details[\s\S]*?<\/details>/g, '');
    expect(details).toContain(tail);
    expect(outside).not.toContain(tail);
    expect(details).toContain('&quot;tail&quot;');
  });

  it('P7 invalid since / cursor render the 400 error page, not JSON', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const res = await page(f, '?since=not-a-date', bearer(alice.controlKey));
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain('invalid_since');
    expect(body.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(await (await page(f, '?cursor=%00', bearer(alice.controlKey))).text()).toContain('invalid_cursor');
  });

  it('P7c datetime-local since/until are UTC as labelled and echo back unchanged, so re-submitting never drifts (host TZ independent)', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const q = '?since=2026-09-08T13:00:00&until=2026-09-09T01:30:00';
    const body = await (await page(f, q, bearer(alice.controlKey))).text();
    expect(body).toContain('name="since" value="2026-09-08T13:00:00"');
    expect(body).toContain('name="until" value="2026-09-09T01:30:00"');
    // Same page, Z-suffixed: identical echo — the two spellings are the same instant.
    const z = await (await page(f, '?since=2026-09-08T13:00:00Z&until=2026-09-09T01:30:00Z', bearer(alice.controlKey))).text();
    expect(z).toContain('name="since" value="2026-09-08T13:00:00"');
    expect(z).toContain('name="until" value="2026-09-09T01:30:00"');
    // And the JSON export reads the same window for both spellings.
    const rowsFor = async (query: string) => ((await (await fetch(`${f.hubUrl}/api/v1/admin/audit${query}`, { headers: bearer(alice.controlKey) })).json()) as { events: Array<{ id: number }> }).events.map((e) => e.id);
    expect(await rowsFor(q)).toEqual(await rowsFor('?since=2026-09-08T13:00:00Z&until=2026-09-09T01:30:00Z'));
  });

  it('P7b an echoed filter value spelling the {{#each}} slot marker cannot splice template blocks into the form', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    for (const q of ['?actor=%00each:0%00', '?daemon=%00each:2%00', '?run=x%00each:1%00y']) {
      const res = await page(f, q, bearer(alice.controlKey));
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain(String.fromCharCode(0));
      // The value attribute holds the NUL-stripped text and nothing else.
      const key = q.slice(1).split('=')[0]!;
      const echoed = decodeURIComponent(q.slice(1).split('=')[1]!).replace(/\u0000/g, '');
      expect(body).toContain(`name="${key}" value="${echoed}"`);
      expect(body).not.toMatch(new RegExp(`value="[^"]*<tr`));
    }
  });

  it('P8 key panel: a retired loadable key with rows shows its count and the rewrap hint; after rewrap it reads safe to remove; an unknown key is NOT LOADABLE', async () => {
    const kA = Buffer.alloc(32, 7); // the fixture's TOKEN_ENC_KEY
    const kB = Buffer.alloc(32, 8);
    const kC = Buffer.alloc(32, 9);
    const first = await fx({ store: storeKind });
    const alice = await loginViaHttp(first, ALICE.id);
    expect((await putSecret(first, alice.controlKey, 'OPENAI_API_KEY', 'sk-under-a-1111')).status).toBe(200);
    const idA = createTokenCipher(kA).keyId;
    const idB = createTokenCipher(kB).keyId;
    const idC = createTokenCipher(kC).keyId;
    // A row sealed under an unknown key C, planted through the store.
    await first.store.putUserSecret({ userId: ALICE_ID, name: 'GEMINI_API_KEY', valueEnc: createTokenCipher(kC).encrypt('sk-under-c-9999'), keyId: idC, tail: '9999' }, first.clock.now, () => ({}));
    await first.hub.close();
    const rotated = await startGitLabHub({
      store: storeKind, storeInstance: first.store, gitlabInstance: first.gitlab,
      cipher: createTokenCipher({ current: kB, previous: [kA] }),
      env: { HUB_ADMIN_USERS: ALICE_ID, HUB_CONSOLE_URL: CONSOLE_ORIGIN, TOKEN_ENC_KEY: kB.toString('base64'), TOKEN_ENC_KEYS_PREVIOUS: kA.toString('base64') },
    });
    fixtures.push(rotated);
    const before = await (await page(rotated, '', bearer(alice.controlKey))).text();
    const keyRow = (body: string, id: string) => {
      const at = body.indexOf(`<td class="mono">${id}</td>`);
      expect(at, id).toBeGreaterThan(-1);
      return body.slice(at, body.indexOf('</tr>', at));
    };
    expect(keyRow(before, idB)).toContain('current');
    expect(keyRow(before, idA)).toContain('<td>1</td>');
    expect(keyRow(before, idA)).toContain('od-hub admin rewrap');
    expect(keyRow(before, idA)).not.toContain('Safe to remove');
    expect(keyRow(before, idC)).toContain('NOT LOADABLE');
    // Grants count from the two device logins (Alice) is shown for the key they were sealed under.
    expect(before).toContain('OAuth grants');
    const { SecretRewrapService } = await import('../src/server/secret-rewrap-service.js');
    const report = await new SecretRewrapService({ store: rotated.store, cipher: createTokenCipher({ current: kB, previous: [kA] }), now: () => rotated.clock.now, log: () => {} })
      .rewrap({ fromKeyIds: 'all-retired', toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' });
    // A rewrapped; the unknown C row is reported and remains.
    expect(report.remaining).toBe(1);
    const after = await (await page(rotated, '?action=secrets_rewrapped', bearer(alice.controlKey))).text();
    const grantsUnderA = (await rotated.store.countOAuthGrantsByKeyId()).find((g) => g.keyId === idA)?.count ?? 0;
    if (grantsUnderA === 0) expect(keyRow(after, idA)).toContain('Safe to remove');
    else expect(keyRow(after, idA)).not.toContain('od-hub admin rewrap');
    expect(keyRow(after, idA)).toContain('<td>0</td>');
    expect(after).toContain('secrets_rewrapped</td>');
    expect(after).toContain(`>${idA}</td>`);
  });

  it('P9 /console/admin/audit and /console/admin/login are never swallowed by the /console/* 404', async () => {
    const f = await fx({ store: storeKind });
    expect((await page(f)).status).toBe(302);
    expect((await fetch(`${f.hubUrl}/console/admin/login`, noRedirect)).status).toBe(302);
    const other = await fetch(`${f.hubUrl}/console/admin/nope`, noRedirect);
    expect(other.status).toBe(404);
    expect(await other.text()).toContain('not_found');
  });
});
