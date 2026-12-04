// F13e §8 — repository maintenance. `gc.auto=0` on every call, so growth is
// bounded by this sweeper alone: on boot and every OD_HISTORY_GC_INTERVAL,
// repos with ≥ 500 loose objects or ≥ 64 MiB loose are packed under the
// project lock, one at a time, never while a run is active on the project.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { GIT_TIMEOUTS, type GitTool } from './git.js';
import { isGitWorkTree, repoRunOpts, withRepoLock, type RepoHandle } from './repo.js';

export const DEFAULT_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const GC_LOOSE_COUNT_THRESHOLD = 500;
export const GC_LOOSE_BYTES_THRESHOLD = 64 * 1024 * 1024;
export const DEFAULT_MAX_REPO_BYTES = 2 * 1024 * 1024 * 1024;

export interface ObjectCounts {
  looseCount: number;
  looseBytes: number;
  packBytes: number;
  sizeBytes: number;
}

export async function countObjects(git: GitTool, repo: RepoHandle): Promise<ObjectCounts> {
  const r = await git.run('count-objects', ['-v'], repoRunOpts(repo));
  const map = new Map<string, number>();
  for (const line of r.stdout.toString('utf8').split('\n')) {
    const m = /^([a-z-]+): (\d+)$/u.exec(line.trim());
    if (m) map.set(m[1]!, Number(m[2]));
  }
  const looseBytes = (map.get('size') ?? 0) * 1024;
  const packBytes = (map.get('size-pack') ?? 0) * 1024;
  return { looseCount: map.get('count') ?? 0, looseBytes, packBytes, sizeBytes: looseBytes + packBytes };
}

export function needsGc(counts: ObjectCounts): boolean {
  return counts.looseCount >= GC_LOOSE_COUNT_THRESHOLD || counts.looseBytes >= GC_LOOSE_BYTES_THRESHOLD;
}

export async function runGc(git: GitTool, repo: RepoHandle): Promise<void> {
  await git.run('gc', ['-q', '--prune=2.weeks.ago', '--no-detach'], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.gc });
}

export interface SweeperDeps {
  git: GitTool;
  projectsDir: string;
  /** True when a run is active on the project (skip its repo this pass). */
  hasActiveRun: (projectId: string) => boolean;
  lockKeyFor: (root: string) => Promise<string>;
  /**
   * F14g §4.4: per-user clone repos (`users/<id>/clones/<p>.git`) to gc as
   * well, each with a hook that prunes its `refs/od-staging/*` first.
   */
  externalRepos?: () => AsyncIterable<{ projectId: string; repo: RepoHandle; sweepStaging: () => Promise<string[]> }>;
  now?: () => number;
  log?: (message: string, err?: unknown) => void;
  /**
   * Aborted when the daemon stops. A pass checks it before every repository,
   * so it never asks the run registry about a project once shutdown began.
   */
  signal?: AbortSignal;
}

export interface SweepResult {
  inspected: number;
  collected: string[];
  skippedActive: string[];
  lastMaintainedAt: Map<string, number>;
  /** F14g: staging refs deleted across per-user clones this pass. */
  stagingPruned: string[];
}

export async function sweepRepositories(deps: SweeperDeps, lastMaintainedAt: Map<string, number> = new Map()): Promise<SweepResult> {
  const result: SweepResult = { inspected: 0, collected: [], skippedActive: [], lastMaintainedAt, stagingPruned: [] };
  let entries: string[] = [];
  try {
    entries = await fs.readdir(deps.projectsDir);
  } catch {
    return result;
  }
  for (const projectId of entries) {
    if (deps.signal?.aborted) return result;
    const root = path.join(deps.projectsDir, projectId);
    if (!(await isGitWorkTree(root))) continue;
    result.inspected += 1;
    if (deps.hasActiveRun(projectId)) { result.skippedActive.push(projectId); continue; }
    const repo: RepoHandle = { root, gitDir: path.join(root, '.git') };
    try {
      const counts = await countObjects(deps.git, repo);
      if (!needsGc(counts)) continue;
      const key = await deps.lockKeyFor(root);
      await withRepoLock(key, async () => {
        if (deps.signal?.aborted) return;
        if (deps.hasActiveRun(projectId)) { result.skippedActive.push(projectId); return; }
        await runGc(deps.git, repo);
        result.collected.push(projectId);
        lastMaintainedAt.set(projectId, (deps.now ?? Date.now)());
      });
    } catch (err) {
      deps.log?.(`[project-history] maintenance skipped for ${projectId}`, err);
    }
  }
  if (deps.externalRepos && !deps.signal?.aborted) {
    for await (const ext of deps.externalRepos()) {
      if (deps.signal?.aborted) return result;
      result.inspected += 1;
      if (deps.hasActiveRun(ext.projectId)) { result.skippedActive.push(ext.projectId); continue; }
      try {
        result.stagingPruned.push(...(await ext.sweepStaging()));
        const counts = await countObjects(deps.git, ext.repo);
        if (!needsGc(counts)) continue;
        const key = await deps.lockKeyFor(ext.repo.gitDir);
        await withRepoLock(key, async () => {
          if (deps.signal?.aborted) return;
          if (deps.hasActiveRun(ext.projectId)) { result.skippedActive.push(ext.projectId); return; }
          await runGc(deps.git, ext.repo);
          result.collected.push(ext.projectId);
        });
      } catch (err) {
        deps.log?.(`[project-history] clone maintenance skipped for ${ext.projectId}`, err);
      }
    }
  }
  return result;
}

export function gcIntervalFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OD_HISTORY_GC_INTERVAL);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_GC_INTERVAL_MS;
}

export function maxRepoBytesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OD_HISTORY_MAX_REPO_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_REPO_BYTES;
}
