import { useId, useMemo, useState, type ClipboardEvent, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Button,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from '@open-design/components';
import { HUB_ONLY_REVEAL_NAMES, isUserSecretValue, type HubSecretMeta, type HubSettingsCatalog, type HubUserSettingsDoc } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { UserAccountError } from '../../../providers/user-account';
import {
  BYOK_SECRET_PREFIX,
  MEDIA_SECRET_PREFIX,
  isValidProfileId,
  normalizeCatalogPrefixes,
  parseSecretName,
  secretDisplayLabel,
} from '../../../runtime/account/secret-names';
import { Icon } from '../../Icon';
import { SettingsSelect } from '../SettingsSelect';
import styles from './SecretSheet.module.css';

export interface SecretSheetProps {
  mode: 'add' | 'replace';
  /** Pre-selected name (Replace, or a P3/P5 deep link). */
  initialName?: string | null;
  host: string | null;
  catalog: HubSettingsCatalog;
  secrets: HubSecretMeta[];
  settings: HubUserSettingsDoc;
  onSave: (name: string, value: string) => Promise<unknown>;
  onClose: () => void;
}

type SheetError = 'invalid_secret_value' | 'invalid_secret_name' | 'too_large' | 'network' | 'hub' | null;

/**
 * F12b §4.2 · the ONLY place a secret value exists in the web client, and only
 * between keystroke and PUT. Paste replaces the field (never appends), the value
 * is pre-checked with the contracts grammar, and the sheet cannot be dismissed
 * while the PUT is in flight.
 */
export function SecretSheet({ mode, initialName, host, catalog, secrets, settings, onSave, onClose }: SecretSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const descId = useId();

  const initialParsed = initialName ? parseSecretName(initialName, catalog) : null;
  // F14b L4/B13: hub-only reveal names (the GitLab token) are in the catalog but can never be stored.
  const storableFixed = useMemo(() => catalog.fixed.filter((name) => !HUB_ONLY_REVEAL_NAMES.includes(name)), [catalog]);
  const [selection, setSelection] = useState<string>(() => {
    if (!initialName) return storableFixed[0] ?? '';
    if (initialParsed?.kind === 'fixed') return initialName;
    return initialParsed?.prefix ?? BYOK_SECRET_PREFIX;
  });
  const [profileId, setProfileId] = useState<string>(initialParsed?.id ?? '');
  const [value, setValue] = useState('');
  const [show, setShow] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<SheetError>(null);

  // Catalog prefixes arrive as `BYOK_API_KEY:`; the select works on bare prefixes.
  const prefixes = useMemo(() => normalizeCatalogPrefixes(catalog), [catalog]);
  const isPrefixed = prefixes.includes(selection);
  const finalName = mode === 'replace' && initialName ? initialName : isPrefixed ? (profileId ? `${selection}:${profileId}` : '') : selection;
  const idValid = !isPrefixed || isValidProfileId(profileId, catalog);
  const existing = useMemo(() => new Set(secrets.map((s) => s.name)), [secrets]);
  const profileIds = useMemo(() => settings.byokProfiles.map((p) => p.id), [settings.byokProfiles]);

  const canSave = Boolean(finalName) && idValid && value.length > 0 && !saving;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    if (!isUserSecretValue(value)) {
      setError('invalid_secret_value');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(finalName, value);
      setValue('');
      onClose();
    } catch (err) {
      if (err instanceof UserAccountError) {
        if (err.status === 413) setError('too_large');
        else if (err.status === 400) {
          setError(err.details.hubError === 'invalid_secret_name' ? 'invalid_secret_name' : 'invalid_secret_value');
        } else if (err.status === 0) setError('network');
        else setError('hub');
      } else setError('hub');
    } finally {
      setSaving(false);
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    setValue(event.clipboardData.getData('text').trim());
  };

  const errorText =
    error === 'invalid_secret_name' ? t('settings.secretIdInvalid')
      : error === 'network' ? t('loginGate.daemonUnavailable')
        : error === 'hub' ? t('settings.accountHubUnavailable', { host: host ?? 'hub' })
          : error ? t('settings.secretValueInvalid')
            : null;

  const dialog = (
    <Dialog
      as="form"
      className={styles.sheet}
      onClose={saving ? undefined : onClose}
      closeOnEscape={!saving}
      closeOnBackdrop={!saving}
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      onSubmit={submit}
      data-testid="secret-sheet"
    >
      <DialogHeader>
        <DialogTitle id={titleId}>
          {mode === 'replace' && initialName
            ? t('settings.secretSheetReplaceTitle', { label: secretDisplayLabel(initialName, t, catalog) })
            : t('settings.secretSheetTitle')}
        </DialogTitle>
        <DialogDescription id={descId}>{t('settings.secretSheetBody', { host: host ?? 'hub' })}</DialogDescription>
      </DialogHeader>
      <DialogBody className={styles.form}>
        <div className={styles.field}>
          <span className={styles.label}>{t('settings.secretSheetName')}</span>
          {mode === 'replace' && initialName ? (
            <span className={styles.locked} data-testid="secret-sheet-locked-name">{initialName}</span>
          ) : (
            <SettingsSelect
              ariaLabel={t('settings.secretSheetName')}
              value={selection}
              onChange={setSelection}
              testId="secret-sheet-name"
              disabled={saving}
              options={[
                {
                  group: t('settings.secretSheetGroupFixed'),
                  options: storableFixed.map((name) => ({
                    value: name,
                    label: `${secretDisplayLabel(name, t, catalog)} (${name})${existing.has(name) ? ` ${t('settings.secretSheetReplaceSuffix')}` : ''}`,
                  })),
                },
                ...prefixes.map((prefix) => ({
                  group: prefix === BYOK_SECRET_PREFIX ? t('settings.secretSheetGroupByok') : prefix === MEDIA_SECRET_PREFIX ? t('settings.secretSheetGroupMedia') : prefix,
                  options: [{ value: prefix, label: `${prefix}:…` }],
                })),
              ]}
            />
          )}
        </div>
        {mode !== 'replace' && isPrefixed ? (
          <div className={styles.field}>
            <span className={styles.label}>{t('settings.secretSheetProfileId')}</span>
            <div className={styles.idRow}>
              <Input
                value={profileId}
                onChange={(e) => setProfileId(e.target.value.trim())}
                spellCheck={false}
                autoComplete="off"
                aria-label={t('settings.secretSheetProfileId')}
                aria-invalid={profileId.length > 0 && !idValid}
                data-testid="secret-sheet-profile-id"
                disabled={saving}
              />
              <span className={styles.preview} data-testid="secret-sheet-preview">
                → {selection}:{profileId || '…'}
              </span>
            </div>
            {profileIds.length > 0 ? (
              <div className={styles.chips}>
                {profileIds.map((id) => (
                  <button key={id} type="button" className={styles.chip} onClick={() => setProfileId(id)} disabled={saving}>
                    {id}
                  </button>
                ))}
              </div>
            ) : null}
            <p className={styles.hint}>{t('settings.secretSheetProfileIdHint')}</p>
          </div>
        ) : null}
        <div className={styles.field}>
          <span className={styles.label}>{t('settings.secretSheetValue')}</span>
          <div className={styles.keyRow}>
            <Input
              type={show ? 'text' : 'password'}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onPaste={onPaste}
              autoComplete="off"
              spellCheck={false}
              aria-label={t('settings.secretSheetValue')}
              data-testid="secret-sheet-value"
              disabled={saving}
            />
            <Button size="sm" variant="ghost" onClick={() => setShow((s) => !s)} aria-pressed={show} disabled={saving}>
              {show ? t('settings.hide') : t('settings.show')}
            </Button>
          </div>
          <p className={styles.hint}>{t('settings.secretSheetPasteHint')}</p>
        </div>
        {errorText || (profileId && !idValid) ? (
          <div className={styles.notice} role="alert" data-testid="secret-sheet-error">
            <Icon name="alert-triangle" size={14} />
            <span>{errorText ?? t('settings.secretIdInvalid')}</span>
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter className={styles.footer}>
        <Button variant="secondary" onClick={onClose} disabled={saving}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" variant="primary" disabled={!canSave} data-testid="secret-sheet-save">
          {saving ? <Icon name="spinner" size={13} /> : null} {saving ? t('settings.saving') : t('settings.secretSave')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
  if (typeof document === 'undefined') return dialog;
  return createPortal(dialog, document.body);
}
