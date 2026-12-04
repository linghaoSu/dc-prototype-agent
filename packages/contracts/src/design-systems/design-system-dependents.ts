/**
 * Who "uses" a design system that lives in GitLab — one rule for every place
 * that lists or counts its dependents: the workspace upgrades panel
 * (`/dependents`), the Propose version dialog before and after publishing, and
 * the version-published notification. Pure; callers bring the locks.
 *
 * - `self`: the design system's own backing project (`ds-<id>`) carries a lock
 *   on itself. It is the source, never a dependent.
 * - `unrelated`: no lock, or a lock on another design system.
 * - `local-copy`: a legacy bundle lock (or one pinned to another repository)
 *   naming this design system — listed, not upgradable, not counted as using it.
 * - `follows`: a GitLab-sourced lock on this design system's repository.
 */

import type { DesignSystemLockedDependency } from '../design-runtime/design-system-version.js';

export type DesignSystemDependentKind = 'self' | 'unrelated' | 'local-copy' | 'follows';

/** The backing project every GitLab design system is addressed as. */
export function designSystemBackingProjectId(designSystemId: string): string {
  return `ds-${designSystemId}`;
}

export function designSystemDependentKind(input: {
  projectId: string;
  lock: Pick<DesignSystemLockedDependency, 'designSystemId' | 'source'> | null | undefined;
  designSystemId: string;
  gitlabProjectId: number;
}): DesignSystemDependentKind {
  if (input.projectId === designSystemBackingProjectId(input.designSystemId)) return 'self';
  const lock = input.lock;
  if (!lock || lock.designSystemId !== input.designSystemId) return 'unrelated';
  return lock.source.type === 'gitlab' && lock.source.gitlabProjectId === input.gitlabProjectId ? 'follows' : 'local-copy';
}

/** "Used by N projects": rows that follow the design system through GitLab (local copies are listed, not counted). */
export function countDesignSystemDependents(rows: ReadonlyArray<{ localCopy: boolean }>): number {
  return rows.filter((row) => !row.localCopy).length;
}
