// §2.6 imported folders: a baseDir inside (or at the top of) a user's own git
// repository is read-only history that follows the user's HEAD — whatever the
// branch — and enabling history there never creates a nested repo.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createFixture, gitAvailable, type Fixture } from './helpers.js';

function userGit(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
}

describe.skipIf(!gitAvailable())('project history for imported folders (§2.6)', () => {
  let fx: Fixture | null = null;
  const dirs: string[] = [];
  afterEach(async () => {
    await fx?.cleanup();
    fx = null;
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function userRepo(branch: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-hist-user-repo-'));
    dirs.push(dir);
    userGit(dir, ['init', '-q', '-b', branch]);
    await writeFile(path.join(dir, 'index.html'), '<h1>theirs</h1>');
    userGit(dir, ['add', 'index.html']);
    userGit(dir, ['commit', '-q', '-m', 'init']);
    return dir;
  }

  it('a repo on `master` lists its HEAD (no assumption of `main`)', async () => {
    fx = await createFixture();
    const dir = await userRepo('master');
    const project = { id: 'imp', metadata: { baseDir: dir } };
    const list = await fx.service.list(project);
    expect(list.available).toBe(true);
    if (list.available) expect(list.readOnly).toBe(true);
    expect(list.versions).toHaveLength(1);
    expect(list.versions[0]!.isCurrent).toBe(true);
    expect(list.current).toBe(userGit(dir, ['rev-parse', 'HEAD']));
    const file = await fx.service.fileHistory(project, 'index.html');
    expect(file.versions).toHaveLength(1);
    await expect(fx.service.blob(project, list.current!, 'index.html')).resolves.toMatchObject({ size: 15 });
  });

  it('a subdirectory of a user repo is read-only and cannot be enabled (no nested repo)', async () => {
    fx = await createFixture();
    const outer = await userRepo('develop');
    const inner = path.join(outer, 'design');
    await mkdir(inner);
    await writeFile(path.join(inner, 'page.html'), '<p>nested</p>');
    userGit(outer, ['add', 'design/page.html']);
    userGit(outer, ['commit', '-q', '-m', 'add design']);
    const project = { id: 'nested', metadata: { baseDir: inner } };
    const avail = await fx.service.availability(project);
    expect(avail).toEqual({ available: true, readOnly: true });
    await expect(fx.service.setEnabled(project, true)).rejects.toMatchObject({ code: 'HISTORY_REPO_READ_ONLY', status: 403 });
    const commit = await fx.service.commitRun({ project, runId: 'r', prompt: 'x', paths: ['page.html'] });
    expect(commit).toEqual({ kind: 'skipped', reason: 'read-only' });
    // Even when metadata claims `managed`, the daemon never inits inside a user repo.
    const forced = await fx.service.commitRun({ project: { id: 'nested', metadata: { baseDir: inner, history: { mode: 'managed' } } }, runId: 'r2', prompt: 'x', paths: ['page.html'] });
    expect(forced).toEqual({ kind: 'skipped', reason: 'read-only' });
    expect(await readdir(inner)).toEqual(['page.html']);
    expect(userGit(outer, ['status', '--porcelain'])).toBe('');
    // The listed history is the user's repo scoped to the folder: only the
    // commit touching `design/` shows, with paths relative to baseDir.
    const list = await fx.service.list(project);
    expect(list.versions).toHaveLength(1);
    expect(list.versions[0]!.files.pages).toEqual(['page.html']);
    const detail = await fx.service.detail(project, list.versions[0]!.versionId);
    expect(detail.files.map((f) => f.path)).toEqual(['page.html']);
    await expect(fx.service.blob(project, list.current!, 'page.html')).resolves.toMatchObject({ size: 13 });
  });
});
