// F14g §5.3 / §6.3 — writes a git tree into a work tree (or a run's scratch
// root) without `checkout` / `read-tree -u`: only `diff-tree fromTree..toTree`
// (or the whole tree when `fromTree` is null), each file through a nofollow
// write, reserved and `.git` paths skipped, directories created one segment
// at a time refusing symlinked/non-directory components, deletions limited to
// regular files the diff removed. Shared by the clash resolver's accept and
// the publish auto-combine (batch 1 item 5).

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { FLOW_INTERNAL_ACCESS, isFlowInternalFilePath, isReservedProjectFilePath, validateProjectPath } from '../../projects.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import { GIT_TIMEOUTS, ProjectHistoryError, splitNul, type GitTool } from '../project-history/git.js';
import { DAEMON_OWNED_HISTORY_FILES, repoRunOpts, type RepoHandle, type RepoLimits } from '../project-history/repo.js';

export interface MaterializeDeps {
  git: GitTool;
  limits: Pick<RepoLimits, 'maxFileBytes'>;
}

/**
 * A tracked path the daemon writes into a work tree. Reserved trees are
 * skipped, except Flow's own files: a version may carry them (B9 — Flow
 * captures are project content that reach teammates through the line), and a
 * tracked file left out of the work tree would read as an edit nobody made.
 */
export function isMaterializedTreePath(rel: string): boolean {
  if (rel.split('/').some((s) => s === '.git')) return false;
  return !isReservedProjectFilePath(rel) || isFlowInternalFilePath(rel);
}

function safeRel(raw: string): string | null {
  try {
    const rel = validateProjectPath(raw, { [FLOW_INTERNAL_ACCESS]: true });
    return isMaterializedTreePath(rel) ? rel : null;
  } catch { return null; }
}

async function mkdirNoFollow(root: string, relDir: string): Promise<void> {
  if (!relDir || relDir === '.') return;
  let cur = root;
  for (const seg of relDir.split('/')) {
    cur = path.join(cur, seg);
    const st = await fs.lstat(cur).catch(() => null);
    if (!st) await fs.mkdir(cur, { mode: 0o755 });
    else if (!st.isDirectory()) throw new ProjectHistoryError('HISTORY_UNAVAILABLE', 503, 'a materialized directory is shadowed by a non-directory');
  }
}

/** Paths `toTree` adds, changes or removes relative to `fromTree` (no renames). */
export async function changedPathsBetween(git: GitTool, repo: RepoHandle, fromTree: string, toTree: string): Promise<string[]> {
  const r = await git.run('diff-tree', ['-r', '-z', '--name-only', '--no-renames', '--end-of-options', fromTree, toTree], repoRunOpts(repo));
  return splitNul(r.stdout).filter((p) => p !== '');
}

/**
 * Writes `toTree` restricted to `diff-tree fromTree..toTree` (or the whole tree when `fromTree`
 * is null) into `root`; returns the paths written or deleted. `.gitattributes` is kept, other
 * daemon-owned files skipped when `skipDaemonOwned`.
 */
export async function materializeTreeInto(deps: MaterializeDeps, repo: RepoHandle, fromTree: string | null, toTree: string, root: string, opts: { skipDaemonOwned: boolean }): Promise<string[]> {
  const written: string[] = [];
  const entries: Array<{ status: 'A' | 'M' | 'D'; path: string; sha: string | null; mode: string }> = [];
  if (fromTree) {
    const r = await deps.git.run('diff-tree', ['-r', '-z', '--raw', '--no-renames', '--end-of-options', fromTree, toTree], repoRunOpts(repo));
    const fields = splitNul(r.stdout);
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const m = /^:(\d+) (\d+) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMDT])/u.exec(fields[i]!);
      if (!m) continue;
      const status = m[5] === 'D' ? 'D' : m[5] === 'A' ? 'A' : 'M';
      entries.push({ status, path: fields[i + 1]!, sha: status === 'D' ? null : m[4]!, mode: m[2]! });
    }
  } else {
    const r = await deps.git.run('ls-tree', ['-r', '-z', '--end-of-options', toTree], repoRunOpts(repo));
    for (const line of splitNul(r.stdout)) {
      const m = /^(\d+) (\w+) ([0-9a-f]{40})\t(.*)$/u.exec(line);
      if (m && m[2] === 'blob') entries.push({ status: 'A', path: m[4]!, sha: m[3]!, mode: m[1]! });
    }
  }
  for (const e of entries) {
    const rel = safeRel(e.path);
    if (!rel) continue;
    if (opts.skipDaemonOwned && DAEMON_OWNED_HISTORY_FILES.has(rel) && rel !== '.gitattributes') continue;
    const target = path.join(root, rel);
    if (e.status === 'D') {
      const st = await fs.lstat(target).catch(() => null);
      if (st && st.isFile()) { await fs.unlink(target); written.push(rel); }
      continue;
    }
    if (!(e.mode === '100644' || e.mode === '100755')) continue;
    const blob = await deps.git.run('cat-file', ['blob', '--end-of-options', e.sha!], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
    if (blob.stdout.byteLength > deps.limits.maxFileBytes) continue;
    await mkdirNoFollow(root, path.dirname(rel));
    const st = await fs.lstat(target).catch(() => null);
    if (st && !st.isFile()) continue;
    await writeManagedProjectFileNoFollow(target, blob.stdout, e.mode === '100755' ? 0o755 : 0o644);
    written.push(rel);
  }
  if (fromTree) {
    for (const rel of await restoreMissingFlowFiles(deps, repo, toTree, root)) if (!written.includes(rel)) written.push(rel);
  }
  return written;
}

/**
 * Writes the Flow files `tree` tracks but `root` lacks. Before Flow's files
 * were materialized, a line could take them from the team version without the
 * bytes; the next move (or fetch) of that line puts them back so nobody has to
 * act on files they cannot see. Existing files are never touched.
 */
export async function restoreMissingFlowFiles(deps: MaterializeDeps, repo: RepoHandle, tree: string, root: string): Promise<string[]> {
  const r = await deps.git.run('ls-tree', ['-r', '-z', '-l', '--end-of-options', tree, '--', 'od-flow'], repoRunOpts(repo));
  const restored: string[] = [];
  for (const line of splitNul(r.stdout)) {
    const m = /^(\d+) blob ([0-9a-f]{40}) +(\d+)\t(.*)$/u.exec(line);
    if (!m || !(m[1] === '100644' || m[1] === '100755') || !isFlowInternalFilePath(m[4]!)) continue;
    if (Number(m[3]) > deps.limits.maxFileBytes) continue;
    const rel = m[4]!;
    const target = path.join(root, rel);
    if (await fs.lstat(target).catch(() => null)) continue;
    const blob = await deps.git.run('cat-file', ['blob', '--end-of-options', m[2]!], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
    await mkdirNoFollow(root, path.dirname(rel));
    await writeManagedProjectFileNoFollow(target, blob.stdout, m[1] === '100755' ? 0o755 : 0o644);
    restored.push(rel);
  }
  return restored;
}
