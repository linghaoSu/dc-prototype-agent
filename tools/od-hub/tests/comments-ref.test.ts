// F14e T-comments-a — the fresh v2 schema includes comments.ref; `pushComment { ref }` is
// stored (grammar-checked, null otherwise); `pullComments?ref=` returns only
// the rows of that line, `?ref=` (empty) the NULL/default-line rows, and an omitted
// `ref` the whole stream (the daemon mirrors everything and filters on read).
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { commentToWire } from '../src/server/comments.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import { applyMigrations, resolveMigrationsDir, SqliteHubStore } from '../src/server/sqlite-store.js';
import type { HubStore, SideEffects } from '../src/server/store.js';

const T0 = new Date('2026-09-08T10:00:00.000Z');
const now = () => T0;
const noEffects = (): SideEffects => ({});

const implementations: Array<[string, () => HubStore]> = [
  ['MemoryHubStore', () => new MemoryHubStore({}, { now })],
  ['SqliteHubStore(:memory:)', () => new SqliteHubStore(':memory:', { now })],
];

describe('fresh v2 comments schema', () => {
  it('contains comments.ref + index and defaults an omitted ref to null', () => {
    const migrationsDir = resolveMigrationsDir();
    const db = new Database(':memory:');
    applyMigrations(db, migrationsDir);
    db.prepare('INSERT INTO comments (workspace_id, project_id, id, seq, body, deleted, updated_at, server_received_at, author_member_id) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)')
      .run('g1', 'p1', 'default-line', 1, '{}', 1, 'x', 'm');
    const cols = (db.prepare('PRAGMA table_info(comments)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('ref');
    expect((db.prepare("SELECT ref FROM comments WHERE id = 'default-line'").get() as { ref: unknown }).ref).toBeNull();
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'comments'").all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toContain('comments_ref');
    db.close();
  });
});

describe.each(implementations)('%s comments by ref (T-comments-a)', (_name, make) => {
  const push = (store: HubStore, comment: Record<string, unknown>) => store.pushComment({ workspaceId: 'g1', projectId: 'p1', comment, authorMemberId: 'm_a' }, noEffects);

  it('stores a grammar-valid ref, nulls an invalid one, and filters pulls by ref', async () => {
    const store = make();
    const mei = await push(store, { id: 'c-mei', text: 'on mei', ref: 'od/42-mei/main' });
    const team = await push(store, { id: 'c-team', text: 'on team', ref: 'main' });
    const defaultLine = await push(store, { id: 'c-default', text: 'default line' });
    const bad = await push(store, { id: 'c-bad', text: 'bad ref', ref: '../etc' });
    expect(mei.row.ref).toBe('od/42-mei/main');
    expect(team.row.ref).toBe('main');
    expect(defaultLine.row.ref).toBeNull();
    expect(bad.row.ref).toBeNull();
    // The wire carries the stored value so the daemon merges exactly what the hub kept.
    expect(commentToWire(mei.row).ref).toBe('od/42-mei/main');
    expect('ref' in commentToWire(bad.row)).toBe(false);
    expect((await store.getComment('g1', 'p1', 'c-mei'))?.ref).toBe('od/42-mei/main');

    const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
    expect(ids(await store.listCommentsSince('g1', 'p1', 0))).toEqual(['c-bad', 'c-default', 'c-mei', 'c-team']);
    expect(ids(await store.listCommentsSince('g1', 'p1', 0, { ref: 'od/42-mei/main' }))).toEqual(['c-mei']);
    expect(ids(await store.listCommentsSince('g1', 'p1', 0, { ref: 'main' }))).toEqual(['c-team']);
    expect(ids(await store.listCommentsSince('g1', 'p1', 0, { ref: null }))).toEqual(['c-bad', 'c-default']);
    // The seq cursor stays project-wide: `sinceSeq` composes with the ref filter.
    expect(ids(await store.listCommentsSince('g1', 'p1', mei.row.seq, { ref: 'od/42-mei/main' }))).toEqual([]);
    expect(await store.latestCommentSeq('g1', 'p1')).toBe(4);
    // An edit keeps the line unless the payload moves it.
    const edited = await push(store, { id: 'c-mei', text: 'edited', ref: 'od/42-mei/main' });
    expect(edited.row.ref).toBe('od/42-mei/main');
    await store.close();
  });
});
