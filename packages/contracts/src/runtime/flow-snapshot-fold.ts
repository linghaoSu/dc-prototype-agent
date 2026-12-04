// Flow saves (B9) commit `od-flow/flow.json` and its PNGs on every save, so
// the version list, the publish sheet and the review page would otherwise be
// dominated by them. These pure helpers fold them into one "canvas snapshots"
// row everywhere; the underlying changes (and the merge request diff) are
// untouched.

import { isProjectOutlinePath } from '../api/project-outline.js';

/** Explicit files owned by Flow, shared by its writer, history staging and every change list. */
export function isFlowInternalFilePath(raw: unknown): boolean {
  return typeof raw === 'string' && /^(?:od-flow\/flow\.json|od-flow\/images\/[a-f0-9]{64}\.png)$/.test(raw);
}

/**
 * Split a change list into ordinary files and Flow snapshot files, keeping
 * order. Project-outline curation files (`.od-outline/…`) are neither: they
 * go to `curation`, which change lists leave out (the version's own title
 * says the outline was rearranged).
 */
export function foldFlowSnapshotChanges<T>(items: readonly T[], pathOf: (item: T) => string): { files: T[]; snapshots: T[]; curation: T[] } {
  const files: T[] = [], snapshots: T[] = [], curation: T[] = [];
  for (const item of items) {
    const p = pathOf(item);
    (isProjectOutlinePath(p) ? curation : isFlowInternalFilePath(p) ? snapshots : files).push(item);
  }
  return { files, snapshots, curation };
}

/** A version whose changes are all Flow files (`ProjectVersionSummary.canvasSnapshot`). */
export function isCanvasSnapshotVersion(v: { canvasSnapshot?: boolean }): boolean {
  return v.canvasSnapshot === true;
}

/** A version whose changes are all project-outline curation (`ProjectVersionSummary.outlineCuration`). */
export function isOutlineCurationVersion(v: { outlineCuration?: boolean }): boolean {
  return v.outlineCuration === true;
}

/** `fold: 'outline'` marks a row of outline-curation versions; canvas rows carry no `fold`. */
export type FoldedVersionRow<V> = { type: 'version'; version: V } | { type: 'snapshots'; key: string; versions: V[]; fold?: 'outline' };

/**
 * Canvas-only versions fold into one row, placed where the newest of them
 * appears; every other version keeps its own row and its order. Callers fold
 * per day group, so a row never spans days.
 */
export function foldCanvasSnapshotVersions<V extends { versionId: string; canvasSnapshot?: boolean; outlineCuration?: boolean }>(versions: readonly V[]): FoldedVersionRow<V>[] {
  const rows: FoldedVersionRow<V>[] = [];
  let folded: { type: 'snapshots'; key: string; versions: V[] } | null = null;
  let outline: { type: 'snapshots'; key: string; versions: V[]; fold: 'outline' } | null = null;
  for (const version of versions) {
    if (isOutlineCurationVersion(version)) {
      // Outline curation folds the same way, in its own row.
      if (!outline) { outline = { type: 'snapshots', key: `outline:${version.versionId}`, versions: [], fold: 'outline' }; rows.push(outline); }
      outline.versions.push(version);
      continue;
    }
    if (!isCanvasSnapshotVersion(version)) { rows.push({ type: 'version', version }); continue; }
    if (!folded) { folded = { type: 'snapshots', key: `snapshots:${version.versionId}`, versions: [] }; rows.push(folded); }
    folded.versions.push(version);
  }
  return rows;
}
