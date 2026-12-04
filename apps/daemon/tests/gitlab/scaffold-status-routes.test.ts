import type { Server } from 'node:http';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import type { GitLabScaffoldStatus } from '@open-design/contracts';
import { registerProjectGitLabRoutes, type ProjectGitLabRouteDeps } from '../../src/routes/project/gitlab.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections(); server.close(() => resolve());
  })));
});

it('reads the real connect step and failure without touching clone, scope or status extras while setup is busy', async () => {
  let scaffold: GitLabScaffoldStatus = { state: 'pending', step: 'verify_access', code: null, attempt: 1, updatedAt: 1 };
  const forbidden = vi.fn(() => { throw new Error('a scaffold-only status must not enter GitLab runtime services'); });
  const app = express();
  registerProjectGitLabRoutes(app, {
    multiUser: true,
    getProject: id => ({ id, metadata: { kind: 'prototype', gitlabConnect: { provider: 'gitlab', scaffold } } }),
    authorizeProjectRequest: async () => true,
    sendApiError: (res, status, code) => { res.status(status).json({ error: { code } }); },
    scaffoldStatus: () => scaffold,
    clones: { cloneStatus: forbidden } as unknown as ProjectGitLabRouteDeps['clones'],
    runActorForRequest: forbidden,
    requireGitLabScope: forbidden,
    statusExtras: forbidden,
    isCloneBusy: () => true,
    isScaffoldRunning: () => true,
    enforceWriteFiles: async () => true,
    onSyncChanged: forbidden,
  });
  const server = await new Promise<Server>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const responses: unknown[] = [];
  for (const next of [scaffold,
    { ...scaffold, step: 'create_repo' as const, updatedAt: 2 },
    { ...scaffold, state: 'failed' as const, step: 'create_repo' as const, code: 'GITLAB_UNAVAILABLE', updatedAt: 3 },
  ]) {
    scaffold = next;
    const response = await fetch(origin + '/api/projects/existing/gitlab/status', { signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    responses.push(await response.json());
  }
  expect(forbidden).not.toHaveBeenCalled();
  expect(responses).toEqual([
    { projectId: 'existing', scaffold: { state: 'pending', step: 'verify_access', code: null, attempt: 1, updatedAt: 1 } },
    { projectId: 'existing', scaffold: { state: 'pending', step: 'create_repo', code: null, attempt: 1, updatedAt: 2 } },
    { projectId: 'existing', scaffold: { state: 'failed', step: 'create_repo', code: 'GITLAB_UNAVAILABLE', attempt: 1, updatedAt: 3 } },
  ]);
});
