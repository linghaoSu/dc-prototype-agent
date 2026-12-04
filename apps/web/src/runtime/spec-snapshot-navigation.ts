import { normalizePrototypeStateReference, type PrototypeStateReference, type WorkspaceCollabContext } from '@open-design/contracts';
import { fetchProjectFlow, ProjectFlowRequestError } from '../providers/project-flow';

export type SpecSnapshotNavigationResult =
  | { kind: 'ready'; reference: PrototypeStateReference }
  | { kind: 'inactive' | 'broken' | 'forbidden' | 'unavailable' };

/** One current-authority read, never a capture, sync or publication. The caller
 * holds the original document/account/project across every asynchronous step. */
export async function checkSpecSnapshotNavigation(projectId: string, reference: PrototypeStateReference, options: {
  workspaceContext: WorkspaceCollabContext | null;
  signal: AbortSignal;
  isCurrent: () => boolean;
}): Promise<SpecSnapshotNavigationResult> {
  const live = () => !options.signal.aborted && options.isCurrent();
  if (!live()) return { kind: 'inactive' };
  let canonical: PrototypeStateReference;
  try { canonical = normalizePrototypeStateReference(reference); } catch { return { kind: 'broken' }; }
  try {
    const flow = await fetchProjectFlow(projectId, { workspaceContext: options.workspaceContext, signal: options.signal });
    if (!live()) return { kind: 'inactive' };
    if (!Array.isArray(flow.nodes)) return { kind: 'unavailable' };
    const node = flow.nodes.find(node => node.id === canonical.id);
    if (!node || node.capture.status === 'broken' || node.sourceDigest === null) return { kind: 'broken' };
    try {
      if (normalizePrototypeStateReference(node).id !== canonical.id || !/^[a-f0-9]{64}$/.test(node.sourceDigest)) return { kind: 'unavailable' };
    } catch { return { kind: 'unavailable' }; }
    return { kind: 'ready', reference: canonical };
  } catch (error) {
    if (!live()) return { kind: 'inactive' };
    return { kind: error instanceof ProjectFlowRequestError && error.status === 403 ? 'forbidden' : 'unavailable' };
  }
}
