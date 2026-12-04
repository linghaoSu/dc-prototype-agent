import { useEffect, useState } from 'react';
import { canCreateProjectInGroup } from '@open-design/contracts';
import type { GitLabGroupItem, GitLabGroupsResponse } from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useI18n } from '../i18n';
import { fetchGitLabGroups, GitLabScopeRequiredError } from '../providers/user-account';
import { startGitLabReconsent } from '../runtime/account/use-gitlab-access';
import styles from './ConnectToTeamSheet.module.css';

export type GitLabRepositoryNamespace =
  | { kind: 'personal'; fullPath: string }
  | {
    kind: 'group';
    groupId: number;
    fullPath: string;
    fullName: string;
    workspaceId: string;
    workspaceMemberId: string;
    accessLevel: 30 | 40 | 50;
    lifecycleState: 'active';
  };

type LoadState =
  | { kind: 'loading' | 'scope' | 'unavailable' }
  | { kind: 'ready'; personalPath: string | null; groups: GitLabGroupItem[] };

/** Connect only: every selectable option is a real GitLab destination. */
export function GitLabRepositoryNamespacePicker({ value, onChange, disabled, isCurrent, purpose = 'create', excludeGroupId = null, fetchGroups = fetchGitLabGroups }: {
  value: GitLabRepositoryNamespace | null;
  onChange: (value: GitLabRepositoryNamespace | null) => void;
  disabled: boolean;
  isCurrent: () => boolean;
  purpose?: 'create' | 'existing' | 'transfer' | 'design-system-create';
  excludeGroupId?: number | null;
  fetchGroups?: typeof fetchGitLabGroups;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'loading' });
    onChange(null);
    // Every purpose that puts a repository INTO the group (create, a design
    // system, a move) follows the group's own `project_creation_level` — a
    // Developer may use it where the team allows it. `existing` only links.
    const minAccessLevel = 30;
    const eligible = (g: GitLabGroupItem): boolean => (purpose === 'existing' ? g.accessLevel >= minAccessLevel : canCreateProjectInGroup(g));
    void fetchGroups({ minAccessLevel, refresh: true }).then((response: GitLabGroupsResponse) => {
      if (cancelled || !isCurrent()) return;
      const personalPath = purpose === 'transfer' || purpose === 'design-system-create'
        ? null
        : response.personal.fullPath || null;
      setState({ kind: 'ready', personalPath, groups: response.items.filter((g) => eligible(g)
        && g.isWorkspace !== false
        && Boolean(g.workspaceMemberId)
        && g.lifecycleState === 'active'
        && g.id !== excludeGroupId) });
      onChange(personalPath ? { kind: 'personal', fullPath: personalPath } : null);
    }).catch((error: unknown) => {
      if (cancelled || !isCurrent()) return;
      setState({ kind: error instanceof GitLabScopeRequiredError ? 'scope' : 'unavailable' });
      onChange(null);
    });
    return () => { cancelled = true; };
  }, [excludeGroupId, fetchGroups, isCurrent, onChange, purpose, reload]);

  return (
    <div className={styles.field} data-testid="repository-namespace-picker" data-state={state.kind}>
      <label htmlFor="repository-namespace">{t('gitlabRepository.namespace')}</label>
      <select id="repository-namespace" className={styles.input} data-testid="repository-namespace-select"
        disabled={disabled || state.kind !== 'ready'}
        value={value?.kind === 'group' ? `group:${value.groupId}` : value?.kind === 'personal' ? 'personal' : ''}
        onChange={(event) => {
          if (disabled || state.kind !== 'ready' || !isCurrent()) return;
          if (event.target.value === 'personal' && state.personalPath) { onChange({ kind: 'personal', fullPath: state.personalPath }); return; }
          const group = state.groups.find((g) => `group:${g.id}` === event.target.value);
          const exactAccess = group && group.accessLevel >= 50 ? 50
            : group && group.accessLevel >= 40 ? 40
              : group && group.accessLevel >= 30 && (purpose === 'existing' || canCreateProjectInGroup(group)) ? 30
                : null;
          onChange(group?.workspaceMemberId && exactAccess && group.lifecycleState === 'active'
            ? {
              kind: 'group',
              groupId: group.id,
              fullPath: group.fullPath,
              fullName: group.fullName || group.fullPath,
              workspaceId: group.workspaceId,
              workspaceMemberId: group.workspaceMemberId,
              accessLevel: exactAccess,
              lifecycleState: 'active',
            }
            : null);
        }}>
        <option value="" disabled>{t(state.kind === 'loading' ? 'gitlabRepository.loading' : 'gitlabRepository.choose')}</option>
        {state.kind === 'ready' && state.personalPath ? <option value="personal">{t('gitlabRepository.personal', { path: state.personalPath })}</option> : null}
        {state.kind === 'ready' ? state.groups.map((g) => <option key={g.id} value={`group:${g.id}`}>{t('gitlabRepository.group', { path: g.fullPath })}</option>) : null}
      </select>
      {state.kind === 'ready' ? <p className={styles.hint}>{t(purpose === 'existing' ? 'gitlabRepository.existing.groupsHint' : 'gitlabRepository.groupsHint')}</p> : null}
      {state.kind === 'scope' ? <div className={styles.feedback} role="alert"><p>{t(purpose === 'existing' ? 'gitlabRepository.existing.scope' : 'gitlabRepository.scope')}</p><Button size="sm" onClick={() => { if (isCurrent()) void startGitLabReconsent(); }}>{t('gitlabRepository.reconnect')}</Button></div> : null}
      {state.kind === 'unavailable' ? <div className={styles.feedback} role="alert"><p>{t('gitlabRepository.unavailable')}</p><Button size="sm" onClick={() => setReload((n) => n + 1)}>{t('gitlabRepository.reload')}</Button></div> : null}
    </div>
  );
}
