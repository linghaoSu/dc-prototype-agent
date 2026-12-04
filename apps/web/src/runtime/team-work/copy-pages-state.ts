// F14e §6 — pure state for `CopyPagesSheet`: which files are pre-checked
// (changed/added on the source vs the viewer's own head), which are greyed
// (`identical`), the confirm state on `needsAcknowledgement`, and one
// re-preflight on `HISTORY_REF_MOVED`.

import { isCopyPagesNeedsAcknowledgement, type CopyPagesResult, type ProjectHistoryCompareResponse, type WorkPresenceMember } from '@open-design/contracts';

export type CopyPagesFileStatus = 'changed' | 'added' | 'removed' | 'identical';

export interface CopyPagesFileRow {
  path: string;
  status: CopyPagesFileStatus;
  /** Pre-checked when the source differs from the viewer's own head; greyed when identical. */
  checked: boolean;
  disabled: boolean;
}

/** `compare?from=<mineHead>&to=<viewingHead>` → rows. Files only on the own side (`removed`) are never copied (copy never deletes). */
export function rowsFromCompare(compare: Pick<ProjectHistoryCompareResponse, 'files'>, ownPaths: readonly string[] = []): CopyPagesFileRow[] {
  const rows: CopyPagesFileRow[] = [];
  const seen = new Set<string>();
  for (const f of compare.files) {
    const status: CopyPagesFileStatus = f.status === 'added' ? 'added' : f.status === 'deleted' ? 'removed' : 'changed';
    if (status === 'removed') continue;
    seen.add(f.path);
    rows.push({ path: f.path, status, checked: true, disabled: false });
  }
  for (const p of ownPaths) {
    if (seen.has(p)) continue;
    rows.push({ path: p, status: 'identical', checked: false, disabled: true });
  }
  return rows.sort((a, b) => Number(a.disabled) - Number(b.disabled) || a.path.localeCompare(b.path));
}

export type CopyPagesPhase =
  | { kind: 'picking'; rows: CopyPagesFileRow[] }
  | { kind: 'submitting'; rows: CopyPagesFileRow[] }
  /** H · someone is editing the source line; the sheet asks before copying. */
  | { kind: 'confirm'; rows: CopyPagesFileRow[]; presence: WorkPresenceMember[] }
  /** `HISTORY_REF_MOVED`: the own line moved under the sheet; re-preflight once, then pick again. */
  | { kind: 'repreflight'; rows: CopyPagesFileRow[]; attempts: number }
  /** I · done. */
  | { kind: 'done'; copied: string[]; skipped: Array<{ path: string; reason: string }> }
  | { kind: 'error'; rows: CopyPagesFileRow[]; code: string; message: string };

export function selectedPaths(rows: readonly CopyPagesFileRow[]): string[] {
  return rows.filter((r) => r.checked && !r.disabled).map((r) => r.path);
}

export function toggleRow(rows: readonly CopyPagesFileRow[], path: string): CopyPagesFileRow[] {
  return rows.map((r) => (r.path === path && !r.disabled ? { ...r, checked: !r.checked } : r));
}

/** Transition on a copy-page answer. */
export function afterCopyResult(phase: Extract<CopyPagesPhase, { kind: 'submitting' }>, result: CopyPagesResult): CopyPagesPhase {
  if (isCopyPagesNeedsAcknowledgement(result)) return { kind: 'confirm', rows: phase.rows, presence: result.presence };
  return { kind: 'done', copied: result.copied, skipped: result.skipped };
}

/** Transition on a copy-page error; `HISTORY_REF_MOVED` re-preflights at most once. */
export function afterCopyError(phase: Extract<CopyPagesPhase, { kind: 'submitting' }>, err: { code?: string | undefined; message: string }, attempts = 0): CopyPagesPhase {
  if (err.code === 'HISTORY_REF_MOVED' && attempts < 1) return { kind: 'repreflight', rows: phase.rows, attempts: attempts + 1 };
  return { kind: 'error', rows: phase.rows, code: err.code ?? 'UNKNOWN', message: err.message };
}
