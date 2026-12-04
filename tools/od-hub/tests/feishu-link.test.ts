import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { parseHubConfig, type HubConfig } from '../src/server/config.js';
import { FEISHU_REFRESH_SKEW_MS } from '../src/server/feishu-link-service.js';
import { createHubServer, type HubServer } from '../src/server/http.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import type { HubStore } from '../src/server/store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';

/**
 * docs/next/feishu.md slice 1 — account linking over the hub HTTP surface,
 * against a fake Feishu (accounts + open hosts in one server). No real Feishu
 * call is ever made; waits are on explicit signals, never timers.
 */

const ALICE_KEY = 'odc_feishu_alice';
const BOB_KEY = 'odc_feishu_bob';
const ALICE_RUNTIME_KEY = 'odr_feishu_alice';
const APP_ID = 'cli_test_app';
const APP_SECRET = 'feishu-app-secret-SHOULD-NEVER-LEAK';
const REDIRECT = 'http://daemon.test/api/user/feishu/callback';
const sha256b64url = (v: string) => createHash('sha256').update(v).digest('base64url');

interface FeishuUser { openId: string; unionId: string; name: string; email: string | null }

/** Minimal Feishu: authorize is simulated by `approve()`; token + user_info are real HTTP. */
class FakeFeishu {
  server: Server | null = null;
  url = '';
  /** code -> pending grant */
  private codes = new Map<string, { challenge: string; scope: string; user: FeishuUser }>();
  private access = new Map<string, FeishuUser>();
  private refreshTokens = new Map<string, FeishuUser>();
  private seq = 0;
  readonly issued: string[] = [];
  tokenRequests: Array<Record<string, string>> = [];
  refreshMode: 'ok' | 'permanent' | 'transient' = 'ok';
  /** When set, refresh responses wait for `releaseRefresh()`. */
  private gate: { arrived: () => void; release: Promise<void> } | null = null;
  private refreshArrived: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    this.releaseGate?.();
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  holdRefreshes(): Promise<void> {
    let arrived!: () => void;
    this.refreshArrived = new Promise<void>((resolve) => { arrived = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.releaseGate = release;
    this.gate = { arrived, release: released };
    return this.refreshArrived;
  }

  releaseRefresh(): void {
    this.releaseGate?.();
    this.gate = null;
  }

  /** The user clicks "Authorize" on Feishu's page; returns the redirect query. */
  approve(authorizeUrl: string, user: FeishuUser): { code: string; state: string } {
    const url = new URL(authorizeUrl);
    expect(url.pathname).toBe('/open-apis/authen/v1/authorize');
    expect(url.searchParams.get('client_id')).toBe(APP_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const code = this.mint('code');
    this.codes.set(code, { challenge: url.searchParams.get('code_challenge')!, scope: url.searchParams.get('scope')!, user });
    return { code, state: url.searchParams.get('state')! };
  }

  private mint(prefix: string): string {
    this.seq += 1;
    const value = `${prefix}-${this.seq}-${Math.random().toString(36).slice(2)}`;
    this.issued.push(value);
    return value;
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private tokens(user: FeishuUser, scope: string) {
    const accessToken = this.mint('u-access');
    const refreshToken = this.mint('ur-refresh');
    this.access.set(accessToken, user);
    this.refreshTokens.set(refreshToken, user);
    return { code: 0, access_token: accessToken, expires_in: 7200, refresh_token: refreshToken, refresh_token_expires_in: 604800, token_type: 'Bearer', scope };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? '/', this.url);
    if (req.method === 'POST' && url.pathname === '/oauth/v3/token') {
      expect(req.headers['content-type']).toContain('application/x-www-form-urlencoded');
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
      this.tokenRequests.push(form);
      if (form.client_id !== APP_ID || form.client_secret !== APP_SECRET) return this.send(res, 400, { code: 20002, error: 'invalid_client' });
      if (form.grant_type === 'authorization_code') {
        const grant = this.codes.get(form.code ?? '');
        this.codes.delete(form.code ?? '');
        if (!grant) return this.send(res, 400, { code: 20003, error: 'invalid_grant' });
        if (sha256b64url(form.code_verifier ?? '') !== grant.challenge) return this.send(res, 400, { code: 20049, error: 'invalid_grant' });
        if (form.redirect_uri !== REDIRECT) return this.send(res, 400, { code: 20071, error: 'invalid_grant' });
        return this.send(res, 200, this.tokens(grant.user, grant.scope));
      }
      if (form.grant_type === 'refresh_token') {
        if (this.gate) {
          this.gate.arrived();
          await this.gate.release;
        }
        if (this.refreshMode === 'transient') return this.send(res, 503, { code: 20072, error: 'temporarily_unavailable' });
        if (this.refreshMode === 'permanent') return this.send(res, 400, { code: 20064, error: 'invalid_grant', error_description: 'The refresh token has been revoked' });
        const user = this.refreshTokens.get(form.refresh_token ?? '');
        // Rotation: a refresh token works exactly once.
        this.refreshTokens.delete(form.refresh_token ?? '');
        if (!user) return this.send(res, 400, { code: 20073, error: 'invalid_grant' });
        return this.send(res, 200, this.tokens(user, 'offline_access contact:user.email:readonly'));
      }
      return this.send(res, 400, { code: 20001, error: 'invalid_request' });
    }
    if (req.method === 'GET' && url.pathname === '/open-apis/authen/v1/user_info') {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      const user = this.access.get(token);
      if (!user) return this.send(res, 401, { code: 99991668, msg: 'invalid access token' });
      return this.send(res, 200, {
        code: 0,
        msg: 'success',
        data: { name: user.name, en_name: user.name, avatar_url: 'https://avatar.test/a.png', open_id: user.openId, union_id: user.unionId, tenant_key: 'tenant-1', ...(user.email ? { email: user.email } : {}) },
      });
    }
    this.send(res, 404, { code: 404 });
  }
}

const FEISHU_ALICE: FeishuUser = { openId: 'ou_alice', unionId: 'on_alice', name: 'Alice Feishu', email: 'alice@corp.test' };
const FEISHU_SAME_AS_GITLAB: FeishuUser = { openId: 'ou_alice2', unionId: 'on_alice2', name: 'Alice', email: 'Alice@Example.test' };

interface Fixture {
  hub: HubServer;
  url: string;
  store: HubStore;
  feishu: FakeFeishu;
  logs: string[];
  bodies: string[];
  clock: { ms: number };
  call: (method: string, path: string, key: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
  link: (key: string, user: FeishuUser) => Promise<{ status: number; body: Record<string, unknown> }>;
}

async function seedUsers(store: HubStore): Promise<void> {
  await store.createUser({ id: 'u1', email: 'alice@example.test', name: 'Alice', gitlabId: 1 });
  await store.createUser({ id: 'u2', email: 'bob@example.test', name: 'Bob', gitlabId: 2 });
  await store.issueApiKey({ userId: 'u1', kind: 'control', secret: ALICE_KEY });
  await store.issueApiKey({ userId: 'u2', kind: 'control', secret: BOB_KEY });
  await store.issueApiKey({ userId: 'u1', kind: 'runtime', secret: ALICE_RUNTIME_KEY });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setup(storeKind: 'memory' | 'sqlite', options: { configured?: boolean; admin?: boolean } = {}): Promise<Fixture> {
  const clock = { ms: Date.parse('2026-11-19T00:00:00.000Z') };
  const now = () => new Date(clock.ms);
  const feishu = new FakeFeishu();
  await feishu.start();
  const store: HubStore = storeKind === 'memory' ? new MemoryHubStore({}, { now }) : new SqliteHubStore(':memory:', { now });
  await seedUsers(store);
  const env: Record<string, string> = options.configured === false ? { FEISHU_ONBOARD: '0' } : {
    FEISHU_APP_ID: APP_ID,
    FEISHU_APP_SECRET: APP_SECRET,
    FEISHU_REDIRECT_URI: REDIRECT,
    FEISHU_ACCOUNTS_URL: feishu.url,
    FEISHU_OPEN_URL: feishu.url,
  };
  if (options.admin) env.HUB_ADMIN_USERS = 'u1';
  const config: HubConfig = parseHubConfig(env);
  const logs: string[] = [];
  const hub = createHubServer({ store, config, cipher: createTokenCipher(Buffer.alloc(32, 9)), now, log: (line) => logs.push(line) });
  const { url } = await hub.listen(0);
  cleanups.push(async () => {
    await hub.close();
    await feishu.close();
  });
  const bodies: string[] = [];
  const call: Fixture['call'] = async (method, path, key, body) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    bodies.push(text);
    return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };
  const link: Fixture['link'] = async (key, user) => {
    const started = await call('POST', '/api/v1/me/feishu/link', key, {});
    expect(started.status).toBe(200);
    const { code, state } = feishu.approve(started.body.authorizeUrl as string, user);
    return call('POST', '/api/v1/me/feishu/callback', key, { code, state });
  };
  return { hub, url, store, feishu, logs, bodies, clock, call, link };
}

/** Every value Feishu or the hub minted that must never surface. */
function assertNoSecrets(fx: Fixture, extra: string[] = []): void {
  const haystack = [...fx.bodies, ...fx.logs].join('\n');
  for (const secret of [...fx.feishu.issued, APP_SECRET, ...extra]) expect(haystack).not.toContain(secret);
}

async function audit(store: HubStore) {
  return (await store.listAudit()).filter((row) => row.action.startsWith('feishu_'));
}

describe.each([['memory'], ['sqlite']] as const)('feishu account linking — self-built app method (%s store)', (storeKind) => {
  it('links end to end: authorize URL, PKCE exchange, identity, status, audit', async () => {
    const fx = await setup(storeKind);
    const before = await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY);
    expect(before.body).toMatchObject({ configured: true, methods: ['qr', 'oauth'], linked: false, status: null, gitlabEmail: 'alice@example.test' });

    const started = await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {});
    const authorize = new URL(started.body.authorizeUrl as string);
    expect(authorize.origin).toBe(fx.feishu.url);
    expect(authorize.searchParams.get('scope')).toBe('offline_access contact:user.email:readonly');
    expect(authorize.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { code, state } = fx.feishu.approve(authorize.toString(), FEISHU_ALICE);
    const done = await fx.call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, { code, state });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      configured: true,
      linked: true,
      method: 'oauth',
      tenantBrand: 'feishu',
      appId: null,
      status: 'linked',
      name: 'Alice Feishu',
      avatarUrl: 'https://avatar.test/a.png',
      email: 'alice@corp.test',
      gitlabEmail: 'alice@example.test',
      emailMismatch: true,
      scopes: ['offline_access', 'contact:user.email:readonly'],
      reauthReason: null,
    });
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toEqual(done.body);
    expect(fx.feishu.tokenRequests[0]).toMatchObject({ grant_type: 'authorization_code', redirect_uri: REDIRECT });

    const rows = await audit(fx.store);
    expect(rows.map((r) => r.action)).toEqual(['feishu_link']);
    expect(rows[0]!.details).toMatchObject({ openId: 'ou_alice', refreshable: true });
    // Stored tokens are envelopes, not plaintext.
    const stored = await (fx.store as unknown as { feishuLinks: { getFeishuLink(id: string): Promise<{ accessTokenEnc: Buffer } | null> } }).feishuLinks.getFeishuLink('u1');
    expect(stored!.accessTokenEnc.toString('utf8')).not.toContain('u-access');
    assertNoSecrets(fx);
    expect(JSON.stringify(rows)).not.toMatch(/u-access|ur-refresh|code-/);
  });

  it('matching emails (case-insensitive) raise no mismatch warning', async () => {
    const fx = await setup(storeKind);
    const done = await fx.link(ALICE_KEY, FEISHU_SAME_AS_GITLAB);
    expect(done.body).toMatchObject({ linked: true, emailMismatch: false });
  });

  it('refuses a replayed, expired, or foreign state', async () => {
    const fx = await setup(storeKind);
    // Replay: the same state twice.
    const first = await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {});
    const a = fx.feishu.approve(first.body.authorizeUrl as string, FEISHU_ALICE);
    expect((await fx.call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, a)).status).toBe(200);
    const replay = await fx.call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, a);
    expect(replay).toEqual({ status: 400, body: { error: 'feishu_state_invalid' } });

    // Expired: 11 minutes after start.
    const second = await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {});
    const b = fx.feishu.approve(second.body.authorizeUrl as string, FEISHU_ALICE);
    fx.clock.ms += 11 * 60_000;
    expect(await fx.call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, b)).toEqual({ status: 400, body: { error: 'feishu_state_invalid' } });

    // Foreign: Alice's state completed in Bob's session (login CSRF) is refused and burnt.
    const third = await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {});
    const c = fx.feishu.approve(third.body.authorizeUrl as string, FEISHU_ALICE);
    expect(await fx.call('POST', '/api/v1/me/feishu/callback', BOB_KEY, c)).toEqual({ status: 400, body: { error: 'feishu_state_invalid' } });
    expect(await fx.call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, c)).toEqual({ status: 400, body: { error: 'feishu_state_invalid' } });
    expect((await fx.call('GET', '/api/v1/me/feishu', BOB_KEY)).body).toMatchObject({ linked: false });

    // Malformed state never reaches the store; a denied consent is its own code.
    expect(await fx.call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, { state: 'nope', code: 'x' })).toEqual({ status: 400, body: { error: 'feishu_state_invalid' } });
    const fourth = await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {});
    const d = fx.feishu.approve(fourth.body.authorizeUrl as string, FEISHU_ALICE);
    expect(await fx.call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, { state: d.state, error: 'access_denied' })).toEqual({ status: 400, body: { error: 'feishu_denied' } });
    assertNoSecrets(fx);
  });

  it('caps unexpired OAuth starts per user', async () => {
    const fx = await setup(storeKind);
    for (let i = 0; i < 5; i += 1) expect((await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {})).status).toBe(200);
    expect((await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {})).body).toEqual({ error: 'rate_limited', retryAfterSec: 600 });
    expect((await fx.call('POST', '/api/v1/me/feishu/link', BOB_KEY, {})).status).toBe(200);
    fx.clock.ms += 11 * 60_000;
    expect((await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {})).status).toBe(200);
  });

  it('a Feishu account already linked to another user is refused and the first link stays', async () => {
    const fx = await setup(storeKind);
    expect((await fx.link(ALICE_KEY, FEISHU_ALICE)).status).toBe(200);
    const second = await fx.link(BOB_KEY, FEISHU_ALICE);
    expect(second).toEqual({ status: 409, body: { error: 'feishu_account_linked_elsewhere' } });
    expect((await fx.call('GET', '/api/v1/me/feishu', BOB_KEY)).body).toMatchObject({ linked: false });
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ linked: true, status: 'linked' });
    expect((await audit(fx.store)).map((r) => r.action)).toEqual(['feishu_link', 'feishu_link_refused']);
    // Re-linking the same account to the same user is a re-authorization.
    expect((await fx.link(ALICE_KEY, FEISHU_ALICE)).status).toBe(200);
    expect((await audit(fx.store)).map((r) => r.action)).toEqual(['feishu_link', 'feishu_link_refused', 'feishu_relink']);
  });

  it('refreshes once for concurrent callers and follows the rotated refresh token', async () => {
    const fx = await setup(storeKind);
    await fx.link(ALICE_KEY, FEISHU_ALICE);
    const fresh = await fx.hub.feishu.userAccessToken('u1');
    expect(fresh.kind).toBe('ok');
    const tokenCalls = () => fx.feishu.tokenRequests.filter((r) => r.grant_type === 'refresh_token').length;
    expect(tokenCalls()).toBe(0);

    fx.clock.ms += 7200_000 - FEISHU_REFRESH_SKEW_MS + 1000;
    const arrived = fx.feishu.holdRefreshes();
    const callers = Array.from({ length: 5 }, () => fx.hub.feishu.userAccessToken('u1', ['offline_access']));
    await arrived;
    fx.feishu.releaseRefresh();
    const results = await Promise.all(callers);
    expect(tokenCalls()).toBe(1);
    const tokens = new Set(results.map((r) => (r.kind === 'ok' ? r.accessToken : r.kind)));
    expect(tokens.size).toBe(1);
    expect([...tokens][0]).not.toBe(fresh.kind === 'ok' ? fresh.accessToken : '');

    // The next refresh must present the rotated token (the fake refuses a reused one with 20073).
    fx.clock.ms += 7200_000;
    const again = await fx.hub.feishu.userAccessToken('u1');
    expect(again.kind).toBe('ok');
    expect(tokenCalls()).toBe(2);
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ status: 'linked' });
    assertNoSecrets(fx);
  });

  it('a permanent refresh failure flips to needs_reauth once and never loops', async () => {
    const fx = await setup(storeKind);
    await fx.link(ALICE_KEY, FEISHU_ALICE);
    fx.clock.ms += 7200_000;
    fx.feishu.refreshMode = 'transient';
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'unavailable' });
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ status: 'linked' });

    fx.feishu.refreshMode = 'permanent';
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'needs_reauth', reason: 'refresh_rejected' });
    const calls = fx.feishu.tokenRequests.length;
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'needs_reauth', reason: 'refresh_rejected' });
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'needs_reauth', reason: 'refresh_rejected' });
    expect(fx.feishu.tokenRequests.length).toBe(calls);
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ linked: true, status: 'needs_reauth', reauthReason: 'refresh_rejected' });
    const failed = (await audit(fx.store)).filter((r) => r.action === 'feishu_refresh_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.details).toMatchObject({ reason: 'refresh_rejected', feishuCode: 20064 });

    // Re-authorizing restores the link.
    fx.feishu.refreshMode = 'ok';
    expect((await fx.link(ALICE_KEY, FEISHU_ALICE)).body).toMatchObject({ status: 'linked', reauthReason: null });
    expect((await fx.hub.feishu.userAccessToken('u1')).kind).toBe('ok');
    assertNoSecrets(fx);
  });

  it('reports a missing scope without touching Feishu', async () => {
    const fx = await setup(storeKind);
    await fx.link(ALICE_KEY, FEISHU_ALICE);
    expect(await fx.hub.feishu.userAccessToken('u1', ['docx:document:readonly'])).toEqual({ kind: 'missing_scope', missing: ['docx:document:readonly'] });
    expect(await fx.hub.feishu.userAccessToken('u2')).toEqual({ kind: 'not_linked' });
    expect(await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, { scopeGroups: ['minutes'] })).toEqual({ status: 400, body: { error: 'invalid_scope_group' } });
  });

  it('unlink deletes the ciphertext; a user cannot read or unlink another user', async () => {
    const fx = await setup(storeKind);
    await fx.link(ALICE_KEY, FEISHU_ALICE);
    const feishuLinks = (fx.store as unknown as { feishuLinks: { getFeishuLink(id: string): Promise<unknown> } }).feishuLinks;

    // Bob sees only his own (empty) status, and his DELETE touches only his own row.
    expect((await fx.call('GET', '/api/v1/me/feishu', BOB_KEY)).body).toMatchObject({ linked: false, name: null, email: null });
    expect((await fx.call('DELETE', '/api/v1/me/feishu', BOB_KEY)).body).toMatchObject({ linked: false });
    expect(await feishuLinks.getFeishuLink('u1')).not.toBeNull();
    // The agent-facing runtime key is refused outright.
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_RUNTIME_KEY)).status).toBe(403);
    expect((await fx.call('DELETE', '/api/v1/me/feishu', ALICE_RUNTIME_KEY)).status).toBe(403);

    const gone = await fx.call('DELETE', '/api/v1/me/feishu', ALICE_KEY);
    expect(gone.body).toMatchObject({ configured: true, linked: false });
    expect(await feishuLinks.getFeishuLink('u1')).toBeNull();
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'not_linked' });
    expect((await audit(fx.store)).map((r) => r.action)).toEqual(['feishu_link', 'feishu_unlink']);
    assertNoSecrets(fx);
  });

  it('answers a typed "not configured" when the app is not set', async () => {
    const fx = await setup(storeKind, { configured: false, admin: true });
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ configured: false, methods: [], canConfigure: true, linked: false });
    expect(await fx.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY)).toEqual({ status: 404, body: { error: 'feishu_not_configured' } });
    expect((await fx.call('GET', '/api/v1/me/feishu', BOB_KEY)).body).toMatchObject({ configured: false, canConfigure: false });
    expect(await fx.call('POST', '/api/v1/me/feishu/link', ALICE_KEY, {})).toEqual({ status: 404, body: { error: 'feishu_not_configured' } });
    expect(await fx.call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, { state: 'x' })).toEqual({ status: 404, body: { error: 'feishu_not_configured' } });
    // Unlinking stays possible with Feishu switched off, so stored credentials can always be removed.
    expect((await fx.call('DELETE', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ configured: false, linked: false });
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'not_configured' });
  });
});

describe('feishu egress credential', () => {
  it('sends Proxy-Authorization on the CONNECT to the Hub egress gateway and maps 407 to unavailable', async () => {
    const { createServer: createHttp } = await import('node:http');
    const { createFeishuHttp } = await import('../src/server/feishu-client.js');
    const seen: Array<string | undefined> = [];
    const proxy = createHttp();
    proxy.on('connect', (req, socket) => {
      seen.push(req.headers['proxy-authorization']);
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    try {
      const http = createFeishuHttp(`http://127.0.0.1:${port}`, 'hub-egress-token-0123456789abcdef');
      await expect(http('https://open.feishu.cn/x', { method: 'GET', headers: {}, timeoutMs: 5000 })).rejects.toMatchObject({ name: 'FeishuUnavailableError', reason: 'egress_credential_rejected' });
      expect(seen).toEqual([`Basic ${Buffer.from('hub:hub-egress-token-0123456789abcdef').toString('base64')}`]);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('the user-authorization and document clients of a real hub send the gateway credential too', async () => {
    const { createServer: createHttp } = await import('node:http');
    const { createTokenCipher } = await import('../src/server/token-cipher.js');
    const { FeishuDocService } = await import('../src/server/feishu-docs.js');
    const seen: Array<string | undefined> = [];
    const proxy = createHttp();
    proxy.on('connect', (req, socket) => {
      seen.push(req.headers['proxy-authorization']);
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    const TOKEN = 'hub-egress-token-0123456789abcdef';
    const expected = `Basic ${Buffer.from(`hub:${TOKEN}`).toString('base64')}`;
    const config = parseHubConfig({ FEISHU_HTTPS_PROXY: `http://127.0.0.1:${port}`, FEISHU_PROXY_TOKEN: TOKEN });
    const store = new MemoryHubStore({}, { now: () => new Date('2026-11-20T00:00:00.000Z') });
    await store.createUser({ id: 'u1', email: 'a@example.test', name: 'A', gitlabId: 1 });
    await store.issueApiKey({ userId: 'u1', kind: 'control', secret: 'odc_egress_alice' });
    const hub = createHubServer({ store, config, cipher: createTokenCipher(Buffer.alloc(32, 3)), feishuSchedule: () => () => undefined });
    const { url } = await hub.listen(0);
    try {
      // Second scan: the device-authorization call goes through the gateway.
      expect(await hub.feishu.completeOnboard('u1', { clientId: 'cli_u1', clientSecret: 'secret-x', openId: 'ou_u1', tenantBrand: 'feishu' })).toBe('ok');
      const started = await fetch(`${url}/api/v1/me/feishu/authorize`, { method: 'POST', headers: { authorization: 'Bearer odc_egress_alice' } });
      expect(started.status).toBe(503);
      // Document service: every call goes through the gateway.
      const docs = new FeishuDocService({
        config: config.feishu,
        links: { userAccessToken: async () => ({ kind: 'ok', accessToken: 'u-token', openId: 'ou_u1', expiresAt: '', tenantBrand: 'feishu' }), appCredentials: async () => ({ kind: 'not_configured' }), rejectAccessToken: () => undefined } as never,
        appendAudit: async () => undefined,
        now: () => new Date('2026-11-20T00:00:00.000Z'),
        sleep: async () => undefined,
        log: () => undefined,
      });
      await expect(docs.spaces('u1')).rejects.toMatchObject({ code: 'feishu_unavailable' });
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(new Set(seen)).toEqual(new Set([expected]));
    } finally {
      await hub.close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('config: token needs a proxy and 16+ characters; required-but-missing is a setup issue, never a token in errors', () => {
    expect(parseHubConfig({ FEISHU_HTTPS_PROXY: 'http://gw:3128', FEISHU_PROXY_TOKEN: 'hub-egress-token-0123456789abcdef' }).feishu).toMatchObject({ proxyToken: 'hub-egress-token-0123456789abcdef', setupIssue: null, onboard: true });
    expect(() => parseHubConfig({ FEISHU_PROXY_TOKEN: 'hub-egress-token-0123456789abcdef' })).toThrow(/requires FEISHU_HTTPS_PROXY/);
    expect(() => parseHubConfig({ FEISHU_HTTPS_PROXY: 'http://gw:3128', FEISHU_PROXY_TOKEN: 'short' })).toThrow(/at least 16/);
    expect(parseHubConfig({ FEISHU_HTTPS_PROXY: 'http://gw:3128', FEISHU_PROXY_AUTH_REQUIRED: '1' }).feishu).toMatchObject({ setupIssue: 'egress_credential_missing', onboard: false, oauth: null });
  });
});

describe('feishu config', () => {
  it('is off when unset, refuses half a configuration, requires the redirect URL', () => {
    expect(parseHubConfig({}).feishu).toMatchObject({ onboard: true, oauth: null, accountsUrl: 'https://accounts.feishu.cn', larkAccountsUrl: 'https://accounts.larksuite.com' });
    expect(parseHubConfig({ FEISHU_ONBOARD: '0' }).feishu.onboard).toBe(false);
    expect(() => parseHubConfig({ FEISHU_APP_ID: 'cli_x' })).toThrow(/FEISHU_APP_ID and FEISHU_APP_SECRET/);
    expect(() => parseHubConfig({ FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 's' })).toThrow(/FEISHU_REDIRECT_URI/);
    expect(() => parseHubConfig({ FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 's', FEISHU_REDIRECT_URI: REDIRECT, FEISHU_HTTPS_PROXY: 'http://u:p@proxy:3128' })).toThrow(/credential-free/);
    expect(parseHubConfig({ FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 's', FEISHU_REDIRECT_URI: REDIRECT, FEISHU_HTTPS_PROXY: 'http://design-loom-egress:3128' }).feishu).toEqual({
      onboard: true,
      oauth: { appId: 'cli_x', appSecret: 's', redirectUri: REDIRECT },
      accountsUrl: 'https://accounts.feishu.cn',
      larkAccountsUrl: 'https://accounts.larksuite.com',
      openUrl: 'https://open.feishu.cn',
      larkOpenUrl: 'https://open.larksuite.com',
      httpsProxy: 'http://design-loom-egress:3128',
      writeDryRun: false,
      writeAllowlist: [],
      proxyToken: null,
      setupIssue: null,
    });
  });
});
