import { useId, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Button,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Select,
} from '@open-design/components';
import { HUB_CREDENTIAL_FILE_TABLE, type HubCredentialFileMeta } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { UserAccountError } from '../../../providers/user-account';
import { defaultLoginPair, evaluateLoginFileSheet, utf8ByteLength } from '../../../runtime/account/login-file-sheet-state';
import { Icon } from '../../Icon';
import { LOGIN_AGENT_LABELS, formatLoginBytes, loginAgentLabel } from './LoginsTable';
import styles from './LoginFileSheet.module.css';

export interface LoginFileSheetProps {
  files: HubCredentialFileMeta[];
  host: string | null;
  onSave: (agent: string, fileKey: string, value: string) => Promise<unknown>;
  onClose: () => void;
  /** Open on a specific pair. */
  initialPair?: { agent: string; fileKey: string };
}

type HubSheetError = 'quota' | 'not_json' | 'too_large' | 'network' | 'hub' | null;

/**
 * F15b · the ONLY place a login-file value exists in the web client, between
 * paste/file-read and PUT. SecretSheet is not reused (login JSON ≤ 64 KiB).
 */
export function LoginFileSheet({ files, host, onSave, onClose, initialPair }: LoginFileSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const descId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const initial = useMemo(() => {
    const wanted = initialPair && HUB_CREDENTIAL_FILE_TABLE.find((r) => r.agent === initialPair.agent && r.fileKey === initialPair.fileKey);
    return wanted ?? defaultLoginPair(files);
  }, [files, initialPair]);
  const [agent, setAgent] = useState(initial.agent);
  const [fileKey, setFileKey] = useState(initial.fileKey);
  // The stored file is never read back into the browser, so a replace starts empty.
  const [value, setValue] = useState('');
  const [loadedSize, setLoadedSize] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [hubError, setHubError] = useState<HubSheetError>(null);

  const agents = useMemo(() => [...new Set(HUB_CREDENTIAL_FILE_TABLE.map((r) => r.agent))], []);
  const fileKeys = useMemo(() => HUB_CREDENTIAL_FILE_TABLE.filter((r) => r.agent === agent).map((r) => r.fileKey), [agent]);
  const view = evaluateLoginFileSheet(agent, fileKey, value, files);

  const onAgentChange = (next: string) => {
    setAgent(next as typeof agent);
    const first = HUB_CREDENTIAL_FILE_TABLE.find((r) => r.agent === next);
    if (first) setFileKey(first.fileKey);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!view.canSave || !view.pair || saving) return;
    setSaving(true);
    setHubError(null);
    try {
      await onSave(view.pair.agent, view.pair.fileKey, value);
      setValue('');
      setLoadedSize(null);
      onClose();
    } catch (err) {
      if (err instanceof UserAccountError) {
        const hub = typeof err.details.hubError === 'string' ? err.details.hubError : '';
        if (err.status === 409 || hub === 'credential_file_quota') setHubError('quota');
        else if (hub === 'login_file_too_large') setHubError('too_large');
        else if (hub === 'login_file_not_json') setHubError('not_json');
        else if (err.status === 0) setHubError('network');
        else setHubError('hub');
      } else setHubError('hub');
    } finally {
      setSaving(false);
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    event.preventDefault();
    const next = event.clipboardData.getData('text');
    setValue(next);
    setLoadedSize(null);
    setHubError(null);
  };

  const onPickFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const text = await file.text();
    setValue(text);
    setLoadedSize(formatLoginBytes(utf8ByteLength(text)));
    setHubError(null);
  };

  const refuseText =
    view.refuse === 'not_json' ? t('settings.loginNotJson')
      : view.refuse === 'too_large' ? t('settings.loginTooLarge')
        : null;
  const hubText =
    hubError === 'quota' ? t('settings.loginQuota')
      : hubError === 'not_json' ? t('settings.loginNotJson')
        : hubError === 'too_large' ? t('settings.loginTooLarge')
          : hubError === 'network' ? t('loginGate.daemonUnavailable')
            : hubError === 'hub' ? t('settings.accountHubUnavailable', { host: host ?? 'hub' })
              : null;
  const errorText = refuseText ?? hubText;

  const title = view.mode === 'replace'
    ? t('settings.loginReplaceTitle', { agent: loginAgentLabel(agent), fileKey })
    : t('settings.loginAddTitle');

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
      data-testid="login-file-sheet"
    >
      <DialogHeader>
        <DialogTitle id={titleId}>{title}</DialogTitle>
        <DialogDescription id={descId}>{t('settings.loginSheetHint')}</DialogDescription>
      </DialogHeader>
      <DialogBody className={styles.form}>
        <div className={styles.field}>
          <span className={styles.label}>{t('settings.loginAgent')}</span>
          <Select
            value={agent}
            onChange={(e) => onAgentChange(e.target.value)}
            disabled={saving}
            data-testid="login-file-sheet-agent"
          >
            {agents.map((id) => (
              <option key={id} value={id}>{LOGIN_AGENT_LABELS[id] ?? id}</option>
            ))}
          </Select>
        </div>
        <div className={styles.field}>
          <span className={styles.label}>{t('settings.loginFile')}</span>
          <Select
            value={fileKey}
            onChange={(e) => setFileKey(e.target.value)}
            disabled={saving}
            data-testid="login-file-sheet-file"
          >
            {fileKeys.map((key) => (
              <option key={key} value={key}>{key}</option>
            ))}
          </Select>
        </div>
        {view.mode === 'replace' && view.existingTail ? (
          <p className={styles.hint} data-testid="login-file-sheet-replace-hint">
            {t('settings.loginReplaceHint', { tail: view.existingTail })}
          </p>
        ) : null}
        <div className={styles.field}>
          <textarea
            className={styles.textarea}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setLoadedSize(null);
              setHubError(null);
            }}
            onPaste={onPaste}
            spellCheck={false}
            autoComplete="off"
            disabled={saving}
            aria-label={t('settings.loginSheetHint')}
            data-testid="login-file-sheet-value"
          />
          <div className={styles.fileRow}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={(e) => void onPickFile(e)}
              data-testid="login-file-sheet-file-input"
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={saving}
              onClick={() => fileInputRef.current?.click()}
              data-testid="login-file-sheet-choose"
            >
              {t('settings.loginChooseFile')}
            </Button>
            {loadedSize ? <span className={styles.loaded} data-testid="login-file-sheet-loaded">{t('settings.loginLoaded', { size: loadedSize })}</span> : null}
          </div>
        </div>
        {view.presentWarn && view.canSave ? (
          <div className={styles.notice} role="status" data-testid="login-file-sheet-present-warn">
            <Icon name="alert-triangle" size={14} />
            <span>{t('settings.loginPresentWarn', { agent: loginAgentLabel(agent) })}</span>
          </div>
        ) : null}
        {errorText ? (
          <div className={styles.notice} role="alert" data-testid="login-file-sheet-error">
            <Icon name="alert-triangle" size={14} />
            <span>{errorText}</span>
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter className={styles.footer}>
        <Button variant="secondary" onClick={onClose} disabled={saving}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" variant="primary" disabled={!view.canSave || saving} data-testid="login-file-sheet-save">
          {saving ? <Icon name="spinner" size={13} /> : null}{' '}
          {saving ? t('settings.saving') : view.mode === 'replace' ? t('settings.loginReplace') : t('settings.loginSave')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
  if (typeof document === 'undefined') return dialog;
  return createPortal(dialog, document.body);
}
