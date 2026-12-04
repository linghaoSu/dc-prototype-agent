// F14d §8.1 (J1) — the "Where" row of the New project panel, multi-user only.
// Lists "Only me" plus the teams the requester can create projects in
// (`GET /api/gitlab/groups?minAccessLevel=30&refresh=1` on open, filtered by
// each group's `project_creation_level` through `creatableGroups` — the hub
// cache feeds the picker only; the daemon re-verifies live at create). Each
// team row shows its publishing policy in plain words. 428 → "Only me" + a
// Connect hint (F14a consent sheet); hub failure → teams row greyed.
//
// Vocabulary: teams, publishes directly, needs N approvals; GitLab appears
// only in the connect hint.

import { useEffect, useMemo, useState } from 'react';
import type { GitLabGroupItem, GitLabGroupsResponse } from '@open-design/contracts';

import { useI18n } from '../../i18n';
import { fetchGitLabGroups, GitLabScopeRequiredError } from '../../providers/user-account';
import { CREATE_GROUPS_MIN_ACCESS_LEVEL, creatableGroups } from './home-destination';
import { startGitLabReconsent } from '../../runtime/account/use-gitlab-access';
import styles from './GitLabNamespacePicker.module.css';

/**
 * `personal` / `group` → a GitLab-backed project. `managed` → the plain managed
 * create (no `gitlab` body): the requester has no usable GitLab identity right now
 * (consent missing, hub without GitLab, groups endpoint down), so "Only me" must
 * not turn every create into 403 GITLAB_ACTOR_REQUIRED.
 */
export type GitLabNamespaceChoice = { kind: 'managed' } | { kind: 'personal' } | { kind: 'group'; groupId: number; fullPath: string; fullName: string; mergePolicy: 'direct_merge' | 'requires_approval'; requiredApprovals: number };

export interface GitLabNamespacePickerProps {
  value: GitLabNamespaceChoice;
  onChange: (choice: GitLabNamespaceChoice) => void;
  /** Test seam. */
  fetchGroups?: typeof fetchGitLabGroups;
  onConnect?: () => void;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; groups: GitLabGroupItem[] }
  | { kind: 'scope' }
  | { kind: 'unavailable' };

export function GitLabNamespacePicker({ value, onChange, fetchGroups = fetchGitLabGroups, onConnect }: GitLabNamespacePickerProps) {
  const { t } = useI18n();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'loading' });
    fetchGroups({ minAccessLevel: CREATE_GROUPS_MIN_ACCESS_LEVEL, refresh: true })
      .then((resp: GitLabGroupsResponse) => {
        if (cancelled) return;
        // Only groups that are already Workspaces: a subgroup not yet used through OD
        // is adopted from the Workspace switcher, not implicitly by creating a project.
        setState({ kind: 'ready', groups: creatableGroups(resp) });
        // Groups answered: the requester has a GitLab identity; "Only me" is the personal namespace.
        if (value.kind === 'managed') onChange({ kind: 'personal' });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // No usable GitLab identity right now: "Only me" falls back to a plain managed project.
        if (err instanceof GitLabScopeRequiredError) { setState({ kind: 'scope' }); onChange({ kind: 'managed' }); return; }
        setState({ kind: 'unavailable' });
        onChange({ kind: 'managed' });
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchGroups]);

  const policyLabel = (g: GitLabGroupItem): string => (g.mergePolicy === 'direct_merge'
    ? t('newProject.wherePublishesDirectly')
    : t(g.requiredApprovals === 1 ? 'newProject.whereNeedsApproval' : 'newProject.whereNeedsApprovals', { count: g.requiredApprovals }));

  const selectedValue = value.kind === 'group' ? `group:${value.groupId}` : 'personal';
  const groups = state.kind === 'ready' ? state.groups : [];
  const byId = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);

  return (
    <div className={styles.row} data-testid="gitlab-namespace-picker" data-state={state.kind}>
      <label className={styles.label} htmlFor="newproj-where">{t('newProject.whereLabel')}</label>
      <div className={styles.control}>
        <select
          id="newproj-where"
          className={styles.select}
          data-testid="gitlab-namespace-select"
          value={selectedValue}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'personal') { onChange(state.kind === 'ready' ? { kind: 'personal' } : { kind: 'managed' }); return; }
            const g = byId.get(Number(v.slice('group:'.length)));
            if (g) onChange({ kind: 'group', groupId: g.id, fullPath: g.fullPath, fullName: g.fullName || g.fullPath, mergePolicy: g.mergePolicy, requiredApprovals: g.requiredApprovals });
          }}
        >
          <option value="personal">{t('newProject.whereOnlyMe')} · {t('newProject.wherePublishesDirectly')}</option>
          {state.kind === 'ready' && groups.length > 0 ? (
            <optgroup label={t('newProject.whereTeams')}>
              {groups.map((g) => (
                <option key={g.id} value={`group:${g.id}`} data-testid="gitlab-namespace-group">
                  {g.fullName || g.fullPath} · {policyLabel(g)}
                </option>
              ))}
            </optgroup>
          ) : null}
          {state.kind === 'loading' ? <optgroup label={t('newProject.whereLoading')} /> : null}
          {state.kind === 'unavailable' ? <optgroup label={t('newProject.whereTeamsUnavailable')} /> : null}
        </select>
        {state.kind === 'ready' ? <p className={styles.hint}>{t('newProject.whereOnlyManaged')}</p> : null}
        {state.kind === 'unavailable' ? <p className={styles.hint} data-testid="gitlab-namespace-unavailable">{t('newProject.whereTeamsUnavailable')}</p> : null}
        {state.kind === 'scope' ? (
          <p className={styles.hint} data-testid="gitlab-namespace-scope">
            <span aria-hidden="true">ⓘ </span>
            {t('newProject.whereConnectFirst')}{' '}
            <button type="button" className={styles.link} onClick={() => { if (onConnect) onConnect(); else void startGitLabReconsent(); }}>{t('newProject.whereConnect')}</button>
          </p>
        ) : null}
      </div>
    </div>
  );
}
