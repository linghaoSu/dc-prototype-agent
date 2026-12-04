import { isDeepStrictEqual } from 'node:util';

const DAEMON_OWNED_METADATA_KEYS = ['gitlab', 'gitlabConnect'] as const;

export class ProjectMetadataAuthorityError extends Error {
  constructor(readonly field: (typeof DAEMON_OWNED_METADATA_KEYS)[number]) {
    super(`${field} is daemon-owned and cannot be changed through PATCH /api/projects/:id`);
    this.name = 'ProjectMetadataAuthorityError';
  }
}

/**
 * Protect the GitLab authority envelope at the final generic PATCH boundary.
 *
 * `updateProject` replaces metadata wholesale. Consequently an omitted key is
 * a delete unless it is re-stamped here, while `metadata: null` would delete
 * the complete authority envelope. Call this after every other PATCH rewrite,
 * immediately before persistence, so later route logic cannot accidentally
 * strip either the connected or pending GitLab identity.
 */
export function protectDaemonOwnedProjectMetadata(
  existing: Record<string, unknown> | null | undefined,
  incoming: unknown,
): Record<string, unknown> | null {
  const current = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : {};

  if (incoming === null) {
    for (const key of DAEMON_OWNED_METADATA_KEYS) {
      if (Object.prototype.hasOwnProperty.call(current, key)) {
        throw new ProjectMetadataAuthorityError(key);
      }
    }
    return null;
  }
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new TypeError('metadata must be an object or null');
  }

  const next = { ...(incoming as Record<string, unknown>) };
  for (const key of DAEMON_OWNED_METADATA_KEYS) {
    const hasCurrent = Object.prototype.hasOwnProperty.call(current, key);
    const hasIncoming = Object.prototype.hasOwnProperty.call(next, key);
    if (hasIncoming && (!hasCurrent || !isDeepStrictEqual(next[key], current[key]))) {
      throw new ProjectMetadataAuthorityError(key);
    }
    if (hasCurrent) next[key] = current[key];
  }
  return next;
}
