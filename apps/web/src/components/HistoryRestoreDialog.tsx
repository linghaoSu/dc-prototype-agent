// F13e §6.5 — the whole-project / page restore confirmation. Copy speaks of
// pages and versions; counts come from `compare(target, working)`.

import { useEffect, useState } from 'react';
import type { ProjectHistoryCompareResponse, ProjectVersionSummary, WorkspaceCollabContext } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';

import { useI18n } from '../i18n';
import { compareProjectVersions } from '../providers/project-history';
import { restorePlanCounts } from '../runtime/history/restore-eligibility';
import { formatVersionWhen } from './ProjectHistoryPanel';
import styles from './HistoryRestoreDialog.module.css';

export interface HistoryRestoreDialogProps {
  projectId: string;
  workspaceContext?: WorkspaceCollabContext | null;
  target: ProjectVersionSummary;
  /** Page path for a page restore; null for the whole project. */
  path: string | null;
  runActive: boolean;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  /** Test seam. */
  compare?: typeof compareProjectVersions;
}

export function HistoryRestoreDialog(props: HistoryRestoreDialogProps) {
  const { projectId, workspaceContext, target, path, runActive, busy = false, error = null, onCancel, onConfirm } = props;
  const compare = props.compare ?? compareProjectVersions;
  const { t } = useI18n();
  const [plan, setPlan] = useState<ProjectHistoryCompareResponse | null>(null);
  useEffect(() => {
    if (path) return;
    let cancelled = false;
    compare(projectId, target.versionId, 'working', workspaceContext).then((r) => { if (!cancelled) setPlan(r); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [compare, projectId, target.versionId, workspaceContext, path]);
  const when = formatVersionWhen(target.createdAt);
  const counts = plan ? restorePlanCounts(plan.files) : null;
  return (
    <Dialog onClose={onCancel} role="alertdialog" ariaLabelledBy="history-restore-title" ariaDescribedBy="history-restore-desc">
      <DialogHeader>
        <DialogTitle id="history-restore-title">{path ? t('projectHistory.restoreConfirmPage', { when }) : t('projectHistory.restoreConfirmProject', { when })}</DialogTitle>
        <DialogDescription id="history-restore-desc">{path ? t('projectHistory.restoreKeepsCurrent') : t('projectHistory.restoreProjectKeeps')}</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <div className={styles.body}>
          {!path && counts ? <p className={styles.counts} data-testid="history-restore-plan">{t('projectHistory.restorePlan', { change: counts.change, remove: counts.remove, comeBack: counts.comeBack })}</p> : null}
          {path ? <p className={styles.muted}>{path}</p> : null}
          {runActive ? <p className={styles.muted}>{t('projectHistory.restoreBlockedRunning')}</p> : null}
          {error ? <p className={styles.error} role="alert">{error}</p> : null}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button variant="primary" data-testid="history-restore-confirm" disabled={busy || runActive} onClick={onConfirm}>{path ? t('projectHistory.restoreCta') : t('projectHistory.restoreProjectCta')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
