import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';

import { extractDesignSystemArchive } from '../src/design-systems/archive-import.js';

describe('extractDesignSystemArchive', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function destination(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'od-ds-zip-'));
    roots.push(root);
    return root;
  }

  it('accepts one exported top-level folder and returns its design-system root', async () => {
    const zip = new JSZip();
    zip.file('shared/DESIGN.md', '# Shared');
    zip.file('shared/tokens.css', ':root{}');
    const root = await extractDesignSystemArchive(
      await zip.generateAsync({ type: 'nodebuffer' }),
      destination(),
    );
    await expect(readFile(path.join(root, 'DESIGN.md'), 'utf8')).resolves.toBe('# Shared');
  });

  it('ignores legacy macOS and workspace metadata before enforcing the entry limit', async () => {
    const zip = new JSZip();
    zip.file('shared/DESIGN.md', '# Legacy shared system');
    zip.file('shared/tokens.css', ':root{}');
    zip.file('shared/.git/config', '[core]');
    zip.file('shared/.file-versions/snapshot/DESIGN.md', '# Old snapshot');
    for (let index = 0; index < 2_001; index += 1) {
      zip.file(`__MACOSX/shared/._resource-${index}`, 'metadata');
    }

    const root = await extractDesignSystemArchive(
      await zip.generateAsync({ type: 'nodebuffer' }),
      destination(),
    );

    await expect(readFile(path.join(root, 'DESIGN.md'), 'utf8')).resolves.toBe('# Legacy shared system');
    await expect(readFile(path.join(root, '.git', 'config'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(root, '.file-versions', 'snapshot', 'DESIGN.md'), 'utf8')).rejects.toThrow();
  });

  it('rejects traversal paths using the original ZIP entry name', async () => {
    const zip = new JSZip();
    zip.file('DESIGN.md', '# Shared');
    zip.file('../escape.txt', 'nope');
    await expect(extractDesignSystemArchive(
      await zip.generateAsync({ type: 'nodebuffer' }),
      destination(),
    )).rejects.toThrow(/unsafe ZIP entry path/u);
  });

  it('requires DESIGN.md', async () => {
    const zip = new JSZip();
    zip.file('README.md', '# Not a design system');
    await expect(extractDesignSystemArchive(
      await zip.generateAsync({ type: 'nodebuffer' }),
      destination(),
    )).rejects.toThrow(/DESIGN\.md/u);
  });
});
