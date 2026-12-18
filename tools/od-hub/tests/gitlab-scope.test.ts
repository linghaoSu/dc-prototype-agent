import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import Database from 'better-sqlite3';

import { DEVICE_SCOPE, parseScope, scopeSufficient } from '../src/server/auth-service.js';
import { pkceChallenge } from '../src/server/oauth-secrets.js';
import { applyMigrations, resolveMigrationsDir, SqliteHubStore } from '../src/server/sqlite-store.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * F14a — GitLab OAuth scope growth + consent (slice spec §9, T9-a…d).
 *
 * New grants ask for `read_user api write_repository`; the granted scope is a
 * persisted property of the grant; `/me.gitlab` reports it with one pure
 * sufficiency rule; an insufficient grant must reconnect through the existing
 * browser code flow without minting keys.
 */
const DAEMON_ORIGIN = 'https://daemon.example.test';
const CONSOLE_ORIGIN = 'https://hub.example.test';
const PAGES_ORIGIN = 'https://pages.example.test';
const noRedirect = { redirect: 'manual' as const };

const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

async function fx(options: Parameters<typeof startGitLabHub>[0] = {}): Promise<GitLabHubFixture> {
  const created = await startGitLabHub({
    ...options,
    env: { HUB_ALLOWED_DAEMON_REDIRECTS: DAEMON_ORIGIN, HUB_CONSOLE_URL: CONSOLE_ORIGIN, GITLAB_PAGES_URL: `${PAGES_ORIGIN}/`, ...options.env },
  });
  fixtures.push(created);
  return created;
}

const me = (f: GitLabHubFixture, key: string) => fetch(`${f.hubUrl}/api/v1/me`, { headers: { authorization: `Bearer ${key}` } });

type MeGitLab = { url: string; pagesUrl: string | null; id: number | null; username: string | null; scope: string[]; scopeSufficient: boolean };

async function meGitLab(f: GitLabHubFixture, key: string): Promise<MeGitLab> {
  const response = await me(f, key);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { gitlab?: MeGitLab };
  expect(body.gitlab).toBeDefined();
  return body.gitlab!;
}

/** Make the stored grant insufficient so the reconnect path can be exercised. */
async function setInsufficientScope(f: GitLabHubFixture, userId: string): Promise<void> {
  const grant = await f.store.getOAuthGrant(userId);
  expect(grant).not.toBeNull();
  await f.store.putOAuthGrant({ ...grant!, scope: 'read_user' });
}

/** Drive the hub's reconsent authorization like a browser: hub → GitLab → hub callback. */
async function driveReconsent(f: GitLabHubFixture, authorizationUrl: string, asUser: number | null) {
  f.gitlab.browserUserId = asUser;
  const url = new URL(authorizationUrl);
  const start = await fetch(`${f.hubUrl}${url.pathname}${url.search}`, noRedirect);
  if (start.status !== 302) return { start, callback: null as Response | null };
  const cookie = (start.headers.get('set-cookie') ?? '').split(';')[0]!;
  const gitlab = await fetch(start.headers.get('location')!, noRedirect);
  expect(gitlab.status).toBe(302);
  const back = new URL(gitlab.headers.get('location')!);
  expect(back.origin).toBe(CONSOLE_ORIGIN);
  const callback = await fetch(`${f.hubUrl}${back.pathname}${back.search}`, { ...noRedirect, headers: { cookie } });
  return { start, callback };
}

describe('scope rule (T9-c)', () => {
  it('scopeSufficient needs both api and write_repository, order-independent', () => {
    expect(DEVICE_SCOPE).toBe('read_user api write_repository');
    expect(scopeSufficient('')).toBe(false);
    expect(scopeSufficient(null)).toBe(false);
    expect(scopeSufficient(undefined)).toBe(false);
    expect(scopeSufficient('read_user')).toBe(false);
    expect(scopeSufficient('api')).toBe(false);
    expect(scopeSufficient('write_repository')).toBe(false);
    expect(scopeSufficient('read_user api write_repository')).toBe(true);
    expect(scopeSufficient('write_repository  api read_user')).toBe(true);
    expect(parseScope(' write_repository api  api read_user ')).toEqual(['api', 'read_user', 'write_repository']);
    expect(parseScope(null)).toEqual([]);
  });
});

describe.each([['memory'], ['sqlite']] as const)('grant scope persistence (%s)', (storeKind) => {
  it('device login asks GitLab for the F14a scope and /me.gitlab reports it sufficient (T9-a)', async () => {
    const f = await fx({ store: storeKind });
    const login = await loginViaHttp(f, ALICE.id);
    expect(f.gitlab.requestedScopes).toEqual([DEVICE_SCOPE]);
    const grant = await f.store.getOAuthGrant(login.user.id);
    expect(grant?.scope).toBe(DEVICE_SCOPE);
    const user = await f.store.getUser(login.user.id);
    expect(user?.gitlabUsername).toBe(ALICE.username);

    const gitlab = await meGitLab(f, login.controlKey);
    expect(gitlab).toEqual({
      url: f.gitlab.url,
      pagesUrl: PAGES_ORIGIN,
      id: ALICE.id,
      username: ALICE.username,
      scope: ['api', 'read_user', 'write_repository'],
      scopeSufficient: true,
    });
    // A8: nothing token-shaped on the wire.
    const raw = await (await me(f, login.controlKey)).text();
    expect(raw).not.toContain('gl-access');
    expect(raw).not.toContain('gl-refresh');
  });

  it('an insufficient grant reports scopeSufficient:false and GitLab-dependent routes require reconnect (T9-b)', async () => {
    const f = await fx({ store: storeKind });
    const login = await loginViaHttp(f, ALICE.id);
    await setInsufficientScope(f, login.user.id);

    const gitlab = await meGitLab(f, login.controlKey);
    expect(gitlab.scope).toEqual(['read_user']);
    expect(gitlab.scopeSufficient).toBe(false);

    const headers = { authorization: `Bearer ${login.controlKey}` };
    const directory = await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers });
    expect(directory.status).toBe(428);
    expect(await directory.json()).toEqual({ error: 'gitlab_scope_upgrade_required' });
  });

  it('a refresh that omits scope keeps the stored scope; one that carries it overwrites (T9-a)', async () => {
    const f = await fx({ store: storeKind, gitlab: { accessTokenTtlS: 60 } });
    const login = await loginViaHttp(f, ALICE.id);
    await setInsufficientScope(f, login.user.id);
    f.gitlab.omitScopeOnRefresh = true;
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    f.gitlab.expireAccessTokens();
    expect((await meGitLab(f, login.controlKey)).scope).toEqual(['read_user']);
    expect(f.gitlab.requests.filter((r) => r.body.includes('grant_type=refresh_token'))).toHaveLength(1);

    f.gitlab.omitScopeOnRefresh = false;
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    f.gitlab.expireAccessTokens();
    // The fake echoes the scope the refresh token was issued under (the F14a one).
    expect((await meGitLab(f, login.controlKey)).scopeSufficient).toBe(true);
  });

  it('dev-seed accounts without a grant report an empty scope (T9-a)', async () => {
    const f = await fx({ store: storeKind });
    await f.store.createUser({ id: 'seed-1', email: 'seed@example.test', name: 'Seed' });
    const issued = await f.store.issueApiKey({ userId: 'seed-1', kind: 'control' });
    const gitlab = await meGitLab(f, issued.secret);
    expect(gitlab).toMatchObject({ id: null, username: null, scope: [], scopeSufficient: false });
  });
});

describe('fresh v2 GitLab grant schema (sqlite)', () => {
  it('contains scope and username columns without historical row backfill', () => {
    const migrationsDir = resolveMigrationsDir();
    const db = new Database(':memory:');
    expect(applyMigrations(db, migrationsDir)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    db.prepare('INSERT INTO users (id, gitlab_id, gitlab_username, email, name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('101', 101, null, 'a@example.test', 'A', null, 'x', 'x');
    db.prepare('INSERT INTO oauth_grants (user_id, access_token_enc, refresh_token_enc, key_id, access_expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('101', Buffer.from('enc'), null, 'k1', null, 'x');
    const row = db.prepare('SELECT scope FROM oauth_grants WHERE user_id = ?').get('101') as { scope: string | null };
    expect(row.scope).toBeNull();
    const user = db.prepare('SELECT gitlab_username FROM users WHERE id = ?').get('101') as { gitlab_username: string | null };
    expect(user.gitlab_username).toBeNull();
    db.close();
  });

  it('SqliteHubStore reads explicit scope and null username', async () => {
    const store = new SqliteHubStore(':memory:');
    await store.createUser({ id: '7', email: 'x@example.test', name: 'X', gitlabId: 7 });
    await store.putOAuthGrant({ userId: '7', accessTokenEnc: Buffer.from('a'), refreshTokenEnc: null, keyId: 'k', accessExpiresAt: null, updatedAt: 'x', scope: null });
    expect((await store.getOAuthGrant('7'))?.scope).toBeNull();
    await store.putOAuthGrant({ userId: '7', accessTokenEnc: Buffer.from('a'), refreshTokenEnc: null, keyId: 'k', accessExpiresAt: null, updatedAt: 'x', scope: DEVICE_SCOPE });
    expect((await store.getOAuthGrant('7'))?.scope).toBe(DEVICE_SCOPE);
    expect((await store.getUser('7'))?.gitlabUsername).toBeNull();
    await store.upsertUser({ id: '7', email: 'x@example.test', name: 'X', gitlabUsername: 'xavier' });
    expect((await store.getUser('7'))?.gitlabUsername).toBe('xavier');
    await store.close();
  });
});

describe.each([['memory'], ['sqlite']] as const)('POST /api/v1/auth/reconsent (%s, T9-d)', (storeKind) => {
  const reconsent = (f: GitLabHubFixture, key: string, body: unknown) =>
    fetch(`${f.hubUrl}/api/v1/auth/reconsent`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const redirectUri = `${DAEMON_ORIGIN}/api/auth/gitlab/callback`;

  it('refuses runtime keys, unregistered redirects and malformed bodies', async () => {
    const f = await fx({ store: storeKind });
    const login = await loginViaHttp(f, ALICE.id);
    expect((await reconsent(f, login.runtimeKey, { redirect_uri: redirectUri })).status).toBe(403);
    expect((await reconsent(f, login.controlKey, { redirect_uri: 'https://evil.example.test/cb' })).status).toBe(403);
    expect((await reconsent(f, login.controlKey, { redirect_uri: `${DAEMON_ORIGIN}/cb?x=1` })).status).toBe(400);
    expect((await reconsent(f, login.controlKey, {})).status).toBe(400);
    expect((await fetch(`${f.hubUrl}/api/v1/auth/reconsent`, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('widens an insufficient grant without minting keys; the daemon redirect carries reconsent=ok', async () => {
    const f = await fx({ store: storeKind });
    const login = await loginViaHttp(f, ALICE.id);
    await setInsufficientScope(f, login.user.id);
    expect((await meGitLab(f, login.controlKey)).scopeSufficient).toBe(false);
    const keysBefore = await (await fetch(`${f.hubUrl}/api/v1/me/keys`, { headers: { authorization: `Bearer ${login.controlKey}` } })).json();

    const started = await reconsent(f, login.controlKey, { redirect_uri: redirectUri });
    expect(started.status).toBe(200);
    const body = (await started.json()) as { authorizationUrl: string; scope: string[] };
    expect(body.scope).toEqual(DEVICE_SCOPE.split(' '));
    expect(new URL(body.authorizationUrl).origin).toBe(CONSOLE_ORIGIN);
    expect(new URL(body.authorizationUrl).pathname).toBe('/console/oauth/reconsent');

    const scopesBefore = f.gitlab.requestedScopes.length;
    const { start, callback } = await driveReconsent(f, body.authorizationUrl, ALICE.id);
    expect(start.status).toBe(302);
    expect(f.gitlab.requestedScopes.slice(scopesBefore)).toEqual([DEVICE_SCOPE]);
    expect(callback!.status).toBe(302);
    const landed = new URL(callback!.headers.get('location')!);
    expect(`${landed.origin}${landed.pathname}`).toBe(redirectUri);
    expect(landed.searchParams.get('reconsent')).toBe('ok');
    expect(landed.searchParams.has('code')).toBe(false);
    expect(callback!.headers.get('set-cookie')).toMatch(/Max-Age=0/);

    const after = await meGitLab(f, login.controlKey);
    expect(after.scopeSufficient).toBe(true);
    const keysAfter = await (await fetch(`${f.hubUrl}/api/v1/me/keys`, { headers: { authorization: `Bearer ${login.controlKey}` } })).json();
    expect(keysAfter).toEqual(keysBefore);
    // The reconsent seal is one-shot.
    const replay = await driveReconsent(f, body.authorizationUrl, ALICE.id);
    expect(replay.start.status).toBe(400);
  });

  it('a different GitLab account at the consent step is refused and the original grant stays insufficient', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    await setInsufficientScope(f, alice.user.id);
    const started = await reconsent(f, alice.controlKey, { redirect_uri: redirectUri });
    const body = (await started.json()) as { authorizationUrl: string };
    const { callback } = await driveReconsent(f, body.authorizationUrl, BOB.id);
    expect(callback!.status).toBe(403);
    expect((await meGitLab(f, alice.controlKey)).scopeSufficient).toBe(false);
    // Bob never logged in: the foreign token is never persisted, no user row is created.
    expect(await f.store.getOAuthGrant(String(BOB.id))).toBeNull();
    expect(await f.store.getUser(String(BOB.id))).toBeNull();
  });

  it('a mismatching account that already has a live grant keeps its grant and profile byte-identical', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    await setInsufficientScope(f, alice.user.id);
    const bobGrantBefore = await f.store.getOAuthGrant(String(BOB.id));
    const bobUserBefore = await f.store.getUser(String(BOB.id));
    expect(bobGrantBefore).not.toBeNull();
    const bobMeBefore = await meGitLab(f, bob.controlKey);
    expect(bobMeBefore.scopeSufficient).toBe(true);

    // Alice mints a reconsent link; Bob (logged into GitLab as himself) opens it.
    const started = await reconsent(f, alice.controlKey, { redirect_uri: redirectUri });
    const body = (await started.json()) as { authorizationUrl: string };
    const { callback } = await driveReconsent(f, body.authorizationUrl, BOB.id);
    expect(callback!.status).toBe(403);
    expect(await callback!.text()).toContain('reconsent_account_mismatch');

    // Nothing of Bob's moved: grant (token, scope, timestamps) and user row are untouched.
    expect(await f.store.getOAuthGrant(String(BOB.id))).toEqual(bobGrantBefore);
    expect(await f.store.getUser(String(BOB.id))).toEqual(bobUserBefore);
    expect(await meGitLab(f, bob.controlKey)).toEqual(bobMeBefore);
    // Alice's grant is still insufficient.
    expect((await meGitLab(f, alice.controlKey)).scopeSufficient).toBe(false);
    const audit = await f.store.listAudit();
    expect(audit.some((a) => a.action === 'gitlab_reconsent_mismatch' && a.actorUserId === alice.user.id && a.target === String(BOB.id))).toBe(true);
  });

  it('GitLab denial lands on the daemon with reconsent=error', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const started = await reconsent(f, alice.controlKey, { redirect_uri: redirectUri });
    const body = (await started.json()) as { authorizationUrl: string };
    const { callback } = await driveReconsent(f, body.authorizationUrl, null);
    expect(callback!.status).toBe(302);
    const landed = new URL(callback!.headers.get('location')!);
    expect(landed.searchParams.get('reconsent')).toBe('error');
  });
});

describe('browser and daemon login ask for the F14a scope', () => {
  it('authorize URL carries DEVICE_SCOPE', async () => {
    const f = await fx({ store: 'memory' });
    const start = await fetch(`${f.hubUrl}/console/oauth/authorize?redirect_uri=${encodeURIComponent(`${DAEMON_ORIGIN}/api/auth/callback`)}&state=abc&code_challenge=${pkceChallenge(randomBytes(32).toString('base64url'))}&code_challenge_method=S256`, noRedirect);
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get('location')!).searchParams.get('scope')).toBe(DEVICE_SCOPE);
  });
});
