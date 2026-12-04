import { useI18n } from '../../../i18n';

/**
 * F12b §4.5 · local mode, not connected to a hub. Wraps the existing
 * `settings-cloud-signin-callout` markup with hub copy and NO button —
 * `/api/auth/login` is a 404 on a local daemon.
 */
export function HubConnectCallout() {
  const { t } = useI18n();
  return (
    <div className="settings-cloud-signin-callout" data-testid="account-hub-connect-callout">
      <div>
        <strong>{t('settings.hubConnectTitle')}</strong>
        <p>{t('settings.hubConnectBody')}</p>
      </div>
    </div>
  );
}
