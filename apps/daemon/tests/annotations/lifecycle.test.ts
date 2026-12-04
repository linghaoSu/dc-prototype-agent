// Annotation lifecycle part 1 — the daemon owns what happens to a review
// annotation once it is sent to the agent: run start records the send, run end
// settles it (needs review / failed / back to open), a sweep repairs what a
// restart or a closed tab left behind, verify / reopen keep a history, and the
// back-links (conversation, run, version, before-version, files) are stored at
// send / run-end time — never recomputed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  closeDatabase,
  insertConversation,
  insertProject,
  listProjectPreviewComments,
  openDatabase,
  upsertPreviewComment,
} from '../../src/db.js';
import {
  annotationDetail,
  annotationIdsFromRunBody,
  annotationOutcomeForRun,
  annotationSummary,
  applyRunAnnotationOutcome,
  createAnnotationLifecycleService,
  mayReviewAnnotation,
  recordRunAnnotationSends,
  relatedFilesForAnnotation,
  reviewAnnotation,
  sweepAnnotationSends,
  withAnnotationLifecycle,
  type AnnotationRunLike,
} from '../../src/services/annotations/lifecycle.js';

let tempDir: string | null = null;
afterEach(() => {
  closeDatabase();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

const OWNER_LINE = 'od/42-olga/main';
const REVIEWER_LINE = 'od/43-rui/main';
const V1 = 'a'.repeat(40);
const V2 = 'b'.repeat(40);
const V3 = 'c'.repeat(40);

function setup() {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-annotation-lifecycle-'));
  const db = openDatabase(tempDir, { dataDir: tempDir });
  insertProject(db, { id: 'p1', name: 'P', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
  insertProject(db, { id: 'p2', name: 'Other', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
  insertConversation(db, { id: 'c1', projectId: 'p1', title: 'Chat', createdAt: 1, updatedAt: 1 });
  insertConversation(db, { id: 'c2', projectId: 'p2', title: 'Chat', createdAt: 1, updatedAt: 1 });
  const add = (id: string, opts: { file?: string; author?: string; ref?: string; viewedRef?: string; project?: string; kind?: string } = {}) => upsertPreviewComment(
    db,
    opts.project ?? 'p1',
    opts.project === 'p2' ? 'c2' : 'c1',
    {
      id,
      target: { filePath: opts.file ?? 'pages/list.html', elementId: id, selector: `#${id}`, label: 'button.primary', text: 'Save', htmlHint: '<button>', position: { x: 1, y: 2, width: 3, height: 4 } },
      note: `note ${id}`,
      ...(opts.author ? { authorMemberId: opts.author } : {}),
      ...(opts.ref ? { ref: opts.ref } : {}),
      ...(opts.viewedRef ? { viewedRef: opts.viewedRef } : {}),
      ...(opts.kind ? { kind: opts.kind } : {}),
    },
  )!;
  const status = (id: string, project = 'p1') => (db.prepare('SELECT status FROM preview_comments WHERE id = ? AND project_id = ?').get(id, project) as { status: string }).status;
  const run = (id: string, over: Partial<AnnotationRunLike> = {}): AnnotationRunLike => ({ id, projectId: 'p1', conversationId: 'c1', assistantMessageId: `am-${id}`, ...over });
  const body = (...ids: string[]) => ({ userMessageId: 'um-1', commentAttachments: ids.map((id) => ({ id, source: 'saved-comment' })) });
  return { db, add, status, run, body };
}

describe('annotation outcome rule', () => {
  it('maps every run end onto one outcome and status', () => {
    expect(annotationOutcomeForRun({ status: 'succeeded', historyVersionId: V1 })).toMatchObject({ outcome: 'needs_review', toStatus: 'needs_review' });
    expect(annotationOutcomeForRun({ status: 'succeeded', historyVersionId: null })).toMatchObject({ outcome: 'no_change', toStatus: 'open' });
    expect(annotationOutcomeForRun({ status: 'failed', errorCode: 'AGENT_EXECUTION_FAILED' })).toMatchObject({ outcome: 'failed', toStatus: 'failed', reason: 'AGENT_EXECUTION_FAILED' });
    expect(annotationOutcomeForRun({ status: 'failed', terminalRecoveryReason: 'daemon_restart' })).toMatchObject({ outcome: 'interrupted', toStatus: 'open' });
    expect(annotationOutcomeForRun({ status: 'canceled' })).toMatchObject({ outcome: 'canceled', toStatus: 'open' });
    expect(annotationOutcomeForRun({ status: 'running' })).toBeNull();
    // A question answered in the conversation is for the reviewer to check, not back to open.
    expect(annotationOutcomeForRun({ status: 'succeeded', historyVersionId: null }, 'question')).toMatchObject({ outcome: 'answered', toStatus: 'needs_review' });
  });

  it('relates the page and its non-page assets, never other pages; notices a page that left its path', () => {
    const M = (path: string) => ({ path, status: 'M' as const });
    expect(relatedFilesForAnnotation('pages/list.html', [M('pages/list.html'), M('styles/app.css'), M('pages/detail.html')])).toEqual({
      relatedFiles: ['pages/list.html', 'styles/app.css'],
      pageChanged: true,
      pageMissing: false,
    });
    expect(relatedFilesForAnnotation('pages/list.html', [M('pages/detail.html')])).toEqual({ relatedFiles: [], pageChanged: false, pageMissing: false });
    expect(relatedFilesForAnnotation('pages/list.html', null)).toEqual({ relatedFiles: [], pageChanged: null, pageMissing: false });
    // Renamed: the old path is deleted and one page was added — named as the likely new home.
    expect(relatedFilesForAnnotation('pages/list.html', [{ path: 'pages/list.html', status: 'D' }, { path: 'pages/items.html', status: 'A' }])).toEqual({
      relatedFiles: ['pages/list.html', 'pages/items.html'],
      pageChanged: true,
      pageMissing: true,
    });
  });

  it('reads only saved-comment ids from a run body', () => {
    expect(annotationIdsFromRunBody({ commentAttachments: [{ id: 'a', source: 'saved-comment' }, { id: 'b', source: 'board-batch' }, { id: 'a' }, { id: 7 }] })).toEqual(['a']);
    expect(annotationIdsFromRunBody({})).toEqual([]);
  });
});

describe('send and run end', () => {
  it('records the send at run start and moves the annotation to applying; ignores other projects\' ids', () => {
    const { db, add, status, run, body } = setup();
    add('a1');
    add('x1', { project: 'p2' });
    const subject = run('r1');
    recordRunAnnotationSends(db, { run: subject, body: body('a1', 'x1', 'missing'), actor: { hubUserId: 'u-olga', displayName: 'Olga' }, lineRef: OWNER_LINE, now: 100 });
    expect(subject.annotationIds).toEqual(['a1']);
    expect(status('a1')).toBe('applying');
    expect(status('x1', 'p2')).toBe('open');
    const detail = annotationDetail(db, 'p1', 'a1')!;
    expect(detail.sends).toHaveLength(1);
    expect(detail.sends[0]).toMatchObject({ runId: 'r1', conversationId: 'c1', userMessageId: 'um-1', assistantMessageId: 'am-r1', startedBy: { userId: 'u-olga', name: 'Olga' }, lineRef: OWNER_LINE, sentAt: 100, outcome: null });
    expect(detail.history.map((h) => h.kind)).toEqual(['sent']);
  });

  it('a succeeded run with a version → needs_review with the version, its parent and the related files', () => {
    const { db, add, status, run, body } = setup();
    add('a1');
    add('a2', { file: 'pages/detail.html' });
    recordRunAnnotationSends(db, { run: run('r1'), body: body('a1', 'a2'), actor: null, lineRef: OWNER_LINE, now: 100 });
    applyRunAnnotationOutcome(db, run('r1', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1, historyChanges: [{ path: 'pages/list.html', status: 'M' }, { path: 'styles/app.css', status: 'M' }] }), 200);
    expect(status('a1')).toBe('needs_review');
    expect(status('a2')).toBe('needs_review');
    const one = annotationDetail(db, 'p1', 'a1')!;
    expect(one.resolution).toMatchObject({ runId: 'r1', versionId: V2, baseVersionId: V1, lineRef: OWNER_LINE, relatedFiles: ['pages/list.html', 'styles/app.css'], pageChanged: true, resolvedAt: 200, assistantMessageId: 'am-r1' });
    // The other page did not change in that version: the reviewer is told so.
    expect(annotationDetail(db, 'p1', 'a2')!.resolution).toMatchObject({ relatedFiles: ['styles/app.css'], pageChanged: false });
    expect(one.history.map((h) => [h.kind, h.toStatus])).toEqual([['sent', 'applying'], ['needs_review', 'needs_review']]);
    // A second call (live + hydrated after restart) changes nothing.
    expect(applyRunAnnotationOutcome(db, run('r1', { status: 'failed' }), 300)).toEqual([]);
    expect(status('a1')).toBe('needs_review');
  });

  it('failed → failed; canceled and no change → back to open with the reason', () => {
    const { db, add, status, run, body } = setup();
    add('f'); add('c'); add('n');
    recordRunAnnotationSends(db, { run: run('rf'), body: body('f'), actor: null, lineRef: null });
    recordRunAnnotationSends(db, { run: run('rc'), body: body('c'), actor: null, lineRef: null });
    recordRunAnnotationSends(db, { run: run('rn'), body: body('n'), actor: null, lineRef: null });
    applyRunAnnotationOutcome(db, run('rf', { status: 'failed', errorCode: 'AGENT_EXECUTION_FAILED' }));
    applyRunAnnotationOutcome(db, run('rc', { status: 'canceled' }));
    applyRunAnnotationOutcome(db, run('rn', { status: 'succeeded', historyVersionId: null }));
    expect([status('f'), status('c'), status('n')]).toEqual(['failed', 'open', 'open']);
    expect(annotationDetail(db, 'p1', 'f')!.sends[0]).toMatchObject({ outcome: 'failed', outcomeReason: 'AGENT_EXECUTION_FAILED', versionId: null });
    expect(annotationDetail(db, 'p1', 'c')!.sends[0]).toMatchObject({ outcome: 'canceled' });
    expect(annotationDetail(db, 'p1', 'n')!.sends[0]).toMatchObject({ outcome: 'no_change' });
    expect(annotationDetail(db, 'p1', 'n')!.resolution).toBeNull();
  });

  it('keeps every send; a later send supersedes the earlier run for the status', () => {
    const { db, add, status, run, body } = setup();
    add('a1');
    recordRunAnnotationSends(db, { run: run('r1'), body: body('a1'), actor: { hubUserId: 'u1' }, lineRef: OWNER_LINE, now: 100 });
    applyRunAnnotationOutcome(db, run('r1', { status: 'failed' }), 110);
    expect(status('a1')).toBe('failed');
    recordRunAnnotationSends(db, { run: run('r2', { conversationId: 'c-other' }), body: body('a1'), actor: { hubUserId: 'u2' }, lineRef: OWNER_LINE, now: 200 });
    recordRunAnnotationSends(db, { run: run('r3'), body: body('a1'), actor: { hubUserId: 'u1' }, lineRef: OWNER_LINE, now: 300 });
    // r2 ends after r3 started: it records its own outcome but must not move the status.
    applyRunAnnotationOutcome(db, run('r2', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1 }), 310);
    expect(status('a1')).toBe('applying');
    applyRunAnnotationOutcome(db, run('r3', { status: 'succeeded', historyVersionId: V3, historyParentVersionId: V2 }), 320);
    expect(status('a1')).toBe('needs_review');
    const detail = annotationDetail(db, 'p1', 'a1')!;
    expect(detail.sends.map((s) => [s.runId, s.outcome, s.versionId])).toEqual([
      ['r3', 'needs_review', V3],
      ['r2', 'needs_review', V2],
      ['r1', 'failed', null],
    ]);
    expect(detail.sends[1]!.conversationId).toBe('c-other');
    expect(detail.resolution).toMatchObject({ runId: 'r3', versionId: V3, baseVersionId: V2 });
    const [listed] = withAnnotationLifecycle(db, 'p1', listProjectPreviewComments(db, 'p1') as never[]) as Array<{ lifecycle?: { sendCount: number; runIds: string[] } }>;
    expect(listed!.lifecycle).toMatchObject({ sendCount: 3, runIds: ['r3', 'r2', 'r1'] });
  });
});

describe('recovery sweep', () => {
  it('settles terminal runs, interrupts unknown ones, skips running ones, and releases stale legacy applying rows', () => {
    const { db, add, status, run, body } = setup();
    add('done'); add('lost'); add('live'); add('legacy'); add('fresh-legacy');
    recordRunAnnotationSends(db, { run: run('r-done'), body: body('done'), actor: null, lineRef: null, now: 10 });
    recordRunAnnotationSends(db, { run: run('r-lost'), body: body('lost'), actor: null, lineRef: null, now: 10 });
    recordRunAnnotationSends(db, { run: run('r-live'), body: body('live'), actor: null, lineRef: null, now: 10 });
    // Browser-driven rows from before the lifecycle: applying with no send.
    db.prepare(`UPDATE preview_comments SET status = 'applying', updated_at = ? WHERE id = 'legacy'`).run(1_000);
    db.prepare(`UPDATE preview_comments SET status = 'applying', updated_at = ? WHERE id = 'fresh-legacy'`).run(10_000_000);
    const runs: Record<string, AnnotationRunLike> = {
      'r-done': run('r-done', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1 }),
      'r-live': run('r-live', { status: 'running' }),
    };
    const result = sweepAnnotationSends(db, {
      getRun: (id) => runs[id] ?? null,
      isTerminal: (s) => s === 'succeeded' || s === 'failed' || s === 'canceled',
      now: 10_000_000 + 60_000,
      legacyStaleMs: 30 * 60_000,
    });
    expect(result).toMatchObject({ settled: 1, interrupted: 1, legacyReleased: 1 });
    expect(status('done')).toBe('needs_review');
    expect(status('lost')).toBe('open');
    expect(annotationDetail(db, 'p1', 'lost')!.sends[0]).toMatchObject({ outcome: 'interrupted' });
    expect(status('live')).toBe('applying');
    expect(status('legacy')).toBe('open');
    expect(annotationDetail(db, 'p1', 'legacy')!.history.map((h) => h.kind)).toEqual(['interrupted']);
    expect(status('fresh-legacy')).toBe('applying');
  });

  it('a daemon restart (run hydrated as interrupted) leaves nothing applying; the closed tab plays no part', () => {
    const { db, add, status, run, body } = setup();
    add('a1'); add('a2');
    const service = createAnnotationLifecycleService({
      db,
      getRun: (id) => run(id, { status: 'failed', terminalRecoveryReason: 'daemon_restart' }),
      isTerminal: () => true,
      sweepIntervalMs: 0,
    });
    service.recordRunStart(run('r1'), body('a1', 'a2'), null);
    expect([status('a1'), status('a2')]).toEqual(['applying', 'applying']);
    service.sweep();
    expect([status('a1'), status('a2')]).toEqual(['open', 'open']);
  });

  it('the service settles a live run end and reports the changed annotations', () => {
    const { db, add, status, run, body } = setup();
    add('a1');
    const changed: string[][] = [];
    const service = createAnnotationLifecycleService({
      db,
      getRun: () => null,
      isTerminal: () => true,
      lineRefFor: () => OWNER_LINE,
      onChanged: (comments) => changed.push(comments.map((c) => `${c.id}:${c.status}`)),
      sweepIntervalMs: 0,
    });
    const subject = run('r1');
    service.recordRunStart(subject, body('a1'), { hubUserId: 'u1', username: 'olga' });
    expect(subject.annotationIds).toEqual(['a1']);
    service.settleRun({ ...subject, status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1, historyChanges: [{ path: 'pages/list.html', status: 'M' }] });
    expect(status('a1')).toBe('needs_review');
    expect(changed).toEqual([['a1:applying'], ['a1:needs_review']]);
    expect(annotationDetail(db, 'p1', 'a1')!.sends[0]).toMatchObject({ lineRef: OWNER_LINE, startedBy: { name: 'olga' } });
  });
});

describe('verify / reopen', () => {
  const developer = (memberId: string) => ({ memberId, userId: null, name: memberId, mayReviewOthers: true });
  const reporter = (memberId: string) => ({ memberId, userId: null, name: memberId, mayReviewOthers: false });

  it('author or Developer+ may review; a Reporter only their own; a stranger without the role never', () => {
    expect(mayReviewAnnotation({ authorMemberId: 'm-rui' }, reporter('m-rui'))).toBe(true);
    expect(mayReviewAnnotation({ authorMemberId: 'm-rui' }, reporter('m-other'))).toBe(false);
    expect(mayReviewAnnotation({ authorMemberId: 'm-rui' }, developer('m-olga'))).toBe(true);
    expect(mayReviewAnnotation({ authorMemberId: 'm-rui' }, { memberId: null, userId: null, name: null, mayReviewOthers: false })).toBe(false);
  });

  it('verify closes a fixed annotation, reopen sends it back with a visible history entry', () => {
    const { db, add, status, run, body } = setup();
    add('a1', { author: 'm-rui' });
    add('a2', { author: 'm-rui' });
    recordRunAnnotationSends(db, { run: run('r1'), body: body('a1', 'a2'), actor: null, lineRef: OWNER_LINE });
    applyRunAnnotationOutcome(db, run('r1', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1 }));

    const refused = reviewAnnotation(db, { projectId: 'p1', commentId: 'a1', action: 'verify', reviewer: reporter('m-other') });
    expect(refused).toEqual({ ok: false, reason: 'not_permitted' });
    expect(status('a1')).toBe('needs_review');

    const verified = reviewAnnotation(db, { projectId: 'p1', commentId: 'a1', action: 'verify', reviewer: reporter('m-rui'), now: 500 });
    expect(verified.ok && verified.annotation.status).toBe('verified');
    const reopened = reviewAnnotation(db, { projectId: 'p1', commentId: 'a2', action: 'reopen', reviewer: developer('m-olga'), note: 'still too tall', now: 600 });
    expect(reopened.ok && reopened.annotation.status).toBe('reopened');
    const history = annotationDetail(db, 'p1', 'a2')!.history;
    expect(history.at(-1)).toMatchObject({ kind: 'reopened', fromStatus: 'needs_review', toStatus: 'reopened', note: 'still too tall', actor: { memberId: 'm-olga' } });
    expect(annotationDetail(db, 'p1', 'a1')!.history.at(-1)).toMatchObject({ kind: 'verified', versionId: V2 });

    // A reopened annotation can be sent again.
    recordRunAnnotationSends(db, { run: run('r2'), body: body('a2'), actor: null, lineRef: OWNER_LINE });
    expect(status('a2')).toBe('applying');
  });

  it('refuses transitions that make no sense', () => {
    const { db, add, run, body } = setup();
    add('a1', { author: 'm-rui' });
    expect(reviewAnnotation(db, { projectId: 'p1', commentId: 'a1', action: 'reopen', reviewer: developer('m-olga') })).toEqual({ ok: false, reason: 'invalid_transition' });
    // The table: verify needs a fix to check (needs_review / resolved / failed), never an open annotation.
    expect(reviewAnnotation(db, { projectId: 'p1', commentId: 'a1', action: 'verify', reviewer: developer('m-olga') })).toEqual({ ok: false, reason: 'invalid_transition' });
    recordRunAnnotationSends(db, { run: run('r1'), body: body('a1'), actor: null, lineRef: null });
    expect(reviewAnnotation(db, { projectId: 'p1', commentId: 'a1', action: 'verify', reviewer: developer('m-olga') })).toEqual({ ok: false, reason: 'invalid_transition' });
    expect(reviewAnnotation(db, { projectId: 'p1', commentId: 'nope', action: 'verify', reviewer: developer('m-olga') })).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('cross-line and counts', () => {
  it('a reviewer\'s annotation on the owner\'s line, fixed on that line, keeps the line and resolves after merge', () => {
    const { db, add, run, body } = setup();
    // Rui reviews Olga's line in the read-only teammate view: stored on Rui's own line, about Olga's.
    add('r1', { author: 'm-rui', ref: REVIEWER_LINE, viewedRef: OWNER_LINE });
    recordRunAnnotationSends(db, { run: run('run-olga'), body: body('r1'), actor: { hubUserId: 'u-olga', displayName: 'Olga' }, lineRef: OWNER_LINE });
    applyRunAnnotationOutcome(db, run('run-olga', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1 }));
    const detail = annotationDetail(db, 'p1', 'r1')!;
    expect(detail.annotation).toMatchObject({ ref: REVIEWER_LINE, viewedRef: OWNER_LINE, status: 'needs_review' });
    // The version id is a commit on Olga's line; history never squashes or
    // rebases, so the same id is an ancestor of the team version after merge.
    expect(detail.resolution).toMatchObject({ versionId: V2, baseVersionId: V1, lineRef: OWNER_LINE });
    // Counts about Olga's line include it; counts about Rui's own line do not.
    expect(annotationSummary(db, 'p1', { ref: OWNER_LINE }).totals.needsReview).toBe(1);
    expect(annotationSummary(db, 'p1', { ref: REVIEWER_LINE }).totals.needsReview).toBe(0);
  });

  it('returns open / sent / needs-review / resolved counts per page in one read', () => {
    const { db, add, run, body } = setup();
    add('o1'); add('o2', { file: 'pages/detail.html' }); add('s1'); add('n1'); add('v1');
    recordRunAnnotationSends(db, { run: run('rs'), body: body('s1'), actor: null, lineRef: null });
    recordRunAnnotationSends(db, { run: run('rn'), body: body('n1', 'v1'), actor: null, lineRef: null });
    applyRunAnnotationOutcome(db, run('rn', { status: 'succeeded', historyVersionId: V2 }));
    reviewAnnotation(db, { projectId: 'p1', commentId: 'v1', action: 'verify', reviewer: { memberId: null, userId: null, name: null, mayReviewOthers: true } });
    const summary = annotationSummary(db, 'p1');
    expect(summary.pages).toEqual([
      { filePath: 'pages/detail.html', open: 1, sent: 0, needsReview: 0, failed: 0, resolved: 0, verified: 0 },
      { filePath: 'pages/list.html', open: 1, sent: 1, needsReview: 1, failed: 0, resolved: 1, verified: 1 },
    ]);
    expect(summary.totals).toEqual({ open: 2, sent: 1, needsReview: 1, failed: 0, resolved: 1, verified: 1 });
  });
});

describe('review fixes (round 2)', () => {
  it('records a send from another work line without moving the status, and refuses closed annotations', () => {
    const { db, add, status, run, body } = setup();
    add('mine', { ref: OWNER_LINE });
    add('team', { ref: REVIEWER_LINE, viewedRef: 'main' });
    add('elsewhere', { ref: REVIEWER_LINE });
    add('closed');
    db.prepare(`UPDATE preview_comments SET status = 'verified' WHERE id = 'closed'`).run();
    const result = recordRunAnnotationSends(db, { run: run('r1'), body: body('mine', 'team', 'elsewhere', 'closed'), actor: null, lineRef: OWNER_LINE });
    expect([status('mine'), status('team'), status('elsewhere'), status('closed')]).toEqual(['applying', 'applying', 'open', 'verified']);
    expect(result.otherLine).toEqual(['elsewhere']);
    expect(result.refusedClosed).toEqual(['closed']);
    expect(annotationDetail(db, 'p1', 'elsewhere')!.sends[0]).toMatchObject({ outcome: 'other_line' });
    expect(annotationDetail(db, 'p1', 'elsewhere')!.history.map((h) => h.kind)).toEqual(['other_line']);
    expect(annotationDetail(db, 'p1', 'closed')!.sends).toEqual([]);
    // The other-line send never blocks a later same-line send from settling the status.
    applyRunAnnotationOutcome(db, run('r1', { status: 'succeeded', historyVersionId: V2 }));
    expect(status('elsewhere')).toBe('open');
  });

  it('an OD Next continuation carries the source run\'s send: one send, settled when the chain ends', () => {
    const { db, add, status, run, body } = setup();
    add('a1');
    recordRunAnnotationSends(db, { run: run('src'), body: body('a1'), actor: null, lineRef: null, now: 100 });
    // The source ends successfully with a version and a queued continuation.
    expect(applyRunAnnotationOutcome(db, run('src', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1, annotationContinuationRunId: 'next', historyChanges: [{ path: 'pages/list.html', status: 'M' }] }), 110)).toEqual([]);
    expect(status('a1')).toBe('applying');
    // The continuation's body still carries the attachments: no second send.
    recordRunAnnotationSends(db, { run: run('next'), body: body('a1'), actor: null, lineRef: null, now: 120 });
    applyRunAnnotationOutcome(db, run('next', { status: 'succeeded', historyVersionId: V3, historyParentVersionId: V2 }), 130);
    expect(status('a1')).toBe('needs_review');
    const detail = annotationDetail(db, 'p1', 'a1')!;
    expect(detail.sends).toHaveLength(1);
    expect(detail.sends[0]).toMatchObject({ runId: 'next', versionId: V3, baseVersionId: V1, relatedFiles: ['pages/list.html'], pageChanged: true });
    expect(detail.history.map((h) => h.kind)).toEqual(['sent', 'needs_review']);
  });

  it('a question answered in chat becomes 待复核 with no version to compare', () => {
    const { db, add, status, run, body } = setup();
    add('q', { kind: 'question' });
    recordRunAnnotationSends(db, { run: run('r1'), body: body('q'), actor: null, lineRef: null });
    applyRunAnnotationOutcome(db, run('r1', { status: 'succeeded', historyVersionId: null }));
    expect(status('q')).toBe('needs_review');
    expect(annotationDetail(db, 'p1', 'q')!.resolution).toMatchObject({ answeredInChat: true, runId: 'r1', versionId: '' });
  });

  it('a resumed run without attachments re-arms and settles its earlier sends', () => {
    const { db, add, status, run, body } = setup();
    add('a1');
    recordRunAnnotationSends(db, { run: run('r1'), body: body('a1'), actor: null, lineRef: null, now: 10 });
    applyRunAnnotationOutcome(db, run('r1', { status: 'failed', terminalRecoveryReason: 'daemon_restart' }), 20);
    expect(status('a1')).toBe('open');
    recordRunAnnotationSends(db, { run: run('r1'), body: {}, actor: null, lineRef: null, now: 30 });
    expect(status('a1')).toBe('applying');
    applyRunAnnotationOutcome(db, run('r1', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1 }), 40);
    expect(status('a1')).toBe('needs_review');
    const detail = annotationDetail(db, 'p1', 'a1')!;
    expect(detail.sends).toHaveLength(1);
    expect(detail.history.map((h) => [h.kind, h.note])).toEqual([['sent', null], ['interrupted', 'daemon_restart'], ['sent', 'resumed'], ['needs_review', null]]);
  });

  it('after reopen and a later failed send the old fix is history, not the current fix', () => {
    const { db, add, status, run, body } = setup();
    add('a1', { author: 'm-rui' });
    recordRunAnnotationSends(db, { run: run('r1'), body: body('a1'), actor: null, lineRef: null, now: 10 });
    applyRunAnnotationOutcome(db, run('r1', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1 }), 20);
    reviewAnnotation(db, { projectId: 'p1', commentId: 'a1', action: 'reopen', reviewer: { memberId: 'm-rui', userId: null, name: null, mayReviewOthers: false }, now: 30 });
    expect(annotationDetail(db, 'p1', 'a1')!).toMatchObject({ resolution: null, lastFix: { versionId: V2 } });
    recordRunAnnotationSends(db, { run: run('r2'), body: body('a1'), actor: null, lineRef: null, now: 40 });
    applyRunAnnotationOutcome(db, run('r2', { status: 'failed' }), 50);
    expect(status('a1')).toBe('failed');
    const [listed] = withAnnotationLifecycle(db, 'p1', listProjectPreviewComments(db, 'p1') as never[]) as Array<{ lifecycle?: { resolution: unknown; lastFix: { versionId: string } | null } }>;
    expect(listed!.lifecycle).toMatchObject({ resolution: null, lastFix: { versionId: V2 } });
  });

  it('a page deleted or renamed in the fixing version is flagged for the compare fallback', () => {
    const { db, add, run, body } = setup();
    add('a1');
    recordRunAnnotationSends(db, { run: run('r1'), body: body('a1'), actor: null, lineRef: null });
    applyRunAnnotationOutcome(db, run('r1', { status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1, historyChanges: [{ path: 'pages/list.html', status: 'D' }, { path: 'pages/items.html', status: 'A' }] }));
    expect(annotationDetail(db, 'p1', 'a1')!.resolution).toMatchObject({ pageMissing: true, pageChanged: true, relatedFiles: ['pages/list.html', 'pages/items.html'] });
  });

  it('releases stale legacy applying rows in batches', () => {
    const { db, add } = setup();
    for (let i = 0; i < 5; i += 1) add(`l${i}`);
    db.prepare(`UPDATE preview_comments SET status = 'applying', updated_at = 1`).run();
    const deps = { getRun: () => null, isTerminal: () => true, now: 10_000_000, legacyBatch: 2 };
    expect(sweepAnnotationSends(db, deps).legacyReleased).toBe(2);
    expect(sweepAnnotationSends(db, deps).legacyReleased).toBe(2);
    expect(sweepAnnotationSends(db, deps).legacyReleased).toBe(1);
  });
});
