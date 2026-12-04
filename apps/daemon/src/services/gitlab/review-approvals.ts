// Batch 1 item 4 — which GitLab approvals count for a review, shared by the
// F14f review service and the F14d publish choke point (`mergeWithPrecondition`).
//
// GitLab CE keeps every approval across pushes and its approvals API names no
// head, so "who approved" is not "who approved THIS". An approval counts only
// when it is proven to be for the line head being merged, by either:
//
//   1. the daemon's own record — an approval given through Design Loom is sent
//      to GitLab with `sha` = the head the reviewer looked at (GitLab refuses it
//      if the line moved) and the daemon stores that exact head
//      (`project_review_approvals`); it counts while that head is current; or
//   2. GitLab's own clocks — for an approval given elsewhere (the GitLab UI), its
//      `approved_at` must be strictly later than the `created_at` of the MR's
//      newest diff version, and that version's head must be the current head.
//      Both timestamps are written by the GitLab server, so neither can be
//      forged by the pusher. Commit author/committer dates are NOT used: the
//      pusher sets them and could backdate a commit to look reviewed.
//
// Anything else fails closed: no record and no `approved_at` (older CE), a
// versions read that fails, or GitLab not having recorded the latest push yet.
// The MR author and the line owner (parsed from the `od/<gitlabId>-…` source
// branch — a teammate may open the MR for someone else's line) never count.
//
// An open "request changes" note (`REQUEST_CHANGES_MARKER`) from any other
// member blocks the merge until that member's counted approval is later than
// the note (GitLab note clock vs. the approval's GitLab or daemon clock; skew
// can only keep it blocked) or the note is deleted in GitLab (withdrawn).

import { listProjectReviewApprovals, type ProjectReviewApprovalRow } from '../../db.js';
import type { GitLabProjectRecord } from './clone.js';
import type { GitLabApi, GitLabApprovals, GitLabMergeRequest, GitLabNote } from './gitlab-api.js';
import { parseOwnBranch } from './refs.js';
import type { RetrySignal } from './token-lease.js';

export const REQUEST_CHANGES_MARKER = '[design-loom:request-changes]';

/** The `od/<gitlabId>-<username>/<slug>` owner, or null when the branch is not a Design Loom line. */
export function lineOwnerId(mr: Pick<GitLabMergeRequest, 'source_branch'>): number | null {
  return parseOwnBranch(mr.source_branch)?.gitlabId ?? null;
}

/** The author and the line owner may neither approve nor be counted. */
export function isExcludedReviewer(mr: Pick<GitLabMergeRequest, 'source_branch' | 'author'>, gitlabId: number): boolean {
  return gitlabId === mr.author.id || gitlabId === lineOwnerId(mr);
}

export interface ApprovalEvidence {
  recorded: ProjectReviewApprovalRow[];
  /** GitLab's `created_at` of the newest MR diff version when its head is `head`; else null. */
  headPushedAt: number | null;
}

export interface ApprovalAssessment {
  /** Approvals proven for the current head, excluded reviewers removed. */
  count: number;
  counted: Set<number>;
  /** Present in GitLab but not proven for the current head (excluded reviewers not listed). */
  stale: Set<number>;
  /** Open request-changes notes from non-excluded members (empty when `notes` was not given). */
  openChangeRequests: GitLabNote[];
}

const ms = (iso: string | undefined | null): number => (typeof iso === 'string' ? Date.parse(iso) : Number.NaN);

export function assessApprovals(input: {
  mr: Pick<GitLabMergeRequest, 'source_branch' | 'author'>;
  head: string;
  approvals: GitLabApprovals;
  evidence: ApprovalEvidence;
  notes?: GitLabNote[] | null;
}): ApprovalAssessment {
  const { mr, head, approvals, evidence } = input;
  const recorded = new Map(evidence.recorded.map((r) => [r.gitlabId, r]));
  const counted = new Set<number>();
  const stale = new Set<number>();
  const countedAt = new Map<number, number>();
  for (const a of approvals.approved_by) {
    const id = a.user.id;
    if (isExcludedReviewer(mr, id)) continue;
    const gitlabAt = ms(a.approved_at);
    const rec = recorded.get(id);
    let at: number | null = null;
    if (rec && rec.head === head) at = Number.isFinite(gitlabAt) ? Math.max(gitlabAt, rec.approvedAt) : rec.approvedAt;
    else if (evidence.headPushedAt !== null && Number.isFinite(gitlabAt) && gitlabAt > evidence.headPushedAt) at = gitlabAt;
    if (at === null) { stale.add(id); continue; }
    counted.add(id);
    countedAt.set(id, at);
  }
  const openChangeRequests = (input.notes ?? []).filter((n) => {
    if (typeof n.body !== 'string' || !n.body.startsWith(REQUEST_CHANGES_MARKER)) return false;
    if (isExcludedReviewer(mr, n.author.id)) return false;
    const approvedAt = countedAt.get(n.author.id);
    const noteAt = ms(n.created_at);
    // Resolved only by a counted approval that came after the note; an unreadable note time stays open.
    return !(approvedAt !== undefined && Number.isFinite(noteAt) && approvedAt > noteAt);
  });
  return { count: counted.size, counted, stale, openChangeRequests };
}

/** Reads the daemon's records and GitLab's push time of `head` (fail closed on a versions error). */
export async function loadApprovalEvidence(
  deps: { api: Pick<GitLabApi, 'mergeRequestVersions'>; db: Parameters<typeof listProjectReviewApprovals>[0]; log?: (m: string) => void },
  token: string,
  retry: RetrySignal | null,
  project: GitLabProjectRecord,
  iid: number,
  head: string,
): Promise<ApprovalEvidence> {
  const recorded = listProjectReviewApprovals(deps.db, project.id, iid);
  let headPushedAt: number | null = null;
  try {
    const versions = await deps.api.mergeRequestVersions(token, project.metadata.gitlab.projectId, iid, retry);
    const newest = [...versions].sort((a, b) => b.id - a.id)[0];
    const at = newest && newest.head_commit_sha === head ? ms(newest.created_at) : Number.NaN;
    headPushedAt = Number.isFinite(at) ? at : null;
  } catch (err) {
    if ((err as { name?: unknown }).name === 'GitLabTokenRejected') throw err;
    deps.log?.(`[gitlab-review] review versions unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { recorded, headPushedAt };
}
