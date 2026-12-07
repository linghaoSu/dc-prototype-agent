// @vitest-environment jsdom
//
// F10c §8 — the web's minimal multi-user gate: a same-origin `/api/*` 401 with
// `PRINCIPAL_REQUIRED` sends the browser to `/api/auth/login?next=…` at most
// once per 10 s; every other 401 (single-user `API_TOKEN_REQUIRED`, `/api/auth/*`
// probes, foreign origins) passes through untouched.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  PRINCIPAL_GATE_STORAGE_KEY,
  installPrincipalGate,
  loginRedirectUrl,
  resetPrincipalGateLatch,
} from '../src/runtime/auth/principal-gate';

const ORIGIN = 'http://localhost:17573';
const location = { origin: ORIGIN, pathname: '/settings', search: '?tab=account', hash: '#x' };

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function principalRequired(): Response {
  return response(401, { error: { code: 'PRINCIPAL_REQUIRED', message: 'sign in', details: { loginPath: '/api/auth/login' } } });
}

type Harness = {
  navigations: string[];
  calls: string[];
  storage: Map<string, string>;
  now: { value: number };
  uninstall: () => void;
  fetch: typeof fetch;
};

function harness(
  responder: (url: string) => Response,
  pageLocation: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'> = location,
): Harness {
  const navigations: string[] = [];
  const calls: string[] = [];
  const storage = new Map<string, string>();
  const now = { value: 1_000_000 };
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return responder(url);
  }) as typeof fetch;
  const uninstall = installPrincipalGate({
    fetchImpl,
    navigate: (url) => navigations.push(url),
    now: () => now.value,
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
    location: pageLocation,
  });
  return { navigations, calls, storage, now, uninstall, fetch: window.fetch };
}

let active: Harness | null = null;

beforeEach(() => {
  resetPrincipalGateLatch();
});

afterEach(() => {
  active?.uninstall();
  active = null;
});

describe('installPrincipalGate', () => {
  it('redirects once for N parallel PRINCIPAL_REQUIRED 401s and encodes next', async () => {
    active = harness(() => principalRequired());
    const responses = await Promise.all([
      active.fetch('/api/projects'),
      active.fetch(`${ORIGIN}/api/plugins`),
      active.fetch(new URL(`${ORIGIN}/api/agents`)),
      active.fetch(new Request(`${ORIGIN}/api/app-config`)),
    ]);
    expect(responses.every((r) => r.status === 401)).toBe(true);
    expect(active.navigations).toEqual([`/api/auth/login?next=${encodeURIComponent('/settings?tab=account#x')}`]);
    expect(active.storage.get(PRINCIPAL_GATE_STORAGE_KEY)).toBe('1000000');
  });

  it('returns the original Response intact (body still readable by the caller)', async () => {
    active = harness(() => principalRequired());
    const resp = await active.fetch('/api/projects');
    expect(resp.status).toBe(401);
    const body = await resp.json();
    expect(body.error.code).toBe('PRINCIPAL_REQUIRED');
  });

  it('does not redirect a public-project candidate before its anonymous fallback runs', async () => {
    active = harness(
      () => principalRequired(),
      { origin: ORIGIN, pathname: '/projects/p1/files/preview/index.html', search: '', hash: '' },
    );
    await active.fetch('/api/projects/p1/workspace-scope');
    expect(active.navigations).toEqual([]);
  });

  it('lets a share link show its own sign-in prompt', async () => {
    active = harness(() => principalRequired(), { ...location, pathname: '/share/example-token' });
    const responses = await Promise.all([
      active.fetch('/api/share/example-token'),
      active.fetch('/api/analytics/config'),
    ]);
    for (const result of responses) {
      expect(result.status).toBe(401);
      expect((await result.json()).error.code).toBe('PRINCIPAL_REQUIRED');
    }
    expect(active.navigations).toEqual([]);
  });

  it('ignores API_TOKEN_REQUIRED (single-user) and other 401 shapes', async () => {
    active = harness((url) =>
      url.includes('plain')
        ? new Response('nope', { status: 401 })
        : response(401, { error: { code: 'API_TOKEN_REQUIRED', message: 'x' } }),
    );
    await active.fetch('/api/projects');
    await active.fetch('/api/plain');
    expect(active.navigations).toEqual([]);
  });

  it('ignores non-/api, /api/auth/*, foreign-origin, and non-401 responses', async () => {
    active = harness((url) => (url.includes('ok') ? response(200, {}) : principalRequired()));
    await active.fetch('/static/thing.js');
    await active.fetch('/api/auth/me');
    await active.fetch('/api/auth/logout', { method: 'POST' });
    await active.fetch('https://hub.example.test/api/v1/me');
    await active.fetch('/api/ok');
    expect(active.navigations).toEqual([]);
  });

  it('suppresses a second redirect within 10 s, allows one after', async () => {
    active = harness(() => principalRequired());
    await active.fetch('/api/projects');
    active.now.value += 9_999;
    await active.fetch('/api/projects');
    expect(active.navigations).toHaveLength(1);
    active.now.value += 1;
    await active.fetch('/api/projects');
    expect(active.navigations).toHaveLength(2);
  });

  it('honours a sessionStorage stamp from a previous page load', async () => {
    active = harness(() => principalRequired());
    active.storage.set(PRINCIPAL_GATE_STORAGE_KEY, String(active.now.value - 5_000));
    await active.fetch('/api/projects');
    expect(active.navigations).toEqual([]);
  });

  it('uninstall restores the previous fetch', async () => {
    const before = window.fetch;
    active = harness(() => principalRequired());
    expect(window.fetch).not.toBe(before);
    active.uninstall();
    expect(window.fetch).toBe(before);
    active = null;
  });

  it('loginRedirectUrl falls back to / for an empty location', () => {
    expect(loginRedirectUrl({ pathname: '', search: '', hash: '' })).toBe('/api/auth/login?next=%2F');
  });
});
