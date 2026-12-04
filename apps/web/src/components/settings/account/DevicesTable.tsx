import { Button } from '@open-design/components';
import type { UserKeySummary } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { relativeTimeLong } from '../../../utils/chatTime';
import { Icon } from '../../Icon';
import { StatusPill } from '../StatusPill';
import styles from './AccountSection.module.css';

export interface DevicesTableProps {
  keys: UserKeySummary[];
  pending: ReadonlySet<string>;
  disabled?: boolean;
  onRevoke: (key: UserKeySummary) => void;
}

export function deviceLabelFor(key: Pick<UserKeySummary, 'deviceLabel'>, t: (k: 'settings.keyUnnamed') => string): string {
  return key.deviceLabel?.trim() || t('settings.keyUnnamed');
}

/** F12b §4.1 · every key signed in as this user; the current one says so. */
export function DevicesTable({ keys, pending, disabled, onRevoke }: DevicesTableProps) {
  const { t } = useI18n();
  return (
    <div className={`${styles.card}${disabled ? ` ${styles.degraded}` : ''}`} data-testid="account-devices-table">
      {keys.map((key) => {
        const seen = key.lastSeenAt ? Date.parse(key.lastSeenAt) : NaN;
        const seenLabel = key.current
          ? t('settings.keyActiveNow')
          : Number.isFinite(seen)
            ? relativeTimeLong(seen, t)
            : t('settings.keyNeverSeen');
        return (
          <div key={key.id} className={styles.row} data-testid="account-device-row" data-current={key.current ? 'true' : 'false'}>
            <div className={styles.rowMain}>
              <span className={styles.rowLabel}>
                <Icon name={key.kind === 'runtime' ? 'terminal' : 'smartphone'} size={14} />
                {deviceLabelFor(key, t)}
              </span>
              <span className={styles.rowEnv}>{key.kind === 'runtime' ? t('settings.keyKindRuntime') : t('settings.keyKindControl')}</span>
              {key.current ? <StatusPill variant="success">{t('settings.keyThisDevice')}</StatusPill> : null}
              <span className={styles.rowWhen}>{seenLabel}</span>
            </div>
            <div className={styles.rowActions}>
              <Button size="sm" variant="secondary" disabled={disabled || pending.has(key.id)} onClick={() => onRevoke(key)} data-testid="account-device-revoke">
                {key.current ? t('entry.accountSignOut') : t('settings.keyRevoke')}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
