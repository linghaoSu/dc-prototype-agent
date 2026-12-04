/**
 * Settings → Workspace → 默认设计体系. The design system a NEW project in this
 * workspace starts with; members see it, owners/admins (any owner of a
 * personal workspace) change it. Same endpoint as `od ds default`.
 */
import { useEffect, useMemo, useState } from 'react';
import { Select } from '@open-design/components';
import {
  isWorkspaceDefaultDesignSystemCandidate,
  type DesignSystemSummary,
  type WorkspaceCollabContext,
} from '@open-design/contracts';

import { useT } from '../../../i18n';
import { fetchDesignSystems } from '../../../providers/registry';
import {
  setWorkspaceDefaultDesignSystem,
  useWorkspaceDefaultDesignSystem,
} from '../../../runtime/workspace/use-workspace-default-design-system';
import styles from './WorkspaceDefaultDesignSystemSection.module.css';

/**
 * Design systems a workspace default may name (the daemon enforces the same
 * rule): in a group, presets and the team's own design systems only — never an
 * admin's private library; in a personal workspace, anything published.
 */
export function workspaceDefaultCandidates(
  systems: readonly DesignSystemSummary[],
  workspace: { workspaceId: string; workspaceType: string },
): DesignSystemSummary[] {
  return systems
    .filter((system) => isWorkspaceDefaultDesignSystemCandidate(system, workspace))
    .sort((a, b) => Number(Boolean(b.gitlab)) - Number(Boolean(a.gitlab)) || a.title.localeCompare(b.title));
}

export function WorkspaceDefaultDesignSystemSection({ context }: { context: WorkspaceCollabContext }) {
  const t = useT();
  const state = useWorkspaceDefaultDesignSystem(context.workspaceId);
  const [systems, setSystems] = useState<DesignSystemSummary[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchDesignSystems(context).then((list) => {
      if (!cancelled) setSystems(list);
    });
    return () => {
      cancelled = true;
    };
  }, [context]);

  const candidates = useMemo(
    () => workspaceDefaultCandidates(systems ?? [], context),
    [systems, context],
  );
  if (!state.loaded || systems === null) return null;
  const missing = Boolean(state.designSystemId) && !candidates.some((system) => system.id === state.designSystemId);

  const save = async (designSystemId: string | null) => {
    setSaving(true);
    setError(null);
    try {
      await setWorkspaceDefaultDesignSystem(context.workspaceId, designSystemId);
    } catch {
      setError(t('settings.workspaceDefaultDs.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={styles.root} data-testid="settings-workspace-default-ds">
      <h3 className={styles.title}>{t('settings.workspaceDefaultDs.title')}</h3>
      <p className="hint">{t('settings.workspaceDefaultDs.hint')}</p>
      <Select
        aria-label={t('settings.workspaceDefaultDs.title')}
        value={state.designSystemId ?? ''}
        disabled={!state.canEdit || saving}
        data-testid="settings-workspace-default-ds-select"
        onChange={(event) => void save(event.target.value || null)}
      >
        <option value="">{t('settings.workspaceDefaultDs.none')}</option>
        {missing && state.designSystemId ? (
          <option value={state.designSystemId}>{state.designSystemId}</option>
        ) : null}
        {candidates.map((system) => (
          <option key={system.id} value={system.id}>{system.title}</option>
        ))}
      </Select>
      {missing ? <p className={styles.notice} role="status">{t('settings.workspaceDefaultDs.missing')}</p> : null}
      {!state.canEdit ? <p className="hint">{t('settings.workspaceDefaultDs.readOnly')}</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </div>
  );
}
