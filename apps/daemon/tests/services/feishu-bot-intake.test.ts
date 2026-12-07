import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { HubClient } from '../../src/auth/hub-client.js';
import { createUserPrincipal } from '../../src/auth/principal.js';
import { closeDatabase, insertProject, listFeishuIntakeBindings, openDatabase, upsertFeishuBotConfig } from '../../src/db.js';
import { runFeishuBotIntakeSweep } from '../../src/services/feishu-bot-intake.js';

const group = { projectId: 'orders', chatId: 'oc_orders', boundAt: 1000 };
const entry = { id: '1'.repeat(64), text: '增加订单导出', sentAt: 1100 };

function sender(id: string) {
  return createUserPrincipal({
    kind: 'user',
    hubUserId: id,
    hubUrl: 'https://hub.example.test',
    user: { id, email: id + '@example.test' },
    source: { via: 'cookie', sessionId: id },
    controlKey: 'fixture-control-' + id,
    runtimeKey: 'fixture-runtime-' + id,
  });
}

it('saves only the verified sender’s eligible entries before acknowledging with the same key', async () => {
  const alice = sender('alice');
  const bob = sender('bob');
  const events: string[] = [];
  const expiredBindingEntry = { ...entry, id: '2'.repeat(64), sentAt: 999 };
  const feishu = vi.fn<NonNullable<HubClient['feishu']>>(async (key, request) => {
    if (request.method === 'POST') {
      events.push('acknowledge');
      return { status: 200, body: { ok: true } };
    }
    return {
      status: 200,
      body: { entries: key === alice.controlKey ? [expiredBindingEntry, { ...entry, id: 'malformed' }, entry] : [] },
    };
  });
  const saveDraft = vi.fn(async () => {
    events.push('save');
    return true;
  });

  await runFeishuBotIntakeSweep({
    hub: { feishu }, listBindings: () => [group], listPrincipals: () => [alice, bob],
    isLive: () => true, saveDraft, onError: vi.fn(),
  });

  expect(saveDraft).toHaveBeenCalledExactlyOnceWith(alice, group, entry);
  expect(events).toEqual(['save', 'acknowledge']);
  expect(feishu.mock.calls).toEqual([
    [alice.controlKey, { method: 'GET', path: '/intake?chat_id=oc_orders&sent_after=1000' }],
    [alice.controlKey, { method: 'POST', path: '/intake/' + entry.id + '/ack' }],
    [bob.controlKey, { method: 'GET', path: '/intake?chat_id=oc_orders&sent_after=1000' }],
  ]);
});

it('keeps a denied or failed save pending and retries a failed acknowledgement', async () => {
  const principal = sender('alice');
  const feishu = vi.fn<NonNullable<HubClient['feishu']>>(async (_key, request) =>
    request.method === 'GET' ? { status: 200, body: { entries: [entry] } } : { status: 503, body: {} });
  const saveDraft = vi.fn()
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new Error('fixture write error'))
    .mockResolvedValue(true);
  const onError = vi.fn();
  const deps = {
    hub: { feishu }, listBindings: () => [group], listPrincipals: () => [principal],
    isLive: () => true, saveDraft, onError,
  };

  await runFeishuBotIntakeSweep(deps);
  await runFeishuBotIntakeSweep(deps);
  expect(feishu.mock.calls.map(([, request]) => request.method)).toEqual(['GET', 'GET']);
  await runFeishuBotIntakeSweep(deps);
  await runFeishuBotIntakeSweep(deps);
  expect(feishu.mock.calls.map(([, request]) => request.method)).toEqual(['GET', 'GET', 'GET', 'POST', 'GET', 'POST']);
  expect(onError.mock.calls).toEqual([['save'], ['ack'], ['ack']]);
});

it('disregards a sender whose session expired after the pending inbox read', async () => {
  const principal = sender('alice');
  let live = true;
  const feishu = vi.fn<NonNullable<HubClient['feishu']>>(async () => {
    live = false;
    return { status: 200, body: { entries: [entry] } };
  });
  const saveDraft = vi.fn();
  await runFeishuBotIntakeSweep({
    hub: { feishu }, listBindings: () => [group], listPrincipals: () => [principal],
    isLive: () => live, saveDraft, onError: vi.fn(),
  });
  expect(feishu).toHaveBeenCalledTimes(1);
  expect(saveDraft).not.toHaveBeenCalled();
});

it('preserves binding time across notification edits and only binds a group to one project', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'od-feishu-intake-'));
  const db = openDatabase(tmp, { dataDir: tmp });
  try {
    for (const id of ['orders', 'billing']) {
      insertProject(db, { id, name: id, createdAt: 1000, updatedAt: 1000 });
    }
    const config = {
      projectId: group.projectId,
      enabled: true, webhookUrl: null, webhookSecret: null, chatId: group.chatId, eventsJson: '[]',
      notifyOnReviewReady: true, notifyOnPrototypeOutdated: true, notifyOnCommentMention: true,
      enableBotChatCommand: true, updatedBy: null, updatedAt: group.boundAt,
    };
    upsertFeishuBotConfig(db, config);
    upsertFeishuBotConfig(db, { ...config, notifyOnReviewReady: false, updatedAt: 1100 });
    expect(listFeishuIntakeBindings(db)).toEqual([group]);

    expect(() => upsertFeishuBotConfig(db, { ...config, projectId: 'billing', updatedAt: 1200 }))
      .toThrow(/UNIQUE constraint failed: feishu_bot_configs\.chat_id/u);
    expect(listFeishuIntakeBindings(db)).toEqual([group]);

    upsertFeishuBotConfig(db, { ...config, chatId: 'oc_rebound', updatedAt: 1300 });
    upsertFeishuBotConfig(db, { ...config, projectId: 'billing', updatedAt: 1400 });
    expect(listFeishuIntakeBindings(db)).toEqual([
      { ...group, projectId: 'billing', boundAt: 1400 }, { ...group, chatId: 'oc_rebound', boundAt: 1300 },
    ]);

    upsertFeishuBotConfig(db, { ...config, chatId: 'oc_rebound', enableBotChatCommand: false, updatedAt: 1500 });
    upsertFeishuBotConfig(db, { ...config, chatId: 'oc_rebound', updatedAt: 1600 });
    expect(listFeishuIntakeBindings(db)).toContainEqual({ ...group, chatId: 'oc_rebound', boundAt: 1600 });
  } finally {
    closeDatabase();
    rmSync(tmp, { recursive: true, force: true });
  }
});
