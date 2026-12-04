// The delivery probe on a GitLab-backed team project (B1 待办 #28). A GitLab
// project's files live in the requester's per-user clone (F14c), so the probe
// must resolve the clone for the run's owner — including after a daemon
// restart, when `run.actor` is gone and only `actorUserId` survived — and a
// GitLab project it cannot resolve a clone for is `actor_required`, never
// `project_missing`.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRunStatusResponse } from '@open-design/contracts';
import { startServer, type StartServerResult } from '../../src/server.js';
import { ensureWorkspaceProject, insertConversation, insertProject } from '../../src/db.js';
import * as runRoutes from '../../src/routes/runs.js';
import type { ChatRun } from '../../src/runtimes/chat-run-records.js';
import { cloneRootFor } from '../../src/services/gitlab/layout.js';
import { ALICE, loginViaHttp, startGitLabHub, type NativeGitLabHubFixture, type NativeGitLabLogin } from '../helpers/native-gitlab-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

let previous: Map<string, string | undefined>, native: NativeGitLabHubFixture, started: StartServerResult | undefined;
let deps: runRoutes.RegisterRunRoutesDeps, origin: string, temporary: string, cookieA: string, memberA: string, loginA: NativeGitLabLogin;
const serviceToken = 'gitlab-deliverable-probe-service-token';
const envKeys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_HUB_CONTROL_KEY', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH'] as const;

async function pair(id: number): Promise<{ cookie: string; member: string }> {
  const begin = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  expect(begin.status).toBe(200);
  const login = await begin.json() as { loginId: string; userCode: string };
  native.gitlab.approve(login.userCode, id);
  const paired = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
  expect(paired.status).toBe(200);
  const cookie = 'od_session=' + (await paired.json() as { session: { cookieValue: string } }).session.cookieValue;
  const directory = await fetch(origin + '/api/workspace/directory', { headers: { origin, cookie } });
  expect(directory.status).toBe(200);
  const items = (await directory.json() as { items: Array<{ workspaceId: string; workspaceMemberId: string }> }).items;
  return { cookie, member: items.find(item => item.workspaceId === 'g1000')!.workspaceMemberId };
}

/** A settled, successful run on a GitLab team project whose owner's clone holds the deliverable. */
function seedSettledRun(options: { owner: string | null; entry?: string | null }) {
  const database = deps.db;
  const projectId = 'gitlab-probe-' + randomUUID(), conversationId = 'gitlab-probe-conv-' + randomUUID();
  insertProject(database, {
    id: projectId, name: 'GitLab deliverable probe', createdAt: Date.now(), updatedAt: Date.now(),
    metadata: { kind: 'prototype', gitlab: { provider: 'gitlab', projectId: 42, pathWithNamespace: 'design/probe', webUrl: native.gitlab.url + '/design/probe', defaultBranch: 'main', namespaceKind: 'group', groupId: 1000, workspaceId: 'g1000' } },
  });
  insertConversation(database, { id: conversationId, projectId, createdAt: Date.now(), updatedAt: Date.now() });
  ensureWorkspaceProject(database, { projectId, workspaceId: 'g1000', visibility: 'team', resourceState: 'active', createdByWorkspaceMemberId: null });
  const clone = cloneRootFor(process.env.OD_DATA_DIR!, String(ALICE.id), projectId);
  mkdirSync(clone.root, { recursive: true });
  const entry = options.entry === undefined ? 'index.html' : options.entry;
  if (entry) writeFileSync(path.join(clone.root, entry), '<h1>Delivered in the owner clone</h1>');
  const run = deps.design.runs.create({ projectId, conversationId, agentId: 'codex', message: 'GitLab deliverable probe fixture' }) as ChatRun & { artifactCount?: number };
  // What a daemon restart leaves behind (F11c): no sealed actor, only the persisted owner.
  run.actor = null;
  run.actorUserId = options.owner;
  run.status = 'succeeded';
  run.artifactCount = 1;
  run.artifactPaths = entry ? [path.join(clone.root, entry)] : [];
  deps.design.runs.persistState(run);
  return { run, projectId };
}

async function status(run: ChatRun): Promise<ChatRunStatusResponse> {
  const response = await fetch(`${origin}/api/runs/${run.id}`, { headers: { origin, cookie: cookieA, 'x-od-workspace-id': 'g1000', 'x-od-workspace-member-id': memberA } });
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as ChatRunStatusResponse;
}

beforeEach(async () => {
  previous = new Map(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  native = await startGitLabHub();
  native.gitlab.addProject({ id: 42, groupId: 1000 });
  loginA = await loginViaHttp(native, ALICE.id);
  temporary = mkdtempSync(path.join(tmpdir(), 'loom-gitlab-probe-'));
  writeFileSync(path.join(temporary, 'index.html'), '<p>static</p>');
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'ab'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000', OD_API_TOKEN: serviceToken });
  const register = runRoutes.registerRunRoutes;
  vi.spyOn(runRoutes, 'registerRunRoutes').mockImplementation((app, input) => { deps = input; register(app, input); });
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: temporary }) as StartServerResult;
  ({ cookie: cookieA, member: memberA } = await pair(ALICE.id));
}, 60_000);

afterEach(async () => {
  if (started) { await Promise.resolve(started.shutdown()); await new Promise<void>(resolve => started!.server.close(() => resolve())); started = undefined; }
  vi.restoreAllMocks();
  await native.close();
  rmSync(temporary, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

describe('delivery probe on a GitLab team project through the production daemon', () => {
  it('finds the deliverable in the run owner clone after the sealed actor is gone', async () => {
    const { run } = seedSettledRun({ owner: String(ALICE.id) });
    const body = await status(run);
    expect(body.deliverableValidation, JSON.stringify(body)).toBe('valid');
    expect(body.deliverableValid).toBe(true);
    expect(body.deliverableEntryFile).toBe('index.html');
    expect(loginA.user.id).toBe(String(ALICE.id));
  });
  it('reports entry_missing, not project_missing, when the owner clone is empty', async () => {
    const { run } = seedSettledRun({ owner: String(ALICE.id), entry: null });
    const body = await status(run);
    expect(body.deliverableValidation, JSON.stringify(body)).toBe('entry_missing');
  });
  it('names the missing user instead of a missing project when the run has no owner at all', async () => {
    const { run } = seedSettledRun({ owner: null });
    const body = await status(run);
    expect(body.deliverableValidation, JSON.stringify(body)).toBe('actor_required');
    expect(body.deliverableValid).toBe(false);
  });
});
