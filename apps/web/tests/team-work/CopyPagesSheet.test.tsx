// @vitest-environment jsdom
// F14e W-copy (component) — the sheet lists the compare files pre-checked,
// posts without acknowledgement first, turns `needsAcknowledgement` into the
// confirm state (H), copies with `acknowledgePresence` on confirm (I), and
// re-preflights once on HISTORY_REF_MOVED. No ref / hex renders.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CopyPagesRequest, ProjectHistoryCompareResponse } from '@open-design/contracts';

import { CopyPagesSheet } from '../../src/components/CopyPagesSheet';
import { I18nProvider } from '../../src/i18n';
import { TeamWorkRequestError } from '../../src/providers/team-work';
import { A_HEAD, HEX40, M_HEAD, REF_RE, mei, mine, summary } from './fixtures';

afterEach(cleanup);

const compare = async (): Promise<ProjectHistoryCompareResponse> => ({
  from: mine.head!, to: mei.head!,
  files: [{ path: 'pricing.html', status: 'modified', kind: 'html' as never }, { path: 'about.html', status: 'added', kind: 'html' as never }],
} as never);

describe('CopyPagesSheet (W-copy)', () => {
  it('lists, asks, then copies with acknowledgement; output carries no ref or hex', async () => {
    const calls: CopyPagesRequest[] = [];
    const copy = vi.fn(async (_p: string, body: CopyPagesRequest) => {
      calls.push(body);
      if (!body.acknowledgePresence) return { needsAcknowledgement: true as const, presence: mei.presence };
      return { version: { ...summary(A_HEAD, 'copy', 'Ada', 1), kind: 'revert' as const, restoredFrom: { versionId: M_HEAD } }, copied: body.paths, skipped: [] };
    });
    const onCopied = vi.fn();
    render(<I18nProvider initial="en"><CopyPagesSheet projectId="p1" from={mei} mine={mine} onClose={vi.fn()} onCopied={onCopied} compare={compare} copy={copy as never} /></I18nProvider>);
    expect(screen.getByText("Copy pages from Mei's work?")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
    expect(screen.getAllByRole('checkbox').every((c) => (c as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(screen.getByLabelText('about.html'));
    fireEvent.click(screen.getByTestId('copy-pages-cta'));
    await waitFor(() => expect(screen.getByTestId('copy-pages-confirm')).toBeTruthy());
    expect(calls[0]).toEqual({ fromRef: mei.ref, paths: ['pricing.html'], expectedOwnHead: A_HEAD });
    expect(screen.getByTestId('copy-pages-confirm').textContent).toContain('Mei is still working on this');
    fireEvent.click(screen.getByTestId('copy-pages-anyway'));
    await waitFor(() => expect(screen.getByTestId('copy-pages-done')).toBeTruthy());
    expect(calls[1]).toEqual({ fromRef: mei.ref, paths: ['pricing.html'], expectedOwnHead: A_HEAD, acknowledgePresence: true });
    expect(onCopied).toHaveBeenCalledWith(['pricing.html']);
    expect(screen.getByTestId('copy-pages-done').textContent).toBe('1 pages copied to your work');
    const html = screen.getByTestId('copy-pages-sheet').innerHTML;
    expect(html).not.toMatch(HEX40);
    expect(html).not.toMatch(REF_RE);
  });

  it('HISTORY_REF_MOVED → one re-preflight with the refreshed own line, then a normal copy', async () => {
    let attempt = 0;
    const moved = { ...mine, head: summary('e'.repeat(40) as never, 'newer', 'Ada', 2) };
    const copy = vi.fn(async (_p: string, body: CopyPagesRequest) => {
      attempt += 1;
      if (attempt === 1) throw new TeamWorkRequestError(409, 'HISTORY_REF_MOVED', 'moved');
      return { version: { ...summary(A_HEAD, 'copy', 'Ada', 1), kind: 'revert' as const }, copied: body.paths, skipped: [] };
    });
    const refreshMine = vi.fn(async () => moved);
    render(<I18nProvider initial="en"><CopyPagesSheet projectId="p1" from={mei} mine={mine} onClose={vi.fn()} compare={compare} copy={copy as never} refreshMine={refreshMine} /></I18nProvider>);
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
    fireEvent.click(screen.getByTestId('copy-pages-cta'));
    await waitFor(() => expect(refreshMine).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('copy-pages-cta')).toBeTruthy());
    fireEvent.click(screen.getByTestId('copy-pages-cta'));
    await waitFor(() => expect(screen.getByTestId('copy-pages-done')).toBeTruthy());
    expect(copy.mock.calls[1]![1].expectedOwnHead).toBe(moved.head!.versionId);
  });
});
