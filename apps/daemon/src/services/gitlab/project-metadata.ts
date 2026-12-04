import type { GitLabProjectMetadata, GitLabVisibility } from '@open-design/contracts';

import type { GitLabProject } from './gitlab-api.js';

const VISIBILITIES = new Set<GitLabVisibility>(['private', 'internal', 'public']);

/**
 * Refresh only fields owned by GitLab's immutable project-id lookup. Local
 * Workspace/group bindings remain daemon authority and must never be replaced
 * by an anonymous projection or by an out-of-band namespace move.
 */
export function refreshGitLabProviderMetadata(
  local: GitLabProjectMetadata,
  remote: GitLabProject,
): GitLabProjectMetadata | null {
  if (remote.id !== local.projectId
    || typeof remote.path_with_namespace !== 'string' || !remote.path_with_namespace.trim()
    || typeof remote.web_url !== 'string' || !remote.web_url.trim()) return null;
  const visibility = typeof remote.visibility === 'string'
    && VISIBILITIES.has(remote.visibility as GitLabVisibility)
      ? remote.visibility as GitLabVisibility
      : local.visibility;
  return {
    ...local,
    pathWithNamespace: remote.path_with_namespace,
    webUrl: remote.web_url,
    ...(typeof remote.default_branch === 'string' && remote.default_branch.length > 0
      ? { defaultBranch: remote.default_branch }
      : {}),
    ...(visibility === undefined ? {} : { visibility }),
  };
}

/**
 * The namespace a binding is pinned to. Rows written before `namespaceId`
 * existed carry only the repository path, so their namespace is the one that
 * path names: a matching remote is the same binding, not a transfer. Returns
 * null when the binding cannot be tied to the remote namespace at all.
 */
export function boundGitLabNamespaceId(
  local: GitLabProjectMetadata,
  remote: GitLabProject,
): number | null {
  if (Number.isSafeInteger(local.namespaceId) && local.namespaceId > 0) return local.namespaceId;
  const slash = typeof local.pathWithNamespace === 'string' ? local.pathWithNamespace.lastIndexOf('/') : -1;
  if (slash <= 0 || !remote.namespace) return null;
  return local.pathWithNamespace.slice(0, slash) === remote.namespace.full_path
    ? remote.namespace.id
    : null;
}

export function gitLabProviderMetadataChanged(
  current: GitLabProjectMetadata,
  refreshed: GitLabProjectMetadata,
): boolean {
  return current.namespaceId !== refreshed.namespaceId
    || current.pathWithNamespace !== refreshed.pathWithNamespace
    || current.webUrl !== refreshed.webUrl
    || current.defaultBranch !== refreshed.defaultBranch
    || current.visibility !== refreshed.visibility;
}
