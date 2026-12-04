import { useId, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
} from '@open-design/components';
import type { HubByokProfile, HubByokProfileProtocol, HubSettingsCatalog } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { isValidProfileId } from '../../../runtime/account/secret-names';
import styles from './HubByokProfiles.module.css';

const HUB_PROTOCOLS: readonly HubByokProfileProtocol[] = ['anthropic', 'openai', 'openai-responses'];

export function isHubByokProtocol(value: string): value is HubByokProfileProtocol {
  return (HUB_PROTOCOLS as readonly string[]).includes(value);
}

export interface HubByokProfileSheetProps {
  /** `null` → new profile. */
  profile: HubByokProfile | null;
  existingIds: string[];
  catalog: HubSettingsCatalog | null;
  /** Tail of `BYOK_API_KEY:<id>` when the secret exists. */
  keyTail: string | null | undefined;
  /** Preset protocol for a new profile (may be unsupported → disabled Save). */
  presetProtocol?: string;
  /** Resolves `false` when the write did not land (conflict / rejected); never rejects. */
  onSave: (profile: HubByokProfile) => Promise<boolean>;
  onDelete?: (profile: HubByokProfile) => Promise<boolean>;
  onManageKey: (name: string) => void;
  onClose: () => void;
}

/** F12b §5.3 · profile editor; the key itself is never typed here. */
export function HubByokProfileSheet({ profile, existingIds, catalog, keyTail, presetProtocol, onSave, onDelete, onManageKey, onClose }: HubByokProfileSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const [id, setId] = useState(profile?.id ?? '');
  const [label, setLabel] = useState(profile?.label ?? '');
  const [protocol, setProtocol] = useState<string>(profile?.protocol ?? presetProtocol ?? 'anthropic');
  const [baseUrl, setBaseUrl] = useState(profile?.baseUrl ?? '');
  const [model, setModel] = useState(profile?.model ?? '');
  const [apiVersion, setApiVersion] = useState(profile?.apiVersion ?? '');
  const [requiresApiKey, setRequiresApiKey] = useState(profile?.requiresApiKey ?? true);
  const [saving, setSaving] = useState(false);

  const editing = profile !== null;
  const idValid = isValidProfileId(id, catalog) && (editing || !existingIds.includes(id));
  const protocolOk = isHubByokProtocol(protocol);
  const canSave = idValid && label.trim().length > 0 && baseUrl.trim().length > 0 && model.trim().length > 0 && protocolOk && !saving;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave || !isHubByokProtocol(protocol)) return;
    setSaving(true);
    try {
      const ok = await onSave({
        id,
        label: label.trim(),
        protocol,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        ...(apiVersion.trim() ? { apiVersion: apiVersion.trim() } : {}),
        requiresApiKey,
      });
      if (ok) onClose();
    } catch {
      // The owner surfaces the error; the sheet stays open for a retry.
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!profile || !onDelete) return;
    setSaving(true);
    try {
      if (await onDelete(profile)) onClose();
    } catch {
      // as above
    } finally {
      setSaving(false);
    }
  };

  const dialog = (
    <Dialog as="form" className={styles.sheet} onClose={saving ? undefined : onClose} closeOnEscape={!saving} ariaLabelledBy={titleId} onSubmit={submit} data-testid="hub-byok-profile-sheet">
      <DialogHeader>
        <DialogTitle id={titleId}>{editing ? t('settings.byokProfilesEdit') : t('settings.byokProfilesNew')}</DialogTitle>
      </DialogHeader>
      <DialogBody className={styles.form}>
        <div className={styles.grid2}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('settings.byokProfileLabel')}</span>
            <Input value={label} onChange={(e) => setLabel(e.target.value)} data-testid="hub-byok-label" disabled={saving} />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('settings.byokProfileId')}</span>
            <Input value={id} onChange={(e) => setId(e.target.value.trim())} readOnly={editing} spellCheck={false} autoComplete="off" aria-invalid={id.length > 0 && !idValid} data-testid="hub-byok-id" disabled={saving} />
          </label>
        </div>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('settings.protocolAria')}</span>
          <Select value={protocol} onChange={(e) => setProtocol(e.target.value)} data-testid="hub-byok-protocol" disabled={saving}>
            {HUB_PROTOCOLS.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
            {!protocolOk ? <option value={protocol}>{protocol}</option> : null}
          </Select>
        </label>
        {!protocolOk ? <div className={styles.notice} role="alert">{t('settings.byokHubProtocolUnsupported')}</div> : null}
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('settings.baseUrl')}</span>
          <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} autoComplete="off" data-testid="hub-byok-base-url" disabled={saving} />
        </label>
        <div className={styles.grid2}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('settings.model')}</span>
            <Input value={model} onChange={(e) => setModel(e.target.value)} spellCheck={false} autoComplete="off" data-testid="hub-byok-model" disabled={saving} />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('settings.apiVersion')}</span>
            <Input value={apiVersion} onChange={(e) => setApiVersion(e.target.value)} spellCheck={false} autoComplete="off" disabled={saving} />
          </label>
        </div>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('settings.apiKey')}</span>
          <span className={styles.inline}>
            <input type="checkbox" checked={requiresApiKey} onChange={(e) => setRequiresApiKey(e.target.checked)} disabled={saving} /> {t('settings.required')}
            {editing && requiresApiKey ? (
              <>
                {' · '}
                <button type="button" className={styles.link} onClick={() => onManageKey(`BYOK_API_KEY:${profile.id}`)}>
                  {typeof keyTail === 'string'
                    ? t('settings.byokKeyManagedHint', { tail: keyTail })
                    : t('settings.byokProfilesAddKey')}
                </button>
              </>
            ) : null}
          </span>
        </label>
      </DialogBody>
      <DialogFooter className={styles.footer}>
        {editing && onDelete ? (
          <Button variant="ghost" disabled={saving} onClick={() => void remove()} data-testid="hub-byok-delete">
            {t('settings.secretDelete')}
          </Button>
        ) : null}
        <Button variant="secondary" onClick={onClose} disabled={saving}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={!canSave} data-testid="hub-byok-save">
          {saving ? t('settings.saving') : t('settings.byokSaveToHub')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
  if (typeof document === 'undefined') return dialog;
  return createPortal(dialog, document.body);
}
