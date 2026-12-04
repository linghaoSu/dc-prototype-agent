import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { GitLabScaffoldStatus, ProjectGitLabSetupStatus, WorkspaceCollabContext } from '@open-design/contracts';
import { Button } from '@open-design/components';

import type { Project } from '../types';
import { fetchProjectGitLabSetupStatus, ProjectGitLabRequestError, retryProjectScaffold } from '../providers/project-gitlab';
import { resolveBoundProjectWorkspaceContext } from '../collab/useWorkspaceContext';
import { useProjectFileEvents } from '../providers/project-events';
import { AgentIcon } from './AgentIcon';
import { ChatComposer } from './ChatComposer';
import { Icon } from './Icon';
import { useWorkspaceTabsDockRef } from './workspaceTabsDock';
import { useI18n } from '../i18n';
import { authSessionAuthorityGeneration, subscribeAuthSession } from '../runtime/auth/use-auth-session';
import { connectSheetView } from '../runtime/team-work/connect-sheet-state';
import { formatAttachmentSize, splitFileName } from '../runtime/chat/attachment';
import { looksLikeImageName } from '../runtime/chat/staged-attachment';
import { agentDisplayName, agentIconId } from '../utils/agentLabels';
import {
  projectSplitStyle,
  readSavedChatPanelWidth,
  resolveProjectSplitLayout,
  workspacePanelTrackForMinWidth,
  writeProjectSplitLayout,
} from './project-split-layout';
import styles from './ProjectCreationPendingView.module.css';

interface Props {
  project?: Project | null;
  projectName?: string;
  prompt: string;
  /** The files the user staged on Home. Still local `File` objects here. */
  files?: readonly File[];
  agentId?: string | null;
  /**
   * F14d §8.1 E–G: the project is being created in a GitLab team. The view
   * follows `scaffold-changed` (and polls `GET /gitlab/status` every 5 s) and
   * shows step copy, then a failed state with Retry/Details, until `ready`.
   */
  scaffold?: {
    teamName: string | null;
    workspaceContext: WorkspaceCollabContext | null;
    onSettled: (state: 'ready' | 'failed', project: Project | null, workspaceContext?: WorkspaceCollabContext | null) => void;
    /** An existing project creating a remote repository names its concrete
     * destination and preserves the local-history distinction in every step. */
    mode?: 'create' | 'connect' | 'existing';
    /** The 202 connect response is authoritative before metadata.gitlab exists. */
    initialStatus?: GitLabScaffoldStatus;
    /** A new explicit 202 reseals a failed plan and starts a fresh reader. */
    setupRevision?: number;
    onInspectExistingRepository?: () => void;
    repositoryPath?: string;
    /** A 202 destination is a selector hint; a fresh directory and status read
     * still have to authorize it after READY changes the persisted binding. */
    destination?: { workspaceId: string; workspaceMemberId: string };
    /** Test seams. */
    fetchStatus?: typeof fetchProjectGitLabSetupStatus;
    retry?: typeof retryProjectScaffold;
    resolveWorkspaceContext?: typeof resolveBoundProjectWorkspaceContext;
    pollMs?: number;
  } | null;
}

const SCAFFOLD_STEP_KEY = {
  verify_access: 'teamWork.step.verify_access',
  create_repo: 'teamWork.step.create_repo',
  bootstrap: 'teamWork.step.bootstrap',
  protect: 'teamWork.step.protect',
  protect_tags: 'teamWork.step.protect_tags',
  own_line: 'teamWork.step.own_line',
  probe_pages: 'teamWork.step.probe_pages',
  inspect_repo: 'gitlabRepository.existing.step.inspect_repo',
  import_history: 'gitlabRepository.existing.step.import_history',
  prepare_work_line: 'gitlabRepository.existing.step.prepare_work_line',
} as const;

const CONNECT_STEP_KEY = {
  verify_access: 'gitlabRepository.step.verify_access',
  create_repo: 'gitlabRepository.step.create_repo',
  bootstrap: 'gitlabRepository.step.bootstrap',
  protect: 'gitlabRepository.step.protect',
  protect_tags: 'gitlabRepository.step.protect_tags',
  own_line: 'gitlabRepository.step.own_line',
  probe_pages: 'gitlabRepository.step.probe_pages',
  inspect_repo: 'gitlabRepository.existing.step.inspect_repo',
  import_history: 'gitlabRepository.existing.step.import_history',
  prepare_work_line: 'gitlabRepository.existing.step.prepare_work_line',
} as const;

const SCAFFOLD_REASON_KEY: Record<string, 'teamWork.reason.GITLAB_MAINTAINER_REQUIRED' | 'teamWork.reason.GITLAB_PROJECT_EXISTS' | 'teamWork.reason.GITLAB_SCOPE_UPGRADE_REQUIRED' | 'teamWork.reason.GITLAB_SESSION_REVOKED' | 'teamWork.reason.DAEMON_RESTARTED' | 'teamWork.reason.GITLAB_UNAVAILABLE'> = {
  GITLAB_MAINTAINER_REQUIRED: 'teamWork.reason.GITLAB_MAINTAINER_REQUIRED',
  GITLAB_PROJECT_EXISTS: 'teamWork.reason.GITLAB_PROJECT_EXISTS',
  GITLAB_SCOPE_UPGRADE_REQUIRED: 'teamWork.reason.GITLAB_SCOPE_UPGRADE_REQUIRED',
  GITLAB_SESSION_REVOKED: 'teamWork.reason.GITLAB_SESSION_REVOKED',
  DAEMON_RESTARTED: 'teamWork.reason.DAEMON_RESTARTED',
  GITLAB_UNAVAILABLE: 'teamWork.reason.GITLAB_UNAVAILABLE',
};

function scaffoldReasonKey(scaffold: GitLabScaffoldStatus, mode: 'create' | 'connect' | 'existing') {
  if (mode === 'existing') {
    if (scaffold.code === 'GITLAB_ASSOCIATION_REF_MOVED') return 'gitlabRepository.existing.refMoved' as const;
    if (scaffold.code === 'GITLAB_REPOSITORY_ALREADY_LINKED') return 'gitlabRepository.existing.alreadyLinked' as const;
    if (scaffold.code === 'GITLAB_ASSOCIATION_CONFLICTS' || scaffold.code === 'GITLAB_ASSOCIATION_UNSUPPORTED') return 'gitlabRepository.existing.failed' as const;
    if (scaffold.code === 'GITLAB_MAINTAINER_REQUIRED') return 'gitlabRepository.existing.forbidden' as const;
    if (scaffold.code === 'GITLAB_SCOPE_UPGRADE_REQUIRED') return 'gitlabRepository.existing.scope' as const;
    return scaffold.code ? SCAFFOLD_REASON_KEY[scaffold.code] : undefined;
  }
  if (mode === 'connect') {
    if (scaffold.code === 'GITLAB_PROJECT_EXISTS') return 'gitlabRepository.setupNameTaken' as const;
    return connectSheetView({ kind: 'error', code: scaffold.code ?? 'unknown', message: '' }, null).reasonKey;
  }
  return scaffold.code ? SCAFFOLD_REASON_KEY[scaffold.code] : undefined;
}

/**
 * Scaffold progress strip (E–G). Pure function of the latest status; the
 * hook below owns the polling and the SSE subscription.
 */
function ScaffoldStrip({ scaffold, teamName, webUrl, projectName, retrying, onRetry, onInspectExistingRepository, t, repositoryPath, mode = 'create' }: {
  scaffold: GitLabScaffoldStatus;
  teamName: string | null;
  webUrl: string | null;
  projectName: string;
  retrying: boolean;
  onRetry: () => void;
  onInspectExistingRepository?: () => void;
  t: ReturnType<typeof useI18n>['t'];
  mode?: 'create' | 'connect' | 'existing';
  repositoryPath?: string;
}) {
  const [details, setDetails] = useState(false);
  if (scaffold.state === 'failed') {
    const reasonKey = scaffoldReasonKey(scaffold, mode);
    return (
      <div className={styles.scaffold} data-testid="scaffold-failed" data-code={scaffold.code ?? ''}>
        <div className={styles.scaffoldTitle}>
          <span aria-hidden="true">⚠ </span>
          {mode === 'existing'
            ? repositoryPath ? t('gitlabRepository.existing.failedTitle', { path: repositoryPath }) : t('gitlabRepository.existing.failedProjectTitle', { name: projectName })
            : mode === 'connect'
            ? repositoryPath
              ? t('gitlabRepository.failedTitle', { path: repositoryPath })
              : t('gitlabRepository.failedProjectTitle', { name: projectName })
            : teamName ? t('teamWork.failedIn', { team: teamName }) : t('teamWork.failedPersonal')}
        </div>
        {mode !== 'create' && !repositoryPath && teamName
          ? <div className={styles.scaffoldBody}>{t('gitlabRepository.destinationLabel', { name: teamName })}</div> : null}
        <div className={styles.scaffoldBody}>{t('teamWork.failedSafe')}</div>
        <div className={styles.scaffoldActions}>
          <Button size="sm" onClick={onRetry} disabled={retrying} data-testid="scaffold-retry">{retrying ? t('teamWork.retrying') : t('teamWork.tryAgain')}</Button>
          {mode === 'existing' && onInspectExistingRepository ? <Button size="sm" variant="ghost" disabled={retrying} onClick={onInspectExistingRepository} data-testid="scaffold-reinspect">{t('gitlabRepository.existing.reinspect')}</Button> : null}
          <Button size="sm" variant="ghost" onClick={() => setDetails((v) => !v)} aria-expanded={details}>{t('teamWork.details')}</Button>
        </div>
        {details ? (
          <div className={styles.scaffoldDetails} data-testid="scaffold-details">
            <div>{reasonKey ? t(reasonKey) : t('teamWork.reason.other', { code: scaffold.code ?? 'unknown' })}</div>
            {webUrl ? <a href={webUrl} target="_blank" rel="noopener noreferrer">{t('teamWork.openInGitLab')}</a> : null}
          </div>
        ) : null}
      </div>
    );
  }
  const stepKey = mode !== 'create' ? CONNECT_STEP_KEY[scaffold.step] : SCAFFOLD_STEP_KEY[scaffold.step];
  return (
    <div className={styles.scaffold} data-testid="scaffold-pending" data-step={scaffold.step}>
      <div className={styles.scaffoldTitle}>
        <span className="dot" data-active="true" />{' '}
        {mode === 'existing'
          ? repositoryPath ? t('gitlabRepository.existing.pendingTitle', { path: repositoryPath }) : t('gitlabRepository.existing.pendingProjectTitle', { name: projectName })
          : mode === 'connect'
          ? repositoryPath
            ? t('gitlabRepository.pendingTitle', { path: repositoryPath })
            : t('gitlabRepository.pendingProjectTitle', { name: projectName })
          : teamName ? t('teamWork.creatingIn', { name: projectName, team: teamName }) : t('teamWork.creatingPersonal', { name: projectName })}
      </div>
      {mode !== 'create' && !repositoryPath && teamName
        ? <div className={styles.scaffoldBody}>{t('gitlabRepository.destinationLabel', { name: teamName })}</div> : null}
      <div className={styles.scaffoldBody}>{t(mode === 'existing' ? 'gitlabRepository.existing.pendingBody' : mode === 'connect' ? 'gitlabRepository.pendingBody' : 'teamWork.settingUp')}</div>
      <div className={styles.scaffoldStep}>{t(stepKey as Parameters<typeof t>[0])}</div>
    </div>
  );
}

function useScaffoldStatus(project: Project | null | undefined, cfg: NonNullable<Props['scaffold']> | null | undefined, authorityEpoch: number) {
  const fetchStatus = cfg?.fetchStatus ?? fetchProjectGitLabSetupStatus;
  const retry = cfg?.retry ?? retryProjectScaffold;
  const initial = (project?.metadata as { gitlab?: { scaffold?: GitLabScaffoldStatus; webUrl?: string } } | undefined)?.gitlab;
  const [status, setStatus] = useState<{ scaffold: GitLabScaffoldStatus | null; webUrl: string | null }>({ scaffold: cfg?.initialStatus ?? initial?.scaffold ?? null, webUrl: initial?.webUrl || null });
  const [retrying, setRetrying] = useState(false);
  const [bump, setBump] = useState(0);
  const alive = useRef(true);
  const requestPending = useRef(false);
  const settled = useRef(false);
  const latest = useRef({ cfg, project });
  useLayoutEffect(() => { latest.current = { cfg, project }; });
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const isCurrent = useCallback(() => alive.current && authorityEpoch === authSessionAuthorityGeneration(), [authorityEpoch]);
  const enabled = Boolean(cfg && project);
  const projectId = project?.id;
  const workspaceContext = cfg?.workspaceContext;
  const destination = cfg?.destination;
  const persistedWorkspaceId = project?.workspaceId;
  const mode = cfg?.mode ?? 'create';
  const resolveWorkspaceContext = cfg?.resolveWorkspaceContext ?? resolveBoundProjectWorkspaceContext;

  const refresh = useCallback(async () => {
    if (!projectId || !isCurrent() || requestPending.current || settled.current) return;
    requestPending.current = true;
    try {
      let body: ProjectGitLabSetupStatus;
      let readyContext = workspaceContext;
      if (mode === 'create' && persistedWorkspaceId && readyContext?.workspaceId !== persistedWorkspaceId) {
        readyContext = await resolveWorkspaceContext(persistedWorkspaceId, { fresh: true });
        if (!isCurrent() || !readyContext) return;
      }
      try {
        body = await fetchStatus(projectId, readyContext);
      } catch (error) {
        if (!(error instanceof ProjectGitLabRequestError)
          || (error.status !== 403 && error.status !== 404)
          || !destination || !isCurrent()) throw error;
        const target = await resolveWorkspaceContext(destination.workspaceId, { fresh: true });
        if (!isCurrent() || !target || target.workspaceMemberId !== destination.workspaceMemberId) return;
        const candidate = await fetchStatus(projectId, target);
        if (!isCurrent() || !candidate.gitlab || (candidate.scaffold ?? candidate.gitlab.scaffold)?.state !== 'ready') return;
        body = candidate;
        readyContext = target;
      }
      if (!isCurrent()) return;
      if (body.projectId !== projectId) return;
      const scaffold = body.scaffold ?? body.gitlab?.scaffold ?? null;
      // The scaffold-only pending connect response cannot promote the project
      // to GitLab-backed storage, even if a malformed response says READY.
      if (scaffold?.state === 'ready' && !body.gitlab) return;
      setStatus({ scaffold, webUrl: body.gitlab?.webUrl || null });
      if (scaffold && scaffold.state !== 'pending') {
        settled.current = true;
        const currentProject = latest.current.project;
        const currentCfg = latest.current.cfg;
        if (currentProject && currentCfg) {
          const updated: Project = scaffold.state === 'ready' && body.gitlab
            ? { ...currentProject,
                ...(readyContext ? { workspaceId: readyContext.workspaceId } : {}),
                metadata: { ...(currentProject.metadata ?? {}), gitlab: { ...body.gitlab, scaffold } } as Project['metadata'] }
            : currentProject;
          currentCfg.onSettled(scaffold.state, updated, readyContext);
        }
      }
    } catch {
      // Keep the accepted response visible while a transient status read fails.
    } finally { requestPending.current = false; }
  }, [destination, fetchStatus, isCurrent, mode, persistedWorkspaceId, projectId, resolveWorkspaceContext, workspaceContext]);

  useProjectFileEvents(enabled ? projectId ?? null : null, enabled, (event) => {
    if (event.type === 'scaffold-changed' && isCurrent()) { settled.current = false; setBump((n) => n + 1); }
  }, {}, workspaceContext ?? null);

  useEffect(() => { if (enabled) void refresh(); }, [enabled, bump, refresh]);
  useEffect(() => {
    if (!enabled || status.scaffold?.state === 'failed' || status.scaffold?.state === 'ready') return;
    const id = setInterval(() => { void refresh(); }, cfg?.pollMs ?? 5000);
    return () => clearInterval(id);
  }, [enabled, status.scaffold?.state, refresh, cfg?.pollMs]);

  const retryPending = useRef(false);
  const onRetry = useCallback(async () => {
    if (!projectId || !isCurrent() || retryPending.current) return;
    retryPending.current = true;
    setRetrying(true);
    try {
      await retry(projectId, workspaceContext);
      if (!isCurrent()) return;
      settled.current = false;
      setStatus((current) => ({ ...current, scaffold: current.scaffold ? { ...current.scaffold, state: 'pending', code: null, attempt: current.scaffold.attempt + 1 } : current.scaffold }));
      setBump((n) => n + 1);
    } catch {
      // The failed strip stays available to retry again.
    } finally {
      retryPending.current = false;
      if (isCurrent()) setRetrying(false);
    }
  }, [isCurrent, retry, projectId, workspaceContext]);
  const onInspect = () => {
    if (isCurrent() && !retryPending.current && status.scaffold?.state === 'failed' && latest.current.cfg?.mode === 'existing') {
      latest.current.cfg.onInspectExistingRepository?.();
    }
  };
  return { ...status, retrying, onRetry, onInspect };
}

/** One staged file, resolved to everything the card needs without a request. */
interface PendingAttachmentCard {
  key: string;
  base: string;
  ext: string;
  size: string | null;
  kind: 'image' | 'file';
}

const ensureNoPendingProject = () => Promise.resolve(null);
const ignorePendingComposerAction = () => undefined;
const makePendingComposerInert = (node: HTMLDivElement | null) => {
  // React 18's DOM runtime drops the boolean `inert` attribute even though
  // current React typings expose it. Set the standards-based attribute on the
  // node so keyboard focus is blocked as well as pointer interaction.
  node?.setAttribute('inert', '');
};

/** Object URL for an image card, or null where unavailable (e.g. jsdom). */
function createPreviewUrl(file: File): string | null {
  try {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
    return URL.createObjectURL(file);
  } catch {
    // Hardened/older contexts: fall back to the doc card's grey plate.
    return null;
  }
}

function revokePreviewUrl(url: string): void {
  try {
    URL.revokeObjectURL?.(url);
  } catch {
    // Already revoked, or unsupported — nothing to clean up.
  }
}

interface ChatProps {
  statusSlot?: ReactNode;
  projectName: string;
  prompt: string;
  /** The files the user staged on Home. Still local `File` objects here. */
  files?: readonly File[];
  agentId?: string | null;
}

/**
 * The hand-off's chat card: the project title, the prompt the user just
 * typed (with its staged files), an assistant row that says "Preparing…", and
 * the real ChatComposer made inert. `ProjectCreationPendingView` draws it as
 * the chat column of the whole pending frame; ProjectView draws the very same
 * card on top of its chat column while the first transcript settles
 * (`creationHandoff`, OPEND-2170), so the column never switches to another
 * loading form between the create answering and the auto-sent turn painting.
 *
 * Read-free like the frame around it: everything here is already in this tab.
 */
export function ProjectCreationPendingChat({
  statusSlot,
  projectName,
  prompt,
  files,
  agentId,
}: ChatProps) {
  const { t } = useI18n();
  const agentName = agentDisplayName(agentId) ?? t('assistant.role');
  const iconId = agentIconId(agentId);

  const cards = useMemo<PendingAttachmentCard[]>(() => {
    const staged = files ?? [];
    return staged.map((file, index) => {
      const { base, ext } = splitFileName(file.name);
      return {
        key: `${index}:${file.name}`,
        base,
        ext,
        size: formatAttachmentSize(file.size),
        kind: looksLikeImageName(file.name, file.type) ? 'image' as const : 'file' as const,
      };
    });
  }, [files]);

  // Image cards preview the staged file itself; the upload has not happened
  // yet, so there is no project raw URL to point at. Creation and revocation
  // are paired inside one `files`-keyed effect (the StrictMode-safe shape from
  // DesignSystemAssetDropzone): the cleanup revokes exactly the URLs its own
  // setup created, so StrictMode's simulated unmount cannot leave a memoized
  // list of dead blob: links for the remount to hand to <img>.
  const [previewUrls, setPreviewUrls] = useState<ReadonlyArray<string | null>>([]);
  useEffect(() => {
    const next = (files ?? []).map((file) =>
      looksLikeImageName(file.name, file.type) ? createPreviewUrl(file) : null,
    );
    setPreviewUrls(next);
    return () => {
      for (const url of next) if (url) revokePreviewUrl(url);
    };
  }, [files]);

  return (
    <div
      className={`pane ${styles.chatPane}`}
      data-testid="project-creation-pending-chat"
      data-creation-handoff=""
    >
      {/* No project-name header: the name is shown once, in the switcher
          docked above this card, exactly as the real chat card it hands off
          to (OPEND-3128). */}
      <div className="chat-log-wrap">
        <div className="chat-log" aria-busy="true">
          {prompt || cards.length > 0 ? (
            <div className="msg user">
              {/* Attachments above, bubble below, right edges aligned —
                  the same `.msg-stack` the transcript uses. */}
              <div className="msg-stack">
                {cards.length > 0 ? (
                  <div className="msg-att-wrap">
                    <div
                      className="user-attachments msg-att"
                      data-testid="pending-attachment-row"
                    >
                      {cards.map((card, index) => (card.kind === 'image' && previewUrls[index] ? (
                        <span key={card.key} className="msg-att-img">
                          <span className="msg-att-ph">
                            <img className="msg-att-mini" src={previewUrls[index] ?? undefined} alt="" />
                          </span>
                        </span>
                      ) : (
                        <span key={card.key} className="msg-att-doc">
                          <Icon name="file" size={15} className="msg-att-fi" />
                          <span className="msg-att-tx">
                            <span className="msg-att-nm">
                              <span className="msg-att-base">{card.base}</span>
                              {card.ext ? (
                                <span className="msg-att-ext">{card.ext}</span>
                              ) : null}
                            </span>
                            <span className="msg-att-meta">{card.size ?? ''}</span>
                          </span>
                        </span>
                      )))}
                    </div>
                  </div>
                ) : null}
                {prompt ? (
                  <div className="user-text-wrap">
                    <div className="user-text user-bubble">{prompt}</div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
          {statusSlot ?? (<div className="msg assistant">
            <div className="role">
              <AgentIcon id={iconId} size={20} className="role-agent-icon" />
              <span className="role-name">{agentName}</span>
            </div>
            <div className="assistant-flow">
              <div
                className="assistant-footer"
                data-streaming="true"
                data-last="true"
              >
                <span className="dot" data-active="true" />
                <span className="assistant-label shimmer-text shimmer-prepare">
                  {t('assistant.statusPreparing')}
                </span>
              </div>
            </div>
          </div>)}
        </div>
      </div>
      <div
        className={`chat-composer-slot ${styles.pendingComposer}`}
        data-testid="pending-chat-composer-shell"
        ref={makePendingComposerInert}
        aria-disabled="true"
      >
        <ChatComposer
          projectId={null}
          projectFiles={[]}
          streaming={false}
          sendDisabled
          inputDisabled
          composerPlaceholder={t('chat.composerPlaceholder')}
          onEnsureProject={ensureNoPendingProject}
          onSend={ignorePendingComposerAction}
          onStop={ignorePendingComposerAction}
        />
      </div>
    </div>
  );
}

/**
 * Immediate, read-free handoff shown while POST /api/projects is still
 * settling. It deliberately mirrors the first ProjectView frame without
 * mounting ProjectView itself: an optimistic project has not been authorized
 * or persisted yet, so no project-owned API, SSE, file, or presence reads may
 * start from this surface.
 *
 * "Read-free" is about the network, not about the screen. Everything this
 * frame draws is already in this tab: the project name and prompt the user
 * just typed, the workspace tab strip App already renders, and the staged
 * files — which are `File` objects the picker handed us, so their thumbnails
 * come from `URL.createObjectURL`, not from `/api/projects/:id/raw`.
 *
 * The layout is copied from the frame that replaces it (ProjectView's split,
 * ChatPane's header and user message, DesignFilesPanel's empty state) so the
 * hand-off does not re-flow the page. Where a control cannot work yet it is
 * rendered disabled rather than omitted — an omitted control moves everything
 * next to it, which is exactly the jump this frame is here to avoid.
 *
 * The composer at the bottom is the real ChatComposer made inert: the frame
 * already looks like the project the user is about to land in, and
 * ProjectView's own composer takes over in place once the id is confirmed.
 */
export function ProjectCreationPendingView(props: Props) {
  // Subscribe without fetching: an optimistic frame must remain read-free.
  const authorityEpoch = useSyncExternalStore(subscribeAuthSession, authSessionAuthorityGeneration, authSessionAuthorityGeneration);
  return <ProjectCreationPendingFrame key={JSON.stringify([props.project?.id ?? null, props.scaffold?.workspaceContext ?? null, props.scaffold?.setupRevision ?? null, authorityEpoch])} {...props} authorityEpoch={authorityEpoch} />;
}

function ProjectCreationPendingFrame({
  project,
  projectName,
  prompt,
  files,
  agentId,
  scaffold: scaffoldCfg = null,
  authorityEpoch,
}: Props & { authorityEpoch: number }) {
  const { t } = useI18n();
  const scaffoldState = useScaffoldStatus(project, scaffoldCfg, authorityEpoch);
  // Same registry ProjectView uses, so WorkspaceTabsBar portals the real strip
  // above the chat card here too and the chrome row stays collapsed across the
  // hand-off instead of rising for one frame.
  const tabsDockRef = useWorkspaceTabsDockRef();

  // OPEND-3207 · this frame and the ProjectView that replaces it must show
  // the chat column at the same width, or the column moves at the hand-off.
  // Both resolve it through `resolveProjectSplitLayout`: the saved width
  // first (already in the inline style below, so even the pre-measure paint
  // is right), else the equal split of the measured container.
  const splitRef = useRef<HTMLDivElement | null>(null);
  const savedChatPanelWidth = useMemo(readSavedChatPanelWidth, []);
  useLayoutEffect(() => {
    const split = splitRef.current;
    if (!split) return undefined;
    const apply = (options: { animate?: boolean } = {}) => {
      const layout = resolveProjectSplitLayout(split.clientWidth, savedChatPanelWidth);
      writeProjectSplitLayout(split, layout.chatPanelWidth, layout.workspacePanelTrack, options);
    };
    // Settle the first write without the `.split` transition; the
    // `clientWidth` read has already committed the provisional inline width.
    apply({ animate: false });
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => apply());
      observer.observe(split);
      return () => observer.disconnect();
    }
    const onWindowResize = () => apply();
    window.addEventListener('resize', onWindowResize);
    return () => window.removeEventListener('resize', onWindowResize);
  }, [savedChatPanelWidth]);

  // The `.app` shell belongs to App.tsx, which wraps this view and ProjectView
  // in the same element so React reconciles one `div.app` across the hand-off
  // instead of mounting a second one and replaying its entrance animation.
  return (
    <>
      <div
        ref={splitRef}
        className={`split ${styles.split}`}
        style={projectSplitStyle(
          false,
          savedChatPanelWidth.width,
          workspacePanelTrackForMinWidth(
            resolveProjectSplitLayout(0, savedChatPanelWidth).workspacePanelMinWidth,
          ),
        )}
        data-testid="project-creation-pending-view"
      >
        <div className="split-chat-slot">
          {/* Workspace tab-strip dock, identical to ProjectView's. */}
          <div
            className="split-chat-tabs-dock"
            data-testid="workspace-tabs-dock"
            ref={tabsDockRef}
          >
            <button
              type="button"
              className="split-chat-collapse"
              disabled
              tabIndex={-1}
              aria-hidden="true"
            >
              <Icon name="panel-left" size={16} />
            </button>
          </div>
          <ProjectCreationPendingChat
            projectName={projectName ?? project?.name ?? ''}
            prompt={prompt}
            files={files}
            agentId={agentId}
            statusSlot={scaffoldCfg && scaffoldState.scaffold ? (
              <ScaffoldStrip
                scaffold={scaffoldState.scaffold}
                teamName={scaffoldCfg.teamName}
                webUrl={scaffoldState.webUrl}
                projectName={projectName ?? project?.name ?? ''}
                retrying={scaffoldState.retrying}
                onRetry={() => { void scaffoldState.onRetry(); }}
                onInspectExistingRepository={scaffoldCfg.onInspectExistingRepository ? scaffoldState.onInspect : undefined}
                t={t}
                mode={scaffoldCfg.mode}
                repositoryPath={scaffoldCfg.repositoryPath}
              />
            ) : null}
          />
        </div>
        <div className="split-resize-handle" aria-hidden="true" />
        <section className={`workspace ${styles.workspace}`} aria-label={t('designFiles.title')}>
          <div className="ws-tabs-shell">
            <div className="ws-tabs-bar" role="tablist" aria-label={t('designFiles.title')}>
              <div
                className="ws-tab design-files-tab active"
                role="tab"
                aria-selected="true"
              >
                <span className="tab-icon" aria-hidden="true">
                  <Icon name="grid" size={14} />
                </span>
                <span className="ws-tab-label">{t('designFiles.title')}</span>
              </div>
            </div>
            <span className={styles.addIcon} aria-hidden="true">
              <Icon name="plus" size={16} />
            </span>
          </div>
          {/* DesignFilesPanel's own shell and empty pill, so the sentence sits
              in the same place before and after the hand-off. */}
          <div className="df-panel">
            <div className="df-main">
              <div className="df-topbar">
                <div className="df-topbar-left">
                  <nav className="df-breadcrumbs" aria-label={t('designFiles.crumbs')}>
                    <span className="df-breadcrumb-current">{t('designFiles.crumbs')}</span>
                  </nav>
                </div>
                <div className="df-topbar-right" />
              </div>
              <div className="df-body">
                <div className="df-empty" data-testid="pending-design-files-empty">
                  <div className="df-empty-pill">
                    <span className="df-empty-title">{t('designFiles.empty')}</span>
                    <div className="df-empty-actions">
                      <button type="button" className="df-empty-cta df-empty-cta-primary" disabled>
                        <Icon name="pencil" size={13} />
                        <span>{t('designFiles.newSketch')}</span>
                      </button>
                      <button type="button" className="df-empty-cta df-empty-cta-doc" disabled>
                        <Icon name="file" size={13} />
                        <span>{t('designFiles.newDocument')}</span>
                      </button>
                      <button type="button" className="df-empty-cta df-empty-cta-upload" disabled>
                        <Icon name="upload" size={13} />
                        <span>{t('designFiles.upload.label')}</span>
                      </button>
                      <button type="button" className="df-empty-cta df-empty-cta-secondary" disabled>
                        <Icon name="globe" size={13} />
                        <span>{t('workspace.newBrowser')}</span>
                      </button>
                      <button type="button" className="df-empty-cta df-empty-cta-tertiary" disabled>
                        <Icon name="blocks" size={14} />
                        <span>{t('dsManager.createTitle')}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </>
  );
}
