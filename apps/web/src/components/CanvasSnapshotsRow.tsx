// #9 — Flow saves (B9) stay versions and stay in the team diff, but every
// change list shows them as one "Canvas snapshots ×N" row that expands to the
// individual entries. Which entries count is decided once, in contracts
// (`isFlowInternalFilePath`, `canvasSnapshot`).

import { useId, useState, type ReactNode } from 'react';
import { Button } from '@open-design/components';

import { useT } from '../i18n';
import { Icon } from './Icon';
import styles from './CanvasSnapshotsRow.module.css';

export function CanvasSnapshotsRow({ count, testId, children, open: controlled, onOpenChange, label }: {
  count: number; testId: string; children: (open: boolean) => ReactNode;
  /** Row text instead of "canvas snapshots" (the outline-curation fold). */
  label?: string;
  /** Controlled when the host needs to know (History's keyboard walk skips folded versions). */
  open?: boolean; onOpenChange?: (open: boolean) => void;
}) {
  const t = useT();
  const [own, setOwn] = useState(false);
  const open = controlled ?? own;
  const setOpen = (update: (v: boolean) => boolean) => { const next = update(open); setOwn(next); onOpenChange?.(next); };
  const panelId = useId();
  if (count === 0) return null;
  return (
    <div className={styles.root} data-testid={testId}>
      <Button variant="ghost" size="sm" className={styles.toggle} data-testid={`${testId}-toggle`} aria-expanded={open} aria-controls={panelId}
        title={t('canvasSnapshots.hint')} onClick={() => setOpen((v) => !v)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
        <span>{label ?? t('canvasSnapshots.row', { count })}</span>
      </Button>
      <div className={`accordion-collapsible${open ? ' open' : ''}`} id={panelId} aria-hidden={!open}>
        <div className="accordion-collapsible-inner">{children(open)}</div>
      </div>
    </div>
  );
}
