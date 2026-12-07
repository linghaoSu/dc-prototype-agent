import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@open-design/components';
import type { FeishuLinkStartRequest, FeishuLinkStatus, FeishuOnboardSession, FeishuReturnResult } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import {
  beginFeishuOnboard,
  cancelFeishuOnboard,
  clearFeishuReturnQuery,
  feishuReturnResultFromLocation,
  fetchFeishuLinkStatus,
  readFeishuOnboard,
  startFeishuLink,
  unlinkFeishu,
} from '../../../providers/feishu';
import { StatusPill } from '../StatusPill';
import { AccountBanner } from './AccountBanner';
import styles from './AccountSection.module.css';
import { ConfirmDangerDialog } from './ConfirmDangerDialog';
import fs from './FeishuLinkBlock.module.css';
import { FeishuDocAccessBlock } from './FeishuDocAccessBlock';
import { FeishuQrCode } from './FeishuQrCode';

type Load = 'loading' | 'ready' | 'hidden' | 'failed';

const GROUP_NOTIFICATION_SCOPE = 'im:chat:readonly';

const KNOWN_SCOPES = {
  offline_access: 'settings.feishu.scope.offlineAccess',
  'contact:user.email:readonly': 'settings.feishu.scope.email',
  [GROUP_NOTIFICATION_SCOPE]: 'settings.feishu.scope.chat',
} as const;

/** Never poll faster than this, whatever the server suggests. */
const MIN_POLL_MS = 2_000;

/**
 * docs/next/feishu.md §5 · Settings → Account & keys → Feishu. Link (scan a QR
 * code with the Feishu app — the default — or, when the server has its own
 * Feishu app, authorize in the browser), show, re-authorize and unlink the
 * caller's own Feishu account. Feishu is not a sign-in method; an email that
 * differs from GitLab's is a warning only. Same routes as `od feishu …`.
 */
export function FeishuLinkBlock({ navigate, onStatusChange, returnProjectId }: {
  navigate?: (url: string) => void;
  onStatusChange?: (status: FeishuLinkStatus) => void;
  returnProjectId?: string;
}) {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<FeishuLinkStatus | null>(null);
  const [load, setLoad] = useState<Load>('loading');
  const [busy, setBusy] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [returned, setReturned] = useState<FeishuReturnResult | null>(() => feishuReturnResultFromLocation());
  const [session, setSession] = useState<FeishuOnboardSession | null>(null);
  const sessionRef = useRef<FeishuOnboardSession | null>(null);
  sessionRef.current = session;
  const go = navigate ?? ((url: string) => window.location.assign(url));
  const refreshStatus = useCallback(() => {
    void fetchFeishuLinkStatus().then(setStatus, () => undefined);
  }, []);

  useEffect(() => {
    if (returned) clearFeishuReturnQuery();
    let alive = true;
    fetchFeishuLinkStatus().then(
      (next) => {
        if (!alive) return;
        setStatus(next);
        setLoad(next.configured || next.canConfigure || next.linked || next.setupIssue ? 'ready' : 'hidden');
      },
      // No hub (local daemon without a hub key) or an older hub: no Feishu card.
      () => { if (alive) setLoad(returned ? 'failed' : 'hidden'); },
    );
    return () => {
      alive = false;
      const open = sessionRef.current;
      if (open?.status === 'pending') void cancelFeishuOnboard(open.id).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While a QR session is pending, read it at the server's polling pace.
  useEffect(() => {
    if (!session || (session.status !== 'pending' && session.status !== 'storing')) return;
    let alive = true;
    const timer = setTimeout(() => {
      readFeishuOnboard(session.id).then(
        async (next) => {
          if (!alive) return;
          if (next.status === 'completed') {
            setSession(null);
            setReturned('linked');
            setStatus(await fetchFeishuLinkStatus().catch(() => status));
            return;
          }
          setSession(next);
        },
        () => {
          if (!alive) return;
          // The hub would keep polling and a later scan would still link:
          // cancel it there before telling the user it failed.
          void cancelFeishuOnboard(session.id).catch(() => undefined);
          setSession({ ...session, status: 'failed', error: 'feishu_error', qrUrl: null });
        },
      );
    }, Math.max(MIN_POLL_MS, session.intervalSec * 1000));
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [session, status]);

  useEffect(() => {
    if (status) onStatusChange?.(status);
  }, [onStatusChange, status]);

  if (load === 'hidden' || load === 'loading') return null;

  const qrAvailable = status?.methods.includes('qr') ?? false;
  const oauthAvailable = status?.methods.includes('oauth') ?? false;

  async function startQr() {
    setBusy(true);
    setActionFailed(false);
    setReturned(null);
    try {
      // An existing link is replaced only from the re-authorize path.
      setSession(await beginFeishuOnboard({ relink: Boolean(status?.linked) }));
    } catch {
      setActionFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function cancelQr() {
    const open = session;
    setSession(null);
    if (open?.status === 'pending') await cancelFeishuOnboard(open.id).catch(() => undefined);
  }

  async function startOauth(input?: FeishuLinkStartRequest) {
    if (busy) return;
    setBusy(true);
    setActionFailed(false);
    try {
      const { authorizeUrl } = await startFeishuLink({ ...input, ...(returnProjectId ? { returnProjectId } : {}) });
      go(authorizeUrl);
    } catch {
      setActionFailed(true);
      setBusy(false);
    }
  }

  const link = () => void (qrAvailable ? startQr() : startOauth());

  async function unlink() {
    setBusy(true);
    setActionFailed(false);
    try {
      setStatus(await unlinkFeishu());
      setReturned(null);
    } catch {
      setActionFailed(true);
    } finally {
      setBusy(false);
      setConfirmUnlink(false);
    }
  }

  const scopeLabel = (scope: string) => (scope in KNOWN_SCOPES ? t(KNOWN_SCOPES[scope as keyof typeof KNOWN_SCOPES]) : scope);
  const linkedAt = (at: string | null) => {
    if (!at) return null;
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? at : date.toLocaleDateString(locale);
  };
  const brand = (value: FeishuLinkStatus['tenantBrand']) => t(value === 'lark' ? 'settings.feishu.brand.lark' : 'settings.feishu.brand.feishu');

  const qrPanel = session ? (
    <div className={`${styles.card} ${fs.qrCard}`} data-testid="feishu-qr-panel" data-status={session.status}>
      {session.status === 'pending' && session.qrUrl ? (
        <FeishuQrCode text={session.qrUrl} label={t('settings.feishu.qr.title')} className={fs.qr} />
      ) : (
        <div className={fs.qrPlaceholder} aria-hidden />
      )}
      <div className={fs.main}>
        <span className={fs.name}>{t('settings.feishu.qr.title')}</span>
        {session.status === 'pending' || session.status === 'storing' ? (
          <>
            <p className={fs.body}>{t('settings.feishu.qr.hint')}</p>
            <p className={fs.notice} role="status">{t('settings.feishu.qr.waiting')}</p>
          </>
        ) : (
          <p className={fs.warning} role="alert" data-testid="feishu-qr-ended">
            {session.status === 'expired' || session.status === 'cancelled'
              ? t('settings.feishu.qr.expired')
              : t(`settings.feishu.qr.failed.${session.error ?? 'feishu_error'}` as const)}
          </p>
        )}
        <div className={fs.actions}>
          {session.status !== 'pending' && session.status !== 'storing' ? (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void startQr()} data-testid="feishu-qr-regenerate">
              {t('settings.feishu.qr.regenerate')}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => void cancelQr()} data-testid="feishu-qr-cancel">
            {t('settings.feishu.qr.cancel')}
          </Button>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <>
      <div className={styles.rule} />
      <div className={styles.block} data-testid="feishu-link-block" data-state={status?.linked ? status.status ?? 'linked' : status?.configured ? 'unlinked' : 'unconfigured'}>
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{t('settings.feishu.title')}</h3>
            <p className={styles.hint}>{t('settings.feishu.hint')}</p>
          </div>
          {status?.linked ? (
            status.status === 'needs_reauth'
              ? <StatusPill variant="warning" data-testid="feishu-link-pill">{t('settings.feishu.needsReauthPill')}</StatusPill>
              : <StatusPill variant="success" data-testid="feishu-link-pill">{t('settings.feishu.linkedPill')}</StatusPill>
          ) : null}
        </div>

        {returned ? (
          returned === 'linked'
            ? <p className={fs.notice} role="status" data-testid="feishu-link-result">{t('settings.feishu.result.linked')}</p>
            : <AccountBanner variant="warning" title={t(`settings.feishu.result.${returned}` as const)} data-testid="feishu-link-result" />
        ) : null}
        {load === 'failed' ? <p className={fs.notice} role="alert">{t('settings.feishu.loadFailed')}</p> : null}

        {status && !status.configured && !status.linked ? (
          <p className={styles.note} data-testid="feishu-link-unconfigured">{t(status.setupIssue === 'egress_credential_missing' ? 'settings.feishu.egressCredentialMissing' : 'settings.feishu.notConfiguredAdmin')}</p>
        ) : null}

        {status?.configured && !status.linked ? (
          session ? qrPanel : (
            <div className={`${styles.card} ${fs.card}`}>
              <p className={fs.body}>{t(qrAvailable ? 'settings.feishu.unlinkedBodyQr' : 'settings.feishu.unlinkedBody')}</p>
              <div className={fs.actions}>
                <Button size="sm" variant="primary" disabled={busy} onClick={link} data-testid="feishu-link-start">
                  {t('settings.feishu.link')}
                </Button>
                {qrAvailable && oauthAvailable ? (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void startOauth()} data-testid="feishu-link-oauth">
                    {t('settings.feishu.oauthAlternative')}
                  </Button>
                ) : null}
              </div>
            </div>
          )
        ) : null}

        {status?.linked ? (
          <>
            {status.status === 'needs_reauth' ? (
              session ? qrPanel : (
                <AccountBanner
                  variant="warning"
                  title={t('settings.feishu.needsReauth')}
                  actionLabel={t('settings.feishu.reauth')}
                  onAction={status.method === 'oauth' && oauthAvailable ? () => void startOauth() : link}
                  data-testid="feishu-link-reauth"
                />
              )
            ) : null}
            <div className={`${styles.card} ${fs.card}`}>
              <div className={fs.identity}>
                {status.avatarUrl ? <img className={fs.avatar} src={status.avatarUrl} alt="" referrerPolicy="no-referrer" /> : <span className={fs.avatar} aria-hidden>{(status.name ?? brand(status.tenantBrand)).charAt(0)}</span>}
                <div className={fs.main}>
                  <span className={fs.name} data-testid="feishu-link-name">
                    {status.method === 'qr_app'
                      ? status.name ? t('settings.feishu.linkedPerson', { name: status.name, brand: brand(status.tenantBrand) }) : t('settings.feishu.linkedViaQr', { brand: brand(status.tenantBrand) })
                      : status.name ?? '-'}
                  </span>
                  <span className={fs.meta}>
                    {[
                      status.method === 'qr_app' && status.appId ? t('settings.feishu.appId', { appId: status.appId }) : status.email,
                      linkedAt(status.linkedAt) ? t('settings.feishu.linkedSince', { date: linkedAt(status.linkedAt)! }) : null,
                    ].filter(Boolean).join(' · ')}
                  </span>
                  {status.scopes.length > 0 ? (
                    <ul className={fs.scopes} aria-label={t('settings.feishu.scopesLabel')} data-testid="feishu-link-scopes">
                      {status.scopes.map((scope) => <li key={scope} className={fs.scope}>{scopeLabel(scope)}</li>)}
                    </ul>
                  ) : null}
                </div>
              </div>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirmUnlink(true)} data-testid="feishu-link-unlink">
                {t('settings.feishu.unlink')}
              </Button>
            </div>
            {status.method === 'oauth' && oauthAvailable && !status.scopes.includes(GROUP_NOTIFICATION_SCOPE) ? (
              <div className={`${styles.card} ${fs.card}`}>
                <p className={fs.body}>{t('settings.feishu.groupNotifications.hint')}</p>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void startOauth({ scopeGroups: ['im'] })}
                >
                  {t('settings.feishu.groupNotifications.authorize')}
                </Button>
              </div>
            ) : null}
            {status.method === 'qr_app' && status.status === 'linked' ? (
              // specs/current/feishu-requirements.md §2: the second scan follows the link scan.
              <FeishuDocAccessBlock status={status} autoStart={returned === 'linked'} onChanged={refreshStatus} />
            ) : null}
            {status.emailMismatch ? (
              <p className={fs.warning} data-testid="feishu-link-email-mismatch">
                {t('settings.feishu.emailMismatch', { feishu: status.email ?? '-', gitlab: status.gitlabEmail ?? '-' })}
              </p>
            ) : null}
          </>
        ) : null}

        {actionFailed ? <p className={fs.notice} role="alert" data-testid="feishu-link-error">{t('settings.feishu.actionFailed')}</p> : null}
      </div>
      {confirmUnlink ? (
        <ConfirmDangerDialog
          title={t('settings.feishu.unlinkConfirmTitle')}
          body={t(status?.method === 'qr_app' ? 'settings.feishu.unlinkConfirmBodyQr' : 'settings.feishu.unlinkConfirmBody')}
          confirmLabel={t('settings.feishu.unlink')}
          busy={busy}
          onCancel={() => setConfirmUnlink(false)}
          onConfirm={() => void unlink()}
          data-testid="feishu-unlink-confirm"
        />
      ) : null}
    </>
  );
}
