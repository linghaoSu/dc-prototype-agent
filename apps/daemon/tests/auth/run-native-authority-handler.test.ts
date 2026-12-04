import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strategyPackageHashFromDigests } from '@open-design/plugin-runtime';
import { startServer, type StartServerResult } from '../../src/server.js';
import { actorFromPrincipal, createUserPrincipal } from '../../src/auth/principal.js';
import { ensureWorkspaceProject, insertConversation, insertProject, openDatabase } from '../../src/db.js';
import { createSnapshot } from '../../src/plugins/snapshots.js';
import * as runRoutes from '../../src/routes/runs.js';
import type { ChatRun } from '../../src/runtimes/chat-run-records.js';
import * as taskStore from '../../src/strategies/task-store.js';
import { beginStrategyClarification } from '../../src/strategies/od-next/coordinator.js';
import { buildOdNextTaskConfigurationV1, createOdNextTaskInputSnapshot, removeOdNextTaskInputSnapshot, type OdNextTaskInputSnapshotDescriptor } from '../../src/strategies/od-next/task-input-snapshot.js';
import { CHAT_TOOL_ENDPOINTS } from '../../src/tool-tokens.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type NativeGitLabHubFixture, type NativeGitLabLogin } from '../helpers/native-gitlab-hub.js';
import { strategyTaskCreateIdentityFixture } from '../strategies/strategy-task-test-fixtures.js';
import { reserveTestPort } from '../helpers/test-port.js';
let previous: Map<string, string | undefined>, native: NativeGitLabHubFixture, started: StartServerResult | undefined;
let deps: runRoutes.RegisterRunRoutesDeps, origin: string, temporary: string, cookieA: string, cookieB: string;
let loginA: NativeGitLabLogin, loginB: NativeGitLabLogin, memberA: string, memberB: string;
let freshAction: (() => Promise<void> | void) | undefined;
const freshReads: Array<{ kind: 'control' | 'runtime'; ownerA: boolean; ownerB: boolean }> = [];
const inputSnapshots: OdNextTaskInputSnapshotDescriptor[] = [];
const serviceToken = 'native-cancellation-service-fixture-token';
const db = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
async function pair(id: number) {
  const begin = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  expect(begin.status).toBe(200); const login = await begin.json() as { loginId: string; userCode: string };
  native.gitlab.approve(login.userCode, id);
  const paired = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
  expect(paired.status).toBe(200); const cookie = 'od_session=' + (await paired.json() as { session: { cookieValue: string } }).session.cookieValue;
  const directory = await fetch(origin + '/api/workspace/directory', { headers: { origin, cookie } });
  expect(directory.status).toBe(200);
  const items = (await directory.json() as { items: Array<{ workspaceId: string; workspaceMemberId: string }> }).items;
  return { cookie, member: items.find(item => item.workspaceId === 'g1000')!.workspaceMemberId };
}
function seed(team = false, unbound = false) {
  const projectId = 'native-cancel-' + randomUUID(), conversationId = 'native-cancel-conv-' + randomUUID();
  insertProject(db(), { id: projectId, name: 'Native cancellation', createdAt: Date.now(), updatedAt: Date.now(), ...(team ? { metadata: { gitlab: { provider: 'gitlab', projectId: 42, pathWithNamespace: 'design/cancel', webUrl: native.gitlab.url + '/design/cancel', defaultBranch: 'main', namespaceKind: 'group', groupId: 1000, workspaceId: 'g1000' } } } : {}) });
  insertConversation(db(), { id: conversationId, projectId, createdAt: Date.now(), updatedAt: Date.now() });
  if (!unbound) ensureWorkspaceProject(db(), { projectId, workspaceId: 'g1000', visibility: team ? 'team' : 'personal', resourceState: 'active', createdByWorkspaceMemberId: memberA });
  const run = deps.design.runs.create({ projectId, conversationId, agentId: 'codex', message: 'Cancellation authority fixture' }) as ChatRun & { statePath: string };
  run.actor = actorFromPrincipal(createUserPrincipal({ kind: 'user', hubUserId: loginA.user.id, user: { ...loginA.user, email: 'fixture@example.test' }, source: { via: 'bearer' }, hubUrl: native.hubUrl, controlKey: loginA.controlKey, runtimeKey: loginA.runtimeKey }))!;
  run.actorUserId = loginA.user.id; run.status = 'running'; deps.design.runs.persistState(run);
  return { run, projectId, conversationId, disk: () => readFileSync(run.statePath, 'utf8') };
}
async function cancel(run: ChatRun, auth: { cookie?: string; bearer?: string; workspace?: string; member?: string } = { cookie: cookieA }) {
  return fetch(`${origin}/api/runs/${run.id}/cancel`, { method: 'POST', headers: { origin, ...(auth.cookie ? { cookie: auth.cookie } : {}), ...(auth.bearer ? { authorization: 'Bearer ' + auth.bearer } : {}), ...(auth.workspace ? { 'x-od-workspace-id': auth.workspace, 'x-od-workspace-member-id': auth.member! } : {}) } });
}
function logicalTask(h: ReturnType<typeof seed>) {
  const assetDigests = [{ path: './SKILL.md', sha256: 'a'.repeat(64) }, { path: './assets/task-profiles/prototype.md', sha256: 'b'.repeat(64) }];
  const snapshot = createSnapshot(db(), { projectId: h.projectId, conversationId: h.conversationId, runId: null, pluginId: 'od-next-strategy', pluginVersion: '2.0.0', manifestSourceDigest: 'fixture', strategy: { schema: 'open-design.applied-strategy/v2', id: 'od-next-strategy', version: '2.0.0', packageHash: strategyPackageHashFromDigests(assetDigests), assetDigests, selectedTaskProfile: { taskType: 'prototype', version: '2.0.0', path: './assets/task-profiles/prototype.md', sha256: 'b'.repeat(64) }, taskProfileVersions: ['2.0.0'], promptRecipe: 'od-next-plan-build-v2' }, taskKind: 'new-generation', inputs: {}, resolvedContext: { items: [] }, capabilitiesGranted: ['prompt:inject'], capabilitiesRequired: ['prompt:inject'], assetsStaged: [], connectorsRequired: [], connectorsResolved: [], mcpServers: [] });
  const taskExecutionId = 'native-cancel-task-' + randomUUID();
  const owner = createOdNextTaskInputSnapshot({ snapshotsRoot: path.join(process.env.OD_DATA_DIR!, 'od-next-task-inputs'), taskExecutionId, projectRoot: temporary, uploadRoot: temporary, taskConfiguration: buildOdNextTaskConfigurationV1({ taskType: 'prototype', locale: 'en', selectedAgentId: 'codex', sessionMode: 'design', mediaExecution: { mode: 'enabled' } }) });
  inputSnapshots.push(owner);
  const task = taskStore.createStrategyTaskExecution(db(), { taskExecutionId, projectId: h.projectId, conversationId: h.conversationId, snapshotId: snapshot.snapshotId, selectedAgentId: 'codex', initialRunId: h.run.id, ...strategyTaskCreateIdentityFixture(), taskInputManifestSha256: owner.manifestSha256 });
  h.run.appliedPluginSnapshotId = snapshot.snapshotId; h.run.odNextTaskInputSnapshot = owner; deps.design.runs.persistState(h.run);
  const next = deps.design.runs.create({ projectId: h.projectId, conversationId: h.conversationId, agentId: 'codex', message: 'Continuation fixture' }) as ChatRun & { statePath: string };
  next.actor = h.run.actor ?? null; next.actorUserId = String(BOB.id); next.status = 'running'; next.appliedPluginSnapshotId = snapshot.snapshotId; next.odNextTaskInputSnapshot = owner; deps.design.runs.persistState(next);
  const rotate = () => {
    taskStore.compareAndTransitionStrategyTaskExecution(db(), { taskExecutionId: task.taskExecutionId, expectedRevision: task.revision, to: { route: 'full_plan', inputStage: 'request', outcome: 'clarification_required', executionMode: null } });
    return beginStrategyClarification(db(), { taskExecutionId: task.taskExecutionId, sourceRunId: h.run.id, nextRunId: next.id, answer: 'Desktop prototype' }).task;
  };
  return { task, next, rotate, disk: () => readFileSync(next.statePath, 'utf8') };
}

beforeEach(async () => {
  previous = new Map(envKeys.map(key => [key, process.env[key]])); for (const key of envKeys) delete process.env[key];
  native = await startGitLabHub(); native.gitlab.groups.get(1000)!.members[BOB.id] = 40;
  // The seeded team project's repository (own-line access is read from it, b45f514230).
  native.gitlab.addProject({ id: 42, groupId: 1000 });
  loginA = await loginViaHttp(native, ALICE.id); loginB = await loginViaHttp(native, BOB.id);
  temporary = mkdtempSync(path.join(tmpdir(), 'loom-native-cancel-')); writeFileSync(path.join(temporary, 'index.html'), '<p>Native cancellation</p>');
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'ab'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000', OD_API_TOKEN: serviceToken });
  const register = runRoutes.registerRunRoutes;
  vi.spyOn(runRoutes, 'registerRunRoutes').mockImplementation((app, input) => { deps = input; register(app, input); });
  const rawFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const response = await rawFetch(input, init), url = String(input);
    if (url === native.hubUrl + '/api/v1/workspaces?fresh=required') {
      const key = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '');
      const answer = await response.clone().json() as { userId?: string };
      freshReads.push({ kind: key?.startsWith('odr_') ? 'runtime' : 'control', ownerA: answer.userId === String(ALICE.id), ownerB: answer.userId === String(BOB.id) });
      const action = freshAction; freshAction = undefined; if (action) await action();
    }
    return response;
  });
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: temporary }) as StartServerResult;
  const a = await pair(ALICE.id), b = await pair(BOB.id); cookieA = a.cookie; cookieB = b.cookie; memberA = a.member; memberB = b.member;
  // The control-key bearer principal gets its own authority partition; warm it the way `pair` warms
  // the cookie ones, so the only fresh directory read a cancel performs is the authority's own.
  expect((await fetch(origin + '/api/workspace/directory', { headers: { origin, authorization: 'Bearer ' + loginA.controlKey } })).status).toBe(200);
  freshReads.length = 0; freshAction = undefined;
}, 60_000);
afterEach(async () => {
  freshAction = undefined;
  if (started) { await Promise.resolve(started.shutdown()); await new Promise<void>(resolve => started!.server.close(() => resolve())); started = undefined; }
  for (const owner of inputSnapshots.splice(0)) removeOdNextTaskInputSnapshot(owner, path.join(process.env.OD_DATA_DIR!, 'od-next-task-inputs'));
  vi.restoreAllMocks(); await native.close(); rmSync(temporary, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

const envKeys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_HUB_CONTROL_KEY', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH'] as const;

describe('native cancellation through production middleware and authority callback', () => {
  it('allows a headerless control-only creator under the bound project instead of the default personal selector', async () => {
    const h = seed(), before = h.disk();
    const response = await cancel(h.run, { bearer: loginA.controlKey });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(h.run.status).toBe('canceled'); expect(h.disk()).not.toBe(before);
    expect(freshReads).toContainEqual({ kind: 'control', ownerA: true, ownerB: false });
  });
  it('allows a GitLab teammate and denies a different private-project member', async () => {
    const privateRun = seed(), before = privateRun.disk();
    expect((await cancel(privateRun.run, { cookie: cookieB })).status).toBe(403);
    expect(privateRun.disk()).toBe(before); expect(privateRun.run.status).toBe('running');
    const teamRun = seed(true);
    const response = await cancel(teamRun.run, { cookie: cookieB });
    expect(response.status, await response.clone().text()).toBe(200); expect(teamRun.run.status).toBe('canceled');
  });
  it.each(['membership', 'outage'] as const)('refuses %s after cached middleware authority without mutating the Run', async failure => {
    const h = seed(true), before = h.disk();
    if (failure === 'membership') delete native.gitlab.groups.get(1000)!.members[ALICE.id]; else native.gitlab.apiOutageStatus = 503;
    const response = await cancel(h.run, { cookie: cookieA, workspace: 'g1000', member: memberA });
    expect(response.status, await response.clone().text()).toBe(failure === 'membership' ? 403 : 503);
    expect(h.disk()).toBe(before); expect(h.run.status).toBe('running');
  });
  it('refuses unbound projects and explicit selectors outside the Run project', async () => {
    const unbound = seed(false, true), before = unbound.disk();
    expect((await cancel(unbound.run)).status).toBe(403); expect(unbound.disk()).toBe(before);
    const h = seed(true), initial = h.disk();
    const directory = await fetch(origin + '/api/workspace/directory', { headers: { origin, cookie: cookieA } });
    const item = (await directory.json() as { items: Array<{ workspaceType: string; workspaceId: string; workspaceMemberId: string }> }).items.find(row => row.workspaceType === 'personal')!;
    expect((await cancel(h.run, { cookie: cookieA, workspace: item.workspaceId, member: item.workspaceMemberId })).status).toBe(403);
    expect(h.disk()).toBe(initial);
  });
  it('refuses an ordinary daemon service and a native historical Run without a project', async () => {
    const h = seed(true), before = h.disk();
    expect((await cancel(h.run, { bearer: serviceToken })).status).toBe(403);
    expect(h.disk()).toBe(before); expect(h.run.status).toBe('running');
    h.run.projectId = null; deps.design.runs.persistState(h.run);
    const historical = h.disk();
    expect((await cancel(h.run, { cookie: cookieA })).status).toBe(403);
    expect(h.disk()).toBe(historical); expect(h.run.status).toBe('running');
    expect(freshReads).toEqual([]);
  });
  it.each(['key', 'binding', 'metadata'] as const)('refuses %s drift across the actual fresh directory wait', async drift => {
    const h = seed(true), before = h.disk();
    freshAction = async () => {
      if (drift === 'key') await native.store.revokeApiKey(loginA.controlKey, native.clock.now);
      else if (drift === 'binding') db().prepare('UPDATE workspace_projects SET created_by_workspace_member_id = ? WHERE project_id = ?').run(memberB, h.projectId);
      else db().prepare('UPDATE projects SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ gitlab: { provider: 'gitlab', pathWithNamespace: 'design/cancel', workspaceId: 'g1000', projectId: 43, groupId: 1000, namespaceKind: 'group' } }), h.projectId);
    };
    const response = await cancel(h.run, { bearer: loginA.controlKey });
    expect(response.status, await response.clone().text()).toBe(403);
    // The drift must be what refuses, across the authority's own (and only) fresh read.
    expect(await response.json()).toMatchObject({ error: { code: 'WORKSPACE_PROJECT_PERMISSION_DENIED' } });
    expect(freshReads).toEqual([{ kind: 'control', ownerA: true, ownerB: false }]);
    expect(h.disk()).toBe(before); expect(h.run.status).toBe('running');
  });
  it('refuses a control-key cancel whose verified Group access is below Developer, without mutating the Run', async () => {
    native.gitlab.groups.get(1000)!.members[ALICE.id] = 20;
    const h = seed(true), before = h.disk();
    const response = await cancel(h.run, { bearer: loginA.controlKey });
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'WORKSPACE_PROJECT_PERMISSION_DENIED' } });
    expect(freshReads).toEqual([{ kind: 'control', ownerA: true, ownerB: false }]);
    expect(h.disk()).toBe(before); expect(h.run.status).toBe('running');
  });
  it('keeps a control-key content write on a team project behind GITLAB_ACTOR_REQUIRED', async () => {
    const h = seed(true);
    const response = await fetch(`${origin}/api/projects/${h.projectId}/files`, {
      method: 'POST',
      headers: { origin, authorization: 'Bearer ' + loginA.controlKey, 'content-type': 'application/json', 'x-od-workspace-id': 'g1000', 'x-od-workspace-member-id': memberA },
      body: JSON.stringify({ name: 'index.html', content: '<p>control key</p>' }),
    });
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'GITLAB_ACTOR_REQUIRED' } });
  });
  it('keeps the original cookie principal while another authenticated request becomes current', async () => {
    const h = seed(), before = h.disk();
    freshAction = async () => {
      const response = await fetch(origin + '/api/auth/me', { headers: { origin, cookie: cookieB } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ principal: { hubUserId: String(BOB.id) } });
    };
    const response = await cancel(h.run);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(h.run.status).toBe('canceled'); expect(h.disk()).not.toBe(before);
    expect(freshReads).toEqual([{ kind: 'control', ownerA: true, ownerB: false }]);
  });
  it('rejects the original cookie after real logout during fresh authority', async () => {
    const h = seed(), before = h.disk();
    freshAction = async () => {
      const response = await fetch(origin + '/api/auth/logout', { method: 'POST', headers: { origin, cookie: cookieA } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ revoked: { local: true } });
    };
    const response = await cancel(h.run);
    expect(response.status, await response.clone().text()).toBe(403);
    expect(h.disk()).toBe(before); expect(h.run.status).toBe('running');
  });
  it('uses a currently validated explicit tool endpoint and its sealed original Run actor', async () => {
    const h = seed();
    const grant = started!.testing.toolTokenRegistry.mint({ runId: h.run.id, projectId: h.projectId, allowedEndpoints: ['/api/runs/:id/cancel'] });
    const response = await cancel(h.run, { bearer: grant.token });
    expect(response.status, await response.clone().text()).toBe(200); expect(h.run.status).toBe('canceled');
    expect(freshReads).toEqual([{ kind: 'runtime', ownerA: true, ownerB: false }]);
  });
  it.each(['endpoint', 'revoke', 'key', 'actor', 'owner', 'project'] as const)('refuses tool %s drift without altering the target', async drift => {
    const h = seed(), before = h.disk();
    const grant = started!.testing.toolTokenRegistry.mint({ runId: h.run.id, projectId: h.projectId, allowedEndpoints: drift === 'endpoint' ? CHAT_TOOL_ENDPOINTS : ['/api/runs/:id/cancel'] });
    if (drift === 'revoke') freshAction = () => { started!.testing.toolTokenRegistry.revokeToken(grant.token, 'manual'); };
    if (drift === 'key') freshAction = () => native.store.revokeApiKey(loginA.runtimeKey, native.clock.now);
    if (drift === 'actor') freshAction = () => { h.run.actor = actorFromPrincipal(createUserPrincipal({ kind: 'user', hubUserId: loginB.user.id, user: { ...loginB.user, email: 'fixture-b@example.test' }, source: { via: 'bearer' }, hubUrl: native.hubUrl, controlKey: loginB.controlKey, runtimeKey: loginB.runtimeKey }))!; };
    if (drift === 'owner') freshAction = () => { h.run.actorUserId = loginB.user.id; };
    const target = drift === 'project' ? seed() : h;
    const targetBefore = target.disk();
    const response = await cancel(target.run, { bearer: grant.token });
    expect(response.status, await response.clone().text()).toBe(403);
    expect(h.disk()).toBe(before); expect(target.disk()).toBe(targetBefore); expect(target.run.status).toBe('running');
    if (drift === 'endpoint') expect(await response.json()).toMatchObject({ error: { code: 'TOOL_ENDPOINT_DENIED' } });
  });
  it('reauthorizes the redirected physical Run while retaining the original Run guard and shared write policy', async () => {
    const h = seed(true), logical = logicalTask(h); logical.rotate();
    const originalBefore = h.disk();
    const response = await cancel(h.run, { bearer: loginA.controlKey });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(h.run.status).toBe('running'); expect(h.disk()).toBe(originalBefore); expect(logical.next.status).toBe('canceled');
    expect(freshReads).toEqual(Array.from({ length: 2 }, () => ({ kind: 'control', ownerA: true, ownerB: false })));
    expect(taskStore.getStrategyTaskExecution(db(), logical.task.taskExecutionId)?.outcome).toBe('canceled');
  });
  it.each([false, true])('reauthorizes a real SQLite CAS retry target, revoked=%s', async revoked => {
    const h = seed(true), logical = logicalTask(h), originalBefore = h.disk(), nextBefore = logical.disk();
    const cancelLogical = taskStore.cancelStrategyTaskExecution;
    let rotated: ReturnType<typeof logical.rotate> | undefined;
    vi.spyOn(taskStore, 'cancelStrategyTaskExecution').mockImplementationOnce((database, input) => {
      rotated = logical.rotate();
      if (revoked) freshAction = () => native.store.revokeApiKey(loginA.controlKey, native.clock.now);
      return cancelLogical(database, input);
    });
    const response = await cancel(h.run, { bearer: loginA.controlKey });
    expect(response.status, await response.clone().text()).toBe(revoked ? 403 : 200);
    expect(rotated).toBeDefined(); expect(h.disk()).toBe(originalBefore); expect(h.run.status).toBe('running');
    expect(freshReads).toEqual(Array.from({ length: 2 }, () => ({ kind: 'control', ownerA: true, ownerB: false })));
    if (revoked) {
      expect(logical.disk()).toBe(nextBefore); expect(logical.next.status).toBe('running');
      expect(taskStore.getStrategyTaskExecution(db(), logical.task.taskExecutionId)).toEqual(rotated);
    } else {
      expect(logical.next.status).toBe('canceled');
      expect(taskStore.getStrategyTaskExecution(db(), logical.task.taskExecutionId)?.outcome).toBe('canceled');
    }
  });
});
