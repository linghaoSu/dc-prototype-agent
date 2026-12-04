import { describe, expect, it } from 'vitest';

import {
  AUTH_SESSION_COOKIE, AUTH_STATE_COOKIE, authCookieName, DAEMON_SESSION_COOKIE_NAME, DAEMON_STATE_COOKIE_NAME,
  HUB_CONSOLE_COOKIE_NAME, HUB_OAUTH_COOKIE_NAME, parseAuthCookieSuffix,
} from '../src/index.js';

describe('auth cookie names (OD_COOKIE_SUFFIX)', () => {
  it('keeps the default names byte-identical to the deployed ones', () => {
    expect([DAEMON_SESSION_COOKIE_NAME, DAEMON_STATE_COOKIE_NAME, HUB_OAUTH_COOKIE_NAME, HUB_CONSOLE_COOKIE_NAME])
      .toEqual(['od_session', 'od_login', 'od_hub_oauth', 'od_hub_console']);
    expect([AUTH_SESSION_COOKIE, AUTH_STATE_COOKIE]).toEqual(['od_session', 'od_login']);
    for (const unset of [undefined, null, '']) {
      const suffix = parseAuthCookieSuffix(unset);
      expect(suffix).toBe('');
      expect(authCookieName(DAEMON_SESSION_COOKIE_NAME, suffix)).toBe('od_session');
    }
  });

  it('appends a valid suffix to every name', () => {
    for (const suffix of ['_next', '-a', 'X', 'a'.repeat(16)]) expect(parseAuthCookieSuffix(suffix)).toBe(suffix);
    expect(['od_session', 'od_login', 'od_hub_oauth', 'od_hub_console'].map(base => authCookieName(base, '_next')))
      .toEqual(['od_session_next', 'od_login_next', 'od_hub_oauth_next', 'od_hub_console_next']);
  });

  it('refuses an invalid suffix loudly instead of falling back', () => {
    for (const bad of [' ', '_next ', 'a'.repeat(17), 'a;b', 'a=b', 'ä', '.x', 'a/b']) {
      expect(() => parseAuthCookieSuffix(bad)).toThrow(/OD_COOKIE_SUFFIX/);
      expect(() => authCookieName('od_session', bad)).toThrow(/OD_COOKIE_SUFFIX/);
    }
  });
});
