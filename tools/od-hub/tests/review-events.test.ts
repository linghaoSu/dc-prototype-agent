// F14f H-rv-a/b/c — review events over HTTP on both stores: `opened` fans out to
// every active member except the actor as targeted message-center rows with the
// review route as CTA; `read` sets readAt; an identical report inside 60 s is a
// no-op; `approved` targets only the author and yields nothing when author =
// actor while still appending one `workspace-event { review-changed }`; an
// `odc_` caller outside the workspace is 403; a bad project id is 404. Plus
// the fresh v2 schema includes the review message tables and indexes.

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHubServer, type HubServer } from '../src/server/http.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import { applyMigrations, resolveMigrationsDir, SqliteHubStore } from '../src/server/sqlite-store.js';
import type { HubStore } from '../src/server/store.js';
import { parseHubWorkspaceEvent } from './daemon-parsers.js';
import { authHeaders, CONTROL_KEY, OTHER_KEY, SEED, TEAM_WORKSPACE , grantGitLabScope, TEST_CIPHER } from './helpers.js';

const CAROL_KEY = 'odc_test_key_carol';
const BOB_RUNTIME_KEY = 'odr_test_key_bob';
const DAVE_KEY = 'odc_test_key_dave';
const GITLAB_IDS: Record<string, number> = { u1: 101, u2: 202, u3: 303 };

const implementations: Array<[string, (now: () => Date) => HubStore]> = [
  ['MemoryHubStore', (now) => new MemoryHubStore({}, { now })],
  ['SqliteHubStore(:memory:)', (now) => new SqliteHubStore(':memory:', { now })],
];

async function seedStore(store: HubStore): Promise<void> {
  for (const user of SEED.users ?? []) {
    await store.createUser({ id: user.id, email: user.email, name: user.name, gitlabId: GITLAB_IDS[user.id] ?? null });
    await store.issueApiKey({ userId: user.id, kind: 'control', secret: user.controlKey });
  }
  for (const workspace of SEED.workspaces ?? []) {
    await store.createWorkspace({ id: workspace.id, name: workspace.name, kind: workspace.kind, iconKey: workspace.iconKey ?? null });
    for (const member of workspace.members) {
      await store.upsertMember({ workspaceId: workspace.id, userId: member.userId, role: member.role, gitlabAccessLevel: member.gitlabAccessLevel, displayName: SEED.users!.find((u) => u.id === member.userId)!.name });
    }
  }
  // Carol: third active member of the team (Developer); Dave: member of another workspace only.
  await store.createUser({ id: 'u3', email: 'carol@example.test', name: 'Carol', gitlabId: 303 });
  await store.issueApiKey({ userId: 'u3', kind: 'control', secret: CAROL_KEY });
  await store.upsertMember({ workspaceId: TEAM_WORKSPACE, userId: 'u3', role: 'member', gitlabAccessLevel: 30, displayName: 'Carol' });
  await store.createUser({ id: 'u4', email: 'dave@example.test', name: 'Dave', gitlabId: 404 });
  await store.issueApiKey({ userId: 'u4', kind: 'control', secret: DAVE_KEY });
  await store.issueApiKey({ userId: 'u2', kind: 'runtime', secret: BOB_RUNTIME_KEY });
  await grantGitLabScope(store, ['u1', 'u2', 'u3', 'u4']);
  await store.createWorkspace({ id: 'g99', name: 'Elsewhere', kind: 'team', iconKey: null });
  await store.upsertMember({ workspaceId: 'g99', userId: 'u4', role: 'owner', gitlabAccessLevel: 50, displayName: 'Dave' });
}

describe('fresh v2 review-message schema', () => {
  it('contains messages + indexes', () => {
    const migrationsDir = resolveMigrationsDir();
    const db = new Database(':memory:');
    expect(applyMigrations(db, migrationsDir)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(applyMigrations(db, migrationsDir)).toEqual([]);
    const cols = (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['id', 'user_id', 'workspace_id', 'message_key', 'type_name', 'title', 'body', 'cta_label', 'cta_url', 'payload', 'published_at', 'read_at']));
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages'").all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toEqual(expect.arrayContaining(['messages_user_read_published', 'messages_user_key']));
    db.close();
  });
});

describe.each(implementations)('%s review events (H-rv)', (_name, makeStore) => {
  let hub: HubServer;
  let url: string;
  let store: HubStore;
  let clock = new Date('2026-09-08T10:00:00.000Z');

  beforeAll(async () => {
    store = makeStore(() => clock);
    await seedStore(store);
    hub = createHubServer({ store, heartbeatIntervalMs: 50, now: () => clock, cipher: TEST_CIPHER });
    url = (await hub.listen(0)).url;
  });
  afterAll(async () => { await hub.close(); await store.close(); });

  async function call(method: string, pathname: string, options: { key?: string; workspace?: string | null; body?: unknown } = {}) {
    const headers: Record<string, string> = authHeaders(options.key ?? CONTROL_KEY, options.workspace === null ? undefined : (options.workspace ?? TEAM_WORKSPACE));
    let body: string | undefined;
    if (options.body !== undefined && method !== 'GET') { body = JSON.stringify(options.body); headers['content-type'] = 'application/json'; }
    const response = await fetch(`${url}${pathname}`, { method, headers, body });
    const text = await response.text();
    return { status: response.status, body: text ? (JSON.parse(text) as any) : null };
  }
  /** Subscribe and resolve once `count` workspace-event frames arrived (heartbeats ignored). */
  async function subscribe(count: number, key = CONTROL_KEY): Promise<() => Promise<Array<Record<string, unknown> | null>>> {
    const controller = new AbortController();
    const response = await fetch(`${url}/api/v1/collab/events`, { headers: authHeaders(key, TEAM_WORKSPACE), signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const collected: Array<Record<string, unknown> | null> = [];
    let buffer = '';
    const done = (async () => {
      while (collected.length < count) {
        const { value, done: closed } = await reader.read();
        if (closed) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const ev = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
          const data = /^data: (.*)$/m.exec(frame)?.[1] ?? '';
          if (ev === 'workspace-event') collected.push(parseHubWorkspaceEvent(data));
          boundary = buffer.indexOf('\n\n');
        }
      }
      controller.abort();
      return collected;
    })();
    await new Promise((r) => setTimeout(r, 30));
    return () => Promise.race([done, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out; have ${JSON.stringify(collected)}`)), 3_000))]);
  }
  const event = (kind: string, extra: Record<string, unknown> = {}) => ({ iid: 12, kind, title: 'Pricing & new hero', authorGitlabId: 202, actorGitlabId: 202, actorName: 'Bob', projectName: 'Checkout redesign', lineTitle: "Bob's work", reviewUrl: '/projects/p1/review/12', ...extra });

  it('H-rv-a: opened from Bob → one row per member except Bob; Alice sees it as targeted review with the review CTA; read sets readAt; a repeat within 60 s is a no-op', async () => {
    const events = await subscribe(1);
    const r = await call('POST', '/api/v1/collab/projects/p1/review-events', { key: OTHER_KEY, body: event('opened') });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toEqual({ ok: true, recipients: 2 });
    const alice = await call('GET', '/api/v1/message-center/messages?filter=all&limit=100', { workspace: null });
    expect(alice.status).toBe(200);
    expect(alice.body.unreadCount).toBe(1);
    expect(alice.body.nextCursor).toBeNull();
    expect(alice.body.messages).toHaveLength(1);
    const msg = alice.body.messages[0];
    expect(msg).toMatchObject({ audienceType: 'targeted', typeName: 'review', messageKey: 'review:p1:12:opened', ctaUrl: '/projects/p1/review/12', readAt: null, title: 'Bob sent work for review' });
    expect(msg.payload).toEqual({ kind: 'opened', projectId: 'p1', projectName: 'Checkout redesign', lineTitle: "Bob's work", actorName: 'Bob', iid: 12 });
    // Carol got one too; Bob (actor) none.
    expect((await call('GET', '/api/v1/message-center/messages', { key: CAROL_KEY, workspace: null })).body.messages).toHaveLength(1);
    expect((await call('GET', '/api/v1/message-center/messages', { key: OTHER_KEY, workspace: null })).body.messages).toHaveLength(0);
    // Outbox: one workspace-event review-changed, relayed to subscribers; one audit row.
    const relayed = await events();
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toMatchObject({ type: 'review-changed', projectId: 'p1', iid: 12, workspaceId: TEAM_WORKSPACE });
    const audit = await store.listAudit(TEAM_WORKSPACE);
    expect(audit.filter((a) => a.action === 'review_event')).toHaveLength(1);
    expect(audit.find((a) => a.action === 'review_event')).toMatchObject({ actorUserId: 'u2', target: 'p1!12', details: { kind: 'opened', recipients: 2 } });
    // Read.
    const read = await call('POST', `/api/v1/message-center/messages/${msg.id}/read`, { workspace: null, body: {} });
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ ok: true, id: msg.id, unreadCount: 0 });
    expect((await call('GET', '/api/v1/message-center/messages?filter=unread', { workspace: null })).body.messages).toEqual([]);
    expect((await call('GET', '/api/v1/message-center/messages?filter=read', { workspace: null })).body.messages[0].readAt).not.toBeNull();
    // Bob cannot read Alice's row.
    expect((await call('POST', `/api/v1/message-center/messages/${msg.id}/read`, { key: OTHER_KEY, workspace: null, body: {} })).status).toBe(404);
    // Same report again within 60 s → no new rows.
    clock = new Date(clock.getTime() + 30_000);
    const again = await call('POST', '/api/v1/collab/projects/p1/review-events', { key: OTHER_KEY, body: event('opened') });
    expect(again.status).toBe(202);
    expect((await call('GET', '/api/v1/message-center/messages', { workspace: null })).body.messages).toHaveLength(1);
    // After the window a fresh `updated` lands as a new row.
    clock = new Date(clock.getTime() + 61_000);
    expect((await call('POST', '/api/v1/collab/projects/p1/review-events', { key: OTHER_KEY, body: event('updated') })).status).toBe(202);
    const list = (await call('GET', '/api/v1/message-center/messages', { workspace: null })).body;
    expect(list.messages.map((m: { messageKey: string }) => m.messageKey)).toEqual(['review:p1:12:updated', 'review:p1:12:opened']);
    // read-all.
    expect((await call('POST', '/api/v1/message-center/read-all', { workspace: null, body: {} })).body).toEqual({ ok: true, unreadCount: 0 });
    expect((await call('GET', '/api/v1/message-center/messages', { workspace: null })).body.unreadCount).toBe(0);
    // Public variant stays empty.
    const pub = await fetch(`${url}/api/v1/message-center-public/messages`);
    expect(await pub.json()).toEqual({ messages: [], nextCursor: null, unreadCount: 0 });
  });

  it('H-rv-b: approved from Alice targets only the author Bob; author = actor → zero rows but one workspace-event', async () => {
    clock = new Date(clock.getTime() + 120_000);
    const bobBefore = (await call('GET', '/api/v1/message-center/messages', { key: OTHER_KEY, workspace: null })).body.messages.length;
    const r = await call('POST', '/api/v1/collab/projects/p1/review-events', { body: event('approved', { actorGitlabId: 101, actorName: 'Alice' }) });
    expect(r.status).toBe(202);
    expect(r.body.recipients).toBe(1);
    const bob = (await call('GET', '/api/v1/message-center/messages', { key: OTHER_KEY, workspace: null })).body.messages;
    expect(bob).toHaveLength(bobBefore + 1);
    expect(bob[0]).toMatchObject({ messageKey: expect.stringMatching(/^review:p1:12:approved:/u), typeName: 'review', payload: { kind: 'approved', actorName: 'Alice' } });
    expect((await call('GET', '/api/v1/message-center/messages', { key: CAROL_KEY, workspace: null })).body.messages.some((m: { messageKey: string }) => m.messageKey.startsWith('review:p1:12:approved'))).toBe(false);
    // Author = actor (Bob published his own work under direct_merge) → nobody told, event still appended.
    clock = new Date(clock.getTime() + 120_000);
    const events = await subscribe(1);
    const self = await call('POST', '/api/v1/collab/projects/p1/review-events', { key: OTHER_KEY, body: event('merged') });
    expect(self.status).toBe(202);
    expect(self.body.recipients).toBe(0);
    const relayed = await events();
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toMatchObject({ type: 'review-changed', projectId: 'p1', iid: 12, kind: 'merged' });
    expect((await call('GET', '/api/v1/message-center/messages', { key: OTHER_KEY, workspace: null })).body.messages).toHaveLength(bobBefore + 1);
  });

  it('H-rv-d: identity and CTA come from the hub, not the body — a member posting actorName "Team Lead" / a foreign reviewUrl lands as themselves on the templated route; long text is capped; an odr_ key is 403', async () => {
    clock = new Date(clock.getTime() + 300_000);
    const carolBefore = (await call('GET', '/api/v1/message-center/messages', { key: CAROL_KEY, workspace: null })).body.messages.length;
    const r = await call('POST', '/api/v1/collab/projects/p1/review-events', {
      key: OTHER_KEY,
      body: event('approved', { iid: 77, authorGitlabId: 303, actorGitlabId: 101, actorName: 'Team Lead', reviewUrl: '/projects/anything/review/1', projectName: 'P\u0007'.padEnd(600, 'x'), lineTitle: 'L\n'.padEnd(600, 'y') }),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const carol = (await call('GET', '/api/v1/message-center/messages', { key: CAROL_KEY, workspace: null })).body.messages;
    expect(carol).toHaveLength(carolBefore + 1);
    const row = carol[0];
    expect(row.ctaUrl).toBe('/projects/p1/review/77');
    expect(row.title).toBe('Bob approved your work');
    expect(row.payload.actorName).toBe('Bob');
    expect(row.payload.projectName.length).toBeLessThanOrEqual(120);
    expect(row.payload.lineTitle.length).toBeLessThanOrEqual(120);
    expect(row.payload.projectName).not.toMatch(/[\u0000-\u001f]/u);
    expect(row.payload.lineTitle).not.toMatch(/[\u0000-\u001f]/u);
    expect(JSON.stringify(row)).not.toContain('Team Lead');
    expect(JSON.stringify(row)).not.toContain('anything');
    // The runtime key handed to agent children may not post review events.
    const rt = await call('POST', '/api/v1/collab/projects/p1/review-events', { key: BOB_RUNTIME_KEY, body: event('opened') });
    expect(rt.status).toBe(403);
    expect(rt.body).toEqual({ error: 'control_key_required' });
  });

  it('H-rv-e: two approvers inside 60 s → the author gets one row per approver (key carries the actor); the same approver twice is still one', async () => {
    clock = new Date(clock.getTime() + 300_000);
    const before = (await call('GET', '/api/v1/message-center/messages', { key: OTHER_KEY, workspace: null })).body.messages.length;
    expect((await call('POST', '/api/v1/collab/projects/p1/review-events', { body: event('approved', { iid: 90 }) })).status).toBe(202);
    clock = new Date(clock.getTime() + 5_000);
    expect((await call('POST', '/api/v1/collab/projects/p1/review-events', { key: CAROL_KEY, body: event('approved', { iid: 90 }) })).status).toBe(202);
    clock = new Date(clock.getTime() + 5_000);
    expect((await call('POST', '/api/v1/collab/projects/p1/review-events', { key: CAROL_KEY, body: event('approved', { iid: 90 }) })).status).toBe(202);
    const bob = (await call('GET', '/api/v1/message-center/messages', { key: OTHER_KEY, workspace: null })).body.messages;
    expect(bob).toHaveLength(before + 2);
    expect(bob.slice(0, 2).map((m: { payload: { actorName: string } }) => m.payload.actorName).sort()).toEqual(['Alice', 'Carol']);
    expect(new Set(bob.slice(0, 2).map((m: { messageKey: string }) => m.messageKey)).size).toBe(2);
    for (const m of bob.slice(0, 2)) expect(m.messageKey).toMatch(/^review:p1:90:approved:/u);
  });

  it('H-rv-c: odc_ key of another workspace → 403; bad project id → 404; bad body → 400; no workspace header → 400', async () => {
    expect((await call('POST', '/api/v1/collab/projects/p1/review-events', { key: DAVE_KEY, body: event('opened') })).status).toBe(403);
    expect((await call('POST', '/api/v1/collab/projects/..%2Fetc/review-events', { body: event('opened') })).status).toBe(404);
    expect((await call('POST', '/api/v1/collab/projects/not%20a%20project/review-events', { body: event('opened') })).status).toBe(404);
    expect((await call('POST', '/api/v1/collab/projects/p1/review-events', { body: event('exploded') })).status).toBe(400);
    expect((await call('POST', '/api/v1/collab/projects/p1/review-events', { workspace: null, body: event('opened') })).status).toBe(400);
    expect((await call('POST', '/api/v1/collab/projects/p1/review-events', { key: 'odc_nope', body: event('opened') })).status).toBe(401);
  });
});
