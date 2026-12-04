import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ProjectFlowEdgeEditRequest, ProjectFlowEdgeRequest, ProjectFlowEntryRequest, ProjectFlowObserveRequest, ProjectFlowPosition, ProjectFlowResponse, WorkspaceCollabContext } from '@open-design/contracts';
import { authSessionAuthorityGeneration, getAuthSessionSnapshot } from './auth/use-auth-session';
import { addProjectFlowEdge, editProjectFlowEdge, fetchProjectFlow, observeProjectFlow, ProjectFlowRequestError, saveProjectFlowLayout, setProjectFlowEntry, syncProjectFlow } from '../providers/project-flow';
import type { FlowCaptureOutcome } from './use-project-flow-live';

interface Options {
  projectId: string;
  workspaceContext: WorkspaceCollabContext | null;
  epoch: number;
  readonly: boolean;
  filesRefreshKey: number;
}

/** Mounted once per verified project/scope/epoch. GET only scans; capture and
 * layout are explicit mutations and never run from the metadata effect. */
export function useProjectFlow({ projectId, workspaceContext, epoch, readonly, filesRefreshKey }: Options) {
  const [data, setData] = useState<ProjectFlowResponse | null>(null);
  const [positions, setPositions] = useState<Record<string, ProjectFlowPosition>>({});
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<'layout' | 'capture' | 'edge' | 'entry' | 'observe' | null>(null);
  const [error, setError] = useState<ProjectFlowRequestError | Error | null>(null);
  const mounted = useRef(false);
  const controllers = useRef(new Set<AbortController>());
  const requestSequence = useRef(0);
  const pendingRef = useRef(false);
  const accessDenied = useRef(false);
  const readonlyRef = useRef(readonly);
  useLayoutEffect(() => {
    readonlyRef.current = readonly;
    if (readonly && data) setPositions(data.layout.positions);
  }, [readonly, data]);
  useLayoutEffect(() => {
    mounted.current = true;
    const owned = controllers.current;
    return () => { mounted.current = false; for (const controller of owned) controller.abort(); owned.clear(); };
  }, []);
  const isCurrent = useCallback(() => {
    const session = getAuthSessionSnapshot();
    return mounted.current && !accessDenied.current && epoch === authSessionAuthorityGeneration()
      && session.status === 'ready' && session.fetchedAt > 0
      && (session.me?.principal?.kind === 'user' || session.me?.principal?.kind === 'local-implicit');
  }, [epoch]);

  const accept = useCallback((flow: ProjectFlowResponse) => {
    setData(flow); setPositions(flow.layout.positions);
  }, []);
  const fail = useCallback((reason: unknown) => {
    if (!isCurrent()) return;
    const failure = reason instanceof Error ? reason : new Error(String(reason));
    setError(failure);
    if (failure instanceof ProjectFlowRequestError && (failure.status === 401 || failure.status === 403)) {
      accessDenied.current = true;
      // This verified denial terminates only this mounted session's work.
      pendingRef.current = false; setPending(null); setLoading(false);
      setData(null); setPositions({});
    }
  }, [isCurrent]);
  const reload = useCallback(async () => {
    if (!isCurrent()) return;
    const sequence = ++requestSequence.current;
    const controller = new AbortController(); controllers.current.add(controller);
    setLoading(true);
    try {
      const flow = await fetchProjectFlow(projectId, { workspaceContext, signal: controller.signal });
      if (!isCurrent() || sequence !== requestSequence.current) return;
      accept(flow); setError(null);
    } catch (reason) {
      if (sequence === requestSequence.current) fail(reason);
    } finally {
      controllers.current.delete(controller);
      if (isCurrent() && sequence === requestSequence.current) setLoading(false);
    }
  }, [projectId, workspaceContext, isCurrent, accept, fail]);

  const observedRefreshKey = useRef(filesRefreshKey);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    if (observedRefreshKey.current === filesRefreshKey) return;
    observedRefreshKey.current = filesRefreshKey;
    const timer = setTimeout(() => { if (!pendingRef.current) void reload(); }, 250);
    return () => clearTimeout(timer);
  }, [filesRefreshKey, reload]);

  const updatePosition = useCallback((id: string, position: ProjectFlowPosition) => {
    if (!isCurrent() || readonlyRef.current || pendingRef.current
      || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return;
    setPositions(current => ({ ...current, [id]: {
      x: Math.max(-1_000_000, Math.min(1_000_000, position.x)),
      y: Math.max(-1_000_000, Math.min(1_000_000, position.y)),
    } }));
  }, [isCurrent]);

  const saveLayout = useCallback(async (nextPositions: Record<string, ProjectFlowPosition>) => {
    if (!isCurrent() || readonlyRef.current || pendingRef.current || !data) return;
    pendingRef.current = true; setPending('layout'); setError(null);
    ++requestSequence.current;
    const controller = new AbortController(); controllers.current.add(controller);
    try {
      const layout = await saveProjectFlowLayout(projectId, {
        expectedRevision: data.layout.revision, positions: nextPositions,
      }, { workspaceContext, signal: controller.signal });
      if (!isCurrent()) return;
      setData(current => current ? { ...current, layout } : current);
      setPositions(layout.positions);
      // The layout response has a numeric CAS revision, not the opaque whole-
      // flow revision. Read the new scan before a later capture mutation.
      await reload();
    } catch (reason) { fail(reason); }
    finally {
      controllers.current.delete(controller);
      if (isCurrent()) { pendingRef.current = false; setPending(null); }
    }
  }, [projectId, workspaceContext, data, isCurrent, reload, fail]);

  const capture = useCallback(async (ids?: string[], force = false): Promise<FlowCaptureOutcome> => {
    if (!isCurrent() || readonlyRef.current || pendingRef.current || !data?.captureAvailable) return 'skipped';
    pendingRef.current = true; setPending('capture'); setError(null);
    ++requestSequence.current;
    const controller = new AbortController(); controllers.current.add(controller);
    try {
      const flow = await syncProjectFlow(projectId, {
        ...(ids ? { ids } : {}), ...(force ? { force: true } : {}), expectedRevision: data.revision,
      }, { workspaceContext, signal: controller.signal });
      if (!isCurrent()) return 'skipped';
      accept(flow);
      if (flow.failed.length > 0) setError(new ProjectFlowRequestError(200, 'FLOW_CAPTURE_FAILED', flow.failed[0]!.message));
      return flow.failed.length ? 'failed' : 'completed';
    } catch (reason) {
      fail(reason);
      return reason instanceof ProjectFlowRequestError && reason.status === 409 ? 'conflict' : 'failed';
    }
    finally {
      controllers.current.delete(controller);
      if (isCurrent()) { pendingRef.current = false; setPending(null); }
    }
  }, [projectId, workspaceContext, data, isCurrent, accept, fail]);

  /** One write at a time; the response is the whole new Flow scan. */
  const mutate = useCallback(async (kind: 'edge' | 'entry' | 'observe', send: (signal: AbortSignal) => Promise<ProjectFlowResponse>) => {
    if (!isCurrent() || readonlyRef.current || pendingRef.current || !data) return false;
    pendingRef.current = true; setPending(kind); setError(null);
    ++requestSequence.current;
    const controller = new AbortController(); controllers.current.add(controller);
    try {
      const flow = await send(controller.signal);
      if (!isCurrent()) return false;
      accept(flow);
      return true;
    } catch (reason) { fail(reason); return false; }
    finally {
      controllers.current.delete(controller);
      if (isCurrent()) { pendingRef.current = false; setPending(null); }
    }
  }, [data, isCurrent, accept, fail]);
  const addEdge = useCallback((body: ProjectFlowEdgeRequest) =>
    mutate('edge', signal => addProjectFlowEdge(projectId, body, { workspaceContext, signal })), [mutate, projectId, workspaceContext]);
  const editEdge = useCallback((body: ProjectFlowEdgeEditRequest) =>
    mutate('edge', signal => editProjectFlowEdge(projectId, body, { workspaceContext, signal })), [mutate, projectId, workspaceContext]);
  const setEntry = useCallback((body: ProjectFlowEntryRequest) =>
    mutate('entry', signal => setProjectFlowEntry(projectId, body, { workspaceContext, signal })), [mutate, projectId, workspaceContext]);
  /** Runtime observation is optional and never blocks the static scan already shown. */
  const observe = useCallback((body: ProjectFlowObserveRequest = {}) => !data?.captureAvailable ? Promise.resolve(false)
    : mutate('observe', signal => observeProjectFlow(projectId, { ...body, expectedRevision: data.revision }, { workspaceContext, signal })), [mutate, projectId, workspaceContext, data]);

  return { data, positions, updatePosition, loading, pending, error, reload, saveLayout, capture, addEdge, editEdge, setEntry, observe, isCurrent, onResourceFailure: fail };
}
