import { BYOK_PROFILE_ID_PATTERN, parseChatRequirementsDocRef, requirementsDesignTargets, type ChatRequirementsDocRef, type PageDesignedFrom } from '@open-design/contracts';
import type { Express, Request, Response } from 'express';
import { requestPrincipal, type RunActor } from '../auth/principal.js';
import type { ApiErrorCode } from '@open-design/contracts';
import { resolveConversationReferences } from '../services/conversation-references.js';
import { isWorkbenchRequirementConversation, mayReadWorkbenchConversation } from '../services/workbench-conversation-scope.js';
import {
  CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL,
  OPEN_CONVERSATION_OWNERSHIP_GATE,
  type ConversationOwnershipGate,
} from '../collab/conversation-ownership.js';
import type { DesignTemplatePageLoader } from '../services/design-templates/loader.js';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  composeOdNextStrategyContinuationV2,
  defaultScenarioPluginIdForProjectMetadata,
  InstalledPluginRecordSchema,
  RUN_RESULT_PACKAGE_SCHEMA,
  type ActiveProjectRun,
  type ActiveProjectRunStarter,
  type ActiveProjectRunsResponse,
  type AppliedPluginSnapshot,
  type ArtifactManifest,
  type ByokChatProviderConfig,
  type ChatRunStatus,
  type ChatRunStatusResponse,
  type InstalledPluginRecord,
  type StrategyTaskProjectionV2,
  type ProjectMetadata as ContractProjectMetadata,
  type RunResultPackageResponse,
} from '@open-design/contracts';
import {
  buildRunCreatedV4Aliases,
  buildRunFinishedV4Aliases,
  deriveConfigureGlobals,
  harnessAnalyticsFromRolloutDecision,
  modelIdForTracking,
  sessionModeToTracking,
  type TrackingDesignSystemSource,
  type TrackingDesignSystemKind,
  type TrackingDesignSystemEditSurface,
  type RunTaskLineageProps,
  type TrackingRunRecoveryActionType,
} from '@open-design/contracts/analytics';
import type { OdNativeEvent } from '@open-design/agui-adapter';
import { newInsertId, readAnalyticsContext } from '../analytics.js';
import type { AnalyticsContext } from '../analytics.js';
import { spawnEnvForAgent } from '../agents.js';
import { agentCliEnvForAgent, readAppConfig, stripCredentialEnv } from '../app-config.js';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import {
  workspaceResourceContextFromRequest,
  type BoundWorkspaceResourceMutationGate,
  type WorkspaceResourceAccessInput,
} from '../collab/workspace-resource-mutation.js';
import {
  codexSessionIdFromRunEvents,
  readCodexRolloutFirstCall,
} from '../codex-rollout-usage.js';
import {
  conversationTurnIndexForRun,
  getFirstProjectConversation,
  getFirstProjectConversationOwnedBy,
  insertConversation,
  getConversation,
  getProject,
  listProjectsAwaitingInput,
  listRecentConversationsAwaitingInput,
  type RecentAwaitingInput,
  normalizeConversationSessionMode,
  updateProject,
  upsertMessage,
} from '../db.js';
import {
  ensureDetectedRuntimeCapabilities,
  ensureDetectedRuntimeVersions,
  getDetectedRuntimeVersions,
} from '../runtimes/detection.js';
import {
  odNextAdvertisedCapabilityGap,
  resolveBundledOdNextRuntimeCapability,
} from '../runtimes/od-next-capability-gate.js';
import { mintRunDoneKey } from '../runtimes/run-done-key.js';
import {
  deriveLangfuseDeliveryState,
  readTelemetrySinkConfig,
} from '../langfuse-trace.js';
import { parseMediaExecutionPolicyInput } from '../media/policy.js';
import {
  normalizeExternalPluginRunAnalyticsHints,
  OPEN_DESIGN_PLUGIN_ID,
  resolvePluginGenerationSloWindowMs,
  validatePluginWorkflowId,
} from '../mcp-observability.js';
import {
  createInternalRunCreationService,
  RunActorMismatchError,
  RunActorRequiredError,
  type InternalRunCreateInput,
  type InternalRunCreationService,
} from '../services/internal-run-service.js';
import {
  projectStrategyTask,
  projectStrategyTaskByRunId,
} from '../strategies/od-next/automatic-simple-production.js';
import {
  cancelStrategyTaskExecution,
  createStrategyTaskExecution,
  getStrategyTaskExecution,
  getStrategyTaskExecutionByRunId,
  InvalidStrategyTaskRecordError,
  type StrategyTaskExecutionRecord,
  StrategyTaskTransitionConflictError,
} from '../strategies/task-store.js';
import {
  beginStrategyClarification,
  prepareStrategyIntake,
} from '../strategies/od-next/coordinator.js';
import type { FrozenSkillPackageV1 } from '../strategies/od-next/frozen-skill-package.js';
import { InvalidFrozenSkillPackageError } from '../strategies/od-next/frozen-skill-package.js';
import type { ResolvedExamplePluginRecord } from '../strategies/od-next/example-skill-source.js';
import { captureOdNextSessionSkillPackage } from '../strategies/od-next/session-skill-package.js';
import {
  resolveSkillCatalogScope,
  type SkillCatalogScope,
  type SkillCatalogWorkspaceBinding,
} from '../skill-catalog-scope.js';
import type { SkillInfo } from '../skills.js';
import {
  buildOdNextTaskConfigurationV1,
  createOdNextTaskInputSnapshot,
  OdNextTaskInputSnapshotError,
  removeOdNextTaskInputSnapshotBestEffort,
  type OdNextTaskInputSnapshotDescriptor,
} from '../strategies/od-next/task-input-snapshot.js';
import {
  evaluateOdNextRollout,
  odNextTaskTypeForProjectScenarioBinding,
  readOdNextRolloutPolicy,
  type OdNextRolloutDecision,
} from '../strategies/od-next/rollout.js';
import { odNextRolloutAnalyticsProperties } from '../strategies/od-next/rollout-analytics.js';
import {
  buildConnectorProbe,
  automaticScenarioTaskProfile,
  getInstalledPlugin,
  readVerifiedProjectScenarioBinding,
  readVerifiedProjectStrategyBinding,
  resolvePluginFolder,
  resolvePluginSnapshot,
  type ResolveSnapshotResult,
} from '../plugins/index.js';
import { getSnapshot, linkSnapshotToRun } from '../plugins/snapshots.js';
import {
  digestExampleSkillManifest,
  readVerifiedProjectExampleBinding,
} from '../plugins/example-binding.js';
import {
  assertSandboxProjectRootAvailable,
  isSafeId,
  listFiles,
  ProjectDirError,
  resolveProjectDir,
  SandboxImportedProjectError,
} from '../projects.js';
import {
  agentProviderIdForRunAnalytics,
  hasExplicitRequestedModelForAnalytics,
  runtimeTypeForRunAnalytics,
  scanRunEventsForUsageAnalytics,
  summarizeRunTimingAnalytics,
  summarizeToolAnalytics,
  type RunEventForAnalyticsObservability,
  type RunTelemetryTimestamps,
} from '../run-analytics-observability.js';
import {
  diffRunArtifacts,
  primaryArtifactChangeForRun,
  snapshotProjectArtifacts,
  supportingAssetFilesChangedForRun,
  type RunArtifactDiff,
  type RunArtifactBaseline,
} from '../run-artifact-fs.js';
import {
  projectDeliverableValidation,
  validateRunDeliverable,
  type RunDeliverableValidationResult,
} from '../run-deliverable-validation.js';
import type { RunEventForDiagnostics } from '../run-diagnostics.js';
import { summarizeRunDiagnosticsForAnalytics } from '../run-diagnostics.js';
import type { RunEventForFailureClassification } from '../run-failure-classification.js';
import { classifyRunFailure } from '../run-failure-classification.js';
import { deriveRunErrorCode, runResultFromStatus } from '../run-result.js';
import type { RunStatusForAnalytics } from '../run-result.js';
import type { DetectedAgent, RuntimeAgentDef } from '../runtimes/types.js';
import { resolveChatRunInactivityTimeoutMs } from '../runtimes/chat-run-lifecycle.js';
import { AgentNotConnectedError } from '../services/agent-access.js';
import {
  runtimeAcceptsMidTurnInput,
  type RunSteeringRefusal,
} from '../runtimes/run-steering.js';
import { runMessageEventPersistenceAnalytics } from '../runtimes/chat-run-messages.js';
import {
  isLegacyHydratedRunWithoutAppliedSnapshot,
  TERMINAL_RUN_STATUSES,
} from '../runtimes/runs.js';
import {
  deriveActivationMilestones,
  runAskedUserQuestion,
} from '../runtimes/run-artifacts.js';
import {
  pinRunWorkspaceScopeForProject,
  type RunWorkspaceScope,
} from '../runtimes/project-workspace-scope.js';
import {
  runArtifactCountForRun,
  runDesignSystemCreatedForRun,
  runFilesWrittenForRun,
  runPreviewModuleCountForRun,
} from '../runtimes/run-lifecycle-analytics.js';
import {
  normalizeCommentAttachments,
  UPLOAD_DIR,
} from '../runtimes/chat-prompt-inputs.js';
import { createRunAnalyticsLifecycle } from '../services/run-analytics-lifecycle.js';
import { runOwnerIdentity } from '../runtimes/run-owner.js';
import {
  runTouchedArtifactPaths,
  validateChatProjectDeliverable,
  toJsonRecord,
  toProjectRecord,
  validateChatRunDeliverable,
  type ChatRun,
  type JsonRecord,
  type RunArtifactBaselines,
  type RunCreatedFallbackInput,
  type RunProjectKindInput,
  type RunRetryAnalyticsEvent,
  type ProjectMetadata,
  type ProjectRecord,
  type RunEventRecord,
  type SseClient,
} from '../runtimes/chat-run-records.js';

// Keep in sync with the web uploader's `looksLikeImage` (apps/web registry):
// omit-pin seeds must classify the same extensions as `image` so reload chips
// match the original staged attachment kind.
const SEEDED_USER_IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.bmp',
]);

type SqliteDb = Database.Database;
type ApiRequest = Request<Record<string, string>, unknown, JsonRecord>;
type ApiResponse = Response<unknown>;
type AgentCliEnv = Parameters<typeof agentCliEnvForAgent>[0];
type SeededCommentAttachment = ReturnType<typeof normalizeCommentAttachments>[number] & {
  slideIndex?: number;
};

// ---- Home overview (GET /api/runs/active) -------------------------------

/** How long a definite read answer for one member and project is reused. */
const ACTIVE_PROJECT_READ_CACHE_MS = 30_000;
const ACTIVE_PROJECT_READ_CACHE_MAX = 2_000;
/** An unanswered question older than this is not "in progress" any more. */
export const ACTIVE_AWAITING_INPUT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The awaiting-input scan is shared by every caller for this long. */
const ACTIVE_AWAITING_INPUT_CACHE_MS = 5_000;
/** At most this many project read checks run at once per request. */
const ACTIVE_PROJECT_READ_CONCURRENCY = 6;

/** The home overview's "who started it": never a credential, only names. */
function activeRunStarter(run: ChatRun): ActiveProjectRunStarter | null {
  const actor = run.actor;
  if (actor && actor.origin === 'principal') {
    return {
      hubUserId: actor.hubUserId,
      username: actor.username,
      ...(actor.displayName ? { displayName: actor.displayName } : {}),
    };
  }
  // A run read back after a restart keeps only the persisted id.
  if (typeof run.actorUserId === 'string' && run.actorUserId) return { hubUserId: run.actorUserId };
  return null;
}

/**
 * A response stand-in for asking a project authority "may this request read
 * it?" without letting a refusal answer the real request. Everything it is
 * told is dropped; `statusCode` keeps the refusal's status so the caller can
 * tell a definite "no" (403/404) from a transient failure (429/503).
 */
function discardingResponse(req: ApiRequest): ApiResponse & { statusCode: number } {
  const stub: Record<string, unknown> = { req, locals: {}, headersSent: false, statusCode: 200 };
  const chain = () => stub;
  stub.status = (code: number) => {
    stub.statusCode = code;
    return stub;
  };
  for (const method of ['json', 'send', 'set', 'setHeader', 'header', 'type', 'end']) stub[method] = chain;
  return stub as unknown as ApiResponse & { statusCode: number };
}

/** Map with a concurrency cap; results keep the input order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Deck annotations carry a zero-based `slideIndex` so reload/retry can flip the
 * preview via `queuedSlideNavTarget`. The prompt normalizer intentionally omits
 * it; re-attach from the raw request when seeding persisted messages.
 */
function seededSlideIndexFromRaw(raw: unknown): number | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const slideIndex = (raw as { slideIndex?: unknown }).slideIndex;
  if (typeof slideIndex !== 'number' || !Number.isFinite(slideIndex) || slideIndex < 0) {
    return undefined;
  }
  return Math.floor(slideIndex);
}

function withSeededSlideIndex(
  normalized: ReturnType<typeof normalizeCommentAttachments>,
  rawCommentAttachments: unknown[],
): SeededCommentAttachment[] {
  return normalized.map((item, index) => {
    const rawById = rawCommentAttachments.find(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        typeof (entry as { id?: unknown }).id === 'string' &&
        (entry as { id: string }).id === item.id,
    );
    const slideIndex = seededSlideIndexFromRaw(rawById ?? rawCommentAttachments[index]);
    return slideIndex === undefined ? item : { ...item, slideIndex };
  });
}

/**
 * Map ChatRunCreateRequest attachment fields onto the ChatMessage shape used by
 * upsertMessage / listMessages. Request `attachments` are project-relative
 * path strings; persisted messages store `{ path, name, kind, order }` so the
 * UI can reload chips and annotation context after a headless omit-pin seed.
 */
function seededAttachmentSize(projectRoot: string | null | undefined, attachmentPath: string): number | undefined {
  if (!projectRoot) return undefined;
  try {
    const absolute = path.resolve(projectRoot, attachmentPath);
    const relative = path.relative(path.resolve(projectRoot), absolute);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
    const stat = fs.statSync(absolute);
    return stat.isFile() ? stat.size : undefined;
  } catch {
    return undefined;
  }
}

function seededUserMessageAttachmentFields(meta: JsonRecord, projectRoot?: string | null): {
  attachments?: Array<{ path: string; name: string; kind: 'image' | 'file'; order: number }>;
  commentAttachments?: SeededCommentAttachment[];
} {
  const attachments = Array.isArray(meta.attachments)
    ? meta.attachments
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((attachmentPath, index) => {
          const name = path.basename(attachmentPath) || attachmentPath;
          const ext = path.extname(name).toLowerCase();
          const size = seededAttachmentSize(projectRoot, attachmentPath);
          return {
            path: attachmentPath,
            name,
            kind: SEEDED_USER_IMAGE_EXTS.has(ext) ? ('image' as const) : ('file' as const),
            ...(size === undefined ? {} : { size }),
            order: index,
          };
        })
    : [];
  const rawCommentAttachments = Array.isArray(meta.commentAttachments)
    ? meta.commentAttachments
    : [];
  const commentAttachments = withSeededSlideIndex(
    normalizeCommentAttachments(
      rawCommentAttachments as Parameters<typeof normalizeCommentAttachments>[0],
    ),
    rawCommentAttachments,
  );
  return {
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(commentAttachments.length > 0 ? { commentAttachments } : {}),
  };
}

/**
 * Map request/run turn metadata onto the ChatMessage fields the web client
 * writes via PUT /messages. ChatPane and ProjectView retry both re-read
 * sessionMode / runContext / appliedPluginSnapshot from the user message after
 * reload, so omit-pin seeds must persist the same columns.
 */
function seededUserMessageTurnMetadataFields(
  meta: JsonRecord,
  appliedPluginSnapshot?: AppliedPluginSnapshot | null,
): {
  sessionMode?: string;
  runContext?: Record<string, unknown>;
  appliedPluginSnapshot?: AppliedPluginSnapshot;
} {
  const runContext =
    meta.context && typeof meta.context === 'object' && !Array.isArray(meta.context)
      ? (meta.context as Record<string, unknown>)
      : undefined;
  return {
    ...(typeof meta.sessionMode === 'string' && meta.sessionMode
      ? { sessionMode: meta.sessionMode }
      : {}),
    ...(runContext ? { runContext } : {}),
    ...(appliedPluginSnapshot ? { appliedPluginSnapshot } : {}),
  };
}




interface RunCreateMeta extends InternalRunCreateInput, JsonRecord {
  projectId?: string;
  conversationId?: string;
  userMessageId?: string;
  assistantMessageId?: string;
  clientRequestId?: string;
  requestFingerprint?: string;
  strategyRolloutDecision?: OdNextRolloutDecision;
  agentId?: string;
  pluginId?: string;
  appliedPluginSnapshotId?: string;
  message?: string;
  currentPrompt?: string;
  projectMetadata?: ProjectMetadata;
  workspaceScope?: RunWorkspaceScope | null;
  odNextTaskInputSnapshot?: OdNextTaskInputSnapshotDescriptor | null;
  /** F11c §6: server-side BYOK — the hub profile the run resolves at start. Never the client's key. */
  byokProfileRef?: { id: string };
  /** P1: run with this credential (`explicit` route layer); only the caller's own credential is honoured by the hub. */
  credentialId?: string;
}

/**
 * Invariant: a conversation runs at most one design-system enrichment
 * ("AI Optimize") pass at a time.
 *
 * The enrichment turn is a hidden, seeded prompt that refines the SAME
 * registered design system in place, so two concurrent passes bill twice and
 * race on identical files. Incident 2026-07-28: one double-triggered UI
 * affordance created two enrichment runs 383 ms apart in one conversation and
 * both were billed. Ordinary chat turns are deliberately NOT gated here — the
 * web composer already queues them while the conversation is busy, and a
 * "send now" interrupt may legitimately overlap the run it is cancelling.
 *
 * Returns the non-terminal run that already owns the conversation's
 * enrichment pass, or null when the request may proceed.
 */
function activeRunBlockingDesignSystemEnrichment(
  runs: Pick<ChatRunService, 'list'>,
  input: {
    conversationId: unknown;
    analyticsHints: unknown;
    /** The optimistically created run for this request; it never blocks itself. */
    excludeRunId?: string | null;
  },
): ChatRun | null {
  const hints = input.analyticsHints;
  const isEnrichment =
    hints !== null
    && typeof hints === 'object'
    && !Array.isArray(hints)
    && (hints as Record<string, unknown>).dsEnrichment === true;
  if (!isEnrichment) return null;
  if (typeof input.conversationId !== 'string' || !input.conversationId) return null;
  const active = runs
    .list({ conversationId: input.conversationId, status: 'active' })
    .filter((run) => run.id !== input.excludeRunId);
  return active[0] ?? null;
}

interface RunListFilters {
  projectId?: unknown;
  conversationId?: unknown;
  status?: unknown;
}

interface ChatRunService {
  create(meta: RunCreateMeta): ChatRun;
  createOrReuse(meta: RunCreateMeta):
    | { kind: 'created'; run: ChatRun }
    | { kind: 'reused'; run: ChatRun }
    | { kind: 'conflict'; run: ChatRun };
  prepareRestart(run: ChatRun): ChatRun | null;
  get(id: string): ChatRun | null;
  findByPluginWorkflowId(pluginWorkflowId: string): ChatRun | null;
  list(filters: RunListFilters): ChatRun[];
  statusBody(run: ChatRun): ChatRunStatusResponse;
  stream(run: ChatRun, req: Request, res: Response): void;
  start(run: ChatRun, starter: () => Promise<unknown>): ChatRun;
  fail(run: ChatRun, code: string, message: string): void;
  wait(run: ChatRun): Promise<ChatRunStatusResponse>;
  cancel(
    run: ChatRun,
    origin?: NonNullable<ChatRunStatusResponse['cancelOrigin']>,
  ): Promise<ChatRunStatusResponse>;
  /**
   * B11 「引导对话」: deliver one more user message into the turn that is still
   * running. `runtimeAccepts` is the caller's `runtimeAcceptsMidTurnInput`
   * verdict for the run's agent def — the runs service owns no agent registry.
   */
  steer(
    run: ChatRun,
    text: string,
    runtimeAccepts: boolean,
  ):
    | { ok: true; backpressure: boolean }
    | { ok: false; refusal: RunSteeringRefusal };
  /** Undo an optimistically-created run (e.g. a failed ownership claim). */
  drop(run: ChatRun): void;
  /** Persist daemon-owned state assigned during an atomic claim hook. */
  persistState(run: ChatRun): void;
  isTerminal(status: ChatRunStatus): boolean;
  emit?(run: ChatRun, event: string, data: unknown): RunEventRecord;
  setAnalyticsRecovery?(run: ChatRun, recovery: {
    context: AnalyticsContext;
    properties: Record<string, unknown>;
    insertId: string;
  }): void;
  markAnalyticsCompleted?(run: ChatRun): void;
  setDeliverableValidation?(
    run: ChatRun,
    result: RunDeliverableValidationResult,
  ): void;
}

interface AnalyticsService {
  capture(input: {
    eventName: string;
    context: AnalyticsContext;
    appVersion: string;
    properties: Record<string, unknown>;
    insertId: string;
  }): void | Promise<void>;
}

interface RunRoutesDesignService {
  runs: ChatRunService;
  analytics: AnalyticsService;
  getAppVersion(): string;
}

/**
 * The Skill catalogue a run resolves user-selected Skills from. Same listing
 * the system-prompt composer reads, scoped through
 * `resolveSkillCatalogScope`, so a Skill admitted on one surface is
 * resolvable on the other.
 */
interface RunRoutesSkillCatalogService {
  listAllSkillLikeEntries: (options?: {
    workspaceId?: string | null;
    workspaceMemberId?: string | null;
  }) => Promise<readonly SkillInfo[]>;
  /**
   * Multi-user: the persisted staged Skill scope this run's actor may read
   * with (see `verifyStagedCatalogScopeForRun`). `undefined` = read the
   * persisted value as is (single-user). Must match the composer's answer.
   */
  verifyStagedSkillCatalogScope?: (input: {
    staged: unknown;
    workspaceBinding: SkillCatalogWorkspaceBinding | null | undefined;
    actor: RunActor | null;
  }) => Promise<SkillCatalogScope | null | undefined>;
}

interface ProjectFileEntry {
  name: string;
  artifactKind?: string | null;
  artifactManifest?: ArtifactManifest | JsonRecord | null;
}

interface SseResponse {
  send(event: string, data: unknown, id?: number): void;
  end(): void;
  cleanup?(): void;
}

class AutomaticOdNextPreparationError extends Error {
  readonly preparationCause: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'AutomaticOdNextPreparationError';
    this.preparationCause = cause;
  }
}

type SuccessfulRunSnapshotResolution = Omit<
  Extract<ResolveSnapshotResult, { ok: true }>,
  'created'
> & {
  created?: boolean;
  status?: number;
};

function removeProvisionalAutomaticSnapshot(
  db: SqliteDb,
  resolution: SuccessfulRunSnapshotResolution | null,
): boolean {
  if (
    resolution?.created !== true
    || resolution.snapshot.pluginId !== 'od-next-strategy'
  ) return false;
  const deleted = db.prepare(`
    DELETE FROM applied_plugin_snapshots
     WHERE id = ?
       AND plugin_id = 'od-next-strategy'
       AND run_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM projects
          WHERE applied_plugin_snapshot_id = applied_plugin_snapshots.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM conversations
          WHERE applied_plugin_snapshot_id = applied_plugin_snapshots.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM strategy_task_executions
          WHERE snapshot_id = applied_plugin_snapshots.id
       )
  `).run(resolution.snapshotId);
  return deleted.changes === 1;
}

function automaticOdNextFallbackDecision(
  decision: OdNextRolloutDecision,
  reasonCode: string,
): OdNextRolloutDecision {
  return {
    ...decision,
    decisionClass: 'observe',
    effectiveMode: 'observe',
    eligible: false,
    reasonCodes: [reasonCode, ...decision.reasonCodes.filter((reason) => reason !== reasonCode)],
    primaryReasonCode: reasonCode,
  };
}

export interface CapturedRunMutationAuthority {
  /** Fresh project write policy under the original principal; responds on denial. */
  authorize(run: ChatRun): Promise<boolean>;
  /**
   * The requester's GitLab Group access level the last successful
   * `authorize` read fresh from the Native Hub directory; null when unknown.
   */
  verifiedGitLabAccessLevel?(): number | null;
  /** Synchronous original-principal/binding check at the mutation boundary. */
  isCurrent(run: ChatRun): boolean;
}

export interface RegisterRunRoutesDeps {
  db: SqliteDb;
  /**
   * docs/next/agent-access.md: picks the agent a user-requested run uses
   * (`selectRunAgent`): an explicit request must be connected, a preference
   * falls back to a connected agent. Throws `AgentNotConnectedError` (424
   * AGENT_NOT_CONNECTED); returns null when nothing is known.
   */
  agentAccessGate?: (req: Request, input: { requested: string | null; explicit: boolean; preferred: string | null; projectId: string | null }) => Promise<string | null>;
  design: RunRoutesDesignService;
  resources: RunRoutesSkillCatalogService;
  http: {
    createSseResponse: (res: Response) => SseResponse;
    sendApiError: (
      res: Response,
      status: number,
      code: string,
      message: string,
      details?: Record<string, unknown>,
    ) => Response<unknown> | void;
  };
  paths: {
    BUNDLED_PLUGINS_DIR?: string;
    PROJECTS_DIR: string;
    RUNTIME_DATA_DIR: string;
  };
  agents: {
    detectAgents: (agentCliEnv?: Record<string, unknown>) => Promise<DetectedAgent[]>;
    getAgentDef: (agentId: string) => RuntimeAgentDef | null | undefined;
    /**
     * Run preferences: the runner a project / its workspace sets, used when the
     * request names none (`specs/current/run-preferences.md`). Absent = no team layers.
     */
    teamRunner?: (projectId: string) => string | null;
    /** The caller's personal default runner (multi-user hub settings), after the team layers. */
    personalRunner?: (req: Request) => Promise<string | null>;
  };
  chat: {
    startChatRun: (meta: RunCreateMeta, run: ChatRun) => Promise<unknown>;
    prepareOdNextInitialPromptBundle?: (input: {
      meta: RunCreateMeta;
      frozenSkillPackage: FrozenSkillPackageV1;
      taskInputSnapshot: OdNextTaskInputSnapshotDescriptor;
      actor?: RunActor | null;
    }) => Promise<{
      text: string;
    }>;
  };
  lifecycle: {
    isDaemonShuttingDown: () => boolean;
  };
  plugins: {
    detectSkillPluginCandidateOnRunSuccess: (
      db: SqliteDb,
      runs: ChatRunService,
      run: ChatRun,
      input: JsonRecord,
      projectRoot: string,
    ) => void;
    firePipelineForRun: (args: {
      run: ChatRun;
      snapshot: AppliedPluginSnapshot;
      runs: ChatRunService;
      db: SqliteDb;
    }) => void;
    loadPluginRegistryView: (options?: {
      workspaceId?: string | null;
      workspaceMemberId?: string | null;
    }) => Promise<Parameters<typeof resolvePluginSnapshot>[0]['registry']>;
    renderPluginBriefTemplate: (template: string, inputs?: Record<string, unknown>) => string;
    /**
     * Exact local catalogue lookup, the same one `/api/plugins/:id/apply-local`
     * and project create use. Run start re-resolves a project's example
     * binding through it instead of trusting the stored path.
     */
    getLocalPluginBySource?: (
      id: string,
      source: string,
    ) => Promise<ResolvedExamplePluginRecord | null>;
    /**
     * Fail-closed request-scoped plugin lookup. The catalog API and the run
     * API must use the same Workspace/member visibility rules; otherwise a
     * caller can bypass a hidden Personal plugin by posting its id directly
     * to /api/runs.
     */
    authorizePluginRequest?: (
      req: ApiRequest,
      res: ApiResponse,
      pluginId: string,
    ) => Promise<boolean>;
  };
  telemetry: {
    reportRunCompletionTelemetryFallback: (input: RunCreatedFallbackInput) => void;
    resolveRunProjectKindForAnalytics: (input: RunProjectKindInput) => string | null;
    runArtifactBaselines: RunArtifactBaselines;
    runRetryEventsForAnalytics: (events: RunEventRecord[]) => RunRetryAnalyticsEvent[];
  };
  messages: {
    pinAssistantMessageOnRunCreate: (
      db: SqliteDb,
      run: ChatRun,
      opts?: {
        status?: string;
        beforeFreshInsert?: () => void;
        beforeClaimCommit?: () => void;
        isRunActive?: (runId: string) => boolean;
      },
    ) => { ok: boolean; reason?: 'active' | 'scope' };
    reconcileAssistantMessageOnRunEnd: (
      db: SqliteDb,
      runs: ChatRunService,
      run: ChatRun,
    ) => void;
  };
  /**
   * Process-owned physical Run seam. The composition root supplies one shared
   * instance so non-HTTP coordinators can reuse the exact create/claim/start
   * path. Route-only fixtures may omit it and receive an equivalent local
   * instance around their injected run registry.
   */
  internalRuns?: InternalRunCreationService<RunCreateMeta, ChatRun>;
  /**
   * Workspace-identity gate for POST /api/runs and POST /api/chat — this
   * file's two "create a run" entry points. Until this fix both had ZERO
   * `enforceWorkspace*` coverage: unlike rename/delete/duplicate/writeFiles
   * and comments (all gated per spec 04 §10/§11), any caller who knew a
   * projectId could spawn an agent run against it — including a project
   * bound to a TEAM workspace — with no workspace identity headers at all.
   *
   * Borrows the SAME `enforceWorkspaceProjectMutation` instance
   * `routes/project/index.ts` builds via `createEnforceWorkspaceProjectMutation`
   * (cross-checked against the daemon's own last-known membership) rather
   * than re-deriving a second, possibly-drifting copy here — see
   * `routes/project/comments.ts` for the established borrow-the-project's-
   * gate pattern this mirrors.
   *
   * Optional, and a no-op when omitted, so fixtures that only exercise run
   * creation (most of this file's existing tests, which use plain
   * non-workspace-bound projects) keep compiling and behaving exactly as
   * before — an unbound project's runs were never gated either way, since
   * `enforceWorkspaceResourceMutation` itself passes a `row === null` lookup
   * straight through regardless of ctx.
   */
  enforceWorkspaceProjectMutation?: BoundWorkspaceResourceMutationGate;
  /** Fresh exact authority for run reads/cancel after resolving run.projectId. */
  authorizeProjectRequest?: AuthorizeProjectRequest;
  /** Native cancellation captures its exact authority before the first await. */
  captureRunMutationAuthority?: (
    req: ApiRequest,
    res: ApiResponse,
  ) => CapturedRunMutationAuthority | null;
  /**
   * Multi-user conversation ownership: only a conversation's owner may send,
   * steer or answer in it; cancel also admits the run's starter and a GitLab
   * Maintainer+. Absent = open (single-user / unit fixtures).
   */
  conversationOwnership?: ConversationOwnershipGate;
  /**
   * Is the requester a GitLab Maintainer+ on the project's repository (the
   * cancel escape hatch for stuck runs)? Absent = no.
   */
  projectMaintainerForRequest?: (req: ApiRequest, projectId: string) => Promise<boolean>;
  /**
   * Paired with `enforceWorkspaceProjectMutation` above: the SAME
   * `workspace_projects` binding lookups project's own mutation routes
   * already use, so a run's gate reads the identical row rename/delete/
   * duplicate/comments already check instead of a second query shape.
   */
  projectStore?: {
    // `db` is typed `any` here (matching `BoundWorkspaceResourceMutationGate`'s
    // own `db: unknown` seam) purely to sidestep strict-function-type
    // contravariance: the concrete `db.ts` implementations take `SqliteDb`,
    // and this field's value is threaded straight into
    // `enforceWorkspaceProjectMutation`'s matching `db: unknown` parameters.
    getWorkspaceProject: (
      db: any,
      workspaceId: string,
      projectId: string,
    ) => WorkspaceResourceAccessInput | null | undefined;
    getWorkspaceProjectByProjectId: (
      db: any,
      projectId: string,
    ) => (WorkspaceResourceAccessInput & { workspaceId?: string | null }) | null | undefined;
    ensureWorkspaceProject?: (
      db: any,
      input: Record<string, unknown>,
    ) => (WorkspaceResourceAccessInput & { workspaceId?: string | null }) | null | undefined;
  };
  /**
   * F11c §3.3: the run actor a request acts as. Multi-user: derived from the
   * request principal (null for service principals and bare bearers); local:
   * the machine owner's implicit hub login or null. Absent = local, no actor.
   */
  runActorForRequest?: (req: ApiRequest) => RunActor | null;
  /** `OD_MULTI_USER=1`: refuse client-held BYOK keys and require an actor. */
  multiUser?: boolean;
  /**
   * H3: resolves `designTemplate` at request time so a run that cannot find
   * its template page fails with 400 instead of generating without it.
   */
  loadDesignTemplatePage?: DesignTemplatePageLoader;
  /**
   * Document-first: the `designedFrom` record a `requirementsDoc: { mode: 'design' }`
   * run is given, taken when the run is created (the text it is designed from);
   * null when the asked version does not exist.
   */
  requirementsDesignedFromSnapshot?: (project: ProjectRecord, actor: RunActor | null, ref: ChatRequirementsDocRef) => Promise<{ record: PageDesignedFrom; draftTexts: Record<string, string> | null } | null>;
  /**
   * The requirement a request names, for the requester: the id itself when it exists (`main` always
   * does), the id it was renumbered to when the request predates a renumbering, else null — a run
   * never creates a requirement implicitly.
   */
  resolveRequirementId?: (project: ProjectRecord, actor: RunActor | null, reqId: string, opts: { since: number | null }) => Promise<string | null>;
  /** A requirement renumbering is moving files on the requester's line: no run starts there meanwhile. */
  requirementsRenumbering?: (project: ProjectRecord, actor: RunActor | null) => boolean;
}

const AGUI_NATIVE_EVENT_KINDS: ReadonlySet<OdNativeEvent['kind']> = new Set([
  'message_chunk',
  'tool_call',
  'state_update',
  'end',
  'run_started',
  'pipeline_stage_started',
  'pipeline_stage_completed',
  'genui_surface_request',
  'genui_surface_response',
  'genui_surface_timeout',
  'genui_state_synced',
]);

function toProjectFiles(value: unknown): ProjectFileEntry[] {
  return Array.isArray(value)
    ? value.filter((item): item is ProjectFileEntry =>
        Boolean(item && typeof item === 'object' && typeof (item as JsonRecord).name === 'string'),
      )
    : [];
}

// Intents the scenario-plugin fallback resolver is allowed to see. Mirrors the
// `ProjectMetadata['intent']` contract union so an unknown/legacy string in a
// stored project row never gets cast into the union.
const SCENARIO_PROJECT_INTENTS: readonly NonNullable<ContractProjectMetadata['intent']>[] = [
  'live-artifact',
  'web-clone',
  'document',
  'marketing',
  'hyperframes',
];

function toScenarioProjectIntent(value: unknown): ContractProjectMetadata['intent'] | undefined {
  return SCENARIO_PROJECT_INTENTS.find((intent) => intent === value);
}

function toScenarioProjectMetadata(
  metadata: ProjectMetadata,
): Pick<ContractProjectMetadata, 'kind' | 'intent'> | null {
  if (!metadata || typeof metadata.kind !== 'string') return null;
  const intent = toScenarioProjectIntent(metadata.intent);
  return {
    kind: metadata.kind as ContractProjectMetadata['kind'],
    ...(intent ? { intent } : {}),
  };
}

type DesignSystemSelectionSource = 'request' | 'plugin' | 'project' | 'app-default' | 'none';

function routeParamId(req: ApiRequest): string | null {
  return typeof req.params.id === 'string' && req.params.id.length > 0
    ? req.params.id
    : null;
}

function withoutSensitiveRunInput(body: JsonRecord): JsonRecord {
  const sanitized = { ...body };
  delete sanitized.byokProvider;
  delete sanitized.byokProfileId;
  delete sanitized.apiKey;
  // F11c §3.5: server-derived only; a body may not claim who it acts as.
  delete sanitized.actor;
  delete sanitized.actorUserId;
  delete sanitized.runtimeKey;
  // Workspace scope is a server-issued authorization fact, not a request option.
  delete sanitized.workspaceScope;
  delete sanitized.odNextTaskInputSnapshot;
  // Resolved by the daemon from `conversationReferences` after a read check.
  delete sanitized.conversationReferencesPrompt;
  // Design policy/targets are captured by the host at generation preparation.
  delete sanitized.designGenerationFacts;
  // External MCP servers were removed; an older client's run-scoped server
  // list (commands, env, headers) must not ride into run metadata.
  delete sanitized.toolBundle;
  return sanitized;
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as JsonRecord)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalJsonValue(nested)]),
    );
  }
  return value;
}

function semanticPluginSnapshot(
  snapshot: AppliedPluginSnapshot | null | undefined,
): Record<string, unknown> | null {
  if (!snapshot) return null;
  const {
    snapshotId: _snapshotId,
    appliedAt: _appliedAt,
    status: _status,
    ...semantic
  } = snapshot;
  return semantic;
}

function runRequestFingerprint(
  meta: RunCreateMeta,
  appliedPluginSnapshot?: AppliedPluginSnapshot | null,
): string {
  // Fingerprint the complete execution-shaping request, not a hand-picked
  // subset that silently aliases system prompts, attachments, context,
  // research or media defaults. Exclude only transport/recovery metadata,
  // analytics-only source hints and derived mutable rows. A freshly-created
  // snapshot id is deliberately excluded; its immutable semantic content is
  // included instead so a lost-response retry neither conflicts spuriously
  // nor ignores a real plugin upgrade.
  const logicalRequest = { ...meta } as JsonRecord;
  delete logicalRequest.clientRequestId;
  delete logicalRequest.requestFingerprint;
  delete logicalRequest.resume;
  delete logicalRequest.analyticsHints;
  delete logicalRequest.userMessageId;
  delete logicalRequest.unsavedMessageIds;
  delete logicalRequest.assistantMessageId;
  delete logicalRequest.projectMetadata;
  delete logicalRequest.appliedPluginSnapshotId;
  // An exact retry reuses the durable generation instead of preparing its
  // policy again. These host-derived facts are not client request identity.
  delete logicalRequest.designGenerationFacts;
  logicalRequest.appliedPluginSnapshot =
    semanticPluginSnapshot(appliedPluginSnapshot);
  return createHash('sha256')
    .update(JSON.stringify(canonicalJsonValue(logicalRequest)))
    .digest('hex');
}

const EXTERNAL_PLUGIN_ANALYTICS_KEYS = [
  'entrySurface',
  'hostProduct',
  'externalPluginId',
  'externalPluginVersion',
  'distributionMechanism',
  'publisherClass',
  'attributionQuality',
  'pluginWorkflowId',
  'logicalRequestDigest',
  'logicalRequestDigestVersion',
] as const;

function externalPluginAttributionMismatch(
  existing: Record<string, unknown> | null | undefined,
  incoming: unknown,
): boolean {
  const next =
    incoming && typeof incoming === 'object' && !Array.isArray(incoming)
      ? (incoming as Record<string, unknown>)
      : null;
  const existingIsPlugin =
    existing?.externalPluginId === OPEN_DESIGN_PLUGIN_ID;
  const nextIsPlugin = next?.externalPluginId === OPEN_DESIGN_PLUGIN_ID;
  if (!existingIsPlugin && !nextIsPlugin) return false;
  if (!existingIsPlugin || !nextIsPlugin) return true;
  return EXTERNAL_PLUGIN_ANALYTICS_KEYS.some(
    (key) => existing[key] !== next[key],
  );
}

function toOdNativeEvent(record: RunEventRecord): OdNativeEvent | null {
  if (!AGUI_NATIVE_EVENT_KINDS.has(record.event as OdNativeEvent['kind'])) return null;
  return { kind: record.event, ...toJsonRecord(record.data) } as OdNativeEvent;
}

export function sendStructuredRunCreateFailure(
  res: ApiResponse,
  sendApiError: RegisterRunRoutesDeps['http']['sendApiError'],
  error: unknown,
  requestId: string = randomUUID(),
): Response<unknown> | void {
  const rawCode = (error as NodeJS.ErrnoException)?.code;
  const code = typeof rawCode === 'string' && /^[A-Z0-9_]+$/.test(rawCode)
    ? rawCode
    : 'UNKNOWN';
  console.error(`[runs] preparation failed request=${requestId} code=${code}`);
  return sendApiError(
    res,
    500,
    'INTERNAL_ERROR',
    'Run preparation failed.',
    { requestId },
  );
}

export function registerRunCreateRoute(
  app: Express,
  handleRunCreate: (req: ApiRequest, res: ApiResponse) => Promise<unknown>,
  sendApiError: RegisterRunRoutesDeps['http']['sendApiError'],
): void {
  app.post('/api/runs', async (req: ApiRequest, res: ApiResponse) => {
    try {
      return await handleRunCreate(req, res);
    } catch (error) {
      if (res.headersSent) throw error;
      return sendStructuredRunCreateFailure(res, sendApiError, error);
    }
  });
}

export function registerRunRoutes(app: Express, ctx: RegisterRunRoutesDeps) {
  const { db, design } = ctx;
  const { createSseResponse, sendApiError } = ctx.http;
  const { BUNDLED_PLUGINS_DIR, PROJECTS_DIR, RUNTIME_DATA_DIR } = ctx.paths;
  const taskInputSnapshotsRoot = path.join(RUNTIME_DATA_DIR, 'od-next-task-inputs');
  const { detectAgents, getAgentDef } = ctx.agents;
  const { startChatRun } = ctx.chat;
  const prepareOdNextInitialPromptBundle = ctx.chat.prepareOdNextInitialPromptBundle
    ?? (async () => {
      throw new Error('OD Next Prompt Bundle preparation service is unavailable.');
    });
  const {
    detectSkillPluginCandidateOnRunSuccess,
    firePipelineForRun,
    loadPluginRegistryView,
    renderPluginBriefTemplate,
  } = ctx.plugins;
  const {
    reportRunCompletionTelemetryFallback,
    resolveRunProjectKindForAnalytics,
    runArtifactBaselines,
    runRetryEventsForAnalytics,
  } = ctx.telemetry;
  const {
    pinAssistantMessageOnRunCreate,
    reconcileAssistantMessageOnRunEnd,
  } = ctx.messages;
  const internalRuns = ctx.internalRuns ?? createInternalRunCreationService({
    runs: design.runs,
    claimAssistantMessage: (run, options) =>
      pinAssistantMessageOnRunCreate(db, run, options),
    analyticsLifecycle: createRunAnalyticsLifecycle({
      db,
      design,
      paths: { PROJECTS_DIR, RUNTIME_DATA_DIR },
      agents: { detectAgents },
      telemetry: ctx.telemetry,
    }),
  });
  const multiUser = ctx.multiUser === true;
  const conversationOwnership = ctx.conversationOwnership ?? OPEN_CONVERSATION_OWNERSHIP_GATE;
  /**
   * The conversation a headless / MCP run (no `conversationId`) lands in.
   * Single-user: the project's earliest conversation, as before. Multi-user:
   * the requester's own earliest conversation, or a new one of theirs — never a
   * teammate's, which they may not write.
   */
  const defaultRunConversationFor = (req: ApiRequest, projectId: string): { id: string } | null => {
    const requester = conversationOwnership.requester(req);
    if (!requester) return getFirstProjectConversation(db, projectId);
    const mine = getFirstProjectConversationOwnedBy(db, projectId, requester.userId);
    if (mine) return mine;
    const now = Date.now();
    return insertConversation(db, {
      id: randomUUID(), projectId, title: null, createdAt: now, updatedAt: now,
      ownerUserId: requester.userId, ownerName: requester.name,
    });
  };
  /**
   * 引用: resolve `conversationReferences` into the block the agent receives.
   * Each referenced project passes the same read gate as listing its
   * messages. Returns null after replying (refused / invalid).
   */
  const conversationReferencesPromptFor = async (req: ApiRequest, res: ApiResponse, raw: unknown): Promise<string | null> => {
    const resolved = await resolveConversationReferences({
      db,
      raw,
      requesterId: conversationOwnership.requester(req)?.userId ?? null,
      authorizeRead: async (projectId) => {
        if (!ctx.authorizeProjectRequest) return 'allowed';
        // Probe the read gate without letting it answer: a denial must look
        // like a missing conversation (see the resolver).
        const probe = {
          req, statusCode: 200, headersSent: false,
          status(code: number) { this.statusCode = code; return this; },
          json() { return this; }, send() { return this; }, end() { return this; },
          setHeader() { return this; }, set() { return this; }, once() { return this; },
        };
        const allowed = await ctx.authorizeProjectRequest(req, probe as unknown as ApiResponse, projectId, { mode: 'read' });
        if (allowed) return 'allowed';
        return probe.statusCode >= 500 ? 'unavailable' : 'denied';
      },
    });
    if (resolved.ok) return resolved.prompt;
    sendApiError(res, resolved.status, resolved.code as ApiErrorCode, resolved.message);
    return null;
  };
  const runActorForRequest = ctx.runActorForRequest ?? (() => null);
  /**
   * F11c §3.3 — derive the run actor for a create/resume request, or answer
   * the 403 that explains why none exists. Returns `undefined` after replying.
   */
  // H3 — `designTemplate` must name a template page the requester's design
  // system actually has. Returns true when a 400 was sent.
  const rejectUnresolvableDesignTemplate = async (
    res: ApiResponse,
    body: JsonRecord,
    project: ProjectRecord | null,
    actor: RunActor | null,
  ): Promise<boolean> => {
    const requested = body.designTemplate;
    if (!requested || typeof requested !== 'object' || Array.isArray(requested)) return false;
    const templateId = typeof (requested as JsonRecord).templateId === 'string' ? String((requested as JsonRecord).templateId).trim() : '';
    if (!templateId) {
      sendApiError(res, 400, 'VALIDATION_FAILED', 'designTemplate.templateId is required');
      return true;
    }
    if (!ctx.loadDesignTemplatePage) return false;
    const requestedDs = typeof (requested as JsonRecord).designSystemId === 'string' ? String((requested as JsonRecord).designSystemId).trim() : '';
    const designSystemId = requestedDs
      || (typeof body.designSystemId === 'string' && body.designSystemId.trim())
      || (typeof project?.designSystemId === 'string' && project.designSystemId)
      || '';
    if (!designSystemId) {
      sendApiError(res, 400, 'VALIDATION_FAILED', 'a template page needs a design system: choose one for the project or pass designTemplate.designSystemId', { details: { reason: 'no_design_system', templateId } });
      return true;
    }
    const detail = await ctx.loadDesignTemplatePage(designSystemId, templateId, project, actor).catch(() => null);
    if (!detail) {
      sendApiError(res, 400, 'VALIDATION_FAILED', `the design system has no template page "${templateId}"`, { details: { reason: 'not_found', templateId, designSystemId } });
      return true;
    }
    return false;
  };

  /**
   * Document-first — validates `requirementsDoc` and fixes what a design run is
   * designed from. `requirementsDesignedFrom` is always the daemon's own value
   * (a request cannot supply it). An answer to an open question continues a task
   * whose prompt is already frozen, so a NEW requirements action there would be
   * silently dropped: refused instead. Returns false after replying.
   */
  const applyRequirementsDocMeta = async (res: ApiResponse, meta: JsonRecord, project: ProjectRecord | null, actor: RunActor | null, continuesTask: boolean): Promise<boolean> => {
    delete meta.requirementsDesignedFrom;
    delete meta.requirementsDraftText;
    // Every run, requirements or not: a renumbering moving files on this line finishes first.
    if (project && ctx.requirementsRenumbering?.(project, actor)) {
      sendApiError(res, 409, 'REQ_REID_IN_PROGRESS', 'a requirement is being renumbered on your work; try again in a moment', { retryable: true });
      return false;
    }
    if (meta.requirementsDoc === undefined || meta.requirementsDoc === null) { delete meta.requirementsDoc; return true; }
    const ref = parseChatRequirementsDocRef(meta.requirementsDoc);
    if (!ref) { sendApiError(res, 400, 'VALIDATION_FAILED', 'requirementsDoc must be { mode: "author" | "sync-from-pages", reqId? } or { mode: "design", reqId?, version: <n> | "draft", sections?, also? } with valid requirement ids'); return false; }
    if (!project) { sendApiError(res, 400, 'VALIDATION_FAILED', 'requirementsDoc needs a project'); return false; }
    if (continuesTask) { sendApiError(res, 409, 'REQ_DOC_CONTINUATION', 'this message answers an open question of a running task; send the requirements action as its own message'); return false; }
    if (ctx.resolveRequirementId) {
      // A conversation that started before a renumbering meant the requirement that was renumbered.
      const conversation = typeof meta.conversationId === 'string' && meta.conversationId ? getConversation(db, meta.conversationId) : null;
      const since = conversation && typeof conversation.createdAt === 'number' ? conversation.createdAt : null;
      const resolve = async (reqId: string): Promise<string | false> => {
        const resolved = await ctx.resolveRequirementId!(project, actor, reqId, { since }).catch(() => null);
        if (resolved) return resolved;
        sendApiError(res, 404, 'REQ_NOT_FOUND', `requirement ${reqId} does not exist; create it first (POST /api/projects/:id/requirements)`);
        return false;
      };
      const first = await resolve(ref.reqId ?? 'main');
      if (first === false) return false;
      ref.reqId = first;
      if (ref.mode === 'design' && ref.also) {
        for (const target of ref.also) {
          const resolved = await resolve(target.reqId);
          if (resolved === false) return false;
          target.reqId = resolved;
        }
      }
    }
    meta.requirementsDoc = ref;
    if (ref.mode === 'design' && ctx.requirementsDesignedFromSnapshot) {
      const snapshot = await ctx.requirementsDesignedFromSnapshot(project, actor, ref).catch(() => null);
      if (!snapshot) { sendApiError(res, 400, 'REQ_VERSION_NOT_FOUND', 'a requested requirements version does not exist (or a requested draft is empty)', { details: { targets: requirementsDesignTargets(ref) } }); return false; }
      meta.requirementsDesignedFrom = snapshot.record;
      // Drafts are given to the prompt as captured here, so the model sees exactly what `designedFrom` hashes.
      if (snapshot.draftTexts !== null) meta.requirementsDraftText = snapshot.draftTexts;
    }
    return true;
  };

  const deriveRunActor = (req: ApiRequest, res: ApiResponse): RunActor | null | undefined => {
    const actor = runActorForRequest(req);
    if (actor !== null || !multiUser) return actor;
    const principal = requestPrincipal(req);
    if (principal.kind === 'user') {
      sendApiError(res, 403, 'RUNTIME_KEY_REQUIRED', 'this credential cannot start runs; sign in through the browser to obtain a runtime key');
      return undefined;
    }
    sendApiError(res, 403, 'RUN_ACTOR_REQUIRED', 'a signed-in user principal is required to start a run');
    return undefined;
  };
  const replyRunActorPreparationError = (res: ApiResponse, error: unknown): boolean => {
    if (!(error instanceof RunActorMismatchError || error instanceof RunActorRequiredError)) return false;
    sendApiError(res, 403, error.code, error.message);
    return true;
  };
  /**
   * F11c §6 — server-side BYOK. On a multi-user daemon a client-held key is
   * refused; a hub profile ref is resolved at run start and feeds memory
   * extraction only (agent runs use a custom-provider credential instead).
   * Returns `undefined` after replying, else the meta fields to merge.
   */
  /**
   * The agent this user-requested run uses, or `undefined` after replying 424
   * AGENT_NOT_CONNECTED. Every user-requested run start goes through here (the
   * daemon-started document / page-state / combine runs use the same rule).
   */
  const gateRunAgent = async (
    req: Request,
    res: ApiResponse,
    input: { requested: string | null; explicit: boolean; preferred: string | null; projectId: string | null },
  ): Promise<string | null | undefined> => {
    if (!ctx.agentAccessGate) return input.requested ?? input.preferred;
    try {
      return await ctx.agentAccessGate(req, input);
    } catch (error) {
      if (error instanceof AgentNotConnectedError) {
        sendApiError(res, error.status, error.code, error.message, { details: { ...error.details } });
        return undefined;
      }
      // A lookup failure never blocks a run.
      return input.requested ?? input.preferred;
    }
  };
  /**
   * A clarification answer resumes the asking agent's own session (the task is
   * locked to that agent), so it cannot move to another agent. When that agent
   * is no longer shipped the answer is refused with a clear message instead of
   * a run that fails on an unknown agent; a new message starts a new task on a
   * connected agent.
   */
  const refuseRemovedClarificationAgent = (res: ApiResponse, agentId: string) => {
    sendApiError(res, 409, 'AGENT_UNAVAILABLE', `the agent that asked this question (${agentId}) is no longer available; send a new message to continue with Codex, Claude or Cursor`, { details: { agent: agentId } });
  };
  const byokMetaForRequest = (requestBody: JsonRecord, effectiveAgentId: string | null | undefined, res: ApiResponse): Partial<RunCreateMeta> | undefined => {
    const provider = requestBody.byokProvider;
    if (multiUser && provider && typeof provider === 'object' && typeof (provider as JsonRecord).apiKey === 'string' && ((provider as JsonRecord).apiKey as string).trim()) {
      sendApiError(res, 400, 'BYOK_CLIENT_KEY_REFUSED', 'client-held provider keys are refused on a multi-user daemon; select a BYOK profile from your account settings');
      return undefined;
    }
    const profileId = requestBody.byokProfileId;
    if (multiUser && profileId !== undefined) {
      if (typeof profileId !== 'string' || !BYOK_PROFILE_ID_PATTERN.test(profileId)) {
        sendApiError(res, 400, 'VALIDATION_FAILED', 'byokProfileId must match ' + BYOK_PROFILE_ID_PATTERN.source);
        return undefined;
      }
      return { byokProfileRef: { id: profileId } };
    }
    if (!multiUser && typeof profileId === 'string' && profileId) {
      if (!BYOK_PROFILE_ID_PATTERN.test(profileId)) {
        sendApiError(res, 400, 'VALIDATION_FAILED', 'byokProfileId must match ' + BYOK_PROFILE_ID_PATTERN.source);
        return undefined;
      }
      return { byokProfileRef: { id: profileId } };
    }
    return {};
  };
  const runMatchesTaskImmutableOwner = (
    run: ChatRun,
    task: StrategyTaskExecutionRecord,
  ): boolean => Boolean(
    run.odNextTaskInputSnapshot
    && run.odNextTaskInputSnapshot.taskExecutionId === task.taskExecutionId
    && run.odNextTaskInputSnapshot.manifestSha256
      === task.frozenInputIdentity.taskInputManifestSha256
    && run.projectId === task.projectId
    && run.conversationId === task.conversationId
    && run.agentId === task.selectedAgentId
  );
  const strategyTaskForRun = (
    run: ChatRun,
    allowLegacyReadProjection = false,
  ): StrategyTaskExecutionRecord | null => {
    const task = getStrategyTaskExecutionByRunId(db, run.id);
    if (!task && run.odNextTaskInputSnapshot) {
      throw new InvalidStrategyTaskRecordError(
        'OD Next Run retains an immutable input owner but has no persisted task mapping.',
      );
    }
    if (
      task
      && (
        !runMatchesTaskImmutableOwner(run, task)
        || (
          run.appliedPluginSnapshotId !== task.snapshotId
          && !(allowLegacyReadProjection && isLegacyHydratedRunWithoutAppliedSnapshot(run))
        )
      )
    ) {
      throw new InvalidStrategyTaskRecordError(
        'OD Next Run and immutable input owner do not match the persisted task scope.',
      );
    }
    return task;
  };
  const statusWithStrategyTask = (run: ChatRun): ChatRunStatusResponse => {
    let projectedSnapshotId: string | undefined;
    try {
      const strategyTask = strategyTaskForRun(run, true);
      const projection = strategyTask ? projectStrategyTask(strategyTask, run.id) : null;
      if (projection) run.strategyTask = projection;
      if (strategyTask && isLegacyHydratedRunWithoutAppliedSnapshot(run)) {
        projectedSnapshotId = strategyTask.snapshotId;
      }
    } catch (error) {
      if (
        !(error instanceof InvalidFrozenSkillPackageError)
        && !(error instanceof InvalidStrategyTaskRecordError)
      ) throw error;
      delete run.strategyTask;
      if (!['succeeded', 'failed', 'canceled'].includes(run.status)) {
        design.runs.fail(
          run,
          error instanceof InvalidFrozenSkillPackageError
            ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
            : 'OD_NEXT_TASK_STATE_INVALID',
          error.message,
        );
      }
    }
    const status = design.runs.statusBody(run);
    // A read can derive display identity from the validated task, but must not
    // stamp the source Run and bypass clarification's linked-snapshot witness.
    return projectedSnapshotId
      ? { ...status, appliedPluginSnapshotId: projectedSnapshotId }
      : status;
  };

  /**
   * The presentation-side deliverable answer, resolved only when a strategy
   * task settled `blocked`.
   *
   * A blocked verdict says the protocol could not record the step. It does NOT
   * say the user lost anything, and those two got conflated because one
   * predicate answered both: `deliverableValid` asks "did THIS run write it",
   * which is `false` for the most ordinary shape of the failure — a turn that
   * checks already-finished work and correctly changes nothing. The client
   * needs the other answer to decide whether a refusal is worth a red card.
   *
   * Fails open to `{}` rather than throwing: a project scan that cannot run
   * must not take the whole status read down with it, and an absent field
   * leaves the client on its previous behaviour.
   */
  const projectDeliverableForBlockedStrategyTask = async (
    run: ChatRun,
    status: ChatRunStatusResponse,
  ): Promise<Partial<ChatRunStatusResponse>> => {
    if (status.strategyTask?.terminal !== true) return {};
    if (status.strategyTask.outcome !== 'blocked') return {};
    try {
      const resolved = await validateChatProjectDeliverable({
        db,
        projectsRoot: PROJECTS_DIR,
        run,
      });
      const validation = projectDeliverableValidation(resolved.validation);
      // The moment a red card is about to be withheld over a finished
      // deliverable. Logged server-side so it lands in the daemon log and the
      // diagnostics export: suppressing a failure the user cannot act on is
      // right, suppressing it invisibly is not.
      console.info('[od-next-task] blocked task deliverable probe', {
        runId: run.id,
        projectId: run.projectId ?? null,
        reasonCodes: status.strategyTask?.blockedContext?.reasonCodes ?? [],
        projectDeliverableValid: resolved.valid,
        projectDeliverableValidation: resolved.validation,
        ...(resolved.entryFile ? { entryFile: resolved.entryFile } : {}),
      });
      return {
        projectDeliverableValid: resolved.valid,
        ...(validation ? { projectDeliverableValidation: validation } : {}),
      };
    } catch (error) {
      console.warn('[od-next-task] project deliverable probe failed', {
        runId: run.id,
        reason: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  };
  type ClarificationContinuation = {
    task: StrategyTaskExecutionRecord;
    sourceRunId: string;
    taskRunIndex: number;
    answer: string;
    retry: boolean;
    snapshot: AppliedPluginSnapshot;
  };

  type ClarificationResolution =
    | { kind: 'ordinary' }
    | { kind: 'error'; status: number; code: string; message: string }
    | { kind: 'continuation'; value: ClarificationContinuation };

  /**
   * A source Run restored from durable state may miss its applied snapshot
   * id: `durableRunState` historically never serialized the field, so any
   * daemon restart dropped it while the task record kept its locked snapshot.
   * The `applied_plugin_snapshots` row keeps `run_id` FK-linked to the source
   * Run across restarts; that link is the ownership witness authorizing this
   * one-time backfill. A Run whose field is set must never be touched — the
   * caller treats it as a genuine mismatch.
   */
  function recoverSourceRunSnapshotId(
    task: StrategyTaskExecutionRecord,
    sourceRun: ChatRun,
  ): boolean {
    if (sourceRun.appliedPluginSnapshotId) return false;
    const linkedSnapshot = db
      .prepare(
        `SELECT id FROM applied_plugin_snapshots
          WHERE id = ? AND run_id = ? AND project_id = ?`,
      )
      .get(task.snapshotId, sourceRun.id, task.projectId);
    if (!linkedSnapshot) return false;
    sourceRun.appliedPluginSnapshotId = task.snapshotId;
    design.runs.persistState(sourceRun);
    return true;
  }

  /**
   * Resolve only an explicit daemon-issued task handle. Conversation order is
   * never an ownership signal: an ordinary follow-up in a conversation that
   * happens to contain an awaiting strategy task must stay an ordinary Run.
   */
  function resolveClarificationContinuation(
    requestBody: JsonRecord,
  ): ClarificationResolution {
    if (requestBody.taskExecutionId === undefined) return { kind: 'ordinary' };
    if (
      typeof requestBody.taskExecutionId !== 'string'
      || !requestBody.taskExecutionId.trim()
      || !isSafeId(requestBody.taskExecutionId)
    ) {
      return {
        kind: 'error',
        status: 400,
        code: 'BAD_REQUEST',
        message: 'taskExecutionId must be a non-empty safe id',
      };
    }
    const task = getStrategyTaskExecution(db, requestBody.taskExecutionId);
    if (!task) {
      return {
        kind: 'error',
        status: 404,
        code: 'STRATEGY_TASK_NOT_FOUND',
        message: 'strategy task execution not found',
      };
    }
    if (
      requestBody.projectId !== task.projectId
      || requestBody.conversationId !== task.conversationId
    ) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_SCOPE_MISMATCH',
        message: 'strategy continuation must use the task\'s locked project and conversation',
      };
    }
    if (
      typeof requestBody.agentId === 'string'
      && requestBody.agentId
      && requestBody.agentId !== task.selectedAgentId
    ) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_AGENT_MISMATCH',
        message: 'strategy continuation must use the task\'s locked agent',
      };
    }
    if (
      typeof requestBody.appliedPluginSnapshotId === 'string'
      && requestBody.appliedPluginSnapshotId
      && requestBody.appliedPluginSnapshotId !== task.snapshotId
    ) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_SNAPSHOT_MISMATCH',
        message: 'strategy continuation must use the task\'s locked snapshot',
      };
    }
    if (
      typeof requestBody.pluginId === 'string'
      && requestBody.pluginId
      && requestBody.pluginId !== task.strategyId
    ) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_PLUGIN_MISMATCH',
        message: 'strategy continuation must use the task\'s locked strategy',
      };
    }
    const snapshot = getSnapshot(db, task.snapshotId);
    if (
      !snapshot
      || snapshot.pluginId !== task.strategyId
      || snapshot.strategy?.id !== task.strategyId
      || snapshot.strategy.version !== task.strategyVersion
      || snapshot.strategy.packageHash !== task.strategyPackageHash
    ) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_SNAPSHOT_INVALID',
        message: 'strategy task snapshot identity is unavailable or has drifted',
      };
    }
    const answer = typeof requestBody.currentPrompt === 'string'
      ? requestBody.currentPrompt
      : typeof requestBody.message === 'string'
        ? requestBody.message
        : '';
    if (!answer.trim()) {
      return {
        kind: 'error',
        status: 400,
        code: 'STRATEGY_CLARIFICATION_ANSWER_MISSING',
        message: 'clarification continuation requires a non-empty answer',
      };
    }
    const existingClientRun =
      typeof requestBody.clientRequestId === 'string' && requestBody.clientRequestId
        ? design.runs.list({
            projectId: task.projectId,
            conversationId: task.conversationId,
          }).find((candidate) => candidate.clientRequestId === requestBody.clientRequestId) ?? null
        : null;
    const existingMapping = existingClientRun
      ? task.runs.find((mapping) => mapping.runId === existingClientRun.id)
      : undefined;
    const exactRetry = Boolean(
      existingClientRun
      && existingMapping?.inputStage === 'clarification'
      && task.latestRunId === existingClientRun.id
      && task.activeRunId === existingClientRun.id
      && task.outcome === 'running',
    );
    if (existingClientRun && !exactRetry) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_RETRY_MISMATCH',
        message: 'clientRequestId is not bound to this task clarification',
      };
    }
    if (exactRetry && existingMapping) {
      return {
        kind: 'continuation',
        value: {
          task,
          sourceRunId: existingMapping.sourceRunId!,
          taskRunIndex: existingMapping.taskRunIndex,
          answer,
          retry: true,
          snapshot,
        },
      };
    }
    const latestMapping = task.runs.at(-1);
    if (
      task.route !== 'full_plan'
      || task.inputStage !== 'request'
      || task.outcome !== 'clarification_required'
      || task.activeRunId !== null
      || task.terminalRunId !== null
      || task.clarificationCount !== 0
      || !latestMapping
      || latestMapping.runId !== task.latestRunId
      || latestMapping.inputStage !== 'request'
    ) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_STATE_MISMATCH',
        message: 'strategy task is not awaiting its first clarification answer',
      };
    }
    const sourceRun = design.runs.get(task.latestRunId);
    if (
      !sourceRun
      || sourceRun.status !== 'succeeded'
      || sourceRun.projectId !== task.projectId
      || sourceRun.conversationId !== task.conversationId
      || sourceRun.agentId !== task.selectedAgentId
    ) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_SOURCE_RUN_INVALID',
        message: 'strategy clarification source Run is unavailable or does not match the locked task',
      };
    }
    if (
      sourceRun.appliedPluginSnapshotId !== task.snapshotId
      && !recoverSourceRunSnapshotId(task, sourceRun)
    ) {
      return {
        kind: 'error',
        status: 409,
        code: 'STRATEGY_TASK_SOURCE_RUN_INVALID',
        message: 'strategy clarification source Run is unavailable or does not match the locked task',
      };
    }
    return {
      kind: 'continuation',
      value: {
        task,
        sourceRunId: task.latestRunId,
        taskRunIndex: latestMapping.taskRunIndex + 1,
        answer,
        retry: false,
        snapshot,
      },
    };
  }

  function applyClarificationContinuationMeta(
    meta: RunCreateMeta,
    continuation: ClarificationContinuation,
  ): void {
    const { task, answer, sourceRunId, taskRunIndex } = continuation;
    // 引用 on an answer: a clarification turn is the stage text alone (no run
    // context), so the referenced conversations travel with the answer itself.
    const references = typeof meta.conversationReferencesPrompt === 'string' ? meta.conversationReferencesPrompt.trim() : '';
    const instruction = composeOdNextStrategyContinuationV2({
      stage: 'clarification',
      nativeSessionResume: true,
      taskExecutionId: task.taskExecutionId,
      taskRunIndex,
      executionIntent: task.executionIntent ?? 'produce',
      answer: references ? `${answer}\n\n${references}` : answer,
    });
    meta.taskExecutionId = task.taskExecutionId;
    meta.agentId = task.selectedAgentId;
    meta.appliedPluginSnapshotId = task.snapshotId;
    meta.pluginId = task.strategyId;
    meta.message = instruction;
    meta.currentPrompt = instruction;
    meta.titleGeneration = undefined;
    meta.analyticsHints = {
      ...(meta.analyticsHints && typeof meta.analyticsHints === 'object'
        ? meta.analyticsHints
        : {}),
      taskExecutionId: task.taskExecutionId,
      initialRunId: task.initialRunId,
      sourceRunId,
      taskRunIndex,
    };
    // A continuation is a second physical Run of the same logical task, and the
    // rollout is only evaluated on the branch that resolves a project — which
    // this path skips. Without inheriting, every answered clarification would
    // report no harness at all, quietly dropping the OD Next runs that asked a
    // question from the comparison the dimension exists for.
    //
    // Inherited from the source Run rather than re-read from settings on
    // purpose: the user may have flipped the switch while the question was on
    // screen, and this Run belongs to the decision its task started under.
    // `resolveClarificationContinuation` already verified that source against
    // the locked task, so it is the trustworthy copy.
    const sourceDecision = design.runs.get(sourceRunId)?.strategyRolloutDecision;
    if (sourceDecision) meta.strategyRolloutDecision = sourceDecision;
  }

  /** Authorize every bound run mutation before plugin or snapshot resolution. */
  async function authorizeRunProjectBeforePluginResolution(
    req: ApiRequest,
    res: ApiResponse,
    projectId: string,
  ): Promise<{ ok: true; authorizedBoundMutation: boolean } | { ok: false }> {
    if (!ctx.projectStore || !ctx.authorizeProjectRequest) {
      return { ok: true, authorizedBoundMutation: false };
    }
    const binding = ctx.projectStore.getWorkspaceProjectByProjectId(db, projectId);
    if (!binding) return { ok: true, authorizedBoundMutation: false };

    const requestContext = workspaceResourceContextFromRequest(req);
    const mustAuthorize = binding.visibility === 'team' || requestContext !== null;
    if (!mustAuthorize) {
      // Headerless local CLI/BYOK calls keep the legacy Personal-project path.
      return { ok: true, authorizedBoundMutation: false };
    }
    if (!await ctx.authorizeProjectRequest(
      req,
      res,
      projectId,
      { mode: 'write', capability: 'writeFiles' },
    )) {
      return { ok: false };
    }
    return { ok: true, authorizedBoundMutation: true };
  }

  function requestedSnapshotBelongsToProject(
    res: ApiResponse,
    projectId: string,
    snapshotId: unknown,
  ): boolean {
    if (typeof snapshotId !== 'string' || snapshotId.trim().length === 0) {
      return true;
    }
    const normalizedSnapshotId = snapshotId.trim();
    const row = db
      .prepare('SELECT project_id AS projectId FROM applied_plugin_snapshots WHERE id = ?')
      .get(normalizedSnapshotId) as { projectId?: unknown } | undefined;
    if (row?.projectId === projectId) return true;
    sendApiError(
      res,
      404,
      'snapshot-not-found',
      `Applied plugin snapshot ${normalizedSnapshotId} not found`,
    );
    return false;
  }

  /** Pin a run to its persisted project binding. */
  async function prepareRunWorkspaceScope(
    req: ApiRequest,
    res: ApiResponse,
    projectId: string,
    _agentId: unknown,
    authorizedBoundMutation = false,
  ): Promise<
    | { ok: true; workspaceScope: RunWorkspaceScope | null }
    | { ok: false }
  > {
    if (!ctx.projectStore) return { ok: true, workspaceScope: null };
    const binding = ctx.projectStore.getWorkspaceProjectByProjectId(db, projectId);
    const requestContext = workspaceResourceContextFromRequest(req);
    if (binding) {
      // A shared Team project is a single-writer resource. Execution still uses
      // the persisted Workspace binding below, but starting an agent can write
      // project files and conversation state, so the caller must separately
      // prove project-owner mutation standing. Explicitly scoped Personal
      // requests use the same exact creator gate before plugin/snapshot
      // resolution; only headerless local Personal callers keep legacy access.
      if (
        binding.visibility === 'team'
        && !authorizedBoundMutation
        && ctx.authorizeProjectRequest
        && !await ctx.authorizeProjectRequest(
          req,
          res,
          projectId,
          { mode: 'write', capability: 'writeFiles' },
        )
      ) {
        return { ok: false };
      }
      const workspaceScope = pinRunWorkspaceScopeForProject(db, projectId);
      if (!workspaceScope || workspaceScope.workspaceId !== binding.workspaceId) {
        sendApiError(
          res,
          409,
          'WORKSPACE_SCOPE_CONFLICT',
          'the project Workspace binding changed before the run could be pinned',
        );
        return { ok: false };
      }
      if (requestContext === null) return { ok: true, workspaceScope };
      if (requestContext === 'missing') {
        sendApiError(
          res,
          400,
          'WORKSPACE_CONTEXT_INCOMPLETE',
          'both workspace and member identity are required',
        );
        return { ok: false };
      }
      if (requestContext.workspaceId !== binding.workspaceId) {
        sendApiError(
          res,
          403,
          'WORKSPACE_PROJECT_PERMISSION_DENIED',
          'run workspace does not match the persisted project workspace',
        );
        return { ok: false };
      }
      return { ok: true, workspaceScope };
    }

    return { ok: true, workspaceScope: null };
  }

  function mayReadRun(req: ApiRequest, run: ChatRun): boolean {
    if (!isWorkbenchRequirementConversation(run.conversationId)) return true;
    const conversation = getConversation(db, run.conversationId);
    return Boolean(conversation && mayReadWorkbenchConversation(conversation, conversationOwnership.requester(req)?.userId ?? null));
  }

  async function authorizeRunProject(
    req: ApiRequest,
    res: ApiResponse,
    run: ChatRun,
    options: { mode: 'read'; allowNavigationQuery?: boolean } | {
      mode: 'write';
      capability: 'writeFiles';
    },
  ): Promise<boolean> {
    if (!mayReadRun(req, run)) {
      sendApiError(res, 404, 'NOT_FOUND', 'run not found');
      return false;
    }
    if (!run.projectId || !ctx.authorizeProjectRequest) return true;

    // Once a run exists, status/stream/cancel are local lifecycle operations.
    // Headerless CLI/MCP/browser callers must not lose access merely because
    // the Workspace directory is stale or offline, regardless of which agent
    // created the run. Explicitly asserted identity still goes through the
    // local project gate so conflicting or partial scope cannot be ignored.
    const requestContext = workspaceResourceContextFromRequest(req);
    const carriesNavigationScope =
      options.mode === 'read'
      && options.allowNavigationQuery
      && (
        (typeof req.query?.workspaceId === 'string'
          && req.query.workspaceId.trim().length > 0)
        || (typeof req.query?.workspaceMemberId === 'string'
          && req.query.workspaceMemberId.trim().length > 0)
      );
    if (
      requestContext === null
      && !carriesNavigationScope
    ) {
      return true;
    }

    return ctx.authorizeProjectRequest(req, res, run.projectId, options);
  }

  const handleRunCreate = async (req: ApiRequest, res: ApiResponse) => {
    if (ctx.lifecycle.isDaemonShuttingDown()) {
      return sendApiError(res, 503, 'UPSTREAM_UNAVAILABLE', 'daemon is shutting down');
    }
    const requestBody = toJsonRecord(req.body);
    // H4: a requirement-spec run exists only through POST /api/projects/:id/spec/update,
    // which composes the request, takes the project's draft lock and binds the draft
    // to the run. A client cannot claim the intent here (it would run unlocked and
    // could merge another run's draft).
    if (requestBody.deliveryIntent !== undefined || requestBody.specRequest !== undefined) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'A project document run is started through POST /api/projects/:id/spec/update.');
    }
    // H5 V2: a page-states run exists only through POST /api/projects/:id/files/*/variants/expand,
    // which validates the states against the page (present ones, the per-run cap, imported folders).
    if (requestBody.variantExpansion !== undefined) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'A page-states run is started through POST /api/projects/:id/files/<page>/variants/expand.');
    }
    const requestAnalyticsContext = readAnalyticsContext(req);
    const mediaExecution = parseMediaExecutionPolicyInput(requestBody.mediaExecution);
    if (!mediaExecution.ok) {
      return sendApiError(res, 400, 'BAD_REQUEST', mediaExecution.message);
    }
    const actor = deriveRunActor(req, res);
    if (actor === undefined) return;
    const byokMeta = byokMetaForRequest(requestBody, typeof requestBody.agentId === 'string' ? requestBody.agentId : null, res);
    if (byokMeta === undefined) return;
    // Reject a client-supplied conversationId that is missing a projectId or
    // not owned by that projectId before plugin snapshot resolve (which links
    // the snapshot to the conversation and would FK-fail / 500) and before
    // omit-pin mint/seed (which would return 202 with an unpersisted
    // assistantMessageId, or write messages without owning-project context).
    if (typeof requestBody.conversationId === 'string' && requestBody.conversationId) {
      const requestConversation = getConversation(db, requestBody.conversationId);
      if (
        !requestConversation ||
        typeof requestBody.projectId !== 'string' ||
        !requestBody.projectId ||
        requestConversation.projectId !== requestBody.projectId
      ) {
        return sendApiError(res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
      }
    }
    let authorizedBoundMutation = false;
    if (typeof requestBody.projectId === 'string' && requestBody.projectId) {
      const authorization = await authorizeRunProjectBeforePluginResolution(
        req,
        res,
        requestBody.projectId,
      );
      if (!authorization.ok) return;
      authorizedBoundMutation = authorization.authorizedBoundMutation;
      // Sending into a conversation (a new turn, a question-form answer, a
      // message with attachments) is the conversation owner's alone.
      if (!await conversationOwnership.enforce(req, res, {
        op: 'send',
        projectId: requestBody.projectId,
        conversationId: typeof requestBody.conversationId === 'string' ? requestBody.conversationId : null,
      })) return;
    }
    const conversationReferencesPrompt = await conversationReferencesPromptFor(req, res, requestBody.conversationReferences ?? toJsonRecord(requestBody.context).conversationReferences);
    if (conversationReferencesPrompt === null) return;
    let clarificationResolution;
    try {
      clarificationResolution = resolveClarificationContinuation(requestBody);
    } catch (error) {
      if (
        error instanceof InvalidFrozenSkillPackageError
        || error instanceof InvalidStrategyTaskRecordError
      ) {
        return sendApiError(
          res,
          409,
          error instanceof InvalidFrozenSkillPackageError
            ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
            : 'OD_NEXT_TASK_STATE_INVALID',
          error.message,
        );
      }
      throw error;
    }
    if (clarificationResolution.kind === 'error') {
      return sendApiError(
        res,
        clarificationResolution.status,
        clarificationResolution.code,
        clarificationResolution.message,
      );
    }
    const clarificationContinuation = clarificationResolution.kind === 'continuation'
      ? clarificationResolution.value
      : null;
    const clarificationTask = clarificationContinuation?.task ?? null;
    let effectiveAgentId =
      clarificationTask
        ? clarificationTask.selectedAgentId
        : typeof requestBody.agentId === 'string' && requestBody.agentId
        ? requestBody.agentId
        : null;
    const explicitAgentRequest = Boolean(effectiveAgentId);
    if (!effectiveAgentId && typeof requestBody.projectId === 'string' && requestBody.projectId) {
      const teamRunner = ctx.agents.teamRunner?.(requestBody.projectId) ?? null;
      if (teamRunner && getAgentDef(teamRunner)) effectiveAgentId = teamRunner;
    }
    if (!effectiveAgentId && ctx.agents.personalRunner) {
      const personalRunner = await ctx.agents.personalRunner(req);
      if (personalRunner && getAgentDef(personalRunner)) effectiveAgentId = personalRunner;
    }
    if (!effectiveAgentId) {
      try {
        const appCfg = await readAppConfig(RUNTIME_DATA_DIR);
        const cfgAgent = typeof appCfg.agentId === 'string' && appCfg.agentId
          ? appCfg.agentId
          : null;
        const agents = await detectAgents(
          toJsonRecord(appCfg.agentCliEnv),
        ).catch((): DetectedAgent[] => []);
        const cfgAgentAvailable = cfgAgent
          ? agents.some((agent) => agent.id === cfgAgent && agent.available)
          : false;
        effectiveAgentId = cfgAgent && cfgAgentAvailable
          ? cfgAgent
          : agents.find((agent) => agent.available)?.id ?? null;
      } catch (err) {
        console.warn('[runs] agent id fallback failed', err);
      }
    }
    if (clarificationTask && !getAgentDef(clarificationTask.selectedAgentId)) {
      return refuseRemovedClarificationAgent(res, clarificationTask.selectedAgentId);
    }
    {
      const gated = await gateRunAgent(req, res, {
        requested: explicitAgentRequest ? effectiveAgentId : null,
        explicit: explicitAgentRequest,
        preferred: explicitAgentRequest ? null : effectiveAgentId,
        projectId: typeof requestBody.projectId === 'string' && requestBody.projectId ? requestBody.projectId : null,
      });
      if (gated === undefined) return;
      if (gated) effectiveAgentId = gated;
    }
    let preparedWorkspaceScope: RunWorkspaceScope | null = null;
    if (typeof requestBody.projectId === 'string' && requestBody.projectId) {
      const prepared = await prepareRunWorkspaceScope(
        req,
        res,
        requestBody.projectId,
        effectiveAgentId,
        authorizedBoundMutation,
      );
      if (!prepared.ok) return;
      preparedWorkspaceScope = prepared.workspaceScope;
    }
    let resolvedSnapshot: SuccessfulRunSnapshotResolution | null = null;
    let strategyRolloutDecision: OdNextRolloutDecision | null = null;
    let rolloutCapabilitySnapshot: ReturnType<
      typeof resolveBundledOdNextRuntimeCapability
    >['snapshot'] = null;
    let resolveAutomaticOrdinaryFallback: (() => ResolveSnapshotResult) | null = null;
    let automaticOrdinaryFallbackPluginId: string | null = null;
    let automaticSnapshotPreparationError: Error | null = null;
    let idempotentStrategyRetry = null;
    try {
      idempotentStrategyRetry = typeof requestBody.clientRequestId === 'string'
        && requestBody.clientRequestId
        ? design.runs.list({
            projectId: typeof requestBody.projectId === 'string'
              ? requestBody.projectId
              : undefined,
            conversationId: typeof requestBody.conversationId === 'string'
              ? requestBody.conversationId
              : undefined,
          }).find((candidate) => (
            candidate.clientRequestId === requestBody.clientRequestId
            && Boolean(strategyTaskForRun(candidate))
          )) ?? null
        : null;
    } catch (error) {
      if (
        error instanceof InvalidFrozenSkillPackageError
        || error instanceof InvalidStrategyTaskRecordError
      ) {
        return sendApiError(
          res,
          409,
          error instanceof InvalidFrozenSkillPackageError
            ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
            : 'OD_NEXT_TASK_STATE_INVALID',
          error.message,
        );
      }
      throw error;
    }
    if (clarificationContinuation) {
      const internalStrategyContinuation = Boolean(
        clarificationTask?.strategyId === 'od-next-strategy'
        && clarificationContinuation.snapshot.pluginId === clarificationTask.strategyId
        && clarificationContinuation.snapshot.strategy?.id === clarificationTask.strategyId,
      );
      if (
        !internalStrategyContinuation
        && ctx.plugins.authorizePluginRequest
        && !await ctx.plugins.authorizePluginRequest(
          req,
          res,
          clarificationTask!.strategyId,
        )
      ) return;
      resolvedSnapshot = {
        ok: true,
        status: 200,
        snapshotId: clarificationTask!.snapshotId,
        snapshot: clarificationContinuation.snapshot,
      };
    } else if (idempotentStrategyRetry?.appliedPluginSnapshotId) {
      const retrySnapshot = getSnapshot(db, idempotentStrategyRetry.appliedPluginSnapshotId);
      if (retrySnapshot) {
        resolvedSnapshot = {
          ok: true,
          status: 200,
          snapshotId: retrySnapshot.snapshotId,
          snapshot: retrySnapshot,
          created: false,
        };
      }
    } else if (typeof requestBody.projectId === 'string' && requestBody.projectId) {
      let runResolveBody: JsonRecord = requestBody;
      let synthesizedAutomaticDefault = false;
      const rolloutProject = toProjectRecord(getProject(db, requestBody.projectId));
      const snapshotConversationId =
        typeof requestBody.conversationId === 'string' && requestBody.conversationId
          ? requestBody.conversationId
          : defaultRunConversationFor(req, requestBody.projectId)?.id ?? null;
      const defaultPluginId = defaultScenarioPluginIdForProjectMetadata(
        toScenarioProjectMetadata(rolloutProject?.metadata),
      );
      const suppliedSnapshotWasNamed = typeof requestBody.appliedPluginSnapshotId === 'string'
        && requestBody.appliedPluginSnapshotId.trim().length > 0;
      const suppliedPluginWasNamed = typeof requestBody.pluginId === 'string'
        && requestBody.pluginId.trim().length > 0;
      const projectHasExplicitPin = Boolean(rolloutProject?.appliedPluginSnapshotId);
      const verifiedScenarioBinding = rolloutProject
        ? readVerifiedProjectScenarioBinding(db, {
            projectId: rolloutProject.id,
            appliedPluginSnapshotId: rolloutProject.appliedPluginSnapshotId,
            metadata: rolloutProject.metadata as ContractProjectMetadata,
          })
        : null;
      const verifiedStrategyBinding = readVerifiedProjectStrategyBinding(
        rolloutProject?.metadata as ContractProjectMetadata | null | undefined,
      );
      const verifiedExampleBinding = readVerifiedProjectExampleBinding(
        rolloutProject?.metadata as ContractProjectMetadata | null | undefined,
      );
      let selectedExamplePlugin: InstalledPluginRecord | null = null;
      if (verifiedExampleBinding) {
        try {
          const candidate = await ctx.plugins.getLocalPluginBySource?.(
            verifiedExampleBinding.pluginId,
            verifiedExampleBinding.pluginSource,
          );
          const parsed = InstalledPluginRecordSchema.safeParse(candidate);
          if (
            !parsed.success
            || parsed.data.id !== verifiedExampleBinding.pluginId
            || parsed.data.source !== verifiedExampleBinding.pluginSource
            || await digestExampleSkillManifest(parsed.data.fsPath)
              !== verifiedExampleBinding.manifestSourceDigest
          ) {
            throw new Error('the bound example no longer resolves to its frozen identity');
          }
          selectedExamplePlugin = parsed.data;
        } catch (error) {
          console.warn(
            `[plugins] selected example ${verifiedExampleBinding.pluginId} is unavailable for ordinary fallback: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      const projectPinIsAutomaticDefault = Boolean(
        projectHasExplicitPin
        && verifiedScenarioBinding?.provenance === 'automatic_default'
        && verifiedScenarioBinding.pluginId === defaultPluginId,
      );
      const suppressAutomaticDefaultPinFallback = Boolean(
        projectPinIsAutomaticDefault
        && verifiedExampleBinding
        && !selectedExamplePlugin,
      );
      const suppliedContextPluginWasNamed = Boolean(
        Array.isArray((rolloutProject?.metadata as ContractProjectMetadata | undefined)?.contextPlugins)
        && (rolloutProject?.metadata as ContractProjectMetadata).contextPlugins!.length > 0
      );
      const explicitExecutablePlugin = Boolean(
        suppliedSnapshotWasNamed
        || suppliedPluginWasNamed
        || (projectHasExplicitPin && !projectPinIsAutomaticDefault)
      );
      // A named Skill is deliberately absent here. Naming one — the composer's
      // @-mention, `od run --skill`, a Skill persisted on the project — refines
      // the task; it does not claim the route away from a task type OD Next
      // already owns. An admitted strategy carries the Skill in
      // `session_skills/user_selected_skills` (see
      // `captureOdNextSessionSkillPackage`), where the strategy's conflict
      // order already ranks a user-selected Skill above its own. A context
      // plugin still claims authority: that is an executable surface the
      // strategy has no slot for.
      const explicitUserPlugin = Boolean(
        explicitExecutablePlugin
        || suppliedContextPluginWasNamed
      );
      // Read per request, not at boot: `odNextStrategyMode` is how a user opts
      // this installation out of OD Next, and "configure it and it takes
      // effect" has to mean the next run, not the next daemon restart.
      //
      // Deliberately uncaught. `readAppConfig` already answers `{}` for the
      // states that mean "nothing configured" — no file, unparseable file — and
      // only throws when the daemon genuinely cannot read its own config. That
      // is not the same as an opt-out, and swallowing it would silently run the
      // ordinary route (with no `agentCliEnv` either) while telling the
      // operator the installation was never opted in.
      const rolloutAppConfig = await readAppConfig(RUNTIME_DATA_DIR);
      const rolloutPolicy = readOdNextRolloutPolicy(process.env, rolloutAppConfig);
      // A FIG plan has a fixed, read-only output contract even when the
      // project subsequently acquires a prototype scenario binding.
      const rolloutTaskType = requestBody.figPlanner === true ? null : odNextTaskTypeForProjectScenarioBinding(
        verifiedStrategyBinding ?? verifiedScenarioBinding,
      );
      // (H4 requirement-spec runs never reach this route: `startProjectSpecRun`
      // in server.ts creates them without a rollout decision, so they always
      // take the legacy prompt side — see docs/prompt-composition.md.)
      const routeApplicability = explicitUserPlugin
        ? 'explicit_user' as const
        : rolloutTaskType
          ? 'eligible' as const
          : 'not_applicable' as const;
      const rolloutMayObserve = routeApplicability === 'eligible'
        && rolloutPolicy.requestedMode !== 'off'
        && rolloutPolicy.contentEnabled
        && rolloutPolicy.behaviorEnabled;
      const rolloutFolder = rolloutMayObserve && BUNDLED_PLUGINS_DIR
        ? path.join(BUNDLED_PLUGINS_DIR, 'scenarios', 'od-next-strategy')
        : null;
      let automaticAdmissionPreparationFailed = false;
      let rolloutResolved: Awaited<ReturnType<typeof resolvePluginFolder>> | null = null;
      if (rolloutFolder) {
        try {
          rolloutResolved = await resolvePluginFolder({
            folder: rolloutFolder,
            folderId: 'od-next-strategy',
            sourceKind: 'bundled',
            source: rolloutFolder,
            trust: 'bundled',
          });
        } catch (error) {
          automaticAdmissionPreparationFailed = true;
          console.warn('[od-next-rollout] automatic strategy package preparation failed; using ordinary default', error);
        }
      }
      const rolloutPlugin = rolloutResolved?.ok ? rolloutResolved.record : null;
      let rolloutVersions: Awaited<ReturnType<typeof ensureDetectedRuntimeVersions>> | null = null;
      let rolloutCapability: ReturnType<typeof resolveBundledOdNextRuntimeCapability> | null = null;
      let advertisedCapabilityGap: string[] = [];
      if (routeApplicability === 'eligible' && rolloutPlugin) {
        try {
          if (effectiveAgentId) {
            // F11c C1: `--version` / `--help` probes need `*_BIN` only.
            const agentCliEnv = stripCredentialEnv(agentCliEnvForAgent(
              (rolloutAppConfig as { agentCliEnv?: AgentCliEnv }).agentCliEnv,
              effectiveAgentId,
            ));
            // Both probes read the same resolved launch path. The `--version`
            // read establishes invocability; the `--help` read establishes
            // which optional flags this installed build advertises. OD Next
            // needs both, because the fixture registry below only proves what
            // the runtime *path* can do, not what the user's build exposes.
            const [versions, advertised] = await Promise.all([
              ensureDetectedRuntimeVersions(effectiveAgentId, agentCliEnv),
              ensureDetectedRuntimeCapabilities(effectiveAgentId, agentCliEnv),
            ]);
            rolloutVersions = versions;
            advertisedCapabilityGap = odNextAdvertisedCapabilityGap({
              agentId: effectiveAgentId,
              advertised,
            });
          }
          rolloutCapability = effectiveAgentId
            ? resolveBundledOdNextRuntimeCapability({
                agentId: effectiveAgentId,
                ...(rolloutVersions?.agentCliVersion
                  ? { agentCliVersion: rolloutVersions.agentCliVersion }
                  : {}),
                ...(rolloutVersions?.runtimeCompanionName
                  ? { runtimeCompanionName: rolloutVersions.runtimeCompanionName }
                  : {}),
                ...(rolloutVersions?.runtimeCompanionVersion
                  ? { runtimeCompanionVersion: rolloutVersions.runtimeCompanionVersion }
                  : {}),
              })
            : null;
        } catch (error) {
          automaticAdmissionPreparationFailed = true;
          console.warn('[od-next-rollout] automatic capability preparation failed; using ordinary default', error);
        }
      }
      const nativeSubagents = rolloutCapability?.snapshot?.nativeSubagents;
      const runtimeCapabilityVerified = Boolean(
        (rolloutVersions as ({ invocable?: boolean } | null))?.invocable === true
        && rolloutCapability?.reason === 'capability_resolved'
        && rolloutCapability.snapshot?.nativeSessionContinuation.support === 'verified'
        && nativeSubagents?.support === 'verified'
        && (nativeSubagents.evidenceLevel === 'L2' || nativeSubagents.evidenceLevel === 'L3')
        && advertisedCapabilityGap.length === 0
      );
      // An installed CLI that does not advertise what OD Next will demand at
      // launch must lose admission here, not fail the user's Run at spawn.
      const advertisedCapabilityReason = advertisedCapabilityGap.length > 0
        ? 'advertised_capability_missing'
        : null;
      strategyRolloutDecision = evaluateOdNextRollout({
        policy: rolloutPolicy,
        assignmentIdentity: `${requestBody.projectId}:${snapshotConversationId ?? ''}`,
        taskType: rolloutTaskType,
        agentId: effectiveAgentId,
        agentVersion: rolloutVersions?.agentCliVersion ?? null,
        sourceKind: rolloutPlugin?.sourceKind ?? null,
        runtimeCapabilityVerified,
        runtimeCapabilityReason: advertisedCapabilityReason
          ?? rolloutCapability?.reason
          ?? 'runtime_out_of_scope',
        routeApplicability,
      });
      if (
        automaticAdmissionPreparationFailed
        && strategyRolloutDecision.effectiveMode === 'active'
      ) {
        strategyRolloutDecision = automaticOdNextFallbackDecision(
          strategyRolloutDecision,
          'od_next_rollout_prestart_preparation_failed',
        );
      }
      if (strategyRolloutDecision.effectiveMode === 'active') {
        rolloutCapabilitySnapshot = rolloutCapability?.snapshot ?? null;
      }
      console.info('[od-next-rollout]', {
        decisionClass: strategyRolloutDecision.decisionClass,
        requestedMode: strategyRolloutDecision.requestedMode,
        effectiveMode: strategyRolloutDecision.effectiveMode,
        taskType: strategyRolloutDecision.taskType,
        agentId: effectiveAgentId,
        agentVersion: rolloutVersions?.agentCliVersion ?? null,
        sourceKind: rolloutPlugin?.sourceKind ?? null,
        assignmentClass: strategyRolloutDecision.eligible ? 'included' : 'not_included',
        primaryReasonCode: strategyRolloutDecision.primaryReasonCode,
        ...(advertisedCapabilityGap.length > 0
          ? { advertisedCapabilityGap }
          : {}),
      });
      if (!explicitExecutablePlugin) {
        const projectRow = rolloutProject;
        const hasPin =
          typeof projectRow?.appliedPluginSnapshotId === 'string'
          && projectRow.appliedPluginSnapshotId.length > 0;
        if (strategyRolloutDecision?.effectiveMode === 'active') {
          runResolveBody = {
            ...requestBody,
            pluginId: 'od-next-strategy',
            appliedPluginSnapshotId: undefined,
          };
        } else if (!hasPin || (projectPinIsAutomaticDefault && selectedExamplePlugin)) {
          // An official example card is the user's concrete choice inside this
          // task type. When OD Next is not active, execute that exact example
          // on the ordinary route instead of silently substituting the
          // project-kind default (for decks, the unrelated simple-deck/COO
          // template). A stale/unavailable binding deliberately yields no
          // plugin rather than a different template.
          const fallbackPluginId = selectedExamplePlugin?.id
            ?? (verifiedExampleBinding ? null : defaultPluginId);
          if (
            fallbackPluginId
            && (selectedExamplePlugin || getInstalledPlugin(db, fallbackPluginId))
          ) {
            runResolveBody = { ...requestBody, pluginId: fallbackPluginId };
            synthesizedAutomaticDefault = !selectedExamplePlugin;
          }
        }
      }
      const activatingStrategy = strategyRolloutDecision?.effectiveMode === 'active'
        && runResolveBody.pluginId === 'od-next-strategy'
        && rolloutPlugin;
      // Authorize the final plugin id, not only the literal request field.
      // Project-kind fallback may synthesize a pluginId, and it must not gain
      // a bypass around the same scoped catalog resolver.
      if (
        typeof runResolveBody.pluginId === 'string'
        && runResolveBody.pluginId.length > 0
        && !activatingStrategy
        && ctx.plugins.authorizePluginRequest
        && !await ctx.plugins.authorizePluginRequest(
          req,
          res,
          runResolveBody.pluginId,
        )
      ) return;
      let registryView: Parameters<typeof resolvePluginSnapshot>[0]['registry'];
      try {
        const projectBinding = ctx.projectStore?.getWorkspaceProjectByProjectId(
          db,
          requestBody.projectId,
        );
        registryView = await loadPluginRegistryView(
          projectBinding?.workspaceId
            ? {
                workspaceId: String(projectBinding.workspaceId),
                workspaceMemberId:
                  typeof projectBinding.createdByWorkspaceMemberId === 'string'
                    ? projectBinding.createdByWorkspaceMemberId
                    : null,
              }
            : undefined,
        );
      } catch (err) {
        return res.status(500).json({ error: String(err) });
      }
      if (!explicitUserPlugin && strategyRolloutDecision?.effectiveMode === 'active') {
        automaticOrdinaryFallbackPluginId = selectedExamplePlugin?.id
          ?? (verifiedExampleBinding ? null : defaultPluginId);
        const fallbackBody = (
          !projectHasExplicitPin
          || (projectPinIsAutomaticDefault && selectedExamplePlugin)
        )
          && automaticOrdinaryFallbackPluginId
          && (selectedExamplePlugin || getInstalledPlugin(db, automaticOrdinaryFallbackPluginId))
          ? { ...requestBody, pluginId: automaticOrdinaryFallbackPluginId }
          : requestBody;
        resolveAutomaticOrdinaryFallback = () => resolvePluginSnapshot({
          db,
          body: fallbackBody,
          projectId: requestBody.projectId as string,
          conversationId: snapshotConversationId,
          registry: registryView,
          connectorProbe: buildConnectorProbe(),
          requireSnapshotProjectMatch: true,
          allowProjectPinFallback: !suppressAutomaticDefaultPinFallback,
          ...(selectedExamplePlugin ? { plugin: selectedExamplePlugin } : {}),
          ...(selectedExamplePlugin ? { runScopedActivation: true } : {}),
          ...(!selectedExamplePlugin && defaultPluginId
            ? {
                projectBinding: {
                  provenance: 'automatic_default' as const,
                  taskProfile: verifiedScenarioBinding?.taskProfile
                    ?? automaticScenarioTaskProfile({
                      metadata: rolloutProject?.metadata as ContractProjectMetadata,
                      pluginId: defaultPluginId,
                    }),
                },
              }
            : {}),
        });
      }
      const resolved = resolvePluginSnapshot({
        db,
        body: runResolveBody,
        projectId: requestBody.projectId,
        conversationId: snapshotConversationId,
        registry: registryView,
        connectorProbe: buildConnectorProbe(),
        requireSnapshotProjectMatch: true,
        allowProjectPinFallback: !suppressAutomaticDefaultPinFallback,
        ...(selectedExamplePlugin ? { plugin: selectedExamplePlugin } : {}),
        ...(selectedExamplePlugin && runResolveBody.pluginId === selectedExamplePlugin.id
          ? { runScopedActivation: true }
          : {}),
        ...(!activatingStrategy && !explicitExecutablePlugin
          && (projectPinIsAutomaticDefault || synthesizedAutomaticDefault)
          && defaultPluginId
          ? {
              projectBinding: {
                provenance: 'automatic_default' as const,
                taskProfile: verifiedScenarioBinding?.taskProfile
                  ?? automaticScenarioTaskProfile({
                    metadata: rolloutProject?.metadata as ContractProjectMetadata,
                    pluginId: defaultPluginId,
                  }),
              },
            }
          : {}),
        ...(activatingStrategy && strategyRolloutDecision?.taskType
          ? {
              internalStrategyActivation: {
                taskType: strategyRolloutDecision.taskType,
                plugin: rolloutPlugin,
              },
            }
          : {}),
      });
      if (resolved && !resolved.ok) {
        if (!explicitExecutablePlugin) {
          console.warn(
            `[plugins] default-scenario fallback skipped for run on project ${requestBody.projectId}: ${resolved.body?.error?.code ?? 'unknown'}`,
          );
          if (strategyRolloutDecision?.effectiveMode === 'active') {
            automaticSnapshotPreparationError = new Error(
              `OD Next snapshot preparation failed: ${resolved.body?.error?.code ?? 'unknown'}`,
            );
          }
        } else {
          return res.status(resolved.status).json(resolved.body);
        }
      } else {
        resolvedSnapshot = resolved;
      }
    }
    const meta: RunCreateMeta = {
      ...withoutSensitiveRunInput(requestBody),
      ...byokMeta,
      mediaExecution: mediaExecution.policy,
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      // Always replace any untrusted request field, including with null for an
      // unbound project.
      workspaceScope: preparedWorkspaceScope,
      ...(strategyRolloutDecision ? { strategyRolloutDecision } : {}),
      ...(strategyRolloutDecision?.effectiveMode === 'active' && rolloutCapabilitySnapshot
        ? { runtimeCapabilitySnapshot: rolloutCapabilitySnapshot }
        : {}),
      ...(conversationReferencesPrompt ? { conversationReferencesPrompt } : {}),
    };
    if (resolvedSnapshot?.ok) {
      meta.appliedPluginSnapshotId = resolvedSnapshot.snapshotId;
      if (!meta.pluginId) meta.pluginId = resolvedSnapshot.snapshot.pluginId;
      if (typeof meta.message !== 'string' || meta.message.trim().length === 0) {
        const renderedQuery = renderPluginBriefTemplate(
          resolvedSnapshot.snapshot.query ?? '',
          resolvedSnapshot.snapshot.inputs,
        ).trim();
        if (renderedQuery.length > 0) meta.message = renderedQuery;
      }
    }
    if (clarificationContinuation) {
      applyClarificationContinuationMeta(meta, clarificationContinuation);
      meta.odNextTaskInputSnapshot = design.runs.get(
        clarificationContinuation.sourceRunId,
      )?.odNextTaskInputSnapshot ?? null;
    } else if (idempotentStrategyRetry?.strategyRolloutDecision) {
      // Same skipped-evaluation shape as the continuation above. A retry is the
      // same logical request, so it reports the decision that request already
      // made rather than making a fresh one.
      meta.strategyRolloutDecision = idempotentStrategyRetry.strategyRolloutDecision;
    }
    let runProject: ProjectRecord | null = null;
    if (typeof meta.projectId === 'string' && meta.projectId) {
      try {
        runProject = toProjectRecord(getProject(db, meta.projectId));
        assertSandboxProjectRootAvailable(runProject?.metadata);
      } catch (err) {
        if (err instanceof SandboxImportedProjectError) {
          return sendApiError(res, 400, 'BAD_REQUEST', err.message);
        }
        throw err;
      }
    }
    if (await rejectUnresolvableDesignTemplate(res, meta, runProject, actor)) return;
    if (!(await applyRequirementsDocMeta(res, meta, runProject, actor, Boolean(clarificationContinuation)))) return;
    if (typeof meta.agentId !== 'string' || !meta.agentId) {
      try {
        const appCfg = await readAppConfig(RUNTIME_DATA_DIR);
        const cfgAgent = typeof appCfg.agentId === 'string' && appCfg.agentId
          ? appCfg.agentId
          : null;
        const agents = await detectAgents(
          toJsonRecord(appCfg.agentCliEnv),
        ).catch((): DetectedAgent[] => []);
        const cfgAgentAvailable = cfgAgent
          ? agents.some((agent) => agent.id === cfgAgent && agent.available)
          : false;
        if (cfgAgent && cfgAgentAvailable) {
          meta.agentId = cfgAgent;
        } else {
          const firstAvailable = agents.find((agent) => agent.available)?.id ?? null;
          if (firstAvailable) meta.agentId = firstAvailable;
        }
      } catch (err) {
        console.warn('[runs] agent id fallback failed', err);
      }
    }
    if (runProject?.metadata) {
      meta.projectMetadata = runProject.metadata;
    }
    const requestAnalyticsHints =
      meta.analyticsHints
      && typeof meta.analyticsHints === 'object'
      && !Array.isArray(meta.analyticsHints)
        ? (meta.analyticsHints as Record<string, unknown>)
        : null;
    const hasExternalPluginHints = Boolean(
      requestAnalyticsHints
      && (
        requestAnalyticsHints.externalPluginId !== undefined
        || requestAnalyticsHints.externalPluginVersion !== undefined
        || requestAnalyticsHints.pluginWorkflowId !== undefined
        || requestAnalyticsHints.logicalRequestDigest !== undefined
        || requestAnalyticsHints.logicalRequestDigestVersion !== undefined
      ),
    );
    if (hasExternalPluginHints) {
      let normalizedExternalPluginHints;
      try {
        normalizedExternalPluginHints =
          normalizeExternalPluginRunAnalyticsHints(requestAnalyticsHints, {
            clientRequestId: meta.clientRequestId,
            analyticsContext: requestAnalyticsContext,
          });
      } catch (error) {
        return sendApiError(
          res,
          400,
          'PLUGIN_CONTRACT_REJECTED',
          error instanceof Error ? error.message : String(error),
        );
      }
      const runtimeDef =
        typeof meta.agentId === 'string' ? getAgentDef(meta.agentId) : null;
      const inactivityTimeoutMs = resolveChatRunInactivityTimeoutMs(
        runtimeDef?.inactivityTimeoutMs,
      );
      meta.analyticsHints = {
        ...requestAnalyticsHints,
        ...normalizedExternalPluginHints,
        generationSloWindowMs: resolvePluginGenerationSloWindowMs({
          inactivityTimeoutMs,
          configuredValue: process.env.OD_PLUGIN_GENERATION_SLO_WINDOW_MS,
        }),
      };
      const existingWorkflowRun = design.runs.findByPluginWorkflowId(
        normalizedExternalPluginHints.pluginWorkflowId,
      );
      if (
        existingWorkflowRun
        && existingWorkflowRun.clientRequestId !== meta.clientRequestId
      ) {
        return sendApiError(
          res,
          409,
          'PLUGIN_WORKFLOW_CONFLICT',
          'pluginWorkflowId is already bound to a different logical run request',
        );
      }
    }
    // Headless / MCP clients often omit conversationId; bind the project's
    // earliest conversation so the run has a chat home.
    let conversationFallbackBound = false;
    if (
      typeof meta.projectId === 'string' &&
      meta.projectId &&
      (typeof meta.conversationId !== 'string' || !meta.conversationId)
    ) {
      try {
        const defaultConv = defaultRunConversationFor(req, meta.projectId);
        if (defaultConv && typeof defaultConv.id === 'string' && defaultConv.id) {
          meta.conversationId = defaultConv.id;
          conversationFallbackBound = true;
        }
      } catch (err) {
        console.warn('[runs] mcp conversation fallback failed', err);
      }
    }
    const conversationSession =
      typeof meta.conversationId === 'string' && meta.conversationId
        ? getConversation(db, meta.conversationId)
        : null;
    // Re-check after optional headless conversation bind: a run may only attach
    // to a conversation that exists and is owned by its project. Covers both
    // client-supplied ids (already validated above) and fallback-bound ids.
    // Require a string projectId so omit-pin never seeds without owning-project
    // context. Must run before omit-pin mint/seed so a missing conversation
    // never yields a 202 with an assistantMessageId that was never persisted.
    if (typeof meta.conversationId === 'string' && meta.conversationId) {
      if (
        !conversationSession ||
        typeof meta.projectId !== 'string' ||
        !meta.projectId ||
        conversationSession.projectId !== meta.projectId
      ) {
        return sendApiError(res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
      }
      // Re-checked here for the headless fallback bind above (no explicit
      // conversationId); then an ownerless conversation becomes the sender's.
      if (conversationFallbackBound && !await conversationOwnership.enforce(req, res, {
        op: 'send',
        projectId: meta.projectId,
        conversationId: meta.conversationId,
      })) return;
      if (!conversationOwnership.claimForRequester(req, res, meta.conversationId)) return;
    }
    // Resolve session mode before omit-pin seed so the user turn stores the
    // same mode the run will use (matches web PUT /messages persistence).
    meta.sessionMode =
      meta.sessionMode === 'chat' || meta.sessionMode === 'design' || meta.sessionMode === 'plan'
        ? normalizeConversationSessionMode(meta.sessionMode)
        : normalizeConversationSessionMode(conversationSession?.sessionMode);
    // Web always mints assistantMessageId client-side. API clients that already
    // know conversationId (eval runners, scripts, MCP after the bind above) may
    // omit it. Without a server-side pin, pinAssistantMessageOnRunCreate no-ops,
    // lastMessageId stays null, and multi-turn native session resume is skipped
    // (missing_cursor / resume_skipped). Ownership is validated above first.
    // A web client also supplies userMessageId so this route can pin the user
    // row before the assistant row. Its separate best-effort PUT may arrive
    // later; upserting the same id then preserves the position established
    // here. Headless fallback keeps its existing generated-id behavior.
    //
    // Prepare seed payload before createOrReuse, but only persist when the run
    // is newly created so lost-response retries with clientRequestId do not
    // duplicate user turns.
    const missingClientPin =
      typeof meta.assistantMessageId !== 'string' || !meta.assistantMessageId;
    const clientUserMessageId =
      typeof meta.userMessageId === 'string' && meta.userMessageId
        ? meta.userMessageId
        : null;
    if (clientUserMessageId && !isSafeId(clientUserMessageId)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'userMessageId is invalid');
    }
    if (clientUserMessageId && typeof meta.conversationId === 'string') {
      const existingUserPin = db
        .prepare(`SELECT role, conversation_id AS conversationId FROM messages WHERE id = ?`)
        .get(clientUserMessageId) as
        | { role?: unknown; conversationId?: unknown }
        | undefined;
      if (existingUserPin && existingUserPin.role !== 'user') {
        return sendApiError(
          res,
          409,
          'INVALID_USER_MESSAGE',
          'userMessageId must reference a user message',
        );
      }
      if (
        existingUserPin
        && existingUserPin.conversationId !== meta.conversationId
      ) {
        return sendApiError(
          res,
          409,
          'IDEMPOTENCY_CONFLICT',
          'userMessageId belongs to a different conversation',
        );
      }
    }
    // The run's assistantMessageId must reference an assistant message in THIS
    // conversation, or the run would pin/append/finalize a row it does not own
    // (a user row in the same conversation, or an assistant row in another
    // conversation). Without this check, `pinAssistantMessageOnRunCreate` only
    // skips the pin and the run still mutates the foreign row via the id-only
    // writers (#6418 review).
    const clientAssistantMessageId =
      typeof meta.assistantMessageId === 'string' && meta.assistantMessageId
        ? meta.assistantMessageId
        : null;
    if (clientAssistantMessageId && !isSafeId(clientAssistantMessageId)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'assistantMessageId is invalid');
    }
    if (
      clientUserMessageId
      && clientAssistantMessageId
      && clientUserMessageId === clientAssistantMessageId
    ) {
      return sendApiError(
        res,
        400,
        'BAD_REQUEST',
        'userMessageId and assistantMessageId must be distinct',
      );
    }
    if (clientAssistantMessageId) {
      // Without a resolvable conversation there is nothing to validate the
      // assistantMessageId against — the run would mutate a row it does not
      // own via the id-only writers. Reject rather than guess (nettee).
      if (typeof meta.conversationId !== 'string' || !meta.conversationId) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'assistantMessageId requires a conversation');
      }
      const chatConversation = getConversation(db, meta.conversationId);
      if (
        !chatConversation
        || (
          typeof meta.projectId === 'string'
          && meta.projectId
          && chatConversation.projectId !== meta.projectId
        )
      ) {
        return sendApiError(res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
      }
      const existingAssistantPin = db
        .prepare(
          `SELECT role, conversation_id AS conversationId, run_id AS runId, run_status AS runStatus FROM messages WHERE id = ?`,
        )
        .get(clientAssistantMessageId) as
        | { role?: unknown; conversationId?: unknown; runId?: unknown; runStatus?: unknown }
        | undefined;
      if (existingAssistantPin && existingAssistantPin.role !== 'assistant') {
        return sendApiError(
          res,
          409,
          'INVALID_ASSISTANT_MESSAGE',
          'assistantMessageId must reference an assistant message',
        );
      }
      if (
        existingAssistantPin
        && existingAssistantPin.conversationId !== meta.conversationId
      ) {
        return sendApiError(
          res,
          409,
          'IDEMPOTENCY_CONFLICT',
          'assistantMessageId belongs to a different conversation',
        );
      }
    }
    let runUserSeed: {
      id: string;
      conversationId: string;
      content: string;
      attachments: ReturnType<typeof seededUserMessageAttachmentFields>;
      turnMetadata: ReturnType<typeof seededUserMessageTurnMetadataFields>;
    } | null = null;
    if (
      typeof meta.conversationId === 'string' &&
      meta.conversationId &&
      (clientUserMessageId || missingClientPin || conversationFallbackBound)
    ) {
      if (missingClientPin) {
        meta.assistantMessageId = randomUUID();
      }
      // Prefer original request currentPrompt (latest turn) whenever it is a
      // string — including empty for attachments-only sends. Plugin resolution
      // may replace meta.message with a rendered scenario brief for the run
      // (see above); seed visible chat content from requestBody so that
      // internal brief never appears as user-authored content. message may be
      // a full flattened ChatRequest transcript. Minimal MCP requests set both
      // equal. Only fall back to message when currentPrompt is absent. Empty
      // message is still seedable when attachment metadata is present so
      // chips/annotations survive reload for omit-pin clients that leave
      // currentPrompt unset.
      const projectRoot = runProject && meta.projectId
        ? resolveProjectDir(PROJECTS_DIR, meta.projectId, runProject.metadata, { actor })
        : null;
      const seededAttachments = seededUserMessageAttachmentFields(meta, projectRoot);
      const hasSeedableAttachmentMetadata =
        (seededAttachments.attachments?.length ?? 0) > 0 ||
        (seededAttachments.commentAttachments?.length ?? 0) > 0;
      const originalCurrentPrompt = requestBody.currentPrompt;
      const originalMessage = requestBody.message;
      const promptForUserMessage =
        typeof originalCurrentPrompt === 'string'
          ? originalCurrentPrompt
          : typeof originalMessage === 'string' &&
              (originalMessage.trim().length > 0 || hasSeedableAttachmentMetadata)
            ? originalMessage
            : null;
      if (promptForUserMessage !== null) {
        runUserSeed = {
          id: clientUserMessageId ?? randomUUID(),
          conversationId: meta.conversationId,
          content: promptForUserMessage,
          attachments: seededAttachments,
          turnMetadata: seededUserMessageTurnMetadataFields(
            meta,
            resolvedSnapshot?.ok ? resolvedSnapshot.snapshot : null,
          ),
        };
      }
    }
    const seedRunUserMessage = () => {
      if (!runUserSeed) return;
      const now = Date.now();
      upsertMessage(db, runUserSeed.conversationId, {
        id: runUserSeed.id,
        role: 'user',
        content: runUserSeed.content,
        startedAt: now,
        endedAt: now,
        // Same turn metadata the web client writes via PUT /messages so
        // reload/retry keep sessionMode, runContext, and applied plugin.
        ...runUserSeed.turnMetadata,
        // Preserve request attachments/commentAttachments on the seeded user
        // turn so reload/listMessages still show chips and annotation context
        // for omit-pin / headless clients (same columns as PUT /messages).
        ...runUserSeed.attachments,
      });
      // Bump parent project updatedAt so listProjects reorders (same as
      // PUT /messages). Headless/API turns that never hit that route would
      // otherwise leave the project buried under more recent activity.
      if (typeof meta.projectId === 'string' && meta.projectId) {
        updateProject(db, meta.projectId, {});
      }
    };
    const fallbackAutomaticBeforeStart = async (error: unknown): Promise<boolean> => {
      if (
        !strategyRolloutDecision
        || strategyRolloutDecision.effectiveMode !== 'active'
        || !resolveAutomaticOrdinaryFallback
      ) return false;
      const provisionalSnapshot = resolvedSnapshot;
      if (provisionalSnapshot?.created === true) {
        if (!removeProvisionalAutomaticSnapshot(db, provisionalSnapshot)) {
          throw new Error(
            'Automatic strategy snapshot became referenced before Run claim; refusing fallback cleanup.',
          );
        }
        resolvedSnapshot = null;
      }
      if (
        automaticOrdinaryFallbackPluginId
        && ctx.plugins.authorizePluginRequest
        && !await ctx.plugins.authorizePluginRequest(
          req,
          res,
          automaticOrdinaryFallbackPluginId,
        )
      ) return false;

      const fallbackResolved = resolveAutomaticOrdinaryFallback();
      if (fallbackResolved && !fallbackResolved.ok) {
        console.warn(
          `[od-next-rollout] ordinary fallback snapshot unavailable for project ${String(meta.projectId)}: ${fallbackResolved.body.error.code}`,
        );
        resolvedSnapshot = null;
      } else {
        resolvedSnapshot = fallbackResolved;
      }
      strategyRolloutDecision = automaticOdNextFallbackDecision(
        strategyRolloutDecision,
        'od_next_rollout_prestart_preparation_failed',
      );
      rolloutCapabilitySnapshot = null;
      meta.strategyRolloutDecision = strategyRolloutDecision;
      // #29: the run that follows says why it is ordinary. The class, not the
      // message — the message can quote the request.
      meta.odNextPrestartFailure = error instanceof Error ? error.name : typeof error;
      delete meta.runtimeCapabilitySnapshot;
      delete meta.odNextTaskInputSnapshot;
      delete meta.appliedPluginSnapshotId;
      delete meta.pluginId;
      if (typeof requestBody.message === 'string') {
        meta.message = requestBody.message;
      } else {
        delete meta.message;
      }
      if (resolvedSnapshot?.ok) {
        meta.appliedPluginSnapshotId = resolvedSnapshot.snapshotId;
        meta.pluginId = resolvedSnapshot.snapshot.pluginId;
        if (typeof meta.message !== 'string' || meta.message.trim().length === 0) {
          const renderedQuery = renderPluginBriefTemplate(
            resolvedSnapshot.snapshot.query ?? '',
            resolvedSnapshot.snapshot.inputs,
          ).trim();
          if (renderedQuery.length > 0) meta.message = renderedQuery;
        }
      }
      if (runUserSeed) {
        runUserSeed.turnMetadata = seededUserMessageTurnMetadataFields(
          meta,
          resolvedSnapshot?.ok ? resolvedSnapshot.snapshot : null,
        );
      }
      const fallbackFingerprintMeta = { ...meta };
      delete fallbackFingerprintMeta.strategyRolloutDecision;
      delete fallbackFingerprintMeta.runtimeCapabilitySnapshot;
      meta.requestFingerprint = runRequestFingerprint(
        fallbackFingerprintMeta,
        resolvedSnapshot?.ok ? resolvedSnapshot.snapshot : null,
      );
      console.warn(
        `[od-next-rollout] automatic preparation failed before Run claim; using ordinary default: ${error instanceof Error ? error.message : String(error)}`,
      );
      return true;
    };
    if (
      automaticSnapshotPreparationError
      && !await fallbackAutomaticBeforeStart(automaticSnapshotPreparationError)
    ) return;
    let frozenSkillPackage: FrozenSkillPackageV1 | undefined;
    if (
      !clarificationContinuation
      && !idempotentStrategyRetry
      && strategyRolloutDecision?.effectiveMode === 'active'
    ) {
      // Everything the session selected inside this task type — an @-mentioned
      // Skill, an official example card — is frozen into one package here and
      // read back as `session_skills/user_selected_skills`. A task with no
      // selection still persists the empty package, which is what keeps
      // restart/continuation identity deterministic.
      const runProjectMetadata =
        runProject?.metadata as ContractProjectMetadata | null | undefined;
      frozenSkillPackage = await captureOdNextSessionSkillPackage({
        metadata: runProjectMetadata,
        getLocalPluginBySource: ctx.plugins.getLocalPluginBySource,
        selection: {
          // Mirror the ordinary route's own resolution order
          // (`composeDaemonSystemPrompt`): the request's Skill, else the one
          // persisted on the project, plus this turn's @-mentions.
          skillId: typeof requestBody.skillId === 'string' && requestBody.skillId
            ? requestBody.skillId
            : runProject?.skillId,
          skillIds: requestBody.skillIds,
        },
        listSkillCatalog: async () => {
          const workspaceBinding = typeof requestBody.projectId === 'string' && requestBody.projectId
            ? ctx.projectStore?.getWorkspaceProjectByProjectId(db, requestBody.projectId)
            : null;
          return ctx.resources.listAllSkillLikeEntries(
            resolveSkillCatalogScope({
              metadata: runProjectMetadata,
              workspaceBinding,
              verifiedStagedScope: await ctx.resources.verifyStagedSkillCatalogScope?.({
                staged: (runProjectMetadata as { localCatalogScopes?: { skill?: unknown } } | null | undefined)
                  ?.localCatalogScopes?.skill,
                workspaceBinding,
                actor,
              }),
            }) ?? undefined,
          );
        },
      });
    }
    const fingerprintSnapshot = clarificationTask
      ? getSnapshot(db, clarificationTask.snapshotId)
      : resolvedSnapshot?.ok
        ? resolvedSnapshot.snapshot
        : null;
    const fingerprintMeta = { ...meta };
    delete fingerprintMeta.strategyRolloutDecision;
    delete fingerprintMeta.runtimeCapabilitySnapshot;
    // The text a design run is given is a fact of the document, not of the request.
    delete fingerprintMeta.requirementsDesignedFrom;
    delete fingerprintMeta.requirementsDraftText;
    meta.requestFingerprint = runRequestFingerprint(fingerprintMeta, fingerprintSnapshot);
    if (
      !clarificationContinuation
      && !idempotentStrategyRetry
      && strategyRolloutDecision?.effectiveMode === 'active'
    ) {
      // The initial Bundle is frozen before the physical Run exists. Mint the
      // daemon-owned key now so the exact prompt and the Run parser share the
      // same nonce without putting it in the idempotency fingerprint.
      meta.doneKey = mintRunDoneKey();
    }
    let createdTaskInputSnapshot: OdNextTaskInputSnapshotDescriptor | null = null;
    let preparedPromptBundleText: string | null = null;
    if (
      !clarificationContinuation
      && !idempotentStrategyRetry
      && strategyRolloutDecision?.effectiveMode === 'active'
    ) {
      const taskType = strategyRolloutDecision.taskType;
      if (!taskType || !meta.agentId) {
        return sendApiError(
          res,
          400,
          'OD_NEXT_INPUT_SNAPSHOT_INVALID',
          'OD Next task inputs require a resolved task type and selected agent.',
        );
      }
      // This snapshot is prepared before the SQLite claim so prompt assembly
      // never runs inside the claim transaction. Use an attempt-unique owner:
      // a daemon crash can leave an orphaned immutable directory, but a retry
      // must never collide with that orphan. Concurrent duplicate requests
      // likewise prepare independently; the losing claim removes its own
      // provisional snapshot below.
      const taskExecutionId = `odnext_${randomUUID().replaceAll('-', '')}`;
      try {
        const projectRoot = resolveProjectDir(
          PROJECTS_DIR,
          meta.projectId!,
          runProject?.metadata,
          { actor },
        );
        const taskConfiguration = buildOdNextTaskConfigurationV1({
          taskType,
          locale: meta.locale,
          selectedAgentId: meta.agentId,
          sessionMode: meta.sessionMode,
          model: meta.model,
          reasoning: meta.reasoning,
          serviceTier: meta.serviceTier,
          mediaExecution: mediaExecution.policy,
          route: 'full_plan',
          mode: 'unresolved',
        });
        createdTaskInputSnapshot = createOdNextTaskInputSnapshot({
          snapshotsRoot: taskInputSnapshotsRoot,
          taskExecutionId,
          taskConfiguration,
          projectRoot,
          projectAttachments: Array.isArray(requestBody.attachments)
            ? requestBody.attachments.filter(
                (value): value is string => typeof value === 'string' && value.length > 0,
              )
            : [],
          uploadRoot: UPLOAD_DIR,
          imagePaths: Array.isArray(requestBody.imagePaths)
            ? requestBody.imagePaths.filter(
                (value): value is string => typeof value === 'string' && value.length > 0,
              )
            : [],
          commentCount: Array.isArray(requestBody.commentAttachments)
            ? requestBody.commentAttachments.length
            : 0,
          linkedDirectoryCount: Array.isArray(runProject?.metadata?.linkedDirs)
            ? runProject.metadata.linkedDirs.length
            : 0,
          // External MCP servers were removed (docs/next/removed-connectors.md).
          mcpServerCount: 0,
        });
        meta.odNextTaskInputSnapshot = createdTaskInputSnapshot;
        const preparedPrompt = await prepareOdNextInitialPromptBundle({
          meta,
          frozenSkillPackage: frozenSkillPackage!,
          taskInputSnapshot: createdTaskInputSnapshot,
          actor,
        });
        preparedPromptBundleText = preparedPrompt.text;
      } catch (error) {
        removeOdNextTaskInputSnapshotBestEffort(
          createdTaskInputSnapshot,
          taskInputSnapshotsRoot,
          'initial-bundle',
        );
        createdTaskInputSnapshot = null;
        preparedPromptBundleText = null;
        frozenSkillPackage = undefined;
        if (!await fallbackAutomaticBeforeStart(error)) return;
      }
    }
    let preparedRun;
    try {
      preparedRun = internalRuns.prepare({
        meta,
        actor,
        ...((runUserSeed || clarificationTask || strategyRolloutDecision?.effectiveMode === 'active')
          ? {
              beforeClaimCommit: (candidate) => {
                if (!clarificationContinuation && createdTaskInputSnapshot) {
                  candidate.odNextTaskInputSnapshot = createdTaskInputSnapshot;
                  // `createOrReuse` persisted the optimistic Run before the
                  // claim hook ran. Persist the daemon-owned descriptor now,
                  // while the frozen bytes already exist and before the
                  // assistant/task claim can commit, so daemon restart never
                  // falls back to mutable request paths.
                  design.runs.persistState(candidate);
                }
                seedRunUserMessage();
                if (clarificationContinuation && !clarificationContinuation.retry) {
                  beginStrategyClarification(db, {
                    taskExecutionId: clarificationContinuation.task.taskExecutionId,
                    sourceRunId: clarificationContinuation.sourceRunId,
                    nextRunId: candidate.id,
                    answer: clarificationContinuation.answer,
                  });
                }
                if (
                  !clarificationContinuation
                  && strategyRolloutDecision?.effectiveMode === 'active'
                  && resolvedSnapshot?.ok
                  && resolvedSnapshot.snapshot.strategy
                ) {
                  try {
                    const initialTaskInputSnapshot = createdTaskInputSnapshot;
                    const taskExecutionId = initialTaskInputSnapshot?.taskExecutionId;
                    if (!taskExecutionId || !preparedPromptBundleText || !frozenSkillPackage) {
                      throw new OdNextTaskInputSnapshotError(
                        'OD Next immutable inputs and Prompt Bundle were not prepared before claim.',
                      );
                    }
                    createStrategyTaskExecution(db, {
                      taskExecutionId,
                      projectId: candidate.projectId!,
                      conversationId: candidate.conversationId!,
                      snapshotId: resolvedSnapshot.snapshotId,
                      selectedAgentId: candidate.agentId!,
                      initialRunId: candidate.id,
                      sessionMode: meta.sessionMode === 'chat' || meta.sessionMode === 'plan' ? meta.sessionMode : 'design',
                      frozenSkillPackage,
                      promptBundleText: preparedPromptBundleText,
                      taskInputManifestSha256: initialTaskInputSnapshot.manifestSha256,
                    });
                    // The route stays unlocked through the request turn so the
                    // main Agent can choose Direct Edit or Full Plan from the
                    // request itself (product spec 3.1). The daemon cannot make
                    // that call here: four of the five eligibility facts depend
                    // on reading what the user asked for, which only happens
                    // once the Bundle reaches the Agent.
                    const preparedStrategy = prepareStrategyIntake(db, {
                      taskExecutionId,
                      intake: {
                        inputRefs: [{ id: 'request', accessible: true }],
                        selectedAgentAvailable: true,
                        nativeContinuation: strategyRolloutDecision.syntheticCanary
                          ? 'verified'
                          : rolloutCapabilitySnapshot?.nativeSessionContinuation.support
                            ?? 'unknown',
                        taskProfileAvailable: true,
                        dependencies: [],
                      },
                    });
                    if (!preparedStrategy.ok) {
                      throw new Error(
                        `OD Next rollout preflight blocked: ${preparedStrategy.reasonCodes.join(',')}`,
                      );
                    }
                  } catch (error) {
                    throw new AutomaticOdNextPreparationError(error);
                  }
                }
              },
            }
          : {}),
        resume: {
          requested: requestBody.resume === true,
          canResume: () => false,
        },
      });
    } catch (error) {
      removeOdNextTaskInputSnapshotBestEffort(
        createdTaskInputSnapshot,
        taskInputSnapshotsRoot,
        'run-claim',
      );
      createdTaskInputSnapshot = null;
      if (replyRunActorPreparationError(res, error)) return;
      if (error instanceof AutomaticOdNextPreparationError) {
        preparedPromptBundleText = null;
        frozenSkillPackage = undefined;
        if (!await fallbackAutomaticBeforeStart(error.preparationCause)) return;
        try {
          preparedRun = internalRuns.prepare({
            meta,
            actor,
            ...(runUserSeed ? { beforeClaimCommit: seedRunUserMessage } : {}),
            resume: {
              requested: requestBody.resume === true,
              canResume: () => false,
            },
          });
        } catch (fallbackError) {
          if (replyRunActorPreparationError(res, fallbackError)) return;
          throw fallbackError;
        }
      } else {
      if (error instanceof OdNextTaskInputSnapshotError) {
        return sendApiError(res, 400, error.code, error.message);
      }
      if (error instanceof InvalidStrategyTaskRecordError) {
        return sendApiError(res, 409, 'OD_NEXT_TASK_STATE_INVALID', error.message);
      }
      if (clarificationTask) {
        return sendApiError(
          res,
          409,
          'STRATEGY_TASK_TRANSITION_CONFLICT',
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
      }
    }
    if (preparedRun.kind !== 'ready') {
      removeOdNextTaskInputSnapshotBestEffort(
        createdTaskInputSnapshot,
        taskInputSnapshotsRoot,
        'non-ready',
      );
      if (
        resolvedSnapshot?.created === true
        && resolvedSnapshot.snapshot.pluginId === 'od-next-strategy'
        && !removeProvisionalAutomaticSnapshot(db, resolvedSnapshot)
      ) {
        console.warn(
          `[od-next-rollout] retained referenced strategy snapshot ${resolvedSnapshot.snapshotId} after non-ready Run preparation`,
        );
      }
    }
    if (preparedRun.kind === 'idempotency_conflict') {
      return sendApiError(
        res,
        409,
        'IDEMPOTENCY_CONFLICT',
        'clientRequestId is already associated with a different logical run request',
      );
    }
    // F11c C5: an idempotent replay / resume of another user's Run is refused
    // before anything is started or streamed.
    if (preparedRun.run.actorUserId && actor?.hubUserId !== preparedRun.run.actorUserId) {
      return sendApiError(res, 403, 'RUN_ACTOR_MISMATCH', 'this run belongs to another user');
    }
    if (preparedRun.kind === 'ready' && preparedRun.creationKind === 'created') {
      const blockingRun = activeRunBlockingDesignSystemEnrichment(design.runs, {
        conversationId: meta.conversationId,
        analyticsHints: meta.analyticsHints,
        excludeRunId: preparedRun.run.id,
      });
      if (blockingRun) {
        design.runs.drop(preparedRun.run);
        return sendApiError(
          res,
          409,
          'DESIGN_SYSTEM_ENRICHMENT_IN_PROGRESS',
          'a design-system enrichment run is already active for this conversation',
          {
            details: {
              kind: 'design_system_enrichment_in_progress',
              runId: blockingRun.id,
              conversationId: blockingRun.conversationId ?? '',
            },
          },
        );
      }
    }
    const run = preparedRun.run;
    const analyticsAttributionMismatch =
      (preparedRun.kind !== 'ready' || preparedRun.creationKind === 'reused')
      && externalPluginAttributionMismatch(
        run.externalPluginAnalytics,
        meta.analyticsHints,
      );
    if (preparedRun.kind === 'reused') {
      let strategyTask;
      try {
        const task = strategyTaskForRun(run);
        strategyTask = task ? projectStrategyTask(task, run.id) : null;
      } catch (error) {
        if (
          error instanceof InvalidFrozenSkillPackageError
          || error instanceof InvalidStrategyTaskRecordError
        ) {
          return sendApiError(
            res,
            409,
            error instanceof InvalidFrozenSkillPackageError
              ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
              : 'OD_NEXT_TASK_STATE_INVALID',
            error.message,
          );
        }
        throw error;
      }
      return res.status(202).json({
        runId: run.id,
        conversationId: run.conversationId ?? null,
        assistantMessageId: run.assistantMessageId ?? null,
        clientRequestId: run.clientRequestId ?? null,
        reused: true,
        resumed: false,
        ...(analyticsAttributionMismatch
          ? { analyticsAttributionMismatch: true }
          : {}),
        ...(run.appliedPluginSnapshotId
          ? { appliedPluginSnapshotId: run.appliedPluginSnapshotId }
          : {}),
        ...(run.pluginId ? { pluginId: run.pluginId } : {}),
        ...(strategyTask ? { taskExecutionId: strategyTask.taskExecutionId } : {}),
        ...(strategyTask ? { strategyTask } : {}),
      });
    }
    if (preparedRun.kind === 'resume_not_allowed') {
      return sendApiError(
        res,
        409,
        'RUN_NOT_RESUMABLE',
        'Only a failed resumable run can be resumed with the same request',
      );
    }
    if (preparedRun.kind === 'assistant_claim_conflict') {
      return sendApiError(
        res,
        409,
        'RUN_IN_PROGRESS',
        'assistantMessageId is already bound to an active run',
      );
    }
    const resumed = preparedRun.resumed;
    const declaredClient = String(req.get('x-od-client') ?? '').toLowerCase();
    if (requestAnalyticsContext?.clientType === 'external_mcp') {
      run.clientType = 'external_mcp';
    } else if (declaredClient === 'desktop' || declaredClient === 'web') {
      run.clientType = declaredClient;
    } else {
      const ua = String(req.get('user-agent') ?? '');
      run.clientType = ua.includes('Electron/') ? 'desktop' : 'web';
    }
    if (resolvedSnapshot?.ok || clarificationTask) {
      try {
        linkSnapshotToRun(
          db,
          clarificationTask?.snapshotId ?? resolvedSnapshot!.snapshotId,
          run.id,
        );
      } catch {
        // Linking is best-effort here; in-memory run still carries the id.
      }
    }
    let strategyTask;
    try {
      const task = strategyTaskForRun(run);
      strategyTask = task ? projectStrategyTask(task, run.id) : null;
    } catch (error) {
      if (
        !(error instanceof InvalidFrozenSkillPackageError)
        && !(error instanceof InvalidStrategyTaskRecordError)
      ) throw error;
      design.runs.fail(
        run,
        error instanceof InvalidFrozenSkillPackageError
          ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
          : 'OD_NEXT_TASK_STATE_INVALID',
        error.message,
      );
      return res.status(202).json({
        runId: run.id,
        conversationId: run.conversationId ?? null,
        assistantMessageId: run.assistantMessageId ?? null,
        clientRequestId: run.clientRequestId ?? null,
        reused: false,
        resumed: false,
      });
    }
    if (strategyTask) run.strategyTask = strategyTask;
    const body = {
      runId: run.id,
      conversationId: run.conversationId ?? null,
      assistantMessageId: run.assistantMessageId ?? null,
      clientRequestId: run.clientRequestId ?? null,
      reused: preparedRun.creationKind === 'reused',
      resumed,
      ...(analyticsAttributionMismatch
        ? { analyticsAttributionMismatch: true }
        : {}),
      ...(run.appliedPluginSnapshotId
        ? { appliedPluginSnapshotId: run.appliedPluginSnapshotId }
        : {}),
      ...(run.pluginId ? { pluginId: run.pluginId } : {}),
      ...(strategyTask ? { taskExecutionId: strategyTask.taskExecutionId } : {}),
      ...(strategyTask ? { strategyTask } : {}),
    };
    res.status(202).json(body);
    if (
      !clarificationTask
      && !resumed
      && resolvedSnapshot?.ok
      && resolvedSnapshot.snapshot.pipeline
    ) {
      firePipelineForRun({
        run,
        snapshot: resolvedSnapshot.snapshot,
        runs: design.runs,
        db,
      });
    }
    reconcileAssistantMessageOnRunEnd(db, design.runs, run);
    if (run.projectId && run.conversationId) {
      try {
        const project = toProjectRecord(getProject(db, run.projectId));
        // run.actor is only assigned when the run starts; this hook runs at creation.
        const projectRoot = resolveProjectDir(PROJECTS_DIR, run.projectId, project?.metadata, { actor: run.actor ?? actor });
        detectSkillPluginCandidateOnRunSuccess(db, design.runs, run, requestBody, projectRoot);
      } catch (err) {
        console.warn('[plugins] skill candidate hook setup failed', err);
      }
    }
    const executionMeta: RunCreateMeta = {
      ...meta,
      ...(requestBody.byokProvider !== undefined && !meta.byokProfileRef
        ? { byokProvider: requestBody.byokProvider }
        : {}),
    };
    internalRuns.start(
      run,
      {
        body: requestBody,
        requestAnalyticsContext,
        snapshot: resolvedSnapshot,
        // The decision this request evaluated, not the one stamped on the Run:
        // an idempotent retry reuses a Run that already carries an earlier
        // decision, and `run_created`'s rollout dimensions have always
        // described the request. See `harnessAnalyticsFromRolloutDecision`,
        // which deliberately reads the Run instead.
        rolloutDecision: strategyRolloutDecision,
        creationKind: preparedRun.creationKind,
        resumed,
        attributionMismatch: analyticsAttributionMismatch,
      },
      () => startChatRun(executionMeta, run),
      actor,
    );
  };

  registerRunCreateRoute(app, handleRunCreate, sendApiError);

  app.get('/api/runs', async (req: ApiRequest, res: ApiResponse) => {
    const { projectId, conversationId, status } = req.query;
    const runs = design.runs.list({ projectId, conversationId, status });
    let visibleRuns = runs;
    if (typeof projectId === 'string' && projectId) {
      const binding =
        ctx.projectStore?.getWorkspaceProjectByProjectId(db, projectId);
      if (binding) {
        const requestContext = workspaceResourceContextFromRequest(req);
        if (requestContext === null) {
          visibleRuns = runs;
        } else if (
          ctx.authorizeProjectRequest
          && !await ctx.authorizeProjectRequest(
            req,
            res,
            projectId,
            { mode: 'read' },
          )
        ) {
          return;
        }
      }
    } else if (
      ctx.projectStore
      && runs.some(
        (run) =>
          run.projectId
          && ctx.projectStore?.getWorkspaceProjectByProjectId(db, run.projectId),
      )
    ) {
      return sendApiError(
        res,
        400,
        'PROJECT_SCOPE_REQUIRED',
        'projectId is required when listing Workspace-bound runs',
      );
    }
    // `ChatRunStatus` cannot say "waiting on the user": the run that asked the
    // question reports `succeeded` and exits, while the project stays blocked.
    // Clients rendering a per-project status off this feed would show such a
    // project as finished, so ship the awaiting-input set alongside — the same
    // one `GET /api/projects` composes `awaiting_input` from.
    //
    // Intersected with the projects `visibleRuns` already reveals: the query
    // itself is unscoped, and returning it raw would leak the ids of projects
    // this caller is not authorized to see.
    visibleRuns = visibleRuns.filter((run) => mayReadRun(req, run));
    const visibleProjectIds = new Set(
      visibleRuns
        .map((run) => run.projectId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    const awaitingInputProjectIds = visibleProjectIds.size
      ? [...listProjectsAwaitingInput(db)].filter((id) => visibleProjectIds.has(id))
      : [];
    const body = {
      runs: visibleRuns.map(statusWithStrategyTask),
      awaitingInputProjectIds,
    };
    res.json(body);
  });

  // Home overview (正在生成): every project with work in flight that the caller
  // may read, in ONE read — the per-project `GET /api/runs?projectId=` feed is
  // for the glyphs of rows already on screen, not for discovering which rows
  // to show. Registered before `/api/runs/:id` so `active` is not an id.
  //
  // Queued/running runs are listed for every member who can read the project
  // (a teammate's generation is part of the team's picture). An unanswered
  // question is listed only when it is the CALLER's move: the run that asked
  // was started by them, and it asked within the last 24 h. A teammate's
  // pending question is theirs to answer, and a question left open for days
  // is not "in progress" — both stay off the overview.
  const activeProjectReadCache = new Map<string, { allowed: boolean; expiresAt: number }>();
  let awaitingInputCache: { at: number; rows: RecentAwaitingInput[] } | null = null;
  const recentAwaitingInput = (now: number): RecentAwaitingInput[] => {
    if (awaitingInputCache && now - awaitingInputCache.at < ACTIVE_AWAITING_INPUT_CACHE_MS) {
      return awaitingInputCache.rows;
    }
    const rows = listRecentConversationsAwaitingInput(db, now - ACTIVE_AWAITING_INPUT_WINDOW_MS);
    awaitingInputCache = { at: now, rows };
    return rows;
  };

  app.get('/api/runs/active', async (req: ApiRequest, res: ApiResponse) => {
    const requestContext = workspaceResourceContextFromRequest(req);
    if (requestContext === 'missing') {
      return sendApiError(
        res,
        400,
        'WORKSPACE_CONTEXT_REQUIRED',
        'both x-od-workspace-id and x-od-workspace-member-id are required',
      );
    }
    const now = Date.now();
    const principal = requestPrincipal(req);
    // Single-user: the machine owner started every run there is.
    const requesterId = principal.kind === 'user' ? principal.hubUserId : null;
    const isRequester = (starter: ActiveProjectRunStarter | null): boolean =>
      ctx.multiUser !== true && principal.kind !== 'user'
        ? true
        : Boolean(requesterId && starter?.hubUserId === requesterId);

    type Candidate = Omit<ActiveProjectRun, 'projectName'>;
    const candidates = new Map<string, Candidate>();
    for (const run of design.runs.list({ status: 'active' }) as ChatRun[]) {
      if (!run.projectId || !mayReadRun(req, run)) continue;
      const previous = candidates.get(run.projectId);
      if (previous && previous.startedAt >= run.createdAt) continue;
      const startedBy = activeRunStarter(run);
      candidates.set(run.projectId, {
        projectId: run.projectId,
        runId: run.id,
        conversationId: run.conversationId ?? null,
        status: run.status === 'queued' ? 'queued' : 'running',
        startedAt: run.createdAt,
        updatedAt: run.updatedAt,
        startedBy,
        startedByMe: isRequester(startedBy),
      });
    }
    for (const asked of recentAwaitingInput(now)) {
      if (candidates.has(asked.projectId)) continue;
      const askingRun = asked.runId ? design.runs.get(asked.runId) as ChatRun | null : null;
      const startedBy = askingRun ? activeRunStarter(askingRun) : null;
      if (!isRequester(startedBy)) continue;
      candidates.set(asked.projectId, {
        projectId: asked.projectId,
        runId: asked.runId,
        conversationId: asked.conversationId,
        status: 'awaiting_input',
        startedAt: asked.askedAt,
        updatedAt: asked.askedAt,
        startedBy,
        startedByMe: true,
      });
    }

    const list = [...candidates.values()];
    const visibility = await mapWithConcurrency(
      list,
      ACTIVE_PROJECT_READ_CONCURRENCY,
      (candidate) => activeProjectVisibleToRequest(req, candidate.projectId, requestContext),
    );
    const projects: ActiveProjectRun[] = [];
    list.forEach((candidate, index) => {
      if (!visibility[index]) return;
      const project = getProject(db, candidate.projectId) as { name?: unknown } | null;
      if (!project) return;
      projects.push({
        ...candidate,
        projectName: typeof project.name === 'string' ? project.name : null,
      });
    });
    projects.sort((a, b) => b.startedAt - a.startedAt);
    const body: ActiveProjectRunsResponse = { projects };
    res.json(body);
  });

  /**
   * Whether the home overview may list this project for this request. Same
   * standing as `GET /api/runs?projectId=` with one narrowing: a scoped request
   * only ever sees projects bound to ITS workspace, and a headerless one only
   * unbound local projects (none on a multi-user daemon). The read authority
   * runs against a discarding response, so a denial drops the row instead of
   * answering the whole request with an error.
   */
  async function activeProjectVisibleToRequest(
    req: ApiRequest,
    projectId: string,
    requestContext: ReturnType<typeof workspaceResourceContextFromRequest>,
  ): Promise<boolean> {
    const binding = ctx.projectStore?.getWorkspaceProjectByProjectId(db, projectId) ?? null;
    if (requestContext === null || requestContext === 'missing') {
      return !binding?.workspaceId && ctx.multiUser !== true;
    }
    if (!binding?.workspaceId || binding.workspaceId !== requestContext.workspaceId) return false;
    if (binding.resourceState === 'deleted') return false;
    // A teammate's personal project is theirs alone; skip it here rather than
    // asking the authority to refuse it on every refresh.
    if (
      binding.visibility === 'personal'
      && binding.createdByWorkspaceMemberId
      && binding.createdByWorkspaceMemberId !== requestContext.workspaceMemberId
    ) {
      return false;
    }
    if (!ctx.authorizeProjectRequest) return true;
    const ask = async (): Promise<{ allowed: boolean; definite: boolean }> => {
      const sink = discardingResponse(req);
      const allowed = await ctx.authorizeProjectRequest!(req, sink, projectId, { mode: 'read' });
      // Only a grant or a 403/404 is an answer; a 429/503 says nothing about
      // standing and must be asked again next time.
      return { allowed, definite: allowed || sink.statusCode === 403 || sink.statusCode === 404 };
    };
    // The overview refreshes every few seconds per open home; a connected
    // repository's read authority is a GitLab round trip, so remember each
    // signed-in member's definite answer briefly. Keyed by the authenticated
    // principal, never by headers alone; other principals ask every time.
    const principal = requestPrincipal(req);
    if (principal.kind !== 'user') return (await ask()).allowed;
    const cacheKey = `${principal.hubUserId}\u0000${requestContext.workspaceId}\u0000${requestContext.workspaceMemberId}\u0000${projectId}`;
    const now = Date.now();
    const cached = activeProjectReadCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.allowed;
    const { allowed, definite } = await ask();
    if (definite) {
      if (activeProjectReadCache.size > ACTIVE_PROJECT_READ_CACHE_MAX) activeProjectReadCache.clear();
      activeProjectReadCache.set(cacheKey, { allowed, expiresAt: now + ACTIVE_PROJECT_READ_CACHE_MS });
    }
    return allowed;
  }

  app.get('/api/runs/by-plugin-workflow/:workflowId', (req: ApiRequest, res: ApiResponse) => {
    let pluginWorkflowId: string;
    try {
      pluginWorkflowId = validatePluginWorkflowId(req.params.workflowId);
    } catch {
      return sendApiError(
        res,
        400,
        'PLUGIN_CONTRACT_REJECTED',
        'pluginWorkflowId must be a canonical UUID or ULID',
      );
    }
    const run = design.runs.findByPluginWorkflowId(pluginWorkflowId);
    const analytics =
      run?.externalPluginAnalytics
      && run.externalPluginAnalytics.externalPluginId
        === OPEN_DESIGN_PLUGIN_ID
        ? run.externalPluginAnalytics
        : null;
    if (!run || !analytics || !mayReadRun(req, run)) {
      return sendApiError(
        res,
        404,
        'NOT_FOUND',
        'plugin workflow run not found',
      );
    }
    res.json({
      runId: run.id,
      projectId: run.projectId,
      pluginWorkflowId,
      logicalRequestDigest: analytics.logicalRequestDigest,
      logicalRequestDigestVersion: analytics.logicalRequestDigestVersion,
      externalPluginContext: {
        id: analytics.externalPluginId,
        version: analytics.externalPluginVersion,
        distributionMechanism: analytics.distributionMechanism,
        publisherClass: analytics.publisherClass,
      },
    });
  });

  app.get('/api/runs/:id/result-package', async (req: ApiRequest, res: ApiResponse) => {
    const runId = routeParamId(req);
    if (!runId) return sendApiError(res, 400, 'BAD_REQUEST', 'run id missing');
    const requestedRun = design.runs.get(runId);
    if (!requestedRun) return sendApiError(res, 404, 'NOT_FOUND', 'run not found');
    if (!await authorizeRunProject(req, res, requestedRun, { mode: 'read' })) return;
    let task;
    try {
      task = getStrategyTaskExecutionByRunId(db, runId);
    } catch (error) {
      if (error instanceof InvalidStrategyTaskRecordError) {
        return sendApiError(res, 409, 'OD_NEXT_TASK_STATE_INVALID', error.message);
      }
      if (error instanceof InvalidFrozenSkillPackageError) {
        return sendApiError(res, 409, 'OD_NEXT_SKILL_SNAPSHOT_INVALID', error.message);
      }
      throw error;
    }
    const strategyRunId = task?.terminalRunId ?? task?.latestRunId;
    const resultRunId = strategyRunId ?? runId;
    const run = design.runs.get(resultRunId);
    if (!run) return sendApiError(res, 404, 'NOT_FOUND', 'run not found');
    if (!await authorizeRunProject(req, res, run, { mode: 'read' })) return;
    const status = statusWithStrategyTask(run);
    const project = run.projectId ? toProjectRecord(getProject(db, run.projectId)) : null;
    let files: ProjectFileEntry[] = [];
    if (project) {
      // A hydrated Run (daemon restarted since) carries neither the metadata
      // snapshot nor the sealed actor; the project record and the persisted
      // owner answer the same project root.
      const packageMetadata = run.projectMetadata ?? project.metadata ?? null;
      const owner = runOwnerIdentity(run);
      try {
        if (status.workspace?.storage?.kind === 'folder-backed') {
          const projectRoot = resolveProjectDir(PROJECTS_DIR, project.id, packageMetadata, { actor: owner });
          const projectRootStat = await fs.promises.stat(projectRoot);
          if (!projectRootStat.isDirectory()) {
            throw new Error('workspace root is not a directory');
          }
        }
        files = toProjectFiles(await listFiles(PROJECTS_DIR, project.id, { metadata: packageMetadata, actor: owner }));
      } catch (err) {
        // A GitLab-backed project with no owner to resolve a clone for is a
        // missing identity, not a broken workspace.
        if (err instanceof ProjectDirError) return sendApiError(res, err.status, err.code, err.message);
        return sendApiError(
          res,
          500,
          'WORKSPACE_ENUMERATION_FAILED',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    const artifacts = files
      .filter((file): file is ProjectFileEntry & { artifactManifest: ArtifactManifest } =>
        Boolean(file.artifactManifest && typeof file.artifactManifest === 'object'),
      )
      .map((file) => ({
        file: file.name,
        kind: typeof file.artifactManifest.kind === 'string'
          ? file.artifactManifest.kind
          : file.artifactKind ?? null,
        renderer: typeof file.artifactManifest.renderer === 'string'
          ? file.artifactManifest.renderer
          : null,
        title: typeof file.artifactManifest.title === 'string'
          ? file.artifactManifest.title
          : file.name,
        status: typeof file.artifactManifest.status === 'string'
          ? file.artifactManifest.status
          : null,
        manifest: file.artifactManifest,
      }));
    const body: RunResultPackageResponse = {
      schema: RUN_RESULT_PACKAGE_SCHEMA,
      run: {
        id: status.id,
        status: status.status,
        projectId: status.projectId,
        conversationId: status.conversationId,
        assistantMessageId: status.assistantMessageId,
        agentId: status.agentId,
        createdAt: status.createdAt,
        updatedAt: status.updatedAt,
        ...(status.cancelRequested !== undefined
          ? { cancelRequested: status.cancelRequested }
          : {}),
        ...(status.exitCode !== undefined ? { exitCode: status.exitCode } : {}),
        ...(status.signal !== undefined ? { signal: status.signal } : {}),
        ...(status.error !== undefined ? { error: status.error } : {}),
        ...(status.errorCode !== undefined ? { errorCode: status.errorCode } : {}),
      },
      ...(status.strategyTask ? { strategyTask: status.strategyTask } : {}),
      workspace: status.workspace ?? {
        storage: { kind: 'od-owned', baseDir: null },
        provenance: null,
      },
      events: {
        logPath: status.eventsLogPath ?? null,
      },
      project: project
        ? {
            id: project.id,
            name: project.name,
            fileCount: files.length,
          }
        : null,
      artifacts,
    };
    res.json(body);
  });

  app.get('/api/runs/:id', async (req: ApiRequest, res: ApiResponse) => {
    const runId = routeParamId(req);
    if (!runId) return sendApiError(res, 400, 'BAD_REQUEST', 'run id missing');
    const run = design.runs.get(runId);
    if (!run) return sendApiError(res, 404, 'NOT_FOUND', 'run not found');
    if (!await authorizeRunProject(req, res, run, { mode: 'read' })) return;
    const status = statusWithStrategyTask(run);
    if (!design.runs.isTerminal(run.status)) {
      res.json(status);
      return;
    }
    // A blocked strategy verdict is the one place the client has to know
    // whether the USER still has the deliverable, which is a different question
    // from whether THIS run produced it (`deliverableValid`). A "继续" turn that
    // verifies finished work and correctly rewrites nothing answers `false` to
    // the second and `true` to the first, and the second answer is the one that
    // used to decide whether a red failure card appeared over a finished deck.
    // Computed only for that case so an ordinary status read costs no extra
    // project scan.
    const projectDeliverable = await projectDeliverableForBlockedStrategyTask(
      run,
      status,
    );
    if (
      typeof status.deliverableValid === 'boolean'
      && typeof status.deliverableValidation === 'string'
    ) {
      res.json({ ...status, ...projectDeliverable });
      return;
    }
    const touchedArtifactPaths = runTouchedArtifactPaths(run);
    const deliverable = await validateChatRunDeliverable({
      db,
      projectsRoot: PROJECTS_DIR,
      run,
      runStatus: run.status,
      artifactCount:
        typeof status.artifactCount === 'number' ? status.artifactCount : 0,
      ...(touchedArtifactPaths
        ? { touchedPaths: touchedArtifactPaths }
        : {}),
    });
    design.runs.setDeliverableValidation?.(run, deliverable);
    res.json({
      ...status,
      ...projectDeliverable,
      deliverableValid: deliverable.valid,
      deliverableValidation: deliverable.validation,
      ...(deliverable.entryFile
        ? { deliverableEntryFile: deliverable.entryFile }
        : {}),
      ...(deliverable.artifactKind
        ? { deliverableArtifactKind: deliverable.artifactKind }
        : {}),
    });
  });

  app.get('/api/runs/:id/events', async (req: ApiRequest, res: ApiResponse) => {
    const runId = routeParamId(req);
    if (!runId) return sendApiError(res, 400, 'BAD_REQUEST', 'run id missing');
    const run = design.runs.get(runId);
    if (!run) return sendApiError(res, 404, 'NOT_FOUND', 'run not found');
    if (!await authorizeRunProject(
      req,
      res,
      run,
      { mode: 'read', allowNavigationQuery: true },
    )) return;
    design.runs.stream(run, req, res);
  });

  app.get('/api/runs/:id/agui', async (req: ApiRequest, res: ApiResponse) => {
    const runId = routeParamId(req);
    if (!runId) return sendApiError(res, 400, 'BAD_REQUEST', 'run id missing');
    const run = design.runs.get(runId);
    if (!run) return sendApiError(res, 404, 'NOT_FOUND', 'run not found');
    if (!await authorizeRunProject(
      req,
      res,
      run,
      { mode: 'read', allowNavigationQuery: true },
    )) return;
    const { encodeOdEventForAgui } = await import('@open-design/agui-adapter');
    const sse = createSseResponse(res);
    const lastEventId = Number(req.get('Last-Event-ID') || req.query.after || 0);
    const emitMapped = (record: RunEventRecord) => {
      const nativeEvent = toOdNativeEvent(record);
      if (!nativeEvent) return;
      const mapped = encodeOdEventForAgui(
        nativeEvent,
        { runId: run.id, seq: record.id, now: Date.now() },
      );
      if (mapped) sse.send(mapped.kind, mapped, record.id);
    };
    for (const record of run.events) {
      if (!Number.isFinite(lastEventId) || record.id > lastEventId) emitMapped(record);
    }
    if (design.runs.isTerminal(run.status)) {
      sse.end();
      return;
    }
    const adapterClient = {
      send: (event: string, data: unknown, id?: number) => {
        const nativeEvent = toOdNativeEvent({
          id: id ?? 0,
          event,
          data,
          timestamp: Date.now(),
        });
        if (!nativeEvent) return;
        const ctx = id === undefined
          ? { runId: run.id, now: Date.now() }
          : { runId: run.id, seq: id, now: Date.now() };
        const mapped = encodeOdEventForAgui(nativeEvent, ctx);
        if (mapped) sse.send(mapped.kind, mapped, id);
      },
      end:     () => sse.end(),
      cleanup: () => sse.cleanup?.(),
    };
    run.clients.add(adapterClient);
    res.on('close', () => {
      run.clients.delete(adapterClient);
      sse.cleanup?.();
    });
  });

  app.post('/api/runs/:id/cancel', async (req: ApiRequest, res: ApiResponse) => {
    const runId = routeParamId(req);
    if (!runId) return sendApiError(res, 400, 'BAD_REQUEST', 'run id missing');
    const run = design.runs.get(runId);
    if (!run) return sendApiError(res, 404, 'NOT_FOUND', 'run not found');
    const requestedScope = { projectId: run.projectId, conversationId: run.conversationId };
    const authorizedScopes = new Map<string, { projectId: string | null; conversationId: string | null; actorUserId: string | null | undefined }>();
    let mutationAuthority: CapturedRunMutationAuthority | null = null;
    if (multiUser) {
      try { mutationAuthority = ctx.captureRunMutationAuthority?.(req, res) ?? null; }
      catch { return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'Current cancellation authority could not be established.'); }
      if (!mutationAuthority || !run.projectId) return sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'Current project write access is required to cancel this run.');
    }
    const targetIsCurrent = (target: ChatRun): boolean => {
      if (!multiUser) return true;
      const current = design.runs.get(target.id);
      const expected = authorizedScopes.get(target.id);
      if (!current || !expected || current.projectId !== expected.projectId || current.conversationId !== expected.conversationId
        || current.projectId !== requestedScope.projectId || current.conversationId !== requestedScope.conversationId
        || target.projectId !== requestedScope.projectId || target.conversationId !== requestedScope.conversationId
        || current.actorUserId !== expected.actorUserId || target.actorUserId !== expected.actorUserId) {
        sendApiError(res, 409, 'STRATEGY_TASK_CANCEL_CONFLICT', 'The cancellation Run target changed.');
        return false;
      }
      if (!mutationAuthority!.isCurrent(target)) {
        sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'Current project write access is required to cancel this run.');
        return false;
      }
      return true;
    };
    const authorizeCancelTarget = async (target: ChatRun): Promise<boolean> => {
      if (!multiUser) return authorizeRunProject(req, res, target, { mode: 'write', capability: 'writeFiles' });
      authorizedScopes.set(target.id, { projectId: target.projectId, conversationId: target.conversationId, actorUserId: target.actorUserId });
      try { if (!await mutationAuthority!.authorize(target)) return false; }
      catch { sendApiError(res, 503, 'HUB_UNAVAILABLE', 'Current project write access could not be verified.'); return false; }
      return targetIsCurrent(target);
    };
    if (!await authorizeCancelTarget(run)) return;
    // Conversation ownership: the run's starter, the conversation's owner, or
    // — the escape hatch for a stuck run — a GitLab Maintainer+ of the group.
    if (run.projectId && !await conversationOwnership.enforce(req, res, {
      op: 'cancel',
      projectId: run.projectId,
      conversationId: run.conversationId,
      runStarterUserId: run.actorUserId ?? null,
      isMaintainer: async () => (mutationAuthority?.verifiedGitLabAccessLevel?.() ?? 0) >= CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL
        || (await ctx.projectMaintainerForRequest?.(req, run.projectId!)) === true,
    })) return;
    let task;
    try {
      task = getStrategyTaskExecutionByRunId(db, runId);
    } catch (error) {
      if (error instanceof InvalidStrategyTaskRecordError) {
        return sendApiError(res, 409, 'OD_NEXT_TASK_STATE_INVALID', error.message);
      }
      if (error instanceof InvalidFrozenSkillPackageError) {
        return sendApiError(res, 409, 'OD_NEXT_SKILL_SNAPSHOT_INVALID', error.message);
      }
      throw error;
    }
    const activeRunId = task?.activeRunId;
    const activeRun = activeRunId ? design.runs.get(activeRunId) : null;
    let cancelRun = activeRun ?? run;
    if (cancelRun.id !== run.id && !await authorizeCancelTarget(cancelRun)) return;
    let authorizedRunId = cancelRun.id;
    const authorizeSelectedPhysicalRun = async (physicalRunId: string): Promise<boolean> => {
      if (!multiUser) return true;
      const candidate = design.runs.get(physicalRunId);
      if (!candidate) {
        sendApiError(res, 409, 'STRATEGY_TASK_CANCEL_CONFLICT', 'The active cancellation Run is unavailable.');
        return false;
      }
      if (candidate.id !== authorizedRunId) {
        if (!await authorizeCancelTarget(candidate)) return false;
        authorizedRunId = candidate.id;
      }
      if (!targetIsCurrent(run) || !targetIsCurrent(candidate)) return false;
      cancelRun = candidate;
      return true;
    };
    let taskForCancel = task;
    if (taskForCancel && !['completed', 'blocked', 'canceled'].includes(taskForCancel.outcome)) {
      let canceled = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const physicalRunId = taskForCancel.activeRunId ?? cancelRun.id;
        if (multiUser && !await authorizeSelectedPhysicalRun(physicalRunId)) return;
        try {
          canceled = cancelStrategyTaskExecution(db, {
            taskExecutionId: taskForCancel.taskExecutionId,
            expectedRevision: taskForCancel.revision,
          });
          cancelRun = design.runs.get(physicalRunId) ?? cancelRun;
          break;
        } catch (error) {
          if (!(error instanceof StrategyTaskTransitionConflictError)) throw error;
          const latest = getStrategyTaskExecutionByRunId(db, cancelRun.id)
            ?? getStrategyTaskExecutionByRunId(db, runId);
          if (!latest) throw error;
          if (multiUser && latest.taskExecutionId !== taskForCancel.taskExecutionId) {
            return sendApiError(res, 409, 'STRATEGY_TASK_CANCEL_CONFLICT', 'The cancellation task identity changed.');
          }
          taskForCancel = latest;
          if (['completed', 'blocked', 'canceled'].includes(latest.outcome)) {
            if (multiUser && !await authorizeSelectedPhysicalRun(latest.activeRunId ?? cancelRun.id)) return;
            canceled = latest;
            break;
          }
        }
      }
      if (!canceled || !['completed', 'blocked', 'canceled'].includes(canceled.outcome)) {
        return sendApiError(
          res,
          409,
          'STRATEGY_TASK_CANCEL_CONFLICT',
          'strategy task changed while cancellation was being applied',
        );
      }
      cancelRun.strategyTask = projectStrategyTask(canceled, cancelRun.id);
    }
    // Logical CAS wins before physical finish: the emitted end frame therefore
    // carries the terminal task projection and can never advertise a running
    // task after the cancel response already succeeded.
    if (!targetIsCurrent(run) || !targetIsCurrent(cancelRun)) return;
    await design.runs.cancel(cancelRun, 'user_stop');
    const body = { ok: true, run: statusWithStrategyTask(cancelRun) };
    res.json(body);
  });

  // B11 「引导对话」 — steer the turn that is ALREADY running.
  //
  // The sibling `/cancel` above is the interrupt path: it stops the turn and
  // the caller re-sends. This one is the opposite — the turn keeps everything
  // it has done and one more `user` frame goes down the child's still-open
  // stdin, so the model reads the correction mid-flight. Admissibility is
  // decided once, in `classifyRunSteering`; this route only translates the
  // verdict into HTTP and makes the delivered message durable.
  app.post('/api/runs/:id/steer', async (req: ApiRequest, res: ApiResponse) => {
    const runId = routeParamId(req);
    if (!runId) return sendApiError(res, 400, 'BAD_REQUEST', 'run id missing');
    const run = design.runs.get(runId);
    if (!run) return sendApiError(res, 404, 'NOT_FOUND', 'run not found');
    if (!await authorizeRunProject(
      req,
      res,
      run,
      { mode: 'write', capability: 'writeFiles' },
    )) return;
    if (run.projectId && !await conversationOwnership.enforce(req, res, {
      op: 'steer',
      projectId: run.projectId,
      conversationId: run.conversationId,
    })) return;
    const requestBody = toJsonRecord(req.body);
    const rawText = typeof requestBody.text === 'string' ? requestBody.text : '';
    const text = rawText.trim();
    if (!text) {
      return sendApiError(
        res,
        400,
        'BAD_REQUEST',
        'text is required and must be a non-empty string',
      );
    }
    const runtimeAccepts = runtimeAcceptsMidTurnInput(
      typeof run.agentId === 'string' ? getAgentDef(run.agentId) : null,
    );
    const outcome = design.runs.steer(run, text, runtimeAccepts);
    if (!outcome.ok) {
      // Two distinct codes on purpose: `UNSUPPORTED` is permanent for this
      // agent (the caller should stop offering the affordance), the closed
      // ones mean "this turn is past taking input — send it as a new turn".
      if (outcome.refusal === 'runtime_unsupported') {
        return sendApiError(
          res,
          409,
          'RUN_STEERING_UNSUPPORTED',
          `agent ${run.agentId ?? 'unknown'} cannot take a mid-turn message: `
          + 'its stdin is closed together with the opening prompt',
          { retryable: false, details: { refusal: outcome.refusal } },
        );
      }
      return sendApiError(
        res,
        409,
        'RUN_STEERING_CLOSED',
        outcome.refusal === 'run_terminal'
          ? 'run already finished; send the message as a new turn'
          : 'the turn already ended and stopped reading input; send the message as a new turn',
        { retryable: false, details: { refusal: outcome.refusal } },
      );
    }
    // Durability. Without this row the user reloads and their own words are
    // gone — the model acted on something the transcript never recorded. It is
    // written only AFTER a successful delivery, so a refused steer leaves no
    // trace, and it goes in as `role: 'user'` because that is who wrote it:
    // any other role would misattribute it, and the next turn's flattened
    // transcript would drop the instruction the model was actually given.
    // Position is append-only, so it lands after the assistant turn it steered
    // — which is exactly when the user said it.
    const messageId = randomUUID();
    if (run.conversationId) {
      const now = Date.now();
      upsertMessage(db, run.conversationId, {
        id: messageId,
        role: 'user',
        content: text,
        startedAt: now,
        endedAt: now,
      });
      if (typeof run.projectId === 'string' && run.projectId) {
        updateProject(db, run.projectId, {});
      }
    }
    res.json({
      ok: true,
      delivered: true,
      messageId,
      run: design.runs.statusBody(run),
    });
  });

  app.post('/api/chat', async (req: ApiRequest, res: ApiResponse) => {
    if (ctx.lifecycle.isDaemonShuttingDown()) {
      return sendApiError(res, 503, 'UPSTREAM_UNAVAILABLE', 'daemon is shutting down');
    }
    const requestBody = toJsonRecord(req.body);
    // H5 V2: same rule as `/api/runs` — a page-states run has one entry route.
    if (requestBody.variantExpansion !== undefined) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'A page-states run is started through POST /api/projects/:id/files/<page>/variants/expand.');
    }
    const mediaExecution = parseMediaExecutionPolicyInput(requestBody.mediaExecution);
    if (!mediaExecution.ok) {
      return sendApiError(res, 400, 'BAD_REQUEST', mediaExecution.message);
    }
    let chatProject: ProjectRecord | null = null;
    if (typeof requestBody.projectId === 'string' && requestBody.projectId) {
      try {
        chatProject = toProjectRecord(getProject(db, requestBody.projectId));
        assertSandboxProjectRootAvailable(chatProject?.metadata);
      } catch (err) {
        if (err instanceof SandboxImportedProjectError) {
          return sendApiError(res, 400, 'BAD_REQUEST', err.message);
        }
        throw err;
      }
    }
    // A chat run may only attach to a conversation owned by its own project.
    // Without this guard, pairing projectId=A with a conversationId owned by
    // project B runs in A's cwd but pins messages and the native session under
    // B — corrupting B's history and resume identity. Mirror the ownership
    // check the sibling routes already enforce (handoff.ts, terminal.ts).
    if (typeof requestBody.projectId === 'string' && requestBody.projectId &&
        typeof requestBody.conversationId === 'string' && requestBody.conversationId) {
      const chatConversation = getConversation(db, requestBody.conversationId);
      if (chatConversation && chatConversation.projectId !== requestBody.projectId) {
        return sendApiError(res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
      }
    }
    let authorizedBoundMutation = false;
    if (typeof requestBody.projectId === 'string' && requestBody.projectId) {
      const authorization = await authorizeRunProjectBeforePluginResolution(
        req,
        res,
        requestBody.projectId,
      );
      if (!authorization.ok) return;
      authorizedBoundMutation = authorization.authorizedBoundMutation;
      // Sending into a conversation (a new turn, a question-form answer, a
      // message with attachments) is the conversation owner's alone.
      if (!await conversationOwnership.enforce(req, res, {
        op: 'send',
        projectId: requestBody.projectId,
        conversationId: typeof requestBody.conversationId === 'string' ? requestBody.conversationId : null,
      })) return;
    }
    const conversationReferencesPrompt = await conversationReferencesPromptFor(req, res, requestBody.conversationReferences ?? toJsonRecord(requestBody.context).conversationReferences);
    if (conversationReferencesPrompt === null) return;
    let clarificationResolution;
    try {
      clarificationResolution = resolveClarificationContinuation(requestBody);
    } catch (error) {
      if (
        error instanceof InvalidFrozenSkillPackageError
        || error instanceof InvalidStrategyTaskRecordError
      ) {
        return sendApiError(
          res,
          409,
          error instanceof InvalidFrozenSkillPackageError
            ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
            : 'OD_NEXT_TASK_STATE_INVALID',
          error.message,
        );
      }
      throw error;
    }
    if (clarificationResolution.kind === 'error') {
      return sendApiError(
        res,
        clarificationResolution.status,
        clarificationResolution.code,
        clarificationResolution.message,
      );
    }
    const clarificationContinuation = clarificationResolution.kind === 'continuation'
      ? clarificationResolution.value
      : null;
    const clarificationTask = clarificationContinuation?.task ?? null;
    const actor = deriveRunActor(req, res);
    if (actor === undefined) return;
    if (await rejectUnresolvableDesignTemplate(res, requestBody, chatProject, actor)) return;
    {
      if (clarificationTask && !getAgentDef(clarificationTask.selectedAgentId)) {
        return refuseRemovedClarificationAgent(res, clarificationTask.selectedAgentId);
      }
      const requestedChatAgent = clarificationTask
        ? clarificationTask.selectedAgentId
        : typeof requestBody.agentId === 'string' && requestBody.agentId ? requestBody.agentId : null;
      const gated = await gateRunAgent(req, res, {
        requested: requestedChatAgent,
        explicit: Boolean(requestedChatAgent),
        preferred: null,
        projectId: typeof requestBody.projectId === 'string' && requestBody.projectId ? requestBody.projectId : null,
      });
      if (gated === undefined) return;
      // A stale or absent agent id resolves to the connected one the gate picked.
      if (gated && !clarificationTask && gated !== requestBody.agentId) requestBody.agentId = gated;
    }
    const byokMeta = byokMetaForRequest(
      requestBody,
      clarificationTask ? clarificationTask.selectedAgentId : (typeof requestBody.agentId === 'string' ? requestBody.agentId : null),
      res,
    );
    if (byokMeta === undefined) return;
    const meta: RunCreateMeta = {
      ...withoutSensitiveRunInput(requestBody),
      ...byokMeta,
      mediaExecution: mediaExecution.policy,
      ...(chatProject?.metadata ? { projectMetadata: chatProject.metadata } : {}),
      workspaceScope: null,
      ...(conversationReferencesPrompt ? { conversationReferencesPrompt } : {}),
    };
    // The request validated; an ownerless conversation becomes the sender's
    // now, re-checked so a teammate who claimed it meanwhile wins.
    if (typeof requestBody.conversationId === 'string' && !conversationOwnership.claimForRequester(req, res, requestBody.conversationId)) return;
    if (!(await applyRequirementsDocMeta(res, meta, chatProject ?? null, actor, Boolean(clarificationContinuation)))) return;
    if (clarificationContinuation) {
      applyClarificationContinuationMeta(meta, clarificationContinuation);
      meta.odNextTaskInputSnapshot = design.runs.get(
        clarificationContinuation.sourceRunId,
      )?.odNextTaskInputSnapshot ?? null;
    }
    // Mirror the POST /api/runs ownership check: the assistantMessageId must
    // reference an assistant message in THIS conversation, or the run mutates a
    // row it does not own via the id-only writers (#6418 review).
    const chatAssistantMessageId =
      typeof meta.assistantMessageId === 'string' && meta.assistantMessageId
        ? meta.assistantMessageId
        : null;
    if (chatAssistantMessageId) {
      // Without a resolvable conversation there is nothing to validate the
      // assistantMessageId against — the run would mutate a row it does not
      // own via the id-only writers (nettee on #6418).
      if (typeof meta.conversationId !== 'string' || !meta.conversationId) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'assistantMessageId requires a conversation');
      }
      const chatConversation = getConversation(db, meta.conversationId);
      if (
        !chatConversation
        || (
          typeof meta.projectId === 'string'
          && meta.projectId
          && chatConversation.projectId !== meta.projectId
        )
      ) {
        return sendApiError(res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
      }
      const existingAssistantPin = db
        .prepare(
          `SELECT role, conversation_id AS conversationId, run_id AS runId, run_status AS runStatus FROM messages WHERE id = ?`,
        )
        .get(chatAssistantMessageId) as
        | { role?: unknown; conversationId?: unknown; runId?: unknown; runStatus?: unknown }
        | undefined;
      if (existingAssistantPin && existingAssistantPin.role !== 'assistant') {
        return sendApiError(
          res,
          409,
          'INVALID_ASSISTANT_MESSAGE',
          'assistantMessageId must reference an assistant message',
        );
      }
      if (
        existingAssistantPin
        && existingAssistantPin.conversationId !== meta.conversationId
      ) {
        return sendApiError(
          res,
          409,
          'IDEMPOTENCY_CONFLICT',
          'assistantMessageId belongs to a different conversation',
        );
      }
    }
    if (typeof meta.projectId === 'string' && meta.projectId) {
      const preparedWorkspaceScope =
        await prepareRunWorkspaceScope(
          req,
          res,
          meta.projectId,
          meta.agentId,
          authorizedBoundMutation,
        );
      if (!preparedWorkspaceScope.ok) return;
      meta.workspaceScope = preparedWorkspaceScope.workspaceScope;
    }
    const chatPluginId = clarificationTask?.strategyId
      ?? (typeof requestBody.pluginId === 'string' ? requestBody.pluginId : null);
    // Same authority as POST /api/runs: the validated task and frozen snapshot
    // own an internal continuation; it is not a newly requested public plugin.
    const internalStrategyContinuation = Boolean(
      clarificationTask?.strategyId === 'od-next-strategy'
      && clarificationContinuation?.snapshot.pluginId === clarificationTask.strategyId
      && clarificationContinuation.snapshot.strategy?.id === clarificationTask.strategyId,
    );
    if (
      !internalStrategyContinuation
      && chatPluginId
      && ctx.plugins.authorizePluginRequest
      && !await ctx.plugins.authorizePluginRequest(req, res, chatPluginId)
    ) return;
    if (
      typeof meta.projectId === 'string'
      && meta.projectId
      && !requestedSnapshotBelongsToProject(
        res,
        meta.projectId,
        meta.appliedPluginSnapshotId,
      )
    ) return;
    meta.requestFingerprint = runRequestFingerprint(
      meta,
      clarificationContinuation?.snapshot,
    );
    let preparedRun;
    try {
      preparedRun = internalRuns.prepare({
        meta,
        actor,
        ...(clarificationContinuation && !clarificationContinuation.retry
          ? {
              beforeClaimCommit: (candidate) => {
                beginStrategyClarification(db, {
                  taskExecutionId: clarificationContinuation.task.taskExecutionId,
                  sourceRunId: clarificationContinuation.sourceRunId,
                  nextRunId: candidate.id,
                  answer: clarificationContinuation.answer,
                });
              },
            }
          : {}),
      });
    } catch (error) {
      if (replyRunActorPreparationError(res, error)) return;
      if (error instanceof InvalidStrategyTaskRecordError) {
        return sendApiError(res, 409, 'OD_NEXT_TASK_STATE_INVALID', error.message);
      }
      if (clarificationContinuation) {
        return sendApiError(
          res,
          409,
          'STRATEGY_TASK_TRANSITION_CONFLICT',
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
    if (preparedRun.kind === 'idempotency_conflict') {
      return sendApiError(
        res,
        409,
        'IDEMPOTENCY_CONFLICT',
        'clientRequestId is already associated with a different logical run request',
      );
    }
    // F11c C5: an idempotent replay / resume of another user's Run is refused
    // before anything is started or streamed.
    if (preparedRun.run.actorUserId && actor?.hubUserId !== preparedRun.run.actorUserId) {
      return sendApiError(res, 403, 'RUN_ACTOR_MISMATCH', 'this run belongs to another user');
    }
    if (preparedRun.kind === 'ready' && preparedRun.creationKind === 'created') {
      const blockingRun = activeRunBlockingDesignSystemEnrichment(design.runs, {
        conversationId: meta.conversationId,
        analyticsHints: meta.analyticsHints,
        excludeRunId: preparedRun.run.id,
      });
      if (blockingRun) {
        design.runs.drop(preparedRun.run);
        return sendApiError(
          res,
          409,
          'DESIGN_SYSTEM_ENRICHMENT_IN_PROGRESS',
          'a design-system enrichment run is already active for this conversation',
          {
            details: {
              kind: 'design_system_enrichment_in_progress',
              runId: blockingRun.id,
              conversationId: blockingRun.conversationId ?? '',
            },
          },
        );
      }
    }
    const run = preparedRun.run;
    if (preparedRun.kind === 'reused') {
      let strategyTask;
      try {
        const task = strategyTaskForRun(run);
        strategyTask = task ? projectStrategyTask(task, run.id) : null;
      } catch (error) {
        if (
          error instanceof InvalidFrozenSkillPackageError
          || error instanceof InvalidStrategyTaskRecordError
        ) {
          return sendApiError(
            res,
            409,
            error instanceof InvalidFrozenSkillPackageError
              ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
              : 'OD_NEXT_TASK_STATE_INVALID',
            error.message,
          );
        }
        throw error;
      }
      if (strategyTask) run.strategyTask = strategyTask;
      design.runs.stream(run, req, res);
      return;
    }
    if (preparedRun.kind === 'assistant_claim_conflict') {
      return sendApiError(
        res,
        409,
        'RUN_IN_PROGRESS',
        'assistantMessageId is already bound to an active run',
      );
    }
    if (preparedRun.kind === 'resume_not_allowed') {
      return sendApiError(
        res,
        409,
        'RUN_NOT_RESUMABLE',
        'Only a failed resumable run can be resumed with the same request',
      );
    }
    if (clarificationContinuation) {
      try {
        linkSnapshotToRun(db, clarificationContinuation.task.snapshotId, run.id);
      } catch {
        // The locked snapshot remains on the in-memory Run; linking is best-effort.
      }
    }
    let strategyTask;
    try {
      const task = strategyTaskForRun(run);
      strategyTask = task ? projectStrategyTask(task, run.id) : null;
    } catch (error) {
      if (
        error instanceof InvalidFrozenSkillPackageError
        || error instanceof InvalidStrategyTaskRecordError
      ) {
        design.runs.fail(
          run,
          error instanceof InvalidFrozenSkillPackageError
            ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
            : 'OD_NEXT_TASK_STATE_INVALID',
          error.message,
        );
        design.runs.stream(run, req, res);
        return;
      }
      throw error;
    }
    if (strategyTask) run.strategyTask = strategyTask;
    design.runs.stream(run, req, res);
    reconcileAssistantMessageOnRunEnd(db, design.runs, run);
    const executionMeta: RunCreateMeta = {
      ...meta,
      ...(requestBody.byokProvider !== undefined && !meta.byokProfileRef
        ? { byokProvider: requestBody.byokProvider }
        : {}),
    };
    internalRuns.start(
      run,
      { body: requestBody, requestAnalyticsContext: readAnalyticsContext(req) },
      () => startChatRun(executionMeta, run),
      actor,
    );
  });
}

export const __forTestWithoutSensitiveRunInput = withoutSensitiveRunInput;
