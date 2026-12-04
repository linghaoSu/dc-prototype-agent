import { Button } from '@open-design/components';

import { useI18n } from '../../../i18n';
import { startGitLabReconsent, useGitLabAccess } from '../../../runtime/account/use-gitlab-access';
import { useAuthSession } from '../../../runtime/auth/use-auth-session';
import { StatusPill } from '../StatusPill';
import { AccountBanner } from './AccountBanner';
import styles from './AccountSection.module.css';
import gl from './GitLabAccessBlock.module.css';

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * F14a §5 · Settings → Account & keys → "GitLab access". Shows what the hub's
 * OAuth grant lets Design Loom do and, when the grant predates the F14 scope,
 * the consent banner (F14 §9.1 copy). Consent is never silent: the only way
 * to widen the grant is the user clicking Continue; "Not now" is simply not
 * clicking. Multi-user only; renders nothing on a single-user daemon or a hub
 * without GitLab. Same routes as `od auth gitlab status|reconsent`.
 */
export function GitLabAccessBlock() {
  const { t } = useI18n();
  const session = useAuthSession();
  const multiUser = session.me?.mode === 'multi-user';
  const snap = useGitLabAccess(multiUser);

  if (!multiUser || snap.status !== 'ready' || !snap.data) return null;
  const data = snap.data;
  const host = hostOf(data.url);

  return (
    <>
      <div className={styles.rule} />
      <div className={styles.block} data-testid="gitlab-access-block" data-sufficient={data.scopeSufficient ? 'true' : 'false'}>
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{t('settings.gitlabAccessTitle')}</h3>
            <p className={styles.hint}>{t('settings.gitlabAccessHint', { host })}</p>
          </div>
          {data.scopeSufficient ? (
            <StatusPill variant="success" data-testid="gitlab-access-pill">{t('settings.gitlabAccessGranted')}</StatusPill>
          ) : null}
        </div>

        {!data.scopeSufficient ? (
          <AccountBanner
            variant="warning"
            title={t('settings.gitlabAccessNeeded', { host })}
            actionLabel={t('settings.gitlabAccessContinue')}
            onAction={() => void startGitLabReconsent()}
            data-testid="gitlab-access-banner"
          />
        ) : null}

        <div className={`${styles.card} ${gl.card}`}>
          <div className={gl.main}>
            <div className={gl.head}>
              {data.username ? <span className={gl.meta}>{t('settings.gitlabAccessAccount', { username: data.username })}</span> : null}
            </div>
            {!data.scopeSufficient ? <p className={gl.body}>{t('settings.gitlabAccessNeededBody', { host })}</p> : null}
            {data.scope.length > 0 ? (
              <ul className={gl.scopes} data-testid="gitlab-access-scopes">
                {data.scope.map((s) => (
                  <li key={s} className={gl.scope}>{s}</li>
                ))}
              </ul>
            ) : null}
            {snap.consentPending ? <p className={gl.notice} data-testid="gitlab-access-opened">{t('settings.gitlabAccessOpened')}</p> : null}
            {snap.lastError ? <p className={gl.notice} role="alert" data-testid="gitlab-access-error">{t('settings.gitlabAccessFailed')}</p> : null}
          </div>
          {data.scopeSufficient ? (
            <Button size="sm" variant="secondary" disabled={snap.starting} onClick={() => void startGitLabReconsent()} data-testid="gitlab-access-reconnect">
              {t('settings.gitlabAccessReconnect')}
            </Button>
          ) : null}
        </div>
      </div>
    </>
  );
}
