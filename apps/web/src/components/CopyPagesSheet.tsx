// F14e §6 — the copy-page sheet (states H and I). Lists the files of
// `compare?from=<mineHead>&to=<viewingHead>` (F13e route) pre-checking what
// differs; the first `POST copy-page` goes without acknowledgement, a
// `needsAcknowledgement` answer becomes the confirm state (soft lock, K2),
// `HISTORY_REF_MOVED` re-preflights once. Titles come from the line's owner —
// never a ref (K6).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkLine, WorkspaceCollabContext } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';

import { useI18n } from '../i18n';
import { compareProjectVersions } from '../providers/project-history';
import { TeamWorkRequestError, copyProjectPages } from '../providers/team-work';
import { afterCopyError, afterCopyResult, rowsFromCompare, selectedPaths, toggleRow, type CopyPagesPhase } from '../runtime/team-work/copy-pages-state';
import { lineTitle } from '../runtime/team-work/work-switcher';
import styles from './CopyPagesSheet.module.css';

export interface CopyPagesSheetProps {
  projectId: string;
  /** The line being viewed (source). */
  from: WorkLine;
  /** The requester's current own line (target); its head is the CAS token. */
  mine: WorkLine;
  workspaceContext?: WorkspaceCollabContext | null;
  onClose: () => void;
  onCopied?: (copied: string[]) => void;
  /** Test seams. */
  compare?: typeof compareProjectVersions;
  copy?: typeof copyProjectPages;
  /** Refreshed own line after `HISTORY_REF_MOVED` (the parent re-reads `/work`). */
  refreshMine?: () => Promise<WorkLine | null>;
}

export function CopyPagesSheet(props: CopyPagesSheetProps) {
  const { projectId, from, workspaceContext, onClose, onCopied } = props;
  const compare = props.compare ?? compareProjectVersions;
  const copy = props.copy ?? copyProjectPages;
  const { t } = useI18n();
  const [mine, setMine] = useState<WorkLine>(props.mine);
  const [phase, setPhase] = useState<CopyPagesPhase>({ kind: 'picking', rows: [] });
  const [loading, setLoading] = useState(true);
  const attempts = useRef(0);
  const name = lineTitle(from, t as never);

  const preflight = useCallback(async (own: WorkLine) => {
    setLoading(true);
    try {
      if (!from.head || !own.head) { setPhase({ kind: 'picking', rows: [] }); return; }
      const cmp = await compare(projectId, own.head.versionId, from.head.versionId, workspaceContext);
      setPhase({ kind: 'picking', rows: rowsFromCompare(cmp) });
    } catch (err) {
      setPhase({ kind: 'error', rows: [], code: err instanceof TeamWorkRequestError ? err.code ?? 'UNKNOWN' : 'UNKNOWN', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }, [compare, from.head, projectId, workspaceContext]);

  useEffect(() => { void preflight(mine); }, [preflight, mine]);

  const rows = phase.kind === 'done' ? [] : phase.rows;
  const selected = useMemo(() => selectedPaths(rows), [rows]);

  const submit = async (acknowledge: boolean) => {
    if (phase.kind !== 'picking' && phase.kind !== 'confirm') return;
    const submitting = { kind: 'submitting' as const, rows: phase.rows };
    setPhase(submitting);
    try {
      const result = await copy(projectId, { fromRef: from.ref, paths: selectedPaths(phase.rows), ...(mine.head ? { expectedOwnHead: mine.head.versionId } : {}), ...(acknowledge ? { acknowledgePresence: true } : {}) }, workspaceContext);
      const next = afterCopyResult(submitting, result);
      setPhase(next);
      if (next.kind === 'done') onCopied?.(next.copied);
    } catch (err) {
      const e = err instanceof TeamWorkRequestError ? err : null;
      const next = afterCopyError(submitting, { code: e?.code, message: err instanceof Error ? err.message : String(err) }, attempts.current);
      setPhase(next);
      if (next.kind === 'repreflight') {
        attempts.current = next.attempts;
        const refreshed = (await props.refreshMine?.()) ?? mine;
        setMine(refreshed);
      }
    }
  };

  const count = selected.length;
  return (
    <Dialog onClose={onClose} ariaLabelledBy="copy-pages-title">
      <DialogHeader>
        <DialogTitle id="copy-pages-title">{t('teamWork.copySheetTitle', { name })}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div className={styles.body} data-testid="copy-pages-sheet" data-phase={phase.kind}>
          {phase.kind === 'confirm' ? (
            <p className={styles.warn} role="alert" data-testid="copy-pages-confirm">{t('teamWork.copyStillWorking', { name: phase.presence[0]?.displayName ?? name })}</p>
          ) : null}
          {phase.kind === 'repreflight' ? <p className={styles.hint} data-testid="copy-pages-moved">{t('teamWork.lineChangedMeanwhile')}</p> : null}
          {phase.kind === 'done' ? (
            <p className={styles.done} data-testid="copy-pages-done">{t('teamWork.copyDone', { n: phase.copied.length })}</p>
          ) : phase.kind === 'error' ? (
            <p className={styles.error} role="alert" data-testid="copy-pages-error">{phase.message}</p>
          ) : (
            <>
              <p className={styles.hint}>{loading ? '…' : rows.length === 0 ? t('teamWork.copyPagesEmpty') : t('teamWork.copySheetHint')}</p>
              <ul className={styles.list} data-testid="copy-pages-list">
                {rows.map((r) => (
                  <li key={r.path} className={styles.row} data-disabled={r.disabled ? 'true' : 'false'} data-status={r.status}>
                    <input type="checkbox" checked={r.checked} disabled={r.disabled || phase.kind === 'submitting'} onChange={() => setPhase((p) => (p.kind === 'picking' || p.kind === 'confirm' ? { ...p, rows: toggleRow(p.rows, r.path) } : p))} aria-label={r.path} />
                    <span className={styles.path}>{r.path}</span>
                    {r.status === 'identical' ? <span className={styles.status}>{t('teamWork.identical')}</span> : null}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>{phase.kind === 'done' ? t('publish.close') : t('teamWork.cancel')}</Button>
        {phase.kind === 'confirm' ? (
          <Button variant="primary" onClick={() => { void submit(true); }} data-testid="copy-pages-anyway">{t('teamWork.copyAnyway', { n: count })}</Button>
        ) : phase.kind === 'picking' || phase.kind === 'submitting' ? (
          <Button variant="primary" disabled={count === 0 || phase.kind === 'submitting' || loading} onClick={() => { void submit(false); }} data-testid="copy-pages-cta">{t('teamWork.copyN', { n: count })}</Button>
        ) : null}
      </DialogFooter>
    </Dialog>
  );
}
