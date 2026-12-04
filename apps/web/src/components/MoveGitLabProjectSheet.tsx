import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type {
  ConnectProjectResponse,
  DesignSystemGitLabMutationResponse,
  DuplicateProjectResponse,
  GitLabGroupsResponse,
  GitLabScaffoldStatus,
  ProjectGitLabTransferResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { buildWorkspacePermissions } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';

import { useI18n } from '../i18n';
import {
  connectProject,
  fetchProjectGitLabSetupStatus,
  ProjectGitLabRequestError,
  resetFailedProjectGitLabConnect,
  transferProjectGitLab,
} from '../providers/project-gitlab';
import { copyDesignSystemGitLab, transferDesignSystemGitLab } from '../providers/design-system-gitlab';
import { authSessionAuthorityGeneration, useAuthSession } from '../runtime/auth/use-auth-session';
import { duplicateProject, getProject } from '../state/projects';
import type { ConnectRepositoryDestination } from './ConnectToTeamSheet';
import { GitLabRepositoryNamespacePicker, type GitLabRepositoryNamespace } from './GitLabRepositoryNamespacePicker';
import styles from './ConnectToTeamSheet.module.css';

type ManagementMode = 'move' | 'copy';
type Phase = 'picking' | 'moving' | 'duplicating' | 'connecting-copy' | 'move-error' | 'copy-error' | 'copy-retained' | 'copy-accepted';
type CopyConnectErrorKey = 'gitlabRepository.forbidden' | 'gitlabRepository.nameTaken' | 'gitlabRepository.historyMoved' | 'gitlabRepository.failed';

export interface MoveGitLabProjectSheetProps {
  projectId: string;
  projectName: string;
  pathWithNamespace: string;
  currentGroupId?: number | null;
  workspaceContext?: WorkspaceCollabContext | null;
  /**
   * Set when the project is a design system's backing project. Such a project
   * cannot be duplicated as a plain project, so move and copy go through the
   * design-system lifecycle, which keeps catalogue entry and repository together.
   */
  designSystemId?: string | null;
  /** A design system moved or copied; the backing project list must be re-read. */
  onDesignSystemChanged?: (result: DesignSystemGitLabMutationResponse) => void;
  onClose: () => void;
  onMoved: (result: ProjectGitLabTransferResponse) => void;
  /** Fires as soon as the independent local project exists, before GitLab setup starts. */
  onLocalCopyCreated?: (result: DuplicateProjectResponse) => void;
  onCopyStarted?: (
    copy: DuplicateProjectResponse,
    result: ConnectProjectResponse,
    destination: ConnectRepositoryDestination,
  ) => void;
  onOpenLocalCopy?: (copy: DuplicateProjectResponse) => void;
  transfer?: typeof transferProjectGitLab;
  duplicate?: typeof duplicateProject;
  connect?: typeof connectProject;
  fetchStatus?: typeof fetchProjectGitLabSetupStatus;
  fetchProject?: typeof getProject;
  resetFailed?: typeof resetFailedProjectGitLabConnect;
  pollMs?: number;
  fetchGroups?: (options?: { minAccessLevel?: number; refresh?: boolean }) => Promise<GitLabGroupsResponse>;
  copyDesignSystem?: typeof copyDesignSystemGitLab;
  transferDesignSystem?: typeof transferDesignSystemGitLab;
}

const VALID_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/u;

function initialCopyRepositoryName(pathWithNamespace: string, projectName: string): string {
  const remoteName = pathWithNamespace.split('/').filter(Boolean).at(-1) ?? projectName;
  const base = remoteName.normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[-._]+|[-._]+$/gu, '');
  const suffix = '-copy';
  const truncated = (base || 'project').slice(0, 63 - suffix.length).replace(/[-._]+$/gu, '');
  return `${truncated || 'project'}${suffix}`;
}

function copyErrorKey(error: unknown): CopyConnectErrorKey {
  const code = error instanceof ProjectGitLabRequestError ? error.code : undefined;
  if (code === 'GITLAB_MAINTAINER_REQUIRED' || code === 'GITLAB_FORBIDDEN' || code === 'GITLAB_CONNECT_FORBIDDEN') {
    return 'gitlabRepository.forbidden';
  }
  if (code === 'GITLAB_PROJECT_EXISTS') return 'gitlabRepository.nameTaken';
  if (code === 'HISTORY_REF_MOVED') return 'gitlabRepository.historyMoved';
  return 'gitlabRepository.failed';
}

function copyScaffoldErrorKey(scaffold: GitLabScaffoldStatus): CopyConnectErrorKey {
  return copyErrorKey(new ProjectGitLabRequestError(409, scaffold.code ?? undefined, scaffold.code ?? 'GitLab setup failed'));
}

function copyConnectOutcomeIsAmbiguous(error: unknown): boolean {
  if (!(error instanceof ProjectGitLabRequestError)) return true;
  return error.status === 408
    || error.status === 429
    || error.status >= 500
    || error.code === 'SCAFFOLD_IN_PROGRESS'
    || error.code === 'GITLAB_CONNECT_ALREADY_GITLAB';
}

function wait(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function destinationWorkspaceContext(
  namespace: Extract<GitLabRepositoryNamespace, { kind: 'group' }>,
  source: WorkspaceCollabContext | null | undefined,
  accepted?: ConnectProjectResponse['destination'],
): WorkspaceCollabContext {
  const workspaceId = accepted?.workspaceId ?? namespace.workspaceId;
  const workspaceMemberId = accepted?.workspaceMemberId ?? namespace.workspaceMemberId;
  if (workspaceId !== namespace.workspaceId || workspaceMemberId !== namespace.workspaceMemberId) {
    throw new Error('GitLab destination authority changed; refresh and try again');
  }
  const role = namespace.accessLevel >= 50 ? 'owner' as const
    : namespace.accessLevel >= 40 ? 'admin' as const
      : 'member' as const;
  return {
    workspaceId,
    workspaceMemberId,
    workspaceType: 'team',
    role,
    gitlabAccessLevel: namespace.accessLevel,
    memberStatus: 'active',
    lifecycleState: namespace.lifecycleState,
    permissions: buildWorkspacePermissions({
      role,
      gitlabAccessLevel: namespace.accessLevel,
      memberStatus: 'active',
      lifecycleState: namespace.lifecycleState,
    }),
    teamId: workspaceId,
    teamName: namespace.fullName,
    workspaceName: namespace.fullName,
    ...(source?.displayName ? { displayName: source.displayName } : {}),
    ...(source?.avatarUrl !== undefined ? { avatarUrl: source.avatarUrl } : {}),
  };
}

export function MoveGitLabProjectSheet(props: MoveGitLabProjectSheetProps) {
  useAuthSession();
  const authorityEpoch = authSessionAuthorityGeneration();
  return <ManageForm key={JSON.stringify([props.projectId, props.workspaceContext ?? null, authorityEpoch])} {...props} authorityEpoch={authorityEpoch} />;
}

function ManageForm({
  projectId,
  projectName,
  pathWithNamespace,
  currentGroupId,
  workspaceContext,
  designSystemId,
  onDesignSystemChanged,
  onClose,
  onMoved,
  onLocalCopyCreated,
  onCopyStarted,
  onOpenLocalCopy,
  authorityEpoch,
  transfer = transferProjectGitLab,
  duplicate = duplicateProject,
  connect = connectProject,
  fetchStatus = fetchProjectGitLabSetupStatus,
  fetchProject = getProject,
  resetFailed = resetFailedProjectGitLabConnect,
  pollMs = 1_000,
  fetchGroups,
  copyDesignSystem = copyDesignSystemGitLab,
  transferDesignSystem = transferDesignSystemGitLab,
}: MoveGitLabProjectSheetProps & { authorityEpoch: number }) {
  const { t } = useI18n();
  const [mode, setMode] = useState<ManagementMode>('move');
  const [namespace, setNamespace] = useState<GitLabRepositoryNamespace | null>(null);
  const [copyName, setCopyName] = useState(() => initialCopyRepositoryName(pathWithNamespace, projectName));
  const [phase, setPhase] = useState<Phase>('picking');
  const [moveErrorKey, setMoveErrorKey] = useState<'gitlabRepository.transferBusy' | 'gitlabRepository.transferForbidden' | 'gitlabRepository.transferFailed'>('gitlabRepository.transferFailed');
  const [copyConnectError, setCopyConnectError] = useState<CopyConnectErrorKey>('gitlabRepository.failed');
  const [localCopy, setLocalCopy] = useState<DuplicateProjectResponse | null>(null);
  const alive = useRef(true);
  const submitting = useRef(false);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const isCurrent = useCallback(() => alive.current && authorityEpoch === authSessionAuthorityGeneration(), [authorityEpoch]);
  const repositoryName = pathWithNamespace.split('/').filter(Boolean).at(-1) ?? projectName;
  const validCopyName = VALID_NAME.test(copyName);
  const targetPath = namespace?.kind === 'group'
    ? `${namespace.fullPath}/${mode === 'move' ? repositoryName : copyName}`
    : null;
  const busy = phase === 'moving' || phase === 'duplicating' || phase === 'connecting-copy';
  const copyAccepted = phase === 'copy-accepted';
  const onNamespaceChange = useCallback((next: GitLabRepositoryNamespace | null) => {
    setNamespace(next);
    setPhase((current) => current === 'move-error' || current === 'copy-error' || current === 'copy-retained' ? 'picking' : current);
  }, []);

  const selectMode = (next: ManagementMode) => {
    if (busy || localCopy) return;
    setMode(next);
    setNamespace(null);
    setPhase('picking');
  };

  const bareDesignSystemId = designSystemId ? designSystemId.replace(/^user:/u, '') : null;

  const onConfirmMove = async () => {
    if (namespace?.kind !== 'group' || submitting.current || !isCurrent()) return;
    submitting.current = true;
    setPhase('moving');
    try {
      if (bareDesignSystemId) {
        const result = await transferDesignSystem(bareDesignSystemId, { groupId: namespace.groupId }, workspaceContext);
        if (isCurrent()) onDesignSystemChanged?.(result);
        return;
      }
      const result = await transfer(projectId, { groupId: namespace.groupId }, workspaceContext);
      if (isCurrent()) onMoved(result);
    } catch (error) {
      if (!isCurrent()) return;
      const code = error instanceof ProjectGitLabRequestError ? error.code : undefined;
      setMoveErrorKey(code === 'WORK_LINE_BUSY'
        ? 'gitlabRepository.transferBusy'
        : code === 'GITLAB_TRANSFER_FORBIDDEN' || code === 'GITLAB_MAINTAINER_REQUIRED'
          ? 'gitlabRepository.transferForbidden'
          : 'gitlabRepository.transferFailed');
      setPhase('move-error');
    } finally {
      submitting.current = false;
    }
  };

  const onConfirmDesignSystemCopy = async (dsId: string) => {
    if (namespace?.kind !== 'group' || !validCopyName || submitting.current || !isCurrent()) return;
    submitting.current = true;
    setPhase('duplicating');
    try {
      const result = await copyDesignSystem(dsId, { groupId: namespace.groupId, title: copyName, slug: copyName }, workspaceContext);
      if (!isCurrent()) return;
      onDesignSystemChanged?.(result);
    } catch {
      if (isCurrent()) setPhase('copy-error');
    } finally {
      submitting.current = false;
    }
  };

  const onConfirmCopy = async () => {
    if (bareDesignSystemId) return onConfirmDesignSystemCopy(bareDesignSystemId);
    if (namespace?.kind !== 'group' || !validCopyName || submitting.current || !isCurrent()) return;
    submitting.current = true;
    let copy = localCopy;
    let destinationContext = destinationWorkspaceContext(namespace, workspaceContext);
    const acceptAmbiguousCopy = async (accepted: DuplicateProjectResponse) => {
      const freshProject = await fetchProject(accepted.project.id, destinationContext).catch(() => null);
      if (!isCurrent()) return;
      const reconciled = freshProject?.id === accepted.project.id
        ? { ...accepted, project: freshProject }
        : accepted;
      setLocalCopy(reconciled);
      setPhase('copy-accepted');
      // Replace the optimistic duplicate with the daemon-owned pending/ready
      // metadata before navigation. The normal project recovery surface then
      // resumes the exact accepted plan after a lost POST response.
      onLocalCopyCreated?.(reconciled);
      onOpenLocalCopy?.(reconciled);
    };
    try {
      if (!copy) {
        setPhase('duplicating');
        copy = await duplicate(projectId, {}, workspaceContext);
        if (!isCurrent()) return;
        setLocalCopy(copy);
        onLocalCopyCreated?.(copy);
      }

      setPhase('connecting-copy');
      const result = await connect(copy.project.id, {
        namespace: { groupId: namespace.groupId },
        slug: copyName,
      }, workspaceContext);
      if (!isCurrent()) return;
      destinationContext = destinationWorkspaceContext(namespace, workspaceContext, result.destination);
      let terminal = result.scaffold;
      try {
        // Keep this sheet responsible only for the short accepted setup window.
        // If GitLab is slow or a status read fails, the normal project setup view
        // takes over instead of leaving the modal stuck indefinitely.
        for (let attempt = 0; terminal.state === 'pending' && attempt < 30; attempt += 1) {
          await wait(pollMs);
          if (!isCurrent()) return;
          const status = await fetchStatus(copy.project.id, destinationContext);
          if (status.projectId !== copy.project.id) throw new Error('GitLab setup status project mismatch');
          const next = status.scaffold ?? status.gitlab?.scaffold;
          if (!next) throw new Error('GitLab setup status is missing');
          terminal = next;
        }
      } catch {
        if (!isCurrent()) return;
        onCopyStarted?.(copy, result, {
          teamName: namespace.fullName,
          pathWithNamespace: `${namespace.fullPath}/${copyName}`,
        });
        return;
      }
      if (!isCurrent()) return;
      const settled = { ...result, scaffold: terminal };
      if (terminal.state === 'failed') {
        try {
          await resetFailed(copy.project.id, destinationContext);
        } catch {
          if (!isCurrent()) return;
          // A repository may already exist remotely. Retargeting would orphan it,
          // so hand the failed same-plan setup to the standard retry surface.
          onCopyStarted?.(copy, settled, {
            teamName: namespace.fullName,
            pathWithNamespace: `${namespace.fullPath}/${copyName}`,
          });
          return;
        }
        if (!isCurrent()) return;
        setLocalCopy(copy);
        setCopyConnectError(copyScaffoldErrorKey(terminal));
        setPhase('copy-retained');
        return;
      }
      onCopyStarted?.(copy, settled, {
        teamName: namespace.fullName,
        pathWithNamespace: `${namespace.fullPath}/${copyName}`,
      });
    } catch (error) {
      if (!isCurrent()) return;
      if (copy) {
        if (copyConnectOutcomeIsAmbiguous(error)) {
          try {
            const status = await fetchStatus(copy.project.id, destinationContext);
            if (!isCurrent()) return;
            if (status.projectId !== copy.project.id) throw new Error('GitLab setup status project mismatch');
            const scaffold = status.scaffold ?? status.gitlab?.scaffold;
            if (scaffold?.state === 'failed') {
              try {
                await resetFailed(copy.project.id, destinationContext);
              } catch {
                if (!isCurrent()) return;
                await acceptAmbiguousCopy(copy);
                return;
              }
              if (!isCurrent()) return;
              setLocalCopy(copy);
              setCopyConnectError(copyScaffoldErrorKey(scaffold));
              setPhase('copy-retained');
              return;
            }
            await acceptAmbiguousCopy(copy);
            return;
          } catch (statusError) {
            if (!isCurrent()) return;
            // Only an explicit server 404 proves that the POST did not leave a
            // pending or ready GitLab binding. A second transport/auth failure
            // is still ambiguous, so fail closed and resume the same copy.
            if (!(statusError instanceof ProjectGitLabRequestError && statusError.status === 404)) {
              await acceptAmbiguousCopy(copy);
              return;
            }
          }
        }
        setLocalCopy(copy);
        setCopyConnectError(copyErrorKey(error));
        setPhase('copy-retained');
      } else {
        setPhase('copy-error');
      }
    } finally {
      submitting.current = false;
    }
  };

  const onConfirm = mode === 'move' ? onConfirmMove : onConfirmCopy;
  const ctaDisabled = namespace?.kind !== 'group' || busy || copyAccepted || (mode === 'copy' && !validCopyName);

  return (
    <Dialog onClose={() => { if (!submitting.current) onClose(); }} ariaLabelledBy="move-gitlab-project-title">
      <DialogHeader><DialogTitle id="move-gitlab-project-title">{t('gitlabRepository.relocateTitle')}</DialogTitle></DialogHeader>
      <DialogBody>
        <div className={styles.body} data-testid="move-gitlab-project-sheet" data-mode={phase} data-action={mode}>
          <div className={styles.modeSwitch} aria-label={t('gitlabRepository.relocateTitle')}>
            <button type="button" className={styles.modeOption} data-selected={mode === 'move'} aria-pressed={mode === 'move'}
              disabled={busy || Boolean(localCopy)} onClick={() => selectMode('move')} data-testid="gitlab-project-move-mode">
              {t('gitlabRepository.transfer')}
            </button>
            <button type="button" className={styles.modeOption} data-selected={mode === 'copy'} aria-pressed={mode === 'copy'}
              disabled={busy || Boolean(localCopy)} onClick={() => selectMode('copy')} data-testid="gitlab-project-copy-mode">
              {t('gitlabRepository.copy')}
            </button>
          </div>
          <p className={styles.sentence}>{t(mode === 'move' ? 'gitlabRepository.transferIntro' : 'gitlabRepository.copyIntro')}</p>
          <div className={styles.project}><span>{t('gitlabRepository.project')}</span><strong>{projectName}</strong></div>
          <GitLabRepositoryNamespacePicker
            key={mode}
            value={namespace}
            onChange={onNamespaceChange}
            disabled={busy || copyAccepted}
            isCurrent={isCurrent}
            purpose="transfer"
            excludeGroupId={mode === 'move' ? currentGroupId : null}
            fetchGroups={fetchGroups}
          />
          {mode === 'copy' ? (
            <div className={styles.field}>
              <label htmlFor="copy-repository-name">{t('gitlabRepository.name')}</label>
              <input
                id="copy-repository-name"
                data-testid="copy-repository-name"
                className={styles.input}
                value={copyName}
                maxLength={63}
                disabled={busy || copyAccepted}
                aria-invalid={!validCopyName}
                aria-describedby="copy-repository-name-hint"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setCopyName(event.target.value);
                  setPhase((current) => current === 'copy-error' || current === 'copy-retained' ? 'picking' : current);
                }}
              />
              <p id="copy-repository-name-hint" className={styles.hint}>{t('gitlabRepository.nameHint')}</p>
            </div>
          ) : null}
          {targetPath ? (
            <div className={styles.path}>
              <span>{t(mode === 'move' ? 'gitlabRepository.transferPath' : 'gitlabRepository.copyPath')}</span>
              <code>{targetPath}</code>
            </div>
          ) : null}
          {phase === 'move-error' ? <p className={styles.error} role="alert">{t(moveErrorKey)}</p> : null}
          {phase === 'copy-error' ? <p className={styles.error} role="alert">{t('gitlabRepository.copyFailed')}</p> : null}
          {phase === 'copy-retained' && localCopy ? (
            <div className={styles.feedback} role="alert" data-testid="gitlab-copy-retained">
              <p className={styles.error}>{t(copyConnectError)}</p>
              <p className={styles.sentence}>{t('gitlabRepository.copyRetained', { name: localCopy.project.name })}</p>
            </div>
          ) : null}
          {phase === 'copy-accepted' && localCopy ? (
            <div className={styles.feedback} role="status" data-testid="gitlab-copy-accepted">
              <p className={styles.sentence}>{t('gitlabRepository.copying')}</p>
            </div>
          ) : null}
        </div>
      </DialogBody>
      <DialogFooter>
        {localCopy && onOpenLocalCopy ? (
          <Button variant="ghost" disabled={busy} onClick={() => onOpenLocalCopy(localCopy)} data-testid="open-retained-gitlab-copy">
            {t('gitlabRepository.copyOpen')}
          </Button>
        ) : null}
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t('publish.cancel')}</Button>
        <Button variant="primary" disabled={ctaDisabled} onClick={() => { void onConfirm(); }} data-testid="move-gitlab-project-cta">
          {t(mode === 'move'
            ? phase === 'moving' ? 'gitlabRepository.transferring' : 'gitlabRepository.transfer'
            : phase === 'duplicating' || phase === 'connecting-copy' || copyAccepted
              ? 'gitlabRepository.copying'
              : localCopy ? 'gitlabRepository.copyRetry' : 'gitlabRepository.copy')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
