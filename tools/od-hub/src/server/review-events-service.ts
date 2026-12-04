// F14f §5.2 — review events → targeted message-center rows + one
// `workspace-event { type:'review-changed' }`. The daemon reports after the
// GitLab call succeeded (best-effort, requester's control key); the hub resolves
// recipients from the workspace member mirror:
//   opened / updated       → members who can approve (GitLab Developer+), never
//                            the actor or the author
//   approved / changes_requested → the author (skipped when author = actor)
//   merged                 → the author and every approver the daemon names
//                            (`approverGitlabIds`, intersected with the mirror),
//                            never the actor; approvers get `audience:'approver'`
// One `messages` row per recipient (`type_name:'review'`,
// `message_key:'review:<projectId>:<iid>:<kind>[:<actorMemberId>]'`, idempotent within 60 s),
// plus the outbox event so an open daemon can refresh `/work` for members
// looking at other projects, plus a `review_event` audit row.
//
// Trust boundary: the rows land in teammates' inboxes as "X approved your
// work", so nothing in them is caller-authored free text. `actorName` is the
// principal's own directory row (never the body), `ctaUrl` is templated from
// the route's `:projectId` + `iid`, and `projectName` / `lineTitle` — labels the
// daemon reads from its own project record — are the only body strings kept:
// control characters stripped, capped at `LABEL_MAX` (they are echoed only in
// the templated sentences). The route accepts the user's control key only.
//
// Recipient resolution: the mirror carries each member's exact GitLab access
// level, so "may approve" is `gitlabAccessLevel ≥ 30` (Developer). The approver
// list is a caller-supplied hint; it can only narrow a merged notice to people
// already in this workspace, never widen it beyond the member mirror.

import { randomUUID } from 'node:crypto';

import { CollabServiceError } from './collab-service.js';
import type { Actor } from './resource-service.js';
import type { CreateMessageInput, HubStore, MessageRow, OutboxEventInput, SideEffects, WorkspaceMemberRow } from './store.js';

export const REVIEW_EVENT_KINDS = ['opened', 'updated', 'approved', 'changes_requested', 'merged'] as const;
export type ReviewEventKind = (typeof REVIEW_EVENT_KINDS)[number];
export const REVIEW_MESSAGE_DEDUPE_MS = 60_000;
/** Same shape the daemon's `isSafeId` accepts for project ids. */
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
/** Longest label echoed into a templated sentence. */
export const LABEL_MAX = 120;
/** GitLab Developer: the lowest level that may approve a review. */
export const REVIEWER_ACCESS_LEVEL = 30;
/** Most approver ids one merged report may name. */
export const APPROVERS_MAX = 50;
/** Body labels: control characters out, whitespace collapsed, capped. */
export function sanitizeLabel(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex
  const cleaned = v.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, LABEL_MAX).trim();
  return cleaned || fallback;
}
/**
 * Dedupe key. `approved` / `changes_requested` are attributed to a person, so
 * two reviewers inside the 60 s window are two rows (the second approver's
 * name must not vanish); `opened` / `updated` / `merged` describe the review
 * itself and stay one row per kind.
 */
export function reviewMessageKey(projectId: string, iid: number, kind: ReviewEventKind, actorMemberId: string): string {
  const base = `review:${projectId}:${iid}:${kind}`;
  return kind === 'approved' || kind === 'changes_requested' ? `${base}:${actorMemberId}` : base;
}
export const reviewRoute = (projectId: string, iid: number): string => `/projects/${encodeURIComponent(projectId)}/review/${iid}`;

export interface ReviewEventBody {
  iid: number;
  kind: ReviewEventKind;
  authorGitlabId: number;
  projectName: string;
  lineTitle: string;
  /** The review's own title; '' when the daemon did not send one. */
  reviewTitle: string;
  /** `merged` only: GitLab ids of the approvers proven for the merged head. */
  approverGitlabIds: number[];
}

export interface ReviewEventResult {
  recipients: string[];
  messages: MessageRow[];
}

/** Plain-language fallbacks for clients that do not render `payload` (the web renders `review.notify.*`). */
export function reviewMessageText(kind: ReviewEventKind, actorName: string, projectName: string, lineTitle: string, approver = false): { title: string; body: string; ctaLabel: string } {
  if (kind === 'merged' && approver) return { title: `${actorName} published work you reviewed`, body: `${lineTitle} is now the team version of ${projectName}.`, ctaLabel: 'Open team version' };
  switch (kind) {
    case 'opened': return { title: `${actorName} sent work for review`, body: `${lineTitle} in ${projectName} is waiting for a review.`, ctaLabel: 'Review' };
    case 'updated': return { title: `${actorName} updated a review`, body: `${lineTitle} in ${projectName} changed since you looked.`, ctaLabel: 'Review' };
    case 'approved': return { title: `${actorName} approved your work`, body: `${lineTitle} in ${projectName} was approved.`, ctaLabel: 'Open review' };
    case 'changes_requested': return { title: `${actorName} asked for changes`, body: `${lineTitle} in ${projectName} needs changes before it can be published.`, ctaLabel: 'Open review' };
    case 'merged': return { title: `${actorName} published your work`, body: `${lineTitle} is now the team version of ${projectName}.`, ctaLabel: 'Open team version' };
    default: return { title: 'Review update', body: '', ctaLabel: 'Open' };
  }
}

export function parseReviewEventBody(body: Record<string, unknown>): ReviewEventBody {
  const iid = Number(body.iid);
  if (!Number.isSafeInteger(iid) || iid <= 0) throw new CollabServiceError(400, 'review_iid_required');
  const kind = typeof body.kind === 'string' && (REVIEW_EVENT_KINDS as readonly string[]).includes(body.kind) ? (body.kind as ReviewEventKind) : null;
  if (!kind) throw new CollabServiceError(400, 'review_kind_invalid');
  const authorGitlabId = Number(body.authorGitlabId);
  if (!Number.isSafeInteger(authorGitlabId) || authorGitlabId < 0) throw new CollabServiceError(400, 'review_author_required');
  const approverGitlabIds = Array.isArray(body.approverGitlabIds)
    ? Array.from(new Set(body.approverGitlabIds.filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0))).slice(0, APPROVERS_MAX)
    : [];
  return {
    iid, kind, authorGitlabId,
    projectName: sanitizeLabel(body.projectName, 'a project'),
    lineTitle: sanitizeLabel(body.lineTitle, 'their work'),
    reviewTitle: sanitizeLabel(body.reviewTitle, ''),
    approverGitlabIds,
  };
}

export class ReviewEventsService {
  constructor(
    private readonly deps: {
      store: HubStore;
      now: () => Date;
      onOutbox: () => void;
    },
  ) {}

  /** `POST /api/v1/collab/projects/:projectId/review-events`. */
  async report(actor: Actor, projectId: string, rawBody: Record<string, unknown>): Promise<ReviewEventResult> {
    if (!PROJECT_ID_RE.test(projectId)) throw new CollabServiceError(404, 'project_not_found');
    const body = parseReviewEventBody(rawBody);
    const members = await this.deps.store.listMembers(actor.workspaceId);
    const users = new Map<string, { gitlabId: number | null }>();
    for (const m of members) {
      const u = await this.deps.store.getUser(m.userId);
      users.set(m.userId, { gitlabId: u?.gitlabId ?? null });
    }
    const author = members.find((m) => users.get(m.userId)?.gitlabId === body.authorGitlabId) ?? null;
    // Actor identity is the principal's own row — the body never names the actor.
    const actorUser = await this.deps.store.getUser(actor.userId);
    const actorName = sanitizeLabel(actor.membership.displayName ?? actorUser?.name, 'A teammate');
    const reviewUrl = reviewRoute(projectId, body.iid);
    const notActor = (m: WorkspaceMemberRow) => m.userId !== actor.userId;
    const authorTarget = author && notActor(author) ? [author] : [];
    let recipients: WorkspaceMemberRow[];
    const approverIds = new Set(body.approverGitlabIds);
    if (body.kind === 'opened' || body.kind === 'updated') {
      recipients = members.filter((m) => notActor(m) && m.userId !== author?.userId && m.gitlabAccessLevel >= REVIEWER_ACCESS_LEVEL);
    } else if (body.kind === 'merged') {
      const approvers = members.filter((m) => notActor(m) && m.userId !== author?.userId && approverIds.has(users.get(m.userId)?.gitlabId ?? -1));
      recipients = [...authorTarget, ...approvers];
    } else {
      recipients = authorTarget;
    }
    const at = this.deps.now().toISOString();
    const base = { kind: body.kind, projectId, projectName: body.projectName, lineTitle: body.lineTitle, ...(body.reviewTitle ? { reviewTitle: body.reviewTitle } : {}), actorName, iid: body.iid };
    const rows: CreateMessageInput[] = recipients.map((m) => {
      const audience = body.kind === 'merged' ? (m.userId === author?.userId ? 'author' : 'approver') : null;
      const text = reviewMessageText(body.kind, actorName, body.projectName, body.lineTitle, audience === 'approver');
      return {
        id: `msg_${randomUUID()}`,
        userId: m.userId,
        workspaceId: actor.workspaceId,
        messageKey: reviewMessageKey(projectId, body.iid, body.kind, actor.membership.memberId),
        typeName: 'review',
        title: text.title,
        body: text.body,
        ctaLabel: text.ctaLabel,
        ctaUrl: reviewUrl,
        payload: audience ? { ...base, audience } : base,
        publishedAt: at,
      };
    });
    const outbox: OutboxEventInput[] = [{
      workspaceId: actor.workspaceId,
      userId: null,
      topic: 'workspace',
      eventName: 'workspace-event',
      payload: { type: 'review-changed', projectId, iid: body.iid, kind: body.kind, workspaceId: actor.workspaceId, at },
    }];
    const effects: SideEffects = {
      outbox,
      audit: [{ actorUserId: actor.userId, actorMemberId: actor.membership.memberId, workspaceId: actor.workspaceId, action: 'review_event', target: `${projectId}!${body.iid}`, details: { kind: body.kind, recipients: recipients.length } }],
    };
    let messages: MessageRow[] = [];
    if (rows.length > 0) {
      messages = await this.deps.store.createMessages(rows, { dedupeMs: REVIEW_MESSAGE_DEDUPE_MS }, effects);
      if (messages.length === 0) return { recipients: recipients.map((m) => m.memberId), messages };
    } else {
      // Nobody to tell (author = actor); the workspace event still lets open daemons refresh.
      await this.deps.store.applyBatch({ outbox, audit: effects.audit });
    }
    this.deps.onOutbox();
    return { recipients: recipients.map((m) => m.memberId), messages };
  }
}

/** `MessageCenterMessage` wire shape (apps/web/src/message-center-client.ts). */
export function messageToWire(row: MessageRow): Record<string, unknown> {
  return {
    id: row.id,
    messageKey: row.messageKey,
    audienceType: 'targeted',
    typeName: row.typeName,
    title: row.title,
    body: row.body,
    ctaLabel: row.ctaLabel,
    ctaUrl: row.ctaUrl,
    publishedAt: row.publishedAt,
    readAt: row.readAt,
    ...(row.payload ? { payload: row.payload } : {}),
  };
}
