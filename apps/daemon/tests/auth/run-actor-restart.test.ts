// #32 — `run.actor` after a daemon restart. The sealed actor lives only in the
// process that started the Run; a hydrated Run keeps `actorUserId` alone. Every
// path-math reader (clone, runtime home, run inputs) must answer from that
// owner through `runOwnerIdentity`, so a GitLab team project's Run reads the
// same after the restart as before it, and a Run with no owner at all names the
// missing identity instead of a broken workspace.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRunStatusResponse } from '@open-design/contracts';
import { startServer, type StartServerResult } from '../../src/server.js';
import { actorFromPrincipal, createUserPrincipal } from '../../src/auth/principal.js';
import { ensureWorkspaceProject, insertConversation, insertProject } from '../../src/db.js';
import * as runRoutes from '../../src/routes/runs.js';
import type { ChatRun } from '../../src/runtimes/chat-run-records.js';
import { runOwnerIdentity } from '../../src/runtimes/run-owner.js';
import { cloneRootFor } from '../../src/services/gitlab/layout.js';
import { ALICE, loginViaHttp, startGitLabHub, type NativeGitLabHubFixture, type NativeGitLabLogin } from '../helpers/native-gitlab-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

let previous: Map<string, string | undefined>, native: NativeGitLabHubFixture, started: StartServerResult | undefined;
let deps: runRoutes.RegisterRunRoutesDeps, origin: string, temporary: string, cookieA: string, memberA: string, loginA: NativeGitLabLogin;
const serviceToken = 'run-actor-restart-service-fixture-token-0001';
const envKeys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_HUB_CONTROL_KEY', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH'] as const;

async function boot(): Promise<void> {
  const register = runRoutes.registerRunRoutes;
  vi.spyOn(runRoutes, 'registerRunRoutes').mockImplementation((app, input) => { deps = input; register(app, input); });
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: temporary }) as StartServerResult;
}
async function stop(): Promise<void> {
  if (!started) return;
  await Promise.resolve(started.shutdown());
  await new Promise<void>(resolve => started!.server.close(() => resolve()));
  started = undefined;
  vi.restoreAllMocks();
}
/** The same data directory, a new daemon process image: what a deploy restart leaves behind. */
async function restartDaemon(): Promise<void> { await stop(); await boot(); }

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

/** A Run that succeeded in THIS process on a GitLab team project, its deliverable in the owner's clone. */
function seedLiveSucceededRun(options: { owner: boolean }) {
  const database = deps.db;
  const projectId = 'actor-restart-' + randomUUID(), conversationId = 'actor-restart-conv-' + randomUUID();
  insertProject(database, {
    id: projectId, name: 'Run actor restart', createdAt: Date.now(), updatedAt: Date.now(),
    metadata: { kind: 'prototype', gitlab: { provider: 'gitlab', projectId: 42, pathWithNamespace: 'design/restart', webUrl: native.gitlab.url + '/design/restart', defaultBranch: 'main', namespaceKind: 'group', groupId: 1000, workspaceId: 'g1000' } },
  });
  insertConversation(database, { id: conversationId, projectId, createdAt: Date.now(), updatedAt: Date.now() });
  ensureWorkspaceProject(database, { projectId, workspaceId: 'g1000', visibility: 'team', resourceState: 'active', createdByWorkspaceMemberId: null });
  const clone = cloneRootFor(process.env.OD_DATA_DIR!, String(ALICE.id), projectId);
  mkdirSync(clone.root, { recursive: true });
  writeFileSync(path.join(clone.root, 'index.html'), '<h1>Written by the run</h1>');
  const run = deps.design.runs.create({ projectId, conversationId, agentId: 'codex', message: 'Run actor restart fixture' }) as ChatRun & { artifactCount?: number };
  if (options.owner) {
    run.actor = actorFromPrincipal(createUserPrincipal({ kind: 'user', hubUserId: loginA.user.id, user: { ...loginA.user, email: 'fixture@example.test' }, source: { via: 'bearer' }, hubUrl: native.hubUrl, controlKey: loginA.controlKey, runtimeKey: loginA.runtimeKey }))!;
    run.actorUserId = loginA.user.id;
  } else {
    run.actor = null; run.actorUserId = null;
  }
  run.status = 'succeeded';
  run.artifactCount = 1;
  run.artifactPaths = [path.join(clone.root, 'index.html')];
  deps.design.runs.persistState(run);
  return { runId: run.id, projectId };
}

const headers = () => ({ origin, cookie: cookieA, 'x-od-workspace-id': 'g1000', 'x-od-workspace-member-id': memberA });

beforeEach(async () => {
  previous = new Map(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  native = await startGitLabHub();
  native.gitlab.addProject({ id: 42, groupId: 1000 });
  loginA = await loginViaHttp(native, ALICE.id);
  temporary = mkdtempSync(path.join(tmpdir(), 'loom-run-actor-restart-'));
  writeFileSync(path.join(temporary, 'index.html'), '<p>static</p>');
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'ab'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000', OD_API_TOKEN: serviceToken });
  await boot();
  ({ cookie: cookieA, member: memberA } = await pair(ALICE.id));
}, 60_000);

afterEach(async () => {
  await stop();
  await native.close();
  rmSync(temporary, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

describe('run.actor across a daemon restart', () => {
  it('hydrates the Run without its sealed actor but with its owner', async () => {
    const { runId } = seedLiveSucceededRun({ owner: true });
    expect(runOwnerIdentity(deps.design.runs.get(runId))?.hubUserId).toBe(String(ALICE.id));
    await restartDaemon();
    const hydrated = deps.design.runs.get(runId) as ChatRun;
    expect(hydrated.actor).toBeNull();
    expect(hydrated.actorUserId).toBe(String(ALICE.id));
    expect(runOwnerIdentity(hydrated)).toEqual({ hubUserId: String(ALICE.id) });
  });
  it('still probes the deliverable in the owner clone after the restart', async () => {
    const { runId } = seedLiveSucceededRun({ owner: true });
    await restartDaemon();
    const response = await fetch(`${origin}/api/runs/${runId}`, { headers: headers() });
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json() as ChatRunStatusResponse;
    expect(body.deliverableValidation, JSON.stringify(body)).toBe('valid');
    expect(body.deliverableEntryFile).toBe('index.html');
  });
  it('lists the result package from the owner clone after the restart (the GitLab clone path)', async () => {
    const { runId } = seedLiveSucceededRun({ owner: true });
    await restartDaemon();
    const response = await fetch(`${origin}/api/runs/${runId}/result-package`, { headers: headers() });
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json() as { artifacts?: Array<{ file?: string }> };
    expect((body.artifacts ?? []).map(artifact => artifact.file), JSON.stringify(body)).toContain('index.html');
  });
  it('names the missing owner instead of a broken workspace when a hydrated Run has none', async () => {
    const { runId } = seedLiveSucceededRun({ owner: false });
    await restartDaemon();
    const response = await fetch(`${origin}/api/runs/${runId}/result-package`, { headers: headers() });
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'GITLAB_ACTOR_REQUIRED' } });
  });
});
