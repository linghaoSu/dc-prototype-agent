import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ProjectFlowEdgeRequest, WorkspaceCollabContext } from '@open-design/contracts';
import { addProjectFlowEdge, ProjectFlowRequestError } from '../providers/project-flow';
import { authSessionAuthorityGeneration, getAuthSessionSnapshot } from './auth/use-auth-session';

interface Options {
  projectId: string;
  workspaceContext: WorkspaceCollabContext | null;
  scope: string | null;
  epoch: number;
  readonly: boolean;
}

/** Records only committed host navigation. Scope comes from the existing
 * project boundary; messages and returned graph metadata cannot grant access. */
export function useObservedFlowNavigation({ projectId, workspaceContext, scope, epoch, readonly }: Options) {
  const identity = JSON.stringify([projectId, scope, epoch]);
  const current = useRef({ identity, readonly });
  const mounted = useRef(false);
  const controllers = useRef(new Map<string, AbortController>());
  const recorded = useRef(new Set<string>());
  const denied = useRef<string | null>(null);
  const [failure, setFailure] = useState<{ identity: string; error: Error } | null>(null);
  useLayoutEffect(() => { current.current = { identity, readonly }; }, [identity, readonly]);
  useLayoutEffect(() => {
    mounted.current = true;
    recorded.current.clear(); denied.current = null;
    const owned = controllers.current;
    return () => { mounted.current = false; for (const controller of owned.values()) controller.abort(); owned.clear(); };
  }, [identity]);
  useLayoutEffect(() => {
    if (!readonly) return;
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
  }, [readonly]);
  const isCurrent = useCallback(() => {
    const session = getAuthSessionSnapshot();
    return Boolean(scope) && mounted.current && current.current.identity === identity
      && epoch === authSessionAuthorityGeneration() && session.status === 'ready' && session.fetchedAt > 0
      && (session.me?.principal?.kind === 'user' || session.me?.principal?.kind === 'local-implicit');
  }, [scope, identity, epoch]);
  const record = useCallback(async (edge: ProjectFlowEdgeRequest) => {
    if (!isCurrent() || current.current.readonly || denied.current === identity || edge.provenance !== 'observed' || !edge.to) return;
    const key = JSON.stringify([edge.from.id, edge.to.id]);
    if (recorded.current.has(key) || controllers.current.has(key)) return;
    const controller = new AbortController(); controllers.current.set(key, controller);
    try {
      await addProjectFlowEdge(projectId, edge, { workspaceContext, signal: controller.signal });
      if (!isCurrent() || current.current.readonly || controller.signal.aborted) return;
      recorded.current.add(key); setFailure(null);
    } catch (reason) {
      if (!isCurrent() || current.current.readonly || controller.signal.aborted) return;
      const error = reason instanceof Error ? reason : new Error(String(reason));
      if (error instanceof ProjectFlowRequestError && (error.status === 401 || error.status === 403)) denied.current = identity;
      setFailure({ identity, error });
    } finally {
      if (controllers.current.get(key) === controller) controllers.current.delete(key);
    }
  }, [isCurrent, identity, projectId, workspaceContext]);
  return { record, isCurrent, error: failure?.identity === identity ? failure.error : null };
}
