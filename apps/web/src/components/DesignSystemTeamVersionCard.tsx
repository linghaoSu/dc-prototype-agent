// F14h §7 — the "Team version" card on a design system that lives in GitLab:
// latest published version, Propose version (opens the sheet), the approved-
// untagged banner and the per-DS bulk-upgrade rows. Rendered by
// DesignSystemFlow in place of the local Publish toggle when `system.gitlab`
// is present. Vocabulary: version / team version / review / publish.

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@open-design/components';
import { designSystemVersionLabel } from '@open-design/contracts';
import type {
  DesignSystemGitLabMetadata,
  DesignSystemGitLabMutationResponse,
  DesignSystemPublishResult,
  DesignSystemRepairCheckResponse,
  GitLabVisibility,
  WorkspaceCollabContext,
} from '@open-design/contracts';

import { useI18n } from '../i18n';
import { navigate } from '../router';
import { copyToClipboard } from '../lib/copy-to-clipboard';
import { publicGitLabProjectPageUrl } from '../providers/registry';
import { useWorkspaceSettings } from '../runtime/account/use-workspace-settings';
import {
  checkDesignSystemRepair,
  copyDesignSystemGitLab,
  fetchDesignSystemGitLab,
  refreshDesignSystemCatalogue,
  repairDesignSystem,
  retryDesignSystemGitLabScaffold,
  transferDesignSystemGitLab,
  updateDesignSystemGitLabVisibility,
} from '../providers/design-system-gitlab';
import { DESIGN_SYSTEM_EDIT_FAILED_EVENT, type DesignSystemEditFailure } from '../providers/design-system-edit-failure';
import { DesignSystemProposeVersionSheet } from './DesignSystemProposeVersionSheet';
import { GitLabVisibilityControl } from './GitLabVisibilityControl';
import { DesignSystemVersionsList } from './DesignSystemVersionsList';
import { GitLabRepositoryNamespacePicker, type GitLabRepositoryNamespace } from './GitLabRepositoryNamespacePicker';
import { DesignSystemUpgradesSection } from './settings/DesignSystemUpgradesSection';
import styles from './settings/DesignSystemUpgradesSection.module.css';

export interface DesignSystemTeamVersionCardProps {
  designSystemId: string;
  title: string;
  gitlab: DesignSystemGitLabMetadata;
  canMutate: boolean;
  workspaceContext: WorkspaceCollabContext | null;
  onPublished?: (result: DesignSystemPublishResult) => void;
  onOpenReview?: (projectId: string, iid: number) => void;
  onLifecycleChanged?: (
    result: DesignSystemGitLabMutationResponse | null,
    action: 'move' | 'copy' | 'retry' | 'refresh',
  ) => Promise<void> | void;
}

export function DesignSystemTeamVersionCard({ designSystemId, title, gitlab, canMutate, workspaceContext, onPublished, onOpenReview, onLifecycleChanged }: DesignSystemTeamVersionCardProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [lifecycleAction, setLifecycleAction] = useState<'move' | 'copy' | null>(null);
  const [namespace, setNamespace] = useState<GitLabRepositoryNamespace | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [lifecycleMessage, setLifecycleMessage] = useState<string | null>(null);
  const [lifecycleResult, setLifecycleResult] = useState<{
    action: 'move' | 'copy';
    value: DesignSystemGitLabMutationResponse;
  } | null>(null);
  // Visibility is GitLab-owned and can change outside Design Loom. Never use
  // the catalogue snapshot to enable an anonymous link: the authenticated
  // status read repeats immutable project-id, namespace and Workspace checks.
  const [freshGitLab, setFreshGitLab] = useState<DesignSystemGitLabMetadata | null>(null);
  // A refused (DS_CATALOGUE_STALE) or unrecorded (DS_GITLAB_SYNC_FAILED) edit
  // of this design system, announced by the catalogue mutation helpers.
  const [editFailure, setEditFailure] = useState<DesignSystemEditFailure['code'] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // #65: damaged fonts/images from the first team version. The entry is only
  // offered to someone who may repair them (`canRepair`); others see nothing.
  const [repairCheck, setRepairCheck] = useState<DesignSystemRepairCheckResponse | null>(null);
  const [repairing, setRepairing] = useState(false);
  const [repairMessage, setRepairMessage] = useState<string | null>(null);
  const namespacePickerCurrent = useCallback(() => true, []);
  const settings = useWorkspaceSettings(gitlab.workspaceId || null, Boolean(gitlab.workspaceId));
  const requiredApprovals = settings.data ? (settings.data.mergePolicy === 'requires_approval' ? settings.data.requiredApprovals : 0) : null;
  const bare = designSystemId.startsWith('user:') ? designSystemId.slice(5) : designSystemId;
  const scaffoldReady = gitlab.scaffold.state === 'ready';

  useEffect(() => {
    let current = true;
    setFreshGitLab(null);
    void fetchDesignSystemGitLab(bare, workspaceContext).then((result) => {
      if (!current) return;
      const candidate = result.gitlab;
      // A response for a superseded lifecycle target cannot grant public-share
      // affordance to this card while React is switching catalog records.
      if (result.designSystemId !== bare
        || result.backingProjectId !== gitlab.backingProjectId
        || candidate.projectId !== gitlab.projectId
        || candidate.groupId !== gitlab.groupId
        || candidate.workspaceId !== gitlab.workspaceId) return;
      setFreshGitLab(candidate);
    }).catch(() => {
      // Fail closed. A transient provider/authority error leaves Share hidden;
      // lifecycle actions still surface their own actionable errors.
      if (current) setFreshGitLab(null);
    });
    return () => { current = false; };
  }, [bare, gitlab.backingProjectId, gitlab.groupId, gitlab.projectId, gitlab.workspaceId, workspaceContext]);

  useEffect(() => {
    let current = true;
    setRepairCheck(null);
    if (!canMutate || !scaffoldReady || !(gitlab.projectId > 0)) return () => { current = false; };
    void checkDesignSystemRepair(bare, workspaceContext).then((report) => {
      if (current && report.designSystemId === bare) setRepairCheck(report);
    }).catch(() => {
      // The check is advisory: no entry when it cannot be read.
      if (current) setRepairCheck(null);
    });
    return () => { current = false; };
  }, [bare, canMutate, gitlab.projectId, scaffoldReady, workspaceContext]);

  const runRepair = useCallback(async () => {
    if (repairing) return;
    setRepairing(true);
    setRepairMessage(null);
    try {
      const out = await repairDesignSystem(bare, workspaceContext);
      const done = out.publish.kind === 'in_review' || out.publish.kind === 'review_updated'
        ? t('dsRepair.inReview')
        : t('dsRepair.done', { count: String(out.repaired.length) });
      setRepairMessage(out.manual.length > 0 ? `${done} ${t('dsRepair.manual', { files: out.manual.join(', ') })}` : done);
      setRepairCheck(null);
      setReloadKey((key) => key + 1);
      if (out.catalogueRefreshed) await onLifecycleChanged?.(null, 'refresh');
    } catch (error) {
      setRepairMessage(error instanceof Error ? error.message : t('teamWork.failedPersonal'));
    } finally {
      setRepairing(false);
    }
  }, [bare, onLifecycleChanged, repairing, t, workspaceContext]);

  const runLifecycleAction = useCallback(async () => {
    if (!lifecycleAction || namespace?.kind !== 'group' || lifecycleBusy) return;
    setLifecycleBusy(true);
    setLifecycleMessage(null);
    try {
      const action = lifecycleAction;
      const result = action === 'move'
        ? await transferDesignSystemGitLab(bare, { groupId: namespace.groupId }, workspaceContext)
        : await copyDesignSystemGitLab(bare, { groupId: namespace.groupId }, workspaceContext);
      setLifecycleResult({ action, value: result });
      setLifecycleAction(null);
      setNamespace(null);
      setReloadKey((key) => key + 1);
      await onLifecycleChanged?.(result, action);
    } catch (error) {
      setLifecycleMessage(error instanceof Error ? error.message : t('gitlabRepository.transferFailed'));
    } finally {
      setLifecycleBusy(false);
    }
  }, [bare, lifecycleAction, lifecycleBusy, namespace, onLifecycleChanged, t, workspaceContext]);

  const retryScaffold = useCallback(async () => {
    if (lifecycleBusy) return;
    setLifecycleBusy(true);
    setLifecycleMessage(null);
    try {
      await retryDesignSystemGitLabScaffold(bare, workspaceContext);
      await onLifecycleChanged?.(null, 'retry');
    } catch (error) {
      setLifecycleMessage(error instanceof Error ? error.message : t('teamWork.failedPersonal'));
    } finally {
      setLifecycleBusy(false);
    }
  }, [bare, lifecycleBusy, onLifecycleChanged, t, workspaceContext]);

  useEffect(() => {
    const onFailure = (event: Event) => {
      const detail = (event as CustomEvent<DesignSystemEditFailure>).detail;
      const failed = detail?.designSystemId.startsWith('user:') ? detail.designSystemId.slice(5) : detail?.designSystemId;
      if (failed === bare) setEditFailure(detail.code);
    };
    window.addEventListener(DESIGN_SYSTEM_EDIT_FAILED_EVENT, onFailure);
    return () => window.removeEventListener(DESIGN_SYSTEM_EDIT_FAILED_EVENT, onFailure);
  }, [bare]);

  const refreshFromTeam = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setLifecycleMessage(null);
    try {
      await refreshDesignSystemCatalogue(bare, workspaceContext);
      setEditFailure(null);
      setLifecycleMessage(t('dsCatalogue.refreshed'));
      await onLifecycleChanged?.(null, 'refresh');
    } catch (error) {
      setLifecycleMessage(error instanceof Error ? error.message : t('teamWork.failedPersonal'));
    } finally {
      setRefreshing(false);
    }
  }, [bare, onLifecycleChanged, refreshing, t, workspaceContext]);

  // F16b: the write goes to GitLab with the requester's token; the card then
  // shows exactly what GitLab reported (Share follows it).
  const changeVisibility = useCallback(async (next: GitLabVisibility) => {
    const result = await updateDesignSystemGitLabVisibility(bare, next, workspaceContext);
    if (result.designSystemId === bare && result.gitlab.projectId === gitlab.projectId) setFreshGitLab(result.gitlab);
  }, [bare, gitlab.projectId, workspaceContext]);

  const copyShareLink = useCallback(async () => {
    setLifecycleMessage(null);
    try {
      const url = new URL(publicGitLabProjectPageUrl(gitlab.backingProjectId), window.location.origin).toString();
      if (!await copyToClipboard(url)) throw new Error(t('useEverywhere.copyFailed'));
      setLifecycleMessage(t('chat.copyDone'));
    } catch (error) {
      setLifecycleMessage(error instanceof Error ? error.message : String(error));
    }
  }, [gitlab.backingProjectId, t]);

  return (
    <div className={styles.block} data-testid="ds-team-version-card">
      <div className={styles.head}>
        <div>
          <h3 className={styles.title}>{gitlab.latest ? t('dsPublish.latestVersion', { version: designSystemVersionLabel(gitlab.latest.tag) }) : t('dsPublish.noVersionYet')}</h3>
          <p className={styles.hint}>{scaffoldReady ? t('dsUpgrade.hint') : t(`teamWork.step.${gitlab.scaffold.step}` as 'teamWork.step.protect_tags')}</p>
        </div>
        <div className={styles.actions}>
          {scaffoldReady && !editFailure ? <Button size="sm" variant="ghost" data-testid="ds-refresh-catalogue" disabled={refreshing} onClick={() => void refreshFromTeam()}>{refreshing ? t('dsCatalogue.refreshing') : t('dsCatalogue.refreshFromTeam')}</Button> : null}
          {scaffoldReady && freshGitLab ? (
            <GitLabVisibilityControl
              visibility={freshGitLab.visibility}
              canEdit={canMutate}
              onChange={changeVisibility}
              testId="ds-visibility"
            />
          ) : null}
          {scaffoldReady && freshGitLab?.visibility === 'public' ? <Button size="sm" variant="ghost" data-testid="ds-share" onClick={() => void copyShareLink()}>{t('common.share')}</Button> : null}
          {canMutate && scaffoldReady ? <Button size="sm" variant="ghost" data-testid="ds-move" onClick={() => { setLifecycleMessage(null); setLifecycleAction('move'); }}>{t('gitlabRepository.relocateMenu')}</Button> : null}
          {canMutate && scaffoldReady ? <Button size="sm" variant="ghost" data-testid="ds-copy" onClick={() => { setLifecycleMessage(null); setLifecycleAction('copy'); }}>{t('gitlabRepository.copy')}</Button> : null}
          {canMutate && gitlab.scaffold.state === 'failed' ? <Button size="sm" variant="primary" data-testid="ds-scaffold-retry" disabled={lifecycleBusy} onClick={() => void retryScaffold()}>{lifecycleBusy ? t('teamWork.retrying') : t('teamWork.retry')}</Button> : null}
          {canMutate ? <Button size="sm" variant="primary" disabled={!scaffoldReady} onClick={() => setOpen(true)} data-testid="ds-propose-open">{t('dsPublish.cta.propose')}</Button> : null}
        </div>
      </div>
      {lifecycleAction ? (
        <div className={styles.card} data-testid="ds-gitlab-lifecycle">
          <p className={styles.note}>{t(lifecycleAction === 'move' ? 'gitlabRepository.transferIntro' : 'gitlabRepository.copyIntro')}</p>
          <GitLabRepositoryNamespacePicker
            purpose="transfer"
            value={namespace}
            onChange={setNamespace}
            disabled={lifecycleBusy}
            isCurrent={namespacePickerCurrent}
            excludeGroupId={lifecycleAction === 'move' ? gitlab.groupId : null}
          />
          <div className={styles.actions}>
            <Button size="sm" variant="ghost" disabled={lifecycleBusy} onClick={() => { setLifecycleAction(null); setNamespace(null); }}>{t('common.cancel')}</Button>
            <Button size="sm" variant="primary" data-testid="ds-lifecycle-submit" disabled={lifecycleBusy || namespace?.kind !== 'group'} onClick={() => void runLifecycleAction()}>
              {lifecycleBusy
                ? t(lifecycleAction === 'move' ? 'gitlabRepository.transferring' : 'gitlabRepository.copying')
                : t(lifecycleAction === 'move' ? 'gitlabRepository.transfer' : 'gitlabRepository.copy')}
            </Button>
          </div>
        </div>
      ) : null}
      {lifecycleResult ? (
        <p className={styles.note} role="status" data-testid="ds-lifecycle-result">
          <a
            href={lifecycleResult.value.gitlab.webUrl
              || `/design-systems/${encodeURIComponent(lifecycleResult.value.designSystemId)}`}
            target="_blank"
            rel="noreferrer"
            data-testid="ds-lifecycle-target"
          >
            {lifecycleResult.value.gitlab.pathWithNamespace
              || lifecycleResult.value.designSystemId
              || lifecycleResult.value.backingProjectId}
          </a>
        </p>
      ) : null}
      {editFailure ? (
        <div className={styles.card} role="alert" data-testid="ds-edit-failed">
          <p className={styles.note}>{t(editFailure === 'DS_CATALOGUE_STALE' ? 'dsCatalogue.stale' : 'dsCatalogue.syncFailed')}</p>
          {editFailure === 'DS_CATALOGUE_STALE' && scaffoldReady ? (
            <div className={styles.actions}>
              <Button size="sm" variant="primary" data-testid="ds-refresh-from-team" disabled={refreshing} onClick={() => void refreshFromTeam()}>
                {refreshing ? t('dsCatalogue.refreshing') : t('dsCatalogue.refreshFromTeam')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {repairCheck?.canRepair && repairCheck.repairable.length > 0 ? (
        <div className={styles.card} role="alert" data-testid="ds-repair">
          <p className={styles.note}><strong>{t('dsRepair.title')}</strong> · {t('dsRepair.hint', { count: String(repairCheck.damaged.length) })}</p>
          {repairCheck.manual.length > 0 ? <p className={styles.note}>{t('dsRepair.manual', { files: repairCheck.manual.join(', ') })}</p> : null}
          <div className={styles.actions}>
            <Button size="sm" variant="primary" data-testid="ds-repair-run" disabled={repairing} onClick={() => void runRepair()}>
              {repairing ? t('dsRepair.repairing') : t('dsRepair.cta')}
            </Button>
          </div>
        </div>
      ) : null}
      {repairMessage ? <p className={styles.note} role="status" data-testid="ds-repair-result">{repairMessage}</p> : null}
      {lifecycleMessage ? <p className={styles.note} role="status">{lifecycleMessage}</p> : null}
      {scaffoldReady ? <DesignSystemVersionsList designSystemId={bare} workspaceContext={workspaceContext} reloadKey={reloadKey} /> : null}
      <DesignSystemUpgradesSection key={reloadKey} workspaceContext={workspaceContext} designSystemId={bare} onOpenReview={onOpenReview} />
      {open ? (
        <DesignSystemProposeVersionSheet
          designSystemId={bare}
          title={title}
          latestVersion={gitlab.latest?.version ?? null}
          latestTag={gitlab.latest?.tag ?? null}
          requiredApprovals={requiredApprovals}
          workspaceContext={workspaceContext}
          onClose={() => { setOpen(false); setReloadKey((k) => k + 1); }}
          onPublished={(result) => { onPublished?.(result); }}
          onViewReview={(iid) => {
            setOpen(false);
            // The version's review lives on the design system's own `ds-<id>` project.
            if (onOpenReview) onOpenReview(gitlab.backingProjectId, iid);
            else navigate({ kind: 'project', projectId: gitlab.backingProjectId, conversationId: null, fileName: null, review: iid });
          }}
        />
      ) : null}
    </div>
  );
}
