/**
 * F14d §5 — publish to the team version: preflight, the publish result, and
 * the work-line listing. Shared by `routes/project/gitlab-publish.ts`, the web
 * `PublishSheet`, and `od project publish|branches|branch`.
 *
 * Every field is a fact about the requester's own clone or the GitLab project;
 * never a token, never a host path.
 */

export type PublishChangeStatus = 'A' | 'M' | 'D' | 'R';
export type PublishChangeKind = 'page' | 'asset' | 'code';

export interface PublishChange {
  path: string;
  status: PublishChangeStatus;
  kind: PublishChangeKind;
}

export type PublishMergePolicy = 'direct_merge' | 'requires_approval';

export interface PublishReviewSummary {
  iid: number;
  state: 'opened';
  approvals: number;
  required: number;
  webUrl: string;
  updatedAt: number;
  /** `approvals >= required` (author excluded from the count). */
  canMerge: boolean;
}

export interface PublishPreflight {
  ownHead: string;
  teamHead: string;
  mergeBase: string;
  aheadOfTeam: number;
  /** #9: how many of `aheadOfTeam` change only Flow snapshot files. Absent from older daemons (read as 0). */
  aheadOfTeamCanvasSnapshots?: number;
  behindTeam: number;
  /** `diff-tree --name-status mergeBase..ownHead`. */
  changes: PublishChange[];
  /** merge-tree conflicted paths; `[]` when `behindTeam === 0` or the trees combine cleanly. */
  clashes: string[];
  policy: { mergePolicy: PublishMergePolicy; requiredApprovals: number };
  review: PublishReviewSummary | null;
  pagesUrl: string | null;
}

export interface PublishRequest {
  title?: string;
  note?: string;
  /** The `ownHead` the sheet preflighted; a mismatch is 409 `HISTORY_REF_MOVED`. */
  expectedOwnHead: string;
  /**
   * Design-system projects only (F14h, one approval): the review also carries
   * the version commit (`manifest.json.version` + CHANGELOG), and merging it
   * publishes `v<version>`. Refused (400) on any other project.
   */
  designSystemVersion?: { version: string; notes?: string };
  /**
   * Always stop at a review, even when the workspace merges directly (the
   * requirements document's "confirm through a review"). Merging stays the
   * review's Developer+ merge.
   */
  requireReview?: boolean;
}

export type PublishResult =
  | { kind: 'merged'; iid: number; mergeCommit: string; webUrl: string; pagesUrl: string | null; /** Set when the publish also published this design-system version. */ version?: string }
  | { kind: 'in_review' | 'review_updated'; iid: number; webUrl: string; approvals: { required: number; current: number }; pagesUrl: string | null; /** Design-system version published once this review merges. */ version?: string }
  | { kind: 'nothing_to_publish'; version?: string };

export interface ProjectBranchLine {
  slug: string;
  /** Full `refs/heads/od/…` ref. */
  ref: string;
  head: string;
  ahead: number;
  behind: number;
  review: { iid: number } | null;
  isCurrent: boolean;
}

export interface ProjectBranches {
  team: { head: string | null; updatedAt: number | null };
  mine: ProjectBranchLine[];
  teammates: Array<{ owner: { gitlabId: number; username: string }; slug: string; head: string }>;
}

export interface CreateProjectBranchRequest {
  slug: string;
}

export interface ProjectGitLabPushRequest {
  ref?: string;
}

export interface ProjectGitLabPushResponse {
  pushed: boolean;
  versionId: string | null;
  at: number;
}

export const PROJECT_PUBLISH_PATH = (id: string): string => `/api/projects/${id}/publish`;
export const PROJECT_PUBLISH_PREFLIGHT_PATH = (id: string): string => `/api/projects/${id}/publish/preflight`;
