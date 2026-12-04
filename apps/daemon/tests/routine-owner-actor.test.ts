// F13b D2 — owner session resolution at trigger time, against a real
// SessionStore on tmp SQLite.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDatabase, openDatabase } from '../src/db.js';
import { createSessionCipher } from '../src/auth/session-cipher.js';
import {
  SESSION_ABSOLUTE_MAX_MS_DEFAULT,
  SESSION_TTL_MS,
  createSessionStore,
  type SessionStore,
} from '../src/auth/session-store.js';
import { createRoutineOwnerActorResolver } from '../src/services/routine-owner-actor.js';
import type { RoutineOwnerSnapshot } from '../src/routines.js';

const KEY = Buffer.alloc(32, 7);
const HUB = 'https://hub.example.test';

let tmp: string;
let db: ReturnType<typeof openDatabase>;
let nowMs: number;
let store: SessionStore;

const userA = { id: 'u_a', email: 'a@example.test', name: 'A' };
const ownerA: RoutineOwnerSnapshot = { hubUserId: 'u_a', user: userA, claimedAt: 1 };

function create(hubUserId: string, runtimeKey: string) {
  return store.create({ hubUserId, controlKey: `odc_${runtimeKey}`, runtimeKey, user: { ...userA, id: hubUserId } });
}

function resolver() {
  return createRoutineOwnerActorResolver({
    sessions: () => store,
    hubUrl: HUB,
    now: () => nowMs,
  });
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'od-routine-owner-actor-'));
  db = openDatabase(tmp, { dataDir: tmp });
  nowMs = 1_700_000_000_000;
  store = createSessionStore(db, createSessionCipher(KEY), { now: () => nowMs });
});

afterEach(() => {
  closeDatabase();
  rmSync(tmp, { force: true, recursive: true });
});

describe('createRoutineOwnerActorResolver (F13b D2)', () => {
  it('null owner → no_owner / absent', () => {
    expect(resolver()(null)).toEqual({ ok: false, reason: 'no_owner', state: 'absent' });
  });

  it('owner with no session → owner_signed_out / signed_out', () => {
    expect(resolver()(ownerA)).toEqual({ ok: false, reason: 'owner_signed_out', state: 'signed_out' });
  });

  it('picks the session with the greatest last_seen_at and seals a principal-origin actor', () => {
    const older = create('u_a', 'odr_older_key_000000000000');
    nowMs += 60_000;
    create('u_a', 'odr_newer_key_000000000000');
    nowMs += 60_000;
    store.touch(older.id, nowMs, { force: true });

    const r = resolver()(ownerA);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionId).toBe(older.id);
    expect(r.actor.runtimeKey).toBe('odr_older_key_000000000000');
    expect(r.actor.origin).toBe('principal');
    expect(r.actor.hubUserId).toBe('u_a');
    expect(r.actor.hubUrl).toBe(HUB);
    expect(r.actor).not.toHaveProperty('linkUrl');
    expect(r.actor.username).toBe('a@example.test');
    // F13b §4: the live session's user summary rides along so a successful run can refresh owner_user_json.
    expect(r.user).toEqual({ ...userA, id: 'u_a' });
    // The key never rides on JSON.
    expect(JSON.stringify(r.actor)).not.toContain('odr_');
    expect(Object.keys(r.actor)).not.toContain('runtimeKey');
  });

  it('a revoked most-recent session falls back to the older live one', () => {
    const older = create('u_a', 'odr_older_key_000000000000');
    nowMs += 60_000;
    const newer = create('u_a', 'odr_newer_key_000000000000');
    store.revoke(newer.id, 'logout', nowMs);
    const r = resolver()(ownerA);
    expect(r.ok && r.sessionId).toBe(older.id);
  });

  it('all sessions expired by the sliding TTL → owner_signed_out', () => {
    create('u_a', 'odr_key_0000000000000000000');
    nowMs += SESSION_TTL_MS + 1;
    expect(resolver()(ownerA)).toEqual({ ok: false, reason: 'owner_signed_out', state: 'signed_out' });
  });

  it('a session kept fresh by touches still dies at the 90 d absolute cap', () => {
    const s = create('u_a', 'odr_key_0000000000000000000');
    for (let i = 0; i < 12; i += 1) {
      nowMs += 7 * 86_400_000;
      store.touch(s.id, nowMs, { force: true });
    }
    // 84 days in: still live.
    expect(resolver()(ownerA).ok).toBe(true);
    nowMs = 1_700_000_000_000 + SESSION_ABSOLUTE_MAX_MS_DEFAULT;
    expect(resolver()(ownerA)).toEqual({ ok: false, reason: 'owner_signed_out', state: 'signed_out' });
  });

  it('an undecryptable row is not live', () => {
    create('u_a', 'odr_key_0000000000000000000');
    // Rotate the cipher: rows written under the old key no longer decrypt.
    const rotated = createSessionStore(db, createSessionCipher(Buffer.alloc(32, 9)), { now: () => nowMs });
    const r = createRoutineOwnerActorResolver({ sessions: () => rotated, hubUrl: HUB, now: () => nowMs })(ownerA);
    expect(r).toEqual({ ok: false, reason: 'owner_signed_out', state: 'signed_out' });
  });

  it('resolution never touches last_seen_at / expires_at (I5)', () => {
    const s = create('u_a', 'odr_key_0000000000000000000');
    nowMs += 20 * 60_000;
    const before = db.prepare(`SELECT last_seen_at, expires_at FROM daemon_sessions WHERE id = ?`).get(s.id);
    expect(resolver()(ownerA).ok).toBe(true);
    const after = db.prepare(`SELECT last_seen_at, expires_at FROM daemon_sessions WHERE id = ?`).get(s.id);
    expect(after).toEqual(before);
  });

  it('falls back to hubUserId as username when the snapshot has no email', () => {
    // Write a row whose user_json has no email.
    store.create({ hubUserId: 'u_b', controlKey: 'odc_b', runtimeKey: 'odr_b_00000000000000000000', user: { id: 'u_b', email: '' } });
    const r = resolver()({ hubUserId: 'u_b', user: null, claimedAt: null });
    expect(r.ok && r.actor.username).toBe('u_b');
  });
});
