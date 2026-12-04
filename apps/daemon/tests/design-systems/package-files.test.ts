// `selectDesignSystemPackageFiles` is the one definition of what a design
// system package is: the files agents may pull and the files a version
// publishes. Pure — paths in, paths out; content only for the files whose
// content decides membership (declared preview pages, the snippet index).

import { describe, expect, it } from 'vitest';

import { selectDesignSystemPackageFiles } from '../../src/design-systems/package-files.js';

const texts: Record<string, string> = {
  'preview/colors.html': '<link rel="stylesheet" href="../tokens.css"><link href="./shell.css" rel="stylesheet"><link rel="stylesheet" href="https://cdn.example/x.css"><script src="../interactions.js"></script><img src="../hero.png">',
  'source/snippets/INDEX.json': JSON.stringify({ snippets: [{ path: 'source/snippets/Button.tsx' }, { path: '../escape.ts' }, { path: 'elsewhere/X.ts' }] }),
};
const readText = async (p: string) => texts[p];

const manifest = {
  schemaVersion: 'od-design-system-project/v1',
  id: 'x',
  files: { design: 'DESIGN.md', tokens: 'tokens.css', logo: 'brand/logo.svg', escape: '../outside.txt', notAPath: 3 },
  usage: 'USAGE.md',
  componentsManifest: 'components.manifest.json',
  assetsDir: 'assets',
  fonts: [{ family: 'Inter', file: 'fonts/Inter.woff2' }],
  preview: { dir: 'preview', pages: [{ path: 'preview/colors.html' }] },
  sourceFiles: { evidence: 'source/evidence.md', snippets: 'source/snippets/INDEX.json' },
};

const tree = [
  'manifest.json', 'DESIGN.md', 'USAGE.md', 'CHANGELOG.md', 'tokens.css', 'components.manifest.json', 'interactions.js', 'hero.png', 'unlinked.css',
  'brand/logo.svg', 'brand/other.svg', 'fonts/Inter.woff2',
  'assets/a.svg', 'assets/sub/b.woff2',
  'preview/colors.html', 'preview/shell.css', 'preview/spacing.html',
  'source/evidence.md', 'source/snippets/INDEX.json', 'source/snippets/Button.tsx', 'source/snippets/Other.tsx',
  'source/spec/doc.pdf', 'source/sketch-page-catalog.json', 'source/design.sketch',
  'src/components/registry.js', 'src/components/Button.jsx', 'src/components/design-system-reference.tsx', 'src/components/logo.png',
];

describe('selectDesignSystemPackageFiles', () => {
  it('selects exactly the declared files present in the tree, sorted', async () => {
    await expect(selectDesignSystemPackageFiles({ manifest, paths: tree, readText })).resolves.toEqual([
      'CHANGELOG.md',
      'DESIGN.md',
      'USAGE.md',
      'assets/a.svg',
      'assets/sub/b.woff2',
      'brand/logo.svg',
      'components.manifest.json',
      'fonts/Inter.woff2',
      'interactions.js',
      'manifest.json',
      'preview/colors.html',
      'preview/shell.css',
      'source/evidence.md',
      'source/snippets/Button.tsx',
      'source/snippets/INDEX.json',
      'src/components/Button.jsx',
      'src/components/registry.js',
      'tokens.css',
    ]);
  });

  it('carries a root icons.css like the other root roster files', async () => {
    const selected = await selectDesignSystemPackageFiles({ manifest: { files: {} }, paths: ['manifest.json', 'icons.css', 'other.css'], readText });
    expect(selected).toEqual(['icons.css', 'manifest.json']);
  });

  it('never selects a declared path that is absent from the tree', async () => {
    const selected = await selectDesignSystemPackageFiles({ manifest, paths: ['manifest.json'], readText });
    expect(selected).toEqual(['manifest.json']);
  });

  it('treats every page under previewDir as declared when the manifest lists no pages', async () => {
    const selected = await selectDesignSystemPackageFiles({
      manifest: { files: {}, previewDir: 'preview' },
      paths: ['manifest.json', 'preview/a.html', 'preview/b.htm', 'preview/notes.pdf'],
      readText: async () => undefined,
    });
    expect(selected).toEqual(['manifest.json', 'preview/a.html', 'preview/b.htm']);
  });

  it('a non-object manifest yields only the root roster', async () => {
    await expect(selectDesignSystemPackageFiles({ manifest: null, paths: ['manifest.json', 'tokens.css', 'source/x.md'], readText })).resolves.toEqual(['manifest.json', 'tokens.css']);
  });
});
