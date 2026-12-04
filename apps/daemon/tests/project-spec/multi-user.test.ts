// H4 — the spec routes on a multi-user daemon use the capture-route authority
// shared with Flow: a user outside the project's workspace gets nothing, and a
// teammate who may only read the project can read the spec but not edit it.
// Same in-process fake-hub harness as project-flow-team-sharing.

import { type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_SPEC_PATH, type ProjectFlowResponse, type ProjectSpec } from '@open-design/contracts';

import { openDatabase, updateWorkspaceProject } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { personalRowFor, startFakeHub, type DirectoryRow, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';
import { APPROVE_PAGE, APPROVE_PAGE_HTML, ORDER_PAGE, ORDER_PAGE_HTML, buildDaemonFixtureSpec } from './fixture.js';

const ENV_KEYS = [
  'OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY',
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_BIND_HOST',
  'OD_DISABLE_API_AUTH', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT',
] as const;
const previousEnv = new Map<string, string | undefined>();
const teamRow = (memberId: string, role: DirectoryRow['role']): DirectoryRow => ({
  workspaceId: 'team-t', workspaceName: 'Team T', workspaceType: 'team', workspaceMemberId: memberId,
  role, gitlabAccessLevel: 40 as const, memberStatus: 'active', lifecycleState: 'active',
});

let hub: FakeHub, started: StartServerResult, server: Server, baseUrl = '', staticDir: string;
let asA: Record<string, string>, asB: Record<string, string>;
async function pair(user: 'user-a' | 'user-b', headers: Record<string, string>) {
  hub.authorizeUserId = user;
  const beginning = await call('POST', '/api/auth/device', {}, {}); expect(beginning.status).toBe(200);
  const login = await beginning.json() as { loginId: string };
  const paired = await call('POST', '/api/auth/device/token', {}, { loginId: login.loginId }); expect(paired.status).toBe(200);
  return { cookie: 'od_session=' + (await paired.json() as { session: { cookieValue: string } }).session.cookieValue, ...headers };
}
const call = (method: string, route: string, as: Record<string, string>, body?: unknown) => fetch(baseUrl + route, {
  method, headers: { origin: baseUrl, ...as, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
async function json<T>(response: Response): Promise<T> { expect(response.status, await response.clone().text()).toBe(200); return await response.json() as T; }

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  hub = await startFakeHub();
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-spec-team-static-'));
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><div>shell</div>');
});
afterAll(async () => {
  await hub.close(); rmSync(staticDir, { force: true, recursive: true });
  for (const key of ENV_KEYS) { const previous = previousEnv.get(key); if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
});

describe('requirement spec routes on a multi-user daemon', () => {
  beforeEach(async () => {
    hub.directories.clear();
    hub.directories.set('user-a', [personalRowFor('user-a'), teamRow('memA-T', 'admin')]);
    hub.directories.set('user-b', [personalRowFor('user-b'), teamRow('memB-T', 'member')]);
    const port = await reserveTestPort();
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: hub.url, OD_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, OD_ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, OD_SESSION_ENC_KEY: 'ef'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000' });
    started = (await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir })) as StartServerResult;
    server = started.server; baseUrl = started.url;
    asA = await pair('user-a', { 'x-od-workspace-id': 'team-t', 'x-od-workspace-member-id': 'memA-T' });
    asB = await pair('user-b', { 'x-od-workspace-id': 'team-t', 'x-od-workspace-member-id': 'memB-T' });
  }, 60_000);
  afterEach(async () => {
    if (started) await Promise.resolve(started.shutdown());
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }, 60_000);

  it('refuses an outsider everywhere and a read-only teammate on the edits', async () => {
    const id = 'spec-team-auth';
    await json(await call('POST', '/api/projects', asA, { id, name: 'team spec' }));
    updateWorkspaceProject(openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! }), 'team-t', id, { visibility: 'team' });
    await json(await call('POST', `/api/projects/${id}/files`, asA, { name: ORDER_PAGE, content: ORDER_PAGE_HTML }));
    await json(await call('POST', `/api/projects/${id}/files`, asA, { name: APPROVE_PAGE, content: APPROVE_PAGE_HTML }));
    const flow = await json<ProjectFlowResponse>(await call('GET', `/api/projects/${id}/flow`, asA));
    const nodeFor = (file: string) => flow.nodes.find((node) => node.file === file && node.state === null)!;
    const dir = path.join(process.env.OD_DATA_DIR!, 'projects', id);
    mkdirSync(path.join(dir, 'docs'), { recursive: true });
    const spec = buildDaemonFixtureSpec({ projectId: id, versionId: null, flowSourceDigest: flow.sourceDigest, orderNodeId: nodeFor(ORDER_PAGE).id, approveNodeId: nodeFor(APPROVE_PAGE).id });
    writeFileSync(path.join(dir, PROJECT_SPEC_PATH), `${JSON.stringify(spec, null, 2)}\n`);

    const project = `/api/projects/${id}`;
    expect((await json<ProjectSpec>(await call('GET', `${project}/spec`, asA))).fingerprint).toBe(spec.fingerprint);
    // A teammate reads the shared project's spec…
    expect((await json<ProjectSpec>(await call('GET', `${project}/spec`, asB))).fingerprint).toBe(spec.fingerprint);
    expect((await call('GET', `${project}/spec/html`, asB)).status).toBe(200);
    // …but cannot edit it: the capture-route write policy admits the project's own writers only.
    expect((await call('DELETE', `${project}/spec/screens/screen.approve`, asB)).status).toBe(403);
    expect((await call('PATCH', `${project}/spec/questions/g1`, asB, { status: 'dropped' })).status).toBe(403);
    // Once B is no longer a member of the workspace, B gets nothing at all (fresh directory on every spec request).
    hub.directories.set('user-b', [personalRowFor('user-b')]);
    for (const [method, route, body] of [
      ['GET', `${project}/spec`, undefined], ['GET', `${project}/spec/outdated`, undefined], ['GET', `${project}/spec/html`, undefined],
      ['DELETE', `${project}/spec/screens/screen.approve`, undefined], ['PATCH', `${project}/spec/questions/g1`, { status: 'dropped' }],
    ] as const) {
      const response = await call(method, route, asB, body);
      expect(response.status, `${method} ${route}`).toBeGreaterThanOrEqual(403);
      expect(response.status, `${method} ${route}`).toBeLessThan(405);
    }
    // Nothing moved.
    expect((await json<ProjectSpec>(await call('GET', `${project}/spec`, asA))).fingerprint).toBe(spec.fingerprint);
  }, 60_000);
});
