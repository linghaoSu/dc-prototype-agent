import { useEffect, useState } from 'react';
import { Button } from '@open-design/components';
import type { HubByokProfile } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { UserAccountError } from '../../../providers/user-account';
import { authSessionAuthorityGeneration, hubHost, useAuthSession } from '../../../runtime/auth/use-auth-session';
import { byokSecretName } from '../../../runtime/account/secret-names';
import { userAccountActions, type UserAccountSnapshot } from '../../../runtime/account/use-user-account';
import { Icon } from '../../Icon';
import { Toast } from '../../Toast';
import { AccountBanner } from '../account/AccountBanner';
import { StatusPill } from '../StatusPill';
import styles from './HubByokProfiles.module.css';
import { HubByokProfileSheet } from './HubByokProfileSheet';

export interface HubByokProfilesProps {
  account: UserAccountSnapshot;
  /** Protocol currently picked in the local form; pre-fills a new profile. */
  presetProtocol?: string;
  /** Open Account & keys (optionally straight into the Add sheet for `name`). */
  onOpenAccount: (name?: string | null) => void;
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url;
  }
}

/** F12b §5.3 · "Your provider profiles" card above the local BYOK form. */
export function HubByokProfiles({ account, presetProtocol, onOpenAccount }: HubByokProfilesProps) {
  const { t } = useI18n();
  const session = useAuthSession();
  const [sheet, setSheet] = useState<{ profile: HubByokProfile | null } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const authority = authSessionAuthorityGeneration();
  useEffect(() => { setSheet(null); setToast(null); }, [authority]);
  const data = account.data;
  if (account.status !== 'ready' || !data) return null;

  const profiles = data.settings.byokProfiles;
  const defaultId = data.settings.defaultByokProfileId;
  const tails = new Map(data.secrets.map((s) => [s.name, s.tail]));
  const busy = account.pending.has('settings');
  const host = hubHost(session.me);

  /**
   * §2.3 · a `409` is already the store's conflict banner (rendered below, on
   * THIS tab); a `400 VALIDATION_FAILED` toasts with the offending path; anything
   * else toasts the hub-unavailable copy. Never an unhandled rejection from a
   * form submit.
   */
  const surface = (error: unknown): void => {
    if (error instanceof UserAccountError && error.status === 400) {
      const path = typeof error.details.path === 'string' ? error.details.path : '';
      setToast(t('settings.byokProfileRejected', { path: path ? ` (${path})` : '' }));
      return;
    }
    if (error instanceof UserAccountError && error.status === 0) {
      setToast(t('loginGate.daemonUnavailable'));
      return;
    }
    setToast(t('settings.accountHubUnavailable', { host: host ?? 'hub' }));
  };

  const putSettings = async (mutator: Parameters<typeof userAccountActions.putSettings>[0]): Promise<boolean> => {
    try {
      return await userAccountActions.putSettings(mutator, authority);
    } catch (error) {
      if (authority === authSessionAuthorityGeneration()) surface(error);
      return false;
    }
  };

  const save = (next: HubByokProfile) =>
    putSettings((s) => {
      const others = s.byokProfiles.filter((p) => p.id !== next.id);
      return { ...s, byokProfiles: [...others, next] };
    });

  const remove = async (profile: HubByokProfile): Promise<boolean> => {
    // Profile first so a mid-flight run fails cleanly with BYOK_PROFILE_UNKNOWN.
    const ok = await putSettings((s) => ({
      ...s,
      byokProfiles: s.byokProfiles.filter((p) => p.id !== profile.id),
      ...(s.defaultByokProfileId === profile.id ? { defaultByokProfileId: undefined } : {}),
    }));
    if (ok && authority === authSessionAuthorityGeneration() && tails.has(byokSecretName(profile.id))) {
      try {
        await userAccountActions.deleteSecret(byokSecretName(profile.id));
      } catch (error) {
        surface(error);
      }
    }
    return ok;
  };

  return (
    <div className={styles.wrap} data-testid="hub-byok-profiles">
      {account.conflict ? (
        <AccountBanner
          variant="warning"
          title={t('settings.accountConflict')}
          actionLabel={t('settings.accountReload')}
          onAction={() => void userAccountActions.refresh()}
          data-testid="hub-byok-conflict"
        />
      ) : null}
      {toast ? (
        <div data-testid="hub-byok-toast">
          <Toast message={toast} role="alert" tone="error" onDismiss={() => setToast(null)} />
        </div>
      ) : null}
      <div className={styles.head}>
        <div>
          <h4 className={styles.title}>{t('settings.byokProfilesTitle')}</h4>
          <p className={styles.hint}>{t('settings.byokProfilesBody')}</p>
        </div>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setSheet({ profile: null })} data-testid="hub-byok-new">
          <Icon name="plus" size={13} /> {t('settings.byokProfilesNew')}
        </Button>
      </div>
      {profiles.length === 0 ? (
        <div className={styles.empty} data-testid="hub-byok-empty">
          <span>{t('settings.byokProfilesEmpty')}</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setSheet({ profile: null })}>
            {t('settings.byokProfilesNew')}
          </Button>
        </div>
      ) : (
        <div className={styles.card}>
          {profiles.map((profile) => {
            const isDefault = profile.id === defaultId;
            const secretName = byokSecretName(profile.id);
            const tail = tails.get(secretName);
            const keyMissing = profile.requiresApiKey && tail === undefined;
            return (
              <div key={profile.id} className={styles.row} data-testid="hub-byok-profile-row" data-profile-id={profile.id} data-default={isDefault ? 'true' : 'false'}>
                <div className={styles.main}>
                  <span className={`${styles.mark}${isDefault ? ` ${styles.markDefault}` : ''}`} aria-hidden />
                  <span className={styles.label}>{profile.label}</span>
                  <span className={styles.meta}>{profile.protocol}</span>
                  <span className={styles.meta}>{hostOf(profile.baseUrl)}</span>
                  <span className={styles.meta}>{profile.model}</span>
                </div>
                <span className={`${styles.sub}${keyMissing ? ` ${styles.subMissing}` : ''}`}>
                  {!profile.requiresApiKey
                    ? null
                    : keyMissing
                      ? `${t('settings.byokProfilesKeyMissing')} ⚠`
                      : t('settings.byokProfilesKeyTail', { tail: tail || '' })}
                </span>
                <div className={styles.actions}>
                  {isDefault ? (
                    <StatusPill variant="success" dot>{t('settings.byokProfilesDefault')}</StatusPill>
                  ) : (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => void putSettings((s) => ({ ...s, defaultByokProfileId: profile.id }))} data-testid="hub-byok-set-default">
                      {t('settings.byokProfilesSetDefault')}
                    </Button>
                  )}
                  {keyMissing ? (
                    <Button size="sm" variant="primary" onClick={() => onOpenAccount(secretName)} data-testid="hub-byok-add-key">
                      {t('settings.byokProfilesAddKey')}
                    </Button>
                  ) : null}
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => setSheet({ profile })} data-testid="hub-byok-edit">
                    {t('settings.byokProfilesEdit')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {sheet ? (
        <HubByokProfileSheet
          profile={sheet.profile}
          existingIds={profiles.map((p) => p.id)}
          catalog={data.catalog}
          keyTail={sheet.profile ? tails.get(byokSecretName(sheet.profile.id)) : null}
          presetProtocol={presetProtocol}
          onSave={save}
          onDelete={remove}
          onManageKey={(name) => {
            setSheet(null);
            onOpenAccount(name);
          }}
          onClose={() => setSheet(null)}
        />
      ) : null}
    </div>
  );
}
