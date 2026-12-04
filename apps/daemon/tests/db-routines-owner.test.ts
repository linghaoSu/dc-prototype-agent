// F13b D4 — routines owner columns: migration idempotency, legacy rows,
// narrow writers, and patch preservation.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  clearRoutineLastSkip,
  closeDatabase,
  getRoutine,
  getRoutineRun,
  insertRoutine,
  insertRoutineRun,
  insertScheduledRoutineRun,
  openDatabase,
  recordRoutineSkip,
  setRoutineOwner,
  updateRoutine,
  updateRoutineRun,
} from '../src/db.js';

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'od-db-routines-owner-'));
});

afterEach(() => {
  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

function seedRoutine(db: ReturnType<typeof openDatabase>, id = 'routine-1') {
  const now = 1_700_000_000_000;
  insertRoutine(db, {
    id,
    name: 'Daily brief',
    prompt: 'Summarize',
    scheduleKind: 'daily',
    scheduleValue: '09:00',
    scheduleJson: JSON.stringify({ kind: 'daily', time: '09:00', timezone: 'UTC' }),
    projectMode: 'create_each_run',
    projectId: null,
    skillId: null,
    agentId: null,
    contextJson: '{}',
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });
}

function columnNames(db: ReturnType<typeof openDatabase>, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

describe('db routines owner columns (F13b D4)', () => {
  it('migrate() twice on a pre-F13b database is idempotent and legacy rows read owner:null lastSkip:null', () => {
    // Build a pre-F13b schema by hand (routines without owner columns).
    const file = path.join(tmp, 'app.sqlite');
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE routines (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL,
        schedule_kind TEXT NOT NULL, schedule_value TEXT NOT NULL, schedule_json TEXT,
        project_mode TEXT NOT NULL, project_id TEXT, skill_id TEXT, agent_id TEXT, context_json TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE routine_runs (
        id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL,
        project_id TEXT NOT NULL, conversation_id TEXT NOT NULL, agent_run_id TEXT NOT NULL,
        started_at INTEGER NOT NULL, completed_at INTEGER, summary TEXT, error TEXT
      );
      INSERT INTO routines VALUES ('legacy-1','Legacy','p','daily','09:00',NULL,'create_each_run',NULL,NULL,NULL,NULL,1,1,1);
    `);
    raw.close();

    const db = openDatabase(tmp, { dataDir: tmp });
    expect(columnNames(db, 'routines')).toEqual(expect.arrayContaining([
      'owner_hub_user_id', 'owner_user_json', 'owner_claimed_at', 'last_skip_at', 'last_skip_slot_at', 'last_skip_reason',
    ]));
    expect(columnNames(db, 'routine_runs')).toContain('actor_user_id');
    const indexes = (db.prepare(`PRAGMA index_list(routines)`).all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toContain('idx_routines_owner');
    closeDatabase();

    // Second open == second migrate(); must not throw on duplicate columns.
    const again = openDatabase(tmp, { dataDir: tmp });
    const legacy = getRoutine(again, 'legacy-1');
    expect(legacy).toMatchObject({
      id: 'legacy-1',
      ownerHubUserId: null,
      ownerUserJson: null,
      ownerClaimedAt: null,
      lastSkipAt: null,
      lastSkipSlotAt: null,
      lastSkipReason: null,
    });
  });

  it('setRoutineOwner / recordRoutineSkip / clearRoutineLastSkip round-trip', () => {
    const db = openDatabase(tmp, { dataDir: tmp });
    seedRoutine(db);
    setRoutineOwner(db, 'routine-1', {
      hubUserId: 'u_a',
      userJson: JSON.stringify({ id: 'u_a', email: 'a@example.test' }),
      claimedAt: 1_700_000_001_000,
    });
    expect(getRoutine(db, 'routine-1')).toMatchObject({
      ownerHubUserId: 'u_a',
      ownerUserJson: JSON.stringify({ id: 'u_a', email: 'a@example.test' }),
      ownerClaimedAt: 1_700_000_001_000,
    });

    recordRoutineSkip(db, 'routine-1', { at: 1_700_000_002_000, slotAt: 1_700_000_001_500, reason: 'owner_signed_out' });
    expect(getRoutine(db, 'routine-1')).toMatchObject({
      lastSkipAt: 1_700_000_002_000,
      lastSkipSlotAt: 1_700_000_001_500,
      lastSkipReason: 'owner_signed_out',
      // Skips do not touch the owner.
      ownerHubUserId: 'u_a',
    });

    clearRoutineLastSkip(db, 'routine-1');
    expect(getRoutine(db, 'routine-1')).toMatchObject({
      lastSkipAt: null,
      lastSkipSlotAt: null,
      lastSkipReason: null,
      ownerHubUserId: 'u_a',
    });
  });

  it('a name-only updateRoutine preserves owner and skip columns; explicit owner fields are honoured', () => {
    const db = openDatabase(tmp, { dataDir: tmp });
    seedRoutine(db);
    setRoutineOwner(db, 'routine-1', { hubUserId: 'u_a', userJson: '{"id":"u_a","email":"a@example.test"}', claimedAt: 5 });
    recordRoutineSkip(db, 'routine-1', { at: 9, slotAt: 8, reason: 'no_owner' });

    updateRoutine(db, 'routine-1', { name: 'Renamed' });
    expect(getRoutine(db, 'routine-1')).toMatchObject({
      name: 'Renamed',
      ownerHubUserId: 'u_a',
      ownerUserJson: '{"id":"u_a","email":"a@example.test"}',
      ownerClaimedAt: 5,
      lastSkipAt: 9,
      lastSkipSlotAt: 8,
      lastSkipReason: 'no_owner',
    });

    updateRoutine(db, 'routine-1', { ownerHubUserId: 'u_b', ownerUserJson: null, ownerClaimedAt: 6 });
    expect(getRoutine(db, 'routine-1')).toMatchObject({ ownerHubUserId: 'u_b', ownerUserJson: null, ownerClaimedAt: 6 });

    // insertRoutine accepts owner fields too.
    const now = 1;
    insertRoutine(db, {
      id: 'routine-2', name: 'n', prompt: 'p', scheduleKind: 'daily', scheduleValue: '09:00',
      projectMode: 'create_each_run', enabled: true, createdAt: now, updatedAt: now,
      ownerHubUserId: 'u_c', ownerUserJson: '{"id":"u_c","email":"c@example.test"}', ownerClaimedAt: now,
    });
    expect(getRoutine(db, 'routine-2')).toMatchObject({ ownerHubUserId: 'u_c', ownerClaimedAt: now });
  });

  it('routine_runs.actor_user_id round-trips through insert, scheduled insert and update', () => {
    const db = openDatabase(tmp, { dataDir: tmp });
    seedRoutine(db);
    const base = {
      routineId: 'routine-1', trigger: 'manual', status: 'running',
      projectId: 'p', conversationId: 'c', agentRunId: 'a', startedAt: 1,
    };
    insertRoutineRun(db, { ...base, id: 'run-1', actorUserId: 'u_a' });
    expect(getRoutineRun(db, 'run-1')).toMatchObject({ actorUserId: 'u_a' });

    insertRoutineRun(db, { ...base, id: 'run-2' });
    expect(getRoutineRun(db, 'run-2')).toMatchObject({ actorUserId: null });

    insertScheduledRoutineRun(db, { ...base, id: 'run-3', trigger: 'scheduled', actorUserId: 'u_b' }, 1234);
    expect(getRoutineRun(db, 'run-3')).toMatchObject({ actorUserId: 'u_b' });

    // A status-only update keeps the actor.
    updateRoutineRun(db, 'run-1', { status: 'succeeded', completedAt: 2 });
    expect(getRoutineRun(db, 'run-1')).toMatchObject({ status: 'succeeded', actorUserId: 'u_a' });
  });
});
