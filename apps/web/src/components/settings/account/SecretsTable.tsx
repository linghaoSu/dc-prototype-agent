import { Button } from '@open-design/components';
import type { HubSecretMeta, HubSettingsCatalog } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { SecretHealth } from '../../../runtime/account/credential-badge';
import { secretDisplayLabel } from '../../../runtime/account/secret-names';
import { relativeTimeLong } from '../../../utils/chatTime';
import { Icon } from '../../Icon';
import styles from './AccountSection.module.css';

export interface SecretsTableProps {
  secrets: HubSecretMeta[];
  /** Names the settings imply but that are absent → amber "Missing" rows. */
  expected: string[];
  catalog: HubSettingsCatalog | null;
  secretHealth: SecretHealth;
  pending: ReadonlySet<string>;
  disabled?: boolean;
  onAdd: (initialName?: string) => void;
  onReplace: (name: string) => void;
  onDelete: (name: string) => void;
}

export function secretTailLabel(tail: string, t: (key: 'settings.secretTailSet') => string): string {
  return tail ? `••••${tail}` : t('settings.secretTailSet');
}

/** F12b §4.1 · configured / missing / invalid rows, plus the empty state. */
export function SecretsTable({ secrets, expected, catalog, secretHealth, pending, disabled, onAdd, onReplace, onDelete }: SecretsTableProps) {
  const { t } = useI18n();
  const stored = new Set(secrets.map((s) => s.name));
  const missing = expected.filter((n) => !stored.has(n));
  const sorted = [...secrets].sort((a, b) => a.name.localeCompare(b.name));

  if (sorted.length === 0 && missing.length === 0) {
    return (
      <div className={styles.card} data-testid="account-secrets-empty">
        <div className={styles.empty}>
          <Icon name="key" size={24} />
          <span className={styles.emptyTitle}>{t('settings.secretsEmptyTitle')}</span>
          <p className={styles.emptyBody}>{t('settings.secretsEmptyBody')}</p>
          <Button variant="primary" size="sm" disabled={disabled} onClick={() => onAdd()} data-testid="account-secrets-add-empty">
            <Icon name="plus" size={13} /> {t('settings.secretAdd')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={`${styles.card}${disabled ? ` ${styles.degraded}` : ''}`} data-testid="account-secrets-table">
      {sorted.map((secret) => {
        const label = secretDisplayLabel(secret.name, t, catalog);
        const invalid = secretHealth[secret.name] === 'invalid';
        const busy = pending.has(secret.name);
        const when = secret.updatedAt ? Date.parse(secret.updatedAt) : NaN;
        return (
          <div
            key={secret.name}
            className={`${styles.row}${invalid ? ` ${styles.rowInvalid}` : ''}`}
            data-testid="account-secret-row"
            data-secret-name={secret.name}
            data-health={invalid ? 'invalid' : 'ok'}
          >
            <div className={styles.rowMain}>
              <span className={styles.rowLabel}>
                {invalid ? <span className={styles.healthDot} data-health="invalid" aria-hidden /> : null}
                {label}
              </span>
              <span className={styles.rowEnv}>{secret.name}</span>
              <span className={styles.rowTail} data-testid="account-secret-tail">
                {secretTailLabel(secret.tail, t)}
              </span>
              {Number.isFinite(when) ? <span className={styles.rowWhen}>{relativeTimeLong(when, t)}</span> : null}
            </div>
            {invalid ? <span className={styles.rowSub}>{t('settings.secretRejectedHint')}</span> : null}
            <div className={styles.rowActions}>
              <Button size="sm" variant={invalid ? 'primary' : 'secondary'} disabled={busy || disabled} onClick={() => onReplace(secret.name)} data-testid="account-secret-replace">
                {t('settings.cliEnvSecretReplace')}
              </Button>
              <Button size="sm" variant="secondary" disabled={busy || disabled} onClick={() => onDelete(secret.name)} data-testid="account-secret-delete">
                {t('settings.secretDelete')}
              </Button>
            </div>
          </div>
        );
      })}
      {missing.map((name) => (
        <div key={name} className={`${styles.row} ${styles.rowMissing}`} data-testid="account-secret-row" data-secret-name={name} data-health="missing">
          <div className={styles.rowMain}>
            <span className={styles.rowLabel}>
              <span className={styles.healthDot} data-health="missing" aria-hidden />
              {secretDisplayLabel(name, t, catalog)}
            </span>
            <span className={styles.rowEnv}>{name}</span>
          </div>
          <span className={styles.rowSub}>{t('settings.secretMissing')}</span>
          <div className={styles.rowActions}>
            <Button size="sm" variant="primary" disabled={disabled} onClick={() => onAdd(name)} data-testid="account-secret-add">
              {t('settings.secretAddShort')}
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
