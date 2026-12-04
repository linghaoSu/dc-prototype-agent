// A copied design-system package must stay readable through the
// manifest-gated pull reader the agent's `od tools design-systems read` uses.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { importUserDesignSystemArchive, readDesignSystemPullFile } from '../../src/design-systems/index.js';

describe('copied design-system package', () => {
  it('rewrites the manifest id so manifest-gated reads still resolve', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'od-ds-copy-manifest-'));
    const source = path.join(root, 'acme');
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, 'DESIGN.md'), '# Acme\n');
    writeFileSync(path.join(source, 'tokens.css'), ':root { --accent: #226bdb; }\n');
    writeFileSync(path.join(source, 'manifest.json'), JSON.stringify({
      schemaVersion: 'od-design-system-project/v1',
      id: 'acme',
      name: 'Acme',
      category: 'Imported',
      files: { design: 'DESIGN.md', tokens: 'tokens.css' },
    }));

    const copied = await importUserDesignSystemArchive(root, source, { name: 'Acme copy', reservedResourceIds: ['user:acme'] });
    const dirId = copied.id.slice('user:'.length);

    expect(dirId).not.toBe('acme');
    expect(JSON.parse(readFileSync(path.join(root, dirId, 'manifest.json'), 'utf8'))).toMatchObject({ id: dirId, name: 'Acme copy' });
    await expect(readDesignSystemPullFile(root, copied.id, 'tokens.css')).resolves.toMatchObject({ path: 'tokens.css' });
    expect(JSON.parse(readFileSync(path.join(source, 'manifest.json'), 'utf8')).id).toBe('acme');
  });
});
