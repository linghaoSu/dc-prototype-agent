// Which project-header actions fold away when the row is too narrow.
//
// The header row (`.ws-tabs-shell`) holds the file tab strip on the left and
// an action cluster on the right: 历史 (project history), the presence bar,
// and the open file's actions (present, file versions, 导出, 分享, open-in / GitLab).
// The tab strip is the part that gives way (it scrolls), down to a small
// reserved minimum. Past that, actions fold — one at a time, in the fixed
// order below — until the cluster fits. 导出 and 分享 never fold; every folded
// action stays reachable from the "⋯ 更多" menu (the 历史 label only drops to
// its icon, the button itself stays).

import { createContext, useContext } from 'react';

export type ToolbarOverflowId = 'history-label' | 'handoff' | 'versions' | 'present';

export interface ToolbarOverflowItemSpec {
  id: ToolbarOverflowId;
  /** True when folding moves it into the ⋯ menu (and so needs the trigger). */
  menu: boolean;
}

/** Fold order: the first entry folds first. */
export const TOOLBAR_OVERFLOW_ORDER: readonly ToolbarOverflowItemSpec[] = [
  { id: 'history-label', menu: false },
  { id: 'handoff', menu: true },
  { id: 'versions', menu: true },
  { id: 'present', menu: true },
];

/** Width the tab strip keeps before any action folds (about one short tab). */
export const TAB_STRIP_RESERVED_MIN = 96;
/** Used for an item that has never been on screen, so it has no measured width. */
export const UNMEASURED_ITEM_WIDTH = 32;

export interface ToolbarOverflowInput {
  /** Width the action cluster may take. */
  available: number;
  /** Cluster width that never folds (历史 icon, presence, 导出, 分享, inner gaps). */
  fixed: number;
  /** Gap between cluster items. */
  gap: number;
  /** Width of the ⋯ trigger. */
  moreWidth: number;
  /** Width of each foldable item that is present right now (absent ids are skipped). */
  widths: Partial<Record<ToolbarOverflowId, number>>;
  order?: readonly ToolbarOverflowItemSpec[];
}

/**
 * The shortest prefix of the fold order whose removal makes the cluster fit.
 * Items that are not present (`widths` has no entry) neither take space nor
 * count as folded. When even folding everything does not fit, everything
 * foldable folds — the never-folding rest is the floor.
 */
export function planToolbarOverflow(input: ToolbarOverflowInput): ToolbarOverflowId[] {
  const order = (input.order ?? TOOLBAR_OVERFLOW_ORDER).filter(
    (item) => typeof input.widths[item.id] === 'number',
  );
  const itemCost = (item: ToolbarOverflowItemSpec) => {
    const width = Math.max(0, input.widths[item.id] ?? 0);
    // The label lives inside the 历史 button: no cluster gap of its own.
    return item.menu ? width + input.gap : width;
  };
  for (let folded = 0; folded <= order.length; folded += 1) {
    const kept = order.slice(folded);
    const anyInMenu = order.slice(0, folded).some((item) => item.menu);
    const needed = input.fixed
      + kept.reduce((sum, item) => sum + itemCost(item), 0)
      + (anyInMenu ? input.moreWidth + input.gap : 0);
    if (needed <= input.available) return order.slice(0, folded).map((item) => item.id);
  }
  return order.map((item) => item.id);
}

export interface ToolbarOverflowState {
  folded: ReadonlySet<ToolbarOverflowId>;
}

const NONE: ToolbarOverflowState = { folded: new Set() };

/** Provided by FileWorkspace (which owns the header row); FileViewer reads it. */
export const ToolbarOverflowContext = createContext<ToolbarOverflowState>(NONE);

export function useToolbarOverflowState(): ToolbarOverflowState {
  return useContext(ToolbarOverflowContext);
}
