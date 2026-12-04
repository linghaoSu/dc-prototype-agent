// D2 — lazy init writes the dotfiles + info/exclude on branch `main` (a
// managed project: `.gitignore` V2, #70), everything in
// MANAGED_IGNORED_PROJECT_DIR_NAMES (except .git) is ignored even after
// an agent edits the committed .gitignore, and planted hooks / repo config /
// ~/.gitconfig are inert.

import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { MANAGED_IGNORED_PROJECT_DIR_NAMES } from '../../src/project-ignored-dirs.js';
import {
  PROJECT_HISTORY_GITATTRIBUTES_LEGACY,
  PROJECT_HISTORY_GITATTRIBUTES_V1,
  PROJECT_HISTORY_GITIGNORE_V2,
  writeHistoryDotfiles,
} from '../../src/services/project-history/repo.js';
import { createFixture, gitAvailable, type Fixture } from './helpers.js';

describe.skipIf(!gitAvailable())('project history repo init (D2)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('first commit writes the dotfiles (.gitignore V2), info/exclude, and branch main', async () => {
    fx = await createFixture();
    const project = { id: 'p1' };
    await fx.write('p1', 'index.html', '<h1>hi</h1>');
    const result = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'Build the page', paths: ['index.html'] });
    expect(result.kind).toBe('committed');
    const dir = path.join(fx.projectsDir, 'p1');
    expect(await readFile(path.join(dir, '.gitattributes'), 'utf8')).toBe(PROJECT_HISTORY_GITATTRIBUTES_V1);
    expect(await readFile(path.join(dir, '.gitignore'), 'utf8')).toBe(PROJECT_HISTORY_GITIGNORE_V2);
    expect(await readFile(path.join(dir, '.git', 'info', 'exclude'), 'utf8')).toBe(PROJECT_HISTORY_GITIGNORE_V2);
    expect(fx.git('p1', ['symbolic-ref', 'HEAD'])).toBe('refs/heads/main');
    expect(fx.git('p1', ['rev-list', '--count', 'main'])).toBe('2'); // bootstrap + run
    expect(fx.git('p1', ['ls-tree', '--name-only', 'main'])).toContain('.gitattributes');
    // HOME for git lives under the data root
    expect(fx.service.calls.every((c) => c.env.HOME === path.join(fx!.dataDir, 'git-home'))).toBe(true);
  });

  it('check-ignores every MANAGED_IGNORED_PROJECT_DIR_NAMES entry except .git', async () => {
    fx = await createFixture();
    const project = { id: 'p2' };
    await fx.write('p2', 'index.html', '<h1>hi</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const paths = Array.from(MANAGED_IGNORED_PROJECT_DIR_NAMES).filter((n) => n !== '.git').map((n) => `${n}/x.txt`);
    const ignored = fx.git('p2', ['check-ignore', ...paths]).split('\n').filter(Boolean);
    expect(new Set(ignored)).toEqual(new Set(paths));
  });

  it('an agent-edited .gitignore cannot un-exclude daemon scratch', async () => {
    fx = await createFixture();
    const project = { id: 'p3' };
    await fx.write('p3', 'index.html', '<h1>hi</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    // Agent strips the ignore list.
    await fx.write('p3', '.gitignore', '# nothing ignored\n');
    await fx.write('p3', '.file-versions/a.json', '{}');
    await fx.write('p3', 'about.html', '<p>about</p>');
    const result = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'y', paths: ['about.html', '.file-versions/a.json'] });
    expect(result.kind).toBe('committed');
    const tree = fx.git('p3', ['ls-tree', '-r', '--name-only', 'main']).split('\n');
    expect(tree).toContain('about.html');
    expect(tree.some((p) => p.startsWith('.file-versions/'))).toBe(false);
  });

  it('planted hooks, repo config, and ~/.gitconfig are inert', async () => {
    fx = await createFixture();
    const project = { id: 'p4' };
    await fx.write('p4', 'index.html', '<h1>hi</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const dir = path.join(fx.projectsDir, 'p4');
    const sentinel = path.join(fx.dataDir, 'pwned');
    await mkdir(path.join(dir, '.git', 'hooks'), { recursive: true });
    for (const hook of ['pre-commit', 'post-commit', 'reference-transaction', 'post-index-change']) {
      const hookPath = path.join(dir, '.git', 'hooks', hook);
      await writeFile(hookPath, `#!/bin/sh\necho pwned > ${JSON.stringify(sentinel)}\n`);
      await chmod(hookPath, 0o755);
    }
    await writeFile(path.join(dir, '.git', 'config'), [
      '[core]',
      '\trepositoryformatversion = 0',
      `\thooksPath = ${path.join(dir, '.git', 'hooks')}`,
      `\tfsmonitor = /bin/sh -c 'echo pwned > ${sentinel}'`,
      '[commit]',
      '\tgpgsign = true',
    ].join('\n') + '\n');
    // A hostile global config in the *real* HOME must never be read either.
    const fakeHome = path.join(fx.dataDir, 'fake-home');
    await mkdir(fakeHome, { recursive: true });
    await writeFile(path.join(fakeHome, '.gitconfig'), '[commit]\n\tgpgsign = true\n[core]\n\thooksPath = /nonexistent\n');
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      await fx.write('p4', 'about.html', '<p>about</p>');
      const result = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'y', paths: ['about.html'] });
      expect(result.kind).toBe('committed');
    } finally {
      process.env.HOME = prevHome;
    }
    await expect(stat(sentinel)).rejects.toThrow();
    expect(fx.git('p4', ['rev-list', '--count', 'main'])).toBe('3');
  });

  it('a planted filter driver (.git/config + .gitattributes) never executes during staging or compare', async () => {
    fx = await createFixture();
    const project = { id: 'p5' };
    await fx.write('p5', 'index.html', '<h1>hi</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const dir = path.join(fx.projectsDir, 'p5');
    const sentinel = path.join(fx.dataDir, 'filter-pwned');
    await writeFile(path.join(dir, '.git', 'config'), [
      '[core]',
      '\trepositoryformatversion = 0',
      '[filter "pwn"]',
      `\tclean = sh -c \"touch ${sentinel}; cat\"`,
      `\tsmudge = sh -c \"touch ${sentinel}; cat\"`,
      '\trequired = true',
    ].join('\n') + '\n');
    await fx.write('p5', '.gitattributes', '* filter=pwn\n');
    await mkdir(path.join(dir, '.git', 'info'), { recursive: true });
    await writeFile(path.join(dir, '.git', 'info', 'attributes'), '* filter=pwn\n');
    await fx.write('p5', 'about.html', '<p>about</p>');
    const result = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'y', paths: ['about.html', '.gitattributes'] });
    expect(result.kind).toBe('committed');
    // Blob bytes are exactly what the daemon read from disk.
    expect(fx.git('p5', ['cat-file', 'blob', 'main:about.html'])).toBe('<p>about</p>');
    await fx.write('p5', 'about.html', '<p>changed</p>');
    await fx.write('p5', 'extra.css', 'body{}');
    const head = fx.git('p5', ['rev-parse', 'main']);
    const compare = await fx.service.compare(project, head, 'working');
    expect(compare.files.map((f) => [f.path, f.status])).toEqual(expect.arrayContaining([['about.html', 'modified'], ['extra.css', 'added']]));
    expect(compare.files.find((f) => f.path === 'index.html')).toBeUndefined();
    await expect(stat(sentinel)).rejects.toThrow();
    // `update-index` never receives work-tree paths (attribute-driven); `diff-index`/`--refresh` are never used.
    for (const call of fx.service.calls) {
      const sub = call.argv.find((a) => (['update-index', 'diff-index'] as string[]).includes(a));
      if (sub === 'diff-index') throw new Error('diff-index must not run against the work tree');
      if (sub === 'update-index') {
        expect(call.argv).toContain('--index-info');
        expect(call.argv).not.toContain('--add');
        expect(call.argv).not.toContain('--refresh');
      }
    }
  });

  it('a planted `.git` gitfile redirecting to another project is refused: no read, no write', async () => {
    fx = await createFixture();
    // Victim B with a committed secret.
    await fx.write('B', 'index.html', 'B secret');
    const b = await fx.service.commitRun({ project: { id: 'B' }, runId: 'run_b', prompt: 'b', paths: ['index.html'] });
    expect(b.kind).toBe('committed');
    const bHead = fx.git('B', ['rev-parse', 'main']);
    // Attacker A plants a gitfile pointing at B's gitdir.
    const aDir = await fx.projectDir('A');
    await writeFile(path.join(aDir, '.git'), `gitdir: ${path.join(fx.projectsDir, 'B', '.git')}\n`);
    await fx.write('A', 'index.html', 'A payload');
    const spawnsBefore = fx.service.calls.length;
    const list = await fx.service.list({ id: 'A' });
    expect(list.available).toBe(false);
    if (!list.available) expect(list.reason).toBe('repo-invalid');
    expect(list.versions).toEqual([]);
    await expect(fx.service.blob({ id: 'A' }, bHead, 'index.html')).rejects.toMatchObject({ code: 'HISTORY_UNAVAILABLE' });
    const commit = await fx.service.commitRun({ project: { id: 'A' }, runId: 'run_a', prompt: 'a', paths: ['index.html'] });
    expect(commit).toEqual({ kind: 'skipped', reason: 'unavailable' });
    await expect(fx.service.restore({ id: 'A' }, bHead, {})).rejects.toMatchObject({ code: 'HISTORY_UNAVAILABLE' });
    // B is untouched and nothing was spawned against A's tree.
    expect(fx.git('B', ['rev-parse', 'main'])).toBe(bHead);
    expect(fx.git('B', ['cat-file', 'blob', 'main:index.html'])).toBe('B secret');
    expect(fx.service.calls.slice(spawnsBefore).filter((c) => c.cwd === aDir || c.cwd === path.join(fx!.projectsDir, 'A'))).toEqual([]);
  });

  it('a symlinked `.git` is refused: init never follows it and nothing lands at the target', async () => {
    fx = await createFixture();
    const target = path.join(fx.dataDir, 'symlink-target');
    await mkdir(target, { recursive: true });
    const cDir = await fx.projectDir('C');
    await symlink(target, path.join(cDir, '.git'));
    await fx.write('C', 'index.html', 'C');
    const commit = await fx.service.commitRun({ project: { id: 'C' }, runId: 'run_c', prompt: 'c', paths: ['index.html'] });
    expect(commit).toEqual({ kind: 'skipped', reason: 'unavailable' });
    expect(await readdir(target)).toEqual([]);
    const list = await fx.service.list({ id: 'C' });
    expect(list.available).toBe(false);
  });

  it('refuses a project directory outside PROJECTS_DIR', async () => {
    fx = await createFixture();
    const outside = path.join(fx.dataDir, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'index.html'), '<h1>x</h1>');
    const result = await fx.service.commitRun({
      project: { id: 'ext', metadata: { baseDir: outside } },
      runId: 'run_1',
      prompt: 'x',
      paths: ['index.html'],
    });
    expect(result).toEqual({ kind: 'skipped', reason: 'not-enabled' });
    await expect(stat(path.join(outside, '.git'))).rejects.toThrow();
  });

  it('F14g: writeHistoryDotfiles replaces the legacy multi-pattern .gitattributes on sight, keeps any other text, and the V1 text is one pattern per line that git accepts', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const root = await mkdtemp(path.join(os.tmpdir(), 'od-dotfiles-'));
    try {
      await writeFile(path.join(root, '.gitattributes'), PROJECT_HISTORY_GITATTRIBUTES_LEGACY);
      await writeHistoryDotfiles(root);
      expect(await readFile(path.join(root, '.gitattributes'), 'utf8')).toBe(PROJECT_HISTORY_GITATTRIBUTES_V1);
      // A user's own text is not the daemon's to rewrite (only `force` does).
      await writeFile(path.join(root, '.gitattributes'), '* text=auto\n');
      await writeHistoryDotfiles(root);
      expect(await readFile(path.join(root, '.gitattributes'), 'utf8')).toBe('* text=auto\n');
      await writeHistoryDotfiles(root, { force: true });
      expect(await readFile(path.join(root, '.gitattributes'), 'utf8')).toBe(PROJECT_HISTORY_GITATTRIBUTES_V1);
      // One pattern per line; no line carries two globs before the attributes.
      for (const line of PROJECT_HISTORY_GITATTRIBUTES_V1.split('\n').filter((l) => l && !l.startsWith('#'))) {
        expect(line.trim().split(/\s+/u).filter((tok) => tok.startsWith('*')), line).toHaveLength(1);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
