import { describe, expect, it } from 'vitest';

import { isAllowedDaemonRedirect, parseAllowedDaemonRedirects } from '../src/server/daemon-redirect.js';

/**
 * Pure allowlist for F10b daemon browser login: `HUB_ALLOWED_DAEMON_REDIRECTS`
 * parsing at boot and the exact-origin match at authorize/callback time.
 */
describe('parseAllowedDaemonRedirects', () => {
  it('normalizes to origins, tolerates a trailing slash and whitespace, dedupes', () => {
    expect(parseAllowedDaemonRedirects('https://a.test, https://a.test/')).toEqual(['https://a.test']);
    expect(parseAllowedDaemonRedirects(' https://a.test ,, https://b.test:8443 ')).toEqual(['https://a.test', 'https://b.test:8443']);
    // Default port collapses to the bare origin; host is case-folded by the URL parser.
    expect(parseAllowedDaemonRedirects('https://A.test:443')).toEqual(['https://a.test']);
  });

  it('accepts http only for loopback hosts', () => {
    expect(parseAllowedDaemonRedirects('http://localhost:17456')).toEqual(['http://localhost:17456']);
    expect(parseAllowedDaemonRedirects('http://127.0.0.1:1')).toEqual(['http://127.0.0.1:1']);
    expect(parseAllowedDaemonRedirects('http://[::1]:9')).toEqual(['http://[::1]:9']);
    expect(() => parseAllowedDaemonRedirects('http://10.0.0.5:17456')).toThrow(/HUB_ALLOWED_DAEMON_REDIRECTS: invalid entry "http:\/\/10\.0\.0\.5:17456"/);
    // `localhost.` (trailing dot) and `localhost.evil` are not loopback.
    expect(() => parseAllowedDaemonRedirects('http://localhost.:17456')).toThrow(/invalid entry/);
    expect(() => parseAllowedDaemonRedirects('http://localhost.evil:17456')).toThrow(/invalid entry/);
  });

  it('HUB_ALLOW_INSECURE_DAEMON_REDIRECTS widens http to private IPv4 literals only', () => {
    const opts = { allowInsecurePrivate: true };
    expect(parseAllowedDaemonRedirects('http://172.19.80.100:7456', opts)).toEqual(['http://172.19.80.100:7456']);
    expect(parseAllowedDaemonRedirects('http://10.0.0.5:17456', opts)).toEqual(['http://10.0.0.5:17456']);
    expect(parseAllowedDaemonRedirects('http://192.168.1.2', opts)).toEqual(['http://192.168.1.2']);
    // Public literals, DNS names and 172.32.x stay refused even with the flag.
    for (const entry of ['http://8.8.8.8:7456', 'http://172.32.0.1:7456', 'http://design.corp.example:7456', 'http://172.19.80.999:7456']) {
      expect(() => parseAllowedDaemonRedirects(entry, opts), entry).toThrow(/invalid entry/);
    }
    // Without the flag the private literal is still refused (existing behaviour).
    expect(() => parseAllowedDaemonRedirects('http://172.19.80.100:7456')).toThrow(/invalid entry/);
  });

  it('rejects anything that is not a bare origin', () => {
    for (const entry of ['https://a.test/path', 'https://u:p@a.test', 'ftp://a.test', 'a.test', 'https://a.test?x=1', 'https://a.test#f', 'https://', 'https://*.a.test', 'https://*']) {
      expect(() => parseAllowedDaemonRedirects(entry), entry).toThrow(/HUB_ALLOWED_DAEMON_REDIRECTS: invalid entry/);
    }
  });

  it('empty / unset means no daemon may log in', () => {
    expect(parseAllowedDaemonRedirects(undefined)).toEqual([]);
    expect(parseAllowedDaemonRedirects('')).toEqual([]);
    expect(parseAllowedDaemonRedirects(' , ')).toEqual([]);
  });
});

describe('isAllowedDaemonRedirect', () => {
  const allowed = ['https://a.test', 'http://127.0.0.1:17456', 'http://[::1]:17456'];

  it('matches the exact origin of the redirect URI and returns the parsed URL', () => {
    const ok = isAllowedDaemonRedirect(allowed, 'https://a.test/api/auth/callback');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.url.href).toBe('https://a.test/api/auth/callback');
    // A default port written explicitly still normalizes to the allowlisted origin.
    expect(isAllowedDaemonRedirect(allowed, 'https://a.test:443/cb')).toMatchObject({ ok: true });
    expect(isAllowedDaemonRedirect(allowed, 'http://127.0.0.1:17456/api/auth/callback')).toMatchObject({ ok: true });
    expect(isAllowedDaemonRedirect(allowed, 'http://[::1]:17456/cb')).toMatchObject({ ok: true });
    // Host is case-insensitive per URL parsing; the path is not part of the decision.
    expect(isAllowedDaemonRedirect(allowed, 'https://A.TEST/CB')).toMatchObject({ ok: true });
  });

  it('refuses ports, schemes, suffix/prefix hosts, and confusable hosts', () => {
    for (const uri of [
      'https://a.test:444/cb',
      'http://a.test/cb',
      'https://a.test.evil/cb',
      'https://evil/a.test',
      'https://evil.test/https://a.test/cb',
      'https://a.test./cb',
      'http://127.0.0.1:17457/cb',
      'http://localhost:17456/cb',
      'http://[::1]:1/cb',
    ]) {
      expect(isAllowedDaemonRedirect(allowed, uri), uri).toEqual({ ok: false, reason: 'not_allowed' });
    }
    expect(isAllowedDaemonRedirect([], 'https://a.test/cb')).toEqual({ ok: false, reason: 'not_allowed' });
  });

  it('classifies structurally unacceptable URIs as malformed before consulting the list', () => {
    for (const uri of [
      'https://a.test@evil/cb',
      'https://u:p@a.test/cb',
      'https://a.test/cb#f',
      'https://a.test/cb?x=1',
      'https://a.test/a/../cb',
      'https://a.test/%2e%2e/cb',
      'ftp://a.test/cb',
      'javascript:alert(1)',
      'not a url',
      '',
      `https://a.test/${'x'.repeat(1024)}`,
    ]) {
      expect(isAllowedDaemonRedirect(allowed, uri), uri).toEqual({ ok: false, reason: 'malformed' });
    }
  });
});
