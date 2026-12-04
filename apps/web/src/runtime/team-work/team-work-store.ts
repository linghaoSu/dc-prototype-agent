// F14e §6 — one shared read of `GET /api/projects/:id/work` per GitLab-backed
// project plus the pinned line (`viewingLine`). Re-read on `work-changed`,
// `gitlab-sync-changed`, `review-changed`, `presence-changed`,
// `history-changed` and a 30 s poll while tracked (each poll costs at most one
// fetch per clone per 30 s — the daemon throttles, K3). The switcher, the
// history panel (`Published` tag), the heartbeat body (`ref`/`mode`) and the
// comment reader (`?ref=`) all subscribe here. A non-GitLab project never
// registers and reads `null` — single-user renders stay byte-identical (K8).

import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { ProjectWorkResponse, WorkLine, WorkspaceCollabContext } from '@open-design/contracts';

import { fetchProjectWork } from '../../providers/team-work';
import { WORK_POLL_MS, currentOwnLine } from './work-switcher';

interface Entry {
  work: ProjectWorkResponse | null;
  viewingLine: WorkLine | null;
  workspaceContext: WorkspaceCollabContext | null;
  inflight: Promise<void> | null;
  timer: ReturnType<typeof setInterval> | null;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let fetchImpl: typeof fetchProjectWork = fetchProjectWork;

function notify(): void {
  for (const l of listeners) l();
}

export function trackProjectWork(projectId: string, workspaceContext: WorkspaceCollabContext | null): void {
  const existing = entries.get(projectId);
  if (existing) {
    existing.workspaceContext = workspaceContext;
    if (!existing.work && !existing.inflight) void refreshProjectWork(projectId);
    return;
  }
  const entry: Entry = { work: null, viewingLine: null, workspaceContext, inflight: null, timer: null };
  entries.set(projectId, entry);
  entry.timer = setInterval(() => { void refreshProjectWork(projectId); }, WORK_POLL_MS);
  void refreshProjectWork(projectId);
}

/**
 * A tracked project's workspace context changed (often only its object
 * identity). Keep the entry — and with it the pinned line — and re-read
 * `/work` under the new context.
 */
export function updateProjectWorkContext(projectId: string, workspaceContext: WorkspaceCollabContext | null): void {
  const entry = entries.get(projectId);
  if (!entry || entry.workspaceContext === workspaceContext) return;
  entry.workspaceContext = workspaceContext;
  const pending = entry.inflight;
  if (pending) void pending.then(() => refreshProjectWork(projectId));
  else void refreshProjectWork(projectId);
}

export function untrackProjectWork(projectId: string): void {
  const entry = entries.get(projectId);
  if (entry?.timer) clearInterval(entry.timer);
  entries.delete(projectId);
  notify();
}

export function refreshProjectWork(projectId: string): Promise<void> {
  const entry = entries.get(projectId);
  if (!entry) return Promise.resolve();
  if (entry.inflight) return entry.inflight;
  entry.inflight = fetchImpl(projectId, entry.workspaceContext)
    .then((work) => {
      const e = entries.get(projectId);
      if (!e) return;
      e.work = work;
      // Keep the pinned line's facts fresh (head, presence, mergedInto) by ref.
      if (e.viewingLine) {
        const all = [work.team, ...work.mine, ...work.teammates];
        e.viewingLine = all.find((l) => l.ref === e.viewingLine!.ref) ?? e.viewingLine;
      }
      notify();
    })
    .catch(() => undefined)
    .finally(() => { const e = entries.get(projectId); if (e) e.inflight = null; });
  return entry.inflight;
}

export function readProjectWork(projectId: string | null | undefined): ProjectWorkResponse | null {
  return projectId ? entries.get(projectId)?.work ?? null : null;
}

export function readViewingLine(projectId: string | null | undefined): WorkLine | null {
  return projectId ? entries.get(projectId)?.viewingLine ?? null : null;
}

/** Pin a line (team / teammate / own); `null` = back to the own line. */
export function setViewingLine(projectId: string, line: WorkLine | null): void {
  const entry = entries.get(projectId);
  if (!entry) return;
  entry.viewingLine = line;
  notify();
}

/** Short ref the heartbeat / comment reader should carry: the pinned line, else the own line. */
export function readCurrentLineRef(projectId: string | null | undefined): string | null {
  const entry = projectId ? entries.get(projectId) : undefined;
  if (!entry) return null;
  return entry.viewingLine?.ref ?? currentOwnLine(entry.work)?.ref ?? null;
}

export function useProjectWorkFor(projectId: string | null | undefined): ProjectWorkResponse | null {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => readProjectWork(projectId),
    () => readProjectWork(projectId),
  );
}

export function useViewingLineFor(projectId: string | null | undefined): WorkLine | null {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => readViewingLine(projectId),
    () => readViewingLine(projectId),
  );
}

export function useCurrentLineRefFor(projectId: string | null | undefined): string | null {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => readCurrentLineRef(projectId),
    () => readCurrentLineRef(projectId),
  );
}

/**
 * Owner hook (ProjectView): tracks while mounted and GitLab-backed. Only
 * leaving the project (or it stopping being GitLab-backed) untracks; a new
 * workspace context updates the entry in place so the pinned line survives.
 */
export function useTrackProjectWork(projectId: string, enabled: boolean, workspaceContext: WorkspaceCollabContext | null): void {
  const contextRef = useRef(workspaceContext);
  contextRef.current = workspaceContext;
  useEffect(() => {
    if (!enabled) return;
    trackProjectWork(projectId, contextRef.current);
    return () => untrackProjectWork(projectId);
  }, [projectId, enabled]);
  useEffect(() => {
    if (enabled) updateProjectWorkContext(projectId, workspaceContext);
  }, [projectId, enabled, workspaceContext]);
}

/** Test seam. */
export const projectWorkStore = {
  reset(): void { for (const e of entries.values()) if (e.timer) clearInterval(e.timer); entries.clear(); listeners.clear(); fetchImpl = fetchProjectWork; },
  setFetch(fn: typeof fetchProjectWork): void { fetchImpl = fn; },
  seed(projectId: string, work: ProjectWorkResponse | null, viewingLine: WorkLine | null = null): void { entries.set(projectId, { work, viewingLine, workspaceContext: null, inflight: null, timer: null }); notify(); },
};
