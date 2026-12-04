// F14c T4-c (repo.ts half) — `layout:'external'`: init leaves no gitfile in
// the work tree, the git dir lives outside it, every call carries
// GIT_DIR/GIT_WORK_TREE, a planted `.git` entry is `invalid`, and in-tree repos
// are byte-identical to F13e (T-sole: no GIT_DIR ever).

import { mkdtemp, mkdir, lstat, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createGitTool, prepareGitHome, resolveGitBin } from '../../src/services/project-history/git.js';
import {
  RepoIntegrityError,
  ensureRepoInitialized,
  gitDirState,
  readHead,
  repoRef,
  verifyRepoIsOwn,
} from '../../src/services/project-history/repo.js';
import { gitAvailable, spyExecFile } from '../project-history/helpers.js';

describe.skipIf(!gitAvailable())('F14c external repo layout (T4-c)', () => {
  let dataDir: string | null = null;
  afterEach(async () => { if (dataDir) await rm(dataDir, { recursive: true, force: true }); dataDir = null; });

  async function setup() {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-ext-'));
    const spy = spyExecFile();
    const home = await prepareGitHome(dataDir);
    const git = createGitTool({ config: { gitBin: await resolveGitBin(), ...home }, execFileImpl: spy });
    const root = path.join(dataDir, 'users', 'u1', 'clones', 'p1');
    const gitDir = path.join(dataDir, 'users', 'u1', 'clones', 'p1.git');
    await mkdir(root, { recursive: true });
    return { git, spy, root, gitDir };
  }

  it('init writes no gitfile, git dir is a 0700 sibling, all calls carry GIT_DIR/GIT_WORK_TREE', async () => {
    const { git, spy, root, gitDir } = await setup();
    const { repo, created } = await ensureRepoInitialized(git, { root, gitDir, layout: 'external' });
    expect(created).toBe(true);
    await expect(lstat(path.join(root, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    const st = await lstat(gitDir);
    expect(st.isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(st.mode & 0o777).toBe(0o700);
    expect(path.dirname(gitDir)).toBe(path.dirname(root));
    expect(await gitDirState(repo)).toBe('directory');
    expect(repo.layout).toBe('external');
    for (const call of spy.records) {
      // `init` is the one call that runs through the transient gitfile (A layout v2); every later call carries GIT_DIR.
      if (call.args[0] === '--version' || call.args.includes('init')) continue;
      expect(call.env.GIT_DIR).toBe(gitDir);
      expect(call.env.GIT_WORK_TREE).toBe(root);
      expect(call.args).toContain(`safe.directory=${gitDir}`);
    }
    // Idempotent re-entry.
    const again = await ensureRepoInitialized(git, { root, gitDir, layout: 'external' });
    expect(again.created).toBe(false);
    expect(await readHead(git, { ...repo, remote: { name: 'origin', defaultBranch: 'main', ownRef: null } })).toBeNull();
    expect(repoRef({ ...repo, remote: { name: 'origin', defaultBranch: 'main', ownRef: null } })).toBe('refs/remotes/origin/main');
  });

  it('a planted .git entry (dir / gitfile / symlink) makes the tree invalid without a spawn', async () => {
    const { git, spy, root, gitDir } = await setup();
    await ensureRepoInitialized(git, { root, gitDir, layout: 'external' });
    const before = spy.records.length;
    const other = path.join(dataDir!, 'users', 'v', 'clones', 'p1.git');
    await mkdir(other, { recursive: true });
    for (const plant of [
      async () => { await mkdir(path.join(root, '.git')); },
      async () => { await writeFile(path.join(root, '.git'), `gitdir: ${other}\n`); },
      async () => { await symlink(other, path.join(root, '.git')); },
    ]) {
      await plant();
      expect(await gitDirState({ root, gitDir, layout: 'external' })).toBe('invalid');
      await expect(verifyRepoIsOwn(git, { root, gitDir, layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
      await expect(ensureRepoInitialized(git, { root, gitDir, layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
      await rm(path.join(root, '.git'), { recursive: true, force: true });
    }
    expect(spy.records.length).toBe(before);
  });

  it('a git dir without a HEAD file (a planted empty directory) is invalid, never adopted', async () => {
    const { git, root, gitDir } = await setup();
    await mkdir(gitDir, { recursive: true });
    expect(await gitDirState({ root, gitDir, layout: 'external' })).toBe('invalid');
    await expect(verifyRepoIsOwn(git, { root, gitDir, layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
    await writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    await mkdir(path.join(gitDir, 'HEAD-dir')).catch(() => undefined);
    // A HEAD that is a directory instead of a file is equally invalid.
    await rm(path.join(gitDir, 'HEAD'));
    await mkdir(path.join(gitDir, 'HEAD'));
    expect(await gitDirState({ root, gitDir, layout: 'external' })).toBe('invalid');
  });

  it('refuses a git dir under the work tree or a gitfile-less missing dir', async () => {
    const { git, root } = await setup();
    await expect(ensureRepoInitialized(git, { root, gitDir: path.join(root, 'nested.git'), layout: 'external' })).rejects.toBeInstanceOf(RepoIntegrityError);
    expect(await gitDirState({ root, gitDir: path.join(root, 'nested.git'), layout: 'external' })).toBe('absent');
    await mkdir(path.join(root, 'nested.git'));
    expect(await gitDirState({ root, gitDir: path.join(root, 'nested.git'), layout: 'external' })).toBe('invalid');
  });

  it('T-sole: in-tree repos never receive GIT_DIR/GIT_WORK_TREE or the remote set', async () => {
    const { git, spy } = await setup();
    const managed = path.join(dataDir!, 'projects', 'm1');
    await mkdir(managed, { recursive: true });
    const { repo } = await ensureRepoInitialized(git, managed);
    expect(repo.layout).toBeUndefined();
    expect(repo.gitDir).toBe(path.join(managed, '.git'));
    for (const call of spy.records) {
      if (call.args[0] === '--version') continue;
      expect(call.env.GIT_DIR).toBeUndefined();
      expect(call.env.GIT_WORK_TREE).toBeUndefined();
      expect(call.env.OD_GIT_CREDENTIAL).toBeUndefined();
      expect(call.args).not.toContain('protocol.allow=never');
      expect(call.args.filter((a) => a.startsWith('safe.directory=')).length).toBe(1);
    }
  });
});
