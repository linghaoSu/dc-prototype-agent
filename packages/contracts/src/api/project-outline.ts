// Project outline — a project's files presented by PURPOSE, with the human
// curation kept in the project repository. Nothing here moves a file on disk.
//
// Curation is an append-only log of immutable files,
// `.od-outline/log/<ms>-<id>.json`, each holding field writes
// `{ p: path, f: field, x: value, t: ms, i: id }`. The state of a field is the
// write with the greatest `(t, i)` (a tie on both keeps `true` over `false`);
// fields and files merge independently. Because no product action ever
// rewrites or deletes a log file another line could also have, merging two
// work lines (the daemon's own merge, Update from team, GitLab's server merge)
// only ever adds files: there is no line a text merge or the `merge=ours`
// driver could disagree on, so curation never produces a clash. Who and when
// is the version history's business; `t` is only the ordering key (one daemon
// clock serves every person on a team daemon).
//
// Pure: the classifier, the log codec, the fold, the op → writes reducer, the
// section re-ranker and the outline builder are shared by the daemon route,
// the web (Design Files outline, the 文档 / 交互 mode lists) and
// `od project outline`. Design note: `project-outline-design.md`.

import type { ProjectFile, ProjectFileKind } from './files.js';
import { isRequirementsMetaPath, parseRequirementsPath, requirementsDraftPath } from './requirements-doc.js';
import { PROJECT_SPEC_PATH } from './project-spec.js';
import { PROJECT_DOCUMENT_PATH } from '../runtime/project-document-delivery.js';
import { SPEC_DOC_SKILL_ID } from '../runtime/spec-snapshots.js';
import { CHAT_ATTACHMENTS_DIR } from '../runtime/chat-attachments.js';
import { isHousekeepingProjectFile } from '../runtime/housekeeping-files.js';
import { isFrameWrapperHtmlFile } from '../handoff/design-handoff.js';
import type { RequirementsDocStatus, RequirementsPageLinkState } from './requirements-doc.js';
import { unresolvedAnnotationCount, type AnnotationPageCounts } from './comments.js';

// ------------------------------------------------------------- storage -----

/** Hidden, versioned directory holding the curation log. */
export const OUTLINE_DIR = '.od-outline';
export const OUTLINE_LOG_DIR = `${OUTLINE_DIR}/log`;
export const OUTLINE_SCHEMA_VERSION = 1;

export const OUTLINE_LIMITS = {
  /** Ops per POST. */
  opsPerRequest: 200,
  /** Paths in one `reorder` op. */
  reorderPaths: 2000,
  titleChars: 200,
  groupChars: 80,
  noteChars: 2000,
  featureChars: 80,
  /** Uncovered log files that trigger a compaction snapshot. */
  compactFiles: 200,
  /** Uncovered log bytes that trigger a compaction snapshot. */
  compactBytes: 1024 * 1024,
  /** Log file size the daemon reads. */
  logFileBytes: 512 * 1024,
} as const;

/** Rank step used when a section is (re)numbered. */
export const OUTLINE_RANK_STEP = 1024;
/** Below this gap a section is renumbered instead of bisected again. */
const OUTLINE_MIN_RANK_GAP = 1e-6;

const LOG_ID_RE = /^[a-z0-9]{6,32}$/;

/** `.od-outline/log/<13-digit ms>-<id>.json`: sorts by time, unique per writer batch. */
/** Largest `t` a write may carry (13 digits, ms — year 2286). */
export const OUTLINE_MAX_T = 9_999_999_999_999;

function clampT(t: number): number {
  return Math.min(OUTLINE_MAX_T, Math.max(0, Math.floor(Number.isFinite(t) ? t : 0)));
}

/** `.od-outline/log/<13-digit ms>-<id>.json` (a snapshot ends `.snapshot.json`). The name only orders and identifies; nothing reads meaning from it. */
export function outlineLogFile(t: number, id: string, kind: 'burst' | 'snapshot' = 'burst'): string {
  return `${OUTLINE_LOG_DIR}/${String(clampT(t)).padStart(13, '0')}-${id}${kind === 'snapshot' ? '.snapshot' : ''}.json`;
}

/** Any file of the curation store (hidden from listings; folded out of change lists). */
export function isProjectOutlinePath(rel: unknown): boolean {
  return typeof rel === 'string' && (rel === OUTLINE_DIR || rel.startsWith(`${OUTLINE_DIR}/`));
}

// ------------------------------------------------------------ classify -----

export type OutlineKind =
  | 'requirements'
  | 'page'
  | 'variant'
  | 'flow'
  | 'sketch'
  | 'document'
  | 'attachment'
  | 'asset'
  | 'system'
  | 'other';

export interface OutlineClassification {
  kind: OutlineKind;
  /** The item this file is shown under (a variant's page, a version's draft, a sketch's export → sketch). */
  parent: string | null;
}

/** The listing fields the classifier reads. */
export type OutlineClassifiableFile = Pick<ProjectFile, 'name' | 'kind'> & Partial<Pick<ProjectFile, 'type' | 'artifactKind' | 'artifactManifest'>>;

interface OutlineClassificationInput {
  name: string;
  kind?: string;
  type?: string;
  artifactKind?: string;
  artifactManifest?: { kind?: string; sourceSkillId?: string; metadata?: unknown };
}

export interface OutlineClassifyContext {
  listed: ReadonlySet<string>;
  /** Directories holding a design-system package (`components.manifest.json`). */
  designSystemDirs: ReadonlySet<string>;
  /** `<dir>/<stem>` of every `*.sketch.json`. */
  sketchStems: ReadonlySet<string>;
}

/**
 * Names a browser gives a pasted image (and the clipboard fallback), at the
 * project root, from before chat attachments moved into `attachments/`.
 */
const LEGACY_PASTE_NAME = /^(?:image(?:[-_ ]?\d+)?|clipboard-screenshot[^/]*|pasted[^/]*|screenshot[^/]*|blob)\.(?:png|jpe?g|gif|webp|avif|bmp|heic|tiff?)$/i;
const DOC_TEXT_EXT = /\.(?:md|markdown|txt)$/i;
const HTML_EXT = /\.html?$/i;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|heic|tiff?)$/i;

/** A root-level image whose name is what a browser gives a paste. */
export function isLegacyPastedAttachment(path: string): boolean {
  return !path.includes('/') && LEGACY_PASTE_NAME.test(path);
}

function dirOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function variantParentFromPath(path: string, listed: ReadonlySet<string>): string | null {
  const segments = path.split('/');
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (!seg.endsWith('.variants')) continue;
    const stem = [...segments.slice(0, i), seg.slice(0, -'.variants'.length)].join('/');
    for (const candidate of [`${stem}.html`, `${stem}.htm`]) if (listed.has(candidate)) return candidate;
    return `${stem}.html`;
  }
  return null;
}

function metadataOf(file: OutlineClassificationInput): Record<string, unknown> | null {
  const metadata = file.artifactManifest?.metadata;
  return metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : null;
}

/** Built once per listing; `classifyProjectFile` reads it. */
export function outlineClassifyContext(files: readonly OutlineClassificationInput[]): OutlineClassifyContext {
  const listed = new Set<string>();
  const designSystemDirs = new Set<string>();
  const sketchStems = new Set<string>();
  for (const file of files) {
    if (file.type === 'dir') continue;
    listed.add(file.name);
    if (/(^|\/)components\.manifest\.json$/.test(file.name) && file.name.includes('/')) designSystemDirs.add(dirOf(file.name));
    if (/\.sketch\.json$/i.test(file.name)) sketchStems.add(file.name.replace(/\.sketch\.json$/i, ''));
  }
  return { listed, designSystemDirs, sketchStems };
}

function underDesignSystem(path: string, dirs: ReadonlySet<string>): boolean {
  for (const dir of dirs) if (path.startsWith(`${dir}/`)) return true;
  return false;
}

/** One project file → its purpose. First matching rule wins (design note §1). */
export function classifyProjectFile(file: OutlineClassificationInput, ctx: OutlineClassifyContext): OutlineClassification {
  const path = file.name;
  const none = (kind: OutlineKind, parent: string | null = null): OutlineClassification => ({ kind, parent });
  if (isHousekeepingProjectFile(path)) return none('system');
  if (path.startsWith(`${CHAT_ATTACHMENTS_DIR}/`)) return none('attachment');
  // Every requirement's draft is a requirements document; its versions hang under its draft;
  // `requirement.json` is daemon-owned metadata (many requirements, `specs/current/multi-requirements.md`).
  const requirement = parseRequirementsPath(path);
  if (requirement?.kind === 'draft') return none('requirements');
  if (requirement?.kind === 'meta' || isRequirementsMetaPath(path)) return none('system');
  if (requirement?.kind === 'version') {
    const draft = requirementsDraftPath(requirement.reqId);
    return none('requirements', ctx.listed.has(draft) ? draft : null);
  }
  if (path.startsWith('design-system/preview/') || underDesignSystem(path, ctx.designSystemDirs)) return none('asset');
  const metadata = metadataOf(file);
  const kind = file.kind;
  const manifestKind = file.artifactManifest?.kind;
  const artifactKind = file.artifactKind;
  const isHtml = kind === 'html' || HTML_EXT.test(path);
  if (isHtml) {
    const variantOf = metadata?.variantOf as { file?: unknown } | undefined;
    if (variantOf && typeof variantOf.file === 'string' && variantOf.file && variantOf.file !== path) return none('variant', variantOf.file);
    const fromPath = variantParentFromPath(path, ctx.listed);
    if (fromPath) return none('variant', fromPath);
    if (artifactKind === 'diagram' || manifestKind === 'diagram' || path.startsWith('docs/diagrams/')) return none('flow');
    if (path === PROJECT_DOCUMENT_PATH || /^docs\/project\.spec[^/]*$/.test(path) || artifactKind === 'markdown-document' || artifactKind === 'doc'
      || manifestKind === 'markdown-document' || manifestKind === 'doc' || file.artifactManifest?.sourceSkillId === SPEC_DOC_SKILL_ID) return none('document');
    if (isFrameWrapperHtmlFile(path)) return none('asset');
    return none('page');
  }
  if (/\.sketch\.json$/i.test(path)) return none('sketch');
  if (IMAGE_EXT.test(path)) {
    const stem = path.replace(/\.[^./]+$/, '');
    if (ctx.sketchStems.has(stem)) return none('sketch', `${stem}.sketch.json`);
  }
  if (isLegacyPastedAttachment(path)) return none('attachment');
  if (path.startsWith('docs/diagrams/')) return none('flow');
  if (path === PROJECT_SPEC_PATH || /^docs\/project\.spec[^/]*$/.test(path) || DOC_TEXT_EXT.test(path)
    || artifactKind === 'markdown-document' || artifactKind === 'doc'
    || kind === 'document' || kind === 'pdf' || kind === 'presentation' || kind === 'spreadsheet') return none('document');
  if (kind === 'image' || kind === 'code' || kind === 'video' || kind === 'audio' || IMAGE_EXT.test(path)
    || /\.(?:css|scss|sass|less|js|mjs|ts|tsx|jsx|json|woff2?|ttf|otf)$/i.test(path)) return none('asset');
  return none('other');
}

/** Every listed file (not directories) → its purpose. */
export function classifyProjectFiles(files: readonly OutlineClassificationInput[]): Map<string, OutlineClassification> {
  const ctx = outlineClassifyContext(files);
  const out = new Map<string, OutlineClassification>();
  for (const file of files) {
    if (file.type === 'dir') continue;
    out.set(file.name, classifyProjectFile(file, ctx));
  }
  return out;
}

/**
 * Whether a file belongs in the 文档 mode list: the requirements document and
 * its confirmed versions, the requirement spec and document artefacts (spec
 * HTML, spec-doc skill output, `markdown-document`/`doc` manifests, uploaded
 * office documents) and documents a person wrote (Markdown under `docs/`, or
 * the "new document" files `document.md`, `document-2.md` …). Other Markdown
 * an agent leaves behind (README.md, DESIGN.md, notes) is listed in the
 * outline's 说明/文档 section but never pulls the viewer into 文档 mode.
 */
export function isModeDocument(file: OutlineClassifiableFile, c: OutlineClassification): boolean {
  if (c.kind === 'requirements') return true;
  if (c.kind !== 'document') return false;
  if (HTML_EXT.test(file.name)) return true;
  if (file.kind === 'document') return true;
  const artifactKind = file.artifactKind as string | undefined;
  const manifestKind = file.artifactManifest?.kind as string | undefined;
  if (artifactKind === 'markdown-document' || artifactKind === 'doc' || manifestKind === 'markdown-document' || manifestKind === 'doc') return true;
  if (!DOC_TEXT_EXT.test(file.name)) return false;
  const base = file.name.slice(file.name.lastIndexOf('/') + 1);
  return file.name.startsWith('docs/') || /^document(?:-\d+)?\.(?:md|markdown)$/i.test(base);
}

/**
 * The 文档 / 交互 mode lists, from the same classifier the outline uses:
 * documents = `isModeDocument`; interactive = every `page` that is not
 * archived. Variants, design-system previews, frame wrappers and diagrams are
 * never prototypes, and a page's variants leave with an archived page.
 */
export function projectModeFileNames(files: readonly OutlineClassifiableFile[], archived: ReadonlySet<string> = new Set()): { documents: string[]; interactive: string[] } {
  const classified = classifyProjectFiles(files);
  const documents: string[] = [];
  const interactive: string[] = [];
  for (const file of files) {
    const c = classified.get(file.name);
    if (!c) continue;
    if (isModeDocument(file, c)) documents.push(file.name);
    else if (c.kind === 'page' && !archived.has(file.name)) interactive.push(file.name);
  }
  return { documents, interactive };
}
// ------------------------------------------------------------------ log -----

/** The curated fields; any other field name read from a log is kept as-is. */
export const OUTLINE_FIELDS = ['pinned', 'archived', 'rank', 'title', 'group', 'note', 'feature'] as const;
export type OutlineField = typeof OUTLINE_FIELDS[number];

/** One field write. `t` orders writes (daemon ms clock); `i` breaks ties. */
export interface OutlineWrite {
  p: string;
  f: string;
  x: unknown;
  t: number;
  i: string;
}

/** The folded curation of one file. */
export interface OutlineEntry {
  path: string;
  pinned: boolean;
  archived: boolean;
  /** Sparse order key inside the item's section; null = default order. */
  rank: number | null;
  title: string | null;
  /** Free label shown as a chip / sub-heading inside the section. */
  group: string | null;
  note: string | null;
  /** Reserved for cross-project feature folders (not used yet). */
  feature: string | null;
  /** Fields a newer writer added (kept, never interpreted). */
  extra?: Record<string, unknown>;
}

function cleanPath(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const p = v.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!p || p.length > 1024 || p.split('/').some((seg) => seg === '..' || seg === '')) return null;
  return p;
}

function str(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** A known field's value, normalised; `undefined` = not a valid value for it. */
function fieldValue(f: string, x: unknown): unknown {
  switch (f) {
    case 'pinned':
    case 'archived': return typeof x === 'boolean' ? x : undefined;
    case 'rank': return x === null ? null : typeof x === 'number' && Number.isFinite(x) ? x : undefined;
    case 'title': return x === null ? null : typeof x === 'string' ? str(x, OUTLINE_LIMITS.titleChars) : undefined;
    case 'group': return x === null ? null : typeof x === 'string' ? str(x, OUTLINE_LIMITS.groupChars) : undefined;
    case 'note': return x === null ? null : typeof x === 'string' ? str(x, OUTLINE_LIMITS.noteChars) : undefined;
    case 'feature': return x === null ? null : typeof x === 'string' ? str(x, OUTLINE_LIMITS.featureChars) : undefined;
    default: return x;
  }
}

/**
 * Tolerant: a file that is not a log reads as null; a write that is not valid
 * is skipped, the rest of the file still counts. The file's name plays no
 * part — a log file renamed or written by hand is read like any other.
 */
export function parseOutlineLog(text: string): OutlineWrite[] | null {
  return parseOutlineLogFile(text)?.writes ?? null;
}

/** A parsed log file; `covers` is set on a compaction snapshot (log file names, in the same directory, it already folds). */
export interface OutlineLogFile {
  writes: OutlineWrite[];
  covers: string[] | null;
}

const LOG_NAME_RE = /^[A-Za-z0-9._-]{1,128}\.json$/;

export function parseOutlineLogFile(text: string): OutlineLogFile | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as { v?: unknown; writes?: unknown; covers?: unknown };
  if (typeof r.v !== 'number' || r.v < 1 || r.v > OUTLINE_SCHEMA_VERSION || !Array.isArray(r.writes)) return null;
  const out: OutlineWrite[] = [];
  for (const w of r.writes) {
    if (!w || typeof w !== 'object') continue;
    const o = w as Record<string, unknown>;
    const p = cleanPath(o.p);
    if (!p || typeof o.f !== 'string' || !o.f || o.f.length > 64) continue;
    if (typeof o.t !== 'number' || !Number.isFinite(o.t) || o.t < 0 || o.t > OUTLINE_MAX_T || typeof o.i !== 'string' || !LOG_ID_RE.test(o.i)) continue;
    const x = fieldValue(o.f, o.x);
    if (x === undefined) continue;
    out.push({ p, f: o.f, x, t: o.t, i: o.i });
  }
  const covers = Array.isArray(r.covers) ? r.covers.filter((n): n is string => typeof n === 'string' && LOG_NAME_RE.test(n)) : null;
  return { writes: out, covers };
}

/**
 * A compaction snapshot: the WINNING write of every (path, field) the covered
 * files hold, each with its original `(t, i)` — so folding the snapshot
 * instead of those files, alongside any other line's files or snapshots,
 * gives exactly the same state. Losing writes are dropped, winners never
 * (an unpin that wins must keep beating an older pin elsewhere).
 */
export function encodeOutlineSnapshot(winners: readonly OutlineWrite[], covers: readonly string[]): string {
  const lines = winners.map((w) => JSON.stringify({ p: w.p, f: w.f, x: w.x, t: w.t, i: w.i }));
  return `{"v":${OUTLINE_SCHEMA_VERSION},"covers":${JSON.stringify([...covers].sort())},"writes":[\n${lines.join(',\n')}\n]}\n`;
}

/** The winning write per (path, field). */
export function winningOutlineWrites(writes: Iterable<OutlineWrite>): OutlineWrite[] {
  const winners = new Map<string, OutlineWrite>();
  for (const w of writes) {
    const key = `${w.p}\u0000${w.f}`;
    const prev = winners.get(key);
    if (!prev || outlineWriteWins(w, prev)) winners.set(key, w);
  }
  return [...winners.values()];
}

/**
 * Which log files a reader must fold: every file not covered by a snapshot,
 * where coverage is transitive (a snapshot covering an older snapshot covers
 * what that one covered). Old files are never deleted — another line may
 * merge them — so this is what keeps read cost bounded.
 */
export function uncoveredOutlineLogFiles(names: readonly string[], coversOf: (name: string) => readonly string[] | null): string[] {
  const covered = new Set<string>();
  const visit = (name: string) => {
    for (const c of coversOf(name) ?? []) {
      if (covered.has(c)) continue;
      covered.add(c);
      visit(c);
    }
  };
  for (const name of names) visit(name);
  return names.filter((n) => !covered.has(n));
}

/** Stable text: one write per line, so a diff of the log reads as the curation made. */
export function encodeOutlineLog(writes: readonly OutlineWrite[]): string {
  const lines = writes.map((w) => JSON.stringify({ p: w.p, f: w.f, x: w.x, t: w.t, i: w.i }));
  return `{"v":${OUTLINE_SCHEMA_VERSION},"writes":[\n${lines.join(',\n')}\n]}\n`;
}

/** Later wins: greater `t`, then greater `i`, then `true` over `false`. */
export function outlineWriteWins(a: OutlineWrite, b: OutlineWrite): boolean {
  if (a.t !== b.t) return a.t > b.t;
  if (a.i !== b.i) return a.i > b.i;
  return a.x === true && b.x !== true;
}

function blankEntry(path: string): OutlineEntry {
  return { path, pinned: false, archived: false, rank: null, title: null, group: null, note: null, feature: null };
}

/** An entry that says nothing. */
export function isEmptyOutlineEntry(entry: OutlineEntry): boolean {
  return !entry.pinned && !entry.archived && entry.rank === null && entry.title === null && entry.group === null
    && entry.note === null && entry.feature === null && !entry.extra;
}

/**
 * Every write from every log file → one entry per path. Order-independent,
 * so any merge of two lines' logs folds to the same state. Paths no longer
 * listed stay in the result (a later `move` still finds them); callers show
 * only listed paths.
 */
export function foldOutlineWrites(writes: Iterable<OutlineWrite>): Map<string, OutlineEntry> {
  const out = new Map<string, OutlineEntry>();
  for (const w of winningOutlineWrites(writes)) {
    const entry = out.get(w.p) ?? blankEntry(w.p);
    if ((OUTLINE_FIELDS as readonly string[]).includes(w.f)) (entry as unknown as Record<string, unknown>)[w.f] = w.x;
    else if (w.x !== null && w.x !== undefined) entry.extra = { ...(entry.extra ?? {}), [w.f]: w.x };
    out.set(w.p, entry);
  }
  for (const [p, e] of out) if (isEmptyOutlineEntry(e)) out.delete(p);
  return out;
}

// ---------------------------------------------------------------- rank -----

/**
 * New ranks for a section shown in `desired` order. Items whose current ranks
 * already increase along the longest run keep them; the others take values
 * between their kept neighbours, so moving one item changes one entry. A
 * section with no room left is renumbered. Returns only the ranks that change.
 */
export function rerankSection(desired: readonly string[], current: ReadonlyMap<string, number | null | undefined>): Map<string, number> {
  const n = desired.length;
  const ranks: Array<number | null> = desired.map((p) => {
    const r = current.get(p);
    return typeof r === 'number' && Number.isFinite(r) ? r : null;
  });
  // Longest strictly increasing subsequence over the defined ranks (O(n log n)).
  const tails: number[] = [];
  const prev = new Array<number>(n).fill(-1);
  for (let i = 0; i < n; i += 1) {
    const r = ranks[i] ?? null;
    if (r === null) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if ((ranks[tails[mid]!] as number) < r) lo = mid + 1; else hi = mid; }
    prev[i] = lo > 0 ? tails[lo - 1]! : -1;
    tails[lo] = i;
  }
  const kept = new Set<number>();
  for (let i = tails.length ? tails[tails.length - 1]! : -1; i >= 0; i = prev[i]!) kept.add(i);
  const next = new Map<string, number>();
  const renumber = () => {
    const all = new Map<string, number>();
    desired.forEach((p, i) => { const value = (i + 1) * OUTLINE_RANK_STEP; if (ranks[i] !== value) all.set(p, value); });
    return all;
  };
  let i = 0;
  while (i < n) {
    if (kept.has(i)) { i += 1; continue; }
    let j = i;
    while (j < n && !kept.has(j)) j += 1;
    const lo: number | null = i > 0 ? ranks[i - 1] ?? null : null; // i-1 is kept (or i === 0)
    const hi: number | null = j < n ? ranks[j] ?? null : null;
    const len = j - i;
    for (let k = 0; k < len; k += 1) {
      let value: number;
      if (lo === null && hi === null) value = (k + 1) * OUTLINE_RANK_STEP;
      else if (lo === null) value = hi! - (len - k) * OUTLINE_RANK_STEP;
      else if (hi === null) value = lo + (k + 1) * OUTLINE_RANK_STEP;
      else {
        const gap = (hi - lo) / (len + 1);
        if (!(gap > OUTLINE_MIN_RANK_GAP)) return renumber();
        value = lo + gap * (k + 1);
      }
      next.set(desired[i + k]!, value);
    }
    i = j;
  }
  return next;
}

// ----------------------------------------------------------------- ops -----

export type OutlineSectionId =
  | 'requirements'
  | 'pages'
  | 'flows'
  | 'sketches'
  | 'documents'
  | 'attachments'
  | 'assets'
  | 'other'
  | 'archive'
  | 'system';

export const OUTLINE_SECTION_ORDER: readonly OutlineSectionId[] = ['requirements', 'pages', 'flows', 'sketches', 'documents', 'attachments', 'assets', 'other', 'archive', 'system'];

export type OutlineOp =
  | { op: 'pin'; path: string; value: boolean }
  | { op: 'archive'; path: string; value: boolean }
  | { op: 'set'; path: string; title?: string | null; group?: string | null; note?: string | null }
  /** The file was renamed (through the file API): its curation follows. */
  | { op: 'move'; from: string; to: string }
  /** A folder was renamed: the curation of every file inside follows. */
  | { op: 'moveFolder'; from: string; to: string }
  /** `paths` = the section's top-level items in the order wanted. */
  | { op: 'reorder'; section: OutlineSectionId; paths: string[] };

export interface ProjectOutlineOpsRequest {
  ops: OutlineOp[];
}

export const OUTLINE_ERROR_CODES = ['OUTLINE_BAD_OP', 'OUTLINE_PATH_UNKNOWN', 'OUTLINE_READ_ONLY'] as const;
export type OutlineErrorCode = typeof OUTLINE_ERROR_CODES[number];

export class OutlineOpError extends Error {
  constructor(readonly code: OutlineErrorCode, message: string) { super(message); }
}

/** Shape check for a request body; throws `OUTLINE_BAD_OP`. */
export function parseOutlineOps(body: unknown): OutlineOp[] {
  const ops = (body as { ops?: unknown } | null)?.ops;
  if (!Array.isArray(ops) || ops.length === 0) throw new OutlineOpError('OUTLINE_BAD_OP', 'ops must be a non-empty array');
  if (ops.length > OUTLINE_LIMITS.opsPerRequest) throw new OutlineOpError('OUTLINE_BAD_OP', `at most ${OUTLINE_LIMITS.opsPerRequest} ops per request`);
  const path = (v: unknown, field: string): string => {
    if (typeof v !== 'string' || !v || v.length > 1024 || v.startsWith('/') || v.split('/').some((s) => s === '..' || s === '')) {
      throw new OutlineOpError('OUTLINE_BAD_OP', `${field} must be a project file path`);
    }
    return v;
  };
  const optText = (v: unknown, field: string, max: number): string | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (typeof v !== 'string' || v.length > max) throw new OutlineOpError('OUTLINE_BAD_OP', `${field} must be a string of at most ${max} characters`);
    return v;
  };
  return ops.map((raw): OutlineOp => {
    const o = (raw ?? {}) as Record<string, unknown>;
    switch (o.op) {
      case 'pin':
      case 'archive':
        if (typeof o.value !== 'boolean') throw new OutlineOpError('OUTLINE_BAD_OP', `${o.op}.value must be a boolean`);
        return { op: o.op, path: path(o.path, 'path'), value: o.value };
      case 'set': {
        const title = optText(o.title, 'title', OUTLINE_LIMITS.titleChars);
        const group = optText(o.group, 'group', OUTLINE_LIMITS.groupChars);
        const note = optText(o.note, 'note', OUTLINE_LIMITS.noteChars);
        if (title === undefined && group === undefined && note === undefined) throw new OutlineOpError('OUTLINE_BAD_OP', 'set needs title, group or note');
        return { op: 'set', path: path(o.path, 'path'), ...(title !== undefined ? { title } : {}), ...(group !== undefined ? { group } : {}), ...(note !== undefined ? { note } : {}) };
      }
      case 'move':
      case 'moveFolder':
        return { op: o.op, from: path(o.from, 'from'), to: path(o.to, 'to') };
      case 'reorder': {
        if (typeof o.section !== 'string' || !(OUTLINE_SECTION_ORDER as readonly string[]).includes(o.section)) throw new OutlineOpError('OUTLINE_BAD_OP', 'reorder.section is not an outline section');
        if (!Array.isArray(o.paths) || o.paths.length === 0 || o.paths.length > OUTLINE_LIMITS.reorderPaths) throw new OutlineOpError('OUTLINE_BAD_OP', 'reorder.paths must be a non-empty array');
        const paths = o.paths.map((p, i) => path(p, `paths[${i}]`));
        if (new Set(paths).size !== paths.length) throw new OutlineOpError('OUTLINE_BAD_OP', 'reorder.paths repeats a path');
        return { op: 'reorder', section: o.section as OutlineSectionId, paths };
      }
      default:
        throw new OutlineOpError('OUTLINE_BAD_OP', 'unknown op');
    }
  });
}

/**
 * Ops → field writes against the folded state (stale paths included, so a
 * `move` after a rename finds the old curation). Every named path must be
 * listed, except a `move`'s old path and a `moveFolder`'s paths. All writes of
 * one call share `t` and `i`. Returns the writes and the state after them.
 */
export function outlineOpsToWrites(state: ReadonlyMap<string, OutlineEntry>, ops: readonly OutlineOp[], ctx: { listed: ReadonlySet<string>; t: number; i: string }): {
  writes: OutlineWrite[];
  next: Map<string, OutlineEntry>;
} {
  const next = new Map(state);
  const writes: OutlineWrite[] = [];
  const known = (p: string) => {
    if (!ctx.listed.has(p)) throw new OutlineOpError('OUTLINE_PATH_UNKNOWN', `${p} is not a file of this project`);
  };
  const set = (p: string, f: OutlineField, x: unknown) => {
    const current = next.get(p) ?? blankEntry(p);
    if ((current as unknown as Record<string, unknown>)[f] === x) return;
    const updated = { ...current, [f]: x } as OutlineEntry;
    if (isEmptyOutlineEntry(updated)) next.delete(p); else next.set(p, updated);
    writes.push({ p, f, x, t: ctx.t, i: ctx.i });
  };
  const move = (from: string, to: string) => {
    const moved = next.get(from);
    if (!moved || from === to) return;
    for (const f of OUTLINE_FIELDS) {
      const value = (moved as unknown as Record<string, unknown>)[f];
      const blank = (blankEntry(from) as unknown as Record<string, unknown>)[f];
      if (value === blank) continue;
      set(to, f, value);
      set(from, f, blank);
    }
  };
  for (const op of ops) {
    switch (op.op) {
      case 'pin': known(op.path); set(op.path, 'pinned', op.value); break;
      case 'archive': known(op.path); set(op.path, 'archived', op.value); break;
      case 'set':
        known(op.path);
        if (op.title !== undefined) set(op.path, 'title', str(op.title, OUTLINE_LIMITS.titleChars));
        if (op.group !== undefined) set(op.path, 'group', str(op.group, OUTLINE_LIMITS.groupChars));
        if (op.note !== undefined) set(op.path, 'note', str(op.note, OUTLINE_LIMITS.noteChars));
        break;
      case 'move': known(op.to); move(op.from, op.to); break;
      case 'moveFolder': {
        const from = op.from.replace(/\/+$/, ''), to = op.to.replace(/\/+$/, '');
        for (const p of Array.from(next.keys())) {
          if (!p.startsWith(`${from}/`)) continue;
          const target = `${to}${p.slice(from.length)}`;
          if (ctx.listed.has(target)) move(p, target);
        }
        break;
      }
      case 'reorder': {
        for (const p of op.paths) known(p);
        const ranks = rerankSection(op.paths, new Map(op.paths.map((p) => [p, next.get(p)?.rank ?? null])));
        for (const [p, rank] of ranks) set(p, 'rank', rank);
        break;
      }
    }
  }
  return { writes, next };
}

/** Collapses a batch's writes to the last write per (path, field), keeping order. */
export function compactOutlineWrites(writes: readonly OutlineWrite[]): OutlineWrite[] {
  const last = new Map<string, number>();
  writes.forEach((w, idx) => last.set(`${w.p}\u0000${w.f}`, idx));
  return writes.filter((w, idx) => last.get(`${w.p}\u0000${w.f}`) === idx);
}

// --------------------------------------------------------------- build -----

/** Derived facts the daemon adds at read time (cheap reads of existing data). */
export interface OutlineFacts {
  /** Requirements page link per page (`designedFrom` vs the current confirmed version). */
  pageLinks?: ReadonlyMap<string, RequirementsPageLinkState>;
  /** Unresolved review annotations per file. */
  /** Per-page annotation counts (`summarizeAnnotationPages`, the shared aggregate). */
  annotations?: ReadonlyMap<string, Omit<AnnotationPageCounts, 'filePath'>>;
}

export interface OutlineItem {
  path: string;
  name: string;
  kind: OutlineKind;
  section: OutlineSectionId;
  /** Shown under this item (variants under their page, versions under the draft, an export under its sketch). */
  parent: string | null;
  children: string[];
  pinned: boolean;
  archived: boolean;
  rank: number | null;
  title: string | null;
  group: string | null;
  note: string | null;
  feature: string | null;
  fileKind: ProjectFileKind;
  size: number;
  mtime: number;
  requirementsLink: RequirementsPageLinkState | null;
  /** Unresolved review annotations (`unresolvedAnnotationCount`). */
  openAnnotations: number;
  /** Of those, sent and waiting for review (待复核). */
  annotationsNeedingReview: number;
}

export interface OutlineSection {
  id: OutlineSectionId;
  /** Top-level items in display order. */
  items: string[];
}

export interface ProjectOutlineRequirementsSummary {
  status: RequirementsDocStatus;
  current: number | null;
  pending: number | null;
}

export interface ProjectOutlineResponse {
  schema: typeof OUTLINE_SCHEMA_VERSION;
  items: OutlineItem[];
  /** Every section in `OUTLINE_SECTION_ORDER`, empty ones included. */
  sections: OutlineSection[];
  requirements: ProjectOutlineRequirementsSummary | null;
  /** False when curation cannot be saved here (an imported folder). */
  writable: boolean;
}

const SECTION_OF_KIND: Record<OutlineKind, OutlineSectionId> = {
  requirements: 'requirements',
  page: 'pages',
  variant: 'pages',
  flow: 'flows',
  sketch: 'sketches',
  document: 'documents',
  attachment: 'attachments',
  asset: 'assets',
  other: 'other',
  system: 'system',
};

const collator = typeof Intl !== 'undefined' ? new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }) : null;
export function compareOutlinePaths(a: string, b: string): number {
  return collator ? collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0) : a < b ? -1 : a > b ? 1 : 0;
}

/** Pinned first, then rank (unranked last), then natural path order. */
export function compareOutlineItems(a: Pick<OutlineItem, 'pinned' | 'rank' | 'path'>, b: Pick<OutlineItem, 'pinned' | 'rank' | 'path'>): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.rank !== null || b.rank !== null) {
    if (a.rank === null) return 1;
    if (b.rank === null) return -1;
    if (a.rank !== b.rank) return a.rank - b.rank;
  }
  return compareOutlinePaths(a.path, b.path);
}

/**
 * Listing + curation + facts → the outline. Archived files go to `archive`
 * (system files stay in `system`); children follow their parent.
 */
export function buildProjectOutline(
  files: readonly (OutlineClassifiableFile & Partial<Pick<ProjectFile, 'size' | 'mtime'>>)[],
  entries: ReadonlyMap<string, OutlineEntry>,
  facts: OutlineFacts = {},
): { items: OutlineItem[]; sections: OutlineSection[] } {
  const classified = classifyProjectFiles(files);
  const byPath = new Map<string, OutlineItem>();
  for (const file of files) {
    const c = classified.get(file.name);
    if (!c) continue;
    const entry = entries.get(file.name);
    const archived = entry?.archived === true && c.kind !== 'system';
    byPath.set(file.name, {
      path: file.name,
      name: file.name.slice(file.name.lastIndexOf('/') + 1),
      kind: c.kind,
      section: archived ? 'archive' : SECTION_OF_KIND[c.kind],
      parent: c.parent,
      children: [],
      pinned: entry?.pinned === true,
      archived,
      rank: entry?.rank ?? null,
      title: entry?.title ?? null,
      group: entry?.group ?? null,
      note: entry?.note ?? null,
      feature: entry?.feature ?? null,
      fileKind: file.kind,
      size: typeof file.size === 'number' ? file.size : 0,
      mtime: typeof file.mtime === 'number' ? file.mtime : 0,
      requirementsLink: facts.pageLinks?.get(file.name) ?? null,
      openAnnotations: (() => { const c = facts.annotations?.get(file.name); return c ? unresolvedAnnotationCount(c) : 0; })(),
      annotationsNeedingReview: facts.annotations?.get(file.name)?.needsReview ?? 0,
    });
  }
  // A child (variant, confirmed version, sketch export) always sits under its
  // parent and goes where the parent goes — archiving a page archives its
  // variants; only a child whose parent is not listed stands on its own.
  for (const item of byPath.values()) {
    if (item.parent === null) continue;
    const parent = byPath.get(item.parent);
    if (!parent) { item.parent = null; continue; }
    item.section = parent.section;
    item.archived = parent.archived;
  }
  for (const item of byPath.values()) if (item.parent) byPath.get(item.parent)!.children.push(item.path);
  const items = Array.from(byPath.values()).sort(compareOutlineItems);
  for (const item of items) item.children.sort((a, b) => compareOutlineItems(byPath.get(a)!, byPath.get(b)!));
  const sections = OUTLINE_SECTION_ORDER.map((id): OutlineSection => ({ id, items: items.filter((i) => i.section === id && i.parent === null).map((i) => i.path) }));
  return { items, sections };
}

/** Case-insensitive name / title / path match, for the outline search. */
export function outlineItemMatches(item: Pick<OutlineItem, 'path' | 'title' | 'group' | 'note'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [item.path, item.title, item.group, item.note].some((v) => typeof v === 'string' && v.toLowerCase().includes(q));
}
