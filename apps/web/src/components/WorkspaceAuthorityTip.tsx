import { VisuallyHidden } from '@open-design/components';
import { useI18n } from '../i18n';

/** Neutral placeholder while Native Hub refreshes the current workspace. */
export function RailAccountSyncTip() {
  const { t } = useI18n();
  return (
    <div
      className="entry-rail-account-skeleton"
      role="status"
      aria-live="polite"
      data-testid="entry-rail-account-sync-tip"
    >
      <span className="entry-rail-account-skeleton__avatar" aria-hidden />
      <span className="entry-rail-account-skeleton__name" aria-hidden />
      <VisuallyHidden>
        {t('entry.workspaceTeamsLabel')} {t('common.loading')}
      </VisuallyHidden>
    </div>
  );
}

/** Neutral placeholder while Native Hub recovers workspace authority. */
export function RailAccountRecoveryTip() {
  const { t } = useI18n();
  return (
    <div
      className="entry-rail-account-recovery"
      role="status"
      aria-live="polite"
      data-testid="entry-rail-account-recovery-tip"
    >
      <span className="entry-rail-account-recovery__spinner" aria-hidden />
      <span className="entry-rail-account-recovery__text">
        {t('entry.workspaceRecovering')}
      </span>
    </div>
  );
}
