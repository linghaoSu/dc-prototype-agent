// The one place a sandboxed history frame learns where its page's relative
// CSS/JS/images/fonts resolve. History frames are srcDoc documents with an
// opaque origin: their subresource loads carry no cookie, so on a multi-user
// daemon the cookie-authorized raw routes refuse them (the page renders
// unstyled, ERR_BLOCKED_BY_ORB). A scoped preview base minted for exactly the
// versions shown authorizes them instead: the current files at the scope
// root, a version's files under `<scope>/.od-history/<version>/`. Used by the
// compare view and the pinned-version viewer (F13e past version, F14e team /
// teammate work) alike.

import type { WorkspaceCollabContext } from '@open-design/contracts';

import { projectVersionRawBase } from '../../providers/project-history';
import { fetchProjectPreviewBaseHref, projectRawUrl } from '../../providers/registry';

/** `'working'` = the project's current files; anything else is a version id. */
export type HistoryFrameRef = string;

export type MintPreviewScope = typeof fetchProjectPreviewBaseHref;

/**
 * Mints a preview scope able to read `versionIds` and returns its root (the
 * project root under the scope), or `null` when none can be minted — the
 * caller then falls back to the raw routes (a single-user daemon serves those
 * without a cookie). Minted for `path` first; the project entry is the
 * fallback for a daemon that predates history-only pages.
 */
export async function mintHistoryPreviewScopeRoot(
  mint: MintPreviewScope,
  projectId: string,
  path: string,
  workspaceContext: WorkspaceCollabContext | null | undefined,
  refs: readonly HistoryFrameRef[],
): Promise<string | null> {
  const historyVersionIds = refs.filter((ref) => ref !== 'working');
  const scope = (await mint(projectId, path, workspaceContext, { historyVersionIds }).catch(() => null))
    ?? (await mint(projectId, '', workspaceContext, { historyVersionIds }).catch(() => null));
  // The scope's href ends at the page's directory; the scope root is the project root.
  return scope ? scope.href.replace(/(\/preview\/[^/]+\/).*$/u, '$1') : null;
}

/** The `<base href>` for `filePath` as it is at `ref`. */
export function historyFrameBaseHref(projectId: string, ref: HistoryFrameRef, filePath: string, scopeRoot: string | null): string {
  const dir = filePath.replace(/[^/]*$/u, '');
  if (scopeRoot) return ref === 'working' ? scopeRoot + dir : `${scopeRoot}.od-history/${encodeURIComponent(ref)}/${dir}`;
  return ref === 'working' ? projectRawUrl(projectId, filePath).replace(/[^/]*$/u, '') : projectVersionRawBase(projectId, ref) + dir;
}
