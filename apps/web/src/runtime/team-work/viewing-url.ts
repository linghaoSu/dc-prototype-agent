// F13e `?version=<id>` / F14e `&line=<token>` — the workspace's pinned viewing
// state in the URL. A direct load must restore it before anything mirrors the
// (still empty) live state back over it, and a pinned non-own line must open
// as that line rather than as the viewer's own past version.

const VERSION_ID = /^[0-9a-f]{40}$/u;

export interface PinnedViewing {
  /** The pinned version id, when well formed. */
  version: string | null;
  /** The pinned line token (`team`, an own slug, `@user/slug`). */
  line: string | null;
  /** A version pinned in the viewer's OWN history (no line pinned): opens the History panel. */
  ownHistoryVersion: string | null;
}

export function pinnedViewingFromSearch(search: string): PinnedViewing {
  const params = new URLSearchParams(search);
  const raw = params.get('version');
  const version = raw && VERSION_ID.test(raw) ? raw : null;
  const line = params.get('line') || null;
  return { version, line, ownHistoryVersion: line ? null : version };
}

/**
 * The `?search` that mirrors the live viewing state. While the pinned params
 * are still being restored (`restorePending`), they are kept as they are —
 * otherwise the first mirror pass erases them before `/work` arrives.
 */
export function viewingSearch(
  search: string,
  state: { version: string | null; line: string | null },
  restorePending: boolean,
): string {
  if (restorePending) return search;
  const params = new URLSearchParams(search);
  params.delete('version');
  params.delete('line');
  if (state.version) params.set('version', state.version);
  if (state.line) params.set('line', state.line);
  const next = params.toString();
  return next ? `?${next}` : '';
}

/** The pinned viewing params alone, for carrying through a reflected route. */
export function viewingParamsFromSearch(search: string): { version?: string; line?: string } {
  const { version, line } = pinnedViewingFromSearch(search);
  return { ...(version ? { version } : {}), ...(line ? { line } : {}) };
}
