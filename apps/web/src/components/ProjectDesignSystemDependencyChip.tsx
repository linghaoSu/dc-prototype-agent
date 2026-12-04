// F14h — a project's dependency on the GitLab design system it uses, beside
// its design-system picker: "跟随团队版本 · 当前 1.0.0" (follow team) or
// "锁定 1.0.0 · 有新版本 2.0.0 → 升级" (pinned, an update waiting). The state
// is the project read's `designSystemDependency` (the daemon's lock, never a
// client guess); Upgrade runs the reviewed upgrade for this one project, and
// the mode switch re-declares the same lock as follow / pinned.

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@open-design/components';
import type { ProjectDesignSystemDependency, WorkspaceCollabContext } from '@open-design/contracts';

import { useI18n } from '../i18n';
import { connectDesignSystemTeamVersion, runDesignSystemUpgrades } from '../providers/design-system-gitlab';
import { getProjectDetail } from '../state/projects';
import styles from './ProjectDesignSystemDependencyChip.module.css';

/** The chip's sentence parts, a pure function of the dependency. */
export function designSystemDependencyView(dep: ProjectDesignSystemDependency): {
  mode: 'follow' | 'follow-pending' | 'pinned';
  version: string | null;
  update: string | null;
} {
  if (dep.version === null) return { mode: 'follow-pending', version: null, update: null };
  return {
    mode: dep.mode === 'pinned' ? 'pinned' : 'follow',
    version: dep.label ?? dep.version,
    update: dep.updateAvailable && dep.latest ? dep.latest.label : null,
  };
}

export interface ProjectDesignSystemDependencyChipProps {
  projectId: string;
  /** The project's current selection; a change re-reads the dependency. */
  designSystemId: string | null;
  workspaceContext?: WorkspaceCollabContext | null;
  readOnly?: boolean;
  /** Test seams. */
  readDependency?: (projectId: string) => Promise<ProjectDesignSystemDependency | null>;
  upgrade?: typeof runDesignSystemUpgrades;
  connect?: typeof connectDesignSystemTeamVersion;
}

export function ProjectDesignSystemDependencyChip({ projectId, designSystemId, workspaceContext, readOnly, readDependency, upgrade, connect }: ProjectDesignSystemDependencyChipProps) {
  const { t } = useI18n();
  const [dep, setDep] = useState<ProjectDesignSystemDependency | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const read = useCallback(
    () => (readDependency ? readDependency(projectId) : getProjectDetail(projectId, undefined, workspaceContext).then((detail) => detail?.designSystemDependency ?? null)),
    [projectId, readDependency, workspaceContext],
  );

  useEffect(() => {
    let current = true;
    setDep(null);
    setMessage(null);
    if (!designSystemId) return undefined;
    void read().then((next) => { if (current) setDep(next); }).catch(() => { if (current) setDep(null); });
    return () => { current = false; };
  }, [designSystemId, read]);

  const act = useCallback(async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setDep(await read());
    } catch (err) {
      setMessage(t('dsDependency.failed', { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(false);
    }
  }, [busy, read, t]);

  if (!dep) return null;
  const view = designSystemDependencyView(dep);
  const doUpgrade = () => act(() => (upgrade ?? runDesignSystemUpgrades)(dep.designSystemId, { targets: [projectId], mode: 'apply', ...(dep.latest ? { version: dep.latest.version } : {}) }, workspaceContext));
  const setMode = (mode: 'follow' | 'pinned') => act(() => (connect ?? connectDesignSystemTeamVersion)(dep.designSystemId, { projectId, mode }, workspaceContext));

  return (
    <span className={styles.chip} data-testid="project-ds-dependency" data-mode={view.mode}>
      <span className={styles.text} data-testid="project-ds-dependency-text">
        {view.mode === 'follow-pending'
          ? t('dsDependency.followPending')
          : [
              view.mode === 'follow' ? t('dsDependency.follow', { version: view.version ?? '' }) : t('dsDependency.pinned', { version: view.version ?? '' }),
              view.update ? t('dsDependency.update', { version: view.update }) : null,
            ].filter(Boolean).join(' · ')}
      </span>
      {!readOnly && view.update ? (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void doUpgrade()} data-testid="project-ds-dependency-upgrade">
          {t('dsDependency.upgrade')}
        </Button>
      ) : null}
      {!readOnly && view.mode !== 'follow-pending' ? (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void setMode(view.mode === 'pinned' ? 'follow' : 'pinned')} data-testid="project-ds-dependency-mode">
          {view.mode === 'pinned' ? t('dsDependency.followAction') : t('dsDependency.pinAction')}
        </Button>
      ) : null}
      {message ? <span className={styles.message} role="alert">{message}</span> : null}
    </span>
  );
}
