// @vitest-environment jsdom
// W-rv-b — `ReviewView` renders the Added / Changed / Removed groups from the
// DTO, mounts one `VersionCompareView` for the selected changed page with
// `from = compare.from` / `to = compare.to`, shows no button whose `can*` is
// false, and an Approve click posts once then re-fetches. No git vocabulary.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ReviewView } from '../../src/components/ReviewView';
import { I18nProvider } from '../../src/i18n';
import { ProjectGitLabRequestError } from '../../src/providers/project-gitlab';
import { approver, BASE, LINE_HEAD, liveReview, review } from './fixtures';

const compareProps: Array<{ from: string; to: string; initialPath: string | null | undefined; beforePath?: string | null }> = [];
vi.mock('../../src/components/VersionCompareView', () => ({
  VersionCompareView: (props: { from: string; to: string; initialPath?: string | null; beforePath?: string | null; hidePathPicker?: boolean }) => {
    compareProps.push({ from: props.from, to: props.to, initialPath: props.initialPath, beforePath: props.beforePath });
    return <div data-testid="version-compare-view" data-from={props.from} data-to={props.to} data-path={props.initialPath ?? ''} data-before-path={props.beforePath ?? ''} data-hide-picker={props.hidePathPicker ? 'true' : 'false'} />;
  },
}));

afterEach(() => { cleanup(); compareProps.length = 0; });

const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;

function mount(seams: { fetchReview: (...a: unknown[]) => Promise<unknown>; approve?: (...a: unknown[]) => Promise<unknown>; merge?: (...a: unknown[]) => Promise<unknown>; requestChanges?: (...a: unknown[]) => Promise<unknown>; unapprove?: (...a: unknown[]) => Promise<unknown> }, onClose = vi.fn()) {
  render(<I18nProvider initial="en"><ReviewView projectId="p1" iid={12} onClose={onClose} onOpenTeamVersion={vi.fn()} allowUpdateFromYourWork fetchReview={seams.fetchReview as never} approve={(seams.approve ?? vi.fn()) as never} unapprove={(seams.unapprove ?? vi.fn()) as never} requestChanges={(seams.requestChanges ?? vi.fn()) as never} merge={(seams.merge ?? vi.fn()) as never} /></I18nProvider>);
}

describe('ReviewView (W-rv-b)', () => {
  it('needs-review: groups, compare on the changed page, only Approve + Ask for changes; Approve posts once and re-fetches', async () => {
    const dto = review();
    const approvedDto = review({ approvals: { ...dto.approvals, approvedBy: [approver()], count: 1, self: true }, canApprove: false, canUnapprove: true, canMerge: true, mergeBlockedBy: null });
    const fetchReview = vi.fn().mockResolvedValueOnce(dto).mockResolvedValueOnce(approvedDto);
    const approve = vi.fn(async () => approvedDto);
    mount({ fetchReview, approve });
    expect(screen.getByTestId('review-view').getAttribute('data-mode')).toBe('loading');
    await waitFor(() => expect(screen.getByTestId('review-state').getAttribute('data-mode')).toBe('needs-review'));
    expect(screen.getByTestId('review-title').textContent).toContain("Review · Mei's work");
    expect(screen.getByTestId('review-title').textContent).toContain('Team version');
    expect(screen.getByText('0 of 1 approvals')).toBeTruthy();
    expect(screen.getByTestId('review-page-pricing.html').textContent).toContain('Added');
    expect(screen.getByTestId('review-page-index.html').textContent).toContain('Changed');
    // The removed image is a resource, inside the collapsed files group.
    expect(screen.getByTestId('review-files-toggle').textContent).toContain('1 file');
    fireEvent.click(screen.getByTestId('review-files-toggle'));
    expect(screen.getByTestId('review-file-old-hero.svg').textContent).toContain('Removed');
    // The changed page opens in the compare view: merge base → line head.
    const compare = screen.getByTestId('version-compare-view');
    expect(compare.getAttribute('data-from')).toBe(BASE);
    expect(compare.getAttribute('data-to')).toBe(LINE_HEAD);
    expect(compare.getAttribute('data-path')).toBe('index.html');
    // Selecting the added page swaps the compare: the before side is the merge base, where the page does not exist.
    fireEvent.click(screen.getByTestId('review-page-pricing.html'));
    await waitFor(() => expect(screen.getByTestId('version-compare-view').getAttribute('data-path')).toBe('pricing.html'));
    expect(screen.getByTestId('version-compare-view').getAttribute('data-from')).toBe(BASE);
    // R1: no Publish, no Withdraw.
    expect(screen.queryByTestId('review-merge')).toBeNull();
    expect(screen.queryByTestId('review-unapprove')).toBeNull();
    expect(screen.getByTestId('review-request-changes')).toBeTruthy();
    fireEvent.click(screen.getByTestId('review-approve'));
    await waitFor(() => expect(screen.getByTestId('review-state').getAttribute('data-mode')).toBe('ready-to-publish'));
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]!.slice(0, 2)).toEqual(['p1', 12]);
    expect(fetchReview).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('review-merge')).toBeTruthy();
    expect(screen.getByTestId('review-unapprove')).toBeTruthy();
    expect(document.body.textContent!.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
    expect(document.body.textContent).not.toMatch(/[0-9a-f]{40}/u);
  });

  it('Publish now sends the looked-at head; 403 → refused with the GitLab sentence, reload follows the DTO; Ask for changes posts the note', async () => {
    const ready = review({ approvals: { required: 1, policy: 'requires_approval', approvedBy: [approver()], count: 1, self: true, author: false }, canApprove: false, canUnapprove: true, canMerge: true, mergeBlockedBy: null });
    const merged = review({ ...ready, state: 'merged', canUnapprove: false, canMerge: false, mergeBlockedBy: 'merged', mergedAt: Date.now() });
    const fetchReview = vi.fn().mockResolvedValueOnce(ready).mockResolvedValueOnce(ready).mockResolvedValueOnce(ready).mockResolvedValue(merged);
    const merge = vi.fn().mockRejectedValueOnce(new ProjectGitLabRequestError(403, 'GITLAB_FORBIDDEN', 'GitLab: 403 Forbidden - protected', { gitlabMessage: '403 Forbidden - protected' })).mockResolvedValueOnce(merged);
    const requestChanges = vi.fn(async () => ready);
    mount({ fetchReview, merge, requestChanges });
    await waitFor(() => expect(screen.getByTestId('review-state').getAttribute('data-mode')).toBe('ready-to-publish'));
    fireEvent.click(screen.getByTestId('review-merge'));
    await waitFor(() => expect(screen.getByTestId('review-state').getAttribute('data-mode')).toBe('refused'));
    expect(merge.mock.calls[0]!.slice(0, 3)).toEqual(['p1', 12, { expectedLineHead: LINE_HEAD }]);
    expect(screen.getByText(/GitLab did not allow this/u)).toBeTruthy();
    expect(screen.getByText(/403 Forbidden - protected/u)).toBeTruthy();
    // The refusal reloaded the DTO; buttons follow it (still can merge).
    expect(screen.getByTestId('review-merge')).toBeTruthy();
    fireEvent.click(screen.getByTestId('review-request-changes'));
    fireEvent.change(screen.getByTestId('review-note'), { target: { value: 'Tighten the hero copy' } });
    fireEvent.click(screen.getByTestId('review-note-send'));
    await waitFor(() => expect(requestChanges).toHaveBeenCalledTimes(1));
    expect(requestChanges.mock.calls[0]!.slice(0, 3)).toEqual(['p1', 12, { note: 'Tighten the hero copy' }]);
    fireEvent.click(screen.getByTestId('review-merge'));
    await waitFor(() => expect(screen.getByTestId('review-state').getAttribute('data-mode')).toBe('merged'));
    expect(screen.getByTestId('review-open-team-version')).toBeTruthy();
  });

  it('author-view hides Approve and offers Update from your work; not-found renders the sentence', async () => {
    render(<I18nProvider initial="en"><ReviewView projectId="p1" iid={12} onClose={vi.fn()} onOpenTeamVersion={vi.fn()} allowUpdateFromYourWork fetchReview={(async () => review({ approvals: { required: 1, policy: 'requires_approval', approvedBy: [], count: 0, self: false, author: true }, canApprove: false })) as never} approve={vi.fn() as never} unapprove={vi.fn() as never} requestChanges={vi.fn() as never} merge={vi.fn() as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('review-state').getAttribute('data-mode')).toBe('author-view'));
    expect(screen.queryByTestId('review-approve')).toBeNull();
    // The re-submit itself is covered in ReviewView.update.test.tsx.
    expect(screen.getByTestId('review-update-from-your-work')).toBeTruthy();
    cleanup();
    mount({ fetchReview: async () => { throw new ProjectGitLabRequestError(404, 'REVIEW_NOT_FOUND', 'gone'); } });
    await waitFor(() => expect(screen.getByTestId('review-state').getAttribute('data-mode')).toBe('not-found'));
    expect(screen.getByText('This review is no longer here.')).toBeTruthy();
  });

  it('B17: a renamed page compares against its old name; a page changed only through a stylesheet is one page row "via styles"; the stylesheet opens as a text diff', async () => {
    const dto = review({
      changes: [
        { path: 'pricing.html', status: 'R', kind: 'page', compare: { from: BASE, to: LINE_HEAD }, renamedFrom: 'plans.html' },
        { path: 'styles.css', status: 'M', kind: 'code', compare: { from: BASE, to: LINE_HEAD }, affectsPages: ['about.html', 'pricing.html'] },
      ],
    });
    mount({ fetchReview: vi.fn().mockResolvedValue(dto) });
    await waitFor(() => expect(screen.getByTestId('version-compare-view').getAttribute('data-path')).toBe('pricing.html'));
    expect(screen.getByTestId('version-compare-view').getAttribute('data-before-path')).toBe('plans.html');
    expect(screen.getByTestId('review-page-pricing.html').textContent).toContain('was plans.html');
    expect(screen.getByTestId('review-page-pricing.html').textContent).not.toContain('via');
    const about = screen.getByTestId('review-page-about.html');
    expect(about.textContent).toContain('Changed');
    expect(screen.getByTestId('review-page-via-about.html').textContent).toBe('via styles');
    expect(screen.queryByText(/Changed \(via/u)).toBeNull();
    fireEvent.click(about);
    await waitFor(() => expect(screen.getByTestId('version-compare-view').getAttribute('data-path')).toBe('about.html'));
    expect(screen.getByTestId('version-compare-view').getAttribute('data-from')).toBe(BASE);
    expect(screen.getByTestId('version-compare-view').getAttribute('data-to')).toBe(LINE_HEAD);
    expect(screen.getByTestId('version-compare-view').getAttribute('data-before-path')).toBe('');
    // The stylesheet itself opens from the files group (the compare view shows it as a text diff).
    fireEvent.click(screen.getByTestId('review-files-toggle'));
    expect(screen.getByTestId('review-file-styles.css').textContent).toContain('Affects about.html, pricing.html');
    fireEvent.click(screen.getByTestId('review-file-styles.css'));
    await waitFor(() => expect(screen.getByTestId('version-compare-view').getAttribute('data-path')).toBe('styles.css'));
  });

  it('B18: the live 14-file review lists its 3 pages first, collapses 10 files into one group and the Flow save into one canvas-snapshots row, opens the first page without a click, and ↑/↓ move between pages', async () => {
    mount({ fetchReview: vi.fn().mockResolvedValue(liveReview()) });
    await waitFor(() => expect(screen.getByTestId('version-compare-view').getAttribute('data-path')).toBe('checkout.html'));
    // The list is the selector: the compare view's own page picker is hidden.
    expect(screen.getByTestId('version-compare-view').getAttribute('data-hide-picker')).toBe('true');
    const list = screen.getByTestId('review-pages');
    expect(list.getAttribute('role')).toBe('listbox');
    expect([...list.querySelectorAll('[role="option"]')].map((o) => o.getAttribute('data-path'))).toEqual(['checkout.html', 'index.html', 'pricing.html']);
    expect(screen.getByTestId('review-page-checkout.html').getAttribute('aria-selected')).toBe('true');
    // Pages come before the files group in the document.
    const filesGroup = screen.getByTestId('review-files');
    expect(list.compareDocumentPosition(filesGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('review-files-toggle').textContent).toBe('Styles & scripts · 10 files · affects 3 pages');
    // #9: the Flow save is one folded row after the files, not a counted file.
    expect(screen.getByTestId('review-canvas-snapshots-toggle').textContent).toBe('Canvas snapshots ×1');
    expect(filesGroup.compareDocumentPosition(screen.getByTestId('review-canvas-snapshots')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('review-files-toggle').getAttribute('aria-expanded')).toBe('false');
    // No per-asset "Changed (via …)" groups, no page listed twice.
    expect(screen.queryByText(/Changed \(via/u)).toBeNull();
    expect(screen.getAllByText('index.html')).toHaveLength(1);
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    await waitFor(() => expect(screen.getByTestId('version-compare-view').getAttribute('data-path')).toBe('index.html'));
    expect(screen.getByTestId('review-page-index.html').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    await waitFor(() => expect(screen.getByTestId('version-compare-view').getAttribute('data-path')).toBe('pricing.html'));
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    await waitFor(() => expect(screen.getByTestId('version-compare-view').getAttribute('data-path')).toBe('index.html'));
    // Expanded: styles & scripts, then a Resources subgroup; each row names the pages it affects.
    fireEvent.click(screen.getByTestId('review-files-toggle'));
    expect(screen.getByTestId('review-files-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('review-file-tokens.css').textContent).toContain('Affects checkout.html, index.html, pricing.html');
    expect(screen.getByTestId('review-files-resources').textContent).toContain('Resources');
    expect(screen.getByTestId('review-files-resources').textContent).not.toContain('od-flow/flow.json');
    fireEvent.click(screen.getByTestId('review-canvas-snapshots-toggle'));
    expect(screen.getByTestId('review-file-od-flow/flow.json').tabIndex).toBe(0);
  });
});
