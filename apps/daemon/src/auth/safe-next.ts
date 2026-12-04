/**
 * Open-redirect protection for `next=` (F10c §4).
 *
 * `safeNextPath` returns a same-origin, path-only redirect target or `'/'`.
 * The invariant: `new URL(result, publicOrigin).origin === publicOrigin` and
 * the result never points back into `/api/` (a redirect loop to
 * `/api/auth/login` or a CSRF-ish GET into an API route).
 */

const MAX_NEXT_LENGTH = 2048;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function safeNextPath(raw: unknown, publicOrigin: string): string {
  if (typeof raw !== 'string') return '/';
  if (raw.length === 0 || raw.length > MAX_NEXT_LENGTH) return '/';
  if (!raw.startsWith('/')) return '/';
  // Protocol-relative (`//evil`) and the backslash variants browsers normalise
  // (`/\evil`, `\\evil`) are refused outright; so is any backslash anywhere.
  if (raw.startsWith('//') || raw.includes('\\')) return '/';
  if (CONTROL_CHARS_RE.test(raw)) return '/';
  // Whitespace inside a path is never something we minted.
  if (/\s/.test(raw)) return '/';
  let resolved: URL;
  try {
    resolved = new URL(raw, publicOrigin);
  } catch {
    return '/';
  }
  if (resolved.origin !== publicOrigin) return '/';
  // Normalise `/./x` and `/../x` by re-reading the parsed pathname.
  const pathname = resolved.pathname;
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return '/';
  // Express routing is case-insensitive by default, so `/API/auth/login`
  // reaches the same handler as `/api/auth/login`; compare lowercased.
  const lowerPathname = pathname.toLowerCase();
  if (lowerPathname === '/api' || lowerPathname.startsWith('/api/')) return '/';
  // Re-serialise from the parsed URL so the caller never echoes raw bytes.
  return `${pathname}${resolved.search}${resolved.hash}`;
}
