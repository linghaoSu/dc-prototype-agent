// Batch 1 item 6 (A5, B19) — the manual-edit debounce batches per editor, not
// per project, and a restore records the requester's pending edit first.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createFixture, fakeActor, gitAvailable, type Fixture } from './helpers.js';

describe.skipIf(!gitAvailable())('per-actor edit batches', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.service.flushEdits(); await fx?.cleanup(); fx = null; });

  it('two users editing in the same window get two versions, each with its own author and files', async () => {
    fx = await createFixture({ multiUser: true, coalesceMs: 60_000 });
    const project = { id: 'm1' };
    const u = fakeActor({ hubUserId: 'user-u', name: 'Ursula', email: 'u@example.test' });
    const v = fakeActor({ hubUserId: 'user-v', name: 'Victor', email: 'v@example.test' });
    await fx.write('m1', 'index.html', '<h1>v0</h1>');
    await fx.write('m1', 'about.html', '<p>v0</p>');
    const base = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'seed', paths: ['index.html', 'about.html'], actor: u });
    expect(base.kind).toBe('committed');

    await fx.write('m1', 'index.html', '<h1>by u</h1>');
    fx.service.commitEdit({ project, path: 'index.html', actor: u, label: 'U edit' });
    await fx.write('m1', 'about.html', '<p>by v</p>');
    fx.service.commitEdit({ project, path: 'about.html', actor: v, label: 'V edit' });
    await fx.service.flushEdits('m1');

    const log = fx.git('m1', ['log', '--format=%an|%s', '-2']).split('\n').sort();
    expect(log).toEqual(['Ursula|edit(index): U edit', 'Victor|edit(about): V edit']);
    for (const line of fx.git('m1', ['log', '--format=%H', '-2']).split('\n')) {
      const files = fx.git('m1', ['diff-tree', '--no-commit-id', '--name-only', '-r', line]);
      const author = fx.git('m1', ['log', '-1', '--format=%an', line]);
      expect(files).toBe(author === 'Ursula' ? 'index.html' : 'about.html');
    }
  });

  it('a restore inside the debounce window records the pending manual edit first (expected head = pre-edit head)', async () => {
    fx = await createFixture({ coalesceMs: 60_000 });
    const project = { id: 'r1' };
    await fx.write('r1', 'index.html', '<h1>v1</h1>');
    const v1 = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'first', paths: ['index.html'] });
    await fx.write('r1', 'index.html', '<h1>v2</h1>');
    const v2 = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'second', paths: ['index.html'] });
    if (v1.kind !== 'committed' || v2.kind !== 'committed') throw new Error('seed failed');

    await fx.write('r1', 'index.html', '<h1>unsaved</h1>');
    fx.service.commitEdit({ project, path: 'index.html', label: 'Before restore' });
    const result = await fx.service.restore(project, v1.versionId, { path: 'index.html', expectedCurrentVersionId: v2.versionId });

    expect(result.previousVersionId).not.toBe(v2.versionId);
    expect(fx.git('r1', ['show', `${result.previousVersionId}:index.html`])).toBe('<h1>unsaved</h1>');
    expect(fx.git('r1', ['log', '-1', '--format=%s', result.previousVersionId])).toBe('edit(index): Before restore');
    expect(fx.git('r1', ['rev-parse', `${result.previousVersionId}^`])).toBe(v2.versionId);
    expect(await readFile(path.join(fx.projectsDir, 'r1', 'index.html'), 'utf8')).toBe('<h1>v1</h1>');
    // Nothing is left pending to overwrite the restore later.
    await fx.service.flushEdits();
    expect(fx.git('r1', ['rev-parse', 'main'])).toBe(result.version.versionId);
  });

  it('a stale expected head is still a conflict even when a pending edit was flushed', async () => {
    fx = await createFixture({ coalesceMs: 60_000 });
    const project = { id: 'r2' };
    await fx.write('r2', 'index.html', '<h1>v1</h1>');
    const v1 = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'first', paths: ['index.html'] });
    await fx.write('r2', 'index.html', '<h1>v2</h1>');
    const v2 = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'second', paths: ['index.html'] });
    if (v1.kind !== 'committed' || v2.kind !== 'committed') throw new Error('seed failed');
    await fx.write('r2', 'index.html', '<h1>unsaved</h1>');
    fx.service.commitEdit({ project, path: 'index.html', label: 'pending' });
    await expect(fx.service.restore(project, v1.versionId, { path: 'index.html', expectedCurrentVersionId: v1.versionId }))
      .rejects.toMatchObject({ code: 'HISTORY_CONFLICT', status: 409 });
    // The edit itself is in history all the same.
    expect(fx.git('r2', ['log', '-1', '--format=%s', 'main'])).toBe('edit(index): pending');
  });
});
