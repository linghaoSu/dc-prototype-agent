import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { parseHubConfig } from '../src/server/config.js';
import { createHubServer } from '../src/server/http.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';

const APP_ID = 'cli_intake_fixture';
const ENCRYPT_KEY = 'fixture-intake-encryption';
const VERIFICATION_TOKEN = 'fixture-intake-verification';
const CHAT = 'oc_requirement_team';
const TENANT = 'tenant_fixture';
const BOT = 'ou_intake_bot';
const ALICE = 'odc_intake_fixture_alice';
const BOB = 'odc_intake_fixture_bob';
const RUNTIME = 'odr_intake_fixture_alice';
const CALLBACK = '/api/v1/feishu/events';
const INBOX = '/api/v1/me/feishu/intake';
const INITIAL_TIME = Date.parse('2026-12-04T00:00:00.000Z');

function appEvent(options: {
  id?: string; tenant?: string; mention?: string; sender?: string; chatType?: string; appId?: string; createdAt?: number;
} = {}) {
  const tenantKey = options.tenant ?? TENANT;
  return {
    schema: '2.0',
    header: { event_type: 'im.message.receive_v1', app_id: options.appId ?? APP_ID, tenant_key: tenantKey, token: VERIFICATION_TOKEN },
    event: {
      sender: { sender_id: { open_id: options.sender ?? 'ou_alice' }, sender_type: 'user', tenant_key: tenantKey },
      message: {
        chat_id: CHAT, chat_type: options.chatType ?? 'group', message_type: 'text',
        message_id: options.id ?? 'om_order_requirement', create_time: String(options.createdAt ?? INITIAL_TIME),
        content: JSON.stringify({ text: '@_user_1 增加订单导出' }),
        mentions: [{ key: '@_user_1', id: { open_id: options.mention ?? BOT } }],
      },
    },
  };
}

function encrypt(payload: unknown): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(ENCRYPT_KEY).digest(), iv);
  const ciphertext = Buffer.concat([iv, cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return JSON.stringify({ encrypt: ciphertext.toString('base64') }) + '\n';
}

function signedHeaders(body: string, time: number): Record<string, string> {
  const timestamp = String(Math.floor(time / 1000));
  const nonce = 'fixture-nonce';
  return {
    'content-type': 'application/json', 'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(timestamp + nonce + ENCRYPT_KEY).update(body).digest('hex'),
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function fixture(enabled = true, keyExpiresAt?: string) {
  const clock = { time: INITIAL_TIME };
  const now = () => new Date(clock.time);
  const store = new SqliteHubStore(':memory:', { now });
  cleanups.push(() => store.close());
  await store.createUser({ id: 'alice', email: 'alice@example.test', name: 'Alice' });
  await store.createUser({ id: 'bob', email: 'bob@example.test', name: 'Bob' });
  await store.issueApiKey({ userId: 'alice', kind: 'control', secret: ALICE, expiresAt: keyExpiresAt ?? null });
  await store.issueApiKey({ userId: 'alice', kind: 'runtime', secret: RUNTIME });
  await store.issueApiKey({ userId: 'bob', kind: 'control', secret: BOB });

  const cipher = createTokenCipher(Buffer.alloc(32, 9));
  const linkAlice = () => store.feishuLinks.putFeishuLink({
    userId: 'alice', method: 'oauth', tenantBrand: 'feishu', appId: APP_ID, openId: 'ou_alice', tenantKey: TENANT,
    appSecretEnc: null, unionId: null, name: null, avatarUrl: null, email: null, scope: '',
    accessTokenEnc: cipher.encrypt('fixture-user-access', Buffer.from('feishu-link\0alice\0access')),
    refreshTokenEnc: null, keyId: cipher.keyId,
    accessExpiresAt: new Date(clock.time + 3600_000).toISOString(), refreshExpiresAt: null,
  }, now());
  await linkAlice();
  const config = parseHubConfig({
    FEISHU_APP_ID: APP_ID, FEISHU_APP_SECRET: 'fixture-app-secret', FEISHU_REDIRECT_URI: 'https://example.test/feishu/callback',
    ...(enabled ? { FEISHU_EVENT_ENCRYPT_KEY: ENCRYPT_KEY, FEISHU_EVENT_VERIFICATION_TOKEN: VERIFICATION_TOKEN } : {}),
  });
  const hub = createHubServer({
    store, config, cipher, now,
    feishuHttp: async (url) => {
      const path = new URL(url).pathname;
      if (path === '/open-apis/auth/v3/tenant_access_token/internal') {
        return { status: 200, body: { code: 0, tenant_access_token: 'fixture-app-token', expire: 7200 } };
      }
      if (path === '/open-apis/bot/v3/info') return { status: 200, body: { code: 0, bot: { open_id: BOT } } };
      throw new Error('Unexpected Feishu call');
    },
  });
  const { url } = await hub.listen(0);
  cleanups.push(() => hub.close());

  const deliver = (payload: unknown, options: { time?: number; tamper?: boolean; unsigned?: boolean } = {}) => {
    const body = encrypt(payload);
    const headers = options.unsigned ? { 'content-type': 'application/json' } : signedHeaders(body, options.time ?? clock.time);
    return fetch(url + CALLBACK, { method: 'POST', headers, body: options.tamper ? body + ' ' : body });
  };
  const pending = (key?: string, chatId = CHAT, sentAfter = '0') => fetch(`${url}${INBOX}?chat_id=${chatId}&sent_after=${sentAfter}`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });
  const acknowledge = (id: string, key: string) => fetch(`${url}${INBOX}/${id}/ack`, {
    method: 'POST', headers: { authorization: `Bearer ${key}` },
  });
  return { deliver, pending, acknowledge, clock, store, linkAlice };
}

it('answers the verified URL challenge and only exposes the callback when configured', async () => {
  const disabled = await fixture(false);
  expect((await disabled.deliver(appEvent())).status).toBe(404);
  const enabled = await fixture();
  const challenge = { type: 'url_verification', challenge: 'fixture-challenge', token: VERIFICATION_TOKEN };
  const accepted = await enabled.deliver(challenge, { unsigned: true });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ challenge: challenge.challenge });
  expect((await enabled.deliver({ ...challenge, token: 'incorrect' }, { unsigned: true })).status).toBe(401);
});

it('queues a verified group mention once and lets only its linked sender acknowledge it', async () => {
  const f = await fixture();
  const event = appEvent();
  expect((await f.deliver(event)).status).toBe(200);
  expect((await f.deliver(event)).status).toBe(200);
  const response = await f.pending(ALICE);
  expect(response.status).toBe(200);
  const { entries } = await response.json() as { entries: Array<{ id: string; messageId: string; text: string }> };
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ messageId: 'om_order_requirement', text: '增加订单导出', sentAt: INITIAL_TIME });
  expect(await (await f.pending(ALICE, CHAT, String(INITIAL_TIME))).json()).toEqual({ entries });
  expect(await (await f.pending(ALICE, CHAT, String(INITIAL_TIME + 1))).json()).toEqual({ entries: [] });
  expect((await f.pending(ALICE, CHAT, 'invalid')).status).toBe(400);
  expect(await (await f.pending(BOB)).json()).toEqual({ entries: [] });
  expect(await (await f.pending(ALICE, 'oc_unrelated')).json()).toEqual({ entries: [] });
  expect((await f.pending()).status).toBe(401);
  expect((await f.pending(RUNTIME)).status).toBe(403);

  const id = entries[0]!.id;
  expect((await f.acknowledge(id, BOB)).status).toBe(200);
  expect(await (await f.pending(ALICE)).json()).toEqual({ entries });
  expect((await f.acknowledge(id, ALICE)).status).toBe(200);
  expect((await f.deliver(event)).status).toBe(200);
  expect(await (await f.pending(ALICE)).json()).toEqual({ entries: [] });
});

it('rejects unverified callbacks and ignores events outside the linked application and sender', async () => {
  const f = await fixture();
  expect((await f.deliver(appEvent(), { tamper: true })).status).toBe(401);
  expect((await f.deliver(appEvent(), { time: INITIAL_TIME - 6 * 60_000 })).status).toBe(401);
  expect((await f.deliver(appEvent(), { unsigned: true })).status).toBe(401);
  expect((await f.deliver(appEvent({ appId: 'cli_different_app' }))).status).toBe(401);
  for (const event of [
    appEvent({ mention: 'ou_different_bot' }), appEvent({ chatType: 'p2p' }),
    appEvent({ tenant: 'tenant_different' }), appEvent({ sender: 'ou_not_linked' }),
  ]) {
    expect((await f.deliver(event)).status).toBe(200);
  }
  expect(await (await f.pending(ALICE)).json()).toEqual({ entries: [] });

  expect((await f.deliver(appEvent())).status).toBe(200);
  await f.store.feishuLinks.deleteFeishuLink('alice');
  f.clock.time += 1000;
  await f.linkAlice();
  expect((await f.deliver(appEvent())).status).toBe(200);
  expect(await (await f.pending(ALICE)).json()).toEqual({ entries: [] });
});

it('does not extend the sender control key when it checks the inbox', async () => {
  const f = await fixture(true, new Date(INITIAL_TIME + 1000).toISOString());
  expect((await f.pending(ALICE)).status).toBe(200);
  f.clock.time += 1001;
  expect((await f.pending(ALICE)).status).toBe(401);
});
