// F13e §4/§7 read side: list, detail, file history, blob, compare. Pure git
// reads (`log`, `diff-tree`, `ls-tree`, `cat-file`) parsed from NUL-delimited
// output. Nothing here mutates the repository.

import { MANAGED_IGNORED_PROJECT_DIR_NAMES } from '../../project-ignored-dirs.js';
import { isFlowInternalFilePath, isReservedProjectFilePath, kindFor } from '../../projects.js';
import type {
  ProjectFileKind,
  ProjectHistoryCompareResponse,
  ProjectVersionActor,
  ProjectVersionFileChange,
  ProjectVersionId,
  ProjectVersionSummary,
} from '@open-design/contracts';
import { isProjectOutlinePath } from '@open-design/contracts';

import {
  GIT_TIMEOUTS,
  GitCommandError,
  ProjectHistoryError,
  assertVersionId,
  literalPathspec,
  splitNul,
  type GitTool,
} from './git.js';
import { parseCommitMessage, type ParsedCommitMessage } from './message.js';
import { projectPath, readHead, repoRef, repoRunOpts, treePath, type RepoHandle } from './repo.js';

export interface RawCommit {
  sha: string;
  parents: string[];
  authorTime: number;
  authorName: string;
  authorEmail: string;
  message: string;
  parsed: ParsedCommitMessage;
}

// Record separator 0x1e, header terminator 0x1f; the header's own fields are
// NUL-separated. `%B` is free-form, so bytes that never occur in a commit
// message delimit the record instead of relying on `-z`'s implicit layout.
const LOG_FORMAT = '%x1e%H%x00%P%x00%at%x00%aN%x00%aE%x00%B%x1f';

interface ParsedRecord {
  commit: RawCommit;
  /** NUL-delimited name-status fields following the header (when requested). */
  trailing: string[];
}

function parseLogRecords(buf: Buffer): ParsedRecord[] {
  const text = buf.toString('utf8');
  const out: ParsedRecord[] = [];
  for (const record of text.split('\x1e')) {
    if (!record.trim()) continue;
    const sep = record.indexOf('\x1f');
    if (sep < 0) continue;
    const header = record.slice(0, sep).split('\0');
    if (header.length < 6) continue;
    const message = header.slice(5).join('\0');
    const commit: RawCommit = {
      sha: header[0]!,
      parents: header[1]!.split(' ').filter(Boolean),
      authorTime: Number(header[2]) * 1000,
      authorName: header[3]!,
      authorEmail: header[4]!,
      message,
      parsed: parseCommitMessage(message),
    };
    const trailing = record.slice(sep + 1).split('\0').map((f) => f.replace(/^\n+/u, '')).filter((f) => f.length > 0);
    out.push({ commit, trailing });
  }
  return out;
}

function parseLog(buf: Buffer): RawCommit[] {
  return parseLogRecords(buf).map((r) => r.commit);
}

export interface ReadDeps {
  git: GitTool;
  productName: string;
  productEmail: string;
}

export function actorFromCommit(c: RawCommit, deps: ReadDeps): ProjectVersionActor {
  const id = c.parsed.actor;
  if (c.parsed.kind === 'import' && !id) {
    return { kind: 'agent', displayName: c.authorName || 'Agent', ...(c.authorEmail ? { email: c.authorEmail } : {}) };
  }
  if (id && id !== 'local' && id !== 'agent' && id !== 'automation') {
    return { kind: 'user', displayName: c.authorName, email: c.authorEmail, hubUserId: id };
  }
  if (id === 'automation') return { kind: 'automation', displayName: c.authorName || deps.productName };
  if (id === 'agent') return { kind: 'agent', displayName: c.authorName || 'Agent' };
  return { kind: 'local', displayName: c.authorName || deps.productName, ...(c.authorEmail && c.authorEmail !== deps.productEmail ? { email: c.authorEmail } : {}) };
}

function kindOf(p: string): ProjectFileKind {
  return kindFor(p) as ProjectFileKind;
}

export function fileChangesFromNameStatus(buf: Buffer): ProjectVersionFileChange[] {
  const fields = splitNul(buf);
  const out: ProjectVersionFileChange[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i]!;
    if (status.startsWith('R') || status.startsWith('C')) {
      const from = fields[i + 1]!;
      const to = fields[i + 2]!;
      out.push({ path: to, status: 'renamed', from, kind: kindOf(to) });
      i += 3;
      continue;
    }
    const p = fields[i + 1]!;
    const mapped: ProjectVersionFileChange['status'] = status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified';
    out.push({ path: p, status: mapped, kind: kindOf(p) });
    i += 2;
  }
  return out;
}

const PAGE_LIMIT = 3;

export function summaryFor(c: RawCommit, files: ProjectVersionFileChange[], head: string | null, deps: ReadDeps): ProjectVersionSummary {
  const p = c.parsed;
  const pages = files
    .filter((f) => f.status !== 'deleted' && /\.html?$/iu.test(f.path))
    .map((f) => f.path);
  const kindMap: Record<string, ProjectVersionSummary['kind']> = {
    run: 'run', edit: 'edit', revert: 'revert', restore: 'restore', chore: 'chore', import: 'import', bootstrap: 'import', merge: 'chore', resolve: 'chore', 'ds-version': 'chore', 'ds-upgrade': 'edit', connect: 'import',
  };
  const summary: ProjectVersionSummary = {
    versionId: c.sha as ProjectVersionId,
    kind: kindMap[p.kind] ?? 'import',
    title: p.title || c.message.split('\n')[0] || 'Update',
    ...(p.scope ? { scope: p.scope } : {}),
    createdAt: c.authorTime,
    actor: actorFromCommit(c, deps),
    isCurrent: head === c.sha,
    files: {
      added: files.filter((f) => f.status === 'added').length,
      modified: files.filter((f) => f.status === 'modified').length,
      deleted: files.filter((f) => f.status === 'deleted').length,
      renamed: files.filter((f) => f.status === 'renamed').length,
      pages: pages.slice(0, PAGE_LIMIT),
      pagesTruncated: pages.length > PAGE_LIMIT,
    },
    // A Flow save (B9) touches only its own files; lists fold these into one row.
    ...(files.length > 0 && files.every((f) => isFlowInternalFilePath(f.path)) ? { canvasSnapshot: true as const } : {}),
    // Project-outline curation only (pin / archive / order): lists fold these too.
    ...(files.length > 0 && files.every((f) => isProjectOutlinePath(f.path)) ? { outlineCuration: true as const } : {}),
    contended: p.contended,
    skipped: p.skipped.filter((s): s is { path: string; reason: Exclude<typeof s.reason, 'reserved'> } => s.reason !== 'reserved'),
  };
  if (p.runId) {
    summary.run = {
      runId: p.runId,
      ...(p.conversationId ? { conversationId: p.conversationId } : {}),
      ...(p.messageId ? { messageId: p.messageId } : {}),
      ...(p.agentId ? { agentId: p.agentId } : {}),
      ...(p.model ? { model: p.model } : {}),
      ...(p.taskId ? { taskId: p.taskId } : {}),
      ...(p.parentRunId ? { parentRunId: p.parentRunId } : {}),
    };
  }
  if (p.designSystem) summary.designSystem = p.designSystem;
  if (p.restoreOf && /^[0-9a-f]{40}$/u.test(p.restoreOf)) {
    summary.restoredFrom = { versionId: p.restoreOf as ProjectVersionId, ...(p.restorePath ? { path: p.restorePath } : {}) };
  }
  return summary;
}

export async function commitFiles(git: GitTool, repo: RepoHandle, sha: string): Promise<ProjectVersionFileChange[]> {
  const r = await git.run('diff-tree', ['-r', '-z', '--name-status', '-M50%', '--root', '--no-commit-id', '--end-of-options', sha, ...subdirPathspec(repo)], repoRunOpts(repo));
  return scopeChanges(repo, fileChangesFromNameStatus(r.stdout));
}

function subdirPathspec(repo: RepoHandle): string[] {
  return repo.subdir ? ['--', literalPathspec(repo.subdir.replace(/\/$/u, ''))] : [];
}

/** Drops changes outside `repo.subdir` and rewrites the rest project-relative. */
export function scopeChanges(repo: RepoHandle, changes: ProjectVersionFileChange[]): ProjectVersionFileChange[] {
  if (!repo.subdir) return changes;
  const out: ProjectVersionFileChange[] = [];
  for (const c of changes) {
    const p = projectPath(repo, c.path);
    if (p === null) continue;
    const from = c.from ? projectPath(repo, c.from) : null;
    if (c.status === 'renamed' && from === null) { out.push({ path: p, status: 'added', kind: kindOf(p) }); continue; }
    out.push({ ...c, path: p, kind: kindOf(p), ...(from ? { from } : {}) });
  }
  return out;
}

async function commitFilesBatch(git: GitTool, repo: RepoHandle, commits: RawCommit[]): Promise<Map<string, ProjectVersionFileChange[]>> {
  const out = new Map<string, ProjectVersionFileChange[]>();
  await Promise.all(commits.map(async (c) => { out.set(c.sha, await commitFiles(git, repo, c.sha)); }));
  return out;
}

export interface ListOptions {
  cursor?: string | null;
  limit?: number;
  path?: string | null;
}

export interface ListResult {
  versions: ProjectVersionSummary[];
  nextCursor: ProjectVersionId | null;
  current: ProjectVersionId | null;
  /** Per-version change for `path` queries. */
  pathChanges?: Map<string, { change: ProjectVersionFileChange['status']; pathAtVersion: string }>;
}

function hidesBootstrap(c: RawCommit, files: ProjectVersionFileChange[]): boolean {
  if (c.parsed.kind !== 'bootstrap') return false;
  return files.every((f) => f.path === '.gitattributes' || f.path === '.gitignore');
}

export async function listVersions(deps: ReadDeps, repo: RepoHandle, opts: ListOptions = {}): Promise<ListResult> {
  const { git } = deps;
  const head = await readHead(git, repo);
  if (!head) return { versions: [], nextCursor: null, current: null };
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const cursor = opts.cursor ? assertVersionId(opts.cursor) : null;
  const args = ['-z', `--format=${LOG_FORMAT}`, '--first-parent', `-n`, String(limit + 1)];
  if (opts.path) args.push('--follow', '--name-status', '-M50%');
  args.push('--end-of-options', cursor ? `${cursor}^` : repoRef(repo));
  if (opts.path) args.push('--', literalPathspec(treePath(repo, opts.path)));
  else args.push(...subdirPathspec(repo));
  let out: Buffer;
  try {
    out = await git.run('log', args, { ...repoRunOpts(repo), okExitCodes: [0] }).then((r) => r.stdout);
  } catch (err) {
    if (err instanceof GitCommandError && cursor) throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'version not found');
    throw err;
  }
  let commits: RawCommit[];
  const pathChanges = new Map<string, { change: ProjectVersionFileChange['status']; pathAtVersion: string }>();
  if (opts.path) {
    commits = parseFollowLog(out, pathChanges);
    for (const [sha, change] of pathChanges) {
      const p = projectPath(repo, change.pathAtVersion);
      pathChanges.set(sha, { ...change, pathAtVersion: p ?? change.pathAtVersion });
    }
  } else {
    commits = parseLog(out);
  }
  const hasMore = commits.length > limit;
  const page = commits.slice(0, limit);
  const filesBy = await commitFilesBatch(git, repo, page);
  const versions: ProjectVersionSummary[] = [];
  for (const c of page) {
    const files = filesBy.get(c.sha) ?? [];
    if (hidesBootstrap(c, files)) continue;
    versions.push(summaryFor(c, files, head, deps));
  }
  return {
    versions,
    nextCursor: hasMore ? (page[page.length - 1]!.sha as ProjectVersionId) : null,
    current: head as ProjectVersionId,
    ...(opts.path ? { pathChanges } : {}),
  };
}

function parseFollowLog(buf: Buffer, pathChanges: Map<string, { change: ProjectVersionFileChange['status']; pathAtVersion: string }>): RawCommit[] {
  const records = parseLogRecords(buf);
  for (const { commit, trailing } of records) {
    for (let i = 0; i < trailing.length;) {
      const status = trailing[i]!;
      if (status.startsWith('R') || status.startsWith('C')) {
        pathChanges.set(commit.sha, { change: 'renamed', pathAtVersion: trailing[i + 2] ?? '' });
        i += 3;
      } else {
        pathChanges.set(commit.sha, { change: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified', pathAtVersion: trailing[i + 1] ?? '' });
        i += 2;
      }
    }
  }
  return records.map((r) => r.commit);
}

export async function commitExists(git: GitTool, repo: RepoHandle, sha: string): Promise<boolean> {
  const r = await git.run('cat-file', ['-e', '--end-of-options', `${sha}^{commit}`], { ...repoRunOpts(repo), okExitCodes: [0, 1, 128] });
  return r.exitCode === 0;
}

export async function readCommit(deps: ReadDeps, repo: RepoHandle, sha: string): Promise<{ commit: RawCommit; files: ProjectVersionFileChange[]; summary: ProjectVersionSummary }> {
  const { git } = deps;
  assertVersionId(sha);
  if (!(await commitExists(git, repo, sha))) throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'version not found');
  const head = await readHead(git, repo);
  const r = await git.run('log', ['-z', `--format=${LOG_FORMAT}`, '-n', '1', '--end-of-options', sha], repoRunOpts(repo));
  const commit = parseLog(r.stdout)[0];
  if (!commit) throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'version not found');
  const files = await commitFiles(git, repo, sha);
  return { commit, files, summary: summaryFor(commit, files, head, deps) };
}

export interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  size: number;
  path: string;
}

export async function treeEntry(git: GitTool, repo: RepoHandle, sha: string, relPath: string): Promise<TreeEntry | null> {
  const r = await git.run('ls-tree', ['-z', '-l', '--end-of-options', sha, '--', literalPathspec(treePath(repo, relPath))], repoRunOpts(repo));
  const [line] = splitNul(r.stdout);
  if (!line) return null;
  const m = /^(\d+) (\w+) ([0-9a-f]{40}) +(-|\d+)\t(.*)$/u.exec(line);
  if (!m) return null;
  return { mode: m[1]!, type: m[2]!, sha: m[3]!, size: m[4] === '-' ? 0 : Number(m[4]), path: projectPath(repo, m[5]!) ?? m[5]! };
}

export const BLOB_MAX_BYTES = 64 * 1024 * 1024;

export async function readBlob(git: GitTool, repo: RepoHandle, sha: string, relPath: string): Promise<{ buffer: Buffer; entry: TreeEntry }> {
  const entry = await treeEntry(git, repo, sha, relPath);
  if (!entry) throw new ProjectHistoryError('HISTORY_FILE_NOT_IN_VERSION', 404, 'file is not part of this version');
  if (entry.type !== 'blob' || !(entry.mode === '100644' || entry.mode === '100755')) {
    throw new ProjectHistoryError('HISTORY_ENTRY_NOT_A_FILE', 409, 'this entry is not a regular file');
  }
  if (entry.size > BLOB_MAX_BYTES) throw new ProjectHistoryError('HISTORY_BLOB_TOO_LARGE', 413, 'file too large to read from history');
  const r = await git.run('cat-file', ['blob', '--end-of-options', entry.sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
  return { buffer: r.stdout, entry };
}

export async function compareTrees(deps: ReadDeps, repo: RepoHandle, from: string, to: string): Promise<ProjectVersionFileChange[]> {
  const r = await deps.git.run('diff-tree', ['-r', '-z', '--name-status', '-M50%', '--end-of-options', from, to, ...subdirPathspec(repo)], repoRunOpts(repo));
  return scopeChanges(repo, fileChangesFromNameStatus(r.stdout));
}

/** Full `ls-tree -r -z -l` of a commit, keyed by path. */
export async function listTreeEntries(git: GitTool, repo: RepoHandle, sha: string): Promise<Map<string, TreeEntry>> {
  const r = await git.run('ls-tree', ['-r', '-z', '-l', '--end-of-options', sha, ...subdirPathspec(repo)], repoRunOpts(repo));
  const out = new Map<string, TreeEntry>();
  for (const line of splitNul(r.stdout)) {
    const m = /^(\d+) (\w+) ([0-9a-f]{40}) +(-|\d+)\t(.*)$/u.exec(line);
    if (!m) continue;
    const p = projectPath(repo, m[5]!);
    if (p === null) continue;
    out.set(p, { mode: m[1]!, type: m[2]!, sha: m[3]!, size: m[4] === '-' ? 0 : Number(m[4]), path: p });
  }
  return out;
}

async function walkWorkTree(root: string): Promise<string[]> {
  const { promises: fs } = await import('node:fs');
  const out: string[] = [];
  const walk = async (dir: string, rel: string, depth: number) => {
    if (depth > 64) return;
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
        // Daemon scratch and dependency trees are pruned up front; tracked
        // files that happen to live under a pruned dir are re-checked by path.
        // `vendor/` is walked: whether it counts is the repo's own ignore rule
        // (check-ignore below), which differs for an imported folder (#70).
        if (MANAGED_IGNORED_PROJECT_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(`${dir}/${entry.name}`, relPath, depth + 1);
      } else if (entry.isFile()) {
        out.push(relPath);
      }
      // symlinks and specials are never part of a version (F13c invariant 7)
    }
  };
  await walk(root, '', 0);
  return out;
}

/**
 * `working` side: the daemon reads work-tree bytes itself and hashes them
 * with `hash-object --no-filters`, then diffs against `ls-tree` of `from`.
 * No `diff-index`, no `update-index --refresh`: git never opens a work-tree
 * path, so a planted filter driver has nothing to run.
 */
export async function compareToWorking(deps: ReadDeps, repo: RepoHandle, from: string): Promise<ProjectVersionFileChange[]> {
  const { git } = deps;
  const { promises: fs } = await import('node:fs');
  const tree = await listTreeEntries(git, repo, from);
  const workRoot = repo.subdir ? `${repo.root}/${repo.subdir.replace(/\/$/u, '')}` : repo.root;
  const present = await walkWorkTree(workRoot);
  let ignored = new Set<string>();
  if (present.length > 0) {
    // F14g: external-layout clones need GIT_DIR here too (the work tree carries no `.git`).
    const r = await git.run('check-ignore', ['-z', '--stdin', '--no-index'], { ...repoRunOpts(repo), cwd: workRoot, stdin: `${present.join('\0')}\0`, okExitCodes: [0, 1] });
    ignored = new Set(splitNul(r.stdout));
  }
  const changes: ProjectVersionFileChange[] = [];
  const seen = new Set<string>();
  const hashOf = async (rel: string): Promise<string | null> => {
    let bytes: Buffer;
    try { bytes = await fs.readFile(`${workRoot}/${rel}`); } catch { return null; }
    const r = await git.run('hash-object', ['--no-filters', '--stdin'], { ...repoRunOpts(repo), stdin: bytes });
    return r.stdout.toString('utf8').trim();
  };
  for (const rel of present) {
    if (rel === '.gitattributes' || rel === '.gitignore') { seen.add(rel); continue; }
    const entry = tree.get(rel);
    if (!entry) {
      if (ignored.has(rel)) continue;
      changes.push({ path: rel, status: 'added', kind: kindOf(rel) });
      continue;
    }
    seen.add(rel);
    if (entry.type !== 'blob') continue;
    const st = await fs.stat(`${workRoot}/${rel}`).catch(() => null);
    if (st && st.size === entry.size) {
      const sha = await hashOf(rel);
      if (sha === entry.sha) continue;
    }
    changes.push({ path: rel, status: 'modified', kind: kindOf(rel) });
  }
  for (const [rel, entry] of tree) {
    if (seen.has(rel) || rel === '.gitattributes' || rel === '.gitignore') continue;
    if (entry.type !== 'blob') continue;
    if (rel.split('/').some((seg) => seg === '.git')) continue;
    // Daemon-owned reserved files (Flow's captures) are written and recorded
    // only by their own writer: never an edit the user could save or discard.
    if (isReservedProjectFilePath(rel)) continue;
    // Not reached by the pruned walk: look the path up directly.
    const st = await fs.lstat(`${workRoot}/${rel}`).catch(() => null);
    if (st?.isFile()) {
      if (st.size === entry.size && (await hashOf(rel)) === entry.sha) continue;
      changes.push({ path: rel, status: 'modified', kind: kindOf(rel) });
      continue;
    }
    changes.push({ path: rel, status: 'deleted', kind: kindOf(rel) });
  }
  return detectRenames(changes, tree, hashOf);
}

/** Pairs a deleted entry with an added one carrying identical bytes (exact renames only). */
async function detectRenames(
  changes: ProjectVersionFileChange[],
  tree: Map<string, TreeEntry>,
  hashOf: (rel: string) => Promise<string | null>,
): Promise<ProjectVersionFileChange[]> {
  const deleted = changes.filter((c) => c.status === 'deleted');
  const added = changes.filter((c) => c.status === 'added');
  if (deleted.length === 0 || added.length === 0) return changes;
  const bySha = new Map<string, ProjectVersionFileChange>();
  for (const d of deleted) {
    const sha = tree.get(d.path)?.sha;
    if (sha && !bySha.has(sha)) bySha.set(sha, d);
  }
  const consumed = new Set<ProjectVersionFileChange>();
  const out: ProjectVersionFileChange[] = [];
  for (const c of changes) {
    if (c.status !== 'added') continue;
    const sha = await hashOf(c.path);
    const match = sha ? bySha.get(sha) : undefined;
    if (match && !consumed.has(match)) {
      consumed.add(match);
      consumed.add(c);
      bySha.delete(sha!);
      out.push({ path: c.path, status: 'renamed', from: match.path, kind: kindOf(c.path) });
    }
  }
  return [...changes.filter((c) => !consumed.has(c)), ...out];
}

/** Flips a `a → working` change list into `working → a` (statuses and rename sides). */
export function reverseChanges(files: ProjectVersionFileChange[]): ProjectVersionFileChange[] {
  return files.map((f) => {
    if (f.status === 'added') return { ...f, status: 'deleted' as const };
    if (f.status === 'deleted') return { ...f, status: 'added' as const };
    if (f.status === 'renamed' && f.from) return { ...f, path: f.from, from: f.path, kind: kindOf(f.from) };
    return f;
  });
}

export async function compare(deps: ReadDeps, repo: RepoHandle, from: string | 'working', to: string | 'working'): Promise<ProjectHistoryCompareResponse> {
  const side = async (v: string | 'working'): Promise<ProjectHistoryCompareResponse['from']> => {
    if (v === 'working') return { working: true };
    return (await readCommit(deps, repo, v)).summary;
  };
  if (from === 'working' && to === 'working') return { from: { working: true }, to: { working: true }, files: [] };
  let files: ProjectVersionFileChange[];
  if (to === 'working') {
    files = await compareToWorking(deps, repo, assertVersionId(from));
  } else if (from === 'working') {
    // `working → to`: what changes when moving from the work tree to `to`.
    files = reverseChanges(await compareToWorking(deps, repo, assertVersionId(to)));
  } else {
    files = await compareTrees(deps, repo, assertVersionId(from), assertVersionId(to));
  }
  return { from: await side(from), to: await side(to), files };
}
