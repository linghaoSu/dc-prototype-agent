import { createCipheriv, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { DEVICE_CODE_PATTERN } from '../src/server/auth-service.js';
import { hashApiKey } from '../src/server/ids.js';
import { pkceChallenge } from '../src/server/oauth-secrets.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { DEVICE_FLOW_PENDING_STATUS, DEVICE_FLOW_SLOW_DOWN_STATUS } from '../src/shared/wire.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

const fixtures: GitLabHubFixture[] = [];

async function fx(options: Parameters<typeof startGitLabHub>[0] = {}): Promise<GitLabHubFixture> {
  const created = await startGitLabHub(options);
  fixtures.push(created);
  return created;
}

afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('token cipher', () => {
  it('round-trips with AES-256-GCM and rejects a foreign key id', () => {
    const cipher = createTokenCipher(Buffer.alloc(32, 1));
    const blob = cipher.encrypt('glpat-secret');
    expect(blob.length).toBe(12 + 16 + 'glpat-secret'.length);
    expect(blob.toString('utf8')).not.toContain('glpat');
    expect(cipher.decrypt(blob, cipher.keyId)).toBe('glpat-secret');
    expect(() => cipher.decrypt(blob, 'k_other')).toThrow(/unknown_key/);
    const other = createTokenCipher(Buffer.alloc(32, 2));
    expect(() => other.decrypt(blob, other.keyId)).toThrow();
    expect(() => createTokenCipher(Buffer.alloc(16))).toThrow(/32 bytes/);
  });

  it('binds the key id as AAD so a blob cannot be re-associated with another key id', () => {
    const key = Buffer.alloc(32, 3);
    const cipher = createTokenCipher(key);
    // Same key, same layout, but sealed without (or under a different) AAD: must fail the tag check.
    const seal = (aad: Buffer | null) => {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      if (aad) c.setAAD(aad);
      const body = Buffer.concat([c.update('glpat-secret', 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    };
    expect(() => cipher.decrypt(seal(null), cipher.keyId)).toThrow();
    expect(() => cipher.decrypt(seal(Buffer.from('k_somebodyelse')), cipher.keyId)).toThrow();
    expect(cipher.decrypt(seal(Buffer.from(cipher.keyId)), cipher.keyId)).toBe('glpat-secret');
  });
});

describe('POST /api/v1/auth/device', () => {
  it('proxies GitLab authorize_device with the F14a scope and returns a hub device code', async () => {
    const f = await fx();
    const res = await post(`${f.hubUrl}/api/v1/auth/device`, {});
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['deviceCode', 'expiresIn', 'interval', 'userCode', 'verificationUri', 'verificationUriComplete']);
    // >=128-bit random, base64url; never GitLab's own device_code
    expect(body.deviceCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(String(body.deviceCode)).not.toMatch(/^gl-device/);
    expect(body.userCode).toMatch(/^ABCD-\d{4}$/);
    expect(body.verificationUriComplete).toBe(`${f.gitlab.url}/-/oauth/device?user_code=${body.userCode}`);
    expect(body.interval).toBe(1);
    expect(body.expiresIn).toBe(600);
    const upstream = f.gitlab.requests.find((r) => r.path === '/oauth/authorize_device')!;
    const form = new URLSearchParams(upstream.body);
    expect(form.get('scope')).toBe('read_user api write_repository');
    expect(form.get('client_id')).toBe('od-hub-test-client');
    expect(form.get('client_secret')).toBe('od-hub-test-secret');
    // Only sha256(hub device code) is stored, and GitLab's device code is sealed with the token cipher.
    expect(await f.store.getDeviceAuth(body.deviceCode as string)).toBeNull();
    const row = await f.store.getDeviceAuth(hashApiKey(body.deviceCode as string));
    expect(row?.deviceCodeHash).toBe(hashApiKey(body.deviceCode as string));
    expect(row?.gitlabDeviceCodeEnc.toString('utf8')).not.toContain('gl-device');
    expect(row?.keyId).toMatch(/^k_/);
    const cipher = createTokenCipher(f.config.tokenEncKey!);
    expect(cipher.decrypt(row!.gitlabDeviceCodeEnc, row!.keyId)).toMatch(/^gl-device/);
    expect(row?.status).toBe('pending');
  });

  it('rejects malformed JSON with 400 invalid_json and an oversized body with 413', async () => {
    const f = await fx();
    const raw = (body: string) => fetch(`${f.hubUrl}/api/v1/auth/device`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    let res = await raw('{not json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_json' });
    res = await raw('[1,2]');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_json' });
    res = await raw(JSON.stringify({ unknown: 'x'.repeat(70 * 1024) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    res = await raw(JSON.stringify({ profile: 'selfhost' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request' });
    // Empty body is valid; Native Hub device login has no provider profile input.
    expect((await raw('')).status).toBe(200);
    expect(f.gitlab.requests.filter((r) => r.path === '/oauth/authorize_device')).toHaveLength(1);
  });

  it('answers 501 not_supported when GitLab is not configured', async () => {
    const { createHubServer } = await import('../src/server/http.js');
    const { MemoryHubStore } = await import('../src/server/memory-store.js');
    const hub = createHubServer({ store: new MemoryHubStore() });
    const { url } = await hub.listen(0);
    try {
      const res = await post(`${url}/api/v1/auth/device`, {});
      expect(res.status).toBe(501);
      expect(await res.json()).toEqual({ error: 'not_supported' });
    } finally {
      await hub.close();
    }
  });
});

describe('POST /api/v1/auth/device/token', () => {
  it('maps pending -> 428, slow_down -> 429, denied/expired/unknown -> 400 with RFC 8628 codes', async () => {
    const f = await fx();
    const start = await (await post(`${f.hubUrl}/api/v1/auth/device`, {})).json() as { deviceCode: string; userCode: string };
    const poll = () => post(`${f.hubUrl}/api/v1/auth/device/token`, { deviceCode: start.deviceCode });

    let res = await poll();
    expect(res.status).toBe(DEVICE_FLOW_PENDING_STATUS);
    expect(await res.json()).toEqual({ error: 'authorization_pending' });

    // Polling again within interval/2 is throttled hub-side before GitLab sees it.
    const upstreamBefore = f.gitlab.pollCount(start.userCode);
    res = await poll();
    expect(res.status).toBe(DEVICE_FLOW_SLOW_DOWN_STATUS);
    expect(await res.json()).toEqual({ error: 'slow_down' });
    expect(f.gitlab.pollCount(start.userCode)).toBe(upstreamBefore);

    // GitLab-side slow_down is passed through and widens the stored interval.
    f.clock.now = new Date(f.clock.now.getTime() + 5_000);
    f.gitlab.slowDown(start.userCode, 1);
    res = await poll();
    expect(res.status).toBe(DEVICE_FLOW_SLOW_DOWN_STATUS);
    expect((await f.store.getDeviceAuth(hashApiKey(start.deviceCode)))?.intervalS).toBe(6);

    f.clock.now = new Date(f.clock.now.getTime() + 10_000);
    f.gitlab.deny(start.userCode);
    res = await poll();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'access_denied' });
    // denied is terminal even if GitLab later says otherwise
    f.clock.now = new Date(f.clock.now.getTime() + 10_000);
    expect((await poll()).status).toBe(400);

    const other = await (await post(`${f.hubUrl}/api/v1/auth/device`, {})).json() as { deviceCode: string; userCode: string };
    f.gitlab.expire(other.userCode);
    res = await post(`${f.hubUrl}/api/v1/auth/device/token`, { deviceCode: other.deviceCode });
    expect(await res.json()).toEqual({ error: 'expired_token' });

    const third = await (await post(`${f.hubUrl}/api/v1/auth/device`, {})).json() as { deviceCode: string };
    f.clock.now = new Date(f.clock.now.getTime() + 601_000);
    res = await post(`${f.hubUrl}/api/v1/auth/device/token`, { deviceCode: third.deviceCode });
    expect(await res.json()).toEqual({ error: 'expired_token' });

    res = await post(`${f.hubUrl}/api/v1/auth/device/token`, { deviceCode: 'nope' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_grant' });
    // Well-formed but unknown, and malformed (wrong length / alphabet) codes are both invalid_grant;
    // the store is only consulted for codes matching the strict pattern.
    expect(DEVICE_CODE_PATTERN.test(start.deviceCode)).toBe(true);
    expect(DEVICE_CODE_PATTERN.test(`${start.deviceCode}A`)).toBe(false);
    expect(DEVICE_CODE_PATTERN.test('a'.repeat(42) + '=')).toBe(false);
    res = await post(`${f.hubUrl}/api/v1/auth/device/token`, { deviceCode: 'A'.repeat(43) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_grant' });
    res = await post(`${f.hubUrl}/api/v1/auth/device/token`, {});
    expect(await res.json()).toEqual({ error: 'invalid_request' });
  });

  it('on approval upserts the GitLab user, encrypts the grant, and mints native odc_/odr_ keys', async () => {
    const f = await fx({ env: { HUB_PUBLIC_URL: 'https://hub.example.test/', LLM_GATEWAY_URL: 'https://llm.example.test' } });
    const { deviceCode, ...result } = await loginViaHttp(f, ALICE.id);
    expect(result).toEqual({
      controlKey: expect.stringMatching(/^odc_[A-Za-z0-9_-]{32}$/),
      runtimeKey: expect.stringMatching(/^odr_[A-Za-z0-9_-]{32}$/),
      apiUrl: 'https://hub.example.test',
      linkUrl: 'https://llm.example.test',
      // Native user wire: id, email, name, optional image and plan metadata.
      user: { id: '101', email: 'alice@example.test', name: 'Alice Liddell', image: 'https://gitlab.example.test/alice.png' },
    });
    expect(result.controlKey).not.toBe(result.runtimeKey);

    const user = await f.store.getUser('101');
    expect(user).toMatchObject({ id: '101', gitlabId: 101, email: 'alice@example.test', name: 'Alice Liddell' });
    const grant = await f.store.getOAuthGrant('101');
    expect(grant).not.toBeNull();
    expect(grant!.accessTokenEnc.toString('utf8')).not.toContain('gl-access');
    expect(grant!.refreshTokenEnc!.toString('utf8')).not.toContain('gl-refresh');
    expect(grant!.keyId).toMatch(/^k_/);

    const principal = await f.store.authenticate(result.controlKey, f.clock.now);
    expect(principal?.apiKey).toMatchObject({ kind: 'control' });
    expect(principal!.apiKey.keyHash).not.toContain(result.controlKey.slice(4));
    // 30-day expiry (CONTROL_KEY_TTL_DAYS default)
    expect(principal!.apiKey.expiresAt).toBe(new Date(f.clock.now.getTime() + 30 * 86_400_000).toISOString());
    expect((await f.store.authenticate(result.runtimeKey, f.clock.now))?.apiKey.kind).toBe('runtime');
    expect((await f.store.getDeviceAuth(hashApiKey(deviceCode)))?.status).toBe('complete');

    // The completed device code is single use.
    const replay = await post(`${f.hubUrl}/api/v1/auth/device/token`, { deviceCode });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: 'expired_token' });
  });

  it('falls back to <username>@<gitlab-host> when GitLab hides the email (PLAN §3.1) and derives apiUrl from the request without HUB_PUBLIC_URL', async () => {
    const f = await fx();
    const result = await loginViaHttp(f, BOB.id);
    const host = new URL(f.gitlab.url).hostname;
    expect(result.user).toEqual({ id: '202', email: `bob@${host}`, name: 'Bob Builder', image: null });
    expect(result.apiUrl).toBe(f.hubUrl);
    expect(result.linkUrl).toBe(f.hubUrl);
  });
});

describe('bearer lifecycle (PLAN §5.3)', () => {
  it('slides the expiry on every authenticated request and rejects an idle key after the TTL', async () => {
    const f = await fx({ env: { CONTROL_KEY_TTL_DAYS: '1' } });
    const { controlKey } = await loginViaHttp(f, ALICE.id);
    const day = 86_400_000;
    const auth = { authorization: `Bearer ${controlKey}` };

    f.clock.now = new Date(f.clock.now.getTime() + 0.9 * day);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: auth })).status).toBe(200);
    // used at +0.9d -> expires at +1.9d
    f.clock.now = new Date(f.clock.now.getTime() + 0.9 * day);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: auth })).status).toBe(200);
    // idle for more than a day
    f.clock.now = new Date(f.clock.now.getTime() + 1.1 * day);
    const expired = await fetch(`${f.hubUrl}/api/v1/me`, { headers: auth });
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: 'invalid_api_key' });
  });

  it('GET /api/v1/me is real: returns the GitLab identity behind the bearer', async () => {
    const f = await fx();
    const { controlKey } = await loginViaHttp(f, ALICE.id);
    const res = await fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${controlKey}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      user: { id: '101', email: 'alice@example.test', name: 'Alice Liddell', image: 'https://gitlab.example.test/alice.png' },
      // P1: the caller's own HUB_ADMIN_USERS standing (none configured here).
      admin: false,
      // F14a: the grant's scope rides along (see gitlab-scope.test.ts).
      gitlab: { url: f.gitlab.url, pagesUrl: null, id: 101, username: 'alice', scope: ['api', 'read_user', 'write_repository'], scopeSufficient: true },
    });
  });

  it('POST /api/v1/auth/revoke kills exactly the presented key', async () => {
    const f = await fx();
    const { controlKey, runtimeKey } = await loginViaHttp(f, ALICE.id);
    const res = await post(`${f.hubUrl}/api/v1/auth/revoke`, {}, { authorization: `Bearer ${controlKey}` });
    expect(res.status).toBe(200);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${controlKey}` } })).status).toBe(401);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${runtimeKey}` } })).status).toBe(200);
    expect((await post(`${f.hubUrl}/api/v1/auth/revoke`, {})).status).toBe(401);
  });

  it('refreshes an expired GitLab access token once under a per-user lock, then serves the directory', async () => {
    const f = await fx({ gitlab: { accessTokenTtlS: 60 } });
    const { controlKey } = await loginViaHttp(f, ALICE.id);
    const auth = { authorization: `Bearer ${controlKey}` };
    expect((await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth })).status).toBe(200);
    const refreshesBefore = f.gitlab.requests.filter((r) => r.body.includes('grant_type=refresh_token')).length;
    expect(refreshesBefore).toBe(0);

    // Access token now stale in the hub's own bookkeeping AND rejected by GitLab.
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    f.gitlab.expireAccessTokens();
    f.hub.directory.invalidate('101');
    const responses = await Promise.all([
      fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth }),
      fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth }),
      fetch(`${f.hubUrl}/api/v1/me`, { headers: auth }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    const refreshes = f.gitlab.requests.filter((r) => r.body.includes('grant_type=refresh_token'));
    expect(refreshes).toHaveLength(1);
    // GitLab rotated the refresh token; the hub stored the new one (next refresh must still work).
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    f.gitlab.expireAccessTokens();
    f.hub.directory.invalidate('101');
    expect((await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth })).status).toBe(200);
    expect(f.gitlab.requests.filter((r) => r.body.includes('grant_type=refresh_token'))).toHaveLength(2);
  });

  it('refresh failure revokes every key of the user and answers 401 invalid_api_key from then on', async () => {
    const f = await fx({ gitlab: { accessTokenTtlS: 60 } });
    const { controlKey, runtimeKey } = await loginViaHttp(f, ALICE.id);
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    f.gitlab.failRefresh = true;
    f.hub.directory.invalidate('101');
    const res = await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: { authorization: `Bearer ${controlKey}` } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'invalid_api_key' });
    // Both keys are gone, even before GitLab is consulted again.
    f.gitlab.failRefresh = false;
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${runtimeKey}` } })).status).toBe(401);
    expect(await f.store.getOAuthGrant('101')).toBeNull();
    // A fresh login works again.
    const again = await loginViaHttp(f, ALICE.id);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${again.controlKey}` } })).status).toBe(200);
  });

  it('a GitLab outage at refresh time answers 503 and keeps every key; the next request retries and succeeds', async () => {
    const f = await fx({ gitlab: { accessTokenTtlS: 60 } });
    const { controlKey, runtimeKey } = await loginViaHttp(f, ALICE.id);
    const auth = { authorization: `Bearer ${controlKey}` };
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    f.hub.directory.invalidate('101');

    // 5xx from GitLab: transient.
    f.gitlab.refreshOutageStatus = 502;
    let res = await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'gitlab_unavailable' });
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: auth })).status).toBe(503);
    expect(await f.store.getOAuthGrant('101')).not.toBeNull();
    expect(await f.store.authenticate(controlKey, f.clock.now)).not.toBeNull();
    expect(await f.store.authenticate(runtimeKey, f.clock.now)).not.toBeNull();

    // GitLab unreachable entirely (connection refused): still transient.
    f.gitlab.refreshOutageStatus = null;
    await f.gitlab.stop();
    res = await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth });
    expect(res.status).toBe(503);
    expect(await f.store.getOAuthGrant('101')).not.toBeNull();

    // GitLab back: the same keys refresh and serve. Three refresh attempts reached the fake
    // (two answered 502 during the outage, then the successful retry); the refused connection never did.
    await f.gitlab.start();
    res = await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth });
    expect(res.status).toBe(200);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${runtimeKey}` } })).status).toBe(200);
    expect(f.gitlab.requests.filter((r) => r.body.includes('grant_type=refresh_token'))).toHaveLength(3);
    const audit = (f.store as unknown as { audit?: Array<{ action: string }> }).audit ?? [];
    expect(audit.filter((a) => a.action === 'session_revoked')).toHaveLength(0);
  });

  it('a 401 from the GitLab API on a token the hub still trusts triggers one locked refresh + retry; a rejected refresh revokes', async () => {
    const f = await fx({ gitlab: { accessTokenTtlS: 7200 } });
    const { controlKey, runtimeKey } = await loginViaHttp(f, ALICE.id);
    const auth = { authorization: `Bearer ${controlKey}` };
    expect((await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth })).status).toBe(200);
    const refreshes = () => f.gitlab.requests.filter((r) => r.body.includes('grant_type=refresh_token')).length;
    expect(refreshes()).toBe(0);

    // GitLab revokes the access token server-side while access_expires_at is still in the future.
    f.gitlab.expireAccessTokens();
    f.hub.directory.invalidate('101');
    f.gitlab.groups.get(2000)!.full_name = 'Platform Renamed';
    const responses = await Promise.all([
      fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth }),
      fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(refreshes()).toBe(1);
    // The retry actually fetched from GitLab with the new token: the rename is visible, not the stale mirror.
    const { items } = await responses[0]!.json() as { items: Array<{ workspaceId: string; workspaceName: string }> };
    expect(items.find((i) => i.workspaceId === 'g2000')?.workspaceName).toBe('Platform Renamed');
    // The retry hit /api/v4 with the rotated token, never the rejected one again.
    const groupCalls = f.gitlab.requests.filter((r) => r.path.startsWith('/api/v4/groups?'));
    expect(new Set(groupCalls.map((r) => r.auth)).size).toBe(2);

    // Same situation but the refresh is rejected -> keys revoked, 401 invalid_api_key.
    f.gitlab.expireAccessTokens();
    f.gitlab.failRefresh = true;
    f.hub.directory.invalidate('101');
    const res = await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: auth });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'invalid_api_key' });
    expect(refreshes()).toBe(2);
    expect(await f.store.getOAuthGrant('101')).toBeNull();
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${runtimeKey}` } })).status).toBe(401);
  });
});

describe('GET/DELETE /api/v1/me/keys (F10b key self-service)', () => {
  const DAEMON_ORIGIN = 'https://daemon.example.test';
  const keysUrl = (f: GitLabHubFixture) => `${f.hubUrl}/api/v1/me/keys`;
  const list = (f: GitLabHubFixture, key: string) => fetch(keysUrl(f), { headers: { authorization: `Bearer ${key}` } });
  const del = (f: GitLabHubFixture, id: string, headers: Record<string, string>) => fetch(`${keysUrl(f)}/${id}`, { method: 'DELETE', headers });
  const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

  /** Mint a browser-issued pair through the auth service (the HTTP flow itself is covered in browser-login.test.ts). */
  async function browserPair(f: GitLabHubFixture, userId: string) {
    const user = (await f.store.getUser(userId))!;
    const verifier = 'v'.repeat(43);
    const session = await f.hub.auth.issueBrowserSession(user, { redirectUri: `${DAEMON_ORIGIN}/cb`, codeChallenge: pkceChallenge(verifier), deviceLabel: 'browser:test' });
    const outcome = await f.hub.auth.exchangeBrowserSession({ code: session.code, codeVerifier: verifier, apiUrl: f.hubUrl, ip: null, userAgent: null });
    if (outcome.kind !== 'success') throw new Error(`exchange ${outcome.kind}`);
    return outcome.result;
  }

  it('a failing finishBrowserSession revokes both freshly minted keys instead of leaving them live and unlinked', async () => {
    const f = await fx({ env: { HUB_ALLOWED_DAEMON_REDIRECTS: DAEMON_ORIGIN } });
    // Log in once so the user row exists, then revoke that pair so the assertion
    // below can say "no live keys" unambiguously.
    const first = await loginViaHttp(f, ALICE.id);
    await f.store.revokeApiKey(first.controlKey);
    await f.store.revokeApiKey(first.runtimeKey);
    const user = (await f.store.getUser(String(ALICE.id)))!;
    const verifier = 'v'.repeat(43);
    const session = await f.hub.auth.issueBrowserSession(user, { redirectUri: `${DAEMON_ORIGIN}/cb`, codeChallenge: pkceChallenge(verifier), deviceLabel: 'browser:test' });
    const original = f.store.finishBrowserSession.bind(f.store);
    const store = f.store as { finishBrowserSession: typeof original };
    store.finishBrowserSession = async (hash, result) => {
      if (result.kind === 'exchanged') throw new Error('simulated store failure');
      return original(hash, result);
    };
    try {
      await expect(
        f.hub.auth.exchangeBrowserSession({ code: session.code, codeVerifier: verifier, apiUrl: f.hubUrl, ip: null, userAgent: null }),
      ).rejects.toThrow('simulated store failure');
    } finally {
      store.finishBrowserSession = original;
    }
    // Nothing usable survived: no live keys for the user beyond what existed before.
    const live = await f.store.listUserKeys(String(ALICE.id), new Date());
    expect(live).toHaveLength(0);
    expect((await f.store.listAudit()).map((a) => a.action)).not.toContain('session_issued');
  });

  it('lists live keys of the caller without any secret material; runtime keys are refused', async () => {
    const f = await fx({ env: { HUB_ALLOWED_DAEMON_REDIRECTS: DAEMON_ORIGIN } });
    const login = await loginViaHttp(f, ALICE.id);
    const res = await list(f, login.controlKey);
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { keys: Array<Record<string, unknown>> };
    expect(Object.keys(body)).toEqual(['keys']);
    expect(body.keys).toHaveLength(2);
    expect(body.keys.filter((k) => k.current === true)).toHaveLength(1);
    expect(body.keys.find((k) => k.current)!.kind).toBe('control');
    for (const key of body.keys) {
      expect(Object.keys(key).sort()).toEqual(['createdAt', 'current', 'deviceLabel', 'expiresAt', 'id', 'kind', 'lastSeenAt']);
      expect(key.id).toMatch(/^key_[0-9a-f]{16}$/);
    }
    expect(text).not.toContain('keyHash');
    expect(text).not.toMatch(/odc_/);
    expect(text).not.toMatch(/odr_/);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
    // Runtime bearer: control-only surface.
    const runtime = await list(f, login.runtimeKey);
    expect(runtime.status).toBe(403);
    expect(await runtime.json()).toEqual({ error: 'control_key_required' });
    const runtimeDel = await del(f, 'key_0123456789abcdef', bearer(login.runtimeKey));
    expect(runtimeDel.status).toBe(403);
    expect(await runtimeDel.json()).toEqual({ error: 'control_key_required' });
    // Works while GitLab is down (no gitlabAccessOr401).
    await f.gitlab.stop();
    expect((await list(f, login.controlKey)).status).toBe(200);
  });

  it('DELETE on a browser-issued key revokes its sibling too; device-flow pairs revoke singly', async () => {
    const f = await fx({ env: { HUB_ALLOWED_DAEMON_REDIRECTS: DAEMON_ORIGIN } });
    const login = await loginViaHttp(f, ALICE.id);
    const pair = await browserPair(f, String(ALICE.id));
    const keys = (await (await list(f, login.controlKey)).json() as { keys: Array<{ id: string; kind: string; deviceLabel: string; current: boolean }> }).keys;
    expect(keys).toHaveLength(4);
    const runtimeId = keys.find((k) => k.deviceLabel === 'browser:test' && k.kind === 'runtime')!.id;
    const res = await del(f, runtimeId, bearer(login.controlKey));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: bearer(pair.controlKey) })).status).toBe(401);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: bearer(pair.runtimeKey) })).status).toBe(401);
    const revoked = (await f.store.listAudit()).filter((a) => a.action === 'key_revoked');
    expect(revoked).toHaveLength(2);
    expect(revoked.every((a) => a.actorUserId === String(ALICE.id) && (a.details as { by: string }).by === 'self')).toBe(true);
    expect(revoked.filter((a) => (a.details as { sibling: boolean }).sibling === true)).toHaveLength(1);
    expect(revoked.map((a) => a.target).sort()).toEqual(keys.filter((k) => k.deviceLabel === 'browser:test').map((k) => k.id).sort());
    // Device-flow pair: no linkage column, so the other key survives (documented asymmetry).
    const deviceRuntime = keys.find((k) => k.deviceLabel !== 'browser:test' && k.kind === 'runtime')!.id;
    expect((await del(f, deviceRuntime, bearer(login.controlKey))).status).toBe(204);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: bearer(login.runtimeKey) })).status).toBe(401);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: bearer(login.controlKey) })).status).toBe(200);
    expect((await (await list(f, login.controlKey)).json() as { keys: unknown[] }).keys).toHaveLength(1);
  });

  it('404 key_not_found for repeats, foreign ids, and bad ids; cookies alone never authenticate', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    const bobKeys = (await (await list(f, bob.controlKey)).json() as { keys: Array<{ id: string; current: boolean }> }).keys;
    const bobRuntimeId = bobKeys.find((k) => !k.current)!.id;
    const foreign = await del(f, bobRuntimeId, bearer(alice.controlKey));
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: 'key_not_found' });
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: bearer(bob.runtimeKey) })).status).toBe(200);
    expect((await del(f, 'not-a-key', bearer(alice.controlKey))).status).toBe(404);
    expect((await del(f, 'key_0123456789abcdeg', bearer(alice.controlKey))).status).toBe(404);
    // CSRF invariant: /api/* is Bearer-only.
    const cookieOnly = await del(f, bobRuntimeId, { cookie: `od_hub_oauth=whatever; session=${bob.controlKey}` });
    expect(cookieOnly.status).toBe(401);
    expect(await cookieOnly.json()).toEqual({ error: 'invalid_api_key' });
    const own = await del(f, bobRuntimeId, bearer(bob.controlKey));
    expect(own.status).toBe(204);
    const again = await del(f, bobRuntimeId, bearer(bob.controlKey));
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: 'key_not_found' });
    expect((await f.store.listAudit()).filter((a) => a.action === 'key_revoked')).toHaveLength(1);
  });

  it('a user may revoke the control key they are calling with; the next call is 401', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const keys = (await (await list(f, alice.controlKey)).json() as { keys: Array<{ id: string; current: boolean }> }).keys;
    const current = keys.find((k) => k.current)!.id;
    expect((await del(f, current, bearer(alice.controlKey))).status).toBe(204);
    expect((await list(f, alice.controlKey)).status).toBe(401);
  });
});

