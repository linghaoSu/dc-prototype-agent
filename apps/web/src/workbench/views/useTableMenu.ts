import { useEffect, useMemo, useRef, useState } from 'react';
import type { FigElement, FigScreen } from '@open-design/contracts';

type Selection = { index: number; submenu: boolean };

// Sketch places the opened menu next to one specific action icon. Keep that
// relationship when the table scrolls, filters or is edited in OpenPencil.
export function useTableMenu(
  screen: FigScreen | undefined,
  revision: number | undefined,
  linked?: FigElement,
  pages?: FigScreen[],
) {
  const [selection, select] = useState<Selection | null>();
  const components = screen?.elements ?? [];
  const menu = linked ?? components.find((e) => e.hints?.overlay === 'actions' || e.hints?.serviceMenu);
  const serviceMenu = !!menu?.hints?.serviceMenu;
  // Detail and configuration use the same nested status menu as the
  // service list. Preserve the offset between its two authored instances.
  const linkedStatus = useMemo(() => {
    if (!serviceMenu || !menu) return;
    for (const page of pages ?? []) {
      const status = page.elements.find(
        (e) => e.hints?.overlay === 'status' && e.links?.some((link) => link.command === 'sync'),
      );
      const source = page.elements.find((e) => e.hints?.overlay === 'actions');
      if (status && source)
        return { ...status, x: menu.x + status.x - source.x, y: menu.y + status.y - source.y };
    }
  }, [pages, serviceMenu, menu]);
  const submenu = components.find((e) => e.hints?.overlay === 'status') ?? linkedStatus;
  const grid = components.find((e) => e.nativePreview?.columns?.length);
  const cards = components
    .filter((e) => e.rowIndex !== undefined && e.hints?.collection)
    .sort((a, b) => a.rowIndex! - b.rowIndex!);
  // Anchor to the visible card or row, including when the user has
  // changed heights and spacing. Menu offsets are authored in the FIG.
  const buttons = serviceMenu
    ? components.flatMap((e) =>
        (e.nativePreview?.controls ?? [])
          .filter((c) => c.link?.command === 'actions')
          .map((c) => ({ y: e.y + c.y, height: c.height })),
      )
    : cards.length
      ? cards.flatMap((e) =>
          (e.nativePreview?.fields ?? [])
            .filter((f) => f.command === 'actions')
            .map((f) => ({ ...f, y: e.y + f.y })),
        )
      : (grid?.nativePreview?.fields ?? [])
          .filter((f) => f.command === 'actions' && !f.dataKey)
          .map((f) => ({ ...f, y: grid!.y + f.y }))
          .sort((a, b) => a.y - b.y);
  const anchor = menu
    ? buttons.reduce((best, button, i) => {
        const delta = Math.abs(menu.y - button.y - button.height);
        const previous = buttons[best]!;
        return delta < Math.abs(menu.y - previous.y - previous.height) ? i : best;
      }, 0)
    : 0;
  const active =
    linked && selection === undefined
      ? null
      : menu && buttons.length
        ? selection === undefined
          ? { index: anchor, submenu: !!submenu && !linkedStatus }
          : selection
        : null;
  const advance = (buttons[1]?.y ?? buttons[0]?.y ?? 0) - (buttons[0]?.y ?? 0);
  const dy = active
    ? (buttons[active.index]?.y ?? buttons[0]!.y + advance * active.index) - buttons[anchor]!.y
    : 0;
  // A menu shown on the reference artboard is its initial preview state.
  // Once the user leaves a page, don't cover a different record when
  // they return from a dialog, form, or detail screen.
  const history = useRef<{ page?: string; revision?: number; visited: Set<string> }>({ visited: new Set() });
  useEffect(() => {
    const previous = history.current;
    const visited = revision === previous.revision ? previous.visited : new Set<string>();
    if (previous.page && previous.page !== screen?.id && revision === previous.revision)
      visited.add(previous.page);
    select(screen?.id && visited.has(screen.id) ? null : undefined);
    history.current = {
      ...(screen ? { page: screen.id } : {}),
      ...(revision !== undefined ? { revision } : {}),
      visited,
    };
  }, [screen?.id, revision]);
  const opened = !!active;
  useEffect(() => {
    if (!opened) return;
    function close(ev: PointerEvent) {
      if (
        ev.target instanceof Element &&
        ev.target.closest('[data-fig-overlay],button[aria-haspopup="menu"]')
      )
        return;
      select(null);
    }
    function escape(ev: KeyboardEvent) {
      if (ev.key === 'Escape') select(null);
    }
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('keydown', escape);
    };
  }, [opened]);
  return {
    available: !!menu,
    serviceMenu,
    linkedStatus,
    index: active?.index,
    visible: (e: FigElement) => (e !== menu && e !== submenu) || (!!active && (e === menu || active.submenu)),
    top: (e: FigElement) => (e === menu || e === submenu ? e.y + dy : e.y),
    open: (index: number) => select(active?.index === index ? null : { index, submenu: false }),
    toggleStatus: () => active && select({ ...active, submenu: !active.submenu }),
    close: () => select(null),
  };
}
