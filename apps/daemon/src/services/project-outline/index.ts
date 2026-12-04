// Project outline — the curation log (`.od-outline/log/*.json`) and the
// purpose-grouped outline built from the requester's listing.
//
// Curation lives in the project repository so it travels with the own line,
// the team version and GitLab; files never move. The log is append-only and
// conflict-free by construction (see `api/project-outline.ts` in contracts):
// each editing burst of one person is ONE new file with a unique name, which
// this service rewrites only until the burst becomes a history version; after
// that the file is never touched again, and nothing ever deletes a log file.
// Merging two lines therefore only adds files.
//
// Only this service writes the log (the file API cannot create a dot-named
// path), with no-follow writes that refuse a symlinked `.od-outline` or `log`.
// History is one `edit` version per burst, recorded through `commitEdit`, so it
// waits for a run in progress exactly like any other manual edit.

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  OUTLINE_DIR,
  OUTLINE_LIMITS,
  OUTLINE_LOG_DIR,
  OUTLINE_SCHEMA_VERSION,
  OutlineOpError,
  buildProjectOutline,
  compactOutlineWrites,
  encodeOutlineLog,
  foldOutlineWrites,
  outlineLogFile,
  outlineOpsToWrites,
  encodeOutlineSnapshot,
  parseOutlineLogFile,
  uncoveredOutlineLogFiles,
  winningOutlineWrites,
  type OutlineLogFile,
  type AnnotationSummaryResponse,
  type OutlineEntry,
  type OutlineOp,
  type OutlineWrite,
  type ProjectFile,
  type ProjectOutlineRequirementsSummary,
  type ProjectOutlineResponse,
  type RequirementsPageLinkState,
} from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { ignoredDirScopeFor } from '../../project-ignored-dirs.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import { annotationCountsByFile } from './annotations.js';

/** Same shape as the requirements / spec contexts: one authorized requester. */
export interface ProjectOutlineContext {
  projectId: string;
  metadata: unknown;
  actor: RunActor | null;
  workspace: { workspaceId: string; workspaceMemberId: string } | null;
  assertAuthorized?: () => Promise<void>;
  /** The requester's `/annotations/summary` (set by the route); absent or null → no annotation chips. */
  annotationSummary?: () => Promise<AnnotationSummaryResponse | null>;
}

/** Requirements facts for the outline, computed from the listing the outline already read. */
export interface OutlineRequirementsFacts {
  summary: ProjectOutlineRequirementsSummary | null;
  pageLinks: Map<string, RequirementsPageLinkState>;
}

export interface ProjectOutlineServiceDeps {
  projectsRoot: string;
  resolveProjectDir: (root: string, id: string, metadata?: unknown, opts?: { actor?: RunActor | null }) => string;
  listFiles: (ctx: ProjectOutlineContext) => Promise<ProjectFile[]>;
  /** One `edit` version over `paths` on the requester's line (debounced and run-aware by the history service). */
  recordHistory: (ctx: ProjectOutlineContext, paths: string[], label: string) => Promise<void> | void;
  /** Requirements status and page ↔ document state, best effort, from the given listing. */
  requirementsFacts?: (ctx: ProjectOutlineContext, files: readonly ProjectFile[]) => Promise<OutlineRequirementsFacts>;
  clock?: () => number;
  /** Quiet window before a burst becomes a version; tests pass 0. */
  commitDelayMs?: number;
  log?: (message: string, err?: unknown) => void;
}

/** The version label (`kind: 'edit'` reads `label`). */
export const OUTLINE_HISTORY_LABEL = 'Update project outline';
export const OUTLINE_COMMIT_DELAY_MS = 4_000;

export class ProjectOutlineError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message); }
}

/** Real directory or absent; a symlink or file in its place is refused. */
async function assertRealDirOrAbsent(dir: string): Promise<boolean> {
  const st = await fs.lstat(dir).catch(() => null);
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ProjectOutlineError('OUTLINE_READ_ONLY', 409, 'the project outline store is not a plain directory');
  return true;
}

function actorKey(actor: RunActor | null): string {
  const a = actor as (RunActor & { hubUserId?: string }) | null;
  return a?.hubUserId ? String(a.hubUserId) : 'local';
}

const newBatchId = () => randomBytes(8).toString('hex').slice(0, 12);

interface Batch {
  ctx: ProjectOutlineContext;
  /** Project-relative log file this burst writes. */
  file: string;
  /** Compaction snapshots written during the burst (recorded with it, never rewritten). */
  snapshots: string[];
  id: string;
  writes: OutlineWrite[];
  timer: ReturnType<typeof setTimeout> | null;
}

export function createProjectOutlineService(deps: ProjectOutlineServiceDeps) {
  const now = () => deps.clock?.() ?? Date.now();
  const delay = deps.commitDelayMs ?? OUTLINE_COMMIT_DELAY_MS;
  const log = deps.log ?? ((message: string, err?: unknown) => console.warn(message, err));
  const locks = new Map<string, Promise<unknown>>();
  const batches = new Map<string, Batch>();
  /**
   * Parsed log files, per project work tree (LRU over a few trees), by file
   * name, revalidated by mtime and size.
   */
  const parsedByRoot = new Map<string, Map<string, { mtimeMs: number; size: number; file: OutlineLogFile }>>();
  const PARSED_ROOTS = 16;
  function parsedFor(root: string) {
    let cache = parsedByRoot.get(root);
    if (cache) parsedByRoot.delete(root);
    else cache = new Map();
    parsedByRoot.set(root, cache);
    while (parsedByRoot.size > PARSED_ROOTS) parsedByRoot.delete(parsedByRoot.keys().next().value!);
    return cache;
  }

  function rootOf(ctx: ProjectOutlineContext): string {
    return deps.resolveProjectDir(deps.projectsRoot, ctx.projectId, ctx.metadata, { actor: ctx.actor });
  }

  /** An imported folder is the user's own directory: no dot directory is written into it. */
  function writable(ctx: ProjectOutlineContext): boolean {
    return ignoredDirScopeFor(ctx.metadata as { baseDir?: unknown } | null) !== 'imported';
  }

  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(() => undefined, () => undefined);
    locks.set(key, settled);
    void settled.then(() => { if (locks.get(key) === settled) locks.delete(key); });
    return run;
  }

  const isSnapshotName = (name: string) => name.endsWith('.snapshot.json');

  /**
   * The writes a reader must fold: every compaction snapshot not itself
   * covered by a newer one, plus every log file no snapshot covers. Covered
   * files stay on disk (another line may still merge them) but are not read
   * again, so read cost stays bounded. Only `*.snapshot.json` files may cover.
   */
  async function readLog(root: string, openFile: string | null = null): Promise<{ writes: OutlineWrite[]; uncovered: string[]; uncoveredBytes: number; heads: string[] }> {
    const empty = { writes: [], uncovered: [], uncoveredBytes: 0, heads: [] };
    if (!(await assertRealDirOrAbsent(path.join(root, OUTLINE_DIR)).catch(() => false))) return empty;
    const dir = path.join(root, OUTLINE_LOG_DIR);
    if (!(await assertRealDirOrAbsent(dir).catch(() => false))) return empty;
    let names: string[];
    try { names = (await fs.readdir(dir)).filter((n) => n.endsWith('.json')).sort(); } catch { return empty; }
    const cache = parsedFor(root);
    const present = new Set(names);
    for (const name of cache.keys()) if (!present.has(name)) cache.delete(name);
    const sizes = new Map<string, number>();
    const read = async (name: string): Promise<OutlineLogFile | null> => {
      const abs = path.join(dir, name);
      const st = await fs.lstat(abs).catch(() => null);
      if (!st || !st.isFile() || st.size > OUTLINE_LIMITS.logFileBytes) return null;
      sizes.set(name, st.size);
      const hit = cache.get(name);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.file;
      const text = await fs.readFile(abs, 'utf8').catch(() => null);
      const file = (text === null ? null : parseOutlineLogFile(text)) ?? { writes: [], covers: null };
      cache.set(name, { mtimeMs: st.mtimeMs, size: st.size, file });
      return file;
    };
    const snapshots = new Map<string, OutlineLogFile>();
    for (const name of names.filter(isSnapshotName)) {
      const file = await read(name);
      if (file) snapshots.set(name, file);
    }
    const toFold = uncoveredOutlineLogFiles(names, (name) => snapshots.get(name)?.covers ?? null);
    const writes: OutlineWrite[] = [];
    const uncovered: string[] = [];
    const heads: string[] = [];
    let uncoveredBytes = 0;
    for (const name of toFold) {
      const file = snapshots.get(name) ?? await read(name);
      if (!file) continue;
      writes.push(...file.writes);
      if (snapshots.has(name)) { heads.push(name); continue; }
      if (`${OUTLINE_LOG_DIR}/${name}` === openFile) continue;
      uncovered.push(name);
      uncoveredBytes += sizes.get(name) ?? 0;
    }
    return { writes, uncovered, uncoveredBytes, heads };
  }

  async function load(ctx: ProjectOutlineContext) {
    const root = rootOf(ctx);
    const files = (await deps.listFiles(ctx)).filter((f) => f.type !== 'dir');
    const listed = new Set(files.map((f) => f.name));
    const logState = await readLog(root, batches.get(batchKey(ctx))?.file ?? null);
    const writes = logState.writes;
    const state = foldOutlineWrites(writes);
    const maxT = writes.reduce((m, w) => (w.t > m ? w.t : m), 0);
    return { root, files, listed, state, maxT, log: logState };
  }

  function liveOf(state: ReadonlyMap<string, OutlineEntry>, listed: ReadonlySet<string>): Map<string, OutlineEntry> {
    const live = new Map<string, OutlineEntry>();
    for (const [p, e] of state) if (listed.has(p)) live.set(p, e);
    return live;
  }

  async function respond(ctx: ProjectOutlineContext, files: ProjectFile[], live: ReadonlyMap<string, OutlineEntry>): Promise<ProjectOutlineResponse> {
    const facts = deps.requirementsFacts
      ? await deps.requirementsFacts(ctx, files).catch(() => ({ summary: null, pageLinks: new Map<string, RequirementsPageLinkState>() }))
      : { summary: null, pageLinks: new Map<string, RequirementsPageLinkState>() };
    const summary = ctx.annotationSummary ? await ctx.annotationSummary().catch(() => null) : null;
    const annotations = annotationCountsByFile(summary);
    const { items, sections } = buildProjectOutline(files, live, { pageLinks: facts.pageLinks, annotations });
    return { schema: OUTLINE_SCHEMA_VERSION, items, sections, requirements: facts.summary, writable: writable(ctx) };
  }

  async function show(ctx: ProjectOutlineContext): Promise<ProjectOutlineResponse> {
    const { files, listed, state } = await load(ctx);
    return respond(ctx, files, liveOf(state, listed));
  }

  const batchKey = (ctx: ProjectOutlineContext) => `${ctx.projectId}\0${actorKey(ctx.actor)}`;

  function fire(key: string, batch: Batch): Promise<void> {
    if (batches.get(key) !== batch) return Promise.resolve();
    batches.delete(key);
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = null;
    // From here the burst's file is never written again: the next op starts a new one.
    return Promise.resolve(deps.recordHistory(batch.ctx, [batch.file, ...batch.snapshots], OUTLINE_HISTORY_LABEL))
      .catch((err) => log('[project-outline] history version failed', err));
  }

  /** Records every pending burst now (daemon shutdown; tests). */
  async function flush(): Promise<void> {
    await Promise.all(Array.from(batches, ([key, batch]) => fire(key, batch)));
  }

  /**
   * Seals one person's pending burst on a project before a version restore,
   * so the restore records it first and the next op starts a fresh burst
   * instead of rewriting curation the restore removed.
   */
  async function sealFor(projectId: string, actor: RunActor | null): Promise<void> {
    const key = `${projectId}\0${actorKey(actor)}`;
    const batch = batches.get(key);
    if (batch) await fire(key, batch);
  }

  async function apply(ctx: ProjectOutlineContext, ops: readonly OutlineOp[]): Promise<ProjectOutlineResponse> {
    if (!writable(ctx)) throw new ProjectOutlineError('OUTLINE_READ_ONLY', 409, 'an imported folder keeps no project outline; open it as a managed project to curate it');
    const root = rootOf(ctx);
    return withLock(root, async () => {
      await ctx.assertAuthorized?.();
      const { files, listed, state, maxT, log: logState } = await load(ctx);
      const key = batchKey(ctx);
      let batch = batches.get(key);
      const id = batch?.id ?? newBatchId();
      // Strictly after everything already read, so this write wins over the log it was decided on.
      const t = Math.max(now(), maxT + 1);
      let result: ReturnType<typeof outlineOpsToWrites>;
      try {
        result = outlineOpsToWrites(state, ops, { listed, t, i: id });
      } catch (err) {
        if (err instanceof OutlineOpError) throw new ProjectOutlineError(err.code, 400, err.message);
        throw err;
      }
      if (result.writes.length > 0) {
        if (!(await assertRealDirOrAbsent(path.join(root, OUTLINE_DIR)))) await fs.mkdir(path.join(root, OUTLINE_DIR), { mode: 0o755 });
        if (!(await assertRealDirOrAbsent(path.join(root, OUTLINE_LOG_DIR)))) await fs.mkdir(path.join(root, OUTLINE_LOG_DIR), { mode: 0o755 });
        if (!batch) {
          batch = { ctx, file: outlineLogFile(t, id), id, snapshots: [], writes: [], timer: null };
          batches.set(key, batch);
        }
        batch.ctx = ctx;
        batch.writes = compactOutlineWrites([...batch.writes, ...result.writes]);
        await writeManagedProjectFileNoFollow(path.join(root, batch.file), encodeOutlineLog(batch.writes));
        // Compaction: past the threshold, ONE new snapshot holds the winners of
        // everything not yet covered (sealed bursts and earlier snapshots). It is
        // an added file like any burst; nothing is rewritten or deleted.
        if (logState.uncovered.length >= OUTLINE_LIMITS.compactFiles || logState.uncoveredBytes >= OUTLINE_LIMITS.compactBytes) {
          const covers = [...logState.uncovered, ...logState.heads];
          const snapshot = outlineLogFile(t, newBatchId(), 'snapshot');
          await writeManagedProjectFileNoFollow(path.join(root, snapshot), encodeOutlineSnapshot(winningOutlineWrites(logState.writes), covers));
          batch.snapshots.push(snapshot);
        }
        if (batch.timer) clearTimeout(batch.timer);
        const current = batch;
        if (delay <= 0) fire(key, current);
        else {
          current.timer = setTimeout(() => fire(key, current), delay);
          current.timer.unref?.();
        }
      }
      return respond(ctx, files, liveOf(result.next, listed));
    });
  }

  return { show, apply, flush, sealFor, writable };
}

export type ProjectOutlineService = ReturnType<typeof createProjectOutlineService>;
