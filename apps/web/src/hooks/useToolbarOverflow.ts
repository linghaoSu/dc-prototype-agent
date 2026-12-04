// Measures the project header row and decides which actions fold into the
// "⋯ 更多" menu. Container-based: it reacts to the row's own width (and to
// the cluster's content changing as file actions portal in and out), never
// to the viewport.

import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

import {
  planToolbarOverflow,
  TAB_STRIP_RESERVED_MIN,
  TOOLBAR_OVERFLOW_ORDER,
  UNMEASURED_ITEM_WIDTH,
  type ToolbarOverflowId,
  type ToolbarOverflowState,
} from '../runtime/toolbar-overflow';

const ITEM_ATTR = 'data-toolbar-overflow-id';
const MORE_ATTR = 'data-toolbar-overflow-more';
const DEFAULT_MORE_WIDTH = 30;

function px(value: string): number {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

/** Gap of the flex container that actually lays `el` out (portal wrappers use `display: contents`). */
function flexGapAround(el: HTMLElement, fallback: number): number {
  let parent = el.parentElement;
  while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement;
  return parent ? px(getComputedStyle(parent).columnGap) : fallback;
}

function sameSet(a: ReadonlySet<string>, b: readonly string[]): boolean {
  return a.size === b.length && b.every((id) => a.has(id));
}

export function useToolbarOverflow(refs: {
  shell: RefObject<HTMLElement | null>;
  cluster: RefObject<HTMLElement | null>;
}): ToolbarOverflowState {
  const [state, setState] = useState<ToolbarOverflowState>(() => ({ folded: new Set() }));
  const stateRef = useRef(state);
  stateRef.current = state;
  // Last on-screen width of each foldable item. A folded item is not rendered,
  // so unfolding is decided from the width it had when it was last visible.
  const widthsRef = useRef(new Map<ToolbarOverflowId, number>());
  const moreWidthRef = useRef(DEFAULT_MORE_WIDTH);
  const itemGapRef = useRef<number | null>(null);

  // Layout effect + a synchronous first measure: the row is folded before the
  // first paint, so a narrow window never shows one clipped frame.
  useLayoutEffect(() => {
    const shell = refs.shell.current;
    const cluster = refs.cluster.current;
    if (!shell || !cluster || typeof ResizeObserver === 'undefined') return;
    let frame = 0;

    const measure = () => {
      const shellStyle = getComputedStyle(shell);
      const shellInner = shell.clientWidth - px(shellStyle.paddingLeft) - px(shellStyle.paddingRight);
      if (shellInner <= 0) return;
      const shellGap = px(shellStyle.columnGap);
      let others = 0;
      let otherCount = 0;
      let tabStripMin = 0;
      for (const child of Array.from(shell.children) as HTMLElement[]) {
        if (child === cluster || child.hidden || getComputedStyle(child).display === 'none') continue;
        otherCount += 1;
        if (child.classList.contains('ws-tabs-bar')) {
          tabStripMin = Math.min(TAB_STRIP_RESERVED_MIN, child.scrollWidth);
        } else {
          others += child.getBoundingClientRect().width;
        }
      }
      const available = shellInner - others - tabStripMin - shellGap * otherCount;

      const clusterGap = px(getComputedStyle(cluster).columnGap);
      const present = new Set<ToolbarOverflowId>();
      let renderedFoldable = 0;
      let itemGap = itemGapRef.current ?? clusterGap;
      for (const el of Array.from(cluster.querySelectorAll<HTMLElement>(`[${ITEM_ATTR}]`))) {
        const id = el.getAttribute(ITEM_ATTR) as ToolbarOverflowId;
        const spec = TOOLBAR_OVERFLOW_ORDER.find((item) => item.id === id);
        if (!spec) continue;
        const width = el.getBoundingClientRect().width;
        // A slot that rendered nothing (e.g. no GitLab URL) is not an action.
        if (width <= 0) continue;
        widthsRef.current.set(id, width);
        present.add(id);
        if (spec.menu) itemGap = flexGapAround(el, clusterGap);
        renderedFoldable += spec.menu ? width + itemGap : width;
      }
      // Folded items are not in the DOM; they still exist and may come back.
      for (const id of stateRef.current.folded) present.add(id);
      const more = cluster.querySelector<HTMLElement>(`[${MORE_ATTR}]`);
      const moreRendered = more ? more.getBoundingClientRect().width : 0;
      if (moreRendered > 0) moreWidthRef.current = moreRendered;
      itemGapRef.current = itemGap;
      const fixed = cluster.getBoundingClientRect().width
        - renderedFoldable
        - (moreRendered > 0 ? moreRendered + itemGap : 0);

      const widths: Partial<Record<ToolbarOverflowId, number>> = {};
      for (const id of present) widths[id] = widthsRef.current.get(id) ?? UNMEASURED_ITEM_WIDTH;
      const next = planToolbarOverflow({
        available,
        fixed,
        gap: itemGap,
        moreWidth: moreWidthRef.current,
        widths,
      });
      if (!sameSet(stateRef.current.folded, next)) setState({ folded: new Set(next) });
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(shell);
    resize.observe(cluster);
    // File actions portal into the cluster after it mounts and change with the
    // open file; re-measure when its content changes.
    // Measured in the observer callback itself (a microtask, before paint).
    const mutation = new MutationObserver(() => measure());
    mutation.observe(cluster, { childList: true, subtree: true });
    measure();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
    };
  }, [refs.cluster, refs.shell]);

  return state;
}
