/**
 * #27 G3 — whether agent GitLab reads are available to this user right now
 * (`GET /api/gitlab/read-status`, the daemon's own gate). One module store per
 * tab: every composer asks once per minute at most. Any failure reads as "not
 * available" — the entry points hide rather than offer something that cannot work.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { GitLabReadStatusResponse } from '@open-design/contracts';

import { getGitLabReadStatus } from '../../providers/gitlab-read';

const STALE_MS = 60_000;
let snapshot: GitLabReadStatusResponse | null = null;
let fetchedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function refreshGitLabReadStatus(force = false): Promise<void> {
  if (inflight) return inflight;
  if (!force && snapshot && Date.now() - fetchedAt < STALE_MS) return Promise.resolve();
  inflight = getGitLabReadStatus()
    .then((status) => { snapshot = status; })
    .catch(() => { snapshot = { available: false, code: null, multiUser: false, host: null }; })
    .finally(() => {
      fetchedAt = Date.now();
      inflight = null;
      emit();
    });
  return inflight;
}

export function resetGitLabReadStatusForTests(): void {
  snapshot = null;
  fetchedAt = 0;
  inflight = null;
}

export function useGitLabReadStatus(enabled = true): GitLabReadStatusResponse | null {
  useEffect(() => {
    if (enabled) void refreshGitLabReadStatus();
  }, [enabled]);
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => snapshot,
    () => null,
  );
}
