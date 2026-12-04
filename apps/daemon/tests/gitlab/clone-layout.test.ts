// T4-a/b/c — F14c §4.1 external git dir layout: `ensureRepoInitialized` with
// `layout:'external'` leaves no `.git` entry in the work tree, the git dir is a
// 0700 sibling, every recorded call carries GIT_DIR/GIT_WORK_TREE, a planted
// `.git` (dir / gitfile / symlink) is `invalid` without a spawn, an in-tree
// `insteadOf` rewrite cannot reach the daemon's remote argv, and
// `verifyRepoIsOwn` v2 rejects a git dir under the work tree.

import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createGitTool, prepareGitHome, type GitTool } from '../../src/services/project-history/git.js';
import {
  RepoIntegrityError,
  ensureRepoInitialized,
  gitDirState,
  readHead,
  repoRef,
  repoRunOpts,
  verifyRepoIsOwn,
} from '../../src/services/project-history/repo.js';
import { startFakeGitLabServer, type FakeGitLabServer } from './fake-gitlab-server.js';

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

describe.skipIf(!gitAvailable())('external git dir layout (T4)', () => {
  let dataDir = '';
  let gitlab: FakeGitLabServer | null = null;
  afterEach(async () => { await gitlab?.close(); gitlab = null; if (dataDir) await rm(dataDir, { recursive: true, force: true }); dataDir = ''; });

  async function setup(): Promise<{ git: GitTool; root: string; gitDir: string }> {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-layout-'));
    const home = await prepareGitHome(dataDir, { env: { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }, warn: () => {} });
    const git = createGitTool({ config: { gitBin: 'git', ...home } });
    const root = path.join(dataDir, 'users', 'u1', 'clones', 'p1');
    const gitDir = path.join(dataDir, 'users', 'u1', 'clones', 'p1.git');
    await mkdir(root, { recursive: true, mode: 0o700 });
    return { git, root, gitDir };
  }

  it('T4-a: init leaves no .git in the work tree; git dir is a 0700 sibling; every call carries GIT_DIR/GIT_WORK_TREE', async () => {
    const { git, root, gitDir } = await setup();
    const { repo, created } = await ensureRepoInitialized(git, { root, gitDir, layout: 'external', defaultBranch: 'main' });
    expect(created).toBe(true);
    expect(repo.layout).toBe('external');
    await expect(lstat(path.join(root, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(gitDir)).isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect((await stat(gitDir)).mode & 0o777).toBe(0o700);
    expect(path.dirname(gitDir)).toBe(path.dirname(root));
    expect(await readFile(path.join(gitDir, 'info', 'exclude'), 'utf8')).toContain('.od-clone.json');
    expect(await readHead(git, repo)).toBeNull();
    // Second call: idempotent, not created.
    const again = await ensureRepoInitialized(git, { root, gitDir, layout: 'external' });
    expect(again.created).toBe(false);
    // After the init gitfile is removed, every spawn carries GIT_DIR + GIT_WORK_TREE.
    const postInit = git.calls.filter((c) => !c.argv.includes('init'));
    expect(postInit.length).toBeGreaterThan(2);
    for (const c of postInit) {
      expect(c.env.GIT_DIR).toBe(gitDir);
      expect(c.env.GIT_WORK_TREE).toBe(root);
      expect(c.argv).toContain(`safe.directory=${gitDir}`);
    }
    expect(repoRunOpts(repo)).toEqual({ cwd: root, gitDir });
    expect(repoRef({ ...repo, remote: { name: 'origin', defaultBranch: 'main', ownRef: null } })).toBe('refs/remotes/origin/main');
    expect(repoRef({ ...repo, remote: { name: 'origin', defaultBranch: 'main', ownRef: 'refs/heads/od/1-u/main' } })).toBe('refs/heads/od/1-u/main');
  });

  it('T4-b: a planted .git (dir / gitfile / symlink to another user) is invalid without a spawn', async () => {
    const { git, root, gitDir } = await setup();
    await ensureRepoInitialized(git, { root, gitDir, layout: 'external' });
    const before = git.calls.length;
    const cases: Array<() => Promise<void>> = [
      async () => { await mkdir(path.join(root, '.git')); },
      async () => { await writeFile(path.join(root, '.git'), `gitdir: ${path.join(dataDir, 'users', 'v', 'clones', 'p1.git')}\n`); },
      async () => { await mkdir(path.join(dataDir, 'users', 'v', 'clones', 'p1.git'), { recursive: true }); await symlink(path.join(dataDir, 'users', 'v', 'clones', 'p1.git'), path.join(root, '.git')); },
    ];
    for (const plant of cases) {
      await plant();
      expect(await gitDirState({ root, gitDir, layout: 'external' })).toBe('invalid');
      await expect(verifyRepoIsOwn(git, { root, gitDir, layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
      await expect(ensureRepoInitialized(git, { root, gitDir, layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
      expect(git.calls.length).toBe(before);
      await rm(path.join(root, '.git'), { recursive: true, force: true });
    }
    expect(await gitDirState({ root, gitDir, layout: 'external' })).toBe('directory');
  });

  it('T4-b: an in-tree config with insteadOf cannot redirect the remote URL the daemon passes', async () => {
    const { git, root, gitDir } = await setup();
    gitlab = await startFakeGitLabServer({ root: path.join(dataDir, 'gitlab'), validTokens: (t) => t === 'tok' });
    await gitlab.createProject({ pathWithNamespace: 'g/p', seed: { 'index.html': 'x' } });
    await ensureRepoInitialized(git, { root, gitDir, layout: 'external' });
    // Hostile: a fake in-tree repo whose config rewrites the fake GitLab host to an attacker host.
    const attacker = `http://127.0.0.1:1/`;
    await mkdir(path.join(root, 'fake.git'));
    await writeFile(path.join(root, 'fake.git', 'config'), `[url "${attacker}"]\n\tinsteadOf = ${gitlab.url}/\n`);
    // Also try the real gitDir's config? Unreachable to the subject (0700). Only the work tree is hostile.
    const url = `${gitlab.url}/g/p.git`;
    const r = await git.run('ls-remote', ['--heads', '--', url], { ...repoRunOpts({ root, gitDir, layout: 'external' }), credential: { token: 'tok' }, timeoutMs: 30_000 });
    expect(r.stdout.toString()).toMatch(/refs\/heads\/main/u);
    expect(gitlab.requestLog.filter((e) => e.path.startsWith('/g/p.git')).length).toBeGreaterThan(0);
    const call = git.calls.at(-1)!;
    expect(call.argv).toContain(url);
    expect(call.argv.some((a) => a.includes('127.0.0.1:1'))).toBe(false);
  });

  it('T4-c: verifyRepoIsOwn v2 rejects a git dir under the work tree; init refuses it too', async () => {
    const { git, root } = await setup();
    const inside = path.join(root, 'nested.git');
    await expect(ensureRepoInitialized(git, { root, gitDir: inside, layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
    await expect(ensureRepoInitialized(git, { root, gitDir: 'relative.git', layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
    expect(git.calls.length).toBe(0);
    // A real external repo whose gitDir is then moved under the work tree reads as invalid.
    const gitDir = path.join(dataDir, 'users', 'u1', 'clones', 'p1.git');
    await ensureRepoInitialized(git, { root, gitDir, layout: 'external' });
    await mkdir(inside);
    await execFileSync('mv', [path.join(gitDir, 'HEAD'), path.join(inside, 'HEAD')]);
    await rm(gitDir, { recursive: true, force: true });
    await symlink(inside, gitDir);
    expect(await gitDirState({ root, gitDir, layout: 'external' })).toBe('invalid');
    await expect(verifyRepoIsOwn(git, { root, gitDir, layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
  });

  it('T-sole: in-tree semantics are untouched (string signature)', async () => {
    const { git } = await setup();
    const root = path.join(dataDir, 'projects', 'm1');
    await mkdir(root, { recursive: true });
    const { repo, created } = await ensureRepoInitialized(git, root);
    expect(created).toBe(true);
    expect(repo.layout).toBeUndefined();
    expect(repo.gitDir).toBe(path.join(root, '.git'));
    expect(await gitDirState(root)).toBe('directory');
    for (const c of git.calls) {
      expect(c.env.GIT_DIR).toBeUndefined();
      expect(c.env.GIT_WORK_TREE).toBeUndefined();
      expect(c.hadCredential).toBe(false);
    }
    expect(repoRunOpts(repo)).toEqual({ cwd: root });
  });
});
