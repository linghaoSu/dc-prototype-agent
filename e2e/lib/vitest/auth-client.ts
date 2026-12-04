// Cookie jar + browser-login driver for the F10c multi-user e2e suite.
//
// A `CookieJar` captures `set-cookie` headers from daemon responses and builds
// the `Cookie` request header, so two jars (A and B) can hold two independent
// browser sessions against one daemon. `browserLogin` drives
// login → hub authorize → callback with `redirect: 'manual'`, the way a browser
// would, and returns the jar holding `od_session`.

import type { FakeCollabHub } from '../playwright/fake-collab-hub.ts';

export class CookieJar {
  private readonly cookies = new Map<string, string>();

  /** Capture `Set-Cookie` headers; `Max-Age=0` deletes. */
  capture(response: Response): void {
    const raw = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')!] : []);
    for (const entry of raw) {
      const [pair, ...attrs] = entry.split(';');
      const eq = pair!.indexOf('=');
      if (eq < 0) continue;
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      const maxAgeZero = attrs.some((a) => a.trim().toLowerCase() === 'max-age=0');
      if (maxAgeZero || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  has(name: string): boolean {
    return this.cookies.has(name);
  }

  /** `fetch` with this jar's cookies attached and responses captured. */
  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const cookie = this.header();
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers, redirect: init.redirect ?? 'manual' });
    this.capture(response);
    return response;
  }
}

export type BrowserLoginResult = {
  jar: CookieJar;
  /** Where the callback sent the browser. */
  landedAt: string;
};

/**
 * Drive the daemon browser login for `hubMemberId` and return a jar carrying
 * `od_session`. The hub picks the identity from `__e2e_login_as`, so several
 * members can log in concurrently without racing on `loginAs`.
 */
export async function browserLogin(
  webUrl: string,
  hubMemberId: string,
  _hub: Pick<FakeCollabHub, 'url'>,
  options: { next?: string } = {},
): Promise<BrowserLoginResult> {
  const jar = new CookieJar();
  const next = options.next ?? '/';
  const login = await jar.fetch(new URL(`/api/auth/login?next=${encodeURIComponent(next)}`, webUrl));
  if (login.status !== 302) {
    throw new Error(`login expected 302, got ${login.status}: ${(await login.text()).slice(0, 300)}`);
  }
  const authorize = new URL(login.headers.get('location')!);
  authorize.searchParams.set('__e2e_login_as', hubMemberId);
  const hubResponse = await fetch(authorize, { redirect: 'manual' });
  if (hubResponse.status !== 302) {
    throw new Error(`hub authorize expected 302, got ${hubResponse.status}: ${(await hubResponse.text()).slice(0, 300)}`);
  }
  const callback = new URL(hubResponse.headers.get('location')!);
  // The hub redirects to OD_PUBLIC_ORIGIN (the web origin); the daemon serves
  // /api/auth/callback behind the web proxy.
  const callbackResponse = await jar.fetch(callback);
  if (callbackResponse.status !== 302 || !jar.has('od_session')) {
    throw new Error(`callback expected 302 + od_session, got ${callbackResponse.status}: ${(await callbackResponse.text()).slice(0, 300)}`);
  }
  return { jar, landedAt: callbackResponse.headers.get('location') ?? '' };
}
