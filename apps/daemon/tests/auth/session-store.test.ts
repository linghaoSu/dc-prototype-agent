import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDatabase, openDatabase } from '../../src/db.js';
import { createSessionCipher } from '../../src/auth/session-cipher.js';
import {
  SESSION_ABSOLUTE_MAX_MS_DEFAULT,
  SESSION_TTL_MS,
  createSessionStore,
  resolveSessionAbsoluteMaxMs,
  sessionIdForCookie,
  type SessionStore,
} from '../../src/auth/session-store.js';

const KEY = Buffer.alloc(32, 3);
const DAY = 86_400_000;

let tmp: string;
let db: ReturnType<typeof openDatabase>;
let nowMs: number;
let store: SessionStore;

const user = { id: 'u_1', email: 'a@example.test', name: 'A', image: null, plan: 'team' };
const create = (hubUserId = 'u_1') =>
  store.create({ hubUserId, controlKey: 'odc_control_key_value_1234567890', runtimeKey: 'odr_runtime_key_value_1234567890', user });

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'od-session-store-'));
  db = openDatabase(tmp, { dataDir: tmp });
  nowMs = 1_700_000_000_000;
  store = createSessionStore(db, createSessionCipher(KEY), { now: () => nowMs });
});

afterEach(() => {
  closeDatabase();
  rmSync(tmp, { force: true, recursive: true });
});

describe('session-store', () => {
  it('creates the daemon_sessions table through migrate()', () => {
    const cols = (db.prepare(`PRAGMA table_info(daemon_sessions)`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual([
      'id', 'hub_user_id', 'control_key_enc', 'runtime_key_enc', 'key_id', 'user_json',
      'created_at', 'last_seen_at', 'expires_at', 'revoked_at', 'revoke_reason',
    ]);
  });

  it('stores sha256(cookie) as the id and never the cookie or plaintext keys', () => {
    const { cookieValue, id } = create();
    expect(id).toBe(sessionIdForCookie(cookieValue));
    const rows = db.prepare(`SELECT * FROM daemon_sessions`).all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    const dump = rows.map((row) =>
      Object.values(row).map((v) => (Buffer.isBuffer(v) ? v.toString('latin1') + v.toString('base64') : String(v))).join('|'),
    ).join('\n');
    expect(dump).not.toContain(cookieValue);
    expect(dump).not.toContain('odc_');
    expect(dump).not.toContain('odr_');
    expect(dump).toContain('a@example.test'); // user_json is allowed (not a key)
  });

  it('decrypts keys back out of the row', () => {
    const { id } = create();
    const row = store.lookup(id, nowMs)!;
    expect(store.decryptKeys(row)).toEqual({
      controlKey: 'odc_control_key_value_1234567890',
      runtimeKey: 'odr_runtime_key_value_1234567890',
    });
  });

  it('touches at most every 5 minutes and slides expires_at', () => {
    const { id } = create();
    expect(store.touch(id, nowMs + 60_000)).toBe(false);
    expect(store.touch(id, nowMs + 4 * 60_000)).toBe(false);
    expect(store.touch(id, nowMs + 5 * 60_000)).toBe(true);
    const row = store.lookup(id, nowMs + 5 * 60_000)!;
    expect(row.last_seen_at).toBe(nowMs + 5 * 60_000);
    expect(row.expires_at).toBe(nowMs + 5 * 60_000 + SESSION_TTL_MS);
    expect(store.touch(id, nowMs + 5 * 60_000 + 1_000, { force: true })).toBe(true);
  });

  it('never extends expires_at past created_at + absolute max', () => {
    const { id } = create();
    const late = nowMs + SESSION_ABSOLUTE_MAX_MS_DEFAULT - DAY;
    expect(store.touch(id, late)).toBe(true);
    const row = store.lookup(id, late)!;
    expect(row.expires_at).toBe(nowMs + SESSION_ABSOLUTE_MAX_MS_DEFAULT);
    expect(row.expires_at).toBeLessThanOrEqual(row.created_at + 90 * DAY);
  });

  it('lazily marks an expired, unrevoked row with revoke_reason=expired', () => {
    const { id } = create();
    const row = store.lookup(id, nowMs + SESSION_TTL_MS + 1)!;
    expect(row.revoke_reason).toBe('expired');
    expect(row.revoked_at).toBeNull();
    const persisted = db.prepare(`SELECT revoke_reason FROM daemon_sessions WHERE id = ?`).get(id) as { revoke_reason: string };
    expect(persisted.revoke_reason).toBe('expired');
  });

  it('honours the absolute cap even when sliding keeps expires_at fresh', () => {
    const { id } = create();
    const row = store.lookup(id, nowMs + SESSION_ABSOLUTE_MAX_MS_DEFAULT)!;
    expect(row.revoke_reason).toBe('expired');
  });

  it('revoke / revokeAllForUser / liveSessionsForUser', () => {
    const a = create('u_1');
    const b = create('u_1');
    const c = create('u_2');
    expect(store.liveSessionsForUser('u_1', nowMs).map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
    expect(store.liveSessionsForUser('u_1', nowMs)[0]!.runtimeKey).toBe('odr_runtime_key_value_1234567890');
    store.revoke(a.id, 'logout', nowMs);
    expect(store.lookup(a.id, nowMs)!.revoked_at).toBe(nowMs);
    expect(store.lookup(a.id, nowMs)!.revoke_reason).toBe('logout');
    // Revoking twice keeps the first reason.
    store.revoke(a.id, 'admin', nowMs + 1);
    expect(store.lookup(a.id, nowMs)!.revoke_reason).toBe('logout');
    expect(store.revokeAllForUser('u_1', 'hub_401', nowMs)).toBe(1);
    expect(store.liveSessionsForUser('u_1', nowMs)).toEqual([]);
    expect(store.liveSessionsForUser('u_2', nowMs).map((s) => s.id)).toEqual([c.id]);
  });

  // F13b D3 — the routine owner resolver picks "most recent valid session".
  it('liveSessionsForUser is ordered by last_seen_at DESC and carries lastSeenAt + user', () => {
    const older = create('u_1');
    nowMs += 10 * 60_000;
    const newer = create('u_1');
    nowMs += 10 * 60_000;
    // Touch the OLDER one so it becomes the most recently seen.
    expect(store.touch(older.id, nowMs, { force: true })).toBe(true);
    const live = store.liveSessionsForUser('u_1', nowMs);
    expect(live.map((s) => s.id)).toEqual([older.id, newer.id]);
    expect(live[0]!.lastSeenAt).toBe(nowMs);
    expect(live[1]!.lastSeenAt).toBe(nowMs - 10 * 60_000);
    expect(live[0]!.user).toEqual(user);
    expect(live[0]!.runtimeKey).toBe('odr_runtime_key_value_1234567890');
  });

  it('hasLiveSessionForUser answers without decrypting and without touching rows', () => {
    const a = create('u_1');
    const before = db.prepare(`SELECT last_seen_at, expires_at FROM daemon_sessions WHERE id = ?`).get(a.id);
    expect(store.hasLiveSessionForUser('u_1', nowMs)).toBe(true);
    expect(store.hasLiveSessionForUser('u_2', nowMs)).toBe(false);
    // Expired by the sliding TTL.
    expect(store.hasLiveSessionForUser('u_1', nowMs + SESSION_TTL_MS)).toBe(false);
    store.revoke(a.id, 'logout', nowMs);
    expect(store.hasLiveSessionForUser('u_1', nowMs)).toBe(false);
    const after = db.prepare(`SELECT last_seen_at, expires_at FROM daemon_sessions WHERE id = ?`).get(a.id);
    expect(after).toEqual(before);
  });

  it('purgeExpired deletes rows expired or revoked before the horizon', () => {
    const a = create();
    const b = create();
    const c = create();
    store.revoke(a.id, 'logout', nowMs);
    // b expires naturally; c stays live.
    expect(store.purgeExpired(nowMs + 1)).toBe(1); // a (revoked before nowMs+1)
    expect(store.purgeExpired(nowMs + SESSION_TTL_MS + 1)).toBe(2); // b and c both expired by then
    expect(store.lookup(b.id, nowMs)).toBeNull();
  });

  it('honours OD_SESSION_ABSOLUTE_MAX_DAYS', () => {
    expect(resolveSessionAbsoluteMaxMs({})).toBe(90 * DAY);
    expect(resolveSessionAbsoluteMaxMs({ OD_SESSION_ABSOLUTE_MAX_DAYS: '7' })).toBe(7 * DAY);
    expect(resolveSessionAbsoluteMaxMs({ OD_SESSION_ABSOLUTE_MAX_DAYS: 'nope' })).toBe(90 * DAY);
    expect(resolveSessionAbsoluteMaxMs({ OD_SESSION_ABSOLUTE_MAX_DAYS: '-1' })).toBe(90 * DAY);
  });
});
