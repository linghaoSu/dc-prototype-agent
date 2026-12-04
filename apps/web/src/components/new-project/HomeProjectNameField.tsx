// Home hero project name. Sits in the composer row beside "Save to": shows the
// name the new project will get, automatic by default, and only becomes a field
// when the user asks to name it. A typed name is final (`nameSource: 'user'`);
// clearing it hands naming back to the prompt.

import { useRef, useState } from 'react';
import { Input } from '@open-design/components';

import { useI18n } from '../../i18n';
import { Icon } from '../Icon';
import styles from './HomeProjectNameField.module.css';

export interface HomeProjectNameFieldProps {
  /** The user's name; null = derived from the request. */
  value: string | null;
  onChange: (name: string | null) => void;
  /** What the project will be called if the user names nothing. */
  derivedName: string;
}

export function HomeProjectNameField({ value, onChange, derivedName }: HomeProjectNameFieldProps) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  // The field edits a local draft; the trimmed name reaches the composer only
  // when the user finishes (blur / Enter), so typing never rewrites the field
  // under the caret. Escape drops the draft.
  const [draft, setDraft] = useState('');
  // A blur that arrives as the field unmounts (after Escape) must not commit.
  const editingRef = useRef(false);
  const typed = value?.trim() ?? '';
  const startEditing = () => {
    setDraft(value ?? '');
    editingRef.current = true;
    setEditing(true);
  };
  const finish = (commitDraft: boolean) => {
    if (!editingRef.current) return;
    editingRef.current = false;
    if (commitDraft) {
      const name = draft.trim();
      onChange(name ? name : null);
    }
    setEditing(false);
  };

  if (editing) {
    return (
      <span className={styles.wrap} data-testid="home-project-name">
        <Icon name="pencil" size={16} className={styles.icon} />
        <Input
          className={styles.input}
          data-testid="home-project-name-input"
          aria-label={t('homeProjectName.label')}
          value={draft}
          placeholder={derivedName || t('homeProjectName.automatic')}
          maxLength={120}
          spellCheck={false}
          autoComplete="off"
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => finish(true)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === 'Escape') {
              event.preventDefault();
              finish(event.key === 'Enter');
            }
          }}
        />
      </span>
    );
  }

  return (
    <span className={styles.wrap} data-testid="home-project-name">
      <button
        type="button"
        className={styles.trigger}
        data-testid="home-project-name-trigger"
        title={t('homeProjectName.hint')}
        onClick={startEditing}
      >
        <Icon name="pencil" size={16} className={styles.icon} />
        <span className={styles.label}>{t('homeProjectName.label')}</span>
        <span className={typed ? styles.value : styles.automatic}>
          {typed || t('homeProjectName.automatic')}
        </span>
      </button>
      {typed ? (
        <button
          type="button"
          className={styles.reset}
          data-testid="home-project-name-reset"
          aria-label={t('homeProjectName.reset')}
          title={t('homeProjectName.reset')}
          onClick={() => onChange(null)}
        >
          <Icon name="close" size={12} />
        </button>
      ) : null}
    </span>
  );
}
