// #48 run-level check: what an agent does on a run — call the daemon-issued
// `od tools design-systems copy-assets` from the project directory, then
// write a page in `pages/` that links the printed href — must leave the
// browser's font request answered 200 with a font MIME through the raw
// route. A real daemon on port 0, a real run tool token, the real CLI as a
// subprocess; no model.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeDatabase, insertProject, openDatabase } from '../../src/db.js';
import { startServer } from '../../src/server.js';
import { toolTokenRegistry } from '../../src/tool-tokens.js';

const execFileP = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const cliEntry = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const fontBytes = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0xff, 0xfe, 0x80, 0x81]);

describe('copy-assets on a run: the page a run writes gets its icon font', () => {
  let daemonUrl = '';
  let shutdown: (() => Promise<void> | void) | null = null;
  let projectDir = '';
  const projectId = `project_${randomUUID()}`;
  const dsDirId = `icons-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required by the daemon test harness');
    const dsDir = path.join(dataDir, 'design-systems', dsDirId);
    await mkdir(path.join(dsDir, 'assets', 'fonts'), { recursive: true });
    await writeFile(path.join(dsDir, 'DESIGN.md'), '# Icons\n');
    await writeFile(path.join(dsDir, 'tokens.css'), ':root{--x:1}');
    await writeFile(path.join(dsDir, 'icons.css'), '@font-face{font-family:"Icons";src:url("assets/fonts/Icons.woff2") format("woff2")}\n.icon-x:before{content:"\\e900"}');
    await writeFile(path.join(dsDir, 'assets', 'fonts', 'Icons.woff2'), fontBytes);
    await writeFile(path.join(dsDir, 'manifest.json'), `${JSON.stringify({
      schemaVersion: 'od-design-system-project/v1', id: dsDirId, name: 'Icons', category: 'Custom', version: '1.0.0',
      files: { design: 'DESIGN.md', tokens: 'tokens.css' }, assetsDir: 'assets',
    }, null, 2)}\n`);

    const db = openDatabase(process.cwd(), { dataDir });
    const now = Date.now();
    insertProject(db, { id: projectId, name: 'Icon font run', createdAt: now, updatedAt: now, designSystemId: `user:${dsDirId}` } as never);
    projectDir = path.join(dataDir, 'projects', projectId);
    await mkdir(path.join(projectDir, 'pages'), { recursive: true });
    await writeFile(path.join(projectDir, 'index.html'), '<!doctype html><title>root</title>');

    const started = await startServer({ port: 0, returnServer: true }) as { url: string; shutdown: () => Promise<void> | void };
    daemonUrl = started.url;
    shutdown = started.shutdown;
  });

  afterAll(async () => {
    await shutdown?.();
    toolTokenRegistry.clear();
    closeDatabase();
    const dataDir = process.env.OD_DATA_DIR!;
    await rm(path.join(dataDir, 'design-systems', dsDirId), { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });

  it('copies the font beside its sheet; the page written from the printed href loads both at 200 with font/woff2', async () => {
    const token = toolTokenRegistry.mint({ projectId, runId: `run_${randomUUID()}` }).token;
    const { stdout } = await execFileP(
      process.execPath,
      [tsxCli, cliEntry, 'tools', 'design-systems', 'copy-assets', '--from', 'pages'],
      { cwd: projectDir, env: { ...process.env, NODE_OPTIONS: '', OD_DAEMON_URL: daemonUrl, OD_TOOL_TOKEN: token }, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const printed = JSON.parse(stdout.trim().split('\n').pop()!) as { ok: boolean; files: Array<{ path: string }>; hint: string };
    expect(printed.ok).toBe(true);
    expect(printed.files.map((f) => f.path).sort()).toEqual(['assets/design-system/assets/fonts/Icons.woff2', 'assets/design-system/icons.css']);
    const href = /href="([^"]+)"/u.exec(printed.hint)![1]!;
    expect(href).toBe('../assets/design-system/icons.css');

    // The agent writes the page exactly as the hint says.
    const pagePath = 'pages/dashboard.html';
    await writeFile(path.join(projectDir, pagePath), `<!doctype html><html><head><link rel="stylesheet" href="${href}"></head><body><i class="icon-x"></i></body></html>`);

    // The browser's view: page → stylesheet (relative to the page) → font (relative to the sheet).
    const pageUrl = new URL(`/api/projects/${encodeURIComponent(projectId)}/raw/${pagePath}`, daemonUrl);
    const page = await fetch(pageUrl);
    expect(page.status).toBe(200);
    const sheetUrl = new URL(href, pageUrl);
    const sheet = await fetch(sheetUrl);
    expect(sheet.status).toBe(200);
    expect(sheet.headers.get('content-type')).toContain('text/css');
    const fontRef = /url\("([^"]+)"\)/u.exec(await sheet.text())![1]!;
    const font = await fetch(new URL(fontRef, sheetUrl));
    expect(font.status).toBe(200);
    expect(font.headers.get('content-type')).toContain('font/woff2');
    expect(Buffer.from(await font.arrayBuffer())).toEqual(fontBytes);
    expect(await readFile(path.join(projectDir, 'assets/design-system/assets/fonts/Icons.woff2'))).toEqual(fontBytes);
  });
});
