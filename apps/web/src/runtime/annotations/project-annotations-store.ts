/**
 * The run side of the annotation back-link reads the comment list the open
 * project view already holds (each row carries its `lifecycle`, including
 * every run it was sent in). ProjectView publishes that list here; the chips
 * under assistant messages subscribe — no extra request per message.
 */
import { useEffect, useState } from 'react';
import type { PreviewComment } from '@open-design/contracts';

const values = new Map<string, readonly PreviewComment[]>();
const listeners = new Map<string, Set<(value: readonly PreviewComment[]) => void>>();

/** Called by ProjectView whenever its comment list changes. */
export function publishProjectAnnotations(projectId: string, comments: readonly PreviewComment[]): void {
  values.set(projectId, comments);
  for (const listener of listeners.get(projectId) ?? []) listener(comments);
}

/** The annotations a run carried. */
export function annotationsForRun(all: readonly PreviewComment[] | null | undefined, runId: string | null | undefined): PreviewComment[] {
  if (!all || !runId) return [];
  return all.filter((comment) => comment.lifecycle?.runIds?.includes(runId));
}

export function useRunAnnotations(projectId: string | null | undefined, runId: string | null | undefined): PreviewComment[] {
  const [all, setAll] = useState<readonly PreviewComment[] | null>(() => (projectId ? values.get(projectId) ?? null : null));
  useEffect(() => {
    if (!projectId || !runId) return;
    const set = listeners.get(projectId) ?? new Set();
    listeners.set(projectId, set);
    const listener = (value: readonly PreviewComment[]) => setAll(value);
    set.add(listener);
    setAll(values.get(projectId) ?? null);
    return () => { set.delete(listener); };
  }, [projectId, runId]);
  return annotationsForRun(all, runId);
}
