// @vitest-environment jsdom
// The single re-submit home: "Update from your work" on the review page does
// the update itself — one preflight, one publish carrying the preflighted
// head, then the page re-reads the review. Nothing new → a sentence, no
// publish (an already-approved review must never publish by accident).
// Pages changed on both sides → the clash resolver, no publish.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublishPreflight } from '@open-design/contracts';

import { ReviewView } from '../../src/components/ReviewView';
import { I18nProvider } from '../../src/i18n';
import { LINE_HEAD, review } from './fixtures';

vi.mock('../../src/components/VersionCompareView', () => ({ VersionCompareView: () => <div data-testid="version-compare-view" /> }));

afterEach(cleanup);

const NEW_HEAD = 'e'.repeat(40);
const authorReview = () => review({ approvals: { required: 1, policy: 'requires_approval', approvedBy: [], count: 0, self: false, author: true }, canApprove: false });
const pre = (over: Partial<PublishPreflight> = {}): PublishPreflight => ({
  ownHead: NEW_HEAD, teamHead: 'd'.repeat(40), mergeBase: 'b'.repeat(40), aheadOfTeam: 2, behindTeam: 0, changes: [], clashes: [],
  policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 }, review: { iid: 12, state: 'opened', approvals: 0, required: 1, webUrl: 'u', updatedAt: 1, canMerge: false }, pagesUrl: null, ...over,
});

function mount(seams: { preflight: (...a: unknown[]) => Promise<unknown>; publish: (...a: unknown[]) => Promise<unknown>; fetchReview?: (...a: unknown[]) => Promise<unknown> }, onResolve = vi.fn()) {
  const fetchReview = vi.fn(seams.fetchReview ?? (async () => authorReview()));
  render(<I18nProvider initial="en"><ReviewView projectId="p1" iid={12} onClose={vi.fn()} allowUpdateFromYourWork onResolve={onResolve} fetchReview={fetchReview as never} preflight={seams.preflight as never} publish={seams.publish as never} approve={vi.fn() as never} unapprove={vi.fn() as never} requestChanges={vi.fn() as never} merge={vi.fn() as never} /></I18nProvider>);
  return { fetchReview };
}

describe('ReviewView — Update from your work', () => {
  it('preflights, publishes the preflighted head once, and re-reads the review', async () => {
    const preflight = vi.fn(async () => pre());
    const publish = vi.fn(async (..._args: unknown[]) => ({ kind: 'review_updated', iid: 12, webUrl: 'u', approvals: { required: 1, current: 0 }, pagesUrl: null }));
    const { fetchReview } = mount({ preflight, publish });
    await waitFor(() => expect(screen.getByTestId('review-state').getAttribute('data-mode')).toBe('author-view'));
    const reads = fetchReview.mock.calls.length;
    fireEvent.click(screen.getByTestId('review-update-from-your-work'));
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(publish.mock.calls[0]![0]).toBe('p1');
    expect(publish.mock.calls[0]![1]).toEqual({ expectedOwnHead: NEW_HEAD });
    await waitFor(() => expect(fetchReview.mock.calls.length).toBeGreaterThan(reads));
  });

  it('nothing new since the review was sent → a sentence, never a publish', async () => {
    const preflight = vi.fn(async () => pre({ ownHead: LINE_HEAD, review: { iid: 12, state: 'opened', approvals: 1, required: 1, webUrl: 'u', updatedAt: 1, canMerge: true } }));
    const publish = vi.fn();
    mount({ preflight, publish });
    await waitFor(() => expect(screen.getByTestId('review-update-from-your-work')).toBeTruthy());
    fireEvent.click(screen.getByTestId('review-update-from-your-work'));
    await waitFor(() => expect(screen.getByTestId('review-update-notice').textContent).toBe('This review already has your latest versions.'));
    expect(publish).not.toHaveBeenCalled();
  });

  it('pages changed on both sides → opens the clash resolver, no publish', async () => {
    const preflight = vi.fn(async () => pre({ clashes: ['index.html'], behindTeam: 1 }));
    const publish = vi.fn();
    const onResolve = vi.fn();
    mount({ preflight, publish }, onResolve);
    await waitFor(() => expect(screen.getByTestId('review-update-from-your-work')).toBeTruthy());
    fireEvent.click(screen.getByTestId('review-update-from-your-work'));
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(publish).not.toHaveBeenCalled();
  });
});
