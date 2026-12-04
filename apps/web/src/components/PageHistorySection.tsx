// F13e §6.1 — the "All changes" segment of the page version modal: every
// project version that touched this page, from the project history, with
// "Compare with current" and "Show in project history". The legacy per-page
// store above it stays the chat-card lineage; this is the additive view.

import { useEffect, useState } from 'react';
import type { ProjectFileHistoryResponse, WorkspaceCollabContext } from '@open-design/contracts';
import { Button } from '@open-design/components';

import { useI18n } from '../i18n';
import { fetchProjectFileHistory } from '../providers/project-history';
import { formatVersionWhen } from './ProjectHistoryPanel';
import styles from './PageHistorySection.module.css';

export interface PageHistorySectionProps {
  projectId: string;
  filePath: string;
  workspaceContext?: WorkspaceCollabContext | null;
  onCompareWithCurrent?: (versionId: string, path: string) => void;
  onShowInProjectHistory?: () => void;
  fetchHistory?: typeof fetchProjectFileHistory;
}

export function PageHistorySection({ projectId, filePath, workspaceContext, onCompareWithCurrent, onShowInProjectHistory, fetchHistory }: PageHistorySectionProps) {
  const { t } = useI18n();
  const load = fetchHistory ?? fetchProjectFileHistory;
  const [history, setHistory] = useState<ProjectFileHistoryResponse | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    load(projectId, filePath, { limit: 20 }, workspaceContext)
      .then((h) => { if (!cancelled) setHistory(h); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [load, projectId, filePath, workspaceContext]);
  if (failed) return null;
  return (
    <section className={styles.section} aria-label={t('projectHistory.allChanges')} data-testid="page-history-section">
      <div className={styles.head}>
        <span>{t('projectHistory.allChanges')}</span>
        {onShowInProjectHistory ? <Button variant="ghost" size="sm" onClick={onShowInProjectHistory}>{t('projectHistory.showInProjectHistory')}</Button> : null}
      </div>
      {!history ? <p className={styles.muted}>…</p> : history.versions.length === 0 ? <p className={styles.muted}>{t('projectHistory.emptyState')}</p> : (
        <ul className={styles.list}>
          {history.versions.map((v) => (
            <li key={v.versionId} className={styles.row}>
              <span className={styles.time}>{formatVersionWhen(v.createdAt).split(',').pop()?.trim()}</span>
              <span className={styles.title}>{v.title} <span className={styles.change}>· {t(`projectHistory.status.${v.change}` as const)} · {v.actor.displayName}</span></span>
              {onCompareWithCurrent && !v.isCurrent ? <Button variant="ghost" size="sm" onClick={() => onCompareWithCurrent(v.versionId, v.pathAtVersion || filePath)}>{t('projectHistory.compareWithCurrent')}</Button> : <span />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
