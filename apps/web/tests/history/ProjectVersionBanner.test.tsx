// @vitest-environment jsdom
// W6 — the banner stays mounted and toggles its active class; restore is
// disabled when not allowed; the copy carries date/title/actor, no id.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exampleProjectVersionSummary } from '@open-design/contracts';

import { ProjectVersionBanner } from '../../src/components/ProjectVersionBanner';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

describe('ProjectVersionBanner (W6)', () => {
  it('is mounted but inactive with no version, active with one', () => {
    const { rerender } = render(<I18nProvider initial="en"><ProjectVersionBanner version={null} canRestore onBackToCurrent={vi.fn()} onRestore={vi.fn()} /></I18nProvider>);
    expect(screen.getByTestId('project-version-banner').getAttribute('data-active')).toBe('false');
    const onBack = vi.fn();
    const onRestore = vi.fn();
    rerender(<I18nProvider initial="en"><ProjectVersionBanner version={exampleProjectVersionSummary} canRestore={false} onBackToCurrent={onBack} onRestore={onRestore} /></I18nProvider>);
    const banner = screen.getByTestId('project-version-banner');
    expect(banner.getAttribute('data-active')).toBe('true');
    expect(banner.textContent).toContain('Add pricing page');
    expect(banner.textContent).toContain('Linghao');
    expect(banner.textContent).not.toMatch(/[0-9a-f]{40}/u);
    expect((screen.getByTestId('project-version-banner-restore') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('project-version-banner-back'));
    expect(onBack).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// F14e W-banner-a — the same slot becomes the work switcher when `work` is
// present: states A–F render from the DTO, selecting a teammate line pins its
// head (the F13e read-only path takes over), "Back to your work" clears the
// pin, and no ref / 40-hex id ever renders. With `work` absent the F13e render
// is unchanged (asserted above and re-checked here as a snapshot).

import { WORK, IN_SYNC, chen, mei, mine, team, HEX40, REF_RE } from '../team-work/fixtures';

describe('ProjectVersionBanner as work switcher (W-banner-a)', () => {
  const tree = (props: Partial<Parameters<typeof ProjectVersionBanner>[0]>) => (
    <I18nProvider initial="en"><ProjectVersionBanner version={null} canRestore={false} onBackToCurrent={vi.fn()} onRestore={vi.fn()} {...props} /></I18nProvider>
  );

  it('work:null keeps the F13e render byte for byte', () => {
    const a = render(tree({ version: exampleProjectVersionSummary, canRestore: true })).container.innerHTML;
    cleanup();
    const b = render(tree({ version: exampleProjectVersionSummary, canRestore: true, work: null, viewingLine: null })).container.innerHTML;
    expect(b).toBe(a);
  });

  it('A/B: own line sentence; C: the dropdown lists team, mine and teammates with presence and published marks', () => {
    const onSelect = vi.fn();
    render(tree({ work: IN_SYNC, onSelectLine: onSelect }));
    expect(screen.getByTestId('project-version-banner').getAttribute('data-switcher-state')).toBe('own-in-sync');
    expect(screen.getByTestId('work-switcher-sentence').textContent).toBe('in sync with team');
    cleanup();
    render(tree({ work: WORK, onSelectLine: onSelect }));
    expect(screen.getByTestId('project-version-banner').getAttribute('data-switcher-state')).toBe('own-diverged');
    expect(screen.getByTestId('work-switcher-sentence').textContent).toBe('3 versions not yet published · team moved 2 versions');
    fireEvent.click(screen.getByTestId('work-switcher-trigger'));
    const menu = screen.getByTestId('work-switcher-menu');
    expect(menu.textContent).toContain('Your work ✓');
    expect(menu.textContent).toContain('Team version');
    expect(menu.textContent).toContain('Teammates');
    expect(menu.textContent).toContain("Mei's work");
    expect(menu.textContent).toContain('Mei is editing now');
    expect(menu.textContent).toContain('in review (0 of 1 approvals)');
    expect(menu.textContent).toContain("Chen's work · Published ✓");
    expect(menu.textContent).not.toMatch(HEX40);
    expect(menu.textContent).not.toMatch(REF_RE);
    fireEvent.click(screen.getAllByTestId('work-line-teammate')[0]!);
    expect(onSelect).toHaveBeenCalledWith(mei);
  });

  it('the own-line link to the GitLab Pages preview says it opens the published preview, not GitLab', () => {
    render(tree({ work: WORK }));
    const link = screen.getByTestId('work-open-pages');
    expect(link.getAttribute('href')).toBe(mine.pagesUrl);
    expect(link.textContent).toBe('Open published preview ↗');
    expect(link.textContent).not.toContain('GitLab');
  });

  it('F14f (W-rv-c): a teammate line in review shows "in review · View review" and fires onOpenReview(iid) from the row and the viewing strip', () => {
    const onOpenReview = vi.fn();
    render(tree({ work: WORK, onOpenReview }));
    fireEvent.click(screen.getByTestId('work-switcher-trigger'));
    const menu = screen.getByTestId('work-switcher-menu');
    expect(menu.textContent).toContain('in review (0 of 1 approvals)');
    fireEvent.click(screen.getByTestId('work-line-review-teammate'));
    expect(onOpenReview).toHaveBeenCalledWith(4);
    expect(menu.textContent).not.toMatch(HEX40);
    cleanup();
    render(tree({ work: WORK, viewingLine: mei, onOpenReview }));
    fireEvent.click(screen.getByTestId('work-view-review'));
    expect(onOpenReview).toHaveBeenCalledTimes(2);
    expect(document.body.textContent!.replace(/GitLab/gu, '')).not.toMatch(/\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u);
  });

  it('F14g: WorkLine.resolving on the own line → "● Resolving N clashes…" + Continue resolving; absent otherwise', () => {
    const onContinue = vi.fn();
    render(tree({ work: { ...WORK, mine: [{ ...mine, resolving: { sessionId: 's1', clashes: 2, state: 'picking' } }] }, onContinueResolving: onContinue, onPublish: vi.fn() }));
    expect(screen.getByTestId('work-switcher-sentence').textContent).toContain('Resolving clashes: 2…');
    // Item 16: one primary per strip — the CTA is a ghost primary beside Publish.
    expect(screen.getByTestId('work-continue-resolving').className).toMatch(/ghost/iu);
    fireEvent.click(screen.getByTestId('work-continue-resolving'));
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('work-switcher-sentence').textContent).not.toMatch(HEX40);
    cleanup();
    render(tree({ work: WORK, onContinueResolving: onContinue, onPublish: vi.fn() }));
    expect(screen.queryByTestId('work-continue-resolving')).toBeNull();
    expect(screen.getByTestId('work-switcher-sentence').textContent).not.toContain('Resolving');
  });

  it('F14e §4.3: behind the team → "Update from team" fires onUpdateFromTeam; disabled while updating; absent in sync, ahead-only, viewing another line, resolving, or without a handler', () => {
    const onUpdate = vi.fn();
    const { rerender } = render(tree({ work: WORK, onUpdateFromTeam: onUpdate, onPublish: vi.fn() }));
    const button = screen.getByTestId('work-update-from-team');
    expect(button.textContent).toBe('Update from team');
    fireEvent.click(button);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    rerender(tree({ work: WORK, onUpdateFromTeam: onUpdate, updatingFromTeam: true }));
    expect((screen.getByTestId('work-update-from-team') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('work-update-from-team').textContent).toBe('Updating…');
    // Behind only: the daemon fast-forwards that line on every `/work` read, so no button —
    // unless that automatic move failed unexpectedly (then the button is the way out).
    rerender(tree({ work: { ...WORK, mine: [{ ...mine, aheadOfTeam: 0 }] }, onUpdateFromTeam: onUpdate }));
    expect(screen.queryByTestId('work-update-from-team')).toBeNull();
    rerender(tree({ work: { ...WORK, mine: [{ ...mine, aheadOfTeam: 0, autoUpdate: { reason: 'run', paths: [] } }] }, onUpdateFromTeam: onUpdate }));
    expect(screen.queryByTestId('work-update-from-team')).toBeNull();
    rerender(tree({ work: { ...WORK, mine: [{ ...mine, aheadOfTeam: 0, autoUpdate: { reason: 'failed', paths: [] } }] }, onUpdateFromTeam: onUpdate }));
    expect(screen.getByTestId('work-update-from-team')).toBeTruthy();
    rerender(tree({ work: IN_SYNC, onUpdateFromTeam: onUpdate }));
    expect(screen.queryByTestId('work-update-from-team')).toBeNull();
    rerender(tree({ work: { ...WORK, mine: [{ ...mine, behindTeam: 0 }] }, onUpdateFromTeam: onUpdate }));
    expect(screen.queryByTestId('work-update-from-team')).toBeNull();
    rerender(tree({ work: WORK, viewingLine: team, version: team.head, onUpdateFromTeam: onUpdate }));
    expect(screen.queryByTestId('work-update-from-team')).toBeNull();
    rerender(tree({ work: { ...WORK, mine: [{ ...mine, resolving: { sessionId: 's1', clashes: 1, state: 'picking' } }] }, onUpdateFromTeam: onUpdate }));
    expect(screen.queryByTestId('work-update-from-team')).toBeNull();
    rerender(tree({ work: WORK }));
    expect(screen.queryByTestId('work-update-from-team')).toBeNull();
  });

  it('F14e §4.3 automatic sync held back: the strip says why the team version was not taken yet', () => {
    const behindOnly = (autoUpdate: NonNullable<typeof mine.autoUpdate>) => ({ ...WORK, mine: [{ ...mine, aheadOfTeam: 0, autoUpdate }] });
    const { rerender } = render(tree({ work: behindOnly({ reason: 'run', paths: [] }) }));
    expect(screen.getByTestId('work-switcher-sentence').textContent).toBe('team moved 2 versions · takes the team version when the running task finishes');
    rerender(tree({ work: behindOnly({ reason: 'unsaved', paths: ['index.html', 'pricing.html'] }) }));
    expect(screen.getByTestId('work-switcher-sentence').textContent).toBe('team moved 2 versions · save or discard your edits to index.html, pricing.html to take the team version');
    // The files are named (they need not be pages); a long list is cut after three.
    rerender(tree({ work: behindOnly({ reason: 'unsaved', paths: ['index.html', 'styles/app.css', 'pricing.html', 'a.html', 'b.html'] }) }));
    expect(screen.getByTestId('work-switcher-sentence').textContent).toBe('team moved 2 versions · save or discard your edits to index.html, styles/app.css, pricing.html +2 to take the team version');
    rerender(tree({ work: { ...WORK, mine: [{ ...mine, aheadOfTeam: 0 }] } }));
    expect(screen.getByTestId('work-switcher-sentence').textContent).toBe('team moved 2 versions');
  });

  it('D/E/F: viewing sentences; actions are Back / Compare / Copy; Back clears the pin through both callbacks', () => {
    const onSelect = vi.fn();
    const onBack = vi.fn();
    const onCompare = vi.fn();
    const onCopy = vi.fn();
    const { rerender } = render(tree({ work: WORK, viewingLine: team, version: team.head, onSelectLine: onSelect, onBackToCurrent: onBack, onCompareWithMine: onCompare, onCopyPages: onCopy }));
    expect(screen.getByTestId('project-version-banner').getAttribute('data-switcher-state')).toBe('viewing-team');
    expect(screen.getByTestId('work-switcher-sentence').textContent).toMatch(/^Viewing the team version · updated .* by Mei · read-only$/u);
    expect(screen.queryByTestId('project-version-banner-restore')).toBeNull();
    fireEvent.click(screen.getByTestId('work-compare-mine'));
    expect(onCompare).toHaveBeenCalledWith(team);
    fireEvent.click(screen.getByTestId('work-copy-pages'));
    expect(onCopy).toHaveBeenCalledWith(team);
    fireEvent.click(screen.getByTestId('work-back-to-mine'));
    expect(onSelect).toHaveBeenCalledWith(null);
    expect(onBack).toHaveBeenCalled();
    rerender(tree({ work: WORK, viewingLine: mei, version: mei.head, onSelectLine: onSelect }));
    expect(screen.getByTestId('project-version-banner').getAttribute('data-switcher-state')).toBe('viewing-teammate');
    rerender(tree({ work: WORK, viewingLine: chen, version: chen.head, onSelectLine: onSelect }));
    expect(screen.getByTestId('project-version-banner').getAttribute('data-switcher-state')).toBe('viewing-published');
    expect(screen.getByTestId('work-switcher-sentence').textContent).toMatch(/^Viewing Chen's work · published to team .* · read-only$/u);
    // A past version pinned on the own line keeps the F13e sentence and Restore.
    rerender(tree({ work: WORK, viewingLine: null, version: mine.head, canRestore: true }));
    expect(screen.getByTestId('work-switcher-sentence').textContent).toContain('Viewing the version from');
    expect(screen.getByTestId('project-version-banner-restore')).toBeTruthy();
    const html = screen.getByTestId('project-version-banner').innerHTML;
    expect(html).not.toMatch(HEX40);
    expect(html).not.toMatch(REF_RE);
  });
});
