import { useState, type ReactNode } from 'react';
import { Button } from '@open-design/components';
import type { CredentialSummary } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { Dict } from '../../../i18n/types';
import { deleteCredential, updateCredential, verifyCredential } from '../../../providers/credentials';
import {
  announceCredentialsChanged,
  credentialRunners,
  isProviderKind,
  runnerLabel,
  verificationState,
} from '../../../runtime/credentials/credential-view';
import { useMyCredentials } from '../../../runtime/credentials/use-credentials';
import { relativeTimeLong } from '../../../utils/chatTime';
import { Icon } from '../../Icon';
import { StatusPill } from '../StatusPill';
import shared from '../account/AccountSection.module.css';
import { ConfirmDangerDialog } from '../account/ConfirmDangerDialog';
import { CredentialAuditDrawer } from './CredentialAuditDrawer';
import styles from './Credentials.module.css';
import { NewCredentialDialog } from './NewCredentialDialog';

export const CREDENTIAL_KIND_KEYS: Record<CredentialSummary['kind'], keyof Dict> = {
  'native-api-key': 'credentials.kind.apiKey',
  'native-login-json': 'credentials.kind.loginJson',
  copilot: 'credentials.kind.copilot',
  'custom-provider': 'credentials.kind.custom',
};

/**
 * A credential the hub copied out of an API provider (BYOK) profile: `unbound`
 * until its first binding retires that profile (hub `byok-migration.ts`).
 */
export function byokMigration(c: Pick<CredentialSummary, 'settings'>): 'unbound' | 'bound' | null {
  const from = c.settings?.migratedFrom;
  if (typeof from !== 'string' || !from.startsWith('byok:')) return null;
  return typeof c.settings.byokRetiredAt === 'string' ? 'bound' : 'unbound';
}

export interface MyCredentialsBlockProps {
  /** Account mutations are paused (hub down, login expired). */
  disabled?: boolean;
  /** F15 sign-in shortcuts kept next to "New credential" (interactive agent logins, OpenCode config). */
  extraActions?: ReactNode;
  /** Rendered under the list (e.g. agent config files that are not credentials). */
  footer?: ReactNode;
  /** Migration-view login rows are removed through the F15 route they came from. */
  onRemoveLegacyLogin?: (agent: string) => void;
  /** F15 login health per agent (a LOGIN_* run failure marks it); shown on migrated login rows. */
  legacyLoginHealth?: Readonly<Record<string, string>>;
  /** "Bind to…" on a credential migrated from API provider settings: opens Runner credentials. */
  onBindCredential?: (credential: CredentialSummary) => void;
}

/**
 * P3 · Settings → Account & keys → My credentials. Lists the caller's P1
 * credentials, including the read-only migration view of F11 secrets and F15
 * login files, with verify / enable-disable / delete / audit per row. Metadata
 * only: the DOM never holds a secret value.
 */
export function MyCredentialsBlock({ disabled = false, extraActions, footer, onRemoveLegacyLogin, legacyLoginHealth, onBindCredential }: MyCredentialsBlockProps) {
  const { t } = useI18n();
  const list = useMyCredentials(true);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [confirmDelete, setConfirmDelete] = useState<CredentialSummary | null>(null);
  const [audit, setAudit] = useState<CredentialSummary | null>(null);

  const withBusy = async (id: string, fn: () => Promise<void>) => {
    setBusy((prev) => new Set(prev).add(id));
    setRowError((prev) => ({ ...prev, [id]: '' }));
    try {
      await fn();
    } catch (error) {
      setRowError((prev) => ({ ...prev, [id]: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const verify = (c: CredentialSummary) => withBusy(c.id, async () => {
    await verifyCredential(c.id, c.agents[0]);
    announceCredentialsChanged();
  });
  const toggle = (c: CredentialSummary) => withBusy(c.id, async () => {
    await updateCredential(c.id, { status: c.status === 'active' ? 'disabled' : 'active' });
    announceCredentialsChanged();
  });
  const remove = async (c: CredentialSummary) => {
    await withBusy(c.id, async () => {
      await deleteCredential(c.id);
      announceCredentialsChanged();
    });
    setConfirmDelete(null);
  };

  const credentials = list.data ?? [];
  const unsupported = list.status === 'error' && (list.error.status === 404 || list.error.code === 'NOT_AVAILABLE_IN_LOCAL_MODE');

  return (
    <div className={shared.block} data-testid="my-credentials-block">
      <div className={shared.blockHead}>
        <div>
          <h3 className={shared.title}>{t('credentials.mine.title')}</h3>
          <p className={shared.hint}>{t('credentials.mine.hint')}</p>
        </div>
        <span className={shared.blockActions}>
          <Button size="sm" variant="primary" disabled={disabled || unsupported} onClick={() => setCreating(true)} data-testid="my-credentials-new">
            <Icon name="plus" size={13} /> {t('credentials.new')}
          </Button>
        </span>
      </div>
      {extraActions ? (
        <div className={styles.personal} data-testid="my-credentials-personal">
          <span className={styles.personalLabel}>{t('credentials.personalLogins')}</span>
          {extraActions}
        </div>
      ) : null}

      {list.status === 'error' && !list.data ? (
        <p className={shared.note} role="alert" data-testid="my-credentials-error">
          {unsupported ? t('credentials.unsupported') : t('credentials.loadFailed')}{' '}
          {!unsupported ? <Button size="sm" variant="ghost" onClick={list.reload}>{t('settings.accountRetry')}</Button> : null}
        </p>
      ) : list.data === null ? (
        <div className={shared.card} aria-hidden data-testid="my-credentials-loading">
          <div className={shared.skeleton}>
            <span className={shared.skeletonRow} />
            <span className={shared.skeletonRow} />
          </div>
        </div>
      ) : credentials.length === 0 ? (
        <div className={shared.card} data-testid="my-credentials-empty">
          <div className={shared.empty}>
            <Icon name="key" size={24} />
            <span className={shared.emptyTitle}>{t('credentials.emptyTitle')}</span>
            <p className={shared.emptyBody}>{t('credentials.emptyBody')}</p>
          </div>
        </div>
      ) : (
        <div className={`${shared.card}${disabled ? ` ${shared.degraded}` : ''}`} data-testid="my-credentials-table">
          {credentials.map((c) => {
            const state = verificationState(c);
            const rowBusy = busy.has(c.id);
            const when = c.verification.lastVerifiedAt ? Date.parse(c.verification.lastVerifiedAt) : NaN;
            const runners = credentialRunners(c);
            const legacyAgent = c.origin === 'legacy-login-file' ? c.agents[0] ?? null : null;
            return (
              <div key={c.id} className={shared.row} data-testid="my-credential-row" data-credential-id={c.id} data-origin={c.origin}>
                <div className={shared.rowMain}>
                  {legacyAgent && legacyLoginHealth?.[legacyAgent] ? (
                    <span className={shared.healthDot} data-health={legacyLoginHealth[legacyAgent] === 'missing' ? 'missing' : 'invalid'} aria-hidden data-testid="my-credential-health" />
                  ) : null}
                  <span className={shared.rowLabel}>{c.name}</span>
                  <span className={styles.kind}>{t(CREDENTIAL_KIND_KEYS[c.kind])}</span>
                  {c.tail ? <span className={shared.rowTail}>••••{c.tail}</span> : null}
                  {c.envName ? <span className={shared.rowEnv}>{c.envName}</span> : null}
                  <StatusPill variant={c.status === 'active' ? 'success' : 'warning'} data-testid="my-credential-status">
                    {c.status === 'active' ? t('credentials.status.active') : t('credentials.status.disabled')}
                  </StatusPill>
                </div>
                <span className={styles.meta}>
                  <span>{t('credentials.runners')}: {runners.length > 0 ? runners.map(runnerLabel).join(' · ') : '—'}</span>
                  <span aria-hidden>·</span>
                  <span
                    className={state === 'ok' ? styles.verifyOk : state === 'failed' ? styles.verifyFailed : undefined}
                    title={c.verification.error ?? undefined}
                    data-testid="my-credential-verification"
                    data-state={state}
                  >
                    {state === 'ok' ? t('credentials.verify.ok') : state === 'failed' ? t('credentials.verify.failed') : t('credentials.verify.never')}
                    {Number.isFinite(when) ? ` · ${relativeTimeLong(when, t)}` : ''}
                  </span>
                  {isProviderKind(c.kind) ? (
                    <>
                      <span aria-hidden>·</span>
                      <span data-testid="my-credential-needs-mapping">{t('credentials.needsMapping')}</span>
                    </>
                  ) : null}
                </span>
                {c.readOnly ? (
                  <span className={styles.legacy} data-testid="my-credential-legacy">
                    {c.origin === 'legacy-secret' ? t('credentials.legacy.secret') : t('credentials.legacy.login')}
                  </span>
                ) : null}
                {byokMigration(c) ? (
                  <span className={styles.legacy} data-testid="my-credential-byok-migrated">{t('credentials.migrated.label')}</span>
                ) : null}
                {byokMigration(c) === 'unbound' ? (
                  <div className={styles.migratedBanner} role="note" data-testid="my-credential-byok-banner">
                    <span>
                      {t('credentials.migrated.banner')}
                      {c.settings.method === 'openai-chat' ? ` ${t('credentials.migrated.chatNote')}` : ''}
                    </span>
                    {onBindCredential && c.settings.method !== 'openai-chat' ? (
                      <Button size="sm" variant="secondary" disabled={disabled} onClick={() => onBindCredential(c)} data-testid="my-credential-byok-bind">
                        {t('credentials.migrated.bind')}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {c.status === 'disabled' && c.disabledReason && c.disabledReason !== 'owner' ? (
                  <span className={styles.legacy}>{t('credentials.disabledByHub', { reason: c.disabledReason })}</span>
                ) : null}
                {rowError[c.id] ? <span className={`${styles.legacy} ${styles.verifyFailed}`} role="alert">{rowError[c.id]}</span> : null}
                <div className={styles.actions}>
                  <Button size="sm" variant="secondary" disabled={disabled || rowBusy} onClick={() => void verify(c)} data-testid="my-credential-verify">
                    {rowBusy ? <Icon name="spinner" size={12} /> : null} {t('credentials.verify.action')}
                  </Button>
                  {!c.readOnly ? (
                    <Button size="sm" variant="secondary" disabled={disabled || rowBusy} onClick={() => void toggle(c)} data-testid="my-credential-toggle">
                      {c.status === 'active' ? t('credentials.disable') : t('credentials.enable')}
                    </Button>
                  ) : null}
                  <Button size="sm" variant="secondary" disabled={rowBusy} onClick={() => setAudit(c)} data-testid="my-credential-audit">
                    {t('credentials.audit.action')}
                  </Button>
                  {!c.readOnly ? (
                    <Button size="sm" variant="secondary" disabled={disabled || rowBusy} onClick={() => setConfirmDelete(c)} data-testid="my-credential-delete">
                      {t('credentials.delete')}
                    </Button>
                  ) : legacyAgent && onRemoveLegacyLogin ? (
                    <Button size="sm" variant="secondary" disabled={disabled || rowBusy} onClick={() => onRemoveLegacyLogin(legacyAgent)} data-testid="my-credential-legacy-remove">
                      {t('settings.loginRemove')}
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {footer}

      {creating ? <NewCredentialDialog onClose={() => setCreating(false)} /> : null}
      {audit ? <CredentialAuditDrawer credential={audit} onClose={() => setAudit(null)} /> : null}
      {confirmDelete ? (
        <ConfirmDangerDialog
          title={t('credentials.deleteConfirm', { name: confirmDelete.name })}
          body={t('credentials.deleteConfirmBody')}
          confirmLabel={t('credentials.delete')}
          busy={busy.has(confirmDelete.id)}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => void remove(confirmDelete)}
          data-testid="my-credential-delete-confirm"
        />
      ) : null}
    </div>
  );
}
