import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { BROWSER_CODE_TTL_MS } from '../src/server/auth-service.js';
import { hashApiKey } from '../src/server/ids.js';
import { pkceChallenge, SECRET_PATTERN } from '../src/server/oauth-secrets.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { ALICE, BOB, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * F10b: a daemon logs a user in through the hub's browser authorization-code
 * flow. Two PKCE pairs (daemon<->hub, hub<->GitLab), one-time code bound to the
 * daemon's verifier, keys minted only at exchange, exact-origin allowlist.
 */
const DAEMON_ORIGIN = 'https://daemon.example.test';
const LOOPBACK_ORIGIN = 'http://127.0.0.1:17456';
const CONSOLE_ORIGIN = 'https://hub.example.test';
const CIPHER_KEY = Buffer.alloc(32, 7);
const noRedirect = { redirect: 'manual' as const };

const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

async function fx(options: Parameters<typeof startGitLabHub>[0] = {}): Promise<GitLabHubFixture> {
  const created = await startGitLabHub({
    ...options,
    env: { HUB_ALLOWED_DAEMON_REDIRECTS: `${DAEMON_ORIGIN},${LOOPBACK_ORIGIN}`, HUB_CONSOLE_URL: CONSOLE_ORIGIN, ...options.env },
  });
  fixtures.push(created);
  return created;
}

const mintVerifier = () => randomBytes(32).toString('base64url');

function authorizeUrl(f: GitLabHubFixture, params: Record<string, string | undefined>): string {
  const url = new URL(`${f.hubUrl}/console/oauth/authorize`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

interface DaemonLoginInput {
  redirectUri?: string;
  stateB?: string;
  verifierB?: string;
  deviceLabel?: string;
  asUser?: number | null;
}

/** Drive authorize -> fake GitLab -> callback like a browser, carrying the cookie by hand. */
async function startDaemonLogin(f: GitLabHubFixture, input: DaemonLoginInput = {}) {
  const redirectUri = input.redirectUri ?? `${DAEMON_ORIGIN}/api/auth/callback`;
  const stateB = input.stateB ?? 'st+/=~B1';
  const verifierB = input.verifierB ?? mintVerifier();
  f.gitlab.browserUserId = input.asUser === undefined ? ALICE.id : input.asUser;
  const start = await fetch(authorizeUrl(f, {
    redirect_uri: redirectUri,
    state: stateB,
    code_challenge: pkceChallenge(verifierB),
    code_challenge_method: 'S256',
    device_label: input.deviceLabel,
  }), noRedirect);
  if (start.status !== 302) return { start, callback: null as Response | null, cookie: '', location: null as string | null, stateB, verifierB, redirectUri };
  const cookie = start.headers.get('set-cookie') ?? '';
  const location = start.headers.get('location')!;
  const gitlab = await fetch(location, noRedirect);
  expect(gitlab.status).toBe(302);
  const back = new URL(gitlab.headers.get('location')!);
  expect(back.origin).toBe(CONSOLE_ORIGIN);
  const callback = await fetch(`${f.hubUrl}${back.pathname}${back.search}`, { ...noRedirect, headers: { cookie: cookie.split(';')[0]! } });
  return { start, callback, cookie, location, stateB, verifierB, redirectUri };
}

async function completeDaemonLogin(f: GitLabHubFixture, input: DaemonLoginInput = {}) {
  const login = await startDaemonLogin(f, input);
  expect(login.callback!.status).toBe(302);
  const target = new URL(login.callback!.headers.get('location')!);
  return { ...login, code: target.searchParams.get('code')!, target };
}

const exchange = (f: GitLabHubFixture, body: unknown, raw = false) =>
  fetch(`${f.hubUrl}/api/v1/auth/browser/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ? (body as string) : JSON.stringify(body),
  });

const me = (f: GitLabHubFixture, key: string) => fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${key}` } });

function sealCookie(payload: unknown): string {
  return createTokenCipher(CIPHER_KEY).encrypt(JSON.stringify(payload)).toString('base64url');
}

describe.each([['memory'], ['sqlite']] as const)('daemon browser login (%s)', (storeKind) => {
  it('authorize: 302 to GitLab with the hub pair only; the daemon pair never reaches GitLab', async () => {
    const f = await fx({ store: storeKind });
    const verifierB = mintVerifier();
    const stateB = 'daemon-state-B';
    const { start, cookie, location } = await startDaemonLogin(f, { verifierB, stateB });
    expect(start.status).toBe(302);
    const auth = new URL(location!);
    expect(auth.origin).toBe(f.gitlab.url);
    expect(auth.pathname).toBe('/oauth/authorize');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(auth.searchParams.get('code_challenge')).toMatch(SECRET_PATTERN);
    expect(auth.searchParams.get('code_challenge')).not.toBe(pkceChallenge(verifierB));
    expect(auth.searchParams.get('state')).toMatch(SECRET_PATTERN);
    expect(auth.searchParams.get('state')).not.toBe(stateB);
    expect(auth.searchParams.get('redirect_uri')).toBe(`${CONSOLE_ORIGIN}/console/oauth/callback`);
    expect(location).not.toContain('daemon.example.test');
    expect(location).not.toContain(stateB);
    expect(cookie).toMatch(/^od_hub_oauth=[A-Za-z0-9_-]+; Path=\/console\/oauth; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
    expect(start.headers.get('cache-control')).toBe('no-store');
  });

  it('callback: 302 to the daemon with a fresh code and the byte-exact daemon state; no keys minted yet', async () => {
    const f = await fx({ store: storeKind });
    const stateB = 'st+/=~B1';
    const { callback, redirectUri } = await startDaemonLogin(f, { stateB });
    expect(callback!.status).toBe(302);
    const target = new URL(callback!.headers.get('location')!);
    expect(target.origin + target.pathname).toBe(redirectUri);
    expect(target.searchParams.get('state')).toBe(stateB);
    expect(target.searchParams.get('code')).toMatch(SECRET_PATTERN);
    expect([...target.searchParams.keys()].sort()).toEqual(['code', 'state']);
    expect(target.hash).toBe('');
    expect(callback!.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(callback!.headers.get('cache-control')).toBe('no-store');
    expect(callback!.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await callback!.text()).toBe('');
    expect(await f.store.listUserKeys(String(ALICE.id), f.clock.now)).toEqual([]);
    expect((await f.store.listAudit()).filter((a) => a.action === 'session_issued')).toHaveLength(0);
  });

  it('exchange: mints exactly one control + one runtime key, returns LoginResult, audits without secrets', async () => {
    const f = await fx({ store: storeKind });
    const { code, verifierB, redirectUri } = await completeDaemonLogin(f);
    const res = await exchange(f, { code, code_verifier: verifierB, redirect_uri: redirectUri });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = await res.json() as { controlKey: string; runtimeKey: string; apiUrl: string; linkUrl: string; user: Record<string, unknown> };
    expect(Object.keys(body).sort()).toEqual(['apiUrl', 'controlKey', 'linkUrl', 'runtimeKey', 'user']);
    expect(body.controlKey).toMatch(/^odc_/);
    expect(body.runtimeKey).toMatch(/^odr_/);
    expect(body.apiUrl).toBe(f.hubUrl);
    expect(body.user).toEqual({ id: String(ALICE.id), email: ALICE.email, name: ALICE.name, image: ALICE.avatar_url });
    expect((await me(f, body.controlKey)).status).toBe(200);
    expect((await me(f, body.runtimeKey)).status).toBe(200);
    const keys = await f.store.listUserKeys(String(ALICE.id), f.clock.now);
    expect(keys.map((k) => k.kind).sort()).toEqual(['control', 'runtime']);
    expect(keys.every((k) => k.deviceLabel === 'browser:daemon.example.test')).toBe(true);
    expect(keys.every((k) => k.expiresAt === new Date(f.clock.now.getTime() + f.config.controlKeyTtlMs).toISOString())).toBe(true);
    const issued = (await f.store.listAudit()).filter((a) => a.action === 'session_issued');
    expect(issued).toHaveLength(1);
    expect(issued[0]!.actorUserId).toBe(String(ALICE.id));
    expect(issued[0]!.target).toBe(keys.find((k) => k.kind === 'control')!.id);
    expect(issued[0]!.details).toEqual({
      controlKeyId: keys.find((k) => k.kind === 'control')!.id,
      runtimeKeyId: keys.find((k) => k.kind === 'runtime')!.id,
      deviceLabel: 'browser:daemon.example.test',
      redirectOrigin: DAEMON_ORIGIN,
    });
    const serialized = JSON.stringify(issued[0]!.details);
    expect(serialized).not.toContain(body.controlKey);
    expect(serialized).not.toContain(body.runtimeKey);
    expect(serialized).not.toContain(code);
    expect(serialized).not.toContain(hashApiKey(code));
    // The full audit trail also never carries the code or its hash.
    const everything = JSON.stringify(await f.store.listAudit());
    expect(everything).not.toContain(code);
    expect(everything).not.toContain(hashApiKey(code));
    expect(everything).not.toContain(verifierB);
  });

  it('exchange compares redirect_uri after URL normalisation, so an equivalent spelling does not burn the code', async () => {
    const f = await fx({ store: storeKind });
    const { code, verifierB } = await completeDaemonLogin(f);
    const daemon = new URL(DAEMON_ORIGIN);
    const defaultPort = daemon.protocol === 'https:' ? '443' : '80';
    const spelled = `${daemon.protocol}//${daemon.hostname.toUpperCase()}:${daemon.port || defaultPort}/api/auth/callback`;
    const res = await exchange(f, { code, code_verifier: verifierB, redirect_uri: spelled });
    expect(res.status).toBe(200);
  });

  it('exchange without redirect_uri in the body still succeeds (the field is optional)', async () => {
    const f = await fx({ store: storeKind });
    const { code, verifierB } = await completeDaemonLogin(f);
    const res = await exchange(f, { code, code_verifier: verifierB });
    expect(res.status).toBe(200);
  });

  it('device_label: server-enforced browser: prefix, whitespace normalisation, 64-char cap', async () => {
    const f = await fx({ store: storeKind });
    const { code, verifierB } = await completeDaemonLogin(f, { deviceLabel: '  inst-01 ' });
    expect((await exchange(f, { code, code_verifier: verifierB })).status).toBe(200);
    const keys = await f.store.listUserKeys(String(ALICE.id), f.clock.now);
    expect(keys.every((k) => k.deviceLabel === 'browser:inst-01')).toBe(true);
    // A client-side `browser:` prefix is not doubled up but still server-owned.
    const second = await completeDaemonLogin(f, { deviceLabel: 'a  b\tc' });
    expect((await exchange(f, { code: second.code, code_verifier: second.verifierB })).status).toBe(200);
    expect((await f.store.listUserKeys(String(ALICE.id), f.clock.now)).some((k) => k.deviceLabel === 'browser:a b c')).toBe(true);

    const tooLong = await fetch(authorizeUrl(f, { redirect_uri: `${DAEMON_ORIGIN}/cb`, state: 's', code_challenge: 'c'.repeat(43), device_label: 'x'.repeat(65) }), noRedirect);
    expect(tooLong.status).toBe(400);
    expect(await tooLong.text()).toContain('invalid_request');
    const blank = await fetch(authorizeUrl(f, { redirect_uri: `${DAEMON_ORIGIN}/cb`, state: 's', code_challenge: 'c'.repeat(43), device_label: '   ' }), noRedirect);
    expect(blank.status).toBe(400);
    const control = await fetch(authorizeUrl(f, { redirect_uri: `${DAEMON_ORIGIN}/cb`, state: 's', code_challenge: 'c'.repeat(43), device_label: 'ab' }), noRedirect);
    expect(control.status).toBe(302);
    // Loopback host label includes the port.
    const loop = await completeDaemonLogin(f, { redirectUri: `${LOOPBACK_ORIGIN}/api/auth/callback` });
    expect((await exchange(f, { code: loop.code, code_verifier: loop.verifierB })).status).toBe(200);
    expect((await f.store.listUserKeys(String(ALICE.id), f.clock.now)).some((k) => k.deviceLabel === 'browser:127.0.0.1:17456')).toBe(true);
  });

  it('replay of a spent code is 410 code_consumed and mints nothing more', async () => {
    const f = await fx({ store: storeKind });
    const { code, verifierB } = await completeDaemonLogin(f);
    const first = await (await exchange(f, { code, code_verifier: verifierB })).json() as { controlKey: string; runtimeKey: string };
    const replay = await exchange(f, { code, code_verifier: verifierB });
    expect(replay.status).toBe(410);
    expect(await replay.json()).toEqual({ error: 'code_consumed' });
    expect(await f.store.listUserKeys(String(ALICE.id), f.clock.now)).toHaveLength(2);
    expect((await me(f, first.controlKey)).status).toBe(200);
    expect((await me(f, first.runtimeKey)).status).toBe(200);
    expect((await f.store.listAudit()).filter((a) => a.action === 'session_issued')).toHaveLength(1);
  });

  it('a wrong verifier burns the code: 400 invalid_grant, then the right verifier is 410; no keys; audit says pkce_mismatch', async () => {
    const f = await fx({ store: storeKind });
    const { code, verifierB } = await completeDaemonLogin(f);
    const wrong = await exchange(f, { code, code_verifier: `${verifierB}x` });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: 'invalid_grant' });
    const right = await exchange(f, { code, code_verifier: verifierB });
    expect(right.status).toBe(410);
    expect(await right.json()).toEqual({ error: 'code_consumed' });
    expect(await f.store.listUserKeys(String(ALICE.id), f.clock.now)).toEqual([]);
    const rejected = (await f.store.listAudit()).filter((a) => a.action === 'session_exchange_rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.actorUserId).toBe(String(ALICE.id));
    expect(rejected[0]!.details).toEqual({ reason: 'pkce_mismatch', redirectOrigin: DAEMON_ORIGIN });
    expect((await f.store.listAudit()).filter((a) => a.action === 'session_issued')).toHaveLength(0);
  });

  it('a redirect_uri mismatch in the body burns the code the same way (redirect_mismatch)', async () => {
    const f = await fx({ store: storeKind });
    const { code, verifierB } = await completeDaemonLogin(f);
    const bad = await exchange(f, { code, code_verifier: verifierB, redirect_uri: `${DAEMON_ORIGIN}/other` });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'invalid_grant' });
    const retry = await exchange(f, { code, code_verifier: verifierB, redirect_uri: `${DAEMON_ORIGIN}/api/auth/callback` });
    expect(retry.status).toBe(410);
    expect(await f.store.listUserKeys(String(ALICE.id), f.clock.now)).toEqual([]);
    const rejected = (await f.store.listAudit()).filter((a) => a.action === 'session_exchange_rejected');
    expect(rejected[0]!.details).toEqual({ reason: 'redirect_mismatch', redirectOrigin: DAEMON_ORIGIN });
  });

  it('the code expires after 5 minutes: 400 invalid_grant, then 410, no keys', async () => {
    const f = await fx({ store: storeKind });
    const { code, verifierB } = await completeDaemonLogin(f);
    f.clock.now = new Date(f.clock.now.getTime() + BROWSER_CODE_TTL_MS + 1);
    const late = await exchange(f, { code, code_verifier: verifierB });
    expect(late.status).toBe(400);
    expect(await late.json()).toEqual({ error: 'invalid_grant' });
    expect((await exchange(f, { code, code_verifier: verifierB })).status).toBe(410);
    expect(await f.store.listUserKeys(String(ALICE.id), f.clock.now)).toEqual([]);
    // Just inside the window still works.
    const fresh = await completeDaemonLogin(f);
    f.clock.now = new Date(f.clock.now.getTime() + BROWSER_CODE_TTL_MS - 1);
    expect((await exchange(f, { code: fresh.code, code_verifier: fresh.verifierB })).status).toBe(200);
  });

  it('exchange body shape: malformed fields are 400 invalid_request; an unknown well-formed code is 400 invalid_grant', async () => {
    const f = await fx({ store: storeKind });
    const good = { code: 'c'.repeat(43), code_verifier: 'v'.repeat(43) };
    for (const body of [
      { ...good, code_verifier: 'v'.repeat(42) },
      { ...good, code_verifier: `${'v'.repeat(42)}+` },
      { ...good, code_verifier: 'v'.repeat(129) },
      { ...good, code: 'c'.repeat(42) },
      { ...good, code: `${'c'.repeat(42)}+` },
      { ...good, redirect_uri: 5 },
      { ...good, redirect_uri: `https://x/${'p'.repeat(1024)}` },
      { code_verifier: good.code_verifier },
      { code: good.code },
      {},
    ]) {
      const res = await exchange(f, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_request' });
    }
    const notJson = await exchange(f, '{not json', true);
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({ error: 'invalid_json' });
    const array = await exchange(f, '[1]', true);
    expect(array.status).toBe(400);
    // Unknown code: indistinguishable from expired (no existence oracle).
    const unknown = await exchange(f, { ...good, code_verifier: 'v'.repeat(128) });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: 'invalid_grant' });
    // A 43-char verifier with the full unreserved alphabet is accepted at the shape layer.
    const unreserved = await exchange(f, { code: good.code, code_verifier: `${'a'.repeat(39)}._~-` });
    expect(await unreserved.json()).toEqual({ error: 'invalid_grant' });
  });

  it.each([
    ['https://evil.example.test/cb', 403, 'redirect_not_allowed'],
    ['https://daemon.example.test.evil/cb', 403, 'redirect_not_allowed'],
    ['https://evil.test/daemon.example.test', 403, 'redirect_not_allowed'],
    ['https://daemon.example.test:444/cb', 403, 'redirect_not_allowed'],
    ['http://daemon.example.test/cb', 403, 'redirect_not_allowed'],
    ['https://daemon.example.test./cb', 403, 'redirect_not_allowed'],
    ['http://localhost:17456/cb', 403, 'redirect_not_allowed'],
    ['http://127.0.0.1:17457/cb', 403, 'redirect_not_allowed'],
    ['https://daemon.example.test@evil.test/cb', 400, 'invalid_request'],
    ['https://daemon.example.test/cb#f', 400, 'invalid_request'],
    ['https://daemon.example.test/cb?x=1', 400, 'invalid_request'],
    ['https://daemon.example.test/a/../cb', 400, 'invalid_request'],
    ['https://daemon.example.test', 400, 'invalid_request'],
    ['ftp://daemon.example.test/cb', 400, 'invalid_request'],
    ['not a url', 400, 'invalid_request'],
    [undefined, 400, 'invalid_request'],
  ])('authorize refuses redirect_uri %s with %s %s and touches nothing', async (redirectUri, status, code) => {
    const f = await fx({ store: storeKind });
    const before = f.gitlab.requests.length;
    const res = await fetch(authorizeUrl(f, { redirect_uri: redirectUri, state: 'sB', code_challenge: 'c'.repeat(43) }), noRedirect);
    expect(res.status).toBe(status);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain(code);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(f.gitlab.requests.length).toBe(before);
  });

  it('a loopback origin on the allowlist is accepted over plain http; an empty allowlist refuses everyone', async () => {
    const f = await fx({ store: storeKind });
    const ok = await fetch(authorizeUrl(f, { redirect_uri: `${LOOPBACK_ORIGIN}/api/auth/callback`, state: 'sB', code_challenge: 'c'.repeat(43) }), noRedirect);
    expect(ok.status).toBe(302);
    const closed = await startGitLabHub({ store: storeKind, env: { HUB_CONSOLE_URL: CONSOLE_ORIGIN } });
    fixtures.push(closed);
    const res = await fetch(authorizeUrl(closed, { redirect_uri: `${DAEMON_ORIGIN}/cb`, state: 'sB', code_challenge: 'c'.repeat(43) }), noRedirect);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('redirect_not_allowed');
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('authorize validates state and code_challenge shape', async () => {
    const f = await fx({ store: storeKind });
    const base = { redirect_uri: `${DAEMON_ORIGIN}/cb`, state: 'sB', code_challenge: 'c'.repeat(43) };
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{ ...base, code_challenge: 'c'.repeat(42) }, 'invalid_code_challenge'],
      [{ ...base, code_challenge: `${'c'.repeat(41)}+/` }, 'invalid_code_challenge'],
      [{ ...base, code_challenge: undefined }, 'invalid_code_challenge'],
      [{ ...base, code_challenge_method: 'plain' }, 'invalid_code_challenge'],
      [{ ...base, state: undefined }, 'invalid_state'],
      [{ ...base, state: 'has space' }, 'invalid_state'],
      [{ ...base, state: '' }, 'invalid_state'],
      [{ ...base, state: 's'.repeat(257) }, 'invalid_state'],
      [{ ...base, state: 'ünïcode' }, 'invalid_state'],
    ];
    for (const [params, code] of cases) {
      const res = await fetch(authorizeUrl(f, params), noRedirect);
      expect(res.status, JSON.stringify(params)).toBe(400);
      expect(await res.text()).toContain(code);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    const explicit = await fetch(authorizeUrl(f, { ...base, code_challenge_method: 'S256' }), noRedirect);
    expect(explicit.status).toBe(302);
  });

  it('authorize is 501 not_supported when GitLab login is not configured', async () => {
    const { createHubServer } = await import('../src/server/http.js');
    const { MemoryHubStore } = await import('../src/server/memory-store.js');
    const { parseHubConfig } = await import('../src/server/config.js');
    const hub = createHubServer({ store: new MemoryHubStore(), config: parseHubConfig({ HUB_ALLOWED_DAEMON_REDIRECTS: DAEMON_ORIGIN }) });
    const { url } = await hub.listen(0);
    try {
      const res = await fetch(`${url}/console/oauth/authorize?redirect_uri=${encodeURIComponent(`${DAEMON_ORIGIN}/cb`)}&state=s&code_challenge=${'c'.repeat(43)}`, noRedirect);
      expect(res.status).toBe(501);
      expect(await res.text()).toContain('not_supported');
    } finally {
      await hub.close();
    }
  });

  it('allowlist shrink between authorize and callback: 403 redirect_not_allowed, no session row, no keys', async () => {
    const f = await fx({ store: storeKind, env: { HUB_ALLOWED_DAEMON_REDIRECTS: LOOPBACK_ORIGIN } });
    // Cookie minted by a hub that still allowed daemon.example.test.
    const daemon = sealCookie({ kind: 'daemon', state: 's'.repeat(43), verifier: 'v'.repeat(43), at: f.clock.now.getTime(), daemon: { redirectUri: `${DAEMON_ORIGIN}/cb`, state: 'B', challenge: 'c'.repeat(43), deviceLabel: null } });
    f.gitlab.browserUserId = ALICE.id;
    const auth = await fetch(`${f.gitlab.url}/oauth/authorize?client_id=od-hub-test-client&response_type=code&redirect_uri=${encodeURIComponent(`${CONSOLE_ORIGIN}/console/oauth/callback`)}&state=${'s'.repeat(43)}&code_challenge=${pkceChallenge('v'.repeat(43))}&code_challenge_method=S256`, noRedirect);
    const back = new URL(auth.headers.get('location')!);
    const res = await fetch(`${f.hubUrl}${back.pathname}${back.search}`, { ...noRedirect, headers: { cookie: `od_hub_oauth=${daemon}` } });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('redirect_not_allowed');
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await f.store.listUserKeys(String(ALICE.id), f.clock.now)).toEqual([]);
    expect(await f.store.purgeBrowserSessions(new Date(f.clock.now.getTime() + 10 * BROWSER_CODE_TTL_MS))).toBe(0);
  });

  it('GitLab access_denied on a daemon cookie renders gitlab_access_denied and writes nothing', async () => {
    const f = await fx({ store: storeKind });
    const { callback } = await startDaemonLogin(f, { asUser: null });
    expect(callback!.status).toBe(403);
    expect(await callback!.text()).toContain('gitlab_access_denied');
    expect(callback!.headers.get('location')).toBeNull();
    expect(await f.store.purgeBrowserSessions(new Date(f.clock.now.getTime() + 10 * BROWSER_CODE_TTL_MS))).toBe(0);
    expect(await f.store.listAudit()).toEqual([]);
  });

  it('two daemons logging in the same user get independent codes; each pair is its own sibling set', async () => {
    const f = await fx({ store: storeKind });
    const a = await completeDaemonLogin(f, { deviceLabel: 'a' });
    const b = await completeDaemonLogin(f, { deviceLabel: 'b', asUser: BOB.id });
    expect(a.code).not.toBe(b.code);
    const ra = await (await exchange(f, { code: a.code, code_verifier: a.verifierB })).json() as { controlKey: string; runtimeKey: string; user: { id: string } };
    const rb = await (await exchange(f, { code: b.code, code_verifier: b.verifierB })).json() as { controlKey: string; runtimeKey: string; user: { id: string } };
    expect(ra.user.id).toBe(String(ALICE.id));
    expect(rb.user.id).toBe(String(BOB.id));
    // Swapping verifiers across sessions does not work either (fresh sessions).
    const c = await completeDaemonLogin(f);
    const d = await completeDaemonLogin(f);
    expect((await exchange(f, { code: c.code, code_verifier: d.verifierB })).status).toBe(400);
    expect((await exchange(f, { code: d.code, code_verifier: d.verifierB })).status).toBe(200);
    expect(createHash('sha256').update(c.verifierB).digest('base64url')).toBe(pkceChallenge(c.verifierB));
  });
});
