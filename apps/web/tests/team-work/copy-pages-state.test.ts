// F14e W-copy — pre-check rule (changed/added checked, identical greyed,
// removed never listed), `needsAcknowledgement` → confirm, `HISTORY_REF_MOVED`
// → one re-preflight then error.
import { describe, expect, it } from 'vitest';
import type { ProjectHistoryCompareResponse } from '@open-design/contracts';

import { afterCopyError, afterCopyResult, rowsFromCompare, selectedPaths, toggleRow } from '../../src/runtime/team-work/copy-pages-state';
import { A_HEAD, M_HEAD, mei, summary } from './fixtures';

const compare: Pick<ProjectHistoryCompareResponse, 'files'> = {
  files: [
    { path: 'pricing.html', status: 'modified', kind: 'html' as never },
    { path: 'about.html', status: 'added', kind: 'html' as never },
    { path: 'old.html', status: 'deleted', kind: 'html' as never },
  ],
};

describe('copy-pages-state (W-copy)', () => {
  it('pre-checks changed/added, greys identical, never lists removed', () => {
    const rows = rowsFromCompare(compare, ['hero.svg', 'pricing.html']);
    expect(rows.map((r) => [r.path, r.status, r.checked, r.disabled])).toEqual([
      ['about.html', 'added', true, false],
      ['pricing.html', 'changed', true, false],
      ['hero.svg', 'identical', false, true],
    ]);
    expect(selectedPaths(rows)).toEqual(['about.html', 'pricing.html']);
    const toggled = toggleRow(toggleRow(rows, 'about.html'), 'hero.svg');
    expect(selectedPaths(toggled)).toEqual(['pricing.html']);
    expect(toggled.find((r) => r.path === 'hero.svg')!.checked).toBe(false);
  });
  it('needsAcknowledgement → confirm with the presence list; a result → done', () => {
    const rows = rowsFromCompare(compare);
    const submitting = { kind: 'submitting' as const, rows };
    expect(afterCopyResult(submitting, { needsAcknowledgement: true, presence: mei.presence })).toEqual({ kind: 'confirm', rows, presence: mei.presence });
    const version = { ...summary(A_HEAD, 'copy', 'Ada', 1), kind: 'revert' as const, restoredFrom: { versionId: M_HEAD } };
    expect(afterCopyResult(submitting, { version, copied: ['pricing.html'], skipped: [{ path: 'hero.svg', reason: 'identical' }] })).toEqual({ kind: 'done', copied: ['pricing.html'], skipped: [{ path: 'hero.svg', reason: 'identical' }] });
  });
  it('HISTORY_REF_MOVED re-preflights once, then reports; other codes error immediately', () => {
    const rows = rowsFromCompare(compare);
    const submitting = { kind: 'submitting' as const, rows };
    expect(afterCopyError(submitting, { code: 'HISTORY_REF_MOVED', message: 'moved' })).toEqual({ kind: 'repreflight', rows, attempts: 1 });
    expect(afterCopyError(submitting, { code: 'HISTORY_REF_MOVED', message: 'moved' }, 1)).toEqual({ kind: 'error', rows, code: 'HISTORY_REF_MOVED', message: 'moved' });
    expect(afterCopyError(submitting, { code: 'WORK_LINE_BUSY', message: 'busy' })).toEqual({ kind: 'error', rows, code: 'WORK_LINE_BUSY', message: 'busy' });
    expect(afterCopyError(submitting, { message: 'x' })).toMatchObject({ kind: 'error', code: 'UNKNOWN' });
  });
});
