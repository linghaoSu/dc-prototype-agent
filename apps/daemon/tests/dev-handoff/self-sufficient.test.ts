// #88 — a developer handoff package a coding agent can work from with only
// the zip: the project's own files ship under `src/`, the vendored design
// system is reference rather than product screens, and what is missing (marks,
// screenshots, spec) is said instead of printed as an empty table.

import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDesignHandoffContent,
  buildDesignManifestContent,
  handoffPackageRenderInput,
  type DevHandoffBundle,
} from '@open-design/contracts';

import { runHandoffCli } from '../../src/cli/handoff.js';
import { createDevHandoffService, type DevHandoffContext, type DevHandoffServiceDeps } from '../../src/services/dev-handoff/index.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-components/', import.meta.url));
const CTX: DevHandoffContext = { projectId: 'p88', metadata: null, actor: null, workspace: null };
const MANIFEST = readFileSync(`${FIXTURE_DIR}dce6.components.manifest.json`, 'utf8');
const TOKENS = ':root { --accent: #226BDB; --fg: #333333; }';

/** A project shaped like the export in #88: product pages, a vendored design system, reserved trees, vendor libs. */
const PROJECT_FILES: Record<string, string> = {
  'index.html': `<!doctype html><html><head><title>Overview</title><link rel="stylesheet" href="styles.css"><link rel="stylesheet" href="design-system/tokens.css"><script src="./vendor/js-yaml.min.js"></script></head><body><a href="pages/list.html">list</a></body></html>`,
  'pages/list.html': `<!doctype html><html><head><title>List</title><link rel="stylesheet" href="../styles.css"></head><body><button style="color:#ff00aa">go</button></body></html>`,
  'styles.css': 'body { color: var(--fg); }',
  'app.js': 'console.log(1);',
  'assets/logo.svg': '<svg/>',
  'design-system/components.manifest.json': MANIFEST,
  'design-system/tokens.css': `  ${TOKENS}\n`,
  'design-system/preview/button.html': '<!doctype html><html><head><title>Button</title></head><body><button style="color:#123456">b</button></body></html>',
  'design-system/preview/app-shell.css': '.shell{}',
  // Same file names, different design system: still product files.
  'other/components.manifest.json': '{"brandId":"someone-else","components":[]}',
  'other/demo.html': '<!doctype html><html><head><title>Demo</title></head><body></body></html>',
  'vendor/js-yaml.min.js': '/* yaml */',
  'vendor/jspdf.umd.min.js': '/* unreferenced */',
  'od-flow/flow.json': '{}',
  'od-spec/draft.json': '{}',
};

function projectDeps(extra: Partial<DevHandoffServiceDeps> = {}): DevHandoffServiceDeps {
  return {
    getProject: () => ({ id: CTX.projectId, name: 'Infer next', designSystemId: 'user:dce6' }),
    listFiles: async () => Object.entries(PROJECT_FILES).map(([name, body]) => ({ name, size: body.length })),
    readTextFile: async (_ctx, name) => PROJECT_FILES[name] ?? null,
    loadDesignSystem: async () => ({ id: 'user:dce6', title: 'dce6', sources: { tokensCss: TOKENS, componentsManifestJson: MANIFEST } }),
    readSpec: async () => null,
    flowStatus: async () => ({ nodes: [
      { id: 'n1', file: 'index.html', state: null, retired: false, viewport: { width: 1440, height: 900 }, capture: { imageUrl: '/api/x/index.png', status: 'fresh', capturedAt: 1 } },
    ] } as never),
    previewUrlFor: (id, page) => `/api/design-systems/${encodeURIComponent(id)}/static/${page}`,
    ...extra,
  };
}

describe('dev handoff — self-sufficient package (#88)', () => {
  it('keeps the vendored design system out of the product pages and the conformance tally', async () => {
    const bundle = await createDevHandoffService(projectDeps()).bundle(CTX);
    expect(bundle.pages.map((page) => page.file)).toEqual(['index.html', 'other/demo.html', 'pages/list.html']);
    expect(bundle.designSystemPackage).toEqual({
      dir: 'design-system',
      previewPages: ['design-system/preview/button.html'],
      tokensCss: 'design-system/tokens.css',
      componentsManifest: 'design-system/components.manifest.json',
      files: ['design-system/components.manifest.json', 'design-system/preview/app-shell.css', 'design-system/preview/button.html', 'design-system/tokens.css'],
    });
    expect(bundle.conformance).toMatchObject({ checked: 3 });
    expect(bundle.entryFile).toBe('index.html');

    const map = await createDevHandoffService(projectDeps()).componentMap(CTX);
    expect(map.pages).toEqual(['index.html', 'other/demo.html', 'pages/list.html']);
  });

  it('is matched on content: a directory with the same file names but another design system stays product', async () => {
    const bundle = await createDevHandoffService(projectDeps({
      loadDesignSystem: async () => ({ id: 'user:dce6', title: 'dce6', sources: { tokensCss: ':root { --x: 1px; }', componentsManifestJson: '{"brandId":"not-this-one","components":[]}' } }),
    })).bundle(CTX);
    expect(bundle.designSystemPackage).toBeNull();
    expect(bundle.pages.map((page) => page.file)).toContain('design-system/preview/button.html');
  });

  it('a tokens.css copied beside the product pages never turns their directory into the package', async () => {
    const files: Record<string, string> = Object.fromEntries(Object.entries(PROJECT_FILES).filter(([name]) => !name.startsWith('design-system/')));
    files['pages/tokens.css'] = TOKENS;
    files['pages/detail.html'] = '<!doctype html><html><head><title>Detail</title></head><body></body></html>';
    const bundle = await createDevHandoffService(projectDeps({
      listFiles: async () => Object.entries(files).map(([name, body]) => ({ name, size: body.length })),
      readTextFile: async (_ctx, name) => files[name] ?? null,
    })).bundle(CTX);
    expect(bundle.pages.map((page) => page.file)).toEqual(['index.html', 'other/demo.html', 'pages/detail.html', 'pages/list.html']);
    expect(bundle.entryFile).toBe('index.html');
    expect(bundle.designSystemPackage).toEqual({ dir: null, previewPages: [], tokensCss: 'pages/tokens.css', componentsManifest: null, files: ['pages/tokens.css'] });
    const md = buildDesignHandoffContent(handoffPackageRenderInput(bundle, { sourcesIncluded: true }));
    expect(md).toContain('- Tokens: `src/pages/tokens.css`');
    expect(md).toMatch(/## Entry points\n- `src\/index.html`\n- `src\/other\/demo.html`\n- `src\/pages\/detail.html`\n- `src\/pages\/list.html`\n/);
  });

  it('lists the files to ship under src/: no reserved trees, vendor libs only when a page loads them', async () => {
    const bundle = await createDevHandoffService(projectDeps()).bundle(CTX);
    expect(bundle.sources?.dir).toBe('src');
    const files = bundle.sources!.files;
    expect(files).toEqual(expect.arrayContaining(['index.html', 'pages/list.html', 'styles.css', 'app.js', 'assets/logo.svg', 'design-system/tokens.css', 'vendor/js-yaml.min.js']));
    expect(files).not.toContain('vendor/jspdf.umd.min.js');
    expect(files.some((file) => file.startsWith('od-flow/') || file.startsWith('od-spec/'))).toBe(false);
  });

  it('names pages without a screenshot under skipped instead of leaving the list empty', async () => {
    const bundle = await createDevHandoffService(projectDeps()).bundle(CTX);
    expect(bundle.skipped).toEqual([
      { file: 'other/demo.html', reason: 'no-screenshot' },
      { file: 'pages/list.html', reason: 'no-screenshot' },
    ]);
  });

  it('renders a guide whose paths open in the package, with a design-system reference and plain statements of what is missing', async () => {
    const bundle = await createDevHandoffService(projectDeps()).bundle(CTX);
    const input = handoffPackageRenderInput(bundle, { sourcesIncluded: true });
    const md = buildDesignHandoffContent(input);
    expect(md).toContain('Start from `src/index.html`');
    expect(md).toContain('- Primary entry: `src/index.html`');
    expect(md).toMatch(/## Entry points\n- `src\/index.html`\n- `src\/other\/demo.html`\n- `src\/pages\/list.html`\n/);
    expect(md).toMatch(/## Styles\n- `src\/styles.css`\n/);
    expect(md).toContain('## Design system reference');
    expect(md).toContain('  - `src/design-system/preview/button.html`');
    // Preview pages are reference, never entry points.
    expect(md.slice(md.indexOf('## Entry points'))).not.toContain('design-system/preview');
    expect(md).toContain('No element is marked as a design-system component yet — run `designloom page annotate <projectId> <file>` / 「识别组件」 in the viewer, then regenerate');
    expect(md).not.toContain('## Design system components used');
    expect(md).toContain('No requirement spec (`docs/project.spec.json`) — `designloom doc spec update`');
    expect(md).toContain('- `src/pages/list.html`: listed, but has no screenshot yet');

    const manifest = JSON.parse(buildDesignManifestContent(input)) as { entryFile: string; sourceRoot: string; screens: Array<{ file: string }>; designSystemPackage: { dir: string } };
    expect(manifest.entryFile).toBe('src/index.html');
    expect(manifest.sourceRoot).toBe('src');
    expect(manifest.screens.map((screen) => screen.file)).toEqual(['src/index.html', 'src/other/demo.html', 'src/pages/list.html']);
    expect(manifest.designSystemPackage.dir).toBe('design-system');

    const factsOnly = buildDesignHandoffContent(handoffPackageRenderInput({ ...bundle, sources: null }, { sourcesIncluded: false, files: bundle.sources!.files }));
    expect(factsOnly).toContain('- Primary entry: `index.html`');
    expect(factsOnly).toContain('not included in this package (written with `--no-sources`)');
  });
});

describe('od handoff bundle — sources (#88)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function serve(): Promise<{ baseUrl: string; urls: string[] }> {
    const bundle = await createDevHandoffService(projectDeps()).bundle(CTX);
    const urls: string[] = [];
    const server = http.createServer((req, res) => {
      const url = req.url ?? '';
      urls.push(url);
      if (url === `/api/projects/${CTX.projectId}/dev-handoff`) {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify(bundle));
      }
      const raw = url.startsWith(`/api/projects/${CTX.projectId}/raw/`) ? decodeURIComponent(url.slice(`/api/projects/${CTX.projectId}/raw/`.length)) : null;
      if (raw !== null && raw !== 'app.js' && PROJECT_FILES[raw] !== undefined) return res.end(PROJECT_FILES[raw]);
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end('{"error":{"code":"NOT_FOUND","message":"nope"}}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('stub failed to bind');
    return { baseUrl: `http://127.0.0.1:${address.port}`, urls };
  }

  async function run(args: string[], baseUrl: string, setup?: (cwd: string) => Promise<void>): Promise<{ code: number; dir: string; out: string }> {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'od-handoff-src-'));
    cleanups.push(() => rm(cwd, { recursive: true, force: true }));
    await setup?.(cwd);
    let out = '';
    const code = await runHandoffCli(['bundle', CTX.projectId, '--out', 'pkg', '--no-screenshots', ...args], {
      baseUrl: async () => baseUrl, cwd, env: {}, stdout: (text) => { out += text; }, stderr: (text) => { out += text; },
    });
    return { code, dir: path.join(cwd, 'pkg'), out };
  }

  it('writes the project files under src/ and points the guide at them; an unreadable file is listed, not silent', async () => {
    const stub = await serve();
    const { code, dir, out } = await run([], stub.baseUrl);
    expect(code, out).toBe(0);
    expect(await readFile(path.join(dir, 'src', 'index.html'), 'utf8')).toBe(PROJECT_FILES['index.html']);
    expect(await readFile(path.join(dir, 'src', 'styles.css'), 'utf8')).toBe(PROJECT_FILES['styles.css']);
    expect(await readdir(path.join(dir, 'src', 'design-system', 'preview'))).toEqual(['app-shell.css', 'button.html']);
    expect(await readdir(path.join(dir, 'src', 'vendor'))).toEqual(['js-yaml.min.js']);
    expect(await readdir(path.join(dir, 'src'))).not.toContain('od-flow');

    const written = JSON.parse(await readFile(path.join(dir, 'handoff.json'), 'utf8')) as DevHandoffBundle;
    expect(written.sources?.missing).toEqual(['app.js']);
    expect(written.sources?.files).not.toContain('app.js');
    expect(written.pages.map((page) => page.file)).toEqual(['index.html', 'other/demo.html', 'pages/list.html']);
    const md = await readFile(path.join(dir, 'DESIGN-HANDOFF.md'), 'utf8');
    expect(md).toContain('Start from `src/index.html`');
    expect(out).toContain('Sources: ');
    expect(out).toContain('1 could not be read');
  });

  it('never writes through a symlink already in the output directory', async () => {
    const stub = await serve();
    const outside = await mkdtemp(path.join(os.tmpdir(), 'od-handoff-outside-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    const { code, dir } = await run([], stub.baseUrl, async (cwd) => {
      await mkdir(path.join(cwd, 'pkg', 'src'), { recursive: true });
      await symlink(outside, path.join(cwd, 'pkg', 'src', 'pages'));
    });
    expect(code).toBe(0);
    expect(await readdir(outside)).toEqual([]);
    const written = JSON.parse(await readFile(path.join(dir, 'handoff.json'), 'utf8')) as DevHandoffBundle;
    expect(written.sources?.missing).toEqual(expect.arrayContaining(['pages/list.html']));
  });

  it('--no-sources writes the facts only: no src/, and the guide says so', async () => {
    const stub = await serve();
    const { code, dir, out } = await run(['--no-sources'], stub.baseUrl);
    expect(code, out).toBe(0);
    expect(await readdir(dir)).not.toContain('src');
    expect(stub.urls.some((url) => url.includes('/raw/'))).toBe(false);
    const written = JSON.parse(await readFile(path.join(dir, 'handoff.json'), 'utf8')) as DevHandoffBundle;
    expect(written.sources).toBeNull();
    const md = await readFile(path.join(dir, 'DESIGN-HANDOFF.md'), 'utf8');
    expect(md).toContain('- Primary entry: `index.html`');
    expect(md).toContain('written with `--no-sources`');
  });
});
