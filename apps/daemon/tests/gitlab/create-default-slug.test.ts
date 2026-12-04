// Home hero create (2026-10-29): a team project created WITHOUT a repo name gets
// one derived from the project name, and a derived name that is already taken in
// the destination group is suffixed (`-2`, `-3`, …) instead of failing the
// scaffold. A repo name the user chose stays exact: a collision still fails.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkspaceDirectoryItem } from '@open-design/contracts';
import { closeDatabase, getProject, openDatabase } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { startNativeGitLabRepository } from '../helpers/native-gitlab-repository.js';
import { reserveTestPort } from '../helpers/test-port.js';

let previous: Map<string, string | undefined>, fixture: Awaited<ReturnType<typeof startNativeGitLabRepository>>, started: StartServerResult | undefined;
let scratch: string, origin: string, cookie: string, team: WorkspaceDirectoryItem;
const database = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
const api = (url: string, options: RequestInit = {}) => fetch(origin + url, {
  ...options,
  headers: { origin, cookie, 'content-type': 'application/json', 'x-od-workspace-id': team.workspaceId, 'x-od-workspace-member-id': team.workspaceMemberId, ...options.headers },
});
const keys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_GITLAB_ALLOW_INSECURE_TEST', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH'] as const;

async function createTeamProject(name: string, slug?: string): Promise<{ id: string; state: string; code: string | null; path: string | null }> {
  const id = 'slug-' + randomUUID();
  const response = await api('/api/projects', { method: 'POST', body: JSON.stringify({ id, name, metadata: { kind: 'prototype' }, gitlab: { namespace: { groupId: 1000 }, ...(slug ? { slug } : {}) } }) });
  expect(response.status, await response.clone().text()).toBe(202);
  await expect.poll(() => (database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(id) as { state?: string } | undefined)?.state, { timeout: 20_000, interval: 25 }).toMatch(/^(ready|failed)$/u);
  const row = database().prepare('SELECT state, last_error_code AS code FROM project_gitlab_scaffold WHERE project_id = ?').get(id) as { state: string; code: string | null };
  const gitlab = (getProject(database(), id)?.metadata as { gitlab?: { pathWithNamespace?: string } } | undefined)?.gitlab;
  return { id, state: row.state, code: row.code, path: gitlab?.pathWithNamespace || null };
}

beforeEach(async () => {
  previous = new Map(keys.map(key => [key, process.env[key]])); for (const key of keys) delete process.env[key];
  scratch = mkdtempSync(path.join(tmpdir(), 'loom-default-slug-'));
  fixture = await startNativeGitLabRepository(path.join(scratch, 'gitlab'));
  (fixture.native.gitlab.groups.get(1000) as unknown as { visibility: string }).visibility = 'private';
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: fixture.native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'cd'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '0', OD_GITLAB_ALLOW_INSECURE_TEST: '1' });
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: scratch }) as StartServerResult;
  const begin = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  const login = await begin.json() as { loginId: string; userCode: string };
  fixture.native.gitlab.approve(login.userCode, 101);
  const done = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
  expect(done.status, await done.clone().text()).toBe(200);
  cookie = 'od_session=' + (await done.json() as { session: { cookieValue: string } }).session.cookieValue;
  const directory = await fetch(origin + '/api/workspace/directory', { headers: { origin, cookie } });
  team = (await directory.json() as { items: WorkspaceDirectoryItem[] }).items.find(item => item.workspaceId === 'g1000')!;
  expect(team).toBeTruthy();
}, 60_000);
afterEach(async () => {
  if (started) { const current = started; started = undefined; await Promise.resolve(current.shutdown()); await new Promise<void>(resolve => current.server.close(() => resolve())); closeDatabase(); }
  await fixture?.close(); rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

describe('POST /api/projects gitlab create without a repo name', () => {
  it('derives the repo name from the project name', async () => {
    const first = await createTeamProject('Landing Page');
    expect(first, JSON.stringify(first)).toMatchObject({ state: 'ready' });
    expect(first.path).toBe('design/landing-page');
  }, 90_000);

  it('suffixes a derived repo name past every path the group already has', async () => {
    // Someone else's repositories already hold the plain name and its first suffix.
    await fixture.repositories.createProject({ pathWithNamespace: 'design/landing-page', groupId: 1000, creatorId: 202, seed: { 'README.md': 'theirs' } });
    await fixture.repositories.createProject({ pathWithNamespace: 'design/landing-page-2', groupId: 1000, creatorId: 202, seed: { 'README.md': 'theirs' } });
    const created = await createTeamProject('Landing Page');
    expect(created, JSON.stringify(created)).toMatchObject({ state: 'ready', path: 'design/landing-page-3' });
  }, 90_000);

  it('keeps a repo name the user chose exact: a taken one fails instead of being renamed', async () => {
    const first = await createTeamProject('Pricing', 'pricing');
    expect(first.state).toBe('ready');
    const clash = await createTeamProject('Pricing again', 'pricing');
    expect(clash).toMatchObject({ state: 'failed', code: 'GITLAB_PROJECT_EXISTS' });
  }, 90_000);
});
