// F13e §6.2 — pure timeline helpers: day grouping, cursor merge/dedupe, page
// truncation label, and task sub-step grouping. No React, no I/O.

import type { ProjectVersionSummary } from '@open-design/contracts';

export type DayBucket = 'today' | 'yesterday' | 'date';

export interface TimelineGroup {
  /** Stable key: `today` / `yesterday` / `YYYY-MM-DD`. */
  key: string;
  bucket: DayBucket;
  /** Local date at midnight for the group (ms). */
  dayStart: number;
  versions: ProjectVersionSummary[];
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function isoDate(dayStart: number): string {
  const d = new Date(dayStart);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Newest first, grouped by local day. */
export function groupVersionsByDay(versions: readonly ProjectVersionSummary[], now = Date.now()): TimelineGroup[] {
  const today = startOfLocalDay(now);
  const yesterday = today - 24 * 60 * 60 * 1000;
  const groups: TimelineGroup[] = [];
  const byKey = new Map<string, TimelineGroup>();
  const sorted = [...versions].sort((a, b) => b.createdAt - a.createdAt);
  for (const v of sorted) {
    const dayStart = startOfLocalDay(v.createdAt);
    const bucket: DayBucket = dayStart === today ? 'today' : dayStart === yesterday ? 'yesterday' : 'date';
    const key = bucket === 'date' ? isoDate(dayStart) : bucket;
    let group = byKey.get(key);
    if (!group) {
      group = { key, bucket, dayStart, versions: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.versions.push(v);
  }
  return groups;
}

/** Appends a next page; drops duplicates by id; keeps newest-first order. */
export function mergeVersionPages(existing: readonly ProjectVersionSummary[], incoming: readonly ProjectVersionSummary[]): ProjectVersionSummary[] {
  const seen = new Set<string>();
  const out: ProjectVersionSummary[] = [];
  for (const v of [...existing, ...incoming]) {
    if (seen.has(v.versionId)) continue;
    seen.add(v.versionId);
    out.push(v);
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/** Prepends a live version (from `history-changed`) and moves the `current` mark. */
export function prependLiveVersion(existing: readonly ProjectVersionSummary[], incoming: ProjectVersionSummary): ProjectVersionSummary[] {
  const rest = existing.filter((v) => v.versionId !== incoming.versionId).map((v) => (v.isCurrent && incoming.isCurrent ? { ...v, isCurrent: false } : v));
  return [incoming, ...rest];
}

export function pagesLabel(files: ProjectVersionSummary['files']): { shown: string[]; more: number } {
  const shown = files.pages.slice(0, 3).map((p) => p.split('/').pop() ?? p);
  const total = files.added + files.modified + files.deleted + files.renamed;
  const more = files.pagesTruncated ? Math.max(0, total - shown.length) : 0;
  return { shown, more };
}

/** Versions that belong to the same logical task (OD Next continuations) share `run.taskId`. */
export function taskGroupKey(v: ProjectVersionSummary): string | null {
  return v.run?.taskId ?? null;
}

export function isSubStep(v: ProjectVersionSummary, previous: ProjectVersionSummary | undefined): boolean {
  const key = taskGroupKey(v);
  return key !== null && previous !== undefined && taskGroupKey(previous) === key;
}
