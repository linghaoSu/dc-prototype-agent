// @vitest-environment node

// F10c — the daemon principal layer against a real tools-dev daemon + web
// runtime and the fake collaboration hub's browser-login endpoints.
//
// One runtime, two browser sessions (A and B via separate cookie jars), one
// bearer principal, one run-scoped tool token, and the `od auth` CLI. Every
// request goes through the web proxy (`OD_PUBLIC_ORIGIN` = the web origin), so
// this exercises the same path a browser takes.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { createFakeAgentRuntimes } from '@/fake-agents';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot, type SmokeSuite } from '@/vitest/suite';

const execFileAsync = promisify(execFile);

const WORKSPACE_ID = 'ws-multi-user';
const MEMBER_A = { controlKey: 'odc_' + 'a'.repeat(40), memberId: 'mem-a', name: 'Ada', role: 'owner' as const, userId: 'user-a', email: 'ada@example.test' };
const MEMBER_B = { controlKey: 'odc_' + 'b'.repeat(40), memberId: 'mem-b', name: 'Bob', role: 'member' as const, userId: 'user-b', email: 'bob@example.test' };
const ENC_KEY = '11'.repeat(32);

type MeBody = {
  mode: string;
  principal: { kind: string; hubUserId?: string; via?: string; user?: { id: string; email: string } } | null;
  isolation: { kind: string; sharedProcessAcknowledged: boolean };
  hubOrigin: string | null;
};

async function json(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

let hub: FakeCollabHub;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-multi-user-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Multi-user workspace',
    clients: [MEMBER_A, MEMBER_B],
    // F10d: a hub account always has a personal workspace; the selector
    // middleware scopes headerless requests to it.
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

function multiUserEnv(webPort: number, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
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
    // Preflight refuses shared provider keys in the daemon env; a developer
    // shell may carry them.
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
    CODEX_API_KEY: undefined,
    OD_API_TOKEN: undefined,
    OD_DISABLE_API_AUTH: undefined,
    ...extra,
  };
}

async function runOd(suite: SmokeSuite, webUrl: string, args: string[], env: Record<string, string | undefined> = {}) {
  const cliEntry = join(e2eWorkspaceRoot(), 'apps', 'daemon', 'dist', 'cli.js');
  const childEnv: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: webUrl, ...env };
  delete childEnv.OD_CONTROL_KEY;
  delete childEnv.OD_CONTROL_KEY_FILE;
  delete childEnv.OD_AUTH_PROFILE;
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  try {
    const result = await execFileAsync(process.execPath, [cliEntry, ...args], { cwd: e2eWorkspaceRoot(), env: childEnv as NodeJS.ProcessEnv });
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error: unknown) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

describe('multi-user principal layer (F10c)', () => {
  test('[P1] cookies, bearers, tool tokens, CSRF, revocation, logout, SPA 302, and od auth', async () => {
    const suite = await createSmokeSuite('auth-multi-user-principal');
    await suite.with.toolsDev(async ({ webUrl, runtime }) => {
      const daemonUrl = `http://127.0.0.1:${runtime.daemonPort}`;
      const publicOrigin = new URL(webUrl).origin;

      // -- anonymous -----------------------------------------------------------
      const anon = await fetch(new URL('/api/projects', webUrl));
      expect(anon.status).toBe(401);
      expect((await json(anon)).error.code).toBe('PRINCIPAL_REQUIRED');
      const anonMe = await fetch(new URL('/api/auth/me', webUrl));
      expect(anonMe.status).toBe(200);
      expect((await json(anonMe)) as MeBody).toMatchObject({ mode: 'multi-user', principal: null, hubOrigin: hub.url });

      // -- browser login A -----------------------------------------------------
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub, { next: '/projects/first' });
      expect(a.landedAt).toBe(`${publicOrigin}/projects/first`);
      const aSessionCookie = `od_session=${a.jar.get('od_session')}`;
      const meA = (await json(await a.jar.fetch(new URL('/api/auth/me', webUrl)))) as MeBody;
      expect(meA.principal).toMatchObject({ kind: 'user', hubUserId: 'user-a', via: 'cookie', user: { email: 'ada@example.test' } });
      const exchange = hub.requestLog.find((entry) => entry.path === '/api/v1/auth/browser/exchange');
      expect(exchange).toBeDefined();
      const issued = hub.keysIssued();
      expect(issued).toHaveLength(1);
      expect(issued[0]!.memberId).toBe(MEMBER_A.memberId);

      // Identity headers never override the cookie (I4).
      const spoof = (await json(await a.jar.fetch(new URL('/api/auth/me', webUrl), {
        headers: { 'x-forwarded-user': 'user-b', 'x-od-app-user-id': 'user-b', 'x-od-workspace-member-id': MEMBER_B.memberId },
      }))) as MeBody;
      expect(spoof.principal?.hubUserId).toBe('user-a');

      // -- browser login B in a second jar ---------------------------------------
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const meB = (await json(await b.jar.fetch(new URL('/api/auth/me', webUrl)))) as MeBody;
      expect(meB.principal?.hubUserId).toBe('user-b');
      expect(a.jar.get('od_session')).not.toBe(b.jar.get('od_session'));
      // A is still A.
      expect(((await json(await a.jar.fetch(new URL('/api/auth/me', webUrl)))) as MeBody).principal?.hubUserId).toBe('user-a');

      // -- bearer B ------------------------------------------------------------
      const meCallsBefore = hub.requestLog.filter((e) => e.path === '/api/v1/me').length;
      const bearerHeaders = { authorization: `Bearer ${MEMBER_B.controlKey}` };
      const bearer1 = (await json(await fetch(new URL('/api/auth/me', webUrl), { headers: bearerHeaders }))) as MeBody;
      expect(bearer1.principal).toMatchObject({ kind: 'user', hubUserId: 'user-b', via: 'bearer' });
      const bearer2 = await fetch(new URL('/api/projects', webUrl), { headers: bearerHeaders });
      expect(bearer2.status).toBe(200);
      const meCalls = hub.requestLog.filter((e) => e.path === '/api/v1/me').slice(meCallsBefore);
      expect(meCalls).toHaveLength(1);
      expect(meCalls[0]!.authorizationKeyTail).toBe(MEMBER_B.controlKey.slice(-4));

      const runtimeBearer = await fetch(new URL('/api/projects', webUrl), { headers: { authorization: `Bearer ${issued[0]!.runtimeKey}` } });
      expect(runtimeBearer.status).toBe(401);

      // -- hub-side revocation of B's bearer honoured within OD_PRINCIPAL_CACHE_MS --
      hub.revokeKey(MEMBER_B.controlKey);
      const deadline = Date.now() + 5_000;
      let revokedStatus = 200;
      while (Date.now() < deadline) {
        revokedStatus = (await fetch(new URL('/api/projects', webUrl), { headers: bearerHeaders })).status;
        if (revokedStatus === 401) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(revokedStatus).toBe(401);

      // -- hub identity source down → 503, never 401 ----------------------------
      hub.setGitlabUnavailable(true);
      try {
        const down = await fetch(new URL('/api/projects', webUrl), { headers: { authorization: `Bearer ${MEMBER_A.controlKey}` } });
        expect(down.status).toBe(503);
        expect((await json(down)).error.code).toBe('HUB_UNAVAILABLE');
      } finally {
        hub.setGitlabUnavailable(false);
      }
      const back = await fetch(new URL('/api/projects', webUrl), { headers: { authorization: `Bearer ${MEMBER_A.controlKey}` } });
      expect(back.status).toBe(200);

      // -- CSRF: cookie mutation needs Origin === OD_PUBLIC_ORIGIN ---------------
      const evil = await a.jar.fetch(new URL('/api/projects', webUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ id: randomUUID(), name: 'evil' }),
      });
      expect(evil.status).toBe(403);
      expect((await json(evil)).error.code).toBe('CSRF_ORIGIN_MISMATCH');

      // -- A runs a fake agent whose child uses OD_TOOL_TOKEN (I11) ----------------
      const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const putConfig = await a.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT',
        headers: sameOrigin,
        body: JSON.stringify({
          agentCliEnv: { codex: fakeAgents.codex.env },
          designSystemId: null,
          onboardingCompleted: true,
          skillId: null,
          telemetry: { artifactManifest: true, content: false, metrics: false },
        }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      const projectResp = await a.jar.fetch(new URL('/api/projects', webUrl), {
        method: 'POST',
        headers: sameOrigin,
        body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name: 'Multi-user tool token project', pendingPrompt: null, skillId: null }),
      });
      expect(projectResp.status).toBe(200);
      const project = (await json(projectResp)) as { conversationId: string; project: { id: string } };
      const startedAt = Date.now();
      const cookieHeaders = { cookie: a.jar.header(), origin: publicOrigin };
      const assistantMessageId = `assistant-${startedAt}`;
      const run = await startRun(webUrl, {
        agentId: 'codex',
        assistantMessageId,
        clientRequestId: `req-${startedAt}`,
        conversationId: project.conversationId,
        designSystemId: null,
        message: "Create today's daily digest as a Live Artifact.",
        model: 'default',
        projectId: project.project.id,
        reasoning: 'default',
        skillId: null,
      }, cookieHeaders);
      const terminal = await waitForRunTerminal(webUrl, run.runId, { headers: cookieHeaders, timeoutMs: 30_000 });
      expect(terminal.status).toBe('succeeded');

      // -- SPA challenge -------------------------------------------------------------
      // In tools-dev the daemon serves no static shell (the Next dev server owns
      // the document), so the daemon's SPA 302 is exercised by the daemon-level
      // integration test against a static dir. Here we assert the raw daemon
      // port applies no loopback bypass to /api (I3) and that the login route is
      // reachable anonymously and points at the hub.
      const rawAnon = await fetch(new URL('/api/projects', daemonUrl));
      expect(rawAnon.status).toBe(401);
      const loginRedirect = await fetch(new URL('/api/auth/login?next=%2Fprojects', webUrl), { redirect: 'manual' });
      expect(loginRedirect.status).toBe(302);
      const authorize = new URL(loginRedirect.headers.get('location')!);
      expect(authorize.origin).toBe(hub.url);
      expect(authorize.searchParams.get('redirect_uri')).toBe(`${publicOrigin}/api/auth/callback`);

      // -- hub log hygiene ---------------------------------------------------------
      const exchangeBody = exchange as unknown as { authorizationKeyTail: string | null };
      expect(exchangeBody.authorizationKeyTail).toBeNull();
      const aTail = issued[0]!.controlKey.slice(-4);
      const aMeCalls = hub.requestLog.filter((e) => e.path === '/api/v1/me' && e.memberId === MEMBER_A.memberId);
      for (const call of aMeCalls) expect([aTail, MEMBER_A.controlKey.slice(-4)]).toContain(call.authorizationKeyTail);

      // -- od auth CLI ---------------------------------------------------------------
      const whoamiB = await runOd(suite, webUrl, ['auth', 'whoami', '--json'], { OD_CONTROL_KEY: MEMBER_A.controlKey });
      expect(whoamiB.code, whoamiB.stderr).toBe(0);
      expect(JSON.parse(whoamiB.stdout).principal).toMatchObject({ kind: 'user', hubUserId: 'user-a', via: 'bearer' });
      const login = await runOd(suite, webUrl, ['auth', 'login'], { OD_CONTROL_KEY: MEMBER_A.controlKey });
      expect(login.code, login.stderr).toBe(0);
      expect(login.stdout).toContain('Signed in as ada@example.test (user-a)');
      const logoutCli = await runOd(suite, webUrl, ['auth', 'logout', '--json'], { OD_CONTROL_KEY: MEMBER_A.controlKey });
      expect(logoutCli.code, logoutCli.stderr).toBe(0);
      expect(JSON.parse(logoutCli.stdout).revoked.hub).toBe('revoked');
      const whoamiAfter = await runOd(suite, webUrl, ['auth', 'whoami'], { OD_CONTROL_KEY: MEMBER_A.controlKey });
      expect(whoamiAfter.code).toBe(1);
      expect(whoamiAfter.stdout).toContain('not signed in');
      const noKey = await runOd(suite, webUrl, ['auth', 'login']);
      expect(noKey.code).toBe(2);
      expect(noKey.stdout).toContain('Sign in options');

      // -- logout A: two hub revokes, cookie 401 afterwards ------------------------
      const revokesBefore = hub.requestLog.filter((e) => e.path === '/api/v1/auth/revoke').length;
      const logout = await a.jar.fetch(new URL('/api/auth/logout', webUrl), { method: 'POST', headers: { origin: publicOrigin } });
      expect(logout.status).toBe(200);
      expect(await json(logout)).toEqual({ ok: true, revoked: { local: true, hub: 'revoked' } });
      const revokes = hub.requestLog.filter((e) => e.path === '/api/v1/auth/revoke').slice(revokesBefore);
      expect(revokes).toHaveLength(2);
      expect(revokes.map((r) => r.authorizationKeyTail).sort()).toEqual([issued[0]!.controlKey.slice(-4), issued[0]!.runtimeKey.slice(-4)].sort());
      expect(a.jar.has('od_session')).toBe(false);
      // Re-present the revoked cookie value explicitly: revoked, not merely cleared.
      const afterLogout = await fetch(new URL('/api/projects', webUrl), { headers: { cookie: aSessionCookie } });
      expect(afterLogout.status).toBe(401);
      expect((await json(afterLogout)).error.details.reason).toBe('revoked');
      // B is unaffected by A's logout.
      expect(((await json(await b.jar.fetch(new URL('/api/auth/me', webUrl)))) as MeBody).principal?.hubUserId).toBe('user-b');

      await suite.report.json('multi-user/hub-request-log.json', hub.requestLog);
    }, {
      env: (ports) => multiUserEnv(ports.webPort),
    });
  }, 240_000);

  test('[P1] startup preflight refuses an unsafe multi-user environment', async () => {
    const suite = await createSmokeSuite('auth-multi-user-preflight');
    try {
      await suite.with.toolsDevExpectStartFailure(
        (ports) => multiUserEnv(ports.webPort, { OD_SESSION_ENC_KEY: undefined }),
        /SESSION_ENC_KEY_MISSING/,
      );
      await suite.with.toolsDevExpectStartFailure(
        (ports) => multiUserEnv(ports.webPort, { ANTHROPIC_API_KEY: 'x' }),
        /PROCESS_ENV_HAS_CREDENTIALS/,
      );
      await suite.with.toolsDevExpectStartFailure(
        (ports) => multiUserEnv(ports.webPort, { OD_MULTI_USER_ALLOW_SHARED_PROCESS: undefined }),
        /ISOLATION_SHARED_PROCESS/,
      );
      await suite.finalize({ success: true });
    } catch (error) {
      await suite.finalize({ success: false, error });
      throw error;
    }
  }, 240_000);
});
