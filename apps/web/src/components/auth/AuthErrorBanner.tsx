import type { ReactNode } from 'react';

import { Icon } from '../Icon';
import styles from './AuthErrorBanner.module.css';

export interface AuthErrorBannerProps {
  variant: 'warning' | 'danger';
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  'data-testid'?: string;
}

/** F12b · `role="alert"` banner; amber for recoverable, red for outage. */
export function AuthErrorBanner({ variant, title, children, actions, ...rest }: AuthErrorBannerProps) {
  return (
    <div role="alert" className={`${styles.banner} ${styles[variant]}`} data-testid={rest['data-testid']}>
      <span className={styles.icon} aria-hidden>
        <Icon name={variant === 'danger' ? 'alert-triangle' : 'info'} size={16} />
      </span>
      <div className={styles.body}>
        <span className={styles.title}>{title}</span>
        {children ? <p className={styles.text}>{children}</p> : null}
      </div>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </div>
  );
}
