// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, HubUserSettingsSnapshot, UserKeysListResponse } from '@open-design/contracts';

import { authSessionAuthorityGeneration, authSessionStore, invalidateAuthSession } from '../../../src/runtime/auth/use-auth-session';
import {
  USER_ACCOUNT_HUB_RETRY_MS,
  getUserAccountSnapshot,
  noteSecretHealth,
  noteLoginHealth,
  noteRunCredentialOrigin,
  completeAgentLogin,
  putSecret,
  putSettings,
  refreshUserAccount,
  revokeKey,
  useUserAccount,
  userAccountStore,
} from '../../../src/runtime/account/use-user-account';

const settingsBody: HubUserSettingsSnapshot = {
  settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] },
  revision: 3,
  updatedAt: '2026-09-01T00:00:00.000Z',
  secrets: [{ name: 'ANTHROPIC_API_KEY', tail: 'k9Qz', updatedAt: '2026-09-01T00:00:00.000Z' }],
  catalog: { fixed: ['ANTHROPIC_API_KEY'], prefixes: ['BYOK_API_KEY:', 'MEDIA_API_KEY:'], idPattern: '^[a-z0-9-]{1,32}$' },
};
const keysBody: UserKeysListResponse = {
  keys: [{ id: 'k1', kind: 'control', deviceLabel: 'MacBook', createdAt: '2026-09-01T00:00:00.000Z', lastSeenAt: null, expiresAt: null, current: true }],
};

function userMe(id: string): AuthMeResponse {
  return {
    mode: 'multi-user',
    principal: { kind: 'user', hubUserId: id, via: 'cookie', user: { id, email: `${id}@example.test` } },
    isolation: { kind: 'process', sharedProcessAcknowledged: true },
    hubOrigin: 'https://hub.example.test',
    loginPath: '/api/auth/login',
  };
}

function settingsFor(id: string): HubUserSettingsSnapshot {
  return { ...settingsBody, settings: { ...settingsBody.settings, defaultByokProfileId: id } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const apiError = (status: number, code: string, details?: Record<string, unknown>) => json(status, { error: { code, message: code, details } });

let calls: { url: string; init?: RequestInit }[] = [];

function installFetch(routes: Record<string, Route>) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    const key = `${init?.method ?? 'GET'} ${url}`;
    const route = routes[key] ?? routes[url];
    if (!route) throw new TypeError(`unrouted ${key}`);
    return route(init);
  }));
}

const okRoutes: Record<string, Route> = {
  'GET /api/user/settings': () => json(200, settingsBody),
  'GET /api/user/keys': () => json(200, keysBody),
};

describe('useUserAccount', () => {
  beforeEach(() => {
    userAccountStore.reset();
    authSessionStore.reset();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    userAccountStore.reset();
  });


  it('a health note written before the first account read survives that read (cold store)', async () => {
    // Production shape: the chat mounts after `/api/auth/me` answered, but
    // nothing has read the account store yet, so its authority epoch is still
    // the cold one. A run error card notes health; the first read must settle
    // the epoch WITHOUT discarding that note.
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: userMe('a') }));
    await invalidateAuthSession();
    noteSecretHealth('ANTHROPIC_API_KEY', 'missing');
    noteLoginHealth('codex', 'invalid');
    noteRunCredentialOrigin('claude', 'hub');
    const snap = getUserAccountSnapshot();
    expect(snap.secretHealth.ANTHROPIC_API_KEY).toBe('missing');
    expect(snap.loginHealth.codex).toBe('invalid');
    expect(snap.lastRunOrigin.claude).toBe('hub');
    // The notes also belong to the actor the store settled on: a later actor
    // change still clears them.
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: userMe('b') }));
    await invalidateAuthSession();
    expect(getUserAccountSnapshot().secretHealth.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('interactive OAuth clears stale login/key diagnostics only for its account and keeps stored BYOK key failures', async () => {
    const file = { agent: 'codex' as const, fileKey: 'auth.json', method: 'oauth_file' as const,
      bytes: 42, fingerprintTail: 'abcd', revision: 2, updatedAt: 'now', updatedBy: 'control' as const, disabledReason: null, created: false };
    const fresh = { ...settingsBody, credentialFiles: [file], secrets: [...settingsBody.secrets, { name: 'OPENAI_API_KEY', tail: 'tail' }] };
    installFetch({ ...okRoutes, 'GET /api/user/settings': () => json(200, fresh) });
    await refreshUserAccount();
    noteLoginHealth('codex', 'invalid');
    noteSecretHealth('CODEX_API_KEY', 'missing');
    noteSecretHealth('OPENAI_API_KEY', 'invalid');
    noteLoginHealth('claude', 'invalid');
    noteRunCredentialOrigin('codex', 'local-fallback');
    await completeAgentLogin(file);
    const snap = getUserAccountSnapshot();
    expect(snap.loginHealth).toEqual({ claude: 'invalid' });
    expect(snap.secretHealth).toEqual({ OPENAI_API_KEY: 'invalid' });
    expect(snap.lastRunOrigin).toEqual({});
    expect(snap.data?.credentialFiles).toEqual([file]);
  });

  it('an interactive login completed under A cannot clear B diagnostics or install A login metadata', async () => {
    let actor = 'a';
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: userMe(actor) }));
    await invalidateAuthSession();
    installFetch({ ...okRoutes });
    await refreshUserAccount();
    const authority = authSessionAuthorityGeneration();
    actor = 'b';
    await invalidateAuthSession();
    await refreshUserAccount();
    noteLoginHealth('codex', 'missing');
    await expect(completeAgentLogin({ agent: 'codex', fileKey: 'auth.json', method: 'oauth_file', bytes: 42,
      fingerprintTail: 'abcd', revision: 2, updatedAt: 'now', updatedBy: 'control', disabledReason: null, created: false }, authority))
      .rejects.toMatchObject({ code: 'ACTOR_CHANGED' });
    expect(getUserAccountSnapshot().loginHealth).toEqual({ codex: 'missing' });
    expect(getUserAccountSnapshot().data?.credentialFiles).toEqual([]);
  });

  it('keeps completed login metadata when an old read rejects and the following refresh fails', async () => {
    installFetch(okRoutes);
    await refreshUserAccount();
    noteLoginHealth('codex', 'missing');
    let rejectOld!: (error: Error) => void;
    const old = new Promise<Response>((_resolve, reject) => { rejectOld = reject; });
    let reads = 0;
    installFetch({ ...okRoutes, 'GET /api/user/settings': () => {
      reads += 1;
      return reads === 1 ? old : apiError(503, 'HUB_UNAVAILABLE');
    } });
    const oldRead = refreshUserAccount();
    const file = { agent: 'codex' as const, fileKey: 'auth.json', method: 'oauth_file' as const,
      bytes: 42, fingerprintTail: 'abcd', revision: 2, updatedAt: 'now', updatedBy: 'control' as const, disabledReason: null, created: false };
    const completed = completeAgentLogin(file);
    rejectOld(new TypeError('old settings read failed'));
    await Promise.all([oldRead, completed]);
    expect(reads).toBe(2);
    expect(getUserAccountSnapshot().status).toBe('hub_unavailable');
    const { created: _created, ...metadata } = file;
    expect(getUserAccountSnapshot().data?.credentialFiles).toEqual([metadata]);
    expect(getUserAccountSnapshot().loginHealth).toEqual({});
  });

  it('re-enabling within 30 s after hub_login_required does not refetch', async () => {
    installFetch({ 'GET /api/user/settings': () => apiError(404, 'HUB_LOGIN_REQUIRED') });
    const hook = renderHook(({ enabled }: { enabled: boolean }) => useUserAccount(enabled), { initialProps: { enabled: true } });
    await act(async () => {});
    expect(calls).toHaveLength(1);
    hook.rerender({ enabled: false });
    hook.rerender({ enabled: true });
    await act(async () => {});
    expect(calls).toHaveLength(1);
  });

  it('fires the two GETs in parallel and lands on ready', async () => {
    installFetch(okRoutes);
    const { result } = renderHook(() => useUserAccount(true));
    await act(async () => {});
    expect(calls.map((c) => c.url).sort()).toEqual(['/api/user/keys', '/api/user/settings']);
    expect(result.current.status).toBe('ready');
    expect(result.current.data?.secrets[0]?.tail).toBe('k9Qz');
    expect(result.current.data?.keys[0]?.current).toBe(true);
  });

  it('does nothing while disabled', async () => {
    installFetch(okRoutes);
    renderHook(() => useUserAccount(false));
    await act(async () => {});
    expect(calls).toHaveLength(0);
  });

  it('404 HUB_LOGIN_REQUIRED → hub_login_required with no retry timer and NO keys GET (Invariant 1)', async () => {
    installFetch({
      'GET /api/user/settings': () => apiError(404, 'HUB_LOGIN_REQUIRED'),
      'GET /api/user/keys': () => apiError(404, 'HUB_LOGIN_REQUIRED'),
    });
    const { result } = renderHook(() => useUserAccount(true));
    await act(async () => {});
    expect(result.current.status).toBe('hub_login_required');
    expect(calls.map((c) => c.url)).toEqual(['/api/user/settings']);
    const before = calls.length;
    await act(async () => {
      vi.advanceTimersByTime(USER_ACCOUNT_HUB_RETRY_MS * 3);
    });
    expect(calls.length).toBe(before);
  });

  it('503 keeps the previous data and retries every 15 s while enabled', async () => {
    installFetch(okRoutes);
    const { result } = renderHook(() => useUserAccount(true));
    await act(async () => {});
    expect(result.current.status).toBe('ready');
    installFetch({
      'GET /api/user/settings': () => apiError(503, 'HUB_UNAVAILABLE', { retryable: true }),
      'GET /api/user/keys': () => json(200, keysBody),
    });
    await act(async () => {
      await refreshUserAccount();
    });
    expect(result.current.status).toBe('hub_unavailable');
    expect(result.current.data?.secrets[0]?.tail).toBe('k9Qz');
    const before = calls.length;
    await act(async () => {
      vi.advanceTimersByTime(USER_ACCOUNT_HUB_RETRY_MS);
    });
    expect(calls.length).toBeGreaterThan(before);
  });

  it('403 → forbidden, 401 → unauthorized, network → unreachable', async () => {
    installFetch({ 'GET /api/user/settings': () => apiError(403, 'USER_PRINCIPAL_REQUIRED'), 'GET /api/user/keys': () => json(200, keysBody) });
    await act(async () => { await refreshUserAccount(); });
    expect(getUserAccountSnapshot().status).toBe('forbidden');
    userAccountStore.reset();
    installFetch({ 'GET /api/user/settings': () => apiError(401, 'PRINCIPAL_REQUIRED'), 'GET /api/user/keys': () => json(200, keysBody) });
    await act(async () => { await refreshUserAccount(); });
    expect(getUserAccountSnapshot().status).toBe('unauthorized');
    userAccountStore.reset();
    installFetch({ 'GET /api/user/settings': () => { throw new TypeError('offline'); }, 'GET /api/user/keys': () => json(200, keysBody) });
    await act(async () => { await refreshUserAccount(); });
    expect(getUserAccountSnapshot().status).toBe('unreachable');
  });

  it('putSecret encodes the colon, merges the tail, clears health and never echoes the value elsewhere', async () => {
    let stored = false;
    installFetch({
      ...okRoutes,
      'GET /api/user/settings': () =>
        json(200, stored
          ? { ...settingsBody, secrets: [...settingsBody.secrets, { name: 'BYOK_API_KEY:acme', tail: 'Q1xp' }] }
          : settingsBody),
      'PUT /api/user/secrets/BYOK_API_KEY%3Aacme': () => {
        stored = true;
        return json(200, { name: 'BYOK_API_KEY:acme', tail: 'Q1xp', createdAt: 'x', updatedAt: 'y', created: true });
      },
    });
    await act(async () => { await refreshUserAccount(); });
    noteSecretHealth('BYOK_API_KEY:acme', 'invalid');
    expect(getUserAccountSnapshot().secretHealth['BYOK_API_KEY:acme']).toBe('invalid');
    await act(async () => {
      await putSecret('BYOK_API_KEY:acme', 'sk-super-secret-Q1xp');
    });
    const put = calls.find((c) => c.init?.method === 'PUT');
    expect(put?.url).toBe('/api/user/secrets/BYOK_API_KEY%3Aacme');
    expect(put?.init?.body).toBe(JSON.stringify({ value: 'sk-super-secret-Q1xp' }));
    for (const c of calls) {
      if (c === put) continue;
      expect(String(c.init?.body ?? '')).not.toContain('sk-super-secret');
    }
    const snap = getUserAccountSnapshot();
    expect(snap.data?.secrets.find((s) => s.name === 'BYOK_API_KEY:acme')?.tail).toBe('Q1xp');
    expect(snap.secretHealth['BYOK_API_KEY:acme']).toBeUndefined();
    expect(JSON.stringify(snap)).not.toContain('sk-super-secret');
  });

  it('putSettings 409 → refetch + conflict, no replay', async () => {
    let puts = 0;
    installFetch({
      ...okRoutes,
      'PUT /api/user/settings': () => {
        puts += 1;
        return apiError(409, 'CONFLICT', { revision: 4 });
      },
    });
    await act(async () => { await refreshUserAccount(); });
    const gets = calls.filter((c) => c.url === '/api/user/settings').length;
    let ok = true;
    await act(async () => {
      ok = await putSettings((s) => ({ ...s, defaultByokProfileId: 'acme' }));
    });
    expect(ok).toBe(false);
    expect(puts).toBe(1);
    expect(getUserAccountSnapshot().conflict).toBe(true);
    expect(calls.filter((c) => c.url === '/api/user/settings' && (c.init?.method ?? 'GET') === 'GET').length).toBe(gets + 1);
    const sent = JSON.parse(String(calls.find((c) => c.init?.method === 'PUT')?.init?.body));
    expect(sent.revision).toBe(3);
  });

  it('putSettings 200 stores next + revision', async () => {
    installFetch({ ...okRoutes, 'PUT /api/user/settings': () => json(200, { revision: 4, updatedAt: 'z' }) });
    await act(async () => { await refreshUserAccount(); });
    await act(async () => { await putSettings((s) => ({ ...s, defaultByokProfileId: 'acme' })); });
    expect(getUserAccountSnapshot().data?.revision).toBe(4);
    expect(getUserAccountSnapshot().data?.settings.defaultByokProfileId).toBe('acme');
  });

  it('revokeKey on the current device invalidates the auth session', async () => {
    const authFetcher = vi.fn(async () => ({ kind: 'unreachable' as const }));
    authSessionStore.setFetcher(authFetcher);
    let revoked = false;
    installFetch({
      'GET /api/user/settings': () => (revoked ? apiError(404, 'HUB_LOGIN_REQUIRED') : json(200, settingsBody)),
      'GET /api/user/keys': () => (revoked ? apiError(404, 'HUB_LOGIN_REQUIRED') : json(200, keysBody)),
      'DELETE /api/user/keys/k1': () => {
        revoked = true;
        return json(200, { ok: true, id: 'k1', current: true });
      },
    });
    await act(async () => { await refreshUserAccount(); });
    let result: { current: boolean } | null = null;
    await act(async () => {
      result = await revokeKey('k1');
    });
    expect(result).toEqual({ current: true });
    // The session is gone on purpose: no stale last-good data, and the refetch
    // lands on "not connected" rather than "expired".
    expect(getUserAccountSnapshot().data).toBeNull();
    expect(getUserAccountSnapshot().status).toBe('hub_login_required');
    expect(authFetcher).toHaveBeenCalled();
  });

  it('a plain 404 NOT_FOUND on a write is a per-row miss: refetch, never hub_login_expired', async () => {
    let gets = 0;
    installFetch({
      ...okRoutes,
      'GET /api/user/keys': () => {
        gets += 1;
        return json(200, gets > 1 ? { keys: [] } : keysBody);
      },
      'DELETE /api/user/keys/k1': () => apiError(404, 'NOT_FOUND', { hubError: 'key_not_found', hubStatus: 404 }),
    });
    await act(async () => { await refreshUserAccount(); });
    await expect(revokeKey('k1')).rejects.toMatchObject({ status: 404 });
    await act(async () => {});
    expect(getUserAccountSnapshot().status).toBe('ready');
    expect(getUserAccountSnapshot().data?.keys).toHaveLength(0);
    expect(gets).toBe(2);
  });

  it('401 HUB_LOGIN_REQUIRED is no hub login; a plain 404 NOT_FOUND on the READ (hub without the per-user API) is also "no usable hub account", never an outage', async () => {
    installFetch({
      'GET /api/user/settings': () => apiError(401, 'HUB_LOGIN_REQUIRED'),
      'GET /api/user/keys': () => json(200, keysBody),
    });
    await act(async () => { await refreshUserAccount(); });
    expect(getUserAccountSnapshot().status).toBe('hub_login_required');
    userAccountStore.reset();
    // A hub without the per-user endpoint relays
    // `404 NOT_FOUND { hubStatus: 404 }` through the daemon.
    // Reading that as `hub_unavailable` showed a red "can't reach hub" banner
    // and retried every 15 s forever.
    installFetch({
      'GET /api/user/settings': () => apiError(404, 'NOT_FOUND', { hubStatus: 404 }),
      'GET /api/user/keys': () => json(200, keysBody),
    });
    const { result } = renderHook(() => useUserAccount(true));
    await act(async () => {});
    expect(result.current.status).toBe('hub_login_required');
    expect(calls.map((c) => c.url)).toEqual(['/api/user/settings']);
    const before = calls.length;
    await act(async () => {
      vi.advanceTimersByTime(USER_ACCOUNT_HUB_RETRY_MS * 3);
    });
    expect(calls.length).toBe(before);
  });

  it('a 404 after being ready is hub_login_expired', async () => {
    installFetch(okRoutes);
    await act(async () => { await refreshUserAccount(); });
    installFetch({ 'GET /api/user/settings': () => apiError(404, 'HUB_LOGIN_REQUIRED'), 'GET /api/user/keys': () => json(200, keysBody) });
    await act(async () => { await refreshUserAccount(); });
    expect(getUserAccountSnapshot().status).toBe('hub_login_expired');
    expect(getUserAccountSnapshot().data).not.toBeNull();
  });

  it('does not combine a late settings GET from user A with user B keys after signing in as B', async () => {
    let actor = 'a';
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: userMe(actor) }));
    await invalidateAuthSession();
    const held = deferred<Response>();
    installFetch({
      'GET /api/user/settings': () => actor === 'a' ? held.promise : json(200, settingsFor('b')),
      'GET /api/user/keys': () => json(200, { keys: [] }),
    });
    const aRead = refreshUserAccount();
    actor = 'b';
    await invalidateAuthSession();
    const bRead = refreshUserAccount();
    held.resolve(json(200, settingsFor('a')));
    await Promise.all([aRead, bRead]);
    expect(getUserAccountSnapshot().data?.settings.defaultByokProfileId).toBe('b');
    expect(calls.filter((call) => call.url === '/api/user/keys')).toHaveLength(1);
  });

  it('does not install user A settings or revision into user B store when an A PUT finishes late', async () => {
    let actor = 'a';
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: userMe(actor) }));
    await invalidateAuthSession();
    const held = deferred<Response>();
    installFetch({
      'GET /api/user/settings': () => json(200, settingsFor(actor)),
      'GET /api/user/keys': () => json(200, { keys: [] }),
      'PUT /api/user/settings': () => held.promise,
    });
    await refreshUserAccount();
    const aWrite = putSettings((settings) => ({ ...settings, defaultByokProfileId: 'a-new' }));
    actor = 'b';
    await invalidateAuthSession();
    await refreshUserAccount();
    held.resolve(json(200, { revision: 4, updatedAt: 'z' }));
    await expect(aWrite).rejects.toMatchObject({ code: 'ACTOR_CHANGED' });
    expect(getUserAccountSnapshot().data?.settings.defaultByokProfileId).toBe('b');
    expect(getUserAccountSnapshot().data?.revision).toBe(3);
    expect(getUserAccountSnapshot().pending.size).toBe(0);
  });

  it('rejects an action that awaited under A before sending settings under B', async () => {
    let actor = 'a';
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: userMe(actor) }));
    await invalidateAuthSession();
    installFetch({
      'GET /api/user/settings': () => json(200, settingsFor(actor)),
      'GET /api/user/keys': () => json(200, { keys: [] }),
      'PUT /api/user/settings': () => json(200, { revision: 4, updatedAt: 'z' }),
    });
    await refreshUserAccount();
    const expectedAuthority = authSessionAuthorityGeneration();
    const held = deferred<void>();
    const action = held.promise.then(() => putSettings(
      (settings) => ({ ...settings, defaultByokProfileId: 'a-choice' }),
      expectedAuthority,
    ));
    actor = 'b';
    await invalidateAuthSession();
    await refreshUserAccount();
    held.resolve();
    await expect(action).rejects.toMatchObject({ code: 'ACTOR_CHANGED' });
    expect(calls.some((call) => call.init?.method === 'PUT')).toBe(false);
    expect(getUserAccountSnapshot().data?.settings.defaultByokProfileId).toBe('b');
  });
});
