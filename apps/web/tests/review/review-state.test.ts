// W-rv-a — pure review state machine: each of the nine §6 modes maps a DTO (+
// transient phase) to `mode`, the visible actions and the sentence key; a 403
// after an action resolves to `refused` and, after reload, to the DTO's mode.

import { describe, expect, it } from 'vitest';

import { reviewView, type ReviewPhase } from '../../src/runtime/review/review-state';
import { approver, LINE_HEAD, review } from './fixtures';

const loaded = (over = {}): ReviewPhase => ({ kind: 'loaded', review: review(over), busy: null, refused: null });

describe('review state (W-rv-a)', () => {
  it('needs-review · opened, not author, not self, count < required → Approve + Ask for changes', () => {
    const v = reviewView(loaded());
    expect(v).toMatchObject({ mode: 'needs-review', sentenceKey: 'review.approveHint', actions: { approve: true, unapprove: false, requestChanges: true, merge: false, refresh: false, updateFromYourWork: false } });
  });
  it('you-approved · self approved, still short → Withdraw approval, no Publish', () => {
    const v = reviewView(loaded({ approvals: { required: 2, policy: 'requires_approval', approvedBy: [approver()], count: 1, self: true, author: false }, canApprove: false, canUnapprove: true }));
    expect(v).toMatchObject({ mode: 'you-approved', sentenceKey: 'review.waitingMore', actions: { approve: false, unapprove: true, requestChanges: true, merge: false } });
    expect(v.sentenceVars).toEqual({ n: 1 });
  });
  it('ready-to-publish · canMerge → Publish now', () => {
    const v = reviewView(loaded({ approvals: { required: 1, policy: 'requires_approval', approvedBy: [approver()], count: 1, self: true, author: false }, canApprove: false, canUnapprove: true, canMerge: true, mergeBlockedBy: null }));
    expect(v).toMatchObject({ mode: 'ready-to-publish', sentenceKey: 'review.publishNowHint', actions: { merge: true, unapprove: true, requestChanges: true, approve: false } });
  });
  it('author-view · the author sees Update from your work, never Approve', () => {
    const v = reviewView(loaded({ approvals: { required: 1, policy: 'requires_approval', approvedBy: [], count: 0, self: false, author: true }, canApprove: false }));
    expect(v).toMatchObject({ mode: 'author-view', sentenceKey: 'review.someoneElse', actions: { approve: false, merge: false, updateFromYourWork: true, requestChanges: true } });
  });
  it('author-view · approvals met → "ready to publish", never "someone else needs to approve"', () => {
    const v = reviewView(loaded({ approvals: { required: 1, policy: 'requires_approval', approvedBy: [approver()], count: 1, self: false, author: true }, canApprove: false, canMerge: true, mergeBlockedBy: null }));
    expect(v).toMatchObject({ mode: 'author-view', sentenceKey: 'review.authorReady', actions: { approve: false, merge: true, updateFromYourWork: true } });
    // Still short of the required count: the old sentence stays.
    const short = reviewView(loaded({ approvals: { required: 2, policy: 'requires_approval', approvedBy: [approver()], count: 1, self: false, author: true }, canApprove: false }));
    expect(short.sentenceKey).toBe('review.someoneElse');
  });
  it('conflicts · Publish now unavailable, Approve stays; reviewer reads the hint, no Resolve', () => {
    const v = reviewView(loaded({ conflicts: { blocked: true, paths: ['index.html', 'about.html'] }, mergeBlockedBy: 'conflicts' }));
    expect(v).toMatchObject({ mode: 'conflicts', sentenceKey: 'review.conflictsHint', actions: { approve: true, merge: false, resolve: false } });
    // F14g: the author gets "Resolve clashes" (server says mergeBlockedBy; the UI never re-derives).
    const author = reviewView(loaded({ approvals: { required: 1, policy: 'requires_approval', approvedBy: [], count: 0, self: false, author: true }, canApprove: false, conflicts: { blocked: true, paths: ['index.html'] }, mergeBlockedBy: 'conflicts' }));
    expect(author).toMatchObject({ mode: 'conflicts', sentenceKey: 'review.conflictsAuthor', actions: { resolve: true, merge: false, updateFromYourWork: false } });
    expect(v.sentenceVars).toEqual({ name: 'Mei' });
  });
  it('changes-requested · someone asked for changes; actions follow the role', () => {
    const v = reviewView(loaded({ requestedChanges: [{ by: approver(), note: 'Tighten the hero copy', at: '2026-09-08T11:00:00.000Z' }] }));
    expect(v).toMatchObject({ mode: 'changes-requested', sentenceKey: 'review.changesRequestedBy', actions: { approve: true, requestChanges: true } });
    expect(v.sentenceVars).toEqual({ name: 'Chen' });
  });
  it('moved · line moved under the reviewer → Refresh only', () => {
    const v = reviewView(loaded({ mergeBlockedBy: 'moved', canApprove: true }));
    expect(v).toMatchObject({ mode: 'moved', sentenceKey: 'review.moved', actions: { approve: false, unapprove: false, requestChanges: false, merge: false, refresh: true } });
  });
  it('merged · published → Open team version', () => {
    const v = reviewView(loaded({ state: 'merged', canApprove: false, canMerge: false, mergeBlockedBy: 'merged', mergedAt: 1_757_329_200_000 }));
    expect(v).toMatchObject({ mode: 'merged', sentenceKey: 'review.published', actions: { approve: false, merge: false, openTeamVersion: true } });
  });
  it('refused · a 403 after approve shows the GitLab sentence until the DTO reloads', () => {
    const refused: ReviewPhase = { kind: 'loaded', review: review(), busy: null, refused: { code: 'GITLAB_FORBIDDEN', message: '403 Forbidden - not allowed' } };
    expect(reviewView(refused)).toMatchObject({ mode: 'refused', sentenceKey: 'review.refused', gitlabMessage: '403 Forbidden - not allowed', actions: { approve: true } });
    // reload → DTO decides again
    expect(reviewView(loaded()).mode).toBe('needs-review');
  });
  it('busy disables every action; loading / not-found / error are their own modes', () => {
    const v = reviewView({ kind: 'loaded', review: review({ canMerge: true, mergeBlockedBy: null }), busy: 'merge', refused: null });
    expect(v.mode).toBe('ready-to-publish');
    expect(Object.values(v.actions).every((a) => a === false)).toBe(true);
    expect(reviewView({ kind: 'loading' })).toMatchObject({ mode: 'loading', sentenceKey: 'review.busy' });
    expect(reviewView({ kind: 'error', code: 'REVIEW_NOT_FOUND', message: 'x' })).toMatchObject({ mode: 'not-found', sentenceKey: 'review.notFound' });
    expect(reviewView({ kind: 'error', code: 'GITLAB_UNAVAILABLE', message: 'down' })).toMatchObject({ mode: 'error', gitlabMessage: 'down' });
  });
  it('approvals line and expected head come from the DTO, never re-derived', () => {
    const v = reviewView(loaded());
    expect(v.approvals).toEqual({ current: 0, required: 1 });
    expect(v.expectedLineHead).toBe(LINE_HEAD);
  });
});
