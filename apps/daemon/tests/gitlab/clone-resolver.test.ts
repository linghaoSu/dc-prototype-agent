// T6-a / T6-g — F14c §5: `resolveProjectDir` for a GitLab-backed project is
// the requester's clone; no actor → 403; hook not installed (single-user) →
// 409; every non-GitLab metadata shape (managed / imported / sandbox /
// orchestrator × allowUnavailable…) resolves byte-identically with or without
// an actor, and `baseDir` precedence is unchanged.

import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  __resetGitLabCloneResolverForTests,
  ProjectDirError,
  ensureProject,
  installGitLabCloneResolver,
  isGitLabBacked,
  resolveProjectDir,
} from '../../src/projects.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';

const root = path.join(path.sep, 'data', 'projects');
const dataDir = path.join(path.sep, 'data');
const gitlab = { provider: 'gitlab', projectId: 7, pathWithNamespace: 'g/p', webUrl: 'https://gitlab.example.test/g/p', defaultBranch: 'main' } as const;
const U = { hubUserId: 'user-u' };
const V = { hubUserId: 'user-v' };

afterEach(() => __resetGitLabCloneResolverForTests());

describe('GitLab clone resolver (T6-a)', () => {
  it('uninstalled hook → 409; installed: actor → users/<id>/clones/<project>; none → 403', () => {
    expect(isGitLabBacked({ gitlab })).toBe(true);
    expect(isGitLabBacked({ kind: 'prototype' })).toBe(false);
    expect(() => resolveProjectDir(root, 'p1', { gitlab }, { actor: U })).toThrow(expect.objectContaining({ code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', status: 409 }));
    installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
    expect(resolveProjectDir(root, 'p1', { gitlab }, { actor: U })).toBe(path.join(dataDir, 'users', 'user-u', 'clones', 'p1'));
    expect(resolveProjectDir(root, 'p1', { gitlab }, { actor: V })).toBe(path.join(dataDir, 'users', 'user-v', 'clones', 'p1'));
    let err: unknown;
    try { resolveProjectDir(root, 'p1', { gitlab }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ProjectDirError);
    expect((err as ProjectDirError).code).toBe('GITLAB_ACTOR_REQUIRED');
    expect((err as ProjectDirError).status).toBe(403);
    expect(() => resolveProjectDir(root, 'p1', { gitlab }, { actor: null })).toThrow(expect.objectContaining({ code: 'GITLAB_ACTOR_REQUIRED' }));
    expect(() => resolveProjectDir(root, '../x', { gitlab }, { actor: U })).toThrow('invalid project id');
    expect(() => cloneRootFor(dataDir, '../evil', 'p1')).toThrow();
    expect(() => cloneRootFor(dataDir, 'user-u', 'p 1')).toThrow();
    expect(cloneRootFor(dataDir, 'user-u', 'p1').gitDir).toBe(path.join(dataDir, 'users', 'user-u', 'clones', 'p1.git'));
  });

  it('baseDir precedence is unchanged: an imported GitLab-tagged record still resolves to baseDir', () => {
    installGitLabCloneResolver(() => { throw new Error('must not be called'); });
    const baseDir = path.join(path.sep, 'home', 'me', 'folder');
    expect(resolveProjectDir(root, 'p1', { baseDir, gitlab }, { actor: U })).toBe(path.normalize(baseDir));
  });
});

describe('non-GitLab metadata is byte-identical (T6-g)', () => {
  it('property table: managed / imported / orchestrator × allowUnavailable × actor present/absent', async () => {
    installGitLabCloneResolver(() => { throw new Error('must not be called'); });
    const shapes: Array<Record<string, unknown> | undefined> = [
      undefined,
      {},
      { kind: 'prototype' },
      { kind: 'prototype', history: { mode: 'managed' } },
      { baseDir: path.join(path.sep, 'home', 'me', 'imported') },
      { baseDir: path.join(path.sep, 'home', 'me', 'ws'), orchestratorWorkspace: { kind: 'scratch', source: 'x' } },
      { baseDir: 'relative/not-absolute' },
      { gitlab: null },
      { gitlab: { provider: 'github' } },
    ];
    for (const metadata of shapes) {
      for (const allow of [false, true]) {
        const base = resolveProjectDir(root, 'p9', metadata, { allowUnavailableSandboxImportedProject: allow });
        expect(resolveProjectDir(root, 'p9', metadata, { allowUnavailableSandboxImportedProject: allow, actor: U })).toBe(base);
        expect(resolveProjectDir(root, 'p9', metadata, { allowUnavailableSandboxImportedProject: allow, actor: null })).toBe(base);
        const expected = typeof metadata?.baseDir === 'string' && path.isAbsolute(metadata.baseDir as string) ? path.normalize(metadata.baseDir as string) : path.join(root, 'p9');
        expect(base).toBe(expected);
      }
    }
    // ensureProject with opts forwards and stays a pure mkdir for managed projects.
    const os = await import('node:os');
    const fsp = await import('node:fs/promises');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'od-resolver-'));
    try {
      const dir = await ensureProject(tmp, 'p9', { kind: 'prototype' }, { actor: U });
      expect(dir).toBe(path.join(tmp, 'p9'));
      expect((await fsp.stat(dir)).isDirectory()).toBe(true);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
