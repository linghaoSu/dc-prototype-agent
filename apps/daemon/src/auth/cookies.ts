/**
 * Manual cookie parsing/serialization for the daemon auth layer (no new
 * runtime dependency — invariant I13).
 *
 * Parsing is deliberately forgiving on the inbound side (browsers and proxies
 * produce odd whitespace, empty pairs, and duplicate names) and strict on the
 * outbound side (we only ever emit values we minted: base64url tokens).
 */

import {
  authCookieName, DAEMON_SESSION_COOKIE_NAME, DAEMON_STATE_COOKIE_NAME, parseAuthCookieSuffix,
} from '@open-design/contracts';

/**
 * `OD_COOKIE_SUFFIX`, read once when the daemon loads. An invalid value throws
 * here, so the daemon refuses to start. Unset/empty keeps `od_session` /
 * `od_login` byte-identical; every set, read and clear uses these names only,
 * so a suffixed daemon never touches another deployment's cookies.
 */
export const COOKIE_SUFFIX = parseAuthCookieSuffix(process.env.OD_COOKIE_SUFFIX);
export const SESSION_COOKIE = authCookieName(DAEMON_SESSION_COOKIE_NAME, COOKIE_SUFFIX);
export const STATE_COOKIE = authCookieName(DAEMON_STATE_COOKIE_NAME, COOKIE_SUFFIX);

/**
 * Splits a `Cookie` header into a name → value map.
 *
 * - Pairs are split on `;`; each pair on its FIRST `=` (values may contain `=`).
 * - Names and values are trimmed; surrounding double quotes on a value are
 *   removed (RFC 6265 allows `"value"`).
 * - `decodeURIComponent` is best-effort: a malformed escape keeps the raw text.
 * - Empty names and `=`-less fragments are skipped.
 * - On duplicate names the FIRST occurrence wins (the browser sends the most
 *   specific / longest-path cookie first, and an attacker who can append a
 *   second `od_session` via a sibling subdomain must not override it).
 */
export function parseCookieHeader(header: string | undefined | null): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof header !== 'string' || header.length === 0) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep raw
    }
    if (!out.has(name)) out.set(name, value);
  }
  return out;
}

export interface SerializeCookieOptions {
  path: string;
  /** Seconds. */
  maxAge: number;
  httpOnly?: boolean;
  sameSite?: 'Lax' | 'Strict' | 'None';
  secure?: boolean | undefined;
}

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_VALUE_RE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

export function serializeCookie(name: string, value: string, options: SerializeCookieOptions): string {
  if (!COOKIE_NAME_RE.test(name)) throw new Error(`invalid cookie name: ${name}`);
  if (!COOKIE_VALUE_RE.test(value)) throw new Error(`invalid cookie value for ${name}`);
  if (!options.path.startsWith('/') || /[;\s]/.test(options.path)) {
    throw new Error(`invalid cookie path: ${options.path}`);
  }
  const parts = [`${name}=${value}`, `Path=${options.path}`];
  parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`);
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

/** `Max-Age=0` clearing cookie; attributes must match the set cookie's Path. */
export function clearCookie(name: string, path: string, options: { secure?: boolean } = {}): string {
  return serializeCookie(name, '', { path, maxAge: 0, httpOnly: true, sameSite: 'Lax', secure: options.secure });
}
