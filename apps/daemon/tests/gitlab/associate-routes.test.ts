import type { Server } from 'node:http';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import { sealRunActor } from '../../src/auth/principal.js';
import { registerProjectGitLabConnectRoutes, type ProjectGitLabConnectRouteDeps } from '../../src/routes/project/gitlab-connect.js';

const actor = sealRunActor({ hubUserId: 'u', hubUrl: 'https://hub.test', username: 'u', origin: 'principal', runtimeKey: 'odr_u', gitlab: { id: 42, username: 'u' } });
const candidate = { repositoryId: 71, pathWithNamespace: 'team/existing', webUrl: 'https://gitlab.test/team/existing', namespace: { kind: 'group', id: 100, fullPath: 'team' }, defaultBranch: 'main', empty: false, visibility: 'private', blockers: [] };
let server: Server | undefined;
afterEach(async () => { await new Promise<void>((resolve) => { if (!server) return resolve(); server.closeAllConnections(); server.close(() => resolve()); }); server = undefined; });

async function start() {
  const writes = vi.fn();
  const list = vi.fn(async () => ({ items: [candidate], nextCursor: null }));
  const preview = vi.fn(async () => ({ repository: candidate, source: { projectId: 'p', priorVersionId: 'a'.repeat(40) }, remoteVersionId: 'b'.repeat(40), destination: { workspaceId: 'team', workspaceMemberId: 'mu' }, ownBranch: 'od/42-u/association', counts: { localOnly: 1, remoteOnly: 1, unchanged: 0, conflicts: 0 }, conflicts: [], conflictsTruncated: false, blockers: [], canAssociate: true }));
  const destinationWorkspace = vi.fn(async () => ({ workspaceId: 'team', workspaceMemberId: 'mu', workspaceType: 'team' as const }));
  const deps: ProjectGitLabConnectRouteDeps = {
    multiUser: true, getProject: (id) => id === 'p' ? { id, metadata: { name: 'P' } } : null,
    sendApiError: (res, status, code, message) => { res.status(status).json({ error: { code, message } }); },
    authorizeProjectRequest: async () => true, enforceWriteFiles: async () => true,
    runActorForRequest: () => actor, requireGitLabScope: null,
    preflight: async () => ({ source: { kind: 'existing', priorHead: 'a'.repeat(40), cas: null }, kind: 'managed', binding: { workspaceId: 'source', workspaceMemberId: 'mu', createdByWorkspaceMemberId: 'mu' } }),
    destinationWorkspace,
    beginConnect: writes, abortConnect: writes, start: writes,
    scaffoldStatus: () => null, projectBody: () => null, slugify: () => 'p', log: () => {},
  };
  Object.assign(deps, { association: { assertAvailable: () => {}, list, inspect: async () => ({ preview: await preview(), plan: {}, namespace: { groupId: 100 }, destination: {} }) } });
  const app = express(); app.use(express.json()); registerProjectGitLabConnectRoutes(app, deps);
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, list, preview, writes, destinationWorkspace };
}

it('lists existing repositories through the project/actor gates without beginning a scaffold', async () => {
  const h = await start();
  const response = await fetch(`${h.url}/api/projects/p/gitlab/repositories?groupId=100&search=exist`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ items: [candidate], nextCursor: null });
  expect(h.destinationWorkspace).toHaveBeenCalledWith(expect.anything(), { groupId: 100 }, 30);
  expect(h.list).toHaveBeenCalledOnce(); expect(h.writes).not.toHaveBeenCalled();
});

it('previews the selected numeric repository without creating it or mutating project metadata', async () => {
  const h = await start();
  const response = await fetch(`${h.url}/api/projects/p/gitlab/connect/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repositoryId: 71 }) });
  expect(response.status).toBe(200);
  expect((await response.json() as { canAssociate: boolean }).canAssociate).toBe(true);
  expect(h.preview).toHaveBeenCalledOnce(); expect(h.writes).not.toHaveBeenCalled();
});

it('rejects mixed create/existing input before any preflight or remote operation', async () => {
  const h = await start();
  for (const body of [
    { repositoryId: 71, expectedLocalVersionId: 'a'.repeat(40), expectedRemoteVersionId: 'b'.repeat(40), namespace: 'personal' },
    { repositoryId: 71, expectedLocalVersionId: 'a'.repeat(40), expectedRemoteVersionId: 'b'.repeat(40), slug: 'new' },
    { namespace: 'personal', expectedLocalVersionId: 'a'.repeat(40) },
    { repositoryId: 71 },
  ]) {
    const response = await fetch(`${h.url}/api/projects/p/gitlab/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(response.status).toBe(400); expect((await response.json() as { error: { code: string } }).error.code).toBe('BAD_REQUEST');
  }
  expect(h.writes).not.toHaveBeenCalled(); expect(h.preview).not.toHaveBeenCalled(); expect(h.list).not.toHaveBeenCalled();
});
