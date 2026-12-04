// F15 §8 R-validate — `/api/user/credential-files/:agent/:fileKey` passthrough:
// unknown pair → 400 before any hub call; non-JSON → 400; 97 KiB → 413; hub
// 409 forwarded as CONFLICT with the hub error; `invalidateCredentials` once on
// 2xx; local-mode cross-origin PUT → 403; the response is an explicit pick
// that never echoes the value.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import type { AgentLoginService } from '../../src/services/agent-login.js';
import { registerUserSettingsRoutes, type HubTargetOutcome, type RegisterUserSettingsRoutesDeps } from '../../src/routes/user-settings.js';

const CONTROL = 'odc_' + 'c'.repeat(40);
const CODEX_AUTH = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-ALPHA' }, last_refresh: '2026-09-01T00:00:00Z' });
const META = { agent: 'codex', fileKey: 'auth.json', method: 'oauth_file', bytes: Buffer.byteLength(CODEX_AUTH), fingerprintTail: 'a9f2', revision: 1, updatedAt: 'u', updatedBy: 'control', disabledReason: null, created: true };

type Call = { method: string; args: unknown[] };

function fakeHub(respond: Partial<Record<'credentialFilePut' | 'credentialFileDelete', HubHttpResult>> = {}) {
  const calls: Call[] = [];
  const hub = { hubUrl: 'https://hub.example.test', calls } as unknown as HubClient & { calls: Call[] };
  const defaults: Record<string, HubHttpResult> = {
    credentialFilePut: { status: 200, body: { ...META, value: 'MUST-NOT-LEAK' } },
    credentialFileDelete: { status: 204, body: null },
    settings: { status: 200, body: {} },
  };
  for (const method of Object.keys(defaults)) {
    (hub as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      calls.push({ method, args });
      return (respond as Record<string, HubHttpResult>)[method] ?? defaults[method]!;
    };
  }
  return hub;
}

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); })));
});

async function start(options: { multiUser: boolean; respond?: Parameters<typeof fakeHub>[0]; loginFilesEnabled?: boolean; agentLogin?: AgentLoginService }) {
  const hub = fakeHub(options.respond);
  const invalidate = vi.fn();
  const sameOrigin = { value: true };
  const hubTargetFor = (): HubTargetOutcome => ({
    ok: true,
    principal: options.multiUser ? { via: 'bearer' } : { via: 'local' },
    target: { hub, controlKey: CONTROL, hubUserId: 'user-a', onUnauthorized: vi.fn(), onSelfRevoked: vi.fn() },
  });
  const deps: RegisterUserSettingsRoutesDeps = {
    ...(options.loginFilesEnabled !== undefined ? { loginFilesEnabled: options.loginFilesEnabled } : {}),
    ...(options.agentLogin ? { agentLogin: options.agentLogin } : {}),
    multiUser: options.multiUser, hubTargetFor, invalidateCredentials: invalidate,
    isLocalSameOrigin: () => sameOrigin.value, clearSessionCookie: vi.fn(),
  };
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  registerUserSettingsRoutes(app, deps);
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as { port: number };
  const call = async (method: string, path: string, body?: unknown) => {
    const init: RequestInit = { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {} };
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, init);
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : null };
  };
  return { hub, invalidate, sameOrigin, call };
}

describe('R-validate /api/user/credential-files', () => {

  it('disabled interactive login refuses all session surfaces before calling the login service', async () => {
    const login = { start: vi.fn(), get: vi.fn(), cancel: vi.fn(), input: vi.fn(), subscribe: vi.fn() };
    const h = await start({ multiUser: true, loginFilesEnabled: false, agentLogin: login as unknown as AgentLoginService });
    for (const [method, route, body] of [
      ['POST', '/api/user/agent-logins/codex', {}],
      ['GET', '/api/user/agent-logins/codex', undefined],
      ['DELETE', '/api/user/agent-logins/codex', undefined],
      ['POST', '/api/user/agent-logins/codex/input', { data: '\r' }],
      ['GET', '/api/user/agent-logins/codex/stream', undefined],
    ] as const) {
      const result = await h.call(method, route, body);
      expect(result.status).toBe(424);
      expect(result.json.error.code).toBe('LOGIN_DISABLED');
    }
    for (const fn of Object.values(login)) expect(fn).not.toHaveBeenCalled();
    expect(h.hub.calls).toEqual([]);
    // Upload/delete storage keeps its established Hub contract even with runtime login disabled.
    expect((await h.call('PUT', '/api/user/credential-files/codex/auth.json', { value: CODEX_AUTH })).status).toBe(200);
  });

  it('forwards a valid PUT with the control key, picks meta only, invalidates once', async () => {
    const h = await start({ multiUser: true });
    const r = await h.call('PUT', '/api/user/credential-files/codex/auth.json', { value: CODEX_AUTH });
    expect(r.status).toBe(200);
    expect(r.json).toEqual(META);
    expect(r.text).not.toContain('MUST-NOT-LEAK');
    expect(r.text).not.toContain('secret-token');
    expect(h.hub.calls).toEqual([{ method: 'credentialFilePut', args: [CONTROL, 'codex', 'auth.json', { value: CODEX_AUTH, method: 'oauth_file' }] }]);
    expect(h.invalidate).toHaveBeenCalledTimes(1);
    expect(h.invalidate).toHaveBeenCalledWith('user-a');
    const del = await h.call('DELETE', '/api/user/credential-files/codex/auth.json');
    expect(del.status).toBe(204);
    expect(h.hub.calls[1]).toEqual({ method: 'credentialFileDelete', args: [CONTROL, 'codex', 'auth.json'] });
    expect(h.invalidate).toHaveBeenCalledTimes(2);
  });

  it('unknown pair → 400 unknown_login_file before any hub call (PUT and DELETE)', async () => {
    const h = await start({ multiUser: true });
    for (const [agent, fileKey] of [['copilot', 'auth.json'], ['codex', 'config.toml'], ['claude', 'auth.json']]) {
      const r = await h.call('PUT', `/api/user/credential-files/${agent}/${fileKey}`, { value: CODEX_AUTH });
      expect(r.status, `${agent}/${fileKey}`).toBe(400);
      expect(r.json.error.details.hubError).toBe('unknown_login_file');
    }
    expect((await h.call('DELETE', '/api/user/credential-files/copilot/auth.json')).status).toBe(400);
    expect(h.hub.calls).toEqual([]);
    expect(h.invalidate).not.toHaveBeenCalled();
  });

  it('non-JSON value → 400; empty → 400; > 64 KiB → 400 too_large; wrong method → 400; 97 KiB body → 413 — all before the hub', async () => {
    const h = await start({ multiUser: true });
    expect((await h.call('PUT', '/api/user/credential-files/codex/auth.json', { value: '{nope' })).json.error.details.hubError).toBe('login_file_not_json');
    expect((await h.call('PUT', '/api/user/credential-files/codex/auth.json', { value: '' })).status).toBe(400);
    expect((await h.call('PUT', '/api/user/credential-files/codex/auth.json', { value: 42 })).status).toBe(400);
    const big = await h.call('PUT', '/api/user/credential-files/codex/auth.json', { value: `"${'x'.repeat(65_600)}"` });
    expect(big.status).toBe(400);
    expect(big.json.error.details.hubError).toBe('login_file_too_large');
    expect((await h.call('PUT', '/api/user/credential-files/opencode/opencode.json', { value: '{}', method: 'oauth_file' })).json.error.details.hubError).toBe('invalid_credential_file_method');
    const huge = await h.call('PUT', '/api/user/credential-files/codex/auth.json', JSON.stringify({ value: 'x'.repeat(97 * 1024) }));
    expect(huge.status).toBe(413);
    expect(huge.json.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(h.hub.calls).toEqual([]);
  });

  it('hub 409 (quota/conflict) → CONFLICT with the hub error; 503 → HUB_UNAVAILABLE; no invalidate', async () => {
    const quota = await start({ multiUser: true, respond: { credentialFilePut: { status: 409, body: { error: 'credential_file_quota' } } } });
    const r = await quota.call('PUT', '/api/user/credential-files/codex/auth.json', { value: CODEX_AUTH });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('CONFLICT');
    expect(r.json.error.details.hubError).toBe('credential_file_quota');
    expect(quota.invalidate).not.toHaveBeenCalled();
    const down = await start({ multiUser: true, respond: { credentialFilePut: { status: 0, error: 'network' } } });
    const d = await down.call('PUT', '/api/user/credential-files/codex/auth.json', { value: CODEX_AUTH });
    expect(d.status).toBe(503);
    expect(d.json.error.code).toBe('HUB_UNAVAILABLE');
  });

  it('local mode: cross-origin PUT → 403 before validation or the hub', async () => {
    const h = await start({ multiUser: false });
    h.sameOrigin.value = false;
    const r = await h.call('PUT', '/api/user/credential-files/codex/auth.json', { value: CODEX_AUTH });
    expect(r.status).toBe(403);
    expect(h.hub.calls).toEqual([]);
    h.sameOrigin.value = true;
    expect((await h.call('PUT', '/api/user/credential-files/codex/auth.json', { value: CODEX_AUTH })).status).toBe(200);
  });
});
