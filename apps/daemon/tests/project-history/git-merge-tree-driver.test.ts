// F14g §3.2 (judge F1) — `merge=ours` names a merge DRIVER git only knows when
// `merge.ours.driver` is configured; the daemon's neutralized env makes every
// config unreadable, so the attribute was silently disabled. The seam now adds
// `-c merge.ours.driver=true -c merge.ours.name=…` for `merge-tree` ONLY: every
// other verb's argv stays byte-identical (existing snapshot tests), and no
// external program runs (`true` is the builtin idiom — D6 holds).

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { GIT_SUBCOMMANDS, MERGE_TREE_NEUTRALIZED, createGitTool, mergeTreeNeutralizationArgs, prepareGitHome, type GitTool } from '../../src/services/project-history/git.js';
import { gitAvailable } from './helpers.js';

describe.skipIf(!gitAvailable())('merge-tree driver neutralization pair (F14g §3.2)', () => {
  let dataDir: string | null = null;
  afterEach(async () => { if (dataDir) await rm(dataDir, { recursive: true, force: true }); dataDir = null; });

  async function tool(): Promise<GitTool> {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-mt-'));
    const home = await prepareGitHome(dataDir, { warn: () => {} });
    return createGitTool({
      config: { gitBin: 'git', ...home },
      // Never actually spawn: the seam records argv before exec.
      execFileImpl: ((_file: string, _argv: string[], _o: unknown, cb: (...a: unknown[]) => void) => { cb(null, Buffer.alloc(0), Buffer.alloc(0)); return { stdin: null } as never; }) as never,
    });
  }

  it('the pair is exactly two -c entries (merge.ours.driver=true + merge.ours.name) and MERGE_TREE_NEUTRALIZED names only merge-tree', () => {
    expect(mergeTreeNeutralizationArgs()).toEqual(['-c', 'merge.ours.driver=true', '-c', 'merge.ours.name=keep ours (Design Loom)']);
    expect(mergeTreeNeutralizationArgs('a'.repeat(40))).toEqual(['-c', 'merge.ours.driver=true', '-c', 'merge.ours.name=keep ours (Design Loom)', '-c', `attr.tree=${'a'.repeat(40)}`]);
    expect(Array.from(MERGE_TREE_NEUTRALIZED)).toEqual(['merge-tree']);
    expect((GIT_SUBCOMMANDS as readonly string[]).includes('merge-tree')).toBe(true);
    expect((GIT_SUBCOMMANDS as readonly string[]).includes('merge')).toBe(false);
  });

  it('adds the pair to merge-tree argv and to no other verb', async () => {
    const git = await tool();
    const cwd = dataDir!;
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    await git.run('merge-tree', ['--write-tree', '--name-only', '-z', '--end-of-options', a, b], { cwd });
    await git.run('rev-parse', ['--verify', '--end-of-options', a], { cwd });
    await git.run('for-each-ref', ['refs/heads/'], { cwd });
    await git.run('commit-tree', ['-p', a, '-F', '-', '--end-of-options', b], { cwd, stdin: 'x' });
    await git.run('update-ref', ['--end-of-options', 'refs/heads/main', a, b], { cwd });
    const [mt, ...others] = git.calls;
    const pairs = (argv: string[]) => argv.filter((x, i) => i > 0 && argv[i - 1] === '-c');
    expect(pairs(mt!.argv)).toContain('merge.ours.driver=true');
    expect(pairs(mt!.argv).some((p) => p.startsWith('merge.ours.name='))).toBe(true);
    // The pair precedes the verb and follows the base neutralization set.
    const verbIdx = mt!.argv.indexOf('merge-tree');
    expect(mt!.argv.indexOf('merge.ours.driver=true')).toBeLessThan(verbIdx);
    for (const call of others) {
      expect(pairs(call.argv).some((p) => p.startsWith('merge.ours.'))).toBe(false);
    }
  });

  it('B5: withoutOursDriver drops only the driver pair (attr.tree stays) and is refused on any other verb', async () => {
    const git = await tool();
    const cwd = dataDir!;
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    await git.run('merge-tree', ['--write-tree', '--name-only', '-z', '--end-of-options', a, b], { cwd, attrTree: a, withoutOursDriver: true });
    const argv = git.calls[0]!.argv;
    expect(argv.some((x) => x.startsWith('merge.ours.'))).toBe(false);
    expect(argv).toContain(`attr.tree=${a}`);
    expect(mergeTreeNeutralizationArgs(a, { withoutOursDriver: true })).toEqual(['-c', `attr.tree=${a}`]);
    await expect(git.run('rev-parse', ['--verify', '--end-of-options', a], { cwd, withoutOursDriver: true })).rejects.toThrow(/merge-tree only/u);
  });
});
