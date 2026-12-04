import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { GitLabRepositoryPreview, ProjectHistoryResponse, WorkspaceDirectoryItem } from '@open-design/contracts';
import { closeDatabase, deleteProject, getProject, getWorkspaceProjectByProjectId, openDatabase, updateWorkspaceProject } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { startNativeGitLabRepository } from '../helpers/native-gitlab-repository.js';
import { loginViaHttp } from '../helpers/native-gitlab-hub.js';
import { projectResourceIdFor } from '../../src/integrations/native-hub-team-projects.js';
import { PROJECT_HISTORY_GITIGNORE_V1, PROJECT_HISTORY_GITATTRIBUTES_V1 } from '../../src/services/project-history/repo.js';
import { reserveTestPort } from '../helpers/test-port.js';
let previous: Map<string, string | undefined>, fixture: Awaited<ReturnType<typeof startNativeGitLabRepository>>, started: StartServerResult | undefined;
let scratch: string, origin: string, cookie: string, source: WorkspaceDirectoryItem, target: WorkspaceDirectoryItem, groupSource: WorkspaceDirectoryItem;
let releaseRequest: (() => void) | undefined;
const createdProjects = new Set<string>();
const database = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
const headers = (item: WorkspaceDirectoryItem) => ({ origin, cookie, 'content-type': 'application/json', 'x-od-workspace-id': item.workspaceId, 'x-od-workspace-member-id': item.workspaceMemberId });
const api = (url: string, item = source, options: RequestInit = {}) => fetch(origin + url, { ...options, headers: { ...headers(item), ...options.headers } });
const post = (url: string, body: unknown, item = source) => api(url, item, { method: 'POST', body: JSON.stringify(body) });
const row = (id: string) => database().prepare('SELECT state,step,attempt,last_error_code,input_json FROM project_gitlab_scaffold WHERE project_id = ?').get(id) as { state: string; step: string; attempt: number; last_error_code: string | null; input_json: string } | undefined;
async function save(id: string, revision: number, item = source) {
  const prior = (await (await api(`/api/projects/${id}/history`, item)).json() as ProjectHistoryResponse).current;
  expect((await post(`/api/projects/${id}/files`, { name: 'local.html', content: `<h1>local ${revision}</h1>`, versionSource: 'manual' }, item)).status).toBe(200);
  await expect.poll(async () => {
    const response = await api(`/api/projects/${id}/history`, item);
    expect(response.status).toBe(200);
    const history = await response.json() as ProjectHistoryResponse;
    return history.current && history.current !== prior && history.versions.some(v => v.versionId === history.current && v.kind === 'edit') ? history.current : null;
  }, { timeout: 8000, interval: 50 }).not.toBeNull();
  return (await (await api(`/api/projects/${id}/history`, item)).json() as ProjectHistoryResponse).current!;
}
async function localProject(item = source) {
  const id = 'associate-' + randomUUID();
  createdProjects.add(id);
  const response = await post('/api/projects', { id, name: 'Native association', metadata: { kind: 'prototype' } }, item);
  expect(response.status, await response.clone().text()).toBe(200);
  const head = await save(id, 1, item);
  return { id, head };
}
async function remoteProject(seed: Record<string, string> | null = { 'remote.html': '<h1>remote</h1>' }) {
  const pathWithNamespace = `platform/existing-${randomUUID()}`;
  const project = await fixture.repositories.createProject({ pathWithNamespace, groupId: 2000, creatorId: 101,
    ...(seed ? { seed: { '.gitignore': PROJECT_HISTORY_GITIGNORE_V1, '.gitattributes': PROJECT_HISTORY_GITATTRIBUTES_V1, ...seed } } : {}) });
  return { ...project, pathWithNamespace };
}
async function inspect(id: string, repositoryId: number, item = source) {
  const response = await post(`/api/projects/${id}/gitlab/connect/preview`, { repositoryId }, item);
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as GitLabRepositoryPreview;
}
async function confirm(id: string, preview: GitLabRepositoryPreview, item = source) {
  return post(`/api/projects/${id}/gitlab/connect`, { repositoryId: preview.repository.repositoryId,
    expectedLocalVersionId: preview.source.priorVersionId, expectedRemoteVersionId: preview.remoteVersionId }, item);
}
function holdRepositoryRequest(predicate: (method: string, pathname: string) => boolean) {
  let reached!: () => void; const held = new Promise<void>(resolve => { reached = resolve; });
  const released = new Promise<void>(resolve => { releaseRequest = resolve; }); let once = false;
  fixture.beforeRepositoryRequest(async (method, pathname) => { if (!once && predicate(method, pathname)) { once = true; reached(); await released; } });
  return { held, release() { releaseRequest?.(); releaseRequest = undefined; fixture.beforeRepositoryRequest(undefined); } };
}

beforeEach(async () => {
  previous = new Map(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  scratch = mkdtempSync(path.join(tmpdir(), 'loom-associate-'));
  fixture = await startNativeGitLabRepository(path.join(scratch, 'gitlab'));
  // This lifecycle test exercises the real lease budget over elapsed wall time.
  // The shared Hub fixture's fixed clock is intended for expiry tests.
  Object.defineProperty(fixture.native.clock, 'now', { get: () => new Date(), configurable: true });
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: fixture.native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'cd'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '0', OD_GITLAB_ALLOW_INSECURE_TEST: '1', OD_RESOURCE_TRANSPORT: 'hub', OD_TEAM_PROJECTS_TRANSPORT: 'hub' });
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
  groupSource = items.find(item => item.workspaceId === 'g1000')!;
}, 60_000);

const keys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_GITLAB_ALLOW_INSECURE_TEST', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH', 'OD_RESOURCE_TRANSPORT', 'OD_TEAM_PROJECTS_TRANSPORT'] as const;

it('native preview refuses empty repositories, foreign CI and file conflicts without promoting or writing either remote', async () => {
  const local = await localProject();
  const empty = await remoteProject(null), custom = await remoteProject({ '.gitlab-ci.yml': 'custom:\n  script: preserve-me\n' }), conflict = await remoteProject({ 'local.html': '<h1>remote winner forbidden</h1>' });
  const emptyCheck = await inspect(local.id, empty.id);
  expect(emptyCheck).toMatchObject({ canAssociate: false, blockers: expect.arrayContaining(['empty_repository']) });
  const customCheck = await inspect(local.id, custom.id);
  expect(customCheck).toMatchObject({ canAssociate: false, blockers: ['unsupported_ci'] });
  const conflicting = await inspect(local.id, conflict.id);
  expect(conflicting).toMatchObject({ canAssociate: false, counts: { conflicts: 1 }, conflicts: [{ path: 'local.html', reason: 'content' }] });
  const rejected = await confirm(local.id, customCheck);
  expect(rejected.status).toBe(409); expect(await rejected.json()).toMatchObject({ error: { code: 'GITLAB_ASSOCIATION_UNSUPPORTED' } });
  expect(getProject(database(), local.id)?.metadata.gitlabConnect).toBeUndefined();
  expect(getProject(database(), local.id)?.metadata.gitlab).toBeUndefined(); expect(row(local.id)).toBeUndefined();
  expect(existsSync(cloneRootFor(process.env.OD_DATA_DIR!, '101', local.id).root)).toBe(false);
  expect(fixture.repositories.pushedRefspecs).toEqual([]);
  expect(fixture.repositories.requestLog.filter(r => r.path.startsWith('/api/v4/') && r.method !== 'GET')).toEqual([]);
}, 60_000);
it('native remote REF_MOVED stays failed under sealed retry and explicit new preview reseals the same row', async () => {
  const local = await localProject(), remote = await remoteProject();
  const prior = await inspect(local.id, remote.id); expect(prior.canAssociate).toBe(true);
  const barrier = holdRepositoryRequest((method, pathname) => method === 'POST' && pathname === `/${remote.pathWithNamespace}.git/git-receive-pack`);
  const accepted = await confirm(local.id, prior); expect(accepted.status, await accepted.clone().text()).toBe(202);
  await barrier.held;
  expect(row(local.id)).toMatchObject({ state: 'pending', step: 'prepare_work_line', attempt: 1 });
  const advanced = await fixture.repositories.seedCommit(remote.pathWithNamespace, 'main', { 'late.html': '<h1>remote advanced</h1>' });
  barrier.release();
  await expect.poll(() => row(local.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'failed', last_error_code: 'GITLAB_ASSOCIATION_REF_MOVED', attempt: 1 });
  expect(getProject(database(), local.id)?.metadata.gitlab).toBeUndefined();
  expect(getWorkspaceProjectByProjectId(database(), local.id)?.workspaceId).toBe(source.workspaceId);
  const originalInput = row(local.id)!.input_json;
  const retry = await post(`/api/projects/${local.id}/gitlab/scaffold/retry`, {});
  expect(retry.status, await retry.clone().text()).toBe(409); expect(await retry.json()).toMatchObject({ error: { code: 'GITLAB_ASSOCIATION_REF_MOVED' } });
  expect(row(local.id)).toMatchObject({ state: 'failed', attempt: 1, input_json: originalInput });
  const checked = await inspect(local.id, remote.id);
  expect(checked).toMatchObject({ canAssociate: true, source: { priorVersionId: local.head }, remoteVersionId: advanced });
  expect(checked.ownBranch).not.toBe(prior.ownBranch);
  const resealed = await confirm(local.id, checked); expect(resealed.status, await resealed.clone().text()).toBe(202);
  await expect.poll(() => row(local.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'ready', attempt: 2, last_error_code: null });
  expect((await api(`/api/projects/${local.id}/gitlab/status`)).status).toBe(403);
  expect((await api(`/api/projects/${local.id}/gitlab/status`, target)).status).toBe(200);
  expect(fixture.repositories.headOf(remote.pathWithNamespace, 'refs/heads/main')).toBe(advanced);
  expect(fixture.repositories.pushedRefspecs.map(r => r.ref)).toEqual(['refs/heads/' + prior.ownBranch, 'refs/heads/' + checked.ownBranch]);
  const prepared = fixture.repositories.headOf(remote.pathWithNamespace, 'refs/heads/' + checked.ownBranch);
  const git = (args: string[]) => execFileSync('git', args, { cwd: remote.bareDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  expect(git(['rev-parse', prepared + '^1'])).toBe(local.head); expect(git(['rev-parse', prepared + '^2'])).toBe(advanced);
  expect(fixture.repositories.requestLog.filter(r => r.path.startsWith('/api/v4/') && r.method !== 'GET')).toEqual([]);
}, 60_000);
it('native source version movement after acceptance fails without remote writes; stale confirmation cannot reseal it', async () => {
  const local = await localProject(), remote = await remoteProject(), checked = await inspect(local.id, remote.id);
  const barrier = holdRepositoryRequest((method, pathname) => method === 'GET' && pathname === `/api/v4/projects/${remote.id}/repository/branches/main` && Boolean(getProject(database(), local.id)?.metadata.gitlabConnect));
  const accepted = await confirm(local.id, checked); expect(accepted.status).toBe(202);
  await barrier.held;
  const advanced = await save(local.id, 2);
  barrier.release();
  await expect.poll(() => row(local.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'failed', last_error_code: 'GITLAB_ASSOCIATION_REF_MOVED' });
  expect(fixture.repositories.pushedRefspecs).toEqual([]);
  expect(getProject(database(), local.id)?.metadata.gitlab).toBeUndefined();
  const retry = await post(`/api/projects/${local.id}/gitlab/scaffold/retry`, {});
  expect(retry.status).toBe(409); expect(await retry.json()).toMatchObject({ error: { code: 'GITLAB_ASSOCIATION_REF_MOVED' } });
  const stale = await confirm(local.id, checked); expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: 'GITLAB_ASSOCIATION_REF_MOVED' } });
  const fresh = await inspect(local.id, remote.id); expect(fresh.source.priorVersionId).toBe(advanced);
  const acceptedFresh = await confirm(local.id, fresh); expect(acceptedFresh.status).toBe(202);
  await expect.poll(() => row(local.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'ready', attempt: 2 });
  expect(fixture.repositories.pushedRefspecs.map(r => r.ref)).toEqual(['refs/heads/' + fresh.ownBranch]);
}, 60_000);

it('native repository access revoked between acceptance and push leaves source authority intact and never becomes READY', async () => {
  const local = await localProject(), remote = await remoteProject(), checked = await inspect(local.id, remote.id);
  const barrier = holdRepositoryRequest((method, pathname) => method === 'GET' && pathname === `/api/v4/projects/${remote.id}` && Boolean(getProject(database(), local.id)?.metadata.gitlabConnect));
  expect((await confirm(local.id, checked)).status).toBe(202); await barrier.held;
  fixture.repositories.setGroupMember(2000, 101, 10); barrier.release();
  await expect.poll(() => row(local.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'failed', last_error_code: 'GITLAB_FORBIDDEN' });
  expect(getProject(database(), local.id)?.metadata.gitlab).toBeUndefined();
  expect(getWorkspaceProjectByProjectId(database(), local.id)?.workspaceId).toBe(source.workspaceId);
  expect((await api(`/api/projects/${local.id}/files`)).status).toBe(200);
  expect(fixture.repositories.pushedRefspecs).toEqual([]);
}, 60_000);

it('prelaunch shared project is rejected instead of being migrated into GitLab', async () => {
  const local = await localProject(groupSource), remote = await remoteProject();
  // Seed the retired prelaunch shape only far enough for the source-authority
  // check to recognize it. Connect must fail before a scaffold row or push.
  const login = await loginViaHttp(fixture.native, 101);
  const hubHeaders = { authorization: `Bearer ${login.controlKey}`, 'x-design-loom-workspace-id': groupSource.workspaceId };
  const resourceId = projectResourceIdFor(local.id, { teamId: groupSource.workspaceId, memberId: groupSource.workspaceMemberId, role: groupSource.role, lifecycleState: groupSource.lifecycleState });
  const content = '<h1>prelaunch shared project</h1>';
  const sha256 = createHash('sha256').update(content).digest('hex');
  expect((await fetch(`${fixture.native.hubUrl}/api/v1/blobs/${sha256}`, { method: 'PUT', headers: { ...hubHeaders, 'content-type': 'application/octet-stream' }, body: Buffer.from(content) })).status).toBe(201);
  const published = await fetch(`${fixture.native.hubUrl}/api/v1/resources/project/${resourceId}/versions`, { method: 'POST', headers: { ...hubHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ manifest: [{ path: 'local.html', sha256, size: Buffer.byteLength(content), mode: 0o644 }], expectedVersion: 0, metadata: { projectId: local.id } }) });
  expect(published.status, await published.clone().text()).toBe(201);
  const versionId = (await published.json() as { versionId: string }).versionId;
  const catalog = await fetch(`${fixture.native.hubUrl}/api/v1/team-projects/${local.id}`, { method: 'PUT', headers: { ...hubHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ resourceId, displayName: 'Prelaunch shared project', syncState: 'synced', lastSyncedVersionId: versionId }) });
  expect(catalog.status, await catalog.clone().text()).toBe(200);
  expect(await catalog.json()).toMatchObject({ ownerMemberId: groupSource.workspaceMemberId, publishedVersionId: versionId });
  updateWorkspaceProject(database(), groupSource.workspaceId, local.id, { visibility: 'team', resourceHubResourceId: resourceId, syncState: 'synced', cloudTombstonedAt: null });
  const preview = await post(`/api/projects/${local.id}/gitlab/connect/preview`, { repositoryId: remote.id }, groupSource);
  expect(preview.status, await preview.clone().text()).toBe(409);
  expect(await preview.json()).toMatchObject({ error: { code: 'GITLAB_CONNECT_HISTORY_INVALID', details: { reason: 'prelaunch-shared-project' } } });
  const confirmation = await post(`/api/projects/${local.id}/gitlab/connect`, { repositoryId: remote.id, expectedLocalVersionId: local.head, expectedRemoteVersionId: fixture.repositories.headOf(remote.pathWithNamespace, 'refs/heads/main') }, groupSource);
  expect(confirmation.status).toBe(409);
  expect(await confirmation.json()).toMatchObject({ error: { code: 'GITLAB_CONNECT_HISTORY_INVALID', details: { reason: 'prelaunch-shared-project' } } });
  expect(getProject(database(), local.id)?.metadata.gitlab).toBeUndefined(); expect(row(local.id)).toBeUndefined();
  expect(fixture.repositories.pushedRefspecs).toEqual([]);
}, 60_000);
it('native failed prepared push survives daemon restart and sealed retry publishes the exact object once', async () => {
  const local = await localProject(), remote = await remoteProject(), checked = await inspect(local.id, remote.id);
  let rejected = false;
  fixture.beforeRepositoryRequest((method, pathname) => {
    if (!rejected && method === 'POST' && pathname === `/${remote.pathWithNamespace}.git/git-receive-pack`) { rejected = true; throw new Error('external receive-pack unavailable'); }
  });
  expect((await confirm(local.id, checked)).status).toBe(202);
  await expect.poll(() => row(local.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'failed', step: 'prepare_work_line', attempt: 1 });
  expect(rejected).toBe(true); expect(fixture.repositories.pushedRefspecs).toEqual([]);
  const sealed = JSON.parse(row(local.id)!.input_json) as { association: { preparedVersionId: string; localVersionId: string; remoteVersionId: string; ownRef: string } };
  expect(sealed.association.preparedVersionId).toMatch(/^[0-9a-f]{40}$/u);
  fixture.beforeRepositoryRequest(undefined);
  const current = started!; started = undefined;
  await Promise.resolve(current.shutdown()); await new Promise<void>(resolve => current.server.close(() => resolve())); closeDatabase();
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: scratch }) as StartServerResult;
  expect(JSON.parse(row(local.id)!.input_json)).toEqual(sealed);
  const retry = await post(`/api/projects/${local.id}/gitlab/scaffold/retry`, {});
  expect(retry.status, await retry.clone().text()).toBe(202);
  await expect.poll(() => row(local.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'ready', attempt: 2 });
  expect(fixture.repositories.headOf(remote.pathWithNamespace, sealed.association.ownRef)).toBe(sealed.association.preparedVersionId);
  expect(fixture.repositories.headOf(remote.pathWithNamespace, 'refs/heads/main')).toBe(checked.remoteVersionId);
  expect(fixture.repositories.pushedRefspecs.map(r => r.ref)).toEqual([sealed.association.ownRef]);
  expect((await api(`/api/projects/${local.id}/gitlab/status`, target)).status).toBe(200);
}, 60_000);
it('native concurrent confirmations reserve one repository for exactly one source project', async () => {
  const first = await localProject(), second = await localProject(), remote = await remoteProject();
  const a = await inspect(first.id, remote.id), b = await inspect(second.id, remote.id);
  let arrived = 0, both!: () => void;
  const held = new Promise<void>(resolve => { both = resolve; });
  const released = new Promise<void>(resolve => { releaseRequest = resolve; });
  fixture.beforeRepositoryRequest(async (method, pathname) => {
    if (method === 'GET' && pathname === `/api/v4/projects/${remote.id}` && arrived < 2) {
      arrived += 1; if (arrived === 2) both(); await released;
    }
  });
  const requests = [confirm(first.id, a), confirm(second.id, b)];
  await held; releaseRequest!(); releaseRequest = undefined; fixture.beforeRepositoryRequest(undefined);
  const responses = await Promise.all(requests);
  expect(responses.map(r => r.status).sort()).toEqual([202, 409]);
  const refused = responses.find(r => r.status === 409)!;
  expect(await refused.json()).toMatchObject({ error: { code: 'GITLAB_REPOSITORY_ALREADY_LINKED' } });
  const winner = responses[0]!.status === 202 ? first : second, loser = winner === first ? second : first;
  expect(getProject(database(), loser.id)?.metadata.gitlabConnect).toBeUndefined(); expect(row(loser.id)).toBeUndefined();
  await expect.poll(() => row(winner.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'ready' });
  expect(fixture.repositories.pushedRefspecs).toHaveLength(1);
}, 60_000);
it('native own line created between head check and push advertisement is never advanced even from an ancestor', async () => {
  const local = await localProject(), remote = await remoteProject(), checked = await inspect(local.id, remote.id);
  let advertisements = 0, occupied = false;
  const ownRef = 'refs/heads/' + checked.ownBranch;
  fixture.beforeRepositoryRequest((method, pathname) => {
    if (method === 'GET' && pathname === `/${remote.pathWithNamespace}.git/info/refs` && row(local.id)?.step === 'prepare_work_line') {
      advertisements += 1;
      // Each git child first receives an anonymous 401, then retries with
      // askpass. The fourth request is push's authenticated advertisement,
      // after the first child's ls-remote observed an absent work line.
      if (advertisements === 4) {
        execFileSync('git', ['update-ref', ownRef, checked.remoteVersionId!, '0'.repeat(40)], { cwd: remote.bareDir, stdio: ['pipe', 'pipe', 'pipe'] });
        occupied = true;
      }
    }
  });
  expect((await confirm(local.id, checked)).status).toBe(202);
  await expect.poll(() => row(local.id)?.state, { timeout: 20000, interval: 50 }).not.toBe('pending');
  expect(occupied).toBe(true);
  expect(row(local.id)).toMatchObject({ state: 'failed', last_error_code: 'GITLAB_ASSOCIATION_REF_MOVED' });
  expect(fixture.repositories.headOf(remote.pathWithNamespace, ownRef)).toBe(checked.remoteVersionId);
  expect(fixture.repositories.headOf(remote.pathWithNamespace, 'refs/heads/main')).toBe(checked.remoteVersionId);
  expect(getProject(database(), local.id)?.metadata.gitlab).toBeUndefined();
}, 60_000);
afterEach(async () => {
  releaseRequest?.(); releaseRequest = undefined;
  fixture?.beforeRepositoryRequest(undefined);
  if (started) {
    const current = started; started = undefined;
    await Promise.resolve(current.shutdown());
    await new Promise<void>(resolve => current.server.close(() => resolve()));
    // The imported server resolves one data root per test module. Only rows
    // created by this case are removed; fresh external fixtures reuse numeric IDs.
    for (const id of createdProjects) deleteProject(database(), id);
    createdProjects.clear();
    closeDatabase();
  }
  await fixture?.close();
  rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);
it('R3a native Hub/OAuth association preserves both graphs, pending source and READY target authority', async () => {
  const id = 'associate-' + randomUUID();
  createdProjects.add(id);
  const create = await api('/api/projects', source, { method: 'POST', body: JSON.stringify({ id, name: 'Native association', metadata: { kind: 'prototype' } }) });
  expect(create.status, await create.clone().text()).toBe(200);
  const local: string[] = [];
  for (let i = 1; i <= 2; i += 1) {
    expect((await api(`/api/projects/${id}/files`, source, { method: 'POST', body: JSON.stringify({ name: 'local.html', content: `<h1>local ${i}</h1>`, versionSource: 'manual' }) })).status).toBe(200);
    await expect.poll(async () => {
      const history = await api(`/api/projects/${id}/history`, source);
      const body = await history.json() as { current: string | null; versions: Array<{ versionId: string; kind: string }> };
      return body.current && body.current !== local.at(-1) && body.versions.some(v => v.versionId === body.current && v.kind === 'edit') ? body.current : null;
    }, { timeout: 8000, interval: 50 }).not.toBeNull();
    local.push((await (await api(`/api/projects/${id}/history`, source)).json() as { current: string }).current);
  }
  const remote = await fixture.repositories.createProject({ pathWithNamespace: 'platform/existing', groupId: 2000, creatorId: 101, seed: { 'remote.html': '<h1>remote</h1>', '.gitignore': PROJECT_HISTORY_GITIGNORE_V1, '.gitattributes': PROJECT_HISTORY_GITATTRIBUTES_V1 } });
  const remoteInitial = fixture.repositories.headOf('platform/existing', 'refs/heads/main');
  const remoteHead = await fixture.repositories.seedCommit('platform/existing', 'main', { 'other.html': '<h1>other</h1>' });
  const list = await api(`/api/projects/${id}/gitlab/repositories?groupId=2000&search=exist`);
  expect(list.status, await list.clone().text()).toBe(200);
  expect((await list.json() as { items: Array<{ repositoryId: number }> }).items.map(r => r.repositoryId)).toEqual([remote.id]);
  const preview = await api(`/api/projects/${id}/gitlab/connect/preview`, source, { method: 'POST', body: JSON.stringify({ repositoryId: remote.id }) });
  expect(preview.status, await preview.clone().text()).toBe(200);
  const checked = await preview.json() as { canAssociate: boolean; ownBranch: string; source: { priorVersionId: string }; remoteVersionId: string; destination: { workspaceId: string; workspaceMemberId: string } };
  expect(checked).toMatchObject({ canAssociate: true, source: { priorVersionId: local[1] }, remoteVersionId: remoteHead, destination: { workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId } });
  expect(getProject(database(), id)?.metadata.gitlabConnect).toBeUndefined();
  expect(existsSync(cloneRootFor(process.env.OD_DATA_DIR!, '101', id).root)).toBe(false);
  let reached!: () => void; const held = new Promise<void>(resolve => { reached = resolve; });
  const released = new Promise<void>(resolve => { releaseRequest = resolve; });
  fixture.beforeRepositoryRequest(async (method, pathname) => { if (method === 'GET' && pathname === `/api/v4/projects/${remote.id}/repository/branches/main` && getProject(database(), id)?.metadata.gitlabConnect) { reached(); await released; } });
  const connected = await api(`/api/projects/${id}/gitlab/connect`, source, { method: 'POST', body: JSON.stringify({ repositoryId: remote.id, expectedLocalVersionId: checked.source.priorVersionId, expectedRemoteVersionId: checked.remoteVersionId }) });
  expect(connected.status, await connected.clone().text()).toBe(202);
  await held;
  expect(getProject(database(), id)?.metadata.gitlab).toBeUndefined();
  expect(getWorkspaceProjectByProjectId(database(), id)?.workspaceId).toBe(source.workspaceId);
  const pending = await api(`/api/projects/${id}/gitlab/status`, source);
  expect(pending.status).toBe(200); expect(await pending.json()).toMatchObject({ projectId: id, scaffold: { state: 'pending', step: 'inspect_repo' } });
  releaseRequest!(); releaseRequest = undefined; fixture.beforeRepositoryRequest(undefined);
  await expect.poll(() => database().prepare('SELECT state,last_error_code FROM project_gitlab_scaffold WHERE project_id = ?').get(id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'ready', last_error_code: null });
  expect((await api(`/api/projects/${id}/gitlab/status`, source)).status).toBe(403);
  const ready = await api(`/api/projects/${id}/gitlab/status`, target); expect(ready.status, await ready.clone().text()).toBe(200);
  expect(await ready.json()).toMatchObject({ projectId: id, gitlab: { projectId: remote.id }, scaffold: { state: 'ready' } });
  expect(getWorkspaceProjectByProjectId(database(), id)?.workspaceId).toBe(target.workspaceId);
  const ownRef = 'refs/heads/' + checked.ownBranch, ownHead = fixture.repositories.headOf('platform/existing', ownRef);
  expect(fixture.repositories.headOf('platform/existing', 'refs/heads/main')).toBe(remoteHead);
  const bareGit = (args: string[]) => execFileSync('git', args, { cwd: remote.bareDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  expect(bareGit(['rev-parse', ownHead + '^1'])).toBe(local[1]); expect(bareGit(['rev-parse', ownHead + '^2'])).toBe(remoteHead);
  for (const sha of [...local, remoteInitial, remoteHead]) expect(() => bareGit(['merge-base', '--is-ancestor', sha, ownHead])).not.toThrow();
  const history = await api(`/api/projects/${id}/history`, target); expect(history.status).toBe(200);
  expect((await history.json() as { versions: Array<{ versionId: string }> }).versions.map(v => v.versionId)).toEqual(expect.arrayContaining(local));
  expect(fixture.repositories.pushedRefspecs.map(r => r.ref)).toEqual([ownRef]);
  expect(fixture.repositories.requestLog.filter(r => r.path.startsWith('/api/v4/') && r.method !== 'GET')).toHaveLength(0);
  // Existing cached clone is not authority after GitLab membership disappears.
  fixture.repositories.setGroupMember(2000, 101, 10);
  expect((await api(`/api/projects/${id}/files`, target)).status).toBe(403);
  expect((await api(`/api/projects/${id}/history`, target)).status).toBe(403);
}, 60_000);
it('native associated history preserves lease retry facts', async () => {
  const local = await localProject(), remote = await remoteProject(), checked = await inspect(local.id, remote.id);
  expect((await confirm(local.id, checked)).status).toBe(202);
  await expect.poll(() => row(local.id), { timeout: 20000, interval: 50 }).toMatchObject({ state: 'ready' });
  const login = await loginViaHttp(fixture.native, 101);
  // Consume the real, unchanged per-user Hub burst budget through its protocol.
  // Successful reveal bodies contain credentials and are discarded unread.
  const responses = await Promise.all(Array.from({ length: 15 }, () => fetch(`${fixture.native.hubUrl}/api/v1/me/secrets/reveal`, { method: 'POST', headers: { authorization: `Bearer ${login.runtimeKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'gitlab', daemonInstanceId: 'r3-history-budget-proof', operation: 'api', projectId: local.id } }) })));
  let upstreamLimited = false;
  for (const response of responses) {
    if (response.status === 429) { upstreamLimited = true; expect(await response.json()).toMatchObject({ error: 'rate_limited', retryAfterSec: expect.any(Number) }); }
    else { expect(response.status).toBe(200); await response.body?.cancel(); }
  }
  expect(upstreamLimited).toBe(true);
  const limited = await api(`/api/projects/${local.id}/history`, target);
  expect(limited.status).toBe(429);
  const body = await limited.json() as { error: { code: string; message: string; details?: { retryAfterSec?: number; retryable?: boolean } } };
  expect(body).toMatchObject({ error: { code: 'GITLAB_LEASE_RATE_LIMITED', message: expect.stringMatching(/^Too many GitLab requests\. Wait [0-9]+ seconds, then refresh and retry\.$/u), details: { retryable: true, retryAfterSec: expect.any(Number) } } });
  expect(body.error.details!.retryAfterSec).toBeGreaterThan(0); expect(body.error.details!.retryAfterSec).toBeLessThanOrEqual(60);
  expect(Object.keys(body.error.details!).sort()).toEqual(['retryAfterSec', 'retryable']);
  expect(body.error.message).toBe(`Too many GitLab requests. Wait ${body.error.details!.retryAfterSec} seconds, then refresh and retry.`);
  expect(getProject(database(), local.id)?.metadata.gitlab?.projectId).toBe(remote.id);
  expect(row(local.id)).toMatchObject({ state: 'ready' });
}, 60_000);
