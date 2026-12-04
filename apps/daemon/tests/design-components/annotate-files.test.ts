import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDesignComponentCatalog, type ComponentsManifest } from '@open-design/contracts';
import { annotateProjectHtmlFiles, loadDesignComponentCatalog } from '../../src/services/design-components/index.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-components/', import.meta.url));
const manifestJson = readFileSync(`${FIXTURE_DIR}dce6.components.manifest.json`, 'utf8');
const fixtureHtml = readFileSync(`${FIXTURE_DIR}dce6.components.html`, 'utf8');
const catalog = buildDesignComponentCatalog(JSON.parse(manifestJson) as ComponentsManifest, { fixtureHtml });

describe('run-end component annotation', () => {
  it('rewrites only the touched HTML documents that gained declared marks and never leaves the project root', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'h2-annotate-'));
    mkdirSync(path.join(root, 'pages'));
    const index = '<!doctype html><html><body><dao-select>A</dao-select><button class="btn">hint only</button></body></html>';
    const marked = '<!doctype html><html><body><dao-select data-od-component="core/select">A</dao-select></body></html>';
    const fragment = '<dao-select>not a document</dao-select>';
    writeFileSync(path.join(root, 'index.html'), index);
    writeFileSync(path.join(root, 'pages', 'detail.html'), marked);
    writeFileSync(path.join(root, 'snippet.html'), fragment);
    writeFileSync(path.join(root, 'styles.css'), '.btn{}');
    const outside = mkdtempSync(path.join(tmpdir(), 'h2-outside-'));
    writeFileSync(path.join(outside, 'x.html'), index);
    // An agent-created symlink inside the project must not route the rewrite outside it.
    symlinkSync(path.join(outside, 'x.html'), path.join(root, 'linked.html'));

    const errors: string[] = [];
    const result = await annotateProjectHtmlFiles({
      projectRoot: root,
      relPaths: ['index.html', 'pages/detail.html', 'snippet.html', 'styles.css', 'missing.html', 'linked.html', `../${path.basename(outside)}/x.html`, '.file-versions/old.html'],
      catalog,
      onError: (rel) => errors.push(rel),
    });

    expect(result).toEqual({ written: ['index.html'], added: 1 });
    // The declared tag is marked; the fixture-hint `.btn` is left for the user's explicit action.
    expect(readFileSync(path.join(root, 'index.html'), 'utf8')).toBe(
      '<!doctype html><html><body><dao-select data-od-component="core/select">A</dao-select><button class="btn">hint only</button></body></html>',
    );
    expect(readFileSync(path.join(root, 'pages', 'detail.html'), 'utf8')).toBe(marked);
    expect(readFileSync(path.join(root, 'snippet.html'), 'utf8')).toBe(fragment);
    expect(readFileSync(path.join(outside, 'x.html'), 'utf8')).toBe(index);
    expect(errors).toEqual(['missing.html']);
  });

  it('is a no-op without a catalog', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'h2-annotate-'));
    writeFileSync(path.join(root, 'index.html'), '<html><body><dao-select>A</dao-select></body></html>');
    const result = await annotateProjectHtmlFiles({ projectRoot: root, relPaths: ['index.html'], catalog: null });
    expect(result).toEqual({ written: [], added: 0 });
  });

  it('loads the catalog of a user-installed design system from disk', async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), 'h2-user-ds-'));
    const dir = path.join(userRoot, 'dce6-local');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'DESIGN.md'), '# dce6\n');
    writeFileSync(path.join(dir, 'tokens.css'), ':root { --accent: #226BDB; }');
    writeFileSync(path.join(dir, 'components.html'), fixtureHtml);
    writeFileSync(path.join(dir, 'components.manifest.json'), manifestJson);
    const loaded = await loadDesignComponentCatalog({
      designSystemId: 'user:dce6-local',
      designSystemsRoot: path.join(userRoot, 'nope'),
      userDesignSystemsRoot: userRoot,
    });
    expect(loaded?.entries.find((entry) => entry.ref === 'core/button')).toMatchObject({ displayName: '按钮' });
    expect(loaded?.libs[0]).toMatchObject({ id: 'core', displayName: 'dao-style' });
    expect(await loadDesignComponentCatalog({ designSystemId: null, designSystemsRoot: userRoot, userDesignSystemsRoot: userRoot })).toBeNull();
    expect(await loadDesignComponentCatalog({ designSystemId: 'user:absent', designSystemsRoot: userRoot, userDesignSystemsRoot: userRoot })).toBeNull();
  });
});
