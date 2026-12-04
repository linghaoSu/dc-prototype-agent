import type { ReactNode } from 'react';
import { Button } from '@open-design/components';

import { AuthErrorBanner } from '../../auth/AuthErrorBanner';

export interface AccountBannerProps {
  variant: 'warning' | 'danger';
  title: ReactNode;
  actionLabel?: string;
  onAction?: () => void;
  'data-testid'?: string;
}

/** F12b · conflict / hub-down / login-expired banners for Account & keys. */
export function AccountBanner({ variant, title, actionLabel, onAction, ...rest }: AccountBannerProps) {
  return (
    <AuthErrorBanner
      variant={variant}
      title={title}
      data-testid={rest['data-testid']}
      actions={
        actionLabel && onAction ? (
          <Button size="sm" variant="secondary" onClick={onAction}>
            {actionLabel}
          </Button>
        ) : undefined
      }
    />
  );
}
