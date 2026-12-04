import {
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  LOCALE_LABEL,
  LOCALES,
  useI18n,
  useT,
  type Locale,
} from '../i18n';
import { useAnalytics } from '../analytics/provider';
import {
  trackSettingsPopoverClick,
  trackSettingsPopoverSurfaceView,
} from '../analytics/events';
import type { AppConfig } from '../types';
import { Icon } from './Icon';

export type EntrySettingsSection =
  | 'execution'
  | 'account'
  | 'media'
  | 'integrations'
  | 'language'
  // Legacy deep-link token: the theme setting is gone (the app ships
  // light-only) and SettingsDialog folds this into General, but the token stays
  // accepted so an old link does not become a type error at the call site.
  | 'appearance'
  | 'notifications'
  | 'pet'
  | 'projectLocations'
  | 'library'
  | 'about'
  | 'memory'
  | 'designSystems';

interface Props {
  config: AppConfig;
  onOpenSettings: (section?: EntrySettingsSection) => void;
  // Fired when the gear trigger is clicked. Used by the in-project header to
  // emit the `artifact_header` / `settings` ui_click; the home/entry shell
  // leaves it undefined so that context is not mislabelled as `artifact`.
  onTrackTriggerClick?: () => void;
  // The popover is mounted both on the home header and the in-project
  // artifact header; defaults to 'home' so existing call sites stay correct.
  trackingPageName?: 'home' | 'artifact';
}

export function EntrySettingsMenu({
  config,
  onOpenSettings,
  onTrackTriggerClick,
  trackingPageName,
}: Props) {
  const pageName = trackingPageName ?? 'home';
  const analytics = useAnalytics();
  const t = useT();
  const { locale, setLocale } = useI18n();
  const [open, setOpen] = useState(false);
  const [langOpen, setLangOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const langListRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) setLangOpen(false);
  }, [open]);

  // Keep the collapsed language list out of the a11y tree and tab order so the
  // popover stays a single, consistent menu model even though the options stay
  // mounted for the expand/collapse animation.
  useEffect(() => {
    const el = langListRef.current;
    if (!el) return;
    if (langOpen) el.removeAttribute('inert');
    else el.setAttribute('inert', '');
  }, [langOpen, open]);

  useEffect(() => {
    if (!open) return;
    const onClick = (event: MouseEvent) => {
      if (!wrapRef.current) return;
      if (!wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // surface_view — fire once each time the settings popover opens so the
  // share / language funnels have a denominator.
  useEffect(() => {
    if (!open) return;
    trackSettingsPopoverSurfaceView(analytics.track, {
      page_name: pageName,
      area: 'settings_popover',
    });
  }, [open, analytics.track, pageName]);

  return (
    <div className="entry-settings-menu" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="settings-icon-btn od-tooltip"
        onClick={() => {
          onTrackTriggerClick?.();
          setOpen((value) => !value);
        }}
        title={t('entry.openSettingsTitle')}
        data-tooltip={t('entry.openSettingsTitle')}
        data-tooltip-placement="bottom"
        aria-label={t('entry.openSettingsAria')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="entry-settings-menu-trigger"
      >
        <Icon name="settings" size={17} />
      </button>
      {open ? (
        <div
          className="entry-settings-menu__popover"
          role="menu"
          aria-label={t('entry.openSettingsTitle')}
          data-testid="entry-settings-menu"
        >
          <section className="entry-settings-menu__section">
            <div className="entry-settings-menu__section-title">
              <Icon name="languages" size={14} />
              <span>{t('settings.language')}</span>
            </div>
            <div className="entry-settings-menu__select">
              <button
                type="button"
                role="menuitem"
                className="entry-settings-menu__select-trigger"
                aria-haspopup="menu"
                aria-expanded={langOpen}
                onClick={() => setLangOpen((value) => !value)}
              >
                <span className="entry-settings-menu__select-value">
                  {LOCALE_LABEL[locale]}
                </span>
                <Icon
                  name="chevron-down"
                  size={14}
                  className="entry-settings-menu__select-caret"
                />
              </button>
              <div
                ref={langListRef}
                className={`entry-settings-menu__select-list${
                  langOpen ? ' is-open' : ''
                }`}
              >
                <div className="entry-settings-menu__select-list-inner">
                  <div
                    className="entry-settings-menu__select-panel"
                    role="menu"
                    aria-label={t('settings.language')}
                  >
                    {LOCALES.map((code) => {
                      const active = locale === code;
                      return (
                        <button
                          key={code}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={`entry-settings-menu__option${
                            active ? ' is-active' : ''
                          }`}
                          onClick={() => {
                            trackSettingsPopoverClick(analytics.track, {
                              page_name: pageName,
                              area: 'settings_popover',
                              element: 'language_select',
                              // kebab-case locales (zh-CN) → snake_case (zh_cn).
                              value: code.toLowerCase().replace(/-/g, '_'),
                            });
                            setLocale(code as Locale);
                            setLangOpen(false);
                            setOpen(false);
                          }}
                        >
                          <span className="entry-settings-menu__option-label">
                            {LOCALE_LABEL[code]}
                          </span>
                          {active ? (
                            <Icon
                              name="check"
                              size={14}
                              className="entry-settings-menu__option-check"
                            />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </section>

          <div className="entry-settings-menu__divider" aria-hidden />

          <button
            type="button"
            className="entry-settings-menu__item entry-settings-menu__item--primary"
            data-testid="entry-settings-open-details"
            role="menuitem"
            onClick={() => {
              trackSettingsPopoverClick(analytics.track, {
                page_name: pageName,
                area: 'settings_popover',
                element: 'open_settings',
              });
              setOpen(false);
              onOpenSettings();
            }}
          >
            <span className="entry-settings-menu__item-icon" aria-hidden>
              <Icon name="settings" size={14} />
            </span>
            <span>{t('avatar.settings')}</span>
            <span className="entry-settings-menu__item-meta">
              {t('homeHero.details')}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
