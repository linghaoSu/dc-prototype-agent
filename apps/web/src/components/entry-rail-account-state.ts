import type { WorkspaceContextState } from '../collab/useWorkspaceContext';

export type EntryRailAccountFooterState = 'hidden' | 'syncing' | 'recovering' | 'sign-in';

/**
 * Decide what the rail may claim about the Native Hub session.
 *
 * A successful workspace response with `context: null` is authoritative:
 * Hub is reachable and says there is no active workspace identity, so the
 * sign-in entry belongs on screen. A transient outage is not an identity
 * answer. While the Hub is unreachable, keep the last resolved workspace (the
 * hook does this when one exists) or show the neutral syncing placeholder for
 * a locally signed-in/unknown account instead of falsely claiming sign-out.
 */
export function resolveEntryRailAccountFooterState(
  workspaceState: WorkspaceContextState,
): EntryRailAccountFooterState {
  if (workspaceState.failure === 'reauth-required') return 'sign-in';
  if (workspaceState.context) return 'hidden';
  if (workspaceState.loading) return 'syncing';
  if (workspaceState.failure === 'unavailable') return 'recovering';
  return 'sign-in';
}
