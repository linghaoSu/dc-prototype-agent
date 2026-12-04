/**
 * F14f — review, approve and publish inside Design Loom. `GET
 * /api/projects/:id/reviews[/:iid]` and the four actions
 * (`approve|unapprove|request-changes|merge`) share these shapes with the web
 * `ReviewView` and `od project review|approve|unapprove|request-changes|merge`.
 *
 * Every field is a fact about the GitLab review or the requester's own clone;
 * never a ref string, a token, or a host path. `mergeBase` / `lineHead` /
 * `teamHead` are opaque version ids the F13e compare route accepts (R5).
 */

import { isFlowInternalFilePath } from '../runtime/flow-snapshot-fold.js';
import { isProjectOutlinePath } from './project-outline.js';
import type { ProjectVersionActor, ProjectVersionId } from './project-history.js';
import type { PublishChangeKind, PublishChangeStatus, PublishMergePolicy } from './project-publish.js';

export interface ReviewApprover {
  gitlabId: number;
  username: string;
  displayName: string;
  approvedAt: string | null;
  /** CE keeps approvals across pushes: true when this approval is not proven for the current line head (D-f); it does not count. */
  staleApproval: boolean;
}

export interface ReviewChange {
  path: string;
  status: PublishChangeStatus;
  kind: PublishChangeKind;
  /** F13e compare handles; `from` is the merge base for M/R, null for A; `to` is the line head for A/M/R, null for D. */
  compare: { from: ProjectVersionId | null; to: ProjectVersionId | null };
  renamedFrom?: string;
  /** B17: for a changed non-page file, the pages (at the line head; the merge base for a removal) that load it. */
  affectsPages?: string[];
}

export type ReviewState = 'opened' | 'merged' | 'closed';

/** `changes-requested`: a teammate's request for changes is open (they have not approved a later version). */
export type ReviewMergeBlockedBy = null | 'approvals' | 'changes-requested' | 'conflicts' | 'not-allowed' | 'moved' | 'merged';

export interface ProjectReview {
  iid: number;
  state: ReviewState;
  title: string;
  note: string;
  author: ProjectVersionActor & { gitlabId: number };
  /** "Mei's work" / slug — the ref itself never ships. */
  line: { title: string; slug: string };
  mergeBase: ProjectVersionId;
  lineHead: ProjectVersionId;
  teamHead: ProjectVersionId;
  /** Added / changed / removed / renamed vs `mergeBase`. */
  changes: ReviewChange[];
  approvals: {
    required: number;
    policy: PublishMergePolicy;
    approvedBy: ReviewApprover[];
    /** Approvals for the current line head only; the author and the line owner never count (R2). */
    count: number;
    /** The requester approved. */
    self: boolean;
    /** The requester is the author. */
    author: boolean;
  };
  /** Open MR notes tagged `[design-loom:request-changes]` (marker stripped) from members other than the author / line owner; resolved once that member approves a later version. */
  requestedChanges: Array<{ by: ReviewApprover; note: string; at: string }>;
  conflicts: { blocked: boolean; paths: string[] };
  canApprove: boolean;
  canUnapprove: boolean;
  canMerge: boolean;
  /** Why not, when `canMerge` is false — the UI renders the sentence, never guesses. */
  mergeBlockedBy: ReviewMergeBlockedBy;
  webUrl: string;
  pagesUrl: string | null;
  updatedAt: number;
  /** Merge facts once `state === 'merged'`. */
  mergedAt?: number | null;
  /** B18: `reviewChangeLayout(changes)` — pages first, every other file in one group. Derived; the daemon always sends it. */
  layout?: ReviewChangeLayout;
}

/** B18: `'via'` — the page itself is unchanged; a changed file it loads (`via`) changes how it looks. */
export type ReviewPageStatus = PublishChangeStatus | 'via';

export interface ReviewLayoutPage {
  path: string;
  status: ReviewPageStatus;
  renamedFrom?: string;
  /** Changed non-page files this page loads, path order. */
  via: string[];
}

export interface ReviewLayoutFile {
  path: string;
  status: PublishChangeStatus;
  renamedFrom?: string;
  /** Pages that load it (`affectsPages`), empty when none is known. */
  affectsPages: string[];
}

export interface ReviewChangeLayout {
  /** Changed (M), renamed (R), added (A), changed through a shared file (via), removed (D); change-list order within each. */
  pages: ReviewLayoutPage[];
  files: {
    count: number;
    /** Distinct pages any of these files affects. */
    affectedPages: number;
    /** Stylesheets and scripts. */
    stylesAndScripts: ReviewLayoutFile[];
    /** Everything else: fonts, images, data. */
    resources: ReviewLayoutFile[];
  };
  /** Flow snapshot files (`isFlowInternalFilePath`), shown as one folded row and not counted in `files.count`. */
  snapshots: ReviewLayoutFile[];
}

const STYLE_RE = /\.(?:css|scss|sass|less)$/iu;
const SCRIPT_RE = /\.(?:m?js|cjs|jsx|tsx?)$/iu;
const isStyleOrScript = (p: string): boolean => STYLE_RE.test(p) || SCRIPT_RE.test(p);

export type ReviewViaHint = 'styles' | 'scripts' | 'styles-scripts' | 'resources';

/** B18: what a `via` page's shared files are, for the "via styles / scripts" hint. */
export function reviewViaHint(via: readonly string[]): ReviewViaHint | null {
  if (via.length === 0) return null;
  const styles = via.some((p) => STYLE_RE.test(p));
  const scripts = via.some((p) => SCRIPT_RE.test(p));
  if (styles && scripts) return 'styles-scripts';
  if (styles) return 'styles';
  if (scripts) return 'scripts';
  return 'resources';
}
const PAGE_ORDER: Record<ReviewPageStatus, number> = { M: 0, R: 1, A: 2, via: 3, D: 4 };

/**
 * B18 — the page-centric view of a review's changes, the way a designer reads
 * it: each page once (a page that changed only because a stylesheet, script
 * or font it loads changed is one `via` row, not a row per file), and every
 * non-page file in one group that names the pages it affects.
 */
export function reviewChangeLayout(changes: readonly ReviewChange[]): ReviewChangeLayout {
  const pages = new Map<string, ReviewLayoutPage>();
  const order: string[] = [];
  const pageOf = (path: string, status: ReviewPageStatus, renamedFrom?: string): ReviewLayoutPage => {
    let page = pages.get(path);
    if (!page) {
      page = { path, status, ...(renamedFrom ? { renamedFrom } : {}), via: [] };
      pages.set(path, page);
      order.push(path);
    }
    return page;
  };
  for (const c of changes) if (c.kind === 'page') pageOf(c.path, c.status, c.status === 'R' ? c.renamedFrom : undefined);
  const stylesAndScripts: ReviewLayoutFile[] = [];
  const resources: ReviewLayoutFile[] = [];
  const affected = new Set<string>();
  const snapshots: ReviewLayoutFile[] = [];
  for (const c of changes) {
    if (c.kind === 'page') continue;
    if (isFlowInternalFilePath(c.path)) { snapshots.push({ path: c.path, status: c.status, affectsPages: [] }); continue; }
    // Project-outline curation (`.od-outline/…`) is not a design change: left out of the layout.
    if (isProjectOutlinePath(c.path)) continue;
    const affectsPages = [...(c.affectsPages ?? [])];
    const file: ReviewLayoutFile = { path: c.path, status: c.status, ...(c.status === 'R' && c.renamedFrom ? { renamedFrom: c.renamedFrom } : {}), affectsPages };
    (isStyleOrScript(c.path) ? stylesAndScripts : resources).push(file);
    for (const p of affectsPages) {
      affected.add(p);
      pageOf(p, 'via').via.push(c.path);
    }
  }
  const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  for (const page of pages.values()) page.via.sort(byPath);
  const sorted = order
    .map((path, i) => ({ page: pages.get(path)!, i }))
    .sort((a, b) => PAGE_ORDER[a.page.status] - PAGE_ORDER[b.page.status] || a.i - b.i)
    .map((x) => x.page);
  return { pages: sorted, files: { count: stylesAndScripts.length + resources.length, affectedPages: affected.size, stylesAndScripts, resources }, snapshots };
}

export type ProjectReviewListItem = Pick<ProjectReview, 'iid' | 'state' | 'title' | 'author' | 'line' | 'approvals' | 'updatedAt' | 'webUrl'>;

export interface ProjectReviewList {
  reviews: ProjectReviewListItem[];
}

export interface ReviewRequestChangesRequest {
  /** 1–16 000 chars. */
  note: string;
}

export interface ReviewApproveRequest {
  /** The `lineHead` the reviewer looked at; a different current head is 409 `GITLAB_MERGE_BLOCKED{moved}`. */
  expectedLineHead?: ProjectVersionId;
}

export interface ReviewMergeRequest {
  /** The `lineHead` the reviewer looked at; a mismatch is 409 `GITLAB_MERGE_BLOCKED{moved}`. */
  expectedLineHead: ProjectVersionId;
}

export type ReviewEventKind = 'opened' | 'updated' | 'approved' | 'changes_requested' | 'merged';

/** Structured payload of a `typeName:'review'` message-center row; the web renders `review.notify.*` from it. */
export interface ReviewNotificationPayload {
  kind: ReviewEventKind;
  projectId: string;
  projectName: string;
  lineTitle: string;
  /** The review's own title; absent on rows written before it was carried. */
  reviewTitle?: string;
  /** `merged` only: the author of the work, or an approver who reviewed it. */
  audience?: 'author' | 'approver';
  actorName: string;
  iid: number;
}

export const PROJECT_REVIEWS_PATH = (id: string): string => `/api/projects/${id}/reviews`;
export const PROJECT_REVIEW_PATH = (id: string, iid: number): string => `/api/projects/${id}/reviews/${iid}`;
export const PROJECT_REVIEW_APPROVE_PATH = (id: string, iid: number): string => `/api/projects/${id}/reviews/${iid}/approve`;
export const PROJECT_REVIEW_UNAPPROVE_PATH = (id: string, iid: number): string => `/api/projects/${id}/reviews/${iid}/unapprove`;
export const PROJECT_REVIEW_REQUEST_CHANGES_PATH = (id: string, iid: number): string => `/api/projects/${id}/reviews/${iid}/request-changes`;
export const PROJECT_REVIEW_MERGE_PATH = (id: string, iid: number): string => `/api/projects/${id}/reviews/${iid}/merge`;
/** Web route of one review (D-a). */
export const PROJECT_REVIEW_WEB_PATH = (id: string, iid: number): string => `/projects/${encodeURIComponent(id)}/review/${iid}`;
