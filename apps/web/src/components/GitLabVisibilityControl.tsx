// F16b — the repository visibility of a GitLab-backed project or design
// system. GitLab owns the value: this control only shows what the daemon last
// read from GitLab and, for someone with write authority, asks the daemon to
// write a new value with the requester's own GitLab token. GitLab still
// decides (Maintainer role, namespace cap, instance policy); its refusal is
// shown verbatim-ish under the control. Widening visibility needs an explicit
// confirm dialog that says who will be able to see the files: Internal opens
// them to everyone signed in to GitLab, Public to anyone with the link.
// Narrowing to Private applies directly.

import { useCallback, useId, useRef, useState } from 'react';
import {
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@open-design/components';
import type { GitLabVisibility } from '@open-design/contracts';

import { useDismissOnOutsideInteraction } from '../hooks/useDismissOnOutsideInteraction';
import { useI18n } from '../i18n';
import { Icon, type IconName } from './Icon';
import styles from './GitLabVisibilityControl.module.css';

const OPTIONS: ReadonlyArray<{ value: GitLabVisibility; icon: IconName }> = [
  { value: 'private', icon: 'lock' },
  { value: 'internal', icon: 'users' },
  { value: 'public', icon: 'globe' },
];

/** The error shape the GitLab providers throw (`ProjectGitLabRequestError`). */
interface VisibilityRequestError { status?: number; code?: string; message?: string }

export interface GitLabVisibilityControlProps {
  /** GitLab's last reported value; null while the repository does not exist yet (renders nothing). */
  visibility: GitLabVisibility | null;
  /** Write authority in Design Loom. GitLab may still refuse. */
  canEdit: boolean;
  /** Performs the write; resolves once the daemon has persisted GitLab's answer. */
  onChange?: (next: GitLabVisibility) => Promise<void>;
  testId?: string;
}

export function GitLabVisibilityControl({ visibility, canEdit, onChange, testId = 'gitlab-visibility' }: GitLabVisibilityControlProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [pendingWiden, setPendingWiden] = useState<'internal' | 'public' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  const confirmTitleId = useId();
  const close = useCallback(() => { setOpen(false); }, []);
  useDismissOnOutsideInteraction(open, rootRef, close);

  const describeError = useCallback((err: unknown): string => {
    const e = (err ?? {}) as VisibilityRequestError;
    const message = typeof e.message === 'string' ? e.message.replace(/^GitLab:\s*/u, '') : String(err);
    if (e.code === 'GITLAB_VISIBILITY_FORBIDDEN' || e.code === 'GITLAB_MAINTAINER_REQUIRED') return t('gitlabVisibility.errorForbidden');
    // Design Loom's own authority refused the write before GitLab was asked
    // (the caller may read but not change this project / design system).
    if (e.code === 'WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED'
      || e.code === 'WORKSPACE_PROJECT_PERMISSION_DENIED'
      || e.code === 'WORKSPACE_ACCESS_DENIED') return t('gitlabVisibility.errorNoPermission');
    if (e.code === 'GITLAB_VISIBILITY_REJECTED') return t('gitlabVisibility.errorRejected', { message });
    if (e.code === 'GITLAB_NOT_CONNECTED') return t('gitlabVisibility.errorNotConnected');
    return t('gitlabVisibility.errorGeneric', { message });
  }, [t]);

  const apply = useCallback(async (next: GitLabVisibility) => {
    if (!onChange || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onChange(next);
    } catch (err) {
      setError(describeError(err));
    } finally {
      close();
      setPendingWiden(null);
      setBusy(false);
    }
  }, [busy, close, describeError, onChange]);

  const choose = useCallback((next: GitLabVisibility) => {
    if (next === visibility) { close(); return; }
    if (next === 'public' || next === 'internal') { close(); setPendingWiden(next); return; }
    void apply(next);
  }, [apply, close, visibility]);

  if (visibility === null) return null;
  const current = OPTIONS.find((option) => option.value === visibility) ?? OPTIONS[0]!;
  const label = t(`gitlabVisibility.${current.value}` as const);
  const editable = canEdit && Boolean(onChange);

  if (!editable) {
    return (
      <span className={styles.badge} data-testid={testId} data-visibility={visibility} title={t('gitlabVisibility.readOnlyHint')}>
        <Icon name={current.icon} size={13} />
        <span>{label}</span>
      </span>
    );
  }

  return (
    <div className={styles.root} ref={rootRef}>
      <Button
        size="sm"
        variant="ghost"
        className={styles.trigger}
        data-testid={testId}
        data-visibility={visibility}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${t('gitlabVisibility.change')}: ${label}`}
        disabled={busy}
        onClick={() => { setError(null); if (open) close(); else setOpen(true); }}
      >
        <Icon name={busy ? 'spinner' : current.icon} size={13} />
        <span>{busy ? t('gitlabVisibility.saving') : label}</span>
        <Icon name="chevron-down" size={12} />
      </Button>
      {open ? (
        <div className={styles.menu} id={menuId} role="menu" aria-label={t('gitlabVisibility.label')} data-testid={`${testId}-menu`}>
          {OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={option.value === visibility}
              className={styles.option}
              data-testid={`${testId}-option-${option.value}`}
              disabled={busy}
              onClick={() => choose(option.value)}
            >
              <Icon name={option.icon} size={14} />
              <span className={styles.optionText}>
                <span className={styles.optionLabel}>{t(`gitlabVisibility.${option.value}` as const)}</span>
                <span className={styles.optionHint}>{t(`gitlabVisibility.${option.value}Hint` as const)}</span>
              </span>
              {option.value === visibility ? <Icon name="check" size={13} /> : null}
            </button>
          ))}
        </div>
      ) : null}
      {pendingWiden ? (
        <Dialog
          className="modal-confirm"
          role="alertdialog"
          onClose={() => { if (!busy) setPendingWiden(null); }}
          closeOnEscape
          ariaLabelledBy={confirmTitleId}
          data-testid={`${testId}-confirm`}
        >
          <DialogTitle id={confirmTitleId}>
            {t(pendingWiden === 'public' ? 'gitlabVisibility.confirmPublicTitle' : 'gitlabVisibility.confirmInternalTitle')}
          </DialogTitle>
          <DialogDescription>
            {t(pendingWiden === 'public' ? 'gitlabVisibility.confirmPublic' : 'gitlabVisibility.confirmInternal')}
          </DialogDescription>
          <DialogFooter className="row">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              data-testid={`${testId}-confirm-cancel`}
              onClick={() => setPendingWiden(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              data-testid={`${testId}-confirm-accept`}
              onClick={() => void apply(pendingWiden)}
            >
              {t(pendingWiden === 'public' ? 'gitlabVisibility.confirmPublicAction' : 'gitlabVisibility.confirmInternalAction')}
            </Button>
          </DialogFooter>
        </Dialog>
      ) : null}
      {error ? <p className={styles.error} role="alert" data-testid={`${testId}-error`}>{error}</p> : null}
    </div>
  );
}
