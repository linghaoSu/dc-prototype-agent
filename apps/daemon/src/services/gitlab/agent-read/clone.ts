// #27 G2 — clone-ro (specs/current/agent-gitlab-access.md §2.4): a read-only,
// depth-1 snapshot of one commit, materialised into the run's own F13c
// scratch directory and removed with it by `executionIsolation.release`.
//
// Shape of one snapshot:
//   1. a throwaway bare git dir under a DAEMON-PRIVATE temp root (never the
//      run dir: in Kubernetes mode that dir is agent-writable, and git
//      cannot be told to write fd-relatively);
//   2. `fetch --depth 1 --no-tags --no-write-fetch-head -- <url> <sha>` with the
//      leased credential (`OD_GIT_CREDENTIAL` in the git child only);
//   3. `ls-tree -r -l -z` + `cat-file --batch`, every file written through a
//      directory fd with O_NOFOLLOW|O_EXCL into a directory the daemon just
//      created, so a symlink an agent planted can never redirect a write;
//   4. the git dir is deleted before this returns. The snapshot has no `.git`,
//      no remote URL and no credential, so there is nothing to push from.
//
// Skipped (never written, reported in `skipped`): symlinks (120000),
// submodules (160000), Git LFS pointers, files over the per-file limit,
// secret-like names (Q3: `.env*`, keys, …), and unsafe paths (`..`, absolute,
// `.git` segments). Over the per-snapshot byte or file budget the whole
// snapshot is refused and nothing stays on disk. Files are 0444, directories
// 0755: read-only as a hint, and still removable by `release` without
// privileges in process mode.

import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fsp } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { GitLabCloneSkipReason } from '@open-design/contracts';

import { GitCommandError, splitNul, type GitTool } from '../../project-history/git.js';
import type { RetrySignal } from '../token-lease.js';

export class CloneRefusedError extends Error {
  constructor(readonly code: 'GITLAB_READ_TOO_LARGE' | 'GITLAB_REPO_UNAVAILABLE' | 'GITLAB_UNAVAILABLE' | 'GITLAB_REF_NOT_FOUND', readonly status: number, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'CloneRefusedError';
  }
}

export interface CloneLimits {
  maxFileBytes: number;
  maxBytes: number;
  maxFiles: number;
  fetchTimeoutMs: number;
}

export interface SnapshotScratch {
  /** Daemon-side path of the run's scratch dir (`runTmpDir(handle, runId).host`). */
  host: string;
  /** The same directory as the agent sees it (`.subject`). */
  subject: string;
}

export interface FetchedSnapshot {
  /** Daemon-private temp dir holding the bare git dir; `discard()` removes it. */
  gitDir: string;
  discard(): Promise<void>;
}

export interface MaterializedSnapshot {
  hostPath: string;
  subjectPath: string;
  files: number;
  bytes: number;
  skipped: Array<{ path: string; reason: GitLabCloneSkipReason }>;
}

const AUTH_RE = /Authentication failed|HTTP Basic: Access denied|HTTP 401|returned error: 401|could not read Username|terminal prompts disabled/iu;
const FORBIDDEN_RE = /HTTP 403|returned error: 403|forbidden|not allowed|HTTP 404|returned error: 404|repository .* not found/iu;
const NOT_OUR_REF_RE = /not our ref|no such remote ref|couldn't find remote ref|upload-pack: not our ref/iu;
const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/';
const SHA_RE = /^[0-9a-f]{40}$/u;
/** One `cat-file --batch` call never asks for more than this many content bytes. */
const BATCH_BYTES = 24 * 1024 * 1024;

/**
 * Q3 default: names that usually hold credentials are not materialised. A
 * template (`.env.example`, `.env.sample`, `.env.template`) is kept. The agent
 * can still read one of these with an explicit `od gitlab read <path>`.
 */
export function isSecretLikePath(rel: string): boolean {
  const base = rel.split('/').pop()!.toLowerCase();
  if (base === '.env' || (base.startsWith('.env.') && !/\.(?:example|sample|template|dist)$/u.test(base))) return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg|asc)$/u.test(base)) return true;
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/u.test(base)) return true;
  return ['.npmrc', '.pypirc', '.netrc', '.htpasswd', '.git-credentials', 'credentials', 'credentials.json', 'secrets.json', 'secrets.yml', 'secrets.yaml', 'service-account.json'].includes(base);
}

function unsafeTreePath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\0') || rel.includes('\\')) return true;
  return rel.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || segment.toLowerCase() === '.git');
}

/** `<repositoryId>-<sha12>` (+ `-<hash8>` of a subtree) under `<scratch>/gitlab/`. */
export function snapshotDirName(repositoryId: number, sha: string, subdir: string | null): string {
  const base = `${repositoryId}-${sha.slice(0, 12)}`;
  return subdir ? `${base}-${createHash('sha256').update(subdir).digest('hex').slice(0, 8)}` : base;
}

// ── fd-relative directory writes ─────────────────────────────────────────────
// On Linux `/proc/self/fd/<fd>/<name>` resolves `<name>` inside the directory
// the fd pins, whatever later happens to the path that opened it. Elsewhere
// (macOS / Windows: process mode only, where the agent is the daemon's own
// user) plain joins are used.

const FD_PATHS = process.platform === 'linux';
const DIR_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);

interface Dir { fd: number; path: string }

function child(dir: Dir, name: string): string {
  return FD_PATHS ? `/proc/self/fd/${dir.fd}/${name}` : path.join(dir.path, name);
}

function openDir(p: string): Dir {
  return { fd: fs.openSync(p, DIR_FLAGS), path: p };
}

/** mkdir `name` in `dir` (refusing anything that is not a plain directory) and open it. */
function mkdirAt(dir: Dir, name: string, mode: number): Dir {
  const at = child(dir, name);
  try {
    fs.mkdirSync(at, { mode });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const before = fs.lstatSync(at);
  if (!before.isDirectory() || before.isSymbolicLink()) throw new CloneRefusedError('GITLAB_UNAVAILABLE', 503, 'the run scratch directory holds something unexpected; the snapshot was not written', { retryable: false });
  const opened = openDir(at);
  const st = fs.fstatSync(opened.fd);
  if (st.dev !== before.dev || st.ino !== before.ino) {
    fs.closeSync(opened.fd);
    throw new CloneRefusedError('GITLAB_UNAVAILABLE', 503, 'the run scratch directory changed while the snapshot was written', { retryable: true });
  }
  return { fd: opened.fd, path: path.join(dir.path, name) };
}

function writeAt(dir: Dir, name: string, bytes: Buffer, mode: number): void {
  const fd = fs.openSync(child(dir, name), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeSync(fd, bytes, 0, bytes.length);
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
}

// ── fetch ────────────────────────────────────────────────────────────────────

export interface FetchSnapshotInput {
  git: GitTool;
  /** Token-free https clone URL. */
  url: string;
  token: string;
  sha: string;
  /** The branch / tag the sha was pinned from, for servers that refuse a bare sha. */
  ref: string | null;
  gitTmpRoot?: string | undefined;
  timeoutMs: number;
  retry: RetrySignal;
}

/** Inside the lease: init a throwaway bare repository and fetch one commit, depth 1. */
export async function fetchSnapshot(input: FetchSnapshotInput): Promise<FetchedSnapshot> {
  if (!SHA_RE.test(input.sha)) throw new CloneRefusedError('GITLAB_REF_NOT_FOUND', 404, 'the commit to snapshot is not a full sha');
  const root = await fsp.mkdtemp(path.join(input.gitTmpRoot ?? os.tmpdir(), 'od-gitlab-read-'));
  await fsp.chmod(root, 0o700);
  const gitDir = path.join(root, 'snapshot.git');
  const discard = async () => { await fsp.rm(root, { recursive: true, force: true }).catch(() => {}); };
  try {
    await input.git.run('init', ['--bare', '--quiet', gitDir], { cwd: root });
    const fetch = (target: string) => input.git.run('fetch', ['--depth', '1', '--no-tags', '--no-write-fetch-head', '--', input.url, target], {
      cwd: gitDir,
      credential: { token: input.token },
      timeoutMs: input.timeoutMs,
    });
    try {
      await fetch(input.sha);
    } catch (err) {
      // A server that only serves advertised tips: fetch the ref the sha was
      // pinned from, and accept it only if it still points there.
      if (!(err instanceof GitCommandError) || !NOT_OUR_REF_RE.test(err.stderr) || !input.ref) throw err;
      await fetch(`+refs/heads/${input.ref}:refs/od-snapshot`).catch(() => fetch(`+refs/tags/${input.ref}:refs/od-snapshot`));
      const have = await input.git.run('cat-file', ['-e', `${input.sha}^{commit}`], { cwd: gitDir, okExitCodes: [0, 1, 128] });
      if (have.exitCode !== 0) throw new CloneRefusedError('GITLAB_REF_NOT_FOUND', 409, `${input.ref} moved after it was resolved; resolve it again and retry`, { retryable: true });
    }
    return { gitDir, discard };
  } catch (err) {
    await discard();
    if (err instanceof CloneRefusedError) throw err;
    if (err instanceof GitCommandError) {
      if (AUTH_RE.test(err.stderr)) throw input.retry.rejected();
      if (FORBIDDEN_RE.test(err.stderr)) throw new CloneRefusedError('GITLAB_REPO_UNAVAILABLE', 404, 'the repository does not exist or your GitLab account cannot read it');
      throw new CloneRefusedError('GITLAB_UNAVAILABLE', 503, 'GitLab could not serve the snapshot', { retryable: true, ...(err.exitCode !== null ? { exitCode: err.exitCode } : {}) });
    }
    throw err;
  }
}

// ── materialise ──────────────────────────────────────────────────────────────

interface TreeEntry { mode: string; type: string; sha: string; size: number | null; path: string }

async function listTree(git: GitTool, gitDir: string, sha: string): Promise<TreeEntry[]> {
  const r = await git.run('ls-tree', ['-r', '-l', '-z', '--full-tree', '--end-of-options', sha], { cwd: gitDir });
  const entries: TreeEntry[] = [];
  for (const line of splitNul(r.stdout)) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]{40}) +(-|\d+)\t([\s\S]*)$/u.exec(line);
    if (m) entries.push({ mode: m[1]!, type: m[2]!, sha: m[3]!, size: m[4] === '-' ? null : Number(m[4]), path: m[5]! });
  }
  return entries;
}

/** Blob contents for `shas`, through `cat-file --batch` in bounded chunks. */
async function readBlobs(git: GitTool, gitDir: string, wanted: Array<{ sha: string; size: number }>, onBlob: (sha: string, bytes: Buffer) => void): Promise<void> {
  let i = 0;
  while (i < wanted.length) {
    const chunk: string[] = [];
    let bytes = 0;
    while (i < wanted.length && (chunk.length === 0 || bytes + wanted[i]!.size <= BATCH_BYTES)) {
      chunk.push(wanted[i]!.sha);
      bytes += wanted[i]!.size;
      i += 1;
    }
    const r = await git.run('cat-file', ['--batch'], { cwd: gitDir, stdin: `${chunk.join('\n')}\n` });
    const out = r.stdout;
    let at = 0;
    for (const sha of chunk) {
      const nl = out.indexOf(0x0a, at);
      if (nl < 0) throw new CloneRefusedError('GITLAB_UNAVAILABLE', 503, 'the snapshot could not be read back', { retryable: true });
      const header = out.subarray(at, nl).toString('utf8');
      const m = /^([0-9a-f]{40}) blob (\d+)$/u.exec(header);
      if (!m || m[1] !== sha) throw new CloneRefusedError('GITLAB_UNAVAILABLE', 503, 'the snapshot could not be read back', { retryable: true });
      const size = Number(m[2]);
      onBlob(sha, out.subarray(nl + 1, nl + 1 + size));
      at = nl + 1 + size + 1;
    }
  }
}

export interface MaterializeSnapshotInput {
  git: GitTool;
  fetched: FetchedSnapshot;
  sha: string;
  repositoryId: number;
  /** Materialise only this subtree (repository-relative, already validated). */
  subdir: string | null;
  scratch: SnapshotScratch;
  limits: CloneLimits;
  /** Bytes this run's other snapshots already hold, and the run budget. */
  runBudget?: { usedBytes: number; maxBytes: number };
}

/** After the lease: write the fetched tree into `<scratch>/gitlab/<name>/`. Always discards the git dir. */
export async function materializeSnapshot(input: MaterializeSnapshotInput): Promise<MaterializedSnapshot> {
  const { git, fetched, limits } = input;
  const name = snapshotDirName(input.repositoryId, input.sha, input.subdir);
  const opened: Dir[] = [];
  let snapshotRoot: Dir | null = null;
  let parent: Dir | null = null;
  try {
    const all = await listTree(git, fetched.gitDir, input.sha);
    const prefix = input.subdir ? `${input.subdir}/` : '';
    const inScope = input.subdir ? all.filter((e) => e.path === input.subdir || e.path.startsWith(prefix)) : all;
    if (input.subdir && inScope.length === 0) throw new CloneRefusedError('GITLAB_REF_NOT_FOUND', 404, `"${input.subdir}" does not exist at this version`);
    const skipped: MaterializedSnapshot['skipped'] = [];
    const toWrite: TreeEntry[] = [];
    for (const entry of inScope) {
      if (unsafeTreePath(entry.path)) skipped.push({ path: entry.path.slice(0, 1024), reason: 'reserved' });
      else if (entry.mode === '160000' || entry.type === 'commit') skipped.push({ path: entry.path, reason: 'submodule' });
      else if (entry.mode === '120000') skipped.push({ path: entry.path, reason: 'symlink' });
      else if (entry.type !== 'blob' || !(entry.mode === '100644' || entry.mode === '100755')) skipped.push({ path: entry.path, reason: 'reserved' });
      else if ((entry.size ?? 0) > limits.maxFileBytes) skipped.push({ path: entry.path, reason: 'too_large' });
      else if (isSecretLikePath(entry.path)) skipped.push({ path: entry.path, reason: 'secret_like' });
      else toWrite.push(entry);
    }
    const plannedBytes = toWrite.reduce((sum, e) => sum + (e.size ?? 0), 0);
    if (toWrite.length > limits.maxFiles || plannedBytes > limits.maxBytes) {
      throw new CloneRefusedError('GITLAB_READ_TOO_LARGE', 413, `the snapshot would hold ${toWrite.length} files / ${plannedBytes} bytes (limit ${limits.maxFiles} files / ${limits.maxBytes} bytes); use --path to take a subtree`, { files: toWrite.length, bytes: plannedBytes });
    }
    if (input.runBudget && input.runBudget.usedBytes + plannedBytes > input.runBudget.maxBytes) {
      throw new CloneRefusedError('GITLAB_READ_TOO_LARGE', 413, `this run's snapshots would exceed ${input.runBudget.maxBytes} bytes`, { bytes: plannedBytes, usedBytes: input.runBudget.usedBytes });
    }

    const scratch = openDir(input.scratch.host);
    opened.push(scratch);
    parent = mkdirAt(scratch, 'gitlab', 0o755);
    opened.push(parent);
    // A leftover with this name (an earlier attempt, or something an agent
    // put there) is replaced: only a directory created right here is trusted.
    fs.rmSync(child(parent, name), { recursive: true, force: true });
    fs.mkdirSync(child(parent, name), { mode: 0o700 });
    snapshotRoot = mkdirAt(parent, name, 0o700);
    opened.push(snapshotRoot);
    const dirs = new Map<string, Dir>([['', snapshotRoot]]);
    const dirFor = (relDir: string): Dir => {
      const hit = dirs.get(relDir);
      if (hit) return hit;
      const slash = relDir.lastIndexOf('/');
      const up = dirFor(slash === -1 ? '' : relDir.slice(0, slash));
      const made = mkdirAt(up, slash === -1 ? relDir : relDir.slice(slash + 1), 0o700);
      opened.push(made);
      dirs.set(relDir, made);
      return made;
    };

    const bySha = new Map<string, TreeEntry[]>();
    for (const entry of toWrite) bySha.set(entry.sha, [...(bySha.get(entry.sha) ?? []), entry]);
    let files = 0;
    let bytes = 0;
    await readBlobs(git, fetched.gitDir, [...bySha.keys()].map((sha) => ({ sha, size: bySha.get(sha)![0]!.size ?? 0 })), (sha, content) => {
      for (const entry of bySha.get(sha)!) {
        if (content.length <= 1024 && content.subarray(0, LFS_POINTER_PREFIX.length).toString('utf8') === LFS_POINTER_PREFIX) {
          skipped.push({ path: entry.path, reason: 'lfs_pointer' });
          continue;
        }
        if (content.length > limits.maxFileBytes) {
          skipped.push({ path: entry.path, reason: 'too_large' });
          continue;
        }
        if (bytes + content.length > limits.maxBytes || files + 1 > limits.maxFiles) {
          throw new CloneRefusedError('GITLAB_READ_TOO_LARGE', 413, `the snapshot exceeds ${limits.maxFiles} files / ${limits.maxBytes} bytes; use --path to take a subtree`);
        }
        const slash = entry.path.lastIndexOf('/');
        const dir = dirFor(slash === -1 ? '' : entry.path.slice(0, slash));
        try {
          writeAt(dir, slash === -1 ? entry.path : entry.path.slice(slash + 1), content, entry.mode === '100755' ? 0o555 : 0o444);
        } catch (err) {
          // Two names one case-insensitive file system folds together: the
          // second is skipped, never written over the first.
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          skipped.push({ path: entry.path, reason: 'reserved' });
          continue;
        }
        files += 1;
        bytes += content.length;
      }
    });
    // Directories become readable by the agent only once complete.
    for (const dir of dirs.values()) fs.fchmodSync(dir.fd, 0o755);
    const rel = input.subdir ? `gitlab/${name}/${input.subdir}` : `gitlab/${name}`;
    return {
      hostPath: path.join(input.scratch.host, ...rel.split('/')),
      subjectPath: `${input.scratch.subject.replace(/[\\/]+$/u, '')}/${rel}`,
      files,
      bytes,
      skipped: skipped.sort((a, b) => a.path.localeCompare(b.path)),
    };
  } catch (err) {
    if (parent) fs.rmSync(child(parent, name), { recursive: true, force: true });
    throw err;
  } finally {
    for (const dir of opened.reverse()) {
      try { fs.closeSync(dir.fd); } catch { /* already closed */ }
    }
    await fetched.discard();
  }
}
