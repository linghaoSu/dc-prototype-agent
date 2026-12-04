import type http from 'node:http';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  isStaticSpaFallbackRequest,
  resolveDataDir,
  startServer,
  type StartServerResult,
} from '../src/server.js';
import { isLocalSameOrigin } from '../src/origin-validation.js';
import { registerDesignSystemRoutes } from '../src/routes/design-systems.js';
import { registerStaticResourceRoutes } from '../src/routes/static-resource.js';

let server: http.Server;
let baseUrl: string;
let shutdown: (() => Promise<void> | void) | undefined;
let routeInventory: StartServerResult['routeInventory'];

beforeAll(async () => {
  const started = (await startServer({ port: 0, returnServer: true })) as StartServerResult;
  baseUrl = started.url;
  server = started.server;
  shutdown = started.shutdown;
  routeInventory = started.routeInventory;
});

afterAll(async () => {
  await Promise.resolve(shutdown?.());
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('bootstrap route regressions', () => {
  it('keeps health, ready, version, and daemon status available', async () => {
    const [health, ready, version, status] = await Promise.all([
      fetch(`${baseUrl}/api/health`),
      fetch(`${baseUrl}/api/ready`),
      fetch(`${baseUrl}/api/version`),
      fetch(`${baseUrl}/api/daemon/status`),
    ]);

    expect(health.status).toBe(200);
    expect(ready.status).toBe(200);
    expect(version.status).toBe(200);
    expect(status.status).toBe(200);
  });

  it('keeps extracted design-system and template example responses stable', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'od-route-smoke-'));
    const designSystemId = 'route-smoke-system';
    const templateId = 'route-smoke-template';
    const designSystemBody = '# Route Smoke System\n\nA seeded design system.';
    const templateDir = path.join(tempRoot, 'design-templates', templateId);
    const assetPath = path.join(templateDir, 'assets', 'demo.css');

    fs.mkdirSync(path.dirname(assetPath), { recursive: true });
    fs.writeFileSync(
      path.join(templateDir, 'SKILL.md'),
      [
        '---',
        `name: ${templateId}`,
        'description: Route smoke template.',
        '---',
        '',
        'Render the route smoke template.',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(templateDir, 'example.html'),
      '<!doctype html><link rel="stylesheet" href="./assets/demo.css"><main>Template Example</main>',
    );
    fs.writeFileSync(assetPath, 'main { color: rgb(1 2 3); }');

    const app = express();
    app.use(express.json({ limit: '4mb' }));
    let smokeServer: http.Server | undefined;
    const paths = {
      ARTIFACTS_DIR: path.join(tempRoot, 'artifacts'),
      BRANDS_DIR: path.join(tempRoot, 'brands'),
      BUNDLED_PETS_DIR: path.join(tempRoot, 'pets'),
      CRAFT_DIR: path.join(tempRoot, 'craft'),
      DESIGN_SYSTEMS_DIR: path.join(tempRoot, 'design-systems'),
      DESIGN_TEMPLATES_DIR: path.join(tempRoot, 'design-templates'),
      LIBRARY_DIR: path.join(tempRoot, 'library'),
      OD_BIN: path.join(tempRoot, 'od'),
      PROJECT_ROOT: tempRoot,
      PROJECTS_DIR: path.join(tempRoot, 'projects'),
      PROMPT_TEMPLATES_DIR: path.join(tempRoot, 'prompt-templates'),
      RUNTIME_DATA_DIR: path.join(tempRoot, 'data'),
      RUNTIME_DATA_DIR_CANONICAL: path.join(tempRoot, 'data'),
      SKILLS_DIR: path.join(tempRoot, 'skills'),
      USER_DESIGN_SYSTEMS_DIR: path.join(tempRoot, 'user-design-systems'),
      USER_DESIGN_TEMPLATES_DIR: path.join(tempRoot, 'user-design-templates'),
      USER_SKILLS_DIR: path.join(tempRoot, 'user-skills'),
    };
    const httpDeps = {
      createSseResponse: () => undefined,
      isLocalSameOrigin,
      requireLocalDaemonRequest: (_req: unknown, _res: unknown, next: () => void) => next(),
      resolvedPortRef: {
        get current() {
          const address = smokeServer?.address();
          return typeof address === 'object' && address ? address.port : 0;
        },
      },
      sendApiError: (res: express.Response, status: number, code: string, message: string) =>
        res.status(status).json({ error: message, code }),
      sendLiveArtifactRouteError: () => undefined,
      sendMulterError: () => undefined,
    };
    const designSystemSummary = {
      id: designSystemId,
      title: 'Route Smoke System',
      category: 'test',
      summary: 'A seeded design system.',
      swatches: ['#123456'],
      surface: 'web' as const,
      body: designSystemBody,
      source: 'built-in' as const,
      status: 'published' as const,
      isEditable: false,
    };
    const templateEntry = {
      id: templateId,
      name: templateId,
      description: 'Route smoke template.',
      triggers: [],
      mode: 'template' as const,
      surface: 'web' as const,
      source: 'built-in' as const,
      craftRequires: [],
      platform: null,
      scenario: '',
      category: null,
      previewType: 'default',
      designSystemRequired: false,
      defaultFor: [],
      upstream: null,
      featured: null,
      fidelity: null,
      speakerNotes: null,
      animations: null,
      examplePrompt: '',
      aggregatesExamples: false,
      critiquePolicy: null,
      body: 'Render the route smoke template.',
      dir: templateDir,
    };

    registerDesignSystemRoutes(app, {
      db: {} as never,
      paths,
      projectFiles: {} as never,
      projectStore: {} as never,
      verifyWorkspaceRequestAuthority: async () => {
        throw new Error('unbound fixture must not verify Workspace authority');
      },
      workspaceResources: {
        getWorkspaceResource: () => undefined,
        getWorkspaceResourceByResourceId: () => undefined,
      },
      designSystems: {
        buildUserDesignSystemArchive: async () => null,
        canMutateUserDesignSystem: async () => true,
        createUserDesignSystem: async () => designSystemSummary as never,
        deleteUserDesignSystem: async () => false,
        ensureUserDesignSystemWorkspaceProject: async () => null,
        listAllDesignSystems: async () => [designSystemSummary],
        listUserDesignSystemFiles: async () => null,
        listUserDesignSystemRevisions: async () => null,
        prepareDesignTokenContractRebuild: async () => ({ decision: { available: false } }) as never,
        readAvailableDesignSystem: async (id: string) => id === designSystemId ? designSystemBody : null,
        readAvailableDesignSystemPackageInfo: async () => null,
        readAvailableDesignSystemStaticFile: async () => null,
        readDesignSystemWorkspaceTextFile: async () => null,
        readUserDesignSystemFile: async () => null,
        renderDesignSystemPreview: (id: string, body: string) =>
          `<!doctype html><title>${id} preview</title><main>${body}</main>`,
        renderDesignSystemShowcase: (id: string, body: string) =>
          `<!doctype html><title>${id} showcase</title><main>${body}</main>`,
        syncUserDesignSystemAssetsFromWorkspace: async () => ({ ok: false, reason: 'not-found' }),
        unshareTeamDesignSystemIfShared: async () => false,
        updateUserDesignSystem: async () => null,
        updateUserDesignSystemRevisionStatus: async () => null,
      },
      generationJobs: {
        get: () => null,
        rebuildTokenContract: () => ({}) as never,
        revise: () => ({}) as never,
        start: () => ({}) as never,
      },
    });
    registerStaticResourceRoutes(app, {
      // Not exercised: this smoke test only hits GET example/asset routes,
      // none of which touch the skill workspace-mutation gate that reads it.
      db: {} as any,
      http: httpDeps,
      paths,
      resources: {
        listAllDesignSystems: async () => [designSystemSummary],
        listAllSkills: async () => [],
        listAllDesignTemplates: async () => [templateEntry],
        listAllSkillLikeEntries: async () => [templateEntry],
        mimeFor: (target: string) => target.endsWith('.css') ? 'text/css' : 'application/octet-stream',
      },
    });

    try {
      const smokeBaseUrl = await new Promise<string>((resolve) => {
        smokeServer = app.listen(0, '127.0.0.1', () => {
          const address = smokeServer?.address() as { port: number };
          resolve(`http://127.0.0.1:${address.port}`);
        });
      });
      const [detail, preview, showcase, example] = await Promise.all([
        fetch(`${smokeBaseUrl}/api/design-systems/${designSystemId}`),
        fetch(`${smokeBaseUrl}/api/design-systems/${designSystemId}/preview`),
        fetch(`${smokeBaseUrl}/api/design-systems/${designSystemId}/showcase`),
        fetch(`${smokeBaseUrl}/api/skills/${templateId}/example`),
      ]);

      expect(detail.status).toBe(200);
      expect(detail.headers.get('content-type')).toContain('application/json');
      await expect(detail.json()).resolves.toMatchObject({
        designSystem: {
          id: designSystemId,
          body: designSystemBody,
        },
      });

      expect(preview.status).toBe(200);
      expect(preview.headers.get('content-type')).toContain('text/html');
      await expect(preview.text()).resolves.toContain(`${designSystemId} preview`);

      expect(showcase.status).toBe(200);
      expect(showcase.headers.get('content-type')).toContain('text/html');
      await expect(showcase.text()).resolves.toContain(`${designSystemId} showcase`);

      expect(example.status).toBe(200);
      expect(example.headers.get('content-type')).toContain('text/html');
      const exampleHtml = await example.text();
      expect(exampleHtml).toContain(`/api/skills/${templateId}/assets/demo.css`);

      const asset = await fetch(`${smokeBaseUrl}/api/skills/${templateId}/assets/demo.css`, {
        headers: { Origin: 'null' },
      });
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toContain('text/css');
      expect(asset.headers.get('access-control-allow-origin')).toBe('*');
      await expect(asset.text()).resolves.toBe('main { color: rgb(1 2 3); }');
    } finally {
      await new Promise<void>((resolve) => smokeServer?.close(() => resolve()));
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('static SPA fallback classification', () => {
  const makeReq = (path: string, method = 'GET', accept = 'text/html') => ({
    method,
    path,
    get: (name: string) => (name.toLowerCase() === 'accept' ? accept : ''),
  });

  it('does not classify API, artifacts, frames, or _next requests as SPA fallbacks', () => {
    expect(isStaticSpaFallbackRequest(makeReq('/api/projects') as never)).toBe(false);
    expect(isStaticSpaFallbackRequest(makeReq('/artifacts/x') as never)).toBe(false);
    expect(isStaticSpaFallbackRequest(makeReq('/frames/x') as never)).toBe(false);
    expect(isStaticSpaFallbackRequest(makeReq('/_next/static/app.js') as never)).toBe(false);
  });

  it('requires a GET or HEAD request with an HTML-compatible Accept header', () => {
    expect(isStaticSpaFallbackRequest(makeReq('/workspace') as never)).toBe(true);
    expect(isStaticSpaFallbackRequest(makeReq('/workspace', 'HEAD') as never)).toBe(true);
    expect(isStaticSpaFallbackRequest(makeReq('/workspace', 'POST') as never)).toBe(false);
    expect(isStaticSpaFallbackRequest(makeReq('/workspace', 'GET', 'application/json') as never)).toBe(false);
  });
});

describe('daemon data dir resolver', () => {
  it('requires explicit OD_DATA_DIR in sandbox mode and resolves project-relative dirs', () => {
    expect(() => resolveDataDir('', '/tmp/open-design-test', { requireExplicit: true })).toThrow(
      /OD_DATA_DIR is required/,
    );
    expect(resolveDataDir('relative-data', '/tmp/open-design-test')).toBe('/tmp/open-design-test/relative-data');
  });
});
