import type { PreviewComment, ProjectWorkResponse } from '@open-design/contracts';
import type { PreviewCommentRequestErrorKind } from '../providers/registry';
import type { Dict } from '../i18n/types';

type TranslateFn = (key: keyof Dict, vars?: Record<string, string | number>) => string;

/**
 * B10 / comments-follow-the-page: which lines' comments the panel shows.
 * `all` is the default — a comment is the whole team's discussion of the
 * page, wherever it was left — `current` narrows to comments about the line
 * the viewer is looking at, `team` to comments about the team version.
 */
export type CommentLineFilter = 'all' | 'current' | 'team';

/** Who owns which line, from the work listing the switcher already reads. */
export interface CommentLineContext {
  /** The team version's line (the repository's default branch). */
  teamRef: string;
  /** The viewer's own lines. */
  ownRefs: readonly string[];
  /** Line → its owner's display name (teammates and own). */
  ownerNames: Readonly<Record<string, string>>;
}

/**
 * What a reviewer was looking at when commenting from the read-only version
 * viewer. The daemon stores the comment on the reviewer's own line.
 */
export interface PreviewCommentViewedContext {
  viewedRef: string | null;
  viewedVersion: string | null;
}

/** Comment-panel state ProjectView owns and the side panel renders. */
export interface PreviewCommentsViewState {
  /** Why the last comment read failed, or null after a successful read. */
  error: PreviewCommentRequestErrorKind | null;
  lineFilter: CommentLineFilter;
  /** The line the viewer is looking at (GitLab-backed projects only); null hides the filter. */
  currentLine: string | null;
  onLineFilterChange: (next: CommentLineFilter) => void;
  /** Turns a line into "Team version" / "<name>'s work" / "Your work". */
  lines?: CommentLineContext;
}

const WORK_LINE_RE = /^od\/\d+-([a-z0-9._-]+)\/([a-z0-9][a-z0-9-]*)$/u;
const DEFAULT_TEAM_REF = 'main';

/**
 * A short, human label for a work line: `main` stays `main`, a member's line
 * `od/42-alice/landing` reads `alice/landing`. Unknown shapes pass through.
 */
export function commentLineLabel(ref: string): string {
  const match = WORK_LINE_RE.exec(ref);
  return match ? `${match[1]}/${match[2]}` : ref;
}

export function commentLineContext(work: ProjectWorkResponse | null | undefined): CommentLineContext {
  if (!work) return { teamRef: DEFAULT_TEAM_REF, ownRefs: [], ownerNames: {} };
  const ownerNames: Record<string, string> = {};
  for (const line of [...work.mine, ...work.teammates]) {
    if (line.owner?.displayName) ownerNames[line.ref] = line.owner.displayName;
  }
  return { teamRef: work.team.ref, ownRefs: work.mine.map((line) => line.ref), ownerNames };
}

/**
 * The line a comment is ABOUT: the line its author was viewing (a reviewer on
 * the team version or a teammate's line), else the line it was left on.
 * `null` for a legacy / single-user comment with no line.
 */
export function commentAboutLine(comment: Pick<PreviewComment, 'ref' | 'viewedRef'>): string | null {
  return comment.viewedRef || comment.ref || null;
}

export interface CommentLineBadge {
  kind: 'team' | 'mine' | 'teammate';
  /** Owner name for `teammate` (directory name, else the ref's user name). */
  name: string | null;
  /** The line's slug when it is not the owner's main line. */
  slug: string | null;
  /** The line the comment is about. */
  line: string;
  /** The author's own line, when they left it while viewing `line`. */
  leftOn: string | null;
}

export function commentLineBadge(
  comment: Pick<PreviewComment, 'ref' | 'viewedRef'>,
  context: CommentLineContext = commentLineContext(null),
): CommentLineBadge | null {
  const line = commentAboutLine(comment);
  if (!line) return null;
  const leftOn = comment.viewedRef && comment.ref && comment.ref !== line ? comment.ref : null;
  if (line === context.teamRef || line === DEFAULT_TEAM_REF) {
    return { kind: 'team', name: null, slug: null, line, leftOn };
  }
  const match = WORK_LINE_RE.exec(line);
  const slug = match && match[2] !== 'main' ? match[2]! : null;
  if (context.ownRefs.includes(line)) return { kind: 'mine', name: null, slug, line, leftOn };
  return { kind: 'teammate', name: context.ownerNames[line] ?? match?.[1] ?? line, slug, line, leftOn };
}

export function commentLineBadgeLabel(badge: CommentLineBadge, t: TranslateFn): string {
  const base = badge.kind === 'team'
    ? t('teamWork.teamVersion')
    : badge.kind === 'mine'
      ? t('teamWork.yourWork')
      : t('teamWork.someonesWork', { name: badge.name ?? badge.line });
  return badge.slug ? `${base} · ${badge.slug}` : base;
}

/** The badge's hover text: the raw line, and where it was written from. */
export function commentLineBadgeTitle(badge: CommentLineBadge, t: TranslateFn): string {
  return badge.leftOn
    ? t('chat.comments.lineBadgeViewedTitle', { line: badge.line, from: badge.leftOn })
    : t('chat.comments.lineBadgeTitle', { line: badge.line });
}

/** Narrow comments to the selected lines; `current` without a line keeps all. */
export function filterCommentsByLine<T extends Pick<PreviewComment, 'ref' | 'viewedRef'>>(
  comments: readonly T[],
  filter: CommentLineFilter,
  currentLine: string | null,
  context: CommentLineContext = commentLineContext(null),
): T[] {
  if (filter === 'team') return comments.filter((comment) => commentLineBadge(comment, context)?.kind === 'team');
  if (filter === 'current' && currentLine) return comments.filter((comment) => commentAboutLine(comment) === currentLine);
  return [...comments];
}

/** i18n key for a comment-read failure, shown in place of an empty list. */
export function commentLoadErrorKey(
  kind: PreviewCommentRequestErrorKind,
): 'chat.comments.loadForbidden' | 'chat.comments.loadUnavailable' | 'chat.comments.loadFailed' {
  if (kind === 'forbidden') return 'chat.comments.loadForbidden';
  if (kind === 'unavailable') return 'chat.comments.loadUnavailable';
  return 'chat.comments.loadFailed';
}

/**
 * The failure kind of a rejected comment request. Duck-typed on purpose so a
 * caller does not depend on the error class's identity (module mocks, realms).
 */
export function commentRequestErrorKind(error: unknown): PreviewCommentRequestErrorKind {
  const kind = error && typeof error === 'object' ? (error as { kind?: unknown }).kind : undefined;
  return kind === 'forbidden' || kind === 'unavailable' ? kind : 'failed';
}
