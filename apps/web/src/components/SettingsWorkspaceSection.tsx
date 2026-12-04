import type { WorkspaceCollabContext } from '@open-design/contracts';
import { Icon } from './Icon';
import { useT } from '../i18n';
import { WorkspaceSection as WorkspacePublishingPolicy } from './settings/workspace/WorkspaceSection';
import { DesignSystemUpgradesSection } from './settings/DesignSystemUpgradesSection';
import { WorkspaceCredentialsBlock } from './settings/credentials/CredentialScopeSections';
import { WorkspaceBudgetSection } from './settings/workspace/WorkspaceBudgetSection';
import { WorkspaceDefaultDesignSystemSection } from './settings/workspace/WorkspaceDefaultDesignSystemSection';
import styles from './SettingsWorkspaceSection.module.css';

// Settings > Workspace region. GitLab membership is managed by the native
// invite flow. On a multi-user daemon this region carries the team publishing
// policy and design-system upgrade surfaces; their own server-backed authority
// decides which controls are editable.

export function SettingsWorkspaceSection({
  context,
  multiUser = false,
  onOpenMyCredentials,
}: {
  context: WorkspaceCollabContext | null;
  /** Workspace policy exists only on a multi-user daemon. */
  multiUser?: boolean;
  /** P3 · Runner credentials → "Open My credentials" when nothing is bindable yet. */
  onOpenMyCredentials?: () => void;
}) {
  const t = useT();

  if (!context || !multiUser) return null;

  const locked = context.lifecycleState === 'locked';

  return (
    <section className="settings-section" data-testid="settings-workspace-section">
      {locked ? (
        <div className={styles.locked} data-testid="settings-workspace-locked">
          <div className={styles.lockedHead}>
            <Icon name="alert-triangle" size={14} />
            {t('entry.workspaceLockedNote')}
          </div>
        </div>
      ) : null}
      {/* F14b §7 · publishing policy (owner/admin edit; members read). */}
      <WorkspacePublishingPolicy context={context} />
      {/* The design system new projects in this workspace start with. */}
      {context.workspaceId ? <WorkspaceDefaultDesignSystemSection context={context} /> : null}
      {/* F14h §5 — workspace bulk-upgrade panel. */}
      <DesignSystemUpgradesSection workspaceContext={context} />
      {/* P4 · daily token budget (members read; OD_ADMIN_USERS edit). */}
      {context.workspaceId && context.workspaceType === 'team' ? (
        <WorkspaceBudgetSection workspaceId={context.workspaceId} workspaceName={context.workspaceName ?? context.workspaceId} />
      ) : null}
      {/* P3 · workspace-scope Runner credentials (GitLab group binding). */}
      {context.workspaceId ? <WorkspaceCredentialsBlock workspaceId={context.workspaceId} onOpenMyCredentials={onOpenMyCredentials} /> : null}
      <p className="hint">{t('settings.workspaceLede')}</p>
    </section>
  );
}
