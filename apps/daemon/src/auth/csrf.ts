/**
 * Cookie-CSRF Origin gate (invariant I7).
 *
 * A cookie-authenticated request that is not a safe method must prove it came
 * from our own page. Accepted proofs, in order:
 *
 *   1. `Origin === OD_PUBLIC_ORIGIN` — the browser-visible origin.
 *   2. `Origin` equals the daemon's OWN origin as spelled by the request's
 *      `Host` header under exactly ONE scheme (`selfScheme` below). DEVIATION
 *      from the spec text, documented here: the web sidecar proxy
 *      (`apps/web/sidecar/server.ts` → `normalizeDaemonProxyOriginHeader`)
 *      rewrites a browser `Origin` that matched the web origin into the daemon
 *      origin before forwarding, so a legitimate same-site mutation reaches the
 *      daemon with `Origin: http://127.0.0.1:<daemonPort>`. A foreign page can
 *      never make a browser send that value (the proxy forwards non-matching
 *      origins verbatim, and a browser only emits an Origin equal to the page's
 *      own origin), so accepting it does not widen the gate. The scheme is not
 *      taken from the Origin itself: a TLS-terminating daemon reports
 *      `secure === true` and implies `https` (Express always sets `secure`, so
 *      a plain-http daemon behind the proxy resolves to `http`); without that
 *      flag a loopback `Host` implies `http` (the proxy → daemon hop is plain
 *      http) and otherwise the scheme of `OD_PUBLIC_ORIGIN` is used. `Host` is
 *      used only for this string comparison — never `req.protocol`, `req.ip`,
 *      `X-Forwarded-*`, or `trust proxy` (I4); `secure` is the raw socket's
 *      TLS state, which Express reports without honouring proxy headers when
 *      `trust proxy` is unset (it is).
 *   3. No `Origin` at all and `Sec-Fetch-Site: same-origin`.
 *
 * Bearer and tool-token traffic is exempt — a bearer cannot be attached by a
 * cross-site form post. `Origin: null` (opaque origin) is a present-but-
 * mismatching value and is rejected.
 */
import type { Principal } from './principal.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface CsrfRequestView {
  method: string;
  get(name: string): string | undefined;
  /** Raw-socket TLS flag (Express `req.secure`); optional for non-Express callers. */
  secure?: boolean;
}

function isLoopbackHost(host: string): boolean {
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d+$/, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** The single scheme under which `Host` spells the daemon's own origin. */
export function selfScheme(req: CsrfRequestView, host: string, publicOrigin: string): 'http' | 'https' {
  if (typeof req.secure === 'boolean') return req.secure ? 'https' : 'http';
  if (isLoopbackHost(host)) return 'http';
  return publicOrigin.startsWith('https://') ? 'https' : 'http';
}

function selfOrigin(req: CsrfRequestView, publicOrigin: string): string | null {
  const host = (req.get('host') ?? '').trim().toLowerCase();
  if (!host || /[\s/\\@]/.test(host)) return null;
  return `${selfScheme(req, host, publicOrigin)}://${host}`;
}

/** True when the request carries an `Origin` header matching the daemon's own origin. */
export function isSameDaemonOrigin(req: CsrfRequestView, publicOrigin: string): boolean {
  const origin = req.get('origin');
  if (typeof origin !== 'string' || origin.length === 0) return false;
  const value = origin.trim();
  if (publicOrigin && value === publicOrigin) return true;
  return value.toLowerCase() === selfOrigin(req, publicOrigin);
}

export function cookieCsrfViolation(req: CsrfRequestView, p: Principal, publicOrigin: string): boolean {
  if (p.kind !== 'user' || p.source.via !== 'cookie') return false;
  if (SAFE_METHODS.has(req.method.toUpperCase())) return false;
  const origin = req.get('origin');
  if (typeof origin === 'string' && origin.length > 0) {
    return !isSameDaemonOrigin(req, publicOrigin);
  }
  const site = req.get('sec-fetch-site');
  return (site ?? '').trim().toLowerCase() !== 'same-origin';
}
