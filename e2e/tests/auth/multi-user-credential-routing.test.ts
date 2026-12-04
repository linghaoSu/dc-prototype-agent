// @vitest-environment node

// P1/P2/S13 — credential scopes end to end on a multi-user daemon
// (`specs/current/credential-scopes.md`, `provider-runtime.md`,
// `run-preferences.md`), against a real tools-dev daemon + web runtime, the
// fake collaboration hub's credential endpoints, and the `claude` / `codex`
// mock CLIs with OD_MOCKS_ENV_DUMP_DIR so each step can prove what the run's
// child was handed. OD_CREDENTIAL_SCOPES=enforce: a run without a binding
// anywhere fails instead of falling back to the actor's own hub keys.
//
//   1. bind → route → child env: A's project binding injects exactly the
//      routed key (not A's personal hub key, not the daemon's process key).
//   2. no binding: B's run is BLOCKED_CREDENTIAL_SCOPE:no_binding, its error
//      event carries the hint key, and no child is spawned.
//   3. revocation: B's run routed through A's workspace binding is cancelled
//      when A unbinds, and the hub records credential_revoked_running.
//   4. run preferences: workspace model + project reasoning resolve the same
//      in `od prefs get --effective` and in the codex child's argv.
//   5. custom provider: a workspace-bound OpenAI Responses gateway reaches the
//      codex child as a CODEX_HOME/config.toml naming the gateway and the
//      binding's mapped model, with the key only in OD_PROVIDER_API_KEY.
//
// Recordings are written into the suite scratch dir, so nothing is fetched.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import {
  parseSseEvents as sseEvents,
  readJsonBody as json,
  readRunEnvDumps as readDumps,
  resetEnvDumps as resetDumps,
  writeMockRecording,
} from '@/vitest/credential-routing';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { readRun, readRunEvents, startRun, waitForRunStatus, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot, type SmokeSuite } from '@/vitest/suite';

const execFileAsync = promisify(execFile);

const WORKSPACE_ID = 'ws-credential-routing';
const MEMBER_A = { controlKey: 'odc_' + 'c'.repeat(40), memberId: 'mem-route-a', name: 'Ada', role: 'owner' as const, userId: 'user-route-a', email: 'ada@example.test' };
const MEMBER_B = { controlKey: 'odc_' + 'd'.repeat(40), memberId: 'mem-route-b', name: 'Bob', role: 'member' as const, userId: 'user-route-b', email: 'bob@example.test' };
const SK_ROUTED = 'sk-routed-project-binding-0001';
const SK_A_PERSONAL = 'sk-a-personal-hub-secret-0002';
const SK_CODEX = 'sk-codex-project-binding-0003';
const SK_GATEWAY = 'sk-gateway-custom-provider-0004';
const SK_DAEMON = 'sk-daemon-process-env-0005';
const TRACE_ID = 'e2ecred0-0000-4000-8000-000000000001';
const GATEWAY_MODEL = 'gw-mapped-model';
// Budgets double on CI runners (cold Next dev compile, shared CPU); same scale as `@/timeouts`.
const CI_SCALE = process.env.CI ? 2 : 1;
const STEP_MS = 120_000 * CI_SCALE;
const START_MS = 240_000 * CI_SCALE;

/** First non-internal IPv4 of this host: the custom-provider SSRF guard refuses loopback endpoints. */
function lanAddress(): string | null {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) return entry.address;
    }
  }
  return null;
}

type Gateway = { url: string; requests: Array<{ method: string; path: string; authorization: string | null }>; close: () => Promise<void> };

/**
 * Minimal OpenAI Responses gateway: a model list; the mock CLI never calls it.
 *
 * It listens on a LAN address, not loopback, because the daemon's
 * custom-provider SSRF guard (`normalizeCustomEndpoint`) refuses loopback and
 * link-local endpoints and there is no test override. Exposure: anyone on
 * that network can reach it for the length of the spec; it serves only a
 * fixed two-model list to the fake key below (everything else is 401/404),
 * holds no real data, and closes when the suite does.
 */
async function startGateway(host: string): Promise<Gateway> {
  const requests: Gateway['requests'] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    requests.push({ method: req.method ?? 'GET', path, authorization: req.headers.authorization ?? null });
    req.resume();
    if (req.method === 'GET' && path === '/v1/models') {
      if (req.headers.authorization !== `Bearer ${SK_GATEWAY}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: [{ id: GATEWAY_MODEL, owned_by: 'e2e' }, { id: 'gw-other-model', owned_by: 'e2e' }] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://${host}:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function runOd(webUrl: string, args: string[], controlKey: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const cliEntry = join(e2eWorkspaceRoot(), 'apps', 'daemon', 'dist', 'cli.js');
  const env: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: webUrl, OD_CONTROL_KEY: controlKey };
  delete env.OD_CONTROL_KEY_FILE;
  delete env.OD_AUTH_PROFILE;
  delete env.OD_SESSION_COOKIE_FILE;
  try {
    const result = await execFileAsync(process.execPath, [cliEntry, ...args], { cwd: e2eWorkspaceRoot(), env: env as NodeJS.ProcessEnv });
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error: unknown) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

let hub: FakeCollabHub;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-credential-routing-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Credential routing workspace',
    clients: [MEMBER_A, MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

type ProjectRef = { conversationId: string; project: { id: string } };
type Api = (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; body: any }>;
type Runtime = {
  suite: SmokeSuite;
  webUrl: string;
  apiA: Api;
  apiB: Api;
  headersA: Record<string, string>;
  headersB: Record<string, string>;
  run: (headers: Record<string, string>, project: ProjectRef, agentId: 'claude' | 'codex', tag: string, extra?: { model?: string | null }) => Promise<{ runId: string }>;
  createTeamProject: (call: Api, name: string) => Promise<ProjectRef>;
  dumpDir: string;
  holdFile: string;
  gateway: Gateway | null;
  projectA: ProjectRef;
  projectB: ProjectRef;
};

describe('multi-user credential routing (P1 enforce, P2 custom provider, S13 run preferences)', () => {
  // One tools-dev runtime for every step; each step is its own test so a
  // failure names the broken capability instead of hiding the ones after it.
  // A step that needs an earlier step's credential says so explicitly.
  let runtime: Runtime | null = null;
  let release: (() => void) | null = null;
  let finished: Promise<unknown> | null = null;
  let failed = false;
  let credentialId: string | null = null;
  const rt = (): Runtime => {
    if (!runtime) throw new Error('the tools-dev runtime did not start (see beforeAll)');
    return runtime;
  };
  const requireCredential = (): string => {
    if (!credentialId) throw new Error('step 1 did not create the routed credential; this step depends on it');
    return credentialId;
  };

  beforeAll(async () => {
    const suite = await createSmokeSuite('auth-multi-user-credential-routing');
    const dumpDir = join(suite.scratchDir, 'env-dumps');
    const recordingsDir = join(suite.scratchDir, 'recordings');
    const holdFile = join(suite.scratchDir, 'hold-run');
    await mkdir(dumpDir, { recursive: true });
    await writeMockRecording(recordingsDir, TRACE_ID);
    const lan = lanAddress();
    const gateway = lan ? await startGateway(lan) : null;
    let ready!: (value: Runtime) => void;
    let startFailed!: (error: unknown) => void;
    const started = new Promise<Runtime>((resolve, reject) => { ready = resolve; startFailed = reject; });
    const done = new Promise<void>((resolve) => { release = resolve; });
    finished = suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const teamA = { 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_A.memberId };
      const teamB = { 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_B.memberId };
      // A's personal hub key: enforce + a binding must never fall back to it.
      hub.setSecret(MEMBER_A.memberId, 'ANTHROPIC_API_KEY', SK_A_PERSONAL);
      const api = (jar: typeof a.jar, team: Record<string, string>): Api => async (path, init = {}) => {
        const response = await jar.fetch(new URL(path, webUrl), {
          method: init.method ?? 'GET',
          headers: { ...sameOrigin, ...team },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });
        return { status: response.status, body: await json(response) };
      };
      const apiA = api(a.jar, teamA);
      const apiB = api(b.jar, teamB);
      const createTeamProject = async (call: Api, name: string): Promise<ProjectRef> => {
        const created = await call('/api/projects', { method: 'POST', body: { designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name, pendingPrompt: null, skillId: null, visibility: 'team' } });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        return created.body as ProjectRef;
      };
      const run: Runtime['run'] = async (headers, project, agentId, tag, extra = { model: 'default' }) => {
        const id = `${tag}-${Date.now()}`;
        return await startRun(webUrl, {
          agentId,
          assistantMessageId: `assistant-${id}`,
          clientRequestId: `req-${id}`,
          conversationId: project.conversationId,
          designSystemId: null,
          message: `Run ${id}`,
          projectId: project.project.id,
          skillId: null,
          ...extra,
        }, headers);
      };
      ready({
        suite, webUrl, apiA, apiB, run, createTeamProject, dumpDir, holdFile, gateway,
        headersA: { cookie: a.jar.header(), origin: publicOrigin, ...teamA },
        headersB: { cookie: b.jar.header(), origin: publicOrigin, ...teamB },
        projectA: await createTeamProject(apiA, 'A routed project'),
        projectB: await createTeamProject(apiB, 'B unbound project'),
      });
      await done;
      await suite.report.json('multi-user-credential-routing/credential-audit.json', hub.credentialAudit().map((row) => ({ action: row.action, actorUserId: row.actorUserId, details: row.details })));
      // A failed step keeps the runtime scratch (logs, env dumps) for diagnosis.
      if (failed) throw new Error('a credential routing step failed; runtime scratch preserved');
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, {
        PATH: `${join(e2eWorkspaceRoot(), 'mocks', 'bin')}:${process.env.PATH ?? ''}`,
        OD_CREDENTIAL_SCOPES: 'enforce',
        OD_MOCKS_TRACE: TRACE_ID,
        OD_MOCKS_RECORDINGS_DIR: recordingsDir,
        OD_MOCKS_NO_DELAY: '1',
        OD_MOCKS_ENV_DUMP_DIR: dumpDir,
        OD_MOCKS_HOLD_FILE: holdFile,
        // A shared key in the daemon process env must never reach a child.
        ANTHROPIC_API_KEY: SK_DAEMON,
        OD_MULTI_USER_ALLOW_PROCESS_KEYS: '1',
      }),
    }).catch((error: unknown) => {
      startFailed(error);
      throw error;
    }).finally(async () => {
      await rm(holdFile, { force: true });
      await gateway?.close();
    });
    finished.catch(() => undefined);
    runtime = await started;
  }, START_MS);

  afterEach((context) => {
    if (context.task.result?.state === 'fail') failed = true;
  });

  afterAll(async () => {
    release?.();
    await finished?.catch(() => undefined);
  }, STEP_MS);

  test('[P1] bind → route → child env: a project binding is the only credential the child gets', async () => {
    const { webUrl, apiA, headersA, run, dumpDir, projectA } = rt();
    const projectScope = `project:${projectA.project.id}`;
    const created = await apiA('/api/credentials', { method: 'POST', body: { name: 'Team Anthropic key', kind: 'native-api-key', agents: ['claude'], secret: SK_ROUTED } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ kind: 'native-api-key', envName: 'ANTHROPIC_API_KEY', tail: SK_ROUTED.slice(-4), origin: 'stored' });
    expect(JSON.stringify(created.body)).not.toContain(SK_ROUTED);
    credentialId = created.body.id as string;
    const listed = await apiA('/api/credentials');
    expect(listed.body.credentials.map((c: { id: string }) => c.id)).toContain(credentialId);
    // A's F11 secret shows as a read-only migration view.
    expect(listed.body.credentials).toEqual(expect.arrayContaining([expect.objectContaining({ id: `legacy:secret:${MEMBER_A.userId}:ANTHROPIC_API_KEY`, origin: 'legacy-secret', readOnly: true })]));

    const bound = await apiA('/api/credential-bindings', { method: 'PUT', body: { scope: projectScope, runner: 'claude', credentialId } });
    expect(bound.status, JSON.stringify(bound.body)).toBe(201);
    expect(bound.body.binding).toMatchObject({ scope: projectScope, workspaceId: WORKSPACE_ID, runner: 'claude', credentialId, canUnbind: true, owner: { hubUserId: MEMBER_A.userId } });
    const bindingsAtProject = await apiA(`/api/credential-bindings?scope=${encodeURIComponent(projectScope)}`);
    expect(bindingsAtProject.body).toMatchObject({ canBind: true, bindings: [expect.objectContaining({ credentialId })] });
    const preview = await apiA(`/api/credential-route?projectId=${encodeURIComponent(projectA.project.id)}&agent=claude`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ mode: 'enforce', fallback: null, workspaceId: WORKSPACE_ID, route: { ok: true, layer: 'project', credential: { id: credentialId } } });
    expect(JSON.stringify(preview.body)).not.toContain(SK_ROUTED);

    const routed = await run(headersA, projectA, 'claude', 'routed');
    const routedTerminal = await waitForRunTerminal(webUrl, routed.runId, { headers: headersA, timeoutMs: 60_000 });
    expect(routedTerminal.status, JSON.stringify(routedTerminal)).toBe('succeeded');
    const routedDumps = await readDumps(dumpDir, 'claude');
    expect(routedDumps).toHaveLength(1);
    const routedEnv = routedDumps[0]!.env;
    expect(routedEnv.ANTHROPIC_API_KEY).toBe(SK_ROUTED);
    // Only the routed key: no personal key, no daemon key, no second credential name.
    for (const name of ['ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_PROVIDER_API_KEY']) expect(routedEnv[name], name).toBeUndefined();
    expect(JSON.stringify(routedEnv)).not.toContain(SK_A_PERSONAL);
    expect(JSON.stringify(routedEnv)).not.toContain(SK_DAEMON);
    const used = hub.credentialAudit().filter((row) => row.action === 'credential_used' && row.details.runId === routed.runId);
    expect(used).toHaveLength(1);
    expect(used[0]!.details).toMatchObject({ layer: 'project', scope: projectScope, runner: 'claude', projectId: projectA.project.id, workspaceId: WORKSPACE_ID, purpose: 'run' });
    expect(hub.revealsFor(MEMBER_A.memberId)).toHaveLength(0);
    const routedEvents = JSON.stringify(sseEvents(await readRunEvents(webUrl, routed.runId, { headers: headersA })));
    expect(routedEvents).not.toContain(SK_ROUTED);
  }, STEP_MS);

  test('[P1] enforce without a binding → BLOCKED_CREDENTIAL_SCOPE:no_binding with its hint, no child', async () => {
    const { webUrl, apiB, headersB, run, dumpDir, projectB } = rt();
    await resetDumps(dumpDir);
    const blockedPreview = await apiB(`/api/credential-route?projectId=${encodeURIComponent(projectB.project.id)}&agent=claude`);
    expect(blockedPreview.body).toMatchObject({ mode: 'enforce', fallback: null, route: { ok: false, reason: 'no_binding' } });
    const blocked = await run(headersB, projectB, 'claude', 'blocked');
    const blockedTerminal = await waitForRunTerminal(webUrl, blocked.runId, { headers: headersB, timeoutMs: 60_000 });
    expect(blockedTerminal.status).toBe('failed');
    expect(blockedTerminal.errorCode).toBe('BLOCKED_CREDENTIAL_SCOPE:no_binding');
    const blockedEvents = sseEvents(await readRunEvents(webUrl, blocked.runId, { headers: headersB }));
    const blockedError = blockedEvents.find((e) => e.event === 'error');
    expect(blockedError?.data?.error?.details ?? blockedError?.data?.details, JSON.stringify(blockedEvents.slice(-4))).toMatchObject({ code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', hintKey: 'credentialRoute.hint.noBinding' });
    expect(await readDumps(dumpDir, 'claude')).toHaveLength(0);
    expect(hub.credentialAudit().some((row) => row.action === 'credential_denied' && row.details.runId === blocked.runId && row.details.reason === 'no_binding')).toBe(true);
  }, STEP_MS);

  test('[P1] unbinding stops a teammate\'s live run routed through it (credential_revoked_running)', async () => {
    const { webUrl, apiA, apiB, headersB, run, dumpDir, holdFile, projectA, projectB } = rt();
    const credentialId = requireCredential();
    const workspaceBound = await apiA('/api/credential-bindings', { method: 'PUT', body: { scope: `workspace:${WORKSPACE_ID}`, runner: 'claude', credentialId } });
    expect(workspaceBound.status, JSON.stringify(workspaceBound.body)).toBe(201);
    const workspaceBindingId = workspaceBound.body.binding.id as string;
    const bPreview = await apiB(`/api/credential-route?projectId=${encodeURIComponent(projectB.project.id)}&agent=claude`);
    expect(bPreview.body).toMatchObject({ route: { ok: true, layer: 'workspace', bindingId: workspaceBindingId, owner: { hubUserId: MEMBER_A.userId } } });
    // B is a Developer, not a Maintainer, and did not create the binding.
    const bUnbind = await apiB(`/api/credential-bindings/${encodeURIComponent(workspaceBindingId)}`, { method: 'DELETE' });
    expect(bUnbind.status).toBe(403);

    await writeFile(holdFile, 'hold');
    const live = await run(headersB, projectB, 'claude', 'live');
    await waitForRunStatus(webUrl, live.runId, 'running', { headers: headersB, timeoutMs: 60_000 });
    const deadline = Date.now() + 30_000;
    while ((await readDumps(dumpDir, 'claude')).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    const liveDumps = await readDumps(dumpDir, 'claude');
    expect(liveDumps).toHaveLength(1);
    // B's child holds A's workspace credential (B has no key of its own).
    expect(liveDumps[0]!.env.ANTHROPIC_API_KEY).toBe(SK_ROUTED);
    expect(hub.credentialAudit().find((row) => row.action === 'credential_used' && row.details.runId === live.runId)).toMatchObject({ actorUserId: MEMBER_B.userId, details: { layer: 'workspace', bindingId: workspaceBindingId, ownerUserId: MEMBER_A.userId } });

    const unbound = await apiA(`/api/credential-bindings/${encodeURIComponent(workspaceBindingId)}`, { method: 'DELETE' });
    expect(unbound.status).toBe(204);
    const stopped = await waitForRunTerminal(webUrl, live.runId, { headers: headersB, timeoutMs: 30_000 });
    await rm(holdFile, { force: true });
    expect(stopped.status).toBe('canceled');
    const revokedRow = hub.credentialAudit().find((row) => row.action === 'credential_revoked_running' && row.details.runId === live.runId);
    expect(revokedRow, JSON.stringify(hub.credentialAudit().slice(-5))).toMatchObject({ actorUserId: MEMBER_B.userId, target: credentialId, details: { reason: 'binding_removed', bindingId: workspaceBindingId, ownerUserId: MEMBER_A.userId } });
    const liveEvents = sseEvents(await readRunEvents(webUrl, live.runId, { headers: headersB }));
    expect(liveEvents.find((e) => e.event === 'diagnostic' && e.data?.type === 'credential_revoked')?.data).toMatchObject({ credentialId, reason: 'binding_removed' });
    // A's project binding is untouched: A's own project still routes.
    const stillRouted = await apiA(`/api/credential-route?projectId=${encodeURIComponent(projectA.project.id)}&agent=claude`);
    expect(stillRouted.body.route).toMatchObject({ ok: true, layer: 'project' });
  }, STEP_MS);

  test('[P1] run preferences: workspace model + project reasoning match od prefs --effective and the codex argv', async () => {
    const { webUrl, apiA, headersA, run, dumpDir, projectA } = rt();
    const projectScope = `project:${projectA.project.id}`;
    await resetDumps(dumpDir);
    const codexCred = await apiA('/api/credentials', { method: 'POST', body: { name: 'Team Codex key', kind: 'native-api-key', agents: ['codex'], secret: SK_CODEX } });
    expect(codexCred.status, JSON.stringify(codexCred.body)).toBe(201);
    expect((await apiA('/api/credential-bindings', { method: 'PUT', body: { scope: projectScope, runner: 'codex', credentialId: codexCred.body.id } })).status).toBe(201);
    const wsPrefs = await apiA('/api/run-preferences', { method: 'PUT', body: { scope: `workspace:${WORKSPACE_ID}`, preferences: { agents: { codex: { model: 'gpt-ws-pref-model' } } } } });
    expect(wsPrefs.status, JSON.stringify(wsPrefs.body)).toBe(200);
    const projectPrefs = await apiA('/api/run-preferences', { method: 'PUT', body: { scope: projectScope, preferences: { agents: { codex: { reasoningEffort: 'high' } } } } });
    expect(projectPrefs.status, JSON.stringify(projectPrefs.body)).toBe(200);
    const effectiveHttp = await apiA(`/api/run-preferences/effective?projectId=${encodeURIComponent(projectA.project.id)}&agent=codex`);
    expect(effectiveHttp.status, JSON.stringify(effectiveHttp.body)).toBe(200);
    expect(effectiveHttp.body).toMatchObject({ model: { value: 'gpt-ws-pref-model', source: 'workspace' }, reasoningEffort: { value: 'high', source: 'project' } });
    const cli = await runOd(webUrl, ['prefs', 'get', '--effective', '--project', projectA.project.id, '--agent', 'codex', '--workspace', WORKSPACE_ID, '--workspace-member', MEMBER_A.memberId, '--json'], MEMBER_A.controlKey);
    expect(cli.code, cli.stderr).toBe(0);
    const effectiveCli = JSON.parse(cli.stdout);
    expect(effectiveCli.model).toEqual(effectiveHttp.body.model);
    expect(effectiveCli.reasoningEffort).toEqual(effectiveHttp.body.reasoningEffort);

    const prefsRun = await run(headersA, projectA, 'codex', 'prefs', {});
    const prefsTerminal = await waitForRunTerminal(webUrl, prefsRun.runId, { headers: headersA, timeoutMs: 60_000 });
    expect(prefsTerminal.status, JSON.stringify(prefsTerminal)).toBe('succeeded');
    const codexDumps = await readDumps(dumpDir, 'codex');
    expect(codexDumps).toHaveLength(1);
    const argv = codexDumps[0]!.argv;
    expect(argv[argv.indexOf('--model') + 1]).toBe(effectiveCli.model.value);
    expect(argv).toContain(`model_reasoning_effort="${effectiveCli.reasoningEffort.value}"`);
    expect(codexDumps[0]!.env.CODEX_API_KEY ?? codexDumps[0]!.env.OPENAI_API_KEY).toBe(SK_CODEX);
  }, STEP_MS);

  // The custom-provider SSRF guard refuses loopback endpoints, so the fake
  // gateway needs a LAN address. Without one: skipped locally, a failure on CI.
  test.skipIf(!lanAddress() && !process.env.CI)('[P1] custom provider bound to the workspace → codex CODEX_HOME/config.toml', async () => {
    const { webUrl, apiA, headersA, run, createTeamProject, dumpDir } = rt();
    const gateway = rt().gateway;
    if (!gateway) throw new Error('CI needs a non-loopback IPv4 interface for the fake custom-provider gateway (the daemon refuses loopback endpoints)');
    await resetDumps(dumpDir);
    const projectC = await createTeamProject(apiA, 'A gateway project');
    const custom = await apiA('/api/credentials', { method: 'POST', body: { name: 'Team gateway', kind: 'custom-provider', settings: { method: 'openai-responses', endpoint: gateway.url }, secret: SK_GATEWAY } });
    expect(custom.status, JSON.stringify(custom.body)).toBe(201);
    expect(custom.body).toMatchObject({ kind: 'custom-provider', agents: [], settings: { method: 'openai-responses', endpoint: gateway.url } });
    const verified = await apiA(`/api/credentials/${encodeURIComponent(custom.body.id)}/verify`, { method: 'POST', body: {} });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.verification).toMatchObject({ ok: true, models: [GATEWAY_MODEL, 'gw-other-model'] });
    expect(gateway.requests).toContainEqual({ method: 'GET', path: '/v1/models', authorization: `Bearer ${SK_GATEWAY}` });
    const gatewayBound = await apiA('/api/credential-bindings', { method: 'PUT', body: { scope: `workspace:${WORKSPACE_ID}`, runner: 'codex', credentialId: custom.body.id, modelMapping: { model: GATEWAY_MODEL } } });
    expect(gatewayBound.status, JSON.stringify(gatewayBound.body)).toBe(201);
    const gatewayRoute = await apiA(`/api/credential-route?projectId=${encodeURIComponent(projectC.project.id)}&agent=codex`);
    expect(gatewayRoute.body).toMatchObject({ route: { ok: true, layer: 'workspace', credential: { kind: 'custom-provider' } }, effectiveModelMapping: { model: GATEWAY_MODEL } });
    const providerEffective = await apiA(`/api/run-preferences/effective?projectId=${encodeURIComponent(projectC.project.id)}&agent=codex`);
    expect(providerEffective.body.model.source).toBe('provider-mapping');

    const gatewayRun = await run(headersA, projectC, 'codex', 'gateway', {});
    const gatewayTerminal = await waitForRunTerminal(webUrl, gatewayRun.runId, { headers: headersA, timeoutMs: 60_000 });
    expect(gatewayTerminal.status, JSON.stringify(gatewayTerminal)).toBe('succeeded');
    const gatewayDumps = await readDumps(dumpDir, 'codex');
    expect(gatewayDumps).toHaveLength(1);
    const gatewayEnv = gatewayDumps[0]!.env;
    expect(gatewayEnv.OD_PROVIDER_API_KEY).toBe(SK_GATEWAY);
    expect(gatewayEnv.CODEX_HOME).toMatch(/\/od-providers\/[0-9a-f]{16}$/);
    for (const name of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) expect(gatewayEnv[name], name).toBeUndefined();
    const config = gatewayDumps[0]!.codexConfig ?? '';
    expect(config).toContain(`base_url = ${JSON.stringify(gateway.url)}`);
    expect(config).toContain(`model = ${JSON.stringify(GATEWAY_MODEL)}`);
    expect(config).toContain('env_key = "OD_PROVIDER_API_KEY"');
    expect(config).toContain('wire_api = "responses"');
    expect(config).not.toContain(SK_GATEWAY);
    // The mapping decides the model: the run passes no --model of its own.
    expect(gatewayDumps[0]!.argv).not.toContain('--model');

    const run5 = await readRun(webUrl, gatewayRun.runId, { headers: headersA });
    expect(JSON.stringify(run5)).not.toContain(SK_GATEWAY);
  }, STEP_MS);
});
