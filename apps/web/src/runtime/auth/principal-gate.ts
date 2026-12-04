/**
 * Minimal browser gate for the daemon's multi-user mode (F10c §8).
 *
 * Wraps `window.fetch` for same-origin `/api/*` calls only. When a response is
 * `401` with `error.code === 'PRINCIPAL_REQUIRED'` (the multi-user analogue of
 * `API_TOKEN_REQUIRED`) and the request was not itself an `/api/auth/*` call,
 * the page navigates to the daemon login route with the current location as
 * `next`. Share links handle the sign-in prompt themselves. The original
 * `Response` is returned untouched to the caller.
 *
 * At most one navigation per 10 s: a module-level latch plus a
 * `sessionStorage` stamp so N parallel 401s from one screen (and a re-mounted
 * SPA that lands on the same 401) do not fan out into N redirects.
 *
 * Nothing here adds headers or `credentials`; the session cookie is
 * same-origin and travels on its own. Single-user daemons never emit
 * `PRINCIPAL_REQUIRED`, so the gate is inert there.
 */
import { AUTH_LOGIN_PATH } from '@open-design/contracts';

import { parseWorkbenchShareToken } from '../../router';
import { invalidateAuthSession } from './use-auth-session';

export const PRINCIPAL_GATE_THROTTLE_MS = 10_000;
export const PRINCIPAL_GATE_STORAGE_KEY = 'od:principal-gate:at';

export interface InstallPrincipalGateOptions {
  fetchImpl?: typeof fetch;
  navigate?: (url: string) => void;
  now?: () => number;
  /** Injected for tests; defaults to `window.sessionStorage` when available. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Injected for tests; defaults to `window.location`. */
  location?: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'>;
}

let lastRedirectAt = 0;

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function isSameOriginApiPath(url: string, origin: string): string | null {
  try {
    const parsed = new URL(url, origin);
    if (parsed.origin !== origin) return null;
    if (!parsed.pathname.startsWith('/api/')) return null;
    return parsed.pathname;
  } catch {
    return null;
  }
}

export function loginRedirectUrl(location: Pick<Location, 'pathname' | 'search' | 'hash'>): string {
  const next = `${location.pathname}${location.search}${location.hash}` || '/';
  return `${AUTH_LOGIN_PATH}?next=${encodeURIComponent(next)}`;
}

/**
 * Anonymous GitLab-backed projects bootstrap through the ordinary project URL
 * before falling back to the provider-backed public reader. Keep those routes
 * out of the global sign-in redirect long enough for that fail-closed fallback
 * to run. Reviews are membership-gated and never have a public projection.
 */
export function isPotentialPublicProjectPath(pathname: string): boolean {
  const parts = pathname.replace(/\/+$/u, '').split('/').filter(Boolean);
  return parts[0] === 'projects'
    && typeof parts[1] === 'string'
    && parts[1].length > 0
    && parts[2] !== 'review';
}

/** Test seam: clear the module latch. */
export function resetPrincipalGateLatch(): void {
  lastRedirectAt = 0;
}

export function installPrincipalGate(options: InstallPrincipalGateOptions = {}): () => void {
  if (typeof window === 'undefined') return () => {};
  const previous = window.fetch;
  const original = options.fetchImpl ?? previous;
  const navigate = options.navigate ?? ((url: string) => window.location.assign(url));
  const now = options.now ?? Date.now;
  const storage = options.storage === undefined
    ? (() => {
      try {
        return window.sessionStorage;
      } catch {
        return null;
      }
    })()
    : options.storage;
  const location = options.location ?? window.location;

  const lastStoredAt = (): number => {
    if (!storage) return 0;
    try {
      const raw = storage.getItem(PRINCIPAL_GATE_STORAGE_KEY);
      const value = raw ? Number(raw) : 0;
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  };

  const maybeRedirect = (): void => {
    const at = now();
    const last = Math.max(lastRedirectAt, lastStoredAt());
    if (at - last < PRINCIPAL_GATE_THROTTLE_MS) return;
    lastRedirectAt = at;
    try {
      storage?.setItem(PRINCIPAL_GATE_STORAGE_KEY, String(at));
    } catch {
      // storage may be unavailable; the module latch still applies
    }
    // F12b: the session store must not keep claiming a principal the daemon
    // just refused; refetch before the browser leaves.
    void invalidateAuthSession();
    navigate(loginRedirectUrl(location));
  };

  const gated: typeof fetch = async (input, init) => {
    const response = await original(input, init);
    if (response.status !== 401) return response;
    const apiPath = isSameOriginApiPath(requestUrl(input), location.origin);
    if (!apiPath || apiPath.startsWith('/api/auth/')) return response;
    if (parseWorkbenchShareToken(location.pathname)) return response;
    let code: unknown = null;
    try {
      const body = (await response.clone().json()) as { error?: { code?: unknown } } | null;
      code = body?.error?.code ?? null;
    } catch {
      code = null;
    }
    if (code === 'PRINCIPAL_REQUIRED' && !isPotentialPublicProjectPath(location.pathname)) {
      maybeRedirect();
    }
    return response;
  };

  window.fetch = gated;
  return () => {
    if (window.fetch === gated) window.fetch = previous;
  };
}
