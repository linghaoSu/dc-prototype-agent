import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { designSystemBootstrapFiles } from '../../../src/services/design-systems/gitlab/bootstrap-files.js';
import { cloneRootFor } from '../../../src/services/gitlab/clone.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness } from '../../gitlab/helpers.js';

// Bytes that are NOT valid UTF-8: a UTF-8 round trip replaces them with U+FFFD.
const fontBytes = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0xff, 0xfe, 0x80, 0x81, 0xc3, 0x28, 0x00]);
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xd8]);

async function writeIconFontDesignSystem(root: string, id: string): Promise<void> {
  const dir = path.join(root, id);
  await mkdir(path.join(dir, 'assets', 'fonts'), { recursive: true });
  await mkdir(path.join(dir, 'assets', 'logo'), { recursive: true });
  await writeFile(path.join(dir, 'DESIGN.md'), '# Icons\n');
  await writeFile(path.join(dir, 'tokens.css'), ':root{--x:1}');
  await writeFile(path.join(dir, 'icons.css'), '@font-face{font-family:"Icons";src:url("assets/fonts/Icons.woff2") format("woff2")}');
  await writeFile(path.join(dir, 'assets', 'fonts', 'Icons.woff2'), fontBytes);
  await writeFile(path.join(dir, 'assets', 'logo', 'mark.png'), pngBytes);
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify({
    schemaVersion: 'od-design-system-project/v1', id, name: 'Icons', category: 'Custom', version: '1.0.0',
    files: { design: 'DESIGN.md', tokens: 'tokens.css' }, assetsDir: 'assets',
  }, null, 2)}\n`);
}

describe('design-system bootstrap files (the ds-<id> repository\'s first tree)', () => {
  let root: string | null = null;
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = null; });

  it('carries fonts and images as their exact bytes and stylesheets as text', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-ds-bootstrap-'));
    await writeIconFontDesignSystem(root, 'icons');
    const files = await designSystemBootstrapFiles(root, 'icons', 'Icons');
    const byName = new Map(files.map((file) => [file.name, file.content]));
    expect(byName.get('assets/fonts/Icons.woff2')).toEqual(fontBytes);
    expect(byName.get('assets/logo/mark.png')).toEqual(pngBytes);
    expect(byName.get('icons.css')).toContain('@font-face');
    expect(typeof byName.get('icons.css')).toBe('string');
    expect(byName.has('metadata.json')).toBe(false);
  });
});

describe.skipIf(!gitAvailable())('a teammate\'s clone of a team design system', () => {
  let h: ScaffoldHarness | null = null;
  let dsRoot: string | null = null;
  afterEach(async () => {
    if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); }
    if (dsRoot) await rm(dsRoot, { recursive: true, force: true });
    h = null; dsRoot = null;
  });

  it('receives the icon font byte for byte, both from an external-url icons.css and from an inlined one', async () => {
    h = await scaffoldHarness();
    dsRoot = await mkdtemp(path.join(tmpdir(), 'od-ds-bootstrap-src-'));
    await writeIconFontDesignSystem(dsRoot, 'icons');
    // A second system whose icons.css inlines the font as a data: URI; the sheet is text and must survive verbatim too.
    await writeIconFontDesignSystem(dsRoot, 'inline');
    const inlined = `@font-face{font-family:"Icons";src:url("data:font/woff2;base64,${fontBytes.toString('base64')}") format("woff2")}`;
    await writeFile(path.join(dsRoot, 'inline', 'icons.css'), inlined);

    for (const [id, projectId] of [['icons', 'ds-icons'], ['inline', 'ds-inline']] as const) {
      h.insertGitLabProject(projectId, { namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
      const templateFiles = await designSystemBootstrapFiles(dsRoot, id, id);
      await h.scaffold.start(h.actorU, projectId, { namespace: { groupId: 100 }, slug: projectId, templateFiles });
      await h.scaffold.settle(projectId);
      // Another member materializes their own clone from GitLab.
      await h.clones.ensureUserClone(h.actorV, h.project(projectId));
      const { root } = cloneRootFor(h.dataDir, 'user-v', projectId);
      expect(await readFile(path.join(root, 'assets/fonts/Icons.woff2'))).toEqual(fontBytes);
      expect(await readFile(path.join(root, 'assets/logo/mark.png'))).toEqual(pngBytes);
      expect(await readFile(path.join(root, 'icons.css'), 'utf8')).toBe(id === 'inline' ? inlined : await readFile(path.join(dsRoot, id, 'icons.css'), 'utf8'));
    }
  }, 90_000); // two scaffolds + two clones against the fake GitLab
});
