// @vitest-environment jsdom
// Review status in the work bar: the pure pill state (in review N/M · approved,
// ready to publish · changes requested · team version updated), the memory
// that turns "my open review disappeared and my line is now in the team
// version" into the published state, the pill's click target (the review
// page), and the author's own "View review" row in the work switcher menu.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectWorkResponse, WorkLine, WorkReviewState } from '@open-design/contracts';

import { ProjectVersionBanner } from '../../src/components/ProjectVersionBanner';
import { ReviewStatusPill } from '../../src/components/ReviewStatusPill';
import { I18nProvider } from '../../src/i18n';
import { EMPTY_REVIEW_MEMORY, lineReviewIid, rememberOwnReview, reviewPillState } from '../../src/runtime/team-work/review-pill';
import { T_HEAD, WORK, mei, mine } from './fixtures';

afterEach(cleanup);

const review = (over: Partial<WorkReviewState> = {}): WorkReviewState => ({ iid: 9, state: 'in-review', approvals: 0, required: 1, canMerge: false, webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/9', updatedAt: 1, ...over });
const withOwn = (line: Partial<WorkLine>): ProjectWorkResponse => ({ ...WORK, mine: [{ ...mine, ...line }] });

describe('reviewPillState (pure)', () => {
  it('maps the own line review to the four states; nothing without a review', () => {
    expect(reviewPillState(withOwn({ publish: review() }), null, EMPTY_REVIEW_MEMORY)).toEqual({ kind: 'in-review', iid: 9, approvals: 0, required: 1 });
    expect(reviewPillState(withOwn({ publish: review({ state: 'approved', approvals: 1, canMerge: true }) }), null, EMPTY_REVIEW_MEMORY)).toEqual({ kind: 'approved', iid: 9 });
    expect(reviewPillState(withOwn({ publish: review({ state: 'changes-requested' }) }), null, EMPTY_REVIEW_MEMORY)).toEqual({ kind: 'changes-requested', iid: 9 });
    expect(reviewPillState(withOwn({ publish: review({ state: 'published' }) }), null, EMPTY_REVIEW_MEMORY)).toEqual({ kind: 'published', iid: 9 });
    expect(reviewPillState(withOwn({ publish: null }), null, EMPTY_REVIEW_MEMORY)).toBeNull();
    expect(reviewPillState(null, null, EMPTY_REVIEW_MEMORY)).toBeNull();
  });

  it('hides while a teammate line or the team version is pinned', () => {
    expect(reviewPillState(withOwn({ publish: review() }), mei, EMPTY_REVIEW_MEMORY)).toBeNull();
    expect(reviewPillState(withOwn({ publish: review() }), WORK.team, EMPTY_REVIEW_MEMORY)).toBeNull();
  });

  it('remembers the open review and shows "team version updated" once it was published, until new work starts', () => {
    const open = withOwn({ publish: review({ state: 'approved', approvals: 1, canMerge: true }) });
    const m1 = rememberOwnReview(EMPTY_REVIEW_MEMORY, open);
    expect(m1.open).toEqual({ iid: 9, ref: mine.ref });
    const published = withOwn({ publish: null, aheadOfTeam: 0, behindTeam: 0, mergedInto: { versionId: T_HEAD, at: 2 } });
    const m2 = rememberOwnReview(m1, published);
    expect(m2).toEqual({ open: null, published: { iid: 9, ref: mine.ref } });
    expect(reviewPillState(published, null, m2)).toEqual({ kind: 'published', iid: 9 });
    // Still published on the next refresh; gone once the line has work of its own again.
    const m3 = rememberOwnReview(m2, published);
    expect(reviewPillState(published, null, m3)).toEqual({ kind: 'published', iid: 9 });
    const moved = withOwn({ publish: null, aheadOfTeam: 1, behindTeam: 0, mergedInto: null });
    const m4 = rememberOwnReview(m3, moved);
    expect(reviewPillState(moved, null, m4)).toBeNull();
    // A review that vanished without the line reaching the team version (closed) is not "published".
    const closed = withOwn({ publish: null, aheadOfTeam: 3, mergedInto: null });
    expect(reviewPillState(closed, null, rememberOwnReview(m1, closed))).toBeNull();
  });

  it('lineReviewIid: an open review on any line but the team version, never a published one', () => {
    expect(lineReviewIid({ ...mine, publish: review() })).toBe(9);
    expect(lineReviewIid(mei)).toBe(4);
    expect(lineReviewIid({ ...mine, publish: null })).toBeNull();
    expect(lineReviewIid({ ...mine, publish: review({ state: 'published' }) })).toBeNull();
    expect(lineReviewIid({ ...mei, mergedInto: { versionId: T_HEAD, at: 1 } })).toBeNull();
  });
});

describe('<ReviewStatusPill>', () => {
  const tree = (work: ProjectWorkResponse, onOpenReview = vi.fn(), locale: 'en' | 'zh-CN' = 'en') => (
    <I18nProvider initial={locale}><ReviewStatusPill work={work} viewingLine={null} onOpenReview={onOpenReview} /></I18nProvider>
  );

  it('renders each state in Chinese and opens the review page on click', () => {
    const onOpenReview = vi.fn();
    const { rerender } = render(tree(withOwn({ publish: review() }), onOpenReview, 'zh-CN'));
    const pill = screen.getByTestId('review-status-pill');
    expect(pill.getAttribute('data-state')).toBe('in-review');
    expect(pill.textContent).toContain('审核中 0/1');
    fireEvent.click(pill);
    expect(onOpenReview).toHaveBeenCalledWith(9);
    rerender(tree(withOwn({ publish: review({ state: 'approved', approvals: 1, canMerge: true }) }), onOpenReview, 'zh-CN'));
    expect(screen.getByTestId('review-status-pill').textContent).toContain('已批准，可发布');
    rerender(tree(withOwn({ publish: review({ state: 'changes-requested' }) }), onOpenReview, 'zh-CN'));
    expect(screen.getByTestId('review-status-pill').textContent).toContain('需要修改');
    // Live: the review is merged → the same mounted pill says the team version was updated.
    rerender(tree(withOwn({ publish: null, aheadOfTeam: 0, behindTeam: 0, mergedInto: { versionId: T_HEAD, at: 2 } }), onOpenReview, 'zh-CN'));
    expect(screen.getByTestId('review-status-pill').textContent).toContain('团队版本已更新');
    fireEvent.click(screen.getByTestId('review-status-pill'));
    expect(onOpenReview).toHaveBeenLastCalledWith(9);
  });

  it('renders nothing without an open review', () => {
    render(tree(withOwn({ publish: null })));
    expect(screen.queryByTestId('review-status-pill')).toBeNull();
  });
});

describe('work bar: own review', () => {
  const tree = (props: Partial<Parameters<typeof ProjectVersionBanner>[0]>) => (
    <I18nProvider initial="en"><ProjectVersionBanner version={null} canRestore={false} onBackToCurrent={vi.fn()} onRestore={vi.fn()} {...props} /></I18nProvider>
  );

  it('shows the pill and a "View review" row action for the author\'s own line with an open review', () => {
    const onOpenReview = vi.fn();
    render(tree({ work: withOwn({ publish: review({ approvals: 0, required: 1 }) }), onOpenReview }));
    expect(screen.getByTestId('review-status-pill').textContent).toContain('In review 0/1');
    fireEvent.click(screen.getByTestId('work-switcher-trigger'));
    fireEvent.click(screen.getByTestId('work-line-review-mine'));
    expect(onOpenReview).toHaveBeenCalledWith(9);
  });

  it('no "View review" row for an own line without a review', () => {
    render(tree({ work: withOwn({ publish: null }), onOpenReview: vi.fn() }));
    fireEvent.click(screen.getByTestId('work-switcher-trigger'));
    expect(screen.queryByTestId('work-line-review-mine')).toBeNull();
    expect(screen.queryByTestId('review-status-pill')).toBeNull();
  });
});
