import type { WorkspaceCollabContext } from '@open-design/contracts';

// Settings shell role gating (E-frontend, D4.3). The base SettingsDialog renders
// every personal section unconditionally; this layer decides whether native
// workspace settings may be shown. Personal settings are always shown and are
// not modeled here.
//
// Gating reads the folded permission bits on `WorkspaceCollabContext.permissions`
// DIRECTLY (never re-derived from role/lifecycle here) so this shell can never
// drift from native Hub authorization — the contract already folds role + member
// status + lifecycle into each bit. See `packages/contracts/src/api/collab.ts`.
//
/**
 * Whether the Settings shell shows the Workspace region at all. True for any
 * workspace whose viewer may see workspace settings (`canViewWorkspaceSettings`
 * — a read-level bit, so it stays true when the workspace is locked). Signed
 * out / native Hub unavailable → no Workspace region.
 */
export function canShowWorkspaceSettings(
  context: WorkspaceCollabContext | null | undefined,
): boolean {
  return Boolean(
    context &&
      context.permissions.canViewWorkspaceSettings,
  );
}
