// W3 — day groups, current mark, task sub-steps, page truncation, merge/dedupe.

import { describe, expect, it } from 'vitest';

import { exampleProjectVersionSummary } from '@open-design/contracts';
import type { ProjectVersionId, ProjectVersionSummary } from '@open-design/contracts';

import { groupVersionsByDay, isSubStep, mergeVersionPages, pagesLabel, prependLiveVersion } from '../../src/runtime/history/timeline-grouping';

const v = (id: string, createdAt: number, extra: Partial<ProjectVersionSummary> = {}): ProjectVersionSummary => ({
  ...exampleProjectVersionSummary, versionId: id.padEnd(40, '0') as ProjectVersionId, createdAt, isCurrent: false, ...extra,
});

describe('timeline grouping (W3)', () => {
  const now = new Date(2026, 8, 12, 15, 0).getTime();
  const day = 24 * 60 * 60 * 1000;

  it('groups newest-first into today / yesterday / dated buckets', () => {
    const groups = groupVersionsByDay([v('a', now - 3 * day), v('b', now - 60_000), v('c', now - day), v('d', now - 30_000, { isCurrent: true })], now);
    expect(groups.map((g) => g.bucket)).toEqual(['today', 'yesterday', 'date']);
    expect(groups[0]!.versions.map((x) => x.versionId.slice(0, 1))).toEqual(['d', 'b']);
    expect(groups[0]!.versions[0]!.isCurrent).toBe(true);
    expect(groups[2]!.key).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  });

  it('marks task sub-steps by shared run.taskId', () => {
    const a = v('a', now, { run: { runId: 'r1', taskId: 'task_1' } });
    const b = v('b', now - 1000, { run: { runId: 'r2', taskId: 'task_1' } });
    const c = v('c', now - 2000, { run: { runId: 'r3' } });
    expect(isSubStep(b, a)).toBe(true);
    expect(isSubStep(c, b)).toBe(false);
    expect(isSubStep(a, undefined)).toBe(false);
  });

  it('truncates pages to three and counts the rest', () => {
    const label = pagesLabel({ added: 2, modified: 3, deleted: 0, renamed: 0, pages: ['a.html', 'sub/b.html', 'c.html'], pagesTruncated: true });
    expect(label.shown).toEqual(['a.html', 'b.html', 'c.html']);
    expect(label.more).toBe(2);
    expect(pagesLabel({ added: 1, modified: 0, deleted: 0, renamed: 0, pages: ['x.html'], pagesTruncated: false })).toEqual({ shown: ['x.html'], more: 0 });
  });

  it('merges cursor pages without duplicates and prepends live versions moving the current mark', () => {
    const page1 = [v('b', now - 1000, { isCurrent: true }), v('c', now - 2000)];
    const page2 = [v('c', now - 2000), v('d', now - 3000)];
    expect(mergeVersionPages(page1, page2).map((x) => x.versionId[0])).toEqual(['b', 'c', 'd']);
    const live = prependLiveVersion(page1, v('a', now, { isCurrent: true }));
    expect(live.map((x) => [x.versionId[0], x.isCurrent])).toEqual([['a', true], ['b', false], ['c', false]]);
  });
});
