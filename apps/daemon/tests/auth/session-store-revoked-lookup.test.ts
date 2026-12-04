// F10d — session-store contract: a revoked row stays readable AND decryptable
// through `lookup` so the selector middleware's `invalidateSession` (revoke →
// principalResolver.invalidateSession) can derive the identity key and evict
// the per-principal authority partition. Kept out of the F10c oracle file.

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDatabase, openDatabase } from '../../src/db.js';
import { createSessionCipher } from '../../src/auth/session-cipher.js';
import { createSessionStore, type SessionStore } from '../../src/auth/session-store.js';
import { createPrincipalResolver } from '../../src/auth/resolve-principal.js';

const KEY = Buffer.alloc(32, 7);
const CONTROL_KEY = 'odc_control_key_value_1234567890';

let tmp: string;
let db: ReturnType<typeof openDatabase>;
let store: SessionStore;
const nowMs = 1_700_000_000_000;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'od-session-revoked-lookup-'));
  db = openDatabase(tmp, { dataDir: tmp });
  store = createSessionStore(db, createSessionCipher(KEY), { now: () => nowMs });
});

afterEach(() => {
  closeDatabase();
  rmSync(tmp, { force: true, recursive: true });
});

describe('session-store lookup contract (F10d)', () => {
  it('returns a revoked row and still decrypts its keys', () => {
    const created = store.create({
      hubUserId: 'u_1',
      controlKey: CONTROL_KEY,
      runtimeKey: 'odr_runtime_key_value_1234567890',
      user: { id: 'u_1', email: 'a@example.test', name: 'A', image: null },
    });
    store.revoke(created.id, 'hub_401', nowMs);
    const row = store.lookup(created.id, nowMs);
    expect(row).not.toBeNull();
    expect(row!.revoke_reason).toBe('hub_401');
    expect(store.decryptKeys(row!).controlKey).toBe(CONTROL_KEY);
  });

  it('principalResolver.invalidateSession derives the identity key from the revoked row', () => {
    const created = store.create({
      hubUserId: 'u_1',
      controlKey: CONTROL_KEY,
      runtimeKey: 'odr_runtime_key_value_1234567890',
      user: { id: 'u_1', email: 'a@example.test', name: 'A', image: null },
    });
    const invalidated: string[] = [];
    const resolver = createPrincipalResolver({
      hub: { hubUrl: 'https://hub.example.test' } as never,
      sessions: () => store,
      apiToken: null,
      publicOrigin: 'https://od.example.test',
      now: () => nowMs,
      onIdentityInvalidated: (identityKey) => invalidated.push(identityKey),
    });
    // Same order as the selector middleware: revoke first, then invalidate.
    store.revoke(created.id, 'hub_401', nowMs);
    resolver.invalidateSession(created.id);
    expect(invalidated).toEqual([createHash('sha256').update(CONTROL_KEY, 'utf8').digest('hex')]);
  });
});
