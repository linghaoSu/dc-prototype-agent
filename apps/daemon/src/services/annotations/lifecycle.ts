/**
 * Annotation lifecycle (part 1) — the daemon, not the browser, owns what
 * happens to a review annotation once it is sent to the agent.
 *
 * - A send is recorded when the run that carries the annotation STARTS
 *   (`recordRunAnnotationSends`, called from `internalRunCreation.start`), so
 *   the run knows exactly which annotation ids it carries and the annotation
 *   knows every conversation/run it was sent in.
 * - The run's END (`applyRunAnnotationOutcome`, called from the run
 *   service's `onTerminal`, live or after a restart) completes the send with
 *   the version it produced and moves the annotation on.
 * - `sweepAnnotationSends` repairs anything a crash left behind, so nothing
 *   stays `applying` after a restart or a closed tab.
 * - `reviewAnnotation` is verify / reopen with a visible history entry.
 *
 * Tables: `preview_comment_sends`, `preview_comment_events`
 * (`ANNOTATION_LIFECYCLE_SCHEMA_SQL` in db.ts). Design note:
 * annotation-lifecycle-design.md in the session notes.
 */
import type Database from 'better-sqlite3';
import type {
  AnnotationDetail,
  AnnotationHistoryEntry,
  AnnotationHistoryKind,
  AnnotationLifecycleSummary,
  AnnotationPageCounts,
  AnnotationResolution,
  AnnotationSend,
  AnnotationSendOutcome,
  AnnotationSummaryResponse,
  PreviewComment,
  PreviewCommentStatus,
} from '@open-design/contracts';
import { summarizeAnnotationPages } from '@open-design/contracts';
import { getProjectPreviewComment } from '../../db.js';

type Db = Database.Database;
type Row = Record<string, any>;

/** The slice of a Run this module reads. */
export interface AnnotationRunLike {
  id: string;
  projectId: string | null;
  conversationId: string | null;
  assistantMessageId?: string | null;
  userMessageId?: string | null;
  status?: string;
  errorCode?: string | null;
  failureCategory?: string | null;
  terminalRecoveryReason?: string | null;
  historyVersionId?: string | null;
  historyParentVersionId?: string | null;
  historyChanges?: Array<{ path: string; status: 'A' | 'M' | 'D' }> | null;
  /** OD Next: the continuation that carries this run's sends on (set before this run ends). */
  annotationContinuationRunId?: string | null;
  annotationIds?: string[];
}

export interface AnnotationActorLike {
  hubUserId?: string | null;
  displayName?: string | null;
  username?: string | null;
}

/** Statuses a send may take an annotation from. Closed ones (resolved / verified) are refused: reopen first. */
const SENDABLE_FROM: ReadonlySet<string> = new Set(['open', 'reopened', 'failed', 'needs_review', 'attached', 'applying']);
const CLOSED: ReadonlySet<string> = new Set(['resolved', 'verified']);

/**
 * The review transition table (design note §2, one source for code and doc):
 * | action  | from                                   | to       |
 * | verify  | needs_review, resolved, failed         | verified |
 * | reopen  | needs_review, resolved, verified, failed | reopened |
 * | resolve | open, reopened, needs_review, failed   | resolved |
 * | open    | needs_review, resolved, verified, failed | open   | (legacy PATCH reopen)
 * Nothing moves while `applying`: the agent is still on it.
 */
const VERIFIABLE_FROM: ReadonlySet<string> = new Set(['needs_review', 'resolved', 'failed']);
const REOPENABLE_FROM: ReadonlySet<string> = new Set(['needs_review', 'resolved', 'verified', 'failed']);
const RESOLVABLE_FROM: ReadonlySet<string> = new Set(['open', 'reopened', 'needs_review', 'failed']);

/** Legacy browser-driven `applying` rows with no pending send are released after this long. */
export const LEGACY_APPLYING_STALE_MS = 30 * 60 * 1000;
/** At most this many legacy rows are released (and relayed) per sweep pass. */
export const LEGACY_RELEASE_BATCH = 100;
/** The team version's line; an annotation about it may be fixed on any own line. */
export const TEAM_LINE_REF = 'main';

const PAGE_RE = /\.(html?|md|markdown)$/iu;

/**
 * Files a version changed that concern an annotation's page: the page itself
 * and the non-page assets (styles, scripts, images, fonts, data) the version
 * changed alongside it. Other pages are not related.
 */
export function relatedFilesForAnnotation(
  filePath: string,
  changes: ReadonlyArray<{ path: string; status: 'A' | 'M' | 'D' }> | null | undefined,
): { relatedFiles: string[]; pageChanged: boolean | null; pageMissing: boolean } {
  if (!Array.isArray(changes)) return { relatedFiles: [], pageChanged: null, pageMissing: false };
  const related: string[] = [];
  let pageChanged = false;
  let pageMissing = false;
  const addedPages: string[] = [];
  for (const change of changes) {
    if (!change || typeof change.path !== 'string' || !change.path) continue;
    if (change.path === filePath) {
      pageChanged = true;
      if (change.status === 'D') pageMissing = true;
      related.push(change.path);
      continue;
    }
    if (!PAGE_RE.test(change.path)) related.push(change.path);
    else if (change.status === 'A') addedPages.push(change.path);
  }
  // The page left its path in this version. Git records no rename, so a lone
  // page added alongside is named as the likely new home; the reviewer also
  // gets the version's whole change list.
  if (pageMissing && addedPages.length === 1) related.push(addedPages[0]!);
  return { relatedFiles: related.slice(0, 50), pageChanged, pageMissing };
}

/**
 * How a run's end settles the annotations it carried. One rule:
 * succeeded + version → needs_review; succeeded without a version → back to
 * open (no_change); failed → failed (resend); canceled → open; a run the
 * daemon lost on restart → open (interrupted).
 */
export function annotationOutcomeForRun(
  run: Pick<AnnotationRunLike, 'status' | 'historyVersionId' | 'terminalRecoveryReason' | 'errorCode'>,
  kind?: string | null,
): {
  outcome: AnnotationSendOutcome;
  toStatus: PreviewCommentStatus;
  reason: string | null;
} | null {
  if (run.status === 'succeeded') {
    if (typeof run.historyVersionId === 'string' && run.historyVersionId) return { outcome: 'needs_review', toStatus: 'needs_review', reason: null };
    // A question is answered in the conversation; the reviewer checks the reply.
    if (kind === 'question') return { outcome: 'answered', toStatus: 'needs_review', reason: 'answered_in_chat' };
    return { outcome: 'no_change', toStatus: 'open', reason: 'no_change' };
  }
  if (run.status === 'canceled') return { outcome: 'canceled', toStatus: 'open', reason: 'canceled' };
  if (run.status === 'failed') {
    if (run.terminalRecoveryReason === 'daemon_restart') return { outcome: 'interrupted', toStatus: 'open', reason: 'daemon_restart' };
    return { outcome: 'failed', toStatus: 'failed', reason: typeof run.errorCode === 'string' && run.errorCode ? run.errorCode : 'run_failed' };
  }
  return null;
}

interface CommentRow {
  id: string;
  status: string;
  filePath: string;
  authorMemberId: string | null;
  kind: string | null;
  /** The line the annotation is about: the viewed line, else the line it was left on. */
  aboutRef: string | null;
}

function readCommentRow(db: Db, projectId: string, commentId: string): CommentRow | null {
  const row = db.prepare(
    `SELECT id, status, file_path AS filePath, author_member_id AS authorMemberId, kind, ref, viewed_ref AS viewedRef
       FROM preview_comments WHERE id = ? AND project_id = ?`,
  ).get(commentId, projectId) as Row | undefined;
  return row
    ? { id: row.id, status: row.status, filePath: row.filePath, authorMemberId: row.authorMemberId ?? null, kind: row.kind ?? null, aboutRef: row.viewedRef ?? row.ref ?? null }
    : null;
}

/**
 * May a run on `runLine` fix an annotation about `aboutRef`? Yes on the same
 * line, for an annotation about the team version (fixed on an own line, then
 * merged), and wherever either side has no line (single-user / legacy rows).
 */
export function annotationLineMatches(aboutRef: string | null, runLine: string | null, teamRef: string = TEAM_LINE_REF): boolean {
  if (!aboutRef || !runLine) return true;
  return aboutRef === runLine || aboutRef === teamRef;
}

function setStatus(db: Db, projectId: string, commentId: string, status: PreviewCommentStatus, at: number): void {
  db.prepare(`UPDATE preview_comments SET status = ?, updated_at = ? WHERE id = ? AND project_id = ?`)
    .run(status, at, commentId, projectId);
}

interface EventInput {
  commentId: string;
  projectId: string;
  kind: AnnotationHistoryKind;
  fromStatus: string | null;
  toStatus: string | null;
  actorMemberId?: string | null;
  actorUserId?: string | null;
  actorName?: string | null;
  runId?: string | null;
  versionId?: string | null;
  note?: string | null;
  at: number;
}

export function appendAnnotationEvent(db: Db, input: EventInput): void {
  db.prepare(
    `INSERT INTO preview_comment_events
       (comment_id, project_id, kind, from_status, to_status, actor_member_id, actor_user_id, actor_name, run_id, version_id, note, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.commentId,
    input.projectId,
    input.kind,
    input.fromStatus,
    input.toStatus,
    input.actorMemberId ?? null,
    input.actorUserId ?? null,
    input.actorName ?? null,
    input.runId ?? null,
    input.versionId ?? null,
    input.note ? input.note.slice(0, 2000) : null,
    input.at,
  );
}

/** The saved-comment ids a run request carries (board batches and visual marks are not annotations). */
export function annotationIdsFromRunBody(body: unknown): string[] {
  const list = (body as { commentAttachments?: unknown } | null | undefined)?.commentAttachments;
  if (!Array.isArray(list)) return [];
  const ids = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { id?: unknown; source?: unknown };
    if (record.source === 'board-batch') continue;
    if (typeof record.id !== 'string' || !record.id.trim() || record.id.length > 200) continue;
    ids.add(record.id.trim());
  }
  return [...ids].slice(0, 100);
}

export interface RecordRunSendsInput {
  run: AnnotationRunLike;
  body: unknown;
  actor: AnnotationActorLike | null;
  /** The work line the run writes (GitLab projects); null elsewhere. */
  lineRef: string | null;
  /** The team version's line on this project (default `main`). */
  teamRef?: string;
  now?: number;
}

export interface RecordRunSendsResult {
  changed: PreviewComment[];
  /** Carried but not sent: closed annotations (reopen first). */
  refusedClosed: string[];
  /** Recorded without a status change: the run writes another line than the annotation is about. */
  otherLine: string[];
}

/**
 * Called once per run start (and again on a resume). Records a send for every
 * annotation of the run's project the request carries and moves it to
 * `applying`. Rules:
 * - ids that are not annotations of this project are ignored;
 * - a resolved / verified annotation is not sent (reopen it first);
 * - an annotation about another work line is recorded as `other_line`, its
 *   status untouched (the fix would land somewhere the reviewer is not looking);
 * - a send this run already carries (a resume, or one an OD Next source run
 *   handed to this continuation) is re-armed, never duplicated — so a resume
 *   whose body has no attachments still carries its earlier sends.
 */
export function recordRunAnnotationSends(db: Db, input: RecordRunSendsInput): RecordRunSendsResult {
  const result: RecordRunSendsResult = { changed: [], refusedClosed: [], otherLine: [] };
  const { run } = input;
  if (!run?.id || !run.projectId) return result;
  const projectId = run.projectId;
  const carried = (db.prepare(
    `SELECT id, comment_id AS commentId, outcome FROM preview_comment_sends WHERE run_id = ? AND project_id = ?`,
  ).all(run.id, projectId) as Row[]);
  const carriedById = new Map(carried.map((row) => [row.commentId as string, row]));
  const ids = [...new Set([...annotationIdsFromRunBody(input.body), ...carriedById.keys()])];
  if (ids.length === 0) return result;
  const at = input.now ?? Date.now();
  const changed: string[] = [];
  const recorded: string[] = [];
  // The run object carries no user-message id; the request body does. Read it
  // here so every caller records the jump target, not only the service wrapper.
  const bodyUserMessageId = (input.body as { userMessageId?: unknown } | null | undefined)?.userMessageId;
  const userMessageId = run.userMessageId
    ?? (typeof bodyUserMessageId === 'string' && bodyUserMessageId ? bodyUserMessageId : null);
  const startedByName = input.actor?.displayName || input.actor?.username || null;
  db.transaction(() => {
    for (const commentId of ids) {
      const comment = readCommentRow(db, projectId, commentId);
      if (!comment) continue;
      const existing = carriedById.get(commentId);
      if (existing && existing.outcome === null) {
        // Already pending on this run (handed over by the source run, or a
        // duplicate start): one send, nothing new to record.
        recorded.push(commentId);
        continue;
      }
      if (CLOSED.has(comment.status)) {
        result.refusedClosed.push(commentId);
        continue;
      }
      const sameLine = annotationLineMatches(comment.aboutRef, input.lineRef, input.teamRef);
      recorded.push(commentId);
      if (existing) {
        db.prepare(
          `UPDATE preview_comment_sends
              SET outcome = NULL, outcome_reason = NULL, outcome_at = NULL, sent_at = ?
            WHERE id = ?`,
        ).run(at, existing.id);
      } else {
        db.prepare(
          `INSERT INTO preview_comment_sends
             (id, comment_id, project_id, run_id, conversation_id, user_message_id, assistant_message_id,
              started_by_user_id, started_by_name, line_ref, sent_at, outcome, outcome_reason, outcome_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `${run.id}:${commentId}`,
          commentId,
          projectId,
          run.id,
          run.conversationId ?? null,
          userMessageId,
          run.assistantMessageId ?? null,
          input.actor?.hubUserId ?? null,
          startedByName,
          input.lineRef,
          at,
          sameLine ? null : 'other_line',
          sameLine ? null : `about ${comment.aboutRef}`,
          sameLine ? null : at,
        );
      }
      if (!sameLine) {
        result.otherLine.push(commentId);
        appendAnnotationEvent(db, {
          commentId, projectId, kind: 'other_line', fromStatus: comment.status, toStatus: comment.status,
          actorUserId: input.actor?.hubUserId ?? null, actorName: startedByName, runId: run.id,
          note: `run on ${input.lineRef}; annotation about ${comment.aboutRef}`, at,
        });
        continue;
      }
      const moves = SENDABLE_FROM.has(comment.status) && comment.status !== 'applying';
      if (moves) {
        setStatus(db, projectId, commentId, 'applying', at);
        changed.push(commentId);
      }
      appendAnnotationEvent(db, {
        commentId,
        projectId,
        kind: 'sent',
        fromStatus: comment.status,
        toStatus: moves ? 'applying' : comment.status,
        actorUserId: input.actor?.hubUserId ?? null,
        actorName: startedByName,
        runId: run.id,
        note: existing ? 'resumed' : null,
        at,
      });
    }
  })();
  run.annotationIds = recorded;
  result.changed = changed.map((id) => loadAnnotation(db, projectId, id)).filter((c): c is PreviewComment => Boolean(c));
  return result;
}

function mergeLists(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])].slice(0, 50);
}

/**
 * Settles the sends of one terminal run. Idempotent: only pending send rows of
 * this run are touched, so a second call (live + hydrated) is a no-op. The
 * annotation's status moves only when it is still `applying` and this run is
 * its latest send — a later send supersedes an earlier run.
 *
 * OD Next: a source run that ends successfully with a continuation queued
 * (`annotationContinuationRunId`) hands its pending sends to the continuation
 * instead — the version it made rides along — so the chain is ONE send,
 * settled when the last run ends.
 */
export function applyRunAnnotationOutcome(db: Db, run: AnnotationRunLike, now?: number): PreviewComment[] {
  if (!run?.id || !run.projectId) return [];
  if (!run.status || !['succeeded', 'failed', 'canceled'].includes(run.status)) return [];
  const pending = db.prepare(
    `SELECT id, comment_id AS commentId, version_id AS versionId, base_version_id AS baseVersionId,
            related_files_json AS relatedFilesJson, page_changed AS pageChanged, page_missing AS pageMissing
       FROM preview_comment_sends WHERE run_id = ? AND project_id = ? AND outcome IS NULL`,
  ).all(run.id, run.projectId) as Row[];
  if (pending.length === 0) return [];
  const at = now ?? Date.now();
  const projectId = run.projectId;
  const changed: string[] = [];
  const runVersion = typeof run.historyVersionId === 'string' && run.historyVersionId ? run.historyVersionId : null;
  db.transaction(() => {
    for (const send of pending) {
      const comment = readCommentRow(db, projectId, send.commentId);
      const related = comment && runVersion
        ? relatedFilesForAnnotation(comment.filePath, run.historyChanges ?? null)
        : { relatedFiles: [] as string[], pageChanged: null as boolean | null, pageMissing: false };
      // Accumulate across a continuation chain: the first base, the latest version.
      const versionId = runVersion ?? send.versionId ?? null;
      const baseVersionId = send.versionId ? send.baseVersionId ?? null : runVersion ? run.historyParentVersionId ?? null : send.baseVersionId ?? null;
      const relatedFiles = mergeLists(parseList(send.relatedFilesJson), related.relatedFiles);
      const pageChanged = related.pageChanged === true || send.pageChanged === 1 ? true : related.pageChanged === false || send.pageChanged === 0 ? false : null;
      const pageMissing = runVersion ? related.pageMissing : send.pageMissing === 1;
      if (run.status === 'succeeded' && run.annotationContinuationRunId) {
        db.prepare(
          `UPDATE preview_comment_sends
              SET run_id = ?, version_id = ?, base_version_id = ?, related_files_json = ?, page_changed = ?, page_missing = ?
            WHERE id = ? AND outcome IS NULL`,
        ).run(
          run.annotationContinuationRunId,
          versionId,
          baseVersionId,
          relatedFiles.length > 0 ? JSON.stringify(relatedFiles) : null,
          pageChanged === null ? null : pageChanged ? 1 : 0,
          pageMissing ? 1 : 0,
          send.id,
        );
        continue;
      }
      const decision = annotationOutcomeForRun({ ...run, historyVersionId: versionId }, comment?.kind ?? null);
      if (!decision) continue;
      const fixed = decision.outcome === 'needs_review';
      db.prepare(
        `UPDATE preview_comment_sends
            SET outcome = ?, outcome_reason = ?, outcome_at = ?, version_id = ?, base_version_id = ?,
                related_files_json = ?, page_changed = ?, page_missing = ?
          WHERE id = ? AND outcome IS NULL`,
      ).run(
        decision.outcome,
        decision.reason,
        at,
        fixed ? versionId : null,
        fixed ? baseVersionId : null,
        fixed && relatedFiles.length > 0 ? JSON.stringify(relatedFiles) : null,
        fixed && pageChanged !== null ? (pageChanged ? 1 : 0) : null,
        fixed && pageMissing ? 1 : 0,
        send.id,
      );
      if (!comment) continue;
      const latest = db.prepare(
        `SELECT run_id AS runId FROM preview_comment_sends
          WHERE comment_id = ? AND project_id = ? AND (outcome IS NULL OR outcome != 'other_line')
          ORDER BY sent_at DESC, rowid DESC LIMIT 1`,
      ).get(send.commentId, projectId) as Row | undefined;
      const moves = comment.status === 'applying' && latest?.runId === run.id;
      if (moves) {
        setStatus(db, projectId, send.commentId, decision.toStatus, at);
        changed.push(send.commentId);
      }
      appendAnnotationEvent(db, {
        commentId: send.commentId,
        projectId,
        kind: decision.outcome,
        fromStatus: comment.status,
        toStatus: moves ? decision.toStatus : comment.status,
        runId: run.id,
        versionId: fixed ? versionId : null,
        note: decision.reason,
        at,
      });
    }
  })();
  return changed.map((id) => loadAnnotation(db, projectId, id)).filter((c): c is PreviewComment => Boolean(c));
}

export interface SweepDeps {
  /** The run registry's `get` (hydrates a durable run; a hydrated terminal run fires `onTerminal`). */
  getRun: (runId: string) => AnnotationRunLike | null;
  isTerminal: (status: string) => boolean;
  now?: number;
  legacyStaleMs?: number;
  /** Legacy rows released (and relayed) per pass; the next pass takes the rest. */
  legacyBatch?: number;
}

export interface SweepResult {
  settled: number;
  interrupted: number;
  legacyReleased: number;
  changed: PreviewComment[];
}

/**
 * Repairs what a crash or a closed tab left behind. Pending sends whose run is
 * terminal are settled from the run; sends whose run the daemon no longer knows
 * are `interrupted` (annotation back to open); legacy browser-driven `applying`
 * rows with no pending send are released after `legacyStaleMs`.
 */
export function sweepAnnotationSends(db: Db, deps: SweepDeps): SweepResult {
  const now = deps.now ?? Date.now();
  const result: SweepResult = { settled: 0, interrupted: 0, legacyReleased: 0, changed: [] };
  const pending = db.prepare(
    `SELECT DISTINCT run_id AS runId, project_id AS projectId FROM preview_comment_sends WHERE outcome IS NULL ORDER BY sent_at ASC LIMIT 500`,
  ).all() as Row[];
  for (const row of pending) {
    let run: AnnotationRunLike | null = null;
    try { run = deps.getRun(row.runId); } catch { run = null; }
    if (run && typeof run.status === 'string' && !deps.isTerminal(run.status)) continue;
    if (run) {
      // `getRun` may already have settled it through `onTerminal`; this is then a no-op.
      result.changed.push(...applyRunAnnotationOutcome(db, { ...run, projectId: row.projectId }, now));
      result.settled += 1;
      continue;
    }
    result.changed.push(...applyRunAnnotationOutcome(db, {
      id: row.runId,
      projectId: row.projectId,
      conversationId: null,
      status: 'failed',
      terminalRecoveryReason: 'daemon_restart',
    }, now));
    result.interrupted += 1;
  }
  const staleBefore = now - (deps.legacyStaleMs ?? LEGACY_APPLYING_STALE_MS);
  const legacy = db.prepare(
    `SELECT c.id, c.project_id AS projectId
       FROM preview_comments c
      WHERE c.status = 'applying' AND c.updated_at < ?
        AND NOT EXISTS (SELECT 1 FROM preview_comment_sends s WHERE s.comment_id = c.id AND s.outcome IS NULL)
      ORDER BY c.updated_at ASC
      LIMIT ?`,
  ).all(staleBefore, deps.legacyBatch ?? LEGACY_RELEASE_BATCH) as Row[];
  if (legacy.length > 0) {
    db.transaction(() => {
      for (const row of legacy) {
        setStatus(db, row.projectId, row.id, 'open', now);
        appendAnnotationEvent(db, { commentId: row.id, projectId: row.projectId, kind: 'interrupted', fromStatus: 'applying', toStatus: 'open', note: 'stale_applying', at: now });
      }
    })();
    for (const row of legacy) {
      const comment = loadAnnotation(db, row.projectId, row.id);
      if (comment) result.changed.push(comment);
    }
    result.legacyReleased = legacy.length;
  }
  return result;
}

// ---------- reads ----------

function parseList(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function toSend(row: Row): AnnotationSend {
  return {
    runId: row.runId,
    conversationId: row.conversationId ?? null,
    userMessageId: row.userMessageId ?? null,
    assistantMessageId: row.assistantMessageId ?? null,
    startedBy: { userId: row.startedByUserId ?? null, name: row.startedByName ?? null },
    lineRef: row.lineRef ?? null,
    sentAt: row.sentAt,
    outcome: (row.outcome ?? null) as AnnotationSendOutcome | null,
    outcomeAt: row.outcomeAt ?? null,
    outcomeReason: row.outcomeReason ?? null,
    versionId: row.versionId ?? null,
    baseVersionId: row.baseVersionId ?? null,
    relatedFiles: parseList(row.relatedFilesJson),
    pageChanged: row.pageChanged === null || row.pageChanged === undefined ? null : row.pageChanged === 1,
    pageMissing: row.pageMissing === 1,
  };
}

const SEND_COLUMNS = `comment_id AS commentId, run_id AS runId, conversation_id AS conversationId,
  user_message_id AS userMessageId, assistant_message_id AS assistantMessageId,
  started_by_user_id AS startedByUserId, started_by_name AS startedByName, line_ref AS lineRef,
  sent_at AS sentAt, outcome, outcome_reason AS outcomeReason, outcome_at AS outcomeAt,
  version_id AS versionId, base_version_id AS baseVersionId, related_files_json AS relatedFilesJson,
  page_changed AS pageChanged, page_missing AS pageMissing`;

export function listAnnotationSends(db: Db, projectId: string, commentId: string): AnnotationSend[] {
  return (db.prepare(
    `SELECT ${SEND_COLUMNS} FROM preview_comment_sends WHERE project_id = ? AND comment_id = ? ORDER BY sent_at DESC, rowid DESC`,
  ).all(projectId, commentId) as Row[]).map(toSend);
}

function toResolution(send: AnnotationSend): AnnotationResolution {
  return {
    runId: send.runId,
    conversationId: send.conversationId,
    assistantMessageId: send.assistantMessageId,
    versionId: send.versionId ?? '',
    baseVersionId: send.baseVersionId,
    lineRef: send.lineRef,
    relatedFiles: send.relatedFiles,
    pageChanged: send.pageChanged,
    pageMissing: send.pageMissing,
    answeredInChat: send.outcome === 'answered',
    resolvedAt: send.outcomeAt ?? send.sentAt,
  };
}

const FIX_OUTCOMES: ReadonlySet<string> = new Set(['needs_review', 'answered']);
const REVIEWABLE_STATUSES: ReadonlySet<string> = new Set(['needs_review', 'resolved', 'verified']);

/** The most recent fix ever produced (a version, or an answer in the conversation), current or not. */
export function lastFixFromSends(sends: readonly AnnotationSend[]): AnnotationResolution | null {
  const send = sends.find((s) => s.outcome !== null && FIX_OUTCOMES.has(s.outcome));
  return send ? toResolution(send) : null;
}

/**
 * The fix a reviewer checks NOW: the latest settled send produced it and the
 * annotation is still in a reviewable state. After a reopen or a later failed
 * send it is history (`lastFix`), never presented as current.
 */
export function resolutionFromSends(sends: readonly AnnotationSend[], status: string): AnnotationResolution | null {
  if (!REVIEWABLE_STATUSES.has(status)) return null;
  const latestSettled = sends.find((s) => s.outcome !== null && s.outcome !== 'other_line');
  if (!latestSettled || !latestSettled.outcome || !FIX_OUTCOMES.has(latestSettled.outcome)) return null;
  return toResolution(latestSettled);
}

const IN_CHUNK = 400;

/**
 * Adds `lifecycle` to the listed comments. Reads only those comments' send
 * rows (chunked `IN` lists), never the whole project's.
 */
export function withAnnotationLifecycle<T extends PreviewComment>(db: Db, projectId: string, comments: T[]): T[] {
  if (comments.length === 0) return comments;
  const byComment = new Map<string, AnnotationSend[]>();
  const ids = comments.map((comment) => comment.id);
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const chunk = ids.slice(i, i + IN_CHUNK);
    const rows = db.prepare(
      `SELECT ${SEND_COLUMNS} FROM preview_comment_sends
        WHERE project_id = ? AND comment_id IN (${chunk.map(() => '?').join(',')})
        ORDER BY sent_at DESC, rowid DESC`,
    ).all(projectId, ...chunk) as Row[];
    for (const row of rows) {
      const list = byComment.get(row.commentId) ?? [];
      list.push(toSend(row));
      byComment.set(row.commentId, list);
    }
  }
  if (byComment.size === 0) return comments;
  return comments.map((comment) => {
    const sends = byComment.get(comment.id);
    if (!sends) return comment;
    const lifecycle: AnnotationLifecycleSummary = {
      sendCount: sends.length,
      runIds: sends.map((send) => send.runId),
      latestSend: sends[0] ?? null,
      resolution: resolutionFromSends(sends, comment.status),
      lastFix: lastFixFromSends(sends),
    };
    return { ...comment, lifecycle };
  });
}

/**
 * History in the order it was written (the autoincrement id): `at` is a
 * timestamp a caller may supply and two steps can share a millisecond, so it
 * never decides the order.
 */
export function listAnnotationHistory(db: Db, projectId: string, commentId: string): AnnotationHistoryEntry[] {
  return (db.prepare(
    `SELECT kind, from_status AS fromStatus, to_status AS toStatus, actor_member_id AS actorMemberId,
            actor_user_id AS actorUserId, actor_name AS actorName, run_id AS runId, version_id AS versionId, note, at
       FROM preview_comment_events WHERE project_id = ? AND comment_id = ? ORDER BY id ASC`,
  ).all(projectId, commentId) as Row[]).map((row) => ({
    kind: row.kind as AnnotationHistoryKind,
    fromStatus: (row.fromStatus ?? null) as PreviewCommentStatus | null,
    toStatus: (row.toStatus ?? null) as PreviewCommentStatus | null,
    actor: { memberId: row.actorMemberId ?? null, userId: row.actorUserId ?? null, name: row.actorName ?? null },
    runId: row.runId ?? null,
    versionId: row.versionId ?? null,
    note: row.note ?? null,
    at: row.at,
  }));
}

/** Comment ids a run carried / a version resolved — the run and version sides of the back-link. */
export function annotationIdsForRun(db: Db, projectId: string, runId: string): string[] {
  return (db.prepare(`SELECT comment_id AS commentId FROM preview_comment_sends WHERE project_id = ? AND run_id = ?`)
    .all(projectId, runId) as Row[]).map((r) => r.commentId);
}
export function annotationIdsForVersion(db: Db, projectId: string, versionId: string): string[] {
  return (db.prepare(`SELECT DISTINCT comment_id AS commentId FROM preview_comment_sends WHERE project_id = ? AND version_id = ?`)
    .all(projectId, versionId) as Row[]).map((r) => r.commentId);
}

/** Loads one annotation (project-scoped) with its lifecycle summary. */
export function loadAnnotation(db: Db, projectId: string, commentId: string): PreviewComment | null {
  const row = getProjectPreviewComment(db, projectId, commentId) as PreviewComment | null;
  if (!row) return null;
  return withAnnotationLifecycle(db, projectId, [row])[0] ?? null;
}

export function annotationDetail(db: Db, projectId: string, commentId: string): AnnotationDetail | null {
  const annotation = loadAnnotation(db, projectId, commentId);
  if (!annotation) return null;
  const sends = listAnnotationSends(db, projectId, commentId);
  return {
    annotation,
    sends,
    resolution: resolutionFromSends(sends, annotation.status),
    lastFix: lastFixFromSends(sends),
    history: listAnnotationHistory(db, projectId, commentId),
  };
}

/**
 * Per-page counts for a project in ONE query (outline slice, requirements
 * confirm sheet), folded by the shared `summarizeAnnotationPages`.
 * `excludeAnchorConversations`: the caller cannot read the reserved Team
 * comment-anchor conversation (not a team-scoped read) — same rows the
 * per-conversation lists would have shown.
 */
export function annotationSummary(db: Db, projectId: string, options: { ref?: string | null; excludeAnchorConversations?: boolean } = {}): AnnotationSummaryResponse {
  const refClause = options.ref === undefined ? '' : ' AND COALESCE(viewed_ref, ref) IS ?';
  const anchorClause = options.excludeAnchorConversations ? ` AND conversation_id NOT LIKE 'comment-anchor-%'` : '';
  const rows = db.prepare(
    `SELECT file_path AS filePath, status, COUNT(*) AS n
       FROM preview_comments WHERE project_id = ?${refClause}${anchorClause}
      GROUP BY file_path, status`,
  ).all(...(options.ref === undefined ? [projectId] : [projectId, options.ref])) as Array<{ filePath: string; status: string; n: number }>;
  return summarizeAnnotationPages(rows);
}

// ---------- verify / reopen ----------

export type AnnotationReviewAction = 'verify' | 'reopen' | 'resolve' | 'open';

export type AnnotationReviewRefusal = 'not_found' | 'not_permitted' | 'invalid_transition';

export interface AnnotationReviewer {
  memberId: string | null;
  userId: string | null;
  name: string | null;
  /**
   * May a non-author do this? True for Developer+ on a GitLab team project
   * and for any identified member where no GitLab role applies; false for a
   * Reporter. The author may always review their own annotation.
   */
  mayReviewOthers: boolean;
}

/**
 * Who may verify / reopen: the annotation's author, or a reviewer allowed to
 * review others (Developer+ / no role model). A Reporter reviews only their own.
 * A legacy annotation with no author counts as everyone's.
 */
export function mayReviewAnnotation(comment: { authorMemberId?: string | null | undefined }, reviewer: AnnotationReviewer): boolean {
  const author = comment.authorMemberId ?? null;
  if (author && reviewer.memberId && author === reviewer.memberId) return true;
  return reviewer.mayReviewOthers;
}

export function reviewTransitionTarget(action: AnnotationReviewAction, from: string): PreviewCommentStatus | null {
  switch (action) {
    case 'verify': return VERIFIABLE_FROM.has(from) ? 'verified' : null;
    case 'reopen': return REOPENABLE_FROM.has(from) ? 'reopened' : null;
    case 'resolve': return RESOLVABLE_FROM.has(from) ? 'resolved' : null;
    case 'open': return REOPENABLE_FROM.has(from) ? 'open' : null;
  }
}

export function reviewAnnotation(
  db: Db,
  input: { projectId: string; commentId: string; action: AnnotationReviewAction; reviewer: AnnotationReviewer; note?: string | null; now?: number; skipPermission?: boolean },
): { ok: true; annotation: PreviewComment } | { ok: false; reason: AnnotationReviewRefusal } {
  const comment = readCommentRow(db, input.projectId, input.commentId);
  if (!comment) return { ok: false, reason: 'not_found' };
  if (!input.skipPermission && !mayReviewAnnotation(comment, input.reviewer)) return { ok: false, reason: 'not_permitted' };
  const target = reviewTransitionTarget(input.action, comment.status);
  if (!target) return { ok: false, reason: 'invalid_transition' };
  const at = input.now ?? Date.now();
  const latestVersion = (db.prepare(
    `SELECT version_id AS versionId FROM preview_comment_sends WHERE comment_id = ? AND project_id = ? AND version_id IS NOT NULL ORDER BY sent_at DESC LIMIT 1`,
  ).get(input.commentId, input.projectId) as Row | undefined)?.versionId ?? null;
  db.transaction(() => {
    setStatus(db, input.projectId, input.commentId, target, at);
    appendAnnotationEvent(db, {
      commentId: input.commentId,
      projectId: input.projectId,
      kind: input.action === 'verify' ? 'verified' : input.action === 'reopen' ? 'reopened' : input.action === 'resolve' ? 'resolved' : 'opened',
      fromStatus: comment.status,
      toStatus: target,
      actorMemberId: input.reviewer.memberId,
      actorUserId: input.reviewer.userId,
      actorName: input.reviewer.name,
      versionId: input.action === 'verify' ? latestVersion : null,
      note: typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null,
      at,
    });
  })();
  const annotation = loadAnnotation(db, input.projectId, input.commentId);
  return annotation ? { ok: true, annotation } : { ok: false, reason: 'not_found' };
}

// ---------- composition ----------

export interface AnnotationLifecycleServiceDeps {
  db: Db;
  getRun: (runId: string) => AnnotationRunLike | null;
  isTerminal: (status: string) => boolean;
  /** The work line a run of this actor writes on this project (GitLab projects); null elsewhere. */
  lineRefFor?: (projectId: string, actor: AnnotationActorLike | null) => string | null;
  /** Pushes a lifecycle change to the team relay / project event stream. Best-effort. */
  onChanged?: (comments: PreviewComment[]) => void;
  /** Tells the run's user why some carried annotations did not move (other line / closed). */
  onSendNotice?: (run: AnnotationRunLike, result: RecordRunSendsResult) => void;
  now?: () => number;
  /** Sweep cadence; 0 disables the timer (tests). */
  sweepIntervalMs?: number;
}

export interface AnnotationLifecycleService {
  /** `internalRunCreation.start` hook. */
  recordRunStart(run: AnnotationRunLike, body: Record<string, unknown>, actor: AnnotationActorLike | null): void;
  /** Run service `onTerminal` hook (live or hydrated). */
  settleRun(run: AnnotationRunLike): void;
  sweep(): SweepResult | null;
  /** Starts the deferred startup sweep and the periodic one. */
  start(): void;
  stop(): void;
}

/**
 * The daemon's one annotation lifecycle instance. Every hook is best-effort:
 * a failure is logged and never fails a run start or a run end — the sweep
 * repairs a missed transition on its next pass.
 */
export function createAnnotationLifecycleService(deps: AnnotationLifecycleServiceDeps): AnnotationLifecycleService {
  const now = deps.now ?? (() => Date.now());
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const emit = (changed: PreviewComment[]) => {
    if (changed.length === 0 || !deps.onChanged) return;
    try { deps.onChanged(changed); }
    catch (error) { console.warn('[annotations] lifecycle change relay failed', error); }
  };
  const sweep = (): SweepResult | null => {
    try {
      const result = sweepAnnotationSends(deps.db, { getRun: deps.getRun, isTerminal: deps.isTerminal, now: now() });
      emit(result.changed);
      return result;
    } catch (error) {
      console.warn('[annotations] lifecycle sweep failed', error);
      return null;
    }
  };
  return {
    recordRunStart(run, body, actor) {
      if (!run?.projectId) return;
      const userMessageId = typeof body?.userMessageId === 'string' && body.userMessageId ? body.userMessageId : null;
      const subject: AnnotationRunLike = { ...run, userMessageId: run.userMessageId ?? userMessageId };
      let lineRef: string | null = null;
      try { lineRef = deps.lineRefFor?.(run.projectId, actor) ?? null; }
      catch (error) { console.warn('[annotations] line lookup failed', error); }
      const result = recordRunAnnotationSends(deps.db, { run: subject, body, actor, lineRef, now: now() });
      if (subject.annotationIds && subject.annotationIds.length > 0) run.annotationIds = subject.annotationIds;
      emit(result.changed);
      if (result.otherLine.length > 0 || result.refusedClosed.length > 0) deps.onSendNotice?.(run, result);
    },
    settleRun(run) {
      try { emit(applyRunAnnotationOutcome(deps.db, run, now())); }
      catch (error) { console.warn('[annotations] run outcome failed; the sweep will retry', error); }
    },
    sweep,
    start() {
      const startup = setTimeout(() => { sweep(); }, 5_000);
      startup.unref?.();
      timers.push(startup);
      const every = deps.sweepIntervalMs ?? 10 * 60_000;
      if (every > 0) {
        const interval = setInterval(() => { sweep(); }, every);
        interval.unref?.();
        timers.push(interval);
      }
    },
    stop() {
      for (const timer of timers.splice(0)) clearTimeout(timer as ReturnType<typeof setTimeout>);
    },
  };
}
