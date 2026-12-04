import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { createSubjectRegistry } from '../../src/services/execution-isolation/subject-registry.js';

describe('subject registry migration', () => {
  it('keeps legacy Docker records inert and persists immutable Pod identity', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE daemon_isolation_subjects (
        subject_id TEXT PRIMARY KEY, kind TEXT NOT NULL, hub_user_id TEXT NOT NULL,
        project_id TEXT, image_digest TEXT, mounts_hash TEXT, created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL, state TEXT NOT NULL
      );
      INSERT INTO daemon_isolation_subjects VALUES ('old', 'container', 'u', 'p', 'digest', 'mounts', 1, 2, 'running');
      INSERT INTO daemon_isolation_subjects VALUES ('uid:1100', 'uid', 'u', NULL, NULL, NULL, 1, 2, 'running');`);
      const registryDb = { exec: (sql: string) => db.exec(sql), prepare: (sql: string) => db.prepare(sql) };
      const registry = createSubjectRegistry(registryDb);
      expect(registry.get('old')).toBeNull();
      expect(registry.get('uid:1100')).toBeNull();
      expect(registry.list()).toEqual([]);
      expect(registry.listForUser('u')).toEqual([]);
      expect(db.prepare('SELECT kind FROM daemon_isolation_subjects WHERE subject_id = ?').get('old')).toEqual({ kind: 'container' });
      const row = { subjectId: 'pod', kind: 'kubernetes' as const, podUid: 'immutable-uid', hubUserId: 'u', projectId: 'p', imageDigest: 'digest', mountsHash: 'mounts', createdAt: 3, lastUsedAt: 4, state: 'running' as const };
      registry.upsert(row);
      expect(registry.get('pod')).toEqual(row);
      const restarted = createSubjectRegistry(registryDb);
      expect(restarted.list()).toEqual([row]);
      restarted.upsert({ ...row, podUid: null });
      expect(restarted.get('pod')?.podUid).toBeNull();
    } finally {
      db.close();
    }
  });
});
