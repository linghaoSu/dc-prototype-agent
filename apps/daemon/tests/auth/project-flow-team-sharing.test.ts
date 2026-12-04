// B9 — Flow captures and document snapshots belong to the project's content,
// not to the member who captured them. A teammate who can read the project
// sees a capture of content their line still shows as fresh and can open its
// image. (A managed team project is single-writer; that a teammate's own sync
// keeps the others' records is covered at the service layer.)
// Exercised end-to-end against a real multi-user `startServer` with the
// in-process fake hub (same harness shape as preview-scope-holder-multi-user).

import { type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { specSnapshotLockPath, type ProjectFlowResponse, type ProjectFlowSyncResponse, type SpecSnapshotRef, type SpecSnapshotStatusResponse, type SpecSnapshotSyncResponse } from '@open-design/contracts';

import { openDatabase, updateWorkspaceProject } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import * as snapshots from '../../src/services/spec-snapshots.js';
import { personalRowFor, startFakeHub, type DirectoryRow, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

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
const fakePng = (ref: SpecSnapshotRef) => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000500000003c0', 'hex'), Buffer.from(JSON.stringify(ref))]);

let hub: FakeHub, started: StartServerResult, server: Server, baseUrl = '', staticDir: string;
let asA: Record<string, string>, asB: Record<string, string>;
/** A signed-in browser session (cookie) whose actor carries a runtime key, scoped to the team. */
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

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  hub = await startFakeHub();
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-flow-team-static-'));
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><div>shell</div>');
});
afterAll(async () => {
  await hub.close(); rmSync(staticDir, { force: true, recursive: true });
  for (const key of ENV_KEYS) { const previous = previousEnv.get(key); if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
});

describe('Flow captures and document snapshots are shared with teammates (B9)', () => {
  beforeEach(async () => {
    hub.directories.clear();
    hub.directories.set('user-a', [personalRowFor('user-a'), teamRow('memA-T', 'admin')]);
    hub.directories.set('user-b', [personalRowFor('user-b'), teamRow('memB-T', 'member')]);
    const factory = snapshots.createSpecSnapshotService;
    vi.spyOn(snapshots, 'createSpecSnapshotService').mockImplementation(deps => factory({ ...deps, capture: async (_url, ref) => fakePng(ref) }));
    const port = await reserveTestPort();
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: hub.url, OD_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, OD_ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, OD_SESSION_ENC_KEY: 'cd'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000' });
    started = (await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir })) as StartServerResult;
    server = started.server; baseUrl = started.url;
    asA = await pair('user-a', 'memA-T'); asB = await pair('user-b', 'memB-T');
  }, 60_000);
  afterEach(async () => {
    if (started) await Promise.resolve(started.shutdown());
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    vi.restoreAllMocks();
  }, 60_000);

  async function teamProject(id: string) {
    await json(await call('POST', '/api/projects', asA, { id, name: `team ${id}` }));
    // Shared with the team, as a published team project is.
    updateWorkspaceProject(openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! }), 'team-t', id, { visibility: 'team' });
    for (const [name, content] of [
      ['pages/main.html', '<!doctype html><title>Main</title><a href="next.html">Next</a><section data-od-state="drawer">Drawer</section>'],
      ['pages/next.html', '<!doctype html><title>Next</title>'],
      ['docs/spec.html', '<!doctype html><figure data-od-snapshot="main" data-src="../pages/main.html"></figure><figure data-od-snapshot="next" data-src="../pages/next.html"></figure>'],
    ] as const) await json(await call('POST', `/api/projects/${id}/files`, asA, { name, content }));
    return `/api/projects/${id}`;
  }

  it('a teammate sees the Flow captures fresh and opens their images', async () => {
    const project = await teamProject('flow-team-share');
    const byA = await json<ProjectFlowSyncResponse>(await call('POST', `${project}/flow/sync`, asA, {}));
    expect(byA.nodes.every(node => node.capture.status === 'fresh')).toBe(true);
    const seenByB = await json<ProjectFlowResponse>(await call('GET', `${project}/flow`, asB));
    expect(seenByB.nodes.map(node => node.capture.status)).toEqual(byA.nodes.map(() => 'fresh'));
    const image = await call('GET', byA.nodes[0]!.capture.imageUrl!, asB);
    expect(image.status).toBe(200); expect(image.headers.get('content-type')).toContain('image/png');
    // Page bytes the teammate's line does not show are not fresh for anyone.
    await json(await call('POST', `${project}/files`, asA, { name: 'pages/next.html', content: '<!doctype html><title>Next v2</title>' }));
    const changed = await json<ProjectFlowResponse>(await call('GET', `${project}/flow`, asB));
    expect(changed.nodes.find(node => node.file === 'pages/next.html')!.capture.status).toBe('stale');
  }, 60_000);

  it('a teammate sees the document snapshots fresh, and a snapshot sync is a version', async () => {
    const project = await teamProject('snapshot-team-share');
    const byA = await json<SpecSnapshotSyncResponse>(await call('POST', `${project}/spec-snapshots/sync`, asA, { doc: 'docs/spec.html' }));
    expect(byA.captured).toEqual(['main', 'next']);
    const seenByB = await json<SpecSnapshotStatusResponse>(await call('GET', `${project}/spec-snapshots?doc=docs/spec.html`, asB));
    expect(seenByB.rows.map(row => [row.status, row.image])).toEqual(byA.rows.map(row => ['fresh', row.image]));
    const lock = JSON.parse(readFileSync(path.join(process.env.OD_DATA_DIR!, 'projects', 'snapshot-team-share', specSnapshotLockPath('docs/spec.html')), 'utf8')) as { entries: Array<{ id: string }> };
    expect(lock.entries.map(entry => entry.id).sort()).toEqual(['main', 'next']);
    const history = await json<{ versions: Array<{ title: string }> }>(await call('GET', `${project}/history`, asA));
    expect(history.versions.filter(version => version.title === 'update document snapshots')).toHaveLength(1);
  }, 60_000);
});
