// D5 — parallel commits on one project serialize into a linear chain with no
// leftover private indexes and a clean fsck; a ref moved under our feet is
// retried once then reported as HISTORY_REF_MOVED.

import { execFileSync } from 'node:child_process';
import { readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createFixture, gitAvailable, type Fixture } from './helpers.js';

describe.skipIf(!gitAvailable())('project history concurrency (D5)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('8 parallel commitRun calls with disjoint paths form a linear chain', async () => {
    fx = await createFixture();
    const project = { id: 'p1' };
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 8; i += 1) writes.push(fx.write('p1', `page-${i}.html`, `<h1>${i}</h1>`));
    await Promise.all(writes);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => fx!.service.commitRun({ project, runId: `run_${i}`, prompt: `page ${i}`, paths: [`page-${i}.html`] })),
    );
    expect(results.every((r) => r.kind === 'committed')).toBe(true);
    const ids = new Set(results.map((r) => (r.kind === 'committed' ? r.versionId : '')));
    expect(ids.size).toBe(8);
    // bootstrap + 8; each commit has exactly one parent (linear).
    expect(fx.git('p1', ['rev-list', '--count', 'main'])).toBe('9');
    const parents = fx.git('p1', ['log', '--format=%P', 'main']).split('\n');
    expect(parents.slice(0, 8).every((p) => p.split(' ').length === 1)).toBe(true);
    const gitEntries = await readdir(path.join(fx.projectsDir, 'p1', '.git'));
    expect(gitEntries.some((e) => e.startsWith('od-index-'))).toBe(false);
    expect(gitEntries).not.toContain('index.lock');
    expect(() => execFileSync('git', ['fsck', '--no-progress'], { cwd: path.join(fx!.projectsDir, 'p1'), stdio: 'pipe' })).not.toThrow();
    const tree = fx.git('p1', ['ls-tree', '-r', '--name-only', 'main']).split('\n');
    for (let i = 0; i < 8; i += 1) expect(tree).toContain(`page-${i}.html`);
  });

  it('a foreign ref move between write-tree and update-ref is retried once, then HISTORY_REF_MOVED', async () => {
    fx = await createFixture();
    const project = { id: 'p2' };
    await fx.write('p2', 'index.html', '<h1>v1</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const dir = path.join(fx.projectsDir, 'p2');
    const foreignCommit = () => {
      execFileSync('git', ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.test', 'commit', '-q', '--allow-empty', '-m', 'agent poke'], { cwd: dir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: fx!.dataDir } });
    };
    await fx.write('p2', 'index.html', '<h1>v2</h1>');
    let moves = 0;
    const once = await fx.service.commitRun({
      project,
      runId: 'run_2',
      prompt: 'y',
      paths: ['index.html'],
      beforeUpdateRef: async () => { if (moves === 0) { moves += 1; foreignCommit(); } },
    });
    expect(once.kind).toBe('committed');
    expect(moves).toBe(1);
    const log = fx.git('p2', ['log', '--format=%s', 'main']).split('\n');
    expect(log[0]).toMatch(/^chore\(index\): y/u);
    expect(log[1]).toBe('agent poke');

    await fx.write('p2', 'index.html', '<h1>v3</h1>');
    await expect(fx.service.commitRun({
      project,
      runId: 'run_3',
      prompt: 'z',
      paths: ['index.html'],
      beforeUpdateRef: async () => { foreignCommit(); },
    })).rejects.toMatchObject({ code: 'HISTORY_REF_MOVED', status: 409 });
  });
});

describe.skipIf(!gitAvailable())('project history ref lock recovery', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('a planted stale refs/heads/main.lock is removed under our mutex and the commit lands', async () => {
    fx = await createFixture();
    const project = { id: 'lk' };
    await fx.write('lk', 'index.html', '<h1>a</h1>');
    await fx.service.commitRun({ project, runId: 'r1', prompt: 'a', paths: ['index.html'] });
    const dir = path.join(fx.projectsDir, 'lk');
    const lock = path.join(dir, '.git', 'refs', 'heads', 'main.lock');
    await writeFile(lock, '');
    const old = (Date.now() - 60_000) / 1000;
    await utimes(lock, old, old);
    await fx.write('lk', 'about.html', '<p>b</p>');
    const result = await fx.service.commitRun({ project, runId: 'r2', prompt: 'b', paths: ['about.html'] });
    expect(result.kind).toBe('committed');
    expect(fx.git('lk', ['rev-list', '--count', 'main'])).toBe('3');
    await expect(stat(lock)).rejects.toThrow();
    // A stale packed-refs.lock is handled the same way.
    const packed = path.join(dir, '.git', 'packed-refs.lock');
    await writeFile(packed, '');
    await utimes(packed, old, old);
    await fx.write('lk', 'c.html', '<p>c</p>');
    const again = await fx.service.commitRun({ project, runId: 'r3', prompt: 'c', paths: ['c.html'] });
    expect(again.kind).toBe('committed');
  });

  it('restore preflights the ref lock before touching the work tree', async () => {
    fx = await createFixture();
    const project = { id: 'lk2' };
    await fx.write('lk2', 'index.html', '<h1>v1</h1>');
    const v1 = await fx.service.commitRun({ project, runId: 'r1', prompt: 'a', paths: ['index.html'] });
    await fx.write('lk2', 'index.html', '<h1>v2</h1>');
    await fx.service.commitRun({ project, runId: 'r2', prompt: 'b', paths: ['index.html'] });
    const dir = path.join(fx.projectsDir, 'lk2');
    const lock = path.join(dir, '.git', 'refs', 'heads', 'main.lock');
    // A FRESH lock cannot be told apart from a live writer: restore must refuse
    // before rewriting the work tree rather than fail after.
    await writeFile(lock, '');
    await expect(fx.service.restore(project, v1.kind === 'committed' ? v1.versionId : '', {})).rejects.toMatchObject({ code: 'HISTORY_REPO_LOCKED', status: 409 });
    expect(await readFile(path.join(dir, 'index.html'), 'utf8')).toBe('<h1>v2</h1>');
    expect(fx.git('lk2', ['rev-list', '--count', 'main'])).toBe('3');
  });
});
