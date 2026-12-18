import { useState } from 'react';
import { Button } from '@open-design/components';
import { lookupHubCredentialFile, type HubCredentialFileMeta, type UserKeySummary } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { authLogout } from '../../../providers/daemon';
import { loginRedirectUrl } from '../../../runtime/auth/principal-gate';
import { hubHost, invalidateAuthSession, principalUser, useAuthSession } from '../../../runtime/auth/use-auth-session';
import { expectedSecretNames, secretDisplayLabel } from '../../../runtime/account/secret-names';
import { useUserAccount, userAccountActions } from '../../../runtime/account/use-user-account';
import { AccountHeadBadges } from '../../account/AccountHeadBadges';
import { Icon } from '../../Icon';
import { SignOutConfirmDialog } from '../../SignOutConfirmDialog';
import { StatusPill } from '../StatusPill';
import { AccountBanner } from './AccountBanner';
import styles from './AccountSection.module.css';
import { ConfirmDangerDialog } from './ConfirmDangerDialog';
import { DevicesTable, deviceLabelFor } from './DevicesTable';
import { GitLabAccessBlock } from './GitLabAccessBlock';
import { GitLabReadsBlock } from './GitLabReadsBlock';
import { FeishuLinkBlock } from './FeishuLinkBlock';
import { HubConnectCallout } from './HubConnectCallout';
import { IdentityCard } from './IdentityCard';
import { IsolationBlock } from './IsolationBlock';
import { LoginFileSheet } from './LoginFileSheet';
import { loginAgentLabel, LoginsTable } from './LoginsTable';
import { MyCredentialsBlock } from '../credentials/MyCredentialsBlock';
import { announceCredentialsChanged } from '../../../runtime/credentials/credential-view';
import { AgentLoginDialog } from './AgentLoginDialog';
import type { AgentLoginAgent } from '@open-design/contracts';
import { SecretSheet } from './SecretSheet';
import { SecretsTable } from './SecretsTable';

export interface AccountSectionProps {
  /** Deep link from P3/P5: open the Add sheet pre-filled with this name. */
  initialSheetName?: string | null;
  /** Injected for tests. */
  navigate?: (url: string) => void;
  /** "Bind to…" on a migrated credential (opens Runner credentials). */
  onBindCredential?: () => void;
}

type Sheet = { mode: 'add' | 'replace'; name: string | null } | null;
type LoginSheet = { open: true; pair?: { agent: string; fileKey: string } } | null;
type Danger =
  | { kind: 'secret'; name: string }
  | { kind: 'login'; file: HubCredentialFileMeta }
  | { kind: 'key'; key: UserKeySummary }
  | null;

/**
 * F12b §4 · Settings → Account & keys. Owns `useUserAccount(true)`; every hub
 * read/write below goes through the store's actions.
 */
export function AccountSection({ initialSheetName, navigate, onBindCredential }: AccountSectionProps) {
  const { t } = useI18n();
  const session = useAuthSession();
  // Account reads are principal-bound. Wait until `/api/auth/me` establishes
  // that principal so the initial local/Hub request cannot race the authority
  // generation change and run twice under two identities.
  const account = useUserAccount(session.status === 'ready');
  const me = session.me;
  const multiUser = me?.mode === 'multi-user';
  const user = principalUser(me);
  const host = hubHost(me);

  const [sheet, setSheet] = useState<Sheet>(initialSheetName ? { mode: 'add', name: initialSheetName } : null);
  const [loginSheet, setLoginSheet] = useState<LoginSheet>(null);
  const [agentLogin, setAgentLogin] = useState<AgentLoginAgent | null>(null);
  // A deep link into a name that already exists is a Replace, not an Add.
  const resolvedSheet: Sheet =
    sheet && sheet.mode === 'add' && sheet.name && account.data?.secrets.some((s) => s.name === sheet.name)
      ? { mode: 'replace', name: sheet.name }
      : sheet;
  const [danger, setDanger] = useState<Danger>(null);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [dangerBusy, setDangerBusy] = useState(false);
  const go = navigate ?? ((url: string) => window.location.assign(url));

  // A local daemon can use an operator-configured Native Hub key without
  // owning a revocable browser session. Keep that identity explicitly local.
  const localConnected = !multiUser && me?.principal?.kind === 'local-implicit' && account.status !== 'hub_login_required' && account.status !== 'idle' && account.status !== 'loading';

  const data = account.data;
  const configFiles = (data?.credentialFiles ?? []).filter((f) => lookupHubCredentialFile(f.agent, f.fileKey)?.method === 'config');
  const mutationsDisabled =
    account.status === 'hub_unavailable'
    || account.status === 'hub_login_expired'
    || account.status === 'unreachable';

  // ---- header + identity -------------------------------------------------
  const identityTitle = t('settings.accountIdentity');
  let identityHint: string | null = null;
  if (multiUser && host) identityHint = t('settings.accountViaHub', { host });
  else if (localConnected) identityHint = host ? t('settings.accountLocalConnected', { host }) : null;

  // ---- local, not connected (Invariant 1) --------------------------------
  if (!multiUser && (account.status === 'hub_login_required' || (account.status === 'forbidden' && !me?.principal))) {
    return (
      <section className={styles.section} data-testid="account-section" data-state="local">
        <div className={styles.block}>
          <div className={styles.blockHead}>
            <div>
              <h3 className={styles.title}>{identityTitle}</h3>
            </div>
          </div>
          <IdentityCard
            name={t('settings.accountLocalTitle')}
            meta={t('settings.accountLocalBody')}
            badges={<StatusPill data-testid="account-mode-pill">{t('entry.modeLocal')}</StatusPill>}
          />
          <HubConnectCallout />
        </div>
      </section>
    );
  }

  if (account.status === 'unauthorized') return null;

  // Multi-user but the hub answered 404 for the account routes: this hub does
  // not manage personal settings (or the session is gone). Never a skeleton.
  if (account.status === 'forbidden' || (multiUser && account.status === 'hub_login_required')) {
    return (
      <section className={styles.section} data-testid="account-section" data-state={account.status}>
        <p className={styles.note}>{t('settings.accountUnavailable')}</p>
      </section>
    );
  }

  const loading = (account.status === 'idle' || account.status === 'loading') && !data;

  const displayName = multiUser
    ? user?.name ?? user?.email ?? t('settings.accountLocalTitle')
    : t('settings.accountLocalTitle');

  const onSignOut = async () => {
    setConfirmSignOut(false);
    void invalidateAuthSession();
    try {
      await authLogout();
    } catch {
      // The daemon session may already be gone; the redirect still applies.
    }
    go(loginRedirectUrl(window.location));
  };

  const revoke = async (key: UserKeySummary) => {
    setDangerBusy(true);
    try {
      const result = await userAccountActions.revokeKey(key.id);
      setDanger(null);
      if (result.current && multiUser) go(loginRedirectUrl(window.location));
    } catch {
      setDanger(null);
    } finally {
      setDangerBusy(false);
    }
  };

  const deleteSecret = async (name: string) => {
    setDangerBusy(true);
    try {
      await userAccountActions.deleteSecret(name);
    } catch {
      // banner state is written by the store
    } finally {
      setDangerBusy(false);
      setDanger(null);
    }
  };

  const deleteLogin = async (file: HubCredentialFileMeta) => {
    setDangerBusy(true);
    try {
      await userAccountActions.deleteCredentialFile(file.agent, file.fileKey);
      // A removed login file also leaves My credentials (its migration-view row).
      announceCredentialsChanged();
    } catch {
      // banner state is written by the store
    } finally {
      setDangerBusy(false);
      setDanger(null);
    }
  };

  return (
    <section className={styles.section} data-testid="account-section" data-state={account.status}>
      {account.conflict ? (
        <AccountBanner
          variant="warning"
          title={t('settings.accountConflict')}
          actionLabel={t('settings.accountReload')}
          onAction={() => void userAccountActions.refresh()}
          data-testid="account-banner-conflict"
        />
      ) : null}
      {account.status === 'hub_unavailable' || account.status === 'unreachable' ? (
        <AccountBanner
          variant="danger"
          title={account.status === 'unreachable' ? t('loginGate.daemonUnavailable') : t('settings.accountHubUnavailable', { host: host ?? 'hub' })}
          actionLabel={t('settings.accountRetry')}
          onAction={() => void userAccountActions.refresh()}
          data-testid="account-banner-hub"
        />
      ) : null}
      {account.status === 'hub_login_expired' ? (
        <AccountBanner
          variant="warning"
          title={t('settings.accountLoginExpired')}
          actionLabel={multiUser ? t('settings.accountSignInAgain') : t('settings.accountRetry')}
          onAction={() => {
            if (multiUser) {
              void invalidateAuthSession();
              go(loginRedirectUrl(window.location));
            } else {
              void userAccountActions.refresh();
            }
          }}
          data-testid="account-banner-expired"
        />
      ) : null}

      <div className={styles.block}>
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{identityTitle}</h3>
            {identityHint ? <p className={styles.hint}>{identityHint}</p> : null}
          </div>
        </div>
        <IdentityCard
          name={displayName}
          image={multiUser ? user?.image : null}
          meta={
            multiUser && user
              ? [user.email, t('settings.accountGitlabId', { id: user.hubUserId })].filter(Boolean).join(' · ')
              : null
          }
          badges={multiUser && me ? <AccountHeadBadges mode={me.mode} isolation={me.isolation} /> : <StatusPill data-testid="account-mode-pill">{t('entry.modeLocal')}</StatusPill>}
          onSignOut={multiUser ? () => setConfirmSignOut(true) : undefined}
        />
      </div>

      {/* F14a §5 · GitLab access (multi-user only; renders nothing otherwise). */}
      {multiUser ? <GitLabAccessBlock /> : null}
      {/* #27 G3 · what agents read with this GitLab account (multi-user only). */}
      {multiUser ? <GitLabReadsBlock /> : null}

      <FeishuLinkBlock {...(navigate ? { navigate } : {})} />

      <div className={styles.rule} />

      <div className={styles.block}>
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{t('settings.secrets')}</h3>
            <p className={styles.hint}>{t('settings.secretsHint')}</p>
          </div>
          <Button size="sm" variant="secondary" disabled={!data || mutationsDisabled} onClick={() => setSheet({ mode: 'add', name: null })} data-testid="account-secrets-add">
            <Icon name="plus" size={13} /> {t('settings.secretAdd')}
          </Button>
        </div>
        {!data ? (
          // Only a genuine first load shows the skeleton; a failed first read
          // already has its banner above (with Retry) and never a fake table.
          loading ? (
            <div className={styles.card} aria-hidden data-testid="account-loading">
              <div className={styles.skeleton}>
                <span className={styles.skeletonRow} />
                <span className={styles.skeletonRow} />
                <span className={styles.skeletonRow} />
              </div>
            </div>
          ) : null
        ) : (
          <SecretsTable
            secrets={data.secrets}
            expected={expectedSecretNames(data.settings)}
            catalog={data.catalog}
            secretHealth={account.secretHealth}
            pending={account.pending}
            disabled={mutationsDisabled}
            onAdd={(name) => setSheet({ mode: 'add', name: name ?? null })}
            onReplace={(name) => setSheet({ mode: 'replace', name })}
            onDelete={(name) => setDanger({ kind: 'secret', name })}
          />
        )}
      </div>

      {/* P3 · My credentials (multi-user only). Absorbs the F15 Logins block:
          migrated login files and secrets appear as read-only rows; the F15
          sign-in shortcuts stay next to "New credential"; agent config files
          (not credentials) stay listed underneath. */}
      {multiUser && data ? (
        <>
          <div className={styles.rule} />
          <MyCredentialsBlock
            disabled={mutationsDisabled}
            {...(onBindCredential ? { onBindCredential: () => onBindCredential() } : {})}
            extraActions={(
              <>
                <Button size="sm" variant="secondary" disabled={mutationsDisabled} onClick={() => setAgentLogin('codex')} data-testid="account-logins-signin-codex">
                  {t('settings.agentLoginSignIn', { agent: 'Codex' })}
                </Button>
                <Button size="sm" variant="secondary" disabled={mutationsDisabled} onClick={() => setAgentLogin('claude')} data-testid="account-logins-signin-claude">
                  {t('settings.agentLoginSignIn', { agent: 'Claude' })}
                </Button>
                <Button size="sm" variant="secondary" disabled={mutationsDisabled} onClick={() => setAgentLogin('cursor-agent')} data-testid="account-logins-signin-cursor-agent">
                  {t('settings.agentLoginSignIn', { agent: 'Cursor' })}
                </Button>
                <Button size="sm" variant="secondary" disabled={mutationsDisabled} onClick={() => setAgentLogin('antigravity')} data-testid="account-logins-signin-antigravity">
                  {t('settings.agentLoginSignIn', { agent: 'Antigravity' })}
                </Button>
                {/* F15 personal login file: what a run falls back to when nothing is bound (`prefer`). */}
                <Button size="sm" variant="secondary" disabled={mutationsDisabled} onClick={() => setLoginSheet({ open: true })} data-testid="account-logins-add">
                  <Icon name="upload" size={13} /> {t('settings.loginAddTitle')}
                </Button>
              </>
            )}
            legacyLoginHealth={account.loginHealth}
            onRemoveLegacyLogin={(agent) => {
              const file = data.credentialFiles.find((f) => f.agent === agent && lookupHubCredentialFile(f.agent, f.fileKey)?.method === 'oauth_file');
              if (file) setDanger({ kind: 'login', file });
            }}
            footer={configFiles.length > 0 ? (
              <div data-testid="account-logins-block">
                <p className={styles.hint}>{t('credentials.configFiles')}</p>
                <LoginsTable
                  files={configFiles}
                  loginHealth={account.loginHealth}
                  pending={account.pending}
                  disabled={mutationsDisabled}
                  onRecheck={() => void userAccountActions.refresh()}
                  onRemove={(file) => setDanger({ kind: 'login', file })}
                />
              </div>
            ) : null}
          />
        </>
      ) : null}

      <div className={styles.rule} />

      <div className={styles.block}>
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{t('settings.devices')}</h3>
            <p className={styles.hint}>{t('settings.devicesHint')}</p>
          </div>
        </div>
        {data ? (
          <DevicesTable keys={data.keys} pending={account.pending} disabled={mutationsDisabled} onRevoke={(key) => setDanger({ kind: 'key', key })} />
        ) : null}
      </div>

      {/* F13c §6 · execution isolation (multi-user only; renders nothing otherwise). */}
      {multiUser ? <IsolationBlock /> : null}

      {resolvedSheet && data ? (
        <SecretSheet
          mode={resolvedSheet.mode}
          initialName={resolvedSheet.name}
          host={host}
          catalog={data.catalog}
          secrets={data.secrets}
          settings={data.settings}
          onSave={(name, value) => userAccountActions.putSecret(name, value)}
          onClose={() => setSheet(null)}
        />
      ) : null}
      {agentLogin ? <AgentLoginDialog agent={agentLogin} onClose={() => setAgentLogin(null)} /> : null}
      {loginSheet && data ? (
        <LoginFileSheet
          files={data.credentialFiles}
          {...(loginSheet.pair ? { initialPair: loginSheet.pair } : {})}
          host={host}
          onSave={async (agent, fileKey, value) => {
            const saved = await userAccountActions.putCredentialFile(agent, fileKey, value);
            announceCredentialsChanged();
            return saved;
          }}
          onClose={() => setLoginSheet(null)}
        />
      ) : null}

      {danger?.kind === 'secret' && data ? (
        <ConfirmDangerDialog
          title={t('settings.secretDeleteConfirm', { label: secretDisplayLabel(danger.name, t, data.catalog) })}
          confirmLabel={t('settings.secretDelete')}
          busy={dangerBusy}
          onCancel={() => setDanger(null)}
          onConfirm={() => void deleteSecret(danger.name)}
          data-testid="secret-delete-confirm"
        />
      ) : null}
      {danger?.kind === 'login' ? (
        <ConfirmDangerDialog
          title={t('settings.loginRemoveConfirm', { agent: loginAgentLabel(danger.file.agent), fileKey: danger.file.fileKey })}
          confirmLabel={t('settings.loginRemove')}
          busy={dangerBusy}
          onCancel={() => setDanger(null)}
          onConfirm={() => void deleteLogin(danger.file)}
          data-testid="login-remove-confirm"
        />
      ) : null}
      {danger?.kind === 'key' ? (
        <ConfirmDangerDialog
          title={danger.key.current ? t('settings.keyRevokeSelfConfirm') : t('settings.keyRevokeConfirm', { label: deviceLabelFor(danger.key, t) })}
          confirmLabel={danger.key.current ? t('entry.accountSignOut') : t('settings.keyRevoke')}
          busy={dangerBusy}
          onCancel={() => setDanger(null)}
          onConfirm={() => void revoke(danger.key)}
          data-testid="key-revoke-confirm"
        />
      ) : null}
      {confirmSignOut ? <SignOutConfirmDialog onCancel={() => setConfirmSignOut(false)} onConfirm={() => void onSignOut()} /> : null}
    </section>
  );
}
