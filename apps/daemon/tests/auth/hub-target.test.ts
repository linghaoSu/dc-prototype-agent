// F12a §3.3 — `hubTargetFor`: the ONE closure that decides which hub and which
// control key a `/api/user/*` request acts as (I5), plus the I7 kill paths.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHubTargetResolver, implicitHubUserId } from '../../src/auth/hub-target.js';
import type { HubClient } from '../../src/auth/hub-client.js';
import { createUserPrincipal, LOCAL_IMPLICIT, type UserPrincipal } from '../../src/auth/principal.js';
import {
  clearNativeHubAuthorizationState,
  markNativeHubAuthorizationExpired,
  readNativeHubControlApiContext,
} from '../../src/integrations/native-hub-context.js';

const CONTROL = 'odc_' + 'c'.repeat(40);
afterEach(() => {
  vi.unstubAllEnvs();
  clearNativeHubAuthorizationState();
});

function fakeHubClient(url: string): HubClient {
  return { hubUrl: new URL(url).origin } as unknown as HubClient;
}

function localResolver(clients: string[] = []) {
  return createHubTargetResolver({
    multiUser: false,
    resolver: () => null,
    sessions: () => null,
    multiUserHub: null,
    configuredNativeHubEnv: () => ({}),
    readControlContext: readNativeHubControlApiContext,
    env: process.env,
    createHubClient: (url) => { clients.push(url); return fakeHubClient(url); },
  });
}

function writeNativeEnv(controlKey: string | null, apiUrl = 'https://hub.example.test') {
  vi.stubEnv('OD_HUB_URL', apiUrl);
  vi.stubEnv('OD_HUB_CONTROL_KEY', controlKey ?? '');
}

describe('hubTargetFor — local mode', () => {
  it('reads the explicit native key and memoises the client per origin', () => {
    writeNativeEnv(CONTROL);
    const clients: string[] = [];
    const hubTargetFor = localResolver(clients);
    const first = hubTargetFor({} as never);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('unreachable');
    expect(first.principal).toEqual({ via: 'local' });
    expect(first.target.controlKey).toBe(CONTROL);
    expect(first.target.hubUserId).toMatch(/^native:[0-9a-f]{16}$/);
    const second = hubTargetFor({} as never);
    if (!second.ok) throw new Error('unreachable');
    expect(second.target.hub).toBe(first.target.hub);
    expect(clients).toHaveLength(1);
    expect(first.target.hub.hubUrl).toBe('https://hub.example.test');
  });

  it('implicitHubUserId partitions anonymous native sessions by credential digest', () => {
    expect(implicitHubUserId({ user: null, controlKey: 'key-a' })).toMatch(/^native:[0-9a-f]{16}$/);
    expect(implicitHubUserId({ user: null, controlKey: 'key-a' })).not.toBe(implicitHubUserId({ user: null, controlKey: 'key-b' }));
    expect(implicitHubUserId({ user: { id: 'u' }, controlKey: 'key-a' })).toBe('u');
  });

  it('after native authorization expires (and via onUnauthorized) → HUB_LOGIN_REQUIRED', () => {
    writeNativeEnv(CONTROL);
    const hubTargetFor = localResolver();
    const ok = hubTargetFor({} as never);
    if (!ok.ok) throw new Error('unreachable');
    ok.target.onUnauthorized();
    expect(readNativeHubControlApiContext(process.env, {})).toBeNull();
    const after = hubTargetFor({} as never);
    expect(after).toMatchObject({ ok: false, status: 404, code: 'HUB_LOGIN_REQUIRED' });

    clearNativeHubAuthorizationState();
    expect(hubTargetFor({} as never).ok).toBe(true);
    markNativeHubAuthorizationExpired(process.env, {});
    expect(hubTargetFor({} as never)).toMatchObject({ ok: false, code: 'HUB_LOGIN_REQUIRED' });
  });

  it('no native control key → HUB_LOGIN_REQUIRED and no client constructed', () => {
    writeNativeEnv(null);
    const clients: string[] = [];
    const outcome = localResolver(clients)({} as never);
    expect(outcome).toMatchObject({ ok: false, status: 404, code: 'HUB_LOGIN_REQUIRED' });
    expect(clients).toHaveLength(0);
  });
});

describe('hubTargetFor — multi-user', () => {
  function multiResolver() {
    const invalidateBearer = vi.fn();
    const invalidateSession = vi.fn();
    const revoke = vi.fn();
    const hub = fakeHubClient('https://hub.example.test');
    const hubTargetFor = createHubTargetResolver({
      multiUser: true,
      resolver: () => ({ invalidateBearer, invalidateSession } as never),
      sessions: () => ({ revoke } as never),
      multiUserHub: hub,
      configuredNativeHubEnv: () => ({}),
      readControlContext: () => { throw new Error('multi-user never reads the daemon identity'); },
      env: process.env,
      createHubClient: () => { throw new Error('multi-user must reuse the daemon hub'); },
    });
    return { hubTargetFor, invalidateBearer, invalidateSession, revoke, hub };
  }
  const user = (source: UserPrincipal['source']) => createUserPrincipal({
    kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@example.test' }, source, hubUrl: 'https://hub.example.test', controlKey: CONTROL, runtimeKey: null,
  });

  it('bearer principal → target with its control key; onUnauthorized invalidates the bearer', () => {
    const m = multiResolver();
    const outcome = m.hubTargetFor({ principal: user({ via: 'bearer' }) } as never);
    if (!outcome.ok) throw new Error('unreachable');
    expect(outcome.principal).toEqual({ via: 'bearer' });
    expect(outcome.target.hub).toBe(m.hub);
    expect(outcome.target.controlKey).toBe(CONTROL);
    expect(outcome.target.hubUserId).toBe('user-a');
    outcome.target.onUnauthorized();
    expect(m.invalidateBearer).toHaveBeenCalledWith(CONTROL);
    expect(m.revoke).not.toHaveBeenCalled();
    outcome.target.onSelfRevoked();
    expect(m.invalidateBearer).toHaveBeenCalledTimes(2);
  });

  it('cookie principal → hub_401 on unauthorized, logout on self-revoke', () => {
    const m = multiResolver();
    const outcome = m.hubTargetFor({ principal: user({ via: 'cookie', sessionId: 's-1' }) } as never);
    if (!outcome.ok) throw new Error('unreachable');
    expect(outcome.principal).toEqual({ via: 'cookie', sessionId: 's-1' });
    outcome.target.onUnauthorized();
    expect(m.revoke).toHaveBeenCalledWith('s-1', 'hub_401');
    expect(m.invalidateSession).toHaveBeenCalledWith('s-1');
    outcome.target.onSelfRevoked();
    expect(m.revoke).toHaveBeenLastCalledWith('s-1', 'logout');
    expect(m.invalidateSession).toHaveBeenCalledTimes(2);
    expect(m.invalidateBearer).not.toHaveBeenCalled();
  });

  it('service and local-implicit principals → USER_PRINCIPAL_REQUIRED', () => {
    const m = multiResolver();
    expect(m.hubTargetFor({ principal: { kind: 'service', via: 'api-token' } } as never)).toMatchObject({ ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED' });
    expect(m.hubTargetFor({ principal: LOCAL_IMPLICIT } as never)).toMatchObject({ ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED' });
    expect(m.hubTargetFor({} as never)).toMatchObject({ ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED' });
  });
});
