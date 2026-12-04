// The spec-document snapshot bar: sits above a spec document's preview and
// owns its two jobs — switching the pictures between Live (prototype iframes)
// and Frozen (synced PNGs), and re-syncing the frozen pictures that no longer
// match the prototype. Nothing re-renders on its own: stale rows are listed,
// pre-selected, and only the rows the user keeps checked are synced.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SpecSnapshotStatusResponse, SpecSnapshotStatusRow, WorkspaceCollabContext } from '@open-design/contracts';
import { Button } from '@open-design/components';

import { useT } from '../i18n';
import { fetchSpecSnapshotStatus, syncSpecSnapshots } from '../providers/spec-snapshots';
import styles from './SpecSnapshotBar.module.css';

export type SpecSnapshotMode = 'live' | 'frozen';

const STATUS_KEYS = {
  fresh: 'specSnapshots.status.fresh',
  stale: 'specSnapshots.status.stale',
  missing: 'specSnapshots.status.missing',
  broken: 'specSnapshots.status.broken',
} as const;

interface Props {
  projectId: string;
  doc: string;
  workspaceContext?: WorkspaceCollabContext | null;
  /** Bumped by the viewer whenever project files change. */
  refreshKey: number;
  mode: SpecSnapshotMode;
  onModeChange: (mode: SpecSnapshotMode) => void;
  /** Called after a sync rewrote images or the document. */
  onSynced: () => void;
  readOnly?: boolean;
}

export function SpecSnapshotBar({ projectId, doc, workspaceContext, refreshKey, mode, onModeChange, onSynced, readOnly }: Props) {
  const t = useT();
  const [status, setStatus] = useState<SpecSnapshotStatusResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<Map<string, string>>(new Map());
  const touchedRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchSpecSnapshotStatus(projectId, doc, { signal: controller.signal, workspaceContext })
      .then((next) => {
        setStatus(next);
        if (!touchedRef.current) {
          setSelected(new Set(next.rows.filter((r) => r.status === 'stale' || r.status === 'missing').map((r) => r.ref.id)));
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [projectId, doc, workspaceContext, refreshKey]);

  const outOfDate = useMemo(() => status?.rows.filter((r) => r.status !== 'fresh') ?? [], [status]);

  const runSync = useCallback(async () => {
    if (selected.size === 0) return;
    setSyncing(true);
    setError(null);
    try {
      const result = await syncSpecSnapshots(projectId, { doc, ids: [...selected] }, workspaceContext);
      setStatus(result);
      setFailures(new Map(result.failed.map((f) => [f.id, f.message])));
      touchedRef.current = false;
      setSelected(new Set(result.failed.map((f) => f.id)));
      if (result.captured.length > 0) onSynced();
      if (result.failed.length === 0) setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }, [doc, onSynced, projectId, selected, workspaceContext]);

  if (!status || status.rows.length === 0) return null;

  const toggle = (id: string) => {
    touchedRef.current = true;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const label = (row: SpecSnapshotStatusRow) => t(STATUS_KEYS[row.status]);

  return (
    <div className={styles.bar} data-testid="spec-snapshot-bar">
      <div className={styles.row}>
        <div className={styles.segment} role="radiogroup" aria-label={t('specSnapshots.modeLabel')}>
          {(['live', 'frozen'] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={mode === value}
              className={mode === value ? styles.segmentActive : styles.segmentItem}
              onClick={() => onModeChange(value)}
            >
              {t(value === 'live' ? 'specSnapshots.modeLive' : 'specSnapshots.modeFrozen')}
            </button>
          ))}
        </div>
        <span className={outOfDate.length > 0 ? styles.summaryWarn : styles.summary}>
          {outOfDate.length > 0
            ? t('specSnapshots.summaryOutOfDate', { count: outOfDate.length, total: status.rows.length })
            : t('specSnapshots.summaryFresh', { total: status.rows.length })}
        </span>
        {outOfDate.length > 0 && !readOnly ? (
          <Button size="sm" variant="secondary" onClick={() => setOpen((v) => !v)} aria-expanded={open} data-testid="spec-snapshot-review">
            {t('specSnapshots.review')}
          </Button>
        ) : null}
      </div>
      {!status.captureAvailable && outOfDate.length > 0 ? (
        <p className={styles.note}>{t('specSnapshots.captureUnavailable')}</p>
      ) : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {open ? (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {status.rows.filter((r) => r.status !== 'fresh' || selected.has(r.ref.id)).map((row) => (
              <li key={row.ref.id} className={styles.item}>
                <label className={styles.itemLabel}>
                  <input
                    type="checkbox"
                    checked={selected.has(row.ref.id)}
                    disabled={row.status === 'broken'}
                    onChange={() => toggle(row.ref.id)}
                  />
                  <span className={styles.itemId}>{row.ref.id}</span>
                  <span className={styles.itemWhere}>
                    {row.ref.src}{row.ref.state ? ` · ${row.ref.state}` : ''}
                  </span>
                  <span className={styles[`badge_${row.status}`]}>{label(row)}</span>
                </label>
                {failures.get(row.ref.id) ? <p className={styles.itemError}>{failures.get(row.ref.id)}</p> : null}
              </li>
            ))}
          </ul>
          <div className={styles.actions}>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={syncing || selected.size === 0 || !status.captureAvailable}
              onClick={() => void runSync()}
              data-testid="spec-snapshot-sync"
            >
              {syncing ? t('specSnapshots.syncing') : t('specSnapshots.sync', { count: selected.size })}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
