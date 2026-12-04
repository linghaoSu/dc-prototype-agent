import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseHubConfig } from '../src/server/config.js';
import { createHubServer, type HubServer } from '../src/server/http.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import type { AuditRow, HubStore } from '../src/server/store.js';
import { authHeaders, CONTROL_KEY, OTHER_KEY, SEED, TEAM_WORKSPACE , grantGitLabScope, TEST_CIPHER } from './helpers.js';

/**
 * `GET /api/v1/admin/audit`: who may read, what they see, filters, and cursor
 * paging. Per HubStore implementation.
 */
const implementations: Array<[string, (now: () => Date) => HubStore]> = [
  ['MemoryHubStore', (now) => new MemoryHubStore({}, { now })],
  ['SqliteHubStore(:memory:)', (now) => new SqliteHubStore(':memory:', { now })],
];

const CAROL_KEY = 'odc_test_key_carol';
const DAVE_KEY = 'odc_test_key_dave';

async function seedStore(store: HubStore): Promise<void> {
  for (const user of SEED.users ?? []) {
    await store.createUser({ id: user.id, email: user.email, name: user.name });
    await store.issueApiKey({ userId: user.id, kind: 'control', secret: user.controlKey });
  }
  // Carol: member of nothing but her own actions.
  await store.createUser({ id: 'u3', email: 'carol@example.test', name: 'Carol' });
  await store.issueApiKey({ userId: 'u3', kind: 'control', secret: CAROL_KEY });
  for (const workspace of SEED.workspaces ?? []) {
    await store.createWorkspace({ id: workspace.id, name: workspace.name, kind: workspace.kind, iconKey: workspace.iconKey ?? null });
    for (const member of workspace.members) await store.upsertMember({ workspaceId: workspace.id, userId: member.userId, role: member.role, gitlabAccessLevel: member.gitlabAccessLevel });
  }
  await store.createWorkspace({ id: 'g77', name: 'Elsewhere', kind: 'team' });
  await store.upsertMember({ workspaceId: 'g77', userId: 'u2', role: 'owner', gitlabAccessLevel: 50 });
}

describe.each(implementations)('%s audit export', (_name, makeStore) => {
  let hub: HubServer;
  let url: string;
  let store: HubStore;
  let tmp: string;
  const clock = { now: new Date('2026-09-08T10:00:00.000Z') };
  const HOUR = 60 * 60 * 1000;

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'od-hub-audit-'));
    store = makeStore(() => clock.now);
    await seedStore(store);
    // Dave is a hub operator (HUB_ADMIN_USERS) who administers no workspace.
    await store.createUser({ id: 'u4', email: 'dave@example.test', name: 'Dave' });
    await store.issueApiKey({ userId: 'u4', kind: 'control', secret: DAVE_KEY });
    await grantGitLabScope(store, ['u1', 'u2', 'u3', 'u4']);
    hub = createHubServer({ store, heartbeatIntervalMs: 50, now: () => clock.now, cipher: TEST_CIPHER, config: parseHubConfig({ HUB_ADMIN_USERS: ' u4 , ' }) });
    url = (await hub.listen(0)).url;
    const at = (h: number) => { clock.now = new Date(Date.parse('2026-09-08T10:00:00.000Z') + h * HOUR); };
    at(0); await store.appendAudit({ actorUserId: 'u1', workspaceId: TEAM_WORKSPACE, action: 'resource_publish', target: 'r1' });   // 1
    at(1); await store.appendAudit({ actorUserId: 'u2', workspaceId: TEAM_WORKSPACE, action: 'comment_create', target: 'c1' });     // 2
    at(2); await store.appendAudit({ actorUserId: 'u2', workspaceId: 'g77', action: 'resource_publish', target: 'r2' });            // 3
    at(3); await store.appendAudit({ actorUserId: 'u1', workspaceId: null, action: 'login', target: 'key_1' });                      // 4
    at(4); await store.appendAudit({ actorUserId: 'u3', workspaceId: null, action: 'login', target: 'key_3' });                      // 5
    at(5); await store.appendAudit({ actorUserId: 'u2', workspaceId: TEAM_WORKSPACE, action: 'resource_publish', target: 'r3', details: { version: 2 } }); // 6
    at(6); await store.appendAudit({ actorUserId: 'u1', workspaceId: null, action: 'session_issued', target: 'key_7', details: { controlKeyId: 'key_7', runtimeKeyId: 'key_8', deviceLabel: 'browser:daemon.example.test', redirectOrigin: 'https://daemon.example.test' } }); // 7
    at(7); await store.appendAudit({ actorUserId: 'u3', workspaceId: null, action: 'secret_read', target: 'key_9', details: { names: ['OPENAI_API_KEY'], tails: { OPENAI_API_KEY: 'abcd' }, purpose: 'run', daemonInstanceId: 'daemon-A', runId: 'run-1' } }); // 8
    at(8); await store.appendAudit({ actorUserId: 'u2', workspaceId: null, action: 'secret_read', target: 'key_10', details: { names: [], purpose: 'run', daemonInstanceId: 'daemon-B', runId: 'run-2' } }); // 9
    at(9);
  });

  afterAll(async () => {
    await hub.close();
    await store.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function get(query: string, key = CONTROL_KEY) {
    const res = await fetch(`${url}/api/v1/admin/audit${query}`, { headers: authHeaders(key) });
    return { status: res.status, body: (await res.json()) as { events?: AuditRow[]; nextCursor?: string | null; error?: string } };
  }
  const ids = (body: { events?: AuditRow[] }) => (body.events ?? []).map((e) => e.id);

  it('owner sees administered-workspace rows plus own actions; a plain member is 403 admin_required; anonymous 401', async () => {
    const alice = await get('');
    expect(alice.status).toBe(200);
    expect(ids(alice.body)).toEqual([1, 2, 4, 6, 7]);
    expect(alice.body.nextCursor).toBeNull();
    expect(alice.body.events![0]).toEqual({ id: 1, at: '2026-09-08T10:00:00.000Z', actorUserId: 'u1', actorMemberId: null, workspaceId: TEAM_WORKSPACE, action: 'resource_publish', target: 'r1', details: null });
    expect(alice.body.events![3]!.details).toEqual({ version: 2 });
    // Bob administers g77 only (member in g42): g77 rows + his own actions anywhere.
    const bob = await get('', OTHER_KEY);
    expect(ids(bob.body)).toEqual([2, 3, 6, 9]);
    const carol = await get('', CAROL_KEY);
    expect(carol.status).toBe(403);
    expect(carol.body).toEqual({ error: 'admin_required' });
    expect((await fetch(`${url}/api/v1/admin/audit`)).status).toBe(401);
  });

  it('filters compose (since, actor, action) and validation errors are typed', async () => {
    expect(ids((await get('?action=resource_publish')).body)).toEqual([1, 6]);
    expect(ids((await get('?actor=u2')).body)).toEqual([2, 6]);
    expect(ids((await get('?actor=u2', OTHER_KEY)).body)).toEqual([2, 3, 6, 9]);
    expect(ids((await get('?since=2026-09-08T13:00:00.000Z')).body)).toEqual([4, 6, 7]);
    // F10b browser-login audit action flows through the same filter (no server change; pins the name).
    expect((await get('?action=session_issued')).body.events).toEqual([expect.objectContaining({ id: 7, action: 'session_issued', target: 'key_7', details: expect.objectContaining({ redirectOrigin: 'https://daemon.example.test' }) })]);
    expect(ids((await get('?since=2026-09-08T13:00:00Z&action=login')).body)).toEqual([4]);
    // A datetime-local value (no zone) is UTC, exactly like the Z form — independent of the host TZ.
    expect(ids((await get('?since=2026-09-08T13:00:00')).body)).toEqual([4, 6, 7]);
    expect(ids((await get('?since=2026-09-08T13:00')).body)).toEqual([4, 6, 7]);
    expect(ids((await get('?until=2026-09-08T13:00:00')).body)).toEqual([1, 2]);
    expect((await get('?since=yesterday')).body).toEqual({ error: 'invalid_since' });
    expect((await get('?limit=0')).body).toEqual({ error: 'invalid_limit' });
    expect((await get('?limit=1001')).body).toEqual({ error: 'invalid_limit' });
    expect((await get('?cursor=!!!')).body).toEqual({ error: 'invalid_cursor' });
  });

  it('E1 action is repeatable and accepts a comma list; E2 until bounds the window; invalid values are typed', async () => {
    expect(ids((await get('?action=login&action=session_issued')).body)).toEqual([4, 7]);
    expect(ids((await get('?action=login,session_issued')).body)).toEqual([4, 7]);
    expect(ids((await get('?action=login,session_issued&action=resource_publish')).body)).toEqual([1, 4, 6, 7]);
    expect(ids((await get('?until=2026-09-08T13:00:00.000Z')).body)).toEqual([1, 2]);
    expect(ids((await get('?since=2026-09-08T11:00:00Z&until=2026-09-08T15:00:00Z')).body)).toEqual([2, 4]);
    expect((await get('?until=never')).body).toEqual({ error: 'invalid_until' });
    expect((await get('?action=Bad!')).body).toEqual({ error: 'invalid_action' });
    expect((await get('?action=login,')).body).toEqual({ error: 'invalid_action' });
  });

  it('E3 daemon/run narrow by details; E4 HUB_ADMIN_USERS sees every row, a workspace admin keeps the scoped set', async () => {
    // Dave administers nothing but is a hub operator: every row, including other users' null-workspace secret_read.
    const dave = await get('', DAVE_KEY);
    expect(dave.status).toBe(200);
    expect(ids(dave.body)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(ids((await get('?action=secret_read', DAVE_KEY)).body)).toEqual([8, 9]);
    expect(ids((await get('?daemon=daemon-A', DAVE_KEY)).body)).toEqual([8]);
    expect(ids((await get('?run=run-2', DAVE_KEY)).body)).toEqual([9]);
    expect(ids((await get('?daemon=daemon-A&run=run-2', DAVE_KEY)).body)).toEqual([]);
    // Alice (workspace owner, not an operator) never sees Carol's secret_read.
    expect(ids((await get('?action=secret_read')).body)).toEqual([]);
    expect(ids((await get('')).body)).toEqual([1, 2, 4, 6, 7]);
    // Bob's own secret_read is visible to him under the scoped rule; the daemon filter still applies.
    expect(ids((await get('?daemon=daemon-B', OTHER_KEY)).body)).toEqual([9]);
    expect(ids((await get('?daemon=daemon-A', OTHER_KEY)).body)).toEqual([]);
  });

  it('cursor paging is stable and terminates', async () => {
    const page1 = await get('?limit=3');
    expect(ids(page1.body)).toEqual([1, 2, 4]);
    expect(page1.body.nextCursor).toEqual(expect.any(String));
    const page2 = await get(`?limit=3&cursor=${encodeURIComponent(page1.body.nextCursor!)}`);
    expect(ids(page2.body)).toEqual([6, 7]);
    expect(page2.body.nextCursor).toBeNull();
    // A cursor from an operator page keeps working with the action filter.
    const opPage = await get('?limit=1&action=secret_read', DAVE_KEY);
    expect(ids(opPage.body)).toEqual([8]);
    expect(ids((await get(`?limit=1&action=secret_read&cursor=${encodeURIComponent(opPage.body.nextCursor!)}`, DAVE_KEY)).body)).toEqual([9]);
    // Exactly `limit` rows left: no phantom next page.
    const exact = await get('?limit=5');
    expect(ids(exact.body)).toEqual([1, 2, 4, 6, 7]);
    expect(exact.body.nextCursor).toBeNull();
  });

  it('E6 an operator\'s odr_ runtime key is not operator identity: 403 control_key_required + reveal_denied audit (row 10, after every fixture read above)', async () => {
    await store.issueApiKey({ userId: 'u4', kind: 'runtime', secret: 'odr_test_key_dave' });
    const before = (await store.listAudit()).length;
    const runtime = await get('', 'odr_test_key_dave');
    expect(runtime.status).toBe(403);
    expect(runtime.body).toEqual({ error: 'control_key_required' });
    const rows = await store.listAudit();
    expect(rows.length).toBe(before + 1);
    expect(rows[rows.length - 1]).toMatchObject({ actorUserId: 'u4', workspaceId: null, action: 'reveal_denied', details: { reason: 'runtime_key', kind: 'runtime', surface: '/api/v1/admin/audit' } });
    // The control key of the same user still exports.
    expect((await get('', DAVE_KEY)).status).toBe(200);
  });

});
