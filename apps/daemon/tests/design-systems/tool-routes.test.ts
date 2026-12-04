import express from 'express';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runDesignSystemsToolCli } from '../../src/tools-design-systems-cli.js';

import { registerDesignSystemToolRoutes } from '../../src/routes/design-system-tool.js';
import { NativeWorkspaceAuthorityError } from '../../src/services/native-workspace-authority.js';

type JsonFetchResult = { status: number; body: Record<string, any> };

let server: http.Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    if (!server) return resolve();
    server.close((error?: Error) => (error ? reject(error) : resolve()));
  });
  server = undefined;
});

function fresh(): string {
  return mkdtempSync(path.join(tmpdir(), 'od-design-system-tool-routes-'));
}

function writeHybridDesignSystem(root: string, id: string): string {
  const dir = path.join(root, id);
  mkdirSync(path.join(dir, 'preview'), { recursive: true });
  writeFileSync(path.join(dir, 'DESIGN.md'), '# Test\n');
  writeFileSync(path.join(dir, 'tokens.css'), ':root { --bg: #fff; }');
  writeFileSync(path.join(dir, 'design-tokens.json'), '{"format":"od-design-tokens/v1","tokens":[]}\n');
  writeFileSync(path.join(dir, 'tailwind-v4.css'), '@import "tailwindcss";\n');
  writeFileSync(path.join(dir, 'components.html'), '<button>ok</button>');
  writeFileSync(path.join(dir, 'preview', 'colors.html'), '<h1>Colors</h1>');
  writeFileSync(path.join(dir, 'preview', 'spacing.html'), '<h1>Spacing</h1>');
  writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify({
    schemaVersion: 'od-design-system-project/v1',
    id,
    name: 'Test',
    category: 'Imported',
    source: { type: 'local', path: '/tmp/source' },
    files: {
      design: 'DESIGN.md',
      tokens: 'tokens.css',
      designTokens: 'design-tokens.json',
      tailwind: 'tailwind-v4.css',
      components: 'components.html',
    },
    preview: {
      dir: 'preview',
      pages: [{ path: 'preview/colors.html', role: 'colors', title: 'Colors' }],
    },
  }, null, 2)}\n`);
  return dir;
}

async function startRouteServer(options: {
  builtInRoot: string;
  userRoot: string;
  activeDesignSystemId: string | null;
  /** The run actor's verified catalogue; omitted = visible from `userRoot`. */
  authorizeDesignSystemRead?: (grant: { runId: string; projectId: string }, designSystemId: string) => Promise<{ userRoot: string } | null>;
  gitlab?: { livesInGitLab: (id: string) => boolean; warmCatalogue: (grant: unknown, id: string) => void };
}): Promise<string> {
  const app = express();
  app.use(express.json());
  registerDesignSystemToolRoutes(app, {
    auth: {
      authorizeToolRequest: (_req, _res, operation) => {
        expect(operation).toBe('design-systems:read');
        return {
          token: 'token',
          runId: 'run-1',
          projectId: 'project-1',
          allowedEndpoints: ['/api/tools/design-systems/read', '/api/tools/design-systems/assets'],
          allowedOperations: ['design-systems:read'],
          issuedAt: new Date(0).toISOString(),
          expiresAt: new Date(60_000).toISOString(),
        };
      },
      authorizeDesignSystemRead: options.authorizeDesignSystemRead
        ?? (async () => ({ userRoot: options.userRoot })),
    },
    http: {
      sendApiError: (res, status, code, message, extras = {}) => {
        res.status(status).json({ error: { code, message, ...extras } });
      },
    },
    paths: {
      DESIGN_SYSTEMS_DIR: options.builtInRoot,
      USER_DESIGN_SYSTEMS_DIR: options.userRoot,
    },
    projects: {
      getProject: () => ({
        id: 'project-1',
        designSystemId: options.activeDesignSystemId,
      }),
    },
    ...(options.gitlab ? { gitlab: options.gitlab } : {}),
  });

  server = app.listen(0);
  await new Promise<void>((resolve) => server?.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('unexpected listen address');
  return `http://127.0.0.1:${address.port}`;
}

async function jsonFetch(url: string, body: Record<string, unknown>): Promise<JsonFetchResult> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer token',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

describe('design-system pull tool route', () => {
  it('reads manifest-allowed files from the active design system', async () => {
    const builtInRoot = fresh();
    const userRoot = fresh();
    writeHybridDesignSystem(builtInRoot, 'pull-brand');
    const baseUrl = await startRouteServer({
      builtInRoot,
      userRoot,
      activeDesignSystemId: 'pull-brand',
    });

    const response = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, {
      path: 'preview/colors.html',
    });

    expect(response.status).toBe(200);
    expect(response.body.file).toMatchObject({
      path: 'preview/colors.html',
      encoding: 'utf8',
      content: '<h1>Colors</h1>',
    });

    const derived = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, {
      path: 'design-tokens.json',
    });

    expect(derived.status).toBe(200);
    expect(derived.body.file).toMatchObject({
      path: 'design-tokens.json',
      encoding: 'utf8',
      content: expect.stringContaining('od-design-tokens/v1'),
    });
  });

  it('rejects unlisted files and non-active design-system ids', async () => {
    const builtInRoot = fresh();
    const userRoot = fresh();
    writeHybridDesignSystem(builtInRoot, 'pull-brand');
    const baseUrl = await startRouteServer({
      builtInRoot,
      userRoot,
      activeDesignSystemId: 'pull-brand',
    });

    const unlisted = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, {
      path: 'preview/spacing.html',
    });
    expect(unlisted.status).toBe(404);
    expect(unlisted.body.error.code).toBe('DESIGN_SYSTEM_FILE_NOT_FOUND');

    const mismatch = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, {
      designSystemId: 'other-brand',
      path: 'preview/colors.html',
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error.code).toBe('DESIGN_SYSTEM_DENIED');
  });
});

describe('design-system pull tool route authorizes against the run actor', () => {
  it('refuses a project design system outside the run actor\'s visible catalogue', async () => {
    const builtInRoot = fresh();
    const userRoot = fresh();
    writeHybridDesignSystem(userRoot, 'foreign-brand');
    const seen: Array<[string, string, string]> = [];
    const baseUrl = await startRouteServer({
      builtInRoot,
      userRoot,
      // A forged catalogue scope let the project name another member's
      // private design system; the project row alone must not authorize it.
      activeDesignSystemId: 'user:foreign-brand',
      authorizeDesignSystemRead: async (grant, designSystemId) => {
        seen.push([grant.runId, grant.projectId, designSystemId]);
        return null;
      },
    });

    const response = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, {
      path: 'preview/colors.html',
    });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('DESIGN_SYSTEM_DENIED');
    expect(seen).toEqual([['run-1', 'project-1', 'user:foreign-brand']]);
  });

  it('reads from the root the run actor\'s catalogue resolved', async () => {
    const builtInRoot = fresh();
    const unscopedRoot = fresh();
    const teamRoot = fresh();
    writeHybridDesignSystem(teamRoot, 'team-brand');
    const baseUrl = await startRouteServer({
      builtInRoot,
      userRoot: unscopedRoot,
      activeDesignSystemId: 'user:team-brand',
      authorizeDesignSystemRead: async () => ({ userRoot: teamRoot }),
    });

    const response = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, {
      path: 'preview/colors.html',
    });

    expect(response.status).toBe(200);
    expect(response.body.file).toMatchObject({ content: '<h1>Colors</h1>' });
  });

  it('fails closed when the run actor\'s workspace authority is unavailable', async () => {
    const builtInRoot = fresh();
    const userRoot = fresh();
    writeHybridDesignSystem(userRoot, 'own-brand');
    const baseUrl = await startRouteServer({
      builtInRoot,
      userRoot,
      activeDesignSystemId: 'user:own-brand',
      authorizeDesignSystemRead: async () => {
        throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503);
      },
    });

    const response = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, {
      path: 'preview/colors.html',
    });

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('HUB_UNAVAILABLE');
  });
});

function writeIconFontDesignSystem(root: string, id: string): string {
  const dir = writeHybridDesignSystem(root, id);
  mkdirSync(path.join(dir, 'assets', 'fonts'), { recursive: true });
  mkdirSync(path.join(dir, 'assets', 'logo'), { recursive: true });
  writeFileSync(path.join(dir, 'assets', 'fonts', 'Icons.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 3]));
  writeFileSync(path.join(dir, 'assets', 'logo', 'mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(path.join(dir, 'assets', 'notes.txt'), 'not an asset the page needs');
  writeFileSync(path.join(dir, 'icons.css'), '@font-face{font-family:"Icons";src:url("assets/fonts/Icons.woff2") format("woff2")}\n.icon-x:before{content:"\\e900"}');
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(require('node:fs').readFileSync(manifestPath, 'utf8'));
  manifest.assetsDir = 'assets';
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

describe('design-system assets tool route', () => {
  it('bundles the icon font, logos and the stylesheets that bind them, as the copy-assets command needs them', async () => {
    const builtInRoot = fresh();
    const userRoot = fresh();
    writeIconFontDesignSystem(userRoot, 'dce6');
    const baseUrl = await startRouteServer({ builtInRoot, userRoot, activeDesignSystemId: 'user:dce6' });

    const response = await jsonFetch(`${baseUrl}/api/tools/design-systems/assets`, {});

    expect(response.status).toBe(200);
    expect(response.body.designSystemId).toBe('user:dce6');
    expect(response.body.files.map((file: { path: string }) => file.path)).toEqual([
      'assets/fonts/Icons.woff2',
      'assets/logo/mark.svg',
      'icons.css',
    ]);
    expect(response.body.stylesheets).toEqual(['icons.css']);
    const font = response.body.files.find((file: { path: string }) => file.path === 'assets/fonts/Icons.woff2');
    expect(font.encoding).toBe('base64');
    expect(Buffer.from(font.content, 'base64')).toEqual(Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 3]));
    expect(response.body.files.find((file: { path: string }) => file.path === 'icons.css').encoding).toBe('utf8');
  });

  it('answers 503 DESIGN_SYSTEM_PREPARING, not 404, while a GitLab design system has no catalogue yet', async () => {
    const builtInRoot = fresh();
    const userRoot = fresh();
    const warmed: string[] = [];
    const baseUrl = await startRouteServer({
      builtInRoot,
      userRoot,
      activeDesignSystemId: 'user:dce6',
      gitlab: { livesInGitLab: (id) => id === 'user:dce6', warmCatalogue: (_grant, id) => { warmed.push(id); } },
    });

    const read = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, { path: 'icons.css' });
    expect(read.status).toBe(503);
    expect(read.body.error).toMatchObject({ code: 'DESIGN_SYSTEM_PREPARING', retryable: true, details: { retryAfterSec: 5 } });

    const assets = await jsonFetch(`${baseUrl}/api/tools/design-systems/assets`, {});
    expect(assets.status).toBe(503);
    expect(assets.body.error.code).toBe('DESIGN_SYSTEM_PREPARING');
    expect(warmed).toEqual(['user:dce6', 'user:dce6']);
  });

  it('keeps 404 for a file missing from a design system that is already materialized', async () => {
    const builtInRoot = fresh();
    const userRoot = fresh();
    writeIconFontDesignSystem(userRoot, 'dce6');
    const baseUrl = await startRouteServer({
      builtInRoot,
      userRoot,
      activeDesignSystemId: 'user:dce6',
      gitlab: { livesInGitLab: () => true, warmCatalogue: () => { throw new Error('must not warm a materialized catalogue'); } },
    });
    const read = await jsonFetch(`${baseUrl}/api/tools/design-systems/read`, { path: 'assets/missing.woff2' });
    expect(read.status).toBe(404);
    expect(read.body.error.code).toBe('DESIGN_SYSTEM_FILE_NOT_FOUND');
  });
});

describe('copy-assets end to end: route + CLI + the page that links the result', () => {
  it('lands the icon font where the copied icons.css resolves it, so the page needs no font bytes of its own', async () => {
    const builtInRoot = fresh();
    const userRoot = fresh();
    const dsDir = writeIconFontDesignSystem(userRoot, 'dce6');
    const baseUrl = await startRouteServer({ builtInRoot, userRoot, activeDesignSystemId: 'user:dce6' });
    const projectDir = fresh();
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubEnv('OD_DAEMON_URL', baseUrl);
    vi.stubEnv('OD_TOOL_TOKEN', 'token');
    try {
      const result = await runDesignSystemsToolCli(['copy-assets']);
      expect(result.exitCode).toBe(0);
      // The page the agent writes next links the sheet by the printed path…
      const page = '<link rel="stylesheet" href="assets/design-system/icons.css">';
      const href = /href="([^"]+)"/u.exec(page)![1]!;
      const sheetPath = path.join(projectDir, href);
      expect(existsSync(sheetPath)).toBe(true);
      // …and the sheet's own url() resolves against the sheet, where the font now is.
      const fontRef = /url\("([^"]+)"\)/u.exec(readFileSync(sheetPath, 'utf8'))![1]!;
      const fontPath = path.resolve(path.dirname(sheetPath), fontRef);
      expect(readFileSync(fontPath)).toEqual(readFileSync(path.join(dsDir, 'assets', 'fonts', 'Icons.woff2')));
      expect(existsSync(path.join(projectDir, 'assets/design-system/assets/notes.txt'))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
});
