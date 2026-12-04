/**
 * F14a — client store for the signed-in user's GitLab grant status
 * (`GET /api/auth/gitlab`) and the consent starter (`POST
 * /api/auth/gitlab/reconsent`). One module store per tab, same shape as
 * `use-isolation-subjects.ts`; Settings → Account & keys is its only consumer.
 *
 * `unavailable` covers both a single-user daemon (404 NOT_AVAILABLE_IN_LOCAL_MODE)
 * and a hub with no GitLab (404 GITLAB_NOT_CONFIGURED): the block renders
 * nothing and never re-polls. After a consent tab was opened, the next
 * `visibilitychange → visible` refetches so the block flips without a reload.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { AuthGitLabResponse } from '@open-design/contracts';

import { getGitLabAccess, postGitLabReconsent, UserAccountError } from '../../providers/user-account';

export type GitLabAccessStatus = 'idle' | 'loading' | 'ready' | 'unavailable' | 'forbidden' | 'unreachable';

export interface GitLabAccessSnapshot {
  status: GitLabAccessStatus;
  data: AuthGitLabResponse | null;
  fetchedAt: number;
  /** A consent tab is open (or was); the next visible tab refetches. */
  consentPending: boolean;
  starting: boolean;
  lastError: string | null;
}

export const GITLAB_ACCESS_STALE_MS = 15_000;

const IDLE: GitLabAccessSnapshot = { status: 'idle', data: null, fetchedAt: 0, consentPending: false, starting: false, lastError: null };

let snapshot: GitLabAccessSnapshot = IDLE;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
let opener: (url: string) => boolean = (url) => {
  const w = window.open(url, '_blank', 'noopener');
  return w !== null;
};

function emit(): void {
  for (const l of listeners) l();
}

function patch(next: Partial<GitLabAccessSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  emit();
}

function statusForError(error: unknown): GitLabAccessStatus {
  if (!(error instanceof UserAccountError) || error.status === 0) return 'unreachable';
  if (error.status === 404) return 'unavailable';
  if (error.status === 403 || error.status === 401) return 'forbidden';
  return 'unreachable';
}

/** A8 mirror: only a body with the contract shape is rendered; anything else reads as `unavailable`. */
function isGitLabAccess(value: unknown): value is AuthGitLabResponse {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.url === 'string' && Array.isArray(v.scope) && typeof v.scopeSufficient === 'boolean';
}

export function refreshGitLabAccess(): Promise<void> {
  if (inflight) return inflight;
  if (snapshot.status === 'idle') patch({ status: 'loading' });
  const p = getGitLabAccess()
    .then((data) => {
      if (!isGitLabAccess(data)) {
        patch({ status: 'unavailable', data: null, fetchedAt: Date.now() });
        return;
      }
      patch({ status: 'ready', data, fetchedAt: Date.now(), consentPending: snapshot.consentPending && !data.scopeSufficient });
    })
    .catch((error: unknown) => patch({ status: statusForError(error), fetchedAt: Date.now() }))
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/** Ask the daemon for the hub consent URL and open it in a new tab. Never triggers consent on its own (A5). */
export async function startGitLabReconsent(): Promise<boolean> {
  patch({ starting: true, lastError: null });
  try {
    const { authorizationUrl } = await postGitLabReconsent();
    const opened = opener(authorizationUrl);
    patch({ consentPending: true });
    return opened;
  } catch (error) {
    patch({ lastError: error instanceof UserAccountError ? error.code : 'NETWORK' });
    return false;
  } finally {
    patch({ starting: false });
  }
}

function onVisible(): void {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  if (snapshot.consentPending && snapshot.status === 'ready') void refreshGitLabAccess();
}

function getSnapshot(): GitLabAccessSnapshot {
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam. */
export const gitlabAccessStore = {
  reset(): void {
    snapshot = IDLE;
    inflight = null;
    listeners.clear();
    opener = (url) => window.open(url, '_blank', 'noopener') !== null;
  },
  setOpener(fn: (url: string) => boolean): void {
    opener = fn;
  },
  getSnapshot,
};

export function useGitLabAccess(enabled: boolean): GitLabAccessSnapshot {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (!enabled) return;
    const s = snapshot;
    if (s.status === 'unavailable') return;
    if (s.status === 'idle' || Date.now() - s.fetchedAt > GITLAB_ACCESS_STALE_MS) void refreshGitLabAccess();
  }, [enabled]);
  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [enabled]);
  return snap;
}
