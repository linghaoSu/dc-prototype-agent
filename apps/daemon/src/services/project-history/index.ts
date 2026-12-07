// F13e — `createProjectHistoryService`: the daemon-side facade over git.ts /
// repo.ts / read.ts / restore.ts / maintenance.ts. Constructed once in
// `startServer` with the resolved data roots; nothing here reads
// `process.env.OD_DATA_DIR`. Every mutation runs under the per-project lock,
// every path is validated before argv is formed, and a git failure degrades to
// a diagnostic (H2) at the call sites that wrap this service.

import { execFile as nodeExecFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { DESIGN_LOOM_PRODUCT } from '@open-design/release';
import type {
  ProjectFileHistoryResponse,
  ProjectHistoryAvailability,
  ProjectHistoryCompareResponse,
  ProjectHistoryResponse,
  ProjectFile,
  ProjectVersionDetail,
  ProjectVersionFileChange,
  ProjectVersionFilesResponse,
  ProjectVersionId,
  ProjectVersionSummary,
  RestoreProjectVersionResponse,
} from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { isManagedProjectCwd } from '../../managed-project-cwd.js';
import { ignoredDirScopeFor, isIgnoredProjectDirName, type IgnoredDirScope } from '../../project-ignored-dirs.js';
import { ensureCurrentProjectFileVersion } from '../../project-file-versions.js';
import {
  assertVisibleForImportedProject,
  FLOW_INTERNAL_ACCESS,
  deleteProjectFile,
  isGitLabBacked,
  isReservedProjectFilePath,
  kindFor,
  mimeFor,
  resolveProjectDir,
  validateProjectPath,
  writeProjectFile,
  type FlowInternalAccessOptions,
} from '../../projects.js';
import { cloneRootFor } from '../gitlab/layout.js';
import { assertOwnBranchRef, GitLabRefError, isDefaultBranchName, ownBranchFor, parseOwnBranch, remoteTrackingRef } from '../gitlab/refs.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import {
  GIT_TIMEOUTS,
  GitCommandError,
  ProjectHistoryError,
  assertVersionId,
  createGitTool,
  isGitMissingError,
  parseGitVersion,
  prepareGitHome,
  resolveGitBin,
  type GitExecFile,
  type GitIdentity,
  type GitTool,
} from './git.js';
import {
  countObjects,
  gcIntervalFromEnv,
  maxRepoBytesFromEnv,
  sweepRepositories,
} from './maintenance.js';
import {
  formatCommitMessage,
  inferScope,
  inferType,
  pageScopeFor,
  runTitleFromPrompt,
  type ChangedFileLine,
  type CommitMessageInput,
  type SkipReason,
} from './message.js';
import {
  commitExists,
  compare as compareVersions,
  listTreeEntries,
  listVersions,
  readBlob,
  readCommit,
  type ReadDeps,
} from './read.js';
import { dependentPages } from './dependent-pages.js';
import {
  MAIN_REF,
  changedLinesFor,
  commitStaged,
  RepoIntegrityError,
  assertRefUnlocked,
  ensureRepoInitialized,
  DAEMON_OWNED_HISTORY_FILES,
  gitDirState,
  isGitWorkTree,
  verifyRepoIsOwn,
  limitsFromEnv,
  listTreePaths,
  readHead,
  repoRunOpts,
  stagePaths,
  withRepoLock,
  writeHistoryDotfiles,
  writeInfoExclude,
  formerlyIgnoredFiles,
  PROJECT_HISTORY_GITIGNORE_V1,
  type CommitOutcome,
  type RepoHandle,
  type RepoLimits,
  type StagedPath,
} from './repo.js';
import {
  applyProjectRestore,
  planPageRestore,
  planProjectRestore,
  treesMatchIgnoringDotfiles,
} from './restore.js';

import { isProtectedRequirementsPath } from '../requirements-doc/protected.js';
export { ProjectHistoryError, GitCommandError } from './git.js';
export type { GitTool } from './git.js';

export const PRODUCT_GIT_IDENTITY: GitIdentity = Object.freeze({
  name: DESIGN_LOOM_PRODUCT.name,
  email: `${DESIGN_LOOM_PRODUCT.id}@localhost`,
});

export interface HistoryProjectRecord {
  id: string;
  metadata?: Record<string, unknown> | null;
}

/** F14c: reads of a GitLab-backed project need the requester (per-user clone). */
export interface HistoryReadOptions {
  actor?: RunActor | null;
  /**
   * F14e §4: short ref of the work line to list (`main` | `od/<id>-<user>/<slug>`).
   * Anything that is not the requester's own line reads `refs/remotes/origin/<ref>`
   * read-only from the requester's clone; absent = the own line (F14d).
   * Grammar failure → `GITLAB_REF_INVALID`. Ignored on non-GitLab projects.
   */
  ref?: string | null;
}

export interface HistoryActorInput {
  actor?: RunActor | null;
  /** Explicit override for background/automation contexts. */
  kind?: 'local' | 'automation' | 'agent';
}

export interface CommitRunInput {
  project: HistoryProjectRecord;
  runId: string;
  conversationId?: string | null;
  messageId?: string | null;
  agentId?: string | null;
  model?: string | null;
  prompt?: string | null;
  /** Project-relative touched + deleted paths. */
  paths: readonly string[];
  endedAt?: number | null;
  actor?: RunActor | null;
  contended?: boolean;
  repair?: boolean;
  taskId?: string | null;
  parentRunId?: string | null;
  /** Test hook forwarded to the commit primitive. */
  beforeUpdateRef?: (() => Promise<void>) | null;
}

export interface CommitEditInput {
  project: HistoryProjectRecord;
  path: string;
  label?: string | null;
  actor?: RunActor | null;
  /** 'edit' (default) | 'chore' for uploads/renames/deletes | 'revert' for legacy restores. */
  kind?: 'edit' | 'chore' | 'revert';
  title?: string | null;
  /** Additional paths (rename: both sides). */
  extraPaths?: readonly string[];
  restoreOf?: string | null;
  /**
   * A debounce batch of its own (the project outline's curation): never
   * folded into the same person's pending content edits, so a version holds
   * either kind and keeps its own label. Absent = the person's edit batch.
   */
  batch?: string;
  /** In-process Flow writer only; never accepted from a JSON request or Run. */
  [FLOW_INTERNAL_ACCESS]?: boolean;
}

export type CommitResult =
  | {
      kind: 'committed';
      versionId: ProjectVersionId;
      filesChanged: number;
      skipped: Array<{ path: string; reason: SkipReason }>;
      /** The version before this one on the line (null for the first). Annotation back-links use it as the compare's "before". */
      parentVersionId?: ProjectVersionId | null;
      /** What this version changed (A added / M modified / D deleted), for annotation back-links. */
      changes?: Array<{ path: string; status: 'A' | 'M' | 'D' }>;
    }
  | { kind: 'no-changes' }
  | { kind: 'skipped'; reason: 'not-enabled' | 'read-only' | 'mirror' | 'unavailable' | 'empty' | 'outside-projects-dir' | 'gitlab-pending' | 'actor-required' };

const HISTORY_UNAVAILABLE_ERROR = () => new ProjectHistoryError('HISTORY_UNAVAILABLE', 503, 'version history is unavailable for this project');

export interface ProjectHistoryServiceOptions {
  projectsDir: string;
  dataDir: string;
  multiUser: boolean;
  /**
   * Whether a run is active on the project. With an `actor` (multi-user), only
   * that actor's runs count; without one, any run does. The service asks the
   * actor-scoped question only where the actor's writes cannot meet another
   * user's run (a GitLab project's per-user clone); a shared work tree always
   * asks about every run.
   */
  hasActiveRun: (projectId: string, actor?: RunActor | null) => boolean;
  /** Design-system lock lookup for the OD-Design-System trailer; best-effort. */
  designSystemFor?: (projectId: string) => { id: string; version: string; digest?: string | null } | null;
  clock?: () => number;
  env?: NodeJS.ProcessEnv;
  execFileImpl?: GitExecFile;
  /** Edit coalescing window; 0 disables the debounce. */
  coalesceMs?: number;
  log?: (message: string, err?: unknown) => void;
  /** Called after any recorded version (for SSE fan-out). */
  onVersion?: (projectId: string, versionId: string, kind: 'run' | 'edit' | 'revert' | 'restore' | 'chore' | 'import') => void;
  /**
   * F14d §4.2: own-line hooks for GitLab-backed projects, installed by
   * `server.ts` once the gitlab services exist. Absent → GitLab writes stay
   * `skipped:'gitlab-pending'` (F14c behaviour).
   */
  gitlab?: GitLabHistoryHooks;
}

export interface GitLabHistoryHooks {
  /** `metadata.gitlab.scaffold.state === 'ready'` (or a pre-F14d project with a real id). */
  isScaffoldReady: (project: HistoryProjectRecord) => boolean;
  /** Resolve the current own ref from daemon state without opening or refreshing the clone. */
  currentOwnRef?: (actor: RunActor, projectId: string) => string;
  /** Ensures the actor's own line locally (no network) and returns the repo handle whose `ref` is that line. */
  ownRepo: (actor: RunActor, project: HistoryProjectRecord) => Promise<RepoHandle>;
  /** Fire-and-forget push after a recorded version; failures are the hook's to report. */
  afterCommit?: (actor: RunActor, project: HistoryProjectRecord, versionId: string, trigger: 'run' | 'edit') => void;
  /** F14g §4.4: per-user clone repos for the maintenance sweep (staging-ref prune + gc). */
  externalRepos?: () => AsyncIterable<{ projectId: string; repo: RepoHandle; sweepStaging: () => Promise<string[]> }>;
}

export interface SavedProjectRevision {
  files: ProjectFile[];
  blob(path: string): Promise<{ buffer: Buffer; size: number }>;
}

export interface ProjectHistoryService {
  readonly available: boolean;
  readonly unavailableReason: 'git-missing' | null;
  readonly git: GitTool | null;
  readonly limits: RepoLimits;
  availability(project: HistoryProjectRecord, opts?: HistoryReadOptions): Promise<ProjectHistoryAvailability>;
  commitRun(input: CommitRunInput): Promise<CommitResult>;
  /**
   * Debounced commit (manual edits and request-driven chores); returns when
   * scheduled, not when committed. Batched per (project, editor); held while
   * a run that can touch the editor's work tree is active (see `runBlocks`).
   */
  commitEdit(input: CommitEditInput): void;
  /** Immediate request-driven commit (rename/delete/upload/legacy restore). */
  commitNow(input: CommitEditInput): Promise<CommitResult>;
  /**
   * Flushes pending edit commits (and awaits in-flight ones): every project and
   * editor without arguments, every editor of `projectId`, or only `actor`'s
   * batch when an actor (or `null`) is passed.
   */
  flushEdits(projectId?: string, actor?: RunActor | null): Promise<void>;
  list(project: HistoryProjectRecord, opts?: { cursor?: string | null; limit?: number } & HistoryReadOptions): Promise<ProjectHistoryResponse>;
  detail(project: HistoryProjectRecord, versionId: string, opts?: HistoryReadOptions): Promise<ProjectVersionDetail>;
  fileHistory(project: HistoryProjectRecord, relPath: string, opts?: { cursor?: string | null; limit?: number } & HistoryReadOptions): Promise<Omit<ProjectFileHistoryResponse, 'legacyVersions'>>;
  blob(project: HistoryProjectRecord, versionId: string, relPath: string, opts?: HistoryReadOptions): Promise<{ buffer: Buffer; size: number }>;
  /** F14e: every file of a version, shaped like the live listing (read-only views of another work line). */
  files(project: HistoryProjectRecord, versionId: string, opts?: HistoryReadOptions): Promise<ProjectVersionFilesResponse>;
  /** Read one immutable revision from an already authorized and materialized own line. */
  openSavedOwnRevision(project: HistoryProjectRecord, actor: RunActor | null): Promise<SavedProjectRevision | null>;
  compare(project: HistoryProjectRecord, from: string, to: string, opts?: HistoryReadOptions): Promise<ProjectHistoryCompareResponse>;
  restore(project: HistoryProjectRecord, versionId: string, opts: { path?: string | null; expectedCurrentVersionId?: string | null; actor?: RunActor | null }): Promise<RestoreProjectVersionResponse>;
  setEnabled(project: HistoryProjectRecord, enabled: boolean): Promise<{ mode: 'managed'; enabledAt: number } | null>;
  /**
   * F14i §3.3 — the three history facts `preflightConnect` needs about a
   * project's own (in-tree) repo, without a GitLab actor: how it classifies,
   * its current `main`, and (the `not-enabled` case) a first version so the
   * connect has a head to push. Managed projects only; a GitLab-backed or
   * imported project is refused by the caller before this is reached.
   */
  readonly connectSeam: {
    classify: (project: HistoryProjectRecord) => Promise<ConnectClassification>;
    readHead: (project: HistoryProjectRecord) => Promise<string | null>;
    ensureHistory: (project: HistoryProjectRecord, actor: RunActor | null) => Promise<string | null>;
  };
  sweep(signal?: AbortSignal): Promise<void>;
  startMaintenance(): () => Promise<void>;
  /** F14d: installs the own-line hooks after the gitlab services exist (`server.ts`). */
  setGitLabHooks(hooks: GitLabHistoryHooks | null): void;
  /** Runs before a restore flushes the requester's edits (a service with its own debounce seals its pending work). */
  addBeforeRestore?(hook: (project: HistoryProjectRecord, actor: RunActor | null) => Promise<void>): void;
  /** Test seam. */
  readonly calls: GitTool['calls'];
}

/** F14i §3.3 — what `preflightConnect` may learn about a project's own history. */
export type ConnectClassification =
  | { kind: 'managed'; repoRoot: string }
  | { kind: 'not-enabled'; repoRoot: string }
  | { kind: 'read-only' | 'invalid' | 'outside' | 'mirror' | 'gitlab' | 'unavailable' };

type Availability =
  | { kind: 'managed'; repoRoot: string }
  | { kind: 'read-only'; repoRoot: string }
  | { kind: 'not-enabled' }
  | { kind: 'mirror' }
  | { kind: 'outside' }
  /** `.git` is a gitfile/symlink or resolves elsewhere: never operate (finding: gitfile redirect). */
  | { kind: 'invalid'; repoRoot: string }
  /** F14c: the requester's clone of a GitLab-backed project; reads list `refs/remotes/origin/<default>`. */
  | { kind: 'gitlab'; repo: RepoHandle; ref: string; defaultBranch: string }
  /** F14c: GitLab-backed, but the requester has no clone yet (fetch/open/run start creates it). */
  | { kind: 'gitlab-unmaterialized' }
  /** F14c: GitLab-backed, no actor on the request. */
  | { kind: 'unavailable'; reason: 'actor-required' };

export function actorTrailerId(actor: RunActor | null | undefined, multiUser: boolean): string {
  if (actor && multiUser) return actor.hubUserId;
  return 'local';
}

export function authorIdentityFor(actor: RunActor | null | undefined, multiUser: boolean): GitIdentity {
  if (!actor || !multiUser) return { ...PRODUCT_GIT_IDENTITY };
  const email = actor.email ?? (() => {
    let host = 'localhost';
    try { host = new URL(actor.hubUrl).host || 'localhost'; } catch { /* keep default */ }
    return `${actor.hubUserId}@users.noreply.${host}`;
  })();
  const name = actor.displayName ?? (email.includes('@') ? email.split('@')[0]! : actor.username);
  return { name: name || actor.hubUserId, email };
}

export async function createProjectHistoryService(optionsIn: ProjectHistoryServiceOptions): Promise<ProjectHistoryService> {
  // Mutable so `server.ts` can install the gitlab hooks once those services exist.
  const options: ProjectHistoryServiceOptions = { ...optionsIn };
  const env = options.env ?? process.env;
  const clock = options.clock ?? Date.now;
  const log = options.log ?? ((message: string, err?: unknown) => console.warn(message, err));
  const limits = limitsFromEnv(env);
  const multiUser = options.multiUser;
  const coalesceMs = options.coalesceMs ?? (() => {
    const raw = Number(env.OD_HISTORY_EDIT_COALESCE_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 1500;
  })();
  const maxRepoBytes = maxRepoBytesFromEnv(env);

  const home = await prepareGitHome(options.dataDir, { env, warn: (message) => log(message) });
  const gitBin = await resolveGitBin(env);
  const git = createGitTool({ config: { gitBin, ...home }, ...(options.execFileImpl ? { execFileImpl: options.execFileImpl } : {}) });

  let available = true;
  let unavailableReason: 'git-missing' | null = null;
  try {
    const exec = options.execFileImpl ?? nodeExecFile;
    const probe = await new Promise<string>((resolve, reject) => {
      exec(gitBin, ['--version'], { env: { PATH: env.PATH ?? '' }, timeout: 10_000, windowsHide: true }, (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout));
      });
    });
    const version = parseGitVersion(probe);
    if (!version || version[0] < 2 || (version[0] === 2 && version[1] < 35)) {
      available = false;
      unavailableReason = 'git-missing';
    }
  } catch {
    available = false;
    unavailableReason = 'git-missing';
  }

  const readDeps: ReadDeps = { git, productName: PRODUCT_GIT_IDENTITY.name, productEmail: PRODUCT_GIT_IDENTITY.email };

  const projectRoot = (project: HistoryProjectRecord, actor: RunActor | null = null): string =>
    resolveProjectDir(options.projectsDir, project.id, project.metadata ?? undefined, { actor });

  const isImported = (project: HistoryProjectRecord): boolean =>
    typeof project.metadata?.baseDir === 'string' && path.isAbsolute(path.normalize(String(project.metadata.baseDir)));

  const historyEnabled = (project: HistoryProjectRecord): boolean => {
    const h = project.metadata?.history as { mode?: string } | undefined;
    return h?.mode === 'managed';
  };

  async function classify(project: HistoryProjectRecord, actor: RunActor | null = null): Promise<Availability> {
    if (project.metadata?.teamMirrorRevokedAt) return { kind: 'mirror' };
    if (isGitLabBacked(project.metadata)) return classifyGitLab(project, actor);
    let root: string;
    try {
      root = await fs.realpath(projectRoot(project));
    } catch {
      root = projectRoot(project);
    }
    if (isImported(project)) {
      const state = await gitDirState(root);
      // A gitfile/symlink `.git` is refused everywhere; a `.git` directory in a
      // user's folder is theirs (read-only) even when git cannot parse it.
      if (state === 'invalid') return { kind: 'invalid', repoRoot: root };
      // A user repo at or above baseDir (`rev-parse --show-toplevel`) is read-only history.
      if (state === 'directory' || (await enclosingRepoTopLevel(root)) !== null) return { kind: 'read-only', repoRoot: root };
      return historyEnabled(project) ? { kind: 'managed', repoRoot: root } : { kind: 'not-enabled' };
    }
    const projectsReal = await fs.realpath(options.projectsDir).catch(() => options.projectsDir);
    if (!isManagedProjectCwd(root, projectsReal) && !isManagedProjectCwd(root, options.projectsDir)) return { kind: 'outside' };
    if ((await ownRepoState(root)) === 'invalid') return { kind: 'invalid', repoRoot: root };
    return { kind: 'managed', repoRoot: root };
  }

  /** F14c §7 — the requester's clone (external git dir). Pure path math + lstat; never a fetch. */
  async function classifyGitLab(project: HistoryProjectRecord, actor: RunActor | null): Promise<Availability> {
    if (!actor) return { kind: 'unavailable', reason: 'actor-required' };
    const gitlab = project.metadata!.gitlab as { defaultBranch: string };
    // The clone layout owner decides both paths; `projectRoot` (the installed
    // resolver hook) must agree on the work tree or the clone is not ours.
    let root: string;
    let gitDir: string;
    try {
      ({ root, gitDir } = cloneRootFor(options.dataDir, actor.hubUserId, project.id));
      const resolved = projectRoot(project, actor);
      if (path.resolve(resolved) !== path.resolve(root)) return { kind: 'invalid', repoRoot: resolved };
    } catch {
      return { kind: 'unavailable', reason: 'actor-required' };
    }
    const locator = { root, gitDir, layout: 'external' as const };
    const state = await gitDirState(locator);
    if (state === 'absent') return { kind: 'gitlab-unmaterialized' };
    if (state === 'invalid') return { kind: 'invalid', repoRoot: root };
    try {
      await verifyRepoIsOwn(git, locator);
    } catch (err) {
      if (err instanceof RepoIntegrityError || err instanceof GitCommandError) {
        log(`[project-history] refusing GitLab clone at ${root}: ${err.message}`);
        return { kind: 'invalid', repoRoot: root };
      }
      throw err;
    }
    let ref: string;
    try {
      ref = remoteTrackingRef(gitlab.defaultBranch);
    } catch {
      return { kind: 'invalid', repoRoot: root };
    }
    const repo: RepoHandle = { root, gitDir, layout: 'external', ref, remote: { name: 'origin', defaultBranch: gitlab.defaultBranch, ownRef: null } };
    return { kind: 'gitlab', repo, ref, defaultBranch: gitlab.defaultBranch };
  }

  /**
   * `absent` | `directory` | `invalid`. A `.git` directory is additionally
   * verified with `rev-parse --absolute-git-dir` so a repo whose config points
   * elsewhere (or an enclosing repo shadowing an empty `.git`) is `invalid`.
   */
  async function ownRepoState(root: string): Promise<'absent' | 'directory' | 'invalid'> {
    const state = await gitDirState(root);
    if (state !== 'directory') return state;
    try {
      await verifyRepoIsOwn(git, root);
      return 'directory';
    } catch (err) {
      if (err instanceof RepoIntegrityError) {
        log(`[project-history] refusing project repo at ${root}: ${err.message}`, err.details);
        return 'invalid';
      }
      if (err instanceof GitCommandError) return 'invalid';
      throw err;
    }
  }

  /** Top-level of a git repo enclosing `dir` (imported folders nested in a user repo), or null. */
  async function enclosingRepoTopLevel(dir: string): Promise<string | null> {
    try {
      const r = await git.run('rev-parse', ['--show-toplevel'], { cwd: dir, okExitCodes: [0, 128] });
      if (r.exitCode !== 0) return null;
      const top = r.stdout.toString('utf8').trim();
      return top.length > 0 ? top : null;
    } catch {
      return null;
    }
  }

  async function availability(project: HistoryProjectRecord, opts: HistoryReadOptions = {}): Promise<ProjectHistoryAvailability> {
    if (!available) return { available: false, reason: 'git-missing' };
    const c = await classify(project, opts.actor ?? null);
    if (c.kind === 'mirror') return { available: false, reason: 'mirror' };
    if (c.kind === 'not-enabled' || c.kind === 'outside') return { available: false, reason: 'not-enabled' };
    if (c.kind === 'invalid') return { available: false, reason: 'repo-invalid' };
    if (c.kind === 'unavailable') return { available: false, reason: 'not-enabled' };
    // F14c/F14d: GitLab-backed history lists the requester's own line once the scaffold is ready.
    if (c.kind === 'gitlab' || c.kind === 'gitlab-unmaterialized') {
      const defaultBranch = String((project.metadata?.gitlab as { defaultBranch?: string } | undefined)?.defaultBranch ?? 'main');
      const actor = opts.actor ?? null;
      const writable = Boolean(options.gitlab && actor?.gitlab && options.gitlab.isScaffoldReady(project));
      let branch: string | null = null;
      if (writable && actor) {
        try { branch = ownBranchFor(actor).ref.slice('refs/heads/'.length); } catch { branch = null; }
      }
      return { available: true, readOnly: !writable, remote: { provider: 'gitlab', defaultBranch, branch } };
    }
    if (c.kind === 'managed' && (await isGitWorkTree(c.repoRoot))) {
      try {
        const counts = await countObjects(git, { root: c.repoRoot, gitDir: path.join(c.repoRoot, '.git') });
        if (counts.sizeBytes > maxRepoBytes) return { available: false, reason: 'quota' };
      } catch {
        // best-effort
      }
    }
    return { available: true, readOnly: c.kind === 'read-only' };
  }

  function repoFor(root: string): RepoHandle {
    return { root, gitDir: path.join(root, '.git') };
  }

  /**
   * Lazily initializes (bootstrap commit) a managed repo. Caller holds the
   * lock. `exclude` names the paths the triggering commit is about to record,
   * so a first run's own files land in its version, not in "Existing files".
   */
  async function ensureRepo(root: string, actor: RunActor | null | undefined, exclude: ReadonlySet<string> = new Set(), scope: IgnoredDirScope = 'managed'): Promise<RepoHandle> {
    const { repo, created } = await ensureRepoInitialized(git, root, scope);
    await writeHistoryDotfiles(root, { force: created, scope });
    const head = await readHead(git, repo);
    if (head) return repo;
    // Bootstrap: dotfiles + the current tree.
    const candidates = (await walkProjectFiles(root)).filter((p) => !exclude.has(p));
    const staging = await stagePaths(git, repo, ['.gitattributes', '.gitignore', ...candidates], limits, new Set());
    const projectFiles = staging.staged.filter((s) => s.path !== '.gitattributes' && s.path !== '.gitignore');
    const message = formatCommitMessage({
      type: 'chore',
      title: 'start version history',
      kind: 'bootstrap',
      actor: actorTrailerId(actor, multiUser),
      changed: changedLinesFor(staging.staged),
      skipped: staging.skipped,
      ...(projectFiles.length > 0 ? { body: 'Existing files' } : {}),
    });
    const now = Math.floor(clock() / 1000);
    await commitStaged(git, {
      repo,
      staged: staging.staged,
      message,
      author: { ...PRODUCT_GIT_IDENTITY, date: now },
      committer: { ...PRODUCT_GIT_IDENTITY, date: now },
      parent: null,
      indexTag: 'bootstrap',
    });
    return repo;
  }

  async function walkProjectFiles(root: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, rel: string, depth: number) => {
      if (depth > 32) return;
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === '.git') continue;
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.')) continue;
          await walk(path.join(dir, entry.name), relPath, depth + 1);
        } else if (entry.isFile()) {
          if (entry.name.startsWith('.') && !rel) continue;
          out.push(relPath);
        }
      }
    };
    await walk(root, '', 0);
    return out.sort();
  }

  function commitEnvelope(outcome: CommitOutcome, staging: { staged: StagedPath[]; skipped: Array<{ path: string; reason: SkipReason }> }): CommitResult {
    if (outcome.kind === 'no-changes') return { kind: 'no-changes' };
    return {
      kind: 'committed',
      versionId: outcome.sha as ProjectVersionId,
      filesChanged: staging.staged.length,
      skipped: staging.skipped,
      parentVersionId: (outcome.parent ?? null) as ProjectVersionId | null,
      changes: staging.staged.map((entry) => ({ path: entry.path, status: entry.status })),
    };
  }

  async function lockKeyFor(root: string): Promise<string> {
    try {
      return await fs.realpath(root);
    } catch {
      return root;
    }
  }

  type WritableGuard =
    | { ok: true; root: string; repo?: RepoHandle; gitlab?: { actor: RunActor } }
    | { ok: false; result: CommitResult };

  async function guardWritable(project: HistoryProjectRecord, actor: RunActor | null = null): Promise<WritableGuard> {
    if (!available) return { ok: false, result: { kind: 'skipped', reason: 'unavailable' } };
    const c = await classify(project, actor);
    if (c.kind === 'mirror') return { ok: false, result: { kind: 'skipped', reason: 'mirror' } };
    if (c.kind === 'not-enabled') return { ok: false, result: { kind: 'skipped', reason: 'not-enabled' } };
    if (c.kind === 'outside') return { ok: false, result: { kind: 'skipped', reason: 'outside-projects-dir' } };
    if (c.kind === 'read-only') return { ok: false, result: { kind: 'skipped', reason: 'read-only' } };
    if (c.kind === 'invalid') return { ok: false, result: { kind: 'skipped', reason: 'unavailable' } };
    if (c.kind === 'unavailable') return { ok: false, result: { kind: 'skipped', reason: 'actor-required' } };
    // A clone is created only by fetch, run start and project open (F14c): a
    // file write on an unmaterialized clone records nothing and touches no network.
    if (c.kind === 'gitlab-unmaterialized') return { ok: false, result: { kind: 'skipped', reason: 'gitlab-pending' } };
    if (c.kind === 'gitlab') {
      // F14d §4.2: writes land on the actor's own line once the scaffold is ready.
      const hooks = options.gitlab;
      if (!hooks || !actor?.gitlab) return { ok: false, result: { kind: 'skipped', reason: hooks ? 'actor-required' : 'gitlab-pending' } };
      if (!hooks.isScaffoldReady(project)) return { ok: false, result: { kind: 'skipped', reason: 'gitlab-pending' } };
      let repo: RepoHandle;
      try {
        repo = await hooks.ownRepo(actor, project);
      } catch (err) {
        if (err instanceof ProjectHistoryError) throw err;
        log('[project-history] own line unavailable', err);
        return { ok: false, result: { kind: 'skipped', reason: 'unavailable' } };
      }
      return { ok: true, root: repo.root, repo, gitlab: { actor } };
    }
    return { ok: true, root: c.repoRoot };
  }

  function validatePaths(project: HistoryProjectRecord, paths: readonly string[], opts?: FlowInternalAccessOptions): string[] {
    const out: string[] = [];
    for (const raw of paths) {
      try {
        const rel = validateProjectPath(raw, opts);
        assertVisibleForImportedProject(rel, project.metadata ?? undefined);
        if (rel.split('/').some((seg) => seg === '.git')) continue;
        out.push(rel);
      } catch {
        // skipped silently: reserved/invalid paths never reach git (recorded by stagePaths when reserved)
        if (isReservedProjectFilePath(raw)) out.push(String(raw).replace(/\\/gu, '/'));
      }
    }
    return out;
  }

  // Paths claimed by commits waiting on a project's lock. A bootstrap that
  // runs while several first-run commits are queued must leave every queued
  // path to its own version instead of folding them into "Existing files".
  const inflightPaths = new Map<string, Map<symbol, readonly string[]>>();

  /**
   * #70: the `.gitignore` V1 → V2 migration of a managed or GitLab repo. While
   * the line's committed `.gitignore` is still exactly V1, the daemon writes V2
   * into the work tree and this version records it together with every file
   * the V1 rule had hidden (`vendor/**`). Idempotent: once V2 is committed it
   * adds nothing. A `.gitignore` that is not V1 is the user's and is left alone.
   */
  async function ignoreMigrationCandidates(repo: RepoHandle, head: string | null, scope: IgnoredDirScope, external: boolean): Promise<string[]> {
    if (scope !== 'managed' || !head || repo.subdir) return [];
    // A GitLab clone's `info/exclude` was written once, at clone time.
    if (external) await writeInfoExclude(repo.gitDir, scope);
    // The work tree moves to V2 even when the line already has it: a teammate's
    // clone keeps its own `.gitignore` across materializations (daemon-owned
    // files are skipped there), and a stale V1 would keep `vendor/` ignored.
    // Writes only a missing or exact-V1 file.
    await writeHistoryDotfiles(repo.root, { scope, migrateIgnore: true });
    let committed: string;
    try {
      committed = (await readBlob(git, repo, head, '.gitignore')).buffer.toString('utf8');
    } catch {
      return [];
    }
    if (committed !== PROJECT_HISTORY_GITIGNORE_V1) return [];
    return ['.gitignore', ...(await formerlyIgnoredFiles(repo.root))];
  }

  /** Puts every DAEMON_OWNED candidate back to its head-tree content (or removes it when absent there) and drops it from the list. */
  async function restoreDaemonOwned(repo: RepoHandle, head: string, paths: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    for (const raw of paths) {
      const rel = String(raw).replace(/\\/gu, '/').replace(/^\/+/u, '');
      if (!DAEMON_OWNED_HISTORY_FILES.has(rel)) { out.push(raw); continue; }
      const target = path.join(repo.root, rel);
      try {
        const { buffer } = await readBlob(git, repo, head, rel);
        const st = await fs.lstat(target).catch(() => null);
        if (st?.isSymbolicLink()) await fs.unlink(target);
        const current = st?.isFile() ? await fs.readFile(target).catch(() => null) : null;
        if (!current || !current.equals(buffer)) await writeManagedProjectFileNoFollow(target, buffer);
      } catch {
        // Not in the head tree: an agent-created daemon-owned file is dropped from the line.
        const st = await fs.lstat(target).catch(() => null);
        if (st && !st.isDirectory()) await fs.unlink(target).catch(() => undefined);
      }
      log(`[project-history] ${repo.root}: ${rel} is daemon-owned on a GitLab project; the write was reverted before recording`);
    }
    return out;
  }

  async function doCommit(
    project: HistoryProjectRecord,
    guard: Extract<WritableGuard, { ok: true }>,
    paths: readonly string[],
    build: (changed: ChangedFileLine[], skipped: Array<{ path: string; reason: SkipReason }>) => CommitMessageInput,
    identity: { author: GitIdentity; committer: GitIdentity },
    indexTag: string,
    beforeUpdateRef?: (() => Promise<void>) | null,
    pathOptions?: FlowInternalAccessOptions,
  ): Promise<CommitResult> {
    const root = guard.root;
    // GitLab clones lock on the git dir (same key as clone.ts / scaffold.ts); managed repos on the root.
    const key = guard.repo ? await lockKeyFor(guard.repo.gitDir) : await lockKeyFor(root);
    return withRepoLock(key, async () => {
      const exclude = new Set<string>(paths);
      for (const claimed of inflightPaths.get(project.id)?.values() ?? []) for (const p of claimed) exclude.add(p);
      const scope = ignoredDirScopeFor(project.metadata);
      const repo = guard.repo ?? (await ensureRepo(root, null, exclude, scope));
      const head = await readHead(git, repo);
      if (guard.repo && !head) return { kind: 'skipped', reason: 'gitlab-pending' };
      const headPaths = await listTreePaths(git, repo, head);
      // F14d J7: on a GitLab line the daemon-owned files (`.gitlab-ci.yml`, dotfiles) are a constant
      // per project; an agent's or editor's write to them is put back to the line's version before
      // staging, so run/edit commits never carry them (and the team version never learns a foreign CI).
      const restored = guard.repo && head ? await restoreDaemonOwned(repo, head, paths) : paths;
      const stagedCandidates = [...restored, ...(await ignoreMigrationCandidates(repo, head, scope, Boolean(guard.repo)))];
      const staging = await stagePaths(git, repo, stagedCandidates, limits, headPaths, pathOptions);
      if (staging.staged.length === 0) return { kind: 'no-changes' };
      const work = guard.repo?.ref ? (guard.repo.ref.split('/').pop() ?? null) : null;
      const message = formatCommitMessage({ ...build(changedLinesFor(staging.staged), staging.skipped), ...(work ? { work } : {}) });
      const outcome = await commitStaged(git, {
        repo,
        staged: staging.staged,
        message,
        author: identity.author,
        committer: identity.committer,
        parent: head,
        indexTag,
        beforeUpdateRef: beforeUpdateRef ?? null,
        ...(guard.repo?.ref ? { ref: guard.repo.ref } : {}),
      });
      const result = commitEnvelope(outcome, staging);
      if (result.kind === 'committed') {
        const kind = build([], []).kind;
        options.onVersion?.(project.id, result.versionId, kind === 'bootstrap' || kind === 'merge' || kind === 'resolve' || kind === 'connect' ? 'import' : kind === 'ds-version' ? 'chore' : kind === 'ds-upgrade' ? 'edit' : kind);
      }
      return result;
    });
  }

  /** Claims `paths` for `projectId` synchronously; returns the release. */
  function claimPaths(projectId: string, rawPaths: readonly string[]): () => void {
    const claim = Symbol('commit');
    const claims = inflightPaths.get(projectId) ?? new Map<symbol, readonly string[]>();
    claims.set(claim, rawPaths.map((p) => String(p).replace(/\\/gu, '/').replace(/^\/+/u, '')));
    inflightPaths.set(projectId, claims);
    return () => {
      claims.delete(claim);
      if (claims.size === 0 && inflightPaths.get(projectId) === claims) inflightPaths.delete(projectId);
    };
  }

  async function commitRun(input: CommitRunInput): Promise<CommitResult> {
    const release = claimPaths(input.project.id, input.paths);
    try {
      return await commitRunInner(input);
    } finally {
      release();
    }
  }

  async function commitRunInner(input: CommitRunInput): Promise<CommitResult> {
    const guard = await guardWritable(input.project, input.actor ?? null);
    if (!guard.ok) return guard.result;
    const paths = validatePaths(input.project, input.paths);
    if (paths.length === 0) return { kind: 'skipped', reason: 'empty' };
    const designSystem = (() => {
      try { return options.designSystemFor?.(input.project.id) ?? null; } catch { return null; }
    })();
    const endedAtSec = typeof input.endedAt === 'number' && Number.isFinite(input.endedAt) ? Math.floor(input.endedAt / 1000) : Math.floor(clock() / 1000);
    const author = { ...authorIdentityFor(input.actor, multiUser), date: endedAtSec };
    const committer = { ...PRODUCT_GIT_IDENTITY, date: Math.floor(clock() / 1000) };
    const result = await doCommit(
      input.project,
      guard,
      paths,
      (changed, skipped) => {
        const scope = inferScope(changed);
        const page = changed.find((c) => /\.html?$/iu.test(c.path))?.path ?? null;
        return {
          type: inferType(changed, { repair: input.repair === true }),
          scope,
          title: runTitleFromPrompt(input.prompt, { page: page ? pageScopeFor(page) : null, agentId: input.agentId ?? null }),
          body: input.prompt ?? null,
          changed,
          kind: 'run',
          runId: input.runId,
          conversationId: input.conversationId ?? null,
          messageId: input.messageId ?? null,
          agentId: input.agentId ?? null,
          model: input.model ?? null,
          actor: actorTrailerId(input.actor, multiUser),
          designSystem,
          taskId: input.taskId ?? null,
          parentRunId: input.parentRunId ?? null,
          contended: input.contended === true,
          skipped,
        };
      },
      { author, committer },
      input.runId,
      input.beforeUpdateRef,
    );
    if (result.kind === 'committed' && guard.gitlab) options.gitlab?.afterCommit?.(guard.gitlab.actor, input.project, result.versionId, 'run');
    return result;
  }

  function requestMessage(input: CommitEditInput, changed: ChangedFileLine[], skipped: Array<{ path: string; reason: SkipReason }>): CommitMessageInput {
    const kind = input.kind ?? 'edit';
    const scope = pageScopeFor(input.path);
    const actor = actorTrailerId(input.actor, multiUser);
    if (kind === 'revert') {
      return { type: 'revert', scope, title: input.title ?? 'restore an earlier page version', kind: 'revert', actor, changed, skipped, restoreOf: input.restoreOf ?? null, restorePath: input.path };
    }
    if (kind === 'chore') {
      return { type: 'chore', scope: null, title: input.title ?? `update ${input.path}`, kind: 'chore', actor, changed, skipped };
    }
    return { type: 'edit', scope, title: input.label?.trim() || 'Manual edit', kind: 'edit', actor, changed, skipped };
  }

  async function commitNow(input: CommitEditInput, retryGitLabLease = false): Promise<CommitResult> {
    const release = claimPaths(input.project.id, [input.path, ...(input.extraPaths ?? [])]);
    try {
      return await commitNowInner(input, retryGitLabLease);
    } finally {
      release();
    }
  }

  async function commitNowInner(input: CommitEditInput, retryGitLabLease: boolean): Promise<CommitResult> {
    const actor = input.actor ?? null;
    const guard = await guardWritable(input.project, actor).catch(async (error: unknown) => {
      // Background edits have already written the file. Keep the commit in flight
      // until this retry settles so a share can flush it before reading the saved line.
      if (!retryGitLabLease || !(error instanceof ProjectHistoryError)
        || error.code !== 'GITLAB_LEASE_RATE_LIMITED' || error.details?.retryable !== true) throw error;
      const seconds = error.details.retryAfterSec;
      if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 60) throw error;
      await delay(seconds * 1000);
      return guardWritable(input.project, actor);
    });
    if (!guard.ok) return guard.result;
    const pathOptions = { [FLOW_INTERNAL_ACCESS]: input[FLOW_INTERNAL_ACCESS] === true };
    const paths = validatePaths(input.project, [input.path, ...(input.extraPaths ?? [])], pathOptions);
    if (paths.length === 0) return { kind: 'skipped', reason: 'empty' };
    const now = Math.floor(clock() / 1000);
    const author = { ...authorIdentityFor(input.actor, multiUser), date: now };
    const committer = { ...PRODUCT_GIT_IDENTITY, date: now };
    const result = await doCommit(input.project, guard, paths, (changed, skipped) => requestMessage(input, changed, skipped), { author, committer }, input.kind ?? 'edit', null, pathOptions);
    if (result.kind === 'committed' && guard.gitlab) options.gitlab?.afterCommit?.(guard.gitlab.actor, input.project, result.versionId, 'edit');
    return result;
  }

  // ------------------------------------------------------- edit debounce --
  // One pending batch per (project, editor) for BOTH manual edits and
  // request-driven chores (uploads, sketch autosave, kit saves, DESIGN.md): a
  // burst becomes one version, staged from that editor's work tree and
  // recorded under that editor's identity — one user's batch never carries
  // another user's paths. Edits and chores never share a batch (different
  // titles and kinds); an edit arriving while a chore batch of the same editor
  // is pending flushes the chore first, and vice versa. While a run that can
  // touch the editor's work tree is active (`runBlocks`) the batch is held
  // (re-armed) and commits right after the run ends instead of being dropped,
  // so a `logo.png` uploaded mid-run still gets a version.
  interface PendingEdit {
    timer: ReturnType<typeof setTimeout> | null;
    paths: Set<string>;
    latest: CommitEditInput;
  }
  const pendingEdits = new Map<string, PendingEdit>();
  /** Edit commits under way per batch key, so a flush (restore, shutdown) can await them. */
  const inflightEdits = new Map<string, Set<Promise<CommitResult>>>();
  const ACTIVE_RUN_RECHECK_MS = 500;

  /** The editor a batch belongs to: the hub user in multi-user mode, the machine otherwise. */
  const editorOf = (actor: RunActor | null | undefined): string | null => (multiUser ? actor?.hubUserId ?? null : null);
  const editKey = (projectId: string, actor: RunActor | null | undefined, batch?: string): string =>
    JSON.stringify(batch ? [projectId, editorOf(actor), batch] : [projectId, editorOf(actor)]);
  const editKeyProject = (key: string): string => (JSON.parse(key) as [string, string | null])[0];
  /** Every batch key (edit and named batches) of one editor on one project. */
  const editorKeys = (projectId: string, actor: RunActor | null | undefined): Set<string> => {
    const editor = editorOf(actor);
    const keys = new Set([editKey(projectId, actor)]);
    for (const key of [...pendingEdits.keys(), ...inflightEdits.keys()]) {
      const [p, e] = JSON.parse(key) as [string, string | null];
      if (p === projectId && e === editor) keys.add(key);
    }
    return keys;
  };
  const beforeRestoreHooks: Array<(project: HistoryProjectRecord, actor: RunActor | null) => Promise<void>> = [];

  /**
   * Whether an active run can touch `actor`'s work tree on `project`. A GitLab
   * project gives every user their own clone, so only the actor's own runs
   * count there (A5/B7); a managed or imported project is one shared work tree,
   * so any run does. Single-user daemons never scope by actor.
   */
  function runBlocks(project: HistoryProjectRecord, actor: RunActor | null | undefined): boolean {
    if (multiUser && actor && isGitLabBacked(project.metadata)) return options.hasActiveRun(project.id, actor);
    return options.hasActiveRun(project.id);
  }

  function batchTitle(pending: PendingEdit): string | null {
    if ((pending.latest.kind ?? 'edit') !== 'chore') return pending.latest.title ?? null;
    if (pending.paths.size > 1) return `add ${pending.paths.size} files`;
    return pending.latest.title ?? null;
  }

  function commitTracked(key: string, input: CommitEditInput): Promise<CommitResult> {
    const set = inflightEdits.get(key) ?? new Set<Promise<CommitResult>>();
    inflightEdits.set(key, set);
    const commit = commitNow(input, true);
    set.add(commit);
    const done = () => {
      set.delete(commit);
      if (set.size === 0 && inflightEdits.get(key) === set) inflightEdits.delete(key);
    };
    commit.then(done, done);
    return commit;
  }

  function commitBatch(key: string, pending: PendingEdit): Promise<CommitResult> {
    const paths = Array.from(pending.paths);
    const latest = pending.latest;
    return commitTracked(key, { ...latest, title: batchTitle(pending), path: paths[0] ?? latest.path, extraPaths: paths.slice(1) });
  }

  function commitEdit(input: CommitEditInput): void {
    const kind = input.kind ?? 'edit';
    const key = editKey(input.project.id, input.actor, input.batch);
    // F14d D7: GitLab-backed projects record manual edits immediately (per-project
    // `commitNow`, then push); the service-level debounce is for managed repos.
    if (isGitLabBacked(input.project.metadata) && options.gitlab && !runBlocks(input.project, input.actor)) {
      void commitTracked(key, input).catch((err) => log('[project-history] edit commit failed', err));
      return;
    }
    let existing = pendingEdits.get(key);
    if (existing && (existing.latest.kind ?? 'edit') !== kind) {
      // Different kind → flush the other batch now and start a fresh one.
      void flushKey(key);
      existing = undefined;
    }
    if (existing) {
      existing.paths.add(input.path);
      for (const p of input.extraPaths ?? []) existing.paths.add(p);
      existing.latest = input;
      if (existing.timer) clearTimeout(existing.timer);
    }
    const pending: PendingEdit = existing ?? { timer: null, paths: new Set([input.path, ...(input.extraPaths ?? [])]), latest: input };
    pendingEdits.set(key, pending);
    const arm = (delay: number) => {
      pending.timer = setTimeout(fire, delay);
      pending.timer.unref?.();
    };
    const fire = () => {
      pending.timer = null;
      if (pendingEdits.get(key) !== pending) return;
      if (runBlocks(pending.latest.project, pending.latest.actor)) {
        // Held until the run's terminal commit has happened.
        arm(ACTIVE_RUN_RECHECK_MS);
        return;
      }
      pendingEdits.delete(key);
      commitBatch(key, pending).catch((err) => log('[project-history] edit commit failed', err));
    };
    if (coalesceMs <= 0 && !runBlocks(input.project, input.actor)) {
      fire();
      return;
    }
    arm(Math.max(coalesceMs, 0));
  }

  /** Commits the batch under `key` now (if any) and awaits every edit commit under way for it. */
  async function flushKey(key: string): Promise<CommitResult[]> {
    const pending = pendingEdits.get(key);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = null;
      pendingEdits.delete(key);
      void commitBatch(key, pending).catch(() => undefined);
    }
    const commits = Array.from(inflightEdits.get(key) ?? []);
    const settled = await Promise.allSettled(commits);
    const out: CommitResult[] = [];
    for (const r of settled) {
      if (r.status === 'fulfilled') out.push(r.value);
      else log('[project-history] edit commit failed', r.reason);
    }
    return out;
  }

  async function flushEdits(projectId?: string, actor?: RunActor | null): Promise<void> {
    const keys = new Set<string>();
    if (projectId !== undefined && actor !== undefined) {
      for (const key of editorKeys(projectId, actor)) keys.add(key);
    } else {
      for (const key of [...pendingEdits.keys(), ...inflightEdits.keys()]) {
        if (projectId === undefined || editKeyProject(key) === projectId) keys.add(key);
      }
    }
    await Promise.all(Array.from(keys, (key) => flushKey(key)));
  }

  // --------------------------------------------------------------- reads --
  /**
   * F14e §4 — a `ref` on a GitLab read: the default branch or the requester's own
   * line resolve as before; another user's line reads `refs/remotes/origin/<ref>`
   * read-only from the requester's clone (D2). Never a network call.
   */
  function resolveGitLabReadRef(project: HistoryProjectRecord, actor: RunActor | null, raw: string): { ref: string; own: boolean } {
    const defaultBranch = String((project.metadata?.gitlab as { defaultBranch?: string } | undefined)?.defaultBranch ?? 'main');
    const short = raw.startsWith('refs/heads/') ? raw.slice('refs/heads/'.length) : raw.startsWith('refs/remotes/origin/') ? raw.slice('refs/remotes/origin/'.length) : raw;
    if (short === defaultBranch && isDefaultBranchName(short)) return { ref: remoteTrackingRef(defaultBranch), own: false };
    const parsed = parseOwnBranch(short);
    if (!parsed) throw new GitLabRefError('GITLAB_REF_INVALID', 400, 'not a Design Loom work-line ref');
    if (actor?.gitlab && parsed.gitlabId === actor.gitlab.id) return { ref: parsed.ref, own: true };
    return { ref: `refs/remotes/origin/${short}`, own: false };
  }

  async function readableRepo(project: HistoryProjectRecord, actor: RunActor | null = null, ref: string | null = null): Promise<{ repo: RepoHandle; readOnly: boolean; uninitialized?: boolean } | null> {
    if (!available) throw new ProjectHistoryError('HISTORY_UNAVAILABLE', 503, 'version history needs git on this machine');
    // The grammar is checked before any spawn (T-work-d: `ref=../x` → 400, zero spawns).
    const target = ref && isGitLabBacked(project.metadata) ? resolveGitLabReadRef(project, actor, ref) : null;
    const c = await classify(project, actor);
    if (c.kind === 'invalid') throw HISTORY_UNAVAILABLE_ERROR();
    if (c.kind === 'mirror' || c.kind === 'not-enabled' || c.kind === 'outside' || c.kind === 'unavailable') return null;
    // F14c: the requester's clone lists the remote default branch; F14d: the own line once the scaffold is ready.
    if (c.kind === 'gitlab') {
      // F14e: a teammate line or the team version is a read-only view of the requester's clone (K1).
      if (target && !target.own) return { repo: { ...c.repo, ref: target.ref }, readOnly: true };
      if (options.gitlab && actor?.gitlab && options.gitlab.isScaffoldReady(project)) {
        try {
          const repo = await options.gitlab.ownRepo(actor, project);
          return { repo, readOnly: false };
        } catch {
          // fall through to the read-only default-branch view
        }
      }
      return { repo: c.repo, readOnly: true };
    }
    if (c.kind === 'gitlab-unmaterialized') {
      const { root, gitDir } = cloneRootFor(options.dataDir, actor!.hubUserId, project.id);
      return { repo: { root, gitDir, layout: 'external', ref: 'HEAD' }, readOnly: true, uninitialized: true };
    }
    // Reads never initialize: an uninitialized managed repo lists as empty
    // and the first commit (run/edit/restore) creates it.
    if (c.kind === 'read-only') {
      const top = (await isGitWorkTree(c.repoRoot)) ? c.repoRoot : await enclosingRepoTopLevel(c.repoRoot);
      if (!top) return null;
      const relTop = path.relative(top, c.repoRoot).replaceAll('\\', '/');
      const subdir = relTop.length > 0 && !relTop.startsWith('..') ? `${relTop}/` : null;
      return { repo: { root: top, gitDir: path.join(top, '.git'), ref: 'HEAD', ...(subdir ? { subdir } : {}) }, readOnly: true };
    }
    if (!(await isGitWorkTree(c.repoRoot))) return { repo: repoFor(c.repoRoot), readOnly: false, uninitialized: true };
    return { repo: repoFor(c.repoRoot), readOnly: false };
  }

  async function list(project: HistoryProjectRecord, opts: { cursor?: string | null; limit?: number } & HistoryReadOptions = {}): Promise<ProjectHistoryResponse> {
    const avail = await availability(project, opts);
    if (!avail.available) return { ...avail, versions: [], nextCursor: null, current: null };
    const r = await readableRepo(project, opts.actor ?? null, opts.ref ?? null);
    if (!r) return { available: false, reason: 'not-enabled', versions: [], nextCursor: null, current: null };
    if (r.uninitialized) return { ...avail, versions: [], nextCursor: null, current: null };
    const result = await listVersions(readDeps, r.repo, { ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}), ...(opts.limit !== undefined ? { limit: opts.limit } : {}) });
    // F14e: `Published` — versions already part of the team version (one ancestor walk per list, D4).
    if (isGitLabBacked(project.metadata) && result.versions.length > 0) await markMergedInto(r.repo, project, result.versions);
    let storage: ProjectHistoryResponse['storage'];
    try {
      const counts = await countObjects(git, r.repo);
      storage = { sizeBytes: counts.sizeBytes, lastMaintainedAt: lastMaintainedAt.get(project.id) ?? null };
    } catch {
      storage = undefined;
    }
    return { ...avail, readOnly: r.readOnly, versions: result.versions, nextCursor: result.nextCursor, current: result.current, ...(storage ? { storage } : {}) };
  }

  /**
   * F14e D4: mark each listed version that is reachable from the team head
   * (`refs/remotes/origin/<default>`) with `mergedInto`. One `rev-list` over the
   * team head bounded by the page's oldest commit; a missing team head leaves
   * the field absent.
   */
  async function markMergedInto(repo: RepoHandle, project: HistoryProjectRecord, versions: ProjectVersionSummary[]): Promise<void> {
    const defaultBranch = String((project.metadata?.gitlab as { defaultBranch?: string } | undefined)?.defaultBranch ?? 'main');
    let teamHead: string | null = null;
    try { teamHead = await readHead(git, { ...repo, ref: remoteTrackingRef(defaultBranch) }); } catch { teamHead = null; }
    if (!teamHead) return;
    const oldest = versions[versions.length - 1]!.versionId;
    let reachable: Set<string>;
    try {
      // Everything the team head reaches that is newer than the page's oldest version, plus the oldest itself.
      const r = await git.run('rev-list', ['--end-of-options', teamHead, `^${oldest}`], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
      reachable = new Set(r.stdout.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean));
      const o = await git.run('merge-base', ['--is-ancestor', '--end-of-options', oldest, teamHead], { ...repoRunOpts(repo), okExitCodes: [0, 1], timeoutMs: GIT_TIMEOUTS.read });
      if (o.exitCode === 0) reachable.add(oldest);
    } catch {
      return;
    }
    const at = clock();
    for (const v of versions) if (reachable.has(v.versionId)) v.mergedInto = { versionId: teamHead as ProjectVersionId, at };
  }

  async function requireRepo(project: HistoryProjectRecord, actor: RunActor | null = null, ref: string | null = null): Promise<{ repo: RepoHandle; readOnly: boolean }> {
    const r = await readableRepo(project, actor, ref);
    if (!r) throw new ProjectHistoryError('HISTORY_DISABLED_FOR_PROJECT', 409, 'version history is not enabled for this project');
    if (r.uninitialized) throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'no versions yet');
    return r;
  }

  async function detail(project: HistoryProjectRecord, versionId: string, opts: HistoryReadOptions = {}): Promise<ProjectVersionDetail> {
    assertVersionId(versionId);
    const { repo } = await requireRepo(project, opts.actor ?? null);
    const { commit, files, summary } = await readCommit(readDeps, repo, versionId);
    return { version: summary, prompt: commit.parsed.kind === 'run' ? commit.parsed.body : commit.parsed.body, files };
  }

  function checkPath(project: HistoryProjectRecord, raw: string): string {
    let rel: string;
    try {
      rel = validateProjectPath(raw);
      assertVisibleForImportedProject(rel, project.metadata ?? undefined);
    } catch (err) {
      throw new ProjectHistoryError('BAD_REQUEST', 400, err instanceof Error ? err.message : 'invalid path');
    }
    if (rel.split('/').some((seg) => seg === '.git')) throw new ProjectHistoryError('BAD_REQUEST', 400, 'invalid path');
    return rel;
  }

  async function fileHistory(project: HistoryProjectRecord, rawPath: string, opts: { cursor?: string | null; limit?: number } & HistoryReadOptions = {}) {
    const rel = checkPath(project, rawPath);
    // F14e §4: `ref` lists the page's history on another work line (read-only, from the requester's clone).
    const { repo } = await requireRepo(project, opts.actor ?? null, opts.ref ?? null);
    const result = await listVersions(readDeps, repo, { ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}), ...(opts.limit !== undefined ? { limit: opts.limit } : {}), path: rel });
    const versions = result.versions.map((v) => {
      const change = result.pathChanges?.get(v.versionId) ?? { change: 'modified' as const, pathAtVersion: rel };
      return { ...v, change: change.change, pathAtVersion: change.pathAtVersion || rel };
    });
    return { path: rel, versions, nextCursor: result.nextCursor };
  }

  async function blob(project: HistoryProjectRecord, versionId: string, rawPath: string, opts: HistoryReadOptions = {}): Promise<{ buffer: Buffer; size: number }> {
    assertVersionId(versionId);
    const rel = checkPath(project, rawPath);
    const { repo } = await requireRepo(project, opts.actor ?? null);
    if (!(await commitExists(git, repo, versionId))) {
      throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'version not found');
    }
    return blobFromRepo(repo, versionId, rel);
  }

  async function blobFromRepo(repo: RepoHandle, versionId: string, rel: string) {
    const { buffer, entry } = await readBlob(git, repo, versionId, rel);
    return { buffer, size: entry.size };
  }

  /**
   * F14e §5: the file listing of a version, so a read-only view of a teammate's
   * work (or the team version) lists *that* tree rather than the requester's own
   * files. Same omissions as the live listing (`projects.ts listFiles`): any
   * dot segment, ignored dependency dirs, `.artifact.json` sidecars, and paths
   * an imported project hides. Read from the requester's clone like `blob`.
   */
  async function files(project: HistoryProjectRecord, versionId: string, opts: HistoryReadOptions = {}): Promise<ProjectVersionFilesResponse> {
    assertVersionId(versionId);
    const { repo } = await requireRepo(project, opts.actor ?? null);
    if (!(await commitExists(git, repo, versionId))) {
      throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'version not found');
    }
    return filesFromRepo(project, repo, versionId);
  }

  async function filesFromRepo(project: HistoryProjectRecord, repo: RepoHandle, versionId: string): Promise<ProjectVersionFilesResponse> {
    const { summary } = await readCommit(readDeps, repo, versionId);
    const entries = await listTreeEntries(git, repo, versionId);
    const out: ProjectFile[] = [];
    for (const entry of entries.values()) {
      if (entry.type !== 'blob') continue;
      const segments = entry.path.split('/');
      if (segments.some((seg) => seg.startsWith('.'))) continue;
      if (segments.slice(0, -1).some((seg) => isIgnoredProjectDirName(seg, ignoredDirScopeFor(project.metadata)))) continue;
      if (entry.path.endsWith('.artifact.json')) continue;
      try {
        assertVisibleForImportedProject(entry.path, project.metadata ?? undefined);
      } catch {
        continue;
      }
      out.push({ name: entry.path, path: entry.path, type: 'file', size: entry.size, mtime: summary.createdAt, kind: kindFor(entry.path), mime: mimeFor(entry.path) });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return { version: summary, files: out };
  }

  async function openSavedOwnRevision(project: HistoryProjectRecord, actor: RunActor | null): Promise<SavedProjectRevision | null> {
    const hooks = options.gitlab;
    if (!available || !actor?.gitlab || !hooks?.currentOwnRef || !hooks.isScaffoldReady(project)) return null;
    const clone = await classify(project, actor);
    if (clone.kind !== 'gitlab') return null;
    const ref = assertOwnBranchRef(actor, hooks.currentOwnRef(actor, project.id)).ref;
    const repo = { ...clone.repo, ref };
    const versionId = await readHead(git, repo);
    if (!versionId) return null;
    const { files } = await filesFromRepo(project, repo, versionId);
    return { files, blob: (name) => blobFromRepo(repo, versionId, checkPath(project, name)) };
  }

  async function compare(project: HistoryProjectRecord, from: string, to: string, opts: HistoryReadOptions = {}): Promise<ProjectHistoryCompareResponse> {
    const check = (v: string) => (v === 'working' ? 'working' as const : assertVersionId(v));
    const f = check(from);
    const t = check(to);
    const { repo } = await requireRepo(project, opts.actor ?? null);
    let response: ProjectHistoryCompareResponse;
    if (f === 'working' || t === 'working') {
      const key = await lockKeyFor(repo.root);
      response = await withRepoLock(key, () => compareVersions(readDeps, repo, f, t));
    } else {
      response = await compareVersions(readDeps, repo, f, t);
    }
    return withDependentPages(repo, response, f, t);
  }

  /**
   * B17: a changed non-page file names the pages that load it, read from the
   * side where it exists (`to` unless it was removed there; the version side
   * when the other side is the current files). Best effort — a failure leaves
   * the change list as it was.
   */
  async function withDependentPages(repo: RepoHandle, response: ProjectHistoryCompareResponse, from: string, to: string): Promise<ProjectHistoryCompareResponse> {
    const targets = response.files.filter((c) => c.kind !== 'html');
    if (targets.length === 0) return response;
    try {
      // The version whose pages are read for a change: where the file exists (`to`, or
      // `from` for a removal); when that side is the current files, the other one.
      const sideFor = (c: ProjectVersionFileChange): string | null => {
        const preferred = c.status === 'deleted' ? from : to;
        if (preferred !== 'working') return preferred;
        const other = preferred === from ? to : from;
        return other === 'working' ? null : other;
      };
      // `path` is the `to`-side name; a rename's `from` is the `from`-side name.
      const nameAt = (c: ProjectVersionFileChange, side: string): string => (side === to || c.status !== 'renamed' ? c.path : (c.from ?? c.path));
      const bySide = new Map<string, Set<string>>();
      for (const c of targets) {
        const side = sideFor(c);
        if (!side) continue;
        bySide.set(side, (bySide.get(side) ?? new Set()).add(nameAt(c, side)));
      }
      const found = new Map<string, string[]>();
      for (const [side, names] of bySide) {
        for (const [target, pages] of await dependentPages(git, repo, side, [...names])) found.set(`${side}\0${target}`, pages);
      }
      return {
        ...response,
        files: response.files.map((c) => {
          const side = c.kind === 'html' ? null : sideFor(c);
          const pages = side ? found.get(`${side}\0${nameAt(c, side)}`) : undefined;
          return pages && pages.length > 0 ? { ...c, affectsPages: pages } : c;
        }),
      };
    } catch {
      return response;
    }
  }

  // ------------------------------------------------------------- restore --
  /**
   * True when every version between `expected` (exclusive) and `head` is one
   * of the requester's own edits flushed by this restore — the page the
   * requester restored from is still the one they saw, only with their own
   * edit recorded on top.
   */
  async function onlyFlushedSince(repo: RepoHandle, head: string, expected: string, flushed: ReadonlySet<string>): Promise<boolean> {
    let cursor: string | undefined = head;
    for (let i = 0; i <= flushed.size && cursor; i++) {
      if (cursor === expected) return true;
      if (!flushed.has(cursor)) return false;
      cursor = (await readCommit(readDeps, repo, cursor)).commit.parents[0];
    }
    return cursor === expected;
  }

  async function restore(
    project: HistoryProjectRecord,
    versionId: string,
    opts: { path?: string | null; expectedCurrentVersionId?: string | null; actor?: RunActor | null },
  ): Promise<RestoreProjectVersionResponse> {
    assertVersionId(versionId);
    if (opts.expectedCurrentVersionId) assertVersionId(opts.expectedCurrentVersionId);
    const guard = await guardWritable(project, opts.actor ?? null);
    if (!guard.ok) {
      const reason = guard.result.kind === 'skipped' ? guard.result.reason : 'unavailable';
      if (reason === 'read-only' || reason === 'gitlab-pending') throw new ProjectHistoryError('HISTORY_REPO_READ_ONLY', 403, 'this folder keeps its own history; restore is not available');
      if (reason === 'actor-required') throw new ProjectHistoryError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in user');
      if (reason === 'unavailable') throw available ? HISTORY_UNAVAILABLE_ERROR() : new ProjectHistoryError('HISTORY_UNAVAILABLE', 503, 'version history needs git on this machine');
      throw new ProjectHistoryError('HISTORY_DISABLED_FOR_PROJECT', 409, 'version history is not enabled for this project');
    }
    if (runBlocks(project, opts.actor)) throw new ProjectHistoryError('HISTORY_PROJECT_BUSY', 409, 'wait for the running task to finish');
    const rel = opts.path ? checkPath(project, opts.path) : null;
    // B19: the requester's debounced edits become versions before anything is
    // rewritten; otherwise the batch would later record the restored bytes
    // and the edit would be gone from history. Outside the repo lock: the
    // flushed commits take it themselves.
    // Owners of their own debounce (the project outline) hand their pending work over first.
    for (const hook of beforeRestoreHooks) await hook(project, opts.actor ?? null).catch((err) => log('[project-history] before-restore hook failed', err));
    const flushed = new Set<string>();
    for (const key of editorKeys(project.id, opts.actor)) {
      for (const r of await flushKey(key)) if (r.kind === 'committed') flushed.add(r.versionId);
    }
    // F14e D6: on a GitLab project the target is always the requester's own line
    // (`guardWritable` → `ownRepo`); a teammate's version is a legal read-only
    // source in the requester's clone. Lock on the git dir like every other own-line write.
    const key = guard.repo ? await lockKeyFor(guard.repo.gitDir) : await lockKeyFor(guard.root);
    return withRepoLock(key, async () => {
      const repo = guard.repo ?? (await ensureRepo(guard.root, opts.actor, new Set(), ignoredDirScopeFor(project.metadata)));
      const head = await readHead(git, repo);
      if (!head) throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'no versions yet');
      if (opts.expectedCurrentVersionId && opts.expectedCurrentVersionId !== head && !(await onlyFlushedSince(repo, head, opts.expectedCurrentVersionId, flushed))) {
        throw new ProjectHistoryError('HISTORY_CONFLICT', 409, 'something changed meanwhile; review and try again');
      }
      if (runBlocks(project, opts.actor)) throw new ProjectHistoryError('HISTORY_PROJECT_BUSY', 409, 'wait for the running task to finish');
      // Nothing in the work tree has changed yet: a live ref lock means the
      // final update-ref would fail after the files were rewritten.
      await assertRefUnlocked(repo);
      const target = (await readCommit(readDeps, repo, versionId)).summary;
      const dateLabel = new Date(target.createdAt).toISOString().slice(0, 16).replace('T', ' ');
      const fileOps = {
        write: async (relPath: string, bytes: Buffer) => { await writeProjectFile(options.projectsDir, project.id, relPath, bytes, { actor: opts.actor ?? null }, project.metadata ?? undefined); },
        remove: async (relPath: string) => { await deleteProjectFile(options.projectsDir, project.id, relPath, project.metadata ?? undefined, { actor: opts.actor ?? null }); },
        readCurrent: async (relPath: string) => {
          try { return await fs.readFile(path.join(repo.root, relPath)); } catch { return null; }
        },
      };
      const now = Math.floor(clock() / 1000);
      const author = { ...authorIdentityFor(opts.actor, multiUser), date: now };
      const committer = { ...PRODUCT_GIT_IDENTITY, date: now };
      const actor = actorTrailerId(opts.actor, multiUser);
      const headPaths = await listTreePaths(git, repo, head);
      const work = guard.repo?.ref ? (guard.repo.ref.split('/').pop() ?? null) : null;

      if (rel) {
        if (isProtectedRequirementsPath(rel)) throw new ProjectHistoryError('BAD_REQUEST', 400, 'a requirements version cannot be restored; start a new draft from it instead');
        const plan = await planPageRestore(readDeps, repo, versionId, rel, fileOps);
        await fileOps.write(plan.path, plan.bytes);
        // Keep the legacy per-page store's current pointer coherent for HTML so
        // chat-card lineage still points at the bytes now on disk (§7).
        if (/\.html?$/iu.test(plan.path)) {
          try {
            await ensureCurrentProjectFileVersion(options.projectsDir, project.id, plan.path, plan.bytes.toString('utf8'), { source: 'restore', promptSource: 'restore', label: `Restored from ${dateLabel}` }, project.metadata ?? undefined);
          } catch (err) {
            log('[project-history] legacy version pointer refresh failed', err);
          }
        }
        const restored = [plan.path];
        if (plan.manifest) {
          try { await fileOps.write(plan.manifest.path, plan.manifest.bytes); restored.push(plan.manifest.path); } catch { /* manifest optional */ }
        }
        const staging = await stagePaths(git, repo, restored, limits, headPaths);
        const message = formatCommitMessage({
          type: 'revert', scope: pageScopeFor(rel), title: `restore version from ${dateLabel}`, kind: 'revert', actor,
          changed: changedLinesFor(staging.staged), skipped: staging.skipped, restoreOf: versionId, restorePath: rel, ...(work ? { work } : {}),
        });
        const outcome = await commitStaged(git, { repo, staged: staging.staged, message, author, committer, parent: head, indexTag: 'restore', ...(repo.ref && repo.layout === 'external' ? { ref: repo.ref } : {}) });
        if (outcome.kind !== 'committed') throw new ProjectHistoryError('HISTORY_NOTHING_TO_RESTORE', 409, 'the page already matches that version');
        options.onVersion?.(project.id, outcome.sha, 'revert');
        if (guard.gitlab) options.gitlab?.afterCommit?.(guard.gitlab.actor, project, outcome.sha, 'edit');
        const summary = (await readCommit(readDeps, repo, outcome.sha)).summary;
        return { version: summary, previousVersionId: head as ProjectVersionId, restoredFiles: restored };
      }

      const plan = await planProjectRestore(readDeps, repo, versionId);
      const applied = await applyProjectRestore(readDeps, repo, plan, fileOps);
      const touched = [...applied.written, ...applied.removed];
      const staging = await stagePaths(git, repo, touched, limits, headPaths);
      const message = formatCommitMessage({
        type: 'restore', title: `back to ${dateLabel}`, kind: 'restore', actor,
        changed: changedLinesFor(staging.staged), skipped: staging.skipped, restoreOf: versionId, ...(work ? { work } : {}),
      });
      const outcome = await commitStaged(git, { repo, staged: staging.staged, message, author, committer, parent: head, indexTag: 'restore', ...(repo.ref && repo.layout === 'external' ? { ref: repo.ref } : {}) });
      if (outcome.kind !== 'committed') throw new ProjectHistoryError('HISTORY_NOTHING_TO_RESTORE', 409, 'the project already matches that version');
      options.onVersion?.(project.id, outcome.sha, 'restore');
      if (guard.gitlab) options.gitlab?.afterCommit?.(guard.gitlab.actor, project, outcome.sha, 'edit');
      const residual = (await treesMatchIgnoringDotfiles(git, repo, versionId, outcome.sha)).filter((p) => !isProtectedRequirementsPath(p));
      const incomplete = Array.from(new Set([...applied.incomplete, ...residual]));
      const summary = (await readCommit(readDeps, repo, outcome.sha)).summary;
      return {
        version: summary,
        previousVersionId: head as ProjectVersionId,
        restoredFiles: applied.written,
        ...(incomplete.length > 0 ? { incomplete } : {}),
      };
    });
  }

  // ------------------------------------------------------------- F14i ----
  /**
   * §3.3 — history facts for `preflightConnect`. `classify` flattens the
   * internal union to the shape the refusal table names; `ensureHistory`
   * bootstraps a `not-enabled` managed repo (the one case a connect creates a
   * first version) and returns the head the push will be connected from.
   */
  const connectSeam: ProjectHistoryService['connectSeam'] = {
    async classify(project) {
      if (!available) return { kind: 'unavailable' };
      const c = await classify(project, null);
      if (c.kind === 'managed') return { kind: 'managed', repoRoot: c.repoRoot };
      if (c.kind === 'not-enabled') return { kind: 'not-enabled', repoRoot: projectRoot(project) };
      if (c.kind === 'gitlab' || c.kind === 'gitlab-unmaterialized') return { kind: 'gitlab' };
      if (c.kind === 'read-only' || c.kind === 'invalid' || c.kind === 'outside' || c.kind === 'mirror') return { kind: c.kind };
      return { kind: 'unavailable' };
    },
    async readHead(project) {
      if (!available) return null;
      const root = projectRoot(project);
      const { repo } = await ensureRepoInitialized(git, root, ignoredDirScopeFor(project.metadata));
      return readHead(git, repo);
    },
    async ensureHistory(project, actor) {
      if (!available) return null;
      const root = projectRoot(project);
      const key = await lockKeyFor(root);
      return withRepoLock(key, async () => {
        const repo = await ensureRepo(root, actor ?? null, new Set(), ignoredDirScopeFor(project.metadata));
        return readHead(git, repo);
      });
    },
  };

  async function setEnabled(project: HistoryProjectRecord, enabled: boolean) {
    if (!isImported(project)) throw new ProjectHistoryError('HISTORY_DISABLED_FOR_PROJECT', 409, 'managed projects always keep history');
    const c = await classify(project);
    if (c.kind === 'read-only' || c.kind === 'gitlab' || c.kind === 'gitlab-unmaterialized') throw new ProjectHistoryError('HISTORY_REPO_READ_ONLY', 403, 'this folder already keeps its own history');
    if (c.kind === 'invalid') throw HISTORY_UNAVAILABLE_ERROR();
    return enabled ? { mode: 'managed' as const, enabledAt: clock() } : null;
  }

  // --------------------------------------------------------- maintenance --
  const lastMaintainedAt = new Map<string, number>();
  async function sweep(signal?: AbortSignal): Promise<void> {
    if (!available) return;
    await sweepRepositories({ git, projectsDir: options.projectsDir, hasActiveRun: options.hasActiveRun, lockKeyFor, now: clock, log, ...(signal ? { signal } : {}), ...(options.gitlab?.externalRepos ? { externalRepos: options.gitlab.externalRepos } : {}) }, lastMaintainedAt);
  }
  /**
   * Run the maintenance sweep now and on an interval. The returned stop aborts
   * the pass in flight at its next repository and resolves once it has
   * returned, so nothing it does outlives the daemon's stores.
   */
  function startMaintenance(): () => Promise<void> {
    const interval = gcIntervalFromEnv(env);
    const controller = new AbortController();
    let inFlight: Promise<void> | null = null;
    const pass = () => {
      // A pass still running when the interval fires keeps the slot.
      if (controller.signal.aborted || inFlight) return;
      inFlight = sweep(controller.signal)
        .catch((err) => log('[project-history] maintenance sweep failed', err))
        .finally(() => { inFlight = null; });
    };
    const timer = setInterval(pass, interval);
    timer.unref?.();
    pass();
    return () => {
      clearInterval(timer);
      controller.abort();
      return inFlight ?? Promise.resolve();
    };
  }

  return {
    available,
    unavailableReason,
    git,
    limits,
    availability,
    commitRun,
    commitEdit,
    commitNow,
    flushEdits,
    list,
    detail,
    fileHistory,
    blob,
    files,
    openSavedOwnRevision,
    compare,
    restore,
    setEnabled,
    connectSeam,
    sweep,
    startMaintenance,
    setGitLabHooks: (hooks) => { if (hooks) options.gitlab = hooks; else delete options.gitlab; },
    addBeforeRestore: (hook) => { beforeRestoreHooks.push(hook); },
    calls: git.calls,
  };
}

export { MAIN_REF, GIT_TIMEOUTS, isGitMissingError };
export type { ProjectVersionSummary, ProjectVersionFileChange };
