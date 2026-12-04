// F14h T-tag-d / T-tag-e — the tag refspec brand and the `pushKind:'tag'` gate:
// only `tagRefspec(semver)` can mint `refs/tags/v<x>:refs/tags/v<x>`; the gate
// accepts it only when the repo handle says `kind:'design-system'` (H4); an
// own-line spec under `pushKind:'tag'` and a tag spec under `pushKind:'own'`
// are both refused before argv assembly; `tag` argv is `-a -m|-F - <name> <commit>` only.

import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';

import { DS_TAG_FETCH_REFSPEC, isTagRefspecShape, pushRefspec, tagRefspec } from '../../../src/services/gitlab/refs.js';
import { GIT_SUBCOMMANDS, createGitTool, prepareGitHome, type GitTool } from '../../../src/services/project-history/git.js';

const ada = { gitlab: { id: 42, username: 'ada' } };
const url = 'https://gitlab.example.test/g/ds.git';

describe('F14h tag refspec + push gate (T-tag-d, T-tag-e)', () => {
  let dataDir: string | null = null;
  afterEach(async () => { if (dataDir) await rm(dataDir, { recursive: true, force: true }); dataDir = null; });

  async function tool(): Promise<{ git: GitTool; readonly spawned: number }> {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-tag-'));
    const home = await prepareGitHome(dataDir);
    const state = { spawned: 0 };
    const git = createGitTool({
      config: { gitBin: 'git', ...home },
      execFileImpl: ((..._args: unknown[]) => { state.spawned += 1; throw new Error('must not spawn'); }) as never,
    });
    return { git, get spawned() { return state.spawned; } };
  }

  it('tagRefspec mints exactly refs/tags/v<semver>:refs/tags/v<semver> and refuses every other grammar', () => {
    expect(tagRefspec('1.1.0')).toBe('refs/tags/v1.1.0:refs/tags/v1.1.0');
    for (const bad of ['+1.1.0', 'v1.1.0', '1.1', '1.1.0-rc1', '--force', '--delete', '--tags', '1.1.0:refs/tags/v1.1.0', '', ' 1.1.0']) {
      expect(() => tagRefspec(bad), bad).toThrow(expect.objectContaining({ code: 'DS_VERSION_INVALID' }));
    }
    expect(isTagRefspecShape('refs/tags/v1.1.0:refs/tags/v1.1.0')).toBe(true);
    expect(isTagRefspecShape('+refs/tags/v1.1.0:refs/tags/v1.1.0')).toBe(false);
    expect(isTagRefspecShape('refs/tags/v1.1.0:refs/tags/v1.2.0')).toBe(false);
    expect(isTagRefspecShape('refs/heads/od/42-ada/main:refs/heads/od/42-ada/main')).toBe(false);
    expect(DS_TAG_FETCH_REFSPEC).toBe('+refs/tags/v*:refs/tags/v*');
  });

  it('the push gate accepts a tag spec only with pushKind:tag AND repoKind:design-system; never a heads spec under tag or a tag spec under own', async () => {
    const t = await tool();
    const cwd = dataDir!;
    const tag = tagRefspec('1.1.0');
    const own = pushRefspec(ada, 'refs/heads/od/42-ada/main');
    const tagArgs = ['--porcelain', '--', url, tag];
    // T-tag-e: a project repo (default kind) + tag refspec → refused before spawn.
    await expect(t.git.run('push', tagArgs, { cwd, pushRefspec: tag, pushKind: 'tag' })).rejects.toThrow();
    await expect(t.git.run('push', tagArgs, { cwd, pushRefspec: tag, pushKind: 'tag', repoKind: 'project' })).rejects.toThrow();
    // pushKind:'own' with a tag spec → refused, even on a DS repo.
    await expect(t.git.run('push', tagArgs, { cwd, pushRefspec: tag, pushKind: 'own', repoKind: 'design-system' })).rejects.toThrow();
    await expect(t.git.run('push', tagArgs, { cwd, pushRefspec: tag, repoKind: 'design-system' })).rejects.toThrow();
    // pushKind:'tag' with a heads spec → refused.
    await expect(t.git.run('push', ['--porcelain', '--', url, own], { cwd, pushRefspec: own, pushKind: 'tag', repoKind: 'design-system' })).rejects.toThrow();
    // Forced / deleting / --tags argv → refused.
    await expect(t.git.run('push', ['--porcelain', '--force', '--', url, tag], { cwd, pushRefspec: tag, pushKind: 'tag', repoKind: 'design-system' })).rejects.toThrow();
    await expect(t.git.run('push', ['--porcelain', '--delete', '--', url, tag], { cwd, pushRefspec: tag, pushKind: 'tag', repoKind: 'design-system' })).rejects.toThrow();
    await expect(t.git.run('push', ['--porcelain', '--tags', '--', url, tag], { cwd, pushRefspec: tag, pushKind: 'tag', repoKind: 'design-system' })).rejects.toThrow();
    await expect(t.git.run('push', ['--porcelain', '--', url, `+${tag}`], { cwd, pushRefspec: `+${tag}`, pushKind: 'tag', repoKind: 'design-system' })).rejects.toThrow();
    expect(t.spawned).toBe(0);
    // The exact allowed shape reaches spawn.
    await expect(t.git.run('push', tagArgs, { cwd, pushRefspec: tag, pushKind: 'tag', repoKind: 'design-system', credential: { token: 'glpat-x' } })).rejects.toThrow('must not spawn');
    expect(t.spawned).toBe(1);
    // A DS repo still pushes its own line the usual way.
    await expect(t.git.run('push', ['--porcelain', '--', url, own], { cwd, pushRefspec: own, pushKind: 'own', repoKind: 'design-system', credential: { token: 'glpat-x' } })).rejects.toThrow('must not spawn');
    expect(t.spawned).toBe(2);
  });

  it('`tag` is allowlisted as `-a <-m msg | -F -> <name> <commit>` only; -f / -d / bare tag listing are refused before spawn', async () => {
    const t = await tool();
    const cwd = dataDir!;
    expect(GIT_SUBCOMMANDS as readonly string[]).toContain('tag');
    const sha = 'c'.repeat(40);
    await expect(t.git.run('tag', ['-a', '-f', '-m', 'Version 1.1.0', 'v1.1.0', sha], { cwd })).rejects.toThrow();
    await expect(t.git.run('tag', ['-d', 'v1.1.0'], { cwd })).rejects.toThrow();
    await expect(t.git.run('tag', ['-a', '-m', 'x', 'v1.1', sha], { cwd })).rejects.toThrow();
    await expect(t.git.run('tag', ['-a', '-m', 'x', 'v1.1.0', 'HEAD'], { cwd })).rejects.toThrow();
    await expect(t.git.run('tag', [], { cwd })).rejects.toThrow();
    await expect(t.git.run('tag', ['-a', '-m', 'x', 'v1.1.0', sha], { cwd, credential: { token: 'glpat-x' } })).rejects.toThrow(/credential/u);
    expect(t.spawned).toBe(0);
    await expect(t.git.run('tag', ['-a', '-m', 'Version 1.1.0', 'v1.1.0', sha], { cwd })).rejects.toThrow('must not spawn');
    await expect(t.git.run('tag', ['-a', '-F', '-', 'v1.1.0', sha], { cwd, stdin: 'Version 1.1.0\n\nnotes' })).rejects.toThrow('must not spawn');
    expect(t.spawned).toBe(2);
  });
});
