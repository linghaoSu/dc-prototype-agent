// @vitest-environment node

// F14a — GitLab OAuth scope growth + consent at the daemon HTTP boundary
// (slice spec §9 T9-e/T9-g), against a real tools-dev daemon + web runtime
// and the fake collaboration hub.
//
// One cookie user with an insufficient (`read_user`) grant: `GET
// /api/auth/gitlab` says so with exactly the contract fields, `POST
// /api/auth/gitlab/reconsent` hands back a hub URL, driving that URL like a
// browser lands on `/api/auth/gitlab/callback?reconsent=ok`, and the next GET
// is sufficient. Service principals are refused; `od auth gitlab` mirrors it.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { createSmokeSuite, e2eWorkspaceRoot, type SmokeSuite } from '@/vitest/suite';

const execFileAsync = promisify(execFile);

const WORKSPACE_ID = 'ws-gitlab-scope';
const MEMBER_A = { controlKey: 'odc_' + 'g'.repeat(40), memberId: 'mem-g1', name: 'Grace', role: 'owner' as const, userId: 'user-g1', email: 'grace@example.test', gitlab: { id: 4711, username: 'grace' } };
const ENC_KEY = '22'.repeat(32);
/** A real service principal (OD_API_TOKEN Bearer): it has no hub account, hence no grant (T9-e). */
const API_TOKEN = 'service-token-' + 'g'.repeat(32);
const PAGES = 'https://pages.example.test';
const CONTRACT_KEYS = ['id', 'pagesUrl', 'reconsentPath', 'scope', 'scopeSufficient', 'url', 'username'];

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
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-gitlab-scope-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'GitLab scope workspace',
    clients: [MEMBER_A],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [], gitlabPagesUrl: PAGES },
  });
});

afterAll(async () => {
  await hub?.close();
});

function multiUserEnv(webPort: number): Record<string, string | undefined> {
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
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
    CODEX_API_KEY: undefined,
    OD_API_TOKEN: API_TOKEN,
    OD_DISABLE_API_AUTH: undefined,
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

describe('multi-user GitLab scope + consent (F14a)', () => {
  test('[P1] insufficient grant → status, reconsent round-trip, service principal refused, CLI parity', async () => {
    const suite = await createSmokeSuite('auth-multi-user-gitlab-scope');

    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;

      // -- anonymous: the consent surface needs a principal ------------------------
      const anon = await fetch(new URL('/api/auth/gitlab', webUrl));
      expect(anon.status).toBe(401);
      expect((await json(anon)).error.code).toBe('PRINCIPAL_REQUIRED');

      // -- cookie user with an insufficient grant -------------------------------
      hub.setGitLabScope(MEMBER_A.memberId, 'read_user');
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const status1 = await a.jar.fetch(new URL('/api/auth/gitlab', webUrl));
      expect(status1.status).toBe(200);
      expect(status1.headers.get('cache-control')).toBe('no-store');
      const body1 = await json(status1);
      // A8: exactly the contract fields, nothing token-shaped.
      expect(Object.keys(body1).sort()).toEqual(CONTRACT_KEYS);
      expect(body1).toEqual({
        url: hub.url,
        pagesUrl: PAGES,
        id: 4711,
        username: 'grace',
        scope: ['read_user'],
        scopeSufficient: false,
        reconsentPath: '/api/auth/gitlab/reconsent',
      });

      // -- CLI mirrors it: exit 1 while consent is needed --------------------------
      const cliBefore = await runOd(suite, webUrl, ['auth', 'gitlab', 'status', '--json'], { OD_CONTROL_KEY: MEMBER_A.controlKey });
      expect(cliBefore.code).toBe(1);
      expect(JSON.parse(cliBefore.stdout)).toMatchObject({ scopeSufficient: false, username: 'grace' });
      const cliHuman = await runOd(suite, webUrl, ['auth', 'gitlab', 'status'], { OD_CONTROL_KEY: MEMBER_A.controlKey });
      expect(cliHuman.code).toBe(1);
      expect(cliHuman.stdout).toContain('needs consent');
      expect(cliHuman.stdout).not.toMatch(/\b(repo|branch|commit|push|clone)\b/i);

      // -- reconsent: cookie mutation needs the same-origin Origin header (CSRF) -----
      const csrf = await a.jar.fetch(new URL('/api/auth/gitlab/reconsent', webUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: '{}',
      });
      expect(csrf.status).toBe(403);

      const started = await a.jar.fetch(new URL('/api/auth/gitlab/reconsent', webUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: publicOrigin },
        body: '{}',
      });
      expect(started.status).toBe(200);
      const consent = await json(started);
      expect(consent.scope).toEqual(['read_user', 'api', 'write_repository']);
      const authorizationUrl = new URL(consent.authorizationUrl);
      expect(authorizationUrl.origin).toBe(new URL(hub.url).origin);
      expect(authorizationUrl.pathname).toBe('/console/oauth/reconsent');
      const hubReconsent = hub.requestLog.find((entry) => entry.path === '/api/v1/auth/reconsent');
      expect(hubReconsent?.authorizationKeyTail).toBeDefined();

      // -- the browser drives hub → daemon callback -----------------------------------
      const hubHop = await fetch(authorizationUrl, { redirect: 'manual' });
      expect(hubHop.status).toBe(302);
      const landing = new URL(hubHop.headers.get('location')!);
      expect(landing.origin).toBe(publicOrigin);
      expect(landing.pathname).toBe('/api/auth/gitlab/callback');
      expect(landing.searchParams.get('reconsent')).toBe('ok');
      // The callback is an open path: no cookie needed, no key minted.
      const keysBefore = hub.keysIssued().length;
      const callback = await fetch(landing, { redirect: 'manual' });
      expect(callback.status).toBe(200);
      expect(callback.headers.get('content-type')).toMatch(/text\/html/);
      const html = await callback.text();
      expect(html).toContain('Access granted');
      // Return link is a pathname the web router routes (`/settings` → personal Settings view).
      expect(html).toContain('href="/settings"');
      expect(hub.keysIssued().length).toBe(keysBefore);
      expect(hub.reconsentsFor(MEMBER_A.memberId)).toBe(1);

      // -- the grant is wider now; the session that asked is untouched -----------------
      const status2 = await json(await a.jar.fetch(new URL('/api/auth/gitlab', webUrl)));
      expect(status2.scopeSufficient).toBe(true);
      expect(status2.scope).toEqual(['api', 'read_user', 'write_repository']);
      const me = await json(await a.jar.fetch(new URL('/api/auth/me', webUrl)));
      expect(me.principal).toMatchObject({ kind: 'user', hubUserId: 'user-g1', via: 'cookie' });

      const cliAfter = await runOd(suite, webUrl, ['auth', 'gitlab', 'status', '--json'], { OD_CONTROL_KEY: MEMBER_A.controlKey });
      expect(cliAfter.code).toBe(0);
      expect(JSON.parse(cliAfter.stdout).scopeSufficient).toBe(true);

      // -- CLI reconsent prints the URL and never opens a browser under --json --------
      const cliReconsent = await runOd(suite, webUrl, ['auth', 'gitlab', 'reconsent', '--json'], { OD_CONTROL_KEY: MEMBER_A.controlKey });
      expect(cliReconsent.code).toBe(0);
      const cliBody = JSON.parse(cliReconsent.stdout);
      expect(new URL(cliBody.authorizationUrl).pathname).toBe('/console/oauth/reconsent');
      expect(cliBody.opened).toBe(false);

      // -- declining at GitLab lands on the daemon with an error page ------------------
      const denied = new URL(cliBody.authorizationUrl);
      denied.searchParams.set('__e2e_deny', '1');
      const deniedHop = await fetch(denied, { redirect: 'manual' });
      const deniedLanding = new URL(deniedHop.headers.get('location')!);
      expect(deniedLanding.searchParams.get('reconsent')).toBe('error');
      const deniedPage = await fetch(deniedLanding, { redirect: 'manual' });
      expect(deniedPage.status).toBe(403);
      expect(await deniedPage.text()).toContain('Nothing about your account changed');

      // -- a service principal has no account: 403 USER_PRINCIPAL_REQUIRED on both
      // routes (T9-e), and the daemon never asks the hub /me for it. A bare
      // non-odc bearer, by contrast, is refused by the resolver (401) before the route.
      const hubMeBefore = hub.requestLog.filter((r) => r.path === '/api/v1/me').length;
      const serviceHeaders = { authorization: `Bearer ${API_TOKEN}`, 'content-type': 'application/json' };
      const serviceStatus = await fetch(new URL('/api/auth/gitlab', webUrl), { headers: serviceHeaders });
      expect(serviceStatus.status).toBe(403);
      expect((await json(serviceStatus)).error.code).toBe('USER_PRINCIPAL_REQUIRED');
      const serviceReconsent = await fetch(new URL('/api/auth/gitlab/reconsent', webUrl), { method: 'POST', headers: serviceHeaders, body: '{}' });
      expect(serviceReconsent.status).toBe(403);
      expect((await json(serviceReconsent)).error.code).toBe('USER_PRINCIPAL_REQUIRED');
      expect(hub.requestLog.filter((r) => r.path === '/api/v1/me').length).toBe(hubMeBefore);
      const unknownBearer = await fetch(new URL('/api/auth/gitlab', webUrl), { headers: { authorization: 'Bearer odr_' + 'r'.repeat(40) } });
      expect(unknownBearer.status).toBe(401);

      await suite.report.json('multi-user/gitlab-scope-hub-request-log.json', hub.requestLog);
    }, {
      env: (ports) => multiUserEnv(ports.webPort),
    });
  }, 240_000);
});
