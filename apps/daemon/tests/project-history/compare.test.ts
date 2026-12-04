// §4 compare semantics with a `working` side: `from=<v>&to=working` reads
// "what changed since v"; `from=working&to=<v>` reads "what changes when
// moving to v" — statuses AND rename sides flip so `path` is always the
// `to`-side name.

import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createFixture, gitAvailable, type Fixture } from './helpers.js';

describe.skipIf(!gitAvailable())('project history compare with a working side', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('from=working flips statuses and rename sides so `path` names the `to`-side file', async () => {
    fx = await createFixture();
    const project = { id: 'p1' };
    await fx.write('p1', 'a.html', '<h1>same bytes</h1>');
    await fx.write('p1', 'gone.css', 'body{}');
    const v1 = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['a.html', 'gone.css'] });
    expect(v1.kind).toBe('committed');
    const sha = v1.kind === 'committed' ? v1.versionId : '';
    const dir = path.join(fx.projectsDir, 'p1');
    await rename(path.join(dir, 'a.html'), path.join(dir, 'b.html'));
    await rm(path.join(dir, 'gone.css'));
    await fx.write('p1', 'new.html', '<p>new</p>');

    const forward = await fx.service.compare(project, sha, 'working');
    expect(forward.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'renamed', from: 'a.html', path: 'b.html' }),
      expect.objectContaining({ status: 'deleted', path: 'gone.css' }),
      expect.objectContaining({ status: 'added', path: 'new.html' }),
    ]));
    expect(forward.files).toHaveLength(3);

    const reverse = await fx.service.compare(project, 'working', sha);
    expect(reverse.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'renamed', from: 'b.html', path: 'a.html' }),
      expect.objectContaining({ status: 'added', path: 'gone.css' }),
      expect.objectContaining({ status: 'deleted', path: 'new.html' }),
    ]));
    expect(reverse.files).toHaveLength(3);
    // Every `to`-side path of the reverse compare exists at `to`.
    for (const f of reverse.files) {
      if (f.status === 'deleted') continue;
      await expect(fx.service.blob(project, sha, f.path)).resolves.toBeTruthy();
    }
  });

  it('B17: a changed stylesheet/script names the pages that load it (directly or through an @import), so each can be compared rendered', async () => {
    fx = await createFixture();
    const project = { id: 'p3' };
    await fx.write('p3', 'index.html', '<link rel="stylesheet" href="styles/app.css"><h1>home</h1>');
    await fx.write('p3', 'pages/about.html', '<link rel="stylesheet" href="../styles/base.css"><script src="../app.js"></script><h1>about</h1>');
    await fx.write('p3', 'standalone.html', '<h1>no shared css</h1>');
    await fx.write('p3', 'styles/app.css', '@import "tokens.css"; body{color:red}');
    await fx.write('p3', 'styles/base.css', 'body{margin:0}');
    await fx.write('p3', 'styles/tokens.css', ':root{--c:red}');
    await fx.write('p3', 'app.js', 'console.log(1)');
    const v1 = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html', 'pages/about.html', 'standalone.html', 'styles/app.css', 'styles/base.css', 'styles/tokens.css', 'app.js'] });
    const a = v1.kind === 'committed' ? v1.versionId : '';
    await fx.write('p3', 'styles/tokens.css', ':root{--c:blue}');
    await fx.write('p3', 'app.js', 'console.log(2)');
    const v2 = await fx.service.commitRun({ project, runId: 'run_2', prompt: 'y', paths: ['styles/tokens.css', 'app.js'] });
    const b = v2.kind === 'committed' ? v2.versionId : '';
    const r = await fx.service.compare(project, a, b);
    const byPath = Object.fromEntries(r.files.map((f) => [f.path, f]));
    expect(byPath['styles/tokens.css']!.affectsPages).toEqual(['index.html']);
    expect(byPath['app.js']!.affectsPages).toEqual(['pages/about.html']);
    // Against the current files the version side decides.
    await fx.write('p3', 'styles/base.css', 'body{margin:4px}');
    const w = await fx.service.compare(project, b, 'working');
    expect(w.files).toEqual([expect.objectContaining({ path: 'styles/base.css', status: 'modified', affectsPages: ['pages/about.html'] })]);
  });

  it('an unchanged file is not reported and daemon dotfiles never appear', async () => {
    fx = await createFixture();
    const project = { id: 'p2' };
    await fx.write('p2', 'index.html', '<h1>hi</h1>');
    const v1 = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const sha = v1.kind === 'committed' ? v1.versionId : '';
    await fx.write('p2', '.gitignore', '# edited by an agent\n');
    await fx.write('p2', 'node_modules/x/index.js', '1');
    const r = await fx.service.compare(project, sha, 'working');
    expect(r.files).toEqual([]);
  });
});
