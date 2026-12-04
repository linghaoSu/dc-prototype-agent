import { describe, expect, it } from 'vitest';

import { cookieCsrfViolation } from '../../src/auth/csrf.js';
import { createUserPrincipal, type Principal } from '../../src/auth/principal.js';

const PUBLIC = 'https://od.example.test';

function req(method: string, headers: Record<string, string> = {}) {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return { method, get: (name: string) => lower[name.toLowerCase()] };
}

const cookieUser: Principal = createUserPrincipal({
  kind: 'user',
  hubUserId: 'u',
  user: { id: 'u', email: 'u@x' },
  source: { via: 'cookie', sessionId: 's' },
  hubUrl: 'https://hub',
  controlKey: 'odc_x',
  runtimeKey: 'odr_x',
});
const bearerUser: Principal = createUserPrincipal({
  kind: 'user',
  hubUserId: 'u',
  user: { id: 'u', email: 'u@x' },
  source: { via: 'bearer' },
  hubUrl: 'https://hub',
  controlKey: 'odc_x',
  runtimeKey: null,
});

describe('cookieCsrfViolation', () => {
  it('lets safe methods through regardless of Origin', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      expect(cookieCsrfViolation(req(method, { origin: 'https://evil.example' }), cookieUser, PUBLIC)).toBe(false);
    }
  });

  it('accepts Origin === public origin, rejects foreign / null / opaque', () => {
    expect(cookieCsrfViolation(req('POST', { origin: PUBLIC }), cookieUser, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST', { origin: `${PUBLIC} ` }), cookieUser, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST', { origin: 'https://evil.example' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { origin: 'null' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('DELETE', { origin: 'https://od.example.test.evil' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { origin: 'https://od.example.test/' }), cookieUser, PUBLIC)).toBe(true);
  });

  it('accepts the daemon self-origin the web proxy rewrites to (Host-derived)', () => {
    // Loopback daemon behind the web proxy: OD_PUBLIC_ORIGIN is https, but the
    // proxy → daemon hop is plain http on loopback, so http is the implied scheme.
    expect(cookieCsrfViolation(req('POST', { origin: 'http://127.0.0.1:7456', host: '127.0.0.1:7456' }), cookieUser, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST', { origin: 'http://127.0.0.1:7456', host: '127.0.0.1:7457' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { origin: 'http://127.0.0.1:7456' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { origin: 'http://a/b', host: 'a/b' }), cookieUser, PUBLIC)).toBe(true);
  });

  it('rejects a self-origin whose host mismatches the Host header', () => {
    expect(cookieCsrfViolation(req('POST', { origin: 'http://127.0.0.1:7456', host: 'localhost:7456' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { origin: 'https://od.example.test.evil', host: 'od.example.test' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { origin: 'https://evil.example', host: 'evil.example.attacker' }), cookieUser, PUBLIC)).toBe(true);
  });

  it('accepts only the scheme implied by the public origin for a non-loopback Host', () => {
    // Public origin is https and Host is a non-loopback name: only https is self.
    expect(cookieCsrfViolation(req('POST', { origin: 'https://od.internal:8443', host: 'od.internal:8443' }), cookieUser, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST', { origin: 'http://od.internal:8443', host: 'od.internal:8443' }), cookieUser, PUBLIC)).toBe(true);
    // Public origin is http (loopback deployments): https to the same Host is not self either.
    const PUBLIC_HTTP = 'http://od.internal:8080';
    expect(cookieCsrfViolation(req('POST', { origin: 'http://od.internal:9000', host: 'od.internal:9000' }), cookieUser, PUBLIC_HTTP)).toBe(false);
    expect(cookieCsrfViolation(req('POST', { origin: 'https://od.internal:9000', host: 'od.internal:9000' }), cookieUser, PUBLIC_HTTP)).toBe(true);
    // Loopback Host always implies http regardless of the public scheme (proxy hop is plain http).
    expect(cookieCsrfViolation(req('POST', { origin: 'https://127.0.0.1:7456', host: '127.0.0.1:7456' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { origin: 'http://localhost:7456', host: 'localhost:7456' }), cookieUser, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST', { origin: 'http://[::1]:7456', host: '[::1]:7456' }), cookieUser, PUBLIC)).toBe(false);
    // A request-level TLS flag overrides the inference: TLS-terminated at the daemon means https is self.
    const tls = { ...req('POST', { origin: 'https://od.internal:8443', host: 'od.internal:8443' }), secure: true };
    expect(cookieCsrfViolation(tls, cookieUser, PUBLIC_HTTP)).toBe(false);
    const plainOverTls = { ...req('POST', { origin: 'http://od.internal:8443', host: 'od.internal:8443' }), secure: true };
    expect(cookieCsrfViolation(plainOverTls, cookieUser, PUBLIC_HTTP)).toBe(true);
  });

  it('falls back to Sec-Fetch-Site only when Origin is absent', () => {
    expect(cookieCsrfViolation(req('POST', { 'sec-fetch-site': 'same-origin' }), cookieUser, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST', { 'sec-fetch-site': 'cross-site' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { 'sec-fetch-site': 'same-site' }), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST'), cookieUser, PUBLIC)).toBe(true);
    expect(cookieCsrfViolation(req('POST', { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }), cookieUser, PUBLIC)).toBe(true);
  });

  it('exempts bearer users and service principals', () => {
    expect(cookieCsrfViolation(req('POST', { origin: 'https://evil.example' }), bearerUser, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST'), { kind: 'service', via: 'api-token' }, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST'), { kind: 'service', via: 'tool-token' }, PUBLIC)).toBe(false);
    expect(cookieCsrfViolation(req('POST'), { kind: 'local-implicit' }, PUBLIC)).toBe(false);
  });
});
