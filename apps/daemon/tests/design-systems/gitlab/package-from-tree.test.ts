// The version package of a design-system tree is exactly the files the design
// system declares (`selectDesignSystemPackageFiles`): manifest-declared assets
// travel with it, undeclared reference documents under `source/` do not, and a
// budget failure names the offending path and its size.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createGitTool, prepareGitHome, type GitTool } from '../../../src/services/project-history/git.js';
import type { RepoHandle } from '../../../src/services/project-history/repo.js';
import { packageFromTree } from '../../../src/services/design-systems/gitlab/package-from-tree.js';
import { gitAvailable } from '../../gitlab/helpers.js';

const MiB = 1024 * 1024;

const manifest = {
  schemaVersion: 'od-design-system-project/v1',
  id: 'dce6',
  name: 'DCE6',
  category: 'Imported',
  version: '1.0.0',
  files: {
    design: 'DESIGN.md',
    tokens: 'tokens.css',
    components: 'components.html',
    fullLogoForDarkBackground: 'assets/logo-dark.svg',
    iconFontWoff2: 'assets/DaoCloudIconFont.woff2',
  },
  assetsDir: 'assets',
  preview: { dir: 'preview', pages: [{ path: 'preview/colors.html', title: 'Colors' }] },
  sourceFiles: { evidence: 'source/evidence.md', snippets: 'source/snippets/INDEX.json' },
};

describe.skipIf(!gitAvailable())('packageFromTree package composition', { timeout: 60_000 }, () => {
  let dir = '';
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = ''; });

  async function commitTree(files: Record<string, string | Buffer>): Promise<{ git: GitTool; repo: RepoHandle; commit: string }> {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-ds-pkg-'));
    const root = path.join(dir, 'work');
    await mkdir(root, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await writeFile(path.join(root, rel), content);
    }
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env }).toString().trim();
    g('init', '-q', '-b', 'main');
    g('add', '-A');
    g('commit', '-q', '-m', 'init');
    const commit = g('rev-parse', 'HEAD');
    const home = await prepareGitHome(path.join(dir, 'data'), { warn: () => {} });
    const git = createGitTool({ config: { gitBin: 'git', ...home } });
    return { git, repo: { root, gitDir: path.join(root, '.git') }, commit };
  }

  const base = (extra: Record<string, string | Buffer> = {}, m: Record<string, unknown> = manifest) => ({
    'manifest.json': `${JSON.stringify(m, null, 2)}\n`,
    'DESIGN.md': '# DCE6\n',
    'USAGE.md': '# Usage\n',
    'tokens.css': ':root {\n  --color-primary: #0066ff;\n}\n',
    'components.html': '<button>Go</button>\n',
    'components.manifest.json': '{"components":[]}\n',
    'assets/logo-dark.svg': '<svg />',
    'assets/DaoCloudIconFont.woff2': Buffer.from([0x77, 0x4f, 0x46, 0x32, 1, 2, 3]),
    'assets/DaoCloudIconFont.ttf': Buffer.from([0, 1, 0, 0, 9]),
    'preview/colors.html': '<link rel="stylesheet" href="./preview.css"><h1>Colors</h1>',
    'preview/preview.css': '.p{}',
    'source/evidence.md': '# Evidence\n',
    'source/snippets/INDEX.json': JSON.stringify({ snippets: [{ path: 'source/snippets/Button.tsx' }] }),
    'source/snippets/Button.tsx': 'export function Button() {}',
    ...extra,
  });

  it('publishes a tree with an 11 MB undeclared source/spec/*.pdf and leaves it (and other undeclared source files) out', async () => {
    const pdf = Buffer.alloc(11 * MiB, 0x25);
    const { git, repo, commit } = await commitTree(base({
      'source/spec/表单设计统一优化-v38.pdf': pdf,
      'source/sketch-page-catalog.json': JSON.stringify({ pages: [] }),
      'source/design.sketch': Buffer.from([0x50, 0x4b, 3, 4]),
      'preview/undeclared.html': '<h1>stray</h1>',
    }));
    const tree = await packageFromTree(git, repo, commit, { designSystemId: 'dce6' });
    expect(tree.files).not.toContain('source/spec/表单设计统一优化-v38.pdf');
    expect(tree.files).not.toContain('source/sketch-page-catalog.json');
    expect(tree.files).not.toContain('source/design.sketch');
    expect(tree.files).not.toContain('preview/undeclared.html');
    expect(tree.files).toEqual([...tree.files].sort());
  });

  it('carries manifest-declared assets (logo, icon font) and the assetsDir tree', async () => {
    const { git, repo, commit } = await commitTree(base());
    const tree = await packageFromTree(git, repo, commit, { designSystemId: 'dce6' });
    expect(tree.files).toEqual([
      'DESIGN.md',
      'USAGE.md',
      'assets/DaoCloudIconFont.ttf',
      'assets/DaoCloudIconFont.woff2',
      'assets/logo-dark.svg',
      'components.html',
      'components.manifest.json',
      'manifest.json',
      'preview/colors.html',
      'preview/preview.css',
      'source/evidence.md',
      'source/snippets/Button.tsx',
      'source/snippets/INDEX.json',
      'tokens.css',
    ]);
    const font = tree.pkg.source.files.find((f) => f.path === 'assets/DaoCloudIconFont.woff2');
    expect(font).toMatchObject({ encoding: 'base64', content: Buffer.from([0x77, 0x4f, 0x46, 0x32, 1, 2, 3]).toString('base64') });
  });

  it('an over-budget DECLARED file still fails, and the message names the path and its size', async () => {
    const { git, repo, commit } = await commitTree(base({ 'assets/DaoCloudIconFont.woff2': Buffer.alloc(5 * MiB, 1) }));
    const err = await packageFromTree(git, repo, commit, { designSystemId: 'dce6' }).then(() => null, (e: unknown) => e as { code?: string; message?: string });
    expect(err?.code).toBe('DS_PACKAGE_INVALID');
    expect(err?.message).toContain('assets/DaoCloudIconFont.woff2');
    expect(err?.message).toContain('5.0 MiB');
    expect(err?.message).toContain('4 MiB');
  });

  it('the total budget names the file that crosses it', async () => {
    const big: Record<string, Buffer> = {};
    for (let i = 0; i < 8; i += 1) big[`assets/photo-${i}.png`] = Buffer.alloc(3.5 * MiB, i);
    const { git, repo, commit } = await commitTree(base(big));
    const err = await packageFromTree(git, repo, commit, { designSystemId: 'dce6' }).then(() => null, (e: unknown) => e as { code?: string; message?: string });
    expect(err?.code).toBe('DS_PACKAGE_INVALID');
    expect(err?.message).toMatch(/24 MiB total budget/u);
    expect(err?.message).toMatch(/assets\/photo-\d\.png/u);
  });
});
