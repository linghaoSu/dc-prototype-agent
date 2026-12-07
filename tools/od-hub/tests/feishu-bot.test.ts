import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseHubConfig } from '../src/server/config.js';
import type { FeishuHttp, FeishuHttpResponse } from '../src/server/feishu-client.js';
import type { Schedule } from '../src/server/feishu-onboard.js';
import { createHubServer } from '../src/server/http.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { FakeFeishu } from './helpers/fake-feishu.js';

class ManualScheduler {
  queue: Array<{ fn: () => Promise<void>; cancelled: boolean }> = [];
  readonly schedule: Schedule = (fn) => {
    const entry = { fn, cancelled: false };
    this.queue.push(entry);
    return () => { entry.cancelled = true; };
  };
  async tick(): Promise<void> {
    const entry = this.queue.find((e) => !e.cancelled);
    if (!entry) throw new Error('nothing scheduled');
    this.queue.splice(this.queue.indexOf(entry), 1);
    await entry.fn();
  }
}

const ALICE_KEY = 'odc_alice_control_key_1234567890';
const ALICE_RUNTIME_KEY = 'odr_alice_runtime_key_1234567890';
const CAROL_KEY = 'odc_carol_control_key_1234567890';
const APP_SECRET = 'sec_fake_app_secret';
const SHARED_APP_ID = 'cli_fixture_shared';
const GROUP_CHAT_ID = 'oc_group_alpha';
const GROUP_MEMBERSHIP_PATH = `/open-apis/im/v1/chats/${GROUP_CHAT_ID}/members/is_in_chat`;
const TENANT_TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal';
const IM_MESSAGES_PATH = '/open-apis/im/v1/messages';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setup(options: {
  scopeOverride?: string | null;
  feishuConfigured?: boolean;
  sharedAppHttp?: FeishuHttp;
} = {}) {
  const clock = { ms: Date.parse('2026-12-03T10:00:00.000Z') };
  const now = () => new Date(clock.ms);
  const fake = new FakeFeishu();
  if (options.scopeOverride !== undefined) fake.scopeOverride = options.scopeOverride;
  await fake.start();
  const store = new SqliteHubStore(':memory:', { now });
  await store.createUser({ id: 'u1', email: 'u1@example.test', name: 'Alice', gitlabId: 1 });
  await store.issueApiKey({ userId: 'u1', kind: 'control', secret: ALICE_KEY });
  await store.issueApiKey({ userId: 'u1', kind: 'runtime', secret: ALICE_RUNTIME_KEY });
  await store.createUser({ id: 'u3', email: 'u3@example.test', name: 'Carol', gitlabId: 3 });
  await store.issueApiKey({ userId: 'u3', kind: 'control', secret: CAROL_KEY });
  const sched = new ManualScheduler();
  const logs: string[] = [];

  const hub = createHubServer({
    store,
    config: parseHubConfig({
      FEISHU_ACCOUNTS_URL: fake.url,
      FEISHU_OPEN_URL: fake.url,
      FEISHU_ONBOARD: options.feishuConfigured === false ? '0' : '1',
      ...(options.sharedAppHttp ? {
        FEISHU_APP_ID: SHARED_APP_ID,
        FEISHU_APP_SECRET: APP_SECRET,
        FEISHU_REDIRECT_URI: 'https://app.example.test/feishu/callback',
      } : {}),
    }),
    ...(options.sharedAppHttp ? { feishuHttp: options.sharedAppHttp } : {}),
    cipher: createTokenCipher(Buffer.alloc(32, 9)),
    now,
    log: (line) => logs.push(line),
    feishuSchedule: sched.schedule,
  });
  const { url } = await hub.listen(0);
  cleanups.push(async () => {
    await hub.close();
    await fake.close();
  });

  const call = async (method: string, path: string, key: string, body?: unknown) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };

  if (options.feishuConfigured !== false && !options.sharedAppHttp) {
    expect(
      await hub.feishu.completeOnboard('u1', {
        clientId: 'cli_u1',
        clientSecret: APP_SECRET,
        openId: 'ou_alice',
        tenantBrand: 'feishu',
      }),
    ).toBe('ok');
    fake.scanner = { openId: 'ou_alice', unionId: 'on_alice', name: 'Alice' };
    fake.deviceAnswers = [{ body: { access_token: 'ISSUE' } }];
    expect((await call('POST', '/api/v1/me/feishu/authorize', ALICE_KEY)).status).toBe(200);
    await sched.tick();
  }

  return { fake, store, call, logs, clock };
}

async function setupSharedBot(
  membership: FeishuHttpResponse = { status: 200, body: { code: 0, data: { is_in_chat: true } } },
) {
  const provider = vi.fn<FeishuHttp>(async (url) => {
    const path = new URL(url).pathname;
    if (path === GROUP_MEMBERSHIP_PATH) return membership;
    if (path === TENANT_TOKEN_PATH) {
      return { status: 200, body: { code: 0, tenant_access_token: 'mock-tenant', expire: 7200 } };
    }
    if (path === IM_MESSAGES_PATH) {
      return { status: 200, body: { code: 0, data: { message_id: 'om_fixture' } } };
    }
    throw new Error(`Unexpected Feishu route: ${path}`);
  });
  const { call, fake } = await setup({ sharedAppHttp: provider });

  const link = async (scopeGroups: string[]) => {
    const started = await call('POST', '/api/v1/me/feishu/link', ALICE_KEY, { scopeGroups });
    expect(started.status).toBe(200);
    const url = new URL(String(started.body.authorizeUrl));
    const requestedScope = url.searchParams.get('scope') ?? '';
    const code = 'fixture-oauth-code';
    fake.scopeOverride = requestedScope;
    fake.oauthCode = code;
    const completed = await call('POST', '/api/v1/me/feishu/callback', ALICE_KEY, {
      state: url.searchParams.get('state'),
      code,
    });
    expect(completed.status).toBe(200);
    return requestedScope.split(' ');
  };

  const send = () => call('POST', '/api/v1/me/feishu/bot/notify', ALICE_KEY, {
    channel: 'app',
    chatId: GROUP_CHAT_ID,
    eventType: 'review_ready',
    title: 'Review ready',
    summary: 'Please review the draft.',
  });

  return { link, send, provider, fake };
}

describe('od-hub Feishu bot, IM group import, and Task v2 ticket routes', () => {
  it('enforces controlKeyOr403 on all new Feishu bot/im/ticket routes', async () => {
    const { call } = await setup();
    const res = await call('POST', '/api/v1/me/feishu/bot/notify', ALICE_RUNTIME_KEY, {
      eventType: 'test',
      title: 'T',
      summary: 'S',
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('control_key_required');
  });

  it('delivers signed interactive card via webhook and refuses unconfigured or invalid webhooks', async () => {
    const { fake, call, logs, clock } = await setup();

    const missingTarget = await call('POST', '/api/v1/me/feishu/bot/notify', ALICE_KEY, {
      eventType: 'review_ready',
      title: 'Ready',
      summary: 'Check PR',
    });
    expect(missingTarget.status).toBe(409);
    expect(missingTarget.body.error).toBe('feishu_bot_unconfigured');

    const badHost = await call('POST', '/api/v1/me/feishu/bot/notify', ALICE_KEY, {
      channel: 'webhook',
      webhookUrl: 'https://evil.example.test/open-apis/bot/v2/hook/abc',
      eventType: 'review_ready',
      title: 'Ready',
      summary: 'Check PR',
    });
    expect(badHost.status).toBe(400);
    expect(badHost.body.error).toBe('feishu_bot_invalid_webhook');

    const secret = 'whsec_super_secret_123';
    const sent = await call('POST', '/api/v1/me/feishu/bot/notify', ALICE_KEY, {
      channel: 'webhook',
      webhookUrl: `${fake.url}/open-apis/bot/v2/hook/hook_123`,
      webhookSecret: secret,
      eventType: 'review_ready',
      title: 'Prototype Review Ready',
      summary: 'Checkout flow v2 is ready',
      actionUrl: 'https://design.example.test/p/1',
    });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({
      delivered: true,
      channel: 'webhook',
      messageId: null,
      sentAt: '2026-12-03T10:00:00.000Z',
    });

    expect(fake.webhookMessages).toHaveLength(1);
    const delivered = fake.webhookMessages[0]!;
    expect(delivered.hookId).toBe('hook_123');
    expect(delivered.body.msg_type).toBe('interactive');
    const ts = String(Math.floor(clock.ms / 1000));
    const expectedSign = createHmac('sha256', `${ts}\n${secret}`).digest('base64');
    expect(delivered.body.timestamp).toBe(ts);
    expect(delivered.body.sign).toBe(expectedSign);
    expect(logs.join('\n')).not.toContain(secret);
    expect(logs.join('\n')).not.toContain('hook_123');
  });

  it('delivers app-bot notification to chat_id using tenant_access_token and rejects missing credentials', async () => {
    const { fake, call } = await setup();

    const unlinkedApp = await call('POST', '/api/v1/me/feishu/bot/notify', CAROL_KEY, {
      channel: 'app',
      chatId: 'oc_group_alpha',
      eventType: 'test',
      title: 'Hi',
      summary: 'Body',
    });
    expect(unlinkedApp.status).toBe(409);
    expect(unlinkedApp.body.error).toBe('feishu_bot_unconfigured');

    const sent = await call('POST', '/api/v1/me/feishu/bot/notify', ALICE_KEY, {
      channel: 'app',
      chatId: 'oc_group_alpha',
      eventType: 'comment_mention',
      title: 'New Comment',
      summary: '@alice check button spacing',
    });
    expect(sent.status).toBe(200);
    expect(sent.body.delivered).toBe(true);
    expect(sent.body.channel).toBe('app');
    expect(typeof sent.body.messageId).toBe('string');
    expect(fake.imMessages).toHaveLength(1);
    expect(fake.imMessages[0]!.chatId).toBe('oc_group_alpha');
  });

  it('checks current group membership with the linked user token before sending with the shared app', async () => {
    const { link, send, provider, fake } = await setupSharedBot();
    expect(await link(['im'])).toContain('im:chat:readonly');
    expect(await send()).toMatchObject({ status: 200, body: { delivered: true, messageId: 'om_fixture' } });
    expect(provider.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      GROUP_MEMBERSHIP_PATH, TENANT_TOKEN_PATH, IM_MESSAGES_PATH,
    ]);
    const [, membershipRequest] = provider.mock.calls[0]!;
    const [userToken] = fake.userTokens.keys();
    expect(userToken).toBeDefined();
    expect(membershipRequest).toMatchObject({ method: 'GET', headers: { authorization: `Bearer ${userToken}` } });
    const [, sendRequest] = provider.mock.calls[2]!;
    expect(sendRequest).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer mock-tenant' } });
    expect(JSON.parse(sendRequest.body!)).toMatchObject({ receive_id: GROUP_CHAT_ID });

    provider.mockClear();
    provider.mockResolvedValueOnce({ status: 200, body: { code: 0, data: { is_in_chat: false } } });
    expect(await send()).toMatchObject({
      status: 400, body: { error: 'feishu_bot_invalid_target', reason: 'not_group_member' },
    });
    expect(provider.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([GROUP_MEMBERSHIP_PATH]);
  });

  it('requires a linked Feishu user with the chat scope before using the shared app', async () => {
    const { link, send, provider } = await setupSharedBot();
    expect(await send()).toMatchObject({ status: 409, body: { error: 'feishu_not_linked' } });
    expect(provider).not.toHaveBeenCalled();
    expect(await link([])).not.toContain('im:chat:readonly');
    expect(await send()).toMatchObject({
      status: 409, body: { error: 'feishu_needs_auth', reason: 'missing_scope', missing: ['im:chat:readonly'] },
    });
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([
    {
      source: 'an incomplete success envelope',
      response: { status: 200, body: { data: { is_in_chat: true } } },
      expected: { status: 503, body: { error: 'feishu_unavailable', reason: 'invalid_response' } },
    },
    {
      source: 'an invalid membership field',
      response: { status: 200, body: { code: 0, data: { is_in_chat: 'true' } } },
      expected: { status: 503, body: { error: 'feishu_unavailable', reason: 'invalid_membership_response' } },
    },
    {
      source: 'a provider outage',
      response: { status: 503, body: {} },
      expected: { status: 503, body: { error: 'feishu_unavailable' } },
    },
    {
      source: 'a provider scope refusal',
      response: { status: 400, body: { code: 99991672 } },
      expected: { status: 409, body: { error: 'feishu_needs_auth', reason: 'missing_scope' } },
    },
  ])('does not use the shared app after $source', async ({ response, expected }) => {
    const { link, send, provider } = await setupSharedBot(response);
    await link(['im']);
    expect(await send()).toMatchObject(expected);
    expect(provider.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([GROUP_MEMBERSHIP_PATH]);
  });

  it('enforces explicit IM & Task scopes and bridges chats, messages, and tasks when granted', async () => {
    // Missing im:* and task:* scopes in default doc scope set -> honest 409 feishu_needs_auth
    const noScope = await setup();
    const chatsDenied = await noScope.call('POST', '/api/v1/me/feishu/im/chats', ALICE_KEY, {});
    expect(chatsDenied.status).toBe(409);
    expect(chatsDenied.body.error).toBe('feishu_needs_auth');
    expect(chatsDenied.body.missing).toEqual(['im:chat:readonly']);

    const ticketDenied = await noScope.call('POST', '/api/v1/me/feishu/tickets', ALICE_KEY, { summary: 'Build API' });
    expect(ticketDenied.status).toBe(409);
    expect(ticketDenied.body.error).toBe('feishu_needs_auth');
    expect(ticketDenied.body.missing).toEqual(['task:task:write', 'task:task:read']);

    // Granted IM + Task scopes -> full round-trip
    const granted = await setup({
      scopeOverride: 'offline_access im:chat:readonly im:message:readonly task:task:read task:task:write',
    });
    granted.fake.imMessages.push({
      messageId: 'om_seeded_1',
      chatId: 'oc_group_alpha',
      msgType: 'text',
      content: JSON.stringify({ text: '王五：新增灰度切流百分比配置与回滚开关' }),
      senderId: 'ou_wangwu',
      senderType: 'user',
      createTime: '1733220000000',
    });

    const chatsRes = await granted.call('POST', '/api/v1/me/feishu/im/chats', ALICE_KEY, {});
    expect(chatsRes.status).toBe(200);
    expect((chatsRes.body.items as Array<{ chatId: string }>)[0]!.chatId).toBe('oc_group_alpha');

    const msgsRes = await granted.call('POST', '/api/v1/me/feishu/im/messages', ALICE_KEY, { chatId: 'oc_group_alpha' });
    expect(msgsRes.status).toBe(200);
    expect((msgsRes.body.items as Array<{ text: string }>)[0]!.text).toContain('灰度切流');

    const created = await granted.call('POST', '/api/v1/me/feishu/tickets', ALICE_KEY, {
      summary: '[BE] Add health endpoint',
      description: 'Return 200 OK',
    });
    expect(created.status).toBe(200);
    expect(created.body.status).toBe('todo');
    const guid = String(created.body.externalId);

    const patched = await granted.call('PATCH', `/api/v1/me/feishu/tickets/${guid}`, ALICE_KEY, {
      status: 'done',
    });
    expect(patched.status).toBe(200);
    expect(patched.body.status).toBe('done');
    expect(patched.body.externalStatus).toBe('completed');

    const fetched = await granted.call('GET', `/api/v1/me/feishu/tickets/${guid}`, ALICE_KEY);
    expect(fetched.status).toBe(200);
    expect(fetched.body.status).toBe('done');

    const meegoUnconfigured = await granted.call('POST', '/api/v1/me/feishu/tickets', ALICE_KEY, {
      summary: 'Meego item',
      backend: 'meego',
    });
    expect(meegoUnconfigured.status).toBe(409);
    expect(meegoUnconfigured.body.error).toBe('feishu_ticket_unconfigured');
  });
});
