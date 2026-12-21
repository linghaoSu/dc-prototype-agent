import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  FigLibraryMaster,
  FigLibraryPublish,
  FigLibraryRelease,
  FigLibraryReview,
  FigLibrarySelection,
  FigLibraryFile,
} from '@open-design/contracts';
import frames from './dce6-frames.json' with { type: 'json' };
import { libraryFingerprint, libraryRevision, type FigLibraryAsset } from './codec.js';
import { decodeFigUpload } from './archive-input.js';
import { loadFigLibrary } from './sketch-source.js';
import { runLibraryJob } from './library-worker.js';

const original: FigLibraryRelease = {
  id: frames.librarySha256,
  revision: libraryRevision,
  sha256: frames.librarySha256,
  createdAt: 0,
};

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function fail(message: string, status = 409): never {
  throw Object.assign(Error(message), {
    status,
    code: status === 409 ? 'CONFLICT' : status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST',
    ...(status === 503 ? { libraryIntegrity: true } : {}),
  });
}

type Publication = { id: string; summary: string };

// Keep the recorded fingerprint for audit. Readers must project every
// publication with the same catalogue as the installed generator, including
// when the last publication restored the original file under a fresh ID.
function resolvePublication(row: Publication): FigLibraryRelease {
  const invalid = () => fail('组件库发布记录不完整，请核对版本编号和文件摘要。', 503);
  let record: FigLibraryRelease;
  try {
    record = JSON.parse(row.summary);
  } catch {
    return invalid();
  }
  if (
    !record ||
    !row.id ||
    row.id === original.id ||
    record.id !== row.id ||
    typeof record.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(record.sha256) ||
    typeof record.revision !== 'string' ||
    !/^[0-9a-f]{12}$/.test(record.revision)
  )
    return invalid();
  return { ...record, revision: libraryFingerprint(record.sha256) };
}

export function currentLibrary(db: Database.Database): FigLibraryRelease {
  const row = db
    .prepare('SELECT id,summary FROM workbench_fig_library_releases ORDER BY sequence DESC LIMIT 1')
    .get() as Publication | undefined;
  return row ? resolvePublication(row) : original;
}
export function libraryHistory(db: Database.Database) {
  const entries = db
    .prepare('SELECT id,summary,affected FROM workbench_fig_library_releases ORDER BY sequence DESC')
    .all() as (Publication & { affected: string })[];
  return entries.map((row) => ({ release: resolvePublication(row), affected: row.affected }));
}
function requireCurrent(db: Database.Database, expected: string) {
  const release = currentLibrary(db);
  if (!expected || release.id !== expected) fail('组件库已更新，请重新载入并复核变更。');
  return release;
}
function releaseAsset(db: Database.Database, id: string): FigLibraryAsset {
  const row = db.prepare('SELECT summary,document FROM workbench_fig_library_releases WHERE id=?').get(id) as
    | { summary: string; document: Buffer }
    | undefined;
  if (!row) fail('找不到此组件库版本。', 404);
  const version = resolvePublication({ id, summary: row.summary });
  if (!Buffer.isBuffer(row.document) || digest(row.document) !== version.sha256)
    fail('组件库 library.fig 的 SHA-256 与发布记录不符，请从已核验的版本恢复。', 503);
  return { revision: version.revision, bytes: row.document };
}
export function activeLibraryAsset(db: Database.Database, current: FigLibraryRelease) {
  return current.id === original.id ? undefined : releaseAsset(db, current.id);
}
async function getBytes(db: Database.Database, id: string) {
  return id === original.id ? Buffer.from(await loadFigLibrary(original.sha256)) : releaseAsset(db, id).bytes;
}
function readInput(value: string) {
  return decodeFigUpload(value) ?? fail('请选择从组件库打开的 FIG 文件。', 400);
}

type CachedMasters = { hash: string; rows: Promise<FigLibraryMaster[]> };
const cache = new WeakMap<Database.Database, CachedMasters>();
const publishing = new WeakSet<Database.Database>();
// Reopening another master can skip the expensive second validation of an
// unchanged review. Keep only the last canonical digest per database. A
// publish always revalidates against the authoritative bytes.
const lastReview = new WeakMap<Database.Database, { base: string; canonical: string }>();
export interface PublishLibrary {
  (base: FigLibraryRelease, bytes: Buffer, next: FigLibraryRelease): Promise<string>;
}
export function figLibrary(db: Database.Database) {
  function releases() {
    return [...libraryHistory(db).map(({ release }) => release), original];
  }
  async function masters(current: FigLibraryRelease) {
    const hit = cache.get(db);
    if (hit?.hash === current.sha256) return hit.rows;
    const rows = getBytes(db, current.id).then((bytes) => runLibraryJob(bytes, { kind: 'index' }));
    cache.set(db, { hash: current.sha256, rows });
    rows.catch(() => {
      if (cache.get(db)?.rows === rows) cache.delete(db);
    });
    return rows;
  }
  async function list() {
    const current = currentLibrary(db);
    const items = await masters(current);
    requireCurrent(db, current.id);
    return { current, masters: items, releases: releases() };
  }
  async function master(expected: string, id: string) {
    const current = requireCurrent(db, expected);
    return runLibraryJob(await getBytes(db, current.id), { kind: 'master', id });
  }
  async function review(input: FigLibrarySelection): Promise<FigLibraryReview> {
    const current = requireCurrent(db, input?.expected);
    if ((input.fileBase64 === undefined) === (input.restore === undefined))
      fail('请选择一份改动稿或历史版本。', 400);
    if (input.restore !== undefined && (typeof input.restore !== 'string' || !input.restore))
      fail('无法识别历史版本。', 400);
    if (input.master !== undefined && (typeof input.master !== 'string' || input.master.length > 100))
      fail('请选择一个组件。', 400);
    const candidate = input.restore ? await getBytes(db, input.restore) : readInput(input.fileBase64!);
    const base = await getBytes(db, current.id);
    const result = await runLibraryJob(base, {
      kind: 'review',
      candidate,
      ...(input.master ? { selected: input.master } : {}),
    });
    // Restoring reuses the exact, trusted, previously published archive (including its glyphs).
    const bytes = input.restore ? candidate : result.bytes;
    const sha256 = digest(bytes);
    requireCurrent(db, current.id);
    if (!input.restore) lastReview.set(db, { base: current.id, canonical: sha256 });
    return {
      current,
      master: result.before.master,
      fileBase64: bytes.toString('base64'),
      revision: libraryFingerprint(sha256),
      sha256,
      changes: result.changes,
      affected: result.affected,
      before: result.before,
      after: result.after,
    };
  }
  async function open(input: FigLibrarySelection): Promise<FigLibraryFile> {
    const current = requireCurrent(db, input?.expected);
    let bytes: Buffer;
    if (input.fileBase64 === undefined && input.restore === undefined) bytes = await getBytes(db, current.id);
    else {
      const cached = lastReview.get(db);
      const supplied =
        input.fileBase64 !== undefined && input.restore === undefined ? readInput(input.fileBase64) : null;
      bytes =
        supplied && cached?.base === current.id && digest(supplied) === cached.canonical
          ? supplied
          : Buffer.from((await review(input)).fileBase64, 'base64');
    }
    if (input.master !== undefined) {
      if (typeof input.master !== 'string' || input.master.length > 100) fail('请选择组件库中的母版。', 400);
      bytes = Buffer.from(await runLibraryJob(bytes, { kind: 'focus', id: input.master }));
    }
    requireCurrent(db, current.id);
    return {
      current,
      fileBase64: bytes.toString('base64'),
      ...(input.master ? { master: input.master } : {}),
    };
  }
  async function publish(input: FigLibraryPublish, author: string, push: PublishLibrary) {
    if (publishing.has(db)) fail('其他设计师正在发布，请稍后重新载入。');
    if (!/^[0-9a-f]{64}$/.test(input?.approvedSha256 ?? '')) fail('请先核对样式变更。', 400);
    publishing.add(db);
    try {
      const draft = await review(input);
      if (draft.sha256 !== input.approvedSha256) fail('内容与已确认的版本不符，请重新核对。');
      const bytes = Buffer.from(draft.fileBase64, 'base64');
      const next: FigLibraryRelease = {
        id: randomUUID(),
        revision: draft.revision,
        sha256: draft.sha256,
        createdAt: Date.now(),
        author,
        ...(input.restore ? { restoredFrom: input.restore } : {}),
      };
      const base = requireCurrent(db, input.expected);
      const commit = await push(base, bytes, next);
      if (!/^[a-f0-9]{40,64}$/.test(commit)) fail('GitLab 未返回已核对的版本。', 502);
      next.repositoryCommit = commit;
      db.transaction(() => {
        requireCurrent(db, input.expected);
        db.prepare(
          'INSERT INTO workbench_fig_library_releases(id,summary,affected,document) VALUES(?,?,?,?)',
        ).run(next.id, JSON.stringify(next), JSON.stringify(draft.affected), bytes);
      })();
      return next;
    } finally {
      publishing.delete(db);
    }
  }
  return { list, master, open, review, publish, masters };
}
