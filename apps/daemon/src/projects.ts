// @ts-nocheck
// Project files registry. Each project is a folder under
// <projectRoot>/.od/projects/<projectId>/. The frontend's project list
// (localStorage) carries metadata; this module is the single owner of the
// on-disk content (HTML artifacts, sketches, uploaded images, pasted text).
//
// All paths flowing in from HTTP handlers are validated against the project
// directory to prevent path traversal — see resolveSafe().

import { constants as fsConstants, createReadStream, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import JSZip from 'jszip';
import {
  DESIGN_HANDOFF_FILENAME,
  DESIGN_MANIFEST_FILENAME,
  SPEC_DOC_SKILL_ID,
  buildDesignHandoffContent,
  buildDesignManifestContent,
  designFileMap,
  isFlowInternalFilePath,
  isFrameWrapperHtmlFile,
} from '@open-design/contracts';
import {
  inferLegacyManifest,
  parsePersistedManifest,
  validateArtifactManifestInput,
} from './artifacts/manifest.js';
import {
  ArtifactRegressionError,
  STUB_GUARDED_MANIFEST_KINDS,
  evaluateArtifactStubGuard,
  readArtifactStubGuardConfigFromEnv,
} from './artifacts/stub-guard.js';
import {
  assertArtifactPublicationAllowed,
  isPublicationGuardedArtifactKind,
} from './artifacts/publication-guard.js';
import { normalizeArtifactRuntimeImports } from './artifacts/runtime-compat.js';
import { DAEMON_STAGING_FILE_PREFIX, RESERVED_PROJECT_FILE_SEGMENTS, ignoredDirScopeFor, isIgnoredProjectDirName } from './project-ignored-dirs.js';
import { createLimiter, type Limiter } from './fs-scan-cache.js';
import {
  isSandboxImportedProjectRootAllowed,
  isSandboxModeEnabled,
  SANDBOX_IMPORTED_PROJECT_UNAVAILABLE_MESSAGE,
} from './sandbox-mode.js';
import { isOrchestratorScratchWorkspace } from './workspace-contract.js';

const FORBIDDEN_SEGMENT = /^$|^\.\.?$/;
// `.git` is F13e project version history (daemon-owned, in-tree). Keeping it
// reserved makes `/raw/.git/HEAD` a 404 and `POST /files` on `.git/*` a 400.
// `.od-clone.json` is F14c per-user clone state (daemon-owned, in the work tree).
// `od-spec` is H4's draft/outdated-cache directory: the model writes the draft
// there from its cwd, the daemon reads it; no file API or materializer touches it.
/** In-process capability; JSON requests and agent file mutations cannot carry it. */
export const FLOW_INTERNAL_ACCESS = Symbol('project-flow-internal-access');
export interface FlowInternalAccessOptions { [FLOW_INTERNAL_ACCESS]?: boolean }
export interface ProjectFileWriteOptions extends FlowInternalAccessOptions {
  overwrite?: boolean;
  artifactManifest?: unknown;
  actor?: { hubUserId: string } | null;
  expectedContentHash?: string | null;
  beforeCommit?: () => Promise<void>;
  assertCurrent?: () => void;
  conditionalWrites?: Array<{ name: string; body: Buffer | string; expectedContentHash: string | null; allowIdentical?: boolean }>;
  guardContents?: Array<{ name: string; hash: string | null }>;
}

/** Explicit files owned by Flow, shared by its writer, history staging and every change list (one source in contracts). */
export { isFlowInternalFilePath };
export const RUN_ARTIFACT_RECONCILE_MTIME_GRACE_MS = 1000;
// Matches the bounded prototype/specification HTML accepted by project Flow.
const HTML_ARTIFACT_SEMANTIC_MAX_BYTES = 2 * 1024 * 1024;
export const projectFileRenameTestHooks = {
  beforeCommit: null as null | ((paths: { source: string; target: string }) => Promise<void> | void),
};
export const projectFileWriteTestHooks = {
  afterCommit: null as null | ((write: { safeName: string; target: string; body: Buffer | string }) => Promise<void> | void),
};

function createLazyArchiveFileStream(filePath: string): Readable {
  return Readable.from((async function* readFileChunks() {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const source = createReadStream(filePath, {
      flags: fsConstants.O_RDONLY | noFollow,
    });
    for await (const chunk of source) yield chunk;
  })());
}

export function isRunTouchedProjectFile(fileMtimeMs, runStartTimeMs) {
  if (!Number.isFinite(fileMtimeMs) || !Number.isFinite(runStartTimeMs)) return false;
  return fileMtimeMs + RUN_ARTIFACT_RECONCILE_MTIME_GRACE_MS >= runStartTimeMs;
}

function containsIgnoredProjectDirSegment(name: string): boolean {
  return name
    .split('/')
    .filter(Boolean)
    .some((segment) => isIgnoredProjectDirName(segment));
}

export function projectDir(projectsRoot, projectId) {
  if (!isSafeId(projectId)) throw new Error('invalid project id');
  return path.join(projectsRoot, projectId);
}

export class SandboxImportedProjectError extends Error {
  code = 'SANDBOX_IMPORTED_PROJECT_UNAVAILABLE';

  constructor() {
    super(SANDBOX_IMPORTED_PROJECT_UNAVAILABLE_MESSAGE);
    this.name = 'SandboxImportedProjectError';
  }
}

function hasExternalProjectRoot(metadata?) {
  if (typeof metadata?.baseDir !== 'string') return false;
  return path.isAbsolute(path.normalize(metadata.baseDir));
}

// For folder-imported projects (external baseDir) the file API resolves under
// the user's OWN directory, so a hidden path segment (.ssh, .aws, .gnupg, …)
// would let read/write/delete/rename/folder ops reach credential dotfiles that
// live outside the app's managed data. Reject hidden segments for every such
// operation — the single choke point every project file/folder mutation and
// read funnels through — mirroring the rule buildBatchArchive already enforces
// for exports. Managed projects (under PROJECTS_DIR, no external baseDir) are
// unaffected. Callers pass the raw request name; we normalize before checking.
export function assertVisibleForImportedProject(name, metadata?) {
  if (!hasExternalProjectRoot(metadata)) return;
  const segments = String(name ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.some((segment) => segment.startsWith('.'))) {
    throw new Error('hidden path segments are not accessible in imported folders');
  }
}

export function assertSandboxProjectRootAvailable(metadata?) {
  if (
    isSandboxModeEnabled(process.env) &&
    hasExternalProjectRoot(metadata) &&
    !isOrchestratorScratchWorkspace(metadata) &&
    !isSandboxImportedProjectRootAllowed(metadata.baseDir)
  ) {
    throw new SandboxImportedProjectError();
  }
}

function usesExternalProjectRoot(metadata?) {
  if (!hasExternalProjectRoot(metadata)) return false;
  if (isOrchestratorScratchWorkspace(metadata)) return true;
  if (!isSandboxModeEnabled(process.env)) return true;
  return isSandboxImportedProjectRootAllowed(metadata.baseDir);
}

// F14c — GitLab-backed projects resolve to the REQUESTER's clone under the
// daemon data root. `projects.ts` knows no data root: `server.ts` installs the
// hook once (multi-user only) with the resolved `RUNTIME_DATA_DIR`. Uninstalled
// (single-user) → 409; installed with no actor → 403. Pure path math (D4).
export class ProjectDirError extends Error {
  code: string;
  status: number;
  constructor(code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE' | 'GITLAB_ACTOR_REQUIRED', status: number, message: string) {
    super(message);
    this.name = 'ProjectDirError';
    this.code = code;
    this.status = status;
  }
}

export interface ResolveProjectDirOptions {
  allowUnavailableSandboxImportedProject?: boolean;
  /** F14c: requester. Required for GitLab-backed projects; ignored otherwise. */
  actor?: { hubUserId: string } | null;
}

export function isGitLabBacked(metadata?): boolean {
  const g = metadata?.gitlab;
  return Boolean(g) && typeof g === 'object' && g.provider === 'gitlab' && typeof g.pathWithNamespace === 'string';
}

type GitLabCloneDirHook = (projectId: string, actor: { hubUserId: string } | null | undefined) => string;
let gitLabCloneDir: GitLabCloneDirHook = () => {
  throw new ProjectDirError('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 409, 'GitLab projects need a multi-user daemon');
};

/** Installed once by `server.ts` when `multiUser`; `cloneRootFor` derives `users/<hubUserId>/clones/<projectId>`. */
export function installGitLabCloneResolver(hook: GitLabCloneDirHook): void {
  gitLabCloneDir = (projectId, actor) => {
    if (!actor || typeof actor.hubUserId !== 'string' || actor.hubUserId.length === 0) {
      throw new ProjectDirError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in user');
    }
    return hook(projectId, actor);
  };
}

/** Test seam: back to the uninstalled (single-user) hook. */
export function __resetGitLabCloneResolverForTests(): void {
  gitLabCloneDir = () => {
    throw new ProjectDirError('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 409, 'GitLab projects need a multi-user daemon');
  };
}

// Returns the folder a project's files live in. For git-linked projects
// (metadata.baseDir set), this is the user's own folder. For GitLab-backed
// projects (metadata.gitlab), the requester's clone (F14c; last branch so
// every other project kind is byte-identical). Otherwise the standard
// computed path under projectsRoot.
export function resolveProjectDir(projectsRoot, projectId, metadata?, opts: ResolveProjectDirOptions = {}) {
  if (!opts.allowUnavailableSandboxImportedProject) {
    assertSandboxProjectRootAvailable(metadata);
  }
  if (usesExternalProjectRoot(metadata)) {
    return path.normalize(metadata.baseDir);
  }
  if (!isSafeId(projectId)) throw new Error('invalid project id');
  if (isGitLabBacked(metadata)) return gitLabCloneDir(projectId, opts.actor);
  return path.join(projectsRoot, projectId);
}

/** `{ actor }` slice of a file-op options object (F14c call-site threading). */
function dirOpts(opts?): ResolveProjectDirOptions {
  const actor = opts?.actor;
  return actor === undefined ? {} : { actor };
}

export async function ensureProject(projectsRoot, projectId, metadata?, opts: ResolveProjectDirOptions = {}) {
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, opts);
  // Git-linked folders already exist; skip mkdir to avoid side-effects.
  // GitLab clones: the work tree only (never the git dir; no fetch — I8).
  if (!usesExternalProjectRoot(metadata)) {
    await mkdir(dir, { recursive: true });
  }
  return dir;
}

/** At most this many hidden directories are named back to the file list (#70). */
export const MAX_REPORTED_IGNORED_DIRECTORIES = 20;

export async function listFiles(projectsRoot, projectId, opts: any = {}) {
  const metadata = opts?.metadata;
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const out = [];
  // Skip generated dependency/build trees for all project roots. Standard OD
  // projects can contain framework installs too; surfacing package HTML like
  // node_modules/tslib/*.html as artifacts produces blank previews. An
  // imported folder also hides `vendor/` (#70: a managed or GitLab project
  // lists it, versions it and shares it).
  const scope = ignoredDirScopeFor(metadata);
  const hidden = opts.ignoredDirectories;
  await collectFiles(dir, '', out, (name, rel) => {
    if (!isIgnoredProjectDirName(name, scope)) return false;
    // Only ordinary user directories are named back; a daemon-reserved tree
    // (`od-flow`, `od-spec`, …) never surfaces through the file API.
    if (hidden && hidden.length < MAX_REPORTED_IGNORED_DIRECTORIES && !RESERVED_PROJECT_FILE_SEGMENTS.has(name)) hidden.push(rel);
    return true;
  }, dir, createLimiter(LIST_FILES_CONCURRENCY));
  // Newest first — matches the visual order users expect after generating.
  out.sort((a, b) => b.mtime - a.mtime);
  const since = Number(opts.since);
  if (Number.isFinite(since) && since > 0) {
    return out.filter((f) => Number(f.mtime) > since);
  }
  return out;
}

export async function listProjectFolders(projectsRoot, projectId, opts = {}) {
  const metadata = opts?.metadata;
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const out = [];
  const scope = ignoredDirScopeFor(metadata);
  await collectFolders(dir, '', out, (name) => isIgnoredProjectDirName(name, scope));
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

async function collectFolders(dir, relDir, out, shouldSkipDir?: (name: string) => boolean) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('.')) continue;
    if (shouldSkipDir?.(e.name)) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    let st;
    try {
      st = await stat(full);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    out.push({
      name: rel,
      path: rel,
      type: 'dir',
      size: 0,
      mtime: st.mtimeMs,
    });
    await collectFolders(full, rel, out, shouldSkipDir);
  }
}

export async function createProjectFolder(projectsRoot, projectId, name, metadata?, opts?) {
  assertVisibleForImportedProject(name, metadata);
  const dir = await ensureProject(projectsRoot, projectId, metadata, dirOpts(opts));
  const safeName = sanitizePath(name);
  const target = await resolveSafeReal(dir, safeName);
  await mkdir(target, { recursive: true });
  const st = await stat(target);
  if (!st.isDirectory()) {
    const err = new Error('target path is not a folder');
    err.code = 'ENOTDIR';
    throw err;
  }
  return {
    name: safeName,
    path: safeName,
    type: 'dir',
    size: 0,
    mtime: st.mtimeMs,
  };
}

// Resolve (and create) a subdirectory under a project root, confined to the
// project sandbox. Returns the absolute directory plus the sanitized,
// forward-slash relative path ('' when no subdir was requested). Used by the
// upload route so attachments dropped/picked while viewing a folder land in
// that folder instead of the project root.
export async function ensureProjectSubdir(projectsRoot, projectId, subdir, metadata?, opts?) {
  const dir = await ensureProject(projectsRoot, projectId, metadata, dirOpts(opts));
  const raw = typeof subdir === 'string' ? subdir.trim() : '';
  if (!raw) return { absDir: dir, relDir: '' };
  const relDir = sanitizePath(raw);
  const target = await resolveSafeReal(dir, relDir);
  await mkdir(target, { recursive: true });
  return { absDir: target, relDir };
}

// Recursively delete a folder (and everything under it) within the project
// sandbox. Refuses to delete the project root itself. resolveSafeReal confines
// the target to the project tree even across descendant symlinks.
export async function deleteProjectFolder(projectsRoot, projectId, name, metadata?, opts?) {
  assertVisibleForImportedProject(name, metadata);
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const safeName = sanitizePath(name);
  const target = await resolveSafeReal(dir, safeName);
  const dirReal = await realpath(dir).catch(() => dir);
  if (target === dirReal) {
    const err = new Error('cannot delete project root');
    err.code = 'EINVAL';
    throw err;
  }
  const st = await stat(target);
  if (!st.isDirectory()) {
    const err = new Error('target is not a folder');
    err.code = 'ENOTDIR';
    throw err;
  }
  await rm(target, { recursive: true, force: true });
}

// Best-effort entry-file detector — looks for index.html at the root,
// then any *.html file. Returns null if nothing obvious is found, in
// which case the project simply opens to the file panel with no
// auto-selected tab.
export async function detectEntryFile(dir: string): Promise<string | null> {
  try {
    await stat(path.join(dir, 'index.html'));
    return 'index.html';
  } catch { /* not found */ }
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const htmlFile = entries.find((e) => e.isFile() && /\.html?$/i.test(e.name));
    if (htmlFile) return htmlFile.name;
  } catch { /* ignore */ }
  return null;
}

async function collectFiles(dir, relDir, out, shouldSkipDir?: (name: string, rel: string) => boolean, projectRoot = dir, limit: Limiter = createLimiter(LIST_FILES_CONCURRENCY)) {
  let entries = [];
  try {
    entries = await limit(() => readdir(dir, { withFileTypes: true }));
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  // Sibling `<name>.artifact.json` sidecars are already in this listing, so a
  // file without one never pays a failed read for it.
  const names = new Set(entries.map((e) => e.name));
  // Each entry yields its own ordered slice; flattening them in listing order
  // keeps the output identical to the old depth-first walk while the stat and
  // sidecar reads of one directory run concurrently instead of one by one.
  // One limiter per listing, shared down the recursion: at most
  // LIST_FILES_CONCURRENCY fs operations are in flight for the whole walk,
  // however deep the tree (a per-level limit would multiply by depth).
  const slices = await Promise.all(entries.map(async (e) => {
    const slice = [];
    if (e.name.startsWith('.')) return slice;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (shouldSkipDir?.(e.name, rel)) return slice;
      await collectFiles(full, rel, slice, shouldSkipDir, projectRoot, limit);
      return slice;
    }
    if (!e.isFile()) return slice;
    if (e.name.endsWith('.artifact.json')) return slice;
    let st;
    let manifest;
    try {
      [st, manifest] = await limit(async () => [
        await stat(full),
        await readManifestForPath(projectRoot, rel, names.has(artifactManifestNameFor(e.name))),
      ]);
    } catch (err) {
      if (err && err.code === 'ENOENT') return slice;
      throw err;
    }
    slice.push({
      name: rel,
      path: rel,
      localPath: path.resolve(full),
      type: 'file',
      size: st.size,
      mtime: st.mtimeMs,
      kind: kindFor(rel),
      mime: mimeFor(rel),
      artifactKind: manifest?.kind,
      artifactManifest: manifest,
    });
    return slice;
  }));
  for (const slice of slices) {
    for (const item of slice) out.push(item);
  }
}

const LIST_FILES_CONCURRENCY = 8;

// Build a ZIP of every file under the project directory (or under `root`,
// if it points at a subdirectory). Mirrors listFiles' filtering — dotfiles
// and `.artifact.json` sidecars are excluded — so the archive matches what
// the user sees in the file panel. Used by the "Download as .zip" share
// menu item, which exports the user's actual project tree (e.g. the
// uploaded `ui-design/` folder), not just the rendered HTML.
export async function buildProjectArchive(projectsRoot, projectId, root, metadata?) {
  const { stream, baseName } = await createProjectArchiveStream(
    projectsRoot,
    projectId,
    root,
    metadata,
  );
  return { buffer: await collectArchiveStream(stream), baseName };
}

// The HTTP export path uses this streaming form. Unlike buildProjectArchive's
// compatibility wrapper, it never holds every input file plus the finished ZIP
// in daemon memory at once. All paths are collected and validated before the
// first response byte is emitted, preserving the route's fail-before-download
// behavior for missing, empty, or unsafe roots.
export async function createProjectArchiveStream(projectsRoot, projectId, root, metadata?, opts?) {
  const projectRoot = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  let archiveRoot = projectRoot;
  let archiveBaseName = '';
  if (typeof root === 'string' && root.trim().length > 0) {
    // Use the symlink-aware resolver so that an imported folder containing
    // e.g. `docs -> /Users/me/.ssh` cannot exfiltrate via
    // GET /api/projects/:id/archive?root=docs. resolveSafe()'s string
    // prefix check would let the literal path stay under projectRoot, then
    // collectArchiveEntries() / readFile() would follow the symlink at
    // open() time and zip files outside the project tree.
    archiveRoot = await resolveSafeReal(projectRoot, root);
    archiveBaseName = path.basename(archiveRoot);
  }

  // Stat the archive root up-front so a missing/non-directory target gives a
  // clear ENOENT/ENOTDIR error. Without this the recursive walk swallows
  // ENOENT and we'd report the directory as "empty" instead — confusing if
  // the project (or a subdir) was deleted concurrently with the download.
  let rootStat;
  try {
    rootStat = await stat(archiveRoot);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const e = new Error('archive root does not exist');
      e.code = 'ENOENT';
      throw e;
    }
    throw err;
  }
  if (!rootStat.isDirectory()) {
    const err = new Error('archive root is not a directory');
    err.code = 'ENOTDIR';
    throw err;
  }

  const entries = [];
  await collectArchiveEntries(archiveRoot, '', entries, ignoredDirScopeFor(metadata));
  if (entries.length === 0) {
    const err = new Error('archive root is empty');
    err.code = 'ENOENT';
    throw err;
  }

  const zip = new JSZip();
  for (const entry of entries) {
    zip.file(entry.relPath, createLazyArchiveFileStream(entry.fullPath), {
      date: new Date(entry.mtime),
      binary: true,
    });
  }
  addDesignHandoff(zip, entries, archiveBaseName || path.basename(projectRoot), opts?.handoff);
  addDesignManifest(zip, entries, archiveBaseName || path.basename(projectRoot), opts?.handoff);
  // Level 6 is the zlib default — balances speed and ratio for typical
  // project trees (HTML/CSS/JS plus a handful of assets). Level 9 buys
  // <5% on already-compressed PNGs/fonts at 2-3× CPU; level 1 produces
  // noticeably larger archives. Revisit only if profiling says so.
  const stream = zip.generateNodeStream({
    type: 'nodebuffer',
    streamFiles: true,
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return { stream, baseName: archiveBaseName };
}

export async function buildBatchArchive(projectsRoot, projectId, fileNames, metadata?) {
  const { stream, baseName } = await createBatchArchiveStream(
    projectsRoot,
    projectId,
    fileNames,
    metadata,
  );
  return { buffer: await collectArchiveStream(stream), baseName };
}

export async function createBatchArchiveStream(projectsRoot, projectId, fileNames, metadata?, opts?) {
  const projectRoot = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const eligible = [];
  const rejected = [];

  for (const name of fileNames) {
    let filePath;
    try {
      filePath = resolveSafe(projectRoot, name);
    } catch (err) {
      rejected.push({ name, reason: `invalid path: ${err?.message || err}` });
      continue;
    }

    // Mirror the visible-file allowlist from collectFiles/collectArchiveEntries:
    // reject any hidden segment, .artifact.json sidecars, and symlinks at any
    // level of the path (not just the final basename).
    const relSegments = path.relative(projectRoot, filePath).split(path.sep);
    let hidden = false;
    for (const seg of relSegments) {
      if (seg.startsWith('.')) {
        hidden = true;
        break;
      }
    }
    if (hidden) {
      rejected.push({ name, reason: 'hidden segments are not eligible for archive' });
      continue;
    }
    if (path.basename(filePath).endsWith('.artifact.json')) {
      rejected.push({ name, reason: 'artifact sidecars are not eligible for archive' });
      continue;
    }

    // Walk each path segment from projectRoot to the target with lstat,
    // rejecting intermediate symlinks that could escape the project tree.
    let walk = projectRoot;
    let symlinkFound = false;
    for (const seg of relSegments) {
      walk = path.join(walk, seg);
      let segStat;
      try {
        segStat = await lstat(walk);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          rejected.push({ name, reason: `segment not found: ${seg}` });
          break;
        }
        throw err;
      }
      if (segStat.isSymbolicLink()) {
        symlinkFound = true;
        break;
      }
    }
    if (symlinkFound) {
      rejected.push({ name, reason: 'symlinks are not eligible for archive' });
      continue;
    }
    if (rejected.length > 0 && rejected[rejected.length - 1].name === name) continue;

    // Final stat on the resolved path (guards against TOCTOU between segment
    // walk and read, and catches non-regular files).
    let st;
    try {
      st = await lstat(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        rejected.push({ name, reason: 'file not found' });
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      rejected.push({ name, reason: 'symlinks are not eligible for archive' });
      continue;
    }
    if (!st.isFile()) {
      rejected.push({ name, reason: 'not a regular file' });
      continue;
    }

    eligible.push({ name, filePath, mtime: st.mtimeMs });
  }

  // Fail-fast: any rejected entry means the request is invalid — mirror the
  // strict rejection semantics of the panel and full archive.
  if (rejected.length > 0) {
    const err = new Error(
      `${rejected.length} file(s) ineligible for archive: ${rejected.map((r) => r.name).join(', ')}`,
    );
    err.code = 'BAD_REQUEST';
    err.rejected = rejected;
    throw err;
  }

  if (eligible.length === 0) {
    const err = new Error('no files could be packed');
    err.code = 'ENOENT';
    throw err;
  }

  const zip = new JSZip();
  for (const entry of eligible) {
    zip.file(entry.name, createLazyArchiveFileStream(entry.filePath), {
      date: new Date(entry.mtime),
      binary: true,
    });
  }
  const stream = zip.generateNodeStream({
    type: 'nodebuffer',
    streamFiles: true,
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return { stream, baseName: '' };
}

async function collectArchiveStream(stream) {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.once('error', reject);
    stream.once('end', () => resolve(Buffer.concat(chunks)));
    stream.resume();
  });
}

async function collectArchiveEntries(dir, relDir, out, scope: 'managed' | 'imported' = 'imported') {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (!e.isDirectory() && !e.isFile()) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (isIgnoredProjectDirName(e.name, scope)) continue;
      await collectArchiveEntries(full, rel, out, scope);
      continue;
    }
    if (e.name.endsWith('.artifact.json')) continue;
    const st = await lstat(full);
    // A directory entry can be swapped for a symlink between readdir() and
    // metadata collection. Keep the archive allowlist fail-closed; the lazy
    // O_NOFOLLOW open below repeats the check when bytes are actually read.
    if (!st.isFile() || st.isSymbolicLink()) continue;
    out.push({ relPath: rel, fullPath: full, mtime: st.mtimeMs });
  }
}

function addDesignHandoff(zip, entries, projectLabel, handoff) {
  if (entries.some((entry) => entry.relPath === DESIGN_HANDOFF_FILENAME)) return;
  zip.file(DESIGN_HANDOFF_FILENAME, buildDesignHandoff(entries, projectLabel, handoff), {
    date: new Date(0),
    binary: false,
  });
}

function addDesignManifest(zip, entries, projectLabel, handoff) {
  if (entries.some((entry) => entry.relPath === DESIGN_MANIFEST_FILENAME)) return;
  zip.file(DESIGN_MANIFEST_FILENAME, buildDesignManifest(entries, projectLabel, handoff), {
    date: new Date(0),
    binary: false,
  });
}

// `DESIGN-HANDOFF.md` / `DESIGN-MANIFEST.json` come from the one renderer in
// `@open-design/contracts` (H6); `handoff` carries the design-system facts the
// archive route resolves before streaming.
function projectFileMap(entries) {
  const files = entries.map((entry) => entry.relPath).sort((a, b) => a.localeCompare(b));
  return designFileMap(archiveEntryFile(files), files);
}

function archiveEntryFile(files: string[]): string {
  const htmlFiles = files.filter((name) => /\.html?$/i.test(name));
  const screenHtmlFiles = htmlFiles.filter((name) => !isFrameWrapperHtmlFile(name));
  return screenHtmlFiles.find((name) => /(^|\/)index\.html$/i.test(name))
    || screenHtmlFiles[0]
    || htmlFiles.find((name) => /(^|\/)index\.html$/i.test(name))
    || htmlFiles[0]
    || files[0]
    || 'index.html';
}

function buildDesignManifest(entries, projectLabel, handoff) {
  const { files, entryFile } = projectFileMap(entries);
  return buildDesignManifestContent({ title: projectLabel || 'Design Loom project', entryFile, files, ...(handoff ? { handoff } : {}) });
}

function buildDesignHandoff(entries, projectLabel, handoff) {
  const { files, entryFile } = projectFileMap(entries);
  return buildDesignHandoffContent({ title: projectLabel || 'Design Loom project', entryFile, files, ...(handoff ? { handoff } : {}) });
}

export async function readProjectFile(projectsRoot, projectId, name, metadata?, opts?) {
  assertVisibleForImportedProject(name, metadata);
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const file = await resolveSafeReal(dir, name, opts);
  const buf = await readFile(file);
  const st = await stat(file);
  const rootReal = await realpath(dir).catch(() => dir);
  const rel = toProjectPath(path.relative(rootReal, file));
  const manifest = await readManifestForPath(dir, rel);
  return {
    buffer: buf,
    name: rel,
    path: rel,
    size: st.size,
    mtime: st.mtimeMs,
    mime: mimeFor(rel),
    kind: kindFor(rel),
    artifactKind: manifest?.kind,
    artifactManifest: manifest,
  };
}

// Like readProjectFile but skips loading the file content into memory.
// Used by the media streaming endpoint so large video files are never buffered.
export async function resolveProjectFilePath(projectsRoot, projectId, name, metadata?, opts?) {
  assertVisibleForImportedProject(name, metadata);
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const file = await resolveSafeReal(dir, name, opts);
  const st = await stat(file);
  const rootReal = await realpath(dir).catch(() => dir);
  const rel = toProjectPath(path.relative(rootReal, file));
  return {
    filePath: file,
    name: rel,
    size: st.size,
    mtime: st.mtimeMs,
    mime: mimeFor(rel),
    kind: kindFor(rel),
  };
}

export async function writeProjectFile(
  projectsRoot,
  projectId,
  name,
  body,
  {
    overwrite = true,
    artifactManifest = null,
    actor = undefined as { hubUserId: string } | null | undefined,
    expectedContentHash = undefined as string | null | undefined,
    beforeCommit = undefined as (() => Promise<void>) | undefined,
    assertCurrent = undefined as (() => void) | undefined,
    conditionalWrites = [] as Array<{ name: string; body: Buffer | string; expectedContentHash: string | null; allowIdentical?: boolean }>,
    guardContents = [] as Array<{ name: string; hash: string | null }>,
    [FLOW_INTERNAL_ACCESS]: flowInternalAccess = false,
  }: ProjectFileWriteOptions = {},
  metadata?,
) {
  assertVisibleForImportedProject(name, metadata);
  const dir = await ensureProject(projectsRoot, projectId, metadata, dirOpts({ actor }));
  const pathOptions = { [FLOW_INTERNAL_ACCESS]: flowInternalAccess === true };
  const safeName = sanitizePath(name, pathOptions);
  const target = await resolveSafeReal(dir, safeName, pathOptions);
  body = normalizeArtifactRuntimeImports(safeName, body);
  if (!overwrite) {
    try {
      await stat(target);
      const err = new Error('file already exists');
      err.code = 'EEXIST';
      throw err;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }
  await mkdir(path.dirname(target), { recursive: true });
  let stubGuardWarning = null;
  let validatedManifest = null;
  if (artifactManifest && typeof artifactManifest === 'object') {
    const validated = validateArtifactManifestInput(artifactManifest, safeName);
    if (validated.ok && validated.value) {
      validatedManifest = validated.value;
      // Publication guard: HTML/deck artifacts that still contain template
      // placeholders (e.g. pitch-deck `Name to confirm`, `$X.XM`) must not
      // land as published files. Runs at the write boundary so it covers
      // every artifact that flows through writeProjectFile, regardless of
      // which agent/atom produced the body. Throws
      // ArtifactPublicationBlockedError which the route layer maps to 422.
      if (isPublicationGuardedArtifactKind(validatedManifest.kind)) {
        assertArtifactPublicationAllowed(body);
      }
      const identifier = typeof validatedManifest.metadata?.identifier === 'string'
        ? validatedManifest.metadata.identifier
        : '';
      // Stub-guard applies to HTML-rendered manifest kinds (html, deck).
      // Other kinds (markdown, svg, code-snippet) can legitimately be small
      // and are skipped.
      if (identifier.length > 0 && STUB_GUARDED_MANIFEST_KINDS.has(validatedManifest.kind)) {
        // Scan the directory the new file actually lands in, not the project
        // root — writeProjectFile accepts nested paths like reports/X.html
        // and a root-only scan would miss prior siblings in subdirectories.
        const guard = await evaluateArtifactStubGuard({
          scanDir: path.dirname(target),
          identifier,
          newSize: Buffer.byteLength(body),
          config: readArtifactStubGuardConfigFromEnv(),
        });
        if ((guard.outcome === 'reject' || guard.outcome === 'warn') && guard.warning) {
          // Operator-visible signal regardless of mode, so on-call can see
          // how often the guard fires without combing through 422s.
          console.warn(
            `[stub-guard] ${guard.outcome} identifier=${guard.warning.identifier} ` +
              `newSize=${guard.warning.newSize} priorSize=${guard.warning.priorSize} ` +
              `priorName=${guard.warning.priorName} project=${projectId}`,
          );
        }
        if (guard.outcome === 'reject' && guard.warning) {
          throw new ArtifactRegressionError(guard.warning.message, {
            identifier: guard.warning.identifier,
            newSize: guard.warning.newSize,
            priorSize: guard.warning.priorSize,
            priorName: guard.warning.priorName,
          });
        }
        if (guard.outcome === 'warn' && guard.warning) {
          stubGuardWarning = guard.warning;
        }
      }
    }
  }
  if (expectedContentHash === undefined) {
    await writeFile(target, body);
  } else {
    // Snapshot files share one validation boundary. All bytes and rollback
    // copies are staged before refreshing authority; the final content checks,
    // generation check and renames contain no await. Ordinary writes never
    // enter this capture-only branch.
    const writes = [{ name: safeName, body, expectedContentHash }, ...conditionalWrites];
    const prepared = [];
    const committed = [];
    try {
      const names = new Set();
      for (const item of writes) {
        assertVisibleForImportedProject(item.name, metadata);
        const name = sanitizePath(item.name, pathOptions);
        if (names.has(name)) throw new Error('Duplicate capture publication file.');
        names.add(name);
        const destination = await resolveSafeReal(dir, name, pathOptions);
        await mkdir(path.dirname(destination), { recursive: true });
        const staged = path.join(path.dirname(destination), `.od-snapshot-${randomUUID()}`);
        const backup = path.join(path.dirname(destination), `.od-snapshot-${randomUUID()}`);
        const previous = await readFile(destination).catch(error => {
          if (error?.code !== 'ENOENT') throw error;
          return null;
        });
        const mode = previous === null ? undefined : (await stat(destination)).mode;
        const value = normalizeArtifactRuntimeImports(name, item.body);
        const entry = { ...item, destination, staged, backup, previous, value, skip: false };
        prepared.push(entry);
        await writeFile(staged, value, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
        if (previous !== null) await writeFile(backup, previous, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
      }
      const guards = [];
      for (const item of guardContents) {
        assertVisibleForImportedProject(item.name, metadata);
        guards.push({ target: await resolveSafeReal(dir, sanitizePath(item.name, pathOptions), pathOptions), hash: item.hash });
      }
      await beforeCommit?.();
      const contentHash = destination => {
        try { return createHash('sha256').update(readFileSync(destination)).digest('hex'); }
        catch (error) { if (error?.code !== 'ENOENT') throw error; return null; }
      };
      const conflict = () => {
        const error = new Error('Project content changed before capture publication.');
        error.code = 'CONFLICT';
        throw error;
      };
      for (const item of prepared) {
        const currentHash = contentHash(item.destination);
        if (item.allowIdentical && currentHash === createHash('sha256').update(item.value).digest('hex')) item.skip = true;
        else if (currentHash !== item.expectedContentHash) conflict();
        // Rollback copies must represent the same bytes accepted for commit.
        if (!item.skip && (item.previous === null ? null : createHash('sha256').update(item.previous).digest('hex')) !== currentHash) conflict();
      }
      for (const item of guards) if (contentHash(item.target) !== item.hash) conflict();
      assertCurrent?.();
      try {
        for (const item of prepared) {
          if (item.skip) continue;
          renameSync(item.staged, item.destination);
          committed.push(item);
        }
      } catch (error) {
        for (const item of committed.reverse()) {
          if (item.previous === null) unlinkSync(item.destination);
          else renameSync(item.backup, item.destination);
        }
        throw error;
      }
    } finally {
      for (const item of prepared) {
        await rm(item.staged, { force: true });
        await rm(item.backup, { force: true });
      }
    }
  }
  await projectFileWriteTestHooks.afterCommit?.({ safeName, target, body });
  if (validatedManifest) {
    const manifestFileName = artifactManifestNameFor(safeName);
    const manifestTarget = await resolveSafeReal(dir, manifestFileName);
    await writeFile(manifestTarget, JSON.stringify(validatedManifest, null, 2));
  }
  const st = await stat(target);
  const persistedManifest = await readManifestForPath(dir, safeName);
  const result = {
    name: safeName,
    path: safeName,
    size: st.size,
    mtime: st.mtimeMs,
    kind: kindFor(safeName),
    mime: mimeFor(safeName),
    artifactKind: persistedManifest?.kind,
    artifactManifest: persistedManifest,
  };
  if (stubGuardWarning) result.stubGuardWarning = stubGuardWarning;
  return result;
}

function artifactManifestNameFor(name) {
  return `${name}.artifact.json`;
}

// One writer at a time per sidecar path for metadata patches, so two run-end
// hooks (or a hook racing a route) merge into the latest bytes instead of
// each overwriting the other's keys with its own stale read.
const artifactManifestPatchLocks = new Map<string, Promise<unknown>>();

async function withArtifactManifestPatchLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = artifactManifestPatchLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  artifactManifestPatchLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (artifactManifestPatchLocks.get(key) === run) artifactManifestPatchLocks.delete(key);
  }
}

/**
 * Merge `patch` into the `metadata` of an HTML page's `.artifact.json`
 * sidecar (creating the sidecar from the legacy inference when it does not
 * exist yet). Used by the design-conformance run-end hook to cache the
 * page's conformance summary beside it. The read–merge–write runs under a
 * per-sidecar lock and lands through a temp file + rename, so a concurrent
 * patch never clobbers another writer's keys and a reader never sees a torn
 * file. Returns the persisted manifest, or null when the page is not an
 * HTML artifact.
 */
export async function patchArtifactManifestMetadata(projectsRoot, projectId, name, patch, metadata?, opts?) {
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const safeName = validateProjectPath(name);
  const manifestTarget = await resolveSafeReal(dir, artifactManifestNameFor(safeName));
  return withArtifactManifestPatchLock(manifestTarget, async () => {
    const existing = await reconcileHtmlArtifactManifest(projectsRoot, projectId, name, metadata, opts);
    if (!existing) return null;
    // `patch` may be a function of the current metadata: read-modify-write under this lock
    // (requirements page links merge per requirement instead of replacing each other).
    const resolvedPatch = typeof patch === 'function' ? patch(existing.metadata ?? {}) : patch;
    // A cached check result is not a content change: keep `updatedAt`.
    const next = { ...existing, metadata: { ...(existing.metadata ?? {}), ...resolvedPatch } };
    const validated = validateArtifactManifestInput(next, safeName, { preserveUpdatedAt: true });
    if (!validated.ok || !validated.value) return null;
    // Staged beside the target (same filesystem → atomic rename) under the
    // hidden prefix the file listing skips and the project watcher ignores.
    const tmp = path.join(path.dirname(manifestTarget), `${DAEMON_STAGING_FILE_PREFIX}${path.basename(manifestTarget)}.${process.pid}.${Date.now().toString(36)}`);
    try {
      await writeFile(tmp, JSON.stringify(validated.value, null, 2));
      await rename(tmp, manifestTarget);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    return validated.value;
  });
}

export async function reconcileHtmlArtifactManifest(projectsRoot, projectId, name, metadata?, opts?) {
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const safeName = validateProjectPath(name);
  if (containsIgnoredProjectDirSegment(safeName)) return null;
  const ext = path.extname(safeName).toLowerCase();
  if (ext !== '.html' && ext !== '.htm') return null;

  let target;
  try {
    target = await resolveSafeReal(dir, safeName);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }

  let targetStat;
  try {
    targetStat = await stat(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (!targetStat.isFile()) return null;
  if (await isViteDevHtmlEntry(dir, safeName, target)) return null;

  const manifestFileName = artifactManifestNameFor(safeName);
  const manifestTarget = await resolveSafeReal(dir, manifestFileName);
  try {
    const raw = await readFile(manifestTarget, 'utf8');
    return parseManifest(raw);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  const inferred = inferLegacyManifest(safeName, await readHtmlArtifactSource(dir, safeName));
  if (!inferred) return null;
  const inferredMetadata =
    inferred.metadata && typeof inferred.metadata === 'object' && !Array.isArray(inferred.metadata)
      ? inferred.metadata
      : {};
  const validated = validateArtifactManifestInput(
    {
      ...inferred,
      createdAt: new Date(targetStat.mtimeMs).toISOString(),
      updatedAt: new Date(targetStat.mtimeMs).toISOString(),
      metadata: {
        ...inferredMetadata,
        inferred: true,
        reconciled: true,
      },
    },
    safeName,
    { preserveUpdatedAt: true },
  );
  if (!validated.ok || !validated.value) return null;
  await writeFile(manifestTarget, JSON.stringify(validated.value, null, 2));
  return validated.value;
}

async function readHtmlArtifactSource(projectDirPath, relPath) {
  if (!/\.html?$/iu.test(relPath)) return undefined;
  try {
    const target = await resolveSafeReal(projectDirPath, relPath);
    const file = await open(target, 'r');
    try {
      // Snapshot refs are in the body and can follow a long business explanation;
      // inspecting only the head misses existing documents. Never read unbounded.
      const size = Math.min((await file.stat()).size, HTML_ARTIFACT_SEMANTIC_MAX_BYTES);
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally { await file.close(); }
  } catch (error) {
    // File lists can race an ordinary author deletion. Keep the previous
    // manifest/fallback instead of introducing a new registry 500.
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function readManifestForPath(projectDirPath, relPath, sidecarMayExist = true) {
  if (containsIgnoredProjectDirSegment(relPath)) return null;
  const fullPath = path.join(projectDirPath, relPath);
  if (await isViteDevHtmlEntry(projectDirPath, relPath, fullPath)) return null;
  if (!sidecarMayExist) return inferLegacyManifest(relPath);
  const manifestPath = path.join(projectDirPath, artifactManifestNameFor(relPath));
  let parsed = null;
  try {
    parsed = parseManifest(await readFile(manifestPath, 'utf8'));
    if (parsed && (!(['html', 'deck'].includes(parsed.kind) && parsed.metadata?.inferred === true)
      || typeof parsed.sourceSkillId === 'string' && parsed.sourceSkillId.length > 0)) return parsed;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      // ignore malformed/invalid manifests and fallback to inference
    }
  }
  const inferred = inferLegacyManifest(relPath, await readHtmlArtifactSource(projectDirPath, relPath));
  // Legacy renderer HTML may have an inferred HTML or filename-based deck sidecar.
  // Classify from its own renderer markers without mutating files on a read.
  if (parsed && inferred?.kind === 'diagram') return { ...parsed, kind: 'diagram', renderer: 'html',
    exports: inferred.exports, metadata: { ...parsed.metadata, ...inferred.metadata } };
  if (parsed && inferred?.sourceSkillId === SPEC_DOC_SKILL_ID) return { ...parsed, kind: 'html', renderer: 'html',
    sourceSkillId: SPEC_DOC_SKILL_ID, metadata: { ...parsed.metadata, ...inferred.metadata } };
  return parsed ?? inferred;
}

function parseManifest(raw) {
  return parsePersistedManifest(raw, '');
}

export async function deleteProjectFile(projectsRoot, projectId, name, metadata?, opts?) {
  assertVisibleForImportedProject(name, metadata);
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const file = await resolveSafeReal(dir, name);
  await unlink(file);
}

export async function renameProjectFile(projectsRoot, projectId, fromName, toName, metadata?, opts?) {
  assertVisibleForImportedProject(fromName, metadata);
  assertVisibleForImportedProject(toName, metadata);
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const oldName = validateProjectPath(fromName);
  const newName = sanitizePath(toName);
  try {
    await stat(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const missing = new Error('source file not found');
      missing.code = 'ENOENT';
      throw missing;
    }
    throw err;
  }
  const source = await resolveSafeReal(dir, oldName);
  const sourceStat = await stat(source);
  if (!sourceStat.isFile()) {
    const err = new Error('source is not a regular file');
    err.code = 'EISDIR';
    throw err;
  }

  if (oldName === newName) {
    const manifest = await readManifestForPath(dir, oldName);
    return {
      file: {
        name: oldName,
        path: oldName,
        size: sourceStat.size,
        mtime: sourceStat.mtimeMs,
        kind: kindFor(oldName),
        mime: mimeFor(oldName),
        artifactKind: manifest?.kind,
        artifactManifest: manifest,
      },
      oldName,
      newName: oldName,
    };
  }

  const target = await resolveSafeReal(dir, newName);
  const targetPath = source === target ? resolveSafe(dir, newName) : target;

  if (source !== target) {
    try {
      await stat(target);
      const err = new Error('target file already exists');
      err.code = 'EEXIST';
      throw err;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }

  const manifestRename = await prepareArtifactManifestRename(dir, oldName, newName);

  await mkdir(path.dirname(targetPath), { recursive: true });
  await projectFileRenameTestHooks.beforeCommit?.({ source, target: targetPath });
  await renameFilePath(source, targetPath, { noOverwrite: true });
  await commitArtifactManifestRename(manifestRename, newName);
  await updateArtifactManifestRefsForRename(dir, oldName, newName);

  const st = await stat(targetPath);
  const manifest = await readManifestForPath(dir, newName);
  return {
    file: {
      name: newName,
      path: newName,
      size: st.size,
      mtime: st.mtimeMs,
      kind: kindFor(newName),
      mime: mimeFor(newName),
      artifactKind: manifest?.kind,
      artifactManifest: manifest,
    },
    oldName,
    newName,
  };
}

async function renameFilePath(source, target, opts = {}) {
  const { noOverwrite = false } = opts;
  if (source === target) return;
  const temp = await uniqueRenameTempPath(source);
  await rename(source, temp);
  try {
    if (noOverwrite) {
      await link(temp, target);
      try {
        await unlink(temp);
      } catch {
        // Preserve the target file even if cleanup of the temp link fails.
      }
    } else {
      await rename(temp, target);
    }
  } catch (err) {
    try {
      await rename(temp, source);
    } catch {
      // Preserve the original rename error even if restoring the source path fails.
    }
    throw err;
  }
}

async function uniqueRenameTempPath(source) {
  const dir = path.dirname(source);
  const base = path.basename(source);
  for (let i = 0; i < 10; i++) {
    const temp = path.join(dir, `.od-rename-${process.pid}-${Date.now()}-${i}-${base}.tmp`);
    try {
      await stat(temp);
    } catch (err) {
      if (err && err.code === 'ENOENT') return temp;
      throw err;
    }
  }
  const err = new Error('could not allocate temporary rename path');
  err.code = 'EEXIST';
  throw err;
}

async function prepareArtifactManifestRename(dir, oldName, newName) {
  const oldManifestName = artifactManifestNameFor(oldName);
  const oldManifestPath = await resolveSafeReal(dir, oldManifestName).catch((err) => {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  });
  if (!oldManifestPath) return null;

  let raw = null;
  try {
    raw = await readFile(oldManifestPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }

  const newManifestName = artifactManifestNameFor(newName);
  const newManifestPath = await resolveSafeReal(dir, newManifestName);
  const targetManifestPath = oldManifestPath === newManifestPath
    ? resolveSafe(dir, newManifestName)
    : newManifestPath;
  if (oldManifestPath !== newManifestPath) {
    try {
      await stat(newManifestPath);
      const err = new Error('target artifact manifest already exists');
      err.code = 'EEXIST';
      throw err;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }

  return { oldManifestPath, newManifestPath: targetManifestPath, raw, oldName };
}

async function commitArtifactManifestRename(manifestRename, newName) {
  if (!manifestRename) return;
  const { oldManifestPath, newManifestPath, raw, oldName } = manifestRename;
  await mkdir(path.dirname(newManifestPath), { recursive: true });
  const parsed = parseManifest(raw);
  if (parsed) {
    const parsedEntry = typeof parsed.entry === 'string'
      ? parsed.entry.replace(/\\/g, '/')
      : '';
    const renamedManifest = parsedEntry === oldName
      ? { ...parsed, entry: newName }
      : parsed;
    const validated = validateArtifactManifestInput(renamedManifest, newName);
    if (validated.ok && validated.value) {
      await writeFile(oldManifestPath, JSON.stringify(validated.value, null, 2));
      await renameFilePath(oldManifestPath, newManifestPath, { noOverwrite: true });
      return;
    }
  }
  await renameFilePath(oldManifestPath, newManifestPath, { noOverwrite: true });
}

async function updateArtifactManifestRefsForRename(dir, oldName, newName) {
  const manifests = [];
  await collectArtifactManifestFiles(dir, '', manifests);
  for (const manifestFile of manifests) {
    const ownerName = ownerNameForArtifactManifest(manifestFile.relPath);
    if (!ownerName) continue;
    let raw;
    try {
      raw = await readFile(manifestFile.fullPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    const parsed = parseManifest(raw);
    if (!parsed) continue;

    const updated = rewriteArtifactManifestRenameRefs(parsed, {
      ownerName,
      oldName,
      newName,
    });
    if (!updated.changed) continue;

    const validated = validateArtifactManifestInput(updated.manifest, ownerName);
    if (!validated.ok || !validated.value) continue;
    await writeFile(manifestFile.fullPath, JSON.stringify(validated.value, null, 2));
  }
}

async function collectArtifactManifestFiles(dir, relDir, out) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectArtifactManifestFiles(fullPath, relPath, out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.artifact.json')) {
      out.push({ relPath, fullPath });
    }
  }
}

async function isViteDevHtmlEntry(projectDirPath, safeName, targetPath) {
  if (!/(^|\/)index\.html?$/i.test(safeName)) return false;
  let body = '';
  try {
    body = await readFile(targetPath, 'utf8');
  } catch {
    return false;
  }
  if (!/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']\/src\//i.test(body)) {
    return false;
  }
  const viteConfigCandidates = [
    'vite.config.js',
    'vite.config.mjs',
    'vite.config.cjs',
    'vite.config.ts',
    'vite.config.mts',
    'vite.config.cts',
  ];
  for (const candidate of viteConfigCandidates) {
    try {
      const st = await stat(path.join(projectDirPath, candidate));
      if (st.isFile()) return true;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return false;
    }
  }
  try {
    const raw = await readFile(path.join(projectDirPath, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    return Boolean(pkg?.dependencies?.vite || pkg?.devDependencies?.vite);
  } catch {
    return false;
  }
}

function ownerNameForArtifactManifest(manifestName) {
  const suffix = '.artifact.json';
  if (!manifestName.endsWith(suffix)) return null;
  return manifestName.slice(0, -suffix.length);
}

function rewriteArtifactManifestRenameRefs(manifest, { ownerName, oldName, newName }) {
  let changed = false;
  const next = { ...manifest };

  const entry = rewriteManifestRefForRename(next.entry, ownerName, oldName, newName, {
    preferProjectRoot: true,
  });
  if (entry.changed) {
    next.entry = entry.value;
    changed = true;
  }

  if (typeof next.primary === 'string') {
    const primary = rewriteManifestRefForRename(next.primary, ownerName, oldName, newName, {
      preferProjectRoot: true,
    });
    if (primary.changed) {
      next.primary = primary.value;
      changed = true;
    }
  }

  if (Array.isArray(next.supportingFiles)) {
    const supportingFiles = next.supportingFiles.map((ref) => {
      const updated = rewriteManifestRefForRename(ref, ownerName, oldName, newName);
      if (updated.changed) changed = true;
      return updated.value;
    });
    if (changed) next.supportingFiles = supportingFiles;
  }

  return { changed, manifest: next };
}

function rewriteManifestRefForRename(
  ref,
  ownerName,
  oldName,
  newName,
  options = {},
) {
  if (typeof ref !== 'string') return { changed: false, value: ref };
  const normalized = ref.replace(/\\/g, '/').trim();
  if (!normalized) return { changed: false, value: ref };

  if (options.preferProjectRoot && normalizeManifestProjectRootRef(normalized) === oldName) {
    return { changed: true, value: newName };
  }

  if (normalizeManifestProjectRef(normalized, ownerName) === oldName) {
    return {
      changed: true,
      value: relativeManifestRefForOwner(ownerName, newName),
    };
  }

  if (normalized === oldName) {
    return { changed: true, value: newName };
  }

  return { changed: false, value: ref };
}

function relativeManifestRefForOwner(ownerName, targetName) {
  const ownerDir = path.posix.dirname(ownerName);
  if (ownerDir === '.') return targetName;
  const relative = path.posix.relative(ownerDir, targetName);
  if (!relative || relative === '.' || relative.startsWith('../') || relative.includes('/../')) {
    return targetName;
  }
  return relative;
}

function normalizeManifestProjectRootRef(ref) {
  return normalizeManifestProjectRef(ref, '');
}

function normalizeManifestProjectRef(ref, ownerName) {
  if (typeof ref !== 'string' || !ref.trim()) return null;
  const value = ref.trim().replace(/\\/g, '/');
  if (value.includes('\0') || value.startsWith('/')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  const ownerDir = path.posix.dirname(ownerName);
  const joined = ownerDir === '.' ? value : `${ownerDir}/${value}`;
  const normalized = path.posix.normalize(joined).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized.startsWith('../')) return null;
  if (normalized.split('/').some((segment) => segment === '..' || segment === '.')) return null;
  return normalized;
}

export async function removeProjectDir(projectsRoot, projectId) {
  const dir = projectDir(projectsRoot, projectId);
  await rm(dir, { recursive: true, force: true });
}

export async function stageProjectDirsForDelete(projectsRoot, projectIds, batchId) {
  const uniqueProjectIds = Array.from(new Set(projectIds));
  const stagingRoot = path.join(projectsRoot, '.delete-staging', batchId);
  const staged = [];
  await mkdir(stagingRoot, { recursive: true });
  try {
    for (const projectId of uniqueProjectIds) {
      const source = projectDir(projectsRoot, projectId);
      const target = path.join(stagingRoot, projectId);
      try {
        await rename(source, target);
        staged.push({ projectId, source, target });
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
    }
  } catch (error) {
    await Promise.allSettled(
      staged
        .slice()
        .reverse()
        .map((entry) => rename(entry.target, entry.source)),
    );
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    async rollback() {
      await Promise.allSettled(
        staged
          .slice()
          .reverse()
          .map((entry) => rename(entry.target, entry.source)),
      );
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    },
    async commit() {
      await rm(stagingRoot, { recursive: true, force: true });
    },
  };
}

function resolveSafe(dir, name, opts?: FlowInternalAccessOptions) {
  const safePath = validateProjectPath(name, opts);
  const target = path.resolve(dir, safePath);
  if (!target.startsWith(dir + path.sep) && target !== dir) {
    throw new Error('path escapes project dir');
  }
  return target;
}

// Symlink-aware variant of resolveSafe. resolveSafe only does string-prefix
// validation, which is fooled by symlinks *inside* the project tree
// (a `assets/` symlink pointing at `/Users/me/.ssh` passes the prefix
// check because the literal path stays under dir, but the OS follows
// the link at open() time). This helper realpath()s the resolved
// candidate (or its existing prefix, for writes that haven't created
// the file yet) and re-validates against the realpath of dir, so
// descendant symlinks can't reach outside the project.
async function resolveSafeReal(dir, name, opts?: FlowInternalAccessOptions) {
  const candidate = resolveSafe(dir, name, opts);
  const rootReal = await realpath(dir).catch(() => dir);
  let real;
  try {
    real = await realpath(candidate);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    // Write case: path doesn't exist yet. Realpath the longest existing
    // prefix and re-append the missing tail.
    real = await resolveExistingPrefix(candidate);
  }
  if (!real.startsWith(rootReal + path.sep) && real !== rootReal) {
    const e = new Error('path escapes project dir via symlink');
    e.code = 'EPATHESCAPE';
    throw e;
  }
  return real;
}

async function resolveExistingPrefix(p) {
  const parts = p.split(path.sep);
  for (let i = parts.length; i > 0; i--) {
    const prefix = parts.slice(0, i).join(path.sep) || path.sep;
    try {
      const real = await realpath(prefix);
      const rest = parts.slice(i).join(path.sep);
      return rest ? path.join(real, rest) : real;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }
  return p;
}

export function sanitizePath(raw, opts?: FlowInternalAccessOptions) {
  const normalized = validateProjectPath(raw, opts);
  return normalized.split('/').map(sanitizeName).join('/');
}

export class InvalidProjectPathError extends Error {}

export function validateProjectPath(raw, opts?: FlowInternalAccessOptions) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidProjectPathError('invalid file name');
  }
  const normalized = raw.replace(/\\/g, '/');
  if (raw.includes('\0') || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('/')) {
    throw new InvalidProjectPathError('invalid file name');
  }
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => FORBIDDEN_SEGMENT.test(p))) {
    throw new InvalidProjectPathError('invalid file name');
  }
  const internalFlowFile = opts?.[FLOW_INTERNAL_ACCESS] === true && isFlowInternalFilePath(normalized);
  if (parts.some((part) => RESERVED_PROJECT_FILE_SEGMENTS.has(part) && !(part === 'od-flow' && internalFlowFile))) {
    throw new InvalidProjectPathError('reserved project path');
  }
  return parts.join('/');
}

export function isReservedProjectFilePath(raw) {
  try {
    const normalized = String(raw ?? '').replace(/\\/g, '/');
    return normalized.split('/').filter(Boolean).some((part) => RESERVED_PROJECT_FILE_SEGMENTS.has(part));
  } catch {
    return false;
  }
}

// Keep Unicode letters/digits as-is; replace path separators, control
// characters, and reserved punctuation with underscore. Spaces collapse
// to dashes (matches the kebab-case style used by the agent's slugs).
// The previous ASCII-only filter collapsed every non-ASCII character to
// '_', so a Chinese filename like '测试文档.docx' became '____.docx'
// (issue #144).
export function sanitizeName(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\\/]/g, '_')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}._-]/gu, '_')
    .replace(/^\.+/, '_')
    .trim();
  return cleaned || `file-${Date.now()}`;
}

// multer@1 decodes multipart filenames as latin1, which mangles any
// UTF-8 bytes (Chinese, Japanese, Cyrillic, ...) the user uploads. Re-
// decode as UTF-8 when the result round-trips back to the original
// bytes; otherwise the source was genuine latin1 and we leave it alone.
export function decodeMultipartFilename(name) {
  if (!name || typeof name !== 'string') return name ?? '';
  // If any code point exceeds 0xFF the source is already a properly
  // decoded Unicode string — for example, multer received an RFC 5987
  // `filename*` parameter and decoded it as UTF-8. Re-running latin1
  // -> utf8 here would corrupt those names, so exit early.
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) > 0xff) return name;
  }
  const buf = Buffer.from(name, 'latin1');
  const utf8 = buf.toString('utf8');
  return Buffer.from(utf8, 'utf8').equals(buf) ? utf8 : name;
}

function toProjectPath(raw) {
  return raw.split(path.sep).join('/');
}

// Validates an id string for use as a path segment under a daemon-managed
// directory (`.od/projects/<id>`, `design-systems/<id>`, etc.). The character
// class allows dots so ids like `my-project.v2` work, but pure-dot ids
// (`.`, `..`, `...`) MUST be rejected — they pass the char-class check but
// resolve to the parent directory when fed into `path.join`. Without the
// pure-dot guard, an attacker could create a project row with id `..` (or
// reach this code via a percent-encoded URL like `/api/projects/%2e%2e/...`
// which Express decodes before the route handler sees it) and steer
// finalize / write operations outside `.od/projects/`.
export function isSafeId(id) {
  if (typeof id !== 'string') return false;
  if (id.length === 0 || id.length > 128) return false;
  if (/^\.+$/.test(id)) return false; // reject `.`, `..`, `...`, etc.
  return /^[A-Za-z0-9._-]+$/.test(id);
}

const EXT_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  // Legacy JSX/TSX is served as inert source, never browser JavaScript.
  '.tsx': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
};

export function mimeFor(name) {
  const ext = path.extname(name).toLowerCase();
  return EXT_MIME[ext] || 'application/octet-stream';
}

// Parses an HTTP Range header (RFC 7233) for a single byte range.
// Returns { start, end } for a satisfiable range, 'unsatisfiable' for a
// 416-class range, or null if the header is absent/malformed/multi-range
// (callers fall back to a full 200 response in the null case).
export function parseByteRange(header, fileSize) {
  if (!header || !header.startsWith('bytes=')) return null;
  const spec = header.slice(6).trim();
  // Multi-range is valid RFC 7233 but uncommon for media; fall back to full.
  if (spec.includes(',')) return null;
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return null;
  const rawStart = spec.slice(0, dashIdx);
  const rawEnd = spec.slice(dashIdx + 1);
  let start, end;
  if (rawStart === '') {
    // Suffix range: bytes=-N → last N bytes.
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || !Number.isInteger(suffix) || suffix <= 0) {
      return 'unsatisfiable';
    }
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isFinite(start) || !Number.isInteger(start) || start < 0) return null;
    if (start >= fileSize) return 'unsatisfiable';
    if (rawEnd === '') {
      // Open-ended range: bytes=N- → from N to EOF.
      end = fileSize - 1;
    } else {
      end = Number(rawEnd);
      if (!Number.isFinite(end) || !Number.isInteger(end) || end < start) return null;
      end = Math.min(end, fileSize - 1); // clamp over-long end
    }
  }
  return { start, end };
}

export async function searchProjectFiles(projectsRoot, projectId, query, opts = {}) {
  const max = Math.min(Number(opts.max) || 200, 1000);
  const pattern = opts.pattern || null;
  const metadata = opts.metadata;
  const items = await listFiles(projectsRoot, projectId, { metadata, ...dirOpts(opts) });
  const dir = resolveProjectDir(projectsRoot, projectId, metadata, dirOpts(opts));
  const escaped = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped, 'i');
  const matches = [];
  for (const f of items) {
    if (!isTextualMime(f.mime)) continue;
    if (pattern && !globMatch(f.name, pattern)) continue;
    let content;
    try {
      content = await readFile(path.join(dir, f.name), 'utf8');
    } catch {
      continue;
    }
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        const snippet = lines[i].length > 220 ? lines[i].slice(0, 220) + '…' : lines[i];
        matches.push({ file: f.name, line: i + 1, snippet });
        if (matches.length >= max) return matches;
      }
    }
  }
  return matches;
}

function isTextualMime(mime) {
  if (!mime) return false;
  return (
    /^text\//i.test(mime) ||
    /^application\/(json|javascript|typescript|xml|x-(?:yaml|toml|httpd-php|sh))\b/i.test(mime) ||
    /\+(?:json|xml)\b/i.test(mime) ||
    /^image\/svg\+xml/i.test(mime)
  );
}

function globMatch(name, glob) {
  const re = new RegExp(
    '^' +
      glob
        .split('*')
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$',
  );
  return re.test(name);
}

// Coarse kind buckets the frontend uses to pick a viewer.
export function kindFor(name) {
  // Editable sketches use a compound extension so they slot into the
  // "sketch" bucket while still being valid JSON on disk.
  if (name.endsWith('.sketch.json')) return 'sketch';
  const ext = path.extname(name).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.svg') return 'sketch';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif'].includes(ext)) {
    if (name.startsWith('sketch-')) return 'sketch';
    return 'image';
  }
  if (['.mp4', '.mov', '.webm'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.m4a'].includes(ext)) return 'audio';
  if (['.md', '.txt'].includes(ext)) return 'text';
  if (['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.json', '.css', '.py'].includes(ext)) {
    return 'code';
  }
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'document';
  if (ext === '.pptx') return 'presentation';
  if (ext === '.xlsx') return 'spreadsheet';
  return 'binary';
}
