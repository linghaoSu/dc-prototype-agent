import { useI18n } from '../../i18n';
import type { Dict } from '../../i18n/types';
import type { CredentialBadge } from '../../runtime/account/credential-badge';
import { StatusPill, type StatusPillVariant } from './StatusPill';
import styles from './CredentialSourceBadge.module.css';

export interface CredentialSourceBadgeProps {
  badge: CredentialBadge;
  /** Jump to Account & keys; `name` pre-fills the Add sheet for `missing`. */
  onOpenAccount: (name?: string | null) => void;
}

const VARIANTS: Record<CredentialBadge['variant'], StatusPillVariant> = {
  hub: 'success',
  'local-fallback': 'warning',
  invalid: 'danger',
  missing: 'danger',
  'process-env': 'neutral',
  routed: 'success',
  'route-blocked': 'danger',
};

const LAYER_KEYS: Record<NonNullable<CredentialBadge['layer']>, keyof Dict> = {
  explicit: 'credentials.layer.explicit',
  project: 'credentials.layer.project',
  workspace: 'credentials.layer.workspace',
  system: 'credentials.layer.system',
};

/**
 * F12b §5.1 · "From hub · CODEX_API_KEY" and friends on the Local CLI card.
 * P1 · `routed` names the bound credential a run uses; `route-blocked` says
 * runs will fail with the route's own hint. Both are statements, not links
 * (the binding lives in the project / workspace / system panels).
 */
export function CredentialSourceBadge({ badge, onOpenAccount }: CredentialSourceBadgeProps) {
  const { t } = useI18n();
  const { variant, name } = badge;
  const label =
    variant === 'hub' ? t('settings.credentialFromHub')
      : variant === 'local-fallback' ? t('settings.credentialLocalFallback')
        : variant === 'invalid' ? t('settings.credentialInvalid')
          : variant === 'missing' ? t('settings.credentialMissing')
            : variant === 'routed' ? t('settings.credentialRouted')
              : variant === 'route-blocked' ? t('settings.credentialRouteBlocked')
                : t('settings.credentialProcessEnv');
  const tip =
    variant === 'hub' ? t('settings.credentialFromHubTip', { name })
      : variant === 'local-fallback' ? t('settings.credentialLocalFallbackHint')
        : variant === 'invalid' ? t('settings.credentialInvalidTip', { name })
          : variant === 'missing' ? t('settings.credentialMissingTip', { name })
            : variant === 'routed' ? t('settings.credentialRoutedTip', { name, layer: t(LAYER_KEYS[badge.layer ?? 'system']) })
              : variant === 'route-blocked' ? t((badge.hintKey ?? 'credentialRoute.hint.unknown') as keyof Dict)
                : t('settings.credentialProcessEnvTip');
  const text = variant === 'process-env' || variant === 'local-fallback' || variant === 'route-blocked' ? label : `${label} · ${name}`;
  if (variant === 'process-env' || variant === 'routed' || variant === 'route-blocked') {
    return (
      <StatusPill variant={VARIANTS[variant]} dot title={tip} className={styles.badge} data-testid="credential-source-badge" data-variant={variant}>
        {text}
      </StatusPill>
    );
  }
  return (
    <StatusPill
      as="button"
      variant={VARIANTS[variant]}
      dot
      title={tip}
      className={styles.badge}
      data-testid="credential-source-badge"
      data-variant={variant}
      onClick={(event) => {
        event.stopPropagation();
        onOpenAccount(variant === 'missing' || variant === 'invalid' ? name : null);
      }}
    >
      {text}
    </StatusPill>
  );
}
