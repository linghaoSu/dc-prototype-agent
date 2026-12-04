import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import type { GitLabGroupItem, WorkspaceCreateResponse, WorkspaceGitLabVisibility } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';

import { useI18n } from '../i18n';
import { createWorkspace, fetchGitLabGroups, UserAccountError } from '../providers/user-account';
import { GitLabLocationPreview } from './GitLabDestinationPreview';
import styles from './CreateWorkspaceDialog.module.css';

export interface CreateWorkspaceDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (result: WorkspaceCreateResponse) => void;
  create?: typeof createWorkspace;
  listGroups?: typeof fetchGitLabGroups;
}

/**
 * Every Workspace is one GitLab group. The dialog offers the three ways to get
 * one: use a group the user already belongs to, create a subgroup under a group
 * they maintain, or create a new top-level group.
 */
type Mode = 'existing' | 'subgroup' | 'new';
type GroupsState =
  | { kind: 'loading' }
  | { kind: 'ready'; groups: GitLabGroupItem[] }
  | { kind: 'failed' };

function slug(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
}

const PATH_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
/** GitLab lets Maintainer (40) or above create a subgroup. */
const SUBGROUP_PARENT_ACCESS = 40;

export function CreateWorkspaceDialog({
  open,
  onClose,
  onCreated,
  create = createWorkspace,
  listGroups = fetchGitLabGroups,
}: CreateWorkspaceDialogProps) {
  const { t, locale } = useI18n();
  const zh = locale === 'zh-CN';
  const titleId = useId();
  const [mode, setMode] = useState<Mode>('existing');
  const [groups, setGroups] = useState<GroupsState>({ kind: 'loading' });
  const [groupId, setGroupId] = useState<number | null>(null);
  const [parentId, setParentId] = useState<number | null>(null);
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [pathEdited, setPathEdited] = useState(false);
  const [visibility, setVisibility] = useState<WorkspaceGitLabVisibility>('private');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode('existing'); setGroupId(null); setParentId(null);
    setName(''); setPath(''); setPathEdited(false); setVisibility('private'); setBusy(false); setError(null);
    let cancelled = false;
    setGroups({ kind: 'loading' });
    listGroups({ refresh: true })
      .then((resp) => { if (!cancelled) setGroups({ kind: 'ready', groups: resp.items }); })
      .catch(() => { if (!cancelled) setGroups({ kind: 'failed' }); });
    return () => { cancelled = true; };
  }, [open, listGroups]);
  if (!open) return null;

  const allGroups = groups.kind === 'ready' ? groups.groups : [];
  const adoptable = allGroups;
  const parents = allGroups.filter((group) => group.accessLevel >= SUBGROUP_PARENT_ACCESS);
  const parent = parents.find((group) => group.id === parentId) ?? null;
  const selected = adoptable.find((group) => group.id === groupId) ?? null;

  const nameValid = name.trim().length > 0 && PATH_RE.test(path.trim());
  const valid = mode === 'existing'
    ? selected !== null
    : mode === 'subgroup'
      ? parent !== null && nameValid
      : nameValid;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true); setError(null);
    try {
      const body = mode === 'existing'
        ? { groupId: selected!.id }
        : { name: name.trim(), path: path.trim(), visibility, ...(mode === 'subgroup' ? { parentId: parent!.id } : {}) };
      onCreated(await create(body));
    } catch (caught) {
      const code = caught instanceof UserAccountError ? caught.code : '';
      setError(caught instanceof UserAccountError && caught.status === 409
        ? (zh ? '这个 GitLab 路径已被使用。' : 'That GitLab path is already in use.')
        : code === 'GITLAB_SCOPE_UPGRADE_REQUIRED'
          ? (zh ? '请先在账户设置中重新授权 GitLab。' : 'Reconnect GitLab in Account settings first.')
          : (zh ? '操作失败，请检查 GitLab 权限后重试。' : 'Could not create the Workspace. Check GitLab permissions and retry.'));
      setBusy(false);
    }
  };

  const groupOptions = (items: GitLabGroupItem[]) => items.map((group) => (
    <option key={group.id} value={group.id}>
      {group.fullPath}{group.isWorkspace ? ` · ${t('workspaceSwitcher.alreadyWorkspace')}` : ''}
    </option>
  ));
  const groupsNotice = groups.kind === 'loading'
    ? t('workspaceSwitcher.loadingGroups')
    : groups.kind === 'failed'
      ? t('workspaceSwitcher.groupsFailed')
      : null;

  const dialog = (
    <Dialog onClose={() => { if (!busy) onClose(); }} ariaLabelledBy={titleId} data-testid="create-workspace-dialog">
      <DialogHeader><DialogTitle id={titleId}>{t('workspaceSwitcher.createTeam')}</DialogTitle></DialogHeader>
      <DialogBody>
        <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <div className={styles.modes} role="radiogroup" data-testid="create-workspace-mode">
            {(['existing', 'subgroup', 'new'] as const).map((item) => (
              <label key={item} className={`${styles.mode}${mode === item ? ` ${styles.modeActive}` : ''}`}>
                <input
                  type="radio"
                  name="create-workspace-mode"
                  value={item}
                  checked={mode === item}
                  disabled={busy}
                  onChange={() => { setMode(item); setError(null); }}
                  data-testid={`create-workspace-mode-${item}`}
                />
                {t(item === 'existing' ? 'workspaceSwitcher.modeExisting' : item === 'subgroup' ? 'workspaceSwitcher.modeSubgroup' : 'workspaceSwitcher.modeNew')}
              </label>
            ))}
          </div>

          {mode === 'existing' ? (
            <>
              <p className={styles.hint}>{t('workspaceSwitcher.existingHint')}</p>
              <label className={styles.field}>
                {t('workspaceSwitcher.pickGroup')}
                {groupsNotice ? <span className={styles.hint}>{groupsNotice}</span> : adoptable.length === 0 ? (
                  <span className={styles.hint}>{t('workspaceSwitcher.noGroups')}</span>
                ) : (
                  <select
                    value={groupId ?? ''}
                    disabled={busy}
                    onChange={(event) => setGroupId(event.target.value ? Number(event.target.value) : null)}
                    data-testid="create-workspace-group"
                  >
                    <option value="">—</option>
                    {groupOptions(adoptable)}
                  </select>
                )}
              </label>
            </>
          ) : (
            <>
              {mode === 'subgroup' ? (
                <>
                  <p className={styles.hint}>{t('workspaceSwitcher.subgroupHint')}</p>
                  <label className={styles.field}>
                    {t('workspaceSwitcher.pickParent')}
                    {groupsNotice ? <span className={styles.hint}>{groupsNotice}</span> : parents.length === 0 ? (
                      <span className={styles.hint}>{t('workspaceSwitcher.noGroups')}</span>
                    ) : (
                      <select
                        value={parentId ?? ''}
                        disabled={busy}
                        onChange={(event) => setParentId(event.target.value ? Number(event.target.value) : null)}
                        data-testid="create-workspace-parent"
                      >
                        <option value="">—</option>
                        {groupOptions(parents)}
                      </select>
                    )}
                  </label>
                </>
              ) : (
                <p className={styles.hint}>{zh ? '创建 Workspace 时会同时创建对应的 GitLab Group；成员与仓库权限以 GitLab 为准。' : 'Creating a Workspace also creates its GitLab group. GitLab remains the authority for members and repository access.'}</p>
              )}
              <label className={styles.field}>
                {zh ? 'Workspace 名称' : 'Workspace name'}
                <input autoFocus value={name} disabled={busy} onChange={(event) => { const next = event.target.value; setName(next); if (!pathEdited) setPath(slug(next)); }} data-testid="create-workspace-name" />
              </label>
              <label className={styles.field}>
                GitLab path
                <input value={path} disabled={busy} spellCheck={false} onChange={(event) => { setPathEdited(true); setPath(event.target.value); }} placeholder="design-platform" data-testid="create-workspace-path" />
              </label>
              <label className={styles.field}>
                {zh ? '可见性' : 'Visibility'}
                <select value={visibility} disabled={busy} onChange={(event) => setVisibility(event.target.value as WorkspaceGitLabVisibility)} data-testid="create-workspace-visibility">
                  <option value="private">{zh ? '私有（仅 Group 成员）' : 'Private (group members only)'}</option>
                  <option value="internal">{zh ? '内部（已登录 GitLab 用户）' : 'Internal (signed-in GitLab users)'}</option>
                  <option value="public">{zh ? '公开' : 'Public'}</option>
                </select>
              </label>
              <GitLabLocationPreview
                label={zh ? '将创建 GitLab Group' : 'GitLab group will be created at'}
                segments={['groups', ...(mode === 'subgroup' && parent ? [parent.fullPath] : []), path.trim() || '…']}
              />
            </>
          )}
          {error ? <p className={styles.error} role="alert">{error}</p> : null}
        </form>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={!valid || busy} onClick={() => void submit()} data-testid="create-workspace-submit">
          {busy ? '…' : mode === 'existing' ? t('workspaceSwitcher.use') : t('common.create')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
}
