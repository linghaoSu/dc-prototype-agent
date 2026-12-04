/**
 * Pure view rules for the annotation lifecycle (comment panel, project 批注
 * list, run strip). The component files only draw what these return.
 */
import type {
  AnnotationStatusFilter,
  PreviewComment,
  PreviewCommentStatus,
} from '@open-design/contracts';
import { annotationMatchesStatusFilter } from '@open-design/contracts';

export type AnnotationStatusTone = 'neutral' | 'progress' | 'attention' | 'danger' | 'success';

export function annotationStatusTone(status: PreviewCommentStatus): AnnotationStatusTone {
  switch (status) {
    case 'applying':
    case 'attached':
      return 'progress';
    case 'needs_review':
      return 'attention';
    case 'failed':
      return 'danger';
    case 'resolved':
    case 'verified':
      return 'success';
    default:
      return 'neutral';
  }
}

/** Which review buttons a status offers (permission is the caller's `canReview`). */
export function annotationReviewActions(status: PreviewCommentStatus): { verify: boolean; reopen: boolean } {
  return {
    verify: status === 'needs_review' || status === 'resolved' || status === 'failed',
    reopen: status === 'needs_review' || status === 'resolved' || status === 'verified' || status === 'failed',
  };
}

/** The panel's lifecycle filter for the open tab. */
export type CommentPanelStatusFilter = Extract<AnnotationStatusFilter, 'unresolved' | 'open' | 'sent' | 'needs_review' | 'failed'>;
export const COMMENT_PANEL_STATUS_FILTERS: readonly CommentPanelStatusFilter[] = ['unresolved', 'open', 'sent', 'needs_review', 'failed'];

export interface AnnotationListFilter {
  status: AnnotationStatusFilter;
  mine: boolean;
  /** Project-relative page, or null for every page. */
  file: string | null;
}

/**
 * Filters a comment list the same way the daemon's `/annotations` route does
 * (status filter, own annotations, one page). `myMemberId` null with `mine`
 * keeps nothing but legacy author-less rows the viewer created locally.
 */
export function filterAnnotations<T extends Pick<PreviewComment, 'status' | 'authorMemberId' | 'filePath'>>(
  comments: readonly T[],
  filter: AnnotationListFilter,
  myMemberId: string | null,
): T[] {
  return comments.filter((comment) =>
    annotationMatchesStatusFilter(comment, filter.status)
    && (!filter.mine || (myMemberId !== null && comment.authorMemberId === myMemberId))
    && (!filter.file || comment.filePath === filter.file));
}

/** Annotations grouped by page, pages in path order, newest annotation first within a page. */
export function groupAnnotationsByPage<T extends Pick<PreviewComment, 'filePath' | 'createdAt'>>(comments: readonly T[]): Array<{ filePath: string; annotations: T[] }> {
  const groups = new Map<string, T[]>();
  for (const comment of comments) {
    const list = groups.get(comment.filePath) ?? [];
    list.push(comment);
    groups.set(comment.filePath, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([filePath, annotations]) => ({ filePath, annotations: [...annotations].sort((a, b) => b.createdAt - a.createdAt) }));
}

/** Where a conversation jump lands: the result message if known, else the message that carried the annotation. */
export function annotationJumpTarget(comment: Pick<PreviewComment, 'lifecycle'>): { conversationId: string; messageId: string | null } | null {
  const resolution = comment.lifecycle?.resolution ?? null;
  const send = comment.lifecycle?.latestSend ?? null;
  const conversationId = resolution?.conversationId ?? send?.conversationId ?? null;
  if (!conversationId) return null;
  return { conversationId, messageId: resolution?.assistantMessageId ?? send?.assistantMessageId ?? send?.userMessageId ?? null };
}

/**
 * The compare pair for "查看修改", or null when the fix has no "before"
 * version (or was an answer in the conversation). When the page left its path
 * in that version (renamed / deleted) `path` is null: the compare opens on the
 * version's whole change list instead of a page that no longer exists there.
 */
export function annotationComparePair(comment: Pick<PreviewComment, 'lifecycle' | 'filePath'>): { from: string; to: string; path: string | null } | null {
  const resolution = comment.lifecycle?.resolution ?? null;
  if (!resolution?.baseVersionId || resolution.answeredInChat) return null;
  return { from: resolution.baseVersionId, to: resolution.versionId, path: resolution.pageMissing ? null : comment.filePath };
}
