import type { AuthIsolationSummary, AuthMode } from '@open-design/contracts';

import { useI18n } from '../../i18n';
import { StatusPill } from '../settings/StatusPill';
import styles from './AccountHeadBadges.module.css';

export interface AccountHeadBadgesProps {
  mode: AuthMode;
  isolation?: AuthIsolationSummary | null;
}

/**
 * F12b §6 · `{mode, isolation}` → pills. Local shows `[Local]` only; multi-user
 * adds the isolation kind (Kubernetes = good, shared process = warning).
 */
export function AccountHeadBadges({ mode, isolation }: AccountHeadBadgesProps) {
  const { t } = useI18n();
  if (mode !== 'multi-user') {
    return (
      <span className={styles.badges} data-testid="account-head-badges">
        <StatusPill data-testid="account-mode-pill">{t('entry.modeLocal')}</StatusPill>
      </span>
    );
  }
  let iso: JSX.Element | null = null;
  if (isolation?.kind === 'kubernetes') {
    iso = <StatusPill variant="success" data-testid="account-isolation-pill">{t('entry.isolationKubernetes')}</StatusPill>;
  } else if (isolation?.kind === 'process') {
    iso = (
      <StatusPill variant="warning" title={t('entry.isolationSharedProcessHint')} data-testid="account-isolation-pill">
        {t('entry.isolationSharedProcess')} ⚠
      </StatusPill>
    );
  }
  return (
    <span className={styles.badges} data-testid="account-head-badges">
      <StatusPill data-testid="account-mode-pill">{t('entry.modeMultiUser')}</StatusPill>
      {iso}
    </span>
  );
}
