import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import Database from 'better-sqlite3';

import { seedDevIdentity } from '../src/server/dev-seed.js';
import { deriveMemberId, hashApiKey } from '../src/server/ids.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import {
  applyMigrations,
  HUB_SCHEMA_EPOCH,
  HUB_SCHEMA_EPOCH_TABLE,
  resolveMigrationsDir,
  SqliteHubStore,
} from '../src/server/sqlite-store.js';
import type { ApiKeyRow, CreateBrowserSessionInput, HubStore } from '../src/server/store.js';
import { createHubServer } from '../src/server/http.js';
import { grantGitLabScope, TEST_CIPHER } from './helpers.js';

const implementations: Array<[string, (now?: () => Date) => HubStore]> = [
  ['MemoryHubStore', (now) => new MemoryHubStore({}, now ? { now } : {})],
  ['SqliteHubStore(:memory:)', (now) => new SqliteHubStore(':memory:', now ? { now } : {})],
];

describe.each(implementations)('%s', (_name, make) => {
  it('issues and authenticates control keys, honouring revoke and expiry', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    const { apiKey, secret } = await store.issueApiKey({ userId: 'u1', kind: 'control' });
    expect(secret.startsWith('odc_')).toBe(true);
    expect(apiKey.keyHash).not.toContain(secret);

    const principal = await store.authenticate(secret);
    expect(principal?.user.id).toBe('u1');
    expect(principal?.apiKey.lastSeenAt).toBeTruthy();
    expect(await store.authenticate('odc_wrong')).toBeNull();
    expect(await store.authenticate('')).toBeNull();

    await store.revokeApiKey(secret);
    expect(await store.authenticate(secret)).toBeNull();

    const expiring = await store.issueApiKey({ userId: 'u1', kind: 'runtime', expiresAt: '2026-01-01T00:00:00.000Z' });
    expect(expiring.secret.startsWith('odr_')).toBe(true);
    expect(await store.authenticate(expiring.secret, new Date('2025-12-31T00:00:00Z'))).not.toBeNull();
    expect(await store.authenticate(expiring.secret, new Date('2026-01-02T00:00:00Z'))).toBeNull();
    await store.close();
  });

  it('issueApiKey is idempotent on the plaintext secret (looked up by key_hash)', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    const first = await store.issueApiKey({ userId: 'u1', kind: 'control', secret: 'odc_fixed_dev_key' });
    const second = await store.issueApiKey({ userId: 'u1', kind: 'control', secret: 'odc_fixed_dev_key' });
    expect(second.apiKey.id).toBe(first.apiKey.id);
    expect(second.apiKey.keyHash).toBe(first.apiKey.keyHash);
    expect((await store.authenticate('odc_fixed_dev_key'))?.user.id).toBe('u1');
    await store.close();
  });

  it('derives a stable memberId, upserts members, and surfaces removed rows in the directory', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createWorkspace({ id: 'u1', name: 'Mine', kind: 'personal' });
    await store.createWorkspace({ id: 'g1', name: 'Team', kind: 'team', iconKey: 'https://x/icon.png' });
    await store.createWorkspace({ id: 'g2', name: 'Other', kind: 'team' });
    const personal = await store.upsertMember({ workspaceId: 'u1', userId: 'u1', role: 'owner', gitlabAccessLevel: 50 });
    expect(personal.gitlabAccessLevel).toBe(50);
    const first = await store.upsertMember({ workspaceId: 'g1', userId: 'u1', role: 'member', gitlabAccessLevel: 20, displayName: 'A' });
    expect(first.memberId).toBe(deriveMemberId('u1', 'g1'));
    expect(first.gitlabAccessLevel).toBe(20);
    const developer = await store.upsertMember({ workspaceId: 'g1', userId: 'u1', role: 'member', gitlabAccessLevel: 30 });
    expect(developer.gitlabAccessLevel).toBe(30);
    const promoted = await store.upsertMember({ workspaceId: 'g1', userId: 'u1', role: 'admin', gitlabAccessLevel: 40 });
    expect(promoted.memberId).toBe(first.memberId);
    expect(promoted.role).toBe('admin');
    expect(promoted.gitlabAccessLevel).toBe(40);
    expect(promoted.displayName).toBe('A');
    await store.upsertMember({ workspaceId: 'g2', userId: 'u1', role: 'owner', gitlabAccessLevel: 50 });
    await store.applyBatch({ memberDeletes: [{ workspaceId: 'g2', userId: 'u1' }] });

    const directory = await store.listDirectory('u1');
    // Personal first, then current team memberships by name. Revoked rows disappear.
    expect(directory.map((e) => [e.workspaceId, e.memberStatus])).toEqual([
      ['u1', 'active'], ['g1', 'active'],
    ]);
    expect(directory.find((e) => e.workspaceId === 'g1')?.workspaceIconKey).toBe('https://x/icon.png');
    expect(directory.find((e) => e.workspaceId === 'g2')?.workspaceIconKey).toBeUndefined();
    expect(await store.listMembers('g2')).toEqual([]);
    expect((await store.getMembership('u1', 'g1'))?.role).toBe('admin');
    expect(await store.getMembership('u1', 'nope')).toBeNull();
    await store.close();
  });

  it('keeps a stable, bumpable sync digest', async () => {
    const store = make();
    const digest = await store.getSyncDigest('g1');
    expect(await store.getSyncDigest('g1')).toEqual(digest);
    const bumped = await store.bumpSyncDigest('g1', 'catalogToken');
    expect(bumped.catalogToken).not.toBe(digest.catalogToken);
    expect(bumped.membersToken).toBe(digest.membersToken);
    expect(await store.getSyncDigest('g1')).toEqual(bumped);
    await store.close();
  });

  it('sliding expiry moves expiresAt on authenticate only when a TTL is asked for and the key had one', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    const t0 = new Date('2026-09-08T00:00:00.000Z');
    const { secret } = await store.issueApiKey({ userId: 'u1', kind: 'control', expiresAt: new Date(t0.getTime() + 1000).toISOString() });
    const slid = await store.authenticate(secret, t0, { slidingTtlMs: 60_000 });
    expect(slid?.apiKey.expiresAt).toBe(new Date(t0.getTime() + 60_000).toISOString());
    expect(await store.authenticate(secret, new Date(t0.getTime() + 30_000))).not.toBeNull();
    expect(await store.authenticate(secret, new Date(t0.getTime() + 61_000), { slidingTtlMs: 60_000 })).toBeNull();
    // Seeded keys without expiry never gain one.
    const forever = await store.issueApiKey({ userId: 'u1', kind: 'control', secret: 'odc_forever_key' });
    expect((await store.authenticate(forever.secret, t0, { slidingTtlMs: 60_000 }))?.apiKey.expiresAt).toBeNull();
    // revokeAllUserKeys hits every live key once.
    expect(await store.revokeAllUserKeys('u1')).toBe(2);
    expect(await store.revokeAllUserKeys('u1')).toBe(0);
    expect(await store.authenticate(forever.secret, t0)).toBeNull();
    await store.close();
  });

  it('upsertUser refreshes identity fields and keeps createdAt / gitlabId', async () => {
    const store = make();
    const created = await store.upsertUser({ id: '7', gitlabId: 7, email: 'x@y.z', name: 'X', avatarUrl: 'https://a/x.png' });
    const updated = await store.upsertUser({ id: '7', gitlabId: 7, email: 'new@y.z', name: 'X2' });
    expect(updated).toMatchObject({ id: '7', gitlabId: 7, email: 'new@y.z', name: 'X2', avatarUrl: 'https://a/x.png', createdAt: created.createdAt });
    const cleared = await store.upsertUser({ id: '7', email: 'new@y.z', name: 'X2', avatarUrl: null });
    expect(cleared.avatarUrl).toBeNull();
    expect(cleared.gitlabId).toBe(7);
    await store.close();
  });

  it('device auths and encrypted grants round-trip', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    // Keyed by sha256(hub device code); GitLab's code is an opaque cipher blob plus its key id.
    const hash = hashApiKey('hub-code');
    const row = {
      deviceCodeHash: hash, userCode: 'ABCD-0001', gitlabDeviceCodeEnc: Buffer.from([9, 8, 7, 6]), keyId: 'k_dev',
      verificationUri: 'https://gl/-/oauth/device',
      verificationUriComplete: 'https://gl/-/oauth/device?user_code=ABCD-0001', intervalS: 5, status: 'pending' as const,
      userId: null, createdAt: '2026-09-08T00:00:00.000Z', expiresAt: '2026-09-08T00:10:00.000Z', lastPolledAt: null,
    };
    expect(await store.createDeviceAuth(row)).toEqual(row);
    expect(Buffer.isBuffer((await store.getDeviceAuth(hash))!.gitlabDeviceCodeEnc)).toBe(true);
    expect(await store.getDeviceAuth('hub-code')).toBeNull();
    expect(await store.getDeviceAuth('nope')).toBeNull();
    const patched = await store.updateDeviceAuth(hash, { status: 'complete', userId: 'u1', intervalS: 10, lastPolledAt: '2026-09-08T00:00:05.000Z' });
    expect(patched).toEqual({ ...row, status: 'complete', userId: 'u1', intervalS: 10, lastPolledAt: '2026-09-08T00:00:05.000Z' });
    expect(await store.updateDeviceAuth('nope', { status: 'denied' })).toBeNull();

    const grant = {
      userId: 'u1', accessTokenEnc: Buffer.from([1, 2, 3]), refreshTokenEnc: Buffer.from([4, 5]), keyId: 'k_1',
      accessExpiresAt: '2026-09-08T02:00:00.000Z', updatedAt: '2026-09-08T00:00:00.000Z', scope: null,
    };
    await store.putOAuthGrant(grant);
    const read = await store.getOAuthGrant('u1');
    expect(read).toEqual(grant);
    expect(Buffer.isBuffer(read!.accessTokenEnc)).toBe(true);
    await store.putOAuthGrant({ ...grant, refreshTokenEnc: null, keyId: 'k_2' });
    expect(await store.getOAuthGrant('u1')).toMatchObject({ refreshTokenEnc: null, keyId: 'k_2' });
    await store.deleteOAuthGrant('u1');
    expect(await store.getOAuthGrant('u1')).toBeNull();
    await store.close();
  });

  it('applyBatch commits mutation + outbox + digest bumps together; outbox drains in id order once', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    const before = await store.getSyncDigest('g1');
    const { outbox } = await store.applyBatch({
      workspaces: [{ create: { id: 'g1', name: 'Team', kind: 'team', gitlabId: 1 } }],
      members: [{ workspaceId: 'g1', userId: 'u1', role: 'member', gitlabAccessLevel: 30 }],
      outbox: [
        { workspaceId: 'g1', userId: 'u1', topic: 'directory', eventName: 'workspace-directory-changed', payload: { type: 'workspace-directory-changed', workspaceId: 'g1', change: 'created' } },
        { workspaceId: 'g1', userId: null, topic: 'workspace', eventName: 'workspace-event', payload: { type: 'workspace-members-changed', workspaceId: 'g1', memberChange: 'added' } },
      ],
      digestBumps: [{ workspaceId: 'g1', face: 'membersToken' }],
      audit: [{ actorUserId: 'u1', workspaceId: 'g1', action: 'membership_added' }],
    });
    expect(outbox.map((r) => [r.id, r.topic, r.publishedAt])).toEqual([[1, 'directory', null], [2, 'workspace', null]]);
    expect((await store.getWorkspace('g1'))?.name).toBe('Team');
    expect(await store.getMembership('u1', 'g1')).toMatchObject({ role: 'member', gitlabAccessLevel: 30 });
    expect((await store.getSyncDigest('g1')).membersToken).not.toBe(before.membersToken);
    const pending = await store.listUnpublishedOutbox();
    expect(pending.map((r) => r.id)).toEqual([1, 2]);
    expect(pending[1]!.payload).toEqual({ type: 'workspace-members-changed', workspaceId: 'g1', memberChange: 'added' });
    await store.markOutboxPublished([1]);
    expect((await store.listUnpublishedOutbox()).map((r) => r.id)).toEqual([2]);
    await store.markOutboxPublished([2]);
    expect(await store.listUnpublishedOutbox()).toEqual([]);

    // Workspace updates and membership deletion share the same atomic batch path.
    await store.applyBatch({ workspaces: [{ update: { id: 'g1', name: 'Renamed', lifecycleState: 'locked' } }] });
    expect(await store.getWorkspace('g1')).toMatchObject({ name: 'Renamed', lifecycleState: 'locked', gitlabId: 1 });
    expect(await store.updateWorkspace('missing', { name: 'x' })).toBeNull();
    // memberDeletes removes authority immediately and is a no-op for unknown pairs.
    await store.applyBatch({ memberDeletes: [{ workspaceId: 'g1', userId: 'u1' }, { workspaceId: 'g1', userId: 'ghost' }] });
    expect(await store.listMemberships('u1')).toEqual([]);
    expect(await store.getMembership('u1', 'g1')).toBeNull();
    expect(await store.listMembers('g1')).toEqual([]);
    await store.close();
  });

  it('SQLite rolls the whole batch back when one statement fails', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createWorkspace({ id: 'g1', name: 'Team', kind: 'team' });
    await expect(store.applyBatch({
      outbox: [{ workspaceId: 'g1', userId: null, topic: 'workspace', eventName: 'workspace-event', payload: { type: 'x' } }],
      // duplicate primary key -> throws
      workspaces: [{ create: { id: 'g1', name: 'Dup', kind: 'team' } }],
    })).rejects.toThrow();
    if (store instanceof SqliteHubStore) {
      expect(await store.listUnpublishedOutbox()).toEqual([]);
    }
    await store.close();
  });

  it('seedDevIdentity is idempotent and the seeded key authenticates through the server', async () => {
    const store = make();
    const first = await seedDevIdentity(store, { controlKey: 'odc_dev_seed_key' });
    expect(first.issuedNewKey).toBe(true);
    const second = await seedDevIdentity(store, { controlKey: 'odc_dev_seed_key' });
    expect(second.issuedNewKey).toBe(false);
    expect(second.controlKey).toBe('odc_dev_seed_key');
    await expect(seedDevIdentity(store, { controlKey: 'dev-control-key' })).rejects.toThrow(/odc_/);

    const hub = createHubServer({ store, cipher: TEST_CIPHER });
    const { url } = await hub.listen(0);
    const headers = { authorization: 'Bearer odc_dev_seed_key' };
    try {
      // The seeded key authenticates; workspace routes still demand a GitLab
      // grant with sufficient scope (428 since e6f5e3ce64).
      expect((await fetch(`${url}/api/v1/me`, { headers })).status).toBe(200);
      const refused = await fetch(`${url}/api/v1/workspaces`, { headers });
      expect(refused.status).toBe(428);
      expect(await refused.json()).toEqual({ error: 'gitlab_scope_upgrade_required' });
      await grantGitLabScope(store, [first.userId]);
      const res = await fetch(`${url}/api/v1/workspaces`, { headers });
      expect(res.status).toBe(200);
      const body = await res.json() as { items: Array<{ workspaceId: string; workspaceType: string }> };
      expect(body.items.map((i) => [i.workspaceId, i.workspaceType])).toEqual([['u1', 'personal'], ['g1', 'team']]);
    } finally {
      await hub.close();
      await store.close();
    }
  });

  // ---- browser login (F10b) --------------------------------------------------------------

  const T0 = new Date('2026-09-08T00:00:00.000Z');
  const session = (codeHash: string, overrides: Partial<CreateBrowserSessionInput> = {}): CreateBrowserSessionInput => ({
    codeHash,
    codeChallenge: 'c'.repeat(43),
    userId: 'u1',
    redirectUri: 'https://daemon.example.test/api/auth/callback',
    deviceLabel: 'browser:daemon.example.test',
    createdAt: T0.toISOString(),
    expiresAt: new Date(T0.getTime() + 300_000).toISOString(),
    ...overrides,
  });

  it('consumeBrowserSession burns the code on first touch and reports expiry once', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createBrowserSession(session('h1'));
    const first = await store.consumeBrowserSession('h1', new Date(T0.getTime() + 1000));
    expect(first.kind).toBe('consumed');
    if (first.kind === 'consumed') {
      expect(first.row.controlKeyId).toBeNull();
      expect(first.row.runtimeKeyId).toBeNull();
      expect(first.row.consumedAt).toBe(new Date(T0.getTime() + 1000).toISOString());
      expect(first.row.consumedResult).toBeNull();
      expect(first.row.codeChallenge).toBe('c'.repeat(43));
    }
    expect(await store.consumeBrowserSession('h1', T0)).toEqual({ kind: 'already_consumed' });
    expect(await store.consumeBrowserSession('unknown', T0)).toEqual({ kind: 'not_found' });

    await store.createBrowserSession(session('h2'));
    const late = new Date(T0.getTime() + 300_001);
    expect(await store.consumeBrowserSession('h2', late)).toEqual({ kind: 'expired' });
    expect(await store.consumeBrowserSession('h2', T0)).toEqual({ kind: 'already_consumed' });
    // Exactly at expires_at is expired too (<=).
    await store.createBrowserSession(session('h3'));
    expect(await store.consumeBrowserSession('h3', new Date(T0.getTime() + 300_000))).toEqual({ kind: 'expired' });
    await store.close();
  });

  it('finishBrowserSession records the outcome; the exchanged variant commits key ids + audit together', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    const control = await store.issueApiKey({ userId: 'u1', kind: 'control' });
    const runtime = await store.issueApiKey({ userId: 'u1', kind: 'runtime' });
    await store.createBrowserSession(session('h1'));
    await store.consumeBrowserSession('h1', T0);
    await store.finishBrowserSession('h1', {
      kind: 'exchanged',
      controlKeyId: control.apiKey.id,
      runtimeKeyId: runtime.apiKey.id,
      effects: { audit: [{ actorUserId: 'u1', action: 'session_issued', target: control.apiKey.id, details: { controlKeyId: control.apiKey.id } }] },
    });
    expect((await store.listAudit()).map((a) => a.action)).toContain('session_issued');
    // The linkage is what sibling revocation reads.
    const revoked = await store.revokeApiKeyById('u1', control.apiKey.id, T0, (row, sibling) => ({ audit: [{ actorUserId: 'u1', action: 'key_revoked', target: row.id, details: { sibling } }] }));
    expect(revoked.map((r) => r.id).sort()).toEqual([control.apiKey.id, runtime.apiKey.id].sort());

    await store.createBrowserSession(session('h2'));
    await store.consumeBrowserSession('h2', T0);
    await store.finishBrowserSession('h2', { kind: 'pkce_mismatch', effects: { audit: [{ actorUserId: 'u1', action: 'session_exchange_rejected', details: { reason: 'pkce_mismatch' } }] } });
    expect((await store.listAudit()).map((a) => a.action)).toContain('session_exchange_rejected');
    await store.createBrowserSession(session('h3'));
    await store.consumeBrowserSession('h3', T0);
    await store.finishBrowserSession('h3', { kind: 'redirect_mismatch' });
    // Finished rows are still single-use.
    expect(await store.consumeBrowserSession('h2', T0)).toEqual({ kind: 'already_consumed' });
    expect(await store.consumeBrowserSession('h3', T0)).toEqual({ kind: 'already_consumed' });
    await store.close();
  });

  it('purgeBrowserSessions removes only rows whose expires_at is before the cutoff', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createBrowserSession(session('old', { expiresAt: new Date(T0.getTime() - 1).toISOString() }));
    await store.createBrowserSession(session('edge', { expiresAt: T0.toISOString() }));
    await store.createBrowserSession(session('fresh'));
    expect(await store.purgeBrowserSessions(T0)).toBe(1);
    expect(await store.consumeBrowserSession('old', T0)).toEqual({ kind: 'not_found' });
    expect((await store.consumeBrowserSession('edge', T0)).kind).toBe('expired');
    expect((await store.consumeBrowserSession('fresh', T0)).kind).toBe('consumed');
    expect(await store.purgeBrowserSessions(T0)).toBe(0);
    await store.close();
  });

  it('purgeBrowserSessions keeps exchanged rows so sibling revocation survives the retention window (I9)', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    const control = await store.issueApiKey({ userId: 'u1', kind: 'control' });
    const runtime = await store.issueApiKey({ userId: 'u1', kind: 'runtime' });
    await store.createBrowserSession(session('h1'));
    await store.consumeBrowserSession('h1', T0);
    await store.finishBrowserSession('h1', { kind: 'exchanged', controlKeyId: control.apiKey.id, runtimeKeyId: runtime.apiKey.id, effects: {} });
    // A rejected row from the same moment is garbage once retention has passed.
    await store.createBrowserSession(session('h2'));
    await store.consumeBrowserSession('h2', T0);
    await store.finishBrowserSession('h2', { kind: 'pkce_mismatch' });
    // Well past code expiry + the one-hour retention the service uses.
    const later = new Date(T0.getTime() + 2 * 3_600_000);
    expect(await store.purgeBrowserSessions(later)).toBe(1);
    const revoked = await store.revokeApiKeyById('u1', control.apiKey.id, later, () => ({}));
    expect(revoked.map((r) => r.id).sort()).toEqual([control.apiKey.id, runtime.apiKey.id].sort());
    await store.close();
  });

  it('listUserKeys returns live keys of one user only, newest first', async () => {
    const clock = { now: T0 };
    const store = make(() => clock.now);
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createUser({ id: 'u2', email: 'b@b.c', name: 'B' });
    const k1 = await store.issueApiKey({ userId: 'u1', kind: 'control', deviceLabel: 'first' });
    clock.now = new Date(T0.getTime() + 1000);
    const k2 = await store.issueApiKey({ userId: 'u1', kind: 'runtime', deviceLabel: 'second' });
    clock.now = new Date(T0.getTime() + 2000);
    const revoked = await store.issueApiKey({ userId: 'u1', kind: 'control' });
    await store.revokeApiKey(revoked.secret, clock.now);
    const expired = await store.issueApiKey({ userId: 'u1', kind: 'control', expiresAt: new Date(T0.getTime() + 5000).toISOString() });
    await store.issueApiKey({ userId: 'u2', kind: 'control' });
    const at = new Date(T0.getTime() + 10_000);
    const keys = await store.listUserKeys('u1', at);
    expect(keys.map((k) => k.id)).toEqual([k2.apiKey.id, k1.apiKey.id]);
    expect(keys.map((k) => k.id)).not.toContain(expired.apiKey.id);
    // Not yet expired at an earlier `now`.
    expect((await store.listUserKeys('u1', new Date(T0.getTime() + 3000))).map((k) => k.id)).toContain(expired.apiKey.id);
    expect(await store.listUserKeys('nobody', at)).toEqual([]);
    await store.close();
  });

  it('revokeApiKeyById is owner-scoped, idempotent, and revokes the browser-session sibling in one go', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createUser({ id: 'u2', email: 'b@b.c', name: 'B' });
    const lone = await store.issueApiKey({ userId: 'u1', kind: 'control' });
    const calls: Array<[string, boolean]> = [];
    const effects = (row: ApiKeyRow, sibling: boolean) => {
      calls.push([row.id, sibling]);
      return { audit: [{ actorUserId: 'u1', action: 'key_revoked', target: row.id, details: { sibling } }] };
    };
    // Foreign owner: nothing happens and the key still authenticates.
    expect(await store.revokeApiKeyById('u2', lone.apiKey.id, T0, effects)).toEqual([]);
    expect(calls).toEqual([]);
    expect(await store.authenticate(lone.secret, T0)).not.toBeNull();
    // Unknown id: nothing.
    expect(await store.revokeApiKeyById('u1', 'key_0000000000000000', T0, effects)).toEqual([]);
    // Own, unpaired: one row.
    const own = await store.revokeApiKeyById('u1', lone.apiKey.id, T0, effects);
    expect(own.map((r) => r.id)).toEqual([lone.apiKey.id]);
    expect(own[0]!.revokedAt).toBe(T0.toISOString());
    expect(calls).toEqual([[lone.apiKey.id, false]]);
    expect(await store.authenticate(lone.secret, T0)).toBeNull();
    // Second call: already revoked -> empty.
    expect(await store.revokeApiKeyById('u1', lone.apiKey.id, T0, effects)).toEqual([]);

    // Browser-paired: revoking either revokes both, effects once per row, `sibling` true for the other.
    const control = await store.issueApiKey({ userId: 'u1', kind: 'control' });
    const runtime = await store.issueApiKey({ userId: 'u1', kind: 'runtime' });
    await store.createBrowserSession(session('pair'));
    await store.consumeBrowserSession('pair', T0);
    await store.finishBrowserSession('pair', { kind: 'exchanged', controlKeyId: control.apiKey.id, runtimeKeyId: runtime.apiKey.id, effects: {} });
    calls.length = 0;
    const pair = await store.revokeApiKeyById('u1', runtime.apiKey.id, T0, effects);
    expect(pair.map((r) => r.id).sort()).toEqual([control.apiKey.id, runtime.apiKey.id].sort());
    expect(calls).toHaveLength(2);
    expect(calls.filter(([, sibling]) => sibling)).toEqual([[control.apiKey.id, true]]);
    expect(calls.filter(([, sibling]) => !sibling)).toEqual([[runtime.apiKey.id, false]]);
    expect(await store.authenticate(control.secret, T0)).toBeNull();
    expect(await store.authenticate(runtime.secret, T0)).toBeNull();
    expect((await store.listAudit()).filter((a) => a.action === 'key_revoked')).toHaveLength(3);
    expect(await store.revokeApiKeyById('u1', control.apiKey.id, T0, effects)).toEqual([]);
    await store.close();
  });
  // ---- user settings / secrets (F11a) ------------------------------------------------------

  const T1 = new Date('2026-09-08T00:00:00.000Z');
  const T2 = new Date('2026-09-08T00:10:00.000Z');
  const secretInput = (userId: string, name: string, plain: string, keyId = 'k_test') => ({
    userId, name, valueEnc: Buffer.from(`enc:${plain}`), keyId, tail: plain.slice(-4),
  });

  it('putUserSecret creates then updates (created_at preserved, tail/updated_at replaced); metadata never carries value_enc', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    const audits: Array<[string, boolean]> = [];
    const effects = (meta: { name: string; tail: string }, created: boolean) => {
      audits.push([meta.name, created]);
      return { audit: [{ actorUserId: 'u1', action: 'secret_set', target: meta.name, details: { name: meta.name, tail: meta.tail, created } }] };
    };
    const first = await store.putUserSecret(secretInput('u1', 'OPENAI_API_KEY', 'sk-first-abcd'), T1, effects);
    expect(first.created).toBe(true);
    expect(first.meta).toEqual({ userId: 'u1', name: 'OPENAI_API_KEY', tail: 'abcd', keyId: 'k_test', createdAt: T1.toISOString(), updatedAt: T1.toISOString() });
    expect('valueEnc' in first.meta).toBe(false);
    // Insert B then A: listing is byte-sorted by name.
    const a = await store.putUserSecret(secretInput('u1', 'ANTHROPIC_API_KEY', 'sk-ant-wxyz'), T1, effects);
    expect(a.created).toBe(true);
    const listed = await store.listUserSecrets('u1');
    expect(listed.map((m) => m.name)).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
    for (const item of listed) {
      expect(Object.keys(item).sort()).toEqual(['createdAt', 'keyId', 'name', 'tail', 'updatedAt', 'userId']);
    }
    const rows = await store.getUserSecrets('u1', ['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toBe('ANTHROPIC_API_KEY');
    expect(rows[0]!.valueEnc.equals(Buffer.from('enc:sk-ant-wxyz'))).toBe(true);
    expect(rows[0]!.keyId).toBe('k_test');
    // Mutating the returned buffer does not reach the store.
    rows[0]!.valueEnc[0] = 0;
    expect((await store.getUserSecrets('u1', ['ANTHROPIC_API_KEY']))[0]!.valueEnc.equals(Buffer.from('enc:sk-ant-wxyz'))).toBe(true);
    expect(await store.getUserSecrets('u1', [])).toEqual([]);

    const updated = await store.putUserSecret(secretInput('u1', 'OPENAI_API_KEY', 'sk-second-9876', 'k_new'), T2, effects);
    expect(updated.created).toBe(false);
    expect(updated.meta.createdAt).toBe(T1.toISOString());
    expect(updated.meta.updatedAt).toBe(T2.toISOString());
    expect(updated.meta.tail).toBe('9876');
    expect(updated.meta.keyId).toBe('k_new');
    const rereadRows = await store.getUserSecrets('u1', ['OPENAI_API_KEY']);
    expect(rereadRows[0]!.valueEnc.equals(Buffer.from('enc:sk-second-9876'))).toBe(true);
    expect(audits).toEqual([['OPENAI_API_KEY', true], ['ANTHROPIC_API_KEY', true], ['OPENAI_API_KEY', false]]);
    const audit = (await store.listAudit()).filter((row) => row.action === 'secret_set');
    expect(audit).toHaveLength(3);
    expect(audit.map((row) => row.details?.created)).toEqual([true, true, false]);
    expect(JSON.stringify(audit)).not.toContain('sk-');
    await store.close();
  });

  it('deleteUserSecret returns the meta once, then null; rows are user-scoped', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createUser({ id: 'u2', email: 'b@b.c', name: 'B' });
    await store.putUserSecret(secretInput('u1', 'CODEX_API_KEY', 'codex-secret-1111'), T1, () => ({}));
    let calls = 0;
    const effects = (meta: { name: string; tail: string }) => {
      calls += 1;
      return { audit: [{ actorUserId: 'u1', action: 'secret_delete', target: meta.name, details: { name: meta.name, tail: meta.tail } }] };
    };
    // User B sees and deletes nothing of A's.
    expect(await store.listUserSecrets('u2')).toEqual([]);
    expect(await store.getUserSecrets('u2', ['CODEX_API_KEY'])).toEqual([]);
    expect(await store.deleteUserSecret('u2', 'CODEX_API_KEY', effects)).toBeNull();
    expect(calls).toBe(0);
    expect(await store.listUserSecrets('u1')).toHaveLength(1);

    const deleted = await store.deleteUserSecret('u1', 'CODEX_API_KEY', effects);
    expect(deleted).toMatchObject({ userId: 'u1', name: 'CODEX_API_KEY', tail: '1111', createdAt: T1.toISOString() });
    expect(calls).toBe(1);
    expect(await store.deleteUserSecret('u1', 'CODEX_API_KEY', effects)).toBeNull();
    expect(calls).toBe(1);
    expect(await store.listUserSecrets('u1')).toEqual([]);
    expect((await store.listAudit()).filter((row) => row.action === 'secret_delete')).toHaveLength(1);
    await store.close();
  });

  it('putUserSettings is a CAS on revision (0 = insert); audit commits only with a successful write', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    const effects = (row: { revision: number }) => ({ audit: [{ actorUserId: 'u1', action: 'settings_put', details: { revision: row.revision } }] });
    expect(await store.getUserSettings('u1')).toBeNull();
    const v1 = '{"schemaVersion":1,"a":1}';
    const first = await store.putUserSettings('u1', v1, 0, T1, effects);
    expect(first).toEqual({ kind: 'ok', revision: 1, updatedAt: T1.toISOString() });
    expect(await store.getUserSettings('u1')).toEqual({ userId: 'u1', settingsJson: v1, revision: 1, updatedAt: T1.toISOString() });

    const stale = await store.putUserSettings('u1', '{"schemaVersion":1,"a":2}', 0, T2, effects);
    expect(stale).toEqual({ kind: 'conflict', revision: 1 });
    expect((await store.getUserSettings('u1'))!.settingsJson).toBe(v1);

    const v2 = '{"schemaVersion":1,"a":3}';
    const second = await store.putUserSettings('u1', v2, 1, T2, effects);
    expect(second).toEqual({ kind: 'ok', revision: 2, updatedAt: T2.toISOString() });
    expect(await store.getUserSettings('u1')).toEqual({ userId: 'u1', settingsJson: v2, revision: 2, updatedAt: T2.toISOString() });
    expect(await store.putUserSettings('u1', '{}', 1, T2, effects)).toEqual({ kind: 'conflict', revision: 2 });
    expect(await store.putUserSettings('u1', '{}', 5, T2, effects)).toEqual({ kind: 'conflict', revision: 2 });
    const audit = (await store.listAudit()).filter((row) => row.action === 'settings_put');
    expect(audit.map((row) => row.details?.revision)).toEqual([1, 2]);
    // Other users are untouched.
    expect(await store.getUserSettings('u2')).toBeNull();
    await store.close();
  });

  // ---- secret rewrap (F13d) ------------------------------------------------------------------

  async function seedRewrapRows(store: HubStore): Promise<void> {
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createUser({ id: 'u2', email: 'b@b.c', name: 'B' });
    await store.putUserSecret(secretInput('u1', 'OPENAI_API_KEY', 'sk-one-1111', 'k_a'), T1, () => ({}));
    await store.putUserSecret(secretInput('u1', 'ANTHROPIC_API_KEY', 'sk-two-2222', 'k_a'), T1, () => ({}));
    await store.putUserSecret(secretInput('u2', 'OPENAI_API_KEY', 'sk-thr-3333', 'k_a'), T1, () => ({}));
    await store.putUserSecret(secretInput('u2', 'CODEX_API_KEY', 'sk-fou-4444', 'k_b'), T1, () => ({}));
    await store.putUserSecret(secretInput('u2', 'GEMINI_API_KEY', 'sk-fiv-5555', 'k_c'), T1, () => ({}));
  }

  it('S1 countUserSecretsByKeyId groups by key id, ordered by key id', async () => {
    const store = make();
    expect(await store.countUserSecretsByKeyId()).toEqual([]);
    await seedRewrapRows(store);
    expect(await store.countUserSecretsByKeyId()).toEqual([
      { keyId: 'k_a', count: 3 },
      { keyId: 'k_b', count: 1 },
      { keyId: 'k_c', count: 1 },
    ]);
    await store.close();
  });

  it('S2 listUserSecretsByKeyId is a (user_id, name) keyset: disjoint pages across a PK boundary where two users share a name, empty final page', async () => {
    const store = make();
    await seedRewrapRows(store);
    const page1 = await store.listUserSecretsByKeyId('k_a', null, 2);
    expect(page1.map((r) => [r.userId, r.name])).toEqual([['u1', 'ANTHROPIC_API_KEY'], ['u1', 'OPENAI_API_KEY']]);
    expect(Buffer.isBuffer(page1[0]!.valueEnc)).toBe(true);
    const last = page1[page1.length - 1]!;
    const page2 = await store.listUserSecretsByKeyId('k_a', { userId: last.userId, name: last.name }, 2);
    expect(page2.map((r) => [r.userId, r.name])).toEqual([['u2', 'OPENAI_API_KEY']]);
    const page3 = await store.listUserSecretsByKeyId('k_a', { userId: 'u2', name: 'OPENAI_API_KEY' }, 2);
    expect(page3).toEqual([]);
    // Cursor strictly after a name that sorts before another user's rows: the next user's rows still appear.
    expect((await store.listUserSecretsByKeyId('k_a', { userId: 'u1', name: 'ZZZ' }, 10)).map((r) => r.userId)).toEqual(['u2']);
    expect(await store.listUserSecretsByKeyId('k_unknown', null, 10)).toEqual([]);
    await store.close();
  });

  it('S3 replaceUserSecretEnvelope is a CAS on (key_id, value_enc): replaced | changed | missing; never touches updated_at or tail', async () => {
    const store = make();
    await seedRewrapRows(store);
    const before = (await store.getUserSecrets('u1', ['OPENAI_API_KEY']))[0]!;
    const next = Buffer.from('enc2:sk-one-1111');
    const replaced = await store.replaceUserSecretEnvelope({
      userId: 'u1', name: 'OPENAI_API_KEY', expectedKeyId: 'k_a', expectedValueEnc: before.valueEnc, valueEnc: next, keyId: 'k_b',
    });
    expect(replaced).toBe('replaced');
    const after = (await store.getUserSecrets('u1', ['OPENAI_API_KEY']))[0]!;
    expect(after.keyId).toBe('k_b');
    expect(after.valueEnc.equals(next)).toBe(true);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.tail).toBe(before.tail);
    // Stale expectations (the row moved on): changed, and the live row is kept.
    const changed = await store.replaceUserSecretEnvelope({
      userId: 'u1', name: 'OPENAI_API_KEY', expectedKeyId: 'k_a', expectedValueEnc: before.valueEnc, valueEnc: Buffer.from('stale'), keyId: 'k_b',
    });
    expect(changed).toBe('changed');
    expect((await store.getUserSecrets('u1', ['OPENAI_API_KEY']))[0]!.valueEnc.equals(next)).toBe(true);
    // Same key id, different bytes (a concurrent PUT under the same previous key): changed.
    const rowB = (await store.getUserSecrets('u2', ['CODEX_API_KEY']))[0]!;
    expect(await store.replaceUserSecretEnvelope({
      userId: 'u2', name: 'CODEX_API_KEY', expectedKeyId: 'k_b', expectedValueEnc: Buffer.from('other'), valueEnc: Buffer.from('n'), keyId: 'k_d',
    })).toBe('changed');
    expect((await store.getUserSecrets('u2', ['CODEX_API_KEY']))[0]!.valueEnc.equals(rowB.valueEnc)).toBe(true);
    expect(await store.replaceUserSecretEnvelope({
      userId: 'u1', name: 'NOPE_API_KEY', expectedKeyId: 'k_a', expectedValueEnc: Buffer.from('x'), valueEnc: Buffer.from('n'), keyId: 'k_b',
    })).toBe('missing');
    // No audit rows are written by the store primitive itself.
    expect(await store.listAudit()).toEqual([]);
    await store.close();
  });

  it('S5 countOAuthGrantsByKeyId groups grants by key id (read-only inventory)', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createUser({ id: 'u2', email: 'b@b.c', name: 'B' });
    expect(await store.countOAuthGrantsByKeyId()).toEqual([]);
    const grant = { accessTokenEnc: Buffer.from([1]), refreshTokenEnc: null, accessExpiresAt: null, updatedAt: T1.toISOString(), scope: null };
    await store.putOAuthGrant({ ...grant, userId: 'u1', keyId: 'k_b' });
    await store.putOAuthGrant({ ...grant, userId: 'u2', keyId: 'k_a' });
    expect(await store.countOAuthGrantsByKeyId()).toEqual([{ keyId: 'k_a', count: 1 }, { keyId: 'k_b', count: 1 }]);
    await store.close();
  });

});

describe('SqliteHubStore migrations', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('0004 drops OpenCode login files, OpenCode login credentials and opencode bindings, keeps Codex/Claude rows and accepts cursor-agent', async () => {
    const { copyFileSync } = await import('node:fs');
    const full = resolveMigrationsDir();
    const early = mkdtempSync(path.join(tmpdir(), 'hub-mig-early-'));
    dirs.push(early);
    for (const file of ['0001_init.sql', '0002_credential_scopes.sql', '0003_credential_owner_standing.sql']) copyFileSync(path.join(full, file), path.join(early, file));
    const db = new Database(':memory:');
    expect(applyMigrations(db, early)).toEqual([1, 2, 3]);
    const now = new Date().toISOString();
    db.prepare('INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('u1', 'u1@x', 'U1', now, now);
    const putFile = db.prepare("INSERT INTO user_credential_files (user_id, agent, file_key, method, value_enc, key_id, bytes, fingerprint, updated_by, created_at, updated_at) VALUES ('u1', ?, ?, ?, x'00', 'k', 1, ?, 'control', ?, ?)");
    putFile.run('codex', 'auth.json', 'oauth_file', 'a'.repeat(64), now, now);
    putFile.run('opencode', 'auth.json', 'oauth_file', 'b'.repeat(64), now, now);
    putFile.run('opencode', 'opencode.json', 'config', 'c'.repeat(64), now, now);
    const bind = db.prepare("INSERT INTO credential_bindings (id, scope_kind, scope_ref, runner, credential_id, position, created_by, created_at) VALUES (?, 'system', '', ?, 'cred', 0, 'u1', ?)");
    bind.run('b-codex', 'codex', now);
    bind.run('b-oc', 'opencode', now);
    const putCredential = db.prepare("INSERT INTO credentials (id, owner_user_id, name, kind, agents_json, value_enc, key_id, tail, fingerprint, created_at, updated_at) VALUES (?, 'u1', ?, ?, ?, x'00', 'k', 'tail', 'f', ?, ?)");
    putCredential.run('cred-oc-login', 'oc login', 'native-login-json', '["opencode"]', now, now);
    putCredential.run('cred-codex-login', 'codex login', 'native-login-json', '["codex"]', now, now);
    putCredential.run('cred-key', 'shared key', 'native-api-key', '["opencode","codex"]', now, now);
    // A binding to the OpenCode login under a runner that is still shipped goes too.
    db.prepare("INSERT INTO credential_bindings (id, scope_kind, scope_ref, runner, credential_id, position, created_by, created_at) VALUES ('b-oc-login', 'system', '', 'claude', 'cred-oc-login', 1, 'u1', ?)").run(now);
    expect(applyMigrations(db, full)).toEqual([4, 5, 6, 7, 8]);
    expect(db.prepare('SELECT id FROM credentials ORDER BY id').all()).toEqual([{ id: 'cred-codex-login' }, { id: 'cred-key' }]);
    expect(db.prepare('SELECT agent, file_key FROM user_credential_files ORDER BY agent').all()).toEqual([{ agent: 'codex', file_key: 'auth.json' }]);
    expect(db.prepare('SELECT id FROM credential_bindings').all()).toEqual([{ id: 'b-codex' }]);
    putFile.run('cursor-agent', 'auth.json', 'oauth_file', 'd'.repeat(64), now, now);
    expect(() => putFile.run('opencode', 'auth.json', 'oauth_file', 'e'.repeat(64), now, now)).toThrow(/CHECK constraint/);
    db.close();
  });

  it('initializes a fresh epoch-2 database from the current schema plus additive migrations', () => {
    const dir = resolveMigrationsDir();
    expect(dir.endsWith(`${path.sep}migrations`)).toBe(true);
    const db = new Database(':memory:');
    // 0002 = P1 credential scopes (credentials, credential_bindings); 0003 = credential owner standing.
    expect(applyMigrations(db, dir)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining([HUB_SCHEMA_EPOCH_TABLE, 'schema_migrations', 'users', 'api_keys', 'workspaces', 'workspace_members', 'sync_digests', 'device_auths', 'oauth_grants', 'events_outbox', 'audit_log', 'browser_sessions', 'user_secrets', 'user_settings', 'workspace_settings', 'user_credential_files', 'messages', 'credentials', 'credential_bindings', 'credential_owner_standing', 'feishu_links', 'feishu_link_states']));
    const outboxColumns = (db.prepare('PRAGMA table_info(events_outbox)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(outboxColumns).toContain('user_id');
    const deviceColumns = (db.prepare('PRAGMA table_info(device_auths)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(deviceColumns).toEqual(expect.arrayContaining(['device_code_hash', 'gitlab_device_code_enc', 'key_id']));
    expect(deviceColumns).not.toContain('device_code');
    const memberColumns = (db.prepare('PRAGMA table_info(workspace_members)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(memberColumns).toContain('gitlab_access_level');
    expect(memberColumns).not.toContain('member_status');
    expect(memberColumns).not.toContain('removed_at');
    const receiptColumns = (db.prepare('PRAGMA table_info(pull_receipts)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(receiptColumns).toEqual(expect.arrayContaining(['nonce', 'resource_id', 'owner_member_id', 'version_id', 'manifest_digest', 'authorized_at', 'consumed_at']));
    expect((db.prepare('PRAGMA table_info(resources)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('updated_at');
    const browserColumns = (db.prepare('PRAGMA table_info(browser_sessions)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(browserColumns).toEqual(expect.arrayContaining(['code_hash', 'code_challenge', 'control_key_id', 'runtime_key_id', 'consumed_at', 'consumed_result']));
    // No plaintext code or key material column exists on the row.
    expect(browserColumns).not.toContain('code');
    expect(browserColumns).not.toContain('control_key');
    const secretColumns = (db.prepare('PRAGMA table_info(user_secrets)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(secretColumns).toEqual(expect.arrayContaining(['user_id', 'name', 'value_enc', 'key_id', 'tail', 'created_at', 'updated_at']));
    // No plaintext value column.
    expect(secretColumns).not.toContain('value');
    const settingsColumns = (db.prepare('PRAGMA table_info(user_settings)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(settingsColumns).toEqual(expect.arrayContaining(['user_id', 'settings_json', 'revision', 'updated_at']));
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(indexes).toContain('user_secrets_key_id');
    expect(indexes).toContain('audit_log_action');
    // Second pass is a no-op.
    expect(applyMigrations(db, dir)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({ n: 7 });
    expect(db.prepare(`SELECT singleton, epoch FROM ${HUB_SCHEMA_EPOCH_TABLE}`).get()).toEqual({ singleton: 1, epoch: HUB_SCHEMA_EPOCH });
    db.close();
  });

  it('fails closed on an unmarked historical Hub database without changing its schema', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'od-hub-old-'));
    dirs.push(dir);
    const file = path.join(dir, 'hub.sqlite');
    const old = new Database(file);
    old.exec('CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users (id) VALUES (\'old-user\')');
    old.close();

    expect(() => new SqliteHubStore(file)).toThrow(/hub_schema_epoch_missing.*empty v2 store/);

    const readback = new Database(file, { readonly: true });
    expect(readback.prepare("SELECT id FROM users").get()).toEqual({ id: 'old-user' });
    const objects = (readback.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
    expect(objects).toEqual(['users']);
    readback.close();
  });

  it('fails closed on a different schema epoch without running migrations', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'od-hub-wrong-epoch-'));
    dirs.push(dir);
    const file = path.join(dir, 'hub.sqlite');
    const wrong = new Database(file);
    wrong.exec(`CREATE TABLE ${HUB_SCHEMA_EPOCH_TABLE} (
      singleton INTEGER PRIMARY KEY,
      epoch INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )`);
    wrong.prepare(`INSERT INTO ${HUB_SCHEMA_EPOCH_TABLE} (singleton, epoch, created_at) VALUES (1, ?, ?)`)
      .run(HUB_SCHEMA_EPOCH - 1, '2026-01-01T00:00:00.000Z');
    wrong.close();

    expect(() => new SqliteHubStore(file)).toThrow(
      new RegExp(`hub_schema_epoch_mismatch: expected ${HUB_SCHEMA_EPOCH}, found ${HUB_SCHEMA_EPOCH - 1}`),
    );

    const readback = new Database(file, { readonly: true });
    expect(readback.prepare("SELECT name FROM sqlite_schema WHERE name = 'schema_migrations'").get()).toBeUndefined();
    readback.close();
  });

  it('persists across reopen so --seed-dev survives a restart', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'od-hub-sqlite-'));
    dirs.push(dir);
    const file = path.join(dir, 'hub.sqlite');

    const first = new SqliteHubStore(file);
    await seedDevIdentity(first, { controlKey: 'odc_persisted_key' });
    await first.close();

    const second = new SqliteHubStore(file);
    const seeded = await seedDevIdentity(second, { controlKey: 'odc_persisted_key' });
    expect(seeded.issuedNewKey).toBe(false);
    expect((await second.authenticate('odc_persisted_key'))?.user.id).toBe('u1');
    expect((await second.listDirectory('u1')).map((i) => i.workspaceId)).toEqual(['u1', 'g1']);
    await second.close();
  });

  it('deleting a user cascades user_secrets and user_settings (sqlite-only; no deleteUser exists on HubStore)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'od-hub-sqlite-'));
    dirs.push(dir);
    const file = path.join(dir, 'hub.sqlite');
    const store = new SqliteHubStore(file);
    await store.createUser({ id: 'u1', email: 'a@b.c', name: 'A' });
    await store.createUser({ id: 'u2', email: 'b@b.c', name: 'B' });
    const now = new Date('2026-09-08T00:00:00.000Z');
    await store.putUserSecret({ userId: 'u1', name: 'OPENAI_API_KEY', valueEnc: Buffer.from('x'), keyId: 'k', tail: '' }, now, () => ({}));
    await store.putUserSecret({ userId: 'u2', name: 'OPENAI_API_KEY', valueEnc: Buffer.from('y'), keyId: 'k', tail: '' }, now, () => ({}));
    await store.putUserSettings('u1', '{}', 0, now, () => ({}));
    await store.putUserSettings('u2', '{}', 0, now, () => ({}));
    await store.close();
    const db = new Database(file);
    db.pragma('foreign_keys = ON');
    // No api keys / grants reference u1, so the raw delete only has to cascade the two F11a tables.
    db.prepare("DELETE FROM users WHERE id = 'u1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_secrets').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_settings').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT user_id FROM user_secrets').get()).toEqual({ user_id: 'u2' });
    db.close();
  });
});
