// F14h §7 — pure row model for the workspace bulk-upgrade panel: classify each
// dependent into one row state, decide "Apply all" eligibility (none + recipes
// only), and sort by impact then title. No I/O; the component only draws.

import { countDesignSystemDependents, type DesignSystemDependentRow, type DesignSystemDependentsResponse } from '@open-design/contracts';

export type UpgradeRowState =
  | { kind: 'local-copy' }
  | { kind: 'up-to-date' }
  | { kind: 'unchecked' }
  | { kind: 'checking' }
  | { kind: 'none' }
  | { kind: 'recipes'; pages: number }
  | { kind: 'needs-regeneration'; pages: number; uncovered: number }
  | { kind: 'applying' }
  | { kind: 'published-direct' }
  | { kind: 'in-review'; current: number; required: number; iid: number }
  | { kind: 'failed'; code: string };

export interface UpgradeRow {
  projectId: string;
  title: string;
  current: string;
  target: string | null;
  state: UpgradeRowState;
  /** Can be moved by one click ("Apply") — none or recipes rows that have not been applied yet. */
  applyEligible: boolean;
  /** Impact review exists (Preview makes sense). */
  previewable: boolean;
  /** F16: the pinned version was withdrawn in GitLab. */
  warning: DesignSystemDependentRow['warning'];
}

const IMPACT_ORDER: Record<UpgradeRowState['kind'], number> = {
  none: 0, recipes: 1, unchecked: 2, checking: 2, 'needs-regeneration': 3, applying: 4, 'in-review': 5, 'published-direct': 6, failed: 7, 'up-to-date': 8, 'local-copy': 9,
};

export function classifyDependent(row: DesignSystemDependentRow, pending: ReadonlySet<string> = new Set()): UpgradeRowState {
  if (row.localCopy) return { kind: 'local-copy' };
  if (!row.updateAvailable && !row.job) return { kind: 'up-to-date' };
  if (pending.has(row.projectId)) return row.job?.phase === 'review' || row.job?.phase === 'needs-regeneration' ? { kind: 'applying' } : { kind: 'checking' };
  const job = row.job;
  if (!job) return { kind: 'unchecked' };
  switch (job.phase) {
    case 'apply': return { kind: 'applying' };
    case 'failed': return { kind: 'failed', code: job.errorCode ?? 'UNKNOWN' };
    case 'published':
      if (row.publish && row.publish.state === 'opened' && row.publish.approvals.required > 0) return { kind: 'in-review', current: row.publish.approvals.current, required: row.publish.approvals.required, iid: row.publish.iid };
      // The lock still names the old version while the apply MR waits: in review. Otherwise it landed.
      return row.updateAvailable && row.publish ? { kind: 'in-review', current: row.publish.approvals.current, required: Math.max(1, row.publish.approvals.required), iid: row.publish.iid } : { kind: 'published-direct' };
    case 'needs-regeneration': return { kind: 'needs-regeneration', pages: job.review?.affectedScreens.length ?? 0, uncovered: job.review?.uncovered.length ?? 0 };
    case 'review':
    default: {
      const review = job.review;
      if (!review) return { kind: 'unchecked' };
      if (review.impact === 'none') return { kind: 'none' };
      if (review.impact === 'recipes') return { kind: 'recipes', pages: review.affectedScreens.length };
      return { kind: 'needs-regeneration', pages: review.affectedScreens.length, uncovered: review.uncovered.length };
    }
  }
}

export function toUpgradeRows(response: DesignSystemDependentsResponse, pending: ReadonlySet<string> = new Set()): UpgradeRow[] {
  const latest = response.designSystem.latest?.version ?? null;
  return response.dependents.map((row): UpgradeRow => {
    const state = classifyDependent(row, pending);
    return {
      projectId: row.projectId,
      title: row.title,
      current: row.current.version,
      target: row.updateAvailable ? latest : null,
      state,
      applyEligible: state.kind === 'none' || state.kind === 'recipes',
      previewable: state.kind === 'none' || state.kind === 'recipes' || state.kind === 'needs-regeneration',
      warning: row.warning ?? null,
    };
  }).sort((a, b) => (IMPACT_ORDER[a.state.kind] - IMPACT_ORDER[b.state.kind]) || a.title.localeCompare(b.title));
}

/** "Apply all with no impact (N)" — none + recipes rows; never needs-regeneration, in-review, failed, applying. */
export function applyAllTargets(rows: readonly UpgradeRow[]): string[] {
  return rows.filter((r) => r.applyEligible).map((r) => r.projectId);
}

/** "Check all" — every row that can update and has no review yet. */
export function checkAllTargets(rows: readonly UpgradeRow[]): string[] {
  return rows.filter((r) => r.state.kind === 'unchecked').map((r) => r.projectId);
}

/** "Used by N projects" — the contracts rule the daemon's post-publish count uses too. */
export function countUsing(rows: readonly UpgradeRow[]): number {
  return countDesignSystemDependents(rows.map((r) => ({ localCopy: r.state.kind === 'local-copy' })));
}
