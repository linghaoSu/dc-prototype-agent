// @vitest-environment node

// P1 credential routing under the production default, OD_CREDENTIAL_SCOPES=prefer
// (`specs/current/credential-scopes.md`): a binding decides; with NO binding
// anywhere a run falls back to the actor's own hub keys; a REFUSED layer never
// falls through — not to a wider layer and not to the personal key. One real
// tools-dev daemon + web runtime against the fake collaboration hub, the
// `claude` mock CLI with OD_MOCKS_ENV_DUMP_DIR (what each child was handed),
// and `od credential route --json`, which must print exactly what
// `GET /api/credential-route` answers.
//
//   1. no binding → the run uses A's personal hub key (the fallback exists).
//   2. project binding → the run uses the bound credential, not the personal key.
//   3. a workspace binding whose credential is disabled refuses A's run in an
//      unbound project: BLOCKED_CREDENTIAL_SCOPE:credential_disabled, no child,
//      A's personal key never revealed.
//   4. unbinding A's project binding → A's next run there meets the refused
//      workspace layer and is refused the same way.
//
// The `enforce` switch, revocation of live runs, run preferences and the
// provider runtime live in multi-user-credential-routing.test.ts.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import {
  parseSseEvents,
  readJsonBody,
  readRunEnvDumps,
  resetEnvDumps,
  writeMockRecording,
} from '@/vitest/credential-routing';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { readRunEvents, startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot, type SmokeSuite } from '@/vitest/suite';

const execFileAsync = promisify(execFile);

const WORKSPACE_ID = 'ws-credential-refusal';
const MEMBER_A = { controlKey: 'odc_' + 'e'.repeat(40), memberId: 'mem-refuse-a', name: 'Ada', role: 'owner' as const, userId: 'user-refuse-a', email: 'ada@example.test' };
const MEMBER_B = { controlKey: 'odc_' + 'f'.repeat(40), memberId: 'mem-refuse-b', name: 'Bob', role: 'member' as const, userId: 'user-refuse-b', email: 'bob@example.test' };
const SK_A_PERSONAL = 'sk-a-personal-hub-secret-1001';
const SK_PROJECT = 'sk-project-binding-credential-1002';
const SK_WORKSPACE = 'sk-workspace-binding-credential-1003';
const SK_DAEMON = 'sk-daemon-process-env-1004';
const TRACE_ID = 'e2ecred2-0000-4000-8000-000000000003';
// Budgets double on CI runners (cold Next dev compile, shared CPU); same scale as `@/timeouts`.
const CI_SCALE = process.env.CI ? 2 : 1;
const STEP_MS = 120_000 * CI_SCALE;
const START_MS = 240_000 * CI_SCALE;

type ProjectRef = { conversationId: string; project: { id: string } };
type Api = (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; body: any }>;
type Runtime = {
  webUrl: string;
  apiA: Api;
  apiB: Api;
  headersA: Record<string, string>;
  dumpDir: string;
  /** A's project that gets a project binding (steps 2 and 4). */
  projectBound: ProjectRef;
  /** A's project that never gets one (steps 1 and 3). */
  projectUnbound: ProjectRef;
};

async function runOdCredentialRoute(webUrl: string, projectId: string, controlKey: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const cliEntry = join(e2eWorkspaceRoot(), 'apps', 'daemon', 'dist', 'cli.js');
  const env: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: webUrl, OD_CONTROL_KEY: controlKey };
  delete env.OD_CONTROL_KEY_FILE;
  delete env.OD_AUTH_PROFILE;
  delete env.OD_SESSION_COOKIE_FILE;
  const args = ['credential', 'route', '--project', projectId, '--runner', 'claude', '--json'];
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
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-credential-refusal-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Credential refusal workspace',
    clients: [MEMBER_A, MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

describe('multi-user credential routing under prefer: a refused layer never falls through', () => {
  // One tools-dev runtime for every step; each step is its own test so a
  // failure names the broken rule instead of hiding the ones after it. The
  // steps share bindings on purpose and say which earlier step they need.
  let runtime: Runtime | null = null;
  let release: (() => void) | null = null;
  let finished: Promise<unknown> | null = null;
  let failed = false;
  let projectBindingId: string | null = null;
  let workspaceRefused = false;
  const rt = (): Runtime => {
    if (!runtime) throw new Error('the tools-dev runtime did not start (see beforeAll)');
    return runtime;
  };

  /** Start one claude run as A and wait for it to end. */
  async function runAsA(project: ProjectRef, tag: string) {
    const { webUrl, headersA } = rt();
    const id = `${tag}-${Date.now()}`;
    const { runId } = await startRun(webUrl, {
      agentId: 'claude',
      assistantMessageId: `assistant-${id}`,
      clientRequestId: `req-${id}`,
      conversationId: project.conversationId,
      designSystemId: null,
      message: `Run ${id}`,
      model: 'default',
      projectId: project.project.id,
      skillId: null,
    }, headersA);
    const terminal = await waitForRunTerminal(webUrl, runId, { headers: headersA, timeoutMs: 60_000 * CI_SCALE });
    return { runId, terminal };
  }

  /** `od credential route --json` prints the daemon's own route answer and exits 3 exactly when a run would be refused. */
  async function expectCliMatchesRoute(project: ProjectRef, refused: boolean) {
    const { webUrl, apiA } = rt();
    const http = await apiA(`/api/credential-route?projectId=${encodeURIComponent(project.project.id)}&agent=claude`);
    expect(http.status, JSON.stringify(http.body)).toBe(200);
    const cli = await runOdCredentialRoute(webUrl, project.project.id, MEMBER_A.controlKey);
    expect(cli.code, cli.stderr).toBe(refused ? 3 : 0);
    expect(JSON.parse(cli.stdout)).toEqual(http.body);
    return http.body;
  }

  /** A refused run: the run fails with the route's reason, its error event names the hint, and no child ever started. */
  async function expectRefusedRun(project: ProjectRef, tag: string, reason: string) {
    const { webUrl, headersA, dumpDir } = rt();
    await resetEnvDumps(dumpDir);
    const personalRevealsBefore = hub.revealsFor(MEMBER_A.memberId).length;
    const { runId, terminal } = await runAsA(project, tag);
    expect(terminal.status, JSON.stringify(terminal)).toBe('failed');
    expect(terminal.errorCode).toBe(`BLOCKED_CREDENTIAL_SCOPE:${reason}`);
    const events = parseSseEvents(await readRunEvents(webUrl, runId, { headers: headersA }));
    const error = events.find((e) => e.event === 'error');
    expect(error?.data?.error?.details ?? error?.data?.details, JSON.stringify(events.slice(-4))).toMatchObject({ code: 'BLOCKED_CREDENTIAL_SCOPE', reason });
    expect(await readRunEnvDumps(dumpDir, 'claude')).toHaveLength(0);
    // No fall-through to the personal key: A's own secrets were never even read.
    expect(hub.revealsFor(MEMBER_A.memberId)).toHaveLength(personalRevealsBefore);
    expect(hub.credentialAudit().some((row) => row.action === 'credential_denied' && row.details.runId === runId && row.details.reason === reason)).toBe(true);
  }

  beforeAll(async () => {
    const suite: SmokeSuite = await createSmokeSuite('auth-multi-user-credential-route-refusal');
    const dumpDir = join(suite.scratchDir, 'env-dumps');
    const recordingsDir = join(suite.scratchDir, 'recordings');
    await mkdir(dumpDir, { recursive: true });
    await writeMockRecording(recordingsDir, TRACE_ID);
    let ready!: (value: Runtime) => void;
    let startFailed!: (error: unknown) => void;
    const started = new Promise<Runtime>((resolve, reject) => { ready = resolve; startFailed = reject; });
    const done = new Promise<void>((resolve) => { release = resolve; });
    finished = suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const teamA = { 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_A.memberId };
      const teamB = { 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_B.memberId };
      // The personal fallback under prefer: A's own hub key.
      hub.setSecret(MEMBER_A.memberId, 'ANTHROPIC_API_KEY', SK_A_PERSONAL);
      const api = (jar: typeof a.jar, team: Record<string, string>): Api => async (path, init = {}) => {
        const response = await jar.fetch(new URL(path, webUrl), {
          method: init.method ?? 'GET',
          headers: { origin: publicOrigin, 'content-type': 'application/json', ...team },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });
        return { status: response.status, body: await readJsonBody(response) };
      };
      const apiA = api(a.jar, teamA);
      const createTeamProject = async (name: string): Promise<ProjectRef> => {
        const created = await apiA('/api/projects', { method: 'POST', body: { designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name, pendingPrompt: null, skillId: null, visibility: 'team' } });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        return created.body as ProjectRef;
      };
      ready({
        webUrl,
        apiA,
        apiB: api(b.jar, teamB),
        headersA: { cookie: a.jar.header(), origin: publicOrigin, ...teamA },
        dumpDir,
        projectBound: await createTeamProject('A bound project'),
        projectUnbound: await createTeamProject('A unbound project'),
      });
      await done;
      await suite.report.json('multi-user-credential-route-refusal/credential-audit.json', hub.credentialAudit().map((row) => ({ action: row.action, actorUserId: row.actorUserId, details: row.details })));
      // A failed step keeps the runtime scratch (logs, env dumps) for diagnosis.
      if (failed) throw new Error('a credential refusal step failed; runtime scratch preserved');
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, {
        PATH: `${join(e2eWorkspaceRoot(), 'mocks', 'bin')}:${process.env.PATH ?? ''}`,
        // The production default; spelled out so an ambient shell value cannot change the rule under test.
        OD_CREDENTIAL_SCOPES: 'prefer',
        OD_MOCKS_TRACE: TRACE_ID,
        OD_MOCKS_RECORDINGS_DIR: recordingsDir,
        OD_MOCKS_NO_DELAY: '1',
        OD_MOCKS_ENV_DUMP_DIR: dumpDir,
        // A shared key in the daemon process env must never reach a child.
        ANTHROPIC_API_KEY: SK_DAEMON,
        OD_MULTI_USER_ALLOW_PROCESS_KEYS: '1',
      }),
    }).catch((error: unknown) => {
      startFailed(error);
      throw error;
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

  test('[P1] no binding anywhere → prefer falls back to the personal hub key', async () => {
    const { dumpDir, projectUnbound } = rt();
    const route = await expectCliMatchesRoute(projectUnbound, false);
    expect(route).toMatchObject({ mode: 'prefer', fallback: 'personal', route: { ok: false, reason: 'no_binding' } });
    await resetEnvDumps(dumpDir);
    const { terminal } = await runAsA(projectUnbound, 'personal');
    expect(terminal.status, JSON.stringify(terminal)).toBe('succeeded');
    const dumps = await readRunEnvDumps(dumpDir, 'claude');
    expect(dumps).toHaveLength(1);
    expect(dumps[0]!.env.ANTHROPIC_API_KEY).toBe(SK_A_PERSONAL);
  }, STEP_MS);

  test('[P1] project binding → the run uses the bound credential, not the personal key', async () => {
    const { apiA, dumpDir, projectBound } = rt();
    const created = await apiA('/api/credentials', { method: 'POST', body: { name: 'Project key', kind: 'native-api-key', agents: ['claude'], secret: SK_PROJECT } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bound = await apiA('/api/credential-bindings', { method: 'PUT', body: { scope: `project:${projectBound.project.id}`, runner: 'claude', credentialId: created.body.id } });
    expect(bound.status, JSON.stringify(bound.body)).toBe(201);
    projectBindingId = bound.body.binding.id as string;

    const route = await expectCliMatchesRoute(projectBound, false);
    expect(route).toMatchObject({ mode: 'prefer', fallback: null, route: { ok: true, layer: 'project', bindingId: projectBindingId, credential: { id: created.body.id } } });
    expect(JSON.stringify(route)).not.toContain(SK_PROJECT);
    await resetEnvDumps(dumpDir);
    const { runId, terminal } = await runAsA(projectBound, 'project');
    expect(terminal.status, JSON.stringify(terminal)).toBe('succeeded');
    const dumps = await readRunEnvDumps(dumpDir, 'claude');
    expect(dumps).toHaveLength(1);
    expect(dumps[0]!.env.ANTHROPIC_API_KEY).toBe(SK_PROJECT);
    expect(JSON.stringify(dumps[0]!.env)).not.toContain(SK_A_PERSONAL);
    expect(JSON.stringify(dumps[0]!.env)).not.toContain(SK_DAEMON);
    expect(hub.credentialAudit().filter((row) => row.action === 'credential_used' && row.details.runId === runId)).toEqual([
      expect.objectContaining({ target: created.body.id, details: expect.objectContaining({ layer: 'project', bindingId: projectBindingId }) }),
    ]);
  }, STEP_MS);

  test('[P1] a refused workspace layer does not fall through to the personal key', async () => {
    const { apiB, projectBound, projectUnbound } = rt();
    // B (Developer) binds B's own credential at the workspace, then disables it.
    const created = await apiB('/api/credentials', { method: 'POST', body: { name: 'Team key', kind: 'native-api-key', agents: ['claude'], secret: SK_WORKSPACE } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bound = await apiB('/api/credential-bindings', { method: 'PUT', body: { scope: `workspace:${WORKSPACE_ID}`, runner: 'claude', credentialId: created.body.id } });
    expect(bound.status, JSON.stringify(bound.body)).toBe(201);
    const disabled = await apiB(`/api/credentials/${encodeURIComponent(created.body.id)}`, { method: 'PATCH', body: { status: 'disabled' } });
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
    expect(disabled.body).toMatchObject({ status: 'disabled' });
    workspaceRefused = true;

    const route = await expectCliMatchesRoute(projectUnbound, true);
    expect(route).toMatchObject({ mode: 'prefer', fallback: null, route: { ok: false, reason: 'credential_disabled', layer: 'workspace' } });
    await expectRefusedRun(projectUnbound, 'refused-workspace', 'credential_disabled');
    // The project layer outranks the refused workspace layer while it holds a binding.
    if (projectBindingId) {
      const stillRouted = await expectCliMatchesRoute(projectBound, false);
      expect(stillRouted.route).toMatchObject({ ok: true, layer: 'project', bindingId: projectBindingId });
    }
  }, STEP_MS);

  test('[P1] unbinding the project binding → the next run meets the refused workspace layer', async () => {
    if (!projectBindingId) throw new Error('step 2 did not create the project binding; this step depends on it');
    if (!workspaceRefused) throw new Error('step 3 did not set up the refused workspace binding; this step depends on it');
    const { apiA, projectBound } = rt();
    const unbound = await apiA(`/api/credential-bindings/${encodeURIComponent(projectBindingId)}`, { method: 'DELETE' });
    expect(unbound.status, JSON.stringify(unbound.body)).toBe(204);
    const route = await expectCliMatchesRoute(projectBound, true);
    expect(route).toMatchObject({ mode: 'prefer', fallback: null, route: { ok: false, reason: 'credential_disabled', layer: 'workspace' } });
    await expectRefusedRun(projectBound, 'after-unbind', 'credential_disabled');
  }, STEP_MS);
});
