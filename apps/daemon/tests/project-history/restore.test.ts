// D7 — page restore and whole-project restore are forward versions: bytes go
// through the project write path, `revert`/`restore` commits carry the
// restore trailers, prior versions never change, and every guard fires.

import { readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createFixture, gitAvailable, type Fixture } from './helpers.js';

describe.skipIf(!gitAvailable())('project history restore (D7)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  async function seed(fx: Fixture, id: string) {
    const project = { id };
    await fx.write(id, 'index.html', '<h1>v1</h1>');
    await fx.write(id, 'index.artifact.json', '{"v":1}');
    await fx.write(id, 'style.css', 'body{}');
    const v1 = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'first', paths: ['index.html', 'index.artifact.json', 'style.css'] });
    await fx.write(id, 'index.html', '<h1>v2</h1>');
    await fx.write(id, 'index.artifact.json', '{"v":2}');
    await fx.write(id, 'about.html', '<p>about</p>');
    await fx.write(id, 'about.artifact.json', '{"v":2}');
    const v2 = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'second', paths: ['index.html', 'index.artifact.json', 'about.html', 'about.artifact.json'] });
    if (v1.kind !== 'committed' || v2.kind !== 'committed') throw new Error('seed failed');
    return { project, v1: v1.versionId, v2: v2.versionId };
  }

  it('page restore writes the bytes and records a revert version with restore trailers', async () => {
    fx = await createFixture();
    const { project, v1, v2 } = await seed(fx, 'p1');
    const result = await fx.service.restore(project, v1, { path: 'index.html' });
    expect(result.previousVersionId).toBe(v2);
    expect(result.restoredFiles).toEqual(['index.html', 'index.artifact.json']);
    expect(result.version.kind).toBe('revert');
    expect(result.version.restoredFrom).toEqual({ versionId: v1, path: 'index.html' });
    expect(await readFile(path.join(fx.projectsDir, 'p1', 'index.html'), 'utf8')).toBe('<h1>v1</h1>');
    expect(await readFile(path.join(fx.projectsDir, 'p1', 'index.artifact.json'), 'utf8')).toBe('{"v":1}');
    // about.html untouched by a page restore
    expect(await readFile(path.join(fx.projectsDir, 'p1', 'about.html'), 'utf8')).toBe('<p>about</p>');
    const message = fx.git('p1', ['log', '-1', '--format=%B', 'main']);
    expect(message).toContain('OD-Kind: revert');
    expect(message).toContain(`OD-Restore-Of: ${v1}`);
    expect(message).toContain('OD-Restore-Path: index.html');
    expect(fx.git('p1', ['rev-parse', `${result.version.versionId}^`])).toBe(v2);
    expect(fx.versions.at(-1)).toEqual({ projectId: 'p1', versionId: result.version.versionId, kind: 'revert' });
    // Restoring the same page again → nothing to restore.
    await expect(fx.service.restore(project, v1, { path: 'index.html' })).rejects.toMatchObject({ code: 'HISTORY_NOTHING_TO_RESTORE', status: 409 });
    // Path absent at that version → 404
    await expect(fx.service.restore(project, v1, { path: 'about.html' })).rejects.toMatchObject({ code: 'HISTORY_FILE_NOT_IN_VERSION', status: 404 });
  });

  it('a symlink entry in history is refused', async () => {
    fx = await createFixture();
    const project = { id: 'p2' };
    await fx.write('p2', 'index.html', '<h1>v1</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    // Plant a symlink object directly (the daemon never commits symlinks, but a
    // foreign commit inside the subject could).
    const dir = path.join(fx.projectsDir, 'p2');
    await symlink('/etc/hosts', path.join(dir, 'link.html'));
    fx.git('p2', ['add', 'link.html']);
    fx.git('p2', ['-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-q', '-m', 'agent adds symlink']);
    const head = fx.git('p2', ['rev-parse', 'main']);
    await expect(fx.service.restore(project, head, { path: 'link.html' })).rejects.toMatchObject({ code: 'HISTORY_ENTRY_NOT_A_FILE', status: 409 });
  });

  it('whole-project restore satisfies the tree-equality post-condition and leaves ignored files alone', async () => {
    fx = await createFixture();
    const { project, v1, v2 } = await seed(fx, 'p3');
    await fx.write('p3', '.tmp/scratch.txt', 'keep me');
    const shasBefore = fx.git('p3', ['rev-list', 'main']).split('\n');
    const result = await fx.service.restore(project, v1, {});
    expect(result.previousVersionId).toBe(v2);
    expect(result.version.kind).toBe('restore');
    expect(result.incomplete).toBeUndefined();
    expect(result.version.restoredFrom).toEqual({ versionId: v1 });
    const shasAfter = fx.git('p3', ['rev-list', 'main']).split('\n');
    expect(shasAfter.length).toBe(shasBefore.length + 1);
    expect(shasAfter.slice(1)).toEqual(shasBefore);
    // Tree equality ignoring dotfiles
    const diff = fx.git('p3', ['diff-tree', '-r', '--name-only', v1, 'main', '--', '.', ':(exclude).gitattributes', ':(exclude).gitignore']);
    expect(diff).toBe('');
    expect(await readFile(path.join(fx.projectsDir, 'p3', 'index.html'), 'utf8')).toBe('<h1>v1</h1>');
    await expect(readFile(path.join(fx.projectsDir, 'p3', 'about.html'))).rejects.toThrow();
    expect(await readFile(path.join(fx.projectsDir, 'p3', '.tmp', 'scratch.txt'), 'utf8')).toBe('keep me');
    // Undo = restore previousVersionId
    const undo = await fx.service.restore(project, result.previousVersionId, {});
    expect(await readFile(path.join(fx.projectsDir, 'p3', 'index.html'), 'utf8')).toBe('<h1>v2</h1>');
    expect(await readFile(path.join(fx.projectsDir, 'p3', 'about.html'), 'utf8')).toBe('<p>about</p>');
    expect(undo.previousVersionId).toBe(result.version.versionId);
  });

  it('stale expectedCurrentVersionId → HISTORY_CONFLICT; active run → HISTORY_PROJECT_BUSY', async () => {
    let active = false;
    fx = await createFixture({ hasActiveRun: () => active });
    const { project, v1, v2 } = await seed(fx, 'p4');
    await expect(fx.service.restore(project, v1, { expectedCurrentVersionId: v1 })).rejects.toMatchObject({ code: 'HISTORY_CONFLICT', status: 409 });
    active = true;
    await expect(fx.service.restore(project, v1, { expectedCurrentVersionId: v2 })).rejects.toMatchObject({ code: 'HISTORY_PROJECT_BUSY', status: 409 });
    active = false;
    const ok = await fx.service.restore(project, v1, { expectedCurrentVersionId: v2 });
    expect(ok.version.kind).toBe('restore');
    // A read-only imported repo refuses restore.
    const outside = path.join(fx.dataDir, 'their-repo');
    await fx.write('p4', 'x', 'x');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.join(outside, '.git'), { recursive: true });
    await writeFile(path.join(outside, 'index.html'), '<h1>theirs</h1>');
    await expect(fx.service.restore({ id: 'ext', metadata: { baseDir: outside } }, v1, {})).rejects.toMatchObject({ code: 'HISTORY_REPO_READ_ONLY', status: 403 });
  });
});
