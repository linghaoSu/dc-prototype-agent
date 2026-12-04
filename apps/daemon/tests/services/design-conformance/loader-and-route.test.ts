// H1 — A1 resolution of the design system a conformance check reads, and the
// per-page route's clone-ready gate. Both run against fakes: the partition
// logic itself (`runDesignSystemCatalog`) has its own coverage; here the
// contract is that the loader asks it and obeys its answer.

import express from 'express';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DesignConformanceSources, ProjectFileConformanceResponse } from '@open-design/contracts';

import { registerProjectConformanceRoutes } from '../../../src/routes/project/conformance.js';
import {
  createDesignSystemConformanceLoader,
  type DesignConformanceService,
  type DesignSystemCatalogPartition,
} from '../../../src/services/design-conformance/index.js';

const SOURCES: DesignConformanceSources = { tokensCss: ':root { --accent: #226bdb; }' };

type Summary = { id: string; title?: string | null; source: 'built-in' | 'user'; team?: 'mine' | 'theirs' };

function loaderWith(opts: { multiUser: boolean; systems: Summary[]; actorTeam?: string }) {
  const readSources = vi.fn(async (root: string, id: string) => (root.startsWith('/missing') ? null : { ...SOURCES, componentsHtml: `${root}:${id}` }));
  const catalogFor = vi.fn(async (_project: unknown, actor: unknown): Promise<DesignSystemCatalogPartition<Summary>> => ({
    listOptions: { actor },
    // Only the actor's own team's packages (and built-ins) are visible.
    visible: (summary) => summary.source === 'built-in' || summary.team === (opts.actorTeam ?? 'mine'),
    userRootFor: (summary) => (summary.team === 'mine' ? '/user-root/mine' : '/missing/theirs'),
  }));
  const load = createDesignSystemConformanceLoader<Summary>({
    multiUser: opts.multiUser,
    builtInRoot: '/built-in',
    catalogFor,
    listDesignSystems: async () => opts.systems,
    readSources,
  });
  return { load, readSources, catalogFor };
}

describe('design-system conformance loader (A1)', () => {
  const project = { id: 'p1', designSystemId: 'user:team-ds', metadata: {} };

  it('refuses a bare design-system id on a multi-user daemon, but resolves it single-user', async () => {
    const multi = loaderWith({ multiUser: true, systems: [{ id: 'default', source: 'built-in', title: 'Neutral' }] });
    expect(await multi.load('default', null, null)).toBeNull();
    expect(multi.catalogFor).not.toHaveBeenCalled();

    const single = loaderWith({ multiUser: false, systems: [{ id: 'default', source: 'built-in', title: 'Neutral' }] });
    const loaded = await single.load('default', null, null);
    expect(loaded).toMatchObject({ id: 'default', title: 'Neutral' });
    expect(single.readSources).toHaveBeenCalledWith('/built-in', 'default');
  });

  it("reads a team design system from the actor's partition root and refuses another team's", async () => {
    const systems: Summary[] = [
      { id: 'user:team-ds', source: 'user', team: 'mine', title: 'Ours' },
      { id: 'user:other-ds', source: 'user', team: 'theirs', title: 'Theirs' },
    ];
    const loader = loaderWith({ multiUser: true, systems });
    const ours = await loader.load('user:team-ds', project, { hubUserId: 'u1' });
    expect(ours).toMatchObject({ id: 'user:team-ds', title: 'Ours' });
    expect(ours?.sources.componentsHtml).toBe('/user-root/mine:user:team-ds');
    expect(loader.catalogFor).toHaveBeenCalledWith(project, { hubUserId: 'u1' });

    // Invisible → null before any file is read, even though the id exists.
    expect(await loader.load('user:other-ds', project, { hubUserId: 'u1' })).toBeNull();
    expect(loader.readSources).not.toHaveBeenCalledWith(expect.anything(), 'user:other-ds');

    // Same id, different actor: the partition decides, not the id.
    const theirs = loaderWith({ multiUser: true, systems, actorTeam: 'theirs' });
    expect(await theirs.load('user:team-ds', project, { hubUserId: 'u2' })).toBeNull();
  });

  it('returns null when the visible package has no tokens.css', async () => {
    const loader = loaderWith({ multiUser: true, systems: [{ id: 'user:empty', source: 'user', team: 'mine' }] });
    loader.readSources.mockResolvedValue(null);
    expect(await loader.load('user:empty', project, {})).toBeNull();
  });
});

describe('GET /files/*/conformance route gates', () => {
  let server: Server;
  let baseUrl: string;
  const awaitGitLabCloneReady = vi.fn(async (_req: unknown, _project: { id: string; metadata?: unknown }) => {});
  const checkProjectFile = vi.fn(async (): Promise<ProjectFileConformanceResponse> => ({ designSystemId: 'default', report: null, reason: 'design-system-unavailable' }));
  const projects: Record<string, { id: string; metadata?: Record<string, unknown> }> = {
    ok: { id: 'ok', metadata: { gitlab: { projectId: 1 } } },
    revoked: { id: 'revoked', metadata: { teamMirrorRevokedAt: 1 } },
  };

  beforeAll(async () => {
    const app = express();
    registerProjectConformanceRoutes(app, {
      designConformance: { checkProjectFile } as unknown as DesignConformanceService,
      getProject: (id) => projects[id] ?? null,
      sendApiError: (res, status, code, message) => { res.status(status).json({ error: { code, message } }); },
      authorizeProjectRequest: async () => true,
      validateProjectPath: (raw) => {
        if (raw.includes('..')) throw new Error('invalid file name');
        return raw;
      },
      actorOf: () => ({ hubUserId: 'u1' }),
      awaitGitLabCloneReady,
    });
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('waits for the requester\'s clone before reading the page', async () => {
    const resp = await fetch(`${baseUrl}/api/projects/ok/files/pages/home.html/conformance`);
    expect(resp.status).toBe(200);
    expect(awaitGitLabCloneReady).toHaveBeenCalledTimes(1);
    expect(awaitGitLabCloneReady.mock.calls[0]?.[1]).toBe(projects.ok);
    expect(checkProjectFile).toHaveBeenCalledWith(projects.ok, 'pages/home.html', { hubUserId: 'u1' });
    // The gate runs before the service: a clone still materializing is awaited, not 404'd.
    expect(awaitGitLabCloneReady.mock.invocationCallOrder[0]).toBeLessThan(checkProjectFile.mock.invocationCallOrder[0]!);
  });

  it('404s a revoked mirror and 400s a path escape without touching the clone or the service', async () => {
    awaitGitLabCloneReady.mockClear();
    checkProjectFile.mockClear();
    expect((await fetch(`${baseUrl}/api/projects/revoked/files/home.html/conformance`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/projects/ok/files/..%2Fsecret.html/conformance`)).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/projects/nope/files/home.html/conformance`)).status).toBe(404);
    expect(awaitGitLabCloneReady).not.toHaveBeenCalled();
    expect(checkProjectFile).not.toHaveBeenCalled();
  });
});
