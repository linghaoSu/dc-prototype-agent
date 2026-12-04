// Product decision 2026-10-29 — in a GitLab-backed TEAM project every active
// workspace member with GitLab Developer+ access works on their OWN line in a
// project someone else created: the daemon's collab status says so (the web
// drives its read-only banner from that answer), and own-line writes (files,
// conversations/runs) land in the member's own clone. Project-level mutations
// (rename / metadata, delete, repository visibility) stay with the creator,
// and a GitLab Reporter is refused own-line writes.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkspaceDirectoryItem } from '@open-design/contracts';
import { closeDatabase, getProject, openDatabase } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { startNativeGitLabRepository } from '../helpers/native-gitlab-repository.js';
import { reserveTestPort } from '../helpers/test-port.js';

let previous: Map<string, string | undefined>, fixture: Awaited<ReturnType<typeof startNativeGitLabRepository>>, started: StartServerResult | undefined;
let scratch: string, origin: string, cookieA: string, cookieB: string, teamA: WorkspaceDirectoryItem, teamB: WorkspaceDirectoryItem;
const database = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
const api = (url: string, item: WorkspaceDirectoryItem, cookie: string, options: RequestInit = {}) => fetch(origin + url, {
  ...options,
  headers: { origin, cookie, 'content-type': 'application/json', 'x-od-workspace-id': item.workspaceId, 'x-od-workspace-member-id': item.workspaceMemberId, ...options.headers },
});
const asA = (url: string, options: RequestInit = {}) => api(url, teamA, cookieA, options);
const asB = (url: string, options: RequestInit = {}) => api(url, teamB, cookieB, options);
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
async function teamProjectByA(): Promise<string> {
  const id = 'own-line-' + randomUUID();
  const response = await asA('/api/projects', { method: 'POST', body: JSON.stringify({ id, name: 'Team project', metadata: { kind: 'prototype' }, gitlab: { namespace: { groupId: 1000 }, slug: id } }) });
  expect(response.status, await response.clone().text()).toBe(202);
  await expect.poll(() => database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(id), { timeout: 20_000, interval: 25 }).toMatchObject({ state: 'ready' });
  return id;
}
const keys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_GITLAB_ALLOW_INSECURE_TEST', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH'] as const;

beforeEach(async () => {
  previous = new Map(keys.map(key => [key, process.env[key]])); for (const key of keys) delete process.env[key];
  scratch = mkdtempSync(path.join(tmpdir(), 'loom-own-line-member-'));
  fixture = await startNativeGitLabRepository(path.join(scratch, 'gitlab'));
  // The identity fixture's groups carry no `visibility`; the scaffold creates
  // the repository with its group's visibility and checks GitLab echoes it.
  (fixture.native.gitlab.groups.get(1000) as unknown as { visibility: string }).visibility = 'private';
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: fixture.native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'cd'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '0', OD_GITLAB_ALLOW_INSECURE_TEST: '1' });
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: scratch }) as StartServerResult;
  const a = await pair(101), b = await pair(202);
  cookieA = a.cookie; cookieB = b.cookie;
  teamA = a.items.find(item => item.workspaceId === 'g1000')!;
  teamB = b.items.find(item => item.workspaceId === 'g1000')!;
  expect(teamA && teamB).toBeTruthy();
}, 60_000);
afterEach(async () => {
  if (started) { const current = started; started = undefined; await Promise.resolve(current.shutdown()); await new Promise<void>(resolve => current.server.close(() => resolve())); closeDatabase(); }
  await fixture?.close(); rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

describe('a Developer member works on their own line in a GitLab team project someone else created', () => {
  it('status grants own-line writing; files and conversations land in the member\'s own clone; project-level changes stay with the creator', async () => {
    const id = await teamProjectByA();

    const status = await asB(`/api/projects/${id}/collab/status`);
    expect(status.status, await status.clone().text()).toBe(200);
    expect(await status.json()).toMatchObject({ ownLineWriter: true });

    const write = await asB(`/api/projects/${id}/files`, { method: 'POST', body: JSON.stringify({ name: 'member.html', content: '<h1>B on own line</h1>' }) });
    expect(write.status, await write.clone().text()).toBe(200);
    const dataDir = process.env.OD_DATA_DIR!;
    expect(readFileSync(path.join(cloneRootFor(dataDir, '202', id).root, 'member.html'), 'utf8')).toContain('B on own line');
    expect(existsSync(path.join(cloneRootFor(dataDir, '101', id).root, 'member.html'))).toBe(false);

    // Chat: the same own-line gate a run start passes.
    const conversation = await asB(`/api/projects/${id}/conversations`, { method: 'POST', body: JSON.stringify({ title: 'B chat' }) });
    expect(conversation.status, await conversation.clone().text()).toBe(200);

    const rename = await asB(`/api/projects/${id}`, { method: 'PATCH', body: JSON.stringify({ name: 'Renamed by B' }) });
    expect(rename.status).toBe(403);
    expect(getProject(database(), id)?.name).toBe('Team project');
    const visibility = await asB(`/api/projects/${id}/gitlab/visibility`, { method: 'PUT', body: JSON.stringify({ visibility: 'internal' }) });
    expect(visibility.status).toBe(403);
    const remove = await asB(`/api/projects/${id}`, { method: 'DELETE' });
    expect(remove.status).toBe(403);
    expect(getProject(database(), id)).toBeTruthy();

    // The creator keeps every project-level action.
    const ownerRename = await asA(`/api/projects/${id}`, { method: 'PATCH', body: JSON.stringify({ name: 'Renamed by A' }) });
    expect(ownerRename.status, await ownerRename.clone().text()).toBe(200);
  }, 60_000);

  it('a GitLab Reporter member stays a viewer: no own-line grant, writes refused', async () => {
    const id = await teamProjectByA();
    fixture.repositories.setGroupMember(1000, 202, 20);

    const status = await asB(`/api/projects/${id}/collab/status`);
    expect(status.status, await status.clone().text()).toBe(200);
    const body = await status.json() as { ownLineWriter?: unknown; readOnlyReason?: unknown; gitlabAccessLevel?: unknown };
    expect(body.ownLineWriter).toBeUndefined();
    // The banner says WHY: the GitLab role is below Developer, and which role it is.
    expect(body).toMatchObject({ readOnlyReason: 'gitlab_role_below_developer', gitlabAccessLevel: 20 });

    const write = await asB(`/api/projects/${id}/files`, { method: 'POST', body: JSON.stringify({ name: 'reporter.html', content: '<h1>nope</h1>' }) });
    expect(write.status).toBe(403);
    expect(existsSync(path.join(cloneRootFor(process.env.OD_DATA_DIR!, '202', id).root, 'reporter.html'))).toBe(false);
    const conversation = await asB(`/api/projects/${id}/conversations`, { method: 'POST', body: JSON.stringify({ title: 'Reporter chat' }) });
    expect(conversation.status).toBe(403);
  }, 60_000);

  // Production 2026-11-04 (infer-prototype): right after the scaffold reports
  // READY, GitLab may not list the creator on the new repository yet. The
  // first sends were refused 403 (and the denial cached 30 s) while the user
  // thought they had been saved. Inside that window an unlisted member is
  // "preparing": 503 GITLAB_PROJECT_PREPARING, re-checked every few seconds, and the status
  // says so, so the web can hold the send until the project is ready.
  it('a just-created project the creator is not yet listed on is preparing, not forbidden; it opens as soon as GitLab lists them', async () => {
    const id = await teamProjectByA();
    fixture.repositories.setGroupMember(1000, 101, 0);

    const status = await asA(`/api/projects/${id}/collab/status`);
    expect(await status.json()).toMatchObject({ readOnlyReason: 'repository_preparing' });
    const conversation = await asA(`/api/projects/${id}/conversations`, { method: 'POST', body: JSON.stringify({ title: 'Early chat' }) });
    expect(conversation.status).toBe(503);
    expect(await conversation.json()).toMatchObject({ error: { code: 'GITLAB_PROJECT_PREPARING', retryable: true } });

    fixture.repositories.setGroupMember(1000, 101, 50);
    // A denied level is re-read at most every few seconds (hub reveals are
    // rate-limited); until then the answer stays "preparing", never 403.
    let again = await asA(`/api/projects/${id}/conversations`, { method: 'POST', body: JSON.stringify({ title: 'Early chat' }) });
    for (let i = 0; again.status === 503 && i < 20; i += 1) {
      expect(await again.json()).toMatchObject({ error: { code: 'GITLAB_PROJECT_PREPARING' } });
      await new Promise((resolve) => setTimeout(resolve, 500));
      again = await asA(`/api/projects/${id}/conversations`, { method: 'POST', body: JSON.stringify({ title: 'Early chat' }) });
    }
    expect(again.status, await again.clone().text()).toBe(200);
    expect(await (await asA(`/api/projects/${id}/collab/status`)).json()).toMatchObject({ ownLineWriter: true });
  }, 60_000);
});
