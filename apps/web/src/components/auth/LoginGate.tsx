'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, VisuallyHidden } from '@open-design/components';
import { DESIGN_LOOM_PRODUCT } from '@open-design/contracts';

import { useI18n } from '../../i18n';
import { fetchAuthMeResult } from '../../providers/daemon';
import { isPotentialPublicProjectPath, loginRedirectUrl } from '../../runtime/auth/principal-gate';
import {
  hubHost,
  invalidateAuthSession,
  refreshAuthSession,
  useAuthSession,
} from '../../runtime/auth/use-auth-session';
import { Icon } from '../Icon';
import { MatrixLoader } from '../MatrixLoader';
import { AuthErrorBanner } from './AuthErrorBanner';
import styles from './LoginGate.module.css';

export const LOGIN_GATE_HUB_RETRY_SECONDS = 15;

type AuthErrorReason = 'state_mismatch' | 'state_missing' | 'login_restart' | 'hub_error';

const AUTH_ERROR_REASONS: ReadonlySet<string> = new Set<AuthErrorReason>([
  'state_mismatch',
  'state_missing',
  'login_restart',
  'hub_error',
]);

/**
 * Read `?auth_error=<reason>` once and strip it from the URL so a reload does
 * not re-show a stale banner. Pure apart from the `history.replaceState`.
 */
export function consumeAuthErrorParam(
  location: Pick<Location, 'search' | 'pathname' | 'hash'> = window.location,
  replace: (url: string) => void = (url) => window.history.replaceState(null, '', url),
): AuthErrorReason | null {
  const params = new URLSearchParams(location.search);
  const raw = params.get('auth_error');
  if (!raw) return null;
  params.delete('auth_error');
  const rest = params.toString();
  replace(`${location.pathname}${rest ? `?${rest}` : ''}${location.hash}`);
  return AUTH_ERROR_REASONS.has(raw) ? (raw as AuthErrorReason) : 'login_restart';
}

export interface LoginGateProps {
  children: ReactNode;
  /** Injected for tests. */
  navigate?: (url: string) => void;
  reload?: () => void;
}

/**
 * F12b · P1. Wraps `<App/>`: on a multi-user daemon with no principal it shows
 * the sign-in card; while the hub is down it counts down and retries; when the
 * daemon itself is unreachable it offers a Retry. Local mode and a signed-in
 * multi-user session render `children` untouched. The daemon's SPA 302 stays
 * the primary path — this covers hot expiry, `principal: null` at boot, and a
 * `/api/auth/me` 503.
 */
export function LoginGate({ children, navigate, reload }: LoginGateProps) {
  const session = useAuthSession();
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [authError, setAuthError] = useState<AuthErrorReason | null>(null);
  const [seconds, setSeconds] = useState(LOGIN_GATE_HUB_RETRY_SECONDS);
  const consumedRef = useRef(false);

  // Stable identities: the production mount injects neither prop, and a fresh
  // arrow per render would re-create the countdown interval on every tick.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const go = useCallback((url: string) => {
    if (navigateRef.current) navigateRef.current(url);
    else window.location.assign(url);
  }, []);
  const doReload = useCallback(() => {
    if (reloadRef.current) reloadRef.current();
    else window.location.reload();
  }, []);

  useEffect(() => {
    if (consumedRef.current || typeof window === 'undefined') return;
    consumedRef.current = true;
    setAuthError(consumeAuthErrorParam());
  }, []);

  const hubDown = session.status === 'hub_unavailable';

  const retryHub = useCallback(async () => {
    const result = await fetchAuthMeResult();
    if (result.kind === 'ok') {
      if (result.me.principal) {
        // Providers never mounted while the hub was down; a full reload is the
        // only way to give them a clean boot.
        doReload();
        return;
      }
      await refreshAuthSession();
      return;
    }
    await refreshAuthSession();
    setSeconds(LOGIN_GATE_HUB_RETRY_SECONDS);
  }, [doReload]);

  useEffect(() => {
    if (!hubDown) return;
    setSeconds(LOGIN_GATE_HUB_RETRY_SECONDS);
    const timer = setInterval(() => {
      setSeconds((s) => {
        if (s <= 1) {
          void retryHub();
          return LOGIN_GATE_HUB_RETRY_SECONDS;
        }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [hubDown, retryHub]);

  if (session.status === 'idle' || session.status === 'loading') {
    return (
      <div className="od-loading-shell">
        <MatrixLoader />
        <span>Loading {DESIGN_LOOM_PRODUCT.name}…</span>
      </div>
    );
  }

  const me = session.me;
  const signedIn = me !== null && (me.mode === 'local' || me.principal !== null);
  const publicProjectCandidate = typeof window !== 'undefined'
    && isPotentialPublicProjectPath(window.location.pathname);
  if (signedIn && session.status === 'ready') {
    return <>{children}</>;
  }
  if (signedIn) {
    // A revalidation failed AFTER a usable `me` (visibility refetch, daemon
    // restart, sign-out probe). The store kept `me` on purpose; unmounting the
    // SPA here would abort streams and drop composer state, so keep the app and
    // surface a non-blocking notice until the next successful read.
    return (
      <>
        {children}
        <div className={styles.transientNotice} role="status" data-testid="login-gate-transient" data-state={session.status}>
          <span>{session.status === 'unreachable' ? t('loginGate.daemonUnavailable') : t('loginGate.hubUnavailableTitle')}</span>
          <Button variant="secondary" size="sm" data-testid="login-gate-transient-retry" onClick={() => void refreshAuthSession()}>
            <Icon name="refresh" size={13} /> {t('loginGate.retry')}
          </Button>
        </div>
      </>
    );
  }
  if (publicProjectCandidate && (session.status === 'ready' || session.status === 'hub_unavailable')) {
    return <>{children}</>;
  }

  const host = hubHost(me);
  const signIn = () => {
    setPending(true);
    void invalidateAuthSession();
    go(loginRedirectUrl(window.location));
  };

  let banner: ReactNode = null;
  let actions: ReactNode;
  let title = t('loginGate.title');

  if (session.status === 'unreachable') {
    title = t('loginGate.daemonUnavailable');
    actions = (
      <Button variant="secondary" className={styles.cta} data-testid="login-gate-retry" onClick={() => void refreshAuthSession()}>
        <Icon name="refresh" size={15} /> {t('loginGate.retry')}
      </Button>
    );
  } else if (hubDown) {
    const body = host ? t('loginGate.hubUnavailableBody', { host, seconds }) : null;
    banner = (
      <AuthErrorBanner variant="danger" title={t('loginGate.hubUnavailableTitle')} data-testid="login-gate-banner">
        {body}
      </AuthErrorBanner>
    );
    actions = (
      <>
        <Button variant="secondary" className={styles.cta} data-testid="login-gate-retry" onClick={() => void retryHub()}>
          <Icon name="refresh" size={15} /> {t('loginGate.retryNow')}
        </Button>
        <Button variant="primary" className={styles.cta} data-testid="login-gate-signin" disabled>
          <Icon name="log-in" size={15} /> {t('loginGate.signInGitLab')}
        </Button>
        {/* Mirror the countdown for screen readers every 5 s, not every tick. */}
        <VisuallyHidden aria-live="polite">{seconds % 5 === 0 && body ? body : ''}</VisuallyHidden>
      </>
    );
  } else {
    if (authError) {
      const bodyKey =
        authError === 'hub_error'
          ? 'loginGate.errorHubRefused'
          : authError === 'login_restart'
            ? 'loginGate.errorLoginRestart'
            : 'loginGate.errorStateMismatch';
      banner = (
        <AuthErrorBanner variant="warning" title={t('loginGate.errorTitle')} data-testid="login-gate-banner">
          {t(bodyKey)}
        </AuthErrorBanner>
      );
    }
    actions = (
      <Button variant="primary" className={styles.cta} data-testid="login-gate-signin" disabled={pending} onClick={signIn}>
        <Icon name="log-in" size={15} /> {pending ? t('loginGate.redirecting') : t('loginGate.signInGitLab')}
      </Button>
    );
  }

  return (
    <div className={styles.shell}>
      <div className={styles.card} data-testid="login-gate" data-state={session.status === 'unreachable' ? 'unreachable' : hubDown ? 'hub_unavailable' : 'sign_in'}>
        <div className={styles.brand}>
          <span className={styles.brandMark} aria-hidden>
            {DESIGN_LOOM_PRODUCT.name.charAt(0).toUpperCase()}
          </span>
          <span>{DESIGN_LOOM_PRODUCT.name}</span>
        </div>
        <h1 className={styles.title}>{title}</h1>
        {session.status === 'unreachable' ? null : <p className={styles.body}>{t('loginGate.body')}</p>}
        <div className={`accordion-collapsible${banner ? ' open' : ''}`}>
          <div className="accordion-collapsible-inner">{banner}</div>
        </div>
        <div className={styles.actions}>{actions}</div>
        {host ? <p className={styles.host}>{t('loginGate.hubHint', { origin: host })}</p> : null}
      </div>
    </div>
  );
}
