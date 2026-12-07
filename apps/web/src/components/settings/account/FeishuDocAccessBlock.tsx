import { useEffect, useRef, useState } from 'react';
import { Button } from '@open-design/components';
import {
  FEISHU_WORKBENCH_EXTENSION_SCOPES,
  type FeishuAuthorizationExtension,
  type FeishuAuthorizeSession,
  type FeishuLinkStatus,
} from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { beginFeishuAuthorize, cancelFeishuAuthorize, readFeishuAuthorize } from '../../../providers/feishu';
import styles from './AccountSection.module.css';
import fs from './FeishuLinkBlock.module.css';
import { FeishuQrCode } from './FeishuQrCode';

/** Never poll faster than this, whatever the server suggests. */
const MIN_POLL_MS = 2_000;

/**
 * specs/current/feishu-requirements.md §2 — the second scan on a QR link:
 * allow Design Loom to read and write the user's requirement documents. Shown
 * under the Feishu card; `autoStart` chains it right after the link scan.
 * Same routes as `od feishu authorize`.
 */
export function FeishuDocAccessBlock({ status, autoStart, onChanged }: { status: FeishuLinkStatus; autoStart: boolean; onChanged: () => void }) {
  const { t } = useI18n();
  const [session, setSession] = useState<FeishuAuthorizeSession | null>(null);
  const [extension, setExtension] = useState<FeishuAuthorizationExtension>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const sessionRef = useRef<FeishuAuthorizeSession | null>(null);
  sessionRef.current = session;
  const started = useRef(false);

  async function start(requestedExtension?: FeishuAuthorizationExtension) {
    setExtension(requestedExtension);
    setBusy(true);
    setFailed(false);
    try {
      setSession(await beginFeishuAuthorize(requestedExtension));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (autoStart && !started.current && status.userAuth.status !== 'authorized') {
      started.current = true;
      void start();
    }
    return () => {
      const open = sessionRef.current;
      if (open?.status === 'pending') void cancelFeishuAuthorize(open.id).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!session || session.status !== 'pending') return;
    let alive = true;
    const timer = setTimeout(() => {
      readFeishuAuthorize(session.id).then(
        (next) => {
          if (!alive) return;
          if (next.status === 'completed') {
            setSession(null);
            onChanged();
            return;
          }
          setSession(next);
        },
        () => {
          if (!alive) return;
          void cancelFeishuAuthorize(session.id).catch(() => undefined);
          setSession({ ...session, status: 'failed', error: 'feishu_error', qrUrl: null });
        },
      );
    }, Math.max(MIN_POLL_MS, session.intervalSec * 1000));
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [session, onChanged]);

  async function cancel() {
    const open = session;
    setSession(null);
    if (open?.status === 'pending') await cancelFeishuAuthorize(open.id).catch(() => undefined);
  }

  const auth = status.userAuth;
  const availableExtensions = (['tickets', 'intake'] as const).filter((feature) =>
    auth.status !== 'authorized' || !FEISHU_WORKBENCH_EXTENSION_SCOPES[feature].every((scope) => auth.scopes.includes(scope)),
  );
  return (
    <div className={`${styles.card} ${session ? fs.qrCard : fs.card}`} data-testid="feishu-doc-access" data-status={session ? `session-${session.status}` : auth.status}>
      {session ? (
        session.status === 'pending' && session.qrUrl
          ? <FeishuQrCode text={session.qrUrl} label={t('settings.feishu.docAccess.title')} className={fs.qr} />
          : <div className={fs.qrPlaceholder} aria-hidden />
      ) : null}
      <div className={fs.main}>
        <span className={fs.name}>{t('settings.feishu.docAccess.title')}</span>
        {session ? (
          session.status === 'pending' ? (
            <>
              <p className={fs.body}>{t(extension ? `settings.feishu.docAccess.${extension}.hint` : 'settings.feishu.docAccess.hint')}</p>
              <p className={fs.notice} role="status">{t('settings.feishu.docAccess.waiting')}</p>
            </>
          ) : (
            <p className={fs.warning} role="alert" data-testid="feishu-doc-access-ended">
              {session.status === 'expired' || session.status === 'cancelled'
                ? t('settings.feishu.docAccess.expired')
                : t(`settings.feishu.docAccess.failed.${session.error ?? 'feishu_error'}` as const)}
            </p>
          )
        ) : (
          <p className={auth.status === 'needs_auth' ? fs.warning : fs.body}>
            {t(auth.status === 'authorized' ? 'settings.feishu.docAccess.authorized' : auth.status === 'needs_auth' ? 'settings.feishu.docAccess.needsAuth' : 'settings.feishu.docAccess.none')}
          </p>
        )}
        {failed ? <p className={fs.notice} role="alert">{t('settings.feishu.actionFailed')}</p> : null}
        <div className={fs.actions}>
          {session?.status === 'pending' ? (
            <Button size="sm" variant="ghost" onClick={() => void cancel()} data-testid="feishu-doc-access-cancel">{t('settings.feishu.qr.cancel')}</Button>
          ) : auth.status !== 'authorized' || session ? (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void start(session ? extension : undefined)} data-testid="feishu-doc-access-start">
              {session ? t('settings.feishu.qr.regenerate') : t('settings.feishu.docAccess.start')}
            </Button>
          ) : null}
          {!session && availableExtensions.map((feature) => (
            <Button key={feature} size="sm" variant="ghost" disabled={busy} onClick={() => void start(feature)}>
              {t(`settings.feishu.docAccess.${feature}.start`)}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}
