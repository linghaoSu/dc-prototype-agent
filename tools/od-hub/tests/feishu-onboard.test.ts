import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { parseHubConfig } from '../src/server/config.js';
import type { Schedule } from '../src/server/feishu-onboard.js';
import { createHubServer, type HubServer } from '../src/server/http.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import type { HubStore } from '../src/server/store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';

/**
 * docs/next/feishu.md §3a — QR linking through Feishu's app-registration
 * device flow, against fake Feishu and Lark accounts hosts. The hub's poll
 * loop runs on a manual scheduler: every step is an explicit `tick()`, never
 * a timer.
 */

const ALICE_KEY = 'odc_onboard_alice';
const BOB_KEY = 'odc_onboard_bob';
const ALICE_RUNTIME_KEY = 'odr_onboard_alice';

type PollAnswer = { status?: number; body: Record<string, unknown> };

/** One accounts host. `answers` is consumed one poll at a time; the last one repeats. */
class FakeRegistration {
  server: Server | null = null;
  url = '';
  begins = 0;
  polls: Array<{ deviceCode: string }> = [];
  answers: PollAnswer[] = [];
  beginBody: Record<string, unknown> | null = null;
  beginForms: Array<Record<string, string>> = [];
  private seq = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method !== 'POST' || req.url !== '/oauth/v1/app/registration') return this.send(res, 404, {});
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    if (form.action === 'begin') {
      this.begins += 1;
      this.beginForms.push(form);
      this.seq += 1;
      return this.send(res, 200, this.beginBody ?? {
        device_code: `v1:device-SECRET-${this.seq}`,
        user_code: `ABCD-${this.seq}`,
        verification_uri: 'https://open.feishu.cn/page/launcher',
        verification_uri_complete: `https://open.feishu.cn/page/launcher?user_code=ABCD-${this.seq}`,
        expires_in: 600,
        interval: 5,
      });
    }
    if (form.action === 'poll') {
      this.polls.push({ deviceCode: form.device_code ?? '' });
      const answer = this.answers.length > 1 ? this.answers.shift()! : this.answers[0] ?? { status: 400, body: { error: 'authorization_pending', code: 20094 } };
      return this.send(res, answer.status ?? 200, answer.body);
    }
    this.send(res, 400, { error: 'invalid_request' });
  }
}

const SECRET = 'app-secret-NEVER-ON-THE-WIRE';
const success = (openId: string, brand = 'feishu', clientId = 'cli_personal_1'): PollAnswer => ({
  body: { client_id: clientId, client_secret: SECRET, user_info: { open_id: openId, tenant_brand: brand } },
});
const pending: PollAnswer = { status: 400, body: { error: 'authorization_pending', error_description: '', code: 20094 } };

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

  /** Run the next live poll step to completion; returns its delay. */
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
  feishu: FakeRegistration;
  lark: FakeRegistration;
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

async function setup(storeKind: 'memory' | 'sqlite', env: Record<string, string> = {}): Promise<Fixture> {
  const clock = { ms: Date.parse('2026-11-19T00:00:00.000Z') };
  const now = () => new Date(clock.ms);
  const feishu = new FakeRegistration();
  const lark = new FakeRegistration();
  await feishu.start();
  await lark.start();
  const store: HubStore = storeKind === 'memory' ? new MemoryHubStore({}, { now }) : new SqliteHubStore(':memory:', { now });
  await store.createUser({ id: 'u1', email: 'alice@example.test', name: 'Alice', gitlabId: 1 });
  await store.createUser({ id: 'u2', email: 'bob@example.test', name: 'Bob', gitlabId: 2 });
  await store.issueApiKey({ userId: 'u1', kind: 'control', secret: ALICE_KEY });
  await store.issueApiKey({ userId: 'u2', kind: 'control', secret: BOB_KEY });
  await store.issueApiKey({ userId: 'u1', kind: 'runtime', secret: ALICE_RUNTIME_KEY });
  const config = parseHubConfig({ FEISHU_ACCOUNTS_URL: feishu.url, FEISHU_LARK_ACCOUNTS_URL: lark.url, ...env });
  const sched = new ManualScheduler();
  const logs: string[] = [];
  const hub = createHubServer({ store, config, cipher: createTokenCipher(Buffer.alloc(32, 5)), now, log: (l) => logs.push(l), feishuSchedule: sched.schedule });
  const { url } = await hub.listen(0);
  cleanups.push(async () => {
    await hub.close();
    await feishu.close();
    await lark.close();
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
  return { hub, store, feishu, lark, sched, clock, logs, bodies, call };
}

function assertNoSecrets(fx: Fixture): void {
  const haystack = [...fx.bodies, ...fx.logs].join('\n');
  expect(haystack).not.toContain(SECRET);
  expect(haystack).not.toContain('device-SECRET');
}

async function begin(fx: Fixture, key = ALICE_KEY, relink = false) {
  const started = await fx.call('POST', '/api/v1/me/feishu/onboard', key, relink ? { relink: true } : undefined);
  expect(started.status).toBe(200);
  return started.body as { id: string; status: string; qrUrl: string; intervalSec: number; expiresAt: string };
}

describe.each([['memory'], ['sqlite']] as const)('feishu QR linking (%s store)', (storeKind) => {
  it('pending → slow_down → success: stores the personal app, secret sealed, status linked', async () => {
    const fx = await setup(storeKind);
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ configured: true, methods: ['qr'], linked: false });
    const session = await begin(fx);
    expect(fx.feishu.beginForms[0]).toEqual({ action: 'begin', archetype: 'PersonalAgent', auth_method: 'client_secret', request_user_info: 'open_id tenant_brand' });
    expect(session).toMatchObject({ status: 'pending', intervalSec: 5, expiresAt: '2026-11-19T00:10:00.000Z' });
    expect(new URL(session.qrUrl).searchParams.get('from')).toBe('onboard');
    expect(new URL(session.qrUrl).searchParams.get('user_code')).toBe('ABCD-1');

    fx.feishu.answers = [pending, { status: 400, body: { error: 'slow_down' } }, success('ou_alice_app')];
    expect(await fx.sched.tick()).toBe(5000);
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${session.id}`, ALICE_KEY)).body).toMatchObject({ status: 'pending', intervalSec: 5 });
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${session.id}`, ALICE_KEY)).body).toMatchObject({ status: 'pending', intervalSec: 10 });
    expect(await fx.sched.tick()).toBe(10_000);
    expect(fx.feishu.polls.every((p) => p.deviceCode === 'v1:device-SECRET-1')).toBe(true);

    const done = await fx.call('GET', `/api/v1/me/feishu/onboard/${session.id}`, ALICE_KEY);
    expect(done.body).toEqual({ id: session.id, status: 'completed', qrUrl: null, expiresAt: session.expiresAt, intervalSec: 10, error: null });
    expect(fx.sched.live).toHaveLength(0);
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({
      linked: true, status: 'linked', method: 'qr_app', tenantBrand: 'feishu', appId: 'cli_personal_1', name: null, emailMismatch: false,
    });
    expect(await fx.hub.feishu.appCredentials('u1')).toEqual({ kind: 'ok', appId: 'cli_personal_1', appSecret: SECRET, openId: 'ou_alice_app', tenantBrand: 'feishu' });
    expect(await fx.hub.feishu.userAccessToken('u1')).toEqual({ kind: 'no_user_authorization' });
    const stored = await (fx.store as unknown as { feishuLinks: { getFeishuLink(id: string): Promise<{ appSecretEnc: Buffer } | null> } }).feishuLinks.getFeishuLink('u1');
    expect(stored!.appSecretEnc.toString('utf8')).not.toContain('NEVER');
    const audit = (await fx.store.listAudit()).filter((r) => r.action.startsWith('feishu_'));
    expect(audit.map((r) => r.action)).toEqual(['feishu_link']);
    expect(JSON.stringify(audit)).not.toContain(SECRET);
    assertNoSecrets(fx);
  });

  it('expires on expired_token, on the deadline, and fails on denial or an unknown error', async () => {
    const fx = await setup(storeKind);
    let s = await begin(fx);
    fx.feishu.answers = [{ status: 400, body: { error: 'expired_token' } }];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'expired', qrUrl: null });

    s = await begin(fx);
    const pollsBefore = fx.feishu.polls.length;
    fx.clock.ms += 601_000;
    await fx.sched.tick();
    expect(fx.feishu.polls.length).toBe(pollsBefore);
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'expired' });

    s = await begin(fx);
    fx.feishu.answers = [{ status: 400, body: { error: 'access_denied' } }];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'failed', error: 'denied' });

    s = await begin(fx);
    fx.feishu.answers = [{ status: 400, body: { error: 'server_exploded' } }];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'failed', error: 'feishu_error' });

    // A transient outage keeps polling.
    s = await begin(fx);
    fx.feishu.answers = [{ status: 503, body: {} }, success('ou_alice_app')];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'pending' });
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'completed' });
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ linked: true });
    assertNoSecrets(fx);
  });

  it('switches to the Lark accounts host when the scanner is on a Lark tenant', async () => {
    const fx = await setup(storeKind);
    await begin(fx);
    fx.feishu.answers = [{ status: 400, body: { error: 'authorization_pending', user_info: { tenant_brand: 'lark' } } }];
    fx.lark.answers = [success('ou_alice_lark', 'lark', 'cli_lark_1')];
    await fx.sched.tick();
    expect(fx.lark.polls).toHaveLength(0);
    await fx.sched.tick();
    expect(fx.feishu.polls).toHaveLength(1);
    expect(fx.lark.polls).toEqual([{ deviceCode: 'v1:device-SECRET-1' }]);
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ method: 'qr_app', tenantBrand: 'lark', appId: 'cli_lark_1' });
  });

  it('refuses an open_id already linked to another user; the first link stays', async () => {
    const fx = await setup(storeKind);
    await begin(fx);
    fx.feishu.answers = [success('ou_shared')];
    await fx.sched.tick();
    const bob = await begin(fx, BOB_KEY);
    fx.feishu.answers = [success('ou_shared', 'feishu', 'cli_personal_2')];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${bob.id}`, BOB_KEY)).body).toMatchObject({ status: 'failed', error: 'linked_elsewhere' });
    expect((await fx.call('GET', '/api/v1/me/feishu', BOB_KEY)).body).toMatchObject({ linked: false });
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ linked: true, appId: 'cli_personal_1' });
    const actions = (await fx.store.listAudit()).filter((r) => r.action.startsWith('feishu_')).map((r) => r.action);
    expect(actions).toEqual(['feishu_link', 'feishu_link_refused']);
    assertNoSecrets(fx);
  });

  it('sessions are per user, a new QR cancels the old one, and unlink deletes the secret', async () => {
    const fx = await setup(storeKind);
    const first = await begin(fx);
    // Bob cannot read or cancel Alice's session; the agent-facing key is refused.
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${first.id}`, BOB_KEY)).status).toBe(404);
    expect((await fx.call('DELETE', `/api/v1/me/feishu/onboard/${first.id}`, BOB_KEY)).status).toBe(404);
    expect((await fx.call('POST', '/api/v1/me/feishu/onboard', ALICE_RUNTIME_KEY)).status).toBe(403);

    const second = await begin(fx);
    expect(second.id).not.toBe(first.id);
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${first.id}`, ALICE_KEY)).status).toBe(404);
    expect(fx.sched.live).toHaveLength(1);
    expect((await fx.call('DELETE', `/api/v1/me/feishu/onboard/${second.id}`, ALICE_KEY)).body).toMatchObject({ status: 'cancelled' });
    expect(fx.sched.live).toHaveLength(0);

    await begin(fx);
    fx.feishu.answers = [success('ou_alice_app')];
    await fx.sched.tick();
    const gone = await fx.call('DELETE', '/api/v1/me/feishu', ALICE_KEY);
    expect(gone.body).toMatchObject({ linked: false, method: null });
    expect(await (fx.store as unknown as { feishuLinks: { getFeishuLink(id: string): Promise<unknown> } }).feishuLinks.getFeishuLink('u1')).toBeNull();
    expect(await fx.hub.feishu.appCredentials('u1')).toEqual({ kind: 'not_linked' });
    const unlink = (await fx.store.listAudit()).find((r) => r.action === 'feishu_unlink');
    expect(unlink!.details).toMatchObject({ method: 'qr_app', appId: 'cli_personal_1' });
    assertNoSecrets(fx);
  });

  it('a failure while storing the link ends the session as failed instead of crashing the hub', async () => {
    const fx = await setup(storeKind);
    const links = (fx.store as unknown as { feishuLinks: { putFeishuLink: (...args: unknown[]) => Promise<unknown> } }).feishuLinks;
    links.putFeishuLink = async () => { throw new Error(`SQLITE_CONSTRAINT ${SECRET}`); };
    const s = await begin(fx);
    fx.feishu.answers = [success('ou_alice_app')];
    await fx.sched.tick();
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'failed', error: 'feishu_error' });
    expect(fx.sched.live).toHaveLength(0);
    expect(fx.logs.some((l) => l.includes('feishu onboard store failed') && l.includes('error=Error'))).toBe(true);
    assertNoSecrets(fx);
  });

  it('refuses a new scan while linked unless relink is explicit; tells the scanner whose account it is', async () => {
    const fx = await setup(storeKind);
    const s = await begin(fx);
    const qr = new URL(s.qrUrl);
    expect(qr.searchParams.get('name')).toBe('Design Loom · @Alice');
    expect(qr.searchParams.get('desc')).toContain('Design Loom · @Alice');
    fx.feishu.answers = [success('ou_alice_app')];
    await fx.sched.tick();
    expect(await fx.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY)).toEqual({ status: 409, body: { error: 'feishu_already_linked' } });
    await begin(fx, ALICE_KEY, true);
    fx.feishu.answers = [success('ou_alice_app2', 'feishu', 'cli_personal_2')];
    await fx.sched.tick();
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ appId: 'cli_personal_2' });
    expect((await fx.store.listAudit()).filter((r) => r.action.startsWith('feishu_')).map((r) => r.action)).toEqual(['feishu_link', 'feishu_relink']);
  });

  it('caps the QR lifetime at 10 minutes and rate-limits starts per user', async () => {
    const fx = await setup(storeKind);
    fx.feishu.beginBody = { device_code: 'v1:device-SECRET-x', verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=Z', expires_in: 3600, interval: 5 };
    const s = await begin(fx);
    expect(s.expiresAt).toBe('2026-11-19T00:10:00.000Z');
    for (let i = 1; i < 10; i += 1) await begin(fx);
    const limited = await fx.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: 'rate_limited' });
    expect(fx.feishu.begins).toBe(10);
    expect((await fx.call('POST', '/api/v1/me/feishu/onboard', BOB_KEY)).status).toBe(200);
    fx.clock.ms += 10 * 60_000;
    expect((await fx.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY)).status).toBe(200);
  });

  it('refuses a scan URL that is not an https Feishu/Lark scan page', async () => {
    const fx = await setup(storeKind);
    fx.feishu.beginBody = { device_code: 'v1:device-SECRET-x', verification_uri_complete: 'https://evil.example/page/launcher?user_code=Z', expires_in: 600, interval: 5 };
    expect(await fx.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY)).toEqual({ status: 503, body: { error: 'feishu_unavailable' } });
    fx.feishu.beginBody = { device_code: 'v1:device-SECRET-x', verification_uri_complete: 'http://open.feishu.cn/page/launcher?user_code=Z', expires_in: 600, interval: 5 };
    expect((await fx.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY)).status).toBe(503);
    expect(fx.sched.live).toHaveLength(0);
  });

  it('keeps credentials that arrive together with the Lark brand', async () => {
    const fx = await setup(storeKind);
    await begin(fx);
    fx.feishu.answers = [success('ou_alice_lark', 'lark', 'cli_lark_now')];
    await fx.sched.tick();
    expect(fx.lark.polls).toHaveLength(0);
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ linked: true, tenantBrand: 'lark', appId: 'cli_lark_now' });
  });

  it('reports storing while the link is saved; a cancel then does not claim it was cancelled', async () => {
    const fx = await setup(storeKind);
    const links = (fx.store as unknown as { feishuLinks: { putFeishuLink: (...args: unknown[]) => Promise<unknown> } }).feishuLinks;
    const original = links.putFeishuLink.bind(links);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const storing = new Promise<void>((resolve) => { entered = resolve; });
    links.putFeishuLink = async (...args: unknown[]) => { entered(); await gate; return original(...args); };
    const s = await begin(fx);
    fx.feishu.answers = [success('ou_alice_app')];
    const step = fx.sched.tick();
    await storing;
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'storing', qrUrl: null });
    expect((await fx.call('DELETE', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'storing' });
    release();
    await step;
    expect((await fx.call('GET', `/api/v1/me/feishu/onboard/${s.id}`, ALICE_KEY)).body).toMatchObject({ status: 'completed' });
  });

  it('strips control and invisible characters from the scan-page label', async () => {
    const fx = await setup(storeKind);
    await fx.store.createUser({ id: 'u3', email: 'c@example.test', name: 'Ca\u0007rol\u202e\u200bX', gitlabId: 3 });
    await fx.store.issueApiKey({ userId: 'u3', kind: 'control', secret: 'odc_onboard_carol' });
    const s = await begin(fx, 'odc_onboard_carol');
    expect(new URL(s.qrUrl).searchParams.get('name')).toBe('Design Loom · @CarolX');
  });

  it('with FEISHU_PROXY_AUTH_REQUIRED and no token, every method is off and the status says why', async () => {
    const fx = await setup(storeKind, { FEISHU_HTTPS_PROXY: 'http://127.0.0.1:9', FEISHU_PROXY_AUTH_REQUIRED: '1' });
    expect((await fx.call('GET', '/api/v1/me/feishu', ALICE_KEY)).body).toMatchObject({ configured: false, methods: [], setupIssue: 'egress_credential_missing' });
    expect(await fx.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY)).toEqual({ status: 404, body: { error: 'feishu_not_configured' } });
    expect(fx.feishu.begins).toBe(0);
  });

  it('is off with FEISHU_ONBOARD=0 and answers 503 when Feishu cannot begin', async () => {
    const off = await setup(storeKind, { FEISHU_ONBOARD: '0' });
    expect(await off.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY)).toEqual({ status: 404, body: { error: 'feishu_not_configured' } });
    const broken = await setup(storeKind);
    broken.feishu.beginBody = { error: 'invalid_request', code: 20099 };
    expect(await broken.call('POST', '/api/v1/me/feishu/onboard', ALICE_KEY)).toEqual({ status: 503, body: { error: 'feishu_unavailable' } });
  });
});
