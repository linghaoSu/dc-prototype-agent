import { useEffect, useId, useMemo, useState } from 'react';
import { Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input } from '@open-design/components';
import type { ProviderAgent, ProviderCatalogModel, ProviderModelMappingResponse } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { getModelMapping, getProviderModels, putModelMapping } from '../../../providers/credentials';
import { announceCredentialsChanged, runnerLabel } from '../../../runtime/credentials/credential-view';
import { buildMappingPayload, mappingSlots, slotLabelKey } from '../../../runtime/credentials/model-mapping-form';
import { Icon } from '../../Icon';
import styles from './Credentials.module.css';

export interface ModelMappingDialogProps {
  bindingId: string;
  runner: ProviderAgent;
  credentialId: string;
  credentialName: string;
  onClose: () => void;
}

/**
 * P3 · model mapping of one Runner binding (Copilot / custom provider). One
 * row per slot (Codex: model; Claude: main / haiku / sonnet / opus), each
 * pickable from the credential's catalog or typed by hand; an empty slot
 * keeps the suggestion shown. While a save is in flight the window cannot be
 * closed (ci-agent parity), and a catalog warning from the PUT stays visible.
 */
export function ModelMappingDialog({ bindingId, runner, credentialId, credentialName, onClose }: ModelMappingDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const listId = useId();
  const [current, setCurrent] = useState<ProviderModelMappingResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<ProviderCatalogModel[] | null>(null);
  const [catalogError, setCatalogError] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getModelMapping(bindingId).then(
      (res) => {
        if (cancelled) return;
        setCurrent(res);
        setValues(res.mapping ?? {});
      },
      (err: unknown) => { if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err)); },
    );
    getProviderModels(credentialId).then(
      (res) => { if (!cancelled) setCatalog(res.models); },
      () => { if (!cancelled) setCatalogError(true); },
    );
    return () => { cancelled = true; };
  }, [bindingId, credentialId]);

  const suggested = current?.suggested ?? {};
  const readOnly = current?.canEdit === false;
  const payload = useMemo(() => buildMappingPayload(runner, values, suggested), [runner, values, suggested]);

  const save = async () => {
    if (!payload.mapping || saving || readOnly) return;
    setSaving(true);
    setSaveError(null);
    setWarning(null);
    setSaved(false);
    try {
      const res = await putModelMapping(bindingId, runner, payload.mapping);
      setCurrent(res);
      setWarning(res.warning);
      setSaved(true);
      announceCredentialsChanged();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      className={styles.sheet}
      onClose={saving ? undefined : onClose}
      closeOnEscape={!saving}
      closeOnBackdrop={!saving}
      ariaLabelledBy={titleId}
      data-testid="model-mapping-dialog"
    >
      <DialogHeader>
        <DialogTitle id={titleId}>{t('credentials.mapping.title', { runner: runnerLabel(runner) })}</DialogTitle>
        <DialogDescription>{t('credentials.mapping.hint', { name: credentialName })}</DialogDescription>
      </DialogHeader>
      <DialogBody className={styles.form}>
        {loadError ? (
          <div className={styles.notice} role="alert"><Icon name="alert-triangle" size={14} /><span>{t('credentials.loadFailed')} {loadError}</span></div>
        ) : current === null ? (
          <p className={styles.hint}><Icon name="spinner" size={12} /> {t('credentials.loading')}</p>
        ) : (
          <>
            {catalog ? (
              <datalist id={listId}>
                {catalog.map((m) => <option key={m.id} value={m.id}>{m.name ?? m.id}</option>)}
              </datalist>
            ) : null}
            {catalogError ? <p className={styles.hint} data-testid="model-mapping-catalog-unavailable">{t('credentials.mapping.catalogUnavailable')}</p> : null}
            {mappingSlots(runner).map((slot) => (
              <label key={slot} className={styles.slot} data-testid="model-mapping-slot" data-slot={slot}>
                <span className={styles.label}>{t(slotLabelKey(slot))}</span>
                <Input
                  value={values[slot] ?? ''}
                  placeholder={suggested[slot] ?? ''}
                  list={catalog ? listId : undefined}
                  disabled={saving || readOnly}
                  aria-invalid={payload.invalid.includes(slot) && (values[slot] ?? '').length > 0 ? true : undefined}
                  onChange={(e) => {
                    setSaved(false);
                    setValues((prev) => ({ ...prev, [slot]: e.target.value }));
                  }}
                  data-testid={`model-mapping-input-${slot}`}
                />
                <span className={styles.slotHint}>
                  {suggested[slot] ? <>{t('credentials.mapping.suggested')} <code>{suggested[slot]}</code></> : null}
                  {current.effective[slot] ? <> · {t('credentials.mapping.effective')} <code>{current.effective[slot]}</code></> : null}
                </span>
              </label>
            ))}
            {readOnly ? <p className={styles.hint} data-testid="model-mapping-readonly">{t('credentials.mapping.readOnly')}</p> : null}
            {payload.invalid.length > 0 && Object.values(values).some((v) => v.trim()) ? (
              <div className={styles.notice} role="alert"><Icon name="alert-triangle" size={14} /><span>{t('credentials.mapping.invalid')}</span></div>
            ) : null}
            {warning ? (
              <div className={styles.notice} role="status" data-testid="model-mapping-warning"><Icon name="alert-triangle" size={14} /><span>{warning}</span></div>
            ) : null}
            {saved && !warning ? (
              <div className={`${styles.notice} ${styles.success}`} role="status" data-testid="model-mapping-saved"><Icon name="check" size={14} /><span>{t('credentials.mapping.saved')}</span></div>
            ) : null}
            {saveError ? (
              <div className={styles.notice} role="alert" data-testid="model-mapping-error"><Icon name="alert-triangle" size={14} /><span>{t('credentials.saveFailed', { message: saveError })}</span></div>
            ) : null}
          </>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} disabled={saving} data-testid="model-mapping-close">{t('common.close')}</Button>
        <Button variant="primary" onClick={() => void save()} disabled={saving || readOnly || current === null || payload.mapping === null} data-testid="model-mapping-save">
          {saving ? <Icon name="spinner" size={13} /> : null} {saving ? t('settings.saving') : t('common.save')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
