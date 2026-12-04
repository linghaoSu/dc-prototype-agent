import { afterEach, describe, expect, it } from 'vitest';

import { parseHubConfig } from '../src/server/config.js';
import type { Schedule } from '../src/server/feishu-onboard.js';
import { createHubServer, type HubServer } from '../src/server/http.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import type { HubStore } from '../src/server/store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { FakeFeishu } from './helpers/fake-feishu.js';

/**
 * specs/current/feishu-requirements.md §2 — the second scan (user
 * authorization) on top of a QR link, against a fake Feishu. Poll steps run
 * on a manual scheduler: every step is an explicit `tick()`.
 */

const ALICE_KEY = 'odc_uauth_alice';
const BOB_KEY = 'odc_uauth_bob';
const ALICE_RUNTIME_KEY = 'odr_uauth_alice';
const APP_SECRET = 'app-secret-NEVER-ON-THE-WIRE';

class ManualScheduler {
  queue: Array<{ fn: () => Promise<void>; ms: number; cancelled: boolean }> = [];
  readonly schedule: Schedule = (fn, ms) => {
    const entry = { fn, ms, cancelled: false };
    this.queue.push(entry);
    return () => { entry.cancelled = true; };
  };

  get live() {
    return this.queue.filter((e) => !e.cancelled);
  }

  async tick(): Promise<number> {
    const entry = this.live[0];
    if (!entry) throw new Error('nothing scheduled');
    this.queue.splice(this.queue.indexOf(entry), 1);
    await entry.fn();
    return entry.ms;
  }
}

interface Fixture {
  hub: HubServer;
  store: HubStore;
  fake: FakeFeishu;
  sched: ManualScheduler;
  clock: { ms: number };
  logs: string[];
  bodies: string[];
  call: (method: string, path: string, key: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setup(storeKind: 'memory' | 'sqlite'): Promise<Fixture> {
  const clock = { ms: Date.parse('2026-11-19T00:00:00.000Z') };
  const now = () => new Date(clock.ms);
  const fake = new FakeFeishu();
  await fake.start();
  const store: HubStore = storeKind === 'memory' ? new MemoryHubStore({}, { now }) : new SqliteHubStore(':memory:', { now });
  await store.createUser({ id: 'u1', email: 'alice@example.test', name: 'Alice', gitlabId: 1 });
  await store.createUser({ id: 'u2', email: 'bob@example.test', name: 'Bob', gitlabId: 2 });
  await store.issueApiKey({ userId: 'u1', kind: 'control', secret: ALICE_KEY });
  await store.issueApiKey({ userId: 'u2', kind: 'control', secret: BOB_KEY });
  await store.issueApiKey({ userId: 'u1', kind: 'runtime', secret: ALICE_RUNTIME_KEY });
  const config = parseHubConfig({ FEISHU_ACCOUNTS_URL: fake.url, FEISHU_OPEN_URL: fake.url });
  const sched = new ManualScheduler();
  const logs: string[] = [];
  const hub = createHubServer({ store, config, cipher: createTokenCipher(Buffer.alloc(32, 7)), now, log: (l) => logs.push(l), feishuSchedule: sched.schedule, feishuSleep: async () => {} });
  const { url } = await hub.listen(0);
  cleanups.push(async () => {
    await hub.close();
    await fake.close();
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
  return { hub, store, fake, sched, clock, logs, bodies, call };
}

/** Link by QR (slice 1) without driving the registration fake. */
async function linkQr(fx: Fixture, userId: string, openId: string, clientId = `cli_${userId}`): Promise<void> {
  expect(await fx.hub.feishu.completeOnboard(userId, { clientId, clientSecret: APP_SECRET, openId, tenantBrand: 'feishu' })).toBe('ok');
}

async function authorize(fx: Fixture, key = ALICE_KEY) {
  const started = await fx.call('POST', '/api/v1/me/feishu/authorize', key);
  expect(started.status).toBe(200);
  return started.body as { id: string; status: string; qrUrl: string; intervalSec: number; expiresAt: string };
}

async function assertNoSecrets(fx: Fixture): Promise<void> {
  const audit = JSON.stringify(await fx.store.listAudit());
  const haystack = [...fx.bodies, ...fx.logs, audit].join('\n');
  for (const needle of [APP_SECRET, 'ACCESS-SECRET', 'REFRESH-SECRET', 'DEVICE-SECRET', 'TENANT-SECRET']) expect(haystack).not.toContain(needle);
}

const issue = { body: { access_token: 'ISSUE' } };
const pending = { status: 400, body: { error: 'authorization_pending' } };

describe.each([['memory'], ['sqlite']] as const)('feishu user authorization (%s store)', (storeKind) => {
  it('pending → slow_down → token: stores the user token, name and union_id; status shows document access', async () => {
    const fx = await setup(storeKind);
    await linkQr(fx, 'u1', 'ou_alice_app');
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ linked: true, userAuth: { status: 'none' } });
    expect((await fx.call('POST', '/api/v1/me/feishu/authorize', ALICE_RUNTIME_KEY)).status).toBe(403);

    const session = await authorize(fx);
    expect(session).toMatchObject({ status: 'pending', intervalSec: 5, expiresAt: '2026-11-19T00:10:00.000Z' });
    expect(session.qrUrl).toMatch(/^https:\/\/accounts\.feishu\.cn\//);
    fx.fake.deviceAnswers = [pending, { status: 400, body: { error: 'slow_down' } }, issue];
    expect(await fx.sched.tick()).toBe(5000);
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${session.id}`, ALICE_KEY)).body).toMatchObject({ status: 'pending', intervalSec: 10 });
    expect(await fx.sched.tick()).toBe(10_000);
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${session.id}`, ALICE_KEY)).body).toMatchObject({ status: 'completed', qrUrl: null, error: null });
    expect(fx.sched.live).toHaveLength(0);

    const status = (await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body;
    expect(status).toMatchObject({ linked: true, status: 'linked', name: 'Alice Feishu', avatarUrl: 'https://s1.example/avatar.png', userAuth: { status: 'authorized', missingScopes: [], authorizedAt: '2026-11-19T00:00:00.000Z' } });
    const token = await fx.hub.feishu.userAccessToken('u1');
    expect(token).toMatchObject({ kind: 'ok', openId: 'ou_alice_app', tenantBrand: 'feishu' });
    // The app link still works and its secret survived the re-seal.
    expect(await fx.hub.feishu.appCredentials('u1')).toMatchObject({ kind: 'ok', appSecret: APP_SECRET });
    expect((await fx.store.listAudit()).map((r) => r.action).filter((a) => a.startsWith('feishu_'))).toEqual(['feishu_link', 'feishu_user_authorize']);
    await assertNoSecrets(fx);
  });

  it('expires, is denied, cancels, and a second user cannot see the session', async () => {
    const fx = await setup(storeKind);
    await linkQr(fx, 'u1', 'ou_alice_app');
    let s = await authorize(fx);
    fx.fake.deviceAnswers = [{ status: 400, body: { error: 'expired_token' } }];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'expired' });

    s = await authorize(fx);
    fx.clock.ms += 601_000;
    const before = fx.fake.requests.length;
    await fx.sched.tick();
    expect(fx.fake.requests.length).toBe(before);
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'expired' });

    s = await authorize(fx);
    fx.fake.deviceAnswers = [{ status: 400, body: { error: 'access_denied' } }];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'failed', error: 'denied' });

    s = await authorize(fx);
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, BOB_KEY)).status).toBe(404);
    expect((await fx.call('DELETE', `/api/v1/me/feishu/authorize/${s.id}`, BOB_KEY)).status).toBe(404);
    expect((await fx.call('DELETE', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'cancelled' });
    expect(fx.sched.live).toHaveLength(0);
    // Not linked → no session; not a QR link → refused.
    expect((await fx.call('POST', '/api/v1/me/feishu/authorize', BOB_KEY)).body).toEqual({ error: 'feishu_not_linked' });
  });

  it('refuses a token scanned by another person, and a person already linked to another account', async () => {
    const fx = await setup(storeKind);
    await linkQr(fx, 'u1', 'ou_alice_app');
    await linkQr(fx, 'u2', 'ou_bob_app');
    let s = await authorize(fx);
    fx.fake.scanner = { openId: 'ou_mallory', unionId: 'on_mallory', name: 'Mallory' };
    fx.fake.deviceAnswers = [issue];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'failed', error: 'wrong_person' });
    expect(fx.fake.revoked).toHaveLength(1);
    expect((await fx.hub.feishu.userAccessToken('u1')).kind).toBe('no_user_authorization');

    // Bob authorizes as person "on_same"; Alice's own app then reports the same person.
    fx.fake.scanner = { openId: 'ou_bob_app', unionId: 'on_same', name: 'Same Person' };
    s = await authorize(fx, BOB_KEY);
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, BOB_KEY)).body).toMatchObject({ status: 'completed' });
    fx.fake.scanner = { openId: 'ou_alice_app', unionId: 'on_same', name: 'Same Person' };
    s = await authorize(fx);
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'failed', error: 'linked_elsewhere' });
    expect((await fx.store.listAudit()).filter((r) => r.action === 'feishu_link_refused').map((r) => (r.details as { reason: string }).reason)).toEqual(['wrong_person', 'linked_elsewhere']);
    await assertNoSecrets(fx);
  });

  it('refreshes with rotation once for concurrent callers; a permanent refusal needs a new scan without calling Feishu again', async () => {
    const fx = await setup(storeKind);
    await linkQr(fx, 'u1', 'ou_alice_app');
    const s = await authorize(fx);
    fx.fake.deviceAnswers = [issue];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'completed' });
    const first = await fx.hub.feishu.userAccessToken('u1');

    fx.clock.ms += 7200_000 - 60_000;
    const [a, b, c] = await Promise.all([fx.hub.feishu.userAccessToken('u1'), fx.hub.feishu.userAccessToken('u1'), fx.hub.feishu.userAccessToken('u1')]);
    expect(fx.fake.refreshCalls).toBe(1);
    expect(a).toMatchObject({ kind: 'ok' });
    expect((a as { accessToken: string }).accessToken).not.toBe((first as { accessToken: string }).accessToken);
    expect(b).toEqual(a);
    expect(c).toEqual(a);

    // Transient: row untouched, answer `unavailable`.
    fx.clock.ms += 7200_000;
    fx.fake.refreshAnswers = [{ status: 503, body: { code: 20072 } }];
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'unavailable' });
    // Permanent: flagged once, then answered locally.
    fx.fake.refreshAnswers = [{ status: 400, body: { code: 20064, error: 'invalid_grant' } }];
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'needs_reauth', reason: 'refresh_rejected' });
    const calls = fx.fake.refreshCalls;
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'needs_reauth', reason: 'refresh_rejected' });
    expect(fx.fake.refreshCalls).toBe(calls);
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ status: 'linked', userAuth: { status: 'needs_auth', reason: 'refresh_rejected' } });
    // The app link is unaffected: notifications keep working.
    expect((await fx.hub.feishu.appCredentials('u1')).kind).toBe('ok');
    expect((await fx.store.listAudit()).filter((r) => r.action === 'feishu_user_auth_failed')).toHaveLength(1);

    // A new scan clears it.
    const again = await authorize(fx);
    fx.fake.deviceAnswers = [issue];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${again.id}`, ALICE_KEY)).body).toMatchObject({ status: 'completed' });
    expect((await fx.hub.feishu.userAccessToken('u1')).kind).toBe('ok');
    await assertNoSecrets(fx);
  });

  it('a failure inside a poll step ends the session, never an unhandled rejection; unlink revokes', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const fx = await setup(storeKind);
      await linkQr(fx, 'u1', 'ou_alice_app');
      const s = await authorize(fx);
      // user_info answers garbage after a token: the step fails, the session ends failed.
      fx.fake.deviceAnswers = [{ body: { code: 0, access_token: 'u-unknown-ACCESS-SECRET-x', expires_in: 7200 } }];
      await fx.sched.tick();
      expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'failed', error: 'feishu_error' });

      const ok = await authorize(fx);
      fx.fake.deviceAnswers = [issue];
      await fx.sched.tick();
      expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${ok.id}`, ALICE_KEY)).body).toMatchObject({ status: 'completed' });
      const revokedBefore = fx.fake.revoked.length;
      expect((await fx.call('DELETE', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ linked: false });
      expect(fx.fake.revoked.length).toBe(revokedBefore + 1);
      expect(fx.fake.revoked.at(-1)).toMatch(/^r-REFRESH-SECRET-/);
      expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'not_linked' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      await assertNoSecrets(fx);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('review fixes: 429 / unknown 4xx refreshes are transient, union_id is required, ended sessions hold no secrets, relink revokes, keep-alive refreshes', async () => {
    const fx = await setup(storeKind);
    await linkQr(fx, 'u1', 'ou_alice_app');
    // No union_id from Feishu: refused (and revoked), nothing stored.
    fx.fake.omitUnionId = true;
    let s = await authorize(fx);
    fx.fake.deviceAnswers = [issue];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'failed', error: 'feishu_error' });
    expect(fx.fake.revoked).toHaveLength(1);
    expect(fx.hub.feishuAuthorize.holdsSecrets('u1')).toBe(false);
    fx.fake.omitUnionId = false;

    s = await authorize(fx);
    fx.fake.deviceAnswers = [issue];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'completed' });
    expect(fx.hub.feishuAuthorize.holdsSecrets('u1')).toBe(false);

    fx.clock.ms += 7200_000 - 60_000;
    fx.fake.refreshAnswers = [{ status: 429, body: { code: 99991400, msg: 'too many' } }];
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'unavailable' });
    fx.fake.refreshAnswers = [{ status: 400, body: { code: 12345, msg: 'unknown' } }];
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'unavailable' });
    expect((await fx.hub.feishu.userAccessToken('u1')).kind).toBe('ok');

    // Keep-alive: an authorization a day old is refreshed; one just refreshed is not.
    const calls = fx.fake.refreshCalls;
    expect(await fx.hub.feishuUserTokens!.keepAlive()).toEqual({ refreshed: 0, failed: 0 });
    fx.clock.ms += 25 * 3600_000;
    expect(await fx.hub.feishuUserTokens!.keepAlive()).toEqual({ refreshed: 1, failed: 0 });
    expect(fx.fake.refreshCalls).toBe(calls + 1);
    fx.fake.refreshAnswers = [{ status: 400, body: { code: 20064, error: 'invalid_grant' } }];
    fx.clock.ms += 25 * 3600_000;
    expect(await fx.hub.feishuUserTokens!.keepAlive()).toEqual({ refreshed: 0, failed: 1 });
    // Marked, so the next sweep leaves it alone (no loop).
    expect(await fx.hub.feishuUserTokens!.keepAlive()).toEqual({ refreshed: 0, failed: 0 });

    // A re-link replaces the row: the old user authorization is revoked at Feishu.
    const again = await authorize(fx);
    fx.fake.deviceAnswers = [issue];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/authorize/${again.id}`, ALICE_KEY)).body).toMatchObject({ status: 'completed' });
    const revoked = fx.fake.revoked.length;
    await linkQr(fx, 'u1', 'ou_alice_app2', 'cli_u1_new');
    expect(fx.fake.revoked.length).toBe(revoked + 1);
    expect((await fx.hub.feishu.userAccessToken('u1')).kind).toBe('no_user_authorization');
    await assertNoSecrets(fx);
  });
});
