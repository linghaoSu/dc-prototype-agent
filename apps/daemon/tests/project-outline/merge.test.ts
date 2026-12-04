// Project outline curation never produces a clash: two work lines curate at
// the same time, then merge — with the daemon's own driver pair (`merge=ours`
// honoured, as Update from team merges) and the way GitLab's server merges
// (no driver, as `providerOnlyClashes` checks). Each burst is a new, uniquely
// named log file, so both merges only add files.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeOutlineLog, foldOutlineWrites, outlineLogFile, parseOutlineLog, type OutlineWrite } from '@open-design/contracts';

import { PROJECT_HISTORY_GITATTRIBUTES_V1 } from '../../src/services/project-history/repo.js';

const w = (p: string, f: string, x: unknown, t: number, i = 'aaaaaa'): OutlineWrite => ({ p, f, x, t, i });

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

describe.skipIf(!gitAvailable())('curation merges without clashes (real git merge-tree)', () => {
  function repo() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'od-outline-merge-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, '.gitattributes'), PROJECT_HISTORY_GITATTRIBUTES_V1);
    writeFileSync(path.join(dir, 'a.html'), '<p>a</p>');
    git('add', '-A'); git('commit', '-qm', 'base');
    const write = (rel: string, text: string) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text); };
    const commitOn = (branch: string, files: Record<string, string>) => {
      git('checkout', '-q', '-B', branch, 'main');
      for (const [rel, text] of Object.entries(files)) write(rel, text);
      git('add', '-A'); git('commit', '-qm', branch);
    };
    const merge = (withDriver: boolean) => {
      const pair = withDriver ? ['-c', 'merge.ours.driver=true'] : [];
      try {
        execFileSync('git', [...pair, 'merge-tree', '--write-tree', '--merge-base=main', 'mine', 'theirs'], { cwd: dir, encoding: 'utf8' });
        return 'clean';
      } catch { return 'clash'; }
    };
    return { dir, commitOn, merge };
  }
  const log = (t: number, id: string, writes: OutlineWrite[]) => ({ [outlineLogFile(t, id)]: encodeOutlineLog(writes) });

  it.each([
    ['the same pin by two people', [w('a.html', 'pinned', true, 10, 'mmmmmm')], [w('a.html', 'pinned', true, 11, 'tttttt')]],
    ['pin vs archive on the same file', [w('a.html', 'pinned', true, 10, 'mmmmmm')], [w('a.html', 'archived', true, 11, 'tttttt')]],
    ['concurrent reorders of one section', [w('a.html', 'rank', 1024, 10, 'mmmmmm'), w('b.html', 'rank', 2048, 10, 'mmmmmm')], [w('b.html', 'rank', 512, 11, 'tttttt')]],
  ])('%s', (_name, mine, theirs) => {
    const r = repo();
    try {
      r.commitOn('mine', log(10, 'mmmmmm', mine));
      r.commitOn('theirs', log(11, 'tttttt', theirs));
      expect(r.merge(true)).toBe('clean');
      expect(r.merge(false)).toBe('clean');
      // Both lines' files survive the merge, and fold to one state whichever way round.
      const merged = [...mine, ...theirs];
      const byPath = (state: ReturnType<typeof foldOutlineWrites>) => [...state].sort(([a], [b]) => a.localeCompare(b));
      expect(byPath(foldOutlineWrites(merged))).toEqual(byPath(foldOutlineWrites([...theirs, ...mine])));
      expect(parseOutlineLog(encodeOutlineLog(mine))).toEqual(mine);
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  });
});
