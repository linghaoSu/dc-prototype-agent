/**
 * Daemon session store (F10c §3).
 *
 * Rows live in the ONE `app.sqlite` handle `server.ts` opens with
 * `openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR })`; this module never
 * reads `OD_DATA_DIR` and never calls `openDatabase` (invariant I12). The
 * migration is module-owned and invoked from `db.ts`'s `migrate()`.
 *
 * The cookie value is never stored: the row id is `sha256hex(cookieValue)`, so
 * a database read cannot be replayed as a browser session. Hub keys are stored
 * as AES-256-GCM envelopes bound to the row id (see `session-cipher.ts`).
 */
import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';

import type { HubUserSummary } from './principal.js';
import type { SessionCipher } from './session-cipher.js';

type SqliteDb = Database.Database;

export const SESSION_TTL_MS = 30 * 86_400_000;
export const SESSION_ABSOLUTE_MAX_MS_DEFAULT = 90 * 86_400_000;
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60_000;

export type SessionRevokeReason = 'logout' | 'hub_401' | 'hub_403' | 'expired' | 'admin' | 'undecryptable';

export interface SessionRow {
  id: string;
  hub_user_id: string;
  control_key_enc: Buffer;
  runtime_key_enc: Buffer;
  key_id: string;
  user_json: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  revoked_at: number | null;
  revoke_reason: string | null;
}

export interface SessionStore {
  create(input: {
    hubUserId: string;
    controlKey: string;
    runtimeKey: string;
    user: HubUserSummary;
  }): { cookieValue: string; id: string; expiresAt: number };
  /**
   * Raw row incl. encrypted blobs; null if missing. Does NOT filter
   * revoked/expired — and MUST keep returning the row, still decryptable,
   * after `revoke()`. F10d's selector middleware revokes the row (`hub_401`)
   * and THEN calls `principalResolver.invalidateSession`, which derives the
   * identity key from `decryptKeys(lookup(id))` to evict the per-principal
   * authority partition. A lookup that hid revoked rows would leak the
   * partition. Only `purgeExpired` physically deletes.
   */
  lookup(id: string, nowMs: number): SessionRow | null;
  /** Throws `SessionUndecryptable`; the caller revokes with reason 'undecryptable'. */
  decryptKeys(row: SessionRow): { controlKey: string; runtimeKey: string };
  /**
   * Writes only when `now - last_seen_at >= touchIntervalMs` (or `force`).
   * Returns whether it wrote. The resolver forces a write after a successful
   * hub liveness probe so the next probe is a full liveness interval away.
   */
  touch(id: string, nowMs: number, options?: { force?: boolean }): boolean;
  revoke(id: string, reason: SessionRevokeReason, nowMs?: number): void;
  revokeAllForUser(hubUserId: string, reason: SessionRevokeReason, nowMs?: number): number;
  /**
   * F13b — the routine owner resolver's single definition of VALID: not
   * revoked, inside the sliding TTL and the absolute cap, and decryptable
   * under the current cipher. Ordered by `last_seen_at` DESC ("most recent"
   * first). Never touches rows (a routine consumes validity, never extends it).
   */
  liveSessionsForUser(
    hubUserId: string,
    nowMs: number,
  ): Array<{ id: string; runtimeKey: string; lastSeenAt: number; user: HubUserSummary }>;
  /** User ids with an unexpired session candidate, for background intake. The caller still resolves a decryptable live session. */
  liveUserIds(nowMs: number): string[];
  /** Existence query for read-time `ownerState`; no decrypt, no side effects. */
  hasLiveSessionForUser(hubUserId: string, nowMs: number): boolean;
  /** DELETE rows expired or revoked before `olderThanMs`. */
  purgeExpired(olderThanMs: number): number;
}

export function migrateDaemonSessions(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daemon_sessions (
      id              TEXT PRIMARY KEY,
      hub_user_id     TEXT NOT NULL,
      control_key_enc BLOB NOT NULL,
      runtime_key_enc BLOB NOT NULL,
      key_id          TEXT NOT NULL,
      user_json       TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      last_seen_at    INTEGER NOT NULL,
      expires_at      INTEGER NOT NULL,
      revoked_at      INTEGER,
      revoke_reason   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_daemon_sessions_user ON daemon_sessions(hub_user_id, revoked_at);
    CREATE INDEX IF NOT EXISTS idx_daemon_sessions_expires ON daemon_sessions(expires_at);
  `);
}

export function sessionIdForCookie(cookieValue: string): string {
  return createHash('sha256').update(cookieValue, 'utf8').digest('hex');
}

export function resolveSessionAbsoluteMaxMs(env: NodeJS.ProcessEnv): number {
  const raw = env.OD_SESSION_ABSOLUTE_MAX_DAYS;
  if (raw === undefined || raw.trim() === '') return SESSION_ABSOLUTE_MAX_MS_DEFAULT;
  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0) return SESSION_ABSOLUTE_MAX_MS_DEFAULT;
  return Math.floor(days * 86_400_000);
}

export function createSessionStore(
  db: SqliteDb,
  cipher: SessionCipher,
  opts: { now?: () => number; ttlMs?: number; absoluteMaxMs?: number; touchIntervalMs?: number } = {},
): SessionStore {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? SESSION_TTL_MS;
  const absoluteMaxMs = opts.absoluteMaxMs ?? SESSION_ABSOLUTE_MAX_MS_DEFAULT;
  const touchIntervalMs = opts.touchIntervalMs ?? SESSION_TOUCH_INTERVAL_MS;

  const insertStmt = db.prepare(`
    INSERT INTO daemon_sessions
      (id, hub_user_id, control_key_enc, runtime_key_enc, key_id, user_json, created_at, last_seen_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const lookupStmt = db.prepare(`SELECT * FROM daemon_sessions WHERE id = ?`);
  const markExpiredStmt = db.prepare(
    `UPDATE daemon_sessions SET revoke_reason = 'expired' WHERE id = ? AND revoked_at IS NULL AND revoke_reason IS NULL`,
  );
  const touchStmt = db.prepare(
    `UPDATE daemon_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL`,
  );
  const revokeStmt = db.prepare(
    `UPDATE daemon_sessions SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL`,
  );
  const revokeUserStmt = db.prepare(
    `UPDATE daemon_sessions SET revoked_at = ?, revoke_reason = ? WHERE hub_user_id = ? AND revoked_at IS NULL`,
  );
  const liveForUserStmt = db.prepare(
    `SELECT * FROM daemon_sessions WHERE hub_user_id = ? AND revoked_at IS NULL AND expires_at > ? AND created_at + ? > ?
      ORDER BY last_seen_at DESC`,
  );
  const liveUsersStmt = db.prepare(
    `SELECT DISTINCT hub_user_id FROM daemon_sessions
      WHERE revoked_at IS NULL AND revoke_reason IS NULL AND expires_at > ? AND created_at + ? > ?
      ORDER BY hub_user_id`,
  );
  const hasLiveForUserStmt = db.prepare(
    `SELECT 1 FROM daemon_sessions WHERE hub_user_id = ? AND revoked_at IS NULL AND expires_at > ? AND created_at + ? > ? LIMIT 1`,
  );
  const purgeStmt = db.prepare(`DELETE FROM daemon_sessions WHERE expires_at < ? OR revoked_at < ?`);

  const expiryFor = (createdAt: number, at: number): number => Math.min(at + ttlMs, createdAt + absoluteMaxMs);

  const isExpired = (row: SessionRow, at: number): boolean =>
    row.expires_at <= at || row.created_at + absoluteMaxMs <= at;

  return {
    create(input) {
      const cookieValue = randomBytes(32).toString('base64url');
      const id = sessionIdForCookie(cookieValue);
      const createdAt = now();
      const expiresAt = expiryFor(createdAt, createdAt);
      insertStmt.run(
        id,
        input.hubUserId,
        cipher.encrypt(input.controlKey, id),
        cipher.encrypt(input.runtimeKey, id),
        cipher.keyId,
        JSON.stringify(input.user),
        createdAt,
        createdAt,
        expiresAt,
      );
      return { cookieValue, id, expiresAt };
    },
    lookup(id, nowMs) {
      const row = lookupStmt.get(id) as SessionRow | undefined;
      if (!row) return null;
      if (row.revoked_at === null && isExpired(row, nowMs)) {
        markExpiredStmt.run(id);
        row.revoke_reason = 'expired';
      }
      return row;
    },
    decryptKeys(row) {
      return {
        controlKey: cipher.decrypt(row.control_key_enc, row.key_id, row.id),
        runtimeKey: cipher.decrypt(row.runtime_key_enc, row.key_id, row.id),
      };
    },
    touch(id, nowMs, options = {}) {
      const row = lookupStmt.get(id) as SessionRow | undefined;
      if (!row || row.revoked_at !== null) return false;
      if (!options.force && nowMs - row.last_seen_at < touchIntervalMs) return false;
      touchStmt.run(nowMs, expiryFor(row.created_at, nowMs), id);
      return true;
    },
    revoke(id, reason, nowMs = now()) {
      revokeStmt.run(nowMs, reason, id);
    },
    revokeAllForUser(hubUserId, reason, nowMs = now()) {
      return Number(revokeUserStmt.run(nowMs, reason, hubUserId).changes);
    },
    liveSessionsForUser(hubUserId, nowMs) {
      const rows = liveForUserStmt.all(hubUserId, nowMs, absoluteMaxMs, nowMs) as SessionRow[];
      const out: Array<{ id: string; runtimeKey: string; lastSeenAt: number; user: HubUserSummary }> = [];
      for (const row of rows) {
        try {
          const runtimeKey = cipher.decrypt(row.runtime_key_enc, row.key_id, row.id);
          let user: HubUserSummary;
          try {
            user = JSON.parse(row.user_json) as HubUserSummary;
          } catch {
            user = { id: row.hub_user_id, email: '' };
          }
          out.push({ id: row.id, runtimeKey, lastSeenAt: Number(row.last_seen_at), user });
        } catch {
          // undecryptable rows are not live
        }
      }
      return out;
    },
    liveUserIds(nowMs) {
      const rows = liveUsersStmt.all(nowMs, absoluteMaxMs, nowMs) as Array<{ hub_user_id: string }>;
      return rows.map((row) => row.hub_user_id);
    },
    hasLiveSessionForUser(hubUserId, nowMs) {
      return hasLiveForUserStmt.get(hubUserId, nowMs, absoluteMaxMs, nowMs) !== undefined;
    },
    purgeExpired(olderThanMs) {
      return Number(purgeStmt.run(olderThanMs, olderThanMs).changes);
    },
  };
}
