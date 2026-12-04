// F13e §2.2–§2.4 — per-project lock, lazy init, staging filters, and the
// plumbing commit primitive (private index, CAS `update-ref`). Append-only,
// forward-only: nothing here ever rewrites `refs/heads/main`.

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { IGNORED_PROJECT_DIR_NAMES, IMPORTED_ONLY_IGNORED_DIR_NAMES, MANAGED_IGNORED_PROJECT_DIR_NAMES, type IgnoredDirScope } from '../../project-ignored-dirs.js';
import { FLOW_INTERNAL_ACCESS, isFlowInternalFilePath, isReservedProjectFilePath, validateProjectPath, type FlowInternalAccessOptions } from '../../projects.js';
import { isArtifactPath } from '../../runtimes/run-artifacts.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import {
  GIT_TIMEOUTS,
  GitCommandError,
  ProjectHistoryError,
  identityEnv,
  literalPathspec,
  splitNul,
  type GitIdentity,
  type GitTool,
} from './git.js';
import type { ChangedFileLine, SkipReason } from './message.js';

export const MAIN_REF = 'refs/heads/main';

// F14g: `.gitattributes` takes ONE pattern per line — the earlier multi-pattern
// form made git read `*.htm` etc. as (invalid) attribute names and drop every
// line, so no attribute was ever honoured. `writeHistoryDotfiles` rewrites the
// stale text on sight; the committed copy follows with the next version.
const GITATTRIBUTE_GROUPS: Array<[string[], string]> = [
  [['*.html', '*.htm', '*.css', '*.svg'], 'text eol=lf -merge'],
  [['*.js', '*.jsx', '*.ts', '*.tsx', '*.json'], 'text eol=lf merge=ours'],
  [['*.md'], 'text eol=lf'],
  [['*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.avif', '*.mp4', '*.mov', '*.webm', '*.mp3', '*.wav', '*.m4a', '*.woff', '*.woff2', '*.ttf', '*.otf', '*.pdf', '*.docx'], 'binary'],
];
export const PROJECT_HISTORY_GITATTRIBUTES_V1 = `# Design Loom project history — rendered design artefacts are never auto-merged.
${GITATTRIBUTE_GROUPS.flatMap(([patterns, attrs]) => patterns.map((p) => `${p.padEnd(10)} ${attrs}`)).join('\n')}
`;
/** The pre-F14g text (one line per group): recognised so it can be replaced. */
export const PROJECT_HISTORY_GITATTRIBUTES_LEGACY = `# Design Loom project history — rendered design artefacts are never auto-merged.
*.html *.htm *.css *.svg          text eol=lf -merge
*.js *.jsx *.ts *.tsx *.json      text eol=lf merge=ours
*.md                              text eol=lf
*.png *.jpg *.jpeg *.gif *.webp *.avif *.mp4 *.mov *.webm *.mp3 *.wav *.m4a *.woff *.woff2 *.ttf *.otf *.pdf *.docx  binary
`;

const GITIGNORE_FIXED = [
  '.od-clone.json',
  '.file-versions/',
  '.live-artifacts/',
  '.od/',
  '.od-skills/',
  '.od-frames/',
  '.od-prompt-*',
  '.od-skill-install-*',
  '.mcp.json',
  '.claude/',
  '.tmp/',
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'id_rsa*',
  '*.log',
  '.DS_Store',
  'Thumbs.db',
];

function gitignoreFor(names: ReadonlySet<string>): string {
  return `${[
    ...GITIGNORE_FIXED,
    ...Array.from(names)
      .filter((name) => name !== '.git')
      .map((name) => `${name}/`),
  ].join('\n')}\n`;
}

/** Frozen: committed in every repo the daemon created before #70; imported folders keep it. */
export const PROJECT_HISTORY_GITIGNORE_V1 = gitignoreFor(IGNORED_PROJECT_DIR_NAMES);
/**
 * #70: managed and GitLab projects version `vendor/` (the libraries the agent's
 * pages load). A repo whose `.gitignore` is still exactly V1 is migrated by the
 * next version (`writeHistoryDotfiles` + `formerlyIgnoredFiles`).
 */
export const PROJECT_HISTORY_GITIGNORE_V2 = gitignoreFor(MANAGED_IGNORED_PROJECT_DIR_NAMES);

export function projectHistoryGitignoreFor(scope: IgnoredDirScope): string {
  return scope === 'imported' ? PROJECT_HISTORY_GITIGNORE_V1 : PROJECT_HISTORY_GITIGNORE_V2;
}

/**
 * Work-tree files under a directory V1 ignored and V2 no longer does
 * (`vendor/` at any depth, as the `vendor/` pattern matched), so the version
 * that migrates the `.gitignore` also records what the old rule had hidden.
 * Dot directories and the still-ignored build/dependency trees are pruned.
 */
export async function formerlyIgnoredFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, rel: string, depth: number, inside: boolean) => {
    if (depth > 32) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const name = entry.name.toLowerCase();
        if (MANAGED_IGNORED_PROJECT_DIR_NAMES.has(name) || name.startsWith('deriveddata-')) continue;
        await walk(path.join(dir, entry.name), relPath, depth + 1, inside || IMPORTED_ONLY_IGNORED_DIR_NAMES.has(name));
      } else if (entry.isFile() && inside) {
        out.push(relPath);
      }
    }
  };
  await walk(root, '', 0, false);
  return out.sort();
}

/** F14d J7: `.gitlab-ci.yml` is daemon-written at scaffold (`pages-ci.ts`); `POST /files` refuses it, `stagePaths` keeps it. */
export const DAEMON_OWNED_HISTORY_FILES = new Set(['.gitattributes', '.gitignore', '.gitlab-ci.yml']);

export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_FILES_PER_COMMIT = 2000;

export interface RepoLimits {
  maxFileBytes: number;
  maxFilesPerCommit: number;
}

export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): RepoLimits {
  const num = (key: string, fallback: number) => {
    const raw = Number(env[key]);
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
  };
  return {
    maxFileBytes: num('OD_HISTORY_MAX_FILE_BYTES', DEFAULT_MAX_FILE_BYTES),
    maxFilesPerCommit: num('OD_HISTORY_MAX_FILES_PER_COMMIT', DEFAULT_MAX_FILES_PER_COMMIT),
  };
}

// ---------------------------------------------------------------- lock -----

const repoLocks = new Map<string, Promise<void>>();

/** True while some caller holds (or waits for) the lock for `key` (F14c `WORK_LINE_BUSY`). */
export function isRepoLockHeld(key: string): boolean {
  return repoLocks.has(key);
}

/** Promise-chain mutex keyed by the realpath of the project dir. */
export async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const chained = previous.then(() => current, () => current);
  repoLocks.set(key, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(key) === chained) repoLocks.delete(key);
  }
}

// ---------------------------------------------------------------- repo -----

export type RepoLayout = 'in-tree' | 'external';

export interface RepoHandle {
  /** realpath of the work tree. */
  root: string;
  gitDir: string;
  /**
   * F14c: `'external'` — the git dir lives outside the work tree
   * (`users/<id>/clones/<p>.git`) and every call passes `{ gitDir }`; the
   * work tree has no `.git` entry at all (I4). Absent/`'in-tree'`: F13e
   * managed repo with `<root>/.git`.
   */
  layout?: RepoLayout;
  /** F14c: GitLab remote facts for an external repo. F14h: `kind` says whether version tags may be pushed (H4). */
  remote?: { name: 'origin'; defaultBranch: string; ownRef: string | null; kind?: 'project' | 'design-system' };
  /** Ref the read side lists from; managed repos always `refs/heads/main`, imported read-only repos their own `HEAD`. */
  ref?: string;
  /**
   * Imported folder nested inside a user repo: the project's paths live under
   * this tree prefix (`design/`, trailing slash). Reads scope to it and strip
   * it; the daemon never writes such a repo.
   */
  subdir?: string;
}

export function repoRef(repo: RepoHandle): string {
  if (repo.ref) return repo.ref;
  if (repo.layout === 'external' && repo.remote) return repo.remote.ownRef ?? `refs/remotes/${repo.remote.name}/${repo.remote.defaultBranch}`;
  return MAIN_REF;
}

/** The `GitRunOptions` slice every call on `repo` must carry: cwd + (external) gitDir. */
export function repoRunOpts(repo: Pick<RepoHandle, 'root' | 'gitDir' | 'layout'>): { cwd: string; gitDir?: string } {
  return repo.layout === 'external' ? { cwd: repo.root, gitDir: repo.gitDir } : { cwd: repo.root };
}

/** Project-relative → tree path. */
export function treePath(repo: RepoHandle, rel: string): string {
  return repo.subdir ? `${repo.subdir}${rel}` : rel;
}

/** Tree path → project-relative, or null when outside the project's subtree. */
export function projectPath(repo: RepoHandle, tree: string): string | null {
  if (!repo.subdir) return tree;
  return tree.startsWith(repo.subdir) ? tree.slice(repo.subdir.length) : null;
}

/**
 * `.git` state of a project root. Only a plain directory is a repo the daemon
 * may operate on; a regular file (a `gitdir:` gitfile) or a symlink would let
 * git read from and write to a foreign gitdir chosen by whoever can write the
 * project tree (an agent inside the F13c subject), so both are `invalid`.
 */
export type GitDirState = 'absent' | 'directory' | 'invalid';

export type RepoLocator = Pick<RepoHandle, 'root' | 'gitDir' | 'layout'>;

function isUnderPath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * v2 (F14c): for `layout:'external'` the work tree's `.git` entry must be
 * ABSENT — a directory, gitfile or symlink there was planted by the subject
 * and marks the tree `invalid` — and `gitDir` must be a directory that is not
 * under the work tree. In-tree semantics are unchanged.
 */
export async function gitDirState(target: string | RepoLocator): Promise<GitDirState> {
  const repo: RepoLocator = typeof target === 'string' ? { root: target, gitDir: path.join(target, '.git') } : target;
  if (repo.layout !== 'external') {
    try {
      const st = await fs.lstat(path.join(repo.root, '.git'));
      return st.isDirectory() ? 'directory' : 'invalid';
    } catch {
      return 'absent';
    }
  }
  try {
    await fs.lstat(path.join(repo.root, '.git'));
    return 'invalid';
  } catch {
    // absent as required
  }
  let st: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    st = await fs.lstat(repo.gitDir);
  } catch {
    return 'absent';
  }
  if (!st.isDirectory()) return 'invalid';
  const [realGit, realRoot] = await Promise.all([
    fs.realpath(repo.gitDir).catch(() => repo.gitDir),
    fs.realpath(repo.root).catch(() => repo.root),
  ]);
  if (isUnderPath(realGit, realRoot)) return 'invalid';
  // An external git dir the daemon made always has a HEAD file; a planted bare
  // directory (or one whose HEAD is not a regular file) is never adopted.
  try {
    const head = await fs.lstat(path.join(repo.gitDir, 'HEAD'));
    return head.isFile() ? 'directory' : 'invalid';
  } catch {
    return 'invalid';
  }
}

export async function isGitWorkTree(root: string): Promise<boolean> {
  return (await gitDirState(root)) === 'directory';
}

export class RepoIntegrityError extends ProjectHistoryError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('HISTORY_UNAVAILABLE', 503, message, details);
    this.name = 'RepoIntegrityError';
  }
}

/**
 * Verifies git resolves the repository to exactly `<root>/.git` — no gitfile,
 * no symlinked `.git`, no enclosing repository — before any other spawn.
 * Throws RepoIntegrityError otherwise; callers map that to `unavailable`.
 */
export async function verifyRepoIsOwn(git: GitTool, target: string | RepoLocator): Promise<void> {
  const repo: RepoLocator = typeof target === 'string' ? { root: target, gitDir: path.join(target, '.git') } : target;
  const state = await gitDirState(repo);
  const same = async (a: string, b: string) => {
    if (a === b) return true;
    try { return (await fs.realpath(a)) === (await fs.realpath(b)); } catch { return false; }
  };
  if (repo.layout !== 'external') {
    if (state !== 'directory') throw new RepoIntegrityError('the project .git entry is not a directory', { root: repo.root, state });
    const r = await git.run('rev-parse', ['--absolute-git-dir'], repoRunOpts(repo));
    const resolved = r.stdout.toString('utf8').trim();
    if (!(await same(resolved, path.join(repo.root, '.git')))) {
      throw new RepoIntegrityError('git resolved the project repository somewhere else', { root: repo.root, resolved });
    }
    return;
  }
  // v2: external layout (F14c §4.1). Both checks run under GIT_DIR/GIT_WORK_TREE.
  if (state !== 'directory') throw new RepoIntegrityError('the clone git dir is missing or the work tree carries a .git entry', { root: repo.root, state });
  const opts = repoRunOpts(repo);
  const dir = (await git.run('rev-parse', ['--absolute-git-dir'], opts)).stdout.toString('utf8').trim();
  if (!(await same(dir, repo.gitDir))) throw new RepoIntegrityError('git resolved the clone repository somewhere else', { root: repo.root, resolved: dir });
  const top = (await git.run('rev-parse', ['--show-toplevel'], opts)).stdout.toString('utf8').trim();
  if (!(await same(top, repo.root))) throw new RepoIntegrityError('git resolved the clone work tree somewhere else', { root: repo.root, resolved: top });
}

export async function readHead(git: GitTool, repo: RepoHandle): Promise<string | null> {
  try {
    const r = await git.run('rev-parse', ['--verify', '-q', '--end-of-options', `${repoRef(repo)}^{commit}`], { ...repoRunOpts(repo), okExitCodes: [0, 1] });
    if (r.exitCode !== 0) return null;
    const sha = r.stdout.toString('utf8').trim();
    return /^[0-9a-f]{40}$/u.test(sha) ? sha : null;
  } catch (err) {
    if (err instanceof GitCommandError && err.exitCode === 128) return null;
    throw err;
  }
}

/** `info/exclude` is the rule an agent cannot edit; it follows the project's ignore scope (#70). */
export async function writeInfoExclude(gitDir: string, scope: IgnoredDirScope = 'managed'): Promise<void> {
  const info = path.join(gitDir, 'info');
  await fs.mkdir(info, { recursive: true });
  const target = path.join(info, 'exclude');
  const wanted = projectHistoryGitignoreFor(scope);
  if ((await fs.readFile(target, 'utf8').catch(() => null)) === wanted) return;
  await fs.writeFile(target, wanted, 'utf8');
}

/**
 * Initializes the repo if absent and always rewrites `info/exclude` (an agent
 * editing the committed `.gitignore` cannot un-exclude daemon scratch).
 * Returns whether the repo was freshly created.
 */
export async function ensureRepoInitialized(
  git: GitTool,
  target: string | (RepoLocator & { layout: 'external'; defaultBranch?: string }),
  scope: IgnoredDirScope = 'managed',
): Promise<{ repo: RepoHandle; created: boolean }> {
  if (typeof target === 'string') {
    const root = target;
    const gitDir = path.join(root, '.git');
    let created = false;
    const state = await gitDirState(root);
    if (state === 'invalid') throw new RepoIntegrityError('the project .git entry is not a directory', { root, state });
    if (state === 'absent') {
      await git.run('init', ['-q', '--initial-branch=main', '--', '.'], { cwd: root, timeoutMs: GIT_TIMEOUTS.commit });
      created = true;
    }
    await verifyRepoIsOwn(git, root);
    await writeInfoExclude(gitDir, scope);
    return { repo: { root, gitDir }, created };
  }
  // F14c §4.1 external layout: `init --separate-git-dir` writes a gitfile at
  // `<root>/.git`; the daemon removes it immediately (nofollow unlink) and
  // relies on GIT_DIR from then on. `config` is forbidden, so the gitfile is
  // the only way git itself can be asked to create a work-tree-less dir.
  const repo: RepoLocator & { layout: 'external' } = { root: target.root, gitDir: target.gitDir, layout: 'external' };
  if (!path.isAbsolute(repo.gitDir) || isUnderPath(repo.gitDir, repo.root)) {
    throw new RepoIntegrityError('the clone git dir must be an absolute path outside the work tree', { root: repo.root, gitDir: repo.gitDir });
  }
  let created = false;
  let state = await gitDirState(repo);
  if (state === 'invalid') throw new RepoIntegrityError('the clone git dir is invalid or the work tree carries a .git entry', { root: repo.root, state });
  if (state === 'absent') {
    const branch = target.defaultBranch ?? 'main';
    if (!/^[a-z0-9][a-z0-9._-]{0,254}$/u.test(branch)) throw new RepoIntegrityError('invalid default branch name', { branch });
    await fs.mkdir(path.dirname(repo.gitDir), { recursive: true, mode: 0o700 });
    await git.run('init', ['-q', `--initial-branch=${branch}`, `--separate-git-dir=${repo.gitDir}`, '--', '.'], { cwd: repo.root, timeoutMs: GIT_TIMEOUTS.commit });
    await removeGitfileNoFollow(path.join(repo.root, '.git'));
    await fs.chmod(repo.gitDir, 0o700).catch(() => undefined);
    created = true;
    state = await gitDirState(repo);
    if (state !== 'directory') throw new RepoIntegrityError('clone init left the repository in an unexpected state', { root: repo.root, state });
  }
  await verifyRepoIsOwn(git, repo);
  await writeInfoExclude(repo.gitDir, scope);
  return { repo: { root: repo.root, gitDir: repo.gitDir, layout: 'external' }, created };
}

/** Unlinks the `gitdir:` file `init --separate-git-dir` writes; refuses anything that is not a plain file. */
async function removeGitfileNoFollow(gitfile: string): Promise<void> {
  const st = await fs.lstat(gitfile).catch(() => null);
  if (!st) return;
  if (!st.isFile()) throw new RepoIntegrityError('the work tree .git entry is not the init gitfile', { gitfile });
  await fs.unlink(gitfile);
}

/** Writes the two daemon-owned dotfiles when missing (or on create). */
export async function writeHistoryDotfiles(root: string, opts: { force?: boolean; scope?: IgnoredDirScope; migrateIgnore?: boolean } = {}): Promise<void> {
  const write = async (name: string, contents: string, stale: string | null = null) => {
    const target = path.join(root, name);
    if (!opts.force) {
      try {
        const st = await fs.lstat(target);
        if (!(stale && st.isFile() && (await fs.readFile(target, 'utf8')) === stale)) return;
      } catch {
        // missing → write
      }
    }
    await writeManagedProjectFileNoFollow(target, contents);
  };
  await write('.gitattributes', PROJECT_HISTORY_GITATTRIBUTES_V1, PROJECT_HISTORY_GITATTRIBUTES_LEGACY);
  // #70: a managed/GitLab repo still on the exact V1 text moves to V2 — only
  // from the commit that records it (`migrateIgnore`), so the work tree never
  // holds an unrecorded `.gitignore`. Any other text is the user's.
  const scope = opts.scope ?? 'managed';
  await write('.gitignore', projectHistoryGitignoreFor(scope), scope === 'managed' && opts.migrateIgnore ? PROJECT_HISTORY_GITIGNORE_V1 : null);
}

// ------------------------------------------------------------- staging -----

export interface StagedPath {
  path: string;
  /** null → recorded as a deletion. */
  absolute: string | null;
  status: 'A' | 'M' | 'D';
}

export interface StagingResult {
  staged: StagedPath[];
  skipped: Array<{ path: string; reason: SkipReason }>;
}

async function nestedRepoAncestor(root: string, relPath: string): Promise<boolean> {
  const parts = relPath.split('/');
  let cur = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]!);
    try {
      const st = await fs.lstat(path.join(cur, '.git'));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // not a nested repo at this level
    }
  }
  return false;
}

function normalizeRel(raw: string, opts?: FlowInternalAccessOptions): string | null {
  try {
    const rel = validateProjectPath(raw, opts);
    if (rel.split('/').some((seg) => seg === '.git')) return null;
    return rel;
  } catch {
    return null;
  }
}

/**
 * H6 filters. `candidates` are project-relative paths (touched + deleted);
 * `headPaths` lets a missing file be recorded as a deletion only when it was
 * actually tracked.
 */
export async function stagePaths(
  git: GitTool,
  repo: RepoHandle,
  candidates: readonly string[],
  limits: RepoLimits,
  headPaths: ReadonlySet<string>,
  opts?: FlowInternalAccessOptions,
): Promise<StagingResult> {
  const skipped: Array<{ path: string; reason: SkipReason }> = [];
  const unique = Array.from(new Set(candidates.map(candidate => normalizeRel(candidate, opts)).filter((p): p is string => p !== null)));
  const trustedFlowFile = (rel: string) => opts?.[FLOW_INTERNAL_ACCESS] === true && isFlowInternalFilePath(rel);
  const survivors: string[] = [];
  for (const rel of unique) {
    if (DAEMON_OWNED_HISTORY_FILES.has(rel)) { survivors.push(rel); continue; }
    if (isReservedProjectFilePath(rel) && !trustedFlowFile(rel)) { skipped.push({ path: rel, reason: 'reserved' }); continue; }
    survivors.push(rel);
  }
  // check-ignore -z --stdin: exit 1 = nothing ignored.
  let ignored = new Set<string>();
  if (survivors.length > 0) {
    const r = await git.run('check-ignore', ['-z', '--stdin', '--no-index'], {
      ...repoRunOpts(repo),
      stdin: `${survivors.join('\0')}\0`,
      okExitCodes: [0, 1],
    });
    ignored = new Set(splitNul(r.stdout));
  }
  const staged: StagedPath[] = [];
  for (const rel of survivors) {
    if (ignored.has(rel) && !DAEMON_OWNED_HISTORY_FILES.has(rel) && !trustedFlowFile(rel)) { skipped.push({ path: rel, reason: 'ignored' }); continue; }
    if (await nestedRepoAncestor(repo.root, rel)) { skipped.push({ path: rel, reason: 'nested-repo' }); continue; }
    const abs = path.join(repo.root, rel);
    let st: Awaited<ReturnType<typeof fs.lstat>> | null = null;
    try {
      st = await fs.lstat(abs);
    } catch {
      st = null;
    }
    if (st === null) {
      if (headPaths.has(rel)) staged.push({ path: rel, absolute: null, status: 'D' });
      continue;
    }
    if (st.isSymbolicLink()) { skipped.push({ path: rel, reason: 'symlink' }); continue; }
    if (!st.isFile()) continue;
    if (st.size > limits.maxFileBytes) { skipped.push({ path: rel, reason: 'too-large' }); continue; }
    staged.push({ path: rel, absolute: abs, status: headPaths.has(rel) ? 'M' : 'A' });
  }
  if (staged.length > limits.maxFilesPerCommit) {
    const artifactsFirst = [...staged].sort((a, b) => Number(isArtifactPath(b.path)) - Number(isArtifactPath(a.path)));
    const kept = artifactsFirst.slice(0, limits.maxFilesPerCommit);
    for (const dropped of artifactsFirst.slice(limits.maxFilesPerCommit)) skipped.push({ path: dropped.path, reason: 'file-cap' });
    return { staged: kept, skipped };
  }
  return { staged, skipped };
}

// -------------------------------------------------------------- commit -----

export interface CommitInput {
  repo: RepoHandle;
  staged: readonly StagedPath[];
  message: string;
  author: GitIdentity;
  committer: GitIdentity;
  /** Expected HEAD; null for an unborn branch. */
  parent: string | null;
  indexTag: string;
  /**
   * F14d §4.2: ref to update (default `refs/heads/main`). On `layout:'external'`
   * it must be an own line (`refs/heads/od/<id>-<user>/<slug>`) or the local
   * default branch with `parent === null` (the scaffold bootstrap).
   */
  ref?: string;
  /** Test hook: runs between write-tree and update-ref. */
  beforeUpdateRef?: (() => Promise<void>) | null;
}

export type CommitOutcome =
  | { kind: 'committed'; sha: string; tree: string; parent: string | null }
  | { kind: 'no-changes'; head: string | null };

export async function listTreePaths(git: GitTool, repo: RepoHandle, tree: string | null): Promise<Set<string>> {
  if (!tree) return new Set();
  const r = await git.run('ls-tree', ['-r', '-z', '--name-only', '--end-of-options', tree], repoRunOpts(repo));
  return new Set(splitNul(r.stdout));
}

const ZERO_SHA = '0000000000000000000000000000000000000000';
const HASH_CONCURRENCY = 16;

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Hashes work-tree bytes the daemon read itself, with `--no-filters` so no
 * `.gitattributes`/`filter.*` driver from the hostile in-tree config can run.
 * Returns null when the file vanished between staging and hashing.
 */
export async function hashWorkTreeBlob(git: GitTool, repo: RepoHandle, absolute: string): Promise<{ sha: string; mode: string } | null> {
  let bytes: Buffer;
  let mode = '100644';
  try {
    const st = await fs.lstat(absolute);
    if (!st.isFile()) return null;
    if (process.platform !== 'win32' && (st.mode & 0o111) !== 0) mode = '100755';
    bytes = await fs.readFile(absolute);
  } catch {
    return null;
  }
  const r = await git.run('hash-object', ['-w', '--no-filters', '--stdin'], { ...repoRunOpts(repo), stdin: bytes, timeoutMs: GIT_TIMEOUTS.commit });
  const sha = r.stdout.toString('utf8').trim();
  if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error('hash-object returned no object id');
  return { sha, mode };
}

/**
 * Writes a tree from HEAD's tree + staged edits into a private index. Blobs
 * are hashed by `hashWorkTreeBlob` and entered with `update-index --index-info`
 * — git never touches a work-tree path here, so attribute-driven filters,
 * `core.fsmonitor` and friends have nothing to hook (finding: filter drivers).
 */
export async function writeTreeWithPrivateIndex(
  git: GitTool,
  repo: RepoHandle,
  staged: readonly StagedPath[],
  parent: string | null,
  indexTag: string,
): Promise<string> {
  const indexFile = path.join(repo.gitDir, `od-index-${indexTag.replace(/[^A-Za-z0-9_-]/gu, '_')}-${randomBytes(4).toString('hex')}`);
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    if (parent) {
      await git.run('read-tree', ['--end-of-options', `${parent}^{tree}`], { ...repoRunOpts(repo), env, timeoutMs: GIT_TIMEOUTS.commit });
    } else {
      await git.run('read-tree', ['--empty'], { ...repoRunOpts(repo), env, timeoutMs: GIT_TIMEOUTS.commit });
    }
    if (staged.length > 0) {
      const lines = await mapLimit(staged, HASH_CONCURRENCY, async (s) => {
        const blob = s.absolute ? await hashWorkTreeBlob(git, repo, s.absolute) : null;
        // `--index-info` with the zero sha removes the entry.
        return blob ? `${blob.mode} ${blob.sha}\t${s.path}` : `0 ${ZERO_SHA}\t${s.path}`;
      });
      await git.run('update-index', ['-z', '--index-info'], {
        ...repoRunOpts(repo),
        env,
        stdin: `${lines.join('\0')}\0`,
        timeoutMs: GIT_TIMEOUTS.commit,
      });
    }
    const tree = await git.run('write-tree', [], { ...repoRunOpts(repo), env, timeoutMs: GIT_TIMEOUTS.commit });
    return tree.stdout.toString('utf8').trim();
  } finally {
    await fs.rm(indexFile, { force: true }).catch(() => undefined);
    await fs.rm(`${indexFile}.lock`, { force: true }).catch(() => undefined);
  }
}

/** F14g K2: an index entry copied verbatim from `ls-tree`; `sha === null` removes the path. */
export interface TreeEntryInput {
  path: string;
  mode: string;
  sha: string | null;
}

/**
 * F14g §4.3 — `writeTreeWithPrivateIndex`'s twin for entries that already
 * exist as objects: `read-tree <baseTree>` into a private index, one
 * `update-index -z --index-info` with `<mode> <sha>\t<path>` lines copied
 * from the caller (never hashed from disk — K2), `write-tree`. `baseTree` may
 * be any tree-ish (merge-tree's raw tree). The shared index and the work tree
 * are never touched.
 */
export async function writeTreeFromEntries(
  git: GitTool,
  repo: RepoHandle,
  baseTree: string,
  entries: readonly TreeEntryInput[],
  indexTag: string,
): Promise<string> {
  const indexFile = path.join(repo.gitDir, `od-index-${indexTag.replace(/[^A-Za-z0-9_-]/gu, '_')}-${randomBytes(4).toString('hex')}`);
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    await git.run('read-tree', ['--end-of-options', baseTree], { ...repoRunOpts(repo), env, timeoutMs: GIT_TIMEOUTS.commit });
    if (entries.length > 0) {
      const lines = entries.map((e) => {
        if (e.path.includes('\0') || e.path.includes('\n')) throw new Error('invalid tree path');
        if (e.sha === null) return `0 ${ZERO_SHA}\t${e.path}`;
        if (!/^[0-9a-f]{40}$/u.test(e.sha) || !/^100(?:644|755)$/u.test(e.mode)) throw new Error('invalid tree entry');
        return `${e.mode} ${e.sha}\t${e.path}`;
      });
      await git.run('update-index', ['-z', '--index-info'], { ...repoRunOpts(repo), env, stdin: `${lines.join('\0')}\0`, timeoutMs: GIT_TIMEOUTS.commit });
    }
    const tree = await git.run('write-tree', [], { ...repoRunOpts(repo), env, timeoutMs: GIT_TIMEOUTS.commit });
    return tree.stdout.toString('utf8').trim();
  } finally {
    await fs.rm(indexFile, { force: true }).catch(() => undefined);
    await fs.rm(`${indexFile}.lock`, { force: true }).catch(() => undefined);
  }
}

export async function treeOf(git: GitTool, repo: RepoHandle, commit: string): Promise<string> {
  const r = await git.run('rev-parse', ['--verify', '--end-of-options', `${commit}^{tree}`], repoRunOpts(repo));
  return r.stdout.toString('utf8').trim();
}

// ------------------------------------------------------------ ref locks -----

export const STALE_REF_LOCK_MS = 5_000;

function refLockPaths(repo: RepoHandle, ref: string = MAIN_REF): string[] {
  return [path.join(repo.gitDir, ...ref.split('/')) + '.lock', path.join(repo.gitDir, 'packed-refs.lock')];
}

/**
 * The daemon is the only legitimate writer of `refs/heads/main` and it holds
 * the per-repo mutex here, so a `.lock` older than STALE_REF_LOCK_MS is a
 * leftover (daemon crash between commit-tree and update-ref, or a file planted
 * by an agent inside the subject). Stale ones are removed; a fresh one is
 * reported so the caller can refuse rather than block history forever.
 */
export async function clearStaleRefLocks(repo: RepoHandle, now = Date.now(), ref: string = MAIN_REF): Promise<{ removed: string[]; fresh: string[] }> {
  const removed: string[] = [];
  const fresh: string[] = [];
  for (const lock of refLockPaths(repo, ref)) {
    let st: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      st = await fs.lstat(lock);
    } catch {
      continue;
    }
    if (st.isDirectory() || now - st.mtimeMs > STALE_REF_LOCK_MS || st.isSymbolicLink()) {
      await fs.rm(lock, { force: true, recursive: true }).catch(() => undefined);
      removed.push(lock);
    } else {
      fresh.push(lock);
    }
  }
  return { removed, fresh };
}

export class RepoLockedError extends ProjectHistoryError {
  constructor(locks: string[]) {
    super('HISTORY_REPO_LOCKED', 409, 'the version history is locked by another writer; try again in a moment', { locks: locks.map((l) => path.basename(l)) });
    this.name = 'RepoLockedError';
  }
}

/** Restore preflight: refuse (nothing written yet) when a live ref lock exists. */
export async function assertRefUnlocked(repo: RepoHandle): Promise<void> {
  const { fresh } = await clearStaleRefLocks(repo);
  if (fresh.length > 0) throw new RepoLockedError(fresh);
}

function isCannotLockRef(err: unknown): boolean {
  return err instanceof GitCommandError && /cannot lock ref|Unable to create .*\.lock/iu.test(err.stderr);
}

/**
 * The commit primitive. CAS on `update-ref`: a foreign move of `main`
 * (an operator's own git, an agent inside the subject) recomputes once from
 * the new HEAD, then fails with HISTORY_REF_MOVED.
 */
const OWN_REF_RE = /^refs\/heads\/od\/(\d+)-([a-z0-9._-]+)\/([a-z0-9][a-z0-9-]{0,62})$/u;
const DEFAULT_REF_RE = /^refs\/heads\/[a-z0-9][a-z0-9._-]{0,254}$/u;

/**
 * F14d §3.5 — which refs `commitStaged` may move on an external-layout
 * (GitLab clone) repo: an own line, or the local default branch only as the
 * unborn bootstrap (`parent === null`). Everything else throws before any
 * `commit-tree`. In-tree managed repos are untouched (`MAIN_REF` only).
 */
export function assertCommitRef(repo: RepoHandle, ref: string, parent: string | null): void {
  if (repo.layout !== 'external') {
    if (ref !== MAIN_REF) throw new ProjectHistoryError('GITLAB_REF_INVALID', 400, 'managed history records only refs/heads/main', { ref });
    return;
  }
  if (OWN_REF_RE.test(ref)) return;
  const defaultRef = repo.remote ? `refs/heads/${repo.remote.defaultBranch}` : null;
  if (defaultRef && ref === defaultRef && DEFAULT_REF_RE.test(ref) && !ref.startsWith('refs/heads/od/')) {
    if (parent !== null) throw new ProjectHistoryError('GITLAB_REF_INVALID', 400, 'the default branch accepts only the bootstrap version', { ref });
    return;
  }
  throw new ProjectHistoryError('GITLAB_REF_INVALID', 400, 'not a ref this clone may record to', { ref });
}

export async function commitStaged(git: GitTool, input: CommitInput): Promise<CommitOutcome> {
  const { repo } = input;
  const ref = input.ref ?? MAIN_REF;
  assertCommitRef(repo, ref, input.parent);
  const refRepo: RepoHandle = { ...repo, ref };
  let parent = input.parent;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tree = await writeTreeWithPrivateIndex(git, repo, input.staged, parent, input.indexTag);
    if (parent) {
      const parentTree = await treeOf(git, repo, parent);
      if (parentTree === tree) return { kind: 'no-changes', head: parent };
    } else if (input.staged.length === 0) {
      return { kind: 'no-changes', head: null };
    }
    // Message on stdin (never `-m`); `-p` precedes the tree object.
    const args = parent ? ['-p', parent, '-F', '-', '--end-of-options', tree] : ['-F', '-', '--end-of-options', tree];
    const commit = await git.run('commit-tree', args, {
      ...repoRunOpts(repo),
      env: identityEnv(input.author, input.committer),
      stdin: input.message,
      timeoutMs: GIT_TIMEOUTS.commit,
    });
    const sha = commit.stdout.toString('utf8').trim();
    if (input.beforeUpdateRef) await input.beforeUpdateRef();
    const refArgs = parent
      ? ['--end-of-options', ref, sha, parent]
      : ['--end-of-options', ref, sha, ZERO_SHA];
    const updateRef = () => git.run('update-ref', refArgs, { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
    try {
      await clearStaleRefLocks(repo, Date.now(), ref);
      try {
        await updateRef();
      } catch (err) {
        if (!isCannotLockRef(err)) throw err;
        // A lock appeared during the call (or was fresh a moment ago): give a
        // legitimate writer the stale window, then retry once.
        await new Promise((r) => setTimeout(r, Math.min(STALE_REF_LOCK_MS, 250)));
        const { fresh } = await clearStaleRefLocks(repo, Date.now() + STALE_REF_LOCK_MS, ref);
        if (fresh.length > 0) throw new RepoLockedError(fresh);
        await updateRef();
      }
      return { kind: 'committed', sha, tree, parent };
    } catch (err) {
      if (err instanceof RepoLockedError) throw err;
      if (!(err instanceof GitCommandError)) throw err;
      const moved = await readHead(git, refRepo);
      if (moved === parent) throw err;
      parent = moved;
      if (attempt === 1) break;
    }
  }
  throw new ProjectHistoryError('HISTORY_REF_MOVED', 409, 'the version history moved while recording; try again');
}

export function changedLinesFor(staged: readonly StagedPath[]): ChangedFileLine[] {
  return staged.map((s) => ({ status: s.status, path: s.path }));
}

export function pathspecArgs(paths: readonly string[]): string[] {
  return paths.length > 0 ? ['--', ...paths.map(literalPathspec)] : [];
}
