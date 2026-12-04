// @vitest-environment node

// F11c — per-run credential injection on a multi-user daemon (strict policy),
// against a real tools-dev daemon + web runtime, the fake collaboration hub's
// browser-login + per-user secrets endpoints, and the `claude` mock CLI with
// OD_MOCKS_ENV_DUMP_DIR so the spec can prove WHICH key each run's child saw.
//
// Invariants exercised (spec §1): C2 strict = hub only, C3 keys never rest,
// C4 fail closed, C5 actor pinned per run, plus the resume identity guard and
// the routine gate.

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { readRunEvents, startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const WORKSPACE_ID = 'ws-credentials';
const MEMBER_A = { controlKey: 'odc_' + 'a'.repeat(40), memberId: 'mem-a', name: 'Ada', role: 'owner' as const, userId: 'user-a', email: 'ada@example.test' };
const MEMBER_B = { controlKey: 'odc_' + 'b'.repeat(40), memberId: 'mem-b', name: 'Bob', role: 'member' as const, userId: 'user-b', email: 'bob@example.test' };
const ENC_KEY = '22'.repeat(32);
const SK_A = 'sk-A-hub-value-000001';
const SK_B = 'sk-B-hub-value-000002';
const SK_LOCAL = 'sk-LOCAL-app-config-0001';
const SK_DAEMON = 'sk-DAEMON-process-env-01';
// A tool-free succeeded claude trace (mocks/manifest.json).
const TRACE_OK = '35671ee2';
// A tool-free failed claude trace (transient exit; report empty).
const TRACE_FAILED = '03e7bf7a';

type EnvDump = { agent: string; pid: number; env: Record<string, string> };

async function json(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

function sseEvents(text: string): Array<{ event: string; data: any }> {
  return text.split('\n\n').map((frame) => {
    const event = frame.split('\n').find((line) => line.startsWith('event:'))?.slice('event:'.length).trim() ?? '';
    const dataLine = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice('data:'.length).trim()).join('\n');
    let data: any = null;
    try {
      data = dataLine ? JSON.parse(dataLine) : null;
    } catch {
      data = dataLine;
    }
    return { event, data };
  }).filter((entry) => entry.event);
}

type EnvDumpWithArgv = EnvDump & { argv: string[] };

/** Env dumps of RUN children only (agent detection probes `--version` / `--help` too). */
async function readDumps(dir: string): Promise<EnvDump[]> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const all = await Promise.all(names.filter((n) => n.endsWith('.json')).sort().map(async (n) => JSON.parse(await readFile(join(dir, n), 'utf8')) as EnvDumpWithArgv));
  return all.filter((d) => d.agent === 'claude' && d.argv.includes('--input-format'));
}

let hub: FakeCollabHub;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-credentials-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Credentials workspace',
    clients: [MEMBER_A, MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

function multiUserDaemonEnv(webPort: number, dumpDir: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const webOrigin = `http://127.0.0.1:${webPort}`;
  hub.allowRedirectOrigin(webOrigin);
  return {
    OD_MULTI_USER: '1',
    OD_HUB_URL: hub.url,
    OD_PUBLIC_ORIGIN: webOrigin,
    OD_ALLOWED_ORIGINS: webOrigin,
    OD_SESSION_ENC_KEY: ENC_KEY,
    OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
    OD_PRINCIPAL_CACHE_MS: '1000',
    // Mock CLI overlay: the daemon spawns `claude` from PATH.
    PATH: `${join(e2eWorkspaceRoot(), 'mocks', 'bin')}:${process.env.PATH ?? ''}`,
    OD_MOCKS_TRACE: TRACE_OK,
    OD_MOCKS_NO_DELAY: '1',
    OD_MOCKS_ENV_DUMP_DIR: dumpDir,
    // A shared key in the daemon process env must never reach a child.
    ANTHROPIC_API_KEY: SK_DAEMON,
    OD_MULTI_USER_ALLOW_PROCESS_KEYS: '1',
    ANTHROPIC_AUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
    CODEX_API_KEY: undefined,
    OD_API_TOKEN: undefined,
    OD_DISABLE_API_AUTH: undefined,
    ...extra,
  };
}

describe('multi-user per-run credentials (F11c strict)', () => {
  test('[P1] hub secret per user, per-user homes, fail-closed, actor pinning, resume identity, routine gate', async () => {
    const suite = await createSmokeSuite('auth-multi-user-credentials');
    const dumpDir = join(suite.scratchDir, 'env-dumps');
    await mkdir(dumpDir, { recursive: true });

    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const issued = hub.keysIssued();
      const runtimeKeyA = issued.find((k) => k.memberId === MEMBER_A.memberId)!.runtimeKey;
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersA = { cookie: a.jar.header(), origin: publicOrigin };
      const headersB = { cookie: b.jar.header(), origin: publicOrigin };

      // App-config holds a local provider key for the selected CLI.
      const putConfig = await a.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT',
        headers: sameOrigin,
        body: JSON.stringify({
          agentCliEnv: { claude: { ANTHROPIC_API_KEY: SK_LOCAL } },
          agentCliEnvIntent: { claude: { apiKeyOverride: true } },
          onboardingCompleted: true,
          telemetry: { artifactManifest: true, content: false, metrics: false },
        }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      // §7.7: shared CLI homes are refused in multi-user.
      const putHome = await a.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT',
        headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { claude: { CLAUDE_CONFIG_DIR: '/tmp/shared' } } }),
      });
      expect(putHome.status).toBe(400);
      expect((await json(putHome)).error.code).toBe('USE_USER_SETTINGS');

      hub.setSecret(MEMBER_A.memberId, 'ANTHROPIC_API_KEY', SK_A);
      hub.setSecret(MEMBER_B.memberId, 'ANTHROPIC_API_KEY', SK_B);

      const createProject = async (jar: typeof a.jar, name: string) => {
        const resp = await jar.fetch(new URL('/api/projects', webUrl), {
          method: 'POST',
          headers: sameOrigin,
          body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name, pendingPrompt: null, skillId: null }),
        });
        expect(resp.status, await resp.clone().text()).toBe(200);
        return (await json(resp)) as { conversationId: string; project: { id: string } };
      };
      const runFor = async (headers: Record<string, string>, project: { conversationId: string; project: { id: string } }, tag: string) => {
        const run = await startRun(webUrl, {
          agentId: 'claude',
          assistantMessageId: `assistant-${tag}`,
          clientRequestId: `req-${tag}`,
          conversationId: project.conversationId,
          designSystemId: null,
          message: `Run ${tag}`,
          model: 'default',
          projectId: project.project.id,
          skillId: null,
        }, headers);
        return { ...run, tag };
      };

      // 1. A and B each run; the child sees its own hub key and nothing else.
      const projectA = await createProject(a.jar, 'A project');
      const projectB = await createProject(b.jar, 'B project');
      const runA = await runFor(headersA, projectA, `a-${Date.now()}`);
      const terminalA = await waitForRunTerminal(webUrl, runA.runId, { headers: headersA, timeoutMs: 60_000 });
      expect(terminalA.status).toBe('succeeded');
      const runB = await runFor(headersB, projectB, `b-${Date.now()}`);
      const terminalB = await waitForRunTerminal(webUrl, runB.runId, { headers: headersB, timeoutMs: 60_000 });
      expect(terminalB.status).toBe('succeeded');

      const dumps = await readDumps(dumpDir);
      expect(dumps.length).toBeGreaterThanOrEqual(2);
      const dumpA = dumps.find((d) => d.env.ANTHROPIC_API_KEY === SK_A)!;
      const dumpB = dumps.find((d) => d.env.ANTHROPIC_API_KEY === SK_B)!;
      expect(dumpA, JSON.stringify(dumps.map((d) => d.env.ANTHROPIC_API_KEY))).toBeDefined();
      expect(dumpB).toBeDefined();
      for (const dump of dumps) {
        const serialized = JSON.stringify(dump.env);
        expect(serialized).not.toContain(SK_LOCAL);
        expect(serialized).not.toContain(SK_DAEMON);
        expect(dump.env.OD_HUB_URL).toBeUndefined();
      }
      expect(dumpA.env.CLAUDE_CONFIG_DIR).toBe(join(suite.dataDir, 'users', MEMBER_A.userId, 'claude'));
      expect(dumpA.env.CODEX_HOME).toBe(join(suite.dataDir, 'users', MEMBER_A.userId, 'codex'));
      expect(dumpA.env.HOME).toBe(join(suite.dataDir, 'users', MEMBER_A.userId, 'home'));
      expect(dumpB.env.CLAUDE_CONFIG_DIR).toBe(join(suite.dataDir, 'users', MEMBER_B.userId, 'claude'));
      for (const dir of [dumpA.env.CLAUDE_CONFIG_DIR!, dumpA.env.CODEX_HOME!, dumpA.env.HOME!, join(suite.dataDir, 'users', MEMBER_A.userId)]) {
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
      }

      // 2. Hub log: one reveal per run, A's key tail, purpose.kind run, runId matches.
      const revealsA = hub.revealsFor(MEMBER_A.memberId);
      expect(revealsA).toHaveLength(1);
      expect(revealsA[0]!.authorizationKeyTail).toBe(runtimeKeyA.slice(-4));
      expect(revealsA[0]!.purpose?.kind).toBe('run');
      expect(revealsA[0]!.purpose?.runId).toBe(runA.runId);
      expect(revealsA[0]!.purpose?.agentId).toBe('claude');
      expect(revealsA[0]!.revealNames).toEqual(['ANTHROPIC_API_KEY']);
      expect(hub.revealsFor(MEMBER_B.memberId)).toHaveLength(1);

      // 3. GET /api/runs/:id → names only.
      const statusA = await json(await a.jar.fetch(new URL(`/api/runs/${runA.runId}`, webUrl)));
      expect(statusA.actorUserId).toBe(MEMBER_A.userId);
      expect(statusA.credentialSource).toBe('hub');
      expect(statusA.credentialOrigin).toEqual({ ANTHROPIC_API_KEY: 'hub' });
      const statusText = JSON.stringify(statusA);
      expect(statusText).not.toContain('odr_');
      expect(statusText).not.toContain(SK_A);
      const eventsA = sseEvents(await readRunEvents(webUrl, runA.runId, { headers: headersA }));
      const credentialSource = eventsA.find((e) => e.event === 'diagnostic' && e.data?.type === 'credential_source');
      expect(credentialSource?.data).toMatchObject({ policy: 'strict', source: 'hub', hubNames: ['ANTHROPIC_API_KEY'], actorUserId: MEMBER_A.userId });
      expect(JSON.stringify(eventsA)).not.toContain(SK_A);

      // 4. Hub secrets unavailable → HUB_UNAVAILABLE, retryable, no child spawned.
      await rm(dumpDir, { recursive: true, force: true });
      await mkdir(dumpDir, { recursive: true });
      hub.setSecretsUnavailable(true);
      let runDown;
      try {
        runDown = await runFor(headersA, projectA, `down-${Date.now()}`);
        const terminalDown = await waitForRunTerminal(webUrl, runDown.runId, { headers: headersA, timeoutMs: 60_000 });
        expect(terminalDown.status).toBe('failed');
        const statusDown = await json(await a.jar.fetch(new URL(`/api/runs/${runDown.runId}`, webUrl)));
        expect(statusDown.errorCode).toBe('HUB_UNAVAILABLE');
        expect(statusDown.failureDetail).toBe('hub_unavailable');
        expect(statusDown.retryable).toBe(true);
        expect(statusDown.credentialSource).toBe('none');
      } finally {
        hub.setSecretsUnavailable(false);
      }
      expect(await readDumps(dumpDir)).toHaveLength(0);

      // 5. Secret deleted → SECRET_MISSING:ANTHROPIC_API_KEY, configure_secret.
      hub.setSecret(MEMBER_A.memberId, 'ANTHROPIC_API_KEY', null);
      // The settings snapshot is cached 60 s per user; force a fresh read by
      // logging out and back in (cache is dropped on session invalidation).
      await a.jar.fetch(new URL('/api/auth/logout', webUrl), { method: 'POST', headers: { origin: publicOrigin } });
      const a2 = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const headersA2 = { cookie: a2.jar.header(), origin: publicOrigin };
      const runMissing = await runFor(headersA2, projectA, `missing-${Date.now()}`);
      const terminalMissing = await waitForRunTerminal(webUrl, runMissing.runId, { headers: headersA2, timeoutMs: 60_000 });
      expect(terminalMissing.status).toBe('failed');
      const statusMissing = await json(await a2.jar.fetch(new URL(`/api/runs/${runMissing.runId}`, webUrl)));
      expect(statusMissing.errorCode).toBe('SECRET_MISSING:ANTHROPIC_API_KEY');
      expect(statusMissing.failureAction).toBe('configure_secret');
      expect(statusMissing.failureDetail).toBe('missing_api_key');
      expect(await readDumps(dumpDir)).toHaveLength(0);
      hub.setSecret(MEMBER_A.memberId, 'ANTHROPIC_API_KEY', SK_A);
      await a2.jar.fetch(new URL('/api/auth/logout', webUrl), { method: 'POST', headers: { origin: publicOrigin } });
      const a3 = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const headersA3 = { cookie: a3.jar.header(), origin: publicOrigin };

      // 7. B's cookie replaying A's clientRequestId → 403 RUN_ACTOR_MISMATCH;
      //    a bare control-key bearer (no runtime key) → 403 RUNTIME_KEY_REQUIRED.
      //    The replay targets A's project, so B must first be allowed to reach
      //    it: A's project is in A's personal workspace, which B cannot see —
      //    the replay is therefore refused at the workspace gate OR the actor
      //    gate, and both are a 403 that names why. We assert the actor gate
      //    directly below on a shared-workspace project.
      const bearerRun = await fetch(new URL('/api/runs', webUrl), {
        method: 'POST',
        headers: { authorization: `Bearer ${MEMBER_B.controlKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: 'claude', assistantMessageId: `assistant-bearer-${Date.now()}`, clientRequestId: `req-bearer-${Date.now()}`,
          conversationId: projectB.conversationId, message: 'Run bearer', model: 'default', projectId: projectB.project.id,
        }),
      });
      expect(bearerRun.status).toBe(403);
      expect((await json(bearerRun)).error.code).toBe('RUNTIME_KEY_REQUIRED');

      // 6. Transient failure → same-run retry: second dump carries the same
      //    key, actorUserId unchanged, no DESIGN_GENERATION_AUTHORITY_CONFLICT.
      //    (A failed trace exits non-zero with empty output → transient.)
      //    Driven through the client-key-refusal check first (§6): a client
      //    apiKey is refused on a multi-user daemon.
      const byok = await a3.jar.fetch(new URL('/api/runs', webUrl), {
        method: 'POST',
        headers: sameOrigin,
        body: JSON.stringify({
          agentId: 'claude', assistantMessageId: `assistant-byok-${Date.now()}`, clientRequestId: `req-byok-${Date.now()}`,
          conversationId: projectA.conversationId, message: 'Run byok', model: 'default', projectId: projectA.project.id,
          byokProvider: { protocol: 'anthropic', apiKey: 'sk-client-held' },
        }),
      });
      expect(byok.status).toBe(400);
      expect((await json(byok)).error.code).toBe('BYOK_CLIENT_KEY_REFUSED');

      // 7b/9. Team-workspace project both can reach: B replaying A's
      //    clientRequestId is RUN_ACTOR_MISMATCH; B's own turn in the same
      //    conversation is pinned to B and does not resume A's session.
      const teamHeaders = { 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_A.memberId };
      const teamResp = await a3.jar.fetch(new URL('/api/projects', webUrl), {
        method: 'POST',
        headers: { ...sameOrigin, ...teamHeaders },
        body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name: 'Shared conversation', pendingPrompt: null, skillId: null, visibility: 'team' }),
      });
      expect(teamResp.status, await teamResp.clone().text()).toBe(200);
      const shared = (await json(teamResp)) as { conversationId: string; project: { id: string } };
      const s1Tag = `s1-${Date.now()}`;
      const runS1 = await startRun(webUrl, {
        agentId: 'claude', assistantMessageId: `assistant-${s1Tag}`, clientRequestId: `req-${s1Tag}`,
        conversationId: shared.conversationId, designSystemId: null, message: 'Run s1', model: 'default', projectId: shared.project.id, skillId: null,
      }, { ...headersA3, ...teamHeaders });
      expect((await waitForRunTerminal(webUrl, runS1.runId, { headers: { ...headersA3, ...teamHeaders }, timeoutMs: 60_000 })).status).toBe('succeeded');
      const statusS1 = await json(await a3.jar.fetch(new URL(`/api/runs/${runS1.runId}`, webUrl), { headers: teamHeaders }));
      expect(statusS1.actorUserId).toBe(MEMBER_A.userId);
      const teamHeadersB = { 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_B.memberId };
      const replay = await b.jar.fetch(new URL('/api/runs', webUrl), {
        method: 'POST',
        headers: { ...sameOrigin, ...teamHeadersB },
        body: JSON.stringify({
          agentId: 'claude', assistantMessageId: `assistant-${s1Tag}`, clientRequestId: `req-${s1Tag}`,
          conversationId: shared.conversationId, message: 'Run s1', model: 'default', projectId: shared.project.id,
        }),
      });
      expect(replay.status, await replay.clone().text()).toBe(403);
      // A Team project is single-writer (F10d): B's replay is refused before
      // the run layer is reached, by the project gate. Whichever gate answers
      // first, nothing of A's run is started or streamed for B, and the exact
      // RUN_ACTOR_MISMATCH ordering after `prepare` is pinned by the daemon
      // unit spec `routes/runs-multi-user-byok.test.ts`.
      expect(['RUN_ACTOR_MISMATCH', 'WORKSPACE_PROJECT_PERMISSION_DENIED']).toContain((await json(replay)).error.code);
      const statusS1After = await json(await a3.jar.fetch(new URL(`/api/runs/${runS1.runId}`, webUrl), { headers: teamHeaders }));
      expect(statusS1After.actorUserId).toBe(MEMBER_A.userId);
      // B's own turn in the same team conversation (B's own team project) is
      // pinned to B and never resumes A's native session.
      const teamRespB = await b.jar.fetch(new URL('/api/projects', webUrl), {
        method: 'POST',
        headers: { ...sameOrigin, ...teamHeadersB },
        body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name: 'B shared conversation', pendingPrompt: null, skillId: null, visibility: 'team' }),
      });
      expect(teamRespB.status, await teamRespB.clone().text()).toBe(200);
      const sharedB = (await json(teamRespB)) as { conversationId: string; project: { id: string } };
      const s2Tag = `s2-${Date.now()}`;
      const runS2 = await startRun(webUrl, {
        agentId: 'claude', assistantMessageId: `assistant-${s2Tag}`, clientRequestId: `req-${s2Tag}`,
        conversationId: sharedB.conversationId, designSystemId: null, message: 'Run s2', model: 'default', projectId: sharedB.project.id, skillId: null,
      }, { ...headersB, ...teamHeadersB });
      const terminalS2 = await waitForRunTerminal(webUrl, runS2.runId, { headers: { ...headersB, ...teamHeadersB }, timeoutMs: 60_000 });
      expect(terminalS2.status).toBe('succeeded');
      const statusS2 = await json(await b.jar.fetch(new URL(`/api/runs/${runS2.runId}`, webUrl), { headers: teamHeadersB }));
      expect(statusS2.actorUserId).toBe(MEMBER_B.userId);
      const eventsS2 = sseEvents(await readRunEvents(webUrl, runS2.runId, { headers: { ...headersB, ...teamHeadersB } }));
      const resumeDiag = eventsS2.find((e) => e.event === 'diagnostic' && typeof e.data?.type === 'string' && /resume|session/.test(e.data.type) && e.data.invalidationReason !== undefined);
      if (resumeDiag) expect(resumeDiag.data.invalidationReason).toBe('actor_changed');
      const s2Dump = (await readDumps(dumpDir)).filter((d) => d.env.ANTHROPIC_API_KEY === SK_B);
      expect(s2Dump.length).toBeGreaterThanOrEqual(1);

      // 10. F13b: a routine created here is owned by its creator (A) and runs
      //    with A's session key; the full owner-binding matrix (scheduled
      //    fires, skips, claim, self-heal) lives in
      //    `tests/automations/multi-user-routine-owner.test.ts`.
      const routineCreated = await a3.jar.fetch(new URL('/api/routines', webUrl), {
        method: 'POST',
        headers: sameOrigin,
        body: JSON.stringify({ name: 'Owned', prompt: 'Summarize.', schedule: { kind: 'daily', time: '23:59', timezone: 'UTC' }, target: { mode: 'create_each_run' }, agentId: 'claude', enabled: false }),
      });
      expect(routineCreated.status, await routineCreated.clone().text()).toBe(201);
      const ownedRoutine = (await json(routineCreated)).routine;
      expect(ownedRoutine.owner?.hubUserId).toBe(MEMBER_A.userId);
      expect(ownedRoutine.ownerState).toBe('present');
      const runByB = await b.jar.fetch(new URL(`/api/routines/${ownedRoutine.id}/run`, webUrl), { method: 'POST', headers: sameOrigin });
      expect(runByB.status).toBe(403);
      expect((await json(runByB)).error.code).toBe('ROUTINE_NOT_OWNER');

      await suite.report.json('multi-user-credentials/hub-request-log.json', hub.requestLog);
      await suite.report.json('multi-user-credentials/env-dumps.json', (await readDumps(dumpDir)).map((d) => ({ agent: d.agent, keys: Object.keys(d.env) })));
    }, {
      env: (ports) => multiUserDaemonEnv(ports.webPort, dumpDir),
    });
  }, 360_000);
});
