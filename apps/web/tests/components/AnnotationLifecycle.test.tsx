// @vitest-environment jsdom
// Annotation lifecycle on a comment card and in the project 批注 list:
// status chip, latest send, "在对话中查看" (conversation jump event), "查看修改"
// (before/after compare event), verify / reopen through the review routes,
// and the project list's filters.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreviewComment } from '@open-design/contracts';
import { AnnotationLifecycle } from '../../src/components/AnnotationLifecycle';
import { ProjectAnnotationsDialog } from '../../src/components/ProjectAnnotationsDialog';
import { en } from '../../src/i18n/locales/en';
import { CONVERSATION_JUMP_EVENT } from '../../src/providers/annotations';

const V1 = 'a'.repeat(40);
const V2 = 'b'.repeat(40);
const t = (key: string, vars?: Record<string, string | number>) => {
  let text = (en as unknown as Record<string, string>)[key] ?? key;
  for (const [name, value] of Object.entries(vars ?? {})) text = text.replace(`{${name}}`, String(value));
  return text;
};
const formatTime = () => 'just now';
const base = (over: Partial<PreviewComment> = {}): PreviewComment => ({
  id: 'cmt-1', projectId: 'p1', conversationId: 'c1', filePath: 'pages/list.html', elementId: 'e', selector: '#e', label: 'h1', text: 'Hero', position: { x: 0, y: 0, width: 0, height: 0 }, htmlHint: '', note: 'Make it smaller', status: 'open', createdAt: 1, updatedAt: 1, authorMemberId: 'm-rui', ...over,
});
const fixed = base({
  status: 'needs_review',
  lifecycle: {
    sendCount: 1,
    runIds: ['run-1'],
    latestSend: { runId: 'run-1', conversationId: 'conv-1', userMessageId: 'um-1', assistantMessageId: 'am-1', startedBy: { userId: 'u', name: 'Olga' }, lineRef: 'od/42-olga/main', sentAt: 1, outcome: 'needs_review', outcomeAt: 2, outcomeReason: null, versionId: V2, baseVersionId: V1, relatedFiles: ['pages/list.html'], pageChanged: true, pageMissing: false },
    resolution: { runId: 'run-1', conversationId: 'conv-1', assistantMessageId: 'am-1', versionId: V2, baseVersionId: V1, lineRef: 'od/42-olga/main', relatedFiles: ['pages/list.html'], pageChanged: true, pageMissing: false, answeredInChat: false, resolvedAt: 2 },
    lastFix: null,
  },
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('AnnotationLifecycle', () => {
  it('shows the needs-review state with the sender and both back-links', () => {
    const jumps: unknown[] = [];
    const compares: unknown[] = [];
    const onJump = (e: Event) => jumps.push((e as CustomEvent).detail);
    const onCompare = (e: Event) => compares.push((e as CustomEvent).detail);
    window.addEventListener(CONVERSATION_JUMP_EVENT, onJump);
    window.addEventListener('od:history-compare', onCompare);
    render(<AnnotationLifecycle comment={fixed} projectId="p1" canReview t={t as never} formatTime={formatTime} />);
    expect(screen.getByTestId('annotation-status-chip').textContent).toBe('Needs review');
    expect(screen.getByTestId('annotation-latest-send').textContent).toContain('Sent by Olga');
    expect(screen.getByTestId('annotation-resolution').textContent).toContain(`Fixed in version ${V2.slice(0, 7)}`);
    fireEvent.click(screen.getByTestId('annotation-view-conversation'));
    fireEvent.click(screen.getByTestId('annotation-view-changes'));
    expect(jumps).toEqual([{ projectId: 'p1', conversationId: 'conv-1', messageId: 'am-1' }]);
    expect(compares).toEqual([{ projectId: 'p1', from: V1, to: V2, path: 'pages/list.html' }]);
    window.removeEventListener(CONVERSATION_JUMP_EVENT, onJump);
    window.removeEventListener('od:history-compare', onCompare);
  });

  it('verifies through the review route and reports the updated annotation', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ annotation: { ...fixed, status: 'verified' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const onChanged = vi.fn();
    render(<AnnotationLifecycle comment={fixed} projectId="p1" canReview onChanged={onChanged} t={t as never} formatTime={formatTime} />);
    fireEvent.click(screen.getByTestId('annotation-verify'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ status: 'verified' })));
    expect(fetchMock).toHaveBeenCalledWith('/api/projects/p1/annotations/cmt-1/verify', expect.objectContaining({ method: 'POST' }));
  });

  it('reopens with a note; a refusal says who may do it', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'not permitted' }), { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<AnnotationLifecycle comment={fixed} projectId="p1" canReview t={t as never} formatTime={formatTime} />);
    fireEvent.click(screen.getByTestId('annotation-reopen'));
    fireEvent.change(screen.getByTestId('annotation-reopen-note'), { target: { value: 'still too tall' } });
    fireEvent.click(screen.getByTestId('annotation-reopen-confirm'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe(en['annotations.reviewNotPermitted']);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ note: 'still too tall' });
  });

  it('shows a superseded fix as history and an answered question without a compare', () => {
    const reopened = { ...fixed, status: 'reopened' as const, lifecycle: { ...fixed.lifecycle!, lastFix: fixed.lifecycle!.resolution, resolution: null } };
    const { rerender } = render(<AnnotationLifecycle comment={reopened} projectId="p1" canReview t={t as never} formatTime={formatTime} />);
    expect(screen.queryByTestId('annotation-resolution')).toBeNull();
    expect(screen.getByTestId('annotation-previous-fix').textContent).toContain(V2.slice(0, 7));
    expect(screen.queryByTestId('annotation-view-changes')).toBeNull();
    const answered = { ...fixed, lifecycle: { ...fixed.lifecycle!, resolution: { ...fixed.lifecycle!.resolution!, answeredInChat: true, versionId: '' } } };
    rerender(<AnnotationLifecycle comment={answered} projectId="p1" canReview t={t as never} formatTime={formatTime} />);
    expect(screen.getByTestId('annotation-resolution').textContent).toBe(en['annotations.answeredInChat']);
    expect(screen.queryByTestId('annotation-view-changes')).toBeNull();
  });

  it('hides review buttons without permission and renders nothing for a never-sent open annotation', () => {
    const { container, rerender } = render(<AnnotationLifecycle comment={fixed} projectId="p1" canReview={false} t={t as never} formatTime={formatTime} />);
    expect(screen.queryByTestId('annotation-verify')).toBeNull();
    expect(screen.queryByTestId('annotation-reopen')).toBeNull();
    rerender(<AnnotationLifecycle comment={base()} projectId="p1" canReview t={t as never} formatTime={formatTime} />);
    expect(container.querySelector('[data-testid="annotation-lifecycle"]')).toBeNull();
  });
});

describe('ProjectAnnotationsDialog', () => {
  it('lists every page\'s annotations and filters by status, mine and page', async () => {
    const load = vi.fn(async () => [
      fixed,
      base({ id: 'o1', note: 'Open on detail', filePath: 'pages/detail.html', authorMemberId: 'm-olga' }),
      base({ id: 'v1', note: 'Verified one', status: 'verified', anchorState: 'lost' }),
    ]);
    render(<ProjectAnnotationsDialog projectId="p1" myMemberId="m-rui" canReviewOthers onClose={vi.fn()} t={t as never} formatTime={formatTime} load={load} />);
    await waitFor(() => expect(screen.getAllByTestId('project-annotations-item')).toHaveLength(2));
    expect(load).toHaveBeenCalledWith('p1', { status: 'all' }, undefined);
    fireEvent.click(screen.getByTestId('project-annotations-filter-needs_review'));
    expect(screen.getAllByTestId('project-annotations-item').map((n) => n.getAttribute('data-comment-id'))).toEqual(['cmt-1']);
    fireEvent.click(screen.getByTestId('project-annotations-filter-resolved'));
    expect(screen.getAllByTestId('project-annotations-item').map((n) => n.getAttribute('data-comment-id'))).toEqual(['v1']);
    // The marked element is gone after the fix: the stored snippet still shows.
    expect(screen.getByTestId('project-annotations-dialog').textContent).toContain(en['annotations.elementGone']);
    fireEvent.click(screen.getByTestId('project-annotations-filter-all'));
    fireEvent.click(screen.getByTestId('project-annotations-mine'));
    expect(screen.getAllByTestId('project-annotations-item').map((n) => n.getAttribute('data-comment-id')).sort()).toEqual(['cmt-1', 'v1']);
    fireEvent.click(screen.getByTestId('project-annotations-mine'));
    fireEvent.change(screen.getByTestId('project-annotations-page'), { target: { value: 'pages/detail.html' } });
    expect(screen.getAllByTestId('project-annotations-item').map((n) => n.getAttribute('data-comment-id'))).toEqual(['o1']);
  });
});
