/**
 * Exact-origin allowlist for daemon browser login (F10b).
 *
 * A daemon names itself through `redirect_uri` on `/console/oauth/authorize`;
 * the hub will later 302 a one-time code to that URI. Nothing but an origin
 * that an operator wrote into `HUB_ALLOWED_DAEMON_REDIRECTS` may receive one:
 * no wildcards, no prefix/suffix matching, no path or query on the entry, and
 * plain http only for loopback hosts. Comparison is on `URL.origin`, so the
 * parser has already lower-cased the host and dropped a default port.
 */

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_REDIRECT_URI_LENGTH = 1024;

/**
 * RFC 1918 / link-local IPv4 literal. Only literals count: a DNS name that
 * happens to resolve inside the LAN is not private from the hub's point of
 * view, and hostnames are what phishing redirects are made of.
 */
export function isPrivateIpv4Literal(hostname: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((o) => Number(o) > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export interface DaemonRedirectParseOptions {
  /**
   * `HUB_ALLOW_INSECURE_DAEMON_REDIRECTS=1`: also accept plain http for
   * private-range IPv4 literals. Intranet trial deployments without TLS only;
   * the one-time login code then travels in clear on that LAN. Never widens
   * to public hosts or DNS names.
   */
  allowInsecurePrivate?: boolean;
}

function schemeAcceptable(url: URL, opts: DaemonRedirectParseOptions): boolean {
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  if (LOOPBACK_HOSTS.has(url.hostname)) return true;
  return opts.allowInsecurePrivate === true && isPrivateIpv4Literal(url.hostname);
}

/** Path portion as written (everything after the authority), or '' when the URI stops at the host. */
function rawPathOf(uri: string): string {
  const slashes = uri.indexOf('//');
  const authorityEnd = uri.indexOf('/', slashes === -1 ? 0 : slashes + 2);
  return authorityEnd === -1 ? '' : uri.slice(authorityEnd);
}

function hasDotSegment(pathname: string): boolean {
  return pathname.split('/').some((segment) => segment === '.' || segment === '..' || /^(%2e|\.%2e|%2e\.)/i.test(segment));
}

/**
 * Parse the env value into normalized origins. Throws on any entry that is not
 * a bare `scheme://host[:port]` (a trailing slash is tolerated) or that uses
 * http for a non-loopback host, so a typo fails the boot instead of silently
 * disabling a daemon.
 */
export function parseAllowedDaemonRedirects(raw: string | undefined, opts: DaemonRedirectParseOptions = {}): string[] {
  const out = new Set<string>();
  for (const piece of (raw ?? '').split(',')) {
    const entry = piece.trim();
    if (!entry) continue;
    const bad = () => new Error(`HUB_ALLOWED_DAEMON_REDIRECTS: invalid entry "${entry}" (expected scheme://host[:port]; http only for loopback hosts${opts.allowInsecurePrivate ? ' or private IPv4 literals' : ''})`);
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw bad();
    }
    // `origin` is 'null' for non-special schemes (ftp:, custom:). Anything
    // beyond the authority — userinfo, path other than `/`, query, fragment —
    // is refused: the entry must be an origin, not a URL.
    if (url.origin === 'null' || url.username || url.password || url.search || url.hash) throw bad();
    if (url.pathname !== '/' || /[?#]/.test(entry)) throw bad();
    // No wildcards: the allowlist is exact origins (I5). WHATWG URL tolerates
    // `*` in a hostname, which would silently become an entry that never matches.
    if (url.hostname.includes('*')) throw bad();
    if (!schemeAcceptable(url, opts)) throw bad();
    out.add(url.origin);
  }
  return [...out];
}

export type DaemonRedirectDecision =
  | { ok: true; url: URL }
  | { ok: false; reason: 'malformed' | 'not_allowed' };

/**
 * Judge a daemon's `redirect_uri`. `malformed` covers everything that is not a
 * clean absolute http(s) URL with a non-empty path and nothing else (no
 * userinfo, query, fragment, or dot segment); `not_allowed` means the origin is
 * simply not on the list. Callers map the two to 400 and 403 respectively.
 */
export function isAllowedDaemonRedirect(allowed: readonly string[], redirectUri: string): DaemonRedirectDecision {
  if (typeof redirectUri !== 'string' || !redirectUri || redirectUri.length > MAX_REDIRECT_URI_LENGTH) return { ok: false, reason: 'malformed' };
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'malformed' };
  // A bare trailing `?` or `#` yields an empty search/hash yet is still not clean, hence the regex.
  if (url.username || url.password || url.hash || url.search || /[?#]/.test(redirectUri)) return { ok: false, reason: 'malformed' };
  // The WHATWG parser resolves `.`/`..` (and `%2e`) silently. A URI whose path
  // needed normalizing was not written by a daemon announcing its own callback.
  const rawPath = rawPathOf(redirectUri);
  if (rawPath === '' || rawPath !== url.pathname || hasDotSegment(rawPath)) return { ok: false, reason: 'malformed' };
  if (!allowed.includes(url.origin)) return { ok: false, reason: 'not_allowed' };
  return { ok: true, url };
}
