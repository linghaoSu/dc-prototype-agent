import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectProjectResponse, WorkspaceDirectoryItem } from '@open-design/contracts';
import { closeDatabase, getProject, getWorkspaceProjectByProjectId, openDatabase } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { startNativeGitLabRepository } from '../helpers/native-gitlab-repository.js';
import { reserveTestPort } from '../helpers/test-port.js';
let previous: Map<string, string | undefined>, fixture: Awaited<ReturnType<typeof startNativeGitLabRepository>>, started: StartServerResult | undefined;
let scratch: string, origin: string, cookieA: string, cookieB: string, directoryA: WorkspaceDirectoryItem[], directoryB: WorkspaceDirectoryItem[];
const database = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
const headers = (item: WorkspaceDirectoryItem, cookie = cookieA) => ({ origin, cookie, 'content-type': 'application/json', 'x-od-workspace-id': item.workspaceId, 'x-od-workspace-member-id': item.workspaceMemberId });
const api = (url: string, item: WorkspaceDirectoryItem, options: RequestInit = {}, cookie = cookieA) => fetch(origin + url, { ...options, headers: { ...headers(item, cookie), ...options.headers } });
async function pair(userId: number) {
  const begin = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  expect(begin.status, await begin.clone().text()).toBe(200);
  const login = await begin.json() as { loginId: string; userCode: string };
  fixture.native.gitlab.approve(login.userCode, userId);
  const done = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
  expect(done.status, await done.clone().text()).toBe(200);
  const cookie = 'od_session=' + (await done.json() as { session: { cookieValue: string } }).session.cookieValue;
  const directory = await fetch(origin + '/api/workspace/directory', { headers: { origin, cookie } });
  expect(directory.status, await directory.clone().text()).toBe(200);
  return { cookie, items: (await directory.json() as { items: WorkspaceDirectoryItem[] }).items };
}
async function boot() { started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: scratch }) as StartServerResult; }
async function stop() { if (started) { const current = started; started = undefined; await Promise.resolve(current.shutdown()); await new Promise<void>(resolve => current.server.close(() => resolve())); closeDatabase(); } }
async function create(item: WorkspaceDirectoryItem, gitlab?: { namespace: 'personal' | { groupId: number } }) {
  const id = 'repository-destination-' + randomUUID();
  const response = await api('/api/projects', item, { method: 'POST', body: JSON.stringify({ id, name: 'Repository destination', metadata: { kind: 'prototype' }, ...(gitlab ? { gitlab: { ...gitlab, slug: id } } : {}) }) });
  expect(response.status, await response.clone().text()).toBe(gitlab ? 202 : 200);
  const body = await response.json() as { project: { id: string; workspaceId?: string } };
  if (!gitlab) {
    const saved = await api(`/api/projects/${id}/files`, item, { method: 'POST', body: JSON.stringify({ name: 'index.html', content: '<h1>Preserve existing prototype</h1>' }) });
    expect(saved.status, await saved.clone().text()).toBe(200);
  }
  return { id, body };
}
async function settle(id: string) {
  await expect.poll(() => database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(id), { timeout: 20_000, interval: 25 }).toMatchObject({ state: 'ready' });
}
function holdRepositoryCreate() {
  let release!: () => void, reached!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { reached = resolve; });
  fixture.beforeRepositoryRequest(async (method, pathname) => { if (method === 'POST' && pathname === '/api/v4/projects') { reached(); await released; } });
  return { requested, release: () => { release(); fixture.beforeRepositoryRequest(undefined); } };
}
async function assertFiles(id: string, target: WorkspaceDirectoryItem, cookie = cookieA) {
  const response = await api(`/api/projects/${id}/raw/index.html`, target, {}, cookie);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.text()).toContain('Preserve existing prototype');
}
async function projectEvents(id: string, source: WorkspaceDirectoryItem) {
  const abort = new AbortController();
  const response = await api(`/api/projects/${id}/events`, source, { signal: abort.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let frames = '', ended = false;
  const pump = (async () => { try { while (true) { const chunk = await reader.read(); if (chunk.done) { ended = true; break; } frames += decoder.decode(chunk.value); } } catch { /* Explicit test cleanup aborts the reader. */ } })();
  await expect.poll(() => frames.includes('event: ready\n'), { timeout: 10_000, interval: 25 }).toBe(true);
  return { ended: () => ended, promoted: () => /event: scaffold-changed\ndata: [^\n]*"state":"ready"/u.test(frames), async close() { abort.abort(); await pump; } };
}
beforeEach(async () => {
  previous = new Map(keys.map(key => [key, process.env[key]])); for (const key of keys) delete process.env[key];
  scratch = mkdtempSync(path.join(tmpdir(), 'loom-repository-destination-'));
  fixture = await startNativeGitLabRepository(path.join(scratch, 'gitlab'));
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: fixture.native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'cd'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '0', OD_GITLAB_ALLOW_INSECURE_TEST: '1' });
  await boot(); const a = await pair(101), b = await pair(202); cookieA = a.cookie; cookieB = b.cookie; directoryA = a.items; directoryB = b.items;
}, 60_000);
afterEach(async () => { fixture?.beforeRepositoryRequest(undefined); await stop(); await fixture?.close(); rmSync(scratch, { recursive: true, force: true }); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }, 60_000);

const keys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_GITLAB_ALLOW_INSECURE_TEST', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH'] as const;

describe('GitLab repository destination through native Hub and production daemon', () => {
  it.each(['group', 'personal'] as const)('connects from %s into a different Group; pending stays source and READY binds destination across daemon restart', async sourceKind => {
    const source = directoryA.find(item => sourceKind === 'personal' ? item.workspaceType === 'personal' : item.workspaceId === 'g1000')!, target = directoryA.find(item => item.workspaceId === 'g2000')!;
    const project = await create(source);
    const write = await api(`/api/projects/${project.id}/files`, source, { method: 'POST', body: JSON.stringify({ name: 'index.html', content: '<h1>Preserve existing prototype</h1>' }) });
    expect(write.status, await write.clone().text()).toBe(200);
    const held = holdRepositoryCreate();
    const response = await api(`/api/projects/${project.id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ namespace: { groupId: 2000 }, slug: project.id }) });
    expect(response.status, await response.clone().text()).toBe(202);
    const connected = await response.json() as ConnectProjectResponse;
    expect(connected.project.metadata?.gitlab).toBeUndefined();
    try {
      await held.requested;
      expect(getWorkspaceProjectByProjectId(database(), project.id)).toMatchObject({ workspaceId: source.workspaceId, createdByWorkspaceMemberId: source.workspaceMemberId });
      expect((await api(`/api/projects/${project.id}/gitlab/status`, source)).status).toBe(200);
      expect((await api(`/api/projects/${project.id}/gitlab/status`, target)).status).toBe(403);
      await assertFiles(project.id, source);
    } finally { held.release(); }
    await settle(project.id);
    expect(getProject(database(), project.id)?.metadata.gitlab.workspaceId).toBe(target.workspaceId);
    expect(getWorkspaceProjectByProjectId(database(), project.id)).toMatchObject({ workspaceId: target.workspaceId, visibility: 'team', createdByWorkspaceMemberId: target.workspaceMemberId });
    expect(connected.destination).toEqual({ workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId });
    expect((await api(`/api/projects/${project.id}/gitlab/status`, source)).status).toBe(403);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, target)).status).toBe(200);
    await assertFiles(project.id, target);
    const destinationList = await api(`/api/workspaces/${target.workspaceId}/projects`, target);
    expect(destinationList.status, await destinationList.clone().text()).toBe(200);
    expect(await destinationList.json()).toMatchObject({ projects: expect.arrayContaining([expect.objectContaining({ id: project.id })]) });
    const sourceList = await api(`/api/workspaces/${source.workspaceId}/projects`, source);
    expect(sourceList.status, await sourceList.clone().text()).toBe(200);
    expect((await sourceList.json() as { projects: Array<{ id: string }> }).projects.some(item => item.id === project.id)).toBe(false);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, directoryB.find(item => item.workspaceId === 'g1000')!, {}, cookieB)).status).toBe(403);
    await stop(); await boot();
    expect(getWorkspaceProjectByProjectId(database(), project.id)?.workspaceId).toBe(target.workspaceId);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, source)).status).toBe(403);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, target)).status).toBe(200);
    await assertFiles(project.id, target);
  }, 60_000);
  it.each(['group', 'personal'] as const)('creates a %s repository in its own destination instead of the active Group source', async kind => {
    const source = directoryA.find(item => item.workspaceId === 'g1000')!;
    const target = directoryA.find(item => kind === 'personal' ? item.workspaceType === 'personal' : item.workspaceId === 'g2000')!;
    const project = await create(source, { namespace: kind === 'personal' ? 'personal' : { groupId: 2000 } });
    expect(getWorkspaceProjectByProjectId(database(), project.id)).toMatchObject({ workspaceId: target.workspaceId, visibility: kind === 'personal' ? 'personal' : 'team', createdByWorkspaceMemberId: target.workspaceMemberId });
    expect(project.body.project.workspaceId).toBe(target.workspaceId);
    await settle(project.id);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, source)).status).toBe(403);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, target)).status).toBe(200);
  }, 60_000);
  it('connects a managed Group draft into its creator personal repository without exposing it to the old Group', async () => {
    const source = directoryA.find(item => item.workspaceId === 'g1000')!, target = directoryA.find(item => item.workspaceType === 'personal')!;
    const project = await create(source);
    // The destination is daemon-derived from the namespace: a body that tries to name it is refused outright (e37fb13607).
    const forged = await api(`/api/projects/${project.id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ namespace: 'personal', slug: project.id, workspaceId: 'g1000', workspaceMemberId: directoryB.find(item => item.workspaceId === 'g1000')!.workspaceMemberId }) });
    expect(forged.status, await forged.clone().text()).toBe(400);
    expect(await forged.json()).toMatchObject({ error: { code: 'BAD_REQUEST' } });
    const connected = await api(`/api/projects/${project.id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ namespace: 'personal', slug: project.id }) });
    expect(connected.status, await connected.clone().text()).toBe(202);
    expect((await connected.json() as ConnectProjectResponse).destination).toEqual({ workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId });
    await settle(project.id);
    expect(getWorkspaceProjectByProjectId(database(), project.id)).toMatchObject({ workspaceId: target.workspaceId, createdByWorkspaceMemberId: target.workspaceMemberId, visibility: 'personal' });
    expect((await api(`/api/projects/${project.id}/gitlab/status`, source)).status).toBe(403);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, directoryB.find(item => item.workspaceId === 'g1000')!, {}, cookieB)).status).toBe(403);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, target)).status).toBe(200);
  }, 60_000);
  it('rolls metadata, binding and READY back together on a SQLite abort, then retries over the same persisted input after restart', async () => {
    const source = directoryA.find(item => item.workspaceType === 'personal')!, target = directoryA.find(item => item.workspaceId === 'g2000')!;
    const project = await create(source);
    const trigger = 'deny_repository_destination';
    database().exec(`CREATE TRIGGER ${trigger} BEFORE UPDATE OF state ON project_gitlab_scaffold WHEN NEW.project_id = '${project.id}' AND NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'fixture READY write refused'); END;`);
    try {
      const connected = await api(`/api/projects/${project.id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ namespace: { groupId: 2000 }, slug: project.id }) });
      expect(connected.status, await connected.clone().text()).toBe(202);
      await expect.poll(() => database().prepare('SELECT state, step FROM project_gitlab_scaffold WHERE project_id = ?').get(project.id), { timeout: 20_000, interval: 25 }).toMatchObject({ state: 'failed', step: 'probe_pages' });
      expect(getProject(database(), project.id)?.metadata.gitlab).toBeUndefined();
      expect(getProject(database(), project.id)?.metadata.gitlabConnect).toMatchObject({ workspaceId: target.workspaceId, scaffold: { state: 'failed' } });
      expect(getWorkspaceProjectByProjectId(database(), project.id)).toMatchObject({ workspaceId: source.workspaceId, createdByWorkspaceMemberId: source.workspaceMemberId, visibility: 'personal' });
      expect((await api(`/api/projects/${project.id}/gitlab/push`, source, { method: 'POST', body: '{}' })).status).toBe(404);
      expect((await api(`/api/projects/${project.id}/publish`, source, { method: 'POST', body: '{}' })).status).toBe(404);
    } finally { database().exec(`DROP TRIGGER ${trigger}`); }
    await stop(); await boot();
    expect((await api(`/api/projects/${project.id}/gitlab/status`, source)).status).toBe(200);
    const retry = await api(`/api/projects/${project.id}/gitlab/scaffold/retry`, source, { method: 'POST', body: '{}' });
    expect(retry.status, await retry.clone().text()).toBe(202);
    await settle(project.id);
    expect(getWorkspaceProjectByProjectId(database(), project.id)).toMatchObject({ workspaceId: target.workspaceId, visibility: 'team', createdByWorkspaceMemberId: target.workspaceMemberId });
    expect(getProject(database(), project.id)?.metadata.gitlabConnect).toBeUndefined();
    expect(getProject(database(), project.id)?.metadata.gitlab).toMatchObject({ workspaceId: target.workspaceId, scaffold: { state: 'ready', attempt: 2 } });
    expect((await api(`/api/projects/${project.id}/gitlab/status`, source)).status).toBe(403);
    expect((await api(`/api/projects/${project.id}/gitlab/status`, target)).status).toBe(200);
    const remotePath = 'platform/' + project.id;
    expect(fixture.repositories.pushLog.filter(push => push.project === remotePath && push.refspecs.includes('refs/heads/main'))).toHaveLength(1);
  }, 60_000);
  it.each(['different', 'same'] as const)('ends an already-open source SSE stream when READY changes its %s workspace filesystem root', async destinationKind => {
    const source = directoryA.find(item => item.workspaceId === 'g1000')!, target = directoryA.find(item => item.workspaceId === (destinationKind === 'same' ? 'g1000' : 'g2000'))!;
    const project = await create(source), stream = await projectEvents(project.id, source);
    try {
      const response = await api(`/api/projects/${project.id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ namespace: { groupId: destinationKind === 'same' ? 1000 : 2000 }, slug: project.id }) });
      expect(response.status, await response.clone().text()).toBe(202);
      await settle(project.id);
      await expect.poll(() => stream.ended() || stream.promoted(), { timeout: 10_000, interval: 25 }).toBe(true);
      expect(stream.ended()).toBe(true); expect(stream.promoted()).toBe(false);
      if (destinationKind === 'different') expect((await api(`/api/projects/${project.id}/events`, source)).status).toBe(403);
      const destination = await projectEvents(project.id, target); await destination.close();
    } finally { await stream.close(); }
  }, 60_000);
  it('refuses READY when the original actor loses source Group access while retaining destination access', async () => {
    const source = directoryA.find(item => item.workspaceId === 'g1000')!, target = directoryA.find(item => item.workspaceId === 'g2000')!;
    const project = await create(source);
    fixture.beforeRepositoryRequest((method, pathname) => {
      if (method === 'GET' && /^\/api\/v4\/projects\/\d+\/pages$/u.test(pathname)) delete fixture.native.gitlab.groups.get(1000)!.members[101];
    });
    try {
      const response = await api(`/api/projects/${project.id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ namespace: { groupId: 2000 }, slug: project.id }) });
      expect(response.status, await response.clone().text()).toBe(202);
      await expect.poll(() => (database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(project.id) as { state: string }).state, { timeout: 20_000, interval: 25 }).not.toBe('pending');
      expect(getProject(database(), project.id)?.metadata.gitlabConnect.scaffold).toMatchObject({ state: 'failed', step: 'probe_pages' });
      expect(getProject(database(), project.id)?.metadata.gitlab).toBeUndefined();
      expect(getWorkspaceProjectByProjectId(database(), project.id)).toMatchObject({ workspaceId: source.workspaceId, createdByWorkspaceMemberId: source.workspaceMemberId });
      expect((await api(`/api/projects/${project.id}/gitlab/status`, target)).status).toBe(403);
    } finally { fixture.native.gitlab.groups.get(1000)!.members[101] = 50; fixture.beforeRepositoryRequest(undefined); }
    const retry = await api(`/api/projects/${project.id}/gitlab/scaffold/retry`, source, { method: 'POST', body: '{}' });
    expect(retry.status, await retry.clone().text()).toBe(202);
    await settle(project.id);
    expect(getWorkspaceProjectByProjectId(database(), project.id)?.workspaceId).toBe(target.workspaceId);
  }, 60_000);
  it('refuses created repository READY after the original actor loses destination membership', async () => {
    const source = directoryA.find(item => item.workspaceId === 'g1000')!, target = directoryA.find(item => item.workspaceId === 'g2000')!;
    fixture.beforeRepositoryRequest((method, pathname) => {
      if (method === 'GET' && /^\/api\/v4\/projects\/\d+\/pages$/u.test(pathname)) delete fixture.native.gitlab.groups.get(2000)!.members[101];
    });
    try {
      const project = await create(source, { namespace: { groupId: 2000 } });
      await expect.poll(() => (database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(project.id) as { state: string }).state, { timeout: 20_000, interval: 25 }).not.toBe('pending');
      expect(getProject(database(), project.id)?.metadata.gitlab.scaffold).toMatchObject({ state: 'failed', step: 'probe_pages' });
      expect(getWorkspaceProjectByProjectId(database(), project.id)?.workspaceId).toBe(target.workspaceId);
    } finally { fixture.native.gitlab.groups.get(2000)!.members[101] = 40; fixture.beforeRepositoryRequest(undefined); }
  }, 60_000);
  it.each(['destination membership', 'GitLab outage'] as const)('keeps source authority and a retriable pending record when final fresh verification loses %s', async failure => {
    const source = directoryA.find(item => item.workspaceType === 'personal')!, target = directoryA.find(item => item.workspaceId === 'g2000')!;
    const project = await create(source);
    fixture.beforeRepositoryRequest((method, pathname) => {
      if (method === 'GET' && /^\/api\/v4\/projects\/\d+\/pages$/u.test(pathname)) {
        if (failure === 'GitLab outage') fixture.native.gitlab.apiOutageStatus = 503;
        else delete fixture.native.gitlab.groups.get(2000)!.members[101];
      }
    });
    try {
      const response = await api(`/api/projects/${project.id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ namespace: { groupId: 2000 }, slug: project.id }) });
      expect(response.status, await response.clone().text()).toBe(202);
      await expect.poll(() => (database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(project.id) as { state: string }).state, { timeout: 20_000, interval: 25 }).not.toBe('pending');
      expect(getProject(database(), project.id)?.metadata.gitlab).toBeUndefined();
      expect(getProject(database(), project.id)?.metadata.gitlabConnect.scaffold).toMatchObject({ state: 'failed', step: 'probe_pages' });
      expect(getWorkspaceProjectByProjectId(database(), project.id)).toMatchObject({ workspaceId: source.workspaceId, createdByWorkspaceMemberId: source.workspaceMemberId });
    } finally { fixture.native.gitlab.apiOutageStatus = null; fixture.native.gitlab.groups.get(2000)!.members[101] = 40; fixture.beforeRepositoryRequest(undefined); }
    expect((await api(`/api/projects/${project.id}/gitlab/status`, target)).status).toBe(403);
    await assertFiles(project.id, source);
    const retry = await api(`/api/projects/${project.id}/gitlab/scaffold/retry`, source, { method: 'POST', body: '{}' });
    expect(retry.status, await retry.clone().text()).toBe(202);
    await settle(project.id);
    expect(getWorkspaceProjectByProjectId(database(), project.id)?.workspaceId).toBe(target.workspaceId);
  }, 60_000);
});
