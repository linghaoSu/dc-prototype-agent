// Home hero "Save to: <where>" (2026-10-29). Sits in the composer row beside the
// design system and creation type, so where the project will live is visible
// before Run instead of buried behind the working-directory menu. Options: Only
// me (a local managed project), each team the requester can create projects in
// (with its publishing rule), and Choose folder (the local working directory).
// The repo name is shown as derived from the request and only becomes a field
// when the user asks to edit it.

import { useEffect, useRef, useState } from 'react';
import { Button, Input } from '@open-design/components';

import { useI18n } from '../../i18n';
import { Icon } from '../Icon';
import type { GitLabNamespaceChoice } from './GitLabNamespacePicker';
import { choiceFromGroup, type BlockedTeam, type HomeDestinationGroups } from './home-destination';
import styles from './HomeDestinationPicker.module.css';

export interface HomeDestinationPickerProps {
  value: GitLabNamespaceChoice;
  groups: HomeDestinationGroups;
  onChange: (choice: GitLabNamespaceChoice) => void;
  /** The user's repo name; null = derived from the request. */
  repoName: string | null;
  onRepoNameChange: (repoName: string | null) => void;
  /** The slug the daemon will derive when no repo name is given. */
  derivedSlug: string;
  /** Pick a local working directory (the project stays Only me). */
  onChooseFolder?: () => void;
  placement?: 'down' | 'up';
}

export function HomeDestinationPicker({ value, groups, onChange, repoName, onRepoNameChange, derivedSlug, onChooseFolder, placement = 'down' }: HomeDestinationPickerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => { if (!wrapRef.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onPointer); document.removeEventListener('keydown', onKey); };
  }, [open]);
  // A user-typed name stays editable; an automatic one collapses back.
  useEffect(() => { if (!open && !repoName?.trim()) setEditing(false); }, [open, repoName]);

  const policy = (choice: { mergePolicy: 'direct_merge' | 'requires_approval'; requiredApprovals: number }): string => (choice.mergePolicy === 'direct_merge'
    ? t('newProject.wherePublishesDirectly')
    : t(choice.requiredApprovals === 1 ? 'newProject.whereNeedsApproval' : 'newProject.whereNeedsApprovals', { count: choice.requiredApprovals }));
  const label = value.kind === 'group' ? value.fullName : t('newProject.whereOnlyMe');
  const teams = groups.kind === 'ready' ? groups.groups : [];
  const blocked = groups.kind === 'ready' ? groups.blocked ?? [] : [];
  const refusalText = (refusal: BlockedTeam['refusal']): string => {
    if (refusal.code === 'PROJECT_CREATION_DISABLED') return t('homeDestination.cannotCreateNobody');
    return t(refusal.requiredAccessLevel === 50 ? 'homeDestination.cannotCreateOwners' : refusal.requiredAccessLevel === 40 ? 'homeDestination.cannotCreateMaintainers' : 'homeDestination.cannotCreateDevelopers');
  };
  const slug = repoName?.trim() || derivedSlug;

  return (
    <div ref={wrapRef} className={styles.wrap} data-testid="home-destination-picker">
      <button
        type="button"
        className={styles.trigger}
        data-testid="home-destination-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name={value.kind === 'group' ? 'users' : 'folder-2'} size={16} className={styles.triggerIcon} />
        <span className={styles.saveTo}>{t('homeDestination.saveTo')}</span>
        <span className={styles.triggerLabel}>{label}</span>
        {value.kind === 'group' ? <span className={styles.triggerPolicy}>· {policy(value)}</span> : null}
        <Icon name="chevron-down" size={16} className={styles.triggerChevron} />
      </button>
      {open ? (
        <div className={`${styles.panel}${placement === 'up' ? ` ${styles.panelUp}` : ''}`} role="menu" data-testid="home-destination-panel">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={value.kind !== 'group'}
            className={styles.item}
            data-testid="home-destination-option-managed"
            onClick={() => { onChange({ kind: 'managed' }); setOpen(false); }}
          >
            <Icon name="folder-2" size={14} className={styles.itemIcon} />
            <span className={styles.itemLabel}>{t('newProject.whereOnlyMe')}</span>
            {value.kind !== 'group' ? <Icon name="check" size={14} className={styles.itemCheck} /> : null}
          </button>
          {teams.length + blocked.length > 0 ? <div className={styles.groupLabel}>{t('newProject.whereTeams')}</div> : null}
          {teams.map((g) => {
            const selected = value.kind === 'group' && value.groupId === g.id;
            return (
              <button
                key={g.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={styles.item}
                data-testid={`home-destination-option-group-${g.id}`}
                onClick={() => { onChange(choiceFromGroup(g)); setOpen(false); }}
              >
                <Icon name="users" size={14} className={styles.itemIcon} />
                <span className={styles.itemLabel}>{g.fullName || g.fullPath}</span>
                <span className={styles.itemMeta}>{policy(g)}</span>
                {selected ? <Icon name="check" size={14} className={styles.itemCheck} /> : null}
              </button>
            );
          })}
          {blocked.map(({ group: g, refusal }) => (
            <button
              key={`blocked-${g.id}`}
              type="button"
              role="menuitemradio"
              aria-checked={false}
              aria-disabled="true"
              disabled
              className={`${styles.item} ${styles.itemBlocked}`}
              data-testid={`home-destination-option-blocked-${g.id}`}
              title={refusalText(refusal)}
            >
              <Icon name="users" size={14} className={styles.itemIcon} />
              <span className={styles.itemLabel}>{g.fullName || g.fullPath}</span>
              <span className={styles.itemMeta}>{refusalText(refusal)}</span>
            </button>
          ))}
          {groups.kind === 'loading' ? <div className={styles.note}>{t('newProject.whereLoading')}</div> : null}
          {groups.kind === 'unavailable' ? <div className={styles.note}>{t('newProject.whereTeamsUnavailable')}</div> : null}
          {groups.kind === 'scope' ? <div className={styles.note}>{t('newProject.whereConnectFirst')}</div> : null}
          {onChooseFolder ? (
            <>
              <div className={styles.divider} role="separator" />
              <button
                type="button"
                role="menuitem"
                className={styles.item}
                data-testid="home-destination-choose-folder"
                onClick={() => { setOpen(false); onChooseFolder(); }}
              >
                <Icon name="folder-2" size={14} className={styles.itemIcon} />
                <span className={styles.itemLabel}>{t('homeWorkingDir.pick')}</span>
              </button>
            </>
          ) : null}
          {value.kind === 'group' ? (
            <>
              <div className={styles.divider} role="separator" />
              <div className={styles.repo} data-testid="home-destination-repo">
                <span className={styles.repoLabel}>{t('homeDestination.repoName')}</span>
                {editing ? (
                  <Input
                    className={styles.repoInput}
                    data-testid="gitlab-repo-name"
                    value={repoName ?? ''}
                    placeholder={derivedSlug}
                    spellCheck={false}
                    autoComplete="off"
                    autoFocus
                    onChange={(e) => onRepoNameChange(e.target.value.trim() ? e.target.value : null)}
                  />
                ) : null}
                <span className={styles.repoPath}>{value.fullPath}/{slug}</span>
                <span className={styles.repoHint}>
                  {repoName?.trim() ? null : t('homeDestination.repoAuto')}
                  {editing ? (
                    repoName?.trim() ? (
                      <Button variant="ghost" size="sm" data-testid="home-destination-repo-reset" onClick={() => { onRepoNameChange(null); setEditing(false); }}>
                        {t('homeDestination.repoReset')}
                      </Button>
                    ) : null
                  ) : (
                    <Button variant="ghost" size="sm" data-testid="home-destination-repo-edit" onClick={() => setEditing(true)}>
                      {t('homeDestination.repoEdit')}
                    </Button>
                  )}
                </span>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
