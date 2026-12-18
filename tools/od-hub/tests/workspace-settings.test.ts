import { afterEach, describe, expect, it } from 'vitest';

import Database from 'better-sqlite3';

import { applyMigrations, resolveMigrationsDir } from '../src/server/sqlite-store.js';
import type { AuditRow, HubStore } from '../src/server/store.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/** Read SSE frames until `stop` matches one (or 3 s pass), then abort. Heartbeats arrive every 50 ms, so a fixed count is not usable. */
async function readSseUntil(url: string, headers: Record<string, string>, stop: (e: { event: string; data: unknown }) => boolean) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`sse status ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: Array<{ event: string; data: unknown }> = [];
  const deadline = Date.now() + 3_000;
  let buffer = '';
  while (Date.now() < deadline && !events.some(stop)) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      events.push({ event: /^event: (.*)$/m.exec(frame)?.[1] ?? 'message', data: JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] ?? 'null') });
      boundary = buffer.indexOf('\n\n');
    }
  }
  controller.abort();
  return events;
}

/**
 * F14b §4 — workspace settings (merge policy) over HTTP (T5-i).
 *
 * Default data: Alice owns g1000 (access 50) and is admin of g2000 (40);
 * Bob is a developer (30 → member) in g1000. CAROL is added as a hub operator
 * who is a member of nothing.
 */
const CAROL = { id: 303, username: 'carol', name: 'Carol', email: 'carol@example.test' };

const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

async function fx(options: Parameters<typeof startGitLabHub>[0] = {}): Promise<GitLabHubFixture> {
  const created = await startGitLabHub({ ...options, env: { HUB_ADMIN_USERS: String(CAROL.id), ...options.env } });
  created.gitlab.addUser(CAROL);
  fixtures.push(created);
  return created;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const get = (f: GitLabHubFixture, key: string, ws: string) => fetch(`${f.hubUrl}/api/v1/workspaces/${ws}/settings`, { headers: bearer(key) });
const put = (f: GitLabHubFixture, key: string, ws: string, body: unknown, extra: Record<string, string> = {}) =>
  fetch(`${f.hubUrl}/api/v1/workspaces/${ws}/settings`, { method: 'PUT', headers: { ...bearer(key), 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });
const auditOf = async (store: HubStore, action: string): Promise<AuditRow[]> => (await store.listAudit()).filter((row) => row.action === action);

type SettingsBody = { mergePolicy: string; requiredApprovals: number; revision: number; updatedAt: string | null; updatedBy: string | null; source: string; canEdit: boolean };

describe.each([['memory'], ['sqlite']] as const)('workspace settings over HTTP (%s)', (storeKind) => {
  it('team without a row: default requires_approval/1, revision 0, canEdit per role; odr_ may read', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);

    const owner = await get(f, alice.controlKey, 'g1000');
    expect(owner.status).toBe(200);
    expect(await owner.json()).toEqual({ mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0, updatedAt: null, updatedBy: null, source: 'default', canEdit: true });
    const admin = (await (await get(f, alice.runtimeKey, 'g2000')).json()) as SettingsBody;
    expect(admin).toMatchObject({ source: 'default', canEdit: true });
    const member = (await (await get(f, bob.runtimeKey, 'g1000')).json()) as SettingsBody;
    expect(member).toMatchObject({ mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0, source: 'default', canEdit: false });

    // Not a member / unknown / malformed id.
    expect((await get(f, bob.controlKey, 'g2000')).status).toBe(403);
    expect(await (await get(f, bob.controlKey, 'g2000')).json()).toEqual({ error: 'workspace_forbidden' });
    expect((await get(f, alice.controlKey, 'g9999')).status).toBe(403);
    expect((await get(f, alice.controlKey, 'not a workspace!')).status).toBe(404);
    expect((await fetch(`${f.hubUrl}/api/v1/workspaces/g1000/settings`)).status).toBe(401);
  });

  it('owner/admin PUT with CAS, audit previous:null, outbox event; member 403; stale 409; odr_ 403', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    await get(f, alice.controlKey, 'g1000');
    await get(f, bob.controlKey, 'g1000');
    // Bob (a member, not the writer) watches g1000: the outbox row must reach every stream of the workspace.
    const bobStream = readSseUntil(`${f.hubUrl}/api/v1/collab/events`, { ...bearer(bob.controlKey), 'x-design-loom-workspace-id': 'g1000' }, (e) => e.event === 'workspace-directory-changed');
    await new Promise((resolve) => setTimeout(resolve, 100));

    const first = await put(f, alice.controlKey, 'g1000', { mergePolicy: 'direct_merge', revision: 0 });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { revision: number; updatedAt: string };
    expect(firstBody).toEqual({ revision: 1, updatedAt: f.clock.now.toISOString() });

    const read = (await (await get(f, bob.runtimeKey, 'g1000')).json()) as SettingsBody;
    expect(read).toEqual({ mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 1, updatedAt: f.clock.now.toISOString(), updatedBy: alice.user.id, source: 'stored', canEdit: false });

    const puts = await auditOf(f.store, 'workspace_settings_put');
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ actorUserId: alice.user.id, workspaceId: 'g1000', target: 'g1000' });
    expect(puts[0]!.details).toEqual({ mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 1, previous: null, viaHubAdmin: false });
    const frames = await bobStream;
    const changed = frames.filter((e) => e.event === 'workspace-directory-changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.data).toMatchObject({ type: 'workspace-settings-changed', workspaceId: 'g1000', revision: 1 });

    // Stale revision: 409 with the live revision, nothing written.
    const stale = await put(f, alice.controlKey, 'g1000', { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 0 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'resource_version_conflict', revision: 1 });
    expect(await auditOf(f.store, 'workspace_settings_put')).toHaveLength(1);

    // Member: 403, no change.
    const denied = await put(f, bob.controlKey, 'g1000', { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 1 });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'workspace_forbidden' });
    expect(((await (await get(f, bob.controlKey, 'g1000')).json()) as SettingsBody).revision).toBe(1);

    // odr_ PUT: 403 control_key_required.
    const runtime = await put(f, alice.runtimeKey, 'g1000', { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 1 });
    expect(runtime.status).toBe(403);
    expect(await runtime.json()).toEqual({ error: 'control_key_required' });

    // Admin (Alice on g2000, access 40) PUT rev 0 → 1, then again 1 → 2 with previous recorded.
    expect((await put(f, alice.controlKey, 'g2000', { mergePolicy: 'requires_approval', requiredApprovals: 3, revision: 0 })).status).toBe(200);
    const second = await put(f, alice.controlKey, 'g2000', { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 1 });
    expect(second.status).toBe(200);
    expect(((await second.json()) as { revision: number }).revision).toBe(2);
    const g2 = (await auditOf(f.store, 'workspace_settings_put')).filter((r) => r.workspaceId === 'g2000');
    expect(g2).toHaveLength(2);
    expect(g2[1]!.details).toEqual({ mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 2, previous: { mergePolicy: 'requires_approval', requiredApprovals: 3 }, viaHubAdmin: false });
    expect((await (await get(f, alice.controlKey, 'g2000')).json()) as SettingsBody).toMatchObject({ mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 2, source: 'stored' });
  });

  it('validation: bad mergePolicy / requiredApprovals / revision are 400 with distinct codes; nothing written', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const expect400 = async (body: unknown, code: string) => {
      const res = await put(f, alice.controlKey, 'g1000', body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: code });
    };
    await expect400({ mergePolicy: 'direct', revision: 0 }, 'invalid_merge_policy');
    await expect400({ revision: 0 }, 'invalid_merge_policy');
    await expect400({ mergePolicy: 'requires_approval', revision: 0 }, 'invalid_required_approvals');
    await expect400({ mergePolicy: 'requires_approval', requiredApprovals: 0, revision: 0 }, 'invalid_required_approvals');
    await expect400({ mergePolicy: 'requires_approval', requiredApprovals: 11, revision: 0 }, 'invalid_required_approvals');
    await expect400({ mergePolicy: 'requires_approval', requiredApprovals: 1.5, revision: 0 }, 'invalid_required_approvals');
    await expect400({ mergePolicy: 'direct_merge', requiredApprovals: 2, revision: 0 }, 'invalid_required_approvals');
    await expect400({ mergePolicy: 'direct_merge', revision: -1 }, 'invalid_revision');
    await expect400({ mergePolicy: 'direct_merge' }, 'invalid_revision');
    await expect400({ mergePolicy: 'direct_merge', revision: '0' }, 'invalid_revision');
    // direct_merge with requiredApprovals 0 is accepted.
    expect((await put(f, alice.controlKey, 'g1000', { mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 0 })).status).toBe(200);
    expect(await auditOf(f.store, 'workspace_settings_put')).toHaveLength(1);
    // Path param wins over X-Workspace-Id; mismatch is 400.
    expect((await put(f, alice.controlKey, 'g1000', { mergePolicy: 'direct_merge', revision: 1 }, { 'x-design-loom-workspace-id': 'g2000' })).status).toBe(400);
    expect((await put(f, alice.controlKey, 'g1000', { mergePolicy: 'direct_merge', revision: 1 }, { 'x-design-loom-workspace-id': 'g1000' })).status).toBe(200);
    // Malformed JSON.
    const bad = await fetch(`${f.hubUrl}/api/v1/workspaces/g1000/settings`, { method: 'PUT', headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' }, body: '{nope' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'invalid_json' });
  });

  it('personal workspace: GET is fixed direct_merge/0/rev 0 source personal; PUT is 409 personal_workspace_fixed_policy', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const personal = `u${ALICE.id}`;
    const res = await get(f, alice.controlKey, personal);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 0, updatedAt: null, updatedBy: null, source: 'personal', canEdit: false });
    const denied = await put(f, alice.controlKey, personal, { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0 });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toEqual({ error: 'personal_workspace_fixed_policy' });
    expect(await f.store.getWorkspaceSettings(personal)).toBeNull();
    expect(await auditOf(f.store, 'workspace_settings_put')).toHaveLength(0);
  });

  it('HUB_ADMIN_USERS operator: non-member GET and PUT are 403 (no membership bypass); as an active plain member canEdit:true and PUT is viaHubAdmin:true', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    await get(f, alice.controlKey, 'g1000');
    const carol = await loginViaHttp(f, CAROL.id);
    // Carol is in no GitLab group: the member gate refuses her on both verbs — the
    // operator override is scoped to canEdit, it does not create a membership.
    const denied = await get(f, carol.controlKey, 'g1000');
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'workspace_forbidden' });
    const deniedPut = await put(f, carol.controlKey, 'g1000', { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 0 });
    expect(deniedPut.status).toBe(403);
    expect(await auditOf(f.store, 'workspace_settings_put')).toHaveLength(0);

    // Make Carol a Developer (plain member) of g1000 and refresh her directory: the operator override now applies.
    f.gitlab.groups.get(1000)!.members[CAROL.id] = 30;
    f.clock.now = new Date(f.clock.now.getTime() + f.config.directoryCacheMs + 1_000);
    const asMember = await get(f, carol.controlKey, 'g1000');
    expect(asMember.status).toBe(200);
    expect(((await asMember.json()) as SettingsBody).canEdit).toBe(true);
    const res = await put(f, carol.controlKey, 'g1000', { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 0 });
    expect(res.status).toBe(200);
    const rows = await auditOf(f.store, 'workspace_settings_put');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({ viaHubAdmin: true, requiredApprovals: 2 });
    expect(rows[0]!.actorUserId).toBe(carol.user.id);
    // An owner's own PUT is not viaHubAdmin even when the owner is also an operator.
    const ownerOp = await fx({ store: storeKind, env: { HUB_ADMIN_USERS: String(ALICE.id) } });
    const aliceOp = await loginViaHttp(ownerOp, ALICE.id);
    expect((await put(ownerOp, aliceOp.controlKey, 'g1000', { mergePolicy: 'direct_merge', revision: 0 })).status).toBe(200);
    expect((await auditOf(ownerOp.store, 'workspace_settings_put'))[0]!.details).toMatchObject({ viaHubAdmin: false });
  });

});

describe('fresh v2 workspace-settings schema', () => {
  it('enforces the CHECK constraints', () => {
    const migrationsDir = resolveMigrationsDir();
    const db = new Database(':memory:');
    expect(applyMigrations(db, migrationsDir)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    db.prepare('INSERT INTO users (id, gitlab_id, email, name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('101', 101, 'a@example.test', 'A', null, 'x', 'x');
    db.prepare('INSERT INTO workspaces (id, gitlab_kind, gitlab_id, name, icon_key, lifecycle_state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('g1', 'team', 1, 'G', null, 'active', 'x');
    const insert = (policy: string, approvals: number, revision: number) =>
      db.prepare('INSERT INTO workspace_settings (workspace_id, merge_policy, required_approvals, revision, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('g1', policy, approvals, revision, '101', 'x');
    expect(() => insert('direct', 1, 1)).toThrow(/CHECK/);
    expect(() => insert('requires_approval', 0, 1)).toThrow(/CHECK/);
    expect(() => insert('requires_approval', 11, 1)).toThrow(/CHECK/);
    expect(() => insert('requires_approval', 1, 0)).toThrow(/CHECK/);
    expect(() => insert('requires_approval', 2, 1)).not.toThrow();
    db.close();
  });
});
