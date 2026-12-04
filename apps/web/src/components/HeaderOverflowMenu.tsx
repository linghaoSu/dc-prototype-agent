// "⋯ 更多" for the project header's action cluster: the home of every action
// `useToolbarOverflow` folded away for lack of room. Stays mounted and
// toggles a class so closing animates (AGENTS.md: UI animation philosophy).
//
// Keyboard: opening moves focus to the first item; ArrowDown/ArrowUp move
// (wrapping), Home/End jump; Escape closes and returns focus to the trigger,
// as does choosing an item. A `panel` item (e.g. the open-in / handoff picker)
// is rendered inline and keeps its own Tab order.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useDismissOnOutsideInteraction } from '../hooks/useDismissOnOutsideInteraction';
import { useI18n } from '../i18n';
import { RemixIcon } from './RemixIcon';
import styles from './HeaderOverflowMenu.module.css';

export interface HeaderOverflowItem {
  id: string;
  label: string;
  icon: string;
  /** An action, an external link, or an inline panel with its own controls. */
  onSelect?: () => void;
  href?: string;
  panel?: ReactNode;
  disabled?: boolean;
  /** Draws a separator above this row. */
  separated?: boolean;
}

const ITEM_SELECTOR = '[role="menuitem"]:not(:disabled)';

export function HeaderOverflowMenu({ items }: { items: readonly HeaderOverflowItem[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);
  useDismissOnOutsideInteraction(open, rootRef, () => close(false));

  const menuItems = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
  useEffect(() => {
    if (open) menuItems()[0]?.focus();
  }, [open]);

  if (items.length === 0) return null;

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const list = menuItems();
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

  return (
    <div className={styles.root} ref={rootRef} data-toolbar-overflow-more="true">
      <button
        ref={triggerRef}
        type="button"
        className="chrome-action chrome-action-secondary chrome-action-icon od-tooltip"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('nextStep.more')}
        title={t('nextStep.more')}
        data-tooltip={t('nextStep.more')}
        data-tooltip-placement="bottom"
        data-testid="header-overflow-trigger"
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <RemixIcon name="more-line" size={15} />
      </button>
      <div
        ref={menuRef}
        className={`${styles.menu}${open ? ` ${styles.open}` : ''}`}
        role="menu"
        aria-label={t('nextStep.more')}
        aria-hidden={open ? undefined : true}
        data-testid="header-overflow-menu"
        onKeyDown={onMenuKeyDown}
      >
        {items.map((item) => (
          <div key={item.id} className={item.separated ? styles.separated : undefined}>
            {item.panel ? (
              <div className={styles.panel} role="group" aria-label={item.label}>
                <div className={styles.panelLabel}>
                  <RemixIcon name={item.icon} size={15} />
                  <span>{item.label}</span>
                </div>
                {open ? item.panel : null}
              </div>
            ) : item.href ? (
              <a
                className={styles.item}
                role="menuitem"
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                tabIndex={-1}
                onClick={() => close(true)}
              >
                <RemixIcon name={item.icon} size={15} />
                <span>{item.label}</span>
              </a>
            ) : (
              <button
                type="button"
                className={styles.item}
                role="menuitem"
                disabled={item.disabled}
                tabIndex={-1}
                onClick={() => {
                  close(true);
                  item.onSelect?.();
                }}
              >
                <RemixIcon name={item.icon} size={15} />
                <span>{item.label}</span>
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
