import { useState } from 'react';
import { Button } from '@open-design/components';

import { useT } from '../i18n';
import { workspaceProjectMoveErrorCode } from '../state/projects';
import styles from './LegacyTeamShareNotice.module.css';

/**
 * Q-A (2026-11-16): a project that was shared through the retired hub team
 * sync (its workspace row says `team`, it has no GitLab repository). The local
 * copy stays fully usable; this one-line notice says the sync is gone and, for
 * the project's creator, offers the GitLab connect flow (which first makes the
 * row personal, because connect refuses a legacy team share).
 */
export function isLegacyHubTeamShare(project: {
  workspaceVisibility?: string | null;
  metadata?: { gitlab?: unknown; kind?: string | null; importedFrom?: string | null } | null;
}): boolean {
  // A design system's backing project is shared as a team LIBRARY resource,
  // which is still live (Q-B) — it is not a retired project share.
  return project.workspaceVisibility === 'team'
    && !project.metadata?.gitlab
    && project.metadata?.kind !== 'design-system'
    && project.metadata?.importedFrom !== 'design-system';
}

interface LegacyTeamShareNoticeProps {
  /** Present only for the project's creator on a deployment with GitLab connect. */
  onConnect?: () => Promise<void>;
}

export function LegacyTeamShareNotice({ onConnect }: LegacyTeamShareNoticeProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<null | 'generic' | 'no-local-content'>(null);
  return (
    <div className={styles.notice} role="status" data-testid="legacy-team-share-notice">
      <span className={styles.text}>
        {failed === 'no-local-content'
          ? t('teamWork.legacyShareNoLocalContent')
          : failed
          ? t('teamWork.legacyShareConnectFailed')
          : onConnect
            ? t('teamWork.legacyShareNotice')
            : t('teamWork.legacyShareNoticeViewer')}
      </span>
      {onConnect ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || failed === 'no-local-content'}
          onClick={() => {
            setBusy(true);
            setFailed(null);
            onConnect()
              .catch((error: unknown) => setFailed(
                // The daemon refuses to retract a legacy share whose content
                // this machine never held (the hub copy may be the only one).
                workspaceProjectMoveErrorCode(error) === 'PROJECT_MATERIALIZATION_PENDING'
                  ? 'no-local-content'
                  : 'generic',
              ))
              .finally(() => setBusy(false));
          }}
        >
          {t('teamWork.legacyShareConnect')}
        </Button>
      ) : null}
    </div>
  );
}
