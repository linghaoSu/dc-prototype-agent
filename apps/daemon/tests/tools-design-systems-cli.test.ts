import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DESIGN_SYSTEMS_RETRY_EXIT_CODE,
  hrefFromPageDir,
  runDesignSystemsToolCli,
  safeAssetRelativePath,
} from '../src/tools-design-systems-cli.js';

describe('od tools design-systems', () => {
  let stdout: string[];
  let stderr: string[];
  let cwd: string;
  const fontBytes = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 3]);

  beforeEach(() => {
    stdout = [];
    stderr = [];
    cwd = mkdtempSync(path.join(tmpdir(), 'od-ds-copy-assets-'));
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr.push(String(chunk)); return true; });
    vi.stubEnv('OD_DAEMON_URL', 'http://127.0.0.1:1');
    vi.stubEnv('OD_TOOL_TOKEN', 'tok');
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  function stubDaemon(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const { status, body } = handler(String(input), init);
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }));
  }

  it('copy-assets writes the bundle under the project directory and prints relative paths to link', async () => {
    stubDaemon((url) => {
      expect(url).toBe('http://127.0.0.1:1/api/tools/design-systems/assets');
      return { status: 200, body: {
        designSystemId: 'user:dce6',
        files: [
          { path: 'assets/fonts/Icons.woff2', encoding: 'base64', content: fontBytes.toString('base64') },
          { path: 'icons.css', encoding: 'utf8', content: '@font-face{src:url("assets/fonts/Icons.woff2")}' },
          { path: '../escape.css', encoding: 'utf8', content: 'nope' },
        ],
        stylesheets: ['icons.css'],
      } };
    });

    const result = await runDesignSystemsToolCli(['copy-assets', '--to', 'assets/dce6']);

    expect(result.exitCode).toBe(0);
    expect(readFileSync(path.join(cwd, 'assets/dce6/assets/fonts/Icons.woff2'))).toEqual(fontBytes);
    expect(readFileSync(path.join(cwd, 'assets/dce6/icons.css'), 'utf8')).toContain('@font-face');
    expect(existsSync(path.join(cwd, 'escape.css'))).toBe(false);
    const printed = JSON.parse(stdout.join('')) as { ok: boolean; files: Array<{ path: string }>; stylesheets: string[]; hint: string };
    expect(printed.ok).toBe(true);
    expect(printed.files.map((f) => f.path)).toEqual(['assets/dce6/assets/fonts/Icons.woff2', 'assets/dce6/icons.css']);
    expect(printed.stylesheets).toEqual(['assets/dce6/icons.css']);
    expect(printed.hint).toContain('<link rel="stylesheet" href="assets/dce6/icons.css">');
  });

  // #48's symptom: prototype pages live in pages/, and a hint quoting the
  // project-root path verbatim sends the page to a 404 one directory down.
  it('copy-assets --from <page-dir> prints the hrefs as that page must write them', async () => {
    stubDaemon(() => ({ status: 200, body: { designSystemId: 'user:dce6', files: [
      { path: 'icons.css', encoding: 'utf8', content: '@font-face{}' },
    ], stylesheets: ['icons.css'] } }));
    const result = await runDesignSystemsToolCli(['copy-assets', '--from', 'pages/admin']);
    expect(result.exitCode).toBe(0);
    const printed = JSON.parse(stdout.join('')) as { stylesheets: string[]; hint: string };
    expect(printed.stylesheets).toEqual(['assets/design-system/icons.css']);
    expect(printed.hint).toContain('<link rel="stylesheet" href="../../assets/design-system/icons.css">');
    expect(printed.hint).toContain('relative to the project root');
  });

  it('copy-assets refuses a destination inside a daemon-owned or ignored directory', async () => {
    stubDaemon(() => { throw new Error('must not reach the daemon'); });
    for (const to of ['od-flow', 'od-spec/assets', '.od/x', 'node_modules/ds', '.git/ds']) {
      expect((await runDesignSystemsToolCli(['copy-assets', '--to', to])).exitCode, to).toBe(1);
    }
  });

  it('copy-assets keeps an existing file with different bytes unless --force, and reports it', async () => {
    const bundle = { designSystemId: 'user:dce6', files: [
      { path: 'icons.css', encoding: 'utf8', content: '@font-face{/* package */}' },
      { path: 'assets/fonts/Icons.woff2', encoding: 'base64', content: fontBytes.toString('base64') },
    ], stylesheets: ['icons.css'] };
    stubDaemon(() => ({ status: 200, body: bundle }));
    mkdirSync(path.join(cwd, 'assets/design-system/assets/fonts'), { recursive: true });
    writeFileSync(path.join(cwd, 'assets/design-system/icons.css'), '/* edited by the project */');
    writeFileSync(path.join(cwd, 'assets/design-system/assets/fonts/Icons.woff2'), fontBytes);

    expect((await runDesignSystemsToolCli(['copy-assets'])).exitCode).toBe(0);
    let printed = JSON.parse(stdout.join('')) as { files: Array<{ path: string }>; unchanged: string[]; skipped: Array<{ path: string; reason: string }>; skippedHint?: string };
    expect(printed.files).toEqual([]);
    expect(printed.unchanged).toEqual(['assets/design-system/assets/fonts/Icons.woff2']);
    expect(printed.skipped).toEqual([{ path: 'assets/design-system/icons.css', reason: 'exists' }]);
    expect(printed.skippedHint).toContain('--force');
    expect(readFileSync(path.join(cwd, 'assets/design-system/icons.css'), 'utf8')).toBe('/* edited by the project */');

    stdout = [];
    expect((await runDesignSystemsToolCli(['copy-assets', '--force'])).exitCode).toBe(0);
    printed = JSON.parse(stdout.join('')) as typeof printed;
    expect(printed.files.map((f) => f.path)).toEqual(['assets/design-system/icons.css']);
    expect(readFileSync(path.join(cwd, 'assets/design-system/icons.css'), 'utf8')).toBe('@font-face{/* package */}');
  });

  it('hrefFromPageDir walks up from the page directory to the project root', () => {
    expect(hrefFromPageDir('', 'assets/ds/icons.css')).toBe('assets/ds/icons.css');
    expect(hrefFromPageDir('.', 'assets/ds/icons.css')).toBe('assets/ds/icons.css');
    expect(hrefFromPageDir('pages', 'assets/ds/icons.css')).toBe('../assets/ds/icons.css');
    expect(hrefFromPageDir('./pages/admin/', 'assets/ds/icons.css')).toBe('../../assets/ds/icons.css');
  });

  it('copy-assets refuses a destination outside the project', async () => {
    stubDaemon(() => { throw new Error('must not reach the daemon'); });
    for (const to of ['/tmp/out', '../out', 'a/../../out']) {
      expect((await runDesignSystemsToolCli(['copy-assets', '--to', to])).exitCode).toBe(1);
    }
  });

  it('exits 75 with a retry hint when the design system is still being prepared', async () => {
    stubDaemon(() => ({ status: 503, body: { error: { code: 'DESIGN_SYSTEM_PREPARING', message: 'still preparing', retryable: true, details: { retryAfterSec: 5 } } } }));
    for (const args of [['read', '--path', 'icons.css'], ['copy-assets']]) {
      stderr = [];
      const result = await runDesignSystemsToolCli(args);
      expect(result.exitCode).toBe(DESIGN_SYSTEMS_RETRY_EXIT_CODE);
      const printed = JSON.parse(stderr.join('')) as { retry: boolean; retryAfterSec: number; error: { message: string } };
      expect(printed.retry).toBe(true);
      expect(printed.retryAfterSec).toBe(5);
      expect(printed.error.message).toContain('not missing');
    }
  });

  it('keeps exit 1 for a file that really is not in the package', async () => {
    stubDaemon(() => ({ status: 404, body: { error: { code: 'DESIGN_SYSTEM_FILE_NOT_FOUND', message: 'nope' } } }));
    expect((await runDesignSystemsToolCli(['read', '--path', 'x.css'])).exitCode).toBe(1);
  });

  it('safeAssetRelativePath accepts package-relative paths only', () => {
    expect(safeAssetRelativePath('assets/fonts/a.woff2')).toBe('assets/fonts/a.woff2');
    expect(safeAssetRelativePath('assets\\fonts\\a.woff2')).toBe('assets/fonts/a.woff2');
    for (const bad of ['', '/abs', '../x', 'a/../b', 'a//b', './a']) expect(safeAssetRelativePath(bad)).toBeNull();
  });
});
