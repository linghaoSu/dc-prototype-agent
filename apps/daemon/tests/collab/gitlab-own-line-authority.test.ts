// 2026-10-29 own-line write authority: which capabilities are per line, which
// GitLab projects can have own lines, and the cached Developer floor.
import { describe, expect, it, vi } from 'vitest';

import {
  createGitLabOwnLineAccessCheck,
  gitLabProjectPreparing,
  GITLAB_PROJECT_PREPARING_WINDOW_MS,
  GITLAB_OWN_LINE_MIN_ACCESS_LEVEL,
  isGitLabOwnLineProject,
  projectMutationScope,
} from '../../src/collab/gitlab-own-line-authority.js';

const gitlab = (extra: Record<string, unknown> = {}) => ({ gitlab: { provider: 'gitlab', pathWithNamespace: 'design/p', projectId: 7, ...extra } });

describe('own-line authority', () => {
  it('only writeFiles is own-line; project-level capabilities never are', () => {
    expect(projectMutationScope('writeFiles')).toBe('own-line');
    expect(projectMutationScope('comment')).toBe('comment');
    for (const c of ['rename', 'delete', 'duplicate'] as const) expect(projectMutationScope(c)).toBe('project');
  });

  it('a GitLab project has own lines only once its repository is ready', () => {
    expect(isGitLabOwnLineProject(gitlab())).toBe(true);
    expect(isGitLabOwnLineProject(gitlab({ scaffold: { state: 'ready' } }))).toBe(true);
    expect(isGitLabOwnLineProject(gitlab({ scaffold: { state: 'pending' } }))).toBe(false);
    expect(isGitLabOwnLineProject(gitlab({ scaffold: { state: 'failed' } }))).toBe(false);
    expect(isGitLabOwnLineProject(gitlab({ projectId: 0 }))).toBe(false);
    expect(isGitLabOwnLineProject({})).toBe(false);
    expect(isGitLabOwnLineProject(null)).toBe(false);
  });

  it('Developer is the floor; answers are cached per user and project; failures are not', async () => {
    let now = 0;
    const levels: Record<string, number> = { b: 30, r: 20 };
    const lookup = vi.fn(async (actor: { hubUserId: string }) => {
      if (actor.hubUserId === 'x') throw new Error('gitlab down');
      return levels[actor.hubUserId] ?? null;
    });
    const check = createGitLabOwnLineAccessCheck({ lookup, ttlMs: 1000, now: () => now });
    expect(GITLAB_OWN_LINE_MIN_ACCESS_LEVEL).toBe(30);
    await expect(check.allowed({ hubUserId: 'b' }, 'p')).resolves.toBe(true);
    await expect(check.allowed({ hubUserId: 'r' }, 'p')).resolves.toBe(false);
    await expect(check.allowed({ hubUserId: 'n' }, 'p')).resolves.toBe(false);
    levels.b = 20;
    await expect(check.allowed({ hubUserId: 'b' }, 'p')).resolves.toBe(true);
    now = 1000;
    await expect(check.allowed({ hubUserId: 'b' }, 'p')).resolves.toBe(false);
    await expect(check.allowed({ hubUserId: 'x' }, 'p')).rejects.toThrow('gitlab down');
    await expect(check.allowed({ hubUserId: 'x' }, 'p')).rejects.toThrow('gitlab down');
    expect(lookup.mock.calls.filter(([a]) => a.hubUserId === 'x')).toHaveLength(2);
  });

  it('a denied level is re-read with refreshDenied, at most every deniedRefreshMs; a granted one stays cached', async () => {
    let now = 0;
    let level = 0;
    const lookup = vi.fn(async () => level);
    const check = createGitLabOwnLineAccessCheck({ lookup, ttlMs: 30_000, deniedRefreshMs: 3_000, now: () => now });
    await expect(check.accessLevel({ hubUserId: 'a' }, 'p', { refreshDenied: true })).resolves.toBe(0);
    level = 40;
    now = 1_000;
    await expect(check.accessLevel({ hubUserId: 'a' }, 'p', { refreshDenied: true })).resolves.toBe(0);
    await expect(check.accessLevel({ hubUserId: 'a' }, 'p')).resolves.toBe(0);
    now = 3_000;
    await expect(check.accessLevel({ hubUserId: 'a' }, 'p', { refreshDenied: true })).resolves.toBe(40);
    level = 0;
    now = 9_000;
    await expect(check.accessLevel({ hubUserId: 'a' }, 'p', { refreshDenied: true })).resolves.toBe(40);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('preparing: level 0 within the window after the scaffold turned ready, never a listed member, never a pending scaffold', () => {
    const at = 1_000_000;
    expect(gitLabProjectPreparing({ scaffoldState: 'ready', scaffoldUpdatedAt: at, level: 0, now: at + 1_000 })).toBe(true);
    expect(gitLabProjectPreparing({ scaffoldState: 'ready', scaffoldUpdatedAt: at, level: 20, now: at + 1_000 })).toBe(false);
    expect(gitLabProjectPreparing({ scaffoldState: 'ready', scaffoldUpdatedAt: at, level: 0, now: at + GITLAB_PROJECT_PREPARING_WINDOW_MS })).toBe(false);
    expect(gitLabProjectPreparing({ scaffoldState: 'pending', scaffoldUpdatedAt: at, level: 0, now: at })).toBe(false);
    expect(gitLabProjectPreparing({ scaffoldState: 'ready', scaffoldUpdatedAt: null, level: 0, now: at })).toBe(false);
  });
});
