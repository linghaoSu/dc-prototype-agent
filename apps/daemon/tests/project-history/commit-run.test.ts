// D4 — the commit primitive records exactly the filtered path set, never
// sweeps unrelated dirty files, reports no-changes honestly, and carries the
// actor as author with the product as committer.

import { execFileSync } from 'node:child_process';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { PRODUCT_GIT_IDENTITY } from '../../src/services/project-history/index.js';
import { createFixture, fakeActor, gitAvailable, type Fixture } from './helpers.js';

describe.skipIf(!gitAvailable())('project history commit run (D4)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('commits exactly the allowed set, records A/M/D, and lists the rest as skipped', async () => {
    fx = await createFixture({ env: { ...process.env, OD_HISTORY_MAX_FILE_BYTES: '64' } });
    const project = { id: 'p1' };
    await fx.write('p1', 'index.html', '<h1>v1</h1>');
    await fx.write('p1', 'old.svg', '<svg/>');
    const first = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'first', paths: ['index.html', 'old.svg'] });
    expect(first.kind).toBe('committed');

    const dir = path.join(fx.projectsDir, 'p1');
    await fx.write('p1', 'index.html', '<h1>v2</h1>');
    await fx.write('p1', 'pages/pricing.html', '<h1>pricing</h1>');
    await fx.write('p1', 'big.bin', Buffer.alloc(200, 1));
    await symlink('/etc/hosts', path.join(dir, 'link.txt'));
    await mkdir(path.join(dir, 'lib', '.git'), { recursive: true });
    await fx.write('p1', 'lib/lib.js', 'x');
    await fx.write('p1', '.env', 'SECRET=1');
    await fx.write('p1', 'unrelated-dirty.html', '<p>not part of the run</p>');
    execFileSync('rm', [path.join(dir, 'old.svg')]);

    const actor = fakeActor({ hubUserId: 'user_1', name: 'Linghao', email: 'linghao@example.test' });
    const result = await fx.service.commitRun({
      project,
      runId: 'run_2',
      prompt: 'Second run.',
      paths: ['index.html', 'pages/pricing.html', 'old.svg', 'big.bin', 'link.txt', 'lib/lib.js', '.env'],
      endedAt: 1_700_000_000_000,
      actor,
    });
    expect(result.kind).toBe('committed');
    if (result.kind !== 'committed') return;
    expect(new Set(result.skipped.map((s) => `${s.path}:${s.reason}`))).toEqual(new Set([
      'big.bin:too-large', 'link.txt:symlink', 'lib/lib.js:nested-repo', '.env:ignored',
    ]));

    const tree = fx.git('p1', ['ls-tree', '-r', '--name-only', 'main']).split('\n');
    expect(tree).toContain('index.html');
    expect(tree).toContain('pages/pricing.html');
    expect(tree).not.toContain('old.svg');
    expect(tree).not.toContain('big.bin');
    expect(tree).not.toContain('link.txt');
    expect(tree).not.toContain('lib/lib.js');
    expect(tree).not.toContain('.env');
    expect(tree).not.toContain('unrelated-dirty.html');

    const status = fx.git('p1', ['diff-tree', '-r', '--name-status', '--no-commit-id', 'main']).split('\n').sort();
    expect(status).toEqual(['A\tpages/pricing.html', 'D\told.svg', 'M\tindex.html']);

    const message = fx.git('p1', ['log', '-1', '--format=%B', 'main']);
    expect(message).toContain('OD-Run-Id: run_2');
    expect(message).toContain('OD-Skipped: big.bin (too-large)');
    expect(message).toContain('OD-Skipped: link.txt (symlink)');
    expect(message.split('\n')[0]).toBe('feat(pages): Second run');

    // Single-user: author is the product identity even when an actor is passed.
    const [an, ae, ad, cn, ce] = fx.git('p1', ['log', '-1', '--format=%an%n%ae%n%at%n%cn%n%ce', 'main']).split('\n');
    expect(an).toBe(PRODUCT_GIT_IDENTITY.name);
    expect(ae).toBe(PRODUCT_GIT_IDENTITY.email);
    expect(ad).toBe('1700000000');
    expect(cn).toBe(PRODUCT_GIT_IDENTITY.name);
    expect(ce).toBe(PRODUCT_GIT_IDENTITY.email);

    // The private index never lingers.
    const gitEntries = await readdir(path.join(dir, '.git'));
    expect(gitEntries.some((e) => e.startsWith('od-index-'))).toBe(false);
  });

  it('multi-user: author is the hub user, committer stays the product', async () => {
    fx = await createFixture({ multiUser: true });
    const project = { id: 'p2' };
    await fx.write('p2', 'index.html', '<h1>v1</h1>');
    const actor = fakeActor({ hubUserId: 'user_9', name: 'Ada', email: 'ada@example.test' });
    const r = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'], actor });
    expect(r.kind).toBe('committed');
    const [an, ae, cn, ce] = fx.git('p2', ['log', '-1', '--format=%an%n%ae%n%cn%n%ce', 'main']).split('\n');
    expect(an).toBe('Ada');
    expect(ae).toBe('ada@example.test');
    expect(cn).toBe(PRODUCT_GIT_IDENTITY.name);
    expect(ce).toBe(PRODUCT_GIT_IDENTITY.email);
    expect(fx.git('p2', ['log', '-1', '--format=%B', 'main'])).toContain('OD-Actor: user_9');
    // The wire DTO (actorFromCommit → summaryFor) says who, from the trailer + %aN/%aE.
    const userVersion = (await fx.service.list(project)).versions.find((v) => v.run?.runId === 'run_1')!;
    expect(userVersion.actor).toEqual({ kind: 'user', displayName: 'Ada', email: 'ada@example.test', hubUserId: 'user_9' });
    // Null actor in multi-user → product identity, OD-Actor: local
    await fx.write('p2', 'a.html', '<p>a</p>');
    await fx.service.commitRun({ project, runId: 'run_2', prompt: 'y', paths: ['a.html'], actor: null });
    expect(fx.git('p2', ['log', '-1', '--format=%an', 'main'])).toBe(PRODUCT_GIT_IDENTITY.name);
    expect(fx.git('p2', ['log', '-1', '--format=%B', 'main'])).toContain('OD-Actor: local');
    const localVersion = (await fx.service.list(project)).versions.find((v) => v.run?.runId === 'run_2')!;
    expect(localVersion.actor).toEqual({ kind: 'local', displayName: PRODUCT_GIT_IDENTITY.name });
    // The runtime key never reaches the repository.
    const all = fx.git('p2', ['log', '--format=%B', 'main']);
    expect(all).not.toContain('odr_secret');
  });

  it('returns no-changes for empty sets and identical bytes and leaves HEAD alone', async () => {
    fx = await createFixture();
    const project = { id: 'p3' };
    await fx.write('p3', 'index.html', '<h1>v1</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const head = fx.git('p3', ['rev-parse', 'main']);
    expect(await fx.service.commitRun({ project, runId: 'run_2', prompt: 'x', paths: [] })).toEqual({ kind: 'skipped', reason: 'empty' });
    expect(await fx.service.commitRun({ project, runId: 'run_3', prompt: 'x', paths: ['index.html'] })).toEqual({ kind: 'no-changes' });
    expect(fx.git('p3', ['rev-parse', 'main'])).toBe(head);
  });

  it('a planted .git/index.lock does not block the private-index commit', async () => {
    fx = await createFixture();
    const project = { id: 'p4' };
    await fx.write('p4', 'index.html', '<h1>v1</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    await writeFile(path.join(fx.projectsDir, 'p4', '.git', 'index.lock'), '');
    await fx.write('p4', 'index.html', '<h1>v2</h1>');
    const r = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'y', paths: ['index.html'] });
    expect(r.kind).toBe('committed');
  });
});
