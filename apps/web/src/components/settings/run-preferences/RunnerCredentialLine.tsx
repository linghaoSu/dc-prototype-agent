import { Button } from '@open-design/components';
import { isCredentialRunner } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { Dict } from '../../../i18n/types';
import type { CredentialBadge } from '../../../runtime/account/credential-badge';
import { useCredentialRoute } from '../../../runtime/credentials/use-credentials';
import { runnerCredentialLine, type CredentialManageTarget } from '../../../runtime/run-preferences/view';
import { ROUTE_LAYER_KEYS } from '../credentials/RunnerCredentialsPanel';
import styles from './RunPreferences.module.css';

export interface RunnerCredentialLineProps {
  agent: string;
  projectId?: string | null;
  workspaceId?: string | null;
  /** False on a daemon without credential routing (single-user): renders nothing. */
  enabled: boolean;
  onManage: (target: CredentialManageTarget) => void;
  /** A route the parent already loads for the same (agent, project, workspace); skips a second request. */
  route?: ReturnType<typeof useCredentialRoute>;
  /** `card`: indented under a runner card's name. */
  variant?: 'card' | 'row';
  /**
   * Nothing bound and the mode falls back to personal credentials: what the
   * caller actually has for this runner (hub key, login file, rejected, none).
   */
  personalSource?: Pick<CredentialBadge, 'variant' | 'name'> | null;
}

/**
 * "Credential in effect here: <name> · from <layer> · Manage", or "Not bound ·
 * runs use your personal keys / runs will fail". Data: `GET /api/credential-route`.
 * Rendered as a sibling of the runner card's select button, never inside it.
 */
export function RunnerCredentialLine({ agent, projectId, workspaceId, enabled, onManage, route: given, variant = 'row', personalSource = null }: RunnerCredentialLineProps) {
  const { t } = useI18n();
  const own = useCredentialRoute(enabled && !given && isCredentialRunner(agent) ? { agent, projectId: projectId ?? null, workspaceId: workspaceId ?? null } : null);
  const route = given ?? own;
  const view = runnerCredentialLine(agent, route, { projectId, workspaceId });
  if (view.kind === 'hidden') return null;
  const manage = (target: CredentialManageTarget) => (
    <Button type="button" variant="ghost" size="sm" className={styles.manage} onClick={() => onManage(target)} data-testid={`runner-credential-manage-${agent}`}>
      {t('runPrefs.cred.manage')}
    </Button>
  );
  return (
    <div className={variant === 'card' ? `${styles.credentialLine} ${styles.cardLine}` : styles.credentialLine} data-testid={`runner-credential-line-${agent}`} data-state={view.kind}>
      {view.kind === 'loading' ? <span className={styles.muted}>{t('runPrefs.cred.loading')}</span> : null}
      {view.kind === 'unknown' ? (
        <>
          <span className={styles.warn}>{t('runPrefs.cred.unknown')}</span>
          <Button type="button" variant="ghost" size="sm" className={styles.manage} onClick={route.reload}>{t('runPrefs.retry')}</Button>
        </>
      ) : null}
      {view.kind === 'routed' ? (
        <>
          <span>{t('runPrefs.cred.effective', { name: view.credentialName, layer: t(ROUTE_LAYER_KEYS[view.layer]) })}</span>
          {manage(view.manage)}
        </>
      ) : null}
      {view.kind === 'personal' ? (
        <>
          {personalSource?.variant === 'missing' ? (
            <span className={styles.danger} data-testid={`runner-credential-personal-${agent}`} data-source="missing">{t('runPrefs.cred.personalMissing')}</span>
          ) : personalSource?.variant === 'invalid' ? (
            <span className={styles.danger} data-testid={`runner-credential-personal-${agent}`} data-source="invalid">{t('runPrefs.cred.personalInvalid', { name: personalSource.name })}</span>
          ) : personalSource?.variant === 'hub' && personalSource.name ? (
            <span className={styles.muted} data-testid={`runner-credential-personal-${agent}`} data-source={personalSource.variant}>{t('runPrefs.cred.personalFrom', { name: personalSource.name })}</span>
          ) : (
            <span className={styles.muted}>{t('runPrefs.cred.personal')}</span>
          )}
          {manage(view.manage)}
        </>
      ) : null}
      {view.kind === 'blocked' ? (
        <>
          <span className={styles.danger} title={t(view.hintKey as keyof Dict)}>{t('runPrefs.cred.blocked')}</span>
          {manage(view.manage)}
        </>
      ) : null}
    </div>
  );
}
