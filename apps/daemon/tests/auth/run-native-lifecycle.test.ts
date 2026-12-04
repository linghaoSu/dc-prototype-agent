import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { strategyPackageHashFromDigests } from '@open-design/plugin-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHubClient } from '../../src/auth/hub-client.js';
import { actorFromPrincipal, createUserPrincipal, principalForToolGrant, projectActorFromPrincipal, requestPrincipal } from '../../src/auth/principal.js';
import { closeDatabase, ensureWorkspaceProject, getProject, getWorkspaceProject, getWorkspaceProjectByProjectId, insertConversation, insertProject, openDatabase, upsertMessage } from '../../src/db.js';
import { createAuthorizeProjectRequest } from '../../src/collab/project-request-authority.js';
import { isGitLabBacked } from '../../src/projects.js';
import { createSnapshot } from '../../src/plugins/snapshots.js';
import { registerRunRoutes, type RegisterRunRoutesDeps } from '../../src/routes/runs.js';
import { pinAssistantMessageOnRunCreate } from '../../src/runtimes/chat-run-messages.js';
import { createChatRunService } from '../../src/runtimes/runs.js';
import type { ChatRun } from '../../src/runtimes/chat-run-records.js';
import { createInternalRunCreationService } from '../../src/services/internal-run-service.js';
import { freshNativeActorDirectory, freshNativePrincipalDirectory, NativeWorkspaceAuthorityError } from '../../src/services/native-workspace-authority.js';
import * as taskStore from '../../src/strategies/task-store.js';
import { beginStrategyClarification } from '../../src/strategies/od-next/coordinator.js';
import { buildOdNextTaskConfigurationV1, createOdNextTaskInputSnapshot } from '../../src/strategies/od-next/task-input-snapshot.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type NativeGitLabHubFixture } from '../helpers/native-gitlab-hub.js';
import { strategyTaskCreateIdentityFixture } from '../strategies/strategy-task-test-fixtures.js';

const execFileAsync = promisify(execFile);
type Registry = RegisterRunRoutesDeps['design']['runs'] & { finish(run: ChatRun, status: 'failed' | 'succeeded'): void };
let server: Server | null = null;
let dataDir: string | null = null;
let hubFixture: NativeGitLabHubFixture | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = null;
  closeDatabase();
  if (hubFixture) await hubFixture.close();
  hubFixture = null;
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = null;
});

function seedLogicalTask(h: Awaited<ReturnType<typeof harness>>) {
  const assetDigests = [
    { path: './SKILL.md', sha256: 'a'.repeat(64) },
    { path: './assets/task-profiles/prototype.md', sha256: 'b'.repeat(64) },
  ];
  const snapshot = createSnapshot(h.db, {
    projectId: h.projectId, conversationId: h.conversationId, runId: null,
    pluginId: 'od-next-strategy', pluginVersion: '2.0.0', manifestSourceDigest: 'strategy-manifest',
    strategy: {
      schema: 'open-design.applied-strategy/v2', id: 'od-next-strategy', version: '2.0.0',
      packageHash: strategyPackageHashFromDigests(assetDigests), assetDigests,
      selectedTaskProfile: { taskType: 'prototype', version: '2.0.0', path: './assets/task-profiles/prototype.md', sha256: 'b'.repeat(64) },
      taskProfileVersions: ['2.0.0'], promptRecipe: 'od-next-plan-build-v2',
    },
    taskKind: 'new-generation', inputs: {}, resolvedContext: { items: [] },
    capabilitiesGranted: ['prompt:inject'], capabilitiesRequired: ['prompt:inject'],
    assetsStaged: [], connectorsRequired: [], connectorsResolved: [], mcpServers: [],
  });
  const taskExecutionId = 'run-cancel-logical-task';
  const owner = createOdNextTaskInputSnapshot({
    snapshotsRoot: path.join(dataDir!, 'od-next-task-inputs'), taskExecutionId,
    projectRoot: dataDir!, uploadRoot: dataDir!,
    taskConfiguration: buildOdNextTaskConfigurationV1({ taskType: 'prototype', locale: 'en', selectedAgentId: 'codex', sessionMode: 'design', mediaExecution: { mode: 'enabled' } }),
  });
  const task = taskStore.createStrategyTaskExecution(h.db, {
    taskExecutionId, projectId: h.projectId,
    conversationId: h.conversationId, snapshotId: snapshot.snapshotId,
    selectedAgentId: 'codex', initialRunId: h.hydrated.id,
    ...strategyTaskCreateIdentityFixture(),
    taskInputManifestSha256: owner.manifestSha256,
  });
  h.hydrated.appliedPluginSnapshotId = snapshot.snapshotId;
  h.hydrated.odNextTaskInputSnapshot = owner;
  h.runs.persistState(h.hydrated);
  const next = h.runs.create({ projectId: h.projectId, conversationId: h.conversationId, agentId: 'codex', message: 'Clarification continuation' }) as ChatRun & { statePath: string };
  next.actor = h.hydrated.actor ?? null;
  next.actorUserId = h.hydrated.actorUserId ?? null;
  next.status = 'running';
  next.appliedPluginSnapshotId = snapshot.snapshotId;
  next.odNextTaskInputSnapshot = owner;
  h.runs.persistState(next);
  const rotate = () => {
    taskStore.compareAndTransitionStrategyTaskExecution(h.db, {
      taskExecutionId: task.taskExecutionId, expectedRevision: task.revision,
      to: { route: 'full_plan', inputStage: 'request', outcome: 'clarification_required', executionMode: null },
    });
    return beginStrategyClarification(h.db, {
      taskExecutionId: task.taskExecutionId, sourceRunId: h.hydrated.id,
      nextRunId: next.id, answer: 'Desktop prototype',
    }).task;
  };
  return { task, next, rotate, nextDisk: () => readFileSync(next.statePath, 'utf8') };
}

async function harness(options: { cancelMode?: 'native' | 'local' | 'missing'; team?: boolean; delayAuthority?: boolean } = {}) {
  hubFixture = await startGitLabHub();
  const a = await loginViaHttp(hubFixture, ALICE.id);
  const rotatedA = await loginViaHttp(hubFixture, ALICE.id);
  const b = await loginViaHttp(hubFixture, BOB.id);
  const hub = createHubClient(hubFixture.hubUrl, fetch, { requireNativeProtocol: true });
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'design-loom-run-lifecycle-'));
  const db = openDatabase(dataDir, { dataDir });
  const now = Date.now();
  const projectId = 'owner-run-project';
  const conversationId = 'owner-run-conversation';
  const assistantMessageId = 'owner-run-assistant';
  const clientRequestId = 'owner-run-request';
  insertProject(db, { id: projectId, name: 'Run owner fixture', createdAt: now, updatedAt: now });
  insertConversation(db, { id: conversationId, projectId, createdAt: now, updatedAt: now });
  const registryOptions = {
    runsLogDir: path.join(dataDir, 'runs'),
    createSseResponse: () => ({ send() {}, end() {} }),
    createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
  };
  const writer = createChatRunService(registryOptions as never) as unknown as Registry;
  const originalActor = actorFromPrincipal(createUserPrincipal({
    kind: 'user', hubUserId: a.user.id, user: { ...a.user, email: 'fixture-a@example.test' },
    source: { via: 'cookie', sessionId: 'fixture-a' }, hubUrl: hubFixture.hubUrl,
    controlKey: a.controlKey, runtimeKey: a.runtimeKey,
  }))!;
  const controlPrincipal = createUserPrincipal({ kind: 'user', hubUserId: a.user.id, user: { ...a.user, email: 'fixture-a@example.test' }, source: { via: 'bearer' }, hubUrl: hubFixture.hubUrl, controlKey: rotatedA.controlKey, runtimeKey: null });
  if (options.cancelMode) {
    const directory = await freshNativePrincipalDirectory(controlPrincipal);
    const workspace = directory.items.find(item => item.workspaceType === (options.team ? 'team' : 'personal'))!;
    expect(Boolean(workspace)).toBe(true);
    ensureWorkspaceProject(db, { projectId, workspaceId: workspace.workspaceId, visibility: options.team ? 'team' : 'personal', createdByWorkspaceMemberId: workspace.workspaceMemberId, resourceState: 'active' });
    if (options.team) db.prepare('UPDATE projects SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ gitlab: { provider: 'gitlab', projectId: 42, pathWithNamespace: 'design/run', webUrl: hubFixture.gitlab.url + '/design/run', defaultBranch: 'main', namespaceKind: 'group', groupId: 1000, workspaceId: workspace.workspaceId } }), projectId);
  }
  const original = writer.create({ projectId, conversationId, assistantMessageId, clientRequestId, agentId: 'codex', message: 'Original request' }) as ChatRun & { statePath: string };
  original.actor = originalActor;
  original.actorUserId = a.user.id;
  original.status = 'running';
  writer.persistState(original);
  upsertMessage(db, conversationId, { id: assistantMessageId, role: 'assistant', content: 'Preserved answer', events: [], runId: original.id, runStatus: 'running' });
  const runs = createChatRunService(registryOptions as never) as unknown as Registry;
  const hydrated = runs.get(original.id)!;
  expect(hydrated.actor).toBeNull();
  expect(hydrated.actorUserId).toBe(a.user.id);
  if (options.cancelMode) {
    hydrated.actor = originalActor;
    hydrated.agentId = 'codex';
    hydrated.status = 'running';
    hydrated.errorCode = null;
    hydrated.failureAction = null;
    runs.persistState(hydrated);
    upsertMessage(db, conversationId, { id: assistantMessageId, role: 'assistant', content: 'Preserved answer', events: [], runId: hydrated.id, runStatus: 'running' });
  }
  const initialStatus = hydrated.status;
  const initialActor = hydrated.actor;
  const statePath = original.statePath!;
  const initialState = readFileSync(statePath, 'utf8');
  expect(initialState.includes(a.runtimeKey)).toBe(false);
  expect(initialState.includes(rotatedA.runtimeKey)).toBe(false);
  const assistant = () => db.prepare('SELECT * FROM messages WHERE id = ?').get(assistantMessageId);
  const initialAssistant = assistant();
  const claimAssistant = vi.fn((run: ChatRun, claimOptions?: Parameters<typeof pinAssistantMessageOnRunCreate>[2]) => pinAssistantMessageOnRunCreate(db, run, claimOptions));
  const restart = vi.spyOn(runs, 'prepareRestart');
  const cancel = vi.spyOn(runs, 'cancel');
  const install = vi.fn();
  const childEvidence: Array<{ actorMatches: boolean; keyMatches: boolean }> = [];
  const internalRuns = createInternalRunCreationService({ runs, claimAssistantMessage: claimAssistant, analyticsLifecycle: { install }, requireActor: true });
  const app = express();
  app.use(express.json());
  const sessions = new Map([['a', rotatedA], ['b', b], ['control-a', rotatedA]]);
  let latestUser: string | null = null;
  app.use(async (req, res, next) => {
    if (req.headers.cookie === 'fixture_session=tool') {
      const grant = { runId: original.id, projectId };
      Object.assign(req, { principal: principalForToolGrant(grant as never, () => originalActor), toolGrant: grant });
      latestUser = a.user.id;
      next(); return;
    }
    const session = sessions.get(req.headers.cookie?.replace('fixture_session=', '') ?? '');
    if (!session) { next(); return; }
    const verified = await hub.me(session.controlKey);
    if (verified.status !== 200 || !('body' in verified)) { res.status(401).end(); return; }
    const user = (verified.body as { user: Parameters<typeof createUserPrincipal>[0]['user'] }).user;
    expect(user.id).toBe(session.user.id);
    const controlOnly = req.headers.cookie === 'fixture_session=control-a';
    const principal = createUserPrincipal({ kind: 'user', hubUserId: user.id, user, source: controlOnly ? { via: 'bearer' } : { via: 'cookie', sessionId: 'fixture' }, hubUrl: hubFixture!.hubUrl, controlKey: session.controlKey, runtimeKey: controlOnly ? null : session.runtimeKey });
    Object.assign(req, { principal });
    latestUser = principal.hubUserId;
    next();
  });
  let releaseAuthority!: () => void;
  let authorityEntered!: () => void;
  const authorizing = new Promise<void>(resolve => { authorityEntered = resolve; });
  const pendingAuthority = new Promise<void>(resolve => { releaseAuthority = resolve; });
  const liveOwners = new Set([a.user.id, b.user.id]);
  const authorized: Array<{ runId: string; ownerId: string; kind: 'control' | 'runtime' }> = [];
  const sendApiError: RegisterRunRoutesDeps['http']['sendApiError'] = (res, status, code, message) => res.status(status).json({ error: { code, message } });
  const localProjectAuthority = createAuthorizeProjectRequest({ db, getWorkspaceProject: (_db, workspaceId, id) => getWorkspaceProject(db, workspaceId, id), getWorkspaceProjectByProjectId: (_db, id) => getWorkspaceProjectByProjectId(db, id), denyUnboundProjects: true, isPerMemberWriteProject: (_db, id) => isGitLabBacked(getProject(db, id)?.metadata), sendApiError });
  const bindingIdentity = (run: ChatRun) => JSON.stringify({ binding: getWorkspaceProjectByProjectId(db, run.projectId!), metadata: getProject(db, run.projectId!)?.metadata });
  const captureAuthority: NonNullable<RegisterRunRoutesDeps['captureRunMutationAuthority']> = (req, res) => {
    const principal = requestPrincipal(req);
    const grant = (req as { toolGrant?: { runId: string; projectId: string } }).toolGrant;
    const toolActor = principal.kind === 'service' && principal.via === 'tool-token' && grant?.runId === original.id && grant.projectId === projectId ? projectActorFromPrincipal(principal) : null;
    if (principal.kind !== 'user' && !toolActor) return null;
    const ownerId = principal.kind === 'user' ? principal.hubUserId : toolActor!.hubUserId;
    const bindings = new Map<string, string>();
    const isCurrent = (run: ChatRun) => liveOwners.has(ownerId) && bindings.get(run.id) === bindingIdentity(run);
    return {
      isCurrent,
      authorize: async run => {
        const before = bindingIdentity(run);
        const binding = getWorkspaceProjectByProjectId(db, run.projectId!);
        bindings.set(run.id, before);
        try {
          const directory = principal.kind === 'user' ? await freshNativePrincipalDirectory(principal) : await freshNativeActorDirectory(toolActor!);
          authorized.push({ runId: run.id, ownerId, kind: principal.kind === 'user' ? 'control' : 'runtime' });
          if (options.delayAuthority && run.id === original.id) { authorityEntered(); await pendingAuthority; }
          const member = directory.items.find(item => item.workspaceId === binding?.workspaceId && item.memberStatus === 'active' && item.lifecycleState === 'active');
          if (!member || !isCurrent(run)) { sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'Current write access is required.'); return false; }
          const fixedRequest = { principal, daemonVouched: Boolean(toolActor), get: (name: string) => name.toLowerCase() === 'x-od-workspace-id' ? member.workspaceId : name.toLowerCase() === 'x-od-workspace-member-id' ? member.workspaceMemberId : undefined };
          if (!await localProjectAuthority(fixedRequest, res, run.projectId!, { mode: 'write', capability: 'writeFiles' })) return false;
          if (!isCurrent(run)) { sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'Current write access is required.'); return false; }
          return true;
        } catch (error) {
          const forbidden = error instanceof NativeWorkspaceAuthorityError && error.status === 403;
          sendApiError(res, forbidden ? 403 : 503, forbidden ? 'WORKSPACE_PROJECT_PERMISSION_DENIED' : 'HUB_UNAVAILABLE', 'Current write access could not be verified.');
          return false;
        }
      },
    };
  };
  const capture = vi.fn(captureAuthority);
  const deps: RegisterRunRoutesDeps = {
    db, design: { runs, analytics: { capture() {} }, getAppVersion: () => 'fixture' },
    resources: { listAllSkillLikeEntries: async () => [] },
    http: { createSseResponse: () => ({ send() {}, end() {} }), sendApiError },
    paths: { PROJECTS_DIR: dataDir, RUNTIME_DATA_DIR: dataDir },
    agents: { detectAgents: async () => [], getAgentDef: () => null },
    chat: {
      startChatRun: async (_meta, run) => {
        const child = await execFileAsync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ actorMatches: process.env.FIXTURE_ACTOR_ID === process.env.FIXTURE_EXPECTED_ID, keyMatches: process.env.FIXTURE_RUNTIME_KEY === process.env.FIXTURE_EXPECTED_KEY }))'], {
          env: { ...process.env, FIXTURE_ACTOR_ID: run.actor?.hubUserId, FIXTURE_EXPECTED_ID: a.user.id, FIXTURE_RUNTIME_KEY: run.actor?.runtimeKey, FIXTURE_EXPECTED_KEY: rotatedA.runtimeKey },
        });
        childEvidence.push(JSON.parse(child.stdout));
        runs.finish(run, 'succeeded');
      },
    },
    lifecycle: { isDaemonShuttingDown: () => false },
    plugins: { detectSkillPluginCandidateOnRunSuccess() {}, firePipelineForRun() {}, loadPluginRegistryView: async () => ({}) as never, renderPluginBriefTemplate: template => template },
    telemetry: { reportRunCompletionTelemetryFallback() {}, resolveRunProjectKindForAnalytics: () => null, runArtifactBaselines: { take: () => undefined }, runRetryEventsForAnalytics: () => [] },
    messages: { pinAssistantMessageOnRunCreate, reconcileAssistantMessageOnRunEnd() {} },
    internalRuns: internalRuns as NonNullable<RegisterRunRoutesDeps['internalRuns']>,
    multiUser: options.cancelMode !== 'local',
    ...(options.cancelMode && options.cancelMode !== 'missing' ? { captureRunMutationAuthority: capture } : {}),
    runActorForRequest: req => actorFromPrincipal(requestPrincipal(req)),
  };
  registerRunRoutes(app, deps);
  server = createServer(app);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const body = { projectId, conversationId, assistantMessageId, clientRequestId, agentId: 'codex', message: 'Original request', resume: true };
  async function request(route: '/api/runs' | '/api/chat', user?: 'a' | 'b') {
    return fetch(`${origin}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(user ? { cookie: `fixture_session=${user}` } : {}) }, body: JSON.stringify(body) });
  }
  function unchanged() {
    expect({
      diskBytesUnchanged: readFileSync(statePath, 'utf8') === initialState,
      assistantUnchanged: JSON.stringify(assistant()) === JSON.stringify(initialAssistant),
      statusUnchanged: hydrated.status === initialStatus,
      ownerUnchanged: hydrated.actorUserId === a.user.id,
      actorUnchanged: hydrated.actor === initialActor,
      claims: claimAssistant.mock.calls.length,
      restarts: restart.mock.calls.length,
      analyticsInstalls: install.mock.calls.length,
      children: childEvidence.length,
      physicalCancels: cancel.mock.calls.length,
    }).toEqual({ diskBytesUnchanged: true, assistantUnchanged: true, statusUnchanged: true, ownerUnchanged: true, actorUnchanged: true, claims: 0, restarts: 0, analyticsInstalls: 0, children: 0, physicalCancels: 0 });
  }
  return { request, unchanged, runs, hydrated, a, b, childEvidence, latestUser: () => latestUser,
    durableState: () => ({ run: readFileSync(statePath, 'utf8'), assistant: assistant() }),
    db, projectId, conversationId, original, authorized, capture, cancel, authorizing, releaseAuthority,
    markLoggedOut: () => liveOwners.delete(a.user.id),
    revokeControl: () => hubFixture!.store.revokeApiKey(rotatedA.controlKey, hubFixture!.clock.now),
    controlIsRevoked: async () => (await hub.me(rotatedA.controlKey)).status === 401,
    failGitLab: () => { hubFixture!.gitlab.apiOutageStatus = 503; },
    removeMembership: () => { delete hubFixture!.gitlab.groups.get(1000)!.members[ALICE.id]; },
    rebind: () => db.prepare('UPDATE workspace_projects SET workspace_id = ? WHERE project_id = ?').run('changed-workspace', projectId),
    cancelAs: (user?: 'a' | 'b' | 'control-a' | 'tool', id = original.id) => fetch(`${origin}/api/runs/${id}/cancel`, { method: 'POST', headers: user ? { cookie: `fixture_session=${user}` } : {} }),
    readAsB: () => fetch(`${origin}/api/runs/${original.id}`, { headers: { cookie: 'fixture_session=b' } }),
  };
}

describe('native cancellation captures current project authority', () => {
  it('refuses headerless service and missing capture without touching the physical Run', async () => {
    const h = await harness({ cancelMode: 'native' });
    expect((await h.cancelAs()).status).toBe(403);
    h.unchanged();
  });

  it('fails closed when native capture is not wired', async () => {
    const h = await harness({ cancelMode: 'missing' });
    expect((await h.cancelAs('control-a')).status).toBe(403);
    h.unchanged();
  });

  it('allows a control-only personal creator without a runtime key', async () => {
    const h = await harness({ cancelMode: 'native' });
    expect((await h.cancelAs('control-a')).status).toBe(200);
    expect(h.hydrated.status).toBe('canceled');
    expect(h.authorized).toEqual([{ runId: h.hydrated.id, ownerId: h.a.user.id, kind: 'control' }]);
    expect(h.cancel).toHaveBeenCalledOnce();
  });

  it('keeps valid GitLab teammate writes while a different personal owner is refused', async () => {
    const h = await harness({ cancelMode: 'native', team: true });
    expect((await h.cancelAs('b')).status).toBe(200);
    expect(h.hydrated.status).toBe('canceled');
    expect(h.authorized).toEqual([{ runId: h.hydrated.id, ownerId: h.b.user.id, kind: 'control' }]);
  });

  it('refuses another personal owner', async () => {
    const h = await harness({ cancelMode: 'native' });
    expect((await h.cancelAs('b')).status).toBe(403);
    h.unchanged();
  });

  it.each(['control', 'membership', 'temporary'] as const)('preserves disk and SQLite on revoked/unavailable %s authority', async failure => {
    const h = await harness({ cancelMode: 'native', team: true });
    if (failure === 'control') await h.revokeControl();
    else if (failure === 'membership') h.removeMembership();
    else h.failGitLab();
    expect((await h.cancelAs('control-a')).status).toBe(failure === 'temporary' ? 503 : failure === 'control' ? 401 : 403);
    h.unchanged();
  });

  it('keeps original A across awaited authority while B becomes the latest request', async () => {
    const h = await harness({ cancelMode: 'native', delayAuthority: true });
    const pending = h.cancelAs('control-a');
    await h.authorizing;
    expect((await h.readAsB()).status).toBe(200);
    expect(h.latestUser()).toBe(h.b.user.id);
    h.releaseAuthority();
    expect((await pending).status).toBe(200);
    expect(h.authorized).toEqual([{ runId: h.hydrated.id, ownerId: h.a.user.id, kind: 'control' }]);
  });

  it.each(['logout', 'binding'] as const)('rejects original %s drift during await without stopping the Run', async drift => {
    const h = await harness({ cancelMode: 'native', delayAuthority: true });
    const pending = h.cancelAs('control-a');
    await h.authorizing;
    if (drift === 'logout') h.markLoggedOut(); else h.rebind();
    h.releaseAuthority();
    expect((await pending).status).toBe(403);
    h.unchanged();
  });

  it('uses only the original granting Run runtime actor for a trusted tool consumer', async () => {
    const h = await harness({ cancelMode: 'native' });
    expect((await h.cancelAs('tool')).status).toBe(200);
    expect(h.authorized).toEqual([{ runId: h.hydrated.id, ownerId: h.a.user.id, kind: 'runtime' }]);
  });

  it('preserves headerless local cancellation without invoking native capture', async () => {
    const h = await harness({ cancelMode: 'local' });
    h.failGitLab();
    expect((await h.cancelAs()).status).toBe(200);
    expect(h.hydrated.status).toBe('canceled');
    expect(h.capture).not.toHaveBeenCalled();
    expect(h.authorized).toEqual([]);
  });

  it('refuses a native historical Run without a project authority', async () => {
    const h = await harness({ cancelMode: 'native' });
    h.hydrated.projectId = null;
    const before = h.cancel.mock.calls.length;
    expect((await h.cancelAs('control-a')).status).toBe(403);
    expect(h.cancel.mock.calls.length).toBe(before);
    expect(h.hydrated.status).toBe('running');
    expect(h.authorized).toEqual([]);
  });

  it.each(['owner', 'conversation'] as const)('refuses Run %s drift before any mutation', async drift => {
    const h = await harness({ cancelMode: 'native', delayAuthority: true });
    const before = h.durableState();
    const pending = h.cancelAs('control-a');
    await h.authorizing;
    if (drift === 'owner') h.hydrated.actorUserId = h.b.user.id;
    else h.hydrated.conversationId = 'different-conversation';
    h.releaseAuthority();
    expect((await pending).status).toBe(409);
    expect(h.durableState()).toEqual(before);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.hydrated.status).toBe('running');
  });

  it('reauthorizes a redirected Run under original A and preserves shared GitLab policy', async () => {
    const h = await harness({ cancelMode: 'native', team: true });
    const logical = seedLogicalTask(h);
    // Shared project writers may cancel another writer's physical Run; this
    // check protects target identity without introducing an owner-only policy.
    logical.next.actorUserId = h.b.user.id;
    h.runs.persistState(logical.next);
    logical.rotate();
    expect((await h.cancelAs('control-a')).status).toBe(200);
    expect(h.authorized).toEqual([
      { runId: h.hydrated.id, ownerId: h.a.user.id, kind: 'control' },
      { runId: logical.next.id, ownerId: h.a.user.id, kind: 'control' },
    ]);
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.cancel.mock.calls[0]![0]).toBe(logical.next);
    expect(h.hydrated.status).toBe('running');
    expect(logical.next.status).toBe('canceled');
    expect(taskStore.getStrategyTaskExecution(h.db, logical.task.taskExecutionId)?.outcome).toBe('canceled');
  });

  it('fails fresh authority on a CAS retry target before logical or physical cancellation', async () => {
    const h = await harness({ cancelMode: 'native' });
    const logical = seedLogicalTask(h);
    const before = h.durableState();
    const nextBefore = logical.nextDisk();
    const cancelLogical = taskStore.cancelStrategyTaskExecution;
    let rotated: ReturnType<typeof logical.rotate> | undefined;
    let revocation: Promise<void> | undefined;
    vi.spyOn(taskStore, 'cancelStrategyTaskExecution').mockImplementationOnce((db, input) => {
      // An actual valid SQLite transition changes the active physical Run
      // between the route's read and CAS; the stale CAS genuinely conflicts.
      rotated = logical.rotate();
      // MemoryHubStore applies its revocation synchronously before returning
      // the promise. It is independent of the authorization callback, so the
      // same external change also occurs for the pre-fix route witness.
      revocation = h.revokeControl();
      return cancelLogical(db, input);
    });
    expect((await h.cancelAs('control-a')).status).toBe(403);
    await revocation;
    expect(await h.controlIsRevoked()).toBe(true);
    expect(rotated).toBeDefined();
    expect(taskStore.getStrategyTaskExecution(h.db, logical.task.taskExecutionId)).toEqual(rotated);
    expect(h.durableState()).toEqual(before);
    expect(logical.nextDisk()).toBe(nextBefore);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.authorized).toEqual([{ runId: h.hydrated.id, ownerId: h.a.user.id, kind: 'control' }]);
  });
});
