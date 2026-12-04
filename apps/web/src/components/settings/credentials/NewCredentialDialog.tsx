import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type FormEvent, type KeyboardEvent } from 'react';
import { Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Textarea } from '@open-design/components';
import {
  CUSTOM_PROVIDER_METHODS,
  CUSTOM_PROVIDER_RUNNERS,
  LOGIN_FILE_MAX_BYTES,
  loginFilePresent,
  type CredentialRunner,
  type CustomProviderMethod,
  type CustomProviderTestResponse,
} from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { Dict } from '../../../i18n/types';
import {
  createCredential,
  pollCopilotDeviceFlow,
  saveCustomProvider,
  startCopilotDeviceFlow,
  testCustomProvider,
} from '../../../providers/credentials';
import {
  abortableSleep,
  runCopilotDeviceFlow,
  type CopilotFlowState,
} from '../../../runtime/credentials/copilot-device-flow';
import {
  announceCredentialsChanged,
  API_KEY_ENV_NAMES,
  API_KEY_RUNNERS,
  apiKeyProblem,
  endpointProblem,
  LOGIN_JSON_RUNNERS,
  runnerLabel,
} from '../../../runtime/credentials/credential-view';
import { utf8ByteLength } from '../../../runtime/account/login-file-sheet-state';
import { Icon } from '../../Icon';
import { SettingsSelect } from '../SettingsSelect';
import styles from './Credentials.module.css';

export type CredentialSource = 'api-key' | 'login-json' | 'copilot' | 'custom';

const SOURCES: ReadonlyArray<{ id: CredentialSource; title: keyof Dict; body: keyof Dict }> = [
  { id: 'api-key', title: 'credentials.source.apiKey', body: 'credentials.source.apiKeyBody' },
  { id: 'login-json', title: 'credentials.source.loginJson', body: 'credentials.source.loginJsonBody' },
  { id: 'copilot', title: 'credentials.source.copilot', body: 'credentials.source.copilotBody' },
  { id: 'custom', title: 'credentials.source.custom', body: 'credentials.source.customBody' },
];

const METHOD_KEYS: Record<CustomProviderMethod, keyof Dict> = {
  'openai-responses': 'credentials.custom.method.openaiResponses',
  'openai-chat': 'credentials.custom.method.openaiChat',
  'anthropic-messages': 'credentials.custom.method.anthropicMessages',
};

/** Keys that never insert text: navigation, deletion, and shortcuts (paste is Cmd/Ctrl+V). */
const PASS_THROUGH_KEYS = new Set(['Backspace', 'Delete', 'Tab', 'Enter', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

/**
 * Secret inputs are paste-only (ci-agent parity): typing a key by hand is how
 * stray whitespace and look-alike characters get in. Shortcuts, deletion and
 * navigation still work; a printable keystroke is swallowed and the hint says
 * to paste instead.
 */
function usePasteOnly(setValue: (value: string) => void) {
  const [typed, setTyped] = useState(false);
  return {
    typed,
    props: {
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.metaKey || event.ctrlKey || event.altKey || PASS_THROUGH_KEYS.has(event.key)) return;
        if (event.key.length === 1) {
          event.preventDefault();
          setTyped(true);
        }
      },
      onPaste: (event: ClipboardEvent<HTMLInputElement>) => {
        event.preventDefault();
        setValue(event.clipboardData.getData('text').trim());
        setTyped(false);
      },
      onChange: (event: ChangeEvent<HTMLInputElement>) => setValue(event.target.value),
      autoComplete: 'off',
      spellCheck: false,
      type: 'password' as const,
    },
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface NewCredentialDialogProps {
  onClose: () => void;
  /** Start on a source (skips the picker). */
  initialSource?: CredentialSource;
}

/**
 * P3 · "New credential": pick a source first (API key, login file, GitHub
 * Copilot, custom provider), then its form. Every path ends in a P1
 * credential owned by the caller; binding it is a separate step on the
 * project / workspace / system Runner rows.
 */
export function NewCredentialDialog({ onClose, initialSource }: NewCredentialDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const [source, setSource] = useState<CredentialSource | null>(initialSource ?? null);
  // A form that is mid-request (or a device flow that is polling) must not be dismissed by accident.
  const [locked, setLocked] = useState(false);

  const close = locked ? undefined : onClose;
  return (
    <Dialog className={styles.sheet} onClose={close} closeOnEscape={!locked} closeOnBackdrop={!locked} ariaLabelledBy={titleId} data-testid="new-credential-dialog">
      <DialogHeader>
        <DialogTitle id={titleId}>{source ? t(SOURCES.find((s) => s.id === source)!.title) : t('credentials.new')}</DialogTitle>
        <DialogDescription>{source ? t('credentials.newHintSource') : t('credentials.newHint')}</DialogDescription>
      </DialogHeader>
      {source === null ? (
        <>
          <DialogBody>
            <div className={styles.sources} role="list">
              {SOURCES.map((s) => (
                <button key={s.id} type="button" role="listitem" className={styles.source} onClick={() => setSource(s.id)} data-testid={`new-credential-source-${s.id}`}>
                  <span className={styles.sourceTitle}>{t(s.title)}</span>
                  <span className={styles.sourceBody}>{t(s.body)}</span>
                </button>
              ))}
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={onClose}>{t('common.cancel')}</Button>
          </DialogFooter>
        </>
      ) : source === 'api-key' ? (
        <ApiKeyForm onBack={() => setSource(null)} onDone={onClose} setLocked={setLocked} />
      ) : source === 'login-json' ? (
        <LoginJsonForm onBack={() => setSource(null)} onDone={onClose} setLocked={setLocked} />
      ) : source === 'copilot' ? (
        <CopilotForm onBack={() => setSource(null)} onDone={onClose} setLocked={setLocked} />
      ) : (
        <CustomProviderForm onBack={() => setSource(null)} onDone={onClose} setLocked={setLocked} />
      )}
    </Dialog>
  );
}

interface FormProps {
  onBack: () => void;
  onDone: () => void;
  setLocked: (locked: boolean) => void;
}

function Footer({ onBack, busy, canSubmit, submitLabel, submitTestId }: { onBack: () => void; busy: boolean; canSubmit: boolean; submitLabel: string; submitTestId: string }) {
  const { t } = useI18n();
  return (
    <DialogFooter>
      <Button variant="secondary" onClick={onBack} disabled={busy} data-testid="new-credential-back">{t('credentials.back')}</Button>
      <Button type="submit" variant="primary" disabled={!canSubmit || busy} data-testid={submitTestId}>
        {busy ? <Icon name="spinner" size={13} /> : null} {busy ? t('settings.saving') : submitLabel}
      </Button>
    </DialogFooter>
  );
}

function Notice({ text, tone = 'warn', testId }: { text: string; tone?: 'warn' | 'success'; testId?: string }) {
  return (
    <div className={`${styles.notice}${tone === 'success' ? ` ${styles.success}` : ''}`} role={tone === 'warn' ? 'alert' : 'status'} data-testid={testId}>
      <Icon name={tone === 'success' ? 'check' : 'alert-triangle'} size={14} />
      <span>{text}</span>
    </div>
  );
}

// ---- API key ------------------------------------------------------------------------------

function ApiKeyForm({ onBack, onDone, setLocked }: FormProps) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [runner, setRunner] = useState<CredentialRunner>(API_KEY_RUNNERS[0] ?? 'codex');
  const envNames = API_KEY_ENV_NAMES[runner] ?? [];
  const [envName, setEnvName] = useState(envNames[0] ?? '');
  const [value, setValue] = useState('');
  const paste = usePasteOnly(setValue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = apiKeyProblem(value);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (problem || !name.trim() || busy) return;
    setBusy(true);
    setLocked(true);
    setError(null);
    try {
      await createCredential({ name: name.trim(), kind: 'native-api-key', agents: [runner], envName, secret: value });
      setValue('');
      announceCredentialsChanged();
      setLocked(false);
      onDone();
    } catch (err) {
      setError(errorText(err));
      setLocked(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className={styles.formShell} onSubmit={submit} data-testid="new-credential-api-key">
      <DialogBody className={styles.form}>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.field.name')}</span>
          <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} disabled={busy} data-testid="new-credential-name" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.field.runner')}</span>
          <SettingsSelect
            ariaLabel={t('credentials.field.runner')}
            value={runner}
            onChange={(value) => {
              const next = value as CredentialRunner;
              setRunner(next);
              setEnvName(API_KEY_ENV_NAMES[next]?.[0] ?? '');
            }}
            disabled={busy}
            testId="new-credential-runner"
            options={API_KEY_RUNNERS.map((value) => ({ value, label: runnerLabel(value) }))}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.field.envName')}</span>
          <SettingsSelect
            ariaLabel={t('credentials.field.envName')}
            value={envName}
            onChange={setEnvName}
            disabled={busy}
            testId="new-credential-env"
            options={envNames.map((value) => ({ value, label: value }))}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.field.apiKey')}</span>
          <Input value={value} disabled={busy} placeholder={t('credentials.pastePlaceholder')} {...paste.props} data-testid="new-credential-secret" />
          <span className={styles.hint}>{paste.typed ? t('credentials.pasteOnly') : t('credentials.apiKeyHint')}</span>
        </label>
        {problem === 'whitespace' ? <Notice text={t('credentials.apiKeyWhitespace')} /> : null}
        {error ? <Notice text={t('credentials.saveFailed', { message: error })} testId="new-credential-error" /> : null}
      </DialogBody>
      <Footer onBack={onBack} busy={busy} canSubmit={!problem && name.trim().length > 0} submitLabel={t('credentials.save')} submitTestId="new-credential-save" />
    </form>
  );
}

// ---- login file JSON (F15 sheet grammar) ---------------------------------------------------

function LoginJsonForm({ onBack, onDone, setLocked }: FormProps) {
  const { t } = useI18n();
  const fileRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [runner, setRunner] = useState<CredentialRunner>(LOGIN_JSON_RUNNERS[0]?.runner ?? 'codex');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileKey = LOGIN_JSON_RUNNERS.find((r) => r.runner === runner)?.fileKey ?? '';

  const parsed = useMemo(() => {
    if (!value.trim()) return { refuse: 'empty' as const, json: null };
    if (utf8ByteLength(value) > LOGIN_FILE_MAX_BYTES) return { refuse: 'too_large' as const, json: null };
    try {
      return { refuse: null, json: JSON.parse(value) as unknown };
    } catch {
      return { refuse: 'not_json' as const, json: null };
    }
  }, [value]);
  const presentWarn = parsed.refuse === null && !loginFilePresent(runner, fileKey, parsed.json);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (parsed.refuse || !name.trim() || busy) return;
    setBusy(true);
    setLocked(true);
    setError(null);
    try {
      await createCredential({ name: name.trim(), kind: 'native-login-json', agents: [runner], secret: value });
      setValue('');
      announceCredentialsChanged();
      setLocked(false);
      onDone();
    } catch (err) {
      setError(errorText(err));
      setLocked(false);
    } finally {
      setBusy(false);
    }
  };

  const onPickFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) setValue(await file.text());
  };

  return (
    <form className={styles.formShell} onSubmit={submit} data-testid="new-credential-login-json">
      <DialogBody className={styles.form}>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.field.name')}</span>
          <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} disabled={busy} data-testid="new-credential-name" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.field.runner')}</span>
          <SettingsSelect
            ariaLabel={t('credentials.field.runner')}
            value={runner}
            onChange={(value) => setRunner(value as CredentialRunner)}
            disabled={busy}
            testId="new-credential-runner"
            options={LOGIN_JSON_RUNNERS.map(({ runner, fileKey }) => ({ value: runner, label: `${runnerLabel(runner)} · ${fileKey}` }))}
          />
        </label>
        <div className={styles.field}>
          <span className={styles.label}>{t('credentials.field.loginFile', { fileKey })}</span>
          <Textarea
            className={styles.textarea}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            aria-label={t('credentials.field.loginFile', { fileKey })}
            data-testid="new-credential-login-value"
          />
          <div className={styles.fileRow}>
            <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => void onPickFile(e)} />
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => fileRef.current?.click()}>{t('settings.loginChooseFile')}</Button>
            <span className={styles.hint}>{t('credentials.loginJsonHint')}</span>
          </div>
        </div>
        {parsed.refuse === 'not_json' ? <Notice text={t('settings.loginNotJson')} /> : null}
        {parsed.refuse === 'too_large' ? <Notice text={t('settings.loginTooLarge')} /> : null}
        {presentWarn ? <Notice text={t('settings.loginPresentWarn', { agent: runnerLabel(runner) })} /> : null}
        {error ? <Notice text={t('credentials.saveFailed', { message: error })} testId="new-credential-error" /> : null}
      </DialogBody>
      <Footer onBack={onBack} busy={busy} canSubmit={parsed.refuse === null && name.trim().length > 0} submitLabel={t('credentials.save')} submitTestId="new-credential-save" />
    </form>
  );
}

// ---- GitHub Copilot (device code) ----------------------------------------------------------

function CopilotForm({ onBack, onDone, setLocked }: FormProps) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [state, setState] = useState<CopilotFlowState>({ phase: 'idle' });
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);
  const running = state.phase === 'starting' || state.phase === 'waiting';
  useEffect(() => {
    setLocked(running);
  }, [running, setLocked]);

  const connect = () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setCopied(false);
    const label = name.trim() || undefined;
    void runCopilotDeviceFlow({
      start: startCopilotDeviceFlow,
      poll: (flowId) => pollCopilotDeviceFlow(flowId, label),
      sleep: abortableSleep,
      now: () => Date.now(),
      signal: controller.signal,
      onState: (next) => {
        setState(next);
        if (next.phase === 'authorized') announceCredentialsChanged();
      },
    });
  };
  const cancel = () => {
    abortRef.current?.abort();
    setState({ phase: 'idle' });
  };

  const copy = async (code: string) => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className={styles.formShell} data-testid="new-credential-copilot" data-phase={state.phase}>
      <DialogBody className={styles.form}>
        {state.phase === 'idle' || state.phase === 'error' || state.phase === 'expired' || state.phase === 'denied' ? (
          <>
            <label className={styles.field}>
              <span className={styles.label}>{t('credentials.field.nameOptional')}</span>
              <Input value={name} maxLength={80} placeholder="GitHub Copilot" onChange={(e) => setName(e.target.value)} data-testid="new-credential-name" />
            </label>
            <p className={styles.hint}>{t('credentials.copilot.intro')}</p>
          </>
        ) : null}
        {state.phase === 'starting' ? <p className={styles.waiting}><Icon name="spinner" size={12} /> {t('credentials.copilot.starting')}</p> : null}
        {state.phase === 'waiting' ? (
          <div className={styles.deviceCode} data-testid="copilot-device-code">
            <span className={styles.hint}>{t('credentials.copilot.enterCode')}</span>
            <span className={styles.userCode} data-testid="copilot-user-code">{state.userCode}</span>
            <div className={styles.deviceActions}>
              <Button type="button" size="sm" variant="secondary" onClick={() => void copy(state.userCode)} data-testid="copilot-copy-code">
                <Icon name={copied ? 'check' : 'copy'} size={12} /> {copied ? t('credentials.copilot.copied') : t('credentials.copilot.copy')}
              </Button>
              <Button type="button" size="sm" variant="primary" onClick={() => window.open(state.verificationUri, '_blank', 'noopener,noreferrer')} data-testid="copilot-open-github">
                <Icon name="external-link" size={12} /> {t('credentials.copilot.openGitHub')}
              </Button>
            </div>
            <span className={styles.waiting} data-testid="copilot-waiting"><Icon name="spinner" size={12} /> {t('credentials.copilot.waiting')}</span>
          </div>
        ) : null}
        {state.phase === 'authorized' ? (
          <Notice
            tone="success"
            text={t('credentials.copilot.authorized', { name: state.credential.name })}
            testId="copilot-authorized"
          />
        ) : null}
        {state.phase === 'authorized' ? <p className={styles.hint} data-testid="copilot-needs-mapping">{t('credentials.copilot.needsMapping')}</p> : null}
        {state.phase === 'expired' ? <Notice text={t('credentials.copilot.expired')} testId="copilot-expired" /> : null}
        {state.phase === 'denied' ? <Notice text={t('credentials.copilot.denied')} testId="copilot-denied" /> : null}
        {state.phase === 'error' ? <Notice text={t('credentials.saveFailed', { message: state.message })} testId="copilot-error" /> : null}
      </DialogBody>
      <DialogFooter>
        {state.phase === 'authorized' ? (
          <Button variant="primary" onClick={onDone} data-testid="copilot-done">{t('credentials.done')}</Button>
        ) : running ? (
          <Button variant="secondary" onClick={cancel} data-testid="copilot-cancel">{t('common.cancel')}</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onBack} data-testid="new-credential-back">{t('credentials.back')}</Button>
            <Button variant="primary" onClick={connect} data-testid="copilot-connect">
              <Icon name="github" size={13} /> {state.phase === 'idle' ? t('credentials.copilot.connect') : t('credentials.copilot.restart')}
            </Button>
          </>
        )}
      </DialogFooter>
    </div>
  );
}

// ---- custom provider -----------------------------------------------------------------------

function CustomProviderForm({ onBack, onDone, setLocked }: FormProps) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [method, setMethod] = useState<CustomProviderMethod>('openai-responses');
  const [endpoint, setEndpoint] = useState('');
  const [apiKey, setApiKey] = useState('');
  const paste = usePasteOnly(setApiKey);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [tested, setTested] = useState<CustomProviderTestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runners = CUSTOM_PROVIDER_RUNNERS[method];
  const invalid = apiKeyProblem(apiKey) !== null || endpointProblem(endpoint) !== null || runners.length === 0;
  const input = () => ({ method, endpoint: endpoint.trim(), apiKey });

  // Any edit invalidates a previous test result.
  useEffect(() => setTested(null), [method, endpoint, apiKey]);

  const test = async () => {
    if (invalid || busy) return;
    setBusy('test');
    setError(null);
    try {
      setTested(await testCustomProvider(input()));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (invalid || busy) return;
    setBusy('save');
    setLocked(true);
    setError(null);
    try {
      await saveCustomProvider({ ...input(), ...(name.trim() ? { name: name.trim() } : {}) });
      setApiKey('');
      announceCredentialsChanged();
      setLocked(false);
      onDone();
    } catch (err) {
      setError(errorText(err));
      setLocked(false);
    } finally {
      setBusy(null);
    }
  };

  return (
    <form className={styles.formShell} onSubmit={submit} data-testid="new-credential-custom">
      <DialogBody className={styles.form}>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.field.nameOptional')}</span>
          <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} disabled={busy !== null} data-testid="new-credential-name" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.custom.method')}</span>
          <SettingsSelect
            ariaLabel={t('credentials.custom.method')}
            value={method}
            onChange={(value) => setMethod(value as CustomProviderMethod)}
            disabled={busy !== null}
            testId="new-credential-method"
            options={CUSTOM_PROVIDER_METHODS.map((value) => ({
              value,
              label: `${t(METHOD_KEYS[value])} — ${CUSTOM_PROVIDER_RUNNERS[value].length > 0 ? CUSTOM_PROVIDER_RUNNERS[value].map(runnerLabel).join(' / ') : t('credentials.custom.noRunner')}`,
            }))}
          />
          {runners.length === 0 ? <span className={styles.hint}>{t('credentials.custom.chatUnsupported')}</span> : null}
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.custom.endpoint')}</span>
          <Input value={endpoint} placeholder="https://gateway.example.com/v1" onChange={(e) => setEndpoint(e.target.value)} disabled={busy !== null} data-testid="new-credential-endpoint" />
          <span className={styles.hint}>{t('credentials.custom.endpointHint')}</span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('credentials.field.apiKey')}</span>
          <Input value={apiKey} disabled={busy !== null} placeholder={t('credentials.pastePlaceholder')} {...paste.props} data-testid="new-credential-secret" />
          {paste.typed ? <span className={styles.hint}>{t('credentials.pasteOnly')}</span> : null}
        </label>
        {tested ? (
          tested.ok ? (
            <div className={styles.field} data-testid="custom-test-ok">
              <Notice tone="success" text={t('credentials.custom.testOk', { count: tested.models.length })} />
              {tested.models.length > 0 ? (
                <ul className={styles.models}>{tested.models.slice(0, 50).map((m) => <li key={m.id}>{m.id}</li>)}</ul>
              ) : null}
            </div>
          ) : (
            <Notice text={t('credentials.custom.testFailed', { message: tested.error ?? '' })} testId="custom-test-failed" />
          )
        ) : null}
        {error ? <Notice text={t('credentials.saveFailed', { message: error })} testId="new-credential-error" /> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onBack} disabled={busy !== null} data-testid="new-credential-back">{t('credentials.back')}</Button>
        <Button variant="secondary" onClick={() => void test()} disabled={invalid || busy !== null} data-testid="custom-test">
          {busy === 'test' ? <Icon name="spinner" size={13} /> : null} {t('credentials.custom.test')}
        </Button>
        <Button type="submit" variant="primary" disabled={invalid || busy !== null} data-testid="new-credential-save">
          {busy === 'save' ? <Icon name="spinner" size={13} /> : null} {busy === 'save' ? t('settings.saving') : t('credentials.save')}
        </Button>
      </DialogFooter>
    </form>
  );
}
