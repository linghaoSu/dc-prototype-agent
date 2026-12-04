import type { ReactNode } from 'react';
import { Button } from '@open-design/components';

import { useI18n } from '../../../i18n';
import styles from './AccountSection.module.css';

export interface IdentityCardProps {
  name: string;
  /** Second line: email · GitLab id, or the local body copy. */
  meta?: ReactNode;
  image?: string | null;
  badges?: ReactNode;
  onSignOut?: () => void;
  'data-testid'?: string;
}

/** F12b §4.1 · avatar (40, radius 10) or initial tile + name + meta + pills. */
export function IdentityCard({ name, meta, image, badges, onSignOut, ...rest }: IdentityCardProps) {
  const { t } = useI18n();
  const initial = name.trim().charAt(0).toUpperCase() || '·';
  return (
    <div className={`${styles.card} ${styles.identity}`} data-testid={rest['data-testid'] ?? 'account-identity-card'}>
      {image ? (
        <img className={styles.avatar} src={image} alt="" referrerPolicy="no-referrer" />
      ) : (
        <span className={styles.avatar} aria-hidden>
          {initial}
        </span>
      )}
      <div className={styles.identityMain}>
        <span className={styles.identityName}>
          <span>{name}</span>
          {badges}
        </span>
        {meta ? <span className={styles.identityMeta}>{meta}</span> : null}
      </div>
      {onSignOut ? (
        <Button size="sm" variant="ghost" onClick={onSignOut} data-testid="account-sign-out">
          {t('entry.accountSignOut')}
        </Button>
      ) : (
        <span />
      )}
    </div>
  );
}
