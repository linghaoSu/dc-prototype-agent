import { useEffect, useState } from 'react';
import { Button } from '@open-design/components';
import type { WorkspaceCollabContext } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { useGitLabAccess } from '../../../runtime/account/use-gitlab-access';
import { acknowledgeWorkspaceSettingsNotice, saveWorkspaceSettings, useWorkspaceSettings } from '../../../runtime/account/use-workspace-settings';
import { useAuthSession } from '../../../runtime/auth/use-auth-session';
import { AccountBanner } from '../account/AccountBanner';
import { GitLabAccessBlock } from '../account/GitLabAccessBlock';
import { MergePolicyControl, type MergePolicyValue } from './MergePolicyControl';
import styles from './WorkspaceSection.module.css';

function hostOf(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * F14b §7 · Settings → Workspace → "Publishing in {team}". Multi-user only;
 * renders nothing on a single-user daemon. A personal workspace shows the
 * fixed copy and no control. `canEdit` is the server's answer (owner/admin or
 * hub operator), never re-derived from `canManageMembers`. Save PUTs the
 * loaded revision; a 409 refetches and shows the review banner (no silent
 * overwrite); a 428 hands the section to the F14a consent block inline.
 * The GitLab noun appears only in the hint (F14 §5.0).
 */
export function WorkspaceSection({ context }: { context: WorkspaceCollabContext | null }) {
  const { t } = useI18n();
  const session = useAuthSession();
  const multiUser = session.me?.mode === 'multi-user';
  const workspaceId = multiUser && context?.workspaceId ? context.workspaceId : null;
  // A `forbidden` answer is re-asked only when the principal behind the request changes.
  const sessionKey = session.me?.principal?.kind === 'user' ? session.me.principal.hubUserId : null;
  const snap = useWorkspaceSettings(workspaceId, Boolean(workspaceId), sessionKey);
  const access = useGitLabAccess(multiUser);
  const [draft, setDraft] = useState<MergePolicyValue | null>(null);

  // Adopt the server value whenever a fresh snapshot lands and the user is not mid-edit.
  useEffect(() => {
    if (!snap.data) return;
    setDraft((current) => (current === null || snap.status === 'conflict' || snap.savedAt !== null
      ? { mergePolicy: snap.data!.mergePolicy, requiredApprovals: snap.data!.requiredApprovals }
      : current));
  }, [snap.data, snap.status, snap.savedAt]);

  if (!multiUser || !workspaceId || !context) return null;
  if (snap.status === 'idle' || snap.status === 'loading') return null;

  const host = hostOf(access.data?.url);
  const workspaceName = context.workspaceName ?? workspaceId;
  const data = snap.data;
  const personal = context.workspaceType === 'personal' || data?.source === 'personal';
  const canEdit = data?.canEdit === true && !personal;
  const busy = snap.status === 'saving';
  const dirty = data !== null && draft !== null && (draft.mergePolicy !== data.mergePolicy || (draft.mergePolicy === 'requires_approval' && draft.requiredApprovals !== data.requiredApprovals));

  return (
    <section className="settings-section" data-testid="workspace-merge-policy" data-status={snap.status}>
      <div className={styles.block}>
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{t('settings.mergePolicyTitle', { workspace: workspaceName })}</h3>
            <p className={styles.hint}>{t('settings.mergePolicyHint', { host })}</p>
          </div>
        </div>

        {snap.status === 'needsConsent' ? (
          <div data-testid="workspace-merge-policy-consent">
            <GitLabAccessBlock />
          </div>
        ) : null}
        {snap.status === 'conflict' ? (
          <AccountBanner variant="warning" title={t('settings.mergePolicyConflict')} data-testid="workspace-merge-policy-conflict" />
        ) : null}
        {snap.status === 'unavailable' || snap.status === 'unreachable' ? (
          <AccountBanner variant="warning" title={t('settings.mergePolicyUnavailable')} data-testid="workspace-merge-policy-unavailable" />
        ) : null}

        {personal ? (
          <div className={styles.card}>
            <p className={styles.note} data-testid="workspace-merge-policy-personal">{t('settings.mergePolicyPersonal')}</p>
          </div>
        ) : data && draft ? (
          <div className={styles.card}>
            <MergePolicyControl
              value={draft}
              disabled={!canEdit || busy}
              onChange={(next) => {
                acknowledgeWorkspaceSettingsNotice(workspaceId);
                setDraft(next);
              }}
            />
            <div className={styles.footer}>
              {!canEdit ? (
                <p className={styles.note} data-testid="workspace-merge-policy-readonly">{t('settings.mergePolicyReadOnly')}</p>
              ) : snap.savedAt !== null && !dirty ? (
                <p className={styles.saved} role="status" data-testid="workspace-merge-policy-saved">{t('settings.mergePolicySaved')}</p>
              ) : (
                <span />
              )}
              {canEdit ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || !dirty}
                  onClick={() => void saveWorkspaceSettings(workspaceId, draft)}
                  data-testid="workspace-merge-policy-save"
                >
                  {t('settings.mergePolicySave')}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
