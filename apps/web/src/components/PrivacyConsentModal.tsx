import { useAnalytics } from '../analytics/provider';
import { trackPrivacyModalClick } from '../analytics/events';
import { useT } from '../i18n';
import { Icon } from './Icon';
import { PrivacyTelemetryStatus } from './PrivacyTelemetryStatus';
import { DESIGN_LOOM_PRODUCT } from '@open-design/contracts';

/**
 * Published fork documentation for this distribution's actual data handling.
 * The upstream legal policy does not describe this independently packaged app.
 */
const DATA_HANDLING_DOC = 'docs/design-loom.md';
/** GitHub's anchor for the `## 更新与数据处理` heading of that document. */
const DATA_HANDLING_ANCHOR = '更新与数据处理';
const DATA_HANDLING_URL = `${DESIGN_LOOM_PRODUCT.repositoryUrl}/blob/main/${DATA_HANDLING_DOC}#${encodeURIComponent(DATA_HANDLING_ANCHOR)}`;

interface Props {
  onShare: () => void;
  onDecline: () => void;
}

/**
 * First-run privacy disclosure banner.
 *
 * Anchored to the bottom-right of the viewport (cookie-consent style)
 * so it's prominently visible without blocking the underlying app —
 * the user can move around and read while deciding. On narrow viewports
 * it stretches to a bottom-edge bar (see `.privacy-consent-banner` in
 * index.css) so it doesn't crowd content on phones.
 *
 * Stays mounted until the user explicitly shares or declines. The
 * downstream telemetry gate keys off `privacyDecisionAt`, so the banner
 * records a concrete privacy decision instead of a dismiss-only state.
 */
export function PrivacyConsentModal({ onShare, onDecline }: Props): JSX.Element {
  const t = useT();
  const analytics = useAnalytics();
  return (
    <div className="privacy-consent-banner" role="region" aria-labelledby="privacy-consent-title">
      <div className="privacy-consent-banner-head">
        <h3 id="privacy-consent-title">{t('settings.privacyConsentKicker')}</h3>
      </div>

      <p className="privacy-consent-banner-lead">{t('settings.privacyConsentLead')}</p>
      <PrivacyTelemetryStatus />

      <dl className="settings-privacy-disclosure">
        <div>
          <dt>{t('settings.privacyMetrics')}</dt>
          <dd>{t('settings.privacyMetricsHint')}</dd>
        </div>
        <div>
          <dt>{t('settings.privacyContent')}</dt>
          <dd>{t('settings.privacyContentHint')}</dd>
        </div>
      </dl>

      <p className="hint privacy-consent-banner-footer">{t('settings.privacyConsentFooter')}</p>

      <a
        className="privacy-consent-policy-link"
        href={DATA_HANDLING_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <Icon name="external-link" size={14} />
        <span>{t('settings.privacyConsentPolicyLink')}</span>
      </a>

      <div
        className="privacy-consent-actions"
        role="group"
        aria-label={t('settings.privacyConsentKicker')}
      >
        <button
          type="button"
          className="privacy-consent-action"
          onClick={() => {
            onDecline();
          }}
        >
          {t('settings.privacyConsentDecline')}
        </button>
        <button
          type="button"
          className="privacy-consent-action privacy-consent-action--primary"
          onClick={() => {
            trackPrivacyModalClick(analytics.track, {
              page_name: 'home',
              area: 'privacy_modal',
              element: 'yes',
            });
            onShare();
          }}
        >
          {t('settings.privacyConsentShare')}
        </button>
      </div>
    </div>
  );
}
