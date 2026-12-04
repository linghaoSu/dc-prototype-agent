// F14c T-sql — project_gitlab_sync: upsert/read/merge, per-user byte sums,
// cascade on project delete, and the store boundary refusing a non-code
// last_error_code.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  closeDatabase,
  deleteProject,
  deleteProjectGitLabSync,
  getProjectGitLabSync,
  insertProject,
  listProjectGitLabSyncUsers,
  openDatabase,
  sumUserCloneBytes,
  upsertProjectGitLabSync,
} from '../../src/db.js';

describe('F14c project_gitlab_sync (T-sql)', () => {
  let dir: string | null = null;
  afterEach(async () => { closeDatabase(); if (dir) await rm(dir, { recursive: true, force: true }); dir = null; });

  it('upsert merges, reads back, sums bytes per user, cascades with the project', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-sql-'));
    const db = openDatabase(dir, { dataDir: dir });
    insertProject(db, { id: 'p1', name: 'p1', metadata: { gitlab: { provider: 'gitlab', projectId: 1, pathWithNamespace: 'a/p1', webUrl: 'x', defaultBranch: 'main' } }, createdAt: 1, updatedAt: 1 });
    insertProject(db, { id: 'p2', name: 'p2', createdAt: 1, updatedAt: 1 });
    expect(getProjectGitLabSync(db, 'p1', 'u1')).toBeNull();
    const row = upsertProjectGitLabSync(db, { projectId: 'p1', userId: 'u1', lastFetchAt: 100, cloneBytes: 2048, updatedAt: 100 });
    expect(row).toMatchObject({ projectId: 'p1', userId: 'u1', currentRef: null, lastFetchAt: 100, lastPushAt: null, pushFailures: 0, lastErrorCode: null, cloneBytes: 2048, updatedAt: 100 });
    // Partial update keeps stored values.
    upsertProjectGitLabSync(db, { projectId: 'p1', userId: 'u1', currentRef: 'refs/heads/od/42-alice/main', lastErrorCode: 'GITLAB_UNAVAILABLE', updatedAt: 200 });
    expect(getProjectGitLabSync(db, 'p1', 'u1')).toMatchObject({ currentRef: 'refs/heads/od/42-alice/main', lastFetchAt: 100, cloneBytes: 2048, lastErrorCode: 'GITLAB_UNAVAILABLE', updatedAt: 200 });
    upsertProjectGitLabSync(db, { projectId: 'p1', userId: 'u1', lastErrorCode: null, lastPushVersionId: 'a'.repeat(40), pushFailures: 2, updatedAt: 300 });
    expect(getProjectGitLabSync(db, 'p1', 'u1')).toMatchObject({ lastErrorCode: null, lastPushVersionId: 'a'.repeat(40), pushFailures: 2 });
    upsertProjectGitLabSync(db, { projectId: 'p2', userId: 'u1', cloneBytes: 1000, updatedAt: 1 });
    upsertProjectGitLabSync(db, { projectId: 'p1', userId: 'v1', cloneBytes: 5, updatedAt: 1 });
    expect(sumUserCloneBytes(db, 'u1')).toBe(3048);
    expect(sumUserCloneBytes(db, 'v1')).toBe(5);
    expect(sumUserCloneBytes(db, 'nobody')).toBe(0);
    expect(listProjectGitLabSyncUsers(db, 'p1').sort()).toEqual(['u1', 'v1']);
    // Explicit delete (one user / all users).
    expect(deleteProjectGitLabSync(db, 'p1', 'v1')).toBe(1);
    expect(listProjectGitLabSyncUsers(db, 'p1')).toEqual(['u1']);
    // Project delete cascades.
    deleteProject(db, 'p1');
    expect(getProjectGitLabSync(db, 'p1', 'u1')).toBeNull();
    expect(sumUserCloneBytes(db, 'u1')).toBe(1000);
  });

  it('refuses a non-code last_error_code and a non-hex push version', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-sql-'));
    const db = openDatabase(dir, { dataDir: dir });
    insertProject(db, { id: 'p1', name: 'p1', createdAt: 1, updatedAt: 1 });
    expect(() => upsertProjectGitLabSync(db, { projectId: 'p1', userId: 'u1', lastErrorCode: 'fatal: Authentication failed for https://oauth2:glpat-x@host', updatedAt: 1 })).toThrow(/API error code/u);
    expect(() => upsertProjectGitLabSync(db, { projectId: 'p1', userId: 'u1', lastErrorCode: 'gitlab_forbidden', updatedAt: 1 })).toThrow();
    expect(() => upsertProjectGitLabSync(db, { projectId: 'p1', userId: 'u1', lastPushVersionId: 'not-a-sha', updatedAt: 1 })).toThrow(/40-hex/u);
    expect(getProjectGitLabSync(db, 'p1', 'u1')).toBeNull();
    upsertProjectGitLabSync(db, { projectId: 'p1', userId: 'u1', lastErrorCode: 'GITLAB_FORBIDDEN', updatedAt: 1 });
    expect(getProjectGitLabSync(db, 'p1', 'u1')?.lastErrorCode).toBe('GITLAB_FORBIDDEN');
  });
});
