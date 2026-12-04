import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '@open-design/components';
import { useT } from '../i18n';
import type { ManualEditTarget } from '../edit-mode/types';
import { Icon } from './Icon';
import styles from './ManualEditLayers.module.css';

/** A projection of the current bridge snapshot, never a second source tree. */
export function ManualEditLayers({ targets, selectedId, fileName, collapsed, busy, error, onToggleCollapsed, onSelectTarget, onToggleLayerState }: {
  targets: ManualEditTarget[]; selectedId: string | null; fileName: string; collapsed: boolean; busy: boolean;
  onToggleCollapsed: () => void; onSelectTarget: (target: ManualEditTarget) => void;
  onToggleLayerState?: (target: ManualEditTarget, state: 'hidden' | 'locked') => void;
  /** Only while no ManualEditPanel is mounted: the panel is the error surface whenever it exists. */
  error?: string | null;
}) {
  const t = useT();
  const [closedBranches, setClosedBranches] = useState<Set<string>>(() => new Set());
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const tree = useMemo(() => {
    const byId = new Map<string, ManualEditTarget>();
    for (const target of targets) if (target && typeof target.id === 'string' && !byId.has(target.id)) byId.set(target.id, target);
    const parents = new Map<string, string | null>();
    for (const target of byId.values()) parents.set(target.id, target.parentId && byId.has(target.parentId) && target.parentId !== target.id ? target.parentId : null);
    // Malformed runtime messages cannot create recursion or inaccessible rows.
    for (const id of byId.keys()) {
      const seen = new Set([id]); let parent = parents.get(id);
      while (parent) {
        if (seen.has(parent)) { parents.set(id, null); break; }
        seen.add(parent); parent = parents.get(parent);
      }
    }
    const children = new Map<string | null, ManualEditTarget[]>();
    for (const target of byId.values()) {
      const parent = parents.get(target.id) ?? null;
      const siblings = children.get(parent) ?? []; siblings.push(target); children.set(parent, siblings);
    }
    const rows: Array<{ target: ManualEditTarget; depth: number; position: number; siblings: number }> = [];
    const append = (parent: string | null, depth: number) => {
      const siblings = children.get(parent) ?? [];
      siblings.forEach((target, index) => {
        rows.push({ target, depth, position: index + 1, siblings: siblings.length });
        if (!closedBranches.has(target.id)) append(target.id, depth + 1);
      });
    };
    append(null, 1);
    return { byId, parents, children, rows };
  }, [targets, closedBranches]);
  const activeId = tree.rows.some(row => row.target.id === focusedId) ? focusedId
    : tree.rows.some(row => row.target.id === selectedId) ? selectedId : tree.rows[0]?.target.id;
  const parentId = selectedId ? tree.parents.get(selectedId) : null;
  const selectedParent = parentId ? tree.byId.get(parentId) : null;
  const toggleBranch = (id: string) => setClosedBranches(current => {
    const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next;
  });
  const focusRow = (id: string | undefined) => { if (id) { setFocusedId(id); rowRefs.current.get(id)?.focus(); } };
  const onRowKeyDown = (event: KeyboardEvent<HTMLDivElement>, id: string) => {
    if (event.target !== event.currentTarget) return;
    const index = tree.rows.findIndex(row => row.target.id === id);
    const branch = tree.children.get(id)?.length;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tree.rows.length - 1
        : Math.max(0, Math.min(tree.rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
      focusRow(tree.rows[next]?.target.id);
    } else if (event.key === 'ArrowRight' && branch) {
      event.preventDefault(); if (closedBranches.has(id)) toggleBranch(id); else focusRow(tree.children.get(id)?.[0]?.id);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault(); if (branch && !closedBranches.has(id)) toggleBranch(id); else focusRow(tree.parents.get(id) ?? undefined);
    } else if ((event.key === 'Enter' || event.key === ' ') && !busy) {
      event.preventDefault(); const target = tree.byId.get(id); if (target && !target.isLocked && !target.isLayerHidden) onSelectTarget(target);
    }
  };
  return <aside className={`${styles.layers}${collapsed ? ` ${styles.collapsed}` : ''}`} data-testid="manual-edit-layers" data-collapsed={collapsed} aria-label={t('manualEdit.layers')}>
    <div className={styles.header}>
      {!collapsed ? <strong>{t('manualEdit.layers')}</strong> : null}
      <Button variant="ghost" size="icon" className={styles.toggle} onClick={onToggleCollapsed} aria-label={t(collapsed ? 'manualEdit.expand' : 'manualEdit.collapse')} title={t(collapsed ? 'manualEdit.expand' : 'manualEdit.collapse')} aria-expanded={!collapsed}>
        <Icon name={collapsed ? 'layers-filled' : 'chevron-left'} size={16} />
      </Button>
    </div>
    {!collapsed ? <>
      <p className={styles.file} title={fileName}>{fileName}</p>
      <div className={styles.tree} role="tree" aria-label={t('flow.layerElements')} aria-busy={busy}>
        {tree.rows.map(({ target, depth, position, siblings }) => {
          const branch = Boolean(tree.children.get(target.id)?.length);
          return <div key={target.id} role="treeitem" data-target-id={target.id} ref={node => { if (node) rowRefs.current.set(target.id, node); else rowRefs.current.delete(target.id); }}
            className={`${styles.row}${target.isHidden ? ` ${styles.hidden}` : ''}`} style={{ paddingLeft: 8 + (depth - 1) * 14 }}
            aria-label={target.label} aria-level={depth} aria-posinset={position} aria-setsize={siblings} aria-selected={selectedId === target.id}
            aria-expanded={branch ? !closedBranches.has(target.id) : undefined} aria-disabled={busy} tabIndex={activeId === target.id ? 0 : -1}
            onFocus={() => setFocusedId(target.id)} onKeyDown={event => onRowKeyDown(event, target.id)} onClick={() => { if (!busy && !target.isLocked && !target.isLayerHidden) onSelectTarget(target); }}>
            {branch ? <Button variant="ghost" size="icon" className={styles.branch} tabIndex={-1} aria-label={t(closedBranches.has(target.id) ? 'manualEdit.expand' : 'manualEdit.collapse')} onClick={event => { event.stopPropagation(); toggleBranch(target.id); }}><Icon name={closedBranches.has(target.id) ? 'chevron-right' : 'chevron-down'} size={12} /></Button> : <span className={styles.branchSpace} />}
            <Icon name={target.kind === 'image' ? 'image' : target.kind === 'link' ? 'link' : target.kind === 'text' || target.kind === 'token' ? 'file-text' : 'layout'} size={14} />
            <span className={styles.label} title={target.label}>{target.label}</span>
            {onToggleLayerState ? <span className={styles.actions}>
              <Button variant="ghost" size="icon" className={styles.action} disabled={busy} onKeyDown={event => event.stopPropagation()} aria-pressed={Boolean(target.layerHidden)}
                aria-label={t(target.layerHidden ? 'manualEdit.showLayer' : 'manualEdit.hideLayer')} title={t(target.layerHidden ? 'manualEdit.showLayer' : 'manualEdit.hideLayer')}
                onClick={event => { event.stopPropagation(); onToggleLayerState(target, 'hidden'); }}><Icon name={target.layerHidden ? 'eye-off' : 'eye'} size={14} /></Button>
              <Button variant="ghost" size="icon" className={styles.action} disabled={busy} onKeyDown={event => event.stopPropagation()} aria-pressed={Boolean(target.layerLocked)}
                aria-label={t(target.layerLocked ? 'manualEdit.unlockLayer' : 'manualEdit.lockLayer')} title={t(target.layerLocked ? 'manualEdit.unlockLayer' : 'manualEdit.lockLayer')}
                onClick={event => { event.stopPropagation(); onToggleLayerState(target, 'locked'); }}><Icon name="lock" size={14} /></Button>
            </span> : null}
            {target.isHidden ? <span className={styles.badge} title={t('manualEdit.hiddenBadge')}><Icon name="eye-off" size={12} /><span>{t('manualEdit.hiddenBadge')}</span></span> : null}
            {target.isLocked ? <span className={styles.badge} title={t('manualEdit.lockedBadge')}><Icon name="lock" size={12} /><span>{t('manualEdit.lockedBadge')}</span></span> : null}
          </div>;
        })}
        {!tree.rows.length ? <p className={styles.empty} role="status">{t('flow.layerEmpty')}</p> : null}
      </div>
      <div className={styles.footer}>
        {error ? <p className={styles.error} role="alert">{error}</p> : null}
        {onToggleLayerState ? <p className={styles.hint}>{t('manualEdit.layerStateHint')}</p> : null}
        <Button variant="ghost" size="sm" disabled={busy || !selectedParent || selectedParent.isLocked || selectedParent.isLayerHidden} onClick={() => { if (selectedParent) onSelectTarget(selectedParent); }}><Icon name="arrow-up" size={14} />{t('flow.layerSelectParent')}</Button>
      </div>
    </> : null}
  </aside>;
}
