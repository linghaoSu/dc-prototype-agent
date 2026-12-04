// @vitest-environment jsdom
// F14d J2 — the run sync chip draws pushed / pending / failed from the sync
// facts it is given; Retry POSTs /gitlab/push through the provider seam; a
// managed (non-GitLab) project or an older saved version renders nothing; no
// git vocabulary reaches the DOM.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RunSyncChip } from '../../src/components/chat/RunSyncChip';
import { I18nProvider } from '../../src/i18n';
import type { RunSyncChipSync } from '../../src/runtime/chat/run-sync-chip';

afterEach(cleanup);

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|checkout|push|merge)\b/iu;

function mount(sync: RunSyncChipSync | null, over: { historyVersionId?: string; isLatest?: boolean; isGitLab?: boolean; push?: (projectId: string) => Promise<unknown> } = {}) {
  render(
    <I18nProvider initial="en">
      <RunSyncChip projectId="p1" historyVersionId={over.historyVersionId ?? A} isGitLab={over.isGitLab ?? true} isLatest={over.isLatest ?? true} sync={sync} push={(over.push ?? (async () => ({ pushed: true, versionId: A }))) as never} />
    </I18nProvider>,
  );
}

describe('RunSyncChip (J2)', () => {
  it('pushed', () => {
    mount({ state: 'pushed', lastPushVersionId: A, ownHead: A, pushFailures: 0, lastErrorCode: null });
    const chip = screen.getByTestId('run-sync-chip');
    expect(chip.getAttribute('data-state')).toBe('pushed');
    expect(chip.textContent).toContain('Saved to team space');
    expect(document.body.textContent).not.toMatch(GIT_WORDS);
  });

  it('pushed for an earlier version once the line head is saved', () => {
    mount({ state: 'pushed', lastPushVersionId: B, ownHead: B, pushFailures: 0, lastErrorCode: null }, { isLatest: false });
    expect(screen.getByTestId('run-sync-chip').getAttribute('data-state')).toBe('pushed');
  });

  it('pending (latest, no push yet)', () => {
    mount({ state: 'pending', lastPushVersionId: null, ownHead: A, pushFailures: 0, lastErrorCode: null });
    const chip = screen.getByTestId('run-sync-chip');
    expect(chip.getAttribute('data-state')).toBe('pending');
    expect(chip.textContent).toContain('Saving to team space');
    expect(screen.queryByTestId('run-sync-retry')).toBeNull();
  });

  it('failed (latest) with Retry → provider push once', async () => {
    const push = vi.fn(async () => ({ pushed: true, versionId: A }));
    mount({ state: 'failed', lastPushVersionId: null, ownHead: A, pushFailures: 1, lastErrorCode: 'GITLAB_UNAVAILABLE' }, { push });
    const chip = screen.getByTestId('run-sync-chip');
    expect(chip.getAttribute('data-state')).toBe('failed');
    expect(chip.textContent).toContain('Not yet saved to team space');
    fireEvent.click(screen.getByTestId('run-sync-retry'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('p1'));
    expect(push).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toMatch(GIT_WORDS);
  });

  it('hidden: managed project, older unsaved version, non-sha version', () => {
    mount({ state: 'pushed', lastPushVersionId: A, ownHead: A, pushFailures: 0, lastErrorCode: null }, { isGitLab: false });
    expect(screen.queryByTestId('run-sync-chip')).toBeNull();
    cleanup();
    mount({ state: 'pending', lastPushVersionId: B, ownHead: 'c'.repeat(40), pushFailures: 0, lastErrorCode: null }, { isLatest: false });
    expect(screen.queryByTestId('run-sync-chip')).toBeNull();
    cleanup();
    mount({ state: 'pushed', lastPushVersionId: A, ownHead: A, pushFailures: 0, lastErrorCode: null }, { historyVersionId: 'HEAD' });
    expect(screen.queryByTestId('run-sync-chip')).toBeNull();
  });
});
