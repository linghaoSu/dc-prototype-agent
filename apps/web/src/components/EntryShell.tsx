// EntryShell — the centered-hero entry layout.
//
// This component owns the entire JSX render and local UI state for
// the redesigned home view (left rail + sticky settings cog + hero +
// recent projects + plugins section + new-project modal). It is
// intentionally a sibling of `EntryView` so that upstream `main`
// changes to `EntryView` (props, helpers, exports)
// can be rebased without touching this file. `EntryView` becomes a
// thin wrapper that passes data and callbacks through to this shell.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from 'react';
import {
  automaticStrategyTaskProfileForProjectMetadata,
  defaultScenarioPluginIdForProjectMetadata,
  type ChatSessionMode,
  type CreateProjectExampleReference,
  type InstalledPluginRecord,
  type RunContextSelection,
  type ProjectScenarioTaskProfile,
  type WorkspaceProjectSummary,
} from '@open-design/contracts';
import type { OpenDesignHostProjectImportSuccess } from '@open-design/host';
import { useAnalytics } from '../analytics/provider';
import {
  trackHomeNavClick,
  trackOnboardingClick,
  trackOnboardingCompleteResult,
  trackOnboardingRuntimeScanResult,
  trackPageView,
} from '../analytics/events';
import {
  clearOnboardingSessionId,
  getOrCreateOnboardingSessionId,
} from '../analytics/onboarding-session';
import type {
  TrackingOnboardingArea,
  TrackingOnboardingStepIndex,
  TrackingOnboardingStepName,
  TrackingOnboardingClickElement,
  TrackingOnboardingClickAction,
  TrackingOnboardingRuntimeType,
  TrackingOnboardingCompletionResult,
  TrackingOnboardingCompletionType,
  TrackingCliProviderId,
} from '@open-design/contracts/analytics';
import { agentIdToTracking } from '@open-design/contracts/analytics';
import { useI18n, useT } from '../i18n';
import { navigate, useRoute } from '../router';
import type {
  AgentInfo,
  ApiProtocol,
  ApiProtocolConfig,
  AppConfig,
  ConnectionTestResponse,
  DesignSystemSummary,
  ExecMode,
  Project,
  ProjectKind,
  ProjectMetadata,
  ProjectTemplate,
  PromptTemplateSummary,
  ProviderModelOption,
  ProviderModelsResponse,
  SkillSummary,
} from '../types';
import { CenteredLoader } from './Loading';
import { DesignsTab } from './DesignsTab';
import { DesignSystemsTab } from './DesignSystemsTab';
import { BrandsTab } from './BrandsTab';
import { EntryNavRail, type EntryView as EntryViewKind } from './EntryNavRail';
import {
  buildProjectSearchCatalog,
  ProjectSearchModal,
} from './ProjectSearchModal';
import {
  RailAccountRecoveryTip,
  RailAccountSyncTip,
} from './WorkspaceAuthorityTip';
import {
  resolveEntryRailAccountFooterState,
} from './entry-rail-account-state';
import { LibrarySection } from './LibrarySection';
import { WhatsNewPopup } from './WhatsNewPopup';
import { DeepSeekHarnessSetupDialog } from './DeepSeekHarnessSetupDialog';
import { installDeepSeekHarnessCompanion } from '../providers/agent-companion';
import { HOME_COMPOSER_SEED_EVENT, HomeView, seedHomeComposerPrompt } from './HomeView';
import { railRecentProjectsForWorkspace, WorkspaceHome } from './workspace-home/WorkspaceHome';
import { setWorkspaceDefaultDesignSystem, useWorkspaceDefaultDesignSystem } from '../runtime/workspace/use-workspace-default-design-system';
import { HOME_APPLY_TEMPLATE_EVENT } from './home-hero/chips';
import { HOME_COMPOSER_ATTACHMENTS_EVENT } from '../state/home-composer-stash';
import { hasHomeComposerAssetSeed } from '../state/libraryHandoff';
import { entryStrategyRoutingFields } from './entry-strategy-routing';
import { EntryBlankState } from './EntryBlankState';
import { RecentProjectsStrip, type ProjectCollectionScope } from './RecentProjectsStrip';
import {
  createPluginAuthoringHandoff,
  createPluginUseHandoff,
  createSkillUseHandoff,
  takeHomePromptHandoff,
  type HomePromptHandoff,
} from './home-hero/plugin-authoring';
import type { OnboardingEntry } from '../onboarding/onboarding-entry';
import type { PluginUseAction } from './plugins-home/useActions';
import { Icon } from './Icon';
import { Button } from '@open-design/components';
import {
  defaultAgentModelId,
  effectiveAgentModelChoice,
  effectiveAgentModelId,
} from './agentModelSelection';
import { AgentIcon } from './AgentIcon';
import { CommunityView } from './CommunityView';
import { TeamSlotPlaceholder } from './TeamSlotPlaceholder';
import {
  notifyTeamProjectsChanged,
  notifyWorkspaceContextRefresh,
  currentWorkspaceAccountGeneration,
  useWorkspaceContext,
  workspaceResourceReadContext,
} from '../collab/useWorkspaceContext';
import {
  buildAllProjectsList,
  buildDraftsList,
  createSharedProjectPredicate,
} from '../collab/all-projects-list';
import {
  forgetOptimisticProjectOwnership,
  optimisticProjectOwnershipScopeKey,
  projectOwnerMemberIdsWithOptimisticWitnesses,
  reconcileOptimisticProjectOwnership,
  recordOptimisticProjectOwnership,
  type OptimisticProjectOwnershipWitnesses,
} from '../collab/optimistic-project-ownership';
import type { ModelCapabilityTag } from './modelCapabilityTags';
import { LanguageMenu } from './LanguageMenu';
import { IntegrationsView, type IntegrationTab } from './IntegrationsView';
import { InlineModelSwitcher } from './InlineModelSwitcher';
import { type EntrySettingsSection } from './EntrySettingsMenu';
import { NewProjectModal } from './NewProjectModal';
import { ExtensionsMarketplace } from './PluginsView';
import type { CreateInput, CreateTab, ImportClaudeDesignOutcome } from './NewProjectPanel';
import type { PluginLoopSubmit } from './PluginLoopHome';
import {
  duplicatePluginAsProject,
  patchProject,
  ProjectCreateError,
  resolvedWorkspaceContextForWrite,
  type PluginShareAction,
  type PluginShareProjectOutcome,
} from '../state/projects';
import { TasksView } from './TasksView';
import {
  API_KEY_PLACEHOLDERS,
  API_PROTOCOL_TABS,
  SUGGESTED_MODELS_BY_PROTOCOL,
} from '../state/apiProtocols';
import { defaultKnownProviderModel, KNOWN_PROVIDERS } from '../state/config';
import type { KnownProvider } from '../state/config';
import { testAgent, testApiProvider } from '../providers/connection-test';
import { fetchProviderModels } from '../providers/provider-models';
import { isMacPlatform } from '../utils/platform';
import { smoothScrollToTop } from '../utils/smoothScrollToTop';
import { homeCreateProjectName, summarizeProjectNameFromPrompt } from '../utils/projectName';
import { deepSeekHarnessNeedsSetup } from '../utils/visibleAgents';
import { LIBRARY_UI_VISIBLE } from '../features/libraryUi';
import {
  providerModelsCacheKey,
  type ProviderModelsCache,
} from './providerModelsCache';
import {
  ENTRY_RAIL_STATE_EVENT,
  ENTRY_RAIL_TOGGLE_EVENT,
  ENTRY_SEARCH_OPEN_EVENT,
  RAIL_OPEN_STORAGE_KEY,
  readStoredRailOpen,
} from './entryRailBridge';
import { resolveByokModelPreference } from './byok/validation';
import onboardingSourceStyles from './OnboardingModelSource.module.css';
import { useAuthSession } from '../runtime/auth/use-auth-session';

// Persist the entry nav-rail open/collapsed state so it survives both a
// home -> project -> home navigation (EntryShell unmounts on the project
// route) and a full reload. Without this the rail always reset to its
// collapsed default on return. The storage key, the rail toggle/state window
// events, and the seed reader live in `entryRailBridge` so the pinned Home
// tab's sidebar toggle (WorkspaceTabsBar, a sibling React tree) can share
// them without importing this module's graph.
export { ENTRY_RAIL_STATE_EVENT, ENTRY_RAIL_TOGGLE_EVENT };

function writeStoredRailOpen(open: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(RAIL_OPEN_STORAGE_KEY, open ? 'true' : 'false');
  } catch {
    /* ignore quota / disabled storage */
  }
}

const ONBOARDING_DROPDOWN_OPEN_EVENT = 'open-design:onboarding-dropdown-open';

// Agent and provider validation share one shape: idle until an attempt starts,
// then keyed by the inputs that attempt is proving, so a result that no longer
// describes the current selection can be told apart from one that does.
type OnboardingRuntimeTestState =
  | { status: 'idle' }
  | { status: 'running'; inputKey: string }
  | { status: 'done'; inputKey: string; result: ConnectionTestResponse };

// The topbar chips (GitHub star, model switcher, Use everywhere)
// collapse into the settings dropdown when the viewport gets
// narrow. The transition is driven entirely by CSS @media queries
// in `entry-layout.css` so server and client render identical
// markup — both surfaces are always present, and CSS toggles
// `display` based on `--compact-topbar` breakpoint (900px).

// Default scenario plugin for each project kind/intent. The mapping
// lives in `@open-design/contracts` so the daemon's `/api/projects`
// and `/api/runs` fallbacks resolve to the same plugin id when no
// `pluginId` is on the request body — plan §3.3 of
// `specs/current/plugin-driven-flow-plan.md`.
const ONBOARDING_BYOK_AUTO_FETCH_DELAY_MS = 300;
const ONBOARDING_BYOK_AUTO_TEST_DELAY_MS = 500;
// Validating a local runtime spawns the agent CLI and waits for a real model
// reply, so the debounce is long enough that browsing the agent strip does not
// start one spawn per chip — only a selection the user rests on validates.
export const ONBOARDING_LOCAL_AUTO_TEST_DELAY_MS = 500;

type OnboardingInlineTestRun = {
  inputKey: string;
  controller: AbortController;
  promise: Promise<ConnectionTestResponse | null>;
};

/**
 * Start `run` for `inputKey`, or hand back the attempt already validating
 * exactly those inputs.
 *
 * Onboarding validates the chosen runtime from two places: the background pass
 * that starts as soon as a selection settles, and the Continue click that must
 * not finish onboarding on an unproven runtime. Both have to resolve to ONE
 * round trip — a Continue landing mid-flight joins the pass in progress rather
 * than being swallowed or spawning the agent a second time.
 *
 * An attempt whose inputs the user has already moved past can only produce a
 * result that gets discarded (see `continueAttemptStillCurrent`), so it is
 * aborted instead of being left to hold the runtime and race the replacement's
 * state writes. The daemon cancels the connection test with the request.
 */
function startOrJoinInlineTest(
  ref: MutableRefObject<OnboardingInlineTestRun | null>,
  inputKey: string,
  run: (signal: AbortSignal) => Promise<ConnectionTestResponse | null>,
): Promise<ConnectionTestResponse | null> {
  const current = ref.current;
  if (current?.inputKey === inputKey) return current.promise;
  current?.controller.abort();
  const controller = new AbortController();
  const promise = run(controller.signal).finally(() => {
    if (ref.current?.controller === controller) ref.current = null;
  });
  ref.current = { inputKey, controller, promise };
  return promise;
}

type EntryCreateProjectInput = Omit<CreateInput, 'metadata'> & {
  metadata?: CreateInput['metadata'];
  pendingPrompt?: string;
  pluginId?: string;
  pluginSource?: string;
  skillCatalogScope?: PluginLoopSubmit['skillCatalogScope'];
  designSystemCatalogScope?: PluginLoopSubmit['designSystemCatalogScope'];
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
   * The optimistic project already flushed by `onBeginProjectCreation`. The
   * create reuses this id (the daemon accepts a caller-minted id) instead of
   * starting a second hand-off.
   */
  optimisticProjectId?: string;
  requestId?: string;
  pendingFiles?: File[];
  userWorkingDirToken?: string;
  linkedDirs?: string[] | null;
  onboardingEntry?: OnboardingEntry;
};

/**
 * What App hands back once a Home send has entered the project frame
 * optimistically: the client-minted project id the create must reuse, and the
 * way to undo the hand-off (drop the optimistic row, return to Home with the
 * draft and staged files intact) when no project is going to be created.
 */
export interface OptimisticProjectCreationHandoff {
  projectId: string;
  rollback: (options?: { notice?: string }) => void;
}

function defaultPluginIdForMetadata(metadata: ProjectMetadata): string | null {
  return defaultScenarioPluginIdForProjectMetadata(metadata);
}

function defaultPluginInputsForCreate(
  input: CreateInput,
  pluginId: string | null,
): Record<string, unknown> | null {
  const kind = input.metadata.kind;
  const projectName = input.name.trim();

  if (pluginId === 'example-web-prototype') {
    return {
      artifactKind: input.metadata.includeLandingPage
        ? 'landing page'
        : 'web prototype',
      fidelity: input.metadata.fidelity ?? 'high-fidelity',
      audience: 'product evaluators',
      designSystem: 'the active project design system',
      template: input.metadata.templateLabel ?? 'the bundled web prototype seed',
    };
  }

  if (pluginId === 'example-simple-deck') {
    return {
      deckType: 'pitch deck',
      topic: projectName || 'the user brief',
      audience: 'decision makers',
      slideCount: '10-15 pages',
      speakerNotes: input.metadata.speakerNotes
        ? 'include speaker notes'
        : 'no speaker notes',
      designSystem: 'the active project design system',
    };
  }

  if (pluginId === 'od-new-generation') {
    const templateLabel = input.metadata.templateLabel?.trim();
    const artifactKind =
      kind === 'template'
        ? 'artifact based on a saved template'
        : kind === 'other'
          ? 'custom design artifact'
          : `${kind} artifact`;
    return {
      artifactKind,
      audience: 'product and design reviewers',
      topic: templateLabel || projectName || 'the user brief',
    };
  }

  if (pluginId !== 'od-media-generation') return null;
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio') return null;

  const promptTemplate = input.metadata.promptTemplate;
  const subject =
    promptTemplate?.prompt?.trim()
    || projectName
    || promptTemplate?.title?.trim()
    || `${kind} concept`;
  const style =
    promptTemplate?.summary?.trim()
    || 'cinematic, high-quality, on-brand';
  const aspect =
    kind === 'image'
      ? input.metadata.imageAspect
      : kind === 'video'
        ? input.metadata.videoAspect
        : undefined;

  return {
    mediaKind: kind,
    subject,
    style,
    ...(aspect ? { aspect } : {}),
  };
}

export interface ProjectTitleHint {
  name: string;
  /** Workspace whose list produced this hint; null for a local-only row. */
  workspaceId: string | null;
  /** Member authorization lifetime that produced the row. */
  workspaceMemberId: string | null;
}

interface Props {
  skills: SkillSummary[];
  designTemplates: SkillSummary[];
  designSystems: DesignSystemSummary[];
  projects: Project[];
  templates: ProjectTemplate[];
  onDeleteTemplate?: (id: string) => Promise<boolean>;
  promptTemplates: PromptTemplateSummary[];
  defaultDesignSystemId: string | null;
  integrationInitialTab?: IntegrationTab;
  skillsLoading?: boolean;
  designSystemsLoading?: boolean;
  projectsLoading?: boolean;
  // Execution / model-switching context. Threaded down from `App` so the
  // top-bar `InlineModelSwitcher` can render the active mode/agent/model
  // and persist changes through the same callbacks the project view uses.
  config: AppConfig;
  providerModelsCache?: ProviderModelsCache;
  onProviderModelsCacheChange?: Dispatch<SetStateAction<ProviderModelsCache>>;
  agents: AgentInfo[];
  // True while the cold-start agent detection stream is still in flight.
  agentsLoading?: boolean;
  daemonLive: boolean;
  onModeChange: (mode: ExecMode) => void;
  onAgentChange: (id: string) => void;
  onAgentModelChange: (
    id: string,
    choice: { model?: string; reasoning?: string; serviceTier?: string },
  ) => void;
  onApiProtocolChange: (protocol: ApiProtocol) => void;
  onApiModelChange: (model: string) => void;
  onConfigPersist: (cfg: AppConfig) => Promise<void> | void;
  onSkillsRefresh?: () => Promise<void> | void;
  onSkillsChanged?: (affectedSkillId?: string) => void;
  onRefreshAgents: () => Promise<AgentInfo[]> | AgentInfo[];
  onCreateProject: (input: EntryCreateProjectInput) => Promise<boolean> | boolean | void;
  /**
   * Flush the optimistic project frame for a Home send on the click tick,
   * before any admission check. Owned by App because the hand-off leaves the
   * Home route (and unmounts this shell).
   */
  onBeginProjectCreation: (input: EntryCreateProjectInput) => OptimisticProjectCreationHandoff;
  onCreatePluginShareProject: (
    pluginId: string,
    action: PluginShareAction,
    locale?: string,
  ) => Promise<PluginShareProjectOutcome>;
  onImportClaudeDesign: (
    file: File,
  ) => Promise<ImportClaudeDesignOutcome | void> | ImportClaudeDesignOutcome | void;
  onImportFolder?: (baseDir: string) => Promise<void> | void;
  onImportFolderResponse?: (response: OpenDesignHostProjectImportSuccess) => Promise<void> | void;
  onOpenProject: (
    id: string,
    fileName?: string,
    projectTitleHint?: ProjectTitleHint,
  ) => Promise<boolean> | boolean | void;
  onOpenLiveArtifact: (projectId: string, artifactId: string) => void;
  onDeleteProject: (id: string) => Promise<boolean | void> | boolean | void;
  onDuplicateProject?: (id: string) => Promise<void> | void;
  /** F14i §7 state G: opens "Move to a team…" for a project from the grid card menu. */
  onMoveToTeamViaSheet?: (id: string) => void;
  onRenameProject: (id: string, name: string) => void;
  onProjectsRefresh?: () => Promise<void> | void;
  onChangeDefaultDesignSystem: (id: string) => void;
  onCreateDesignSystem?: () => void;
  // First-run onboarding intentionally stops after model-source setup.
  // Guided design-system creation stays reachable from the standalone
  // `design-system-create` route and the Design Systems tab.
  onOpenDesignSystem?: (id: string) => void;
  onDesignSystemsRefresh?: () => Promise<void> | void;
  onOpenSettings: (section?: EntrySettingsSection) => void;
  onCompleteOnboarding: () => void;
}

// Map an EntryNavRail view id to the existing analytics `element` enum on
// `home/nav` ui_click. Keep this compatibility signal alongside the new
// Workspace navigation dimensions so established PostHog dashboards do not
// lose their historical series.
function navElementForView(
  next: EntryViewKind,
):
  | 'home'
  | 'projects'
  | 'automations'
  | 'plugins'
  | 'design_systems'
  | 'integrations'
  | null {
  switch (next) {
    case 'home':
      return 'home';
    case 'projects':
      return 'projects';
    case 'tasks':
      return 'automations';
    case 'plugins':
      return 'plugins';
    case 'design-systems':
      return 'design_systems';
    case 'brands':
      return 'design_systems';
    case 'integrations':
      return 'integrations';
    default:
      return null;
  }
}

// Tab views stay mounted (so previews/thumbnails survive a tab switch) but the
// inactive ones must leave layout, the accessibility tree, and tab order.
// `content-visibility: hidden` still reserves the hidden pane's block size,
// which pushes later sidebar destinations far below the sticky topbar.
function inactiveViewProps(active: boolean) {
  return {
    style: active ? undefined : ({ display: 'none' } as const),
    inert: !active,
    'aria-hidden': !active,
  };
}

export function EntryShell({
  skills,
  designTemplates,
  designSystems,
  projects,
  templates,
  onDeleteTemplate,
  promptTemplates,
  defaultDesignSystemId,
  integrationInitialTab = 'use-everywhere',
  skillsLoading = false,
  designSystemsLoading = false,
  projectsLoading = false,
  config,
  providerModelsCache: sharedProviderModelsCache,
  onProviderModelsCacheChange,
  agents,
  agentsLoading = false,
  daemonLive,
  onModeChange,
  onAgentChange,
  onAgentModelChange,
  onApiProtocolChange,
  onApiModelChange,
  onConfigPersist,
  onSkillsRefresh,
  onSkillsChanged,
  onRefreshAgents,
  onCreateProject,
  onBeginProjectCreation,
  onImportClaudeDesign,
  onImportFolder,
  onImportFolderResponse,
  onOpenProject,
  onOpenLiveArtifact,
  onDeleteProject,
  onDuplicateProject,
  onMoveToTeamViaSheet,
  onRenameProject,
  onProjectsRefresh,
  onChangeDefaultDesignSystem,
  onCreateDesignSystem,
  onOpenDesignSystem,
  onDesignSystemsRefresh,
  onOpenSettings,
  onCompleteOnboarding,
}: Props) {
  const { t } = useI18n();
  // Each entry sub-view (home / projects / design-systems) is its own
  // URL now, so the browser back/forward buttons work and a deep link
  // to /design-systems lands on that section. We derive the active
  // view from the route rather than keeping it in component state.
  const route = useRoute();
  const view: EntryViewKind = route.kind === 'home' ? route.view : 'home';
  // The one shared workspace context. Any non-null context is a real workspace
  // (personal or team); workspace surfaces gate on B's permission bits, not on
  // workspaceType.
  // The whole state (not just `context`) so workspace-scoped WRITES can go
  // through `resolvedWorkspaceContextForWrite`, which refuses to collapse an
  // unresolved or unavailable authority into an anonymous, unbound create.
  const workspaceContextState = useWorkspaceContext();
  const { context: workspaceContext, loading: workspaceLoading } = workspaceContextState;
  // The design system a new project in this workspace starts with (shared by
  // the workspace's members; Settings → Workspace sets it).
  const workspaceDefaultDesignSystem = useWorkspaceDefaultDesignSystem(workspaceContext?.workspaceId ?? null);
  const accountFooterState = resolveEntryRailAccountFooterState(workspaceContextState);
  const railWorkspaceContext = accountFooterState === 'sign-in'
    ? null
    : workspaceContext;
  let accountFooterNotice: ReactNode = null;
  if (accountFooterState === 'syncing') {
    accountFooterNotice = <RailAccountSyncTip />;
  } else if (accountFooterState === 'recovering') {
    accountFooterNotice = <RailAccountRecoveryTip />;
  }
  const workspaceContextRef = useRef(workspaceContext);
  workspaceContextRef.current = workspaceContext;
  const workspaceContextStateRef = useRef(workspaceContextState);
  workspaceContextStateRef.current = workspaceContextState;
  const hasWorkspaceContext = Boolean(workspaceContext);
  // The "全部项目" grid is the SAME project-card grid used everywhere; its
  // membership rule lives in `buildAllProjectsList`. Rows flow through
  // `RecentProjectsStrip` like any other card — no custom section.
  // The optimistic share layer lives HERE, above every project strip, because a
  // share has to move TWO things at once: the card's 共享 badge and which grid
  // the card sits in. It used to live inside `RecentProjectsStrip`, so the badge
  // flipped on click while 草稿 kept the card until the next team-projects poll
  // (acceptance: 「转入团队空间, 怎么还显示在草稿里…切到全部项目再切回草稿它才消失」).
  const [sharedThisSession, setSharedThisSession] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [unsharedThisSession, setUnsharedThisSession] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const optimisticOwnershipScopeKey = optimisticProjectOwnershipScopeKey(
    workspaceContext,
    currentWorkspaceAccountGeneration(),
  );
  const [optimisticOwnershipWitnesses, setOptimisticOwnershipWitnesses] = useState<
    OptimisticProjectOwnershipWitnesses
  >(() => new Map());
  const markProjectShared = useCallback((project: WorkspaceProjectSummary) => {
    setSharedThisSession((prev) => new Set(prev).add(project.id));
    setUnsharedThisSession((prev) => {
      const next = new Set(prev);
      next.delete(project.id);
      return next;
    });
    setOptimisticOwnershipWitnesses((prev) => recordOptimisticProjectOwnership(prev, {
      scopeKey: optimisticOwnershipScopeKey,
      context: workspaceContext,
      project,
    }));
  }, [optimisticOwnershipScopeKey, workspaceContext]);
  const markProjectShareFailed = useCallback((projectId: string) => {
    setSharedThisSession((prev) => {
      if (!prev.has(projectId)) return prev;
      const next = new Set(prev);
      next.delete(projectId);
      return next;
    });
    setOptimisticOwnershipWitnesses((prev) =>
      forgetOptimisticProjectOwnership(prev, projectId));
  }, []);
  const markProjectUnshared = useCallback((projectId: string) => {
    setUnsharedThisSession((prev) => new Set(prev).add(projectId));
    setSharedThisSession((prev) => {
      const next = new Set(prev);
      next.delete(projectId);
      return next;
    });
    setOptimisticOwnershipWitnesses((prev) =>
      forgetOptimisticProjectOwnership(prev, projectId));
  }, []);
  useEffect(() => {
    setOptimisticOwnershipWitnesses((prev) => reconcileOptimisticProjectOwnership(prev, {
      scopeKey: optimisticOwnershipScopeKey,
    }));
  }, [optimisticOwnershipScopeKey]);
  // The single shared-state answer, handed to the grids AND to every strip.
  const isSharedProject = useMemo(
    () =>
      createSharedProjectPredicate({
        localProjects: projects,
        workspaceContext,
        sharedThisSession,
        unsharedThisSession,
      }),
    [projects, workspaceContext, sharedThisSession, unsharedThisSession],
  );
  // 草稿 is the complement of 全部项目: sharing moves a project from one to the
  // other, so a shared project must stop appearing here (acceptance #78).
  const draftProjectsList: Project[] = buildDraftsList({
    projects,
    workspaceContext,
    isShared: isSharedProject,
  });
  const allProjectsList: Project[] = buildAllProjectsList({
    projects,
    workspaceContext,
    isShared: isSharedProject,
  });
  const projectSearchProjects = buildProjectSearchCatalog(draftProjectsList, allProjectsList);
  const railRecentProjects = railRecentProjectsForWorkspace(projectSearchProjects, workspaceContext);
  // projectId → sharing member id, so a card in the 全部项目 / 草稿 grids can
  // resolve "{creator}创建" against the member directory. A project absent here
  // is the member's own local project → "我创建".
  const teamProjectOwnerMemberIds = useMemo(
    () => projectOwnerMemberIdsWithOptimisticWitnesses({
      scopeKey: optimisticOwnershipScopeKey,
      witnesses: optimisticOwnershipWitnesses,
    }),
    [optimisticOwnershipScopeKey, optimisticOwnershipWitnesses],
  );
  // Open handler for the project grids. Every card is a local project (team
  // projects are GitLab-backed and listed locally); the hub-shared project
  // first-open bootstrap/pull was retired with that lane (Q-A, 2026-11-16).
  // The 全部项目 page's collection tab (OPEND-3108). The legacy `all-projects`
  // view is a deep link to the 团队项目 tab; every other entry keeps whatever
  // tab the user last picked.
  const [projectsCollection, setProjectsCollection] = useState<ProjectCollectionScope>('recent');
  useEffect(() => {
    // Entering the page from the rail opens 最近浏览过 (the Demo's strip
    // remounts on every visit, so it never carries a tab over); the legacy
    // `/all-projects` view is the one deep link that lands on 团队项目.
    if (view === 'all-projects') setProjectsCollection('teamProjects');
    else if (view === 'drafts') setProjectsCollection('recent');
  }, [view]);
  async function handleOpenAllProjects(id: string): Promise<boolean> {
    // Carry the card's title and workspace provenance into App before
    // navigation, so the project header does not flash a stale name.
    const projectName = allProjectsList.find((project) => project.id === id)?.name.trim();
    const projectTitleHint = projectName
      ? {
          name: projectName,
          workspaceId: workspaceContext?.workspaceId ?? null,
          workspaceMemberId: workspaceContext?.workspaceMemberId ?? null,
        }
      : undefined;
    await Promise.resolve(onOpenProject(id, undefined, projectTitleHint));
    return true;
  }
  // Workspace-only destinations. Personal and team workspaces both use these;
  // signed-out/local state falls back to home once the context has resolved.
  // `community` is allowed in both states, so it is not guarded, and neither
  // is `drafts` any more (OPEND-3140): without a workspace it is the local
  // project list — `buildDraftsList` folds to every local project — and the
  // rail's 项目 item opens it on both branches.
  const isWorkspaceOnlyView =
    view === 'all-projects' ||
    view === 'members' ||
    view === 'board' ||
    view === 'workspace-settings';
  useEffect(() => {
    if (workspaceLoading) return;
    if (isWorkspaceOnlyView && !hasWorkspaceContext) {
      navigate({ kind: 'home', view: 'home' }, { replace: true });
    }
  }, [workspaceLoading, isWorkspaceOnlyView, hasWorkspaceContext]);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  // The entry nav rail is collapsed by default (Manus-style) so the entry
  // view opens clean and full-width; the panel toggle in the topbar opens it
  // as an overlay that dismisses on selection / backdrop click / Escape.
  // Its open/collapsed state is persisted (localStorage) so it survives a
  // home -> project -> home round trip (EntryShell unmounts on the project
  // route) and a reload, instead of snapping back to collapsed.
  const [railOpen, setRailOpen] = useState<boolean>(readStoredRailOpen);
  const [projectSearchOpen, setProjectSearchOpen] = useState(false);

  // ⌘K / Ctrl+K opens the project search palette — same as clicking the rail
  // search box. ⌘B / Ctrl+B toggles the nav rail — same as the pinned Home
  // tab's sidebar toggle.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        event.isComposing
        || (
          target instanceof Element
          && target.closest(
            'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
          )
        )
      ) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && (event.key === 'k' || event.key === 'K')) {
        event.preventDefault();
        setProjectSearchOpen(true);
        return;
      }
      const primary = isMacPlatform()
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (
        primary &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === 'b' || event.key === 'B')
      ) {
        event.preventDefault();
        setRailOpen((v) => !v);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    writeStoredRailOpen(railOpen);
    // Broadcast the state so chrome outside this tree (the pinned Home tab's
    // sidebar toggle) can mirror it via aria-expanded.
    window.dispatchEvent(
      new CustomEvent(ENTRY_RAIL_STATE_EVENT, { detail: { open: railOpen } }),
    );
  }, [railOpen]);

  // The pinned Home tab (WorkspaceTabsBar) carries a sidebar toggle; it lives
  // in a sibling tree, so the request arrives as a window event.
  useEffect(() => {
    const onToggle = () => setRailOpen((v) => !v);
    window.addEventListener(ENTRY_RAIL_TOGGLE_EVENT, onToggle);
    return () => window.removeEventListener(ENTRY_RAIL_TOGGLE_EVENT, onToggle);
  }, []);
  // Same story for the search button, which sits in that chrome row beside the
  // rail toggle (per product: 搜索和收起跟 home icon 一起放在顶部) while the
  // palette it opens is owned here.
  useEffect(() => {
    const onOpen = () => setProjectSearchOpen(true);
    window.addEventListener(ENTRY_SEARCH_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(ENTRY_SEARCH_OPEN_EVENT, onOpen);
  }, []);
  const [localProviderModelsCache, setLocalProviderModelsCache] =
    useState<ProviderModelsCache>({});
  const hasSharedProviderModelsCache =
    Boolean(sharedProviderModelsCache) && Boolean(onProviderModelsCacheChange);
  const activeProviderModelsCache =
    hasSharedProviderModelsCache
      ? sharedProviderModelsCache!
      : localProviderModelsCache;
  const activeSetProviderModelsCache =
    hasSharedProviderModelsCache
      ? onProviderModelsCacheChange!
      : setLocalProviderModelsCache;
  const [newProjectInitialTab, setNewProjectInitialTab] =
    useState<CreateTab>('prototype');
  const [integrationTab, setIntegrationTab] = useState<IntegrationTab>(integrationInitialTab);
  // Lazy initializer, so a handoff published by a surface that then navigated
  // here — the `/marketplace/<id>` detail route, which `App` renders outside
  // this shell — is claimed on the very first render and reaches HomeView in
  // the same commit as the mount. The read is destructive, so it applies once.
  const [homePromptHandoff, setHomePromptHandoff] = useState<HomePromptHandoff | null>(
    () => takeHomePromptHandoff(),
  );
  // Home is the workspace overview; the composer is folded under its header.
  // Anything that hands the composer work — a plugin/skill "use", a seeded
  // prompt, a template picked in the tab bar, attachments handed back, assets
  // from the library — unfolds it, so the hand-off never lands out of sight.
  const [homeComposerOpen, setHomeComposerOpen] = useState(() => homePromptHandoff !== null);
  useEffect(() => {
    if (homePromptHandoff) setHomeComposerOpen(true);
  }, [homePromptHandoff]);
  useEffect(() => {
    const open = () => setHomeComposerOpen(true);
    window.addEventListener(HOME_COMPOSER_SEED_EVENT, open);
    window.addEventListener(HOME_APPLY_TEMPLATE_EVENT, open);
    window.addEventListener(HOME_COMPOSER_ATTACHMENTS_EVENT, open);
    return () => {
      window.removeEventListener(HOME_COMPOSER_SEED_EVENT, open);
      window.removeEventListener(HOME_APPLY_TEMPLATE_EVENT, open);
      window.removeEventListener(HOME_COMPOSER_ATTACHMENTS_EVENT, open);
    };
  }, []);
  useEffect(() => {
    if (view === 'home' && hasHomeComposerAssetSeed()) setHomeComposerOpen(true);
  }, [view]);
  const entryMainScrollRef = useRef<HTMLElement | null>(null);
  // Entry views share this element, so route changes must not inherit the previous view's offset.
  useLayoutEffect(() => {
    const scrollContainer = entryMainScrollRef.current;
    if (!scrollContainer) return;
    scrollContainer.scrollTop = 0;
  }, [view]);
  const analytics = useAnalytics();
  function changeView(next: EntryViewKind) {
    const navElement = navElementForView(next);
    if (navElement) {
      trackHomeNavClick(analytics.track, {
        page_name: 'home',
        area: 'nav',
        element: navElement,
      });
    }
    navigate({ kind: 'home', view: next });
  }

  // Project collection surfaces have no legacy page-level tracker. Community
  // is conditionally mounted and tracks its own visit; always-mounted library
  // surfaces receive an explicit isActive prop below.
  useEffect(() => {
    if (view === 'drafts') trackPageView(analytics.track, { page_name: 'drafts' });
    else if (view === 'all-projects') trackPageView(analytics.track, { page_name: 'all_projects' });
  }, [analytics.track, view]);

  function startPluginAuthoring(goal?: string) {
    setHomePromptHandoff(
      createPluginAuthoringHandoff(Date.now(), goal),
    );
    changeView('home');
  }

  function usePluginFromLibrary(
    record: InstalledPluginRecord,
    action: PluginUseAction = 'use',
    homeType?: { chipId: string; projectKind: ProjectKind },
  ) {
    setHomePromptHandoff(
      createPluginUseHandoff(Date.now(), record.id, { action, ...homeType }),
    );
    changeView('home');
  }

  function useSkillFromLibrary(skill: SkillSummary) {
    setHomePromptHandoff(createSkillUseHandoff(Date.now(), skill));
    changeView('home');
  }

  useEffect(() => {
    if (view !== 'home' || !homePromptHandoff) return;
    const frame = window.requestAnimationFrame(() => {
      const scrollContainer = entryMainScrollRef.current;
      if (!scrollContainer) return;
      smoothScrollToTop(scrollContainer);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [homePromptHandoff?.id, view]);

  // The frosted top edge exists to melt content that scrolls UP under the tab
  // strip. At rest nothing is under it, but it blurred anyway — and because
  // `.entry-main__inner` starts its content at 12px, every page's h2 sat inside
  // that 32px band and read as a smudged dark block behind the title
  // (acceptance #28). Gate the blur on actually being scrolled.
  useEffect(() => {
    const scrollContainer = entryMainScrollRef.current;
    if (!scrollContainer) return;
    const sync = () => {
      scrollContainer.classList.toggle('is-scrolled', scrollContainer.scrollTop > 0);
    };
    sync();
    scrollContainer.addEventListener('scroll', sync, { passive: true });
    return () => scrollContainer.removeEventListener('scroll', sync);
  }, [view]);

  useEffect(() => {
    setIntegrationTab(integrationInitialTab);
  }, [integrationInitialTab]);

  function openNewProject(tab: CreateTab = 'prototype') {
    setNewProjectInitialTab(tab);
    setNewProjectOpen(true);
  }

  function startBlankProjectFromRail() {
    void Promise.resolve(
      onCreateProject({
        name: t('common.untitled'),
        skillId: null,
        designSystemId: null,
        // No user-typed name exists yet — mark it `generated` (the same tag
        // `handleCreateProjectFromDesignSystem` and the New Project panel's
        // blank/no-name path use) so `canAutoRenameProjectFromPrompt` stays
        // eligible once the user's first in-project prompt or the agent's
        // own generated title arrives. Without this the project is stuck at
        // "未命名" forever: this rail (the Drafts / All-projects empty-state
        // "创建" button) is the only reachable way to open a truly metadata-
        // less blank project, and every other create path already tags its
        // fallback name with a `nameSource` the rename gate recognizes.
        metadata: { kind: 'other', nameSource: 'generated' },
      }),
    ).catch((err) => {
      console.warn('Failed to create blank project from entry rail', err);
    });
  }

  function handleCreate(input: CreateInput) {
    // The NewProjectModal no longer asks the user to pick a plugin.
    // Each project kind is silently bound to its default scenario
    // pipeline at creation time so the user lands in a running flow
    // without having to reason about pipeline internals. The mapping
    // is intentionally explicit so future kind-specific scenarios
    // (e.g. a deck- or image-specialized pipeline) can take over a
    // single row without touching the form.
    const pluginId = defaultPluginIdForMetadata(input.metadata);
    const pluginInputs = defaultPluginInputsForCreate(input, pluginId);
    const { skillSelectionProvenance, ...projectInput } = input;
    const automaticStrategyRoute = skillSelectionProvenance === 'explicit-user'
      ? null
      : automaticStrategyTaskProfileForProjectMetadata(input.metadata);
    return onCreateProject({
      ...projectInput,
      // The modal's Blank card historically persisted a hidden default Skill
      // (for example agent-browser) even though the automatic scenario already
      // owns the task workflow. When OD Next replaces that scenario, carrying
      // the hidden Skill makes it look user-selected and can correctly trip
      // the planning-only validator. Keep explicit template/Skill picks exact;
      // omit only the UI's implicit default on the four automatic routes.
      ...(automaticStrategyRoute && skillSelectionProvenance === 'automatic-default'
        ? { skillId: null }
        : {}),
      ...(automaticStrategyRoute
        ? { automaticStrategyTaskProfile: automaticStrategyRoute }
        : pluginInputs
          ? { pluginInputs }
          : {}),
    });
  }

  // Plan §3.F5 — the home prompt-loop submit path. The user picks a
  // plugin (which calls /api/plugins/:id/apply and binds a snapshot),
  // edits the rendered example query if any, then presses Enter. We
  // derive a project name from the active plugin (or prompt head),
  // forward the pluginId so POST /api/projects pins the snapshot to
  // project + conversation, and request auto-send of the first
  // message so the user lands inside a running pipeline.
  //
  // Stage B of plugin-driven-flow-plan: the rail can stamp a
  // `projectKind` on the payload so the created project records the
  // chosen surface (image / video / audio, etc.). Free-form Home
  // submits now arrive with the hidden od-default router plugin and
  // projectKind='other', so the agent infers the task type and asks only
  // when the brief cannot be routed reliably.
  async function handlePluginLoopSubmit(payload: PluginLoopSubmit) {
    const createInput = pluginLoopCreateInput(payload);
    const handoff = onBeginProjectCreation(createInput);
    try {
      return await Promise.resolve(onCreateProject({
        ...createInput,
        optimisticProjectId: handoff.projectId,
      }));
    } catch (error) {
      if (error instanceof ProjectCreateError) {
        handoff.rollback({ notice: error.message });
        return false;
      }
      throw error;
    }
  }

  /**
   * The create request a Home composer send turns into. Pure: it reads only
   * the payload, so it can be computed before the optimistic hand-off and
   * reused by the create that follows the admission check.
   */
  function pluginLoopCreateInput(payload: PluginLoopSubmit): EntryCreateProjectInput {
    const { name, nameSource } = homeCreateProjectName({
      userName: payload.projectName,
      pluginTitle: payload.pluginTitle,
      prompt: payload.prompt,
      firstAttachmentName: payload.attachments?.[0]?.name ?? '',
    });
    const linkedDirs = Array.from(
      new Set(
        [
          ...(payload.workingDir ? [payload.workingDir] : []),
          ...(payload.linkedDirs ?? []),
        ].map((dir) => dir.trim()).filter(Boolean),
      ),
    );
    const metadata: ProjectMetadata = {
      ...(payload.projectMetadata ?? {}),
      kind: payload.projectKind ?? payload.projectMetadata?.kind ?? 'prototype',
      nameSource,
      ...(payload.contextPlugins && payload.contextPlugins.length > 0
        ? { contextPlugins: payload.contextPlugins }
        : {}),
      // The Home working-directory picker grants the agent read-only
      // awareness of a local folder (via `--add-dir`), it does NOT import
      // that folder into Design Files. So the picked path becomes the new
      // project's `linkedDirs` rather than its `baseDir`/`userWorkingDir`:
      // Design Files stays the managed `.od/projects/<id>` artifact store,
      // independent of the user's local files.
      ...(linkedDirs.length > 0 ? { linkedDirs } : {}),
      ...(payload.examplePromptContext ? {
        examplePrompt: true,
        examplePromptTitle: payload.examplePromptContext.title,
        examplePromptBrief: payload.examplePromptContext.brief,
      } : {}),
    };
    const strategyRoutingFields = entryStrategyRoutingFields(payload, metadata);
    return {
      name,
      ...strategyRoutingFields,
      ...(strategyRoutingFields.skillId && payload.skillCatalogScope
        ? { skillCatalogScope: payload.skillCatalogScope }
        : {}),
      designSystemId: payload.designSystemId ?? null,
      ...(payload.designSystemCatalogScope
        ? { designSystemCatalogScope: payload.designSystemCatalogScope }
        : {}),
      metadata,
      pendingPrompt: payload.prompt,
      ...(payload.pluginId && !payload.pluginSelectionProvenance
        ? { pluginId: payload.pluginId }
        : {}),
      ...(payload.pluginSource && !payload.pluginSelectionProvenance
        ? { pluginSource: payload.pluginSource }
        : {}),
      ...(payload.pluginType && !payload.pluginSelectionProvenance
        ? { pluginType: payload.pluginType }
        : {}),
      ...(payload.appliedPluginSnapshotId && !payload.pluginSelectionProvenance
        ? { appliedPluginSnapshotId: payload.appliedPluginSnapshotId }
        : {}),
      ...(payload.initialRunContext ? { initialRunContext: payload.initialRunContext } : {}),
      ...(payload.conversationMode ? { conversationMode: payload.conversationMode } : {}),
      ...(payload.attachments && payload.attachments.length > 0
        ? { pendingFiles: payload.attachments }
        : {}),
      ...(payload.gitlab ? { gitlab: payload.gitlab } : {}),
      // No `userWorkingDirToken`: linkedDirs grant read-only `--add-dir`
      // access and are validated by the daemon at create time, so they do
      // not need the desktop main-process trust token that baseDir imports
      // require for write access.
      autoSendFirstMessage: true,
    };
  }

  /**
   * Re-read every workspace surface because onboarding just ended.
   *
   * Onboarding is where a signed-out user signs IN, so the workspace context
   * the shell resolved before it is stale by definition. Without this the rail
   * came back in its signed-out shape — no workspace switcher, no 草稿 / 全部项目
   * / Workspace 设置, and the stale signed-out callout still in
   * the bottom-left corner (#140) — until a focus or the 30s poll happened to
   * re-read it. The refresh helper keeps every workspace surface on one authority generation.
   *
   * EVERY exit from onboarding must call this. It used to live inline in
   * `finishOnboarding` only, so the "go build a design system" door left the
   * shell on the stale signed-out context.
   */
  function refreshWorkspaceSurfacesAfterOnboarding() {
    notifyWorkspaceContextRefresh();
    notifyTeamProjectsChanged();
  }

  function finishOnboarding() {
    onCompleteOnboarding();
    refreshWorkspaceSurfacesAfterOnboarding();
    changeView('home');
  }

  // #5517: the GitHub/Discord/X/mail badges and the settings chip leave the
  // rail footer. Socials live in the account menu, while settings stays
  // reachable through either the account menu or the signed-out rail item.

  // #5517 removes the entry top-bar settings cog: the nav-rail account menu owns
  // the settings entry (EntryNavRail onOpenSettings), so the top strip no longer
  // carries a redundant one.

  if (view === 'onboarding') {
    return (
      <div className="entry-shell entry-shell--no-header entry-shell--onboarding">
        <main className="entry-onboarding-modal" aria-label={t('settings.welcomeTitle')}>
          <OnboardingView
            config={config}
            agents={agents}
            agentsLoading={agentsLoading}
            onModeChange={onModeChange}
            onAgentChange={onAgentChange}
            onFinish={finishOnboarding}
            onOpenMyCredentials={() => onOpenSettings('account')}
          />
        </main>
      </div>
    );
  }

  const homeExecutionSwitcher = (
    <InlineModelSwitcher
      compact
      config={config}
      agents={agents}
      providerModelsCache={activeProviderModelsCache}
      onProviderModelsCacheChange={activeSetProviderModelsCache}
      daemonLive={daemonLive}
      onModeChange={onModeChange}
      onAgentChange={onAgentChange}
      onAgentModelChange={onAgentModelChange}
      onApiProtocolChange={onApiProtocolChange}
      onApiModelChange={onApiModelChange}
      onOpenSettings={onOpenSettings}
    />
  );

  // Everything a HomeView needs except which surface it is on. Home renders
  // one as the page; the community view docks a second at its bottom, and both
  // must submit through the SAME handlers — a docked composer that created
  // projects down a second path would drift from Home's the first time either
  // changed.
  const homeViewProps = {
    projects,
    projectsLoading,
    designSystems,
    designSystemsLoading,
    defaultDesignSystemId,
    workspaceDefaultDesignSystemId: workspaceDefaultDesignSystem.designSystemId,
    onSubmit: handlePluginLoopSubmit,
    onOpenProject,
    // The Add menu's "Add plugin" row lands on the plugins page.
    onBrowseRegistry: () => changeView('plugins'),
    onOpenNewProject: (tab: 'template') => {
      openNewProject(tab);
    },
    onStartBlankProject: startBlankProjectFromRail,
    projectOwnerMemberIds: teamProjectOwnerMemberIds,
    skills,
    skillsLoading,
    promptTemplates,
  };

  return (
    <div className="entry-shell entry-shell--no-header">
      <div
        className={`entry${railOpen ? ' entry--rail-open' : ''}`}
        // The team/local shell is a labeled Manus-style rail, so widen the rail
        // track (the base 56px icon-rail clips the labels + team affordances).
        style={{ ['--entry-rail-width' as string]: '236px' }}
      >
        <EntryNavRail
          view={view}
          onViewChange={changeView}
          onNewProject={() => {
            trackHomeNavClick(analytics.track, {
              page_name: 'home',
              area: 'nav',
              element: 'new_project_plus',
            });
            openNewProject();
          }}
          onOpenSearch={() => setProjectSearchOpen(true)}
          open={railOpen}
          context={railWorkspaceContext}
          onOpenSettings={onOpenSettings}
          onInvite={() => changeView('members')}
          // A loading or unavailable workspace read is not proof of sign-out.
          // Keep the account slot neutral until workspace authority resolves;
          // only a successful null context (or known local sign-out) may show
          // the sign-in card.
          footerNotice={accountFooterNotice}
          /* Same catalog and same opener the 全部项目 grid uses below, so the
             rail's 最近浏览过 list and that view's 最近浏览过 tab are two views of
             ONE list rather than two sorts of two lists. */
          // 最近项目 lists this workspace only: a team workspace never shows
          // an unbound draft, which belongs to the personal workspace.
          recentProjects={railRecentProjects}
          onOpenRecentProject={handleOpenAllProjects}
          /* Same handlers the projects grid drives its own row menu with, so a
             rename or a delete from the rail lands in exactly one place. */
          onRenameRecentProject={onRenameProject}
          onDeleteRecentProject={onDeleteProject}
          onDuplicateRecentProject={onDuplicateProject}
          /* And the same shared-state answer + optimistic markers the grids
             get, so 转入团队空间 from the rail updates every list at once. */
          isSharedRecentProject={isSharedProject}
          recentProjectOwnerMemberIds={teamProjectOwnerMemberIds}
          onRecentProjectShared={markProjectShared}
          onRecentProjectShareFailed={markProjectShareFailed}
          onMoveRecentProjectViaSheet={onMoveToTeamViaSheet}
        />
        {projectSearchOpen ? (
          <ProjectSearchModal
            // Search spans personal drafts plus the shared workspace catalog.
            // The pull-first handler still opens not-yet-local shared projects.
            projects={projectSearchProjects}
            workspaceContext={workspaceContext}
            onOpenProject={handleOpenAllProjects}
            onClose={() => setProjectSearchOpen(false)}
          />
        ) : null}
        <main className="entry-main entry-main--scroll" ref={entryMainScrollRef}>
          {/* #5517: no entry topbar. The rail toggle is the pinned Home tab in
              the workspace tabs bar (entryRailBridge), the updater popup host
              lives in the rail footer, and everything below is fixed-position
              or portalled so it occupies no layout space here. */}
          <WhatsNewPopup active={view === 'home'} />
          <div
            className={[
              'entry-main__inner',
              view === 'home' ? '' : 'entry-main__inner--wide',
            ].filter(Boolean).join(' ')}
          >
            <div className="entry-main__view-home" data-testid="entry-view-home" data-active={view === 'home' ? 'true' : 'false'} {...inactiveViewProps(view === 'home')}>
              <WorkspaceHome
                active={view === 'home'}
                workspaceContext={workspaceContext}
                projects={projectSearchProjects}
                projectsLoading={projectsLoading}
                designSystems={designSystems}
                onOpenProject={async (projectId, conversationId) => {
                  const opened = await handleOpenAllProjects(projectId);
                  // A running row opens the conversation that is running.
                  if (opened && conversationId) {
                    navigate(
                      { kind: 'project', projectId, conversationId, fileName: null },
                      { replace: true },
                    );
                  }
                }}
                onViewAll={() => changeView('drafts')}
                composerOpen={homeComposerOpen}
                onComposerOpenChange={setHomeComposerOpen}
                workspaceDefaultDesignSystem={workspaceDefaultDesignSystem}
                onSetWorkspaceDefaultDesignSystem={(designSystemId) =>
                  workspaceContext?.workspaceId
                    ? setWorkspaceDefaultDesignSystem(workspaceContext.workspaceId, designSystemId)
                    : undefined}
                composer={(
                  <HomeView
                    {...homeViewProps}
                    isActive={view === 'home'}
                    /* Home is the one composer in the shell and consumes the page
                       handoff. The community view used to dock a second HomeView
                       (`variant="dock"`) with a handoff of its own; that mount
                       was taken out (OPEND-2793) until phase three gives it a
                       template-bound shape. */
                    promptHandoff={homePromptHandoff}
                    executionSwitcher={view === 'home' ? homeExecutionSwitcher : undefined}
                  />
                )}
              />
            </div>
            <div data-testid="entry-view-projects" data-active={view === 'projects' ? 'true' : 'false'} {...inactiveViewProps(view === 'projects')}>
              {projectsLoading || skillsLoading || designSystemsLoading ? (
                <CenteredLoader label={t('common.loading')} />
              ) : (
                <div className="entry-section">
                  <header className="entry-section__head">
                    <h1 className="entry-section__title">{t('entry.navProjects')}</h1>
                  </header>
                  <DesignsTab
                    projects={projects}
                    skills={skills}
                    designSystems={designSystems}
                    onOpen={onOpenProject}
                    onOpenLiveArtifact={onOpenLiveArtifact}
                    onDelete={onDeleteProject}
                    onDuplicate={onDuplicateProject}
                    onRename={onRenameProject}
                    onRefresh={onProjectsRefresh}
                    isActive={view === 'projects'}
                    onNewProject={() => {
                      openNewProject();
                    }}
                  />
                </div>
              )}
            </div>
            <div data-testid="entry-view-tasks" data-active={view === 'tasks' ? 'true' : 'false'} {...inactiveViewProps(view === 'tasks')}>
              <TasksView
                skills={skills}
                designTemplates={designTemplates}
                isActive={view === 'tasks'}
              />
            </div>
            <div data-testid="entry-view-plugins" data-active={view === 'plugins' ? 'true' : 'false'} {...inactiveViewProps(view === 'plugins')}>
              <ExtensionsMarketplace
                isActive={view === 'plugins'}
                onCreatePlugin={startPluginAuthoring}
                onUsePlugin={usePluginFromLibrary}
                onUseSkill={useSkillFromLibrary}
              />
            </div>
            <div data-testid="entry-view-design-systems" data-active={view === 'design-systems' ? 'true' : 'false'} {...inactiveViewProps(view === 'design-systems')}>
              {designSystemsLoading ? (
                <div className="entry-section">
                  <DesignSystemsTab
                    isActive={view === 'design-systems'}
                    loading
                    systems={[]}
                    templates={templates}
                    selectedId={defaultDesignSystemId}
                    onSelect={onChangeDefaultDesignSystem}
                    onCreate={onCreateDesignSystem}
                    onOpenSystem={onOpenDesignSystem}
                    onSystemsRefresh={onDesignSystemsRefresh}
                  />
                </div>
              ) : (
                <div className="entry-section">
                  <DesignSystemsTab
                    isActive={view === 'design-systems'}
                    systems={designSystems}
                    templates={templates}
                    selectedId={defaultDesignSystemId}
                    onSelect={onChangeDefaultDesignSystem}
                    onCreate={onCreateDesignSystem}
                    onOpenSystem={onOpenDesignSystem}
                    onSystemsRefresh={onDesignSystemsRefresh}
                  />
                </div>
              )}
            </div>
            {LIBRARY_UI_VISIBLE ? (
              <div data-testid="entry-view-library" data-active={view === 'library' ? 'true' : 'false'} {...inactiveViewProps(view === 'library')}>
                <LibrarySection
                  active={view === 'library'}
                  onOpenProject={(projectId, fileName) =>
                    navigate({ kind: 'project', projectId, conversationId: null, fileName: fileName ?? null })
                  }
                />
              </div>
            ) : null}
            <div data-testid="entry-view-brands" data-active={view === 'brands' ? 'true' : 'false'} {...inactiveViewProps(view === 'brands')}>
              <BrandsTab
                onApplyDesignSystem={onChangeDefaultDesignSystem}
                onOpenProject={onOpenProject}
                onDesignSystemsRefresh={onDesignSystemsRefresh}
              />
            </div>
            {view === 'integrations' ? (
              <IntegrationsView
                config={config}
                initialTab={integrationTab}
                onConfigPersist={onConfigPersist}
                onSkillsRefresh={onSkillsRefresh}
                onSkillsChanged={onSkillsChanged}
              />
            ) : null}
            {view === 'community' ? (
              <CommunityView
                onRemixTemplate={({ templateId, prompt }) => {
                  // Remix carries the template's PROJECT along, not just its
                  // prompt: duplicate the plugin's example artifact into a
                  // fresh project (the same daemon flow as the plugin
                  // gallery's 创建副本), seed the composer with the template
                  // prompt for review, then open it on the copied entry file.
                  // Templates without a duplicable artifact fall back to the
                  // old prompt-only project.
                  void (async () => {
                    const name =
                      summarizeProjectNameFromPrompt(prompt) || t('common.untitled');
                    try {
                      // One resolved authority for BOTH requests: the create
                      // binds the copied project to this workspace, and the
                      // seed patch is then authorized against that same
                      // binding. A headerless create is read by the daemon as a
                      // legacy caller and leaves the project bound to no
                      // workspace at all, which is what kept remixed projects
                      // out of the member's own 草稿 list.
                      const writeContext =
                        resolvedWorkspaceContextForWrite(workspaceContextState);
                      const result = await duplicatePluginAsProject(
                        templateId,
                        { name },
                        writeContext,
                      );
                      const seeded = await patchProject(
                        result.projectId,
                        { pendingPrompt: prompt },
                        writeContext,
                      );
                      if (!seeded) {
                        // The project itself exists and is bound — only the
                        // prompt seed was refused. Keep the user on it
                        // (retrying through the catch below would leave the
                        // copy orphaned and create a second, empty project)
                        // and surface the dropped seed instead of discarding
                        // it silently.
                        console.error('Community remix: could not seed the template prompt.');
                      }
                      await Promise.resolve(onOpenProject(result.projectId, result.relPath));
                    } catch {
                      await onCreateProject({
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
                  // Hands off to Home (OPEND-2793, product decision B): the
                  // community view no longer docks a composer at its foot —
                  // that bar had no relation to the gallery, the filters or
                  // the card under it, and phase three will bring it back in
                  // a template-bound shape. Same seed + binding pair the
                  // standalone /community route in App.tsx uses, so Use
                  // lands the prompt AND the plugin driver in Home's composer.
                  seedHomeComposerPrompt(target.prompt);
                  setHomePromptHandoff(createPluginUseHandoff(Date.now(), target.templateId, {
                    action: 'use',
                    chipId: target.chipId,
                    projectKind: target.projectKind,
                  }));
                  changeView('home');
                }}
                // The gallery card's full details modal routes Use through the
                // same Home hand-off the plugin library uses, so the plugin
                // becomes the composer's active driver instead of only seeding
                // prompt text.
                onUsePlugin={(record, action, target) => {
                  usePluginFromLibrary(record, action, {
                    chipId: target.chipId,
                    projectKind: target.projectKind,
                  });
                }}
              />
            ) : null}
            {/* Team destinations — the entry shell owns the nav frame only; each
                view is provided by another lane (B = members/board, D = team
                project spaces / workspace settings), rendered as a placeholder
                until those land. */}
            {view === 'drafts' || view === 'all-projects' ? (
              // 全部项目 (OPEND-3108): ONE catalog — the same list the rail's
              // 最近浏览过 shows — split by the strip's 最近浏览过 / 个人项目 /
              // 团队项目 tabs. The legacy `all-projects` view (the
              // `/all-projects` deep link) is this page opened on its 团队项目
              // tab.
              projectsLoading ? (
                <div className="entry-section">
                  <CenteredLoader label={t('common.loading')} />
                </div>
              ) : projectSearchProjects.length === 0 ? (
                <EntryBlankState
                  heading={t('entry.navDrafts')}
                  description={t('entry.blankDraftsDescription')}
                  actionLabel={t('entry.blankCreate')}
                  onCreate={() => startBlankProjectFromRail()}
                />
              ) : (
                <div className="entry-section">
                  <RecentProjectsStrip
                    projects={projectSearchProjects}
                    designSystems={designSystems}
                    limit={1000}
                    heading={t('entry.navDrafts')}
                    space="drafts"
                    collection={projectsCollection}
                    onCollectionChange={setProjectsCollection}
                    isSharedProject={isSharedProject}
                    onProjectShared={markProjectShared}
                    onProjectShareFailed={markProjectShareFailed}
                    onProjectUnshared={markProjectUnshared}
                    projectOwnerMemberIds={teamProjectOwnerMemberIds}
                    onOpen={handleOpenAllProjects}
                    onViewAll={() => {}}
                    onDelete={onDeleteProject}
                    onDuplicate={onDuplicateProject}
                    onRename={onRenameProject}
                    onMoveToTeamViaSheet={onMoveToTeamViaSheet}
                    canManageProjectCollection={workspaceContext?.permissions.canShareProjects === true}
                  />
                </div>
              )
            ) : null}
            {view === 'members' ? (
              <TeamSlotPlaceholder icon="users" title={t('entry.navMembers')} />
            ) : null}
            {view === 'board' ? (
              <TeamSlotPlaceholder icon="kanban" title={t('entry.navBoard')} />
            ) : null}
            {view === 'workspace-settings' ? (
              <TeamSlotPlaceholder icon="settings" title={t('entry.navWorkspaceSettings')} />
            ) : null}
          </div>
        </main>
      </div>
      <NewProjectModal
        open={newProjectOpen}
        initialTab={newProjectInitialTab}
        skills={skills}
        designTemplates={designTemplates}
        designSystems={designSystems}
        defaultDesignSystemId={defaultDesignSystemId}
        templates={templates}
        {...(onDeleteTemplate ? { onDeleteTemplate } : {})}
        promptTemplates={promptTemplates}
        mediaProviders={config.mediaProviders}
        loading={skillsLoading}
        onCreate={handleCreate}
        onImportClaudeDesign={onImportClaudeDesign}
        {...(onImportFolder ? { onImportFolder } : {})}
        {...(onImportFolderResponse ? { onImportFolderResponse } : {})}
        onClose={() => setNewProjectOpen(false)}
      />
    </div>
  );
}

/**
 * The second model source depends on the deployment. Single-user keeps BYOK
 * (an endpoint + key stored on this machine). A multi-user daemon has no
 * client-held keys (`BYOK_CLIENT_KEY_REFUSED`): keys live in My credentials,
 * so the second option finishes onboarding on the local runtime and opens
 * Settings → Account & keys instead.
 */
type OnboardingModelSource = 'local' | 'byok' | 'credentials';

export function OnboardingView({
  config,
  agents,
  agentsLoading = false,
  onModeChange,
  onAgentChange,
  onFinish,
  onOpenMyCredentials,
}: {
  config: AppConfig;
  agents: AgentInfo[];
  agentsLoading?: boolean;
  onModeChange: (mode: ExecMode) => void;
  onAgentChange: (id: string) => void;
  onFinish: () => void;
  onOpenMyCredentials: () => void;
}) {
  const t = useT();
  const multiUser = useAuthSession().me?.mode === 'multi-user';
  const secondSource: OnboardingModelSource = multiUser ? 'credentials' : 'byok';
  const [selected, setModelSource] = useState<OnboardingModelSource>('local');
  // A session that resolves to multi-user after a pick still lands on a valid option.
  const modelSource: OnboardingModelSource = selected === 'local' ? 'local' : secondSource;
  const optionRefs = useRef<Record<OnboardingModelSource, HTMLButtonElement | null>>({
    local: null,
    byok: null,
    credentials: null,
  });

  function selectSource(source: OnboardingModelSource): void {
    setModelSource(source);
    optionRefs.current[source]?.focus();
  }

  function handleSourceKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    source: OnboardingModelSource,
  ): void {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    selectSource(source === 'local' ? secondSource : 'local');
  }

  function finishOnLocalRuntime(): void {
    onModeChange('daemon');
    const selectedAgent = agents.find((agent) => agent.id === config.agentId && agent.available);
    const fallbackAgent = selectedAgent ?? agents.find((agent) => agent.available);
    if (fallbackAgent && fallbackAgent.id !== config.agentId) onAgentChange(fallbackAgent.id);
    onFinish();
  }

  function finish(): void {
    if (modelSource === 'byok') {
      onModeChange('api');
      onFinish();
      return;
    }
    finishOnLocalRuntime();
    if (modelSource === 'credentials') onOpenMyCredentials();
  }

  return (
    <section
      className="onboarding-view onboarding-view--runtime"
      aria-label={t('settings.onboardingExecutionTitle')}
    >
      <div className={`onboarding-runtime__pane ${onboardingSourceStyles.pane}`}>
        <div className={`onboarding-runtime__center ${onboardingSourceStyles.center}`}>
          <h1 className="onboarding-runtime__title">
            {t('settings.onboardingExecutionTitle')}
          </h1>
          <p className="onboarding-runtime__body">
            {t('settings.onboardingExecutionBody')}
          </p>
          <div
            className={onboardingSourceStyles.options}
            role="radiogroup"
            aria-label={t('settings.onboardingExecutionTitle')}
          >
            <Button
              ref={(node) => { optionRefs.current.local = node; }}
              variant="subtle"
              role="radio"
              aria-checked={modelSource === 'local'}
              tabIndex={modelSource === 'local' ? 0 : -1}
              className={`${onboardingSourceStyles.option} ${
                modelSource === 'local' ? onboardingSourceStyles.optionActive : ''
              }`}
              onClick={() => setModelSource('local')}
              onKeyDown={(event) => handleSourceKeyDown(event, 'local')}
            >
              <span className={onboardingSourceStyles.optionIcon}>
                <Icon name="robot" size={17} />
              </span>
              <span className={onboardingSourceStyles.optionCopy}>
                <strong className={onboardingSourceStyles.optionTitle}>
                  {t('settings.onboardingLocalTitle')}
                </strong>
                <span className={onboardingSourceStyles.optionBody}>
                  {t('settings.onboardingLocalBody')}
                </span>
              </span>
              <span className={onboardingSourceStyles.radio} aria-hidden="true" />
            </Button>
            <Button
              ref={(node) => { optionRefs.current[secondSource] = node; }}
              variant="subtle"
              role="radio"
              aria-checked={modelSource === secondSource}
              tabIndex={modelSource === secondSource ? 0 : -1}
              className={`${onboardingSourceStyles.option} ${
                modelSource === secondSource ? onboardingSourceStyles.optionActive : ''
              }`}
              data-testid={`onboarding-source-${secondSource}`}
              onClick={() => setModelSource(secondSource)}
              onKeyDown={(event) => handleSourceKeyDown(event, secondSource)}
            >
              <span className={onboardingSourceStyles.optionIcon}>
                <Icon name="key" size={17} />
              </span>
              <span className={onboardingSourceStyles.optionCopy}>
                <strong className={onboardingSourceStyles.optionTitle}>
                  {t(multiUser ? 'settings.onboardingCredentialsTitle' : 'settings.onboardingByokTitle')}
                </strong>
                <span className={onboardingSourceStyles.optionBody}>
                  {t(multiUser ? 'settings.onboardingCredentialsBody' : 'settings.onboardingByokBody')}
                </span>
              </span>
              <span className={onboardingSourceStyles.radio} aria-hidden="true" />
            </Button>
          </div>
          <button
            type="button"
            className="onboarding-runtime__primary"
            onClick={finish}
            disabled={modelSource !== 'byok' && agentsLoading}
          >
            {t(modelSource === 'credentials' ? 'settings.onboardingCredentialsAction' : 'settings.onboardingContinue')}
          </button>
        </div>
        <footer className="onboarding-runtime__footer">
          <LanguageMenu placement="up" align="start" />
          <span>Design Loom · {t('settings.onboardingRights')}</span>
        </footer>
      </div>
      <div className="onboarding-runtime__art" aria-hidden="true">
        <img src="/onboarding/onboarding-runtime-art.webp" alt="" />
      </div>
    </section>
  );
}

function OnboardingCliSetupPanel({
  agents,
  daemonLive,
  selectedAgentId,
  selectedAgent,
  selectedModel,
  modelOptions,
  scanStatus,
  onRefresh,
  onSelectAgent,
  onSelectModel,
  testState,
  canTest,
  onTest,
}: {
  agents: AgentInfo[];
  daemonLive: boolean;
  selectedAgentId: string | null;
  selectedAgent: AgentInfo | null;
  selectedModel: string;
  modelOptions: Array<{ value: string; label: string }>;
  scanStatus: 'idle' | 'scanning' | 'done';
  onRefresh: () => void;
  onSelectAgent: (agentId: string) => void;
  onSelectModel: (model: string) => void;
  testState: OnboardingRuntimeTestState;
  canTest: boolean;
  onTest: () => void;
}) {
  const t = useT();
  const scanning = scanStatus === 'scanning';
  const running = testState.status === 'running';
  const showEmpty = scanStatus === 'done' && agents.length === 0;
  return (
    <div className="onboarding-view__setup-panel">
      <div className="onboarding-view__setup-head">
        <div>
          <strong>{t('settings.localCli')}</strong>
          <p>{daemonLive ? t('settings.codeAgentHint') : t('settings.modeDaemonOffline')}</p>
        </div>
        <div className="onboarding-view__setup-head-actions">
          <button
            type="button"
            className={`onboarding-view__mini-button${scanning ? ' is-loading' : ''}`}
            onClick={onRefresh}
            disabled={scanning}
          >
            {scanning ? t('settings.rescanRunning') : t('settings.rescan')}
          </button>
          <button
            type="button"
            className={`onboarding-view__mini-button${running ? ' is-loading' : ''}`}
            onClick={onTest}
            disabled={running || !canTest}
            title={t('settings.testTitle')}
          >
            {running ? t('settings.testRunning') : t('settings.test')}
          </button>
        </div>
      </div>
      {scanning ? (
        <div className="onboarding-view__scan-copy" role="status">
          <p className="onboarding-view__scan-status">
            <Icon name="spinner" size={13} className="icon-spin" />
            <span>{t('settings.rescanRunning')}</span>
          </p>
          <p className="onboarding-view__scan-hint">
            {t('settings.onboardingCliScanHint')}
          </p>
        </div>
      ) : null}
      {agents.length > 0 ? (
        <div className="onboarding-view__agent-strip">
          {agents.map((agent, index) => (
            <button
              key={agent.id}
              type="button"
              className={`onboarding-view__agent-chip${
                selectedAgentId === agent.id ? ' is-selected' : ''
              }`}
              style={{ animationDelay: `${index * 45}ms` }}
              onClick={() => onSelectAgent(agent.id)}
              aria-pressed={selectedAgentId === agent.id}
            >
              <AgentIcon id={agent.id} size={22} />
              <span>
                <strong>{agent.name}</strong>
                <small>
                  {agent.available
                    ? agent.version ?? t('common.installed')
                    : t('settings.dshSetupRequired')}
                </small>
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {showEmpty ? (
        <div className="onboarding-view__empty-slice">
          {t('settings.noAgentsDetected')}
        </div>
      ) : null}
      {selectedAgent && modelOptions.length > 0 ? (
        <OnboardingDropdown
          label={`${t('settings.modelPicker')} · ${selectedAgent.name}`}
          placeholder={t('settings.modelSourceFallback')}
          value={selectedModel}
          options={modelOptions}
          onChange={onSelectModel}
          searchable
          searchPlaceholder={t('newproj.modelSearch')}
        />
      ) : null}
      {testState.status === 'running' ? (
        <p className="onboarding-view__test-status is-running" role="status">
          {t('settings.testRunning')}
        </p>
      ) : testState.status === 'done' ? (
        <p
          className={`onboarding-view__test-status is-${onboardingTestVariant(
            testState.result,
          )}`}
          role={testState.result.ok ? 'status' : 'alert'}
        >
          {renderOnboardingAgentTestMessage(
            t,
            testState.result,
            selectedAgent?.name ?? '',
          )}
        </p>
      ) : null}
    </div>
  );
}

function OnboardingByokSetupPanel({
  apiProtocol,
  apiKey,
  baseUrl,
  model,
  selectedProvider,
  providerOptions,
  apiKeyVisible,
  onToggleApiKey,
  onProtocolChange,
  onProviderChange,
  onApiKeyChange,
  onModelChange,
  onBaseUrlChange,
  modelOptions,
  testState,
  canTest,
  onTest,
  modelsState,
  canFetchModels,
  onFetchModels,
}: {
  apiProtocol: ApiProtocol;
  apiKey: string;
  baseUrl: string;
  model: string;
  selectedProvider: KnownProvider | null;
  providerOptions: Array<{ value: string; label: string }>;
  modelOptions: Array<{ value: string; label: string }>;
  apiKeyVisible: boolean;
  onToggleApiKey: () => void;
  onProtocolChange: (protocol: ApiProtocol) => void;
  onProviderChange: (baseUrl: string) => void;
  onApiKeyChange: (apiKey: string) => void;
  onModelChange: (model: string) => void;
  onBaseUrlChange: (baseUrl: string) => void;
  testState:
    | { status: 'idle' }
    | { status: 'running'; inputKey: string }
    | { status: 'done'; inputKey: string; result: ConnectionTestResponse };
  canTest: boolean;
  onTest: () => void;
  modelsState:
    | { status: 'idle' }
    | { status: 'running'; inputKey: string }
    | { status: 'done'; inputKey: string; result: ProviderModelsResponse };
  canFetchModels: boolean;
  onFetchModels: () => void;
}) {
  const t = useT();
  const running = testState.status === 'running';
  const fetchingModels = modelsState.status === 'running';
  const useDeploymentInput = apiProtocol === 'azure';
  return (
    <div className="onboarding-view__setup-panel">
      <div className="onboarding-view__setup-head">
        <div>
          <strong>{t('settings.modeApiMeta')}</strong>
          <p>{t('settings.modeApi')}</p>
        </div>
        <div className="onboarding-view__setup-head-actions">
          <button
            type="button"
            className={`onboarding-view__mini-button${fetchingModels ? ' is-loading' : ''}`}
            onClick={onFetchModels}
            disabled={fetchingModels || !canFetchModels}
            title={t('settings.fetchModelsTitle')}
          >
            {fetchingModels ? t('settings.fetchModelsRunning') : t('settings.fetchModels')}
          </button>
          <button
            type="button"
            className={`onboarding-view__mini-button${running ? ' is-loading' : ''}`}
            onClick={onTest}
            disabled={running || !canTest}
            title={t('settings.testTitle')}
          >
            {running ? t('settings.testRunning') : t('settings.test')}
          </button>
        </div>
      </div>
      <div
        className="onboarding-view__protocol-strip"
        role="tablist"
        aria-label={t('settings.protocolAria')}
      >
        {API_PROTOCOL_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={apiProtocol === tab.id}
            className={apiProtocol === tab.id ? 'is-selected' : ''}
            onClick={() => onProtocolChange(tab.id)}
          >
            {tab.title}
          </button>
        ))}
      </div>
      <OnboardingDropdown
        label={t('settings.quickFillProvider')}
        placeholder={t('settings.customProvider')}
        value={selectedProvider?.baseUrl ?? ''}
        options={providerOptions}
        onChange={onProviderChange}
        allowEmptyValue={apiProtocol === 'azure'}
        searchable
        searchPlaceholder={t('settings.quickFillProvider')}
      />
      <label className="onboarding-view__inline-field">
        <span>{t('settings.apiKey')}</span>
        <span className="onboarding-view__field-row">
          <input
            type={apiKeyVisible ? 'text' : 'password'}
            placeholder={API_KEY_PLACEHOLDERS[apiProtocol]}
            value={apiKey}
            onChange={(event) => onApiKeyChange(event.target.value)}
          />
          <button type="button" onClick={onToggleApiKey}>
            {apiKeyVisible ? t('settings.hide') : t('settings.show')}
          </button>
        </span>
      </label>
      <div className="onboarding-view__compact-fields">
        <label className="onboarding-view__inline-field">
          <span>{t('settings.baseUrl')}</span>
          <input
            type="url"
            inputMode="url"
            value={baseUrl}
            placeholder={selectedProvider?.baseUrl ?? 'https://api.anthropic.com'}
            onChange={(event) => onBaseUrlChange(event.target.value)}
          />
        </label>
        {modelOptions.length > 0 && !useDeploymentInput ? (
          <OnboardingDropdown
            label={t('settings.model')}
            placeholder={defaultKnownProviderModel(selectedProvider) || 'claude-sonnet-4-5'}
            value={model}
            options={modelOptions}
            onChange={onModelChange}
            placement="top"
            searchable
            searchPlaceholder={t('newproj.modelSearch')}
          />
        ) : (
          <label className="onboarding-view__inline-field">
            <span>
              {useDeploymentInput
                ? t('settings.azureDeploymentModel')
                : t('settings.model')}
            </span>
            <input
              type="text"
              value={model}
              placeholder={
                useDeploymentInput
                  ? t('settings.azureDeploymentModel')
                  : defaultKnownProviderModel(selectedProvider) || 'claude-sonnet-4-5'
              }
              onChange={(event) => onModelChange(event.target.value.trim())}
            />
          </label>
        )}
      </div>
      {modelsState.status === 'running' ? (
        <p className="onboarding-view__test-status is-running" role="status">
          {t('settings.fetchModelsRunning')}
        </p>
      ) : modelsState.status === 'done' ? (
        <p
          className={`onboarding-view__test-status is-${onboardingProviderModelsVariant(
            modelsState.result,
          )}`}
          role={modelsState.result.ok ? 'status' : 'alert'}
        >
          {renderOnboardingProviderModelsMessage(t, modelsState.result)}
        </p>
      ) : null}
      {testState.status === 'running' ? (
        <p className="onboarding-view__test-status is-running" role="status">
          {t('settings.testRunning')}
        </p>
      ) : testState.status === 'done' ? (
        <p
          className={`onboarding-view__test-status is-${onboardingTestVariant(
            testState.result,
          )}`}
          role={testState.result.ok ? 'status' : 'alert'}
        >
          {renderOnboardingProviderTestMessage(t, testState.result, model)}
        </p>
      ) : null}
    </div>
  );
}

function onboardingTestVariant(
  result: ConnectionTestResponse,
): 'success' | 'warn' | 'error' {
  if (result.ok) return 'success';
  if (result.kind === 'rate_limited') return 'warn';
  return 'error';
}

function onboardingProviderModelsVariant(
  result: ProviderModelsResponse,
): 'success' | 'warn' | 'error' {
  if (result.ok) return 'success';
  if (result.kind === 'rate_limited' || result.kind === 'no_models') return 'warn';
  return 'error';
}

function isLikelyHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function mergeOnboardingProviderModelOptions(
  fetchedModels: readonly ProviderModelOption[],
  suggestedModelIds: readonly string[],
  currentModel: string,
): ProviderModelOption[] {
  const seen = new Set<string>();
  const out: ProviderModelOption[] = [];
  const add = (model: ProviderModelOption) => {
    const id = model.id.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, label: model.label.trim() || id });
  };
  for (const model of fetchedModels) add(model);
  for (const id of suggestedModelIds) add({ id, label: id });
  if (currentModel.trim()) add({ id: currentModel.trim(), label: currentModel.trim() });
  return out;
}

function onboardingProviderModelLabel(model: ProviderModelOption): string {
  return model.label && model.label !== model.id
    ? `${model.label} (${model.id})`
    : model.id;
}

function renderOnboardingProviderTestMessage(
  t: ReturnType<typeof useT>,
  result: ConnectionTestResponse,
  fallbackModel: string,
): string {
  const ms = Math.max(0, Math.round(result.latencyMs));
  const sample = result.sample ?? '';
  const testedModel = result.model ?? fallbackModel;
  if (result.ok) {
    const baseMessage = t('settings.testSuccessApi', { ms, sample });
    return result.detail ? `${baseMessage} ${result.detail}` : baseMessage;
  }
  switch (result.kind) {
    case 'auth_failed':
      return t('settings.testAuthFailed');
    case 'forbidden':
      return t('settings.testForbidden');
    case 'not_found_model':
      return t('settings.testNotFoundModel', { model: testedModel });
    case 'invalid_model_id':
      return t('settings.testInvalidModelId', { model: testedModel });
    case 'invalid_base_url':
      return t('settings.testInvalidBaseUrl');
    case 'rate_limited':
      return t('settings.testRateLimited');
    case 'upstream_unavailable': {
      const baseMessage = t('settings.testUpstream', {
        status: result.status ?? 0,
      });
      return result.detail ? `${baseMessage} ${result.detail}` : baseMessage;
    }
    case 'timeout':
      return t('settings.testTimeout', { ms });
    default:
      return t('settings.testUnknown', { detail: result.detail ?? '' });
  }
}

function renderOnboardingAgentTestMessage(
  t: ReturnType<typeof useT>,
  result: ConnectionTestResponse,
  fallbackAgentName: string,
): string {
  const ms = Math.max(0, Math.round(result.latencyMs));
  const sample = result.sample ?? '';
  const agentName = result.agentName ?? fallbackAgentName;
  if (result.ok) {
    const baseMessage = t('settings.testSuccessCli', { agentName, ms, sample });
    return result.detail ? `${baseMessage} ${result.detail}` : baseMessage;
  }
  switch (result.kind) {
    case 'agent_not_installed':
      return t('settings.testAgentMissing', { agentName });
    case 'agent_auth_required':
      return result.detail || 'Agent authentication is required.';
    case 'agent_spawn_failed':
      return t('settings.testAgentSpawn', {
        agentName,
        detail: result.detail ?? '',
      });
    case 'rate_limited':
      return t('settings.testRateLimited');
    case 'timeout':
      return t('settings.testTimeout', { ms });
    default:
      return t('settings.testUnknown', { detail: result.detail ?? '' });
  }
}

function renderOnboardingProviderModelsMessage(
  t: ReturnType<typeof useT>,
  result: ProviderModelsResponse,
): string {
  if (result.ok) {
    return t('settings.fetchModelsSuccess', {
      count: result.models?.length ?? 0,
    });
  }
  switch (result.kind) {
    case 'auth_failed':
      return t('settings.testAuthFailed');
    case 'forbidden':
      return t('settings.testForbidden');
    case 'invalid_base_url':
      return t('settings.testInvalidBaseUrl');
    case 'rate_limited':
      return t('settings.testRateLimited');
    case 'upstream_unavailable': {
      const baseMessage = t('settings.testUpstream', {
        status: result.status ?? 0,
      });
      return result.detail ? `${baseMessage} ${result.detail}` : baseMessage;
    }
    case 'timeout':
      return t('settings.testTimeout', {
        ms: Math.max(0, Math.round(result.latencyMs)),
      });
    case 'no_models':
      return t('settings.fetchModelsEmpty');
    case 'unsupported_protocol':
      return t('settings.fetchModelsUnsupported');
    default:
      return t('settings.fetchModelsFailed', { detail: result.detail ?? '' });
  }
}

function OnboardingPanelHeader({ title, body }: { title: string; body: string }) {
  return (
    <div className="onboarding-view__panel-head">
      <h2>{title}</h2>
      <p>{body}</p>
    </div>
  );
}

type OnboardingDropdownOption = {
  value: string;
  label: string;
  tag?: string;
  tagKind?: ModelCapabilityTag;
  meta?: string;
};

type OnboardingDropdownBaseProps = {
  label: string;
  placeholder: string;
  options: OnboardingDropdownOption[];
  placement?: 'bottom' | 'top';
  searchable?: boolean;
  searchPlaceholder?: string;
  sourceTone?: string;
  allowEmptyValue?: boolean;
};

type OnboardingDropdownProps =
  | (OnboardingDropdownBaseProps & {
      value: string;
      onChange: (value: string) => void;
      multiple?: false;
    })
  | (OnboardingDropdownBaseProps & {
      value: string[];
      onChange: (value: string[]) => void;
      multiple: true;
    });

export function OnboardingDropdown(props: OnboardingDropdownProps) {
  const t = useT();
  const {
    label,
    placeholder,
    value,
    options,
    placement = 'bottom',
    multiple = false,
    searchable = false,
    searchPlaceholder,
    sourceTone,
    allowEmptyValue = false,
  } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [resolvedPlacement, setResolvedPlacement] = useState(placement);
  const [menuMaxHeight, setMenuMaxHeight] = useState(240);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dropdownIdRef = useRef(`onboarding-dropdown-${Math.random().toString(36).slice(2)}`);
  const selectedValues = Array.isArray(value)
    ? value
    : value || allowEmptyValue
      ? [value]
      : [];
  const selectedOptions = options.filter((option) => selectedValues.includes(option.value));
  const selectedOption = selectedOptions[0];
  const hasValue = selectedOptions.length > 0;
  const selectedLabel = multiple
    ? selectedOptions.map((option) => option.label).join(', ')
    : selectedOption?.label;
  const selectedTag = multiple ? undefined : selectedOption?.tag;
  const selectedTagKind = multiple ? undefined : selectedOption?.tagKind;
  const selectedTagDescriptionId = selectedTag
    ? `${dropdownIdRef.current}-selected-tag`
    : undefined;
  const triggerLabel = selectedLabel || placeholder;
  const normalizedQuery = query.trim().toLowerCase();
  const visibleOptions =
    searchable && normalizedQuery
      ? options.filter((option) =>
          `${option.label} ${option.value}`.toLowerCase().includes(normalizedQuery),
        )
      : options;
  const emptyMessage = searchable ? t('homeHero.footer.noMatches') : t('settings.fetchModelsEmpty');

  useLayoutEffect(() => {
    if (!open) return;

    function measureMenu() {
      const root = rootRef.current;
      if (!root) return;

      const rect = root.getBoundingClientRect();
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 720;
      const spaceBelow = viewportHeight - rect.bottom;
      const spaceAbove = rect.top;
      const nextPlacement =
        placement === 'top' || (spaceBelow < 260 && spaceAbove > spaceBelow)
          ? 'top'
          : 'bottom';
      const availableSpace = nextPlacement === 'top' ? spaceAbove : spaceBelow;
      setResolvedPlacement(nextPlacement);
      setMenuMaxHeight(Math.max(48, Math.min(240, availableSpace - 16)));
    }

    measureMenu();
    window.addEventListener('resize', measureMenu);
    window.addEventListener('scroll', measureMenu, true);
    return () => {
      window.removeEventListener('resize', measureMenu);
      window.removeEventListener('scroll', measureMenu, true);
    };
  }, [open, placement, options.length]);

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    }

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setQuery('');
    }
  }, [open]);

  useEffect(() => {
    function handlePeerOpen(event: Event) {
      if ((event as CustomEvent<string>).detail !== dropdownIdRef.current) {
        setOpen(false);
      }
    }

    window.addEventListener(ONBOARDING_DROPDOWN_OPEN_EVENT, handlePeerOpen);
    return () => {
      window.removeEventListener(ONBOARDING_DROPDOWN_OPEN_EVENT, handlePeerOpen);
    };
  }, []);

  function toggleOpen() {
    setOpen((current) => {
      const nextOpen = !current;
      if (nextOpen) {
        window.dispatchEvent(
          new CustomEvent(ONBOARDING_DROPDOWN_OPEN_EVENT, {
            detail: dropdownIdRef.current,
          }),
        );
      }
      return nextOpen;
    });
  }

  return (
    <div
      className="onboarding-view__select-field"
      data-placement={resolvedPlacement}
      data-open={open || undefined}
      ref={rootRef}
    >
      <span
        className="onboarding-view__select-label"
        data-source-tone={sourceTone || undefined}
      >
        {label}
      </span>
      <button
        type="button"
        className={`onboarding-view__select-trigger${open ? ' is-open' : ''}${
          hasValue ? ' has-value' : ''
        }`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={triggerLabel}
        aria-describedby={selectedTagDescriptionId}
        title={triggerLabel}
        onClick={toggleOpen}
      >
        <span className="onboarding-view__select-trigger-value">
          <span>{triggerLabel}</span>
          {selectedTag ? (
            <span
              className="onboarding-view__select-badge"
              data-tag={selectedTagKind}
              id={selectedTagDescriptionId}
            >
              {selectedTag}
            </span>
          ) : null}
        </span>
        <Icon name="chevron-down" size={16} />
      </button>
      {open ? (
        <div
          className="onboarding-view__select-menu"
          data-searchable={searchable || undefined}
          style={{ '--onboarding-select-menu-max-height': `${menuMaxHeight}px` } as CSSProperties}
        >
          {searchable ? (
            <label
              className="onboarding-view__select-search"
              onClick={(event) => event.stopPropagation()}
            >
              <Icon name="search" size={14} />
              <input
                type="search"
                value={query}
                placeholder={searchPlaceholder || placeholder}
                aria-label={searchPlaceholder || label}
                autoFocus
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') {
                    event.stopPropagation();
                  }
                }}
              />
            </label>
          ) : null}
          <div
            className="onboarding-view__select-options"
            role="listbox"
            aria-label={label}
            aria-multiselectable={multiple || undefined}
          >
            {visibleOptions.map((option, index) => {
              const selected = selectedValues.includes(option.value);
              const optionId = `${dropdownIdRef.current}-option-${index}`;
              const optionLabelId = `${optionId}-label`;
              const optionMetaId = option.meta ? `${optionId}-meta` : undefined;
              const optionTagId = option.tag ? `${optionId}-tag` : undefined;
              const optionDescriptionIds = [optionMetaId, optionTagId]
                .filter(Boolean)
                .join(' ') || undefined;
              return (
                <button
                  key={option.value}
                  type="button"
                  className={`onboarding-view__select-option${selected ? ' is-selected' : ''}`}
                  role="option"
                  aria-selected={selected}
                  aria-labelledby={optionLabelId}
                  aria-describedby={optionDescriptionIds}
                  onClick={() => {
                    if (props.multiple) {
                      props.onChange(
                        selected
                          ? selectedValues.filter((selectedValue) => selectedValue !== option.value)
                          : [...selectedValues, option.value],
                      );
                      return;
                    }
                    props.onChange(option.value);
                    setOpen(false);
                  }}
                >
                  <span className="onboarding-view__select-option-content">
                    <span className="onboarding-view__select-option-copy">
                      <span id={optionLabelId}>{option.label}</span>
                      {option.meta ? (
                        <span
                          className="onboarding-view__select-option-meta"
                          id={optionMetaId}
                        >
                          {option.meta}
                        </span>
                      ) : null}
                    </span>
                    {option.tag ? (
                      <span
                        className="onboarding-view__select-badge"
                        data-tag={option.tagKind}
                        id={optionTagId}
                      >
                        {option.tag}
                      </span>
                    ) : null}
                  </span>
                  {selected ? <Icon name="check" size={15} /> : null}
                </button>
              );
            })}
            {visibleOptions.length === 0 ? (
              <div className="onboarding-view__select-empty">{emptyMessage}</div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
