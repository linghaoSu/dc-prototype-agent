import {
  CHAT_ATTACHMENTS_DIR,
  DESIGN_LOOM_PRODUCT,
  nextRequirementsVersion,
  renderWorkbenchSectionsToMarkdown,
  type DevTicketDto,
  type DraftCheckpointDto,
  type FeishuBotConfigDto,
  type FeishuNotificationDto,
  type ProjectFlowResponse,
  type UpdateFeishuBotConfigRequest,
  type RequirementSummary,
  type RequirementsConfirmResponse,
  type RequirementsStatusResponse,
  type Routine,
  type WorkbenchPinDto,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { Button } from '@open-design/components';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CheckSquare,
  Columns2,
  FileText,
  Monitor,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PenTool,
  Share2,
} from 'lucide-react';
import type { FeishuLinkStatus } from '@open-design/contracts';
import { currentWorkspaceAccountGeneration, useWorkspaceContext } from '../collab/useWorkspaceContext';
import { workspaceIdentityCacheKey, workspaceProjectHeaders } from '../collab/workspace-identity';
import { I18nProvider } from '../i18n';
import './workbench.css';
import {
  buildIntakeProposal,
  createCheckpoint,
  loadPersistedWorkbenchPrefs,
  matchSmartReferences,
  rollbackToCheckpoint,
  savePersistedWorkbenchPrefs,
  syncPrototypeDataFromSections,
  tr,
  validatePrdCompleteness,
  type CheckpointStore,
} from './checkpoint-store';
import {
  clearPersistedWorkbenchState,
  loadPersistedWorkbenchState,
  savePersistedWorkbenchState,
  type PersistedWorkbenchSnapshot,
} from './persistence';
import {
  mapDaemonAgentsToWorkbench,
  mapDaemonProjectsToWorkbench,
  runWorkbenchAiViaDaemon,
} from './daemon-bridge';
import {
  INITIAL_AGENTS,
  INITIAL_BOT_SETTINGS,
  INITIAL_COMMENTS,
  INITIAL_DEPARTMENTS,
  INITIAL_FEATURE_GROUPS,
  INITIAL_JOBS,
  INITIAL_MEMORIES,
  INITIAL_PINS,
  INITIAL_PROJECTS,
  INITIAL_REQUIREMENTS,
  INITIAL_RULES,
  INITIAL_SCREENS,
} from './seed';
import { buildWorkbenchPath, parseWorkbenchRoute } from './workbench-router';
import { readWorkbenchRequirementDraft, workbenchRequirementFromStatus } from './requirement-draft';
import { listLivePrototypeScreens, mapLivePin } from './project-prototypes';
import { useWorkbenchFeishuComments } from './use-feishu-comments';
import { sectionsFromMarkdown } from './requirement-draft';
import { splitSectionIntoSubblocks } from './components/subblocks';
import { useWorkbenchFig } from './views/useWorkbenchFig';
import { runFigConversation, figTarget, figReference } from './views/fig-conversation';
import { LivePrototypeStage } from './components/LivePrototypeStage';
import { LiveWorkbenchDesignSystems } from './components/LiveWorkbenchSettings';
import { WorkbenchShell, type WorkbenchBreadcrumb } from './components/WorkbenchShell';
import { ProductFeatureTree, ProjectPrototypeInventory, type FeatureTreeFilter } from './components/ProductFeatureTree';
import { DocumentStage, type PrdCheckKey } from './components/DocumentStage';
import { CompareStage } from './components/CompareStage';
import { LiveRequirementFeishuDrift } from './components/LiveRequirementFeishuDrift';
import { LiveRequirementConfirm } from './components/LiveRequirementConfirm';
import { FeishuProjectTargetPicker } from './components/FeishuProjectTargetPicker';
import {
  ReviewStage,
  type ConfirmLockPayload,
  type FeishuWarningInfo,
  type ReviewMissingCheckKey,
} from './components/ReviewStage';
import {
  PrototypeStage,
  type PrototypePlacePinPayload,
  type PrototypeRightActionPayload,
} from './components/PrototypeStage';
import { ContextPanel, type PendingPinDraft } from './components/ContextPanel';
import {
  buildProjectMemoryPromptContext,
  extractFeedbackLearningRule,
  fetchDisabledMemoryIds,
  loadDisabledMemoryIds,
  persistDisabledMemoryIds,
} from './components/feedback-learning';
import {
  emptyProjectRepoMapping,
  fetchProjectRepoMapping,
  persistProjectRepoMapping,
  loadProjectRepoMapping,
  resolveRepoForModule,
  type ProjectRepoMapping,
} from './components/project-repo-mapping';
import { computeRequirementSectionDiff } from './components/turn-diff';
import { WorkbenchDropdown } from './components/WorkbenchDropdown';
import { HandoffExportModal, ShareLinkModal, SketchEditorModal, type SketchSavePayload } from './components/WorkbenchTools';
import { LiveShareLinkModal } from './components/LiveShareLinkModal';
import { AutomationProposalReview } from './components/AutomationProposalReview';
import { WorkbenchHomeView, type WorkbenchComposerAttachment } from './views/WorkbenchHomeView';
import { ProjectOverviewView } from './views/ProjectOverviewView';
import {
  ConversationalIntakeView,
  type ConversationalIntakeConfirmPayload,
} from './views/ConversationalIntakeView';
import {
  AutomationView,
  MemoryView,
  SettingsView,
  type FeishuBotToggleConfig,
  type WorkbenchAgentConfig,
} from './views/SupportViews';
import {
  fetchFeishuGate,
  fetchProjectFeishuTarget,
  postRequirementComment,
  resolveRequirementComment,
  updateProjectFeishuTarget,
  writeRequirementFeishuDoc,
} from '../providers/feishu-workbench';
import { fetchFeishuLinkStatus } from '../providers/feishu';
import { useProjectFileEvents } from '../providers/project-events';
import { fetchProjectFlow, observeProjectFlow } from '../providers/project-flow';
import {
  alignPageWithRequirements,
  createWorkbenchCheckpoint,
  createWorkbenchFeatureGroup,
  createWorkbenchRequirement,
  fetchRequirementsVersion,
  fetchWorkbenchProjectPlan,
  fetchWorkbenchRequirementStatus,
  getWorkbenchRequirementConversation,
  loadWorkbenchCheckpoints,
  rollbackWorkbenchCheckpoint,
  saveWorkbenchRequirementDraft,
  updateWorkbenchFeatureGroup,
} from '../providers/requirements-doc';
import { fetchAuthMe } from '../providers/daemon';
import {
  createWorkbenchRoutine,
  deleteWorkbenchRoutine,
  loadWorkbenchRoutines,
  runWorkbenchRoutine,
  updateWorkbenchRoutine,
} from '../providers/workbench-automation';
import { fetchAgents, invalidateProjectFilesCache, prepareChatAttachmentFiles, uploadProjectFiles } from '../providers/registry';
import { createWorkbenchMemory, deleteWorkbenchMemory, loadWorkbenchMemories } from '../providers/workbench-memory';
import {
  createWorkbenchTicket,
  importWorkbenchIntake,
  loadWorkbenchFeishuBot,
  loadWorkbenchFeishuNotifications,
  loadWorkbenchTickets,
  notifyWorkbenchFeishuBot,
  updateWorkbenchFeishuBot,
  syncWorkbenchTicket,
} from '../providers/workbench-integrations';
import {
  createWorkbenchPin,
  deleteWorkbenchPin,
  loadWorkbenchPins,
  patchWorkbenchPin,
  replyWorkbenchPin,
} from '../providers/workbench-pins';
import {
  bootstrapProjectRoute,
  createProject,
  listMessages,
  saveMessage,
  listProjects,
} from '../state/projects';
import {
  buildFeishuBotNotification,
  createDevTicketFromDraft,
  draftDevTicketsForRequirement,
  syncDevTicketStatus,
} from './wave2-engines';
import {
  buildProjectUserFlowGraph,
  promotePatternToDesignSystem,
  runRequirementVerification,
} from './wave3-engines';
import type {
  AgentProviderId,
  AiChatMessage,
  AnnotationScopeFilter,
  AnnotationStatusFilter,
  AutomationRule,
  DepartmentInfo,
  DevTicketDraft,
  DraftCheckpoint,
  DevTicketItem,
  DevTicketProvider,
  DevTicketStatus,
  FeatureGroup,
  FeishuCommentItem,
  FeishuGateSummary,
  FeishuNotificationEvent,
  LayerPinAnnotation,
  LinkedHighlightState,
  LocalizedText,
  MemoryEntry,
  PendingJobItem,
  ProjectSummary,
  PromotedDesignComponent,
  PrototypeScreen,
  PrototypeUiState,
  RequirementItem,
  RequirementSection,
  ShareLinkConfig,
  SketchStyleOverride,
  SmartReferenceItem,
  VerificationCheckItem,
  VersionSelector,
  WorkbenchLocale,
  WorkbenchNotice,
  WorkbenchRoute,
  WorkbenchTheme,
} from './types';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const WorkbenchFigStage = lazy(() => import('./views/FigStudio').then(module => ({ default: module.ProjectPreview })));
const AccountSection = lazy(() =>
  import('../components/settings/account/AccountSection').then((module) => ({ default: module.AccountSection })),
);
const AccountMemory = lazy(() =>
  import('../components/MemorySection').then(({ MemorySection }) => ({ default: MemorySection })),
);

function mapWorkbenchCheckpoint(checkpoint: DraftCheckpointDto): DraftCheckpoint {
  return {
    id: checkpoint.id,
    projectId: checkpoint.projectId,
    reqId: checkpoint.reqId,
    label: checkpoint.label,
    createdAt: checkpoint.createdAt,
    sections: checkpoint.sectionsSnapshot,
    prototypeData: checkpoint.prototypeDataSnapshot,
    feishuSynced: checkpoint.feishuSynced,
    ...(checkpoint.rolledBack ? { rolledBack: true } : {}),
  };
}

function mapWorkbenchTicket(ticket: DevTicketDto): DevTicketItem {
  return {
    id: ticket.id,
    reqId: ticket.reqId,
    projectId: ticket.projectId,
    version: ticket.version,
    provider: ticket.provider,
    moduleTag: ticket.moduleTag,
    title: ticket.titleI18n ?? { zh: ticket.title, en: ticket.title },
    externalId: ticket.externalId,
    externalUrl: ticket.url ?? '',
    status: ticket.status,
    externalStatus: ticket.externalStatus,
    syncDirection: ticket.syncDirection,
    lastSyncedAt: ticket.syncedAt,
  };
}

function mapWorkbenchNotification(notification: FeishuNotificationDto): FeishuNotificationEvent {
  return {
    id: notification.id,
    channel: notification.eventType,
    title: notification.titleI18n ?? { zh: notification.title, en: notification.title },
    summary: notification.summaryI18n ?? { zh: notification.body, en: notification.body },
    status: notification.status,
    createdAt: notification.createdAt,
  };
}

function readInitialRoute(): WorkbenchRoute {
  if (typeof window === 'undefined') {
    return { page: 'workbench' };
  }
  return parseWorkbenchRoute(window.location.pathname, window.location.search);
}

function buildRuleSectionsFromPrompt(
  prompt: string,
  currentSections: RequirementSection[],
): {
  nextSections: RequirementSection[];
  added: number;
  updated: number;
  learnedRule?: string;
} {
  const nextSections = currentSections.map((s) => ({
    ...s,
    title: { ...s.title },
    body: { ...s.body },
  }));

  const targetIdx = nextSections.findIndex((s) => /rule|rules|trigger|threshold/i.test(s.key) || /规则|阈值/.test(s.title.zh));
  const thresholdMatch = prompt.match(/(\d+(?:\.\d+)?\s*%)/);

  if (targetIdx >= 0 && thresholdMatch) {
    const existing = nextSections[targetIdx];
    if (existing) {
      const nextVal = thresholdMatch[1] ?? '';
      const updatedZh = /\d+(?:\.\d+)?\s*%/.test(existing.body.zh)
        ? existing.body.zh.replace(/\d+(?:\.\d+)?\s*%/, nextVal)
        : `${existing.body.zh}（${nextVal}）`;
      const updatedEn = /\d+(?:\.\d+)?\s*%/.test(existing.body.en)
        ? existing.body.en.replace(/\d+(?:\.\d+)?\s*%/, nextVal)
        : `${existing.body.en} (${nextVal})`;
      nextSections[targetIdx] = {
        ...existing,
        body: { zh: updatedZh, en: updatedEn },
      };
      return {
        nextSections,
        added: 0,
        updated: 1,
        learnedRule: /不能|最小|禁止|must not|minimum/i.test(prompt) ? prompt.trim().slice(0, 48) : undefined,
      };
    }
  }

  if (targetIdx >= 0) {
    const existing = nextSections[targetIdx];
    if (existing) {
      nextSections[targetIdx] = {
        ...existing,
        body: {
          zh: `${existing.body.zh.replace(/[。\s]+$/u, '')}；补充：${prompt.trim()}`,
          en: `${existing.body.en.replace(/[.\s]+$/u, '')}. Update: ${prompt.trim()}`,
        },
      };
      return {
        nextSections,
        added: 0,
        updated: 1,
        learnedRule: /不能|最小|禁止|约定|rule/i.test(prompt) ? prompt.trim().slice(0, 48) : undefined,
      };
    }
  }

  nextSections.push({
    id: `sec-${Date.now().toString(36)}`,
    key: 'rules',
    title: { zh: `${nextSections.length + 1}. 补充规则`, en: `${nextSections.length + 1}. Additional Rules` },
    body: { zh: prompt.trim(), en: prompt.trim() },
  });
  return { nextSections, added: 1, updated: 0 };
}

function appendMissingPrdSections(
  missingKeys: readonly (PrdCheckKey | ReviewMissingCheckKey)[],
  currentSections: RequirementSection[],
): RequirementSection[] {
  const next = currentSections.map((s) => ({ ...s, title: { ...s.title }, body: { ...s.body } }));
  const templates: Record<PrdCheckKey, RequirementSection> = {
    goal: {
      id: `sec-goal-${Date.now().toString(36)}`,
      key: 'goal',
      title: { zh: '背景与目标', en: 'Context & Goal' },
      body: { zh: '明确业务目标、适用范围与核心用户价值。', en: 'Define business goal, scope, and user value.' },
    },
    rules: {
      id: `sec-rules-${Date.now().toString(36)}`,
      key: 'rules',
      title: { zh: '核心业务规则与阈值', en: 'Core Rules & Thresholds' },
      body: { zh: 'GPU 利用率 78%，请求速率超阈值触发扩容；冷却时间 300 s。', en: 'Trigger scaling at 78% GPU utilization with 300 s cooldown.' },
    },
    edge_cases: {
      id: `sec-edge-${Date.now().toString(36)}`,
      key: 'edge_cases',
      title: { zh: '边界条件与异常处理', en: 'Edge Cases & Fallbacks' },
      body: { zh: '网络超时或配额不足时保留现有稳定实例，页面展示清晰错误提示与重试入口。', en: 'Keep active instances on timeout or quota exhaustion and show retry action.' },
    },
    permissions: {
      id: `sec-perm-${Date.now().toString(36)}`,
      key: 'permissions',
      title: { zh: '权限与可见范围', en: 'Permissions & Visibility' },
      body: { zh: '维护者可编辑与确认基线，只读成员仅可浏览文档、原型与发起评论。', en: 'Maintainers edit and lock versions; readers inspect docs/prototypes and comment.' },
    },
    acceptance: {
      id: `sec-ac-${Date.now().toString(36)}`,
      key: 'acceptance',
      title: { zh: '量化验收标准 (AC)', en: 'Acceptance Criteria (AC)' },
      body: { zh: '变更后核心操作响应耗时 < 300 ms，全流程控制台 0 报错通过。', en: 'Core actions complete under 300 ms with 0 console errors.' },
    },
  };
  for (const key of missingKeys) {
    next.push(templates[key]);
  }
  return next;
}

function linkStatusToGateSummary(link: FeishuLinkStatus): FeishuGateSummary {
  const step: 0 | 1 | 2 = !link.linked ? 0 : link.userAuth.status === 'authorized' ? 2 : 1;
  return {
    configured: link.configured,
    step,
    allowedWrite: step === 2 && link.userAuth.missingScopes.length === 0,
    allowedConfirm: step === 2 && link.userAuth.missingScopes.length === 0,
    accountName: link.name,
    reauthReason: link.reauthReason,
    missingScopes: link.userAuth.missingScopes,
  };
}

export interface WorkbenchAppProps {
  initialRoute?: WorkbenchRoute;
  skipRemoteHydration?: boolean;
  disablePersistence?: boolean;
}

export function WorkbenchApp(props: WorkbenchAppProps = {}) {
  return props.skipRemoteHydration ? <WorkbenchSurface {...props} /> : <ConnectedWorkbench {...props} />;
}

function ConnectedWorkbench(props: WorkbenchAppProps) {
  const workspace = useWorkspaceContext();
  const context = workspace.identityChangePending ? null : workspace.context;
  const generation = workspace.accountGeneration ?? currentWorkspaceAccountGeneration();
  // Cached project files, draft details and pins belong to this exact account and workspace.
  const identity = workspace.identityChangePending ? 'pending' : workspaceIdentityCacheKey(context);
  return <WorkbenchSurface key={`${generation}:${identity}`} {...props} workspaceContext={context}
    waitingForWorkspace={workspace.loading || workspace.identityChangePending === true} />;
}

function WorkbenchSurface({
  initialRoute,
  skipRemoteHydration = false,
  disablePersistence = false,
  workspaceContext = null,
  waitingForWorkspace = false,
}: WorkbenchAppProps & { workspaceContext?: WorkspaceCollabContext | null; waitingForWorkspace?: boolean }) {
  const prefs = useMemo(() => loadPersistedWorkbenchPrefs(), []);
  const persisted = useMemo(
    () => (disablePersistence || !skipRemoteHydration ? null : loadPersistedWorkbenchState()),
    [disablePersistence, skipRemoteHydration],
  );
  const [locale, setLocale] = useState<WorkbenchLocale>(prefs.locale);
  const [theme, setTheme] = useState<WorkbenchTheme>(prefs.theme);
  const [route, setRoute] = useState<WorkbenchRoute>(() => initialRoute ?? readInitialRoute());

  const [departments] = useState<DepartmentInfo[]>(INITIAL_DEPARTMENTS);
  const [selectedDeptId, setSelectedDeptId] = useState<string>('all');
  const [projects, setProjects] = useState<ProjectSummary[]>(
    () => persisted?.projects ?? (skipRemoteHydration ? INITIAL_PROJECTS : []),
  );
  const [featureGroups, setFeatureGroups] = useState<FeatureGroup[]>(
    () => persisted?.featureGroups ?? (skipRemoteHydration ? INITIAL_FEATURE_GROUPS : []),
  );
  const [requirements, setRequirements] = useState<RequirementItem[]>(
    () => persisted?.requirements ?? (skipRemoteHydration ? INITIAL_REQUIREMENTS : []),
  );
  const [screens, setScreens] = useState<PrototypeScreen[]>(
    () => persisted?.screens ?? (skipRemoteHydration ? INITIAL_SCREENS : []),
  );
  const [pins, setPins] = useState<LayerPinAnnotation[]>(
    () => persisted?.pins ?? (skipRemoteHydration ? INITIAL_PINS : []),
  );
  const [comments, setComments] = useState<FeishuCommentItem[]>(
    () => persisted?.comments ?? (skipRemoteHydration ? INITIAL_COMMENTS : []),
  );
  const commentMutationPending = useRef(false);
  const [memories, setMemories] = useState<MemoryEntry[]>(
    () => persisted?.memories ?? (skipRemoteHydration ? INITIAL_MEMORIES : []),
  );
  const [rules, setRules] = useState<AutomationRule[]>(
    () => persisted?.rules ?? (skipRemoteHydration ? INITIAL_RULES : []),
  );
  const [liveRoutines, setLiveRoutines] = useState<Routine[]>([]);
  const intakePending = useRef(false);
  const [intakeSaving, setIntakeSaving] = useState(false);
  const intakeGeneration = useRef<{ projectId: string; reqId: string; prompt: string; attachmentPaths: string[] } | null>(null);
  const feishuDraftWritePending = useRef(false);
  const [feishuDraftWriting, setFeishuDraftWriting] = useState(false);
  const [prototypeRefresh, setPrototypeRefresh] = useState(0);
  const [prototypeListResult, setPrototypeListResult] = useState<{ projectId: string; status: 'ready' | 'error' } | null>(null);
  const [projectFlowResult, setProjectFlowResult] = useState<{ projectId: string; flow: ProjectFlowResponse | null } | null>(null);
  const [observingFlowProjectId, setObservingFlowProjectId] = useState<string | null>(null);
  const [projectPlanRefresh, setProjectPlanRefresh] = useState(0);
  const [checkpointRefresh, setCheckpointRefresh] = useState(0);
  const [pinRefresh, setPinRefresh] = useState(0);
  const [shareRefresh, setShareRefresh] = useState(0);
  const projectPlanEpoch = useRef(0);
  const [routinePending, setRoutinePending] = useState(false);
  const [remoteMemories, setRemoteMemories] = useState<MemoryEntry[]>([]);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const memoryRequest = useRef(false);
  const memoryEpoch = useRef(0);
  const routineRequest = useRef(false);
  const routineEpoch = useRef(0);
  const [pendingJobs] = useState<PendingJobItem[]>(() => skipRemoteHydration ? INITIAL_JOBS : []);

  const [agents, setAgents] = useState<WorkbenchAgentConfig[]>(
    () => persisted?.agents ?? (skipRemoteHydration ? INITIAL_AGENTS : mapDaemonAgentsToWorkbench([])),
  );
  const [activeAgent, setActiveAgent] = useState<AgentProviderId>(
    () => persisted?.activeAgent ?? 'codex',
  );
  const [feishuGate, setFeishuGate] = useState<FeishuGateSummary>({
    configured: skipRemoteHydration,
    step: skipRemoteHydration ? 2 : 0,
    allowedWrite: skipRemoteHydration,
    allowedConfirm: skipRemoteHydration,
    accountName: skipRemoteHydration ? 'Lin Zhou' : null,
    missingScopes: [],
  });
  const [botSettings, setBotSettings] = useState<FeishuBotToggleConfig>(
    () => persisted?.botSettings ?? INITIAL_BOT_SETTINGS,
  );
  const [remoteBot, setRemoteBot] = useState<{ config: FeishuBotConfigDto; log: FeishuNotificationEvent[] } | null>(null);
  const [isBotBusy, setIsBotBusy] = useState(false);
  const botRequest = useRef(false);
  const botEpoch = useRef(0);
  const [importedDesignSystems, setImportedDesignSystems] = useState<string[]>(
    () => persisted?.importedDesignSystems ?? [],
  );
  const [devTickets, setDevTickets] = useState<DevTicketItem[]>(
    () => persisted?.devTickets ?? [],
  );
  const [feishuNotifications, setFeishuNotifications] = useState<FeishuNotificationEvent[]>(
    () => persisted?.feishuNotifications ?? [],
  );
  const [sketchOverrideByScreen, setSketchOverrideByScreen] = useState<Record<string, SketchStyleOverride>>(
    () => persisted?.sketchOverrideByScreen ?? {},
  );
  const [promotedComponents, setPromotedComponents] = useState<PromotedDesignComponent[]>(
    () => persisted?.promotedComponents ?? [],
  );

  const [checkpointStore, setCheckpointStore] = useState<CheckpointStore>(
    () => persisted?.checkpointStore ?? {},
  );
  const [chatByReq, setChatByReq] = useState<Record<string, AiChatMessage[]>>(
    () => persisted?.chatByReq ?? {},
  );
  const [selectedRefIdsByReq, setSelectedRefIdsByReq] = useState<Record<string, string[]>>(
    () => persisted?.selectedRefIdsByReq ?? {},
  );

  const [treeFilter, setTreeFilter] = useState<FeatureTreeFilter>('all');
  const [linkedHighlight, setLinkedHighlight] = useState<LinkedHighlightState | null>(null);
  const [highlightedDocSectionId, setHighlightedDocSectionId] = useState<string | null>(null);
  const [highlightedSubblock, setHighlightedSubblock] = useState<{
    sectionId: string;
    title: string;
    body: string;
  } | null>(null);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [activePinId, setActivePinId] = useState<string | null>(null);

  const [prototypeUiState, setPrototypeUiState] = useState<PrototypeUiState>({
    tab: 'list',
    openRowIndex: null,
    variantOpen: false,
  });

  const [pinPlacementMode, setPinPlacementMode] = useState(false);
  const [pendingPin, setPendingPin] = useState<(PendingPinDraft & { projectId: string }) | null>(null);
  const [scopeFilter, setScopeFilter] = useState<AnnotationScopeFilter>('all');
  const [statusFilter, setStatusFilter] = useState<AnnotationStatusFilter>('open');

  const [sketchModalOpen, setSketchModalOpen] = useState(false);
  const [pendingSketchSummary, setPendingSketchSummary] = useState<string | null>(null);
  const [handoffModalOpen, setHandoffModalOpen] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [shareLinks, setShareLinks] = useState<Record<string, ShareLinkConfig>>(
    () => persisted?.shareLinks ?? {},
  );

  const [reviewNote, setReviewNote] = useState('');
  const [directLock, setDirectLock] = useState<string>();
  const [syncedDoc, setSyncedDoc] = useState<{ projectId: string; reqId: string; seq: number }>();
  const [mrReviewEnabled, setMrReviewEnabled] = useState(false);
  const [feishuWarning, setFeishuWarning] = useState<(FeishuWarningInfo & { projectId: string; reqId: string }) | null>(null);
  const [notices, setNotices] = useState<WorkbenchNotice[]>([]);
  const [featureTreeOpen, setFeatureTreeOpen] = useState(true);
  const [contextPanelOpen, setContextPanelOpen] = useState(true);
  const [diffViewEnabled, setDiffViewEnabled] = useState(false);
  const [sessionsByReq, setSessionsByReq] = useState<
    Record<string, Array<{ id: string; title: string; conversationId: string | null; createdAt: string }>>
  >({});
  const [activeSessionIdByReq, setActiveSessionIdByReq] = useState<Record<string, string>>({});
  const [disabledMemoryIdsByProject, setDisabledMemoryIdsByProject] = useState<Record<string, string[]>>({});
  const [repoMappingByProject, setRepoMappingByProject] = useState<Record<string, ProjectRepoMapping | null>>({});
  const [mappingRefresh, setMappingRefresh] = useState(0);
  const requirementDetailCacheRef = useRef<Map<string, typeof requirementDetail>>(new Map());
  const [connectionMode, setConnectionMode] = useState<'connecting' | 'live' | 'offline'>(
    skipRemoteHydration ? 'offline' : 'connecting',
  );
  const [requiresWorkspace, setRequiresWorkspace] = useState(false);
  const backendMode = requiresWorkspace && !workspaceContext && waitingForWorkspace
    ? 'connecting' : connectionMode;
  const [daemonProjectIds, setDaemonProjectIds] = useState<string[]>([]);
  const [linkedProjectResult, setLinkedProjectResult] = useState<{
    projectId: string;
    project: ProjectSummary | null;
    context: WorkspaceCollabContext | null;
    unavailable: boolean;
  } | null>(null);
  const [linkedProjectAttempt, setLinkedProjectAttempt] = useState(0);
  const [isSending, setIsSending] = useState(false);
  const [requirementDetail, setRequirementDetail] = useState<{
    item: RequirementItem;
    status: RequirementsStatusResponse;
    version: VersionSelector;
  } | null>(null);
  const [requirementLoadError, setRequirementLoadError] = useState<{ projectId: string; reqId: string; message: string } | null>(null);
  const [requirementRefresh, setRequirementRefresh] = useState(0);
  const [remoteCheckpoints, setRemoteCheckpoints] = useState<{ projectId: string; reqId: string; items: DraftCheckpoint[] } | null>(null);
  const rollbackPending = useRef(false);
  const pinMutationPending = useRef(false);
  const screenAlignmentPending = useRef(false);
  const [aligningScreen, setAligningScreen] = useState(false);
  const pinLoadEpoch = useRef(0);
  const ticketPending = useRef(false);
  const ticketEpoch = useRef(0);
  const skipNextSaveRef = useRef(true);
  const wasResetRef = useRef(false);
  const activeRunAbortRef = useRef<AbortController | null>(null);
  const conversationIdByRequirement = useRef<Record<string, string>>({});

  const isZh = locale === 'zh';

  const currentSnapshot = useMemo<PersistedWorkbenchSnapshot>(
    () => ({
      version: 1,
      projects,
      featureGroups,
      requirements,
      screens,
      pins,
      comments,
      memories,
      rules,
      agents,
      activeAgent,
      botSettings,
      importedDesignSystems,
      devTickets,
      feishuNotifications,
      sketchOverrideByScreen,
      promotedComponents,
      checkpointStore,
      chatByReq,
      selectedRefIdsByReq,
      shareLinks,
    }),
    [
      projects,
      featureGroups,
      requirements,
      screens,
      pins,
      comments,
      memories,
      rules,
      agents,
      activeAgent,
      botSettings,
      importedDesignSystems,
      devTickets,
      feishuNotifications,
      sketchOverrideByScreen,
      promotedComponents,
      checkpointStore,
      chatByReq,
      selectedRefIdsByReq,
      shareLinks,
    ],
  );

  // Durable browser persistence synced synchronously after each client commit (zero reload race).
  useIsomorphicLayoutEffect(() => {
    if (disablePersistence || !skipRemoteHydration) return;
    if (wasResetRef.current) {
      wasResetRef.current = false;
      skipNextSaveRef.current = false;
      clearPersistedWorkbenchState();
      return;
    }
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      return;
    }
    savePersistedWorkbenchState(currentSnapshot);
  }, [disablePersistence, currentSnapshot, skipRemoteHydration]);

  const pushNotice = useCallback((tone: WorkbenchNotice['tone'], text: string) => {
    const id = `notice_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    setNotices((prev) => [{ id, tone, text }, ...prev].slice(0, 3));
  }, []);

  const dismissNotice = useCallback((id: string) => {
    setNotices((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('lang', locale === 'en' ? 'en' : 'zh-CN');
  }, [theme, locale]);

  useEffect(() => {
    savePersistedWorkbenchPrefs({
      locale,
      theme,
      ...((route.page === 'project' || route.page === 'intake' || route.page === 'requirement')
        && (skipRemoteHydration || daemonProjectIds.includes(route.projectId))
        ? { lastProjectId: route.projectId }
        : {}),
    });
  }, [daemonProjectIds, locale, route, skipRemoteHydration, theme]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      setRoute(parseWorkbenchRoute(window.location.pathname, window.location.search));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Real daemon hydration (projects, agent runtimes, Feishu auth & link gates).
  useEffect(() => {
    if (skipRemoteHydration || typeof fetch !== 'function') {
      setConnectionMode('offline');
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const authRequest = fetchAuthMe();
        const [authRes, gateRes, linkRes, projectsRes, agentsRes] = await Promise.allSettled([
          authRequest,
          fetchFeishuGate('write'),
          fetchFeishuLinkStatus(),
          authRequest.catch(() => null).then((me) => {
            if (me?.mode === 'multi-user') {
              return workspaceContext
                ? listProjects({ workspaceContext, workspaceView: 'all', throwOnError: true })
                : null;
            }
            return listProjects({ throwOnError: true });
          }),
          fetchAgents({ throwOnError: true }),
        ]);
        if (cancelled) return;

        const authMe = authRes.status === 'fulfilled' ? authRes.value : null;
        const gateVal = gateRes.status === 'fulfilled' ? gateRes.value : null;
        const linkVal = linkRes.status === 'fulfilled' ? linkRes.value : null;
        const remoteProjects = projectsRes.status === 'fulfilled' ? projectsRes.value : null;
        const remoteAgents = agentsRes.status === 'fulfilled' ? agentsRes.value : null;

        const multiUser = authMe?.mode === 'multi-user';
        const isLive = authMe !== null || remoteProjects !== null || remoteAgents !== null;
        setRequiresWorkspace(multiUser);
        setConnectionMode(isLive ? 'live' : 'offline');

        if (linkVal) {
          setFeishuGate(linkStatusToGateSummary(linkVal));
        } else if (gateVal) {
          setFeishuGate((prev) => ({
            ...prev,
            allowedWrite: gateVal.allowed,
            allowedConfirm: gateVal.allowed,
            step: gateVal.allowed ? 2 : prev.step,
            missingScopes: gateVal.missingScopes ?? prev.missingScopes,
          }));
        }

        if (Array.isArray(remoteAgents)) {
          const mappedAgents = mapDaemonAgentsToWorkbench(remoteAgents);
          setAgents(mappedAgents);
          const connected = mappedAgents.find((item) => item.status === 'connected');
          if (connected) {
            setActiveAgent((prev) => {
              const prevMatch = mappedAgents.find((item) => item.id === prev);
              return prevMatch?.status === 'connected' ? prev : connected.id;
            });
          }
        }

        if (Array.isArray(remoteProjects)) {
          setDaemonProjectIds(remoteProjects.map((p) => p.id));
          setProjects((previous) => mapDaemonProjectsToWorkbench(remoteProjects, previous));
        }
      } catch {
        if (!cancelled) {
          setConnectionMode('offline');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [skipRemoteHydration, workspaceContext]);

  useEffect(() => {
    return () => {
      activeRunAbortRef.current?.abort();
    };
  }, []);

  const navigate = useCallback((nextRoute: WorkbenchRoute) => {
    setRoute(nextRoute);
    if (typeof window !== 'undefined') {
      const nextUrl = buildWorkbenchPath(nextRoute);
      if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
        window.history.pushState(null, '', nextUrl);
      }
    }
  }, []);

  const routeProjectId = route.page === 'project' || route.page === 'intake' || route.page === 'requirement'
    ? route.projectId : null;
  const settingsProjectId = route.page === 'settings' ? route.projectId : undefined;
  const requestedProjectId = routeProjectId ?? settingsProjectId;
  const projectToDiscover = requiresWorkspace && !waitingForWorkspace && requestedProjectId
    && !daemonProjectIds.includes(requestedProjectId) ? requestedProjectId : null;

  useEffect(() => {
    if (!projectToDiscover) {
      setLinkedProjectResult(null);
      return;
    }
    let cancelled = false;
    const accountGeneration = currentWorkspaceAccountGeneration();
    // Discover the linked project's verified scope without changing the selected workspace.
    void bootstrapProjectRoute(projectToDiscover, { accountGeneration })
      .catch(() => ({ kind: 'unavailable' } as const))
      .then((result) => {
        if (cancelled || currentWorkspaceAccountGeneration() !== accountGeneration) return;
        const context = result.kind === 'found' ? result.scope.context : null;
        const project = result.kind === 'found' && context ? mapDaemonProjectsToWorkbench([result.project])[0]! : null;
        setLinkedProjectResult({ projectId: projectToDiscover, project, context, unavailable: result.kind === 'unavailable' });
      });
    return () => { cancelled = true; };
  }, [linkedProjectAttempt, projectToDiscover]);

  const linkedProject = linkedProjectResult?.projectId === projectToDiscover ? linkedProjectResult : null;
  const retryLinkedProject = linkedProject?.unavailable ? (
    <Button size="sm" onClick={() => {
      setLinkedProjectResult(null);
      setLinkedProjectAttempt((attempt) => attempt + 1);
    }}>{isZh ? '重试读取项目' : 'Retry loading project'}</Button>
  ) : null;
  const loadingProject = backendMode === 'connecting' || Boolean(projectToDiscover && !linkedProject);
  const projectWorkspaceContext = linkedProject?.context ?? workspaceContext;
  const activeProjectId = routeProjectId ?? prefs.lastProjectId ?? projects[0]?.id ?? 'sample-serving-console';

  const activeProject = useMemo(
    () => linkedProject?.project ?? projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? INITIAL_PROJECTS[0]!,
    [projects, activeProjectId, linkedProject?.project],
  );

  const liveProjects = useMemo(
    () => projects.filter((project) => daemonProjectIds.includes(project.id)),
    [daemonProjectIds, projects],
  );
  const memoryProjectId = route.page === 'memory' && !skipRemoteHydration
    ? (liveProjects.find((project) => project.id === (route.projectId ?? activeProject.id)) ?? liveProjects[0])?.id
    : undefined;

  useEffect(() => {
    if (!memoryProjectId) return;
    const controller = new AbortController();
    const epoch = memoryEpoch.current;
    void loadWorkbenchMemories(memoryProjectId, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted && memoryEpoch.current === epoch) {
          setRemoteMemories((previous) => [
            ...previous.filter((item) => item.projectId !== memoryProjectId), ...result.memories,
          ]);
        }
      },
      (error: Error) => {
        if (!controller.signal.aborted) pushNotice('warning', isZh ? '无法读取项目记忆：' + error.message : 'Could not load project memory: ' + error.message);
      },
    );
    return () => controller.abort();
  }, [isZh, memoryProjectId, pushNotice]);

  async function mutateMemory(operation: (projectId: string) => Promise<void>) {
    if (!memoryProjectId || memoryRequest.current) return false;
    memoryRequest.current = true;
    memoryEpoch.current += 1;
    setMemoryBusy(true);
    try {
      await operation(memoryProjectId);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '项目记忆操作失败：' + message : 'Project memory action failed: ' + message);
      return false;
    } finally {
      memoryRequest.current = false;
      setMemoryBusy(false);
    }
  }

  const botProjects = linkedProject?.project && settingsProjectId === linkedProject.project.id
    ? [linkedProject.project, ...liveProjects] : liveProjects;
  const botProjectId = route.page === 'settings' && !skipRemoteHydration
    ? (settingsProjectId
      ? botProjects.find((project) => project.id === settingsProjectId)
      : (botProjects.find((project) => project.id === activeProject.id) ?? botProjects[0]))?.id
    : undefined;
  const currentBot = remoteBot?.config.projectId === botProjectId ? remoteBot : null;

  useEffect(() => {
    if (!botProjectId) return;
    const controller = new AbortController();
    const epoch = botEpoch.current;
    const { signal } = controller;
    void Promise.all([
      loadWorkbenchFeishuBot(botProjectId, signal),
      loadWorkbenchFeishuNotifications(botProjectId, signal),
    ]).then(
      ([config, result]) => {
        if (!signal.aborted && epoch === botEpoch.current) {
          setRemoteBot({ config, log: result.notifications.map(mapWorkbenchNotification) });
        }
      },
      (error: Error) => {
        if (!signal.aborted) pushNotice('warning', isZh ? '无法读取飞书机器人配置：' + error.message : 'Could not load bot settings: ' + error.message);
      },
    );
    return () => controller.abort();
  }, [botProjectId, isZh, pushNotice]);

  async function mutateFeishuBot(action: (projectId: string) => Promise<void>) {
    if (!botProjectId || botRequest.current) return false;
    botRequest.current = true;
    botEpoch.current += 1;
    setIsBotBusy(true);
    try {
      await action(botProjectId);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '飞书机器人操作失败：' + message : 'Bot action failed: ' + message);
      return false;
    } finally {
      botRequest.current = false;
      setIsBotBusy(false);
    }
  }

  const saveLiveBot = (input: UpdateFeishuBotConfigRequest) => mutateFeishuBot(async (projectId) => {
    const config = await updateWorkbenchFeishuBot(projectId, input);
    setRemoteBot((state) => state?.config.projectId === projectId ? { ...state, config } : state);
    pushNotice('success', isZh ? '飞书机器人设置已保存' : 'Feishu bot settings saved');
  });

  const syncFeishuStatus = useCallback((status: FeishuLinkStatus) => setFeishuGate(linkStatusToGateSummary(status)), []);

  const automationProject = route.page === 'automation'
    ? liveProjects.find((project) => project.id === route.projectId
      || project.name.zh === route.projectId || project.name.en === route.projectId)
    : undefined;
  const visibleLiveRules: AutomationRule[] = liveRoutines.flatMap((routine) => {
    const { target, schedule } = routine;
    if (target.mode !== 'reuse'
      || !liveProjects.some((project) => project.id === target.projectId)) return [];
    const triggerLabel = schedule.kind === 'hourly'
      ? { zh: '每小时', en: 'Hourly' }
      : { zh: `定时 ${schedule.time} · ${schedule.timezone}`, en: `Scheduled ${schedule.time} · ${schedule.timezone}` };
    const runResults = {
      queued: { zh: '排队中', en: 'Queued' },
      running: { zh: '运行中', en: 'Running' },
      succeeded: { zh: '成功', en: 'Succeeded' },
      failed: { zh: '失败', en: 'Failed' },
      canceled: { zh: '已取消', en: 'Canceled' },
    };
    return [{
      id: routine.id,
      projectId: target.projectId,
      name: { zh: routine.name, en: routine.name },
      description: { zh: routine.prompt, en: routine.prompt },
      triggerLabel,
      active: routine.enabled,
      lastRunAt: routine.lastRun ? new Date(routine.lastRun.startedAt).toLocaleString() : null,
      ...(routine.lastRun ? { lastRunResult: runResults[routine.lastRun.status] } : {}),
    }];
  });

  useEffect(() => {
    if (skipRemoteHydration || route.page !== 'automation') return;
    const controller = new AbortController();
    const epoch = routineEpoch.current;
    void loadWorkbenchRoutines(controller.signal).then(
      ({ routines }) => {
        if (!controller.signal.aborted && epoch === routineEpoch.current) setLiveRoutines(routines);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        pushNotice('warning', isZh ? '加载自动化失败：' + message : 'Could not load automations: ' + message);
      },
    );
    return () => controller.abort();
  }, [isZh, pushNotice, route.page, skipRemoteHydration]);

  const automationRunInProgress = liveRoutines.some(({ lastRun }) =>
    lastRun?.status === 'queued' || lastRun?.status === 'running');
  useEffect(() => {
    if (route.page !== 'automation' || !automationRunInProgress) return;
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      const epoch = routineEpoch.current;
      try {
        const { routines } = await loadWorkbenchRoutines(controller.signal);
        if (!controller.signal.aborted && !routineRequest.current && epoch === routineEpoch.current) setLiveRoutines(routines);
      } catch {
        // Keep the current result visible while a transient refresh fails.
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 5000);
      }
    };
    timer = window.setTimeout(refresh, 5000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [automationRunInProgress, route.page]);

  async function mutateRoutine(action: () => Promise<void>): Promise<boolean> {
    if (routineRequest.current) return false;
    routineRequest.current = true;
    routineEpoch.current += 1;
    setRoutinePending(true);
    try {
      await action();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '自动化操作失败：' + message : 'Automation action failed: ' + message);
      return false;
    } finally {
      routineRequest.current = false;
      setRoutinePending(false);
    }
  }

  function replaceLiveRoutine(routine: Routine) {
    setLiveRoutines((previous) => [routine, ...previous.filter((row) => row.id !== routine.id)]);
  }

  const replaceProjectPlan = useCallback((
    projectId: string,
    groups: FeatureGroup[],
    summaries: RequirementSummary[],
  ) => {
    const items: RequirementItem[] = summaries.filter((item) => !item.archived).map((item) => ({
      id: item.id,
      projectId,
      groupId: item.groupId ?? '',
      title: item.titleI18n ?? { zh: item.title, en: item.title },
      status: item.status === 'in-review' ? 'in_review' : item.status === 'confirmed' ? 'confirmed' : 'draft',
      currentVersion: item.current,
      feishuDocToken: item.feishu?.docToken ?? item.feishuDoc?.token ?? null,
      feishuUrl: item.feishu?.url ?? item.feishuDoc?.url ?? null,
      feishuTitle: item.feishu?.title ?? item.feishuDoc?.title ?? null,
      feishuSnapshot: item.feishu?.versions.find(v => v.version === item.current),
      fig: item.fig,
      confirmedDigest: item.confirmedDigest,
      updatedAt: item.updatedAt ?? item.createdAt ?? '',
      draftSections: item.draftSections ?? [],
      draftPrototypeData: item.draftPrototypeData ?? {},
      versions: [],
      ...(item.contentSha256 !== undefined ? { contentSha256: item.contentSha256 } : {}),
    }));
    setFeatureGroups((previous) => [...previous.filter((item) => item.projectId !== projectId), ...groups]);
    setRequirements((previous) => [...previous.filter((item) => item.projectId !== projectId), ...items]);
  }, []);

  const liveWorkbenchProjectId = !skipRemoteHydration && routeProjectId
    && (daemonProjectIds.includes(routeProjectId) || linkedProject?.project) ? routeProjectId : null;

  useEffect(() => {
    if (!liveWorkbenchProjectId) return;
    let cancelled = false;
    void fetchProjectRepoMapping(liveWorkbenchProjectId, projectWorkspaceContext).then((remote) => {
      if (!cancelled) {
        setRepoMappingByProject((prev) => ({ ...prev, [liveWorkbenchProjectId]: remote }));
      }
    });
    void fetchDisabledMemoryIds(liveWorkbenchProjectId).then((remote) => {
      if (!cancelled && remote) {
        setDisabledMemoryIdsByProject((prev) => ({ ...prev, [liveWorkbenchProjectId]: remote }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [liveWorkbenchProjectId, projectWorkspaceContext, mappingRefresh]);

  useEffect(() => {
    if (!liveWorkbenchProjectId) return;
    const controller = new AbortController();
    const epoch = projectPlanEpoch.current;
    void fetchWorkbenchProjectPlan(liveWorkbenchProjectId, controller.signal, projectWorkspaceContext).then(
      (plan) => {
        if (!controller.signal.aborted && epoch === projectPlanEpoch.current) {
          replaceProjectPlan(liveWorkbenchProjectId, plan.groups, plan.requirements);
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        pushNotice('warning', isZh ? '加载需求失败：' + message : 'Could not load requirements: ' + message);
      },
    );
    return () => controller.abort();
  }, [isZh, liveWorkbenchProjectId, projectPlanRefresh, projectWorkspaceContext, pushNotice, replaceProjectPlan, route.page]);

  async function saveProjectFeatureGroup(projectId: string, name: LocalizedText, groupId?: string) {
    const { group } = groupId
      ? await updateWorkbenchFeatureGroup(projectId, groupId, { name }, projectWorkspaceContext)
      : await createWorkbenchFeatureGroup(projectId, { name }, projectWorkspaceContext);
    projectPlanEpoch.current += 1;
    setFeatureGroups((previous) => [
      ...previous.filter((item) => item.projectId !== projectId || item.id !== group.id),
      group,
    ]);
    setProjectPlanRefresh((value) => value + 1);
  }

  const projectGroups = useMemo(
    () => featureGroups.filter((g) => g.projectId === activeProject.id),
    [featureGroups, activeProject.id],
  );

  const projectRequirements = useMemo(
    () => requirements.filter((r) => r.projectId === activeProject.id),
    [requirements, activeProject.id],
  );

  const projectScreens = useMemo(
    () => screens.filter((s) => s.projectId === activeProject.id),
    [screens, activeProject.id],
  );
  const referenceScreens = useMemo(() => {
    if (skipRemoteHydration) return screens;
    if (linkedProject?.project) return projectScreens;
    return screens.filter((screen) => daemonProjectIds.includes(screen.projectId));
  }, [daemonProjectIds, linkedProject?.project, projectScreens, screens, skipRemoteHydration]);

  const prototypeProjectId = route.page === 'intake' ? null : liveWorkbenchProjectId;
  const overviewProjectId = route.page === 'project' && route.view !== 'prototype' ? liveWorkbenchProjectId : null;
  const showProjectPins = route.page === 'requirement';

  useEffect(() => {
    if (!prototypeProjectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void listLivePrototypeScreens(prototypeProjectId, signal, projectWorkspaceContext).then(
      (rows) => {
        if (signal.aborted) return;
        setScreens((prev) => [...prev.filter((screen) => screen.projectId !== prototypeProjectId), ...rows]);
        setPrototypeListResult({ projectId: prototypeProjectId, status: 'ready' });
      },
      (error: Error) => {
        if (signal.aborted) return;
        setPrototypeListResult({ projectId: prototypeProjectId, status: 'error' });
        pushNotice('warning', isZh ? '无法读取项目原型：' + error.message : 'Could not load prototypes: ' + error.message);
      },
    );
    return () => controller.abort();
  }, [isZh, projectWorkspaceContext, prototypeProjectId, prototypeRefresh, pushNotice]);

  useEffect(() => {
    if (!overviewProjectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchProjectFlow(overviewProjectId, { signal, workspaceContext: projectWorkspaceContext }).then(
      (flow) => {
        if (!signal.aborted) setProjectFlowResult({ projectId: overviewProjectId, flow });
      },
      () => {
        if (!signal.aborted) setProjectFlowResult({ projectId: overviewProjectId, flow: null });
      },
    );
    return () => controller.abort();
  }, [overviewProjectId, projectWorkspaceContext, prototypeRefresh]);

  useEffect(() => {
    if (!prototypeProjectId || !showProjectPins) return;
    const controller = new AbortController();
    const epoch = pinLoadEpoch.current;
    void loadWorkbenchPins(prototypeProjectId, controller.signal).then(
      (rows) => {
        if (!controller.signal.aborted && epoch === pinLoadEpoch.current) {
          setPins((prev) => [...prev.filter((pin) => pin.projectId !== prototypeProjectId), ...rows.map(mapLivePin)]);
        }
      },
      (error: Error) => {
        if (!controller.signal.aborted) pushNotice('warning', isZh ? '无法读取图钉：' + error.message : 'Could not load pins: ' + error.message);
      },
    );
    return () => controller.abort();
  }, [isZh, pinRefresh, prototypeProjectId, pushNotice, showProjectPins]);

  const requirementRoute = route.page === 'requirement' ? route : null;
  const liveProjectId = requirementRoute ? liveWorkbenchProjectId : null;
  const liveReqId = requirementRoute?.reqId;
  const liveVersion = requirementRoute?.version ?? 'draft';
  useEffect(() => { setReviewNote(''); setDirectLock(undefined); }, [liveProjectId, liveReqId, liveVersion]);
  const isLiveReview = requirementRoute?.mode === 'review';
  const detailCacheKey =
    liveProjectId && liveReqId ? `${liveProjectId}:${liveReqId}:${String(liveVersion)}` : null;
  const currentDetail =
    requirementDetail?.item.projectId === liveProjectId &&
    requirementDetail.item.id === liveReqId &&
    requirementDetail.version === liveVersion
      ? requirementDetail
      : (detailCacheKey ? (requirementDetailCacheRef.current.get(detailCacheKey) ?? null) : null);

  useEffect(() => {
    if (!liveProjectId || !liveReqId) return;
    const controller = new AbortController();
    const { signal } = controller;
    setRequirementLoadError(null);
    void (async () => {
      try {
        const status = await fetchWorkbenchRequirementStatus(liveProjectId, liveReqId, signal, projectWorkspaceContext);
        const snapshotVersion = liveVersion !== 'draft' ? liveVersion : isLiveReview ? status.current : null;
        const [draft, snapshot] = await Promise.all([
          readWorkbenchRequirementDraft(liveProjectId, status, signal, projectWorkspaceContext),
          snapshotVersion === null ? null : fetchRequirementsVersion(liveProjectId, snapshotVersion, projectWorkspaceContext, liveReqId, signal),
        ]);
        if (snapshot?.state === 'tampered') throw new Error('The stored version does not match its original checksum.');
        if (!signal.aborted) {
          const nextDetail = {
            item: workbenchRequirementFromStatus(liveProjectId, status, draft.sections, snapshot),
            status,
            version: liveVersion,
          };
          requirementDetailCacheRef.current.set(
            `${liveProjectId}:${liveReqId}:${String(liveVersion)}`,
            nextDetail,
          );
          setRequirementDetail(nextDetail);
        }
      } catch (error) {
        if (!signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          setRequirementLoadError({ projectId: liveProjectId, reqId: liveReqId, message });
        }
      }
    })();
    return () => controller.abort();
  }, [isLiveReview, liveProjectId, liveReqId, liveVersion, projectWorkspaceContext, requirementRefresh]);

  useEffect(() => {
    if (!liveProjectId || !liveReqId) return;
    const controller = new AbortController();
    void loadWorkbenchCheckpoints(liveProjectId, liveReqId, controller.signal).then(
      ({ checkpoints }) => {
        if (!controller.signal.aborted) setRemoteCheckpoints({
          projectId: liveProjectId, reqId: liveReqId, items: checkpoints.map(mapWorkbenchCheckpoint),
        });
      },
      (error: Error) => {
        if (!controller.signal.aborted) pushNotice('warning', isZh ? '无法读取草稿检查点：' + error.message : 'Could not load draft checkpoints: ' + error.message);
      },
    );
    return () => controller.abort();
  }, [checkpointRefresh, isZh, liveProjectId, liveReqId, pushNotice, requirementRefresh]);

  const refreshLivePrototypes = useCallback((projectId: string | null) => {
    if (!projectId) return;
    invalidateProjectFilesCache(projectId, projectWorkspaceContext);
    setPrototypeRefresh((value) => value + 1);
  }, [projectWorkspaceContext]);

  const feishuDocToken = currentDetail?.status.feishu?.docToken ?? currentDetail?.status.feishuDoc?.token;
  const notifyNewFeishuComments = useCallback(() => {
    pushNotice('info', isZh ? '飞书文档有新的评论或回复' : 'New comments or replies in the Feishu document');
  }, [isZh, pushNotice]);
  const {
    status: remoteFeishuCommentsStatus,
    items: remoteComments,
    refresh: refreshFeishuComments,
  } = useWorkbenchFeishuComments({
    projectId: liveProjectId, reqId: liveReqId, docToken: currentDetail?.status.localConfirmationOnly ? undefined : feishuDocToken, workspaceContext: projectWorkspaceContext,
    onNewComments: notifyNewFeishuComments,
  });

  useProjectFileEvents(liveWorkbenchProjectId, Boolean(liveWorkbenchProjectId), (event) => {
    switch (event.type) {
      case 'feature-groups-changed':
        setProjectPlanRefresh((value) => value + 1);
        break;
      case 'requirements-changed':
        setProjectPlanRefresh((value) => value + 1);
        refreshLivePrototypes(prototypeProjectId);
        if (!event.reqId || event.reqId === liveReqId || event.previousReqId === liveReqId) {
          setRequirementRefresh((value) => value + 1);
        }
        break;
      case 'checkpoint-changed':
        if (event.reqId === liveReqId) setCheckpointRefresh((value) => value + 1);
        break;
      case 'pin-changed':
        setPinRefresh((value) => value + 1);
        break;
      case 'project-metadata-changed':
        if (feishuDocToken) refreshFeishuComments();
        break;
      case 'share-link-changed':
        setShareRefresh((value) => value + 1);
        break;
      case 'file-changed':
        if (/\.html?$/iu.test(event.path)) refreshLivePrototypes(prototypeProjectId);
        break;
    }
  }, {
    onReady: () => {
      setProjectPlanRefresh((value) => value + 1);
      setRequirementRefresh((value) => value + 1);
      setPinRefresh((value) => value + 1);
      setShareRefresh((value) => value + 1);
      if (feishuDocToken) refreshFeishuComments();
      refreshLivePrototypes(prototypeProjectId);
    },
  }, projectWorkspaceContext);

  const sourceReq = currentDetail?.item
    ?? projectRequirements.find((item) => item.id === liveReqId)
    ?? projectRequirements[0]
    ?? INITIAL_REQUIREMENTS[0]!;
  const selectedBaseline = currentDetail?.status.versions.find(v => v.version === liveVersion);
  const fig = useWorkbenchFig({
    project:liveProjectId,requirement:liveReqId,context:projectWorkspaceContext,
    item:sourceReq,ready:!!currentDetail&&!skipRemoteHydration,
    hash:selectedBaseline?.contentSha256,
    syncRevision:syncedDoc && syncedDoc.projectId===liveProjectId && syncedDoc.reqId===liveReqId ? syncedDoc.seq : 0,
    currentBaseline:liveVersion === currentDetail?.status.current && selectedBaseline?.state === 'current' && !!selectedBaseline.confirmed,
    draft:liveVersion==='draft',screen:requirementRoute?.screenId,diff:diffViewEnabled,
  });
  const activeReq = fig.active;
  useEffect(()=>()=>{activeRunAbortRef.current?.abort()},[fig.key]);
  function clearFigHighlight(){
    fig.selectAnchor();
    setHighlightedDocSectionId(null);
    setHighlightedSubblock(null);
    setLinkedHighlight(null);
  }
  useEffect(()=>{clearFigHighlight()},[fig.key,fig.stale]);
  const baseChatKey = skipRemoteHydration ? activeReq.id : `${activeReq.projectId}/${activeReq.id}`;
  const activeSessions = useMemo(() => {
    const existing = sessionsByReq[baseChatKey];
    if (existing && existing.length > 0) return existing;
    return [
      {
        id: 'default',
        title: isZh ? '默认会话' : 'Default session',
        conversationId: null,
        createdAt: '',
      },
    ];
  }, [baseChatKey, isZh, sessionsByReq]);
  const activeSessionId = activeSessionIdByReq[baseChatKey] ?? activeSessions[0]?.id ?? 'default';
  const activeChatKey = activeSessionId === 'default' ? baseChatKey : `${baseChatKey}#${activeSessionId}`;
  useEffect(() => {
    if (!liveProjectId || !liveReqId || route.page !== 'requirement') return;
    const controller = new AbortController();
    const routeKey = `${liveProjectId}/${liveReqId}`;
    void getWorkbenchRequirementConversation(liveProjectId, liveReqId, {
      workspaceContext: projectWorkspaceContext, signal: controller.signal,
    }).then(async ({ conversationId }) => {
      if (controller.signal.aborted || !conversationId) return;
      conversationIdByRequirement.current[routeKey] = conversationId;
      const saved = await listMessages(liveProjectId, conversationId, projectWorkspaceContext, controller.signal);
      if (controller.signal.aborted) return;
      setChatByReq((previous) => {
        if (previous[routeKey]?.length) return previous;
        return {
          ...previous,
          [routeKey]: saved.flatMap((message): AiChatMessage[] => {
            if (message.role !== 'user' && message.role !== 'assistant') return [];
            return [{
              id: message.id, role: message.role,
              author: message.role === 'user' ? (isZh ? '我' : 'You') : `${DESIGN_LOOM_PRODUCT.name} AI`,
              text: message.content,
              ...(message.role==='assistant' && /_fig_v\d+$/.test(message.id)
                ? {figRevision:Number(message.id.split('_fig_v').at(-1))} : {}),
              createdAt: typeof message.createdAt === 'number' ? new Date(message.createdAt).toLocaleString(locale) : '',
            }];
          }),
        };
      });
    }).catch(() => {});
    return () => controller.abort();
  }, [isZh, liveProjectId, liveReqId, locale, projectWorkspaceContext, route.page]);
  const detailError = requirementLoadError?.projectId === liveProjectId && requirementLoadError.reqId === liveReqId
    ? requirementLoadError.message : null;

  const updateProjectSummary = useCallback((projectId: string, update: (project: ProjectSummary) => ProjectSummary) => {
    setProjects((previous) => previous.map((project) => project.id === projectId ? update(project) : project));
    setLinkedProjectResult((previous) => previous?.projectId === projectId && previous.project
      ? { ...previous, project: update(previous.project) } : previous);
  }, []);

  async function saveProjectFeishuLocation(projectId: string, selection: NonNullable<ProjectSummary['feishuTarget']>) {
    const { target } = await updateProjectFeishuTarget(projectId, {
      spaceId: selection.spaceId, parentNodeToken: selection.parentNodeToken,
    }, projectWorkspaceContext);
    if (!target) throw new Error(isZh ? '服务端未返回保存后的飞书目录。' : 'The server did not return the saved Feishu folder.');
    updateProjectSummary(projectId, (project) => ({
      ...project,
      feishuTarget: {
        spaceId: target.spaceId,
        spaceName: target.spaceId === selection.spaceId ? selection.spaceName : target.spaceId,
        parentNodeToken: target.parentNodeToken,
        folderLabel: target.parentNodeToken === selection.parentNodeToken ? selection.folderLabel : target.parentNodeToken,
      },
    }));
    pushNotice('success', isZh ? '已保存飞书目录' : 'Feishu folder saved');
  }

  // Directory metadata arrives independently of the project catalogue.
  useEffect(() => {
    if (!liveWorkbenchProjectId) return;
    const controller = new AbortController();
    void (async () => {
      const targetRes = await fetchProjectFeishuTarget(liveWorkbenchProjectId, projectWorkspaceContext, controller.signal)
        .catch(() => null);
      if (controller.signal.aborted || !targetRes?.target) return;
      const remoteTarget = targetRes.target;
      updateProjectSummary(liveWorkbenchProjectId, (p) => {
        if (
          p.feishuTarget?.spaceId === remoteTarget.spaceId &&
          p.feishuTarget?.parentNodeToken === remoteTarget.parentNodeToken
        ) {
          return p;
        }
        return {
          ...p,
          feishuTarget: {
            spaceId: remoteTarget.spaceId,
            spaceName: p.feishuTarget?.spaceId === remoteTarget.spaceId
              ? p.feishuTarget.spaceName : remoteTarget.spaceId,
            parentNodeToken: remoteTarget.parentNodeToken,
            folderLabel: remoteTarget.parentNodeToken,
          },
        };
      });
    })();
    return () => controller.abort();
  }, [liveWorkbenchProjectId, projectWorkspaceContext, updateProjectSummary]);

  const syncLiveDraftToFeishu = useCallback(async (
    projectId: string,
    reqId: string,
  ): Promise<'synced' | 'conflict' | 'partial' | 'failed' | 'busy'> => {
    if (feishuDraftWritePending.current) return 'busy';
    feishuDraftWritePending.current = true;
    setFeishuDraftWriting(true);
    try {
      const result = await writeRequirementFeishuDoc(projectId, reqId, { fromDraft: true }, projectWorkspaceContext);
      if (result.conflicts.length > 0) {
        pushNotice('warning', isZh ? '飞书文档有冲突，冲突内容已保留' : 'Conflicting Feishu content was preserved');
        return 'conflict';
      } else if (result.partial || result.error || result.warnings.length > 0) {
        pushNotice('warning', isZh ? '飞书同步未全部完成，可以从需求文档重试' : 'Feishu sync was incomplete. Retry from the requirement document.');
        return 'partial';
      } else {
        setSyncedDoc(previous => ({ projectId, reqId, seq: (previous?.seq ?? 0) + 1 }));
        pushNotice('success', isZh ? '草稿已同步到飞书' : 'Draft synced to Feishu');
        return 'synced';
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '飞书同步失败：' + message : 'Feishu sync failed: ' + message);
      return 'failed';
    } finally {
      feishuDraftWritePending.current = false;
      setFeishuDraftWriting(false);
      setRequirementRefresh((value) => value + 1);
    }
  }, [isZh, projectWorkspaceContext, pushNotice]);

  async function mutateLiveComment(operation: () => Promise<unknown>): Promise<boolean> {
    if (remoteFeishuCommentsStatus === 'unbound' || commentMutationPending.current) return false;
    commentMutationPending.current = true;
    try {
      await operation();
      refreshFeishuComments();
      return true;
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      pushNotice('warning', isZh ? '无法更新飞书评论：' + message : 'Could not update Feishu comment: ' + message);
      return false;
    } finally {
      commentMutationPending.current = false;
    }
  }

  const handleResetLocalDraft = useCallback(() => {
    skipNextSaveRef.current = true;
    wasResetRef.current = true;
    clearPersistedWorkbenchState();
    setProjects(INITIAL_PROJECTS);
    setFeatureGroups(INITIAL_FEATURE_GROUPS);
    setRequirements(INITIAL_REQUIREMENTS);
    setScreens(INITIAL_SCREENS);
    setPins(INITIAL_PINS);
    setComments(INITIAL_COMMENTS);
    setMemories(INITIAL_MEMORIES);
    setRules(INITIAL_RULES);
    setAgents(INITIAL_AGENTS);
    setActiveAgent('codex');
    setBotSettings(INITIAL_BOT_SETTINGS);
    setImportedDesignSystems([]);
    setDevTickets([]);
    setFeishuNotifications([]);
    setSketchOverrideByScreen({});
    setPromotedComponents([]);
    setCheckpointStore({});
    setChatByReq({});
    setSelectedRefIdsByReq({});
    setShareLinks({});
    pushNotice(
      'info',
      isZh ? '已重置本地草稿缓存并恢复初始工作区数据' : 'Cleared local draft storage and restored seed state',
    );
  }, [isZh, pushNotice]);

  const activeVersion: VersionSelector = route.page === 'requirement' ? route.version : 'draft';
  const activeMode = route.page === 'requirement' ? route.mode : 'document';
  const activeContextTab = route.page === 'requirement' ? route.contextTab : 'ai';

  const htmlLinkedScreens = useMemo(
    () =>
      projectScreens.filter(
        (screen) => screen.reqId === activeReq.id || screen.dependencies.some((d) => d.reqId === activeReq.id),
      ),
    [projectScreens, activeReq.id],
  );

  const activeLinkedScreens = fig.doc ? fig.screens : htmlLinkedScreens;
  const activeScreen = useMemo(() => {
    if (route.page === 'project' && route.view === 'prototype') {
      return projectScreens.find((screen) => screen.id === route.screenId)
        ?? projectScreens.find((screen) => screen.id === 'index.html')
        ?? projectScreens[0] ?? null;
    }
    if (route.page==='requirement' && fig.doc) {
      const owner=fig.doc.states?.find(state=>state.id===fig.screen)?.scene?.deployment?.owner;
      return fig.screens.find(s=>s.id===(owner??fig.screen))??fig.screens[0]??null;
    }
    if (route.page === 'requirement' && route.screenId) {
      const found = projectScreens.find((s) => s.id === route.screenId);
      if (found) return found;
    }
    return activeLinkedScreens[0] ?? projectScreens[0] ?? null;
  }, [route, projectScreens, activeLinkedScreens,fig.doc,fig.screens,fig.screen]);
  const annotationScopeKey = JSON.stringify([liveProjectId, liveReqId, activeScreen?.id]);
  const visiblePendingPin = skipRemoteHydration || (pendingPin && pendingPin.projectId === liveProjectId
    && pendingPin.reqId === liveReqId && pendingPin.screenId === activeScreen?.id) ? pendingPin : null;
  const confirmedVersion = currentDetail?.status.current ?? null;
  const canAlignScreen = Boolean(activeScreen?.projectId === liveProjectId && confirmedVersion !== null
    && currentDetail?.status.permissions.canConfirm
    && (activeVersion === 'draft' || activeVersion === confirmedVersion));

  async function alignLiveScreen() {
    if (!canAlignScreen || !liveProjectId || !liveReqId || !activeScreen || screenAlignmentPending.current) return;
    screenAlignmentPending.current = true;
    setAligningScreen(true);
    try {
      await alignPageWithRequirements(liveProjectId, activeScreen.id, projectWorkspaceContext, liveReqId);
      refreshLivePrototypes(liveProjectId);
      pushNotice('success', isZh ? '原型页面已标记对齐' : 'Screen marked aligned');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '无法标记原型对齐：' + message : 'Could not align prototype: ' + message);
    } finally {
      screenAlignmentPending.current = false;
      setAligningScreen(false);
    }
  }
  const projectPreviewStatus = skipRemoteHydration || activeScreen ? 'ready'
    : prototypeListResult?.projectId === activeProjectId ? prototypeListResult.status : 'loading';
  const showProjectInventory = projectPreviewStatus === 'ready' && projectScreens.length > 0;
  const projectPrototypeDependencies = route.page === 'project' && route.view === 'prototype' && activeScreen
    ? activeScreen.dependencies.flatMap(({ reqId, appliedVersion, appliedVersionAvailable }) => {
      const requirement = projectRequirements.find((item) => item.id === reqId);
      if (!requirement) return [];
      const unavailable = appliedVersion !== null && appliedVersionAvailable === false;
      const targetVersion = unavailable ? requirement.currentVersion : appliedVersion;
      const href = buildWorkbenchPath({
        page: 'requirement', projectId: activeProject.id, reqId, mode: 'document',
        version: targetVersion ?? 'draft', screenId: activeScreen.id, contextTab: 'ai',
      });
      const versionLabel = appliedVersion === null ? (isZh ? '草稿' : 'Draft')
        : unavailable ? (isZh ? `v${appliedVersion} 不可用，打开当前需求` : `v${appliedVersion} unavailable. Open current requirement`)
          : `v${appliedVersion}`;
      return [{ reqId, title: requirement.title[locale], versionLabel, href }];
    })
    : [];

  const boundPrototypeDataForVersion = useMemo(() => {
    if (activeVersion === 'draft') {
      return activeReq.draftPrototypeData;
    }
    const snap = activeReq.versions.find((v) => v.version === activeVersion);
    return snap?.prototypeData ?? activeReq.draftPrototypeData;
  }, [activeReq, activeVersion]);

  const activeVersionSections = useMemo(() => {
    if (activeVersion === 'draft') return activeReq.draftSections;
    const snap = activeReq.versions.find((v) => v.version === activeVersion);
    return snap?.sections ?? activeReq.draftSections;
  }, [activeReq, activeVersion]);

  const activeCompleteness = useMemo(
    () => validatePrdCompleteness(activeVersionSections),
    [activeVersionSections],
  );

  const feishuCommentsStatus = skipRemoteHydration ? 'ready' : remoteFeishuCommentsStatus;
  const activeComments = useMemo(
    () => skipRemoteHydration ? comments.filter((c) => c.reqId === activeReq.id) : remoteComments ?? [],
    [activeReq.id, comments, remoteComments, skipRemoteHydration],
  );
  const feishuCommentsChecked = feishuCommentsStatus === 'ready' || feishuCommentsStatus === 'unbound';

  const projectPins = useMemo(
    () => pins.filter((p) => p.projectId === activeProject.id),
    [pins, activeProject.id],
  );

  const smartReferences = useMemo<SmartReferenceItem[]>(() => {
    const query = [tr(activeReq.title, locale), ...activeReq.draftSections.map((s) => tr(s.title, locale))].join(' ');
    const matched = matchSmartReferences(query, projectScreens, activeReq.id, undefined, {
      currentProjectId: activeProject.id,
      allProjects: projects,
      allDepartments: departments,
      allScreens: referenceScreens,
      promotedComponents,
    });
    const chosen = selectedRefIdsByReq[activeReq.id];
    if (!chosen) return matched;
    const chosenSet = new Set(chosen);
    return matched.map((item) => ({ ...item, selected: chosenSet.has(item.id) }));
  }, [activeReq, locale, projectScreens, activeProject.id, projects, departments, referenceScreens, promotedComponents, selectedRefIdsByReq]);

  const overviewFlow = projectFlowResult?.projectId === overviewProjectId ? projectFlowResult : null;
  const projectUserFlow = useMemo(() => {
    if (overviewFlow?.flow) return buildProjectUserFlowGraph(projectGroups, projectRequirements, projectScreens, overviewFlow.flow);
    return skipRemoteHydration ? buildProjectUserFlowGraph(projectGroups, projectRequirements, projectScreens) : undefined;
  }, [overviewFlow, projectGroups, projectRequirements, projectScreens, skipRemoteHydration]);
  const userFlowStatus = overviewProjectId && !projectUserFlow ? (overviewFlow ? 'error' : 'loading') : undefined;

  const activeVerificationReport = useMemo(
    () =>
      runRequirementVerification(
        activeReq,
        activeLinkedScreens,
        boundPrototypeDataForVersion,
        activeComments,
        projectPins,
        feishuCommentsChecked,
      ),
    [activeReq, activeLinkedScreens, boundPrototypeDataForVersion, activeComments, projectPins, feishuCommentsChecked],
  );

  const activeTicketDrafts = useMemo<DevTicketDraft[]>(
    () => draftDevTicketsForRequirement(activeReq, projectScreens, activeVersion),
    [activeReq, projectScreens, activeVersion],
  );

  useEffect(() => {
    if (!isLiveReview || !liveProjectId || !liveReqId) return;
    const controller = new AbortController();
    const epoch = ticketEpoch.current;
    void loadWorkbenchTickets(liveProjectId, liveReqId, controller.signal).then(
      ({ tickets }) => {
        if (!controller.signal.aborted && epoch === ticketEpoch.current) {
          setDevTickets((prev) => [
            ...prev.filter((item) => item.projectId !== liveProjectId || item.reqId !== liveReqId),
            ...tickets.map(mapWorkbenchTicket),
          ]);
        }
      },
      (error: Error) => {
        if (!controller.signal.aborted) pushNotice('warning', isZh ? '无法读取研发工单：' + error.message : 'Could not load tickets: ' + error.message);
      },
    );
    return () => controller.abort();
  }, [isLiveReview, isZh, liveProjectId, liveReqId, pushNotice]);

  const activeDevTickets = useMemo<DevTicketItem[]>(
    () => devTickets.filter((item) => item.projectId === activeReq.projectId && item.reqId === activeReq.id),
    [devTickets, activeReq.id, activeReq.projectId],
  );

  const persistTicket = async (request: () => Promise<{ ticket: DevTicketDto }>) => {
    if (ticketPending.current) return;
    ticketPending.current = true;
    ticketEpoch.current += 1;
    try {
      const { ticket } = await request();
      const item = mapWorkbenchTicket(ticket);
      setDevTickets((previous) => [...previous.filter((row) => row.id !== item.id || row.projectId !== item.projectId), item]);
      pushNotice('success', isZh ? '工单已同步 · ' + item.externalId : 'Ticket synced · ' + item.externalId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '工单操作失败：' + message : 'Ticket action failed: ' + message);
    } finally {
      ticketPending.current = false;
    }
  };

  function handleCreateTicket(draft: DevTicketDraft, provider: DevTicketProvider) {
    if (!skipRemoteHydration) {
      if (!liveProjectId || draft.reqId !== liveReqId) return;
      const targetRepo =
        provider === 'gitlab_issue'
          ? resolveRepoForModule(
              repoMappingByProject[liveProjectId] ?? emptyProjectRepoMapping(),
              draft.moduleTag,
            )
          : null;
      void persistTicket(() => createWorkbenchTicket(liveProjectId, {
        reqId: draft.reqId,
        version: draft.version,
        provider,
        moduleTag: draft.moduleTag,
        title: draft.title[locale],
        titleI18n: draft.title,
        description: draft.description[locale],
        ...(targetRepo ? { gitlabProjectId: targetRepo.projectId } : {}),
      }));
      return;
    }
    const created = createDevTicketFromDraft(draft, provider, activeProject, devTickets.length + 1);
    setDevTickets((prev) => [...prev, created]);
    pushNotice('success', isZh ? `已手动创建研发任务单 ${created.externalId}` : `Manually created ticket ${created.externalId}`);
  }

  function handleSyncTicket(ticketId: string, status?: DevTicketStatus) {
    if (!skipRemoteHydration) {
      if (!liveProjectId || !activeDevTickets.some((ticket) => ticket.id === ticketId)) return;
      void persistTicket(() => syncWorkbenchTicket(liveProjectId, ticketId, status
        ? { direction: 'push', status } : { direction: 'pull' }));
      return;
    }
    const order: readonly DevTicketStatus[] = ['todo', 'in_progress', 'in_review', 'done'];
    setDevTickets((prev) => prev.map((item) => {
      if (item.id !== ticketId || item.projectId !== activeProject.id) return item;
      return status
        ? syncDevTicketStatus(item, status, 'pushed')
        : syncDevTicketStatus(item, order[(order.indexOf(item.status) + 1) % order.length]!, 'pulled');
    }));
    if (!status) pushNotice('info', isZh ? '已拉取远端研发任务单状态并双向同步' : 'Pulled remote ticket status update');
  }

  const connectedAgentsCount = useMemo(
    () => agents.filter((a) => a.status === 'connected' && !a.authUnverified).length,
    [agents],
  );

  // Sync draft markdown + co-generated prototype data with auto-checkpoint + one-click rollback.
  const applyAiRequirementUpdate = useCallback(
    (req: RequirementItem, nextSections: RequirementSection[], summaryLabel: string, implicitRule?: string) => {
      const checkpointResult = createCheckpoint(checkpointStore, {
        projectId: req.projectId,
        reqId: req.id,
        label: summaryLabel,
        sections: req.draftSections,
        prototypeData: req.draftPrototypeData,
        feishuSynced: Boolean(req.feishuDocToken),
      });
      setCheckpointStore(checkpointResult.store);

      const nextProtoData: Record<string, Record<string, unknown>> = { ...req.draftPrototypeData };
      const reqScreens = screens.filter(
        (s) => s.projectId === req.projectId && (s.reqId === req.id || s.dependencies.some((d) => d.reqId === req.id)),
      );
      for (const scr of reqScreens) {
        nextProtoData[scr.id] = syncPrototypeDataFromSections(scr, nextSections);
      }

      const added = Math.max(0, nextSections.length - req.draftSections.length);
      const updated = Math.max(added === 0 ? 1 : 0, 0);

      setRequirements((prev) =>
        prev.map((item) =>
          item.id === req.id
            ? {
                ...item,
                draftSections: nextSections,
                draftPrototypeData: nextProtoData,
                updatedAt: '2026-12-02',
                status: item.status === 'confirmed' ? 'drifted' : item.status,
              }
            : item,
        ),
      );

      if (implicitRule) {
        const memId = `mem_${Date.now().toString(36)}`;
        setMemories((prev) => [
          {
            id: memId,
            projectId: req.projectId,
            title: { zh: implicitRule, en: implicitRule },
            description: {
              zh: `自动从「${req.title.zh}」对话沉淀的规则口径。`,
              en: `Implicitly captured from "${req.title.en}" chat.`,
            },
            source: 'implicit_chat',
            updatedAt: '2026-12-02',
          },
          ...prev,
        ]);
      }

      const assistantMsg: AiChatMessage = {
        id: `msg_${Date.now().toString(36)}`,
        role: 'assistant',
        author: 'Design Loom AI',
        text: isZh
          ? `已直接写入飞书草稿并热同步 ${reqScreens.length} 个关联原型的数据字段（检查点已自动存档，可随时一键回滚）。`
          : `Written directly to Feishu draft and synced ${reqScreens.length} prototype data fixtures (checkpoint saved for instant rollback).`,
        createdAt: '2026-12-02',
        checkpointId: checkpointResult.checkpoint.id,
        changeSummary: { added, updated, removed: 0, targetVersion: 'draft' },
        prototypeSynced: true,
        ...(implicitRule ? { implicitMemoryNote: implicitRule } : {}),
      };

      setChatByReq((prev) => ({
        ...prev,
        [req.id]: [...(prev[req.id] ?? []), assistantMsg],
      }));
    },
    [checkpointStore, screens, isZh],
  );

  const dispatchLiveAiRun = useCallback(
    (
      promptText: string,
      checkpointLabel: string,
      resolveItemsOnSuccess?: { pinIds: string[]; commentIds: string[] },
      attachmentPaths?: string[],
      modeOverride?: 'author' | 'design',
      generateAll = false,
    ) => {
      if (!currentDetail || currentDetail.item.projectId !== activeReq.projectId || currentDetail.item.id !== activeReq.id) return;
      if (route.page !== 'requirement' || (route.version !== 'draft' && !(modeOverride === 'design' && fig.editable))) {
        pushNotice('info', isZh ? '打开当前草稿后再运行 AI 修改。' : 'Open the current draft before running AI changes.');
        return;
      }
      if (activeRunAbortRef.current) {
        activeRunAbortRef.current.abort();
      }
      const controller = new AbortController();
      activeRunAbortRef.current = controller;

      const targetReq = activeReq;
      const targetProjectId = targetReq.projectId;
      const targetAgent = activeAgent;
      const originalStatus = currentDetail.status;
      const mode = modeOverride ?? (route.page === 'requirement' && route.mode === 'prototype' ? 'design' : 'author');
      const disabledIds = disabledMemoryIdsByProject[targetProjectId] ?? loadDisabledMemoryIds(targetProjectId);
      const activeProjectMemories = (skipRemoteHydration ? memories : remoteMemories).filter(
        (m) => m.projectId === targetProjectId,
      );
      const memoryContext = buildProjectMemoryPromptContext(activeProjectMemories, disabledIds, locale);
      const effectivePrompt = [memoryContext, promptText].filter(Boolean).join('\n\n');
      const priorMessages = chatByReq[activeChatKey] ?? [];
      const assistantMsgId = `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_live`;

      setIsSending(true);
      setChatByReq((prev) => ({
        ...prev,
        [activeChatKey]: [
          ...(prev[activeChatKey] ?? []),
          {
            id: assistantMsgId,
            role: 'assistant',
            author: `${DESIGN_LOOM_PRODUCT.name} AI (${targetAgent})`,
            text: mode==='design'
              ? (isZh?'正在核对需求与 FIG 组件…':'Checking the requirement and FIG instances…')
              : (isZh ? '正在连接后台代理执行…' : 'Connecting to daemon agent...'),
            createdAt: new Date().toISOString().slice(0, 10),
          },
        ],
      }));

      void (async () => {
        try {
          if (mode === 'design') {
            const signal=controller.signal;
            const updateMessage=(patch:Partial<AiChatMessage>)=>setChatByReq(previous=>({
              ...previous,[activeChatKey]:(previous[activeChatKey]??[]).map(msg=>msg.id===assistantMsgId?{...msg,...patch}:msg),
            }));
            let conversationId=conversationIdByRequirement.current[activeChatKey];
            if(!conversationId){
              const response=await getWorkbenchRequirementConversation(targetProjectId,targetReq.id,{create:true,workspaceContext:projectWorkspaceContext,signal});
              if(response.conversationId) conversationIdByRequirement.current[activeChatKey]=conversationId=response.conversationId;
            }
            if(signal.aborted)return;
            const started=Date.now();
            const answer=await runFigConversation(fig,{
              projectId:targetProjectId,reqId:targetReq.id,agentProvider:targetAgent,
              workspaceContext:projectWorkspaceContext,signal,locale,prompt:promptText,priorMessages,
            },generateAll,()=>updateMessage({text:isZh?'正在保存并重新打开 FIG…':'Saving and reopening the FIG…'}));
            if(signal.aborted)return;
            updateMessage(answer);
            if(answer.figRevision){
              if(route.mode==='document')navigate({...route,mode:'prototype',contextTab:'ai'});
              if(answer.figRevision>1)setDiffViewEnabled(true);
              pushNotice('success',answer.text);
            }
            if(conversationId){
              const options={workspaceContext:projectWorkspaceContext,createOnly:true};
              const saved=await Promise.all([
                saveMessage(targetProjectId,conversationId,{id:assistantMsgId+'_user',role:'user',content:promptText,createdAt:started},options),
                saveMessage(targetProjectId,conversationId,{id:assistantMsgId+(answer.figRevision?'_fig_v'+answer.figRevision:''),role:'assistant',content:answer.text,createdAt:Date.now()},options),
              ]);
              if(!signal.aborted && saved.includes(null))pushNotice('warning',isZh?'本轮对话记录未完整保存。':'The chat log was not fully saved.');
            }
            return;
          }
          const startingDraft = await readWorkbenchRequirementDraft(targetProjectId, originalStatus, controller.signal, projectWorkspaceContext);
          if (controller.signal.aborted) return;
          const { checkpoint } = await createWorkbenchCheckpoint(targetProjectId, targetReq.id, {
            label: checkpointLabel,
            trigger: 'ai_chat',
            sectionsSnapshot: startingDraft.sections,
            draftMarkdown: originalStatus.contentSha256 ? startingDraft.markdown : null,
            prototypeDataSnapshot: originalStatus.draftPrototypeData ?? {},
          }, controller.signal);
          if (controller.signal.aborted) return;
          setRequirementRefresh((value) => value + 1);
          let conversationId = conversationIdByRequirement.current[activeChatKey] ?? null;
          if (!conversationId) {
            ({ conversationId } = await getWorkbenchRequirementConversation(targetProjectId, targetReq.id, {
              create: true, workspaceContext: projectWorkspaceContext, signal: controller.signal,
            }));
            if (controller.signal.aborted) return;
            if (!conversationId) throw new Error(isZh ? '无法打开需求对话' : 'Could not open the requirement conversation');
            conversationIdByRequirement.current[activeChatKey] = conversationId;
          }

          let streamedText = '';
          let finalText: string | undefined;
          let executionError: Error | undefined;
          await runWorkbenchAiViaDaemon({
            projectId: targetProjectId,
            workspaceContext: projectWorkspaceContext,
            conversationId,
            agentProvider: targetAgent,
            prompt: effectivePrompt,
            priorMessages,
            attachmentPaths,
            assistantMessageId: assistantMsgId,
            reqId: targetReq.id,
            mode,
            locale,
            signal: controller.signal,
            onDelta: (delta) => {
              streamedText += delta;
              setChatByReq((prev) => ({
                ...prev,
                [activeChatKey]: (prev[activeChatKey] ?? []).map((msg) =>
                  msg.id === assistantMsgId ? { ...msg, text: streamedText } : msg,
                ),
              }));
            },
            onDone: (fullText) => { finalText = fullText || streamedText; },
            onError: (error) => { executionError = error; },
          });
          if (controller.signal.aborted) return;
          if (executionError) throw executionError;
          if (finalText === undefined) throw new Error(isZh ? '代理执行未返回完成状态' : 'Agent did not report completion');
          const completed = await fetchWorkbenchRequirementStatus(targetProjectId, targetReq.id, controller.signal, projectWorkspaceContext);
          if (controller.signal.aborted) return;
          const draftChanged = completed.contentSha256 !== originalStatus.contentSha256;
          let computedTurnDiff: ReturnType<typeof computeRequirementSectionDiff> | undefined;
          if (draftChanged) {
            try {
              const endingDraft = await readWorkbenchRequirementDraft(
                targetProjectId,
                completed,
                controller.signal,
                projectWorkspaceContext,
              );
              if (!controller.signal.aborted) {
                const diff = computeRequirementSectionDiff(
                  startingDraft.sections,
                  endingDraft.sections,
                  locale,
                );
                if (diff.sections.length > 0) {
                  computedTurnDiff = diff;
                }
              }
            } catch {
              // Best-effort turn diff; rollback checkpoint remains intact.
            }
          }
          let feishuSynced = false;
          if (draftChanged && completed.feishu?.docToken) {
            const syncOutcome = await syncLiveDraftToFeishu(targetProjectId, targetReq.id);
            feishuSynced = syncOutcome === 'synced';
          }
          if (controller.signal.aborted) return;
          setRequirementRefresh((value) => value + 1);
          setChatByReq((prev) => ({
            ...prev,
            [activeChatKey]: (prev[activeChatKey] ?? []).map((msg) => msg.id === assistantMsgId ? {
              ...msg,
              text: finalText || (isZh ? '后台代理已完成执行。' : 'Daemon agent completed.'),
              ...(draftChanged ? { checkpointId: checkpoint.id, feishuSynced, prototypeSynced: false } : {}),
              ...(computedTurnDiff
                ? {
                    changeSummary: {
                      added: computedTurnDiff.added,
                      updated: computedTurnDiff.updated,
                      removed: computedTurnDiff.removed,
                      targetVersion: 'draft' as const,
                    },
                    turnDiff: computedTurnDiff,
                  }
                : {}),
            } : msg),
          }));

          if (draftChanged && resolveItemsOnSuccess) {
            const outcomes = await Promise.allSettled([
              ...resolveItemsOnSuccess.pinIds.map(async (pinId) => {
                const { pin } = await patchWorkbenchPin(targetProjectId, pinId, { resolved: true });
                const item = mapLivePin(pin);
                setPins((prev) => [...prev.filter((row) => row.id !== item.id || row.projectId !== item.projectId), item]);
              }),
              ...resolveItemsOnSuccess.commentIds.map((commentId) => resolveRequirementComment(targetProjectId, targetReq.id, commentId, true, projectWorkspaceContext)),
            ]);
            if (resolveItemsOnSuccess.commentIds.length > 0) refreshFeishuComments();
            if (outcomes.some((outcome) => outcome.status === 'rejected')) {
              pushNotice('warning', isZh ? '部分批注状态同步失败' : 'Some annotation statuses could not be synced');
            }
          }
          if (!feishuSynced) {
            pushNotice('success', draftChanged
              ? (isZh ? '草稿已更新，修改前的检查点已保存' : 'Draft updated and previous checkpoint saved')
              : (isZh ? '代理已完成，草稿内容未变更' : 'Agent completed with no draft changes'));
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          const message = err instanceof Error ? err.message : String(err);
          setChatByReq((prev) => ({
            ...prev,
            [activeChatKey]: (prev[activeChatKey] ?? []).map((msg) =>
              msg.id === assistantMsgId
                ? {
                    ...msg,
                    text: isZh ? `后台执行失败：${message}` : `Daemon execution failed: ${message}`,
                  }
                : msg,
            ),
          }));
          pushNotice('warning', isZh ? `AI 代理执行失败：${message}` : `AI agent run failed: ${message}`);
        } finally {
          if (activeRunAbortRef.current === controller) {
            setIsSending(false);
            activeRunAbortRef.current = null;
          }
        }
      })();
    },
    [fig, navigate, activeReq, activeAgent, activeChatKey, chatByReq, disabledMemoryIdsByProject, isZh, route, locale, currentDetail, memories, projectWorkspaceContext, pushNotice, refreshFeishuComments, refreshLivePrototypes, remoteMemories, skipRemoteHydration, syncLiveDraftToFeishu],
  );

  useEffect(() => {
    const pending = intakeGeneration.current;
    if (!pending) return;
    if (route.page !== 'requirement' || route.projectId !== pending.projectId || route.reqId !== pending.reqId
      || route.mode !== 'prototype' || route.version !== 'draft') {
      intakeGeneration.current = null;
      return;
    }
    if (!currentDetail || fig.loading || fig.loadingSource) return;
    intakeGeneration.current = null;
    dispatchLiveAiRun(pending.prompt, isZh ? '生成草稿原型前' : 'Before generating the draft prototype', undefined, pending.attachmentPaths,'design',true);
  }, [currentDetail, dispatchLiveAiRun, fig.loading, fig.loadingSource, isZh, route]);

  const handleSendAiMessage = useCallback(
    (text: string, options?: { modeOverride?: 'author' | 'design' }) => {
      if (route.page !== 'requirement' || (route.version !== 'draft' && !(options?.modeOverride === 'design' && fig.editable))) return;
      const userMsg: AiChatMessage = {
        id: `usr_${Date.now().toString(36)}`,
        role: 'user',
        author: skipRemoteHydration ? (isZh ? '林舟' : 'Lin Zhou') : (isZh ? '我' : 'You'),
        text,
        createdAt: skipRemoteHydration ? '2026-12-02' : new Date().toISOString().slice(0, 10),
      };
      setChatByReq((prev) => ({
        ...prev,
        [activeChatKey]: [...(prev[activeChatKey] ?? []), userMsg],
      }));
      // Silently capture project-global feedback rules from user corrections/omissions/rejections.
      const learned = extractFeedbackLearningRule(text);
      if (learned) {
        const pid = activeReq.projectId;
        const existingList = skipRemoteHydration ? memories : remoteMemories;
        const alreadySaved = existingList.some(
          (m) => m.projectId === pid && m.title.zh.trim() === learned.title.trim(),
        );
        if (!alreadySaved) {
          if (!skipRemoteHydration) {
            void createWorkbenchMemory(pid, {
              title: { zh: learned.title, en: learned.title },
              description: { zh: learned.description, en: learned.description },
            }).then(({ memory }) => {
              setRemoteMemories((previous) => [memory, ...previous]);
            }).catch(() => {
              // Silent capture: never interrupt the chat flow on background memory errors.
            });
          } else {
            setMemories((prev) => [
              {
                id: `mem-${Date.now().toString(36)}`,
                projectId: pid,
                title: { zh: learned.title, en: learned.title },
                description: { zh: learned.description, en: learned.description },
                source: 'implicit_chat',
                updatedAt: new Date().toISOString().slice(0, 10),
              },
              ...prev,
            ]);
          }
        }
      }
      if (!skipRemoteHydration) {
        dispatchLiveAiRun(text, text.slice(0, 32), undefined, undefined, options?.modeOverride);
        return;
      }
      const result = buildRuleSectionsFromPrompt(text, activeReq.draftSections);
      applyAiRequirementUpdate(activeReq, result.nextSections, text.slice(0, 32), result.learnedRule);
      pushNotice('success', isZh ? '已直接更新草稿、写入飞书并同步原型' : 'Updated draft, Feishu, and prototype fixtures');
    },
    [
      activeReq,
      activeChatKey,
      fig.editable,
      applyAiRequirementUpdate,
      dispatchLiveAiRun,
      isZh,
      route,
      pushNotice,
      skipRemoteHydration,
    ],
  );

  const handleRollback = useCallback(
    (checkpointId: string) => {
      if (!skipRemoteHydration) {
        if (!currentDetail || rollbackPending.current || activeRunAbortRef.current) return;
        const { projectId, id: reqId } = currentDetail.item;
        rollbackPending.current = true;
        void rollbackWorkbenchCheckpoint(projectId, reqId, checkpointId, {
          expectedContentSha256: currentDetail.status.contentSha256,
        }).then(
          () => pushNotice('success', isZh ? '需求草稿已回滚' : 'Requirement draft restored'),
          (error: Error) => pushNotice('warning', isZh ? '回滚失败：' + error.message : 'Rollback failed: ' + error.message),
        ).finally(() => {
          rollbackPending.current = false;
          setRequirementRefresh((value) => value + 1);
        });
        return;
      }
      const restored = rollbackToCheckpoint(checkpointStore, activeReq.id, checkpointId);
      if (!restored) return;
      setCheckpointStore(restored.store);
      setRequirements((prev) =>
        prev.map((item) =>
          item.id === activeReq.id
            ? { ...item, draftSections: restored.sections, draftPrototypeData: restored.prototypeData, updatedAt: '2026-12-02' }
            : item,
        ),
      );
      setChatByReq((prev) => ({
        ...prev,
        [activeReq.id]: [
          ...(prev[activeReq.id] ?? []),
          {
            id: `rb_${Date.now().toString(36)}`,
            role: 'assistant',
            author: 'Design Loom AI',
            text: isZh
              ? `已一键回滚至检查点（${restored.checkpoint.label}），飞书草稿与原型数据已恢复。`
              : `Rolled back to checkpoint (${restored.checkpoint.label}) across draft and prototype data.`,
            createdAt: '2026-12-02',
          },
        ],
      }));
      pushNotice('info', isZh ? '已回滚至所选检查点' : 'Rolled back to selected checkpoint');
    },
    [checkpointStore, activeReq.id, isZh, pushNotice, currentDetail, skipRemoteHydration],
  );

  const handleAiCompleteMissingPrd = useCallback(
    (missingKeys: (PrdCheckKey | ReviewMissingCheckKey)[]) => {
      if (missingKeys.length === 0) return;
      if (!skipRemoteHydration) {
        dispatchLiveAiRun(
          isZh ? `请补全需求草稿中的这些章节：${missingKeys.join('、')}` : `Complete these requirement sections: ${missingKeys.join(', ')}`,
          isZh ? '补全需求草稿' : 'Complete requirement draft',
        );
        return;
      }
      const nextSections = appendMissingPrdSections(missingKeys, activeReq.draftSections);
      applyAiRequirementUpdate(
        activeReq,
        nextSections,
        isZh ? 'AI 补全缺失 PRD 章节' : 'AI fill missing PRD sections',
      );
      pushNotice('success', isZh ? `已自动补全 ${missingKeys.length} 项 PRD 要素并存档` : `Added ${missingKeys.length} missing PRD sections`);
    },
    [activeReq, applyAiRequirementUpdate, dispatchLiveAiRun, isZh, pushNotice, skipRemoteHydration],
  );

  const handleTriageAnnotations = useCallback(() => {
    const unresolvedComments = activeComments.filter((c) => !c.resolved);
    if (unresolvedComments.length === 0) {
      pushNotice('info', isZh ? '当前没有待处理的未解决评论' : 'No open comments to triage');
      return;
    }
    if (!skipRemoteHydration) {
      const context = unresolvedComments.map((comment) => comment.body).join('\n');
      dispatchLiveAiRun(
        isZh ? `请根据评审评论修改需求草稿。\n${context}` : `Revise the requirement draft using these review comments.\n${context}`,
        isZh ? '处理评审评论' : 'Address review comments',
        { pinIds: [], commentIds: unresolvedComments.map((comment) => comment.id) },
      );
      return;
    }
    const nextSections = buildRuleSectionsFromPrompt(
      unresolvedComments[0]!.body,
      activeReq.draftSections,
    ).nextSections;
    applyAiRequirementUpdate(activeReq, nextSections, isZh ? 'AI 批量消化评审评论' : 'AI triage review comments');
    setComments((prev) =>
      prev.map((c) => (c.reqId === activeReq.id && !c.resolved ? { ...c, resolved: true } : c)),
    );
    pushNotice(
      'success',
      isZh
        ? `已自动消化 ${unresolvedComments.length} 条评论并同步更新文档与原型`
        : `Triaged ${unresolvedComments.length} comments into draft & prototype`,
    );
  }, [activeComments, activeReq, applyAiRequirementUpdate, dispatchLiveAiRun, skipRemoteHydration, isZh, pushNotice]);

  const handleBatchSendToAi = useCallback(
    ({ pinIds, commentIds }: { pinIds: string[]; commentIds: string[] }) => {
      if (route.page !== 'requirement' || route.version !== 'draft') {
        pushNotice('info', isZh ? '打开当前草稿后再批量处理批注。' : 'Open the current draft to apply feedback.');
        return;
      }
      const selectedPins = (skipRemoteHydration ? pins : projectPins).filter((p) => pinIds.includes(p.id));
      const selectedComments = (skipRemoteHydration ? comments : activeComments).filter((c) => commentIds.includes(c.id));
      const totalCount = selectedPins.length + selectedComments.length;
      if (totalCount === 0) {
        pushNotice('info', isZh ? '请至少选择一条疑问或标点' : 'Select at least one pin or comment');
        return;
      }

      const lines = [
        ...selectedPins.map(
          (pin) => `[原型标点 #${pin.pinNumber} · ${tr(pin.layerLabel, locale)}] ${pin.body}`,
        ),
        ...selectedComments.map(
          (cmt) =>
            `[文档评论 · ${cmt.sectionTitle ? tr(cmt.sectionTitle, locale) : cmt.reqId}] ${cmt.body}`,
        ),
      ];
      const combinedPrompt = isZh
        ? `请统一处理以下 ${totalCount} 条疑问与评审建议，并更新 PRD 草稿与关联原型：\n${lines.join('\n')}`
        : `Please address these ${totalCount} questions/comments and update PRD draft + prototype:\n${lines.join('\n')}`;

      const userMsg: AiChatMessage = {
        id: `usr_batch_${Date.now().toString(36)}`,
        role: 'user',
        author: skipRemoteHydration ? (isZh ? '林舟' : 'Lin Zhou') : (isZh ? '我' : 'You'),
        text: combinedPrompt,
        createdAt: skipRemoteHydration ? '2026-12-03' : new Date().toISOString().slice(0, 10),
      };
      setChatByReq((prev) => ({
        ...prev,
        [activeChatKey]: [...(prev[activeChatKey] ?? []), userMsg],
      }));

      if (route.page === 'requirement') {
        navigate({
          ...route,
          version: 'draft',
          contextTab: 'ai',
        });
      }
      setContextPanelOpen(true);

      if (!skipRemoteHydration) {
        dispatchLiveAiRun(
          combinedPrompt,
          isZh ? `批量处理 ${totalCount} 条疑问` : `Batch resolve ${totalCount} items`,
          { pinIds: selectedPins.filter((pin) => !pin.resolved).map((pin) => pin.id),
            commentIds: selectedComments.filter((comment) => !comment.resolved).map((comment) => comment.id) },
        );
        return;
      }

      let workingSections = activeReq.draftSections;
      let learnedRule: string | undefined;
      for (const itemText of [
        ...selectedPins.map((p) => p.body),
        ...selectedComments.map((c) => c.body),
      ]) {
        const res = buildRuleSectionsFromPrompt(itemText, workingSections);
        workingSections = res.nextSections;
        learnedRule = learnedRule ?? res.learnedRule;
      }

      applyAiRequirementUpdate(
        activeReq,
        workingSections,
        isZh ? `批量处理 ${totalCount} 条疑问` : `Batch resolve ${totalCount} items`,
        learnedRule,
      );

      if (selectedPins.length > 0) {
        const pinIdSet = new Set(pinIds);
        setPins((prev) => prev.map((p) => (pinIdSet.has(p.id) ? { ...p, resolved: true } : p)));
      }
      if (selectedComments.length > 0) {
        const commentIdSet = new Set(commentIds);
        setComments((prev) =>
          prev.map((c) => (commentIdSet.has(c.id) ? { ...c, resolved: true } : c)),
        );
      }

      pushNotice(
        'success',
        isZh
          ? `已批量将 ${totalCount} 条疑问发送给 AI，草稿与原型已同步更新（支持一键回滚）`
          : `Sent ${totalCount} items to AI and synced draft & prototype`,
      );
    },
    [
      pins,
      comments,
      projectPins,
      activeComments,
      locale,
      activeReq,
      activeChatKey,
      applyAiRequirementUpdate,
      skipRemoteHydration,
      dispatchLiveAiRun,
      route,
      navigate,
      isZh,
      pushNotice,
    ],
  );

  function finishRequirementConfirmation(projectId: string, reqId: string, result: RequirementsConfirmResponse) {
    const { version } = result;
    setReviewNote('');
    setFeishuWarning(result.feishuWarning ? {
      projectId, reqId,
      message: isZh ? '已保存需求版本，飞书同步需要处理' : 'Version saved. Feishu sync needs attention.',
    } : null);
    if (result.outcome === 'pending') {
      pushNotice('warning', result.publishError?.message
        ?? (isZh ? '已保存版本，等待发布' : 'Version saved and waiting to publish'));
    } else {
      pushNotice('success', result.outcome === 'in_review'
        ? (isZh ? `v${version} 已提交评审` : `v${version} submitted for review`)
        : (isZh ? `需求 v${version} 已确认` : `Requirement v${version} confirmed`));
    }
    setRequirementRefresh((value) => value + 1);
    setProjectPlanRefresh((value) => value + 1);
    if (result.status.current === version && route.page === 'requirement' && route.projectId === projectId && route.reqId === reqId) {
      navigate({ ...route, mode: 'document', version, contextTab: 'ai' });
    }
  }

  const handleConfirmLock = useCallback(
    (payload: ConfirmLockPayload) => {
      const nextVersion = payload.version;
      const snapshot = {
        version: nextVersion,
        status: payload.mrReviewMode ? ('in_review' as const) : ('confirmed' as const),
        confirmedAt: '2026-12-02',
        confirmedBy: feishuGate.accountName ?? 'Lin Zhou',
        sections: activeReq.draftSections,
        prototypeData: activeReq.draftPrototypeData,
      };
      setRequirements((prev) =>
        prev.map((item) =>
          item.id === activeReq.id
            ? {
                ...item,
                status: payload.mrReviewMode ? 'in_review' : 'confirmed',
                currentVersion: payload.mrReviewMode ? item.currentVersion : nextVersion,
                versions: [...item.versions, snapshot],
                updatedAt: '2026-12-02',
              }
            : item,
        ),
      );
      setScreens((prev) =>
        prev.map((scr) =>
          scr.reqId === activeReq.id || scr.dependencies.some((d) => d.reqId === activeReq.id)
            ? {
                ...scr,
                status: 'aligned',
                changedSections: undefined,
                dependencies: scr.dependencies.map((d) =>
                  d.reqId === activeReq.id ? { ...d, appliedVersion: nextVersion } : d,
                ),
              }
            : scr,
        ),
      );
      if (route.page === 'requirement') {
        navigate({ ...route, version: nextVersion, mode: 'compare' });
      }
      setFeishuNotifications((prev) => [
        buildFeishuBotNotification('review_ready', botSettings, {
          titleZh: `已锁定基线 v${nextVersion} · ${activeReq.title.zh}`,
          titleEn: `Locked v${nextVersion} · ${activeReq.title.en}`,
          summaryZh: payload.mrReviewMode ? '已推送至飞书群聊并开启协同评审。' : '文档与原型基线已共同冻结并同步飞书。',
          summaryEn: payload.mrReviewMode ? 'Notified Feishu chat with MR review enabled.' : 'Document and prototype frozen and notified to Feishu.',
        }),
        ...prev,
      ]);
      pushNotice(
        'success',
        isZh
          ? `已共同锁定文档与原型基线 v${nextVersion}`
          : `Locked document + prototype baseline v${nextVersion}`,
      );
    },
    [activeReq, feishuGate.accountName, route, navigate, pushNotice, isZh, botSettings],
  );

  const liveIntakeProjectId = route.page === 'intake' ? liveWorkbenchProjectId : null;
  const canWriteNewFeishuDoc = Boolean(liveIntakeProjectId && activeProject.feishuTarget && feishuGate.allowedWrite);
  const canGenerateIntakePrototype = Boolean(liveIntakeProjectId && agents.some((agent) => agent.id === activeAgent && agent.status === 'connected'));

  const saveIntakeDraft = useCallback(async (
    saveDraft: (projectId: string) => Promise<{ reqId: string; sync: boolean; generationPrompt?: string; attachmentPaths?: string[] }>,
  ) => {
    if (!liveIntakeProjectId) {
      pushNotice('warning', isZh ? '请选择已连接的项目' : 'Select a connected project');
      return;
    }
    if (intakePending.current || feishuDraftWritePending.current) return;
    const projectId = liveIntakeProjectId;
    const intakeUrl = window.location.href;
    intakePending.current = true;
    setIntakeSaving(true);
    projectPlanEpoch.current += 1;
    try {
      const { reqId, sync, generationPrompt, attachmentPaths = [] } = await saveDraft(projectId);
      pushNotice('success', isZh ? '需求草稿已保存' : 'Requirement draft saved');
      const ready = !sync || await syncLiveDraftToFeishu(projectId, reqId) === 'synced';
      if (window.location.href !== intakeUrl) return;
      if (ready && generationPrompt) intakeGeneration.current = { projectId, reqId, prompt: generationPrompt, attachmentPaths };
      navigate({
        page: 'requirement', projectId, reqId, version: 'draft', contextTab: 'ai',
        mode: ready && generationPrompt ? 'prototype' : 'document',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '保存需求失败：' + message : 'Could not save requirement: ' + message);
    } finally {
      intakePending.current = false;
      setIntakeSaving(false);
    }
  }, [isZh, liveIntakeProjectId, navigate, pushNotice, syncLiveDraftToFeishu]);

  const handleIntakeConfirm = useCallback(
    (payload: ConversationalIntakeConfirmPayload) => {
      const intakeId = `intake-${Date.now().toString(36)}`;
      const addedSections = payload.proposal.draftSections.map((section, index) => ({
        ...section,
        id: `${intakeId}-${index}`,
        ...(section.key === 'goal' ? {
          key: 'intake_supplement',
          title: { zh: '需求补充', en: 'Additional requirement details' },
        } : {}),
      }));
      if (!skipRemoteHydration) {
        void saveIntakeDraft(async (projectId) => {
          let reqId: string;
          let sync = canWriteNewFeishuDoc;
          const sections = payload.strategy === 'merge_existing' ? addedSections : [...payload.proposal.draftSections];
          if (payload.attachmentPaths.length > 0) {
            const body = payload.attachmentPaths.map((path) => `- ${path.replace(/[\r\n]/gu, ' ')}`).join('\n');
            sections.push({
              id: `intake-attachments-${Date.now().toString(36)}`,
              key: 'intake_attachments',
              title: { zh: '需求附件', en: 'Requirement attachments' },
              body: { zh: body, en: body },
            });
          }
          if (payload.strategy === 'merge_existing') {
            const item = projectRequirements.find((row) => row.id === payload.targetReqId);
            if (!item) throw new Error(isZh ? '请选择已有需求' : 'Select an existing requirement');
            const status = await fetchWorkbenchRequirementStatus(projectId, item.id, undefined, projectWorkspaceContext);
            const draft = await readWorkbenchRequirementDraft(projectId, status, undefined, projectWorkspaceContext);
            const appendedMarkdown = renderWorkbenchSectionsToMarkdown(status.title, sections);
            await saveWorkbenchRequirementDraft(projectId, item.id, {
              expectedContentSha256: status.contentSha256,
              content: draft.markdown.trim()
                ? draft.markdown.trimEnd() + '\n\n' + appendedMarkdown.split('\n').slice(2).join('\n')
                : appendedMarkdown,
              sections: [...draft.sections, ...sections],
            });
            reqId = item.id;
            sync ||= feishuGate.allowedWrite && Boolean(status.feishu?.docToken ?? status.feishuDoc?.token);
          } else {
            const groupId = payload.strategy === 'new_group' && payload.newGroupName
              ? (await createWorkbenchFeatureGroup(projectId, { name: payload.newGroupName }, projectWorkspaceContext)).group.id
              : payload.targetGroupId;
            const draft = await createWorkbenchRequirement(projectId, {
              title: payload.proposedTitle[locale],
              titleI18n: payload.proposedTitle,
              sections,
              ...(groupId ? { groupId } : {}),
            });
            reqId = draft.id;
          }
          const references = payload.proposal.references
            .filter((reference) => payload.selectedReferenceIds.includes(reference.id))
            .map((reference) => `${reference.title[locale]}: ${reference.layoutHint}`);
          const generationPrompt = canGenerateIntakePrototype && !payload.discussFirst ? [
            isZh ? '根据已保存的需求草稿生成交互原型。' : 'Generate an interactive prototype from the saved requirement draft.',
            payload.proposal.prompt,
            ...references,
          ].join('\n\n') : undefined;
          setSelectedRefIdsByReq((prev) => ({ ...prev, [reqId]: payload.selectedReferenceIds }));
          return { reqId, sync, generationPrompt, attachmentPaths: payload.attachmentPaths };
        });
        return;
      }
      let groupId = payload.targetGroupId;
      if (payload.strategy === 'new_group' && payload.newGroupName) {
        const newGrpId = `grp-${Date.now().toString(36)}`;
        setFeatureGroups((prev) => [
          ...prev,
          { id: newGrpId, projectId: activeProject.id, name: payload.newGroupName!, order: prev.length + 1 },
        ]);
        groupId = newGrpId;
      }

      if (payload.strategy === 'merge_existing' && payload.targetReqId) {
        const existing = projectRequirements.find((r) => r.id === payload.targetReqId);
        if (existing) {
          applyAiRequirementUpdate(
            existing,
            [...existing.draftSections, ...addedSections],
            payload.proposedTitle.zh,
          );
          navigate({
            page: 'requirement',
            projectId: activeProject.id,
            reqId: existing.id,
            mode: 'compare',
            version: 'draft',
            contextTab: 'ai',
          });
          return;
        }
      }

      const newReqId = payload.proposal.proposedReqId || `req-${Date.now().toString(36)}`;
      const newScreenId = `scr-${newReqId}`;
      const newReq: RequirementItem = {
        id: newReqId,
        projectId: activeProject.id,
        groupId,
        title: payload.proposedTitle,
        status: 'draft',
        currentVersion: null,
        feishuDocToken: `doxcn_${newReqId}`,
        feishuUrl: 'https://feishu.example.test/wiki/sample-workbench',
        feishuTitle: payload.proposedTitle.zh,
        updatedAt: '2026-12-02',
        draftSections: payload.proposal.draftSections,
        draftPrototypeData: {},
        versions: [],
      };
      const newScreen: PrototypeScreen = {
        id: newScreenId,
        projectId: activeProject.id,
        reqId: newReqId,
        parentId: null,
        name: payload.proposedTitle,
        description: {
          zh: `与「${payload.proposedTitle.zh}」同步生成的数据驱动草稿原型`,
          en: `Co-generated data-driven draft prototype for ${payload.proposedTitle.en}`,
        },
        status: 'aligned',
        kind: 'screen',
        dependencies: [{ reqId: newReqId, appliedVersion: null, sectionIds: [] }],
        dataSchema: {
          columns: [{ zh: '规则项', en: 'Rule' }, { zh: '阈值 / 状态', en: 'Value' }, { zh: '操作', en: 'Action' }],
          rows: payload.proposal.draftSections.map((sec, idx) => ({
            id: `row-${idx + 1}`,
            label: sec.title,
            value: { zh: '草稿已同步', en: 'Draft synced' },
            reqId: newReqId,
            sectionId: sec.id,
            detail: sec.body,
          })),
        },
      };
      setRequirements((prev) => [...prev, newReq]);
      setScreens((prev) => [...prev, newScreen]);
      setSelectedRefIdsByReq((prev) => ({ ...prev, [newReqId]: payload.selectedReferenceIds }));
      pushNotice(
        'success',
        isZh ? `已写入飞书并同步生成草稿原型：${payload.proposedTitle.zh}` : `Created & synced ${payload.proposedTitle.en}`,
      );
      navigate({
        page: 'requirement',
        projectId: activeProject.id,
        reqId: newReqId,
        mode: 'compare',
        version: 'draft',
        screenId: newScreenId,
        contextTab: 'ai',
      });
    },
    [
      activeProject.id, applyAiRequirementUpdate, canGenerateIntakePrototype, canWriteNewFeishuDoc, feishuGate.allowedWrite,
      isZh, locale, navigate, projectRequirements, pushNotice, saveIntakeDraft, skipRemoteHydration,
      projectWorkspaceContext,
    ],
  );

  const handlePlacePin = useCallback(
    (payload: PrototypePlacePinPayload) => {
      const scr = projectScreens.find((s) => s.id === payload.screenId);
      const req = projectRequirements.find((r) => r.id === payload.reqId);
      const grp = req ? projectGroups.find((g) => g.id === req.groupId) : undefined;
      setActivePinId(null);
      setPendingPin({
        projectId: activeProject.id,
        screenId: payload.screenId,
        reqId: payload.reqId,
        groupName: grp?.name,
        screenName: scr?.name,
        layerLabel: payload.layerLabel,
        uiState: payload.uiState,
        xPct: payload.xPct,
        yPct: payload.yPct,
      });
    },
    [activeProject.id, projectScreens, projectRequirements, projectGroups],
  );

  const persistPin = useCallback(async (request: () => Promise<{ pin: WorkbenchPinDto }>) => {
    if (pinMutationPending.current) return false;
    pinMutationPending.current = true;
    pinLoadEpoch.current += 1;
    try {
      const { pin } = await request();
      const item = mapLivePin(pin);
      setPins((prev) => [...prev.filter((row) => row.projectId !== item.projectId || row.id !== item.id), item]);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '图钉操作失败：' + message : 'Pin action failed: ' + message);
      return false;
    } finally {
      pinMutationPending.current = false;
    }
  }, [isZh, pushNotice]);

  const handleToggleResolvePin = useCallback((id: string) => {
    if (skipRemoteHydration) {
      setPins((prev) => prev.map((pin) => pin.id === id ? { ...pin, resolved: !pin.resolved } : pin));
      return;
    }
    const pin = projectPins.find((item) => item.id === id);
    return pin ? persistPin(() => patchWorkbenchPin(pin.projectId, pin.id, { resolved: !pin.resolved })) : undefined;
  }, [persistPin, projectPins, skipRemoteHydration]);

  const handleDeletePin = useCallback(async (id: string): Promise<boolean> => {
    if (skipRemoteHydration) {
      setPins((prev) => prev.filter((pin) => pin.id !== id));
      setActivePinId((curr) => (curr === id ? null : curr));
      return true;
    }
    const pin = projectPins.find((item) => item.id === id);
    if (!pin) return false;
    try {
      await deleteWorkbenchPin(pin.projectId, pin.id);
      setPins((prev) => prev.filter((item) => item.id !== pin.id));
      setActivePinId((curr) => (curr === id ? null : curr));
      pushNotice('success', isZh ? '已删除标点' : 'Pin deleted');
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushNotice('warning', isZh ? '无法删除标点：' + message : 'Could not delete pin: ' + message);
      return false;
    }
  }, [isZh, projectPins, pushNotice, skipRemoteHydration]);

  const handleReplyPin = useCallback(async (id: string, body: string) => {
    const pin = projectPins.find((item) => item.id === id);
    return pin ? persistPin(() => replyWorkbenchPin(pin.projectId, pin.id, body)) : false;
  }, [persistPin, projectPins]);

  const handleSavePendingPin = useCallback(
    async (body: string) => {
      if (!visiblePendingPin) return false;
      const { projectId, reqId, screenId, groupName, screenName, layerLabel, uiState, xPct, yPct } = visiblePendingPin;
      if (!skipRemoteHydration) {
        const saved = await persistPin(() => createWorkbenchPin(projectId, {
          reqId, screenId, layerLabel, uiState: { ...uiState }, xPct, yPct, body,
          ...(groupName ? { groupName } : {}), ...(screenName ? { screenName } : {}),
        }));
        if (saved) {
          setPendingPin((current) => current === visiblePendingPin ? null : current);
          pushNotice('success', isZh ? '图钉已保存' : 'Pin saved');
        }
        return saved;
      }
      const nextNum = pins.reduce((max, item) => Math.max(max, item.pinNumber), 0) + 1;
      const newPin: LayerPinAnnotation = {
        id: `pin-${Date.now().toString(36)}`,
        pinNumber: nextNum,
        projectId,
        screenId,
        reqId,
        groupName: groupName ?? { zh: '原型页面', en: 'Prototype' },
        screenName: screenName ?? { zh: screenId, en: screenId },
        layerLabel,
        uiState,
        xPct,
        yPct,
        body,
        author: feishuGate.accountName ?? 'Lin Zhou',
        createdAt: isZh ? '刚刚' : 'Just now',
        resolved: false,
      };
      setPins((prev) => [...prev, newPin]);
      setPendingPin(null);
      setActivePinId(null);
      setPinPlacementMode(false);
      pushNotice('success', isZh ? `已添加原位图钉 #${nextNum}` : `Added layer pin #${nextNum}`);
      return true;
    },
    [visiblePendingPin, pins, feishuGate.accountName, isZh, pushNotice, persistPin, skipRemoteHydration],
  );

  const handleJumpToPin = useCallback(
    (pin: LayerPinAnnotation) => {
      setPrototypeUiState(pin.uiState);
      setActivePinId(pin.id);
      setLinkedHighlight({
        reqId: pin.reqId,
        screenId: pin.screenId,
        sourceLabel: `${isZh ? '批注' : 'Pin'} #${pin.pinNumber}`,
      });
      navigate({
        page: 'requirement',
        projectId: activeProject.id,
        reqId: pin.reqId,
        mode: 'prototype',
        version: activeVersion,
        screenId: pin.screenId,
        contextTab: 'annotations',
      });
    },
    [activeProject.id, activeVersion, isZh, navigate],
  );

  const handleJumpToComment = useCallback(
    (comment: FeishuCommentItem) => {
      setActiveCommentId(comment.id);
      if (comment.sectionId) {
        setHighlightedDocSectionId(comment.sectionId);
      }
      navigate({
        page: 'requirement',
        projectId: activeProject.id,
        reqId: comment.reqId,
        mode: 'document',
        version: activeVersion,
        contextTab: 'annotations',
      });
    },
    [activeProject.id, activeVersion, navigate],
  );

  const handleRightPrototypeAction = useCallback(
    (payload: PrototypeRightActionPayload) => {
      setHighlightedDocSectionId(payload.sectionId);
      setLinkedHighlight({
        reqId: payload.reqId,
        screenId: payload.screenId,
        sectionId: payload.sectionId,
        sourceLabel: payload.label,
      });
    },
    [],
  );

  const breadcrumbs = useMemo<WorkbenchBreadcrumb[]>(() => {
    const crumbs: WorkbenchBreadcrumb[] = [
      { label: isZh ? '工作台' : 'Workbench', route: { page: 'workbench' } },
    ];
    if ((route.page === 'project' || route.page === 'intake' || route.page === 'requirement')
      && (skipRemoteHydration || activeProject.id === route.projectId)) {
      crumbs.push({
        label: tr(activeProject.name, locale),
        route: { page: 'project', projectId: activeProject.id },
      });
    }
    if (route.page === 'project' && route.view === 'prototype') {
      crumbs.push({ label: isZh ? '原型工作区' : 'Prototype Workspace' });
    } else if (route.page === 'intake') {
      crumbs.push({ label: isZh ? '对话式新建需求' : 'New Requirement' });
    } else if (route.page === 'requirement') {
      crumbs.push({ label: tr(activeReq.title, locale) });
    } else if (route.page === 'memory') {
      crumbs.push({ label: isZh ? '记忆库' : 'Memory' });
    } else if (route.page === 'automation') {
      crumbs.push({ label: isZh ? '自动化' : 'Automation' });
    } else if (route.page === 'settings') {
      crumbs.push({ label: isZh ? '设置' : 'Settings' });
    }
    return crumbs;
  }, [route, skipRemoteHydration, activeProject.id, activeProject.name, activeReq.title, locale, isZh]);

  const activeShareLink = useMemo(() => {
    if (!skipRemoteHydration) return null;
    const existing = shareLinks[activeProject.id];
    if (existing) return existing;
    return {
      id: `share-${activeProject.id}`,
      projectId: activeProject.id,
      token: `shr_${activeProject.id}`,
      access: 'team' as const,
      expiresAt: '2026-12-09',
      url:
        typeof window !== 'undefined'
          ? `${window.location.origin}/share/${activeProject.id}?screen=${activeScreen?.id ?? ''}`
          : `/share/${activeProject.id}`,
    };
  }, [skipRemoteHydration, shareLinks, activeProject.id, activeScreen?.id]);

  const liveHighlightTarget = useMemo(() => {
    if (activeMode !== 'compare' || !highlightedDocSectionId) return null;
    const sec = activeVersionSections.find((s) => s.id === highlightedDocSectionId);
    if (!sec) return null;
    const subMatch = highlightedSubblock && highlightedSubblock.sectionId === sec.id ? highlightedSubblock : null;
    const title = subMatch?.title || sec.title[locale] || sec.key || sec.id;
    const sourceText = subMatch ? `${subMatch.title}\n${subMatch.body}` : (sec.body[locale] ?? '');
    const bodyHeadings = sourceText
      .split('\n')
      .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').split(/[：:]/)[0]?.trim() ?? '')
      .filter((t) => t.length >= 2 && t.length <= 24)
      .slice(0, 8);
    const keywords = Array.from(new Set([...(subMatch ? [] : (sec.keywords ?? [])), ...bodyHeadings]));
    return { sectionId: sec.id, title, keywords };
  }, [activeMode, highlightedDocSectionId, highlightedSubblock, activeVersionSections, locale]);

  const handleSelectPrototypeRegion = useCallback((info: { sectionId: string; heading: string; text: string }) => {
    if (!activeVersionSections.length) return;
    if (info.sectionId) {
      const exact = activeVersionSections.find((s) => s.id === info.sectionId || s.key === info.sectionId);
      if (exact) {
        setHighlightedDocSectionId(exact.id);
        setLinkedHighlight({
          reqId: activeReq.id,
          sectionId: exact.id,
          screenId: activeScreen?.id,
          sourceLabel: info.heading || exact.title[locale],
        });
        return;
      }
    }
    const query = `${info.heading} ${info.text}`.toLowerCase();
    const headingLower = info.heading.toLowerCase();
    let bestSec = null as (typeof activeVersionSections)[number] | null;
    let bestScore = 0;
    for (const sec of activeVersionSections) {
      const titleLower = (sec.title[locale] ?? '').toLowerCase().replace(/[（(][pP]\d[)）]/g, '').trim();
      const bodyLower = (sec.body[locale] ?? '').toLowerCase();
      let score = 0;
      if (titleLower.length >= 2) {
        if (headingLower && (headingLower.includes(titleLower) || titleLower.includes(headingLower))) score += 20;
        else if (query.includes(titleLower)) score += 12;
      }
      if (headingLower.length >= 2 && bodyLower.includes(headingLower)) score += 10;
      for (const kw of sec.keywords ?? []) {
        const k = kw.toLowerCase().trim();
        if (k.length >= 2 && query.includes(k)) score += 6;
      }
      // Match Chinese 2-character tokens from heading against section title/body
      const cjkTokens = headingLower.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
      for (const tok of cjkTokens) {
        if (titleLower.includes(tok)) score += 8;
        else if (bodyLower.includes(tok)) score += 3;
      }
      if (score > bestScore) {
        bestScore = score;
        bestSec = sec;
      }
    }
    if (bestSec && bestScore > 0) {
      setHighlightedDocSectionId(bestSec.id);
      setLinkedHighlight({
        reqId: activeReq.id,
        sectionId: bestSec.id,
        screenId: activeScreen?.id,
        sourceLabel: info.heading || bestSec.title[locale],
      });
    }
  }, [activeVersionSections, activeReq.id, activeScreen?.id, locale]);

  const [designFile, setDesignFile] = useState('');
  const showFig = !!fig.doc || Boolean(!skipRemoteHydration && requirementRoute &&
    (!activeScreen || (!requirementRoute.screenId && (liveVersion !== 'draft' || !htmlLinkedScreens.length))));
  const canChatOnFig = !skipRemoteHydration && fig.editable && showFig && (activeMode === 'prototype' || activeMode === 'compare');
  const openFigAction=(target:'设计'|'分享'|'交付'|'预览')=>{
    if(route.page!=='requirement')return;
    if(activeMode!=='compare'&&activeMode!=='prototype') navigate({...route,mode:'prototype'});
    if(fig.doc) fig.open(target,fig.selected);
  };
  const showScreen=(id:string)=>{
    if(route.page!=='requirement')return;
    if(fig.doc) fig.open('预览',{screen:id});
    navigate({...route,mode:activeMode==='compare'?'compare':'prototype',screenId:id});
  };
  const openDesign = () => {
    if (route.page !== 'requirement') return;
    if (showFig) return openFigAction('设计');
    if(!activeScreen)return;
    if (activeMode === 'document') navigate({ ...route, mode: 'prototype' });
    setDesignFile(activeScreen.id);
  };
  const livePrototypeStage = !skipRemoteHydration && route.page === 'requirement' ? (
    (fig.loading || (showFig && !fig.data)) ? (
      <div className="wb-fig-loading" role="status">
        {fig.error || (fig.loading ? (isZh?'正在载入 FIG…':'Loading FIG…') : (isZh?'暂无匹配的 FIG':'No matching FIG'))}
        {fig.error&&<button type="button" onClick={()=>void fig.reload()}>{isZh?'重试':'Retry'}</button>}
      </div>
    ) : showFig && fig.data ? (
      <Suspense fallback={<div className="wb-fig-loading" role="status">{isZh?'正在打开交互原型…':'Opening interactive prototype…'}</div>}>
        <WorkbenchFigStage key={fig.key} project={activeReq.projectId} req={activeReq.id} review={null}
          initialPage={fig.screen} headers={fig.headers} embed={{
            data:fig.data,readonly:!fig.editable,baseline:activeVersion==='draft'?undefined:activeVersion,memory:fig.memory,
            confirmedDigest:fig.confirmedDigest,
            intent:fig.request,selected:fig.selected,onFocus:fig.focus,onExit:fig.resetIntent,onSaved:fig.saved,
            arrival:fig.arrival,onVisit:(reqId,screenId,arrival)=>{
              fig.transfer(reqId,screenId,arrival);
              navigate({...route,reqId,screenId,version:'draft'});
            },
            feishuDigest:fig.live?.digest,draftDigest:fig.draftDigest,
            loadingSource:fig.loadingSource,hasDraft:fig.hasDraft,refreshSource:fig.refreshSource,
            anchor:fig.anchor,compare:activeMode==='compare',zh:isZh,stale:fig.stale,
            diff:diffViewEnabled,comparison:fig.comparison,onDiff:()=>setDiffViewEnabled(v=>!v),
            onClear:clearFigHighlight,
            onCompare:()=>navigate({...route,mode:'compare'}),
            onAnchor:link=>{
              const section=activeVersionSections.find(s=>s.id===link.section);
              const part=section&&link.block?splitSectionIntoSubblocks(section.body[locale],link.section,link.block.granularity).find(b=>b.id===link.block?.id):undefined;
              setHighlightedSubblock(part?{sectionId:link.section,title:part.title||part.anchorCode,body:part.body}:null);
              fig.selectAnchor(link);
              setHighlightedDocSectionId(link.section);
              setLinkedHighlight({reqId:activeReq.id,sectionId:link.section,screenId:link.screen,
                sourceLabel:link.node});
              if(activeMode==='prototype')navigate({...route,mode:'compare'});
            },
          }}/>
      </Suspense>
    ) : <LivePrototypeStage
      design={{
        requirement: activeReq.id,
        headers: projectWorkspaceContext ? workspaceProjectHeaders(projectWorkspaceContext) : {},
        editing: Boolean(designFile && designFile === activeScreen?.id),
        close: () => setDesignFile(''),
      }}
      screen={activeScreen}
      locale={locale}
      highlightTarget={liveHighlightTarget}
      onSelectPrototypeRegion={handleSelectPrototypeRegion}
      {...(canAlignScreen ? { aligning: aligningScreen, onAlign: () => void alignLiveScreen() } : {})}
      annotations={{
        scopeKey: annotationScopeKey,
        pins: projectPins,
        placing: pinPlacementMode,
        activePinId,
        pendingPin: visiblePendingPin,
        onSavePendingPin: handleSavePendingPin,
        onCancelPendingPin: () => setPendingPin(null),
        onClosePin: () => setActivePinId(null),
        onReplyPin: handleReplyPin,
        onToggleResolvePin: handleToggleResolvePin,
        onDeletePin: handleDeletePin,
        onFixPinWithAi: (pin) => {
          const repliesText = (pin.replies ?? []).map((r) => `- ${r.author}: ${r.body}`).join('\n');
          const prompt = isZh
            ? `请根据原型画布图钉 #${pin.pinNumber}（页面 ${pin.screenId}，位置 ${Math.round(pin.xPct)}%, ${Math.round(pin.yPct)}%）的批注修改原型：\n${pin.body}${repliesText ? `\n补充讨论：\n${repliesText}` : ''}`
            : `Please update the prototype based on pin #${pin.pinNumber} on ${pin.screenId} (${Math.round(pin.xPct)}%, ${Math.round(pin.yPct)}%):\n${pin.body}${repliesText ? `\nReplies:\n${repliesText}` : ''}`;
          setContextPanelOpen(true);
          navigate({ ...route, contextTab: 'ai' });
          void handleSendAiMessage(prompt, { modeOverride: 'design' });
        },
        onTogglePinPlacement: () => {
          setPinPlacementMode((previous) => !previous);
          setPendingPin(null);
        },
        onPlacePin: (xPct, yPct, anchor) => {
          if (!currentDetail || !activeScreen) return;
          handlePlacePin({
            screenId: activeScreen.id,
            reqId: currentDetail.item.id,
            layerLabel: activeScreen.name,
            uiState: { ...prototypeUiState, anchor },
            xPct: Math.min(100, Math.max(0, xPct)),
            yPct: Math.min(100, Math.max(0, yPct)),
          });
          setPinPlacementMode(false);
        },
        onSelectPin: (pin) => {
          setPendingPin(null);
          setActivePinId(pin.id);
          setContextPanelOpen(true);
          navigate({ ...route, contextTab: 'annotations' });
        },
      }}
    />
  ) : null;
  const canOpenProject = skipRemoteHydration || liveWorkbenchProjectId !== null;

  async function createWorkbenchProject(name: string) {
    if (requiresWorkspace && !workspaceContext) {
      throw new Error(isZh ? '请先连接工作区再新建项目。' : 'Connect to a workspace before creating a project.');
    }
    const created = await createProject({
      name, skillId: null,
      ...(requiresWorkspace ? { workspaceContext } : {}),
    });
    const mapped = mapDaemonProjectsToWorkbench([created.project], projects)[0]!;
    setDaemonProjectIds(prev => prev.includes(mapped.id) ? prev : [mapped.id, ...prev]);
    setProjects(prev => prev.some(p => p.id === mapped.id) ? prev : [mapped, ...prev]);
    return mapped.id;
  }

  return (
    <WorkbenchShell
      locale={locale}
      theme={theme}
      route={route}
      departments={departments.filter((department) => skipRemoteHydration || projects.some((project) => project.deptId === department.id))}
      selectedDeptId={selectedDeptId}
      activeProjectId={activeProject.id}
      breadcrumbs={breadcrumbs}
      linkedRequirement={!!(requirementRoute && fig.data?.linked)}
      pairedFeishu={requirementRoute && currentDetail?.status.localConfirmationOnly
        ? (fig.sourceError ? 'failed' : 'readonly')
        : undefined}
      feishuGate={feishuGate}
      connectedAgentsCount={connectedAgentsCount}
      unverifiedAgentsCount={agents.filter((agent) => agent.authUnverified).length}
      {...(route.page === 'project' || route.page === 'intake' || route.page === 'requirement'
        ? { projectFeishuConfigured: Boolean(activeProject.feishuTarget) } : {})}
      totalAgentsCount={3}
      legacyHref="?legacy=1"
      notices={notices}
      onNavigate={navigate}
      onSelectDept={setSelectedDeptId}
      onToggleLocale={() => setLocale((prev) => (prev === 'zh' ? 'en' : 'zh'))}
      onToggleTheme={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
      onDismissNotice={dismissNotice}
    >
      {route.page === 'workbench' ? (
        <WorkbenchHomeView
          locale={locale}
          projects={projects}
          departments={departments}
          selectedDeptId={selectedDeptId}
          defaultProjectId={activeProject.id}
          pendingJobs={pendingJobs}
          showProjectMetrics={skipRemoteHydration}
          onCreateEmptyProject={!skipRemoteHydration && backendMode === 'live' ? async (name) => {
            const projectId = await createWorkbenchProject(name);
            navigate({ page: 'project', projectId });
          } : undefined}
          onSubmitPrompt={async (projectId: string, prompt: string, attachments: WorkbenchComposerAttachment[]) => {
            const initialFiles = attachments.map(({ file }) => file);
            if (
              backendMode === 'live' &&
              !skipRemoteHydration &&
              (projectId === '__new__' || !daemonProjectIds.includes(projectId))
            ) {
              const id = await createWorkbenchProject(prompt.trim().slice(0, 32) || (isZh ? '新建需求项目' : 'New Project'));
              navigate({ page: 'intake', projectId: id, initialPrompt: prompt, initialFiles });
              return;
            }
            navigate({ page: 'intake', projectId, initialPrompt: prompt, initialFiles });
          }}
          onOpenProject={(projectId) => navigate({ page: 'project', projectId })}
          onOpenJob={(job) =>
            navigate({
              page: 'requirement',
              projectId: job.projectId,
              reqId: job.reqId,
              mode: 'compare',
              version: 'draft',
              contextTab: 'ai',
            })
          }
        />
      ) : null}

      {(route.page === 'project' || route.page === 'intake') && !canOpenProject ? (
        <section className="wb-stage-col" role="status">
          <p>{loadingProject
            ? (isZh ? '正在读取项目…' : 'Loading project…')
            : (isZh ? '无法访问此项目。' : 'This project is unavailable.')}</p>
          {retryLinkedProject}
        </section>
      ) : null}

      {route.page === 'project' && route.view === 'prototype' && canOpenProject ? (
        <section className="wb-project-preview" aria-label={isZh ? '原型工作区' : 'Prototype Workspace'}>
          <div className={showProjectInventory ? 'wb-3col wb-3col--no-context' : undefined}>
            {showProjectInventory && (
              <ProjectPrototypeInventory
                locale={locale}
                groups={projectGroups}
                requirements={projectRequirements}
                screens={projectScreens}
                selectedScreenId={activeScreen?.id ?? null}
                onSelectScreen={(screenId) => navigate({ ...route, screenId })}
              />
            )}
            <div className="wb-stage-col">
              {projectPreviewStatus === 'loading' && (
                <p role="status">{isZh ? '正在读取项目原型…' : 'Loading project prototypes…'}</p>
              )}
              {projectPreviewStatus === 'error' && (
                <button className="wb-btn" type="button" onClick={() => {
                  setPrototypeListResult(null);
                  refreshLivePrototypes(prototypeProjectId);
                }}>{isZh ? '重试读取原型' : 'Retry loading prototypes'}</button>
              )}
              {projectPrototypeDependencies.length > 0 && (
                <nav className="wb-project-dependencies" aria-label={isZh ? '关联需求' : 'Linked requirements'}>
                  <span>{isZh ? '关联需求' : 'Linked requirements'}</span>
                  {projectPrototypeDependencies.map(({ reqId, title, versionLabel, href }) => (
                    <a key={reqId} className="wb-chip-btn" href={href}>
                      <span>{title}</span>
                      <span>{versionLabel}</span>
                    </a>
                  ))}
                </nav>
              )}
              {projectPreviewStatus === 'ready' && (
                <LivePrototypeStage
                  screen={activeScreen}
                  locale={locale}
                  {...(!skipRemoteHydration ? { onShare: () => setShareModalOpen(true) } : {})}
                />
              )}
            </div>
          </div>
        </section>
      ) : null}

      {route.page === 'project' && route.view !== 'prototype' && canOpenProject ? (
        <ProjectOverviewView
          key={activeProject.id}
          locale={locale}
          project={activeProject}
          {...(liveWorkbenchProjectId ? {
            liveProjectId: liveWorkbenchProjectId,
            liveRepoMapping: repoMappingByProject[liveWorkbenchProjectId],
            onRetryRepoMapping: () => setMappingRefresh(n => n + 1),
            onSaveRepoMapping: async (next: ProjectRepoMapping) => {
              const saved = await persistProjectRepoMapping(liveWorkbenchProjectId, next, projectWorkspaceContext);
              if (!saved) return false;
              setRepoMappingByProject(prev => ({ ...prev, [liveWorkbenchProjectId]: saved }));
              return true;
            },
          } : {})}
          department={departments.find((d) => d.id === activeProject.deptId)}
          featureGroups={projectGroups}
          requirements={projectRequirements}
          screens={projectScreens}
          userFlow={projectUserFlow}
          {...(userFlowStatus ? { userFlowStatus } : {})}
          feishuGate={feishuGate}
          onNewRequirement={() => navigate({ page: 'intake', projectId: activeProject.id })}
          {...(liveWorkbenchProjectId ? {
            onSaveFeatureGroup: (name: LocalizedText, groupId?: string) => saveProjectFeatureGroup(liveWorkbenchProjectId, name, groupId),
          } : {})}
          onOpenRequirement={(reqId) =>
            navigate({
              page: 'requirement',
              projectId: activeProject.id,
              reqId,
              mode: 'document',
              version: 'draft',
              contextTab: 'ai',
            })
          }
          {...(!skipRemoteHydration && liveWorkbenchProjectId ? {
            onAlignPageToRequirement: async (reqId: string, screenId: string) => {
              try {
                await alignPageWithRequirements(liveWorkbenchProjectId, screenId, projectWorkspaceContext, reqId);
                refreshLivePrototypes(liveWorkbenchProjectId);
                pushNotice('success', isZh ? `已将 ${screenId} 关联到需求文档` : `Linked ${screenId} to requirement`);
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                pushNotice('warning', isZh ? '关联失败：' + message : 'Failed to link page: ' + message);
              }
            },
            onObserveFlow: async () => {
              if (observingFlowProjectId === liveWorkbenchProjectId) return;
              setObservingFlowProjectId(liveWorkbenchProjectId);
              const controller = new AbortController();
              const timeoutId = window.setTimeout(() => controller.abort(), 90_000);
              try {
                let latest = null as Awaited<ReturnType<typeof observeProjectFlow>> | null;
                let totalObserved = 0;
                for (let batch = 0; batch < 4; batch++) {
                  const observed = await observeProjectFlow(
                    liveWorkbenchProjectId,
                    { force: false, maxElementsPerPage: 1, timeBudgetMs: 18_000 },
                    { signal: controller.signal, workspaceContext: projectWorkspaceContext },
                  );
                  latest = observed;
                  totalObserved += observed.observed.length;
                  setProjectFlowResult({ projectId: liveWorkbenchProjectId, flow: observed });
                  if (observed.skipped.length === 0 || observed.observed.length === 0) break;
                }
                const edgeCount = latest?.edges.length ?? 0;
                pushNotice(
                  'success',
                  isZh
                    ? `流转探测完成：本轮扫描 ${totalObserved} 页，共识别 ${edgeCount} 条页面跳转`
                    : `Flow observation complete: scanned ${totalObserved} pages, ${edgeCount} transitions detected`,
                );
              } catch (error) {
                const message = controller.signal.aborted
                  ? (isZh ? '探测超时，请刷新查看已识别的流转' : 'Observation timed out')
                  : (error instanceof Error ? error.message : String(error));
                pushNotice('warning', isZh ? '流转探测失败：' + message : 'Flow observation failed: ' + message);
              } finally {
                window.clearTimeout(timeoutId);
                setObservingFlowProjectId((curr) => (curr === liveWorkbenchProjectId ? null : curr));
              }
            },
            observingFlow: observingFlowProjectId === liveWorkbenchProjectId,
          } : {})}
          onOpenPrototypeWorkspace={(reqId, screenId) => {
            const selected = projectRequirements.find(item => item.id === reqId);
            const opensFig = selected?.fig && (!screenId || screenId === selected.fig.firstScreen);
            const screenSelection = screenId ? { screenId } : {};
            const hasRequirement = reqId && (projectRequirements.some((requirement) => requirement.id === reqId)
              || projectScreens.find((screen) => screen.id === screenId)?.dependencies.some((link) => link.reqId === reqId));
            if (skipRemoteHydration || hasRequirement) {
              navigate({
                page: 'requirement',
                projectId: activeProject.id,
                reqId: reqId ?? projectRequirements[0]?.id ?? 'scale-policy',
                mode: 'prototype',
                version: opensFig && selected?.fig?.digest === selected?.confirmedDigest && selected?.currentVersion
                  ? selected.currentVersion : 'draft',
                ...screenSelection,
                contextTab: opensFig ? 'ai' : 'annotations',
              });
            } else {
              navigate({ page: 'project', projectId: activeProject.id, view: 'prototype', ...screenSelection });
            }
          }}
          onUpdateFeishuTarget={(nextTarget) => {
            setProjects((prev) =>
              prev.map((p) => (p.id === activeProject.id ? { ...p, feishuTarget: nextTarget } : p)),
            );
            pushNotice('success', isZh ? '已更新项目飞书目标目录' : 'Updated Feishu folder target');
          }}
          {...(!skipRemoteHydration ? { renderFeishuTargetPicker: (onClose: () => void) => (
            <FeishuProjectTargetPicker
              key={activeProject.id}
              locale={locale}
              onSave={(target) => saveProjectFeishuLocation(activeProject.id, target)}
              onClose={onClose}
            />
          ) } : {})}
          onOpenFeishuSettings={() => navigate({ page: 'settings', section: 'feishu', projectId: activeProject.id })}
        />
      ) : null}

      {route.page === 'intake' && canOpenProject ? (
        <ConversationalIntakeView
          key={activeProject.id}
          locale={locale}
          project={activeProject}
          featureGroups={projectGroups}
          requirements={projectRequirements}
          screens={projectScreens}
          initialPrompt={route.initialPrompt}
          initialFiles={route.initialFiles}
          expectsFiles={route.expectsFiles}
          attachmentScope={liveIntakeProjectId ? workspaceIdentityCacheKey(projectWorkspaceContext) : undefined}
          {...(liveIntakeProjectId ? { onStageAttachment: async (file: File) => {
            const result = await uploadProjectFiles(
              liveIntakeProjectId, prepareChatAttachmentFiles([file]), CHAT_ATTACHMENTS_DIR, projectWorkspaceContext,
            );
            const path = result.uploaded[0]?.path;
            if (!path || result.failed.length > 0) {
              throw new Error(result.error ?? result.failed[0]?.error ??
                (isZh ? `无法上传 ${file.name}` : `Could not upload ${file.name}`));
            }
            return path;
          } } : {})}
          feishuGate={feishuGate}
          onGenerateProposal={(prompt, folder) =>
            buildIntakeProposal(
              prompt,
              folder
                ? {
                    ...activeProject,
                    feishuTarget: {
                      spaceId: activeProject.feishuTarget?.spaceId ?? 'sp-default',
                      spaceName: activeProject.feishuTarget?.spaceName ?? 'Product',
                      parentNodeToken: activeProject.feishuTarget?.parentNodeToken ?? 'node-root',
                      folderLabel: folder,
                    },
                  }
                : activeProject,
              projectGroups,
              projectRequirements,
              projectScreens,
              {
                currentProjectId: activeProject.id,
                allProjects: projects,
                allDepartments: departments,
                allScreens: referenceScreens,
                promotedComponents,
              },
            )
          }
          {...(!skipRemoteHydration ? { onImportSource: (source) => {
            if (!liveIntakeProjectId) {
              return Promise.reject(new Error(isZh ? '请选择已连接的项目' : 'Select a connected project'));
            }
            return importWorkbenchIntake(liveIntakeProjectId, source);
          } } : {})}
          {...(!skipRemoteHydration ? {
            liveActions: {
              ready: Boolean(liveIntakeProjectId),
              saving: intakeSaving || feishuDraftWriting,
              canGenerate: canGenerateIntakePrototype,
              canCreateFeishuDoc: canWriteNewFeishuDoc,
              renderFolderPicker: (onClose: () => void) => liveIntakeProjectId ? (
                <FeishuProjectTargetPicker
                  key={liveIntakeProjectId}
                  locale={locale}
                  onSave={(target) => saveProjectFeishuLocation(liveIntakeProjectId, target)}
                  onClose={onClose}
                />
              ) : null,
            },
            onCreateEmptyFeishuDoc: (title: string, groupId: string) => {
              if (!canWriteNewFeishuDoc) return;
              void saveIntakeDraft(async (projectId) => {
                const draft = await createWorkbenchRequirement(projectId, {
                  title, content: `# ${title}\n`, ...(groupId ? { groupId } : {}),
                });
                return { reqId: draft.id, sync: true };
              });
            },
          } : {})}
          onConfirmPlacement={handleIntakeConfirm}
          onOpenRequirement={(reqId) =>
            navigate({
              page: 'requirement',
              projectId: activeProject.id,
              reqId,
              mode: 'document',
              version: 'draft',
              contextTab: 'ai',
            })
          }
          onBackToProject={() => navigate({ page: 'project', projectId: activeProject.id })}
        />
      ) : null}

      {route.page === 'memory' ? (
        <MemoryView
          locale={locale}
          projects={skipRemoteHydration ? projects : liveProjects}
          selectedProjectId={skipRemoteHydration ? activeProject.id : memoryProjectId}
          memories={skipRemoteHydration ? memories : remoteMemories}
          disabledMemoryIds={(() => {
            const pid = (skipRemoteHydration ? activeProject.id : memoryProjectId) ?? activeProject.id;
            return disabledMemoryIdsByProject[pid] ?? loadDisabledMemoryIds(pid);
          })()}
          onToggleApplyMemory={(projectId, memoryId) => {
            setDisabledMemoryIdsByProject((prev) => {
              const current = prev[projectId] ?? loadDisabledMemoryIds(projectId);
              const next = current.includes(memoryId)
                ? current.filter((id) => id !== memoryId)
                : [...current, memoryId];
              void persistDisabledMemoryIds(projectId, next);
              return { ...prev, [projectId]: next };
            });
          }}
          busy={memoryBusy}
          accountMemory={!skipRemoteHydration ? (
            <I18nProvider key={locale} initial={isZh ? 'zh-CN' : 'en'}>
              <Suspense fallback={<p className="wb-muted" role="status">{isZh ? '正在加载账户记忆…' : 'Loading account memory…'}</p>}>
                <AccountMemory />
              </Suspense>
            </I18nProvider>
          ) : undefined}
          {...(!skipRemoteHydration ? { onSelectProject: (id) => navigate({ page: 'memory', projectId: id }) } : {})}
          onAddMemory={(entry) => {
            if (!skipRemoteHydration) {
              return mutateMemory(async (projectId) => {
                const { memory } = await createWorkbenchMemory(projectId, {
                  title: entry.title, description: entry.description,
                });
                setRemoteMemories((previous) => [memory, ...previous]);
              });
            }
            setMemories((prev) => [
              { id: `mem-${Date.now().toString(36)}`, ...entry, source: 'manual', updatedAt: '2026-12-02' },
              ...prev,
            ]);
          }}
          onDeleteMemory={(id) => {
            if (!skipRemoteHydration) {
              void mutateMemory(async (projectId) => {
                await deleteWorkbenchMemory(projectId, id);
                setRemoteMemories((previous) => previous.filter((entry) => entry.id !== id || entry.projectId !== projectId));
              });
              return;
            }
            setMemories((prev) => prev.filter((m) => m.id !== id));
          }}
        />
      ) : null}

      {route.page === 'automation' ? (
        <AutomationView
          locale={locale}
          projects={skipRemoteHydration ? projects : liveProjects}
          selectedProjectId={skipRemoteHydration ? activeProject.id : automationProject?.id}
          rules={skipRemoteHydration ? rules : visibleLiveRules}
          scheduled={!skipRemoteHydration}
          busy={routinePending}
          onCreateRuleFromPrompt={(projectId, prompt, time) => {
            if (!skipRemoteHydration) {
              if (!time || !daemonProjectIds.includes(projectId)) return;
              return mutateRoutine(async () => {
                const { routine } = await createWorkbenchRoutine({
                  name: prompt.slice(0, 60),
                  prompt,
                  schedule: { kind: 'daily', time, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
                  target: { mode: 'reuse', projectId },
                  agentId: activeAgent,
                  enabled: false,
                });
                replaceLiveRoutine(routine);
                pushNotice('success', isZh ? '规则已创建，当前处于停用状态。' : 'Rule created and paused.');
              });
            }
            setRules((prev) => [
              {
                id: `rule-${Date.now().toString(36)}`,
                projectId,
                name: { zh: prompt.slice(0, 28), en: prompt.slice(0, 28) },
                description: { zh: prompt, en: prompt },
                triggerLabel: { zh: '对话生成规则', en: 'Chat-triggered' },
                active: true,
                lastRunAt: null,
                sourcePrompt: prompt,
              },
              ...prev,
            ]);
          }}
          onToggleRule={(id) => {
            if (!skipRemoteHydration) {
              const row = liveRoutines.find((routine) => routine.id === id);
              if (row) void mutateRoutine(async () => {
                const { routine } = await updateWorkbenchRoutine(id, { enabled: !row.enabled });
                replaceLiveRoutine(routine);
              });
              return;
            }
            setRules((prev) => prev.map((r) => (r.id === id ? { ...r, active: !r.active } : r)));
          }}
          onRunRule={(id) => {
            if (!skipRemoteHydration) {
              void mutateRoutine(async () => {
                const { routine } = await runWorkbenchRoutine(id);
                replaceLiveRoutine(routine);
                pushNotice('success', isZh ? '自动化任务已启动' : 'Automation run started');
              });
              return;
            }
            setRules((prev) =>
              prev.map((r) => (r.id === id ? { ...r, lastRunAt: '2026-12-02' } : r)),
            );
          }}
          onDeleteRule={(id) => {
            if (!skipRemoteHydration) {
              void mutateRoutine(async () => {
                await deleteWorkbenchRoutine(id);
                setLiveRoutines((previous) => previous.filter((row) => row.id !== id));
              });
              return;
            }
            setRules((prev) => prev.filter((r) => r.id !== id));
          }}
        >
          {!skipRemoteHydration && <AutomationProposalReview locale={locale} />}
        </AutomationView>
      ) : null}

      {route.page === 'settings' ? (
        <SettingsView
          locale={locale}
          initialSection={route.section}
          onSelectSection={(section) => navigate({ ...route, section })}
          agents={agents}
          feishuGate={feishuGate}
          {...(!skipRemoteHydration ? {
            liveAgentSettings: (
              <Suspense fallback={<p role="status">{isZh ? '正在读取账号与凭据…' : 'Loading account and credentials…'}</p>}>
                <AccountSection />
              </Suspense>
            ),
            liveDesignSystemSettings: <LiveWorkbenchDesignSystems locale={locale} projects={liveProjects} />,
          } : {})}
          botSettings={skipRemoteHydration ? botSettings : currentBot?.config ?? {
            notifyOnReviewReady: false, notifyOnPrototypeOutdated: false, notifyOnCommentMention: false, enableBotChatCommand: false,
          }}
          {...(!skipRemoteHydration ? { liveBot: {
            projects: botProjects, ...(botProjectId ? { projectId: botProjectId } : {}), config: currentBot?.config ?? null,
            ...(settingsProjectId ? { returnProjectId: settingsProjectId } : {}),
            busy: isBotBusy,
            ...(settingsProjectId && !botProjectId ? { projectNotice: (
              <>
                <p role="status">{loadingProject ? (isZh ? '正在读取项目…' : 'Loading project…')
                  : (isZh ? '无法访问此项目。' : 'This project is unavailable.')}</p>
                {retryLinkedProject}
              </>
            ) } : {}),
            onSelectProject: (projectId: string) => navigate({ page: 'settings', section: 'feishu', projectId }),
            onSave: saveLiveBot,
          } } : {})}
          importedDesignSystems={importedDesignSystems}
          onConnectAgent={(id, payload) => {
            setAgents((prev) =>
              prev.map((a) =>
                a.id === id
                  ? {
                      ...a,
                      status: 'connected',
                      apiKeyMasked: payload.apiKey ? '••••' : a.apiKeyMasked,
                      loginFileName: payload.loginFileName ?? a.loginFileName,
                    }
                  : a,
              ),
            );
          }}
          onReauthAgent={(id) => {
            setAgents((prev) => prev.map((a) => (a.id === id ? { ...a, status: 'connected' } : a)));
          }}
          onDisconnectAgent={(id) => {
            setAgents((prev) => prev.map((a) => (a.id === id ? { ...a, status: 'unconnected' } : a)));
          }}
          onFeishuStatusChange={syncFeishuStatus}
          onFeishuQrBind={() => {
            setFeishuGate((prev) => ({ ...prev, step: 1, accountName: 'Lin Zhou' }));
          }}
          onFeishuGrantScopes={() => {
            setFeishuGate((prev) => ({
              ...prev,
              step: 2,
              allowedWrite: true,
              allowedConfirm: true,
              missingScopes: [],
            }));
          }}
          onFeishuDisconnect={() => {
            setFeishuGate((prev) => ({
              ...prev,
              step: 0,
              allowedWrite: false,
              allowedConfirm: false,
              accountName: null,
            }));
          }}
          onUpdateBotSettings={(next) => {
            if (skipRemoteHydration) setBotSettings(next);
            else void saveLiveBot(next);
          }}
          notifications={skipRemoteHydration ? feishuNotifications : currentBot?.log ?? []}
          promotedComponents={promotedComponents}
          onTriggerTestNotification={() => {
            if (!skipRemoteHydration) {
              void mutateFeishuBot(async (projectId) => {
                const result = await notifyWorkbenchFeishuBot(projectId, {
                  eventType: 'test',
                  title: isZh ? 'Design Loom 测试通知' : 'Design Loom test notification',
                  body: isZh ? '这是一条手动发出的投递测试。' : 'This is a manually requested delivery test.',
                });
                const item = mapWorkbenchNotification(result.notification);
                setRemoteBot((state) => state?.config.projectId === projectId ? { ...state, log: [item, ...state.log] } : state);
                pushNotice(result.delivered ? 'success' : 'warning', result.delivered
                  ? (isZh ? '飞书测试通知已投递' : 'Feishu test notification delivered')
                  : (result.reason ?? (isZh ? '飞书投递未成功' : 'Feishu delivery failed')));
              });
              return;
            }
            const event = buildFeishuBotNotification('review_ready', botSettings, {
              titleZh: `测试通知 · ${activeProject.name.zh}`,
              titleEn: `Test Notification · ${activeProject.name.en}`,
              summaryZh: '应用内飞书机器人消息通道投递正常。',
              summaryEn: 'In-product Feishu bot notification delivered.',
            });
            setFeishuNotifications((prev) => [event, ...prev]);
            pushNotice(
              event.status === 'sent' ? 'success' : 'warning',
              event.status === 'sent'
                ? isZh
                  ? '已触发飞书应用内测试通知'
                  : 'Dispatched test Feishu notification'
                : isZh
                  ? '对应通知开关已关闭，未投递消息'
                  : 'Notification skipped because switch is off',
            );
          }}
          onImportDesignSystem={(name) => setImportedDesignSystems((prev) => [...prev, name])}
          {...(skipRemoteHydration ? { onResetLocalDraft: handleResetLocalDraft } : {})}
        />
      ) : null}

      {route.page === 'requirement' && !skipRemoteHydration && (detailError || (!currentDetail && !requirementDetail)) ? (
        <section className="wb-stage-col" aria-live="polite">
          <p>{detailError ?? (!loadingProject && !liveProjectId
            ? (isZh ? '无法访问此项目的需求' : 'This project is unavailable')
            : (isZh ? '正在读取需求…' : 'Loading requirement…'))}</p>
          {detailError ? (
            <button className="wb-btn" type="button" onClick={() => setRequirementRefresh((value) => value + 1)}>
              {isZh ? '重试' : 'Retry'}
            </button>
          ) : null}
          {retryLinkedProject}
        </section>
      ) : null}

      {route.page === 'requirement' && (skipRemoteHydration || (!detailError && (currentDetail || requirementDetail))) ? (
        <div
          className={[
            'wb-3col',
            !featureTreeOpen && !contextPanelOpen
              ? 'wb-3col--solo'
              : !featureTreeOpen
                ? 'wb-3col--no-tree'
                : !contextPanelOpen
                  ? 'wb-3col--no-context'
                  : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ flex: 1, minHeight: 0 }}
        >
          {featureTreeOpen ? (
          <aside className="wb-tree-col">
            <ProductFeatureTree
              locale={locale}
              groups={projectGroups}
              requirements={projectRequirements.map((item) => item.id === activeReq.id ? activeReq : item)}
              screens={fig.doc ? [...fig.screens,...projectScreens.filter(s=>s.reqId!==activeReq.id)] : projectScreens}
              annotations={projectPins}
              selectedReqId={activeReq.id}
              selectedVersion={activeVersion}
              selectedScreenId={activeScreen?.id ?? null}
              linkedHighlight={linkedHighlight}
              filter={treeFilter}
              onFilterChange={setTreeFilter}
              onSelectRequirement={(reqId, version) => {
                navigate({
                  page: 'requirement',
                  projectId: activeProject.id,
                  reqId,
                  mode: activeMode,
                  version: version ?? 'draft',
                  contextTab: activeContextTab,
                });
              }}
              onSelectVersion={(reqId, version) => {
                navigate({
                  page: 'requirement',
                  projectId: activeProject.id,
                  reqId,
                  mode: activeMode,
                  version,
                  contextTab: activeContextTab,
                });
              }}
              onSelectScreen={(reqId, screenId) => {
                if(fig.doc&&reqId===activeReq.id)return showScreen(screenId);
                navigate({
                  page: 'requirement',
                  projectId: activeProject.id,
                  reqId,
                  mode: activeMode === 'compare' ? 'compare' : 'prototype',
                  version: reqId === activeReq.id ? activeVersion : 'draft',
                  screenId,
                  contextTab: activeContextTab,
                });
              }}
              onJumpToDocument={(hl) => {
                setHighlightedDocSectionId(hl.sectionId ?? null);
                navigate({
                  page: 'requirement',
                  projectId: activeProject.id,
                  reqId: hl.reqId,
                  mode: 'document',
                  version: hl.reqId === activeReq.id ? activeVersion : 'draft',
                  contextTab: activeContextTab,
                });
              }}
              onClearLinkedHighlight={() => {
                setLinkedHighlight(null);
                setHighlightedDocSectionId(null);
              }}
            />
          </aside>
          ) : null}

          <section className="wb-stage-col">
            <div
              className="wb-topbar"
              style={{ borderBottom: '1px solid var(--border-soft)', minHeight: 48, flexWrap: 'wrap', gap: 8 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  aria-expanded={featureTreeOpen}
                  onClick={() => setFeatureTreeOpen((prev) => !prev)}
                >
                  {featureTreeOpen ? <PanelLeftClose size={13} aria-hidden="true" /> : <PanelLeftOpen size={13} aria-hidden="true" />}
                  <span>
                    {featureTreeOpen
                      ? isZh
                        ? '收起目录'
                        : 'Hide Tree'
                      : isZh
                        ? '展开目录'
                        : 'Show Tree'}
                  </span>
                </button>
                <WorkbenchDropdown
                  ariaLabel={isZh ? '版本选择' : 'Version selector'}
                  size="sm"
                  value={activeVersion === 'draft' ? 'draft' : String(activeVersion)}
                  options={[
                    { value: 'draft', label: isZh ? '当前草稿' : 'Draft' },
                    ...activeReq.versions.map((v) => ({
                      value: String(v.version),
                      label: `v${v.version} (${v.status === 'in_review' ? (isZh ? '待评审' : 'Pending') : (isZh ? '已确认' : 'Confirmed')})`,
                    })),
                  ]}
                  onChange={(raw) => {
                    navigate({
                      ...route,
                      version: raw === 'draft' ? 'draft' : Number(raw),
                    });
                  }}
                />

                <div role="tablist" aria-label={isZh ? '工作区视图' : 'Workspace mode'} style={{ display: 'inline-flex', gap: 4 }}>
                  {(['document', 'prototype', 'compare', 'review'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="tab"
                      aria-selected={activeMode === m}
                      className={`wb-btn wb-btn-sm ${activeMode === m ? 'wb-btn-primary' : ''}`}
                      onClick={() => navigate({ ...route, mode: m })}
                    >
                      {m === 'document' ? (
                        <>
                          <FileText size={13} aria-hidden="true" />
                          <span>{isZh ? '文档' : 'Doc'}</span>
                        </>
                      ) : m === 'prototype' ? (
                        <>
                          <Monitor size={13} aria-hidden="true" />
                          <span>{isZh ? '原型' : 'Prototype'}</span>
                        </>
                      ) : m === 'compare' ? (
                        <>
                          <Columns2 size={13} aria-hidden="true" />
                          <span>{isZh ? '对照' : 'Compare'}</span>
                        </>
                      ) : (
                        <>
                          <CheckSquare size={13} aria-hidden="true" />
                          <span>{isZh ? '评审' : 'Review'}</span>
                        </>
                      )}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {!skipRemoteHydration && currentDetail && activeMode !== 'review' && (!showFig || fig.doc || activeMode === 'document') && (
                  <button type="button" className="wb-btn wb-btn-sm wb-btn-primary" disabled={fig.loading||!fig.editable} onClick={openDesign}>
                    <PenTool size={13} aria-hidden="true" />
                    <span>{showFig && !fig.doc ? (isZh ? '生成 FIG 原型' : 'Generate FIG') : (isZh ? '设计模式' : 'Design mode')}</span>
                  </button>
                )}
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => setSketchModalOpen(true)}>
                  <PenTool size={13} aria-hidden="true" />
                  <span>{isZh ? '草图' : 'Sketch'}</span>
                </button>
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => fig.doc?openFigAction('交付'):setHandoffModalOpen(true)}>
                  <Package size={13} aria-hidden="true" />
                  <span>{isZh ? '交付包' : 'Handoff'}</span>
                </button>
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => fig.doc?openFigAction('分享'):setShareModalOpen(true)}>
                  <Share2 size={13} aria-hidden="true" />
                  <span>{isZh ? '分享链接' : 'Share'}</span>
                </button>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  aria-expanded={contextPanelOpen}
                  onClick={() => setContextPanelOpen((prev) => !prev)}
                >
                  {contextPanelOpen ? <PanelRightClose size={13} aria-hidden="true" /> : <PanelRightOpen size={13} aria-hidden="true" />}
                  <span>
                    {contextPanelOpen
                      ? isZh
                        ? '收起面板'
                        : 'Hide Panel'
                      : isZh
                        ? '展开 AI/批注'
                        : 'AI & Notes'}
                  </span>
                </button>
              </div>
            </div>

            {showFig && activeMode!=='review' && activeVersion==='draft' && fig.data?.linked && (
              <div className="wb-fig-source" role="status">
                <span>{fig.loadingSource?(isZh?'正在读取关联飞书文档…':'Reading linked document…'):
                  fig.sourceError || (fig.live?(isZh?'飞书正文':'Live Feishu document'):
                    fig.visible?(fig.doc?.source==='feishu'?(isZh?'飞书快照':'Feishu snapshot'):(isZh?'草稿快照':'Draft snapshot')):(isZh?'当前草稿':'Current draft'))}</span>
                {fig.digest&&!fig.loadingSource&&<code title={fig.digest}>{fig.digest.slice(0,8)}</code>}
                {fig.stale&&<strong>{isZh?'正文与当前 FIG 的生成依据不同':'Document differs from the FIG source'}</strong>}
                <button type="button" className="wb-btn wb-btn-sm wb-btn-ghost" disabled={fig.loadingSource} onClick={fig.refreshSource}>{isZh?'重新读取飞书':'Refresh from Feishu'}</button>
                {(fig.live||fig.sourceError)&&(fig.doc||fig.hasDraft)&&<button type="button" className="wb-btn wb-btn-sm wb-btn-ghost" onClick={fig.resetSource}>
                  {fig.hasDraft?(isZh?'返回草稿':'Back to draft'):(isZh?'查看生成快照':'View snapshot')}
                </button>}
              </div>
            )}
            {!skipRemoteHydration && !currentDetail ? (
              <div className="wb-stage-loading-bar" role="status" aria-live="polite">
                {isZh ? '正在切换需求内容…' : 'Switching requirement…'}
              </div>
            ) : null}

            <div className="wb-scroll" style={{ flex: 1, minHeight: 0, padding: '2px 4px 12px' }}>
              {activeMode === 'document' ? (
                <DocumentStage
                  locale={locale}
                  requirement={activeReq}
                  version={activeVersion}
                  completeness={activeCompleteness}
                  linkedScreens={activeLinkedScreens}
                  smartReferences={smartReferences}
                  selectedReferenceIds={selectedRefIdsByReq[activeReq.id] ?? []}
                  turnDiff={(() => {
                    if (activeVersion !== 'draft') return null;
                    const baseline=fig.comparison.diff?.beforeMarkdown??(fig.stale?fig.doc?.requirement?.markdown:undefined);
                    if(baseline!==undefined) return computeRequirementSectionDiff(
                      sectionsFromMarkdown(baseline),activeReq.draftSections,locale);
                    if(fig.comparison.diff)return null;
                    const msgs = chatByReq[activeChatKey] ?? [];
                    for (let i = msgs.length - 1; i >= 0; i -= 1) {
                      if (msgs[i]?.turnDiff) return msgs[i]!.turnDiff!;
                    }
                    const cps = skipRemoteHydration
                      ? checkpointStore[activeReq.id] ?? []
                      : remoteCheckpoints?.projectId === activeReq.projectId &&
                          remoteCheckpoints.reqId === activeReq.id
                        ? remoteCheckpoints.items
                        : [];
                    const latestCp = cps.find((c) => !c.rolledBack && c.sections.length > 0);
                    if (!latestCp) return null;
                    const diff = computeRequirementSectionDiff(latestCp.sections, activeReq.draftSections, locale);
                    return diff.sections.length > 0 ? diff : null;
                  })()}
                  onToggleReference={(refId) => {
                    setSelectedRefIdsByReq((prev) => {
                      const current = prev[activeReq.id] ?? smartReferences.filter((r) => r.selected).map((r) => r.id);
                      const next = current.includes(refId)
                        ? current.filter((id) => id !== refId)
                        : [...current, refId];
                      return { ...prev, [activeReq.id]: next };
                    });
                  }}
                  comments={activeComments}
                  feishuGate={feishuGate}
                  {...(!skipRemoteHydration && currentDetail && activeVersion === 'draft'
                    && feishuGate.allowedWrite && (feishuDocToken || activeProject.feishuTarget) ? {
                      onSyncFeishu: () => void syncLiveDraftToFeishu(currentDetail.item.projectId, currentDetail.item.id),
                      feishuSyncBusy: feishuDraftWriting,
                    } : {})}
                  highlightedSectionId={highlightedDocSectionId}
                  activeCommentId={activeCommentId}
                  onAiCompletePrd={handleAiCompleteMissingPrd}
                  generatePrototypeBusy={isSending}
                  figHref={skipRemoteHydration ? undefined : buildWorkbenchPath({ ...route, mode: 'prototype' })}
                  onGeneratePrototype={(!skipRemoteHydration && !fig.editable) ? undefined : () => {
                    if (isSending) return;
                    if (!skipRemoteHydration) {
                      setContextPanelOpen(true);
                      navigate({ ...route, mode:'prototype', contextTab: 'ai' });
                      dispatchLiveAiRun(
                        isZh
                          ? `请基于当前需求文档「${activeReq.title.zh || activeReq.title.en}」及已选参考样板，生成或更新对应的可交互原型页面。`
                          : `Generate or update the interactive prototype pages from requirement "${activeReq.title.en || activeReq.title.zh}" and the selected reference templates.`,
                        isZh ? '基于文档生成原型' : 'Generate prototype from document',
                        undefined,
                        undefined,
                        'design',
                        true,
                      );
                      return;
                    }
                    navigate({ ...route, mode: 'prototype' });
                  }}
                  onOpenCompare={() => navigate({ ...route, mode: 'compare' })}
                  diffViewEnabled={diffViewEnabled}
                  onToggleDiffView={() => setDiffViewEnabled((prev) => !prev)}
                  onOpenReview={() => navigate({ ...route, mode: 'review' })}
                  onLockRequirement={currentDetail && !skipRemoteHydration && detailCacheKey
                    ? () => setDirectLock(detailCacheKey) : undefined}
                  onSelectPrototypeScreen={showScreen}
                  onOpenFeishuDoc={(url) => {
                    if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener');
                  }}
                  onSelectComment={(cid, sectionId) => {
                    setActiveCommentId(cid);
                    setHighlightedDocSectionId(sectionId ?? null);
                    navigate({ ...route, contextTab: 'annotations' });
                    setContextPanelOpen(true);
                  }}
                  onFocusSection={(secId) => setHighlightedDocSectionId(secId)}
                />
              ) : null}

              {activeMode === 'prototype' && !showFig ? (livePrototypeStage ?? (
                <PrototypeStage
                  screen={activeScreen}
                  version={activeVersion}
                  locale={locale}
                  boundPrototypeData={boundPrototypeDataForVersion}
                  uiState={prototypeUiState}
                  onUiStateChange={setPrototypeUiState}
                  highlight={linkedHighlight}
                  onRightAction={handleRightPrototypeAction}
                  pins={projectPins}
                  pinPlacementMode={pinPlacementMode}
                  onTogglePinPlacementMode={() => setPinPlacementMode((prev) => !prev)}
                  activePinId={activePinId}
                  pendingPin={pendingPin}
                  onPlacePin={handlePlacePin}
                  onSavePendingPin={handleSavePendingPin}
                  onCancelPendingPin={() => setPendingPin(null)}
                  onSelectPin={(pin) => {
                    setPendingPin(null);
                    setActivePinId((prev) => (prev === pin.id ? null : pin.id));
                  }}
                  onToggleResolvePin={handleToggleResolvePin}
                  onCloseActivePin={() => setActivePinId(null)}
                  onOpenSketch={() => setSketchModalOpen(true)}
                  onOpenHandoff={() => setHandoffModalOpen(true)}
                  onOpenShare={() => setShareModalOpen(true)}
                  sketchOverride={activeScreen ? sketchOverrideByScreen[activeScreen.id] : undefined}
                  onSketchOverrideChange={(screenId, next) =>
                    setSketchOverrideByScreen((prev) => ({ ...prev, [screenId]: next }))
                  }
                  onPromoteToDesignSystem={(scr, override, customName) => {
                    const comp = promotePatternToDesignSystem(scr, override, customName);
                    setPromotedComponents((prev) => [comp, ...prev]);
                    pushNotice(
                      'success',
                      isZh
                        ? `已将「${comp.name.zh}」沉淀至 dce6 设计系统`
                        : `Promoted "${comp.name.en}" to dce6 library`,
                    );
                  }}
                  onAlignScreen={(screenId) => {
                    setScreens((prev) =>
                      prev.map((s) => (s.id === screenId ? { ...s, status: 'aligned', changedSections: undefined } : s)),
                    );
                    pushNotice('success', isZh ? '原型页面已标记对齐' : 'Screen marked aligned');
                  }}
                  onRegenerateScreen={(screenId) => {
                    const targetScreen = projectScreens.find((s) => s.id === screenId);
                    if (targetScreen) {
                      const nextData = syncPrototypeDataFromSections(targetScreen, activeReq.draftSections);
                      setRequirements((prev) =>
                        prev.map((r) =>
                          r.id === activeReq.id
                            ? { ...r, draftPrototypeData: { ...r.draftPrototypeData, [screenId]: nextData } }
                            : r,
                        ),
                      );
                      setScreens((prev) =>
                        prev.map((s) => (s.id === screenId ? { ...s, status: 'aligned', changedSections: undefined } : s)),
                      );
                      pushNotice('success', isZh ? '已基于当前需求重新生成原型数据' : 'Regenerated data-driven prototype');
                    }
                  }}
                />
              )) : null}

              {activeMode === 'compare' || (activeMode==='prototype'&&showFig) ? (
                <CompareStage
                  className={showFig?(activeMode==='prototype'?'wb-fig-split wb-fig-only':'wb-fig-split'):undefined}
                  locale={locale}
                  version={activeVersion}
                  sections={activeVersionSections}
                  requirement={activeReq}
                  highlightedSectionId={highlightedDocSectionId}
                  linkedSourceLabel={linkedHighlight?.sourceLabel ?? null}
                  activeAnchor={fig.doc?fig.anchor??null:undefined}
                  activeDocSectionId={fig.doc?fig.anchor?.section??null:undefined}
                  screens={showFig?[]:projectScreens}
                  activeScreenId={activeScreen?.id ?? null}
                  onSelectScreen={showScreen}
                  diffViewEnabled={diffViewEnabled}
                  onToggleDiffView={() => setDiffViewEnabled((prev) => !prev)}
                  turnDiff={(() => {
                    if (activeVersion !== 'draft') return null;
                    const baseline=fig.comparison.diff?.beforeMarkdown??(fig.stale?fig.doc?.requirement?.markdown:undefined);
                    if(baseline!==undefined) return computeRequirementSectionDiff(
                      sectionsFromMarkdown(baseline),activeReq.draftSections,locale);
                    if(fig.comparison.diff)return null;
                    const msgs = chatByReq[activeChatKey] ?? [];
                    for (let i = msgs.length - 1; i >= 0; i -= 1) {
                      if (msgs[i]?.turnDiff) return msgs[i]!.turnDiff!;
                    }
                    const cps = skipRemoteHydration
                      ? checkpointStore[activeReq.id] ?? []
                      : remoteCheckpoints?.projectId === activeReq.projectId &&
                          remoteCheckpoints.reqId === activeReq.id
                        ? remoteCheckpoints.items
                        : [];
                    const latestCp = cps.find((c) => !c.rolledBack && c.sections.length > 0);
                    if (!latestCp) return null;
                    const diff = computeRequirementSectionDiff(latestCp.sections, activeReq.draftSections, locale);
                    return diff.sections.length > 0 ? diff : null;
                  })()}
                  onHighlightFromDoc={(secId, subblock) => {
                    setHighlightedDocSectionId(secId);
                    if(fig.doc&&!fig.stale) {
                      const part={section:secId,block:subblock?{id:subblock.id,granularity:subblock.granularity}:undefined};
                      fig.selectAnchor(part);
                      const links=fig.doc.requirement?.links?.filter(l=>l.section===secId);
                      const dest=links?.find(l=>l.block?.id===subblock?.id && l.block?.granularity===subblock?.granularity)
                        ?? (!subblock?links?.find(l=>!l.block):undefined);
                      if(dest)fig.open('预览',dest);
                    }
                    setHighlightedSubblock(subblock ? { sectionId: secId, title: subblock.title, body: subblock.body } : null);
                    setLinkedHighlight({
                      reqId: activeReq.id,
                      sectionId: secId,
                      screenId: activeScreen?.id,
                      sourceLabel: subblock?.title || (isZh ? '文档章节联动' : 'From PRD section'),
                    });
                  }}
                  onClearHighlight={() => {
                    clearFigHighlight();
                    if(fig.doc&&fig.screen)fig.open('预览',{screen:fig.screen});
                  }}
                  renderPrototypePane={(ctx) => livePrototypeStage ?? (
                    <PrototypeStage
                      compact
                      screen={activeScreen}
                      version={ctx.version}
                      locale={locale}
                      boundPrototypeData={boundPrototypeDataForVersion}
                      uiState={prototypeUiState}
                      onUiStateChange={setPrototypeUiState}
                      highlight={linkedHighlight}
                      onRightAction={handleRightPrototypeAction}
                      pins={projectPins}
                      pinPlacementMode={pinPlacementMode}
                      onTogglePinPlacementMode={() => setPinPlacementMode((prev) => !prev)}
                      activePinId={activePinId}
                      pendingPin={pendingPin}
                      onPlacePin={handlePlacePin}
                      onSavePendingPin={handleSavePendingPin}
                      onCancelPendingPin={() => setPendingPin(null)}
                      onSelectPin={(pin) => {
                        setPendingPin(null);
                        setActivePinId((prev) => (prev === pin.id ? null : pin.id));
                      }}
                      onToggleResolvePin={handleToggleResolvePin}
                      onCloseActivePin={() => setActivePinId(null)}
                    />
                  )}
                />
              ) : null}

              {activeMode === 'review' ? (
                <ReviewStage
                  locale={locale}
                  requirement={activeReq}
                  {...(currentDetail ? { nextVersion: nextRequirementsVersion(currentDetail.status).version } : {})}
                  completeness={activeCompleteness}
                  linkedScreens={activeLinkedScreens}
                  comments={activeComments}
                  feishuCommentsStatus={feishuCommentsStatus}
                  onRefreshFeishuComments={refreshFeishuComments}
                  feishuGate={skipRemoteHydration || (currentDetail?.status.feishu && !currentDetail.status.localConfirmationOnly) ? feishuGate : null}
                  feishuWarning={feishuWarning?.projectId === activeReq.projectId && feishuWarning.reqId === activeReq.id ? feishuWarning : null}
                  feishuDrift={liveProjectId && liveReqId && currentDetail?.status.feishu ? (
                    <LiveRequirementFeishuDrift
                      key={JSON.stringify([liveProjectId, liveReqId, currentDetail.status.feishu.docToken, currentDetail.status.current])}
                      projectId={liveProjectId}
                      reqId={liveReqId}
                      locale={locale}
                      workspaceContext={projectWorkspaceContext}
                    />
                  ) : null}
                  note={reviewNote}
                  live={!skipRemoteHydration}
                  canLock={skipRemoteHydration || Boolean(currentDetail?.status.permissions.canConfirm && activeVersion === 'draft'
                    && (currentDetail.status.feishu || (currentDetail.status.contentSha256 && currentDetail.status.status === 'draft')))}
                  onNoteChange={setReviewNote}
                  mrReviewAvailable={skipRemoteHydration || currentDetail?.status.team}
                  mrReviewEnabled={mrReviewEnabled}
                  onMrReviewChange={setMrReviewEnabled}
                  onAiAutoComplete={handleAiCompleteMissingPrd}
                  onJumpToComments={(first) => {
                    if (first) setActiveCommentId(first.id);
                    navigate({ ...route, contextTab: 'annotations' });
                    setContextPanelOpen(true);
                  }}
                  onOpenCompare={() => navigate({ ...route, mode: 'compare' })}
                  onConfirmLock={handleConfirmLock}
                  {...(!skipRemoteHydration && currentDetail ? { renderConfirmation: (payload: ConfirmLockPayload, onClose: () => void) => (
                    <LiveRequirementConfirm
                      key={currentDetail.status.feishu?.docToken ?? 'local'}
                      projectId={currentDetail.item.projectId}
                      reqId={currentDetail.item.id}
                      workspaceContext={projectWorkspaceContext}
                      mode={currentDetail.status.team && payload.mrReviewMode ? 'review' : 'direct'}
                      note={payload.note}
                      locale={locale}
                      onConfirmed={(result) => finishRequirementConfirmation(currentDetail.item.projectId, currentDetail.item.id, result)}
                      onClose={onClose}
                    />
                  ) } : {})}
                  verificationReport={activeVerificationReport}
                  onJumpToVerificationItem={(chk: VerificationCheckItem) => {
                    if (chk.screenId) {
                      navigate({ ...route, mode: 'prototype', screenId: chk.screenId });
                    } else if (chk.sectionId) {
                      setHighlightedDocSectionId(chk.sectionId);
                      navigate({ ...route, mode: 'document' });
                    }
                  }}
                  ticketDrafts={activeTicketDrafts}
                  devTickets={activeDevTickets}
                  repoMapping={skipRemoteHydration ? loadProjectRepoMapping(activeProject.id)
                    : repoMappingByProject[activeProject.id] ?? emptyProjectRepoMapping()}
                  onCreateDevTicket={handleCreateTicket}
                  onPushDevTicketStatus={handleSyncTicket}
                  onPullDevTicketStatus={handleSyncTicket}
                  onPullAllDevTickets={() => {
                    for (const t of activeDevTickets) {
                      handleSyncTicket(t.id);
                    }
                  }}
                />
              ) : null}
            </div>
          </section>

          {contextPanelOpen ? (
            <aside className="wb-context-col">
              <ContextPanel
                key={activeChatKey}
                locale={locale}
                projectId={activeProject.id}
                activeTab={activeContextTab}
                onTabChange={(tab) => navigate({ ...route, contextTab: tab })}
                sessions={activeSessions}
                activeSessionId={activeSessionId}
                onSelectSession={(sid) =>
                  setActiveSessionIdByReq((prev) => ({ ...prev, [baseChatKey]: sid }))
                }
                onCreateSession={() => {
                  const nextIdx = activeSessions.length + 1;
                  const newId = `sess_${Date.now().toString(36)}`;
                  const nextList = [
                    ...activeSessions,
                    {
                      id: newId,
                      title: isZh ? `会话 ${nextIdx}` : `Session ${nextIdx}`,
                      conversationId: null,
                      createdAt: new Date().toISOString().slice(0, 10),
                    },
                  ];
                  setSessionsByReq((prev) => ({ ...prev, [baseChatKey]: nextList }));
                  setActiveSessionIdByReq((prev) => ({ ...prev, [baseChatKey]: newId }));
                }}
                references={smartReferences}
                onToggleReference={(refId) => {
                  setSelectedRefIdsByReq((prev) => {
                    const current = prev[activeReq.id] ?? smartReferences.filter((r) => r.selected).map((r) => r.id);
                    const next = current.includes(refId)
                      ? current.filter((id) => id !== refId)
                      : [...current, refId];
                    return { ...prev, [activeReq.id]: next };
                  });
                }}
                messages={chatByReq[activeChatKey] ?? []}
                liveDraft={!skipRemoteHydration}
                checkpoints={skipRemoteHydration ? checkpointStore[activeReq.id] ?? []
                  : remoteCheckpoints?.projectId === activeReq.projectId && remoteCheckpoints.reqId === activeReq.id
                    ? remoteCheckpoints.items : []}
                currentDraftSections={activeReq.draftSections}
                agentProvider={activeAgent}
                onAgentProviderChange={setActiveAgent}
                onSendMessage={handleSendAiMessage}
                isSending={isSending}
                {...(!skipRemoteHydration && (activeMode==='prototype'||activeMode==='compare') ? {figChat:{
                  compare:activeVersion==='draft' && activeMode==='compare',target:figTarget(fig,isZh),selected:!!fig.selected?.node,
                  reference:figReference(fig,isZh),
                  revision:fig.doc?.revision??0,busy:fig.loading||fig.loadingSource,
                  clear:()=>{clearFigHighlight();if(fig.screen)fig.open('预览',{screen:fig.screen})},
                  diff:()=>{if(fig.doc)fig.comparison.select(fig.doc.revision-1);setDiffViewEnabled(true)},
                  undo:async (revision:number)=>{
                    if(isSending||revision<2||fig.doc?.revision!==revision)return;
                    try{
                      const restored=await fig.save({action:'restore',expected:revision,revision:revision-1});
                      pushNotice('success',isZh?'已撤回本轮修改，保存为 FIG v'+restored.revision:'Undone as FIG v'+restored.revision);
                    }catch(error){pushNotice('warning',String(error));void fig.reload()}
                  },
                }}:{})}
                {...(activeVersion === 'draft' || canChatOnFig ? {} : { onSwitchToDraft: () => navigate({ ...route, version: 'draft', contextTab: 'ai' }) })}
                onRollback={handleRollback}
                onOpenSketch={() => setSketchModalOpen(true)}
                sketchSummary={pendingSketchSummary}
                onTriageAnnotations={handleTriageAnnotations}
                comments={activeComments}
                feishuCommentsStatus={feishuCommentsStatus}
                onRefreshFeishuComments={refreshFeishuComments}
                pins={projectPins}
                scopeFilter={scopeFilter}
                onScopeFilterChange={setScopeFilter}
                statusFilter={statusFilter}
                onStatusFilterChange={setStatusFilter}
                pinPlacementMode={pinPlacementMode}
                onTogglePinPlacementMode={() => {
                  setPinPlacementMode((prev) => !prev);
                  if (activeMode !== 'prototype' && activeMode !== 'compare') {
                    navigate({ ...route, mode: 'prototype', contextTab: 'annotations' });
                  }
                }}
                pendingPin={livePrototypeStage ? null : visiblePendingPin}
                annotationScopeKey={annotationScopeKey}
                onSavePendingPin={handleSavePendingPin}
                onCancelPendingPin={() => setPendingPin(null)}
                activePinId={activePinId}
                onJumpToComment={handleJumpToComment}
                onJumpToPin={handleJumpToPin}
                onToggleResolveComment={(cid) => {
                  const target = activeComments.find((comment) => comment.id === cid);
                  if (!target) return;
                  if (!skipRemoteHydration) {
                    void mutateLiveComment(() => resolveRequirementComment(activeReq.projectId, activeReq.id, cid, !target.resolved, projectWorkspaceContext));
                    return;
                  }
                  setComments((prev) => prev.map((c) => (c.id === cid ? { ...c, resolved: !c.resolved } : c)));
                }}
                onReplyComment={(cid, body) => {
                  if (!skipRemoteHydration) {
                    return mutateLiveComment(() => postRequirementComment(activeReq.projectId, activeReq.id, { text: body, replyTo: cid }, projectWorkspaceContext));
                  }
                  setComments((prev) =>
                    prev.map((c) =>
                      c.id === cid
                        ? {
                            ...c,
                            replies: [
                              ...c.replies,
                              { id: `rep-${Date.now().toString(36)}`, author: 'Lin Zhou', body, createdAt: '12月2日' },
                            ],
                          }
                        : c,
                    ),
                  );
                }}
                onToggleResolvePin={handleToggleResolvePin}
                onDeletePin={handleDeletePin}
                onFixPinWithAi={(pin) => {
                  const repliesText = (pin.replies ?? []).map((r) => `- ${r.author}: ${r.body}`).join('\n');
                  const prompt = isZh
                    ? `请根据原型画布图钉 #${pin.pinNumber}（页面 ${pin.screenId}，位置 ${Math.round(pin.xPct)}%, ${Math.round(pin.yPct)}%）的批注修改原型：\n${pin.body}${repliesText ? `\n补充讨论：\n${repliesText}` : ''}`
                    : `Please update the prototype based on pin #${pin.pinNumber} on ${pin.screenId} (${Math.round(pin.xPct)}%, ${Math.round(pin.yPct)}%):\n${pin.body}${repliesText ? `\nReplies:\n${repliesText}` : ''}`;
                  setContextPanelOpen(true);
                  navigate({ ...route, contextTab: 'ai' });
                  void handleSendAiMessage(prompt, { modeOverride: 'design' });
                }}
                onReplyPin={skipRemoteHydration ? undefined : handleReplyPin}
                onBatchSendToAi={handleBatchSendToAi}
              />
            </aside>
          ) : null}
        </div>
      ) : null}

      {directLock && directLock === detailCacheKey && currentDetail && liveVersion === 'draft' && (
        <LiveRequirementConfirm
          projectId={currentDetail.item.projectId} reqId={currentDetail.item.id}
          workspaceContext={projectWorkspaceContext} mode="direct" locale={locale}
          note={reviewNote} onNoteChange={setReviewNote}
          onConfirmed={(result) => finishRequirementConfirmation(currentDetail.item.projectId, currentDetail.item.id, result)}
          onClose={() => setDirectLock(undefined)}
        />
      )}
      <SketchEditorModal
        open={sketchModalOpen}
        locale={locale}
        screenName={activeScreen?.name ?? activeReq.title}
        onClose={() => setSketchModalOpen(false)}
        onSave={(payload: SketchSavePayload) => {
          setPendingSketchSummary(payload.summary);
          setSketchModalOpen(false);
          pushNotice('success', isZh ? '草图已附着到 AI 协作输入' : 'Sketch attached to AI composer');
        }}
      />

      <HandoffExportModal
        open={handoffModalOpen}
        locale={locale}
        {...(liveWorkbenchProjectId ? { liveProjectId: liveWorkbenchProjectId } : {})}
        project={activeProject}
        requirement={activeReq}
        screens={projectScreens}
        devTickets={activeDevTickets}
        version={activeVersion}
        boundPrototypeData={boundPrototypeDataForVersion}
        onClose={() => setHandoffModalOpen(false)}
        onExportComplete={() => pushNotice('success', isZh ? '交付包 ZIP 已导出' : 'Handoff ZIP exported')}
      />

      {activeShareLink && <ShareLinkModal
        open={shareModalOpen}
        locale={locale}
        shareLink={activeShareLink}
        projectName={activeProject.name}
        onClose={() => setShareModalOpen(false)}
        onUpdateShareLink={(patch) => {
          setShareLinks((prev) => ({
            ...prev,
            [activeProject.id]: {
              ...activeShareLink,
              access: patch.access,
              expiresAt: patch.expiryDays === 30 ? '2027-01-01' : patch.expiryDays === 90 ? '2027-03-02' : '2026-12-09',
            },
          }));
        }}
      />}
      {!skipRemoteHydration && shareModalOpen && route.page === 'project' && route.view === 'prototype' && canOpenProject && (
        <LiveShareLinkModal
          key={activeProject.id}
          projectId={activeProject.id}
          screenId={activeScreen?.projectId === activeProject.id ? activeScreen.id : undefined}
          screens={projectScreens}
          screenStatus={projectPreviewStatus}
          title={activeProject.name[locale]}
          locale={locale}
          refreshKey={shareRefresh}
          onClose={() => setShareModalOpen(false)}
        />
      )}
      {!skipRemoteHydration && shareModalOpen && route.page === 'requirement' && currentDetail && (
        <LiveShareLinkModal
          key={`${currentDetail.item.projectId}/${currentDetail.item.id}`}
          projectId={currentDetail.item.projectId}
          reqId={currentDetail.item.id}
          screenId={activeScreen?.projectId === currentDetail.item.projectId
            && (route.page === 'requirement' && route.screenId === activeScreen.id
              || activeLinkedScreens.some((screen) => screen.id === activeScreen.id)) ? activeScreen.id : undefined}
          screens={projectScreens}
          screenStatus={prototypeListResult?.projectId === currentDetail.item.projectId
            ? prototypeListResult.status : 'loading'}
          versions={currentDetail.status.versions}
          activeVersion={activeVersion}
          title={currentDetail.item.title[locale]}
          locale={locale}
          refreshKey={shareRefresh}
          onReview={() => navigate({ ...route, mode: 'review' })}
          onClose={() => setShareModalOpen(false)}
        />
      )}
    </WorkbenchShell>
  );
}
