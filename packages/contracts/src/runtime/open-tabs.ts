// Bulk tab actions shared by the workspace tab strip and `od project tabs`.
// Pure: callers pass the tab ids in strip order and get back which ones close,
// which stay, and which one is active afterwards.

/** 关闭其他 / 关闭右侧 / 关闭全部. */
export type OpenTabsCloseAction = 'others' | 'right' | 'all';

export const OPEN_TABS_CLOSE_ACTIONS: readonly OpenTabsCloseAction[] = ['others', 'right', 'all'];

export function isOpenTabsCloseAction(value: unknown): value is OpenTabsCloseAction {
  return value === 'others' || value === 'right' || value === 'all';
}

export interface OpenTabsCloseResult {
  /** Tabs that stay open, in their original order. */
  kept: string[];
  /** Tabs to close, in their original order. */
  closed: string[];
  /** The tab that is active afterwards (`null` = nothing open). */
  active: string | null;
}

/**
 * Apply a bulk close to `order` (closable tabs, strip order) relative to
 * `target` (the tab the action was invoked on). `others` keeps only the
 * target, `right` closes everything after it, `all` closes every tab. A
 * target that is not in `order` makes `others` and `right` no-ops.
 *
 * The active tab survives when it is kept; otherwise the target takes focus
 * (it is the tab the person was pointing at), and with nothing left the
 * result is `null`.
 */
export function applyOpenTabsCloseAction(
  order: readonly string[],
  target: string | null,
  action: OpenTabsCloseAction,
  active: string | null,
): OpenTabsCloseResult {
  const tabs = [...new Set(order)];
  let kept: string[];
  if (action === 'all') {
    kept = [];
  } else {
    const index = target === null ? -1 : tabs.indexOf(target);
    if (index < 0) kept = tabs;
    else kept = action === 'others' ? [tabs[index]!] : tabs.slice(0, index + 1);
  }
  const keptSet = new Set(kept);
  const closed = tabs.filter((tab) => !keptSet.has(tab));
  const nextActive = active !== null && keptSet.has(active)
    ? active
    : target !== null && keptSet.has(target)
      ? target
      : kept[kept.length - 1] ?? null;
  return { kept, closed, active: nextActive };
}
