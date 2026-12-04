/**
 * F13c §6 — client store for the caller's execution-isolation subjects
 * (`GET /api/daemon/isolation/subjects`) and the two operator actions
 * (`stop` / `purge`). One module store per tab (`useSyncExternalStore`), the
 * same shape as `use-user-account.ts`; the Settings → Account & keys block is
 * its only consumer.
 *
 * A single-user daemon answers `404 NOT_AVAILABLE_IN_LOCAL_MODE`, which the
 * store records as `unavailable` so the block renders nothing (never a
 * skeleton, never a retry loop).
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { DaemonIsolationSubjectAction, DaemonIsolationSubjectsResponse } from '@open-design/contracts';

import { getIsolationSubjects, postIsolationSubjectAction, UserAccountError } from '../../providers/user-account';

export type IsolationSubjectsStatus = 'idle' | 'loading' | 'ready' | 'unavailable' | 'forbidden' | 'unreachable';

export interface IsolationSubjectsSnapshot {
  status: IsolationSubjectsStatus;
  data: DaemonIsolationSubjectsResponse | null;
  fetchedAt: number;
  /** Per-user busy set. */
  pending: ReadonlySet<string>;
  /** Last action failure, keyed for i18n by the daemon's error code. */
  lastError: { hubUserId: string; action: DaemonIsolationSubjectAction; code: string } | null;
}

export const ISOLATION_SUBJECTS_STALE_MS = 15_000;

const IDLE: IsolationSubjectsSnapshot = { status: 'idle', data: null, fetchedAt: 0, pending: new Set(), lastError: null };

let snapshot: IsolationSubjectsSnapshot = IDLE;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function patch(next: Partial<IsolationSubjectsSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  emit();
}

function statusForError(error: unknown): IsolationSubjectsStatus {
  if (!(error instanceof UserAccountError) || error.status === 0) return 'unreachable';
  if (error.status === 404) return 'unavailable';
  if (error.status === 403 || error.status === 401) return 'forbidden';
  return 'unreachable';
}

/** The block reads `kind` and walks `subjects`; anything else is not an answer it can draw. */
function isSubjectsResponse(value: unknown): value is DaemonIsolationSubjectsResponse {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<DaemonIsolationSubjectsResponse>;
  return typeof v.kind === 'string' && Array.isArray(v.subjects);
}

export function refreshIsolationSubjects(): Promise<void> {
  if (inflight) return inflight;
  if (snapshot.status === 'idle') patch({ status: 'loading' });
  const p = getIsolationSubjects()
    // A malformed body renders nothing (like a 404), never a crash of the Account section.
    .then((data) => patch(isSubjectsResponse(data)
      ? { status: 'ready', data, fetchedAt: Date.now() }
      : { status: 'unavailable', data: null, fetchedAt: Date.now() }))
    .catch((error: unknown) => patch({ status: statusForError(error), fetchedAt: Date.now() }))
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

function withPending(hubUserId: string, on: boolean): void {
  const next = new Set(snapshot.pending);
  if (on) next.add(hubUserId);
  else next.delete(hubUserId);
  patch({ pending: next });
}

/** Stop or purge one user's subject; refetches on success; records the error code on failure. */
export async function actOnIsolationSubject(hubUserId: string, action: DaemonIsolationSubjectAction): Promise<boolean> {
  withPending(hubUserId, true);
  patch({ lastError: null });
  try {
    await postIsolationSubjectAction(hubUserId, action);
    await refreshIsolationSubjects();
    return true;
  } catch (error) {
    const code = error instanceof UserAccountError ? error.code : 'NETWORK';
    patch({ lastError: { hubUserId, action, code } });
    return false;
  } finally {
    withPending(hubUserId, false);
  }
}

export function clearIsolationSubjectError(): void {
  if (snapshot.lastError) patch({ lastError: null });
}

function getSnapshot(): IsolationSubjectsSnapshot {
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam. */
export const isolationSubjectsStore = {
  reset(): void {
    snapshot = IDLE;
    inflight = null;
    listeners.clear();
  },
};

export function useIsolationSubjects(enabled: boolean): IsolationSubjectsSnapshot {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (!enabled) return;
    const s = snapshot;
    // `unavailable` (single-user) is final for the tab: never re-poll it.
    if (s.status === 'unavailable') return;
    if (s.status === 'idle' || Date.now() - s.fetchedAt > ISOLATION_SUBJECTS_STALE_MS) void refreshIsolationSubjects();
  }, [enabled]);
  return snap;
}
