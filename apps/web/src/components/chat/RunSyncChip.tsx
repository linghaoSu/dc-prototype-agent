// F14d §8.2 (J2) — the "Saved to team space" chip beside an assistant
// message's version chip. The pure `runSyncChipState` decides; this only draws
// and forwards Retry to `POST /gitlab/push`.

import { useState } from 'react';

import { useT } from '../../i18n';
import { pushProjectOwnLine } from '../../providers/project-gitlab';
import { runSyncChipState, type RunSyncChipInput } from '../../runtime/chat/run-sync-chip';
import styles from './RunSyncChip.module.css';

export interface RunSyncChipProps extends RunSyncChipInput {
  projectId: string | null;
  /** Test seam. */
  push?: typeof pushProjectOwnLine;
}

export function RunSyncChip({ projectId, push = pushProjectOwnLine, ...input }: RunSyncChipProps) {
  const t = useT();
  const [retrying, setRetrying] = useState(false);
  const state = runSyncChipState(input);
  if (!state) return null;
  const onRetry = async () => {
    if (!projectId || retrying) return;
    setRetrying(true);
    try { await push(projectId); } catch { /* the next gitlab-sync-changed → status re-read decides */ } finally { setRetrying(false); }
  };
  return (
    <span className={styles.chip} data-testid="run-sync-chip" data-state={state}>
      {state === 'pushed' ? <><span aria-hidden="true">✓ </span>{t('teamWork.savedToTeam')}</> : null}
      {state === 'pending' ? <><span className={styles.dot} aria-hidden="true" /> {t('teamWork.savingToTeam')}</> : null}
      {state === 'failed' ? (
        <>
          <span aria-hidden="true">⚠ </span>{t('teamWork.notSavedToTeam')}
          {' · '}
          <button type="button" className={styles.retry} onClick={() => { void onRetry(); }} disabled={retrying} data-testid="run-sync-retry">{t('teamWork.retry')}</button>
        </>
      ) : null}
    </span>
  );
}
