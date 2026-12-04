// F14d §8.2 — one shared read of `GET /api/projects/:id/gitlab/status` per
// GitLab-backed project, re-read on `gitlab-sync-changed` / `scaffold-changed`
// / `review-changed`. The run chips (J2), the History header + Publish button
// and the Publish sheet all subscribe here (G6: SSE → status, never parsing
// run diagnostics). A managed (non-GitLab) project never registers and reads
// `null` — single-user renders stay byte-identical.

import { useEffect, useSyncExternalStore } from 'react';
import type { ProjectGitLabStatus, WorkspaceCollabContext } from '@open-design/contracts';

import { fetchProjectGitLabStatus } from '../../providers/project-gitlab';

interface Entry {
  status: ProjectGitLabStatus | null;
  workspaceContext: WorkspaceCollabContext | null;
  inflight: Promise<void> | null;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let fetchImpl: typeof fetchProjectGitLabStatus = fetchProjectGitLabStatus;

function notify(): void {
  for (const l of listeners) l();
}

/** Registers a GitLab-backed project and reads its status once. */
export function trackProjectGitLabStatus(projectId: string, workspaceContext: WorkspaceCollabContext | null): void {
  const existing = entries.get(projectId);
  if (existing) {
    existing.workspaceContext = workspaceContext;
    if (!existing.status && !existing.inflight) void refreshProjectGitLabStatus(projectId);
    return;
  }
  entries.set(projectId, { status: null, workspaceContext, inflight: null });
  void refreshProjectGitLabStatus(projectId);
}

export function untrackProjectGitLabStatus(projectId: string): void {
  entries.delete(projectId);
  notify();
}

export function refreshProjectGitLabStatus(projectId: string): Promise<void> {
  const entry = entries.get(projectId);
  if (!entry) return Promise.resolve();
  if (entry.inflight) return entry.inflight;
  entry.inflight = fetchImpl(projectId, entry.workspaceContext)
    .then((status) => { const e = entries.get(projectId); if (e) { e.status = status; notify(); } })
    .catch(() => undefined)
    .finally(() => { const e = entries.get(projectId); if (e) e.inflight = null; });
  return entry.inflight;
}

export function readProjectGitLabStatus(projectId: string | null | undefined): ProjectGitLabStatus | null {
  return projectId ? entries.get(projectId)?.status ?? null : null;
}

export function useProjectGitLabStatusFor(projectId: string | null | undefined): ProjectGitLabStatus | null {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => readProjectGitLabStatus(projectId),
    () => readProjectGitLabStatus(projectId),
  );
}

/** Owner hook (ProjectView): tracks while mounted and GitLab-backed. */
export function useTrackProjectGitLabStatus(projectId: string, enabled: boolean, workspaceContext: WorkspaceCollabContext | null): void {
  useEffect(() => {
    if (!enabled) return;
    trackProjectGitLabStatus(projectId, workspaceContext);
    return () => untrackProjectGitLabStatus(projectId);
  }, [projectId, enabled, workspaceContext]);
}

/** Test seam. */
export const projectGitLabStatusStore = {
  reset(): void { entries.clear(); listeners.clear(); fetchImpl = fetchProjectGitLabStatus; },
  setFetch(fn: typeof fetchProjectGitLabStatus): void { fetchImpl = fn; },
  seed(projectId: string, status: ProjectGitLabStatus | null): void { entries.set(projectId, { status, workspaceContext: null, inflight: null }); notify(); },
};
