import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  AUTH_LOGIN_PATH,
  AUTH_SESSION_COOKIE,
  AUTH_STATE_COOKIE,
  type ApiErrorCode,
  type AuthLogoutResponse,
  type AuthMeResponse,
  type WirePrincipal,
} from '../src/index';

describe('daemon principal-layer contracts (F10c)', () => {
  it('exposes the seven multi-user auth error codes', () => {
    expect(API_ERROR_CODES).toEqual(expect.arrayContaining([
      'PRINCIPAL_REQUIRED',
      'HUB_UNAVAILABLE',
      'CSRF_ORIGIN_MISMATCH',
      'AUTH_STATE_MISMATCH',
      'AUTH_LOGIN_RESTART',
      'NOT_AVAILABLE_IN_LOCAL_MODE',
      'NOT_AVAILABLE_IN_MULTI_USER',
    ]));
    const code: ApiErrorCode = 'PRINCIPAL_REQUIRED';
    expect(code).toBe('PRINCIPAL_REQUIRED');
  });

  it('pins the cookie names and login path', () => {
    expect(AUTH_SESSION_COOKIE).toBe('od_session');
    expect(AUTH_STATE_COOKIE).toBe('od_login');
    expect(AUTH_LOGIN_PATH).toBe('/api/auth/login');
  });

  it('typechecks a sample AuthMeResponse and AuthLogoutResponse', () => {
    const user: WirePrincipal = {
      kind: 'user',
      hubUserId: 'u_1',
      user: { id: 'u_1', email: 'a@example.test', name: 'A', image: null },
      via: 'cookie',
    };
    const me: AuthMeResponse = {
      principal: user,
      mode: 'multi-user',
      isolation: { kind: 'process', sharedProcessAcknowledged: true },
      hubOrigin: 'https://hub.example.test',
      loginPath: AUTH_LOGIN_PATH,
    };
    const local: AuthMeResponse = {
      principal: { kind: 'local-implicit' },
      mode: 'local',
      isolation: { kind: 'process', sharedProcessAcknowledged: true },
      hubOrigin: null,
      loginPath: '/api/auth/login',
    };
    const logout: AuthLogoutResponse = { ok: true, revoked: { local: true, hub: 'revoked' } };
    expect(me.principal?.kind).toBe('user');
    expect(local.mode).toBe('local');
    expect(logout.revoked.hub).toBe('revoked');
    // Key material has no home on the wire shape.
    expect(Object.keys(user)).not.toContain('controlKey');
  });
});
