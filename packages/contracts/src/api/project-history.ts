// F13e — project version history. One version per successful run, kept in a
// daemon-owned local repository per managed project. The wire vocabulary is
// deliberately product-facing: versions, runs, restore, compare. The
// repository implementation never leaks into these DTOs, and `versionId` is an
// opaque token that no UI renders.

import type { ProjectFile, ProjectFileKind, ProjectFileVersion } from './files.js';

/** Opaque version token. Validated by the daemon before any use; never shown. */
export type ProjectVersionId = string & { readonly __brand: 'ProjectVersionId' };

export type ProjectVersionKind = 'run' | 'edit' | 'revert' | 'restore' | 'chore' | 'import';

export interface ProjectVersionActor {
  kind: 'user' | 'local' | 'automation' | 'agent';
  displayName: string;
  email?: string;
  hubUserId?: string;
}

export type ProjectVersionSkipReason = 'too-large' | 'nested-repo' | 'ignored' | 'symlink' | 'file-cap';

export interface ProjectVersionSummary {
  versionId: ProjectVersionId;
  kind: ProjectVersionKind;
  title: string;
  scope?: string;
  createdAt: number;
  actor: ProjectVersionActor;
  isCurrent: boolean;
  run?: {
    runId: string;
    conversationId?: string;
    messageId?: string;
    agentId?: string;
    model?: string;
    taskId?: string;
    parentRunId?: string;
  };
  /** Digest deliberately omitted from the UI DTO. */
  designSystem?: { id: string; version: string };
  files: {
    added: number;
    modified: number;
    deleted: number;
    renamed: number;
    pages: string[];
    pagesTruncated: boolean;
  };
  contended: boolean;
  skipped: Array<{ path: string; reason: ProjectVersionSkipReason }>;
  restoredFrom?: { versionId: ProjectVersionId; path?: string };
  /** Set when every change in this version is a Flow snapshot file (`isFlowInternalFilePath`); lists fold these into one row. */
  canvasSnapshot?: true;
  /** Set when every change in this version is project-outline curation (`.od-outline/…`); lists fold these into one row. */
  outlineCuration?: true;
  /** F14e: on a GitLab-backed project, set when this version is already part of the team version (`Published`). */
  mergedInto?: { versionId: ProjectVersionId; at: number } | null;
}

/**
 * `repo-invalid`: the project's `.git` entry is a gitfile, a symlink, or
 * resolves to another repository; the daemon refuses to read or write it.
 */
export type ProjectHistoryUnavailableReason = 'git-missing' | 'not-enabled' | 'mirror' | 'quota' | 'repo-invalid';

/** F14c: the remote a GitLab-backed project's history tracks. `branch` is the requester's own work line (F14d). */
export interface ProjectHistoryRemote {
  provider: 'gitlab';
  defaultBranch: string;
  branch: string | null;
}

export type ProjectHistoryAvailability =
  | { available: true; readOnly: boolean; remote?: ProjectHistoryRemote }
  | { available: false; reason: ProjectHistoryUnavailableReason };

export type ProjectHistoryResponse = ProjectHistoryAvailability & {
  versions: ProjectVersionSummary[];
  nextCursor: ProjectVersionId | null;
  current: ProjectVersionId | null;
  storage?: { sizeBytes: number; lastMaintainedAt: number | null };
};

export type ProjectVersionFileChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface ProjectVersionFileChange {
  path: string;
  status: ProjectVersionFileChangeStatus;
  from?: string;
  kind: ProjectFileKind;
  size?: number;
  /**
   * B17 (compare only): for a changed non-page file, the pages that load it
   * (directly or through a stylesheet they load), so each can be compared
   * rendered. Absent when no page references it.
   */
  affectsPages?: string[];
}

export interface ProjectVersionDetail {
  version: ProjectVersionSummary;
  prompt: string | null;
  files: ProjectVersionFileChange[];
}

/**
 * Every file of a version, shaped like the live file listing so a read-only
 * view of that version (F14e: a teammate's work, the team version) can list
 * its pages. `mtime` is the version's time; dotfiles and `.artifact.json`
 * sidecars are omitted exactly as the live listing omits them.
 */
export interface ProjectVersionFilesResponse {
  version: ProjectVersionSummary;
  files: ProjectFile[];
}

export interface ProjectFileHistoryResponse {
  path: string;
  versions: Array<ProjectVersionSummary & { change: ProjectVersionFileChangeStatus; pathAtVersion: string }>;
  nextCursor: ProjectVersionId | null;
  /** `.file-versions` entries older than the first kept version (one-release bridge). */
  legacyVersions?: ProjectFileVersion[];
}

export type ProjectHistoryCompareSide = ProjectVersionSummary | { working: true };

export interface ProjectHistoryCompareResponse {
  from: ProjectHistoryCompareSide;
  to: ProjectHistoryCompareSide;
  files: ProjectVersionFileChange[];
}

export interface RestoreProjectVersionRequest {
  /** Restore one page instead of the whole project. */
  path?: string;
  /** Refuse with HISTORY_CONFLICT when the current version has moved. */
  expectedCurrentVersionId?: ProjectVersionId;
}

export interface RestoreProjectVersionResponse {
  version: ProjectVersionSummary;
  previousVersionId: ProjectVersionId;
  restoredFiles: string[];
  /** Paths the restore could not write (guard-rejected); the version is still recorded. */
  incomplete?: string[];
}

export interface ProjectHistorySettingsRequest {
  enabled: boolean;
}

export interface ProjectHistorySettingsResponse {
  history: { mode: 'managed'; enabledAt: number } | null;
}

/** Wire-safe version id check. Anything else is rejected before any use. */
export const PROJECT_VERSION_ID_PATTERN = /^[0-9a-f]{40}$/u;

export function isProjectVersionId(value: unknown): value is ProjectVersionId {
  return typeof value === 'string' && PROJECT_VERSION_ID_PATTERN.test(value);
}

export const exampleProjectVersionSummary: ProjectVersionSummary = {
  versionId: '0123456789abcdef0123456789abcdef01234567' as ProjectVersionId,
  kind: 'run',
  title: 'Add pricing page',
  scope: 'pricing',
  createdAt: 1_757_500_000_000,
  actor: { kind: 'user', displayName: 'Linghao', email: 'linghao@example.com', hubUserId: 'user_1' },
  isCurrent: true,
  run: { runId: 'run_1', conversationId: 'conv_1', agentId: 'claude', model: 'claude-sonnet-4' },
  designSystem: { id: 'acme', version: '1.4.0' },
  files: { added: 1, modified: 1, deleted: 0, renamed: 0, pages: ['pricing.html', 'index.html'], pagesTruncated: false },
  contended: false,
  skipped: [],
};

export const exampleProjectHistoryResponse: ProjectHistoryResponse = {
  available: true,
  readOnly: false,
  versions: [exampleProjectVersionSummary],
  nextCursor: null,
  current: exampleProjectVersionSummary.versionId,
  storage: { sizeBytes: 84_000_000, lastMaintainedAt: null },
};
