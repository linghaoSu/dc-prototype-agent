import express from 'express';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeHubCapabilities } from '../helpers/native-hub-capabilities.js';

/**
 * OD_COOKIE_SUFFIX: legacy and next share one host, and browsers scope cookies
 * by host, not port. A suffixed daemon sets, reads and clears only its own
 * names and never touches (or clears) an unsuffixed `od_session`, and the
 * reverse; the CLI's device login learns the name from the session document.
 */
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** Fresh daemon auth modules evaluated under the given OD_COOKIE_SUFFIX. */
async function daemonModules(suffix: string | undefined) {
  vi.resetModules();
  if (suffix === undefined) vi.stubEnv('OD_COOKIE_SUFFIX', undefined as unknown as string);
  else vi.stubEnv('OD_COOKIE_SUFFIX', suffix);
  return {
    cookies: await import('../../src/auth/cookies.js'),
    principal: await import('../../src/auth/resolve-principal.js'),
    routes: await import('../../src/routes/auth.js'),
    pending: await import('../../src/auth/pending-login.js'),
    cliAuth: await import('../../src/cli-auth.js'),
    deviceLogin: await import('../../src/cli/device-login.js'),
  };
}

function fakeReq(cookie: string): Request {
  return { headers: { cookie }, method: 'GET', get: (name: string) => (name.toLowerCase() === 'cookie' ? cookie : undefined) } as unknown as Request;
}

/** A resolver whose session store knows no cookie: any session cookie it reads is "invalid". */
function resolverOf(mod: Awaited<ReturnType<typeof daemonModules>>) {
  const lookups: string[] = [];
  const resolver = mod.principal.createPrincipalResolver({
    hub: { hubUrl: 'https://hub.example.test', me: async () => ({ status: 401, body: null }) } as never,
    sessions: () => ({ lookup: (id: string) => { lookups.push(id); return null; } }) as never,
    apiToken: null, publicOrigin: 'https://od.example.test', now: () => 1_000_000, warn: () => {},
  });
  return { resolver, lookups };
}

describe('daemon cookie names follow OD_COOKIE_SUFFIX', () => {
  it('unset keeps od_session / od_login exactly', async () => {
    const mod = await daemonModules(undefined);
    expect([mod.cookies.SESSION_COOKIE, mod.cookies.STATE_COOKIE]).toEqual(['od_session', 'od_login']);
  });

  it('an invalid suffix stops the daemon from loading its auth layer', async () => {
    await expect(daemonModules('bad suffix')).rejects.toThrow(/OD_COOKIE_SUFFIX/);
  });

  it('a suffixed daemon reads only od_session_next and leaves an unsuffixed od_session alone', async () => {
    const mod = await daemonModules('_next');
    expect([mod.cookies.SESSION_COOKIE, mod.cookies.STATE_COOKIE]).toEqual(['od_session_next', 'od_login_next']);
    const { resolver, lookups } = resolverOf(mod);
    // Legacy's cookie on the shared host: not ours, not a credential, never cleared.
    const foreign = await resolver.resolve(fakeReq('od_session=legacy-cookie-value'));
    expect(foreign).toEqual({ ok: false, reason: 'none', hadCookie: false, failedCredential: 'none' });
    expect(mod.principal.shouldClearSessionCookie(foreign)).toBe(false);
    expect(lookups).toEqual([]);
    // Its own (unknown) cookie is read and, being invalid, cleared by its own name only.
    const own = await resolver.resolve(fakeReq('od_session=legacy-cookie-value; od_session_next=next-cookie-value'));
    expect(own.ok).toBe(false);
    expect(own.ok === false && own.hadCookie).toBe(true);
    expect(lookups).toHaveLength(1);
    expect(mod.cookies.clearCookie(mod.cookies.SESSION_COOKIE, '/')).toMatch(/^od_session_next=; Path=\/; Max-Age=0;/);
  });

  it('an unsuffixed daemon ignores a suffixed cookie', async () => {
    const mod = await daemonModules('');
    const { resolver, lookups } = resolverOf(mod);
    const out = await resolver.resolve(fakeReq('od_session_next=next-cookie-value'));
    expect(out).toEqual({ ok: false, reason: 'none', hadCookie: false, failedCredential: 'none' });
    expect(lookups).toEqual([]);
  });

  it('browser login sets od_login_next and the callback clears only od_login_next', async () => {
    const mod = await daemonModules('_next');
    const f = await authApp(mod);
    const start = await fetch(`${f.origin}/api/auth/login`, { redirect: 'manual' });
    expect(start.status).toBe(302);
    expect(start.headers.getSetCookie()).toEqual([expect.stringMatching(/^od_login_next=[A-Za-z0-9_-]+; Path=\/api\/auth;/)]);
    // Legacy's state cookie is not ours: the callback has no state and clears only its own name.
    const callback = await fetch(`${f.origin}/api/auth/callback?code=c&state=s`, { redirect: 'manual', headers: { cookie: 'od_login=legacy' } });
    expect(callback.status).toBe(400);
    expect(callback.headers.getSetCookie()).toEqual([expect.stringMatching(/^od_login_next=; Path=\/api\/auth; Max-Age=0;/)]);
  });

  it('device login hands the CLI the suffixed name, which it stores and sends', async () => {
    const mod = await daemonModules('_next');
    const f = await authApp(mod);
    const dir = mkdtempSync(join(tmpdir(), 'od-cookie-suffix-')); dirs.push(dir);
    const file = join(dir, 'session.json');
    const written = await mod.deviceLogin.loginWithDevice(f.origin, file, () => { f.complete(); });
    const stored = JSON.parse(readFileSync(written, 'utf8'));
    expect(stored).toEqual({ schemaVersion: 1, daemonOrigin: f.origin, cookieValue: 's'.repeat(43), cookieName: 'od_session_next' });
    const session = mod.cliAuth.resolveCliSessionCookie({ OD_SESSION_COOKIE_FILE: written }, path => readFileSync(path, 'utf8'))!;
    const seen: Array<string | null> = [];
    const fetchLike = mod.cliAuth.decorateFetchWithDaemonSession(async (_input, init) => {
      seen.push(new Headers(init?.headers).get('cookie'));
      return new Response('{}');
    }, f.origin, session);
    await fetchLike(`${f.origin}/api/auth/me`);
    expect(seen).toEqual([`od_session_next=${'s'.repeat(43)}`]);
  });

  it('an unsuffixed daemon issues the unchanged document and the CLI sends od_session', async () => {
    const mod = await daemonModules(undefined);
    const f = await authApp(mod);
    const dir = mkdtempSync(join(tmpdir(), 'od-cookie-suffix-')); dirs.push(dir);
    const written = await mod.deviceLogin.loginWithDevice(f.origin, join(dir, 'session.json'), () => { f.complete(); });
    const stored = JSON.parse(readFileSync(written, 'utf8'));
    expect(stored).toEqual({ schemaVersion: 1, daemonOrigin: f.origin, cookieValue: 's'.repeat(43) });
    expect(mod.cliAuth.cliSessionCookieName(stored)).toBe('od_session');
  });

  it('the CLI refuses a session document naming a cookie that is not a suffixed od_session', async () => {
    const mod = await daemonModules(undefined);
    const doc = (cookieName: unknown) => JSON.stringify({ schemaVersion: 1, daemonOrigin: 'https://od.example.test', cookieValue: 's'.repeat(43), cookieName });
    for (const bad of ['od_hub_console', 'od_session', 'od_session_next;x=y', 'other_next', 42]) {
      expect(() => mod.cliAuth.resolveCliSessionCookie({ OD_SESSION_COOKIE_FILE: 'f' }, () => doc(bad))).toThrow(/invalid CLI session file/);
    }
  });
});

async function authApp(mod: Awaited<ReturnType<typeof daemonModules>>) {
  let complete = false;
  const app = express(); app.use(express.json());
  const server = createServer(app); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  mod.routes.registerAuthRoutes(app, {
    multiUser: true, publicOrigin: origin, now: () => Date.now(), log: { info: () => {}, warn: () => {} },
    hub: {
      hubUrl: 'https://hub.example.test',
      capabilities: async () => ({ status: 200, body: nativeHubCapabilities }),
      deviceStart: async () => ({ status: 200, body: { deviceCode: 'h'.repeat(43), userCode: 'LOOM-1234', verificationUri: 'https://gitlab.example/device', verificationUriComplete: null, interval: 1, expiresIn: 30 } }),
      devicePoll: async () => (complete
        ? { status: 200, body: { controlKey: 'odc_' + 'a'.repeat(40), runtimeKey: 'odr_' + 'b'.repeat(40), user: { id: 'user-b', email: 'b@example.test' } } }
        : { status: 400, body: { error: 'authorization_pending' } }),
      revoke: async () => ({ status: 200, body: { ok: true } }),
      me: async () => ({ status: 200, body: { user: { id: 'user-b', email: 'b@example.test' } } }),
    } as never,
    sessions: () => ({ create: () => ({ cookieValue: 's'.repeat(43), id: 'session-1', expiresAt: Date.now() + 60_000 }) } as never),
    resolver: () => ({ resolve: async () => ({ ok: false, reason: 'none', hadCookie: false, failedCredential: 'none' }) } as never),
    isolation: { kind: 'process', sharedProcessAcknowledged: true }, pendingLogins: mod.pending.createPendingLoginCache(),
  });
  return { origin, complete: () => { complete = true; } };
}
