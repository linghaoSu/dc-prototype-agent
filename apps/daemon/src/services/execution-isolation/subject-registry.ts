/**
 * Durable bookkeeping for execution-isolation subjects (F13c §4.5, §5).
 *
 * `daemon_isolation_subjects` records every Kubernetes subject the daemon
 * created so a restart can reconcile (stop idle, remove stale) without
 * re-deriving state from Pod names alone. Rows of retired kinds (Docker
 * `container`, the removed `uid` mode) stay on disk but read back as absent.
 * An existing `daemon_isolation_leases` table from the uid mode is left
 * untouched and no longer read.
 *
 * The table lives in the daemon SQLite (`db.ts` `CREATE TABLE IF NOT EXISTS`
 * pattern); the module receives the handle and never opens its own.
 */
import type { IsolationDb } from './index.js';

export interface SubjectRow {
  subjectId: string;
  kind: 'kubernetes';
  podUid?: string | null;
  hubUserId: string;
  projectId: string | null;
  imageDigest: string | null;
  mountsHash: string | null;
  createdAt: number;
  lastUsedAt: number;
  state: 'running' | 'stopped' | 'missing';
}

export interface SubjectRegistry {
  upsert(row: SubjectRow): void;
  get(subjectId: string): SubjectRow | null;
  list(): SubjectRow[];
  listForUser(hubUserId: string): SubjectRow[];
  touch(subjectId: string, lastUsedAt: number): void;
  setState(subjectId: string, state: SubjectRow['state']): void;
  remove(subjectId: string): void;
}

export function migrateIsolationTables(db: IsolationDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daemon_isolation_subjects (
      subject_id    TEXT PRIMARY KEY,
      kind          TEXT NOT NULL,
      hub_user_id   TEXT NOT NULL,
      project_id    TEXT,
      image_digest  TEXT,
      mounts_hash   TEXT,
      pod_uid       TEXT,
      created_at    INTEGER NOT NULL,
      last_used_at  INTEGER NOT NULL,
      state         TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_daemon_isolation_subjects_user ON daemon_isolation_subjects(hub_user_id);
  `);
  const columns = db.prepare('PRAGMA table_info(daemon_isolation_subjects)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'pod_uid')) db.exec('ALTER TABLE daemon_isolation_subjects ADD COLUMN pod_uid TEXT');
}

type RawSubjectRow = {
  subject_id: string;
  kind: string;
  hub_user_id: string;
  project_id: string | null;
  image_digest: string | null;
  mounts_hash: string | null;
  pod_uid?: string | null;
  created_at: number;
  last_used_at: number;
  state: string;
};

function fromRaw(raw: RawSubjectRow): SubjectRow | null {
  // Docker and uid rows remain audit data; a migrated daemon must never adopt them as Pods.
  if (raw.kind !== 'kubernetes') return null;
  return {
    subjectId: raw.subject_id,
    kind: raw.kind,
    podUid: raw.pod_uid ?? null,
    hubUserId: raw.hub_user_id,
    projectId: raw.project_id ?? null,
    imageDigest: raw.image_digest ?? null,
    mountsHash: raw.mounts_hash ?? null,
    createdAt: Number(raw.created_at),
    lastUsedAt: Number(raw.last_used_at),
    state: raw.state === 'running' || raw.state === 'stopped' ? raw.state : 'missing',
  };
}

export function createSubjectRegistry(db: IsolationDb): SubjectRegistry {
  migrateIsolationTables(db);
  const upsertStmt = db.prepare(`
    INSERT INTO daemon_isolation_subjects
      (subject_id, kind, hub_user_id, project_id, image_digest, mounts_hash, created_at, last_used_at, state, pod_uid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(subject_id) DO UPDATE SET
      kind = excluded.kind, hub_user_id = excluded.hub_user_id, project_id = excluded.project_id,
      image_digest = excluded.image_digest, mounts_hash = excluded.mounts_hash,
      pod_uid = excluded.pod_uid,
      last_used_at = excluded.last_used_at, state = excluded.state
  `);
  const getStmt = db.prepare(`SELECT * FROM daemon_isolation_subjects WHERE subject_id = ?`);
  const listStmt = db.prepare(`SELECT * FROM daemon_isolation_subjects ORDER BY created_at ASC`);
  const listUserStmt = db.prepare(`SELECT * FROM daemon_isolation_subjects WHERE hub_user_id = ? ORDER BY created_at ASC`);
  const touchStmt = db.prepare(`UPDATE daemon_isolation_subjects SET last_used_at = ? WHERE subject_id = ?`);
  const stateStmt = db.prepare(`UPDATE daemon_isolation_subjects SET state = ? WHERE subject_id = ?`);
  const removeStmt = db.prepare(`DELETE FROM daemon_isolation_subjects WHERE subject_id = ?`);
  return {
    upsert(row) {
      upsertStmt.run(
        row.subjectId, row.kind, row.hubUserId, row.projectId, row.imageDigest, row.mountsHash,
        row.createdAt, row.lastUsedAt, row.state, row.podUid ?? null,
      );
    },
    get(subjectId) {
      const raw = getStmt.get(subjectId) as RawSubjectRow | undefined;
      return raw ? fromRaw(raw) : null;
    },
    list() {
      return (listStmt.all() as RawSubjectRow[]).map(fromRaw).filter((row): row is SubjectRow => row !== null);
    },
    listForUser(hubUserId) {
      return (listUserStmt.all(hubUserId) as RawSubjectRow[]).map(fromRaw).filter((row): row is SubjectRow => row !== null);
    },
    touch(subjectId, lastUsedAt) {
      touchStmt.run(lastUsedAt, subjectId);
    },
    setState(subjectId, state) {
      stateStmt.run(state, subjectId);
    },
    remove(subjectId) {
      removeStmt.run(subjectId);
    },
  };
}
