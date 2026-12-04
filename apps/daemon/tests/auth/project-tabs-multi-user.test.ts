// Open tabs follow the PERSON on a multi-user daemon: each signed-in user has
// their own open-tab set per project, keyed by the verified principal (never
// by anything the client sends). A teammate who can only read the project
// still saves their own tabs (the PUT used to need write access and drew a 403
// on every open), and the old project-shared list — every teammate's tabs
// mixed together — is never handed to anyone. Exercised against a real
// multi-user `startServer` with the in-process fake hub (same harness shape as
// project-flow-team-sharing).

import { type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase, setTabs, updateWorkspaceProject } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { personalRowFor, startFakeHub, type DirectoryRow, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

const ENV_KEYS = [
  'OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY',
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_BIND_HOST',
  'OD_DISABLE_API_AUTH', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT',
] as const;
const previousEnv = new Map<string, string | undefined>();
const teamRow = (memberId: string, role: DirectoryRow['role'], gitlabAccessLevel: DirectoryRow['gitlabAccessLevel']): DirectoryRow => ({
  workspaceId: 'team-t', workspaceName: 'Team T', workspaceType: 'team', workspaceMemberId: memberId,
  role, gitlabAccessLevel, memberStatus: 'active', lifecycleState: 'active',
});

type TabsBody = { tabs: string[]; active: string | null; hasSavedState?: boolean };

let hub: FakeHub, started: StartServerResult, server: Server, baseUrl = '', staticDir: string;
let asA: Record<string, string>, asB: Record<string, string>;
async function pair(user: 'user-a' | 'user-b', memberId: string) {
  hub.authorizeUserId = user;
  const beginning = await call('POST', '/api/auth/device', {}, {}); expect(beginning.status).toBe(200);
  const login = await beginning.json() as { loginId: string };
  const paired = await call('POST', '/api/auth/device/token', {}, { loginId: login.loginId }); expect(paired.status).toBe(200);
  const cookie = 'od_session=' + (await paired.json() as { session: { cookieValue: string } }).session.cookieValue;
  return { cookie, 'x-od-workspace-id': 'team-t', 'x-od-workspace-member-id': memberId };
}
const call = (method: string, route: string, as: Record<string, string>, body?: unknown) => fetch(baseUrl + route, {
  method, headers: { origin: baseUrl, ...as, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
async function json<T>(response: Response): Promise<T> { expect(response.status, await response.clone().text()).toBe(200); return await response.json() as T; }
const dataDb = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  hub = await startFakeHub();
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-tabs-team-static-'));
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><div>shell</div>');
});
afterAll(async () => {
  await hub.close(); rmSync(staticDir, { force: true, recursive: true });
  for (const key of ENV_KEYS) { const previous = previousEnv.get(key); if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
});

describe('open tabs follow the person on a multi-user daemon', () => {
  beforeEach(async () => {
    hub.directories.clear();
    hub.directories.set('user-a', [personalRowFor('user-a'), teamRow('memA-T', 'admin', 40)]);
    // B only reads the team's projects (GitLab Reporter).
    hub.directories.set('user-b', [personalRowFor('user-b'), teamRow('memB-T', 'member', 20)]);
    const port = await reserveTestPort();
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: hub.url, OD_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, OD_ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, OD_SESSION_ENC_KEY: 'ef'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000' });
    started = (await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir })) as StartServerResult;
    server = started.server; baseUrl = started.url;
    asA = await pair('user-a', 'memA-T'); asB = await pair('user-b', 'memB-T');
  }, 60_000);
  afterEach(async () => {
    if (started) await Promise.resolve(started.shutdown());
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }, 60_000);

  async function teamProject(id: string) {
    await json(await call('POST', '/api/projects', asA, { id, name: `team ${id}` }));
    updateWorkspaceProject(dataDb(), 'team-t', id, { visibility: 'team' });
    for (const name of ['pages/a.html', 'pages/b.html', 'AGENTS.md']) {
      await json(await call('POST', `/api/projects/${id}/files`, asA, { name, content: '<!doctype html><title>x</title>' }));
    }
    return `/api/projects/${id}/tabs`;
  }

  it("keeps each person's tabs to themselves", async () => {
    const tabs = await teamProject('tabs-per-user');
    const savedByA = await json<TabsBody>(await call('PUT', tabs, asA, { tabs: ['pages/a.html', 'AGENTS.md'], active: 'pages/a.html' }));
    expect(savedByA).toMatchObject({ tabs: ['pages/a.html', 'AGENTS.md'], active: 'pages/a.html', hasSavedState: true });

    // B has never opened the project: nothing of A's shows up.
    expect(await json<TabsBody>(await call('GET', tabs, asB))).toEqual({ tabs: [], active: null, hasSavedState: false });

    // B (read-only) saves their own set; A's is untouched and B sees only theirs.
    await json(await call('PUT', tabs, asB, { tabs: ['pages/b.html'], active: 'pages/b.html' }));
    expect(await json<TabsBody>(await call('GET', tabs, asA))).toMatchObject({ tabs: ['pages/a.html', 'AGENTS.md'], active: 'pages/a.html' });
    expect(await json<TabsBody>(await call('GET', tabs, asB))).toMatchObject({ tabs: ['pages/b.html'], active: 'pages/b.html' });
  }, 60_000);

  it('never hands the old project-shared tab list to anyone', async () => {
    const tabs = await teamProject('tabs-legacy-shared');
    // The pre-per-user list a client wrote into the project row.
    setTabs(dataDb(), 'tabs-legacy-shared', { tabs: ['pages/a.html', 'pages/b.html', 'AGENTS.md'], active: 'AGENTS.md' });
    expect(await json<TabsBody>(await call('GET', tabs, asA))).toEqual({ tabs: [], active: null, hasSavedState: false });
    expect(await json<TabsBody>(await call('GET', tabs, asB))).toEqual({ tabs: [], active: null, hasSavedState: false });
  }, 60_000);

  it("starts a newcomer from the daemon's creation default", async () => {
    const tabs = await teamProject('tabs-seeded');
    setTabs(dataDb(), 'tabs-seeded', ['pages/a.html'], 'pages/a.html', { seed: true });
    expect(await json<TabsBody>(await call('GET', tabs, asB))).toMatchObject({ tabs: ['pages/a.html'], active: 'pages/a.html', hasSavedState: true });
    // Their own choice replaces the default for them only.
    await json(await call('PUT', tabs, asB, { tabs: [], active: null }));
    expect(await json<TabsBody>(await call('GET', tabs, asB))).toMatchObject({ tabs: [], active: null, hasSavedState: true });
    expect(await json<TabsBody>(await call('GET', tabs, asA))).toMatchObject({ tabs: ['pages/a.html'], active: 'pages/a.html' });
  }, 60_000);
});
