// #70 — a managed project versions `vendor/`; an imported folder keeps
// ignoring it. A repo created before #70 (`.gitignore` exactly V1) migrates
// with its next version, which also records the `vendor/` files the V1 rule
// had hidden; the migration happens once. The file list follows the same
// rule and names the directories it hides.

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { listFiles } from '../../src/projects.js';
import { PROJECT_HISTORY_GITIGNORE_V1, PROJECT_HISTORY_GITIGNORE_V2 } from '../../src/services/project-history/repo.js';
import { createFixture, gitAvailable, type Fixture } from './helpers.js';

const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

/** Puts the repo back to a pre-#70 state: `main` and the work tree carry `.gitignore` V1. */
async function rewindToV1(dir: string): Promise<void> {
  const g = (args: string[], input?: string) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env, ...(input !== undefined ? { input } : {}) }).trim();
  const parent = g(['rev-parse', 'main']);
  const blob = g(['hash-object', '-w', '--stdin'], PROJECT_HISTORY_GITIGNORE_V1);
  const entries = g(['ls-tree', parent]).split('\n').filter((line) => !line.endsWith('\t.gitignore'));
  entries.push(`100644 blob ${blob}\t.gitignore`);
  const tree = g(['mktree'], `${entries.join('\n')}\n`);
  const commit = g(['commit-tree', tree, '-p', parent, '-m', 'chore: history before #70']);
  g(['update-ref', 'refs/heads/main', commit]);
  await writeFile(path.join(dir, '.gitignore'), PROJECT_HISTORY_GITIGNORE_V1);
  await writeFile(path.join(dir, '.git', 'info', 'exclude'), PROJECT_HISTORY_GITIGNORE_V1);
}

describe.skipIf(!gitAvailable())('#70 vendor/ in project history', () => {
  let fx: Fixture | null = null;
  const dirs: string[] = [];
  afterEach(async () => {
    await fx?.cleanup();
    fx = null;
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it('a managed project records vendor/ and still leaves build output out', async () => {
    fx = await createFixture();
    const project = { id: 'm1' };
    await fx.write('m1', 'index.html', '<h1>hi</h1>');
    await fx.write('m1', 'vendor/dce/x.css', 'h1{}');
    await fx.write('m1', 'dist/bundle.js', 'x');
    const r = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html', 'vendor/dce/x.css', 'dist/bundle.js'] });
    expect(r.kind).toBe('committed');
    const tree = fx.git('m1', ['ls-tree', '-r', '--name-only', 'main']).split('\n');
    expect(tree).toContain('vendor/dce/x.css');
    expect(tree.some((p) => p.startsWith('dist/'))).toBe(false);
  });

  it('a pre-#70 managed repo migrates .gitignore with its next version, records the hidden vendor/ files, and does it once', async () => {
    fx = await createFixture();
    const project = { id: 'm2' };
    await fx.write('m2', 'index.html', '<h1>hi</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const dir = path.join(fx.projectsDir, 'm2');
    await rewindToV1(dir);
    // Written while V1 was in force: never recorded.
    await fx.write('m2', 'vendor/dce/interactions.js', 'void 0;');
    await fx.write('m2', 'vendor/js-yaml.min.js', 'void 0;');
    await fx.write('m2', 'node_modules/pkg/index.js', 'x');
    await fx.write('m2', 'index.html', '<h1>run 2</h1>');
    const r2 = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'y', paths: ['index.html'] });
    expect(r2.kind).toBe('committed');
    const changed = fx.git('m2', ['diff-tree', '--no-commit-id', '-r', '--name-only', 'main']).split('\n').sort();
    expect(changed).toEqual(['.gitignore', 'index.html', 'vendor/dce/interactions.js', 'vendor/js-yaml.min.js']);
    expect(fx.git('m2', ['show', 'main:.gitignore'])).toBe(PROJECT_HISTORY_GITIGNORE_V2.trim());
    expect(await readFile(path.join(dir, '.gitignore'), 'utf8')).toBe(PROJECT_HISTORY_GITIGNORE_V2);
    // Once: the next version records only what it touched.
    await fx.write('m2', 'index.html', '<h1>run 3</h1>');
    await fx.service.commitRun({ project, runId: 'run_3', prompt: 'z', paths: ['index.html'] });
    expect(fx.git('m2', ['diff-tree', '--no-commit-id', '-r', '--name-only', 'main'])).toBe('index.html');
  });

  it('an imported folder with history on keeps ignoring vendor/ (V1)', async () => {
    fx = await createFixture();
    const baseDir = await mkdtemp(path.join(os.tmpdir(), 'od-hist-imported-vendor-'));
    dirs.push(baseDir);
    await writeFile(path.join(baseDir, 'index.html'), '<h1>theirs</h1>');
    await mkdir(path.join(baseDir, 'vendor', 'lib'), { recursive: true });
    await writeFile(path.join(baseDir, 'vendor', 'lib', 'a.js'), 'x');
    const project = { id: 'imp', metadata: { baseDir, history: { mode: 'managed' } } };
    const r = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html', 'vendor/lib/a.js'] });
    expect(r.kind).toBe('committed');
    const tree = execFileSync('git', ['ls-tree', '-r', '--name-only', 'main'], { cwd: baseDir, encoding: 'utf8', env }).split('\n');
    expect(tree).toContain('index.html');
    expect(tree.some((p) => p.startsWith('vendor/'))).toBe(false);
    expect(await readFile(path.join(baseDir, '.gitignore'), 'utf8')).toBe(PROJECT_HISTORY_GITIGNORE_V1);
    expect(await readFile(path.join(baseDir, '.git', 'info', 'exclude'), 'utf8')).toBe(PROJECT_HISTORY_GITIGNORE_V1);
  });

  it('the file list shows vendor/ in a managed project, hides it in an imported one, and names what it hides', async () => {
    fx = await createFixture();
    await fx.write('m3', 'index.html', '<h1>hi</h1>');
    await fx.write('m3', 'vendor/dce/x.css', 'h1{}');
    await fx.write('m3', 'dist/bundle.js', 'x');
    const hidden: string[] = [];
    const managed = await listFiles(fx.projectsDir, 'm3', { ignoredDirectories: hidden });
    expect(managed.map((f: { name: string }) => f.name)).toEqual(expect.arrayContaining(['index.html', 'vendor/dce/x.css']));
    expect(managed.some((f: { name: string }) => f.name.startsWith('dist/'))).toBe(false);
    expect(hidden).toEqual(['dist']);

    // Daemon-reserved trees are hidden too, but never named (the file API does not expose them).
    await fx.write('m4', 'index.html', '<h1>hi</h1>');
    await fx.write('m4', 'od-flow/flow.json', '{}');
    await fx.write('m4', 'od-spec/draft.json', '{}');
    await fx.write('m4', 'build/out.js', 'x');
    const reservedHidden: string[] = [];
    await listFiles(fx.projectsDir, 'm4', { ignoredDirectories: reservedHidden });
    expect(reservedHidden).toEqual(['build']);

    const baseDir = await mkdtemp(path.join(os.tmpdir(), 'od-list-imported-vendor-'));
    dirs.push(baseDir);
    await writeFile(path.join(baseDir, 'index.html'), '<h1>theirs</h1>');
    await mkdir(path.join(baseDir, 'vendor', 'lib'), { recursive: true });
    await writeFile(path.join(baseDir, 'vendor', 'lib', 'a.js'), 'x');
    const importedHidden: string[] = [];
    const imported = await listFiles(fx.projectsDir, 'imp', { metadata: { baseDir }, ignoredDirectories: importedHidden });
    expect(imported.some((f: { name: string }) => f.name.startsWith('vendor/'))).toBe(false);
    expect(importedHidden).toEqual(['vendor']);
  });
});
