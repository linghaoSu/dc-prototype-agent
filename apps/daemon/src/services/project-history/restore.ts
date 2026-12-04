// F13e §7 — page restore and whole-project restore as forward commits. Never
// `checkout`/`read-tree -u`: bytes are written through `writeProjectFile` so
// every existing guard (realpath, stub, manifest, publication) still applies.

import type { ProjectVersionFileChange } from '@open-design/contracts';

import { GIT_TIMEOUTS, ProjectHistoryError, assertVersionId, type GitTool } from './git.js';
import { compareTrees, readBlob, readCommit, treeEntry, type ReadDeps } from './read.js';
import { DAEMON_OWNED_HISTORY_FILES, readHead, repoRunOpts, type RepoHandle } from './repo.js';
import { isProtectedRequirementsPath } from '../requirements-doc/protected.js';

export interface RestoreFileOps {
  write(relPath: string, bytes: Buffer): Promise<void>;
  remove(relPath: string): Promise<void>;
  /** Current bytes of a work-tree file, or null when absent. */
  readCurrent(relPath: string): Promise<Buffer | null>;
}

export const DEFAULT_MAX_RESTORE_ENTRIES = 2000;

export interface PageRestorePlan {
  target: string;
  path: string;
  bytes: Buffer;
  /** Sibling `<page>.artifact.json` at that version, when present. */
  manifest: { path: string; bytes: Buffer } | null;
}

export async function planPageRestore(deps: ReadDeps, repo: RepoHandle, target: string, relPath: string, ops: RestoreFileOps): Promise<PageRestorePlan> {
  assertVersionId(target);
  const { buffer } = await readBlob(deps.git, repo, target, relPath);
  const current = await ops.readCurrent(relPath);
  if (current && current.equals(buffer)) {
    throw new ProjectHistoryError('HISTORY_NOTHING_TO_RESTORE', 409, 'the page already matches that version');
  }
  let manifest: PageRestorePlan['manifest'] = null;
  const manifestPath = relPath.replace(/\.[^./]+$/u, '') + '.artifact.json';
  if (manifestPath !== relPath) {
    const entry = await treeEntry(deps.git, repo, target, manifestPath);
    if (entry && entry.type === 'blob') {
      const blob = await readBlob(deps.git, repo, target, manifestPath);
      manifest = { path: manifestPath, bytes: blob.buffer };
    }
  }
  return { target, path: relPath, bytes: buffer, manifest };
}

export interface ProjectRestorePlan {
  target: string;
  head: string;
  changes: ProjectVersionFileChange[];
}

/** `diff-tree <target> HEAD`: what must change to make the tree equal `target`. */
export async function planProjectRestore(deps: ReadDeps, repo: RepoHandle, target: string, maxEntries = DEFAULT_MAX_RESTORE_ENTRIES): Promise<ProjectRestorePlan> {
  assertVersionId(target);
  const head = await readHead(deps.git, repo);
  if (!head) throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'no versions yet');
  await readCommit(deps, repo, target);
  const raw = await compareTrees(deps, repo, head, target);
  // Daemon-owned dotfiles and requirements versions are never rolled back: a restore must not
  // un-confirm a requirements document (`requirements-doc/protected.ts`).
  const changes = raw.filter((c) => !DAEMON_OWNED_HISTORY_FILES.has(c.path) && !(c.from && DAEMON_OWNED_HISTORY_FILES.has(c.from))
    && !isProtectedRequirementsPath(c.path) && !(c.from && isProtectedRequirementsPath(c.from)));
  if (changes.length > maxEntries) throw new ProjectHistoryError('HISTORY_RESTORE_TOO_LARGE', 413, 'too many files to restore at once');
  if (changes.length === 0) throw new ProjectHistoryError('HISTORY_NOTHING_TO_RESTORE', 409, 'the project already matches that version');
  return { target, head, changes };
}

export interface ApplyRestoreResult {
  written: string[];
  removed: string[];
  incomplete: string[];
}

/**
 * Applies a project-restore plan to the work tree. `changes` describe HEAD →
 * target: `added`/`modified`/`renamed` means present at target (write target
 * bytes); `deleted` means present only at HEAD (remove).
 */
export async function applyProjectRestore(deps: ReadDeps, repo: RepoHandle, plan: ProjectRestorePlan, ops: RestoreFileOps): Promise<ApplyRestoreResult> {
  const written: string[] = [];
  const removed: string[] = [];
  const incomplete: string[] = [];
  for (const change of plan.changes) {
    try {
      if (change.status === 'deleted') {
        await ops.remove(change.path);
        removed.push(change.path);
        continue;
      }
      if (change.status === 'renamed' && change.from) {
        await ops.remove(change.from).catch(() => undefined);
        removed.push(change.from);
      }
      const { buffer } = await readBlob(deps.git, repo, plan.target, change.path);
      await ops.write(change.path, buffer);
      written.push(change.path);
    } catch (err) {
      if (err instanceof ProjectHistoryError && err.code === 'HISTORY_ENTRY_NOT_A_FILE') { incomplete.push(change.path); continue; }
      incomplete.push(change.path);
    }
  }
  return { written, removed, incomplete };
}

/** Post-condition: target tree == new HEAD tree, ignoring the daemon dotfiles. */
export async function treesMatchIgnoringDotfiles(git: GitTool, repo: RepoHandle, a: string, b: string): Promise<string[]> {
  const r = await git.run('diff-tree', ['-r', '-z', '--name-only', '--end-of-options', a, b, '--', ':(exclude,top).gitattributes', ':(exclude,top).gitignore'], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
  return r.stdout.toString('utf8').split('\0').filter(Boolean);
}
