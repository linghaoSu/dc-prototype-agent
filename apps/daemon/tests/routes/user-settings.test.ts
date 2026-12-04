// F12a §3 / §7 — `/api/user/*` passthrough routes against a recording HubClient
// fake. Covers forwarding with the principal's control key, the explicit
// response picks (never a value), the `mapHubFailure` table, daemon
// pre-checks, cache invalidation on 2xx writes only, self key revocation, the
// local-mode gates, and redaction.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clearRecentApiFailures, readRecentApiFailures } from '../../src/http/api-failure-journal.js';
import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import {
  mapHubFailure,
  registerUserSettingsRoutes,
  type HubTargetOutcome,
  type RegisterUserSettingsRoutesDeps,
} from '../../src/routes/user-settings.js';

const CONTROL = 'odc_' + 'c'.repeat(40);
const HUB_USER = 'user-a';
const SECRET_VALUE = 'sk-live-' + 'v'.repeat(32);

type Call = { method: string; args: unknown[] };

type FakeHub = HubClient & { calls: Call[]; respond: Partial<Record<keyof HubClient, HubHttpResult | ((...args: unknown[]) => HubHttpResult)>> };

const SNAPSHOT = {
  settings: { schemaVersion: 1, agentEnv: {}, agentModels: { claude: { model: 'opus' } }, byokProfiles: [] },
  revision: 4,
  updatedAt: '2026-09-01T00:00:00.000Z',
  secrets: [{ name: 'ANTHROPIC_API_KEY', tail: 'k9Qz', createdAt: 'c', updatedAt: 'u' }],
  catalog: { fixed: ['ANTHROPIC_API_KEY'], prefixes: ['BYOK_API_KEY:'], idPattern: '^[a-z0-9-]{1,32}$' },
};

function fakeHub(): FakeHub {
  const calls: Call[] = [];
  const hub = {
    hubUrl: 'https://hub.example.test',
    calls,
    respond: {},
  } as unknown as FakeHub;
  const defaults: Record<string, HubHttpResult> = {
    settings: { status: 200, body: SNAPSHOT },
    settingsPut: { status: 200, body: { revision: 5, updatedAt: 'u2', extra: 'should-not-leak' } },
    secretPut: { status: 200, body: { name: 'ANTHROPIC_API_KEY', tail: 'k9Qz', createdAt: 'c', updatedAt: 'u', created: true, value: SECRET_VALUE } },
    secretDelete: { status: 204, body: null },
    keys: { status: 200, body: { keys: [{ id: 'k1', kind: 'control', deviceLabel: 'mac', createdAt: 'c', lastSeenAt: null, expiresAt: null, current: true, secret: 'nope' }, { id: 'k2', kind: 'runtime', deviceLabel: null, createdAt: 'c', lastSeenAt: 'l', expiresAt: null, current: false }] } },
    keyDelete: { status: 204, body: null },
    me: { status: 200, body: {} },
    exchange: { status: 200, body: {} },
    revoke: { status: 200, body: {} },
    healthz: { status: 200, body: {} },
    reveal: { status: 200, body: {} },
  };
  for (const method of Object.keys(defaults)) {
    (hub as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      calls.push({ method, args });
      const override = hub.respond[method as keyof HubClient];
      if (typeof override === 'function') return override(...args);
      return override ?? defaults[method]!;
    };
  }
  return hub;
}

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); })));
  vi.restoreAllMocks();
});

type Harness = {
  baseUrl: string;
  hub: FakeHub;
  invalidate: ReturnType<typeof vi.fn>;
  onUnauthorized: ReturnType<typeof vi.fn>;
  onSelfRevoked: ReturnType<typeof vi.fn>;
  clearSessionCookie: ReturnType<typeof vi.fn>;
  sameOrigin: { value: boolean };
};

async function start(options: {
  multiUser: boolean;
  outcome?: 'user' | 'cookie-user' | 'service' | 'login-required' | 'local';
}): Promise<Harness> {
  const hub = fakeHub();
  const invalidate = vi.fn();
  const onUnauthorized = vi.fn();
  const onSelfRevoked = vi.fn();
  const clearSessionCookie = vi.fn((res: express.Response) => { res.append('Set-Cookie', 'od_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'); });
  const sameOrigin = { value: true };
  const kind = options.outcome ?? (options.multiUser ? 'user' : 'local');
  const hubTargetFor = (): HubTargetOutcome => {
    if (kind === 'service') return { ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED', message: 'per-user settings need a signed-in user' };
    if (kind === 'login-required') return { ok: false, status: 404, code: 'HUB_LOGIN_REQUIRED', message: 'not logged in' };
    return {
      ok: true,
      principal: kind === 'local' ? { via: 'local' } : kind === 'cookie-user' ? { via: 'cookie', sessionId: 'sess-1' } : { via: 'bearer' },
      target: { hub, controlKey: CONTROL, hubUserId: HUB_USER, onUnauthorized, onSelfRevoked },
    };
  };
  const deps: RegisterUserSettingsRoutesDeps = {
    multiUser: options.multiUser,
    hubTargetFor,
    invalidateCredentials: invalidate,
    isLocalSameOrigin: () => sameOrigin.value,
    clearSessionCookie,
  };
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  registerUserSettingsRoutes(app, deps);
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bind failed');
  return { baseUrl: `http://127.0.0.1:${address.port}`, hub, invalidate, onUnauthorized, onSelfRevoked, clearSessionCookie, sameOrigin };
}

async function call(h: Harness, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers } };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(`${h.baseUrl}${path}`, init);
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, headers: res.headers, json, text };
}

describe('/api/user/* multi-user with a user principal', () => {
  it('forwards all seven routes with the principal control key and never leaks a value', async () => {
    const h = await start({ multiUser: true });

    const settings = await call(h, 'GET', '/api/user/settings');
    expect(settings.status).toBe(200);
    expect(settings.json).toEqual(SNAPSHOT);
    expect(settings.headers.get('cache-control')).toBe('no-store');

    const put = await call(h, 'PUT', '/api/user/settings', { settings: SNAPSHOT.settings, revision: 4 });
    expect(put.status).toBe(200);
    expect(put.json).toEqual({ revision: 5, updatedAt: 'u2' });
    expect(put.headers.get('cache-control')).toBe('no-store');

    const list = await call(h, 'GET', '/api/user/secrets');
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ secrets: SNAPSHOT.secrets, catalog: SNAPSHOT.catalog });
    expect(list.headers.get('cache-control')).toBe('no-store');

    const secretPut = await call(h, 'PUT', '/api/user/secrets/ANTHROPIC_API_KEY', { value: SECRET_VALUE });
    expect(secretPut.status).toBe(200);
    expect(secretPut.json).toEqual({ name: 'ANTHROPIC_API_KEY', tail: 'k9Qz', createdAt: 'c', updatedAt: 'u', created: true });
    expect(secretPut.text).not.toContain(SECRET_VALUE);
    expect(secretPut.headers.get('cache-control')).toBe('no-store');

    const del = await call(h, 'DELETE', '/api/user/secrets/ANTHROPIC_API_KEY');
    expect(del.status).toBe(204);
    expect(del.headers.get('cache-control')).toBe('no-store');

    const keys = await call(h, 'GET', '/api/user/keys');
    expect(keys.status).toBe(200);
    expect(keys.json).toEqual({ keys: [
      { id: 'k1', kind: 'control', deviceLabel: 'mac', createdAt: 'c', lastSeenAt: null, expiresAt: null, current: true },
      { id: 'k2', kind: 'runtime', deviceLabel: null, createdAt: 'c', lastSeenAt: 'l', expiresAt: null, current: false },
    ] });
    expect(keys.text).not.toContain('nope');
    expect(keys.headers.get('cache-control')).toBe('no-store');

    const revoke = await call(h, 'DELETE', '/api/user/keys/k2');
    expect(revoke.status).toBe(200);
    expect(revoke.json).toEqual({ ok: true, id: 'k2', current: false });
    expect(revoke.headers.get('cache-control')).toBe('no-store');

    const methods = h.hub.calls.map((c) => c.method);
    expect(methods).toEqual(['settings', 'settingsPut', 'settings', 'secretPut', 'secretDelete', 'keys', 'keys', 'keyDelete']);
    for (const c of h.hub.calls) expect(c.args[0]).toBe(CONTROL);
    expect(h.hub.calls[1]!.args[1]).toEqual({ settings: SNAPSHOT.settings, revision: 4 });
    expect(h.hub.calls[3]!.args.slice(1)).toEqual(['ANTHROPIC_API_KEY', SECRET_VALUE]);
    expect(h.hub.calls[7]!.args[1]).toBe('k2');
  });

  it('service principal → 403 USER_PRINCIPAL_REQUIRED, zero hub calls', async () => {
    const h = await start({ multiUser: true, outcome: 'service' });
    for (const [method, path, body] of [
      ['GET', '/api/user/settings'], ['PUT', '/api/user/settings', { settings: {}, revision: 0 }],
      ['GET', '/api/user/secrets'], ['PUT', '/api/user/secrets/X', { value: 'v' }], ['DELETE', '/api/user/secrets/X'],
      ['GET', '/api/user/keys'], ['DELETE', '/api/user/keys/k1'],
    ] as Array<[string, string, unknown?]>) {
      const r = await call(h, method, path, body);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(r.json.error.code).toBe('USER_PRINCIPAL_REQUIRED');
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
    expect(h.hub.calls).toHaveLength(0);
    expect(h.invalidate).not.toHaveBeenCalled();
  });
});

describe('mapHubFailure (§2.4 table)', () => {
  it('status 0 / ≥500 → 503 HUB_UNAVAILABLE retryable', () => {
    expect(mapHubFailure({ status: 0, error: 'timeout' }, 'multi-user')).toMatchObject({ status: 503, code: 'HUB_UNAVAILABLE', details: { hubStatus: 0, retryable: true } });
    expect(mapHubFailure({ status: 502, body: { error: 'gitlab_unavailable' } }, 'local')).toMatchObject({ status: 503, code: 'HUB_UNAVAILABLE', details: { hubStatus: 502, retryable: true } });
  });
  it('401 → PRINCIPAL_REQUIRED (multi) / HUB_LOGIN_REQUIRED (local)', () => {
    const r = { status: 401, body: { error: 'invalid_api_key' } };
    expect(mapHubFailure(r, 'multi-user')).toMatchObject({ status: 401, code: 'PRINCIPAL_REQUIRED', details: { hubError: 'invalid_api_key', hubStatus: 401 } });
    expect(mapHubFailure(r, 'local')).toMatchObject({ status: 401, code: 'HUB_LOGIN_REQUIRED', details: { hubError: 'invalid_api_key', hubStatus: 401 } });
  });
  it('403 → FORBIDDEN', () => {
    expect(mapHubFailure({ status: 403, body: { error: 'control_key_required' } }, 'multi-user')).toMatchObject({ status: 403, code: 'FORBIDDEN', details: { hubError: 'control_key_required', hubStatus: 403 } });
  });
  it.each(['invalid_revision', 'invalid_settings', 'settings_contains_secret', 'invalid_secret_name', 'invalid_secret_value', 'invalid_json', 'reserved_secret_name'])('400 %s → VALIDATION_FAILED with path forwarded', (code) => {
    const mapped = mapHubFailure({ status: 400, body: { error: code, path: 'agentEnv.claude.ANTHROPIC_API_KEY', value: 'leak' } }, 'multi-user');
    expect(mapped).toMatchObject({ status: 400, code: 'VALIDATION_FAILED', details: { hubError: code, hubStatus: 400, path: 'agentEnv.claude.ANTHROPIC_API_KEY' } });
    expect(JSON.stringify(mapped)).not.toContain('leak');
  });
  it('409 → CONFLICT with revision', () => {
    expect(mapHubFailure({ status: 409, body: { error: 'resource_version_conflict', revision: 9 } }, 'multi-user')).toMatchObject({ status: 409, code: 'CONFLICT', details: { hubError: 'resource_version_conflict', hubStatus: 409, revision: 9 } });
    expect(mapHubFailure({ status: 409, body: { error: 'resource_version_conflict', revision: '9' } }, 'multi-user').details).not.toHaveProperty('revision');
  });
  it('404 → NOT_FOUND; 413 → PAYLOAD_TOO_LARGE; other 4xx → 503 not retryable', () => {
    expect(mapHubFailure({ status: 404, body: { error: 'key_not_found' } }, 'multi-user')).toMatchObject({ status: 404, code: 'NOT_FOUND', details: { hubError: 'key_not_found', hubStatus: 404 } });
    expect(mapHubFailure({ status: 413, body: { error: 'payload_too_large' } }, 'multi-user')).toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE', details: { hubError: 'payload_too_large', hubStatus: 413 } });
    expect(mapHubFailure({ status: 418, body: { error: 'teapot' } }, 'multi-user')).toMatchObject({ status: 503, code: 'HUB_UNAVAILABLE', details: { hubStatus: 418, hubError: 'teapot', retryable: false } });
    expect(mapHubFailure({ status: 418, body: null }, 'multi-user').details).not.toHaveProperty('hubError');
  });

  it('429 rate_limited → 429 RATE_LIMITED retryable with retryAfterSec (M11)', () => {
    expect(mapHubFailure({ status: 429, body: { error: 'rate_limited', retryAfterSec: 1800 } }, 'multi-user')).toMatchObject({
      status: 429, code: 'RATE_LIMITED', details: { hubError: 'rate_limited', hubStatus: 429, retryable: true, retryAfterSec: 1800 },
    });
    expect(mapHubFailure({ status: 429, body: { error: 'rate_limited' } }, 'local').details).not.toHaveProperty('retryAfterSec');
  });

  it('routes emit the map and call onUnauthorized exactly once on a hub 401', async () => {
    const h = await start({ multiUser: true });
    h.hub.respond.settings = { status: 401, body: { error: 'invalid_api_key' } };
    const r = await call(h, 'GET', '/api/user/settings');
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('PRINCIPAL_REQUIRED');
    expect(r.json.error.details).toEqual({ hubError: 'invalid_api_key', hubStatus: 401 });
    expect(h.onUnauthorized).toHaveBeenCalledTimes(1);

    h.hub.respond.settingsPut = { status: 409, body: { error: 'resource_version_conflict', revision: 6 } };
    const conflict = await call(h, 'PUT', '/api/user/settings', { settings: {}, revision: 2 });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).toMatchObject({ code: 'CONFLICT', details: { revision: 6 } });
    expect(h.onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('a hub 401 for a cookie principal clears the session cookie; a bearer principal never does', async () => {
    const cookie = await start({ multiUser: true, outcome: 'cookie-user' });
    cookie.hub.respond.settings = { status: 401, body: { error: 'invalid_api_key' } };
    const r = await call(cookie, 'GET', '/api/user/settings');
    expect(r.status).toBe(401);
    expect(cookie.clearSessionCookie).toHaveBeenCalledTimes(1);

    const bearer = await start({ multiUser: true });
    bearer.hub.respond.settings = { status: 401, body: { error: 'invalid_api_key' } };
    await call(bearer, 'GET', '/api/user/settings');
    expect(bearer.clearSessionCookie).not.toHaveBeenCalled();
  });

  it('local mode hub 401 → HUB_LOGIN_REQUIRED and onUnauthorized', async () => {
    const h = await start({ multiUser: false, outcome: 'local' });
    h.hub.respond.keys = { status: 401, body: { error: 'invalid_api_key' } };
    const r = await call(h, 'GET', '/api/user/keys');
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('HUB_LOGIN_REQUIRED');
    expect(h.onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('daemon pre-checks (I3: cheap, drift-free only)', () => {
  it.each([-1, 1.5, '3', null, 2 ** 53])('PUT settings revision %p → 400 and no hub call', async (revision) => {
    const h = await start({ multiUser: true });
    const r = await call(h, 'PUT', '/api/user/settings', { settings: {}, revision });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_FAILED');
    expect(h.hub.calls).toHaveLength(0);
    expect(h.invalidate).not.toHaveBeenCalled();
  });

  it('PUT settings with non-object settings or non-object body → 400', async () => {
    const h = await start({ multiUser: true });
    expect((await call(h, 'PUT', '/api/user/settings', { settings: 'x', revision: 1 })).status).toBe(400);
    expect((await call(h, 'PUT', '/api/user/settings', { settings: [], revision: 1 })).status).toBe(400);
    expect((await call(h, 'PUT', '/api/user/settings', '[]')).status).toBe(400);
    expect(h.hub.calls).toHaveLength(0);
  });

  it.each([['x'.repeat(4097)], ['a\x01b'], [42], [''], [undefined]])('PUT secret value %#: → 400 invalid_secret_value, no hub call', async (value) => {
    const h = await start({ multiUser: true });
    const r = await call(h, 'PUT', '/api/user/secrets/ANTHROPIC_API_KEY', value === undefined ? {} : { value });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_FAILED');
    expect(r.json.error.details.hubError).toBe('invalid_secret_value');
    expect(h.hub.calls).toHaveLength(0);
  });

  it('PUT secret with a 20 KiB body → 413 PAYLOAD_TOO_LARGE', async () => {
    const h = await start({ multiUser: true });
    const r = await call(h, 'PUT', '/api/user/secrets/ANTHROPIC_API_KEY', { value: 'a', pad: 'p'.repeat(20 * 1024) });
    expect(r.status).toBe(413);
    expect(r.json.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(h.hub.calls).toHaveLength(0);
  });

  it('PUT secret with an odd name is forwarded (hub decides the grammar)', async () => {
    const h = await start({ multiUser: true });
    h.hub.respond.secretPut = { status: 400, body: { error: 'invalid_secret_name' } };
    const r = await call(h, 'PUT', `/api/user/secrets/${encodeURIComponent('not a valid name!!')}`, { value: 'v' });
    expect(r.status).toBe(400);
    expect(r.json.error.details.hubError).toBe('invalid_secret_name');
    expect(h.hub.calls[0]).toMatchObject({ method: 'secretPut', args: [CONTROL, 'not a valid name!!', 'v'] });
  });

  it('PUT /api/user/secrets/GITLAB_ACCESS_TOKEN: the hub\'s 400 reserved_secret_name is 400 VALIDATION_FAILED, not 503 (F14b B13)', async () => {
    const h = await start({ multiUser: true });
    h.hub.respond.secretPut = { status: 400, body: { error: 'reserved_secret_name' } };
    const r = await call(h, 'PUT', '/api/user/secrets/GITLAB_ACCESS_TOKEN', { value: 'glpat-not-allowed-1234' });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_FAILED');
    expect(r.json.error.details).toMatchObject({ hubStatus: 400, hubError: 'reserved_secret_name' });
    h.hub.respond.secretDelete = { status: 400, body: { error: 'reserved_secret_name' } };
    const d = await call(h, 'DELETE', '/api/user/secrets/GITLAB_ACCESS_TOKEN');
    expect(d.status).toBe(400);
    expect(d.json.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('cache invalidation (I6)', () => {
  it('called once with hubUserId after 2xx settings PUT / secret PUT / secret DELETE only', async () => {
    const h = await start({ multiUser: true });
    await call(h, 'GET', '/api/user/settings');
    await call(h, 'GET', '/api/user/secrets');
    await call(h, 'GET', '/api/user/keys');
    await call(h, 'DELETE', '/api/user/keys/k2');
    expect(h.invalidate).not.toHaveBeenCalled();

    await call(h, 'PUT', '/api/user/settings', { settings: {}, revision: 4 });
    expect(h.invalidate).toHaveBeenCalledTimes(1);
    await call(h, 'PUT', '/api/user/secrets/ANTHROPIC_API_KEY', { value: 'v' });
    expect(h.invalidate).toHaveBeenCalledTimes(2);
    await call(h, 'DELETE', '/api/user/secrets/ANTHROPIC_API_KEY');
    expect(h.invalidate).toHaveBeenCalledTimes(3);
    for (const c of h.invalidate.mock.calls) expect(c).toEqual([HUB_USER]);

    h.hub.respond.settingsPut = { status: 409, body: { error: 'resource_version_conflict', revision: 6 } };
    h.hub.respond.secretPut = { status: 503, body: null };
    h.hub.respond.secretDelete = { status: 0, error: 'network' };
    await call(h, 'PUT', '/api/user/settings', { settings: {}, revision: 4 });
    await call(h, 'PUT', '/api/user/secrets/ANTHROPIC_API_KEY', { value: 'v' });
    await call(h, 'DELETE', '/api/user/secrets/ANTHROPIC_API_KEY');
    expect(h.invalidate).toHaveBeenCalledTimes(3);
  });
});

describe('DELETE /api/user/keys/:id', () => {
  it('current key → onSelfRevoked once; other key → not called', async () => {
    const h = await start({ multiUser: true });
    const own = await call(h, 'DELETE', '/api/user/keys/k1');
    expect(own.status).toBe(200);
    expect(own.json).toEqual({ ok: true, id: 'k1', current: true });
    expect(h.onSelfRevoked).toHaveBeenCalledTimes(1);
    const other = await call(h, 'DELETE', '/api/user/keys/k2');
    expect(other.json).toEqual({ ok: true, id: 'k2', current: false });
    expect(h.onSelfRevoked).toHaveBeenCalledTimes(1);
  });

  it('hub keys 503 → 503 and keyDelete never called', async () => {
    const h = await start({ multiUser: true });
    h.hub.respond.keys = { status: 503, body: null };
    const r = await call(h, 'DELETE', '/api/user/keys/k1');
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe('HUB_UNAVAILABLE');
    expect(h.hub.calls.map((c) => c.method)).toEqual(['keys']);
    expect(h.onSelfRevoked).not.toHaveBeenCalled();
  });

  it('keyDelete 404 → NOT_FOUND', async () => {
    const h = await start({ multiUser: true });
    h.hub.respond.keyDelete = { status: 404, body: { error: 'key_not_found' } };
    const r = await call(h, 'DELETE', '/api/user/keys/zzz');
    expect(r.status).toBe(404);
    expect(r.json.error).toMatchObject({ code: 'NOT_FOUND', details: { hubError: 'key_not_found' } });
    expect(h.onSelfRevoked).not.toHaveBeenCalled();
  });
});

describe('local mode gates', () => {
  it('no hub login → 404 HUB_LOGIN_REQUIRED, zero hub calls', async () => {
    const h = await start({ multiUser: false, outcome: 'login-required' });
    const r = await call(h, 'GET', '/api/user/settings');
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe('HUB_LOGIN_REQUIRED');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(h.hub.calls).toHaveLength(0);
  });

  it('cross-origin mutation → 403 plain body; same-origin passes; GET unaffected', async () => {
    const h = await start({ multiUser: false, outcome: 'local' });
    h.sameOrigin.value = false;
    const put = await call(h, 'PUT', '/api/user/secrets/X', { value: 'v' });
    expect(put.status).toBe(403);
    expect(put.json).toEqual({ error: 'cross-origin request rejected' });
    const del = await call(h, 'DELETE', '/api/user/keys/k2');
    expect(del.status).toBe(403);
    expect(h.hub.calls).toHaveLength(0);
    const get = await call(h, 'GET', '/api/user/keys');
    expect(get.status).toBe(200);
    h.sameOrigin.value = true;
    const ok = await call(h, 'PUT', '/api/user/secrets/X', { value: 'v' });
    expect(ok.status).toBe(200);
  });

  it('multi-user does not apply the local same-origin gate (F10c CSRF middleware owns it)', async () => {
    const h = await start({ multiUser: true });
    h.sameOrigin.value = false;
    expect((await call(h, 'PUT', '/api/user/secrets/X', { value: 'v' })).status).toBe(200);
  });
});

describe('redaction (I2)', () => {
  it('console output and the api-failure journal never carry the value, the control key, or a body', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'info').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    clearRecentApiFailures();
    const h = await start({ multiUser: true });
    await call(h, 'PUT', '/api/user/secrets/ANTHROPIC_API_KEY', { value: SECRET_VALUE });
    h.hub.respond.secretPut = { status: 400, body: { error: 'invalid_secret_value', echo: SECRET_VALUE } };
    const bad = await call(h, 'PUT', '/api/user/secrets/ANTHROPIC_API_KEY', { value: SECRET_VALUE });
    expect(bad.status).toBe(400);
    h.hub.respond.secretPut = { status: 503, body: { error: 'down', echo: SECRET_VALUE } };
    const down = await call(h, 'PUT', '/api/user/secrets/ANTHROPIC_API_KEY', { value: SECRET_VALUE });
    expect(down.status).toBe(503);
    const output = `${lines.join('\n')}\n${JSON.stringify(readRecentApiFailures())}\n${bad.text}\n${down.text}`;
    expect(output).not.toContain(SECRET_VALUE);
    expect(output).not.toContain(CONTROL);
    expect(output).not.toContain('"value"');
    expect(readRecentApiFailures().length).toBeGreaterThanOrEqual(2);
  });
});
