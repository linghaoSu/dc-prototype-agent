import type { OkResponse } from '../common.js';
import type { CommentComponentRef } from './design-components.js';

export type PreviewCommentStatus =
  | 'open'
  | 'attached'
  | 'applying'
  | 'needs_review'
  | 'resolved'
  | 'failed'
  | 'verified'
  | 'reopened';

/**
 * Lifecycle statuses only the daemon may set (annotation lifecycle part 1):
 * a send is recorded when the run that carries the annotation starts, and the
 * run's end moves it on. A client PATCH of one of these is refused with
 * `COMMENT_STATUS_DAEMON_OWNED`.
 */
export const DAEMON_OWNED_PREVIEW_COMMENT_STATUSES: readonly PreviewCommentStatus[] = ['attached', 'applying', 'needs_review', 'failed'];

/** `reopened` reads as open everywhere: listed with open comments, sendable again. */
export function isPreviewCommentOpenLike(comment: { status: PreviewCommentStatus }): boolean {
  return comment.status === 'open' || comment.status === 'reopened';
}

export interface PreviewCommentPosition {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PreviewAnnotationStyle {
  color?: string;
  backgroundColor?: string;
  fontSize?: string;
  fontWeight?: string;
  lineHeight?: string;
  textAlign?: string;
  fontFamily?: string;
  paddingTop?: string;
  paddingRight?: string;
  paddingBottom?: string;
  paddingLeft?: string;
  borderRadius?: string;
}

export type PreviewCommentSelectionKind = 'element' | 'pod';

/**
 * What a reviewer is asking for. `change` is the default for comments made
 * before kinds existed. `replace` carries the proposed text in `suggestion`.
 */
export type PreviewCommentKind = 'question' | 'change' | 'delete' | 'replace';
export const PREVIEW_COMMENT_KINDS: readonly PreviewCommentKind[] = ['question', 'change', 'delete', 'replace'];

export function normalizePreviewCommentKind(value: unknown): PreviewCommentKind {
  return value === 'question' || value === 'delete' || value === 'replace' ? value : 'change';
}

/** Archive grouping: a comment is resolved (manually or verified) or still open (every other status). */
export function isPreviewCommentResolved(comment: { status: PreviewCommentStatus }): boolean {
  return comment.status === 'resolved' || comment.status === 'verified';
}
export type PreviewVisualMarkKind = 'click' | 'stroke' | 'click+stroke';

/**
 * Team-collaboration comment anchor state.
 * Resolved each render from the live DOM — this is an anchor state, not a
 * processing state. Ladder (strong → weak): exact selector/xpath hit →
 * `anchored`; content changed but re-found via htmlHint → `reanchored`
 * (shows a "based on older v{anchoredVersion}" badge); fuzzy match on
 * selector + htmlHint + position → `stale` (dashed warning); nothing found →
 * `lost` (ghost pin at `lastGoodPosition` + explicit "anchor lost" badge).
 * The explicit `stale`/`lost` marking is load-bearing: with no injected id,
 * drift must be surfaced, never silently mis-pointed.
 */
export type PreviewCommentAnchorState =
  | 'anchored'
  | 'reanchored'
  | 'stale'
  | 'lost';

/**
 * An image attached to a preview comment. `path` is the project-relative file
 * path (uploaded via the normal file API) that the web app resolves to a raw
 * URL for display; `name` is the original filename for labels/alt text.
 */
export interface PreviewCommentAttachment {
  path: string;
  name: string;
}

export interface PreviewCommentMember {
  elementId: string;
  selector: string;
  label: string;
  text: string;
  position: PreviewCommentPosition;
  htmlHint: string;
  style?: PreviewAnnotationStyle;
}

export interface PreviewCommentTarget {
  filePath: string;
  elementId: string;
  selector: string;
  label: string;
  text: string;
  position: PreviewCommentPosition;
  htmlHint: string;
  style?: PreviewAnnotationStyle;
  selectionKind?: PreviewCommentSelectionKind;
  memberCount?: number;
  podMembers?: PreviewCommentMember[];
  /** Zero-based deck slide index when the comment was placed. */
  slideIndex?: number;
  /**
   * Team collaboration: content version this anchor was captured against. Persisted as
   * {@link PreviewComment.anchoredVersion}; drives the drift ladder's
   * "based on older vN" badge.
   */
  anchoredVersion?: number;
  /**
   * H2 component annotations: the nearest `data-od-component` ancestor of the
   * anchor at creation time, so the comment can say which design-system
   * component it is about even after the page changes.
   */
  component?: CommentComponentRef;
}

export interface PreviewComment {
  id: string;
  projectId: string;
  conversationId: string;
  filePath: string;
  elementId: string;
  selector: string;
  label: string;
  text: string;
  position: PreviewCommentPosition;
  htmlHint: string;
  style?: PreviewAnnotationStyle;
  selectionKind?: PreviewCommentSelectionKind;
  memberCount?: number;
  podMembers?: PreviewCommentMember[];
  /** Zero-based deck slide index when the comment was placed. */
  slideIndex?: number;
  /** Design-system component the anchor sits in (H2); absent when none. */
  component?: CommentComponentRef;
  note: string;
  /** Absent on rows made before kinds existed; read it as `change`. */
  kind?: PreviewCommentKind;
  /** Proposed replacement text for a `replace` comment. */
  suggestion?: string;
  attachments?: PreviewCommentAttachment[];
  status: PreviewCommentStatus;
  createdAt: number;
  updatedAt: number;
  /**
   * Permanent canvas pin number within (projectId, filePath). Assigned exactly
   * once, on creation, and never rewritten by an edit — see
   * `apps/daemon/src/db.ts`'s `upsertPreviewComment`. On a team-shared project
   * the freshly-inserted value is a LOCAL provisional guess (this daemon's own
   * `MAX(pinSeq)+1`) that a background reconciliation
   * (`confirmPreviewCommentPinSeq`) overwrites once with the native-hub's
   * globally-serialized push `seq` — the mechanism that keeps two devices
   * creating a comment in the same poll window from ever landing on the same
   * number. Optional so legacy rows created before this field existed (or a
   * caller that hasn't migrated a fixture) fall back to a client-computed
   * creation-order index.
   */
  pinSeq?: number;
  /**
   * Persisted sidebar display-order key (higher sorts first; default sort is
   * descending so a fresh comment — with the largest key — shows at the top).
   * Purely a local display preference: unlike `pinSeq` it is never
   * reconciled against the Native Hub, so two devices may show a shared
   * project's comments in a different order without that being a bug.
   * Rewritten only by an explicit drag-reorder (see the `/reorder` route);
   * absent on legacy rows, which fall back to sorting by `createdAt`.
   */
  sortKey?: number;
  /**
   * Team-collaboration anchor fields (all optional; single-user comments omit
   * them). See {@link PreviewCommentAnchorState}. Resolved/updated at render or
   * sync time by the drift ladder; persisted as the last-known values.
   */
  anchorState?: PreviewCommentAnchorState;
  /** Content version the comment was anchored to; drives the "based on older vN" badge. */
  anchoredVersion?: number;
  /** Comment author's workspaceMemberId (for cross-member attribution/display). */
  authorMemberId?: string;
  /**
   * Bbox written back on each successful anchor. The `lost` ghost pin renders
   * here (last known-good position), NOT the creation-time `position`, which
   * may point somewhere unrelated after the author restructures the HTML.
   */
  lastGoodPosition?: PreviewCommentPosition;
  /**
   * F14e K5: the work line (short ref) the comment was made on. `null`/absent =
   * the default line or a legacy row. Never rendered verbatim.
   */
  ref?: string | null;
  /**
   * The line the author was LOOKING AT when they left the comment, when that
   * differs from their own line: a reviewer reading the team version (`main`)
   * or a teammate's line in the read-only viewer. The comment is about this
   * line; `ref` stays the author's own line because they cannot write the one
   * they look at. Absent on comments left on the author's own work.
   */
  viewedRef?: string | null;
  /** Opaque version token the read-only viewer showed (`viewedRef`'s head then). */
  viewedVersion?: string | null;
  /**
   * Annotation lifecycle (server-owned): the latest send and, once a run
   * produced a version for it, the resolution. Absent on a comment that was
   * never sent and on daemons that predate the lifecycle.
   */
  lifecycle?: AnnotationLifecycleSummary;
}

/**
 * How one send of an annotation ended. `null` while its run is still going.
 * `needs_review` = the run produced a version; `no_change` = it succeeded but
 * changed nothing; `interrupted` = the daemon lost the run (restart).
 */
export type AnnotationSendOutcome =
  | 'needs_review'
  | 'no_change'
  | 'failed'
  | 'canceled'
  | 'interrupted'
  /** A `question` annotation the agent answered in the conversation without changing a file. */
  | 'answered'
  /** Sent from a different work line than the one the annotation is about: recorded, status unchanged. */
  | 'other_line';

/**
 * One time an annotation was sent to the agent. Recorded by the daemon when the
 * run that carries it starts (never by the browser) and completed when that run
 * ends. An annotation sent twice has two of these, newest first.
 */
export interface AnnotationSend {
  runId: string;
  conversationId: string | null;
  /** The user message that carried the annotation (jump target). */
  userMessageId: string | null;
  /** The run's assistant message (jump target for the result). */
  assistantMessageId: string | null;
  startedBy: { userId: string | null; name: string | null };
  /** The work line the fix landed on (GitLab projects); null elsewhere. */
  lineRef: string | null;
  sentAt: number;
  outcome: AnnotationSendOutcome | null;
  outcomeAt: number | null;
  /** Free-form reason for `failed` / `canceled` / `interrupted` (run error code). */
  outcomeReason: string | null;
  /** Project-history version the run produced (git sha). */
  versionId: string | null;
  /** The version before the run (the compare's "before" side). */
  baseVersionId: string | null;
  /** Files changed in `versionId` that concern the annotation's page (the page, its assets). */
  relatedFiles: string[];
  /** Whether the annotation's own page changed in `versionId`. */
  pageChanged: boolean | null;
  /** The page no longer exists under its path in `versionId` (renamed or deleted). */
  pageMissing: boolean;
}

/** The fix a reviewer is asked to check: the latest send that produced a version. */
export interface AnnotationResolution {
  runId: string;
  conversationId: string | null;
  assistantMessageId: string | null;
  versionId: string;
  baseVersionId: string | null;
  lineRef: string | null;
  relatedFiles: string[];
  pageChanged: boolean | null;
  /** The page was renamed or deleted in `versionId`: compare the version's whole change list. */
  pageMissing: boolean;
  /** `answered`: the agent replied in the conversation; there is no version to compare. */
  answeredInChat: boolean;
  resolvedAt: number;
}

export type AnnotationHistoryKind =
  | 'sent'
  | 'needs_review'
  | 'no_change'
  | 'failed'
  | 'canceled'
  | 'interrupted'
  | 'verified'
  | 'reopened'
  | 'resolved'
  | 'opened'
  | 'answered'
  | 'other_line';

/** One visible step in an annotation's history (sends, run outcomes, verify / reopen). */
export interface AnnotationHistoryEntry {
  kind: AnnotationHistoryKind;
  fromStatus: PreviewCommentStatus | null;
  toStatus: PreviewCommentStatus | null;
  actor: { memberId: string | null; userId: string | null; name: string | null };
  runId: string | null;
  versionId: string | null;
  note: string | null;
  at: number;
}

export interface AnnotationLifecycleSummary {
  sendCount: number;
  /** Every run the annotation was sent in, newest first (the run side of the back-link). */
  runIds: string[];
  latestSend: AnnotationSend | null;
  /** The fix to review now: only while the annotation is needs_review / resolved / verified and its latest send produced it. */
  resolution: AnnotationResolution | null;
  /** The most recent fix ever produced, current or superseded (shown as history when `resolution` is null). */
  lastFix: AnnotationResolution | null;
}

/** `GET /api/projects/:id/annotations/:commentId`. */
export interface AnnotationDetail {
  annotation: PreviewComment;
  /** Every send, newest first. */
  sends: AnnotationSend[];
  resolution: AnnotationResolution | null;
  lastFix: AnnotationResolution | null;
  /** Oldest first. */
  history: AnnotationHistoryEntry[];
}
export type AnnotationDetailResponse = AnnotationDetail;

/** Status filter of the project annotation list. `sent` = applying; `open` includes `reopened`. */
export type AnnotationStatusFilter =
  | 'open'
  | 'sent'
  | 'needs_review'
  | 'failed'
  | 'resolved'
  | 'verified'
  | 'unresolved'
  | 'all';
export const ANNOTATION_STATUS_FILTERS: readonly AnnotationStatusFilter[] = [
  'open', 'sent', 'needs_review', 'failed', 'resolved', 'verified', 'unresolved', 'all',
];

/** Does a comment match an annotation status filter? One rule for daemon, CLI and web. */
export function annotationMatchesStatusFilter(
  comment: { status: PreviewCommentStatus },
  filter: AnnotationStatusFilter,
): boolean {
  switch (filter) {
    case 'all': return true;
    case 'open': return comment.status === 'open' || comment.status === 'reopened';
    case 'sent': return comment.status === 'applying' || comment.status === 'attached';
    case 'needs_review': return comment.status === 'needs_review';
    case 'failed': return comment.status === 'failed';
    case 'resolved': return comment.status === 'resolved' || comment.status === 'verified';
    case 'verified': return comment.status === 'verified';
    case 'unresolved': return comment.status !== 'resolved' && comment.status !== 'verified';
  }
}

/** `GET /api/projects/:id/annotations`. */
export interface AnnotationListResponse {
  annotations: PreviewComment[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

/** One page's annotation counts (`GET /api/projects/:id/annotations/summary`). */
export interface AnnotationPageCounts {
  filePath: string;
  /** `open` + `reopened`. */
  open: number;
  /** Sent, its run still going (`applying`). */
  sent: number;
  needsReview: number;
  failed: number;
  /** `resolved` + `verified`. */
  resolved: number;
  verified: number;
}

/**
 * THE shared "still needs attention" predicate for review annotations: every
 * status except `resolved` / `verified` (open, reopened, sent, needs review,
 * failed). Use it — not `status !== 'resolved'` or `status === 'open'` — in
 * every feature that counts or lists unresolved annotations (requirements
 * confirm sheet, project outline page chips, design browser, panels).
 */
export function isAnnotationUnresolved(comment: { status: PreviewCommentStatus }): boolean {
  return !isPreviewCommentResolved(comment);
}

/** Which per-page counter a status adds to (`verified` also counts as resolved). */
export function annotationCountBuckets(status: PreviewCommentStatus | string): Array<keyof Omit<AnnotationPageCounts, 'filePath'>> {
  switch (status) {
    case 'applying': case 'attached': return ['sent'];
    case 'needs_review': return ['needsReview'];
    case 'failed': return ['failed'];
    case 'resolved': return ['resolved'];
    case 'verified': return ['resolved', 'verified'];
    default: return ['open'];
  }
}

/**
 * THE shared per-page aggregate: folds `(filePath, status, n)` rows (or one
 * row per annotation with `n` omitted) into page counts and totals. The daemon's
 * `/annotations/summary` uses it; any client holding a comment list can too.
 */
export function summarizeAnnotationPages(rows: ReadonlyArray<{ filePath: string; status: PreviewCommentStatus | string; n?: number }>): AnnotationSummaryResponse {
  const empty = (): Omit<AnnotationPageCounts, 'filePath'> => ({ open: 0, sent: 0, needsReview: 0, failed: 0, resolved: 0, verified: 0 });
  const pages = new Map<string, AnnotationPageCounts>();
  const totals = empty();
  for (const row of rows) {
    const page = pages.get(row.filePath) ?? { filePath: row.filePath, ...empty() };
    const n = row.n === undefined ? 1 : Number(row.n) || 0;
    for (const key of annotationCountBuckets(row.status)) { page[key] += n; totals[key] += n; }
    pages.set(row.filePath, page);
  }
  return { pages: [...pages.values()].sort((a, b) => a.filePath.localeCompare(b.filePath)), totals };
}

/** Unresolved annotations on a page (open + sent + needs review + failed). */
export function unresolvedAnnotationCount(counts: Omit<AnnotationPageCounts, 'filePath'>): number {
  return counts.open + counts.sent + counts.needsReview + counts.failed;
}

export interface AnnotationSummaryResponse {
  pages: AnnotationPageCounts[];
  totals: Omit<AnnotationPageCounts, 'filePath'>;
}

/** `POST /api/projects/:id/annotations/:commentId/{verify,reopen}`. */
export interface AnnotationReviewRequest {
  note?: string;
}
export interface AnnotationReviewResponse {
  annotation: PreviewComment;
}

export interface PreviewCommentUpsertRequest {
  /**
   * Existing comment id when editing a comment. Omit to create a new comment,
   * even if the same author comments on the same element again.
   */
  id?: string;
  target: PreviewCommentTarget;
  note: string;
  kind?: PreviewCommentKind;
  suggestion?: string;
  attachments?: PreviewCommentAttachment[];
  /**
   * Team collaboration: comment author's workspaceMemberId. Server-set from the request
   * identity (B token → member context); clients do not supply it.
   */
  authorMemberId?: string;
  /** F14e K5: the work line the comment is made on; defaults to the requester's current line. */
  ref?: string | null;
  /**
   * Set when commenting from a read-only view of another line (team version /
   * teammate). The daemon then stores the requester's own line as `ref`.
   */
  viewedRef?: string | null;
  viewedVersion?: string | null;
}

/**
 * Team collaboration: drift-ladder write-back. The anchoring engine reports where a
 * comment resolved this render so the resolved state persists across sessions
 * (see {@link PreviewCommentAnchorState}).
 */
export interface PreviewCommentAnchorUpdateRequest {
  anchorState: PreviewCommentAnchorState;
  /** Written back on a successful (anchored/reanchored) resolve; the `lost` ghost pin renders here. */
  lastGoodPosition?: PreviewCommentPosition;
  /** Optional: refresh the anchored content version. */
  anchoredVersion?: number;
}

export interface PreviewCommentStatusRequest {
  status: PreviewCommentStatus;
}

/**
 * PATCH .../comments/:commentId/reorder request. The client computes the
 * target `sortKey` itself (a midpoint between the dragged item's new
 * neighbors, or one past the current max/min at either end) and this route
 * simply persists it for the one dragged comment — no server-side move
 * semantics, no rewrite of any other row's `sortKey`.
 */
export interface PreviewCommentReorderRequest {
  sortKey: number;
}

export interface PreviewCommentResponse {
  comment: PreviewComment;
}

export interface PreviewCommentsResponse {
  comments: PreviewComment[];
}

export interface PreviewCommentDeleteResponse extends OkResponse {}
