import { useState } from 'react';
import type { ChangeEvent } from 'react';
import { Button } from '@open-design/components';
import { parseMaskedCredentialPlaceholder } from '@open-design/contracts';

import { useI18n } from '../../i18n';
import styles from './CliEnvSecretField.module.css';

export interface CliEnvSecretFieldProps {
  /** Current value in the settings draft: '', plaintext, or an `od:masked:<tail>` placeholder. */
  value: string;
  /** Visible field label; also the input's accessible name. */
  label: string;
  placeholder?: string;
  onChange: (next: string) => void;
  inputTestId?: string;
}

/**
 * Password field for a Local CLI credential (F10a).
 *
 * The daemon never sends a stored credential back in plaintext — it sends
 * `od:masked:<tail>`. This field therefore has three shapes, derived purely
 * from `value` and a local `editing` flag:
 *
 * 1. `value` is a placeholder and the user is not editing → a "configured ·
 *    ends in <tail>" row with Replace and Clear. The placeholder itself is
 *    never rendered, so a copy-paste of the DOM cannot smuggle it anywhere.
 * 2. editing → an EMPTY password input. It starts empty on purpose: typing
 *    after the placeholder would produce `od:masked:k9Qzsk-new`, which the
 *    strict parser treats as a brand-new key — harmless, but not what the
 *    user meant. Each keystroke flows into the draft so autosave persists
 *    the plaintext; the daemon then stores it and answers with a fresh
 *    placeholder on the next load.
 * 3. anything else ('' or plaintext the user typed this session) → a plain
 *    password input, exactly as before this field existed.
 *
 * Clearing is only ever the explicit Clear button. Backspacing the editing
 * input to empty restores the placeholder ("keep what you have") rather than
 * emitting '' — otherwise a hesitant user would clear a stored key by
 * deleting a half-typed replacement, and autosave would ship that clear
 * before they pressed Cancel.
 *
 * Cancel is NOT an undo. Autosave flushes the draft ~400 ms after the first
 * keystroke, so by the time the user reaches for Cancel the daemon may already
 * hold the replacement; emitting the OLD placeholder then would make the row
 * claim a tail the daemon no longer has. So: with an empty draft, Cancel just
 * leaves editing (nothing was emitted). Once a draft exists the button reads
 * "Done" and only leaves editing — `value` stays whatever the draft made it,
 * and the next daemon round-trip replaces it with the fresh placeholder.
 */
export function CliEnvSecretField({
  value,
  label,
  placeholder,
  onChange,
  inputTestId = 'cli-env-secret-input',
}: CliEnvSecretFieldProps) {
  const { t } = useI18n();
  const parsed = parseMaskedCredentialPlaceholder(value);
  // The placeholder that was configured when the user pressed Replace. Kept
  // locally because `value` becomes the typed plaintext while editing, and
  // backspacing the draft to empty has to put that placeholder back.
  const [editingFrom, setEditingFrom] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  if (editingFrom !== null) {
    const handleDraft = (event: ChangeEvent<HTMLInputElement>) => {
      const next = event.target.value;
      setDraft(next);
      onChange(next.trim() ? next : editingFrom);
    };
    const handleLeaveEditing = () => {
      setDraft('');
      setEditingFrom(null);
    };
    const dirty = draft.trim() !== '';
    return (
      <div className={styles.editing}>
        <input
          type="password"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-label={label}
          placeholder={placeholder}
          value={draft}
          data-testid={inputTestId}
          onChange={handleDraft}
        />
        <Button size="sm" variant="ghost" onClick={handleLeaveEditing}>
          {dirty ? t('settings.cliEnvSecretDone') : t('settings.cliEnvSecretCancel')}
        </Button>
      </div>
    );
  }

  if (parsed) {
    return (
      <div className={styles.configured} data-testid="cli-env-secret-configured">
        <span className={styles.status}>
          {parsed.tail
            ? t('settings.cliEnvSecretConfigured', { tail: parsed.tail })
            : t('settings.cliEnvSecretConfiguredNoTail')}
        </span>
        <Button size="sm" variant="secondary" onClick={() => setEditingFrom(value)}>
          {t('settings.cliEnvSecretReplace')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onChange('')}>
          {t('settings.cliEnvSecretClear')}
        </Button>
      </div>
    );
  }

  return (
    <input
      type="password"
      autoComplete="off"
      spellCheck={false}
      aria-label={label}
      placeholder={placeholder}
      value={value}
      data-testid={inputTestId}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
