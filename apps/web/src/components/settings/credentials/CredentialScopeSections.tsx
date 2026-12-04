import { formatCredentialScope } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { principalUser, useAuthSession } from '../../../runtime/auth/use-auth-session';
import { useAuthCapabilities } from '../../../runtime/credentials/use-credentials';
import { RunnerCredentialsPanel } from './RunnerCredentialsPanel';

function useMyHubUserId(): string | null {
  const session = useAuthSession();
  return principalUser(session.me)?.hubUserId ?? null;
}

/**
 * Whether the caller sees the system-administration entries: the daemon's
 * `GET /api/auth/capabilities` verdict (`OD_ADMIN_USERS` here AND
 * `HUB_ADMIN_USERS` on the hub). Nothing is re-derived in the browser.
 */
export function useSystemCredentialsAdmin(enabled: boolean): boolean {
  const capabilities = useAuthCapabilities(enabled);
  return capabilities.data?.isSystemAdmin === true;
}

/** Settings → This project → Runner credentials (`project:<id>`). */
export function ProjectCredentialsSection({ projectId, projectName, onOpenMyCredentials }: { projectId: string; projectName: string | null; onOpenMyCredentials?: () => void }) {
  const { t } = useI18n();
  const me = useMyHubUserId();
  return (
    <section className="settings-section" data-testid="settings-project-credentials">
      <RunnerCredentialsPanel
        scope={formatCredentialScope({ kind: 'project', ref: projectId })}
        routeContext={{ projectId }}
        myHubUserId={me}
        title={projectName ? t('credentials.runner.projectTitle', { name: projectName }) : t('credentials.runner.title')}
        hint={t('credentials.runner.projectHint')}
        onOpenMyCredentials={onOpenMyCredentials}
        data-testid="project-runner-credentials"
      />
    </section>
  );
}

/** Settings → Workspace → Runner credentials (`workspace:<id>`). */
export function WorkspaceCredentialsBlock({ workspaceId, onOpenMyCredentials }: { workspaceId: string; onOpenMyCredentials?: () => void }) {
  const { t } = useI18n();
  const me = useMyHubUserId();
  return (
    <RunnerCredentialsPanel
      scope={formatCredentialScope({ kind: 'workspace', ref: workspaceId })}
      routeContext={{ workspaceId }}
      myHubUserId={me}
      hint={t('credentials.runner.workspaceHint')}
      onOpenMyCredentials={onOpenMyCredentials}
      data-testid="workspace-runner-credentials"
    />
  );
}

/** Settings → System administration → Runner credentials (`system`), administrators only. */
export function SystemCredentialsSection({ onOpenMyCredentials }: { onOpenMyCredentials?: () => void }) {
  const { t } = useI18n();
  const me = useMyHubUserId();
  return (
    <section className="settings-section" data-testid="settings-system-credentials">
      <RunnerCredentialsPanel
        scope="system"
        routeContext={{}}
        myHubUserId={me}
        title={t('credentials.runner.systemTitle')}
        hint={t('credentials.runner.systemHint')}
        onOpenMyCredentials={onOpenMyCredentials}
        data-testid="system-runner-credentials"
      />
    </section>
  );
}
