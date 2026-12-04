import { useEffect, useState, useSyncExternalStore } from 'react';
import type { RequirementsStatusResponse, WorkspaceCollabContext } from '@open-design/contracts';
import { fetchRequirementsStatus, onRequirementsChanged } from '../../providers/requirements-doc';

/**
 * One requirements-status read per project, shared by every view that shows
 * it (toolbar entry, empty-project lead, document bar, spec link, stale
 * banners). Each read can walk git and ask GitLab for the member level, so
 * views subscribe to this store instead of fetching on their own: views
 * mounting together, or refresh keys moving together, cost ONE request (a
 * read in flight or finished in the last {@link FRESH_MS} is reused), and a
 * requirements change announced by any view re-reads once for all.
 */
const FRESH_MS = 2000;

interface Entry {
  status: RequirementsStatusResponse | null;
  lastAt: number;
  inFlight: Promise<void> | null;
  /** When the current forced read started: every subscriber hears the same change event, one read serves them all. */
  forcedAt: number;
  listeners: Set<() => void>;
}

const entries = new Map<string, Entry>();

/** One entry per project and requirement (`main` = docs/requirements.md). */
const keyOf = (projectId: string, reqId: string) => `${projectId}\u0000${reqId}`;

function entryFor(projectId: string): Entry {
  let entry = entries.get(projectId);
  if (!entry) {
    entry = { status: null, lastAt: 0, inFlight: null, forcedAt: 0, listeners: new Set() };
    entries.set(projectId, entry);
  }
  return entry;
}

function notify(entry: Entry): void {
  for (const listener of entry.listeners) listener();
}

/** Reads the status unless a read is in flight or just finished; `force` (a requirements change) always reads. */
function load(projectId: string, workspaceContext: WorkspaceCollabContext | null, force = false, reqId = 'main'): void {
  const entry = entryFor(keyOf(projectId, reqId));
  if (!force && (entry.inFlight || Date.now() - entry.lastAt < FRESH_MS)) return;
  if (force && entry.inFlight && Date.now() - entry.forcedAt < 250) return;
  if (force) entry.forcedAt = Date.now();
  const request: Promise<void> = fetchRequirementsStatus(projectId, workspaceContext, undefined, reqId).then((next) => {
    if (entry.inFlight !== request) return;
    entry.inFlight = null;
    entry.lastAt = Date.now();
    if (next) entry.status = next;
    notify(entry);
  });
  entry.inFlight = request;
}

/** Test seam: forget every cached status. */
export function resetRequirementsStatusStore(): void {
  entries.clear();
}

/**
 * The requirements status for one project. `refreshKey` changes (file list
 * refresh) and requirements changes announced by any view re-read it once
 * for all subscribers.
 */
export function useRequirementsStatus(projectId: string | null | undefined, workspaceContext: WorkspaceCollabContext | null, refreshKey: unknown, enabled = true, reqId = 'main'): { status: RequirementsStatusResponse | null; reload: () => void } {
  const id = projectId ?? '';
  const key = keyOf(id, reqId);
  const [changeTick, setChangeTick] = useState(0);
  const status = useSyncExternalStore(
    (listener) => {
      if (!id) return () => {};
      const entry = entryFor(key);
      entry.listeners.add(listener);
      return () => { entry.listeners.delete(listener); };
    },
    () => (id ? entryFor(key).status : null),
    () => null,
  );
  useEffect(() => (id ? onRequirementsChanged(id, () => setChangeTick((n) => n + 1)) : undefined), [id]);
  const workspaceKey = workspaceContext ? `${workspaceContext.workspaceId}:${workspaceContext.workspaceMemberId}` : '';
  useEffect(() => {
    if (!id || !enabled) return;
    load(id, workspaceContext, false, reqId);
    // workspaceContext is represented by workspaceKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, reqId, workspaceKey, refreshKey, enabled]);
  useEffect(() => {
    if (!id || !enabled || changeTick === 0) return;
    load(id, workspaceContext, true, reqId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changeTick]);
  return { status, reload: () => { if (id) load(id, workspaceContext, true, reqId); } };
}
