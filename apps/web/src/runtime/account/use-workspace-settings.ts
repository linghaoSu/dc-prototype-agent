/**
 * F14b §7 — client store for one workspace's publishing policy
 * (`GET/PUT /api/workspaces/:id/settings`). Same module-store shape as
 * `use-gitlab-access.ts`, keyed per workspaceId; Settings → Workspace is its
 * only consumer.
 *
 * States: `idle | loading | ready | saving | conflict | forbidden |
 * needsConsent | unavailable | unreachable`. `conflict` keeps the freshly
 * re-fetched server value so the user reviews before saving again (never a
 * silent overwrite); `needsConsent` is the daemon's 428 and hands the section
 * to the F14a consent block; `unavailable` is TERMINAL (a 404: single-user
 * daemon or unknown workspace — nothing will change until reload);
 * `unreachable` is a hub/network blip (status 0 or 5xx) and re-fetches once
 * stale like `ready` does; `forbidden` re-fetches when the identity behind the
 * request changes (a new auth session or workspace), never on its own.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { WorkspaceMergePolicy, WorkspaceSettingsResponse } from '@open-design/contracts';

import { fetchWorkspaceSettings, GitLabScopeRequiredError, putWorkspaceSettings, UserAccountError } from '../../providers/user-account';

export type WorkspaceSettingsStatus = 'idle' | 'loading' | 'ready' | 'saving' | 'conflict' | 'forbidden' | 'needsConsent' | 'unavailable' | 'unreachable';

export interface WorkspaceSettingsSnapshot {
  workspaceId: string;
  status: WorkspaceSettingsStatus;
  data: WorkspaceSettingsResponse | null;
  fetchedAt: number;
  /** Set after a 2xx save; cleared on the next edit/save. */
  savedAt: number | null;
  lastError: string | null;
}

export const WORKSPACE_SETTINGS_STALE_MS = 15_000;

const EMPTY = (workspaceId: string): WorkspaceSettingsSnapshot => ({ workspaceId, status: 'idle', data: null, fetchedAt: 0, savedAt: null, lastError: null });

const snapshots = new Map<string, WorkspaceSettingsSnapshot>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

/** `useSyncExternalStore` needs a referentially stable snapshot; an absent id reads the same idle object every time. */
function read(workspaceId: string): WorkspaceSettingsSnapshot {
  let current = snapshots.get(workspaceId);
  if (!current) {
    current = EMPTY(workspaceId);
    snapshots.set(workspaceId, current);
  }
  return current;
}

function patch(workspaceId: string, next: Partial<WorkspaceSettingsSnapshot>): void {
  snapshots.set(workspaceId, { ...read(workspaceId), ...next });
  emit();
}

/**
 * status 0 / 5xx → `unreachable` (retryable); 404 → `unavailable` (terminal);
 * 401/403 → `forbidden`; 428 → `needsConsent`; any other 4xx is a bug on our
 * side of the wire and treated as `unreachable` so the next open retries.
 */
export function statusForError(error: unknown): WorkspaceSettingsStatus {
  if (error instanceof GitLabScopeRequiredError) return 'needsConsent';
  if (!(error instanceof UserAccountError) || error.status === 0) return 'unreachable';
  if (error.status === 404) return 'unavailable';
  if (error.status === 403 || error.status === 401) return 'forbidden';
  return 'unreachable';
}

function isSettings(value: unknown): value is WorkspaceSettingsResponse {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (v.mergePolicy === 'direct_merge' || v.mergePolicy === 'requires_approval') && typeof v.revision === 'number' && typeof v.canEdit === 'boolean';
}

export function refreshWorkspaceSettings(workspaceId: string, options: { keepStatus?: boolean } = {}): Promise<void> {
  const running = inflight.get(workspaceId);
  if (running) return running;
  const current = read(workspaceId);
  if (!options.keepStatus && (current.status === 'idle' || current.status === 'unavailable' || current.status === 'unreachable')) patch(workspaceId, { status: 'loading' });
  const p = fetchWorkspaceSettings(workspaceId)
    .then((data) => {
      if (!isSettings(data)) {
        patch(workspaceId, { status: 'unavailable', data: null, fetchedAt: Date.now() });
        return;
      }
      patch(workspaceId, { status: options.keepStatus ? read(workspaceId).status : 'ready', data, fetchedAt: Date.now(), lastError: null });
    })
    .catch((error: unknown) => patch(workspaceId, { status: statusForError(error), fetchedAt: Date.now(), lastError: error instanceof UserAccountError ? error.code : 'NETWORK' }))
    .finally(() => {
      if (inflight.get(workspaceId) === p) inflight.delete(workspaceId);
    });
  inflight.set(workspaceId, p);
  return p;
}

/**
 * PUT with the loaded revision. 409 → refetch and `conflict` (the banner asks
 * the user to review); 428 → `needsConsent`; 403 → `forbidden`; 2xx → refetch
 * and `savedAt`.
 */
export async function saveWorkspaceSettings(workspaceId: string, input: { mergePolicy: WorkspaceMergePolicy; requiredApprovals: number }): Promise<boolean> {
  const current = read(workspaceId);
  const revision = current.data?.revision ?? 0;
  patch(workspaceId, { status: 'saving', savedAt: null, lastError: null });
  try {
    await putWorkspaceSettings(workspaceId, {
      mergePolicy: input.mergePolicy,
      ...(input.mergePolicy === 'requires_approval' ? { requiredApprovals: input.requiredApprovals } : {}),
      revision,
    });
    await refreshWorkspaceSettings(workspaceId, { keepStatus: true });
    patch(workspaceId, { status: 'ready', savedAt: Date.now() });
    return true;
  } catch (error) {
    if (error instanceof UserAccountError && error.status === 409) {
      await refreshWorkspaceSettings(workspaceId, { keepStatus: true });
      patch(workspaceId, { status: 'conflict', lastError: error.code });
      return false;
    }
    patch(workspaceId, { status: statusForError(error), lastError: error instanceof UserAccountError ? error.code : 'NETWORK' });
    return false;
  }
}

/** The user edited the form after a conflict/save: back to plain `ready`. */
export function acknowledgeWorkspaceSettingsNotice(workspaceId: string): void {
  const current = read(workspaceId);
  if (current.status === 'conflict') patch(workspaceId, { status: 'ready', savedAt: null });
  else if (current.savedAt !== null) patch(workspaceId, { savedAt: null });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam. */
export const workspaceSettingsStore = {
  reset(): void {
    snapshots.clear();
    inflight.clear();
    listeners.clear();
    forbiddenUnder.clear();
  },
  getSnapshot: read,
};

/** Per-workspace identity the last `forbidden` was computed under (see `useWorkspaceSettings`). */
const forbiddenUnder = new Map<string, string>();

/**
 * @param sessionKey Opaque identity of the caller (e.g. hub user id); a change
 *   re-fetches a `forbidden` snapshot because the answer may differ for the new
 *   principal. Same key → `forbidden` stays put (a 403 is not a blip).
 */
export function useWorkspaceSettings(workspaceId: string | null, enabled: boolean, sessionKey: string | null = null): WorkspaceSettingsSnapshot {
  const id = workspaceId ?? '';
  const snap = useSyncExternalStore(subscribe, () => read(id), () => read(id));
  useEffect(() => {
    if (!enabled || !workspaceId) return;
    const s = read(workspaceId);
    const key = sessionKey ?? '';
    if (s.status === 'unavailable') return;
    if (s.status === 'forbidden') {
      if (forbiddenUnder.get(workspaceId) === key) return;
      forbiddenUnder.set(workspaceId, key);
      void refreshWorkspaceSettings(workspaceId, { keepStatus: false });
      return;
    }
    forbiddenUnder.set(workspaceId, key);
    const stale = Date.now() - s.fetchedAt > WORKSPACE_SETTINGS_STALE_MS;
    if (s.status === 'idle' || ((s.status === 'ready' || s.status === 'unreachable') && stale)) void refreshWorkspaceSettings(workspaceId);
  }, [enabled, workspaceId, sessionKey]);
  return snap;
}
