// W-1 — `publish-sheet-state` table for the sheet's states 1–11 and the
// run-sync chip's three states + hidden.

import { describe, expect, it } from 'vitest';
import type { PublishPreflight } from '@open-design/contracts';

import { publishSheetView } from '../../src/runtime/publish/publish-sheet-state';
import { runSyncChipState } from '../../src/runtime/chat/run-sync-chip';

const V = 'a'.repeat(40);
const pre = (over: Partial<PublishPreflight> = {}): PublishPreflight => ({
  ownHead: V, teamHead: 'b'.repeat(40), mergeBase: 'b'.repeat(40), aheadOfTeam: 3, behindTeam: 0,
  changes: [{ path: 'index.html', status: 'M', kind: 'page' }], clashes: [],
  policy: { mergePolicy: 'direct_merge', requiredApprovals: 0 }, review: null, pagesUrl: null, ...over,
});

describe('publish sheet state (W-1)', () => {
  const review = { iid: 3, state: 'opened' as const, approvals: 0, required: 1, webUrl: 'https://gitlab.example.test/x/-/merge_requests/3', updatedAt: 1, canMerge: false };
  const approval = { mergePolicy: 'requires_approval' as const, requiredApprovals: 1 };
  it('only a typed retryable lease denial gets an explicit preflight retry; checking disables it', () => {
    expect(publishSheetView({ kind: 'error', code: 'GITLAB_LEASE_RATE_LIMITED', message: 'limited', details: { retryable: true, retryAfterSec: 2 }, preflight: null })).toMatchObject({ mode: 'error', ctaKey: 'teamWork.retry', retryAfterSec: 2, autoRepreflight: false });
    expect(publishSheetView({ kind: 'error', code: 'GITLAB_LEASE_RATE_LIMITED', message: 'limited', details: { retryable: false }, preflight: null }).ctaKey).toBeNull();
    expect(publishSheetView({ kind: 'error', code: 'GITLAB_FORBIDDEN', message: 'denied', details: { retryable: true }, preflight: null }).ctaKey).toBeNull();
    expect(publishSheetView({ kind: 'preflight', retry: true })).toMatchObject({ mode: 'checking', ctaKey: 'teamWork.retry', ctaDisabled: true });
    for (const retryAfterSec of [0, -1, 1.5, Infinity, 61, '2', null]) {
      expect(publishSheetView({ kind: 'error', code: 'GITLAB_LEASE_RATE_LIMITED', message: 'limited', details: { retryable: true, retryAfterSec }, preflight: null }).retryAfterSec).toBeNull();
    }
  });

  it('1 · preflight is busy with no CTA', () => {
    expect(publishSheetView({ kind: 'preflight' })).toMatchObject({ mode: 'checking', ctaKey: null });
  });
  it('2 · clean + direct → Publish; publishing keeps the CTA but disables it', () => {
    expect(publishSheetView({ kind: 'ready', preflight: pre() })).toMatchObject({ mode: 'clean-direct', ctaKey: 'publish.cta.publish', ctaDisabled: false, sentenceKey: 'publish.sentence.direct', showForm: true, showCombineNote: false });
    expect(publishSheetView({ kind: 'publishing', preflight: pre() })).toMatchObject({ mode: 'clean-direct', ctaDisabled: true });
  });
  it('3 · clean + approval(1) → Send for review', () => {
    expect(publishSheetView({ kind: 'ready', preflight: pre({ policy: approval }) })).toMatchObject({ mode: 'clean-approval', ctaKey: 'publish.cta.sendForReview', sentenceKey: 'publish.sentence.approval' });
  });
  it('4 · already in review → Update review; 4b · approvals ≥ n → Publish now (no form)', () => {
    // One re-submit home: with a review open the sheet only reports its status; updating and
    // publishing happen on the review page ("Update from your work" / "Publish now").
    expect(publishSheetView({ kind: 'ready', preflight: pre({ policy: approval, review }) })).toMatchObject({ mode: 'in-review', ctaKey: null, sentenceKey: 'publish.sentence.inReview', showForm: false });
    expect(publishSheetView({ kind: 'ready', preflight: pre({ policy: approval, review: { ...review, approvals: 1, canMerge: true } }) })).toMatchObject({ mode: 'approved', ctaKey: null, sentenceKey: 'publish.sentence.approved', showForm: false });
  });
  it('5 · team moved, clean → combine note', () => {
    expect(publishSheetView({ kind: 'ready', preflight: pre({ behindTeam: 2 }) })).toMatchObject({ mode: 'clean-direct', showCombineNote: true });
  });
  it('6 · clashes (preflight or 409) → clashes, CTA = Resolve clashes (F14g), no form', () => {
    expect(publishSheetView({ kind: 'ready', preflight: pre({ behindTeam: 1, clashes: ['index.html'] }) })).toMatchObject({ mode: 'clashes', ctaKey: 'resolve.cta.open', ctaDisabled: false, showForm: false, clashes: ['index.html'] });
    expect(publishSheetView({ kind: 'error', code: 'PUBLISH_HAS_CLASHES', message: 'c', details: { clashes: ['a.html'] }, preflight: pre() })).toMatchObject({ mode: 'clashes', ctaKey: 'resolve.cta.open', clashes: ['a.html'] });
  });
  it('7 · nothing to publish', () => {
    expect(publishSheetView({ kind: 'ready', preflight: pre({ aheadOfTeam: 0, changes: [] }) })).toMatchObject({ mode: 'nothing', ctaKey: null, sentenceKey: 'publish.sentence.nothing' });
    expect(publishSheetView({ kind: 'done', result: { kind: 'nothing_to_publish' } })).toMatchObject({ mode: 'nothing' });
  });
  it('8 · merged', () => {
    expect(publishSheetView({ kind: 'done', result: { kind: 'merged', iid: 1, mergeCommit: V, webUrl: 'u', pagesUrl: null } })).toMatchObject({ mode: 'merged' });
  });
  it('9 · sent for review / review updated', () => {
    expect(publishSheetView({ kind: 'done', result: { kind: 'in_review', iid: 1, webUrl: 'u', approvals: { required: 1, current: 0 }, pagesUrl: null } })).toMatchObject({ mode: 'sent-for-review' });
    expect(publishSheetView({ kind: 'done', result: { kind: 'review_updated', iid: 1, webUrl: 'u', approvals: { required: 1, current: 0 }, pagesUrl: null } })).toMatchObject({ mode: 'sent-for-review' });
  });
  it('10 · GitLab 403/405 → gitlab-refused with the verbatim message', () => {
    expect(publishSheetView({ kind: 'error', code: 'GITLAB_FORBIDDEN', message: 'GitLab: x', details: { gitlabMessage: '403 Forbidden - nope' }, preflight: pre() })).toMatchObject({ mode: 'gitlab-refused', gitlabMessage: '403 Forbidden - nope' });
    expect(publishSheetView({ kind: 'error', code: 'GITLAB_MERGE_BLOCKED', message: 'blocked', details: { reason: 'blocked' }, preflight: pre() })).toMatchObject({ mode: 'gitlab-refused' });
  });
  it('11 · HISTORY_REF_MOVED → moved (auto re-preflight); other errors → error', () => {
    expect(publishSheetView({ kind: 'error', code: 'HISTORY_REF_MOVED', message: 'moved', preflight: pre() })).toMatchObject({ mode: 'moved', autoRepreflight: true });
    expect(publishSheetView({ kind: 'error', code: 'GITLAB_UNAVAILABLE', message: 'down', preflight: null })).toMatchObject({ mode: 'error' });
  });
});

describe('run sync chip (W-1, J2)', () => {
  const A = 'a'.repeat(40); const B = 'b'.repeat(40); const C = 'c'.repeat(40);
  type Sync = NonNullable<Parameters<typeof runSyncChipState>[0]['sync']>;
  const sync = (over: Partial<Sync>): Sync => ({ state: 'pushed', lastPushVersionId: A, ownHead: A, pushFailures: 0, lastErrorCode: null, ...over });

  it('pushed when this version is the pushed head, or when everything on the line is saved (ownHead === lastPushVersionId)', () => {
    expect(runSyncChipState({ historyVersionId: A, isGitLab: true, isLatest: true, sync: sync({}) })).toBe('pushed');
    // run-1 (A) after run-2 (B) pushed: A is an ancestor of the saved head → still ✓, never pending forever.
    expect(runSyncChipState({ historyVersionId: A, isGitLab: true, isLatest: false, sync: sync({ lastPushVersionId: B, ownHead: B }) })).toBe('pushed');
    // Publish's combine commit C was pushed: the latest message (B) is saved.
    expect(runSyncChipState({ historyVersionId: B, isGitLab: true, isLatest: true, sync: sync({ lastPushVersionId: C, ownHead: C }) })).toBe('pushed');
    // Branch create pushed another line: this line's head equals what was last pushed → saved.
    expect(runSyncChipState({ historyVersionId: B, isGitLab: true, isLatest: true, sync: sync({ lastPushVersionId: C, ownHead: C }) })).toBe('pushed');
  });

  it('pending only for the latest message while the line head is ahead of the pushed head; failed only for the latest message with failures; otherwise hidden', () => {
    expect(runSyncChipState({ historyVersionId: B, isGitLab: true, isLatest: true, sync: sync({ lastPushVersionId: A, ownHead: B, state: 'pending' }) })).toBe('pending');
    expect(runSyncChipState({ historyVersionId: B, isGitLab: true, isLatest: true, sync: null })).toBe('pending');
    expect(runSyncChipState({ historyVersionId: B, isGitLab: true, isLatest: true, sync: sync({ lastPushVersionId: A, ownHead: B, state: 'failed', pushFailures: 1, lastErrorCode: 'GITLAB_UNAVAILABLE' }) })).toBe('failed');
    // An older, unsaved-ish version is not the one being pushed: no chip rather than a stale claim.
    expect(runSyncChipState({ historyVersionId: A, isGitLab: true, isLatest: false, sync: sync({ lastPushVersionId: C, ownHead: B, state: 'pending' }) })).toBeNull();
    expect(runSyncChipState({ historyVersionId: A, isGitLab: true, isLatest: false, sync: sync({ lastPushVersionId: C, ownHead: B, state: 'failed', pushFailures: 2, lastErrorCode: 'GITLAB_UNAVAILABLE' }) })).toBeNull();
    expect(runSyncChipState({ historyVersionId: A, isGitLab: true, isLatest: false, sync: null })).toBeNull();
    // A status without ownHead (older daemon) keeps the id-equality rule.
    expect(runSyncChipState({ historyVersionId: A, isGitLab: true, isLatest: false, sync: { state: 'pushed', lastPushVersionId: B, pushFailures: 0, lastErrorCode: null } })).toBeNull();
    expect(runSyncChipState({ historyVersionId: A, isGitLab: false, isLatest: true, sync: sync({}) })).toBeNull();
    expect(runSyncChipState({ historyVersionId: null, isGitLab: true, isLatest: true, sync: sync({}) })).toBeNull();
    expect(runSyncChipState({ historyVersionId: 'HEAD', isGitLab: true, isLatest: true, sync: sync({}) })).toBeNull();
  });
});

describe('publish sheet: requirement id collision', () => {
  it('REQ_ID_COLLISION offers to move my requirement(s) to new ids', () => {
    const view = publishSheetView({ kind: 'error', code: 'REQ_ID_COLLISION', message: 'x', details: { requirements: ['req-1', 7], action: 'reid' }, preflight: null });
    expect(view).toMatchObject({ mode: 'requirement-collision', ctaKey: 'publish.cta.renumberRequirements', ctaDisabled: false, sentenceKey: 'publish.sentence.requirementCollision', requirementCollisions: ['req-1'] });
    expect(publishSheetView({ kind: 'error', code: 'REQ_ID_COLLISION', message: 'x', details: null, preflight: null }).ctaKey).toBeNull();
  });
});
