import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { stampAutoSendRequirements } from './runtime/home-requirements-intent';
import { useLatestRef } from './hooks/useLatestRef';
import { flushSync } from 'react-dom';
import { AnimatePresence, motion, MotionConfig } from 'motion/react';
import { Button } from '@open-design/components';
import { reportAgentDetectDiagnostics } from './analytics/agent-detect';
import { installIntraPageFocusFilter } from './lib/intra-page-focus';
import { useAnalytics } from './analytics/provider';
import {
  trackExperienceSurveyDismissed,
  trackExperienceSurveySent,
  trackExperienceSurveyShown,
  trackFileUploadResult,
  trackProjectCreateResult,
} from './analytics/events';
import { deriveUploadCohort } from './analytics/upload-tracking';
import { setPendingDesignSystemCreateEntry } from './analytics/ds-create-entry';
import { detectClientType } from './analytics/identity';
import {
  stashOnboardingEntryForProject,
  type OnboardingEntry,
} from './onboarding/onboarding-entry';
import {
  deriveConfigureGlobals,
  projectKindFromMetadataToTracking,
  fidelityToTracking,
} from '@open-design/contracts/analytics';
import type {
  ConnectProjectResponse,
  DuplicateProjectResponse,
  GitLabScaffoldStatus,
  ProjectGitLabTransferResponse,
  ChatSessionMode,
  CreateProjectExampleReference,
  LocalCatalogScope,
  RunContextSelection,
  WorkspaceCollabContext,
  WorkspaceInvalidationSsePayload,
  ProjectWorkspaceScope,
  ProjectScenarioTaskProfile,
  WorkspaceProjectSummary,
} from '@open-design/contracts';
import { DEFAULT_UNSELECTED_SCENARIO_PLUGIN_ID, DESIGN_LOOM_PRODUCT } from '@open-design/contracts';
import { EntryView } from './components/EntryView';
import type {
  OptimisticProjectCreationHandoff,
  ProjectTitleHint,
} from './components/EntryShell';
import type { IntegrationTab } from './components/IntegrationsView';
import { MarketplaceView } from './components/MarketplaceView';
import { PluginDetailView } from './components/PluginDetailView';
import type { CreateInput, ImportClaudeDesignOutcome } from './components/NewProjectPanel';
import {
  MemoryToast,
  memoryToastSubscriptionMode,
} from './components/MemoryToast';
import { Toast } from './components/Toast';
import { CenteredLoader } from './components/Loading';
import { PetOverlay, type PetTaskCenter } from './components/pet/PetOverlay';
import { buildPetTaskCenter } from './components/pet/taskCenter';
import { migrateCustomPetAtlas } from './components/pet/pets';
import {
  ProjectView,
  type ProjectRenameFenceToken,
  type ProjectNameAuthorityResolution,
} from './components/ProjectView';
import { ProjectCreationPendingView } from './components/ProjectCreationPendingView';
import { PublicGitLabProjectView } from './components/PublicGitLabProjectView';
import { projectsForWorkspaceChrome } from './runtime/workspace-chrome-projects';
import { ConnectToTeamSheet, type ConnectRepositoryDestination } from './components/ConnectToTeamSheet';
import { isLegacyHubTeamShare } from './components/LegacyTeamShareNotice';
import { ExistingGitLabRepositorySheet } from './components/ExistingGitLabRepositorySheet';
import { MoveGitLabProjectSheet } from './components/MoveGitLabProjectSheet';
import { authSessionAuthorityGeneration, isMultiUser, useAuthSession } from './runtime/auth/use-auth-session';
import { useRepositoryConnectRecovery } from './runtime/team-work/use-repository-connect-recovery';
import { ExperienceSurvey } from './components/ExperienceSurvey';
import { TooltipLayer } from './components/TooltipLayer';
import {
  openWorkspaceTab,
  removeWorkspaceProjectTabs,
  WorkspaceTabsBar,
} from './components/WorkspaceTabsBar';
import { WorkspaceTopRightAccountCluster } from './components/EntryNavRail';
import { ProjectWorkspaceRecoveryTip } from './components/ProjectWorkspaceRecoveryTip';
import {
  DesignSystemCreationFlow,
  DesignSystemDetailView,
} from './components/DesignSystemFlow';
import {
  IframeKeepAliveProvider,
  useIframeKeepAlivePool,
} from './components/IframeKeepAlivePool';
import {
  SettingsDialog,
  switchApiProtocolConfig,
  updateCurrentApiProtocolConfig,
  type SettingsSection,
  type SettingsHighlight,
} from './components/SettingsDialog';
import { PrivacyConsentModal } from './components/PrivacyConsentModal';
import {
  clearHomeComposerAttachments,
  stashHomeComposerAttachments,
} from './state/home-composer-stash';
import {
  daemonIsLive,
  fetchAppVersionInfo,
  fetchAgentsStream,
  fetchDesignSystems,
  fetchDesignTemplates,
  invalidateProjectFilesCache,
  fetchPromptTemplates,
  fetchSkills,
  openExternalUrl,
  prepareChatAttachmentFiles,
  uploadProjectFiles,
  replaceProjectWorkingDir,
} from './providers/registry';
import { CHAT_ATTACHMENTS_DIR } from '@open-design/contracts';
import { openFirstPartyExternalLinkFromClick } from './first-party-external-link';
import { RUNS_CHANGED_EVENT, listProjectRunsWithScope } from './providers/daemon';
import { feishuReturnResultFromLocation } from './providers/feishu';
import {
  WorkspaceMemberDirectoryPreloader,
} from './collab/WorkspaceMemberDirectoryPreloader';
import { useWorkspaceInvalidation } from './collab/workspace-events';
import { useWorkspaceSnapshotActivation } from './collab/workspace-snapshot-activation';
import { workspaceProjectHeaders } from './collab/workspace-identity';
import {
  beginWorkspaceScopedRead,
  currentWorkspaceAccountGeneration,
  notifyWorkspaceContextRefresh,
  resolveBoundProjectWorkspaceContext,
  resolveCurrentWorkspaceContextReadWitness,
  useWorkspaceContext,
  workspaceIdentityCacheKey,
  workspaceResourceReadContext,
} from './collab/useWorkspaceContext';
import {
  projectResourceReadsCanStart,
  useProjectRouteWorkspaceContext,
} from './collab/useProjectRouteWorkspaceContext';
import { deriveTabIdentityScope, UNSET_ACCOUNT_BUCKET } from './collab/tab-scope';
import { CommunityView } from './components/CommunityView';
import { seedHomeComposerPrompt } from './components/HomeView';
import {
  createPluginUseHandoff,
  stashHomePromptHandoff,
} from './components/home-hero/plugin-authoring';
import { goBack, navigate, useRoute, type Route } from './router';
import { myRecentProjectsScope, recordMyProjectOpen } from './state/my-recent-projects';
import { pinnedViewingFromSearch } from './runtime/team-work/viewing-url';
import {
  fetchDaemonConfig,
  DEFAULT_CONFIG,
  DEFAULT_NOTIFICATIONS,
  DEFAULT_PET,
  fetchMediaProvidersFromDaemon,
  hasAnyConfiguredProvider,
  loadConfig,
  mergeDaemonConfig,
  mergeDaemonMediaProviders,
  saveConfig,
  shouldSyncLocalMediaProvidersToDaemon,
  syncConfigToDaemon,
  MediaKeyUseAccountError,
  syncMediaProvidersToDaemon,
  configDeploymentModeIsMultiUser,
} from './state/config';
import { overlayPersonalRunPreferences, personalRunPreferencesChanged, writePersonalRunPreferences } from './runtime/run-preferences/personal-sync';
import { getUserAccountSnapshot, refreshUserAccount, subscribeUserAccount } from './runtime/account/use-user-account';

/** Multi-user: the user's hub-saved personal runner / models over the system values. */
function withPersonalRunPreferences(config: AppConfig): AppConfig {
  return configDeploymentModeIsMultiUser() ? overlayPersonalRunPreferences(config, getUserAccountSnapshot().data?.settings) : config;
}
import { MEDIA_PROVIDERS } from './media/models';
import { applyAppearanceToDocument } from './state/appearance';
import { isMacPlatform } from './utils/platform';
import { randomUUID } from './utils/uuid';
import { summarizeProjectNameFromPrompt } from './utils/projectName';
import { armCompletionFeedbackOnFirstGesture } from './utils/notifications';
import { installFontRecovery } from './runtime/font-recovery';
import {
  runWithConcurrency,
  STAGED_UPLOAD_CONCURRENCY,
} from './runtime/chat/staged-attachment';
import {
  beginHomeAttachmentUploads,
  dismissedHomeAttachmentOrders,
  endHomeAttachmentUploads,
  settleHomeAttachmentUpload,
} from './state/home-attachment-handoff';
import {
  bootstrapProjectRoute,
  createDesignSystemProjectFromProject,
  createProject,
  createPluginShareProject,
  deleteProject as deleteProjectApi,
  duplicateProject,
  getProject,
  importClaudeDesignZip,
  importFolderProject,
  invalidatePluginCatalogCache,
  invalidateWorkspaceProjectLists,
  listWorkspaceProjectSummaries,
  listProjects,
  listTemplates,
  deleteTemplate,
  duplicatePluginAsProject,
  moveWorkspaceProject,
  patchProject,
  resolvedWorkspaceContextForWrite,
  ProjectCreateError,
} from './state/projects';
import { useModalWindowDragGuard } from './hooks/useModalWindowDragGuard';
import { resumeThumbnailLoads, suspendThumbnailLoads } from './lib/thumbnail-load-gate';
import type {
  PluginShareAction,
  PluginShareProjectOutcome,
  WorkspaceProjectListView,
} from './state/projects';
import {
  markProjectDisplaySnapshotsDirty,
  patchProjectDisplaySnapshots,
  projectDisplaySnapshotKey,
  readProjectDisplaySnapshot,
  removeProjectFromDisplaySnapshots,
  writeProjectDisplaySnapshot,
} from './state/project-display-cache';
import { getOpenDesignHost, type OpenDesignHostProjectImportSuccess } from '@open-design/host';
import { useI18n } from './i18n';
import { liveArtifactTabId } from './types';
import type {
  AgentInfo,
  AgentModelChoice,
  ApiProtocol,
  AppConfig,
  AppVersionInfo,
  ChatAttachment,
  DesignSystemGenerationJob,
  DesignSystemSummary,
  Project,
  ProjectMetadata,
  ProjectTemplate,
  ProviderModelOption,
  PromptTemplateSummary,
  SkillSummary,
} from './types';

type AppCreateProjectInput = Omit<CreateInput, 'metadata'> & {
  metadata?: CreateInput['metadata'];
  pendingPrompt?: string;
  pluginId?: string;
  pluginSource?: string;
  skillCatalogScope?: LocalCatalogScope | null;
  designSystemCatalogScope?: LocalCatalogScope | null;
  pluginType?: string;
  appliedPluginSnapshotId?: string;
  pluginInputs?: Record<string, unknown>;
  automaticStrategyTaskProfile?: ProjectScenarioTaskProfile;
  /** Official example card the user picked under the automatic route. */
  exampleReference?: CreateProjectExampleReference;
  initialRunContext?: RunContextSelection | null;
  conversationMode?: ChatSessionMode;
  autoSendFirstMessage?: boolean;
  /**
   * The optimistic project `beginOptimisticProjectCreation` already flushed
   * for this send (Home hands off before its admission check). The create
   * reuses the id instead of opening a second frame.
   */
  optimisticProjectId?: string;
  requestId?: string;
  pendingFiles?: File[];
  userWorkingDirToken?: string;
  linkedDirs?: string[] | null;
  onboardingEntry?: OnboardingEntry;
};

/**
 * The Home → ProjectView first-message hand-off. ProjectView reads the
 * `od:auto-send-first:<id>` marker on its first render to decide between
 * sending the prompt and seeding the composer with it, so the marker (and the
 * prompt / run context it sends) must be in place before the view mounts.
 */
function writeAutoSendFirstMessage(
  projectId: string,
  prompt: string | undefined,
  runContext: RunContextSelection | null | undefined,
): void {
  // Document-first: "先写需求文档" on the home composer makes this first message an author run.
  stampAutoSendRequirements(projectId);
  try {
    window.sessionStorage.setItem(`od:auto-send-first:${projectId}`, '1');
    if (prompt !== undefined) {
      window.sessionStorage.setItem(`od:auto-send-prompt:${projectId}`, prompt);
    } else {
      window.sessionStorage.removeItem(`od:auto-send-prompt:${projectId}`);
    }
    window.sessionStorage.removeItem(`od:auto-send-attachments:${projectId}`);
    if (runContext && Object.keys(runContext).length > 0) {
      window.sessionStorage.setItem(`od:auto-send-context:${projectId}`, JSON.stringify(runContext));
    } else {
      window.sessionStorage.removeItem(`od:auto-send-context:${projectId}`);
    }
  } catch {
    /* sessionStorage may be unavailable (e.g. SSR / private mode); fall back
       to manual send. */
  }
}

/** The uploaded server paths that travel with the auto-sent first message. */
function writeAutoSendAttachments(projectId: string, attachments: ChatAttachment[]): void {
  try {
    if (attachments.length > 0) {
      window.sessionStorage.setItem(`od:auto-send-attachments:${projectId}`, JSON.stringify(attachments));
    } else {
      window.sessionStorage.removeItem(`od:auto-send-attachments:${projectId}`);
    }
  } catch {
    /* see writeAutoSendFirstMessage */
  }
}

function clearAutoSendFirstMessage(projectId: string): void {
  try {
    for (const key of ['first', 'prompt', 'attachments', 'context']) {
      window.sessionStorage.removeItem(`od:auto-send-${key}:${projectId}`);
    }
  } catch {
    /* see writeAutoSendFirstMessage */
  }
}

/**
 * How long the hand-off card may stay over a mounted ProjectView before App
 * drops it on its own (OPEND-2170). ProjectView releases it as soon as the
 * first transcript settles; this only covers a first send that is parked
 * behind a dialog or a read that never answers.
 */
const CREATION_HANDOFF_SETTLE_DEADLINE_MS = 8_000;

/**
 * Everything the optimistic project surface shows while POST /api/projects is
 * in flight. It is self-contained on purpose: the pending frame must render on
 * the tick the request is sent and keep rendering even if a project-list
 * refresh drops the optimistic row before the daemon confirms the id.
 */
interface PendingProjectCreation {
  projectId: string;
  name: string;
  prompt: string;
  /** F14d J1: stay on GitLab setup until ready, retaining failed setup for retry. */
  scaffold?: { teamName: string | null; workspaceContext: WorkspaceCollabContext | null } | null;
  /**
   * `POST /api/projects` has answered and the row is persisted. Until then
   * the standalone pending frame is the whole surface and the real
   * ProjectView stays unmounted (an unpersisted id must not fan out reads);
   * from then on ProjectView mounts and keeps drawing this record's chat
   * card until its first transcript settles (OPEND-2170).
   */
  created?: boolean;
  /**
   * The files the user staged on Home, still as local `File` objects. The
   * preparing surface draws them from these bytes, so the first project frame
   * shows the attachments without reading a project that is not persisted yet.
   */
  files: readonly File[];
}

const APP_CONFIG_CHANGED_EVENT = 'open-design:app-config-changed';
const AGENT_FOCUS_REFRESH_THROTTLE_MS = 10_000;

/**
 * Whether this launch should hand the user to the first-run onboarding flow.
 *
 * Two conditions, both about the *user*, neither about where they happen to be
 * in the app: they have never completed onboarding (on either the local or the
 * daemon copy — `mergeDaemonConfig` ratchets the two before this runs), and
 * they did not arrive through an explicit deep link that onboarding must not
 * hijack (the collab demo and the community gallery are shareable URLs).
 *
 * Deliberately a pure predicate over a resolved config: the redirect belongs to
 * the one-shot boot pass, and expressing it as a function of "who the user is"
 * rather than "what just happened" keeps it from being re-decided mid-session.
 */
export function shouldRouteToFirstRunOnboarding(
  config: AppConfig,
  pathname: string,
): boolean {
  if (config.onboardingCompleted === true) return false;
  if (
    pathname.startsWith('/projects/')
    || pathname.startsWith('/community')
  ) {
    return false;
  }
  return true;
}

/**
 * Which workspace projection a route lists.
 *
 * `/drafts` is the 全部项目 page (OPEND-3108): its 最近浏览过 / 个人项目 /
 * 团队项目 tabs partition ONE catalog, so it must read the projection that
 * carries the workspace's Team rows — `all`, never `drafts`. Reading `drafts`
 * left the 团队项目 tab fed by the hub team catalog alone, and a project whose
 * team space is GitLab (F14d create into a group, F14i connect) is never in
 * that catalog: every member — its creator included — saw an empty page while
 * the daemon held an active `team` row for it. `drafts` (own personal rows
 * only) remains a valid daemon view for callers that want exactly that.
 */
export function workspaceProjectListViewForRoute(route: Route): WorkspaceProjectListView {
  if (route.kind === 'home' && (route.view === 'all-projects' || route.view === 'drafts')) return 'all';
  if (route.kind === 'project') return 'all';
  return 'recent';
}

export function shouldSyncMediaProvidersOnSave(
  mediaProviders: AppConfig['mediaProviders'],
  options?: { force?: boolean },
): boolean {
  return Boolean(options?.force) || hasAnyConfiguredProvider(mediaProviders);
}

function mergeLinkedDirsIntoMetadata(
  metadata: ProjectMetadata | undefined,
  linkedDirs?: string[] | null,
): ProjectMetadata | undefined {
  const nextDirs = (linkedDirs ?? []).map((dir) => dir.trim()).filter(Boolean);
  if (nextDirs.length === 0) return metadata;
  const baseMetadata = metadata ?? { kind: 'other' };
  return {
    ...baseMetadata,
    linkedDirs: Array.from(new Set([...(baseMetadata.linkedDirs ?? []), ...nextDirs])),
  };
}

export function mergeAgentModelChoice(
  previous: AgentModelChoice | undefined,
  next: { model?: string; reasoning?: string; serviceTier?: string },
): AgentModelChoice {
  const merged = { ...(previous ?? {}), ...next };
  if (
    Object.prototype.hasOwnProperty.call(next, 'serviceTier') &&
    next.serviceTier === undefined
  ) {
    delete merged.serviceTier;
  }
  return merged;
}

type ProjectListRequest = {
  generation: number;
  mutationVersion: number;
  accountGeneration: number;
  scopeKey: string;
  displayKey: string;
  workspaceView: WorkspaceProjectListView | undefined;
};

type PendingProjectNameProjection = {
  accountGeneration: number;
  scopeKey: string;
  project: Project;
  mutationVersion: number;
  confirmed: boolean;
};

type QueuedProjectRenameState = {
  generation: number;
  confirmed: Project;
  pending: number;
  tail: Promise<void>;
};

/**
 * The scope key for a caller with NO resolved workspace identity — either the
 * context has not landed yet (every fresh boot passes through this) or the
 * daemon has no workspace plane at all. It is deliberately NOT treated as "a
 * workspace you left": a boot that lists projects before the context resolves
 * did not read another workspace's data, so promoting `local` → `ws:member`
 * must not discard the list it just loaded.
 */
const UNRESOLVED_PROJECT_LIST_SCOPE = 'local';

function projectListScopeKey(context: WorkspaceCollabContext | null): string {
  return context
    ? `workspace:${workspaceIdentityCacheKey(context)}`
    : UNRESOLVED_PROJECT_LIST_SCOPE;
}

export function projectViewAuthorizationLifetimeKey(
  projectId: string,
  context: WorkspaceCollabContext | null,
): string {
  return `${projectListScopeKey(context)}:${projectId}`;
}

export function buildPersistedConfig(next: AppConfig, current: AppConfig): AppConfig {
  const stalePrivacySnapshot =
    current.privacyDecisionAt != null && next.privacyDecisionAt == null;
  return {
    ...next,
    onboardingCompleted: current.onboardingCompleted ? true : next.onboardingCompleted,
    ...(stalePrivacySnapshot
      ? {
          installationId: current.installationId,
          privacyDecisionAt: current.privacyDecisionAt,
          telemetry: current.telemetry,
        }
      : {}),
  };
}

/**
 * True when `next` and `last` produce an identical persisted shape —
 * i.e. the only diffs between them are fields that buildPersistedConfig
 * intentionally rewrites before disk/daemon writes (onboarding and privacy
 * snapshots today; any future save-on-explicit-confirm secrets later).
 *
 * The autosave loop in Settings uses this to skip the "All changes
 * saved" indicator transition when the user has only typed an unsaved
 * secret. Without it, autosave completes a no-op write and flashes
 * "Saved" — misleading users into trusting that a sensitive key has
 * been persisted when in fact only the section-local "Save key"
 * gesture commits it.
 */
export function isAutosaveDraftOnlyChange(next: AppConfig, last: AppConfig): boolean {
  return (
    JSON.stringify(buildPersistedConfig(next, next))
    === JSON.stringify(buildPersistedConfig(last, last))
  );
}

export function resolveSettingsCloseConfig(
  rendered: AppConfig,
  latestPersisted: AppConfig,
): AppConfig {
  const base = latestPersisted === rendered ? rendered : latestPersisted;
  return base.onboardingCompleted ? base : { ...base, onboardingCompleted: true };
}

const CANONICAL_AGENT_ORDER = [
  'claude',
  'codex',
  'devin',
  'gemini',
  'opencode',
  'hermes',
  'trae-cli',
  'grok-build',
  'kimi',
  'cursor-agent',
  'qwen',
  'qoder',
  'copilot',
  'pi',
  'kiro',
  'kilo',
  'vibe',
  'deepseek',
  'aider',
  'antigravity',
  'reasonix',
] as const;

const CANONICAL_AGENT_ORDER_INDEX = new Map<string, number>(
  CANONICAL_AGENT_ORDER.map((id, index) => [id, index]),
);

function orderAgentsByRegistry(agents: AgentInfo[]): AgentInfo[] {
  return agents
    .map((agent, index) => ({ agent, index }))
    .sort((left, right) => {
      const leftRank =
        CANONICAL_AGENT_ORDER_INDEX.get(left.agent.id) ??
        CANONICAL_AGENT_ORDER.length;
      const rightRank =
        CANONICAL_AGENT_ORDER_INDEX.get(right.agent.id) ??
        CANONICAL_AGENT_ORDER.length;
      if (leftRank !== rightRank) return leftRank - rightRank;
      return left.index - right.index;
    })
    .map(({ agent }) => agent);
}

function upsertAgent(agents: AgentInfo[], agent: AgentInfo): AgentInfo[] {
  const index = agents.findIndex((item) => item.id === agent.id);
  if (index === -1) return [...agents, agent];
  const next = agents.slice();
  next[index] = agent;
  return next;
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

export type ProjectRouteSurfaceState =
  | 'ready'
  | 'loading-projects'
  | 'resolving-deep-link'
  | 'missing'
  | 'materialization-failed'
  | 'daemon-unavailable';

interface SettingsReturnTarget {
  route: Extract<Route, { kind: 'project' }>;
  accountGeneration: number;
  identityScopeKey: string;
  /** The workspace Settings was opened under; see {@link settingsWorkspaceIdentity}. */
  workspaceIdentity: string;
}

/**
 * The workspace selection a Settings return target is bound to. The tab
 * scope key already carries the workspace for a signed-in Hub user, but it
 * collapses the workspace to `none` for an anonymous principal, so a
 * workspace switch made inside Settings would otherwise be invisible to
 * the close gesture and reopen a project the user has just left.
 */
export function settingsWorkspaceIdentity(context: Pick<WorkspaceCollabContext, 'workspaceId' | 'workspaceMemberId'> | null): string {
  return context ? `${context.workspaceId}:${context.workspaceMemberId ?? ''}` : '';
}

/** The identity Settings is being used under, compared against a return target. */
interface SettingsIdentity {
  accountGeneration: number;
  identityScopeKey: string | null;
  workspaceIdentity: string;
}

/**
 * A return target may be acted on only under the account, scope and
 * workspace it was recorded in. Both the close route and the project that
 * Settings sections treat as their context use this one predicate.
 */
export function settingsReturnTargetStillValid(
  returnTarget: SettingsReturnTarget | null,
  identity: SettingsIdentity,
): returnTarget is SettingsReturnTarget {
  return Boolean(
    returnTarget
    && identity.identityScopeKey !== null
    && returnTarget.accountGeneration === identity.accountGeneration
    && returnTarget.identityScopeKey === identity.identityScopeKey
    && returnTarget.workspaceIdentity === identity.workspaceIdentity,
  );
}

/** Closing Settings returns to the originating project only under the identity it was opened in. */
export function settingsReturnRoute(input: SettingsIdentity & { returnTarget: SettingsReturnTarget | null }): Route {
  return settingsReturnTargetStillValid(input.returnTarget, input)
    ? input.returnTarget.route
    : { kind: 'home', view: 'home' };
}

/** Preserve the originating project only within the same settings identity.
 * Offering a scope does not grant access; the usage endpoint checks it afresh. */
export function settingsUsageProject(input: SettingsIdentity & {
  route: Route;
  returnTarget: SettingsReturnTarget | null;
  projects: Project[];
}): Project | null {
  const project = settingsContextProject(input);
  return project?.metadata?.gitlab ? project : null;
}

/**
 * P3 · the project Settings was opened from (the open project route, or the
 * one recorded as Settings' return target under the same identity), whatever
 * its storage. Project-scoped sections such as Runner credentials use it.
 */
export function settingsContextProject(input: SettingsIdentity & {
  route: Route;
  returnTarget: SettingsReturnTarget | null;
  projects: Project[];
}): Project | null {
  const { route, returnTarget, projects } = input;
  const projectId = route.kind === 'project' ? route.projectId
    : route.kind === 'home' && route.view === 'settings' && settingsReturnTargetStillValid(returnTarget, input)
      ? returnTarget.route.projectId : null;
  return projects.find((candidate) => candidate.id === projectId) ?? null;
}

/**
 * The project route must never use `!activeProject` as an unbounded loading
 * condition. Once the initial list is complete, every absent-project path is
 * either a bounded deep-link resolution or an explicit terminal surface.
 */
export function projectRouteSurfaceState(input: {
  projectsLoading: boolean;
  hasActiveProject: boolean;
  daemonLive: boolean;
  resolutionFailure?: 'missing' | 'materialization-failed';
}): ProjectRouteSurfaceState {
  if (input.hasActiveProject) return 'ready';
  if (input.projectsLoading) return 'loading-projects';
  if (!input.daemonLive) return 'daemon-unavailable';
  if (input.resolutionFailure) return input.resolutionFailure;
  return 'resolving-deep-link';
}

export function App() {
  // `reducedMotion="user"` makes every motion/react component honor the OS
  // `prefers-reduced-motion` setting: transform/layout animations are zeroed
  // out while opacity-only changes are kept. The CSS `@media (prefers-reduced-
  // motion: reduce)` block covers the CSS-keyframe surfaces, but the dialogs,
  // toasts and popovers that moved to motion/react need this gate too — without
  // it they keep springing/sliding for users who asked us not to animate.
  // Start the ambient-focus source before any child frame takes focus, so the
  // first return from the preview iframe is already recognised as intra-page.
  useLayoutEffect(() => {
    installIntraPageFocusFilter();
  }, []);
  return (
    <MotionConfig reducedMotion="user">
      <IframeKeepAliveProvider>
        <WorkspaceMemberDirectoryPreloader />
        <AppInner />
      </IframeKeepAliveProvider>
    </MotionConfig>
  );
}

function AppInner() {
  const { t } = useI18n();
  const iframeKeepAlivePool = useIframeKeepAlivePool();
  const clientType = useMemo(() => detectClientType(), []);
  const hostPlatform = useMemo(() => getOpenDesignHost()?.client.platform, []);
  useModalWindowDragGuard();
  const workspaceContextState = useWorkspaceContext();
  const {
    context: workspaceContext,
    loading: workspaceContextLoading,
  } = workspaceContextState;
  const currentWorkspaceIdentity = workspaceIdentityCacheKey(workspaceContext);
  const workspaceAccountGeneration = currentWorkspaceAccountGeneration();
  // Catalog display state is account-scoped in addition to Workspace-scoped.
  // During an unseeded identity transition the hook intentionally retains the
  // previous context while the replacement account is resolved; a pending
  // sentinel makes that retained context unusable for display immediately.
  const currentWorkspaceCatalogIdentity = JSON.stringify(
    workspaceContextState.identityChangePending
      ? ['pending-account', workspaceAccountGeneration]
      : ['workspace-account', workspaceAccountGeneration, currentWorkspaceIdentity],
  );
  const workspaceContextRef = useRef<WorkspaceCollabContext | null>(null);
  const workspaceContextStateRef = useRef(workspaceContextState);
  const projectRouteWorkspaceContextRef = useRef<WorkspaceCollabContext | null>(null);
  const projectOpenWorkspaceWitnessRef = useRef<{
    projectId: string;
    projectWorkspaceId: string;
    context: WorkspaceCollabContext;
    accountGeneration: number;
  } | null>(null);
  workspaceContextRef.current = workspaceContext;
  workspaceContextStateRef.current = workspaceContextState;
  const listCurrentWorkspaceProjects = useCallback(
    (options?: { throwOnError?: boolean; workspaceView?: WorkspaceProjectListView }) => {
      const context = workspaceContextRef.current;
      return listProjects({
        ...options,
        workspaceContext: context,
        workspaceView: context ? options?.workspaceView ?? 'recent' : undefined,
      });
    },
    [],
  );
  useEffect(() => {
    const onFirstPartyExternalLink = (event: MouseEvent) => openFirstPartyExternalLinkFromClick(
      event,
      (url) => { void openExternalUrl(url); },
    );
    // Bridge the final first-party URL after React handlers finish bubbling.
    document.addEventListener('click', onFirstPartyExternalLink);
    return () => document.removeEventListener('click', onFirstPartyExternalLink);
  }, []);
  // Icon fonts whose startup fetch lost a race stay tofu forever without
  // this — see runtime/font-recovery.ts.
  useEffect(() => installFontRecovery(), []);
  // Observability marker. `apps/web/src/observability/white-screen.ts`
  // keys its "app actually mounted" success condition on this attribute
  // because the dynamic-import loading shell (`<div class="od-loading-shell">
  // Loading OpenDesign…</div>`) is itself >MIN_VISIBLE_TEXT and would
  // otherwise be mistaken for a real mount. Survives subsequent render
  // crashes — once App has mounted at least once, it's no longer a white
  // screen (subsequent failures show up as `$exception`).
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-od-app-mounted', '1');
      document.querySelectorAll('.od-loading-shell').forEach((node) => node.remove());
    }
  }, []);
  // Desktop vibrancy focus response: an unfocused window drops the cream
  // scrim to let the wallpaper show through more clearly; on focus the scrim
  // returns to full strength (app-wash.css keys off this class).
  useEffect(() => {
    if (
      clientType !== 'desktop'
      || hostPlatform !== 'darwin'
      || typeof window === 'undefined'
    ) return undefined;
    const root = document.documentElement;
    const sync = () => root.classList.toggle('is-window-blurred', !document.hasFocus());
    sync();
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
      root.classList.remove('is-window-blurred');
    };
  }, [clientType, hostPlatform]);
  const [config, setConfig] = useState<AppConfig>(() => loadConfig());
  const configRef = useRef(config);
  configRef.current = config;
  const latestPersistedConfigRef = useRef(config);
  // The SYSTEM runner / models as app-config last reported them: a Personal
  // edit equal to these is not stored in hub settings (the user inherits).
  const systemRunPreferencesRef = useRef<Pick<AppConfig, 'agentId' | 'agentModels'> | null>(null);
  const noteSystemRunPreferences = (daemonConfig: { agentId?: string | null; agentModels?: AppConfig['agentModels'] } | null) => {
    if (daemonConfig) systemRunPreferencesRef.current = { agentId: daemonConfig.agentId ?? null, agentModels: daemonConfig.agentModels ?? {} };
  };
  latestPersistedConfigRef.current = config;
  const settingsDraftConfigRef = useRef<AppConfig | null>(null);
  const completionFeedbackGestureConsumedRef = useRef(false);
  useEffect(() => {
    if (completionFeedbackGestureConsumedRef.current) return undefined;
    const notifications = config.notifications ?? DEFAULT_NOTIFICATIONS;
    if (!notifications.soundEnabled && !notifications.desktopEnabled) return undefined;
    return armCompletionFeedbackOnFirstGesture(notifications, ({ desktopPermission }) => {
      completionFeedbackGestureConsumedRef.current = true;
      if (
        !notifications.desktopEnabled
        || desktopPermission === null
        || desktopPermission === 'granted'
      ) return;
      // The product default expresses intent, but an unsupported/denied browser
      // permission cannot honestly remain Active. Reconcile only the desktop
      // switch; the independent completion-sound preference stays enabled.
      setConfig((previous) => {
        const previousNotifications = previous.notifications ?? DEFAULT_NOTIFICATIONS;
        if (!previousNotifications.desktopEnabled) return previous;
        const next: AppConfig = {
          ...previous,
          notifications: { ...previousNotifications, desktopEnabled: false },
        };
        latestPersistedConfigRef.current = next;
        saveConfig(next);
        return next;
      });
    });
  }, [config.notifications?.desktopEnabled, config.notifications?.soundEnabled]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Surfaced when a Home-picked working dir could not be applied to a freshly
  // created project (expired/invalid desktop token, daemon rejection). Without
  // this the failure was swallowed and the user believed their folder was in
  // effect while the project actually stayed in the managed root.
  const [workingDirError, setWorkingDirError] = useState<string | null>(null);
  const [projectCreateError, setProjectCreateError] = useState<string | null>(null);
  const [projectOpenError, setProjectOpenError] = useState<string | null>(null);
  const [deepLinkResolutionFailure, setDeepLinkResolutionFailure] = useState<{
    projectId: string;
    failure: 'missing' | 'materialization-failed';
  } | null>(null);
  const [deepLinkRetryRevision, setDeepLinkRetryRevision] = useState(0);
  const [settingsWelcome, setSettingsWelcome] = useState(false);
  // A return from Feishu's consent page (`/settings?feishu=…`) opens Account & keys.
  const [settingsInitialSection, setSettingsInitialSection] = useState<SettingsSection>(() => (feishuReturnResultFromLocation() ? 'account' : 'execution'));
  const [settingsHighlight, setSettingsHighlight] = useState<SettingsHighlight>(null);
  const [integrationInitialTab, setIntegrationInitialTab] = useState<IntegrationTab>('use-everywhere');
  const [daemonLive, setDaemonLive] = useState(false);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const agentStreamRequestSeqRef = useRef(0);
  const agentStreamAbortRef = useRef<AbortController | null>(null);
  const agentFocusRefreshLastRunRef = useRef(Date.now());
  const [providerModelsCache, setProviderModelsCache] = useState<
    Record<string, ProviderModelOption[]>
  >({});
  // Functional skills (capabilities the agent invokes mid-task) — stays
  // small and lives under the Settings → Skills surface.
  const [workspaceSkills, setWorkspaceSkills] = useState<{
    identity: string;
    items: SkillSummary[];
  }>(() => ({
    identity: currentWorkspaceCatalogIdentity,
    items: [],
  }));
  // A workspace-scoped response is safe to render only under the exact
  // identity it was fetched for. The replacement read starts in an effect, so
  // clearing in that effect would still paint one frame of A's skills under B.
  // Derive the visible catalog during render instead: an identity mismatch is
  // a fail-closed empty list until B's own response commits.
  const skills =
    workspaceSkills.identity === currentWorkspaceCatalogIdentity
      ? workspaceSkills.items
      : [];
  // Design templates (rendering catalogue: decks, prototypes, image/video/
  // audio templates) — sourced from /api/design-templates and shown in the
  // EntryView Templates tab. See specs/current/skills-and-design-templates.md.
  const [designTemplates, setDesignTemplates] = useState<SkillSummary[]>([]);
  const [workspaceDesignSystems, setWorkspaceDesignSystems] = useState<{
    identity: string;
    items: DesignSystemSummary[];
  }>(() => ({
    identity: currentWorkspaceCatalogIdentity,
    items: [],
  }));
  // Like skills and projects, a design-system catalog belongs to one exact
  // Workspace membership. Effects refresh after React commits, so merely
  // guarding late responses is not enough: without this render-time identity
  // check, switching A -> B paints A's systems under B until B's request
  // finishes. Fail closed during that gap; opening the picker still reuses the
  // already-loaded list instantly when the identity has not changed.
  const designSystems = workspaceDesignSystems.identity === currentWorkspaceCatalogIdentity
    ? workspaceDesignSystems.items
    : [];
  const skillsRequestGenerationRef = useRef<Map<string, number>>(new Map());
  const designSystemsRequestGenerationRef = useRef<Map<string, number>>(new Map());
  const [pendingDesignSystemRevisionJobs, setPendingDesignSystemRevisionJobs] = useState<
    Record<string, DesignSystemGenerationJob>
  >({});
  const [projects, setProjects] = useState<Project[]>([]);
  // F14i §7: gates the "Move to a team…" menu item (M8/M9 — multi-user only).
  const authSession = useAuthSession();
  const multiUser = isMultiUser(authSession.me);
  // Multi-user: app-config supplies the SYSTEM runner / models; the user's own
  // defaults (hub settings, the daemon's `personal` layer) win over them.
  useEffect(() => {
    if (!multiUser) return undefined;
    const apply = () => {
      const settings = getUserAccountSnapshot().data?.settings;
      if (!settings) return;
      const persisted = overlayPersonalRunPreferences(latestPersistedConfigRef.current, settings);
      if (persisted === latestPersistedConfigRef.current) return;
      latestPersistedConfigRef.current = persisted;
      setConfig((prev) => overlayPersonalRunPreferences(prev, settings));
    };
    apply();
    const unsubscribe = subscribeUserAccount(apply);
    void refreshUserAccount().catch(() => undefined);
    return unsubscribe;
  }, [multiUser]);
  const [pendingProjectCreation, setPendingProjectCreation] =
    useState<PendingProjectCreation | null>(null);
  /**
   * F14d: a Team/GitLab create answers before its repository exists, so the
   * rest of the Home hand-off (staged uploads, the first-message auto-send
   * marker) cannot run at create time. It is parked here, keyed by project
   * id, and run exactly once when the scaffold settles `ready` — before the
   * real ProjectView mounts, so the view's first render sees the marker.
   */
  const scaffoldReadyHandoffsRef = useRef<Map<string, () => void>>(new Map());
  // F14i: repository creation is opened for at most one project at
  // a time. `null` means closed; the string is the project id to connect.
  const [connectSheetProjectId, setConnectSheetProjectId] = useState<string | null>(null);
  const [existingRepositorySheetProjectId, setExistingRepositorySheetProjectId] = useState<string | null>(null);
  // F14i §7 state D: once `POST /gitlab/connect` answers 202, the connected
  // project reuses `ProjectCreationPendingView`'s scaffold strip (mode
  // 'connect') exactly like a freshly created team project (F14d), keyed
  // separately from `pendingProjectCreation` because the project already
  // exists and its normal frame must not otherwise change.
  const [connectingProjects, setConnectingProjects] = useState<
    ReadonlyMap<string, ConnectRepositoryDestination & { mode?: 'existing'; setupRevision: number; project: Project; destination: ConnectProjectResponse['destination']; workspaceContext: WorkspaceCollabContext | null; initialStatus: GitLabScaffoldStatus; authorityEpoch: number }>
  >(new Map());
  const [appliedProjectListWitness, setAppliedProjectListWitness] = useState<{
    scopeKey: string;
    generation: number;
    workspaceView: WorkspaceProjectListView | undefined;
    projectIds: ReadonlySet<string>;
  } | null>(null);
  const projectsRef = useLatestRef(projects);
  // Project names from another member's team-catalog row are authoritative:
  // the local mirror can carry an older real name (not only "共享项目") with a
  // newer local timestamp. Scope keys prevent a project id observed in one
  // workspace/member context from leaking its title authority into another.
  const refreshProjectCatalogRef = useRef<() => void>(() => {});
  const teamResourceRefreshRefs = useRef<{
    skill: (resourceId?: string) => void;
    designSystem: (resourceId?: string) => void;
    plugin: (
      context: WorkspaceCollabContext | null,
      accountGeneration: number,
    ) => void;
    catchUp: () => void;
  }>({
    skill: () => {},
    designSystem: () => {},
    plugin: () => {},
    catchUp: () => {},
  });
  const invalidationWorkspaceContext = workspaceContext;
  const invalidationAccountGeneration = workspaceAccountGeneration;
  const resourceStreamIdentity = JSON.stringify([
    invalidationAccountGeneration,
    workspaceIdentityCacheKey(invalidationWorkspaceContext),
  ]);
  const handleTeamResourceStreamActive = useWorkspaceSnapshotActivation({
    enabled: invalidationWorkspaceContext?.workspaceType === 'team',
    identity: resourceStreamIdentity,
    refresh: () => teamResourceRefreshRefs.current.catchUp(),
  });
  useWorkspaceInvalidation({
    'team-projects-changed': () => {
      // The workspace's project sharing or a project's title changed: re-read
      // the local workspace list (the hub team-project catalog that used to
      // carry teammates' titles was retired with the hub-shared project lane).
      const context = workspaceContextRef.current;
      if (context) {
        markProjectDisplaySnapshotsDirty({
          accountGeneration: currentWorkspaceAccountGeneration(),
          context,
        });
      }
      refreshProjectCatalogRef.current();
    },
    'team-resources-changed': (payload) => {
      if (payload.resourceKind === 'skill') {
        teamResourceRefreshRefs.current.skill(payload.resourceId);
        return;
      }
      if (payload.resourceKind === 'design_system') {
        teamResourceRefreshRefs.current.designSystem(payload.resourceId);
        return;
      }
      teamResourceRefreshRefs.current.plugin(
        invalidationWorkspaceContext,
        invalidationAccountGeneration,
      );
    },
  }, {
    workspaceContext,
    onActive: handleTeamResourceStreamActive,
  });
  const [petTaskCenter, setPetTaskCenter] = useState<PetTaskCenter>({
    running: [],
    queued: [],
    recent: [],
  });
  const [projectRunActivity, setProjectRunActivity] = useState<{
    projectId: string | null;
    active: boolean;
  }>({ projectId: null, active: false });
  const handleProjectRunActivityChange = useCallback(
    (projectId: string, active: boolean) => {
      setProjectRunActivity({ projectId, active });
    },
    [],
  );
  const handleCreationHandoffSettled = useCallback((projectId: string) => {
    setPendingProjectCreation((current) =>
      current?.projectId === projectId ? null : current,
    );
  }, []);
  const pendingLocalProjectIdsRef = useRef<Set<string>>(new Set());
  const currentProjectListScope = projectListScopeKey(workspaceContext);
  const currentPendingLocalProjectScope = [
    currentWorkspaceAccountGeneration(),
    currentProjectListScope,
  ].join(':');
  const pendingLocalProjectScopeRef = useRef(currentPendingLocalProjectScope);
  const projectAuthorizationScopeRef = useRef(currentProjectListScope);
  const projectAuthorizationGenerationRef = useRef(0);
  if (projectAuthorizationScopeRef.current !== currentProjectListScope) {
    projectAuthorizationScopeRef.current = currentProjectListScope;
    projectAuthorizationGenerationRef.current += 1;
  }
  if (pendingLocalProjectScopeRef.current !== currentPendingLocalProjectScope) {
    pendingLocalProjectScopeRef.current = currentPendingLocalProjectScope;
    pendingLocalProjectIdsRef.current.clear();
  }
  const locallyDeletedProjectIdsRef = useRef<Map<string, number>>(new Map());
  const projectListMutationVersionRef = useRef(0);
  const projectRenameStatesRef = useRef<Map<string, QueuedProjectRenameState>>(new Map());
  const pendingProjectNameProjectionsRef = useRef<Map<string, PendingProjectNameProjection>>(
    new Map(),
  );
  const projectListRequestGenerationRef = useRef(0);
  const latestAppliedProjectListGenerationRef = useRef(0);
  const [templates, setTemplates] = useState<ProjectTemplate[]>([]);
  const [promptTemplates, setPromptTemplates] = useState<
    PromptTemplateSummary[]
  >([]);
  const [appVersionInfo, setAppVersionInfo] = useState<AppVersionInfo | null>(
    null,
  );


  const [daemonMediaProviders, setDaemonMediaProviders] = useState<
    AppConfig['mediaProviders'] | null
  >(null);
  const [daemonMediaProvidersFetchState, setDaemonMediaProvidersFetchState] = useState<
    'idle' | 'ok' | 'error'
  >('idle');
  const [mediaProvidersNotice, setMediaProvidersNotice] = useState<string | null>(null);
  // Per-resource loading flags. Each goes false the moment its own fetch
  // resolves so each entry-view tab can render as its data lands instead of
  // every tab waiting on the slowest endpoint (typically `/api/agents`,
  // which probes CLI versions and can take seconds on cold start). The entry
  // view picks the right flag for whichever tab the user is currently on.
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [skillsLoading, setSkillsLoading] = useState(true);
  // Functional skills and design templates are two independent registry reads
  // that gate ONE loader: the EntryView must not stop spinning until both have
  // answered, or whichever tab the user is on renders an incomplete catalog as
  // if it were final. They are now read from two different places (the boot pass
  // reads templates; the workspace-keyed effect reads skills once the caller's
  // identity is known), so the pair of flags lives here rather than inside one
  // effect's closure.
  const skillRegistriesReadyRef = useRef({ functional: false, templates: false });
  const markSkillRegistryReady = useCallback((half: 'functional' | 'templates') => {
    skillRegistriesReadyRef.current[half] = true;
    const { functional, templates } = skillRegistriesReadyRef.current;
    if (functional && templates) setSkillsLoading(false);
  }, []);
  const [dsLoading, setDsLoading] = useState(true);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [promptTemplatesLoading, setPromptTemplatesLoading] = useState(true);
  // Goes true once the daemon-persisted config (agentId/designSystemId/etc.)
  // has merged into local state. Auto-selection effects below wait on this
  // so they don't race ahead of the daemon-stored choice and overwrite it
  // with a freshly picked first-available agent.
  const [daemonConfigLoaded, setDaemonConfigLoaded] = useState(false);
  const route = useRoute();
  const routeRef = useRef(route);
  routeRef.current = route;
  // 继续「X」 on home suggests what THIS user opened last, not what changed last.
  const openedProjectId = route.kind === 'project' ? route.projectId : null;
  useEffect(() => {
    if (openedProjectId) recordMyProjectOpen(myRecentProjectsScope(workspaceContext), openedProjectId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openedProjectId, workspaceContext?.workspaceId, workspaceContext?.workspaceMemberId]);
  const settingsReturnTargetRef = useRef<SettingsReturnTarget | null>(null);
  const workspaceProjectView = workspaceProjectListViewForRoute(route);
  // Read-only mirror for the boot effect. The boot pass needs to know which
  // project list to seed, but it must NOT restart when that answer changes:
  // see the "boot is a one-shot" note on the bootstrap effect below. A
  // dedicated effect already re-lists projects whenever the view or the
  // workspace changes, so nothing is lost by the boot pass not reacting.
  const workspaceProjectViewRef = useRef(workspaceProjectView);
  workspaceProjectViewRef.current = workspaceProjectView;
  // `listCurrentWorkspaceProjects` already collapses `workspaceView` to
  // `undefined` when there is no resolved `workspaceContext` (see its
  // `context ? options?.workspaceView ?? 'recent' : undefined` above), so the
  // request it sends never actually varies by home tab outside a workspace.
  // But the raw route-derived `workspaceProjectView` still changes string
  // value on every 最近/全部/草稿 tab switch, and that alone is enough to
  // re-run the effect below (dependency arrays compare the value passed in,
  // not what the callback does with it) — re-fetching the identical list on
  // every click. Mirror the callback's own collapse here so the effect's
  // dependency is stable outside a workspace, matching the fetch it triggers.
  const effectiveWorkspaceProjectView = workspaceContext ? workspaceProjectView : undefined;
  const projectDisplayAccountGeneration = currentWorkspaceAccountGeneration();
  const currentProjectDisplayKey = projectDisplaySnapshotKey({
    accountGeneration: projectDisplayAccountGeneration,
    context: workspaceContext,
    view: effectiveWorkspaceProjectView,
  });
  // Display snapshots are deliberately separate from authorization. They may
  // prevent a warm view from flashing a loader, but every network read and
  // mutation still carries the current request's independently verified
  // Workspace context. An exact account/workspace/member+view hit is safe to
  // render while it revalidates; any other identity is cleared before paint.
  const projectListScopeRef = useRef(currentProjectListScope);
  const projectDisplayKeyRef = useRef(currentProjectDisplayKey);
  if (projectDisplayKeyRef.current !== currentProjectDisplayKey) {
    const leftAResolvedWorkspace =
      projectListScopeRef.current !== UNRESOLVED_PROJECT_LIST_SCOPE;
    const snapshot = readProjectDisplaySnapshot(currentProjectDisplayKey);
    // A create/import is immediately projected into `projects`, but opening
    // that project changes the list projection from Home's `recent` to `all`.
    // An older exact-scope `all` snapshot must not erase the pending local row:
    // ProjectView can keep rendering from its route snapshot, while later
    // rename callbacks then have no list row to update and Back restores the
    // stale Home cards. Personal creates belong to recent/all/drafts; Team is
    // intentionally excluded until the share mutation is authoritative.
    const pendingProjects = effectiveWorkspaceProjectView === 'team'
      ? []
      : projects.filter((project) =>
          pendingLocalProjectScopeRef.current === currentPendingLocalProjectScope
          && pendingLocalProjectIdsRef.current.has(project.id)
          && (
            workspaceContext === null
              ? project.workspaceId == null
              : project.workspaceId === workspaceContext.workspaceId
          ));
    projectListScopeRef.current = currentProjectListScope;
    projectDisplayKeyRef.current = currentProjectDisplayKey;
    if (snapshot) {
      const snapshotIds = new Set(snapshot.projects.map((project) => project.id));
      const preserved = pendingProjects.filter((project) => !snapshotIds.has(project.id));
      setProjects(preserved.length > 0 ? [...preserved, ...snapshot.projects] : snapshot.projects);
      setProjectsLoading(false);
    } else if (leftAResolvedWorkspace) {
      setProjects(pendingProjects);
      setProjectsLoading(true);
    }
  }
  const projectScopeRefreshMountedRef = useRef(false);
  const analytics = useAnalytics();

  // Single-flight guard for `/api/agents?stream=1`: beginning a new request
  // physically aborts the previous stream, not just invalidates its
  // callbacks. Stacked live streams are what deadlocked the packaged app —
  // each navigation/focus refresh opened another slow cold-probe stream,
  // and once they pinned every upstream connection slot the whole od://
  // proxy starved (see apps/packaged/src/index.ts ignore-connections-limit
  // note for the other half of that fix).
  const beginAgentStreamRequest = useCallback(() => {
    agentStreamAbortRef.current?.abort();
    agentStreamAbortRef.current = new AbortController();
    agentStreamRequestSeqRef.current += 1;
    return agentStreamRequestSeqRef.current;
  }, []);

  const isCurrentAgentStreamRequest = useCallback((requestId: number) => {
    return agentStreamRequestSeqRef.current === requestId;
  }, []);



  // v2 schema removed the standalone `app_launch` event; the initial
  // page_view fires from each top-level page surface (home / projects /
  // automations / plugins / design_systems / integrations) instead.
  // `detectClientType` still feeds analytics identity via the provider.
  void detectClientType;

  const rememberLocalProject = useCallback((projectId: string) => {
    pendingLocalProjectIdsRef.current.add(projectId);
    locallyDeletedProjectIdsRef.current.delete(projectId);
    projectListMutationVersionRef.current += 1;
    const context = workspaceContextRef.current;
    if (context) {
      markProjectDisplaySnapshotsDirty({
        accountGeneration: currentWorkspaceAccountGeneration(),
        context,
      });
    }
  }, []);

  const clearLocalProject = useCallback((projectId: string, options?: { deleted?: boolean }) => {
    pendingLocalProjectIdsRef.current.delete(projectId);
    projectListMutationVersionRef.current += 1;
    if (options?.deleted) {
      locallyDeletedProjectIdsRef.current.set(
        projectId,
        projectListMutationVersionRef.current,
      );
    }
  }, []);

  const beginProjectListRequest = useCallback((
    workspaceView: WorkspaceProjectListView | undefined,
  ): ProjectListRequest => {
    projectListRequestGenerationRef.current += 1;
    const issuedContext = workspaceContextRef.current;
    const accountGeneration = currentWorkspaceAccountGeneration();
    const effectiveView = issuedContext ? workspaceView ?? 'recent' : undefined;
    return {
      generation: projectListRequestGenerationRef.current,
      mutationVersion: projectListMutationVersionRef.current,
      accountGeneration,
      scopeKey: projectListScopeKey(issuedContext),
      displayKey: projectDisplaySnapshotKey({
        accountGeneration,
        context: issuedContext,
        view: effectiveView,
      }),
      workspaceView: effectiveView,
    };
  }, []);

  const reconcileFetchedProjects = useCallback((list: Project[], request: ProjectListRequest) => {
    if (
      request.accountGeneration !== currentWorkspaceAccountGeneration()
      || request.scopeKey !== projectListScopeKey(workspaceContextRef.current)
    ) {
      return false;
    }
    const projectedList = list.map((project) => {
      const key = JSON.stringify([
        request.accountGeneration,
        request.scopeKey,
        project.id,
      ]);
      const pending = pendingProjectNameProjectionsRef.current.get(key);
      if (!pending) return project;
      if (
        pending.confirmed
        && request.mutationVersion >= pending.mutationVersion
      ) {
        // A request issued after the local mutation settled is authoritative,
        // even when another tab has already committed a newer name. The fence
        // only protects requests that were already in flight when the local
        // optimistic rename began; keeping it past the first post-write read
        // would permanently hide later remote renames.
        pendingProjectNameProjectionsRef.current.delete(key);
        return project;
      }
      return {
        ...project,
        name: pending.project.name,
        metadata: pending.project.metadata,
        updatedAt: Math.max(project.updatedAt, pending.project.updatedAt),
      };
    });
    const pendingLocalProjectIds = pendingLocalProjectIdsRef.current;
    const locallyDeletedProjectIds = locallyDeletedProjectIdsRef.current;
    const fetchedIds = new Set(projectedList.map((project) => project.id));
    if (request.generation < latestAppliedProjectListGenerationRef.current) {
      const visibleList =
        locallyDeletedProjectIds.size > 0
          ? projectedList.filter((project) => !locallyDeletedProjectIds.has(project.id))
          : projectedList;
      if (visibleList.length === 0) return false;
      const hydratableProjects = visibleList.filter(
        (project) =>
          pendingLocalProjectIds.has(project.id),
      );
      if (hydratableProjects.length === 0) return false;
      const hydratableById = new Map(
        hydratableProjects.map((project) => [project.id, project]),
      );
      for (const project of hydratableProjects) {
        pendingLocalProjectIds.delete(project.id);
      }
      setProjects((current) => {
        let changed = false;
        const currentIds = new Set<string>();
        const next = current.map((project) => {
          currentIds.add(project.id);
          const hydrated = hydratableById.get(project.id);
          if (!hydrated) return project;
          changed = true;
          hydratableById.delete(project.id);
          return hydrated;
        });
        for (const project of hydratableById.values()) {
          if (currentIds.has(project.id)) continue;
          changed = true;
          next.push(project);
        }
        return changed ? next : current;
      });
      return true;
    }
    latestAppliedProjectListGenerationRef.current = request.generation;
    setAppliedProjectListWitness({
      scopeKey: request.scopeKey,
      generation: request.generation,
      workspaceView: request.workspaceView,
      projectIds: fetchedIds,
    });
    for (const id of fetchedIds) pendingLocalProjectIds.delete(id);
    for (const [id, deletedAtMutationVersion] of locallyDeletedProjectIds) {
      if (
        request.mutationVersion >= deletedAtMutationVersion
        && !fetchedIds.has(id)
      ) {
        locallyDeletedProjectIds.delete(id);
      }
    }
    const activeDeletedProjectIds = new Set(locallyDeletedProjectIds.keys());
    const visibleList =
      activeDeletedProjectIds.size > 0
        ? projectedList.filter((project) => !activeDeletedProjectIds.has(project.id))
        : projectedList;
    const visibleFetchedIds =
      activeDeletedProjectIds.size > 0
        ? new Set(visibleList.map((project) => project.id))
        : fetchedIds;
    writeProjectDisplaySnapshot({
      accountGeneration: request.accountGeneration,
      context: workspaceContextRef.current,
      view: request.workspaceView,
    }, visibleList);
    setProjects((current) => {
      const preserved = current.filter(
        (project) =>
          pendingLocalProjectIds.has(project.id) &&
          !visibleFetchedIds.has(project.id) &&
          !activeDeletedProjectIds.has(project.id),
      );
      return preserved.length > 0 ? [...preserved, ...visibleList] : visibleList;
    });
    return true;
  }, []);

  // Propagate the Privacy toggle through to PostHog without a reload —
  // posthog-js's opt_out_capturing flips a localStorage flag that makes
  // every subsequent capture() a no-op. When the user opts back in we
  // call opt_in_capturing to resume.
  useEffect(() => {
    analytics.setConsent(config.telemetry?.metrics === true);
  }, [analytics.setConsent, config.telemetry?.metrics]);

  // Sync PostHog's distinct_id with the anonymous installationId, both on
  // first opt-in (when the daemon stamps a fresh id) and on Delete-my-data
  // rotation (when PrivacySection.tsx generates a new one). posthog-js
  // caches the previous id in localStorage; identify() alone would stitch
  // the two ids together, so applyIdentity() does reset() first to
  // guarantee the new session is fully decoupled from the deleted one.
  useEffect(() => {
    if (config.telemetry?.metrics !== true) return;
    analytics.setIdentity(config.installationId ?? null);
  }, [analytics.setIdentity, config.installationId, config.telemetry?.metrics]);

  // Scope open tabs to the native Hub identity and selected workspace.
  const tabScopeWorkspaceIdRef = useRef<string>('none');
  const tabScopeAccountIdRef = useRef<string>(UNSET_ACCOUNT_BUCKET);
  const {
    scopeKey: identityScopeKey,
    nextWorkspaceBucket: nextTabScopeWorkspaceId,
    nextAccountBucket: nextTabScopeAccountId,
  } = deriveTabIdentityScope({
    accountId:
      authSession.status !== 'ready'
        ? undefined
        : authSession.me?.principal?.kind === 'user'
          ? authSession.me.principal.hubUserId
          : null,
    workspaceContext,
    workspaceContextLoading,
    previousWorkspaceBucket: tabScopeWorkspaceIdRef.current,
    previousAccountBucket: tabScopeAccountIdRef.current,
  });
  tabScopeWorkspaceIdRef.current = nextTabScopeWorkspaceId;
  tabScopeAccountIdRef.current = nextTabScopeAccountId;

  // v2 analytics requires every event to carry the configure-state
  // triplet (has_available_configure_cli / configure_type /
  // configure_availability). We push it into the PostHog global register
  // whenever the user's execution-mode config or the detected agent list
  // changes; the next capture inherits the fresh values, so dashboards
  // can segment by execution setup without per-helper boilerplate.
  //
  // Gated on `agentsLoading` so the cold-start probe (`fetchAgentsStream()`
  // lands asynchronously after this effect's first run) does not stamp
  // the first home/projects/plugins page_view with
  // has_available_configure_cli=false / configure_availability=unavailable
  // on machines that DO have an installed CLI. While the probe is in
  // flight we leave the boot defaults ('unknown'/'unknown') in place,
  // matching what the helper would return for an empty agent list with
  // no mode pinned.
  useEffect(() => {
    if (agentsLoading) return;
    const byokConfigured = (() => {
      const protocols = config.apiProtocolConfigs;
      if (!protocols) return Boolean(config.apiKey?.trim());
      return Object.values(protocols).some(
        (cfg) => Boolean(cfg?.apiKey?.trim()),
      );
    })();
    const globals = deriveConfigureGlobals({
      mode: config.mode,
      agentId: config.agentId,
      agents: agents.map((a) => ({ id: a.id, available: a.available })),
      byokConfigured,
    });
    analytics.setConfigureGlobals(globals);
  }, [
    analytics.setConfigureGlobals,
    agentsLoading,
    config.mode,
    config.agentId,
    config.apiKey,
    config.apiProtocolConfigs,
    agents,
  ]);

  // Stamp the app appearance onto the <html> element so CSS variables pick it
  // up. The theme itself is a constant (light-only), but the accent still comes
  // from config, and the stamp must be re-applied whenever that changes.
  // useLayoutEffect (vs useEffect) fires before the browser paints, so no
  // 1-frame flash. Safe here because the component tree is ssr:false.
  useLayoutEffect(() => {
    applyAppearanceToDocument({ accentColor: config.accentColor });
  }, [config.accentColor]);

  // Tell the daemon what the user is currently looking at, so the MCP
  // server can surface it as `get_active_context` to a coding agent in
  // another repo. Best-effort fire-and-forget; the daemon holds it in
  // memory with a short TTL and the MCP layer falls back to
  // {active:false} if this hasn't run.
  const activeProjectId = route.kind === 'project' ? route.projectId : null;
  const activeFileName = route.kind === 'project' ? route.fileName : null;
  // While a project route is active, background home-surface thumbnail
  // documents must not compete with the project's own foreground reads; the
  // card-click handler suspends the gate synchronously and this effect keeps
  // it authoritative for every other entry path (deep links, quick switcher)
  // and resumes it when the user returns home (Batch A §4.2).
  useEffect(() => {
    if (route.kind === 'project') suspendThumbnailLoads();
    else resumeThumbnailLoads();
  }, [route.kind]);
  // Gate the privacy banner on three things:
  //   1. Daemon config has hydrated (privacyDecisionAt is daemon-owned).
  //   2. The user has not yet made a privacy decision.
  //   3. Onboarding is complete (Skip and design-system creation both flip
  //      onboardingCompleted to true; see handleCompleteOnboarding wiring).
  // Once onboarding is done the banner is allowed on any route — including
  // the project view the design-system finish path drops the user into, so
  // they can read and acknowledge the disclosure while the first generation
  // is running. Settings is irrelevant to visibility; the banner sits above
  // the modal-backdrop layer in index.css so opening Settings does not hide
  // it.
  const showPrivacyConsent =
    daemonConfigLoaded &&
    config.privacyDecisionAt == null &&
    config.onboardingCompleted === true;
  useEffect(() => {
    const body = activeProjectId
      ? { projectId: activeProjectId, fileName: activeFileName }
      : { active: false };
    fetch('/api/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {
      // Daemon down or transient network — not worth surfacing.
    });
  }, [activeProjectId, activeFileName]);
  // Bootstrap — detect daemon, then fan out independent fetches so each
  // entry-view tab can render the moment its own data lands. Earlier this
  // was one Promise.all behind a global "Loading workspace…" placeholder,
  // which made the slowest endpoint (typically `/api/agents` on cold start)
  // gate every tab including the ones that don't need agents at all.
  //
  // Boot is a ONE-SHOT: every dependency below is a stable callback, so this
  // runs once per app launch and never again. That is load-bearing, not
  // incidental — this pass owns the first-run onboarding routing decision and
  // rewrites the merged config back to localStorage + the daemon. Re-running it
  // on navigation replays both: a user is re-judged against a config read that
  // may lag their own completion, and gets bounced into the first-run flow they
  // already finished. Anything route- or workspace-derived that boot needs must
  // be read through a ref (see `workspaceProjectViewRef`), and anything that
  // must react to those changes belongs in its own effect.
  useEffect(() => {
    let cancelled = false;
    let effectAgentStreamAbort: AbortController | null = null;
    (async () => {
      const alive = await daemonIsLive();
      if (cancelled) return;
      setDaemonLive(alive);
      if (!alive) {
        // No daemon — clear every loading flag so empty states render
        // instead of the entry view sitting on indefinite spinners.
        setAgentsLoading(false);
        setSkillsLoading(false);
        setDsLoading(false);
        setProjectsLoading(false);
        setPromptTemplatesLoading(false);
        setDaemonConfigLoaded(true);
        return;
      }

      const agentRequestId = beginAgentStreamRequest();
      effectAgentStreamAbort = agentStreamAbortRef.current;
      void fetchAgentsStream({
        signal: effectAgentStreamAbort?.signal,
        onAgent: (agent) => {
          if (cancelled || !isCurrentAgentStreamRequest(agentRequestId)) return;
          setAgents((current) => upsertAgent(current, agent));
        },
      })
        .then((list) => {
          if (cancelled || !isCurrentAgentStreamRequest(agentRequestId)) return;
          reportAgentDetectDiagnostics(analytics.track, list);
          setAgents(orderAgentsByRegistry(list));
        })
        .catch((err) => {
          if (
            cancelled ||
            isAbortError(err) ||
            !isCurrentAgentStreamRequest(agentRequestId)
          ) {
            return;
          }
          setAgents([]);
        })
        .finally(() => {
          if (cancelled || !isCurrentAgentStreamRequest(agentRequestId)) return;
          setAgentsLoading(false);
        });

      // Functional skills + design templates land independently. Both
      // gate `skillsLoading` together so the EntryView stops rendering
      // its loader once both registries respond — neither tab would have
      // a complete picture if we cleared the flag on the first reply.
      //
      // Only the TEMPLATE half is read here. Functional skills are
      // workspace-scoped on the daemon and must carry the caller's identity
      // headers, which do not exist until `/api/workspace/context` settles —
      // so that read belongs to the workspace-keyed effect below, which owns
      // the `functional` half of this gate. Reading it here as well would
      // spend a second `/api/skills` request per launch, and the first one
      // would be the headerless (fail-closed) answer.
      void fetchDesignTemplates().then((list) => {
        if (cancelled) return;
        setDesignTemplates(list);
        markSkillRegistryReady('templates');
      });

      const designSystemsContext = workspaceContextRef.current;
      // A cached Team identity already has an SSE lifecycle owner below. Do
      // not race an eager bootstrap snapshot against its first onActive; the
      // 250ms fallback covers shells where the stream never opens.
      if (designSystemsContext?.workspaceType !== 'team') {
        const designSystemsWorkspaceIdentity = workspaceIdentityCacheKey(designSystemsContext);
        const designSystemsAccountGeneration = currentWorkspaceAccountGeneration();
        const designSystemsCatalogIdentity = JSON.stringify([
          'workspace-account',
          designSystemsAccountGeneration,
          designSystemsWorkspaceIdentity,
        ]);
        const designSystemsRequestGeneration =
          (designSystemsRequestGenerationRef.current.get(designSystemsCatalogIdentity) ?? 0) + 1;
        designSystemsRequestGenerationRef.current.set(
          designSystemsCatalogIdentity,
          designSystemsRequestGeneration,
        );
        void fetchDesignSystems(designSystemsContext).then((list) => {
          if (
            cancelled ||
            workspaceContextStateRef.current.identityChangePending ||
            designSystemsRequestGenerationRef.current.get(designSystemsCatalogIdentity)
              !== designSystemsRequestGeneration ||
            currentWorkspaceAccountGeneration() !== designSystemsAccountGeneration ||
            workspaceIdentityCacheKey(workspaceContextRef.current)
              !== designSystemsWorkspaceIdentity
          ) return;
          setWorkspaceDesignSystems({
            identity: designSystemsCatalogIdentity,
            items: list,
          });
          setDsLoading(false);
        });
      }

      const request = beginProjectListRequest(workspaceProjectViewRef.current);
      void listCurrentWorkspaceProjects({
        workspaceView: workspaceProjectViewRef.current,
      }).then((list) => {
        if (cancelled) return;
        reconcileFetchedProjects(list, request);
        setProjectsLoading(false);
      });

      void listTemplates().then((list) => {
        if (cancelled) return;
        setTemplates(list);
      });

      void fetchPromptTemplates().then((list) => {
        if (cancelled) return;
        setPromptTemplates(list);
        setPromptTemplatesLoading(false);
      });

      void fetchAppVersionInfo().then((info) => {
        if (cancelled) return;
        setAppVersionInfo(info);
      });

      // Daemon-persisted config + media provider config land
      // together so the welcome-modal decision and daemon-backed settings
      // apply in one merge, avoiding a flash where local-only state is shown
      // before daemon overrides it.
      void Promise.all([
        fetchDaemonConfig(),
        fetchMediaProvidersFromDaemon(),
      ]).then(async ([
        daemonConfig,
        daemonMediaProvidersResult,
      ]) => {
        if (cancelled) return;
        noteSystemRunPreferences(daemonConfig);
        const daemonMediaProvidersLoaded =
          daemonMediaProvidersResult.status === 'ok'
            ? daemonMediaProvidersResult.providers
            : null;
        setDaemonMediaProviders(daemonMediaProvidersLoaded);
        setDaemonMediaProvidersFetchState(daemonMediaProvidersResult.status);
        setMediaProvidersNotice(
          daemonMediaProvidersResult.status === 'error'
            ? t('settings.mediaProviderLoadError')
            : null,
        );
        // Settings remain interactive while daemon hydration is in flight.
        // Rebase the daemon response on the latest persisted state so a
        // completed user write cannot be overwritten by the boot snapshot.
        const baseConfig = latestPersistedConfigRef.current;
        const migratedLocalMediaProviders = shouldSyncLocalMediaProvidersToDaemon(
          baseConfig.mediaProviders,
          daemonMediaProvidersLoaded,
        );
        const next = mergeDaemonMediaProviders(
          withPersonalRunPreferences(mergeDaemonConfig(baseConfig, daemonConfig)),
          daemonMediaProvidersLoaded,
        );
        saveConfig(next);
        if (
          daemonMediaProvidersResult.status === 'ok'
          && migratedLocalMediaProviders
          && hasAnyConfiguredProvider(next.mediaProviders)
        ) {
          void syncMediaProvidersToDaemon(next.mediaProviders, {
            daemonProviders: daemonMediaProvidersLoaded,
          });
        }
        // Migrate localStorage prefs to daemon on first boot with the new
        // endpoint. If daemon already had values the merge above used them;
        // writing back is idempotent and keeps both sides in sync.
        //
        // Unless the daemon read FAILED: then `next.agentCliEnv` is only the
        // localStorage copy, which has every credential key stripped, and the
        // daemon applies `agentCliEnv` as a whole-map replace. Sending it
        // would clear every stored credential, so leave it out of the body.
        void syncConfigToDaemon(next, { omitAgentCliEnv: daemonConfig === null });
        latestPersistedConfigRef.current = next;
        setConfig(next);

        // Route first-run users through the global onboarding panel.
        // The onboarding panel and the privacy banner have independent
        // lifecycles: onboarding keys off `onboardingCompleted`, the
        // banner keys off `privacyDecisionAt`. They may coexist on the
        // first launch; the banner sits above the modal layer so it
        // stays actionable regardless of the active view.
        if (shouldRouteToFirstRunOnboarding(next, window.location.pathname)) {
          navigate({ kind: 'home', view: 'onboarding' }, { replace: true });
        }
        setDaemonConfigLoaded(true);
      });
    })();
    return () => {
      cancelled = true;
      effectAgentStreamAbort?.abort();
    };
    // `workspaceProjectView` is intentionally absent: it is route-derived, and
    // depending on it would turn this one-shot boot pass into a per-navigation
    // one. It is read through `workspaceProjectViewRef` instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    beginAgentStreamRequest,
    beginProjectListRequest,
    isCurrentAgentStreamRequest,
    listCurrentWorkspaceProjects,
    reconcileFetchedProjects,
  ]);

  // Keep the active projection's last-good display in sync with optimistic
  // local mutations (rename/delete/create). Related projections are marked
  // dirty by the mutation helpers and still revalidate when selected.
  useEffect(() => {
    if (projectsLoading) return;
    writeProjectDisplaySnapshot({
      accountGeneration: projectDisplayAccountGeneration,
      context: workspaceContext,
      view: effectiveWorkspaceProjectView,
    }, projects);
  }, [
    currentProjectDisplayKey,
    effectiveWorkspaceProjectView,
    projectDisplayAccountGeneration,
    projects,
    projectsLoading,
    workspaceContext,
  ]);

  // Auto-pick the first available agent once both the daemon-stored config
  // and the agents listing have landed. Splitting this out of bootstrap
  // avoids racing the local-config initial value against a slow agents
  // probe — by the time this runs, daemonConfig has already overlaid the
  // user's previous choice, so we only fill an empty slot.
  //
  // First-run onboarding is the one time we must not auto-pick an agent; the
  // onboarding flow owns that initial selection.
  useEffect(() => {
    if (!daemonConfigLoaded || agentsLoading) return;
    if (config.onboardingCompleted !== true) return;
    if (config.agentId) return;
    const firstAvailable = agents.find((a) => a.available);
    if (!firstAvailable) return;
    setConfig((prev) => {
      if (prev.agentId) return prev;
      const next: AppConfig = { ...prev, agentId: firstAvailable.id };
      saveConfig(next);
      void syncConfigToDaemon(next);
      return next;
    });
  }, [
    daemonConfigLoaded,
    agentsLoading,
    agents,
    config.agentId,
    config.onboardingCompleted,
  ]);

  // Auto-pick the default design system the same way — only after daemon
  // config has merged so we never overwrite a daemon-stored selection.
  useEffect(() => {
    if (!daemonConfigLoaded || dsLoading) return;
    if (config.designSystemId) return;
    if (designSystems.length === 0) return;
    const id =
      designSystems.find((d) => d.id === 'dce6')?.id ??
      designSystems.find((d) => d.id === 'default')?.id ??
      designSystems[0]!.id;
    setConfig((prev) => {
      if (prev.designSystemId) return prev;
      const next: AppConfig = { ...prev, designSystemId: id };
      saveConfig(next);
      void syncConfigToDaemon(next);
      return next;
    });
  }, [daemonConfigLoaded, dsLoading, designSystems, config.designSystemId]);

  // One-shot self-healing migration for pets adopted before the
  // overlay learned atlas-row switching. If the stored pet is a
  // custom / codex pet whose imageUrl is a single-row strip
  // (no atlas), we silently re-download the full spritesheet so
  // hover, drag, and idle-ambient variety all light up on next render.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const upgraded = await migrateCustomPetAtlas(config);
      if (!upgraded || cancelled) return;
      setConfig((prev) => {
        if (!prev.pet) return prev;
        const next: AppConfig = {
          ...prev,
          pet: { ...prev.pet, custom: upgraded },
        };
        saveConfig(next);
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
    // Snapshot the config at mount; migration is one-shot per session
    // and should not re-run every time config changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshProjects = useCallback(async () => {
    const request = beginProjectListRequest(workspaceProjectView);
    const list = await listCurrentWorkspaceProjects({ workspaceView: workspaceProjectView });
    reconcileFetchedProjects(list, request);
  }, [beginProjectListRequest, listCurrentWorkspaceProjects, reconcileFetchedProjects, workspaceProjectView]);

  const refreshProjectsStrict = useCallback(async () => {
    const request = beginProjectListRequest(workspaceProjectView);
    const list = await listCurrentWorkspaceProjects({
      throwOnError: true,
      workspaceView: workspaceProjectView,
    });
    reconcileFetchedProjects(list, request);
  }, [beginProjectListRequest, listCurrentWorkspaceProjects, reconcileFetchedProjects, workspaceProjectView]);

  const refreshProjectsAfterTeamCatalogChange = useCallback(() => {
    const context = workspaceContextRef.current;
    if (!context) return;
    invalidateWorkspaceProjectLists(
      context,
      currentWorkspaceAccountGeneration(),
    );
    // Preserve the exact principal's last-good rows while the authoritative
    // list reconciles. The request/reconcile pair independently captures and
    // rechecks account + Workspace identity, so a late response cannot cross a
    // switch boundary.
    void refreshProjectsStrict().catch((error: unknown) => {
      console.error('[projects] failed to refresh after team catalog change', error);
    });
  }, [refreshProjectsStrict]);
  refreshProjectCatalogRef.current = refreshProjectsAfterTeamCatalogChange;

  useEffect(() => {
    // Bootstrap already reads this exact scope on mount. Only re-list after
    // the resolved workspace identity or a workspace-specific route changes;
    // local navigation does not alter the unscoped project catalogue.
    if (!projectScopeRefreshMountedRef.current) {
      projectScopeRefreshMountedRef.current = true;
      return;
    }
    let cancelled = false;
    const request = beginProjectListRequest(effectiveWorkspaceProjectView);
    const snapshot = readProjectDisplaySnapshot(request.displayKey);
    if (snapshot) {
      setProjects(snapshot.projects);
      setProjectsLoading(false);
    } else {
      setProjectsLoading(true);
    }
    (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const list = await listCurrentWorkspaceProjects({
            throwOnError: true,
            workspaceView: effectiveWorkspaceProjectView,
          });
          if (!cancelled) reconcileFetchedProjects(list, request);
          return;
        } catch (err) {
          if (cancelled) return;
          if (attempt === 0) {
            // Switching into a team workspace can race the daemon's remote
            // team-project-catalog session warming up for it (recvqaeREM6pdv:
            // a transient 502 here used to be silently downgraded to an empty
            // list, which HomeView cannot tell apart from a genuinely empty
            // workspace and renders as the first-run empty state). Retry once
            // before giving up instead of reconciling a failure as "no
            // projects".
            await new Promise((resolve) => setTimeout(resolve, 1200));
            continue;
          }
          console.error('[projects] failed to refresh after workspace switch', err);
        }
      }
    })().finally(() => {
      if (!cancelled) setProjectsLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [
    workspaceContext?.workspaceId,
    beginProjectListRequest,
    currentProjectDisplayKey,
    effectiveWorkspaceProjectView,
    listCurrentWorkspaceProjects,
    reconcileFetchedProjects,
  ]);

  const refreshDesignSystems = useCallback(async (options?: {
    forceTeamMaterialization?: boolean;
    materializedTeamIds?: readonly string[];
  }) => {
    // Carry the captured Workspace/member identity on the request. The daemon
    // verifies that exact membership instead of consulting mutable ambient
    // Workspace state, and the same identity key prevents an A response from
    // committing after the UI has moved to B.
    if (workspaceContextStateRef.current.identityChangePending) return;
    const issuedContext = workspaceContextRef.current;
    const issuedIdentity = workspaceIdentityCacheKey(issuedContext);
    const issuedAccountGeneration = currentWorkspaceAccountGeneration();
    const issuedCatalogIdentity = JSON.stringify([
      'workspace-account',
      issuedAccountGeneration,
      issuedIdentity,
    ]);
    const requestGeneration =
      (designSystemsRequestGenerationRef.current.get(issuedCatalogIdentity) ?? 0) + 1;
    designSystemsRequestGenerationRef.current.set(issuedCatalogIdentity, requestGeneration);
    const list = await fetchDesignSystems(issuedContext, options);
    if (
      workspaceContextStateRef.current.identityChangePending
      || designSystemsRequestGenerationRef.current.get(issuedCatalogIdentity)
        !== requestGeneration
      || currentWorkspaceAccountGeneration() !== issuedAccountGeneration
      || workspaceIdentityCacheKey(workspaceContextRef.current) !== issuedIdentity
    ) return;
    setWorkspaceDesignSystems({ identity: issuedCatalogIdentity, items: list });
    // Bootstrap and this workspace-scoped refresh can overlap on launch.
    // Either response is a complete catalog for the active daemon identity,
    // so do not leave a successful refresh hidden behind bootstrap's loader
    // when that duplicate request is cancelled or stalls.
    setDsLoading(false);
  }, []);

  // The design-system catalog is verified against the exact Workspace/member
  // identity. Re-read whenever either half changes; a role replacement can
  // reuse the Workspace id while changing the authoritative membership.
  useEffect(() => {
    if (workspaceContextState.identityChangePending) return;
    if (workspaceContext?.workspaceType === 'team') return;
    void refreshDesignSystems();
  }, [
    currentWorkspaceCatalogIdentity,
    refreshDesignSystems,
    workspaceContext?.workspaceType,
    workspaceContextState.identityChangePending,
  ]);

  const refreshSkills = useCallback(async () => {
    // Always scoped. `GET /api/skills` is fail-closed on a missing
    // `x-od-workspace-id` (`skills.ts`: `if (!scopeId) return !ownerId;`), so a
    // headerless read is not the "unfiltered" list — it is the list with every
    // workspace-claimed skill removed, including the ones claimed by the
    // workspace the user is actually in.
    if (workspaceContextStateRef.current.identityChangePending) return;
    const issuedAccountGeneration = currentWorkspaceAccountGeneration();
    const read = beginWorkspaceScopedRead(workspaceContextRef.current);
    const issuedCatalogIdentity = JSON.stringify([
      'workspace-account',
      issuedAccountGeneration,
      workspaceIdentityCacheKey(read.context),
    ]);
    const requestGeneration =
      (skillsRequestGenerationRef.current.get(issuedCatalogIdentity) ?? 0) + 1;
    skillsRequestGenerationRef.current.set(issuedCatalogIdentity, requestGeneration);
    const list = await fetchSkills(read.context);
    // A read for the workspace the user has since LEFT must not restore that
    // workspace's catalog over the current one — see `beginWorkspaceScopedRead`.
    // Skipping the gate too is deliberate: this response is not an answer about
    // the current identity, and the newer read that replaced it will mark it.
    if (
      workspaceContextStateRef.current.identityChangePending
      || skillsRequestGenerationRef.current.get(issuedCatalogIdentity) !== requestGeneration
      || currentWorkspaceAccountGeneration() !== issuedAccountGeneration
      || !read.isStillCurrent(workspaceContextRef.current)
    ) return;
    setWorkspaceSkills({
      identity: issuedCatalogIdentity,
      items: list,
    });
    markSkillRegistryReady('functional');
  }, [markSkillRegistryReady]);

  // The skills catalog is workspace-scoped on the daemon exactly like the
  // design-system catalog above, and needs the same workspace-keyed refresh for
  // the same reason: the switcher lives ON the home view, so `route.kind` stays
  // 'home' and no route change fires.
  //
  // It additionally waits for `workspaceContextLoading` to settle, because
  // unlike design systems this read carries the identity in request headers — there is
  // nothing correct to send until the context has resolved. Gating on it also
  // keeps launch at exactly one `/api/skills` request: the boot pass no longer
  // reads skills, this effect performs the first read, and a switch performs
  // one more.
  // Keyed on the SAME digest the commit guard compares, not just `workspaceId`.
  // The guard discards a response whenever `workspaceIdentityCacheKey` moves —
  // which includes member id, role, status, lifecycle and the two permission
  // bits. A trigger that only watched `workspaceId` would therefore discard a
  // response without starting its successor: two accounts active in the same
  // shared team workspace differ only by membership, so A's pending read would
  // be dropped for B while the workspace id, being unchanged, suppressed B's
  // replacement read — leaving the functional registry loading forever on
  // startup, or holding A's list later. "Discarded and never replaced" is a
  // worse outcome than the staleness it replaced, so every transition that
  // invalidates a response must also start its successor.
  const skillsReadIdentity = currentWorkspaceCatalogIdentity;
  const skillsReadIdentityRef = useRef<string | null>(null);
  useEffect(() => {
    if (workspaceContextLoading || workspaceContextState.identityChangePending) return;
    if (skillsReadIdentityRef.current === skillsReadIdentity) return;
    skillsReadIdentityRef.current = skillsReadIdentity;
    if (workspaceContext?.workspaceType === 'team') return;
    void refreshSkills();
  }, [
    workspaceContextLoading,
    workspaceContextState.identityChangePending,
    skillsReadIdentity,
    refreshSkills,
    workspaceContext?.workspaceType,
  ]);

  const refreshTemplates = useCallback(async () => {
    const list = await listTemplates();
    setTemplates(list);
  }, []);

  const handleDeleteTemplate = useCallback(async (id: string) => {
    const ok = await deleteTemplate(id);
    if (ok) await refreshTemplates();
    return ok;
  }, [refreshTemplates]);

  const reloadMediaProvidersFromDaemon = useCallback(async () => {
    const result = await fetchMediaProvidersFromDaemon();
    if (result.status !== 'ok') {
      setDaemonMediaProvidersFetchState('error');
      setMediaProvidersNotice(
        t('settings.mediaProviderLoadError'),
      );
      return null;
    }
    setDaemonMediaProviders(result.providers);
    setDaemonMediaProvidersFetchState('ok');
    setMediaProvidersNotice(null);
    setConfig((prev) => {
      const merged = mergeDaemonMediaProviders(prev, result.providers);
      saveConfig(merged);
      return merged;
    });
    return result.providers;
  }, []);

  /**
   * Autosave-driven persistence path. The settings dialog calls this on
   * every committed edit (via a debounced effect) so localStorage and
   * the daemon stay in lock-step with the user's draft. We deliberately
   * do NOT touch onboarding here; the dialog's close path is the
   * canonical "I'm done" signal.
   */
  const handleConfigPersist = useCallback(async (
    next: AppConfig,
    options?: { forceMediaProviderSync?: boolean },
  ) => {
    // If the dialog is closing, preserve any onboarding completion that the close gesture
    // already committed so an unmount autosave cannot re-open the welcome flow.
    const previousPersisted = latestPersistedConfigRef.current;
    const persisted = buildPersistedConfig(next, configRef.current);
    latestPersistedConfigRef.current = persisted;
    saveConfig(persisted);
    setConfig(persisted);
    const shouldSyncMediaProviders =
      daemonMediaProvidersFetchState === 'ok'
      && shouldSyncMediaProvidersOnSave(persisted.mediaProviders, {
        force: options?.forceMediaProviderSync,
      });
    await Promise.all([
      shouldSyncMediaProviders
        ? syncMediaProvidersToDaemon(persisted.mediaProviders, {
            force: options?.forceMediaProviderSync,
            daemonProviders: daemonMediaProviders,
            throwOnError: options?.forceMediaProviderSync,
          }).then(
            () => setMediaProvidersNotice(null),
            (err: unknown) => {
              // F13a §6.4 — the daemon refused a plaintext key on a multi-user
              // deployment: say where the key goes instead of "save failed".
              if (err instanceof MediaKeyUseAccountError) {
                const label = MEDIA_PROVIDERS.find((p) => p.id === err.providerId)?.label ?? err.providerId;
                setMediaProvidersNotice(t('settings.mediaKeyUseAccount', { provider: label, id: err.providerId }));
              }
              throw err;
            },
          )
        : Promise.resolve(),
      syncConfigToDaemon(persisted, { throwOnError: true }),
      // Multi-user: the Personal runner / model / reasoning are the user's
      // hub settings (the daemon's `personal` layer); the app-config sync
      // above leaves them out because there they are the admin-only system layer.
      configDeploymentModeIsMultiUser() && personalRunPreferencesChanged(previousPersisted, persisted)
        ? writePersonalRunPreferences(previousPersisted, persisted, systemRunPreferencesRef.current)
        : Promise.resolve(),
    ]);
  }, [daemonMediaProviders, daemonMediaProvidersFetchState, t]);

  const handleSettingsDraftChange = useCallback((draft: AppConfig) => {
    settingsDraftConfigRef.current = draft;
  }, []);

  const handlePrivacyConsentChoice = useCallback((share: boolean) => {
    const base = settingsDraftConfigRef.current ?? latestPersistedConfigRef.current;
    const installationId = share
      ? base.installationId ?? generateInstallationIdSafe()
      : null;
    void handleConfigPersist({
      ...base,
      installationId,
      privacyDecisionAt: Date.now(),
      telemetry: {
        ...(base.telemetry ?? {}),
        metrics: share,
        content: share,
      },
    });
  }, [handleConfigPersist]);

  const handleModeChange = useCallback(
    (mode: AppConfig['mode']) => {
      const next = { ...latestPersistedConfigRef.current, mode };
      latestPersistedConfigRef.current = next;
      saveConfig(next);
      setConfig(next);
    },
    [],
  );

  const handleAgentChange = useCallback(
    (agentId: string) => {
      const next = { ...latestPersistedConfigRef.current, agentId };
      latestPersistedConfigRef.current = next;
      saveConfig(next);
      void syncConfigToDaemon(next);
      setConfig(next);
    },
    [],
  );

  const handleAgentModelChange = useCallback(
    (agentId: string, choice: { model?: string; reasoning?: string; serviceTier?: string }) => {
      const current = latestPersistedConfigRef.current;
      const prev = current.agentModels?.[agentId] ?? {};
      const merged = mergeAgentModelChoice(prev, choice);
      const nextAgentModels = {
        ...(current.agentModels ?? {}),
        [agentId]: merged,
      };
      const next = { ...current, agentModels: nextAgentModels };
      latestPersistedConfigRef.current = next;
      saveConfig(next);
      void syncConfigToDaemon(next);
      setConfig(next);
    },
    [],
  );

  // BYOK protocol switch — also flips `mode` to 'api' so the user does
  // not have to take a second step after picking a provider from the
  // inline switcher. The helper preserves any per-protocol fields the
  // user had previously configured for the target protocol.
  const handleApiProtocolChange = useCallback(
    (protocol: ApiProtocol) => {
      const next = switchApiProtocolConfig(
        latestPersistedConfigRef.current,
        protocol,
      );
      latestPersistedConfigRef.current = next;
      saveConfig(next);
      void syncConfigToDaemon(next);
      setConfig(next);
    },
    [],
  );

  // BYOK model picker — patches `model` (and the per-protocol shadow
  // copy) without touching apiKey/baseUrl so the user can swap models
  // mid-session without retyping their key.
  const handleApiModelChange = useCallback(
    (model: string) => {
      const next = updateCurrentApiProtocolConfig(
        latestPersistedConfigRef.current,
        { model },
      );
      latestPersistedConfigRef.current = next;
      saveConfig(next);
      void syncConfigToDaemon(next);
      setConfig(next);
    },
    [],
  );

  const handleChangeDefaultDesignSystem = useCallback(
    (designSystemId: string | null) => {
      const next = {
        ...latestPersistedConfigRef.current,
        designSystemId,
      };
      latestPersistedConfigRef.current = next;
      saveConfig(next);
      void syncConfigToDaemon(next);
      setConfig(next);
    },
    [],
  );

  const refreshAgents = useCallback(
    async (options?: { throwOnError?: boolean; agentCliEnv?: AppConfig['agentCliEnv'] }) => {
      if (options && Object.prototype.hasOwnProperty.call(options, 'agentCliEnv')) {
        const current = latestPersistedConfigRef.current;
        const nextConfig = {
          ...current,
          agentCliEnv: options.agentCliEnv ?? {},
        };
        latestPersistedConfigRef.current = nextConfig;
        saveConfig(nextConfig);
        setConfig(nextConfig);
        await syncConfigToDaemon(nextConfig);
      }
      const agentRequestId = beginAgentStreamRequest();
      setAgentsLoading(true);
      try {
        const next = await fetchAgentsStream({
          signal: agentStreamAbortRef.current?.signal,
          onAgent: (agent) => {
            if (!isCurrentAgentStreamRequest(agentRequestId)) return;
            setAgents((current) => upsertAgent(current, agent));
          },
        });
        const ordered = orderAgentsByRegistry(next);
        reportAgentDetectDiagnostics(analytics.track, ordered);
        if (isCurrentAgentStreamRequest(agentRequestId)) {
          setAgents(ordered);
          setAgentsLoading(false);
        }
        return ordered;
      } catch (err) {
        if (!isCurrentAgentStreamRequest(agentRequestId)) return [];
        setAgentsLoading(false);
        if (options?.throwOnError) throw err;
        setAgents([]);
        return [];
      }
    },
    [beginAgentStreamRequest, isCurrentAgentStreamRequest],
  );

  useEffect(() => {
    if (!daemonLive || agentsLoading) return;

    const refreshIfDue = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - agentFocusRefreshLastRunRef.current < AGENT_FOCUS_REFRESH_THROTTLE_MS) return;
      agentFocusRefreshLastRunRef.current = now;
      void refreshAgents();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') refreshIfDue();
    };

    window.addEventListener('focus', refreshIfDue);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('focus', refreshIfDue);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [agentsLoading, daemonLive, refreshAgents]);

  useEffect(() => {
    const handleAppConfigChanged = () => {
      void fetchDaemonConfig().then((daemonConfig) => {
        noteSystemRunPreferences(daemonConfig);
        const previous = latestPersistedConfigRef.current;
        const next = withPersonalRunPreferences(mergeDaemonConfig(previous, daemonConfig));
        latestPersistedConfigRef.current = next;
        saveConfig(next);
        setConfig(next);
        void refreshAgents();
      });
    };
    window.addEventListener(APP_CONFIG_CHANGED_EVENT, handleAppConfigChanged);
    return () => window.removeEventListener(APP_CONFIG_CHANGED_EVENT, handleAppConfigChanged);
  }, [refreshAgents]);

  /**
   * Undo an optimistic hand-off that will not become a project: drop the
   * optimistic row and pending frame, return to Home if the user is still on
   * that route, and hand the staged files back so the retry sends the same
   * payload. Home remounts on the way back and restores its prompt draft on
   * its own. `notice` surfaces as the create-error toast; a caller whose own
   * UI already explained the outcome passes none.
   */
  const rollbackOptimisticProjectCreation = useCallback(
    (projectId: string, stagedFiles: readonly File[], notice: string | null) => {
      clearLocalProject(projectId);
      removeWorkspaceProjectTabs(projectId);
      setProjects((current) => current.filter((project) => project.id !== projectId));
      setPendingProjectCreation((current) =>
        current?.projectId === projectId ? null : current);
      stashHomeComposerAttachments(stagedFiles);
      if (
        routeRef.current.kind === 'project'
        && routeRef.current.projectId === projectId
      ) {
        navigate({ kind: 'home', view: 'home' });
      }
      if (notice) setProjectCreateError(notice);
    },
    [clearLocalProject],
  );

  /**
   * Enter the project frame for a Home send NOW, before anything is awaited.
   * The id is client-owned and the daemon accepts that exact id for
   * idempotent retries. Keep the real ProjectView unmounted until the response
   * settles; the pending surface is deliberately read-free so an unpersisted
   * project cannot fan out unauthorized conversation/file/presence requests.
   *
   * Home calls this on the click tick, so the user never waits on setup in a
   * frozen composer. `handleCreateProject` calls it itself for
   * auto-send creates that did not come through Home's composer.
   */
  const beginOptimisticProjectCreation = useCallback(
    (input: AppCreateProjectInput): OptimisticProjectCreationHandoff => {
      const derivedPendingPrompt =
        input.pendingPrompt ??
        (input.metadata?.promptTemplate?.prompt?.trim() || undefined);
      const metadata = mergeLinkedDirsIntoMetadata(input.metadata, input.linkedDirs);
      const stagedFiles = Array.isArray(input.pendingFiles)
        ? input.pendingFiles.filter((file): file is File => file instanceof File)
        : [];
      // PRODUCT INVARIANT: ordinary project creation is local. Reuse a
      // current in-memory Workspace snapshot for `personal` + `local_only`
      // attribution when available, but never start identity discovery or
      // block creation on Workspace availability.
      const createWorkspaceState = workspaceContextStateRef.current;
      const createWorkspaceContext = createWorkspaceState.failure === 'unsupported'
        ? null
        : workspaceResourceReadContext(createWorkspaceState);
      const optimisticProjectId = randomUUID();
      const now = Date.now();
      const optimisticProject: Project = {
        id: optimisticProjectId,
        name: input.name.trim(),
        skillId: input.skillId,
        designSystemId: input.designSystemId,
        createdAt: now,
        updatedAt: now,
        ...(derivedPendingPrompt ? { pendingPrompt: derivedPendingPrompt } : {}),
        ...(metadata ? { metadata } : {}),
        ...(input.appliedPluginSnapshotId
          ? { appliedPluginSnapshotId: input.appliedPluginSnapshotId }
          : {}),
        ...(createWorkspaceContext?.workspaceId
          ? { workspaceId: createWorkspaceContext.workspaceId }
          : {}),
      };
      rememberLocalProject(optimisticProjectId);
      // A previous rollback's snapshot must not outlive the retry that
      // carries the same files; the new attempt owns them from here.
      clearHomeComposerAttachments();
      flushSync(() => {
        setPendingProjectCreation({
          projectId: optimisticProjectId,
          name: optimisticProject.name,
          prompt: derivedPendingPrompt ?? '',
          files: stagedFiles,
        });
        setProjects((current) => [
          optimisticProject,
          ...current.filter((project) => project.id !== optimisticProjectId),
        ]);
      });
      const optimisticRoute = {
        kind: 'project',
        projectId: optimisticProjectId,
        fileName: null,
      } as const;
      openWorkspaceTab(optimisticRoute);
      navigate(optimisticRoute);
      return {
        projectId: optimisticProjectId,
        rollback: (options) =>
          rollbackOptimisticProjectCreation(
            optimisticProjectId,
            stagedFiles,
            options?.notice ?? null,
          ),
      };
    },
    [rememberLocalProject, rollbackOptimisticProjectCreation],
  );

  const handleCreateProject = useCallback(
    async (
      input: AppCreateProjectInput,
    ): Promise<boolean> => {
      // Honor an explicit `null` design system — the create panel defaults
      // to "None" for every kind now, and the user expects that to land
      // as a no-design-system project rather than silently inheriting the
      // workspace default.
      const derivedPendingPrompt =
      input.pendingPrompt ??
      (input.metadata?.promptTemplate?.prompt?.trim() || undefined);

      const metadata = mergeLinkedDirsIntoMetadata(input.metadata, input.linkedDirs);
      const kind = metadata?.kind ?? null;
      const fidelity = fidelityToTracking(metadata?.fidelity ?? null);
      const creationSource: 'blank' | 'template' | 'zip' | 'folder' =
        kind === 'template' ? 'template' : 'blank';
      let createWorkspaceContext: WorkspaceCollabContext | null = null;
      let optimisticProjectId: string | null = input.optimisticProjectId ?? null;
      let result;
      const stagedFiles = Array.isArray(input.pendingFiles)
        ? input.pendingFiles.filter((file): file is File => file instanceof File)
        : [];
      try {
        // PRODUCT INVARIANT: ordinary project creation is local. Reuse a
        // current in-memory Workspace snapshot for `personal` + `local_only`
        // attribution when available, but never start identity discovery or
        // block creation on Workspace availability. Remote share/sync/move
        // operations retain their authoritative gates.
        const createWorkspaceState = workspaceContextStateRef.current;
        createWorkspaceContext = createWorkspaceState.failure === 'unsupported'
          ? null
          : workspaceResourceReadContext(createWorkspaceState);
        // An auto-send create that did not come through Home's composer opens
        // its frame here; Home's own sends arrive with the frame already up.
        if (input.autoSendFirstMessage && !optimisticProjectId) {
          optimisticProjectId = beginOptimisticProjectCreation(input).projectId;
        }
        result = await createProject({
          ...(optimisticProjectId ? { id: optimisticProjectId } : {}),
          name: input.name,
          skillId: input.skillId,
          ...(input.skillCatalogScope
            ? { skillCatalogScope: input.skillCatalogScope }
            : {}),
          designSystemId: input.designSystemId,
          ...(input.designSystemCatalogScope
            ? { designSystemCatalogScope: input.designSystemCatalogScope }
            : {}),
          pendingPrompt: derivedPendingPrompt,
          metadata,
          ...(input.conversationMode ? { conversationMode: input.conversationMode } : {}),
          ...(input.pluginId ? { pluginId: input.pluginId } : {}),
          ...(input.pluginSource ? { pluginSource: input.pluginSource } : {}),
          ...(input.appliedPluginSnapshotId
            ? { appliedPluginSnapshotId: input.appliedPluginSnapshotId }
            : {}),
          ...(input.pluginInputs ? { pluginInputs: input.pluginInputs } : {}),
          ...(input.automaticStrategyTaskProfile
            ? { automaticStrategyTaskProfile: input.automaticStrategyTaskProfile }
            : {}),
          ...(input.exampleReference
            ? { exampleReference: input.exampleReference }
            : {}),
          ...(input.gitlab ? { gitlab: { namespace: input.gitlab.namespace, ...(input.gitlab.slug ? { slug: input.gitlab.slug } : {}) } } : {}),
          workspaceContext: createWorkspaceContext,
        });
      } catch (err) {
        const errorCode =
          err instanceof Error && err.message.trim()
            ? err.message
            : 'CREATE_REQUEST_FAILED';
        trackProjectCreateResult(
          analytics.track,
          {
            page_name: 'home',
            area: 'new_project',
            project_source: 'create_button',
            project_id: null,
            project_kind: projectKindFromMetadataToTracking(metadata),
            fidelity,
            result: 'failed',
            error_code: errorCode,
          },
          { requestId: input.requestId },
        );
        if (optimisticProjectId) {
          rollbackOptimisticProjectCreation(
            optimisticProjectId,
            stagedFiles,
            err instanceof ProjectCreateError
            && err.code === 'PROJECT_CREATE_PREPARATION_TIMEOUT'
              ? t('home.createTimedOut')
              : errorCode,
          );
          return false;
        }
        throw err;
      }
      if (!result) {
        trackProjectCreateResult(
          analytics.track,
          {
            page_name: 'home',
            area: 'new_project',
            project_source: 'create_button',
            project_id: null,
            project_kind: projectKindFromMetadataToTracking(metadata),
            fidelity,
            ...(input.pluginId ? { plugin_id: input.pluginId } : {}),
            ...(input.pluginType ? { plugin_type: input.pluginType } : {}),
            result: 'failed',
            error_code: 'CREATE_REQUEST_FAILED',
          },
          { requestId: input.requestId },
        );
        return false;
      }
      const createdResult = result;
      const project = result.appliedPluginSnapshotId
        ? {
            ...result.project,
            appliedPluginSnapshotId: result.appliedPluginSnapshotId,
          }
        : result.project;
      if (optimisticProjectId) {
        // The files now belong to this project (uploaded below); a later Home
        // visit must not revive them into the composer.
        clearHomeComposerAttachments();
        rememberLocalProject(project.id);
        flushSync(() => {
          setProjects((curr) => [
            project,
            ...curr.filter((candidate) => candidate.id !== project.id),
          ]);
        });
      }
      /**
       * Everything that follows a persisted create: the working-dir hand-off,
       * the staged Home uploads and the first-message auto-send marker. For a
       * GitLab-backed create it runs from `scaffoldReadyHandoffsRef` once the
       * scaffold is ready (`afterScaffold`), when the create was already
       * reported, routed and listed.
       */
      const completeCreatedProjectHandoff = async (
        result: NonNullable<Awaited<ReturnType<typeof createProject>>>,
        { afterScaffold }: { afterScaffold: boolean },
      ): Promise<boolean> => {
        const ownsFrame = Boolean(optimisticProjectId) || afterScaffold;
        try {
          const pendingFiles = stagedFiles;
          // Flip the project onto the user-picked working directory BEFORE
          // uploading staged Home attachments. `replaceProjectWorkingDir` changes
          // `metadata.baseDir`, so the project starts reading from the external
          // folder. If we uploaded first, the staged files would land in the
          // temporary managed `.od/projects/<id>` root and then silently vanish
          // from Design Files and the first auto-send context once the working
          // dir flips. Doing the handoff first means the initial upload lands in
          // the final tree.
          const userWorkingDir = metadata?.userWorkingDir;
          let workingDirHandoffFailed = false;
          if (userWorkingDir) {
            try {
              await replaceProjectWorkingDir(
                result.project.id,
                userWorkingDir,
                input.userWorkingDirToken,
                createWorkspaceContext,
              );
            } catch (err) {
              // The desktop working-dir token is short-lived (~60s TTL); if the
              // user lingered on Home or the POST was otherwise rejected, the
              // handoff fails AFTER the project already exists. Do NOT swallow
              // this and do NOT proceed: uploading staged attachments or
              // auto-sending the first message would target the managed
              // `.od/projects/<id>` root the user did not choose. Mark the
              // handoff as failed so the upload + auto-send branches below are
              // skipped, then surface a create-time error so the user can
              // re-pick the working directory from inside the project.
              console.warn('Failed to set working directory for new project', userWorkingDir, err);
              workingDirHandoffFailed = true;
              setWorkingDirError(
                `Couldn't apply the chosen folder "${userWorkingDir}". The project was created in the default location — re-pick the working directory from the project before uploading files or sending a message.`,
              );
            }
          }
          // The project row exists and its working directory is final, so the
          // real project frame is allowed to open — and it must open NOW, not
          // when the last attachment finishes. Park the picked files first so
          // ProjectView's very first render already has cards to draw for them,
          // then drop the gate. Everything below this line happens behind an
          // interactive project instead of behind a frozen hand-off screen.
          //
          // "Drop the gate" marks the record persisted rather than clearing it
          // (OPEND-2170): ProjectView mounts now, but keeps drawing this
          // record's chat card until its first transcript settles
          // (`handleCreationHandoffSettled`), so the column never flips through
          // the view's own loaders in between.
          if (!workingDirHandoffFailed) {
            beginHomeAttachmentUploads(result.project.id, pendingFiles);
          }
          // PluginLoopHome flow: the user already typed (or accepted) the
          // first message on Home. Mark this project so ProjectView fires
          // sendMessage(pendingPrompt) once on mount instead of just
          // pre-filling the composer. ProjectView decides send-vs-draft on its
          // FIRST render, so the marker must be written before the gate below
          // lets it mount — never after an awaited upload. Scoped to
          // sessionStorage so a page reload after the run has started does not
          // refire. The uploaded paths follow per file (see below); the view
          // holds the send until the batch drains.
          const autoSendFirst =
            !workingDirHandoffFailed &&
            input.autoSendFirstMessage === true &&
            (derivedPendingPrompt !== undefined || pendingFiles.length > 0);
          if (autoSendFirst) {
            writeAutoSendFirstMessage(result.project.id, derivedPendingPrompt, input.initialRunContext);
          }
          setPendingProjectCreation((current) =>
            current && (current.projectId === optimisticProjectId || current.projectId === result.project.id)
              ? { ...current, created: true, scaffold: null }
              : current,
          );
          let firstMessageAttachments: ChatAttachment[] = [];
          if (!workingDirHandoffFailed && pendingFiles.length > 0) {
            // Home composer attaches stay client-side until submit lands a
            // project; the actual upload happens here. v2 doc wants one
            // file_upload_result per surface — `page_name='home'` /
            // `area='chat_composer'` so it's distinguishable from the
            // file_manager Upload button and the chat_panel composer.
            const cohort = deriveUploadCohort(pendingFiles);
            // One request per file at `STAGED_UPLOAD_CONCURRENCY`, the same shape
            // the in-project composer has used since the staged-attachment work.
            // The single 12-file batch this replaces made every attachment wait
            // on the slowest one, and reported one failure as a failure for the
            // whole batch plus every file queued behind it.
            const landed: Array<ChatAttachment[] | undefined> = [];
            const outcomes = await runWithConcurrency(
              pendingFiles,
              STAGED_UPLOAD_CONCURRENCY,
              async (file, index) => {
                try {
                  const outcome = await uploadProjectFiles(
                    result.project.id,
                    prepareChatAttachmentFiles([file]),
                    CHAT_ATTACHMENTS_DIR,
                    createWorkspaceContext,
                  );
                  // Publish this file's server path BEFORE its card settles:
                  // ProjectView sends the moment the batch drains, so the paths
                  // must already be in place when the last card leaves.
                  landed[index] = outcome.uploaded;
                  if (autoSendFirst) {
                    const dismissed = dismissedHomeAttachmentOrders(result.project.id);
                    writeAutoSendAttachments(
                      result.project.id,
                      landed.flatMap((uploaded, order) =>
                        uploaded && !dismissed.has(order) ? uploaded : []),
                    );
                  }
                  return outcome;
                } finally {
                  // This file's card leaves the tray the moment it answers, so
                  // the batch drains in front of the user instead of vanishing
                  // all at once at the end. Also where its object URL is
                  // revoked — see `settleHomeAttachmentUpload`.
                  settleHomeAttachmentUpload(result.project.id, index);
                }
              },
            );
            // `runWithConcurrency` answers in input order, so the first message
            // keeps the order the user picked, not the order the uploads landed.
            const dismissedOrders = dismissedHomeAttachmentOrders(result.project.id);
            firstMessageAttachments = outcomes.flatMap((outcome, index) =>
              dismissedOrders.has(index) ? [] : outcome.uploaded);
            const failedUploads = outcomes.flatMap((outcome) => outcome.failed);
            const firstUploadError = outcomes.find((outcome) => outcome.error)?.error;
            const partial = failedUploads.length > 0;
            if (partial) {
              console.warn('Some Home attachments failed to upload', failedUploads);
            }
            trackFileUploadResult(analytics.track, {
              page_name: 'home',
              area: 'chat_composer',
              project_id: result.project.id,
              ...cohort,
              result: partial ? 'failed' : 'success',
              ...(partial && firstUploadError
                ? { error_code: firstUploadError }
                : {}),
            });
          }
          // A GitLab-backed create reported its success when the 202 landed.
          if (!afterScaffold) trackProjectCreateResult(
            analytics.track,
            {
              page_name: 'home',
              area: 'new_project',
              project_source: 'create_button',
              project_id: result.project.id,
              project_kind: projectKindFromMetadataToTracking(metadata),
              fidelity,
              ...(input.pluginId ? { plugin_id: input.pluginId } : {}),
              ...(input.pluginType ? { plugin_type: input.pluginType } : {}),
              result: 'success',
            },
            { requestId: input.requestId },
          );
          if (autoSendFirst) {
            // Final answer for the batch, in the order the user picked. A Home
            // send whose prompt was empty and whose every file failed has
            // nothing left to send; drop the marker so the view does not wait.
            writeAutoSendAttachments(result.project.id, firstMessageAttachments);
            if (derivedPendingPrompt === undefined && firstMessageAttachments.length === 0) {
              clearAutoSendFirstMessage(result.project.id);
            }
          }
          // Home recommendation handoff: now that the project exists and its id is
          // known, stash the onboarding entry keyed by that id. Studio consumes it
          // by the same id on mount. Keying by id (instead of a single global slot
          // written before create) removes the race where opening an unrelated
          // project mid-create could steal the personalized funnel context, and
          // means a failed/aborted create leaves nothing behind.
          if (input.onboardingEntry) {
            // Cache the prefilled seed prompt WITH the entry so the first-prompt
            // funnel's `has_prefilled_prompt` comparison base survives a
            // reopen-before-send (project.pendingPrompt is wiped on first mount).
            stashOnboardingEntryForProject(result.project.id, {
              ...input.onboardingEntry,
              ...(derivedPendingPrompt
                ? { seedPrompt: derivedPendingPrompt.trim() }
                : {}),
            });
          }
          if (!ownsFrame) {
            rememberLocalProject(project.id);
            flushSync(() => {
              setProjects((curr) => [
                project,
                ...curr.filter((candidate) => candidate.id !== project.id),
              ]);
            });
          }
        } catch (err) {
          if (!ownsFrame) throw err;
          const errorCode =
            err instanceof Error && err.message.trim() ? err.message : 'PROJECT_SETUP_FAILED';
          console.warn('Failed to finish setting up new project', project.id, err);
          setProjectCreateError(errorCode);
        } finally {
          // Whatever happened to the uploads — answered, failed, or threw before
          // they started — nothing may be left holding an object URL for the
          // rest of the session, and no card may sit in the tray for a file that
          // is never coming.
          endHomeAttachmentUploads(project.id);
          // The creation record outlives the request on purpose (OPEND-2170):
          // ProjectView keeps drawing the hand-off's chat card from it until
          // its first transcript settles (`handleCreationHandoffSettled`), so
          // the column never flips through the view's own loaders in between.
        }
        const projectRoute = {
          kind: 'project',
          projectId: project.id,
          fileName: null,
        } as const;
        // The Home auto-send path already owns this route from the optimistic
        // handoff. Do not re-navigate after persistence: if the user deliberately
        // backed out while creation finished, reopening the project would steal
        // focus. Non-optimistic creation paths retain the existing navigation.
        if (!ownsFrame) {
          openWorkspaceTab(projectRoute);
          navigate(projectRoute);
        }
        return true;
      };
      // F14d §8.1 E–G: a team project answers 202 with a pending scaffold. The
      // pending surface stays up (driven by `scaffold-changed` / status polls)
      // until the team space is ready or failed; ProjectView opens after.
      const gitlabScaffold = (project.metadata as { gitlab?: { scaffold?: { state?: string } } } | undefined)?.gitlab?.scaffold;
      if (input.gitlab && gitlabScaffold && gitlabScaffold.state !== 'ready') {
        if (!optimisticProjectId) {
          rememberLocalProject(project.id);
          flushSync(() => {
            setProjects((curr) => [project, ...curr.filter((candidate) => candidate.id !== project.id)]);
          });
          const gitlabRoute = { kind: 'project', projectId: project.id, fileName: null } as const;
          openWorkspaceTab(gitlabRoute);
          navigate(gitlabRoute);
        }
        setPendingProjectCreation({
          projectId: project.id,
          name: project.name,
          created: true,
          prompt: derivedPendingPrompt ?? '',
          files: stagedFiles,
          scaffold: { teamName: input.gitlab.teamName, workspaceContext: createWorkspaceContext },
        });
        scaffoldReadyHandoffsRef.current.set(project.id, () => {
          void completeCreatedProjectHandoff(createdResult, { afterScaffold: true });
        });
        trackProjectCreateResult(
          analytics.track,
          {
            page_name: 'home',
            area: 'new_project',
            project_source: 'create_button',
            project_id: project.id,
            project_kind: projectKindFromMetadataToTracking(metadata),
            fidelity,
            result: 'success',
          },
          { requestId: input.requestId },
        );
        return true;
      }
      return completeCreatedProjectHandoff(createdResult, { afterScaffold: false });

    },
    [
      analytics.track,
      beginOptimisticProjectCreation,
      rememberLocalProject,
      rollbackOptimisticProjectCreation,
      t,
    ],
  );

  const handleCreateProjectFromDesignSystem = useCallback(
    async (designSystemId: string, designSystemTitle: string) => {
      // "Create with this design system" must NOT assume a prototype. Route
      // the click through the hidden default design router (od-default) —
      // exactly like a free-form Home prompt. The preset prompt seeds the
      // conversation and is auto-sent so the router can infer the task type
      // from the brief, asking only when the route remains ambiguous. `kind`
      // stays the neutral 'other' so no surface-specific default leaks back
      // in on the daemon side.
      const presetPrompt = t('nextStep.brandCreateDesignPrompt', {
        designSystem: designSystemTitle,
      });
      await handleCreateProject({
        name: t('common.untitled'),
        skillId: null,
        designSystemId,
        pluginId: DEFAULT_UNSELECTED_SCENARIO_PLUGIN_ID,
        pluginInputs: { prompt: presetPrompt },
        pendingPrompt: presetPrompt,
        autoSendFirstMessage: true,
        conversationMode: 'design',
        metadata: {
          kind: 'other',
          nameSource: 'generated',
        },
      });
    },
    [handleCreateProject, t],
  );

  const resolveSourceProjectWorkspaceContext = useCallback(async (
    sourceProjectId: string,
  ): Promise<WorkspaceCollabContext | null> => {
    const routeProject = routeProjectSnapshotRef.current?.project;
    const sourceProject =
      routeProject?.id === sourceProjectId
        ? routeProject
        : projects.find((project) => project.id === sourceProjectId);
    const persistedWorkspaceId = sourceProject?.workspaceId?.trim() ?? '';
    if (!persistedWorkspaceId) return null;

    const routeContext = projectRouteWorkspaceContextRef.current;
    if (routeContext?.workspaceId === persistedWorkspaceId) return routeContext;
    const ambientContext = workspaceContextRef.current;
    if (ambientContext?.workspaceId === persistedWorkspaceId) return ambientContext;

    const resolved = await resolveBoundProjectWorkspaceContext(persistedWorkspaceId);
    if (!resolved) {
      throw new Error('source project Workspace authority is unavailable');
    }
    return resolved;
  }, [projects]);

  const handleCreateDesignSystemFromProject = useCallback(
    async (
      sourceProjectId: string,
      input: { name?: string; pendingPrompt?: string },
    ) => {
      const sourceWorkspaceContext =
        await resolveSourceProjectWorkspaceContext(sourceProjectId);
      const result = await createDesignSystemProjectFromProject(
        sourceProjectId,
        input,
        sourceWorkspaceContext,
      );
      try {
        window.sessionStorage.setItem(`od:auto-send-first:${result.project.id}`, '1');
        const pendingPrompt = input.pendingPrompt ?? result.project.pendingPrompt;
        if (pendingPrompt !== undefined) {
          window.sessionStorage.setItem(
            `od:auto-send-prompt:${result.project.id}`,
            pendingPrompt,
          );
        }
      } catch {
        // If sessionStorage is unavailable, the project still opens with the
        // pending prompt ready for the user to send manually.
      }
      rememberLocalProject(result.project.id);
      setProjects((curr) => [
        result.project,
        ...curr.filter((p) => p.id !== result.project.id),
      ]);
      void refreshDesignSystems();
      navigate({
        kind: 'project',
        projectId: result.project.id,
        conversationId: result.conversationId,
        fileName: null,
      });
    },
    [refreshDesignSystems, rememberLocalProject, resolveSourceProjectWorkspaceContext],
  );

  const rememberDuplicatedProject = useCallback((result: DuplicateProjectResponse) => {
    rememberLocalProject(result.project.id);
    setProjects((curr) => [
      result.project,
      ...curr.filter((p) => p.id !== result.project.id),
    ]);
  }, [rememberLocalProject]);

  const handleDuplicateProject = useCallback(
    async (sourceProjectId: string, input: { name?: string } = {}) => {
      const sourceWorkspaceContext =
        await resolveSourceProjectWorkspaceContext(sourceProjectId);
      const result = await duplicateProject(sourceProjectId, input, sourceWorkspaceContext);
      rememberDuplicatedProject(result);
      navigate({
        kind: 'project',
        projectId: result.project.id,
        conversationId: result.conversationId,
        fileName: null,
      });
    },
    [rememberDuplicatedProject, resolveSourceProjectWorkspaceContext],
  );

  // F14i — repository creation lands a `202` and its scaffold read
  // model; the connected project reuses `ProjectCreationPendingView` (mode
  // 'connect') until READY/failed, exactly like a freshly created team
  // project (F14d), without otherwise touching the project's normal frame.
  const handleConnectSheetStarted = useCallback(
    (projectId: string, result: ConnectProjectResponse, destination: ConnectRepositoryDestination, workspaceContext: WorkspaceCollabContext | null) => {
      setConnectSheetProjectId(null);
      setExistingRepositorySheetProjectId(null);
      setConnectingProjects((curr) => {
        const next = new Map(curr);
        next.set(projectId, { ...destination, ...(result.target?.kind === 'existing' ? { mode: 'existing' as const } : {}), setupRevision: (curr.get(projectId)?.setupRevision ?? 0) + 1, project: result.project, destination: result.destination, workspaceContext, initialStatus: result.scaffold, authorityEpoch: authSessionAuthorityGeneration() });
        return next;
      });
      // Opened from a grid card (Home / Drafts / All projects) rather than
      // from inside the project: the scaffold pending strip only shows while
      // the project route is open, so navigate there.
      if (!(route.kind === 'project' && route.projectId === projectId)) {
        navigate({ kind: 'project', projectId, fileName: null });
      }
    },
    [route],
  );
  const handleGitLabTransferMoved = useCallback(
    (projectId: string, _result: ProjectGitLabTransferResponse, sourceContext: WorkspaceCollabContext | null) => {
      setConnectSheetProjectId(null);
      if (sourceContext) {
        removeProjectFromDisplaySnapshots({
          accountGeneration: currentWorkspaceAccountGeneration(),
          context: sourceContext,
          projectId,
        });
      }
      removeWorkspaceProjectTabs(projectId);
      iframeKeepAlivePool.evictProject(projectId, { includeActive: true });
      setProjects((current) => current.filter((project) => project.id !== projectId));
      if (route.kind === 'project' && route.projectId === projectId) {
        navigate({ kind: 'home', view: 'projects' });
      }
      void refreshProjectsStrict().catch((error: unknown) => {
        console.error('[projects] failed to refresh after GitLab transfer', error);
      });
    },
    [iframeKeepAlivePool, refreshProjectsStrict, route],
  );
  const handleConnectSettled = useCallback(
    (projectId: string, state: 'ready' | 'failed', updated: Project | null, readyContext?: WorkspaceCollabContext | null) => {
      if (updated) {
        if (routeProjectSnapshotRef.current?.project.id === projectId) {
          routeProjectSnapshotRef.current = {
            project: updated,
            accountGeneration: currentWorkspaceAccountGeneration(),
            capturedAfterListGeneration: latestAppliedProjectListGenerationRef.current,
            ...(readyContext ? { workspaceContext: readyContext } : {}),
          };
          setRouteProjectSnapshotRevision((revision) => revision + 1);
        }
        setProjects((curr) => curr.flatMap((project) => {
          if (project.id !== updated.id) return [project];
          // The open route follows its verified destination. The ambient
          // catalogue continues to contain only its own workspace's rows.
          if (state === 'ready' && updated.workspaceId
            && updated.workspaceId !== workspaceContextRef.current?.workspaceId) return [];
          return [updated];
        }));
      }
      if (state === 'ready') {
        setExistingRepositorySheetProjectId((current) => current === projectId ? null : current);
        setConnectingProjects((curr) => {
          if (!curr.has(projectId)) return curr;
          const next = new Map(curr);
          next.delete(projectId);
          return next;
        });
      }
    },
    [],
  );

  const handleCreatePluginShareProject = useCallback(
    async (
      pluginId: string,
      action: PluginShareAction,
      locale?: string,
    ): Promise<PluginShareProjectOutcome> => {
      // Best-effort, NOT `resolvedWorkspaceContextForWrite`: that helper throws
      // while the identity read is in flight, and refusing this create would be
      // a new block on a path that works today. Sending the context whenever it
      // is known is a strict improvement — this call used to send none, ever —
      // and the daemon binds a headerless create to its own signed-in workspace
      // (`createdProjectWorkspaceHome`), so the loading window no longer
      // produces an orphan either way.
      const outcome = await createPluginShareProject(
        pluginId,
        action,
        locale,
        workspaceContextStateRef.current.context,
      );
      if (!outcome.ok) return outcome;
      try {
        window.sessionStorage.setItem(
          `od:auto-send-first:${outcome.project.id}`,
          '1',
        );
        if (outcome.project.pendingPrompt !== undefined) {
          window.sessionStorage.setItem(
            `od:auto-send-prompt:${outcome.project.id}`,
            outcome.project.pendingPrompt,
          );
        }
      } catch {
        // If sessionStorage is unavailable, the project still opens with
        // the prepared prompt in the composer.
      }
      const project = outcome.appliedPluginSnapshotId
        ? {
            ...outcome.project,
            appliedPluginSnapshotId: outcome.appliedPluginSnapshotId,
          }
        : outcome.project;
      rememberLocalProject(project.id);
      setProjects((curr) => [
        project,
        ...curr.filter((p) => p.id !== project.id),
      ]);
      navigate({
        kind: 'project',
        projectId: project.id,
        fileName: null,
      });
      return outcome;
    },
    [rememberLocalProject],
  );

  const handleImportClaudeDesign = useCallback(async (
    file: File,
  ): Promise<ImportClaudeDesignOutcome> => {
    try {
      const result = await importClaudeDesignZip(
        file,
        resolvedWorkspaceContextForWrite(workspaceContextStateRef.current),
      );
      rememberLocalProject(result.project.id);
      setProjects((curr) => [
        result.project,
        ...curr.filter((p) => p.id !== result.project.id),
      ]);
      navigate({
        kind: 'project',
        projectId: result.project.id,
        fileName: result.entryFile,
      });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'The ZIP could not be imported.',
      };
    }
  }, [rememberLocalProject]);

  const handleImportFolder = useCallback(async (baseDir: string) => {
    const result = await importFolderProject(
      { baseDir },
      resolvedWorkspaceContextForWrite(workspaceContextStateRef.current),
    );
    rememberLocalProject(result.project.id);
    setProjects((curr) => [result.project, ...curr.filter((p) => p.id !== result.project.id)]);
    navigate({
      kind: 'project',
      projectId: result.project.id,
      fileName: null,
    });
  }, [rememberLocalProject]);

  // PR #974: on desktop, the host bridge owns the picker and import POST
  // atomically. The renderer never sees the path, token, or daemon DTO;
  // it receives host-owned project identifiers and refreshes project state
  // through the normal daemon API.
  const handleImportFolderResponse = useCallback(async (result: OpenDesignHostProjectImportSuccess) => {
    rememberLocalProject(result.projectId);
    const importedProjectContext = workspaceContextRef.current;
    const project = await getProject(result.projectId, importedProjectContext);
    if (project != null) {
      setProjects((curr) => [project, ...curr.filter((p) => p.id !== project.id)]);
    } else {
      // Daemon hasn't materialized the full record yet (race between the
      // host's import POST and our /api/projects read). Seed a minimal
      // placeholder so the route stays alive and ProjectView mounts; the
      // pending-local id keeps reconcileFetchedProjects from evicting the
      // stub until a project-list snapshot actually includes it, and the
      // next refresh swaps it for the real Project record. Without the
      // stub, a stale `[]` list response would replace `projects` with `[]`
      // and the route-guard effect would bounce the user back to Home.
      const stub: Project = {
        id: result.projectId,
        name: '',
        skillId: null,
        designSystemId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      setProjects((curr) => [stub, ...curr.filter((p) => p.id !== stub.id)]);
      const request = beginProjectListRequest(workspaceProjectView);
      const list = await listCurrentWorkspaceProjects({ workspaceView: workspaceProjectView });
      reconcileFetchedProjects(list, request);
    }
    navigate({
      kind: 'project',
      projectId: result.projectId,
      fileName: null,
    });
  }, [beginProjectListRequest, listCurrentWorkspaceProjects, rememberLocalProject, reconcileFetchedProjects, workspaceProjectView]);

  const handleOpenProject = useCallback(async (
    id: string,
    fileName?: string,
    projectTitleHint?: ProjectTitleHint,
  ): Promise<boolean> => {
    const routeFileName = fileName ?? null;
    const hintedProjectName = projectTitleHint?.name.trim() || null;
    const openingAccountGeneration = currentWorkspaceAccountGeneration();
    let openingContext = workspaceContextRef.current;
    const knownUnboundLocalProject = projectsRef.current.some((project) =>
        project.id === id && !project.workspaceId?.trim()
      );
    let pendingContextWitness: Awaited<
      ReturnType<typeof resolveCurrentWorkspaceContextReadWitness>
    > | null = null;
    if (
      !knownUnboundLocalProject
      && (
        !openingContext
        || workspaceContextStateRef.current.identityChangePending === true
      )
    ) {
      try {
        pendingContextWitness = await resolveCurrentWorkspaceContextReadWitness();
      } catch {
        pendingContextWitness = null;
      }
      if (currentWorkspaceAccountGeneration() !== openingAccountGeneration) return false;
      if (pendingContextWitness) {
        if (!pendingContextWitness.isStillCurrent()) return false;
        openingContext = pendingContextWitness.context;
      } else {
        // The richer hook may have settled while the directory read failed or
        // was invalidated. Reuse it only when no identity change remains in
        // flight; otherwise a cached pre-switch context is not authority.
        const liveState = workspaceContextStateRef.current;
        openingContext = liveState.identityChangePending ? null : liveState.context;
      }
    }
    const openingAuthorizationGeneration = projectAuthorizationGenerationRef.current;
    const openingScopeKey = projectListScopeKey(openingContext);
    const expectedWorkspaceId = openingContext?.workspaceId ?? null;
    const hintMatchesOpeningScope =
      !projectTitleHint
      || Boolean(
        expectedWorkspaceId
        && openingContext?.workspaceMemberId
        && projectTitleHint.workspaceId === expectedWorkspaceId
        && projectTitleHint.workspaceMemberId === openingContext.workspaceMemberId,
      );
    // A stale card may still open the current local row, but its
    // old-workspace title must never overwrite that row.
    const catalogName = hintMatchesOpeningScope ? hintedProjectName : null;
    const openingScopeIsCurrent = () => {
      if (currentWorkspaceAccountGeneration() !== openingAccountGeneration) return false;
      if (!pendingContextWitness) {
        return projectAuthorizationGenerationRef.current === openingAuthorizationGeneration
          && projectListScopeKey(workspaceContextRef.current) === openingScopeKey;
      }
      if (!pendingContextWitness.isStillCurrent()) return false;
      const liveState = workspaceContextStateRef.current;
      const liveContext = liveState.context ?? liveState.resourceReadIdentity?.context ?? null;
      if (!openingContext) {
        return liveContext === null && liveState.identityChangePending !== true;
      }
      return liveContext
        ? workspaceIdentityCacheKey(liveContext) === workspaceIdentityCacheKey(openingContext)
        : liveState.loading === true || liveState.identityChangePending === true;
    };
    const canUseLocalProject = (project: Project) => {
      if (project.workspaceId) return project.workspaceId === expectedWorkspaceId;
      return true;
    };
    const navigateToOpenedProject = (project: Project) => {
      const projectWorkspaceId = project.workspaceId?.trim() ?? '';
      projectOpenWorkspaceWitnessRef.current =
        projectWorkspaceId
        && openingContext?.workspaceId === projectWorkspaceId
        && openingContext.workspaceMemberId.trim().length > 0
        && openingContext.memberStatus === 'active'
        && openingContext.lifecycleState !== 'deleted'
          ? {
              projectId: project.id,
              projectWorkspaceId,
              context: openingContext,
              accountGeneration: openingAccountGeneration,
            }
          : null;
      navigate({ kind: 'project', projectId: id, fileName: routeFileName });
      return true;
    };
    // EntryShell's shared-project grid has already reconciled local SQLite with
    // the workspace catalog. Preserve its authoritative display name during the
    // route transition instead of reopening the stale local placeholder by id.
    //
    // The catalog row is NOT a local project record: it may omit workspaceId
    // and other binding fields. Treat it as a name hint only, and merge it into
    // an already-bound local row. If App has not observed that row yet, keep
    // loading through GET/pull/list below instead of inserting an unbound
    // catalog-shaped Project into local state.
    if (
      catalogName
      && projectsRef.current.some((project) => project.id === id && canUseLocalProject(project))
    ) {
      setProjects((current) => {
        if (!openingScopeIsCurrent()) return current;
        const existingIndex = current.findIndex(
          (project) => project.id === id && canUseLocalProject(project),
        );
        if (existingIndex < 0) return current;
        const existing = current[existingIndex]!;
        if (existing.name === catalogName) return current;
        const next = [...current];
        next[existingIndex] = {
          ...existing,
          name: catalogName,
        };
        return next;
      });
      const localProject = projectsRef.current.find(
        (project) => project.id === id && canUseLocalProject(project),
      );
      return localProject ? navigateToOpenedProject(localProject) : false;
    }
    if (
      !catalogName
      && projectsRef.current.some(
        (project) => project.id === id && canUseLocalProject(project),
      )
    ) {
      const localProject = projectsRef.current.find(
        (project) => project.id === id && canUseLocalProject(project),
      );
      return localProject ? navigateToOpenedProject(localProject) : false;
    }
    try {
      const project = await getProject(id, openingContext);
      if (!openingScopeIsCurrent()) return false;
      if (project && canUseLocalProject(project)) {
        const openedProject = catalogName ? { ...project, name: catalogName } : project;
        setProjects((curr) => openingScopeIsCurrent()
          ? [
              openedProject,
              ...curr.filter((candidate) => candidate.id !== openedProject.id),
            ]
          : curr);
          return navigateToOpenedProject(openedProject);
      }
      const request = beginProjectListRequest('all');
      const list = await listCurrentWorkspaceProjects({ workspaceView: 'all' });
      if (!openingScopeIsCurrent()) return false;
      const reconciledList = catalogName
        ? list.map((candidate) =>
            candidate.id === id && canUseLocalProject(candidate)
              ? { ...candidate, name: catalogName }
              : candidate)
        : list;
      reconcileFetchedProjects(reconciledList, request);
      const fetchedProject = locallyDeletedProjectIdsRef.current.has(id)
        ? undefined
        : reconciledList.find(
            (candidate) => candidate.id === id && canUseLocalProject(candidate),
          );
      if (fetchedProject) {
          return navigateToOpenedProject(fetchedProject);
      }
    } catch {
      // Fall through to the same visible missing-project state. The daemon can
      // return 404 or transiently fail while reconciling a deleted backing
      // project; either way the user needs feedback instead of a silent bounce.
    }
    if (!openingScopeIsCurrent()) return false;
    setProjectOpenError(t('project.missing'));
    return false;
  }, [
    beginProjectListRequest,
    listCurrentWorkspaceProjects,
    reconcileFetchedProjects,
    t,
  ]);

  useEffect(() => {
    if (!config.pet?.enabled || !daemonLive) {
      setPetTaskCenter({ running: [], queued: [], recent: [] });
      return;
    }

    let cancelled = false;
    let id: number | undefined;
    const refresh = async () => {
      const { runs, scopeRequired } = await listProjectRunsWithScope();
      if (cancelled) return;
      // A deterministic PROJECT_SCOPE_REQUIRED will not change on retry.
      if (scopeRequired) window.clearInterval(id);
      setPetTaskCenter(buildPetTaskCenter(projects, runs));
    };
    const handleRunsChanged = () => {
      void refresh();
    };

    id = window.setInterval(refresh, 2000);
    void refresh();
    window.addEventListener(RUNS_CHANGED_EVENT, handleRunsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(RUNS_CHANGED_EVENT, handleRunsChanged);
      window.clearInterval(id);
    };
  }, [config.pet?.enabled, daemonLive, projects]);

  const handleOpenLiveArtifact = useCallback((projectId: string, artifactId: string) => {
    navigate({ kind: 'project', projectId, fileName: liveArtifactTabId(artifactId) });
  }, []);

  const handleDeleteProject = useCallback(async (id: string) => {
    // Carry the active workspace identity so the daemon's cross-workspace
    // ownership check actually runs — see deleteProject's docblock
    // (recvq5ecTkar91: a leaked-in project was really deletable, not just
    // visible, because this call sent no workspace headers at all).
    const mutationContext = workspaceContextRef.current;
    const mutationAccountGeneration = currentWorkspaceAccountGeneration();
    await deleteProjectApi(id, mutationContext);
    if (mutationContext) {
      removeProjectFromDisplaySnapshots({
        accountGeneration: mutationAccountGeneration,
        context: mutationContext,
        projectId: id,
      });
    }
    clearLocalProject(id, { deleted: true });
    removeWorkspaceProjectTabs(id);
    iframeKeepAlivePool.evictProject(id, { includeActive: true });
    setProjects((curr) => curr.filter((p) => p.id !== id));
    if (route.kind === 'project' && route.projectId === id) {
      navigate({ kind: 'home', view: 'home' });
    }
    return true;
  }, [clearLocalProject, iframeKeepAlivePool, route]);

  const handleRenameProject = useCallback(async (id: string, name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const previous = projectsRef.current.find((project) => project.id === id) ?? null;
    const renameContext = workspaceContextRef.current;
    const renameAccountGeneration = currentWorkspaceAccountGeneration();
    const renameScopeKey = projectListScopeKey(renameContext);
    const renameProjectionKey = JSON.stringify([
      renameAccountGeneration,
      renameScopeKey,
      id,
    ]);
    let renameState = projectRenameStatesRef.current.get(renameProjectionKey);
    if (!renameState || renameState.pending === 0) {
      if (!previous) return;
      renameState = {
        generation: 0,
        confirmed: previous,
        pending: 0,
        tail: Promise.resolve(),
      };
      projectRenameStatesRef.current.set(renameProjectionKey, renameState);
    }
    const renameGeneration = ++renameState.generation;
    renameState.pending += 1;
    projectListMutationVersionRef.current += 1;
    const renameMutationVersion = projectListMutationVersionRef.current;
    const optimistic = { ...(previous ?? renameState.confirmed), name: trimmed };
    pendingProjectNameProjectionsRef.current.set(renameProjectionKey, {
      accountGeneration: renameAccountGeneration,
      scopeKey: renameScopeKey,
      project: optimistic,
      mutationVersion: renameMutationVersion,
      confirmed: false,
    });
    setProjects((curr) =>
      curr.map((p) => (p.id === id ? { ...p, name: trimmed } : p)),
    );
    if (renameContext) {
      patchProjectDisplaySnapshots({
        accountGeneration: renameAccountGeneration,
        context: renameContext,
        patch: (cachedProjects) => cachedProjects.map((project) =>
          project.id === id ? { ...project, name: trimmed } : project),
      });
    }
    const runRename = async () => {
      const persisted = await patchProject(id, { name: trimmed }, renameContext);
      if (persisted) renameState.confirmed = persisted;
      const isLatestQueuedRename =
        projectRenameStatesRef.current.get(renameProjectionKey) === renameState
        && renameState.generation === renameGeneration;
      if (!isLatestQueuedRename) return;
      const nextProject = persisted ?? renameState.confirmed;
      const pendingProjection = pendingProjectNameProjectionsRef.current.get(renameProjectionKey);
      if (pendingProjection?.mutationVersion === renameMutationVersion) {
        pendingProjection.project = nextProject;
        pendingProjection.confirmed = true;
      }
      if (renameContext) {
        patchProjectDisplaySnapshots({
          accountGeneration: renameAccountGeneration,
          context: renameContext,
          patch: (cachedProjects) => cachedProjects.map((project) =>
            project.id === id && (persisted || project.name === trimmed)
              ? {
                  ...project,
                  name: nextProject.name,
                  metadata: nextProject.metadata,
                  updatedAt: nextProject.updatedAt,
                }
              : project),
        });
      }
      const isCurrentScope =
        currentWorkspaceAccountGeneration() === renameAccountGeneration
        && projectListScopeKey(workspaceContextRef.current) === renameScopeKey;
      if (!isCurrentScope) return;
      if (!persisted) {
        setProjects((current) => current.map((project) =>
          project.id === id && project.name === trimmed
            ? {
                ...project,
                name: nextProject.name,
                metadata: nextProject.metadata,
                updatedAt: nextProject.updatedAt,
              }
            : project
        ));
        await refreshProjects();
        return;
      }
      setProjects((current) => current.map((project) =>
        project.id === id
          ? {
              ...project,
              name: persisted.name,
              metadata: persisted.metadata,
              updatedAt: persisted.updatedAt,
            }
          : project
      ));
      await refreshProjects();
    };
    const queued = renameState.tail.then(runRename, runRename);
    renameState.tail = queued.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      renameState.pending -= 1;
      if (
        renameState.pending === 0
        && projectRenameStatesRef.current.get(renameProjectionKey) === renameState
      ) {
        projectRenameStatesRef.current.delete(renameProjectionKey);
      }
    });
    await queued;
  }, [refreshProjects]);

  // The project header back button is an escape hatch back to Home. Avoid
  // depending on browser history here: tab restores and template-create flows
  // can leave an in-app history entry that points back to the same project.
  const handleBack = useCallback(() => {
    const currentProjectId = route.kind === 'project' ? route.projectId : null;
    navigate({ kind: 'home', view: 'home' }, {
      onCommit: () => {
        if (!currentProjectId) return;
        iframeKeepAlivePool.evictProject(currentProjectId, { includeActive: true });
      },
    });
  }, [iframeKeepAlivePool, route]);

  const handleClearPendingPrompt = useCallback(() => {
    const projectId = route.kind === 'project' ? route.projectId : null;
    if (!projectId) return;
    setProjects((curr) =>
      curr.map((p) =>
        p.id === projectId ? { ...p, pendingPrompt: undefined } : p,
      ),
    );
    const mutationContext = workspaceContextRef.current;
    if (mutationContext) {
      patchProjectDisplaySnapshots({
        accountGeneration: currentWorkspaceAccountGeneration(),
        context: mutationContext,
        patch: (cachedProjects) => cachedProjects.map((project) =>
          project.id === projectId ? { ...project, pendingPrompt: undefined } : project),
      });
    }
    void patchProject(projectId, { pendingPrompt: null }, mutationContext);
  }, [route]);

  const handleTouchProject = useCallback(() => {
    const projectId = route.kind === 'project' ? route.projectId : null;
    if (!projectId) return;
    const updatedAt = Date.now();
    setProjects((curr) =>
      curr.map((p) => (p.id === projectId ? { ...p, updatedAt } : p)),
    );
    const mutationContext = workspaceContextRef.current;
    if (mutationContext) {
      patchProjectDisplaySnapshots({
        accountGeneration: currentWorkspaceAccountGeneration(),
        context: mutationContext,
        patch: (cachedProjects) => cachedProjects.map((project) =>
          project.id === projectId ? { ...project, updatedAt } : project),
      });
    }
    void patchProject(projectId, { updatedAt }, mutationContext);
  }, [route]);

  const handleProjectChange = useCallback((updated: Project) => {
    // ProjectView is pinned to the opened project's persisted Workspace, which
    // can differ from the shell's ambient selection while a switch settles.
    // Patch every list projection for that exact principal so an inline rename
    // cannot restore an old title when the user next opens Personal or Team.
    const projectContext = projectRouteWorkspaceContextRef.current;
    const accountGeneration = currentWorkspaceAccountGeneration();
    // A cold deep link can mount from this route-owned snapshot before the
    // ambient project list resolves. Keep that independent row current too,
    // but only under the exact account + Workspace principal that opened it.
    const routeSnapshot = routeProjectSnapshotRef.current;
    const routeSnapshotContext =
      routeSnapshot?.workspaceContext
      ?? routeSnapshot?.workspaceScope?.context
      ?? null;
    const routeSnapshotMatches =
      routeRef.current.kind === 'project'
      && routeRef.current.projectId === updated.id
      && routeSnapshot?.project.id === updated.id
      && routeSnapshot.accountGeneration === accountGeneration
      && (routeSnapshot.project.workspaceId ?? null) === (updated.workspaceId ?? null)
      && (
        routeSnapshotContext === null && projectContext === null
        || (
          routeSnapshotContext !== null
          && projectContext !== null
          && workspaceIdentityCacheKey(routeSnapshotContext)
            === workspaceIdentityCacheKey(projectContext)
        )
      );
    if (routeSnapshotMatches) {
      routeProjectSnapshotRef.current = {
        ...routeSnapshot,
        project: updated,
      };
      setRouteProjectSnapshotRevision((current) => current + 1);
    }
    setProjects((curr) => {
      const previous = curr.find((p) => p.id === updated.id);
      if (
        previous
        && (
          previous.skillId !== updated.skillId
          || previous.designSystemId !== updated.designSystemId
          || previous.customInstructions !== updated.customInstructions
        )
      ) {
        iframeKeepAlivePool.evictProject(updated.id, { includeActive: true });
      }
      return curr.map((p) => (p.id === updated.id ? updated : p));
    });
    if (projectContext) {
      patchProjectDisplaySnapshots({
        accountGeneration,
        context: projectContext,
        patch: (cachedProjects) => cachedProjects.map((project) =>
          project.id === updated.id ? { ...project, ...updated } : project),
      });
    }
  }, [iframeKeepAlivePool]);

  const handleProjectRenameStarted = useCallback((
    optimistic: Project,
  ): ProjectRenameFenceToken => {
    const context = projectRouteWorkspaceContextRef.current;
    const accountGeneration = currentWorkspaceAccountGeneration();
    const scopeKey = projectListScopeKey(context);
    projectListMutationVersionRef.current += 1;
    const mutationVersion = projectListMutationVersionRef.current;
    const key = JSON.stringify([accountGeneration, scopeKey, optimistic.id]);
    pendingProjectNameProjectionsRef.current.set(
      key,
      {
        accountGeneration,
        scopeKey,
        project: optimistic,
        mutationVersion,
        confirmed: false,
      },
    );
    return {
      accountGeneration,
      scopeKey,
      projectId: optimistic.id,
      mutationVersion,
    };
  }, []);

  const handleProjectRenameSettled = useCallback((
    token: ProjectRenameFenceToken | null,
    confirmed: Project,
  ) => {
    if (!token || token.projectId !== confirmed.id) return;
    const key = JSON.stringify([token.accountGeneration, token.scopeKey, token.projectId]);
    const pending = pendingProjectNameProjectionsRef.current.get(key);
    if (!pending || pending.mutationVersion !== token.mutationVersion) return;
    pending.project = confirmed;
    pending.confirmed = true;
  }, []);

  // ProjectView's prompt-context signature derives from SkillSummary /
  // DesignSystemSummary fields, so a body-only registry edit (same name,
  // description, etc.) leaves every signature unchanged and the active
  // preview keeps serving stale prompt context. Settings → Skills /
  // Settings → Design Systems call back through these handlers after
  // every successful mutation; we drop any pool entry whose project
  // depends on the affected id — active or parked — so the next mount
  // recomposes the system prompt with the new body.

  const handleSkillsChanged = useCallback(
    (affectedSkillId?: string) => {
      void refreshSkills();
      void fetchDesignTemplates().then((list) => setDesignTemplates(list));
      iframeKeepAlivePool.evictMatching(
        (entry) => {
          const proj = projectsRef.current.find((p) => p.id === entry.projectId);
          if (!proj) return false;
          if (affectedSkillId) return proj.skillId === affectedSkillId;
          return proj.skillId != null;
        },
        { includeActive: true },
      );
    },
    [iframeKeepAlivePool, refreshSkills],
  );

  const handleDesignSystemsChanged = useCallback(
    (affectedDesignSystemId?: string) => {
      void refreshDesignSystems({ forceTeamMaterialization: true });
      iframeKeepAlivePool.evictMatching(
        (entry) => {
          const proj = projectsRef.current.find((p) => p.id === entry.projectId);
          if (!proj) return false;
          if (affectedDesignSystemId) {
            return proj.designSystemId === affectedDesignSystemId;
          }
          return proj.designSystemId != null;
        },
        { includeActive: true },
      );
    },
    [iframeKeepAlivePool, refreshDesignSystems],
  );

  /**
   * Invariant: leaving `/design-systems/create` returns the user to whatever
   * surface opened it — the project conversation they were mid-task in, the
   * composer's design-system picker, the Library, a home card — instead of a
   * fixed destination. The page is reachable from all of those, so a hardcoded
   * exit route silently abandons the work the user was in the middle of
   * (OPEND-2249: creating a design system from inside a project conversation
   * dropped them on the Design systems tab).
   *
   * The Design systems tab stays the fallback: it is where the standalone
   * entry lives, so a deep link or fresh load — the only case with no in-app
   * layer to step back to — still lands somewhere that makes sense.
   */
  const handleDesignSystemCreateBack = useCallback(() => {
    goBack({ kind: 'home', view: 'design-systems' });
  }, []);

  const handlePluginsChanged = useCallback((
    context: WorkspaceCollabContext | null,
    accountGeneration: number,
  ) => {
    invalidatePluginCatalogCache({ workspaceContext: context, accountGeneration });
    window.dispatchEvent(new CustomEvent('open-design:plugins-changed'));
  }, []);

  teamResourceRefreshRefs.current.skill = handleSkillsChanged;
  teamResourceRefreshRefs.current.designSystem = handleDesignSystemsChanged;
  teamResourceRefreshRefs.current.plugin = handlePluginsChanged;
  teamResourceRefreshRefs.current.catchUp = () => {
    // Focus/reconnect is snapshot catch-up, not a mutation. Keep project
    // previews intact and never fan out the plugin mutation CustomEvent.
    void refreshSkills();
    void refreshDesignSystems({ forceTeamMaterialization: true });
  };
  const handleDesignSystemImportRebuildJob = useCallback(
    (designSystemId: string, job: DesignSystemGenerationJob) => {
      setPendingDesignSystemRevisionJobs((current) => ({
        ...current,
        [designSystemId]: job,
      }));
    },
    [],
  );
  const handleDesignSystemRevisionJobConsumed = useCallback((designSystemId: string, jobId: string) => {
    setPendingDesignSystemRevisionJobs((current) => {
      if (current[designSystemId]?.id !== jobId) return current;
      const next = { ...current };
      delete next[designSystemId];
      return next;
    });
  }, []);

  // The project list belongs to the shell's ambient Workspace and is cleared
  // immediately when the navigation rail switches A -> B. An already-open
  // project is not ambient: retain its persisted row independently so that
  // clearing/replacing the Home catalog cannot tear down ProjectView, lose the
  // exact A authority, or reinterpret the same route under B.
  const routeProjectSnapshotRef = useRef<{
    project: Project;
    accountGeneration: number;
    capturedAfterListGeneration: number;
    workspaceScope?: ProjectWorkspaceScope;
    resolvedDir?: string | null;
    workspaceContext?: WorkspaceCollabContext;
  } | null>(null);
  const [, setRouteProjectSnapshotRevision] = useState(0);
  const activeAccountGeneration = currentWorkspaceAccountGeneration();
  let loadedActiveProject: Project | null = null;
  if (route.kind === 'project') {
    const listedProject = projects.find((project) => project.id === route.projectId);
    if (listedProject) {
      const previous = routeProjectSnapshotRef.current;
      const openingWitness = projectOpenWorkspaceWitnessRef.current;
      const exactOpeningContext =
        openingWitness?.projectId === listedProject.id
        && openingWitness.projectWorkspaceId === listedProject.workspaceId
        && openingWitness.accountGeneration === activeAccountGeneration
          ? openingWitness.context
          : null;
      const preservesBootstrapWitness =
        previous?.project.id === listedProject.id
        && previous.accountGeneration === activeAccountGeneration
        && previous.project.workspaceId === listedProject.workspaceId;
      routeProjectSnapshotRef.current = {
        project: listedProject,
        accountGeneration: activeAccountGeneration,
        capturedAfterListGeneration: latestAppliedProjectListGenerationRef.current,
        ...(preservesBootstrapWitness && previous.workspaceScope
          ? { workspaceScope: previous.workspaceScope }
          : {}),
        ...(preservesBootstrapWitness && previous.resolvedDir !== undefined
          ? { resolvedDir: previous.resolvedDir }
          : {}),
        ...(preservesBootstrapWitness && previous.workspaceContext
          ? { workspaceContext: previous.workspaceContext }
          : exactOpeningContext
            ? { workspaceContext: exactOpeningContext }
            : {}),
      };
      if (exactOpeningContext) projectOpenWorkspaceWitnessRef.current = null;
    } else if (
      routeProjectSnapshotRef.current?.project.id !== route.projectId
      || routeProjectSnapshotRef.current.accountGeneration !== activeAccountGeneration
      || (
        appliedProjectListWitness?.scopeKey === currentProjectListScope
        && appliedProjectListWitness.workspaceView === 'all'
        && appliedProjectListWitness.generation
          > routeProjectSnapshotRef.current.capturedAfterListGeneration
        && !appliedProjectListWitness.projectIds.has(route.projectId)
        && workspaceContext?.workspaceId
          === routeProjectSnapshotRef.current.project.workspaceId
      )
    ) {
      routeProjectSnapshotRef.current = null;
    }
    loadedActiveProject =
      listedProject
      ?? routeProjectSnapshotRef.current?.project
      ?? (connectingProjects.get(route.projectId)?.authorityEpoch === authSessionAuthorityGeneration()
        ? connectingProjects.get(route.projectId)?.project
        : null)
      ?? null;
  } else {
    routeProjectSnapshotRef.current = null;
  }
  // A fresh project deep link starts before the shell's ambient Workspace
  // context has resolved. Derive the exact caller from the persisted project
  // binding + signed-in account directory instead; this is independent of
  // whichever Workspace another tab or the navigation rail currently selects.
  const projectRouteWorkspaceContext = useProjectRouteWorkspaceContext(
    loadedActiveProject?.workspaceId,
    workspaceContextState,
    routeProjectSnapshotRef.current?.project.id === loadedActiveProject?.id
      ? routeProjectSnapshotRef.current?.workspaceContext
        ?? routeProjectSnapshotRef.current?.workspaceScope?.context
      : null,
  );
  // Never mount ProjectView around the synthetic "Untitled" placeholder. Its
  // effects immediately fan out project-owned reads, but before the project
  // list lands there is no persisted Workspace id with which to scope them.
  // Waiting for the real row is the authorization gate that turns the cold
  // start from two headerless 400 waves plus a scoped retry into one scoped
  // wave. Unbound local projects still mount as soon as their real row lands.
  const activeProject = loadedActiveProject;
  const activeProjectWorkspaceContext = activeProject
    ? projectRouteWorkspaceContext.context
    : null;
  const acceptedRepositoryConnect = activeProject
    && connectingProjects.get(activeProject.id)?.authorityEpoch === authSessionAuthorityGeneration()
      ? connectingProjects.get(activeProject.id) : null;
  const recoveredRepositoryConnect = useRepositoryConnectRecovery(
    activeProject?.publicReadOnly ? null : activeProject,
    authSession,
    !acceptedRepositoryConnect,
  );
  const activeRepositoryConnect = acceptedRepositoryConnect ?? recoveredRepositoryConnect.connection;
  projectRouteWorkspaceContextRef.current = activeProjectWorkspaceContext;
  // Project tabs belong to the project's persisted Workspace authority, not
  // the shell's ambient selection. On a cold deep link the ambient context can
  // settle (or switch A -> B) after the exact project scope has already loaded;
  // handing that B key to WorkspaceTabsBar makes its legitimate scope-change
  // cleanup navigate to B's saved Home tab, unmounting the healthy A project
  // and emitting a misleading presence/leave. Keep tab reconciliation
  // deferred until the project row + exact membership witness exist, then pin
  // it to that Workspace. Truly unbound local projects retain the ambient
  // account/workspace tab behavior.
  const workspaceTabsIdentityScopeKey =
    route.kind === 'project'
      ? activeProject === null
        ? null
        : activeProject.workspaceId
          ? activeProjectWorkspaceContext && identityScopeKey !== null
            ? `${nextTabScopeAccountId}::${activeProjectWorkspaceContext.workspaceId}`
            : null
          : identityScopeKey
      : identityScopeKey;
  // The switcher names the open project once (OPEND-3128), so it reads the
  // same catalog-title authority ProjectView reconciles the record with; a
  // deep-linked row the ambient list lacks is appended for its tab only.
  const workspaceChromeProjects = useMemo(
    () => projectsForWorkspaceChrome({
      projects,
      activeProject,
      activeProjectId: route.kind === 'project' ? route.projectId : null,
    }),
    [projects, activeProject, route],
  );
  const activeProjectAuthorizationKey =
    route.kind === 'project'
      ? projectViewAuthorizationLifetimeKey(
          route.projectId,
          activeProjectWorkspaceContext,
        )
      : null;

  // Deep-linked route to a project we don't have yet (e.g. a refresh that
  // finishes after the project list comes back). Resolve it through its exact
  // persisted scope (`bootstrapProjectRoute`, which also covers public GitLab
  // projects) so the view can render rather than bouncing to home. The
  // hub-shared project first-open pull and its retry window were retired with
  // that lane (Q-A, 2026-11-16): a project this daemon does not know is missing.
  useEffect(() => {
    if (route.kind !== 'project') return;
    if (loadedActiveProject) return;
    if (projects.some((p) => p.id === route.projectId)) return;
    let cancelled = false;
    const projectId = route.projectId;
    setDeepLinkResolutionFailure((current) =>
      current?.projectId === projectId ? null : current
    );
    const deepLinkContext = workspaceContextRef.current;
    const deepLinkIdentity = workspaceIdentityCacheKey(deepLinkContext);
    const identityChanged = () =>
      workspaceIdentityCacheKey(workspaceContextRef.current) !== deepLinkIdentity;
    const accountGeneration = currentWorkspaceAccountGeneration();
    const accountChanged = () =>
      currentWorkspaceAccountGeneration() !== accountGeneration;
    void (async () => {
      const openingWitness = projectOpenWorkspaceWitnessRef.current;
      const exactOpenContext =
        openingWitness?.projectId === projectId
        && openingWitness.accountGeneration === accountGeneration
          ? openingWitness.context
          : null;
      const bootstrap = await bootstrapProjectRoute(projectId, {
        accountGeneration,
        exactContext: exactOpenContext,
      });
      // This scope came from the project's persisted binding, not the shell's
      // selection. Ambient null -> B settlement and A -> B navigation cannot
      // invalidate it; only a real account boundary can.
      if (cancelled || accountChanged()) return;
      if (bootstrap.kind === 'found') {
        routeProjectSnapshotRef.current = {
          project: bootstrap.project,
          accountGeneration,
          capturedAfterListGeneration: latestAppliedProjectListGenerationRef.current,
          workspaceScope: bootstrap.scope,
          resolvedDir: bootstrap.resolvedDir,
        };
        setRouteProjectSnapshotRevision((current) => current + 1);
        return;
      }
      if (bootstrap.kind === 'forbidden') {
        setDeepLinkResolutionFailure({ projectId, failure: 'missing' });
        return;
      }
      if (bootstrap.kind === 'unavailable') {
        // The optimistic bootstrap races the daemon health/list boot on purpose.
        // A transport miss before those settle is not terminal; the dependency
        // change below retries the bootstrap through its evicted failure key.
        if (projectsLoading || !daemonLive) return;
        setDeepLinkResolutionFailure({
          projectId,
          failure: 'materialization-failed',
        });
        return;
      }
      if (projectsLoading || !daemonLive) return;
      // One more local read: the shell list can trail a project created or
      // connected moments ago in another tab.
      const fetched = await getProject(projectId, deepLinkContext, { throwOnError: true });
      if (cancelled || identityChanged()) return;
      if (fetched) {
        setProjects((curr) => {
          const existingIndex = curr.findIndex((candidate) => candidate.id === fetched.id);
          if (existingIndex < 0) {
            return [...curr, fetched];
          }
          return curr.map((candidate) => (candidate.id === fetched.id ? fetched : candidate));
        });
        return;
      }
      // A confirmed absence must not refresh the list: that changes this
      // effect's dependencies and starts the same missing-project read again.
      setDeepLinkResolutionFailure({ projectId, failure: 'missing' });
    })().catch(() => {
      if (cancelled || identityChanged()) return;
      setDeepLinkResolutionFailure({
        projectId,
        failure: 'materialization-failed',
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    route,
    loadedActiveProject,
    projects,
    projectsLoading,
    daemonLive,
    deepLinkRetryRevision,
    beginProjectListRequest,
    listCurrentWorkspaceProjects,
    reconcileFetchedProjects,
  ]);

  const openSettings = useCallback((
    section: SettingsSection = 'execution',
    opts?: { highlight?: SettingsHighlight },
  ) => {
    if (section === 'integrations') {
      settingsReturnTargetRef.current = null;
      setIntegrationInitialTab('use-everywhere');
      navigate({ kind: 'home', view: 'integrations' });
      return;
    }
    const currentRoute = routeRef.current;
    settingsReturnTargetRef.current =
      currentRoute.kind === 'project' && identityScopeKey !== null
        ? {
            route: { ...currentRoute },
            accountGeneration: currentWorkspaceAccountGeneration(),
            identityScopeKey,
            workspaceIdentity: settingsWorkspaceIdentity(workspaceContext),
          }
        : null;
    setSettingsWelcome(false);
    setSettingsInitialSection(section);
    setSettingsHighlight(opts?.highlight ?? null);
    navigate({ kind: 'home', view: 'settings' });
  }, [identityScopeKey, workspaceContext]);

  const openPetSettings = useCallback(() => {
    const currentRoute = routeRef.current;
    settingsReturnTargetRef.current =
      currentRoute.kind === 'project' && identityScopeKey !== null
        ? {
            route: { ...currentRoute },
            accountGeneration: currentWorkspaceAccountGeneration(),
            identityScopeKey,
            workspaceIdentity: settingsWorkspaceIdentity(workspaceContext),
          }
        : null;
    setSettingsWelcome(false);
    setSettingsInitialSection('pet');
    setSettingsHighlight(null);
    navigate({ kind: 'home', view: 'settings' });
  }, [identityScopeKey, workspaceContext]);

  // The composer "+" menu's "add plugin" row routes to the home plugin
  // registry.
  const openPluginRegistry = useCallback(() => {
    navigate({ kind: 'home', view: 'plugins' });
  }, []);

  const handleCompleteOnboarding = useCallback(() => {
    const current = latestPersistedConfigRef.current;
    if (current.onboardingCompleted) return;
    const next: AppConfig = { ...current, onboardingCompleted: true };
    latestPersistedConfigRef.current = next;
    saveConfig(next);
    void syncConfigToDaemon(next);
    setConfig(next);
  }, []);

  // Cmd+, (mac) / Ctrl+, (win/linux) opens Settings. Capture phase so we
  // beat the browser's default Preferences dialog. Platform-gated so
  // meta/ctrl don't conflict across OS.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const primary = isMacPlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (primary && !e.shiftKey && !e.altKey && e.key === ',') {
        if (e.isComposing) return;
        e.preventDefault();
        openSettings();
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [openSettings]);

  // Explicit enabled toggle — true = wake, false = tuck. Persists to
  // localStorage so the overlay state survives across reloads. We keep
  // `adopted` untouched so the entry-view CTA does not regress to
  // "adopt me" once the user has already chosen.
  const handleSetPetEnabled = useCallback((enabled: boolean) => {
    setConfig((curr) => {
      const prev = curr.pet ?? DEFAULT_PET;
      const next: AppConfig = { ...curr, pet: { ...prev, enabled } };
      saveConfig(next);
      return next;
    });
  }, []);

  const handleTuckPet = useCallback(
    () => handleSetPetEnabled(false),
    [handleSetPetEnabled],
  );

  // Toggle wake/tuck — used by the pet rail and the composer button.
  const handleTogglePet = useCallback(() => {
    setConfig((curr) => {
      const prev = curr.pet ?? DEFAULT_PET;
      const next: AppConfig = {
        ...curr,
        pet: { ...prev, enabled: !prev.enabled },
      };
      saveConfig(next);
      return next;
    });
  }, []);

  // Inline adopt — the right-hand pet rail and the composer's pet menu
  // both call this to switch pets without bouncing the user into
  // Settings. It always wakes the overlay so the change is visible.
  const handleAdoptPet = useCallback((petId: string) => {
    setConfig((curr) => {
      const prev = curr.pet ?? DEFAULT_PET;
      const next: AppConfig = {
        ...curr,
        pet: { ...prev, adopted: true, enabled: true, petId },
      };
      saveConfig(next);
      return next;
    });
  }, []);

  // When the user lands on the entry view (route.kind === 'home'), pull
  // a fresh template list. The template store is global — if they just
  // saved a template inside a project, returning home should reflect it
  // immediately in the From-template tab without forcing a page reload.
  // Same rationale for design systems: a brand extraction (or any in-project
  // design-system creation) registers a `user:<id>` system out of band, so the
  // Design systems tab must re-fetch to show it — and the brand-ready prompt
  // relies on the new system being present so it can preselect it.
  useEffect(() => {
    if (route.kind !== 'home') return;
    void refreshTemplates();
    if (workspaceContext?.workspaceType !== 'team') void refreshDesignSystems();
  }, [route.kind, refreshTemplates, refreshDesignSystems, workspaceContext?.workspaceType]);

  // Existing card grids (DesignsTab, ProjectView), pickers (NewProjectPanel,
  // ChatComposer mention) all look skills up by id without caring whether
  // the id resolves to a functional skill or a design template. Pass them
  // the union so the post-split refactor stays invisible to those callers.
  const allSkillSummaries = useMemo(
    () => [...skills, ...designTemplates],
    [skills, designTemplates],
  );
  const enabledSkills = useMemo(
    () =>
      allSkillSummaries.filter(
        (s) => !(config.disabledSkills ?? []).includes(s.id),
      ),
    [allSkillSummaries, config.disabledSkills],
  );
  // Functional-skills-only enabled subset — what ProjectView's chat
  // composer @-picker should see. Without this, a skill the user has
  // disabled in Settings still appears in an existing project's @-mention
  // popover and can ride along to the daemon via skillIds, breaking the
  // Library toggle for projects opened on the post-split branch.
  const enabledFunctionalSkills = useMemo(
    () =>
      skills.filter(
        (s) => !(config.disabledSkills ?? []).includes(s.id),
      ),
    [skills, config.disabledSkills],
  );
  // Templates-only enabled subset — what the EntryView Templates gallery
  // actually renders. Filtering in App keeps the EntryView prop surface
  // narrow ("here are the templates the user has not disabled").
  const enabledDesignTemplates = useMemo(
    () =>
      designTemplates.filter(
        (s) => !(config.disabledSkills ?? []).includes(s.id),
      ),
    [designTemplates, config.disabledSkills],
  );
  const enabledDS = useMemo(
    () =>
      designSystems.filter(
        (d) => !(config.disabledDesignSystems ?? []).includes(d.id),
      ),
    [designSystems, config.disabledDesignSystems],
  );

  const handleCloseSettings = () => {
    // Closing Settings is still the canonical "I'm done" gesture now that
    // there is no global Save button. The same close path is shared by the
    // legacy modal and the full-page route. We mark onboardingCompleted on
    // close so the welcome modal stops re-prompting on every refresh,
    // regardless of whether the user changed anything during the session.
    const next = resolveSettingsCloseConfig(config, latestPersistedConfigRef.current);
    if (!next.onboardingCompleted || !config.onboardingCompleted) {
      latestPersistedConfigRef.current = next;
      saveConfig(next);
      void syncConfigToDaemon(next);
      setConfig(next);
    }
    setSettingsOpen(false);
    settingsDraftConfigRef.current = null;
    setSettingsHighlight(null);
    if (route.kind === 'home' && route.view === 'settings') {
      const returnTarget = settingsReturnTargetRef.current;
      settingsReturnTargetRef.current = null;
      navigate(settingsReturnRoute({
        returnTarget,
        accountGeneration: currentWorkspaceAccountGeneration(),
        identityScopeKey,
        workspaceIdentity: settingsWorkspaceIdentity(workspaceContext),
      }));
    }
  };

  const handleResetOnboarding = useCallback((next: AppConfig) => {
    latestPersistedConfigRef.current = next;
    saveConfig(next);
    void syncConfigToDaemon(next, { allowOnboardingReset: true });
    setConfig(next);
    setSettingsOpen(false);
    settingsDraftConfigRef.current = null;
    setSettingsHighlight(null);
    navigate({ kind: 'home', view: 'onboarding' });
  }, []);

  const settingsProjectInput = { route, returnTarget: settingsReturnTargetRef.current, accountGeneration: currentWorkspaceAccountGeneration(), identityScopeKey, workspaceIdentity: settingsWorkspaceIdentity(workspaceContext), projects };
  const usageContextProject = settingsUsageProject(settingsProjectInput);
  const credentialsContextProject = settingsContextProject(settingsProjectInput);
  const renderSettingsSurface = (presentation: 'modal' | 'page') => (
    <SettingsDialog
      presentation={presentation}
      initial={config}
      agents={agents}
      agentsLoading={agentsLoading}
      daemonLive={daemonLive}
      appVersionInfo={appVersionInfo}
      welcome={presentation === 'modal' ? settingsWelcome : false}
      initialSection={settingsInitialSection}
      initialHighlight={settingsHighlight}
      persistedProjectWorkspaceId={
        route.kind === 'project'
          ? projects.find((project) => project.id === route.projectId)?.workspaceId ?? null
          : null
      }
      usageProjectId={usageContextProject?.id ?? null}
      usageProjectName={usageContextProject?.name ?? null}
      credentialsProjectId={credentialsContextProject?.id ?? null}
      credentialsProjectName={credentialsContextProject?.name ?? null}
      onPersist={handleConfigPersist}
      onDraftChange={handleSettingsDraftChange}
      onClose={handleCloseSettings}
      onResetOnboarding={handleResetOnboarding}
      onRefreshAgents={refreshAgents}
      daemonMediaProviders={daemonMediaProviders}
      daemonMediaProvidersFetchState={daemonMediaProvidersFetchState}
      mediaProvidersNotice={mediaProvidersNotice}
      onReloadMediaProviders={reloadMediaProvidersFromDaemon}
      onProjectsRefresh={refreshProjects}
      onSkillsChanged={handleSkillsChanged}
      onDesignSystemsChanged={handleDesignSystemsChanged}
      onDesignSystemImportRebuildJob={handleDesignSystemImportRebuildJob}
      providerModelsCache={providerModelsCache}
      onProviderModelsCacheChange={setProviderModelsCache}
    />
  );

  // Phase 2B / spec §11.6 — marketplace deep UI dispatch. The
  // /marketplace and /marketplace/:id routes render outside the
  // EntryView / ProjectView split so the discovery surface stays
  // independent of any active project.
  // Once a local row is persisted the record gets a deadline: ProjectView
  // normally releases it within a few hundred ms, but a first send parked
  // behind a gate dialog or a read that never answers must not pin the card
  // forever. (The record is keyed on the route, so leaving the project hides
  // it without clearing; the deadline retires it either way.) GitLab setup
  // retains its pending/failed surface until onSettled observes ready.
  const pendingCreationProjectId = pendingProjectCreation?.created && !pendingProjectCreation.scaffold
    ? pendingProjectCreation.projectId
    : null;
  useEffect(() => {
    if (!pendingCreationProjectId) return;
    const timer = window.setTimeout(() => {
      setPendingProjectCreation((current) =>
        current?.projectId === pendingCreationProjectId && !current.scaffold ? null : current,
      );
    }, CREATION_HANDOFF_SETTLE_DEADLINE_MS);
    return () => window.clearTimeout(timer);
  }, [pendingCreationProjectId]);
  let appMain: ReactNode;
  const pendingFirstRunOnboardingRoute =
    route.kind === 'home' &&
    route.view === 'home' &&
    config.onboardingCompleted !== true &&
    !daemonConfigLoaded;
  if (pendingFirstRunOnboardingRoute) {
    appMain = (
      <div className="entry-shell entry-shell--no-header">
        <CenteredLoader label={t('entry.loadingWorkspace')} />
      </div>
    );
  } else if (route.kind === 'marketplace') {
    appMain = <MarketplaceView />;
  } else if (route.kind === 'marketplace-detail') {
    appMain = (
      <PluginDetailView
        pluginId={route.pluginId}
        workspaceContextState={workspaceContextState}
      />
    );
  } else if (route.kind === 'community') {
    appMain = (
      <CommunityView
        onRemixTemplate={({ templateId, prompt }) => {
          // Remix carries the template's PROJECT along, not just its prompt:
          // duplicate the plugin's example artifact into a fresh project,
          // seed the composer with the template prompt, then open it on the
          // copied entry file (keep in sync with the EntryShell-embedded
          // community tab). Templates without a duplicable artifact fall
          // back to the old prompt-only project.
          void (async () => {
            const name = summarizeProjectNameFromPrompt(prompt) || t('common.untitled');
            try {
              // One resolved authority for BOTH requests: the create binds the
              // copied project to this workspace, and the seed patch is then
              // authorized against that same binding. A headerless create is
              // read by the daemon as a legacy caller and leaves the project
              // bound to no workspace at all, which is what kept remixed
              // projects out of the member's own 草稿 list.
              const writeContext = resolvedWorkspaceContextForWrite(workspaceContextState);
              const result = await duplicatePluginAsProject(templateId, { name }, writeContext);
              const seeded = await patchProject(
                result.projectId,
                { pendingPrompt: prompt },
                writeContext,
              );
              if (!seeded) {
                // The project itself exists and is bound — only the prompt seed
                // was refused. Keep the user on it (retrying through the catch
                // below would leave the copy orphaned and create a second,
                // empty project) and surface the dropped seed instead of
                // discarding it silently.
                console.error('Community remix: could not seed the template prompt.');
              }
              navigate({
                kind: 'project',
                projectId: result.projectId,
                conversationId: result.conversationId,
                fileName: result.relPath,
              });
            } catch {
              await handleCreateProject({
                name,
                skillId: null,
                designSystemId: null,
                metadata: { kind: 'other', nameSource: 'prompt' },
                pendingPrompt: prompt,
              });
            }
          })();
        }}
        onUsePrompt={(target) => {
          seedHomeComposerPrompt(target.prompt);
          stashHomePromptHandoff(createPluginUseHandoff(Date.now(), target.templateId, {
            action: 'use',
            chipId: target.chipId,
            projectKind: target.projectKind,
          }));
          navigate({ kind: 'home', view: 'home' });
        }}
        onUsePlugin={(record, action, target) => {
          stashHomePromptHandoff(createPluginUseHandoff(Date.now(), record.id, {
            action,
            chipId: target.chipId,
            projectKind: target.projectKind,
          }));
          navigate({ kind: 'home', view: 'home' });
        }}
      />
    );
  } else if (route.kind === 'design-system-create') {
    appMain = (
      <DesignSystemCreationFlow
        onBack={handleDesignSystemCreateBack}
        designSystems={enabledDS}
        onCreated={(projectId, project, conversationId) => {
          if (project) {
            setProjects((curr) => [
              project,
              ...curr.filter((p) => p.id !== project.id),
            ]);
          }
          navigate({ kind: 'project', projectId, conversationId: conversationId ?? null, fileName: null });
        }}
        onProjectPrepared={(project) => {
          setProjects((curr) => [
            project,
            ...curr.filter((p) => p.id !== project.id),
          ]);
        }}
        onSystemsRefresh={refreshDesignSystems}
        config={config}
      />
    );
  } else if (route.kind === 'design-system-detail') {
    appMain = (
      <DesignSystemDetailView
        id={route.designSystemId}
        selectedId={config.designSystemId}
        config={config}
        agents={agents}
        onBack={() => navigate({ kind: 'home', view: 'design-systems' })}
        onOpenProject={(projectId) => void handleOpenProject(projectId)}
        onSetDefault={handleChangeDefaultDesignSystem}
        onSystemsRefresh={refreshDesignSystems}
        onProjectsRefresh={refreshProjects}
        initialRevisionJob={pendingDesignSystemRevisionJobs[route.designSystemId] ?? null}
        onInitialRevisionJobConsumed={(jobId) =>
          handleDesignSystemRevisionJobConsumed(route.designSystemId, jobId)
        }
      />
    );
  } else if (route.kind === 'home' && route.view === 'settings') {
    appMain = renderSettingsSurface('page');
  } else if (route.kind === 'project') {
    // Keyed on the route, not on `activeProject`: the pending frame is built
    // from the creation record alone so it shows on the tick the create request
    // leaves, and survives a list refresh that has not seen the new row yet.
    const pendingCreation =
      pendingProjectCreation?.projectId === route.projectId
        ? pendingProjectCreation
        : null;
    const routeSurfaceState = projectRouteSurfaceState({
      projectsLoading,
      hasActiveProject: activeProject !== null,
      daemonLive,
      resolutionFailure:
        deepLinkResolutionFailure?.projectId === route.projectId
          ? deepLinkResolutionFailure.failure
          : undefined,
    });
    // Same `div.app` element as the ProjectView branch below, deliberately.
    // React reconciles one element across the pending -> real hand-off, so
    // the `.app` entrance animation plays once for the whole transition
    // instead of restarting when ProjectView takes over.
    //
    // The frame stands in for EVERY surface the route would otherwise show
    // before ProjectView can mount (project list loading, workspace context
    // resolving, a materialisation failure); once ProjectView mounts, the
    // same record hands its chat card to the view (`creationHandoff`), which
    // keeps it up until the first transcript settles (OPEND-2170).
    const pendingFrame = pendingCreation ? (
      <div className="app">
        <ProjectCreationPendingView
          project={activeProject}
          projectName={activeProject?.name ?? pendingCreation.name}
          prompt={pendingCreation.prompt}
          files={pendingCreation.files}
          agentId={config.agentId}
            {...(pendingCreation.scaffold
              ? {
                  scaffold: {
                    teamName: pendingCreation.scaffold.teamName,
                    workspaceContext: pendingCreation.scaffold.workspaceContext,
                    onSettled: (state: 'ready' | 'failed', updated: Project | null) => {
                      if (updated) setProjects((curr) => curr.map((p) => (p.id === updated.id ? updated : p)));
                      if (state === 'ready') {
                        // The parked hand-off opens the project itself (and
                        // marks the first message for auto-send before it
                        // does); a record without one simply comes down.
                        const handoff = scaffoldReadyHandoffsRef.current.get(pendingCreation.projectId);
                        scaffoldReadyHandoffsRef.current.delete(pendingCreation.projectId);
                        if (handoff) handoff();
                        else setPendingProjectCreation((current) => (current?.projectId === pendingCreation.projectId ? null : current));
                      }
                    },
                  },
                }
              : {})}
        />
      </div>
    ) : null;
    if (pendingFrame && (!pendingCreation?.created || Boolean(pendingCreation.scaffold))) {
      appMain = pendingFrame;
    } else if (
      routeSurfaceState === 'loading-projects'
      || routeSurfaceState === 'resolving-deep-link'
      || (
        activeProject
        && !projectResourceReadsCanStart(
          activeProject.workspaceId,
          projectRouteWorkspaceContext,
        )
        && projectRouteWorkspaceContext.loading
      )
    ) {
      appMain = pendingFrame ?? (
        <div className="entry-shell entry-shell--no-header">
          <CenteredLoader label={t('entry.loadingWorkspace')} />
        </div>
      );
    } else if (routeSurfaceState !== 'ready') {
      const canRetry = routeSurfaceState === 'materialization-failed';
      appMain = pendingFrame ?? (
        <div className="entry-shell entry-shell--no-header">
          <div className="centered-loader">
            <span role="alert">
              {routeSurfaceState === 'missing'
                ? t('project.notFoundTitle')
                : t('connectors.unavailable')}
            </span>
            {routeSurfaceState === 'missing' ? (
              <a href="/">{t('project.notFoundHome')}</a>
            ) : (
              <Button onClick={canRetry ? () => setDeepLinkRetryRevision((current) => current + 1) : handleBack}>
                {canRetry ? t('promptTemplates.retry') : t('project.backToProjects')}
              </Button>
            )}
          </div>
        </div>
      );
    } else if (activeProject?.publicReadOnly) {
      appMain = (
        <div className="app">
          <PublicGitLabProjectView
            project={activeProject}
            routeFileName={route.fileName}
            version={typeof window === 'undefined' ? null : pinnedViewingFromSearch(window.location.search).version}
            onBack={handleBack}
            backLabel={t('project.backToProjects')}
            loadingLabel={t('entry.loadingWorkspace')}
            unavailableLabel={t('connectors.unavailable')}
            retryLabel={t('promptTemplates.retry')}
          />
        </div>
      );
    } else if (
      activeProject
      && projectRouteWorkspaceContext.failure
      && (
        projectRouteWorkspaceContext.failure === 'forbidden'
        || activeProjectWorkspaceContext === null
      )
    ) {
      appMain = pendingFrame ?? (
        <div className="entry-shell entry-shell--no-header">
          <div className="centered-loader">
            <span role="alert">
              {projectRouteWorkspaceContext.failure === 'forbidden'
                ? t('project.missing')
                : t('connectors.unavailable')}
            </span>
            <Button onClick={projectRouteWorkspaceContext.retry}>
              {t('promptTemplates.retry')}
            </Button>
          </div>
        </div>
      );
    } else if (activeProject && (recoveredRepositoryConnect.loading || recoveredRepositoryConnect.failure)) {
      appMain = (
        <div className="entry-shell entry-shell--no-header">
          {recoveredRepositoryConnect.loading
            ? <CenteredLoader label={t('entry.loadingWorkspace')} />
            : <div className="centered-loader">
                <span role="alert">{t('connectors.unavailable')}</span>
                <Button onClick={recoveredRepositoryConnect.retry}>{t('promptTemplates.retry')}</Button>
              </div>}
        </div>
      );
    } else if (activeProject && activeRepositoryConnect) {
      // F14i §7 state D: same hand-off surface as a fresh team-project create
      // (F14d), mode 'connect' — the project already exists, so nothing about
      // its normal frame is touched once the scaffold settles.
      const connecting = activeRepositoryConnect;
      appMain = (
        <div className="app">
          <ProjectCreationPendingView
            project={activeProject}
            prompt=""
            agentId={config.agentId}
            scaffold={{
              teamName: connecting.teamName,
              repositoryPath: connecting.pathWithNamespace,
              initialStatus: acceptedRepositoryConnect?.initialStatus,
              setupRevision: acceptedRepositoryConnect?.setupRevision,
              destination: connecting.destination,
              workspaceContext: connecting.workspaceContext,
              mode: connecting.mode ?? 'connect',
              onInspectExistingRepository: connecting.mode === 'existing' ? () => setExistingRepositorySheetProjectId(activeProject.id) : undefined,
              onSettled: (state, updated, readyContext) => handleConnectSettled(activeProject.id, state, updated, readyContext),
            }}
          />
          {existingRepositorySheetProjectId === activeProject.id && connecting.mode === 'existing' ? (
            <ExistingGitLabRepositorySheet projectId={activeProject.id} projectName={activeProject.name}
              workspaceContext={connecting.workspaceContext} isReinspection
              onClose={() => setExistingRepositorySheetProjectId(null)}
              onStarted={(result, destination) => handleConnectSheetStarted(activeProject.id, result, destination, connecting.workspaceContext)} />
          ) : null}
        </div>
      );
    } else if (activeProject) {
      appMain = (
        <div className="app">
        <ProjectView
          key={projectViewAuthorizationLifetimeKey(
            activeProject.id,
            activeProjectWorkspaceContext,
          )}
          project={activeProject}
          workspaceContextOverride={
            activeProject.workspaceId
              ? activeProjectWorkspaceContext
              : undefined
          }
          initialWorkspaceScope={
            routeProjectSnapshotRef.current?.project.id === activeProject.id
              ? routeProjectSnapshotRef.current.workspaceScope
              : undefined
          }
          initialProjectDetail={
            routeProjectSnapshotRef.current?.project.id === activeProject.id
            && routeProjectSnapshotRef.current.resolvedDir !== undefined
              ? {
                  project: routeProjectSnapshotRef.current.project,
                  resolvedDir: routeProjectSnapshotRef.current.resolvedDir,
                }
              : undefined
          }
          projectAuthorizationKey={
            activeProjectAuthorizationKey ?? activeProject.id
          }
          routeFileName={route.fileName}
          routeConversationId={route.conversationId ?? null}
          routeReviewIid={route.review ?? null}
          config={config}
          agents={agents}
          skills={enabledFunctionalSkills}
          designTemplates={designTemplates}
          designSystems={designSystems}
          daemonLive={daemonLive}
          onModeChange={handleModeChange}
          onAgentChange={handleAgentChange}
          onAgentModelChange={handleAgentModelChange}
          onApiModelChange={handleApiModelChange}
          onRefreshAgents={refreshAgents}
          onOpenSettings={openSettings}
          onBrowsePlugins={openPluginRegistry}
          onAdoptPetInline={handleAdoptPet}
          onTogglePet={handleTogglePet}
          onOpenPetSettings={openPetSettings}
          onBack={handleBack}
          onClearPendingPrompt={handleClearPendingPrompt}
          onTouchProject={handleTouchProject}
          onProjectChange={handleProjectChange}
          onProjectRenameStarted={handleProjectRenameStarted}
          onProjectRenameSettled={handleProjectRenameSettled}
          onProjectsRefresh={refreshProjects}
          onDeleteProject={handleDeleteProject}
          onChangeDefaultDesignSystem={handleChangeDefaultDesignSystem}
          onDesignSystemsRefresh={refreshDesignSystems}
          onCreateProjectFromDesignSystem={handleCreateProjectFromDesignSystem}
          onCreateDesignSystemFromProject={handleCreateDesignSystemFromProject}
          onDuplicateProject={handleDuplicateProject}
          onMoveToTeam={
            multiUser
            && !activeProject.metadata?.baseDir
            && (activeProject.metadata?.gitlab
              ? Boolean(activeProjectWorkspaceContext)
              : activeProject.workspaceVisibility !== 'team')
              ? () => { setExistingRepositorySheetProjectId(null); setConnectSheetProjectId(activeProject.id); }
              : undefined
          }
          onConnectLegacyTeamShare={
            // Q-A: a project shared through the retired hub team sync must
            // become personal before GitLab connect accepts it (connect
            // never adopts a legacy team share). The daemon refuses the move
            // for anyone but the share's creator.
            multiUser && activeProjectWorkspaceContext && isLegacyHubTeamShare(activeProject)
              ? async () => {
                  const projectId = activeProject.id;
                  await moveWorkspaceProject({
                    projectId,
                    visibility: 'personal',
                    workspaceContext: activeProjectWorkspaceContext,
                  });
                  setProjects((current) => current.map((candidate) =>
                    candidate.id === projectId
                      ? { ...candidate, workspaceVisibility: 'personal' }
                      : candidate));
                  refreshProjectsAfterTeamCatalogChange();
                  setExistingRepositorySheetProjectId(null);
                  setConnectSheetProjectId(projectId);
                }
              : undefined
          }
          onAssociateExistingRepository={
            multiUser && !activeProject.metadata?.gitlab && !activeProject.metadata?.baseDir
              && activeProject.workspaceVisibility !== 'team'
              ? () => { setConnectSheetProjectId(null); setExistingRepositorySheetProjectId(activeProject.id); }
              : undefined
          }
          onRunActivityChange={handleProjectRunActivityChange}
          creationHandoff={
            pendingCreation
              ? { prompt: pendingCreation.prompt, files: pendingCreation.files }
              : null
          }
          onCreationHandoffSettled={handleCreationHandoffSettled}
        />
        {connectSheetProjectId === activeProject.id ? (
          activeProject.metadata?.gitlab ? (
            <MoveGitLabProjectSheet
              projectId={activeProject.id}
              projectName={activeProject.name}
              pathWithNamespace={activeProject.metadata.gitlab.pathWithNamespace}
              currentGroupId={activeProject.metadata.gitlab.groupId}
              designSystemId={activeProject.metadata.importedFrom === 'design-system' ? activeProject.designSystemId : null}
              onDesignSystemChanged={() => {
                setConnectSheetProjectId(null);
                void refreshProjects();
              }}
              workspaceContext={activeProjectWorkspaceContext}
              onClose={() => setConnectSheetProjectId(null)}
              onMoved={(result) => handleGitLabTransferMoved(activeProject.id, result, activeProjectWorkspaceContext)}
              onLocalCopyCreated={rememberDuplicatedProject}
              onCopyStarted={(copy, result, destination) => handleConnectSheetStarted(
                copy.project.id,
                result,
                destination,
                activeProjectWorkspaceContext,
              )}
              onOpenLocalCopy={(copy) => {
                setConnectSheetProjectId(null);
                navigate({ kind: 'project', projectId: copy.project.id, conversationId: copy.conversationId, fileName: null });
              }}
            />
          ) : activeProject.workspaceVisibility !== 'team' ? (
            <ConnectToTeamSheet
              projectId={activeProject.id}
              projectName={activeProject.name}
              workspaceContext={activeProjectWorkspaceContext}
              onClose={() => setConnectSheetProjectId(null)}
              onStarted={(result, destination) => handleConnectSheetStarted(
                activeProject.id,
                result,
                destination,
                activeProjectWorkspaceContext,
              )}
            />
          ) : null
        ) : null}
        {existingRepositorySheetProjectId === activeProject.id ? (
          <ExistingGitLabRepositorySheet projectId={activeProject.id} projectName={activeProject.name}
            workspaceContext={activeProjectWorkspaceContext} onClose={() => setExistingRepositorySheetProjectId(null)}
            onStarted={(result, destination) => handleConnectSheetStarted(activeProject.id, result, destination, activeProjectWorkspaceContext)} />
        ) : null}
        </div>
      );
    }
  } else {
    appMain = (
      <EntryView
        onBeginProjectCreation={beginOptimisticProjectCreation}
        skills={enabledSkills}
        designTemplates={enabledDesignTemplates}
        designSystems={enabledDS}
        projects={projects}
        templates={templates}
        onDeleteTemplate={handleDeleteTemplate}
        promptTemplates={promptTemplates}
        defaultDesignSystemId={config.designSystemId}
        agents={agents}
        agentsLoading={agentsLoading}
        config={config}
        providerModelsCache={providerModelsCache}
        onProviderModelsCacheChange={setProviderModelsCache}
        integrationInitialTab={integrationInitialTab}
        daemonLive={daemonLive}
        onModeChange={handleModeChange}
        onAgentChange={handleAgentChange}
        onAgentModelChange={handleAgentModelChange}
        onApiProtocolChange={handleApiProtocolChange}
        onApiModelChange={handleApiModelChange}
        onConfigPersist={handleConfigPersist}
        onSkillsRefresh={refreshSkills}
        onSkillsChanged={handleSkillsChanged}
        onRefreshAgents={refreshAgents}
        skillsLoading={
          workspaceSkills.identity !== currentWorkspaceCatalogIdentity || skillsLoading
        }
        designSystemsLoading={
          workspaceDesignSystems.identity !== currentWorkspaceCatalogIdentity || dsLoading
        }
        projectsLoading={projectsLoading}
        promptTemplatesLoading={promptTemplatesLoading}
        onCreateProject={handleCreateProject}
        onCreatePluginShareProject={handleCreatePluginShareProject}
        onImportClaudeDesign={handleImportClaudeDesign}
        onImportFolder={handleImportFolder}
        onImportFolderResponse={handleImportFolderResponse}
        onOpenProject={handleOpenProject}
        onOpenLiveArtifact={handleOpenLiveArtifact}
        onDeleteProject={handleDeleteProject}
        onDuplicateProject={handleDuplicateProject}
        onMoveToTeamViaSheet={multiUser ? (id) => setConnectSheetProjectId(id) : undefined}
        onRenameProject={handleRenameProject}
        onProjectsRefresh={refreshProjectsStrict}
        onChangeDefaultDesignSystem={handleChangeDefaultDesignSystem}
        onCreateDesignSystem={() => {
          setPendingDesignSystemCreateEntry('design_systems_page');
          navigate({ kind: 'design-system-create' });
        }}
        onOpenDesignSystem={(id: string) => navigate({ kind: 'design-system-detail', designSystemId: id })}
        onDesignSystemsRefresh={refreshDesignSystems}
        onOpenSettings={openSettings}
        onCompleteOnboarding={handleCompleteOnboarding}
      />
    );
  }
  return (
    <>
      <div
        className={`workspace-shell workspace-shell--${clientType}`}
        data-client-type={clientType}
        data-host-platform={hostPlatform}
      >
        <WorkspaceTabsBar
          route={route}
          // The ambient list may still be loading (or belong to a different
          // selected Workspace) while a deep-linked project is already open.
          // Supply only that route-owned row to chrome; never insert it into
          // the ambient Home catalogue.
          projects={workspaceChromeProjects}
          activeProjectWorkspaceId={
            route.kind === 'project' && activeProject
              ? activeProject.workspaceId ?? null
              : undefined
          }
          onboardingCompleted={config.onboardingCompleted === true}
          identityScopeKey={workspaceTabsIdentityScopeKey}
          workspaceContext={workspaceContext}
          onRenameProject={handleRenameProject}
          onDuplicateProject={handleDuplicateProject}
          onDeleteProject={handleDeleteProject}
          onMoveProjectViaSheet={multiUser ? (id) => setConnectSheetProjectId(id) : undefined}
        />
        {/* The account cluster keeps its home-view spot (the top-right actions
            live inside the tabs chrome) while a project tab is open, even
            though EntryShell — the cluster's usual owner — is unmounted here.
            Home and the other entry views mount theirs through EntryNavRail;
            the routes are mutually exclusive, so exactly one is on screen. */}
        {route.kind === 'project' ? (
          <WorkspaceTopRightAccountCluster
            onOpenSettings={openSettings}
            workspaceContextOverride={
              activeProject?.workspaceId
                ? activeProjectWorkspaceContext
                : undefined
            }
          />
        ) : null}
        {route.kind === 'project'
          && activeProjectWorkspaceContext
          && projectRouteWorkspaceContext.failure === 'unavailable' ? (
          <ProjectWorkspaceRecoveryTip />
        ) : null}
        <div className="workspace-shell__body">
          {appMain}
        </div>
      </div>
      {connectSheetProjectId && connectSheetProjectId !== activeProject?.id ? (() => {
        const targetProject = projects.find((p) => p.id === connectSheetProjectId);
        return targetProject ? (
          targetProject.metadata?.gitlab ? (
            <MoveGitLabProjectSheet
              projectId={targetProject.id}
              projectName={targetProject.name}
              pathWithNamespace={targetProject.metadata.gitlab.pathWithNamespace}
              currentGroupId={targetProject.metadata.gitlab.groupId}
              designSystemId={targetProject.metadata.importedFrom === 'design-system' ? targetProject.designSystemId : null}
              onDesignSystemChanged={() => {
                setConnectSheetProjectId(null);
                void refreshProjects();
              }}
              workspaceContext={workspaceContext}
              onClose={() => setConnectSheetProjectId(null)}
              onMoved={(result) => handleGitLabTransferMoved(targetProject.id, result, workspaceContext)}
              onLocalCopyCreated={rememberDuplicatedProject}
              onCopyStarted={(copy, result, destination) => handleConnectSheetStarted(
                copy.project.id,
                result,
                destination,
                workspaceContext,
              )}
              onOpenLocalCopy={(copy) => {
                setConnectSheetProjectId(null);
                navigate({ kind: 'project', projectId: copy.project.id, conversationId: copy.conversationId, fileName: null });
              }}
            />
          ) : targetProject.workspaceVisibility !== 'team' ? (
            <ConnectToTeamSheet
              projectId={targetProject.id}
              projectName={targetProject.name}
              onClose={() => setConnectSheetProjectId(null)}
              onStarted={(result, destination) => handleConnectSheetStarted(targetProject.id, result, destination, null)}
            />
          ) : null
        ) : null;
      })() : null}
      {clientType === 'desktop' ? null : (
        <PetOverlay
          pet={config.pet?.enabled ? config.pet : undefined}
          taskCenter={petTaskCenter}
          onOpenProject={handleOpenProject}
          dockLine
        />
      )}
      <TooltipLayer />
      {DESIGN_LOOM_PRODUCT.upstreamExperienceSurveyEnabled && (
        <ExperienceSurvey
          metricsConsent={config.telemetry?.metrics === true}
          onExposure={() => trackExperienceSurveyShown(analytics.track)}
          onDismiss={() => trackExperienceSurveyDismissed(analytics.track)}
          onSubmit={(answers) => trackExperienceSurveySent(analytics.track, answers)}
        />
      )}

      <AnimatePresence>
      {settingsOpen ? (
        renderSettingsSurface('modal')
      ) : null}
      </AnimatePresence>
      <MemoryToast
        onOpenMemory={() => openSettings('memory')}
        subscriptionMode={memoryToastSubscriptionMode({
          routeKind: route.kind,
          projectRunActive:
            route.kind === 'project'
            && projectRunActivity.projectId === route.projectId
            && projectRunActivity.active,
          memorySurfaceOpen:
            settingsInitialSection === 'memory'
            && (
              settingsOpen
              || (route.kind === 'home' && route.view === 'settings')
            ),
        })}
      />
      {workingDirError ? (
        <Toast
          message={workingDirError}
          role="alert"
          onDismiss={() => setWorkingDirError(null)}
        />
      ) : null}
      {projectCreateError ? (
        <Toast
          message={projectCreateError}
          role="alert"
          tone="error"
          onDismiss={() => setProjectCreateError(null)}
        />
      ) : null}
      {projectOpenError ? (
        <Toast
          message={projectOpenError}
          role="alert"
          tone="error"
          onDismiss={() => setProjectOpenError(null)}
        />
      ) : null}
      {/* First-run privacy consent banner. It waits for daemon config
          hydration because privacyDecisionAt is daemon-owned and stripped
          from localStorage. It waits for `onboardingCompleted` so first-run
          users see the welcome panel before the disclosure (Skip and
          finish both flip the flag). Independent of Settings: z-index in
          index.css sits above modal backdrops so opening Settings does
          not hide the banner. */}
      <AnimatePresence>
      {showPrivacyConsent ? (
        <motion.div
          initial={{ opacity: 0, y: 20, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, scale: 0.97 }}
          transition={{ type: 'spring', stiffness: 400, damping: 28 }}
        >
        <PrivacyConsentModal
          onShare={() => {
            // The banner owns only the privacy decision; it does not drive
            // navigation. Choosing Share keeps the current anonymous identity
            // when one already exists and enables the telemetry surface.
            handlePrivacyConsentChoice(true);
          }}
          onDecline={() => {
            handlePrivacyConsentChoice(false);
          }}
        />
      </motion.div>
      ) : null}
      </AnimatePresence>
    </>
  );
}

function generateInstallationIdSafe(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
