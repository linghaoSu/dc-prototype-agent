/**
 * F14e — the work switcher DTO: what the team and each teammate are working
 * on, read-only, from the requester's own clone. `GET /api/projects/:id/work`
 * and `POST /api/projects/:id/work/copy-page` (`routes/project/work.ts`) and
 * `od project work|view|copy-page` share these shapes.
 *
 * `TeamRef` is opaque: the UI never renders it (K6 — text comes from `kind`,
 * `owner.displayName`, `title`, timestamps). Presence is decoration (K2): no
 * route ever fails because someone is present.
 */

import type { ProjectGitLabStatus } from './project-gitlab.js';
import type { ProjectVersionActor, ProjectVersionId, ProjectVersionSummary } from './project-history.js';

/** Short ref of a work line (`main` | `od/<id>-<user>/<slug>`); opaque, never rendered. */
export type TeamRef = string & { readonly __brand: 'TeamRef' };

export type WorkPresenceMode = 'viewing' | 'editing' | 'running';

export interface WorkPresenceMember {
  memberId: string;
  displayName: string;
  avatarUrl: string | null;
  mode: WorkPresenceMode;
  heartbeatAt: string;
}

/** Review facts the daemon already cached from publish (no network; F14f owns live reads). */
export interface WorkReviewState {
  iid: number;
  state: 'draft' | 'in-review' | 'changes-requested' | 'approved' | 'published';
  approvals: number;
  required: number;
  canMerge: boolean;
  webUrl: string;
  updatedAt: number;
}

export type WorkLineKind = 'team' | 'mine' | 'teammate';

export interface WorkLine {
  ref: TeamRef;
  kind: WorkLineKind;
  /** null for `team`. */
  owner: ProjectVersionActor | null;
  /** Display title: the default branch → the team version; own → slug (`main` → "Your work"). */
  title: string;
  slug: string | null;
  /** null when the ref has no reachable head yet. */
  head: ProjectVersionSummary | null;
  aheadOfTeam: number;
  behindTeam: number;
  /** The own line the requester is on. */
  isCurrent: boolean;
  publish: WorkReviewState | null;
  /** Set when the line head is an ancestor of the team head. */
  mergedInto: { versionId: ProjectVersionId; at: number } | null;
  pagesUrl: string | null;
  presence: WorkPresenceMember[];
  /** F14g: a live clash-resolution session on this own line (`mine` lines only; absent/null otherwise). */
  resolving?: { sessionId: string; clashes: number; state: 'picking' | 'combining' | 'ready' } | null;
  /**
   * F14e §4.3 automatic team sync (current `mine` line only): every `/work`
   * read fast-forwards an own line with nothing ahead of a moved team
   * version. When that was held back, why: a running task of the requester
   * (`run`), unsaved edits on pages the team changed (`unsaved`, `paths`), or
   * an unexpected failure (`failed`; the manual "Update from team" stays
   * available). Absent/null when nothing was held back.
   */
  autoUpdate?: WorkAutoUpdateHold | null;
}

export interface WorkAutoUpdateHold {
  reason: 'run' | 'unsaved' | 'failed';
  /** Project-relative paths with unsaved edits (`unsaved` only; empty otherwise). */
  paths: string[];
}

export interface ProjectWorkResponse {
  team: WorkLine;
  mine: WorkLine[];
  teammates: WorkLine[];
  fetchedAt: number | null;
  /** The switcher's own fetch was skipped because the last one is younger than 30 s (K3). */
  throttled: boolean;
  /** The hub relay is down; presence dots may be out of date (state G). */
  presenceStale: boolean;
  sync: ProjectGitLabStatus['sync'];
}

export interface CopyPagesRequest {
  fromRef: TeamRef;
  /** 1–50 project-relative paths. */
  paths: string[];
  expectedOwnHead?: ProjectVersionId;
  /** The confirm dialog's answer (state H); without it a non-viewing presence on `fromRef` yields `needsAcknowledgement`. */
  acknowledgePresence?: boolean;
}

export type CopyPagesSkipReason = 'missing' | 'identical' | 'reserved' | 'too-large';

export interface CopyPagesResponse {
  version: ProjectVersionSummary;
  copied: string[];
  skipped: Array<{ path: string; reason: CopyPagesSkipReason }>;
}

/** 200 body when someone other than the requester is editing/running on `fromRef` and the request did not acknowledge it (K2: informational). */
export interface CopyPagesNeedsAcknowledgementResponse {
  needsAcknowledgement: true;
  presence: WorkPresenceMember[];
}

export type CopyPagesResult = CopyPagesResponse | CopyPagesNeedsAcknowledgementResponse;

export function isCopyPagesNeedsAcknowledgement(result: CopyPagesResult): result is CopyPagesNeedsAcknowledgementResponse {
  return (result as CopyPagesNeedsAcknowledgementResponse).needsAcknowledgement === true;
}

/** F14e §4.1 step 7: a copy-page landed on the requester's own line. */
export interface ProjectWorkChangedSsePayload {
  type: 'work-changed';
  projectId: string;
  at: number;
}

export const PROJECT_WORK_PATH = (id: string): string => `/api/projects/${id}/work`;

/**
 * The requester's own review, as the work bar pill and `od project review
 * status` both report it. Read from the current own line of `/work`.
 */
export type OwnReviewStatus = 'none' | 'in-review' | 'approved' | 'changes-requested' | 'published';

export interface OwnReviewStatusSummary {
  projectId: string;
  status: OwnReviewStatus;
  iid: number | null;
  approvals: number | null;
  required: number | null;
  /** In-app review page (`/projects/:id/review/:iid`). */
  reviewPath: string | null;
  webUrl: string | null;
}

/** Status of one line's review: `none` without one, otherwise its state (`draft` reads as in review). */
export function lineReviewStatus(line: WorkLine | null): { status: OwnReviewStatus; review: WorkReviewState | null } {
  const review = line?.publish ?? null;
  if (!review) return { status: 'none', review: null };
  if (review.state === 'approved' || review.state === 'changes-requested' || review.state === 'published') return { status: review.state, review };
  return { status: 'in-review', review };
}

/** The current own line (first own line when none is flagged), as `ownReviewStatus` reads it. */
export function ownReviewStatus(projectId: string, work: ProjectWorkResponse): OwnReviewStatusSummary {
  const own = work.mine.find((l) => l.isCurrent) ?? work.mine[0] ?? null;
  const { status, review } = lineReviewStatus(own);
  return {
    projectId,
    status,
    iid: review?.iid ?? null,
    approvals: review ? review.approvals : null,
    required: review ? review.required : null,
    reviewPath: review ? `/projects/${encodeURIComponent(projectId)}/review/${review.iid}` : null,
    webUrl: review?.webUrl || null,
  };
}
export const PROJECT_WORK_COPY_PAGES_PATH = (id: string): string => `/api/projects/${id}/work/copy-page`;

/**
 * F14e §4.3 — `POST /api/projects/:id/work/update`: bring the team version
 * into the requester's own line. Behind only → the own line moves to the team
 * head (`fast_forwarded`); ahead and behind → one two-parent combined version
 * on the own line, the same one Publish makes (`combined`); pages changed on
 * both sides → 409 `WORK_UPDATE_HAS_CLASHES` (`details.clashes[]`, plus
 * `details.sessionId` when a resolution is already open) for the F14g
 * resolver. The work-tree files follow in the same call.
 */
export interface WorkUpdateRequest {
  /** CAS: the own-line head the caller saw; a moved line answers `HISTORY_REF_MOVED`. */
  expectedOwnHead?: ProjectVersionId;
}

export type WorkUpdateResult =
  | { kind: 'up_to_date'; aheadOfTeam: number }
  | {
      kind: 'fast_forwarded' | 'combined';
      /** The own line's new latest version. */
      version: ProjectVersionSummary;
      /** Team versions this update brought in. */
      behindBefore: number;
      aheadOfTeam: number;
      /** Work-tree files written or removed. */
      materialized: string[];
      /** False when saving the updated work to the team space failed; the next save carries it. */
      pushed: boolean;
    };

export const PROJECT_WORK_UPDATE_PATH = (id: string): string => `/api/projects/${id}/work/update`;
