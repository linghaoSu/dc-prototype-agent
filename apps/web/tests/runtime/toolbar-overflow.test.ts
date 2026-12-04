import { describe, expect, it } from 'vitest';

import { planToolbarOverflow, TOOLBAR_OVERFLOW_ORDER } from '../../src/runtime/toolbar-overflow';

// 历史 label 28, GitLab 70, versions 28, present 28; gap 6; ⋯ 30.
const widths = { 'history-label': 28, handoff: 70, versions: 28, present: 28 } as const;
const base = { fixed: 300, gap: 6, moreWidth: 30, widths };
// Everything shown: 300 + 28 + (70+6) + (28+6) + (28+6) = 472.

describe('planToolbarOverflow', () => {
  it('folds nothing when the cluster fits', () => {
    expect(planToolbarOverflow({ ...base, available: 472 })).toEqual([]);
    expect(planToolbarOverflow({ ...base, available: 1000 })).toEqual([]);
  });

  it('drops the 历史 label first, without adding the ⋯ trigger', () => {
    expect(planToolbarOverflow({ ...base, available: 444 })).toEqual(['history-label']);
  });

  it('folds the open-in / GitLab action next and pays for the ⋯ trigger once', () => {
    // 300 + 34 + 34 + ⋯ 36 = 404
    expect(planToolbarOverflow({ ...base, available: 404 })).toEqual(['history-label', 'handoff']);
    expect(planToolbarOverflow({ ...base, available: 403 })).toEqual(['history-label', 'handoff', 'versions']);
  });

  it('folds in the defined order and never folds what is not in it', () => {
    expect(TOOLBAR_OVERFLOW_ORDER.map((item) => item.id)).toEqual(['history-label', 'handoff', 'versions', 'present']);
    expect(planToolbarOverflow({ ...base, available: 336 })).toEqual(['history-label', 'handoff', 'versions', 'present']);
    // Below the never-folding floor (导出 / 分享 / presence) everything foldable folds.
    expect(planToolbarOverflow({ ...base, available: 100 })).toEqual(['history-label', 'handoff', 'versions', 'present']);
  });

  it('skips items that are not on screen', () => {
    const plan = planToolbarOverflow({ ...base, widths: { 'history-label': 28, present: 28 }, available: 340 });
    // 300 + 34 present = 334 fits once the label is gone; nothing else exists to fold.
    expect(plan).toEqual(['history-label']);
  });

  it('is monotonic: a narrower row never folds fewer items', () => {
    let previous = 0;
    for (let available = 520; available >= 200; available -= 1) {
      const count = planToolbarOverflow({ ...base, available }).length;
      expect(count).toBeGreaterThanOrEqual(previous);
      previous = count;
    }
  });
});
