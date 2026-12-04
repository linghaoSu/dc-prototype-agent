// F14h §2.1 — design systems in GitLab: the repo record shape the git seam and
// publish service consume, and the on-disk layout. A GitLab DS is a
// `GitLabProjectRecord` whose metadata says `kind:'design-system'`, so
// `CloneService`, `OwnLineService` and `PublishService` work on it unchanged;
// the clone lives at `users/<hubUserId>/clones/ds-<id>/` (F14c layout verbatim
// through `cloneRootFor(dataDir, user, 'ds-<id>')`), and a daemon-owned bare
// mirror at `RUNTIME_DATA_DIR/design-systems/gitlab/<id>.git` holds fetched
// version tags (no work tree, 0700, never in a mount row). Both are daemon
// data under the resolved data root; neither is a second data root.

import path from 'node:path';

import type { DesignSystemGitLabMetadata, GitLabProjectMetadata } from '@open-design/contracts';

import type { DesignSystemGitLabRow } from '../../../db.js';
import { isSafeId } from '../../../projects.js';
import type { GitLabProjectRecord } from '../../gitlab/clone.js';

/**
 * Reserved backing-project prefix for GitLab design systems. The editor,
 * per-user clone, anonymous share route and GitLab lifecycle all address this
 * one canonical project id; there is deliberately no second hidden alias.
 */
export const DS_CLONE_PREFIX = 'ds-';

export function designSystemCloneId(designSystemId: string): string {
  if (!isSafeId(designSystemId)) throw new Error('invalid design system id');
  return `${DS_CLONE_PREFIX}${designSystemId}`;
}

export function isDesignSystemCloneId(cloneId: string): boolean {
  return cloneId.startsWith(DS_CLONE_PREFIX) && isSafeId(cloneId.slice(DS_CLONE_PREFIX.length));
}

export function designSystemIdFromCloneId(cloneId: string): string | null {
  return isDesignSystemCloneId(cloneId) ? cloneId.slice(DS_CLONE_PREFIX.length) : null;
}

/** `RUNTIME_DATA_DIR/design-systems/gitlab/<id>.git` — the daemon-only tag mirror. */
export function designSystemMirrorDir(dataDir: string, designSystemId: string): string {
  if (!isSafeId(designSystemId)) throw new Error('invalid design system id');
  return path.join(dataDir, 'design-systems', 'gitlab', `${designSystemId}.git`);
}

/**
 * A GitLab-backed design system as the F14c/F14d services see it: a project
 * record keyed by the CLONE id (`ds-<id>`), carrying `metadata.gitlab` with
 * `kind:'design-system'`. `designSystemId` is the catalogue id.
 */
export type DesignSystemGitLabRecord = GitLabProjectRecord & {
  designSystemId: string;
  metadata: { gitlab: GitLabProjectMetadata & { kind: 'design-system' }; name: string; kind: 'design-system' };
};

export function isDesignSystemRecord(record: { metadata: { gitlab?: { kind?: string } } }): boolean {
  return record.metadata.gitlab?.kind === 'design-system';
}

/** Builds the record from the SQLite row + the read model (scaffold state lives on the read model). */
export function designSystemRecordFrom(row: DesignSystemGitLabRow, meta: Pick<DesignSystemGitLabMetadata, 'webUrl' | 'groupId' | 'scaffold' | 'visibility'> & { namespaceKind?: GitLabProjectMetadata['namespaceKind']; namespaceId: number; title: string }): DesignSystemGitLabRecord {
  const gitlab: GitLabProjectMetadata & { kind: 'design-system' } = {
    provider: 'gitlab',
    kind: 'design-system',
    projectId: row.gitlabProjectId,
    pathWithNamespace: row.pathWithNamespace,
    webUrl: meta.webUrl,
    defaultBranch: row.defaultBranch,
    visibility: meta.visibility,
    namespaceKind: meta.namespaceKind ?? 'group',
    namespaceId: meta.namespaceId,
    groupId: meta.groupId,
    workspaceId: row.workspaceId,
    pagesMode: 'none',
    pagesUrl: null,
    scaffold: meta.scaffold,
  } as GitLabProjectMetadata & { kind: 'design-system' };
  return { id: designSystemCloneId(row.designSystemId), designSystemId: row.designSystemId, metadata: { gitlab, name: meta.title, kind: 'design-system' } };
}

export function latestFromRow(row: DesignSystemGitLabRow, publishedBy: { gitlabId: number; username: string } | null = null): DesignSystemGitLabMetadata['latest'] {
  if (!row.latestVersion || !row.latestTag || !row.latestCommit || !row.latestDigest) return null;
  return { version: row.latestVersion, tag: row.latestTag, commit: row.latestCommit, digest: row.latestDigest, publishedAt: row.latestAt ?? row.updatedAt, publishedBy: publishedBy ?? { gitlabId: 0, username: '' } };
}
