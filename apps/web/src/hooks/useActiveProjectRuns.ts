/**
 * The home overview's 正在生成 feed: ONE `GET /api/runs/active` read for the
 * whole workspace, never a request per project.
 *
 * Refreshes when this client starts or ends a run (`RUNS_CHANGED_EVENT`), when
 * the window regains focus, and on a slow backstop timer for runs started
 * elsewhere (a teammate, the CLI). The timer only runs while the overview is
 * on screen and the tab is visible.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActiveProjectRun, WorkspaceCollabContext } from '@open-design/contracts';
import { listActiveProjectRuns, RUNS_CHANGED_EVENT } from '../providers/daemon';

export const ACTIVE_PROJECT_RUNS_POLL_MS = 10_000;

export interface ActiveProjectRunsState {
  runs: ActiveProjectRun[];
  /** True until the first answer for the current workspace arrives. */
  loading: boolean;
  /** The latest read failed; `runs` is the last good answer (or empty). */
  failed: boolean;
  /** Read again now (the error state's retry). */
  retry: () => void;
}

export function useActiveProjectRuns(options: {
  enabled: boolean;
  workspaceContext: WorkspaceCollabContext | null;
}): ActiveProjectRunsState {
  const { enabled, workspaceContext } = options;
  const [state, setState] = useState<Omit<ActiveProjectRunsState, 'retry'>>({
    runs: [],
    loading: true,
    failed: false,
  });
  const contextRef = useRef(workspaceContext);
  contextRef.current = workspaceContext;
  const scopeKey = workspaceContext
    ? `${workspaceContext.workspaceId}:${workspaceContext.workspaceMemberId}`
    : 'local';
  const generationRef = useRef(0);
  const inFlightRef = useRef(false);

  // A different workspace is a different list: drop the old one at once.
  useEffect(() => {
    generationRef.current += 1;
    inFlightRef.current = false;
    setState({ runs: [], loading: true, failed: false });
  }, [scopeKey]);

  const refresh = useCallback(() => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const generation = generationRef.current;
    void listActiveProjectRuns(contextRef.current).then((runs) => {
      if (generation !== generationRef.current) return;
      inFlightRef.current = false;
      // A failed read says nothing new about the runs; keep whatever is on
      // screen and say the list may be stale.
      setState((prev) => (runs === null
        ? { ...prev, loading: false, failed: true }
        : { runs, loading: false, failed: false }));
    });
  }, []);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    refresh();
    const tick = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    const timer = window.setInterval(tick, ACTIVE_PROJECT_RUNS_POLL_MS);
    window.addEventListener(RUNS_CHANGED_EVENT, refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(RUNS_CHANGED_EVENT, refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [enabled, refresh, scopeKey]);

  return { ...state, retry: refresh };
}
