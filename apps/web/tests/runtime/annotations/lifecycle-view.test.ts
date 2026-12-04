// Annotation lifecycle view rules: status tones, which review buttons a status
// offers, the panel / project-list filters (same rule as the daemon), page
// grouping, and the two jump targets (conversation message, before/after).
import { describe, expect, it } from 'vitest';
import type { PreviewComment } from '@open-design/contracts';
import {
  annotationComparePair,
  annotationJumpTarget,
  annotationReviewActions,
  annotationStatusTone,
  filterAnnotations,
  groupAnnotationsByPage,
} from '../../../src/runtime/annotations/lifecycle-view';
import { annotationsForRun } from '../../../src/runtime/annotations/project-annotations-store';

const V1 = 'a'.repeat(40);
const V2 = 'b'.repeat(40);
const comment = (over: Partial<PreviewComment>): PreviewComment => ({
  id: 'c', projectId: 'p1', conversationId: 'c1', filePath: 'pages/list.html', elementId: 'e', selector: '#e', label: 'h1', text: '', position: { x: 0, y: 0, width: 0, height: 0 }, htmlHint: '', note: 'n', status: 'open', createdAt: 1, updatedAt: 1, ...over,
});
const sent = (runId: string, over: Record<string, unknown> = {}) => ({
  runId, conversationId: 'conv-9', userMessageId: 'um-1', assistantMessageId: 'am-1', startedBy: { userId: 'u', name: 'Olga' }, lineRef: null, sentAt: 1, outcome: null, outcomeAt: null, outcomeReason: null, versionId: null, baseVersionId: null, relatedFiles: [], pageChanged: null, pageMissing: false, ...over,
});

describe('annotation lifecycle view', () => {
  it('maps statuses to tones and review buttons', () => {
    expect(annotationStatusTone('applying')).toBe('progress');
    expect(annotationStatusTone('needs_review')).toBe('attention');
    expect(annotationStatusTone('failed')).toBe('danger');
    expect(annotationStatusTone('verified')).toBe('success');
    expect(annotationStatusTone('reopened')).toBe('neutral');
    expect(annotationReviewActions('needs_review')).toEqual({ verify: true, reopen: true });
    expect(annotationReviewActions('verified')).toEqual({ verify: false, reopen: true });
    expect(annotationReviewActions('applying')).toEqual({ verify: false, reopen: false });
    expect(annotationReviewActions('open')).toEqual({ verify: false, reopen: false });
  });

  it('filters by lifecycle status, mine and page', () => {
    const list = [
      comment({ id: 'o', status: 'open', authorMemberId: 'm1' }),
      comment({ id: 'r', status: 'reopened', authorMemberId: 'm2' }),
      comment({ id: 's', status: 'applying', authorMemberId: 'm1', filePath: 'pages/detail.html' }),
      comment({ id: 'n', status: 'needs_review', authorMemberId: 'm1' }),
      comment({ id: 'v', status: 'verified', authorMemberId: 'm1' }),
    ];
    const ids = (status: Parameters<typeof filterAnnotations>[1]['status'], mine = false, file: string | null = null, me: string | null = 'm1') =>
      filterAnnotations(list, { status, mine, file }, me).map((c) => c.id);
    expect(ids('unresolved')).toEqual(['o', 'r', 's', 'n']);
    expect(ids('open')).toEqual(['o', 'r']);
    expect(ids('sent')).toEqual(['s']);
    expect(ids('resolved')).toEqual(['v']);
    expect(ids('all', true)).toEqual(['o', 's', 'n', 'v']);
    expect(ids('all', true, null, null)).toEqual([]);
    expect(ids('all', false, 'pages/detail.html')).toEqual(['s']);
  });

  it('groups by page, newest first', () => {
    const groups = groupAnnotationsByPage([
      comment({ id: 'b1', filePath: 'b.html', createdAt: 1 }),
      comment({ id: 'a1', filePath: 'a.html', createdAt: 1 }),
      comment({ id: 'b2', filePath: 'b.html', createdAt: 2 }),
    ]);
    expect(groups.map((g) => [g.filePath, g.annotations.map((c) => c.id)])).toEqual([['a.html', ['a1']], ['b.html', ['b2', 'b1']]]);
  });

  it('jumps to the fixing run\'s message and compares the version before with the fix', () => {
    const fixed = comment({
      lifecycle: {
        sendCount: 2,
        runIds: ['run-2', 'run-1'],
        latestSend: sent('run-2', { conversationId: 'conv-2', assistantMessageId: 'am-2' }) as never,
        resolution: { runId: 'run-2', conversationId: 'conv-2', assistantMessageId: 'am-2', versionId: V2, baseVersionId: V1, lineRef: null, relatedFiles: [], pageChanged: true, pageMissing: false, answeredInChat: false, resolvedAt: 2 },
        lastFix: null,
      },
    });
    expect(annotationJumpTarget(fixed)).toEqual({ conversationId: 'conv-2', messageId: 'am-2' });
    expect(annotationComparePair(fixed)).toEqual({ from: V1, to: V2, path: 'pages/list.html' });
    const inFlight = comment({ lifecycle: { sendCount: 1, runIds: ['run-1'], latestSend: sent('run-1', { assistantMessageId: null }) as never, resolution: null, lastFix: null } });
    expect(annotationJumpTarget(inFlight)).toEqual({ conversationId: 'conv-9', messageId: 'um-1' });
    expect(annotationComparePair(inFlight)).toBeNull();
    expect(annotationJumpTarget(comment({}))).toBeNull();
    // The page left its path in the fixing version: compare the whole change list.
    const moved = comment({ lifecycle: { ...fixed.lifecycle!, resolution: { ...fixed.lifecycle!.resolution!, pageMissing: true } } });
    expect(annotationComparePair(moved)).toEqual({ from: V1, to: V2, path: null });
    // An answer in the conversation has nothing to compare.
    const answered = comment({ lifecycle: { ...fixed.lifecycle!, resolution: { ...fixed.lifecycle!.resolution!, answeredInChat: true } } });
    expect(annotationComparePair(answered)).toBeNull();
  });

  it('finds the annotations a run carried', () => {
    const list = [
      comment({ id: 'x', lifecycle: { sendCount: 1, runIds: ['run-1'], latestSend: null, resolution: null, lastFix: null } }),
      comment({ id: 'y', lifecycle: { sendCount: 2, runIds: ['run-2', 'run-1'], latestSend: null, resolution: null, lastFix: null } }),
      comment({ id: 'z' }),
    ];
    expect(annotationsForRun(list, 'run-1').map((c) => c.id)).toEqual(['x', 'y']);
    expect(annotationsForRun(list, 'run-2').map((c) => c.id)).toEqual(['y']);
    expect(annotationsForRun(list, null)).toEqual([]);
  });
});
