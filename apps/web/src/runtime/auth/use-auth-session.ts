/**
 * F12b §2.1 — the ONE source of deployment mode for the web client.
 *
 * `GET /api/auth/me` is fetched once per tab (deduped across every subscriber
 * mounting at the same time) and cached in a module store; `useAuthSession()`
 * reads it through `useSyncExternalStore`. Nothing else in the client may
 * infer local vs multi-user (not ports, not `context`, not hostname).
 *
 * Revalidation: `invalidateAuthSession()` (sign-out, "Sign in again", self
 * revoke, principal-gate redirect) and `visibilitychange → visible` when the
 * snapshot is older than 30 s. Hub-unavailable polling is deliberately NOT
 * here — `LoginGate` owns that countdown so an idle Settings panel never
 * hammers a hub that is down.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { AuthHubUser, AuthMeResponse } from '@open-design/contracts';

import { fetchAuthMeResult, type AuthMeResult } from '../../providers/daemon';
import { setConfigDeploymentMode } from '../../state/config';

export type AuthSessionStatus = 'idle' | 'loading' | 'ready' | 'hub_unavailable' | 'unreachable';

export interface AuthSessionSnapshot {
  status: AuthSessionStatus;
  me: AuthMeResponse | null;
  fetchedAt: number;
}

export const AUTH_SESSION_STALE_MS = 30_000;

const IDLE: AuthSessionSnapshot = { status: 'idle', me: null, fetchedAt: 0 };

let snapshot: AuthSessionSnapshot = IDLE;
let inflight: Promise<AuthMeResult> | null = null;
let authorityGeneration = 0;
const listeners = new Set<() => void>();

/** In-memory epoch for account-bound work; invalidation also fences the same user's previous session. */
export function authSessionAuthorityGeneration(): number {
  return authorityGeneration;
}

function authorityIdentity(me: AuthMeResponse | null): string {
  const principal = me?.principal;
  return JSON.stringify([
    me?.mode ?? null,
    me?.hubOrigin ?? null,
    principal?.kind ?? null,
    principal?.kind === 'user' ? principal.hubUserId : null,
    principal?.kind === 'user' ? principal.via : null,
  ]);
}
/**
 * Resolved lazily rather than bound at module init: many component specs
 * partially mock `providers/daemon` without this export, and vitest's strict
 * mock throws on the missing property. A missing fetcher must read as
 * "unreachable" (the same outcome as a daemon that is down), not as a thrown
 * TypeError inside a React effect.
 */
function defaultFetcher(): Promise<AuthMeResult> {
  let fn: typeof fetchAuthMeResult | undefined;
  try {
    fn = fetchAuthMeResult;
  } catch {
    fn = undefined;
  }
  if (typeof fn !== 'function') return Promise.resolve({ kind: 'unreachable' });
  return fn();
}

let fetcher: () => Promise<AuthMeResult> = defaultFetcher;
let now: () => number = Date.now;

function emit(): void {
  for (const listener of listeners) listener();
}

function set(next: AuthSessionSnapshot): void {
  snapshot = next;
  emit();
}

function applyResult(result: AuthMeResult): void {
  const at = now();
  if (result.kind === 'ok') {
    if (authorityIdentity(snapshot.me) !== authorityIdentity(result.me)) authorityGeneration += 1;
    setConfigDeploymentMode(result.me.mode);
    set({ status: 'ready', me: result.me, fetchedAt: at });
    return;
  }
  // Keep the last known `me` so a transient blip does not flip a mounted SPA
  // back into a loading skeleton; the status alone drives the gate.
  set({ status: result.kind, me: snapshot.me, fetchedAt: at });
}

/** Fetch (deduped). Resolves to the raw result so callers can branch on it. */
export function refreshAuthSession(): Promise<AuthMeResult> {
  if (inflight) return inflight;
  const generation = authorityGeneration;
  if (snapshot.status === 'idle') set({ ...snapshot, status: 'loading' });
  const p = fetcher()
    .then((result) => {
      if (inflight === p && generation === authorityGeneration) applyResult(result);
      return result;
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/** Drop the cached answer and refetch. Called by sign-out, self-revoke, the gate. */
export function invalidateAuthSession(): Promise<AuthMeResult> {
  authorityGeneration += 1;
  inflight = null;
  set({ ...snapshot, fetchedAt: 0 });
  return refreshAuthSession();
}

export function getAuthSessionSnapshot(): AuthSessionSnapshot {
  return snapshot;
}

export function subscribeAuthSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function onVisible(): void {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  if (snapshot.status === 'loading' || snapshot.status === 'idle') return;
  if (now() - snapshot.fetchedAt > AUTH_SESSION_STALE_MS) void refreshAuthSession();
}

/** Test seam: back to a cold store with the real fetcher. */
export const authSessionStore = {
  reset(): void {
    authorityGeneration += 1;
    snapshot = IDLE;
    inflight = null;
    fetcher = defaultFetcher;
    now = Date.now;
    listeners.clear();
  },
  setFetcher(next: () => Promise<AuthMeResult>): void {
    fetcher = next;
  },
  setNow(next: () => number): void {
    now = next;
  },
  /** Exposed so tests can drive the visibility path without a real event. */
  handleVisibility: onVisible,
};

export function useAuthSession(): AuthSessionSnapshot {
  const snap = useSyncExternalStore(subscribeAuthSession, getAuthSessionSnapshot, getAuthSessionSnapshot);
  useEffect(() => {
    if (snapshot.status === 'idle') void refreshAuthSession();
  }, []);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
  return snap;
}

// ---------------------------------------------------------------------------
// Selectors (pure)
// ---------------------------------------------------------------------------

export function isMultiUser(me: AuthMeResponse | null | undefined): boolean {
  return me?.mode === 'multi-user';
}

export interface PrincipalUser {
  hubUserId: string;
  name: string | undefined;
  email: string;
  image: string | null | undefined;
  user: AuthHubUser;
}

export function principalUser(me: AuthMeResponse | null | undefined): PrincipalUser | null {
  const p = me?.principal;
  if (!p || p.kind !== 'user') return null;
  return { hubUserId: p.hubUserId, name: p.user.name, email: p.user.email, image: p.user.image, user: p.user };
}

export function hubHost(me: AuthMeResponse | null | undefined): string | null {
  const origin = me?.hubOrigin;
  if (!origin) return null;
  try {
    return new URL(origin).host || null;
  } catch {
    return null;
  }
}
