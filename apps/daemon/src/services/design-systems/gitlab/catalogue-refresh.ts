import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { getWorkspaceProjectByProjectId, getWorkspaceResourceByResourceId } from '../../../db.js';
import { resolveWorkspaceProjectDesignSystemRoot } from '../../../design-systems/index.js';
import { workspaceTeamDesignSystemBindingResourceId } from '../../../design-systems/workspace-team-binding.js';
import { ProjectHistoryError, type GitTool } from '../../project-history/git.js';
import { listTreeEntries, readBlob } from '../../project-history/read.js';
import { readHead, repoRunOpts, withRepoLock, type RepoHandle } from '../../project-history/repo.js';
import { remoteTrackingRef } from '../../gitlab/refs.js';
import type { DesignSystemGitLabRecord } from './layout.js';
import { designSystemCloneId } from './layout.js';

const LOCAL_FILES = new Set(['metadata.json', '.od-generated.json', 'revisions', '.od-team-resource.json']);
/** Records the default-branch commit the catalogue content was taken from. */
export const CATALOGUE_BASE_FILE = '.od-catalogue-base.json';

const heldCatalogueLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/** One lock per design system shared by every catalogue writer, the after-fetch hook, merges and refresh. */
export function designSystemCatalogueLockKey(dataDir: string, designSystemId: string): string {
  return `catalogue:${dataDir}:${designSystemId}`;
}

/**
 * Serializes catalogue mutations of one design system. Re-entrant within one
 * async call chain, so a holder that reaches a nested refresh cannot deadlock
 * itself. Lock order: a clone repo lock may be held while taking this one,
 * never the reverse.
 */
export async function withDesignSystemCatalogueLock<T>(dataDir: string, designSystemId: string, fn: () => Promise<T>): Promise<T> {
  const key = designSystemCatalogueLockKey(dataDir, designSystemId);
  const held = heldCatalogueLocks.getStore();
  if (held?.has(key)) return fn();
  return withRepoLock(key, () => heldCatalogueLocks.run(new Set([...(held ?? []), key]), fn));
}

/** The commit the catalogue was last refreshed from, or null for a catalogue that never was. */
export async function readDesignSystemCatalogueBase(dir: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, CATALOGUE_BASE_FILE), 'utf8')) as { commit?: unknown };
    return typeof parsed.commit === 'string' && /^[0-9a-f]{40}$/u.test(parsed.commit) ? parsed.commit : null;
  } catch {
    return null;
  }
}

/**
 * Scratch debris can outlive the daemon user's permissions (files another
 * principal wrote into the old catalogue). Cleanup is best effort: a leftover
 * must never fail a refresh whose swap already succeeded.
 */
async function removeBestEffort(target: string): Promise<void> {
  try {
    await fs.rm(target, { recursive: true, force: true });
  } catch (error) {
    console.warn(`[ds-gitlab] could not remove catalogue scratch ${target}: ${(error as Error).message}`);
  }
}

export function resolveGitLabDesignSystemCatalogueRoot(db: Parameters<typeof getWorkspaceProjectByProjectId>[0], canonicalRoot: string, ds: DesignSystemGitLabRecord): string {
  const binding = getWorkspaceProjectByProjectId(db, ds.id);
  const workspaceId = binding?.workspaceId ?? ds.metadata.gitlab.workspaceId;
  const id = `user:${ds.designSystemId}`;
  const team = workspaceId ? getWorkspaceResourceByResourceId(db, 'design_system', workspaceTeamDesignSystemBindingResourceId(workspaceId, id)) : null;
  if (team?.visibility === 'team') return resolveWorkspaceProjectDesignSystemRoot(canonicalRoot, team);
  const canonical = getWorkspaceResourceByResourceId(db, 'design_system', id);
  return canonical?.workspaceId === workspaceId ? canonicalRoot : resolveWorkspaceProjectDesignSystemRoot(canonicalRoot, binding);
}

/** Restore an interrupted directory swap before missing-catalogue orphan cleanup. */
export async function recoverDesignSystemCatalogue(root: string, id: string): Promise<void> {
  designSystemCloneId(id);
  const scratch = path.join(root, '.catalogue-refresh', id);
  let names: string[];
  try {
    names = await fs.readdir(scratch);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const target = path.join(root, id);
  const exists = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!exists) {
    // Newest interrupted swap wins; names sort by their time prefix.
    const previous = names.filter((name) => name === 'previous' || name.startsWith('previous-')).sort().pop();
    if (previous) await fs.rename(path.join(scratch, previous), target);
  }
  await removeBestEffort(scratch);
}

async function isAncestor(git: GitTool, repo: RepoHandle, ancestor: string, descendant: string): Promise<boolean> {
  const r = await git.run('merge-base', ['--is-ancestor', '--end-of-options', ancestor, descendant], { ...repoRunOpts(repo), okExitCodes: [0, 1, 128] });
  return r.exitCode === 0;
}

export type DesignSystemCatalogueRefreshOutcome = 'refreshed' | 'unchanged' | 'skipped';

/**
 * Replace published package content, preserving only daemon-owned catalogue
 * state. Refresh only moves forward: a commit that does not descend from the
 * recorded base (an older fetch finishing late, a stale clone) is skipped.
 * `force` is reserved for the explicit "Refresh from team" action.
 */
export async function refreshDesignSystemCatalogue(input: {
  db: Parameters<typeof getWorkspaceProjectByProjectId>[0]; dataDir: string; git: GitTool; repo: RepoHandle; ds: DesignSystemGitLabRecord; commit: string; force?: boolean;
  log?: (message: string) => void;
}): Promise<DesignSystemCatalogueRefreshOutcome> {
  const root = resolveGitLabDesignSystemCatalogueRoot(input.db, path.join(input.dataDir, 'design-systems'), input.ds);
  const target = path.join(root, input.ds.designSystemId);
  return withDesignSystemCatalogueLock(input.dataDir, input.ds.designSystemId, async () => {
    const current = await readDesignSystemCatalogueBase(target);
    if (current === input.commit) return 'unchanged';
    if (current && !input.force && !(await isAncestor(input.git, input.repo, current, input.commit))) {
      (input.log ?? ((m: string) => console.warn(m)))(`[ds-gitlab] ${input.ds.designSystemId}: catalogue refresh skipped; ${input.commit.slice(0, 12)} does not descend from ${current.slice(0, 12)}`);
      return 'skipped';
    }
    await fs.mkdir(root, { recursive: true });
    await recoverDesignSystemCatalogue(root, input.ds.designSystemId);
    const scratch = path.join(root, '.catalogue-refresh', input.ds.designSystemId);
    // Unique per refresh, so an undeletable leftover never blocks the next swap.
    const stamp = `${Date.now().toString().padStart(15, '0')}-${randomUUID()}`;
    const staged = path.join(scratch, `next-${stamp}`);
    const recovery = path.join(scratch, `previous-${stamp}`);
    await fs.mkdir(staged, { recursive: true });
    let hadPrevious = false;
    try {
      const entries = await listTreeEntries(input.git, input.repo, input.commit);
      for (const [name, entry] of entries) {
        const parts = name.split('/');
        if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') || name.includes('\\')) {
          throw new ProjectHistoryError('DS_PACKAGE_INVALID', 400, 'invalid design-system package path');
        }
        if (LOCAL_FILES.has(parts[0]!) || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) continue;
        const { buffer } = await readBlob(input.git, input.repo, input.commit, name);
        const file = path.join(staged, ...parts);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, buffer);
      }
      for (const name of LOCAL_FILES) {
        try {
          await fs.cp(path.join(target, name), path.join(staged, name), { recursive: true, verbatimSymlinks: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      await fs.writeFile(path.join(staged, CATALOGUE_BASE_FILE), `${JSON.stringify({ commit: input.commit })}\n`);
      try {
        await fs.rename(target, recovery);
        hadPrevious = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      try {
        await fs.rename(staged, target);
      } catch (error) {
        if (hadPrevious) await fs.rename(recovery, target);
        throw error;
      }
      if (hadPrevious) await removeBestEffort(recovery);
    } finally {
      await removeBestEffort(staged);
      // A failed rollback keeps the previous catalogue available for recovery.
      await fs.rmdir(scratch).catch(() => {});
    }
    return 'refreshed';
  });
}

/**
 * The one catalogue-refresh check every fetch path runs (clone after-fetch
 * hook, merges, publish finish, dependents refresh): the catalogue follows the
 * team head the fetch observed, forward only.
 */
export async function refreshDesignSystemCatalogueFromClone(input: {
  db: Parameters<typeof getWorkspaceProjectByProjectId>[0]; dataDir: string; git: GitTool; repo: RepoHandle; ds: DesignSystemGitLabRecord; force?: boolean;
  log?: (message: string) => void;
}): Promise<DesignSystemCatalogueRefreshOutcome | 'no-team-version'> {
  const commit = await readHead(input.git, { ...input.repo, ref: remoteTrackingRef(input.ds.metadata.gitlab.defaultBranch) });
  if (!commit) return 'no-team-version';
  return refreshDesignSystemCatalogue({ ...input, commit });
}
