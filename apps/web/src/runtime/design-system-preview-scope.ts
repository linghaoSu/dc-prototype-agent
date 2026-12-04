import { useEffect, useRef, useState } from 'react';
import {
  DESIGN_SYSTEM_PREVIEW_SCOPE_RENEW_LEAD_MS,
  type DesignSystemPreviewScopeRenewResponse,
  parseDesignSystemPreviewUrl,
  withDesignSystemPreviewScope,
} from '@open-design/contracts';
import { mintDesignSystemPreviewScope, renewDesignSystemPreviewScope } from '../providers/design-templates';
import { PREVIEW_SCOPE_RECOVERY_MIN_INTERVAL_MS } from './preview-scope-liveness';

/**
 * #39 — design-system preview URLs (`/api/design-systems/:id/preview/<scope>/…`)
 * carry a scope that expires after an hour. A template picker or component
 * panel left open longer used to show blank thumbnails and dead "open" links.
 *
 * This keeper owns every scope the page currently shows: it learns a scope's
 * expiry from one renewal on first sight, renews it
 * `DESIGN_SYSTEM_PREVIEW_SCOPE_RENEW_LEAD_MS` before it expires, and when the
 * daemon answers with a replacement (the old scope had already lapsed into its
 * grace) rewrites every subscribed URL to the new scope. A thumbnail that
 * meets a 404 reports it, which forces a renewal at once instead of leaving
 * the box empty. One keeper per scope, however many URLs ride it.
 */

interface ScopeState {
  designSystemId: string;
  scope: string;
  /** The workspace pair the URLs were scoped with (`?workspaceId=&workspaceMemberId=`); sent on every renewal. */
  workspace: { workspaceId: string; workspaceMemberId: string } | null;
  /** The scope URLs should use now (the replacement once one was issued). */
  current: string;
  expiresAt: number | null;
  /** When the last renewal answered; a burst of misses from one grid renews once. */
  renewedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  renewing: Promise<void> | null;
  /** #72: when this keeper last minted a fresh scope after a lost one (0: never). */
  remintedAt: number;
  subscribers: Set<() => void>;
}

const MIN_DELAY_MS = 30 * 1000;
/** Misses within this window after a renewal share it instead of renewing again. */
const MISS_DEDUPE_MS = 5 * 1000;
const scopes = new Map<string, ScopeState>();
let renew = renewDesignSystemPreviewScope;
let mint = mintDesignSystemPreviewScope;

/** Test seam: replace the renewal transport. */
export function setDesignSystemPreviewScopeRenewer(fn: typeof renewDesignSystemPreviewScope | null): void {
  renew = fn ?? renewDesignSystemPreviewScope;
}

/** Test seam: replace the mint transport (#72). */
export function setDesignSystemPreviewScopeMinter(fn: typeof mintDesignSystemPreviewScope | null): void {
  mint = fn ?? mintDesignSystemPreviewScope;
}

/** Test seam: forget every scope and cancel every timer. */
export function resetDesignSystemPreviewScopes(): void {
  for (const state of scopes.values()) if (state.timer) clearTimeout(state.timer);
  scopes.clear();
  probedAt.clear();
}

function keyOf(designSystemId: string, scope: string): string {
  return `${designSystemId}\u0000${scope}`;
}

function schedule(state: ScopeState): void {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  if (state.expiresAt === null) return;
  const delay = Math.max(MIN_DELAY_MS, state.expiresAt - DESIGN_SYSTEM_PREVIEW_SCOPE_RENEW_LEAD_MS - Date.now());
  state.timer = setTimeout(() => { void renewNow(state); }, delay);
}

function renewNow(state: ScopeState): Promise<void> {
  if (state.renewing) return state.renewing;
  state.renewing = (async () => {
    const renewed = await renew(state.designSystemId, state.current, state.workspace);
    let result: DesignSystemPreviewScopeRenewResponse | null = renewed && renewed !== 'refused' ? renewed : null;
    // #72: null — the daemon no longer knows the scope (it restarted, or the
    // scope is past its grace). Mint a fresh one for the same holder and
    // workspace and move every subscribed URL to it — at most once per
    // interval per keeper. 'refused' mints nothing (the scope may be alive).
    if (renewed === null && Date.now() - state.remintedAt >= PREVIEW_SCOPE_RECOVERY_MIN_INTERVAL_MS) {
      result = await mint(state.designSystemId, state.workspace);
      if (result) state.remintedAt = Date.now();
    }
    state.renewing = null;
    state.renewedAt = Date.now();
    if (!result) {
      // Gone for good (or the holder lost access): stop scheduling; a later miss report retries once more.
      state.expiresAt = null;
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      return;
    }
    const changed = result.scope !== state.current;
    state.current = result.scope;
    state.expiresAt = result.expiresAt;
    schedule(state);
    if (changed) for (const notify of state.subscribers) notify();
  })();
  return state.renewing;
}

/** The workspace pair a scoped URL carries in its query, when the web scoped it. */
function workspaceOf(url: string): ScopeState['workspace'] {
  try {
    const query = new URL(url, 'http://open-design.local').searchParams;
    const workspaceId = query.get('workspaceId');
    const workspaceMemberId = query.get('workspaceMemberId');
    return workspaceId && workspaceMemberId ? { workspaceId, workspaceMemberId } : null;
  } catch {
    return null;
  }
}

function stateFor(designSystemId: string, scope: string, url: string): ScopeState {
  // A URL may arrive already on a replacement scope: follow the chain so one keeper serves both names.
  for (const state of scopes.values()) if (state.designSystemId === designSystemId && state.current === scope) return state;
  const key = keyOf(designSystemId, scope);
  let state = scopes.get(key);
  if (!state) {
    state = { designSystemId, scope, workspace: workspaceOf(url), current: scope, expiresAt: null, renewedAt: 0, timer: null, renewing: null, remintedAt: 0, subscribers: new Set() };
    scopes.set(key, state);
  }
  return state;
}

const PROBE_DEDUPE_MS = 5 * 1000;
const probedAt = new Map<string, number>();

/**
 * Should this thumbnail probe its URL? One probe per scope per few seconds:
 * a picker of thirty cards on one scope asks the daemon once, not thirty times.
 */
export function shouldProbeDesignSystemPreview(url: string): boolean {
  const parsed = parseDesignSystemPreviewUrl(url);
  if (!parsed) return false;
  const key = keyOf(parsed.designSystemId, parsed.scope);
  const last = probedAt.get(key) ?? 0;
  if (Date.now() - last < PROBE_DEDUPE_MS) return false;
  probedAt.set(key, Date.now());
  return true;
}

/** The URL to use right now: the same URL on the scope's current replacement, when one was issued. */
export function currentDesignSystemPreviewUrl(url: string): string {
  const parsed = parseDesignSystemPreviewUrl(url);
  if (!parsed) return url;
  const state = scopes.get(keyOf(parsed.designSystemId, parsed.scope));
  return state && state.current !== parsed.scope ? withDesignSystemPreviewScope(url, state.current) : url;
}

/**
 * A thumbnail or link found its scoped URL refused (404/401): renew at once and
 * resolve to the URL to retry with — the same URL when nothing can be done.
 */
export async function recoverDesignSystemPreviewUrl(url: string): Promise<string> {
  const parsed = parseDesignSystemPreviewUrl(url);
  if (!parsed) return url;
  const state = stateFor(parsed.designSystemId, parsed.scope, url);
  if (Date.now() - state.renewedAt > MISS_DEDUPE_MS) await renewNow(state);
  else if (state.renewing) await state.renewing;
  return currentDesignSystemPreviewUrl(url);
}

/**
 * Keep the scope of `url` alive while the component is mounted and return the
 * URL on its current scope. Null in, null out.
 */
export function useDesignSystemPreviewUrl(url: string | null | undefined): string | null {
  const parsed = url ? parseDesignSystemPreviewUrl(url) : null;
  const [, bump] = useState(0);
  useEffect(() => {
    if (!parsed) return;
    const state = stateFor(parsed.designSystemId, parsed.scope, url!);
    const notify = () => bump((n) => n + 1);
    state.subscribers.add(notify);
    // First sight of this scope: learn its expiry (and whether it already needs replacing).
    if (state.expiresAt === null && !state.renewing) void renewNow(state);
    return () => { state.subscribers.delete(notify); };
  }, [parsed?.designSystemId, parsed?.scope]);
  if (!url) return null;
  return currentDesignSystemPreviewUrl(url);
}

/**
 * A sandboxed frame showing a design-system preview page: the URL on its scope's
 * current replacement, and an `onLoad` that probes the URL once per scope burst
 * (the frame's document is opaque, so a refused page is invisible otherwise)
 * and remounts the frame on the recovered URL. #72: also how a frame notices
 * that a daemon restart forgot its scope.
 */
export function useDesignSystemPreviewFrame(requestedSrc: string | null | undefined): { src: string; onLoad: () => void } {
  const kept = useDesignSystemPreviewUrl(requestedSrc) ?? requestedSrc ?? '';
  const [recovered, setRecovered] = useState<{ from: string; to: string } | null>(null);
  const src = recovered && recovered.from === kept ? recovered.to : kept;
  const probed = useRef<string | null>(null);
  const onLoad = () => {
    if (probed.current === src) return;
    probed.current = src;
    // One probe per scope per burst; the other frames on the same scope learn from this one's recovery.
    if (!shouldProbeDesignSystemPreview(src)) return;
    void fetch(src, { method: 'HEAD', cache: 'no-store' }).then(async (resp) => {
      if (resp.status !== 404 && resp.status !== 401) return;
      const next = await recoverDesignSystemPreviewUrl(src);
      if (next !== src) setRecovered({ from: kept, to: next });
    }).catch(() => undefined);
  };
  return { src, onLoad };
}
