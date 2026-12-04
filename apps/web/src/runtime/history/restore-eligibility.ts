// F13e §6.5 — pure restore gating. The component draws what this decides.

import type { ProjectHistoryAvailability, ProjectVersionSummary } from '@open-design/contracts';

export type RestoreBlock = 'read-only' | 'viewer-only' | 'running' | 'current' | 'unavailable';

export interface RestoreEligibilityInput {
  availability: ProjectHistoryAvailability | null;
  version: ProjectVersionSummary | null;
  viewerOnly: boolean;
  runActive: boolean;
}

export function restoreBlockFor(input: RestoreEligibilityInput): RestoreBlock | null {
  if (!input.availability || !input.availability.available) return 'unavailable';
  if (input.availability.readOnly) return 'read-only';
  if (input.viewerOnly) return 'viewer-only';
  if (!input.version) return 'unavailable';
  if (input.version.isCurrent) return 'current';
  if (input.runActive) return 'running';
  return null;
}

export function canRestore(input: RestoreEligibilityInput): boolean {
  return restoreBlockFor(input) === null;
}

/** Counts for the whole-project confirm copy from a `compare(target, working)` file list. */
export function restorePlanCounts(files: ReadonlyArray<{ status: 'added' | 'modified' | 'deleted' | 'renamed' }>): { change: number; remove: number; comeBack: number } {
  let change = 0;
  let remove = 0;
  let comeBack = 0;
  for (const f of files) {
    if (f.status === 'modified' || f.status === 'renamed') change += 1;
    else if (f.status === 'added') remove += 1;
    else if (f.status === 'deleted') comeBack += 1;
  }
  return { change, remove, comeBack };
}
