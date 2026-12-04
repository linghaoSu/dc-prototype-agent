import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { WorkspaceDirectoryItem } from '@open-design/contracts';
import { closeDatabase, getProject, getWorkspaceProjectByProjectId, openDatabase } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { startNativeGitLabRepository } from '../helpers/native-gitlab-repository.js';
import { reserveTestPort } from '../helpers/test-port.js';
let previous: Map<string, string | undefined>, fixture: Awaited<ReturnType<typeof startNativeGitLabRepository>>, started: StartServerResult | undefined;
let scratch: string, origin: string, cookie: string, source: WorkspaceDirectoryItem, target: WorkspaceDirectoryItem;
let releaseRequest: (() => void) | undefined;
const database = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
const headers = (item: WorkspaceDirectoryItem) => ({ origin, cookie, 'content-type': 'application/json', 'x-od-workspace-id': item.workspaceId, 'x-od-workspace-member-id': item.workspaceMemberId });
const api = (url: string, item = source, options: RequestInit = {}) => fetch(origin + url, { ...options, headers: { ...headers(item), ...options.headers } });

beforeEach(async () => {
  previous = new Map(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  scratch = mkdtempSync(path.join(tmpdir(), 'loom-connect-status-'));
  fixture = await startNativeGitLabRepository(path.join(scratch, 'gitlab'));
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: fixture.native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'cd'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '0', OD_GITLAB_ALLOW_INSECURE_TEST: '1' });
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: scratch }) as StartServerResult;
  const begin = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  expect(begin.status).toBe(200);
  const login = await begin.json() as { loginId: string; userCode: string };
  fixture.native.gitlab.approve(login.userCode, 101);
  const done = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
  expect(done.status).toBe(200);
  cookie = 'od_session=' + (await done.json() as { session: { cookieValue: string } }).session.cookieValue;
  const directory = await fetch(origin + '/api/workspace/directory', { headers: { origin, cookie } });
  expect(directory.status).toBe(200);
  const items = (await directory.json() as { items: WorkspaceDirectoryItem[] }).items;
  source = items.find(item => item.workspaceType === 'personal')!;
  target = items.find(item => item.workspaceId === 'g2000')!;
}, 60_000);
afterEach(async () => {
  releaseRequest?.(); releaseRequest = undefined;
  fixture?.beforeRepositoryRequest(undefined);
  if (started) {
    const current = started; started = undefined;
    await Promise.resolve(current.shutdown());
    await new Promise<void>(resolve => current.server.close(() => resolve()));
    closeDatabase();
  }
  await fixture?.close();
  rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);
it.each(['ready', 'failed'] as const)('reads create_repo immediately while external POST is held, then reports %s with the correct source/destination contract', async outcome => {
  const id = 'connect-status-' + randomUUID();
  const create = await api('/api/projects', source, { method: 'POST', body: JSON.stringify({ id, name: 'Connect status', metadata: { kind: 'prototype' } }) });
  expect(create.status, await create.clone().text()).toBe(200);
  const saved = await api(`/api/projects/${id}/files`, source, { method: 'POST', body: JSON.stringify({ name: 'index.html', content: '<h1>Original managed project</h1>' }) });
  expect(saved.status).toBe(200);
  let reached!: () => void;
  const requested = new Promise<void>(resolve => { reached = resolve; });
  const released = new Promise<void>(resolve => { releaseRequest = resolve; });
  fixture.beforeRepositoryRequest(async (method, pathname) => {
    if (method === 'POST' && pathname === '/api/v4/projects') {
      reached(); await released;
      if (outcome === 'failed') throw new Error('external repository creation unavailable');
    }
  });
  const connected = await api(`/api/projects/${id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ namespace: { groupId: 2000 }, slug: id }) });
  expect(connected.status, await connected.clone().text()).toBe(202);
  await requested;
  const pending = await api(`/api/projects/${id}/gitlab/status`, source, { signal: AbortSignal.timeout(3000) });
  expect(pending.status).toBe(200);
  const pendingBody = await pending.json();
  expect(getProject(database(), id)?.metadata.gitlab).toBeUndefined();
  expect(getWorkspaceProjectByProjectId(database(), id)?.workspaceId).toBe(source.workspaceId);
  expect(existsSync(cloneRootFor(process.env.OD_DATA_DIR!, '101', id).root)).toBe(false);
  expect((await api(`/api/projects/${id}/gitlab/status`, target)).status).toBe(403);
  releaseRequest!(); releaseRequest = undefined;
  await expect.poll(() => database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(id), { timeout: 20_000, interval: 25 }).toMatchObject({ state: outcome });
  const terminal = await api(`/api/projects/${id}/gitlab/status`, outcome === 'ready' ? target : source, { signal: AbortSignal.timeout(3000) });
  expect(terminal.status).toBe(200);
  const terminalBody = await terminal.json();
  if (outcome === 'ready') {
    expect(terminalBody).toMatchObject({ projectId: id, gitlab: { pathWithNamespace: 'platform/' + id }, scaffold: { state: 'ready' } });
    expect(getProject(database(), id)?.metadata.gitlab.workspaceId).toBe(target.workspaceId);
    expect(getWorkspaceProjectByProjectId(database(), id)?.workspaceId).toBe(target.workspaceId);
    expect((await api(`/api/projects/${id}/gitlab/status`, source)).status).toBe(403);
  } else {
    expect(terminalBody).toEqual({ projectId: id, scaffold: expect.objectContaining({ state: 'failed', step: 'create_repo', code: 'GITLAB_UNAVAILABLE' }) });
    expect(getProject(database(), id)?.metadata.gitlab).toBeUndefined();
    expect(getWorkspaceProjectByProjectId(database(), id)?.workspaceId).toBe(source.workspaceId);
    expect(existsSync(cloneRootFor(process.env.OD_DATA_DIR!, '101', id).root)).toBe(false);
    expect((await api(`/api/projects/${id}/gitlab/status`, target)).status).toBe(403);
  }
  expect(pendingBody).toEqual({ projectId: id, scaffold: expect.objectContaining({ state: 'pending', step: 'create_repo', code: null }) });
}, 60_000);
const keys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_GITLAB_ALLOW_INSECURE_TEST', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH'] as const;
