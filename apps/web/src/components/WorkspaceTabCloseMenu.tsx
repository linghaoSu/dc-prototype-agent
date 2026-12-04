// Bulk tab actions for the workspace tab strip: 关闭其他 / 关闭右侧 / 关闭全部.
// One menu serves both entry points — a tab's context menu (right-click, the
// ContextMenu key or Shift+F10 on a focused tab) and the strip's "⋯" button —
// so the two can never offer different actions.
//
// Keyboard: opening focuses the first enabled item; ArrowDown/ArrowUp move
// (wrapping), Home/End jump; Escape or choosing an item closes and returns
// focus to where the menu was opened from. It stays mounted and toggles a
// class so closing animates (AGENTS.md: UI animation philosophy).

import { useEffect, useRef, type KeyboardEvent } from 'react';
import type { OpenTabsCloseAction } from '@open-design/contracts';

import { useDismissOnOutsideInteraction } from '../hooks/useDismissOnOutsideInteraction';
import { useT } from '../i18n';
import styles from './WorkspaceTabCloseMenu.module.css';

export interface WorkspaceTabCloseMenuState {
  /** The tab the actions apply to; `null` when opened with no closable tab focused. */
  target: string | null;
  /** Viewport position of the menu's top-left corner. */
  x: number;
  y: number;
}

const ITEM_SELECTOR = '[role="menuitem"]:not(:disabled)';

export function WorkspaceTabCloseMenu({
  state,
  available,
  onSelect,
  onDismiss,
}: {
  state: WorkspaceTabCloseMenuState | null;
  /** Which actions would close at least one tab right now. */
  available: Readonly<Record<OpenTabsCloseAction, boolean>>;
  onSelect: (action: OpenTabsCloseAction, target: string | null) => void;
  /** `restoreFocus` is true when the person closed it from the keyboard or chose an item. */
  onDismiss: (restoreFocus: boolean) => void;
}) {
  const t = useT();
  const open = state !== null;
  const menuRef = useRef<HTMLDivElement | null>(null);
  // Remember the last position so the closing animation stays in place.
  const lastState = useRef<WorkspaceTabCloseMenuState | null>(null);
  if (state) lastState.current = state;
  const shown = state ?? lastState.current;

  useDismissOnOutsideInteraction(open, menuRef, () => onDismiss(false));

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
  useEffect(() => {
    if (open) items()[0]?.focus();
  }, [open, state?.target, state?.x, state?.y]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onDismiss(true);
      return;
    }
    if (event.key === 'Tab') {
      onDismiss(false);
      return;
    }
    const list = items();
    if (list.length === 0) return;
    const index = list.indexOf(document.activeElement as HTMLElement);
    let next: number | null = null;
    if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % list.length;
    else if (event.key === 'ArrowUp') next = index < 0 ? list.length - 1 : (index - 1 + list.length) % list.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    if (next === null) return;
    event.preventDefault();
    list[next]?.focus();
  };

  const entries: Array<{ action: OpenTabsCloseAction; label: string }> = [
    { action: 'others', label: t('workspace.closeOtherTabs') },
    { action: 'right', label: t('workspace.closeTabsToRight') },
    { action: 'all', label: t('workspace.closeAllTabs') },
  ];

  return (
    <div
      ref={menuRef}
      className={`${styles.menu}${open ? ` ${styles.open}` : ''}`}
      style={shown ? { left: shown.x, top: shown.y } : undefined}
      role="menu"
      aria-label={t('workspace.tabActions')}
      aria-hidden={open ? undefined : true}
      data-testid="workspace-tab-close-menu"
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {entries.map(({ action, label }) => (
        <button
          key={action}
          type="button"
          className={styles.item}
          role="menuitem"
          tabIndex={-1}
          disabled={!open || !available[action]}
          data-testid={`workspace-tab-close-${action}`}
          onClick={() => {
            const target = state?.target ?? null;
            onDismiss(true);
            onSelect(action, target);
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
