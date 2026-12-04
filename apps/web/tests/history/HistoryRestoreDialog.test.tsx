// @vitest-environment jsdom
// W6 — whole-project restore lists the plan counts; a page restore names the
// page; the confirm button is blocked while a run is active.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exampleProjectVersionSummary } from '@open-design/contracts';

import { HistoryRestoreDialog } from '../../src/components/HistoryRestoreDialog';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

describe('HistoryRestoreDialog (W6)', () => {
  it('shows plan counts from compare and confirms', async () => {
    const compare = vi.fn(async () => ({ from: exampleProjectVersionSummary, to: { working: true as const }, files: [
      { path: 'a.html', status: 'modified' as const, kind: 'html' as const },
      { path: 'b.html', status: 'modified' as const, kind: 'html' as const },
      { path: 'c.html', status: 'added' as const, kind: 'html' as const },
      { path: 'd.html', status: 'deleted' as const, kind: 'html' as const },
    ] }));
    const onConfirm = vi.fn();
    render(<I18nProvider initial="en"><HistoryRestoreDialog projectId="p1" target={exampleProjectVersionSummary} path={null} runActive={false} onCancel={vi.fn()} onConfirm={onConfirm} compare={compare as never} /></I18nProvider>);
    const plan = await screen.findByTestId('history-restore-plan');
    expect(plan.textContent).toBe('2 pages will change, 1 will be removed, 1 will come back.');
    fireEvent.click(screen.getByTestId('history-restore-confirm'));
    expect(onConfirm).toHaveBeenCalled();
  });

  it('names the page and blocks confirm while a run is active', () => {
    render(<I18nProvider initial="en"><HistoryRestoreDialog projectId="p1" target={exampleProjectVersionSummary} path="pricing.html" runActive onCancel={vi.fn()} onConfirm={vi.fn()} compare={vi.fn() as never} /></I18nProvider>);
    expect(screen.getByText('pricing.html')).toBeTruthy();
    expect(screen.getByText(/Wait for the running task/u)).toBeTruthy();
    expect((screen.getByTestId('history-restore-confirm') as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).not.toMatch(/\b(?:sha|commit|branch|HEAD|revert|checkout)\b/iu);
  });
});
