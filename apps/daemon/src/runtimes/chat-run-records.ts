// Shapes and narrowing guards for the loosely-typed rows the run routes and
// the run analytics lifecycle both read.
//
// These live outside `routes/runs.ts` so the analytics lifecycle can consume
// them without importing the route module back — a run's project row and its
// touched-artifact list are facts about the run, not about HTTP.
//
// Each guard takes the narrowest shape it actually reads rather than the full
// `ChatRun`, so a caller can hand over any object that carries those fields.

import type {
  ChatMessage,
  ProjectDocumentDelivery, ProjectDocumentDeliveryIntent,
  ChatRunStatus,
  ChatRunStatusResponse,
  ChatVariantExpansionRef,
  PageDesignedFrom,
  CredentialOrigin,
  CredentialSourceKind,
  MediaExecutionPolicy,
  MergeProjectSpecResult,
  NativeSessionRecoveryMetadata,
  ProjectMetadata as ContractProjectMetadata,
  ProjectSpecRequest,
  StrategyTaskProjectionV2,
} from '@open-design/contracts';
import { normalizeProjectDocumentDelivery } from '@open-design/contracts';
import type { TrackingRunRetryStrategy } from '@open-design/contracts/analytics';
import type { ChildProcess } from 'node:child_process';
import type { AnalyticsContext } from '../analytics.js';
import type { RunActor } from '../auth/principal.js';
import type { RunArtifactBaseline } from '../run-artifact-fs.js';
import type {
  PerRequestUsageLedger,
  RunEventForAnalyticsObservability,
  RunTelemetryTimestamps,
} from '../run-analytics-observability.js';
import type { RunSideEffectLedger } from './run-lifecycle-analytics.js';
import type { RunArtifactDiff } from '../run-artifact-fs.js';
import type {
  RunDiagnosticsAnalytics,
  RunEventForDiagnostics,
} from '../run-diagnostics.js';
import type { RunEventForFailureClassification } from '../run-failure-classification.js';
import type { RunWorkspaceScope } from './project-workspace-scope.js';
import type { OdNextRolloutDecision } from '../strategies/od-next/rollout.js';
import type { OdNextTaskInputSnapshotDescriptor } from '../strategies/od-next/task-input-snapshot.js';
import type { RunTerminalLifecycleV1 } from '../observability/run-terminal-lifecycle.js';
import type { BrowserUseRunState } from '@open-design/contracts';
import type { PromptStackTelemetry } from '../prompt-telemetry.js';
import type { IsolationHandle } from '../services/execution-isolation/index.js';
import type { RunCredentialRouteInfo } from '../services/run-credentials.js';
import type { RunAttemptAgentSession } from './run-termination.js';

import { getProject } from '../db.js';
import {
  validateProjectDeliverable,
  validateRunDeliverable,
  type RunDeliverableValidationResult,
} from '../run-deliverable-validation.js';
import { runOwnerIdentity } from './run-owner.js';

export type JsonRecord = Record<string, unknown>;

/** The classifier fields a retry chain keeps about its originating failure. */
export interface RunRetryFailureSummary {
  failure_category?: string;
  failure_detail?: string;
  failure_stage?: string;
  retryable?: boolean;
  user_action?: string;
  terminal_trigger?: string;
}
export type ProjectMetadata = (Partial<ContractProjectMetadata> & JsonRecord) | null | undefined;

/** The client cannot claim a document verdict; only its owned physical Run can. */
export function projectDocumentDeliveryMessageFields(
  run: Pick<ChatRun, 'id' | 'projectId' | 'conversationId' | 'assistantMessageId' | 'deliveryIntent'>,
  status: Pick<ChatRunStatusResponse, 'id' | 'projectId' | 'conversationId' | 'status'> & { projectDocumentDelivery?: unknown },
  message: { id: string; role: unknown; runId: unknown },
  projectId: string, conversationId: string,
): Pick<ChatMessage, 'projectDocumentDelivery'> {
  if (run.deliveryIntent !== 'project-document' || message.role !== 'assistant'
    || run.id !== message.runId || run.assistantMessageId !== message.id
    || run.projectId !== projectId || run.conversationId !== conversationId
    || status.id !== run.id || status.projectId !== projectId || status.conversationId !== conversationId
    || !['succeeded', 'failed', 'canceled'].includes(status.status)) return {};
  const result = normalizeProjectDocumentDelivery(status.projectDocumentDelivery);
  return result && result.runId === run.id && result.projectId === projectId && result.conversationId === conversationId
    ? { projectDocumentDelivery: result } : {};
}

export interface ProjectRecord {
  id: string;
  name: string;
  createdAt?: number;
  updatedAt?: number;
  skillId?: string | null;
  designSystemId?: string | null;
  metadata?: ProjectMetadata;
  appliedPluginSnapshotId?: string | null;
}

export function toJsonRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

export function toProjectRecord(value: unknown): ProjectRecord | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as JsonRecord;
  return typeof record.id === 'string'
    ? value as ProjectRecord
    : null;
}

/** The run facts `validateChatRunDeliverable` reads. */
export interface RunForDeliverableValidation {
  projectId: string | null;
  projectMetadata?: ProjectMetadata;
  /** F14c: whose clone a GitLab-backed project is probed in (`runOwnerIdentity`). */
  actor?: { hubUserId: string } | null;
  actorUserId?: string | null;
}

export async function validateChatRunDeliverable(input: {
  db: Parameters<typeof getProject>[0];
  projectsRoot: string;
  run: RunForDeliverableValidation;
  runStatus: Parameters<typeof validateRunDeliverable>[0]['runStatus'];
  artifactCount: number;
  touchedPaths?: string[];
}): Promise<RunDeliverableValidationResult> {
  const project = input.run.projectId
    ? toProjectRecord(getProject(input.db, input.run.projectId))
    : null;
  return validateRunDeliverable({
    projectsRoot: input.projectsRoot,
    projectId: input.run.projectId,
    projectMetadata:
      project?.metadata ?? input.run.projectMetadata ?? null,
    actor: runOwnerIdentity(input.run),
    runStatus: input.runStatus,
    artifactCount: input.artifactCount,
    ...(input.touchedPaths ? { touchedPaths: input.touchedPaths } : {}),
  });
}

/**
 * Does the project this run belongs to hold a usable canonical deliverable?
 *
 * The presentation-side question, resolved through the same project record
 * lookup as `validateChatRunDeliverable` so both answers describe one project.
 * Never feed it to a completion gate — see `DeliverableValidationScope`.
 */
export async function validateChatProjectDeliverable(input: {
  db: Parameters<typeof getProject>[0];
  projectsRoot: string;
  run: RunForDeliverableValidation;
}): Promise<RunDeliverableValidationResult> {
  const project = input.run.projectId
    ? toProjectRecord(getProject(input.db, input.run.projectId))
    : null;
  return validateProjectDeliverable({
    projectsRoot: input.projectsRoot,
    projectId: input.run.projectId,
    projectMetadata:
      project?.metadata ?? input.run.projectMetadata ?? null,
    actor: runOwnerIdentity(input.run),
  });
}

/** The run facts `runTouchedArtifactPaths` reads. */
export interface RunForTouchedArtifactPaths {
  artifactOutcome?: { diff?: { touchedPaths?: unknown } } | undefined;
}

export function runTouchedArtifactPaths(
  run: RunForTouchedArtifactPaths,
): string[] | undefined {
  const diff = (
    run.artifactOutcome as
      | { diff?: { touchedPaths?: unknown } }
      | undefined
  )?.diff;
  return Array.isArray(diff?.touchedPaths)
    ? diff.touchedPaths.filter(
        (value): value is string => typeof value === 'string' && value.length > 0,
      )
    : undefined;
}

export interface RunEventRecord
  extends RunEventForAnalyticsObservability,
    RunEventForDiagnostics,
    RunEventForFailureClassification {
  id: number;
  event: string;
  data: unknown;
  timestamp?: number;
}

export interface SseClient {
  send(event: string, data: unknown, id?: number): void;
  end(): void;
  cleanup?(): void;
}

export interface ChatRun {
  deliveryIntent?: ProjectDocumentDeliveryIntent;
  projectDocumentDelivery?: ProjectDocumentDelivery;
  id: string;
  diagnosticIncidentIds?: string[];
  projectId: string | null;
  conversationId: string | null;
  assistantMessageId: string | null;
  clientRequestId?: string | null;
  requestFingerprint?: string | null;
  strategyRolloutDecision?: OdNextRolloutDecision | null;
  /** #29: the error class that made an OD Next request fall back before the Run existed. */
  odNextPrestartFailure?: string;
  /** #29: the `od_next_fallback` diagnostic was emitted for this run (once, on the first attempt). */
  odNextFallbackReported?: boolean;
  agentId: string | null;
  workspaceScope?: RunWorkspaceScope | null;
  model?: string | null;
  status: ChatRunStatus;
  createdAt: number;
  updatedAt: number;
  cancelRequested?: boolean;
  cancelOrigin?: ChatRunStatusResponse['cancelOrigin'];
  terminalTrigger?: ChatRunStatusResponse['terminalTrigger'];
  terminalLifecycle?: RunTerminalLifecycleV1;
  runtimeGenerationId?: string | null;
  exitCode?: number | null;
  signal?: string | null;
  error?: string | null;
  errorCode?: string | null;
  failureAction?: string | null;
  /** The classifier's `retryable` verdict for this run's failure. Independent of
   *  `failureAction`: a failure can be non-retryable and still carry an action
   *  other than `'none'`. `null` when the run has not failed / was not
   *  classified. */
  retryable?: boolean | null;
  projectMetadata?: ProjectMetadata;
  appliedPluginSnapshotId?: string | null;
  pluginId?: string | null;
  clientType?: 'desktop' | 'web' | 'external_mcp';
  sessionMode?: string | null;
  context?: Record<string, unknown> | null;
  events: RunEventRecord[];
  /** Latest validated prompt-budget projection; unlike events, this is not a tail ring. */
  promptBudgetDiagnostics?: Partial<RunDiagnosticsAnalytics> | null;
  clients: Set<SseClient>;
  analyticsContext?: AnalyticsContext;
  analyticsRecovery?: { context?: AnalyticsContext } | null;
  externalPluginAnalytics?: Record<string, unknown> | null;
  cumulativeRetryAttemptCount?: number;
  manualResumeAttemptCount?: number;
  artifactOriginStatus?:
    | 'matched'
    | 'missing_version'
    | 'digest_mismatch'
    | 'invalid_origin'
    | 'unknown';
  artifactVersionId?: string | undefined;
  /** F13e: the project version recorded at terminal success, when one was. */
  historyVersionId?: string;
  historyFilesChanged?: number;
  /** The version before `historyVersionId` on the line (annotation compare "before"). */
  historyParentVersionId?: string | null;
  /** What `historyVersionId` changed (≤200; A/M/D), for annotation back-links. */
  historyChanges?: Array<{ path: string; status: 'A' | 'M' | 'D' }>;
  /** Annotation lifecycle: the OD Next continuation that carries this run's annotation sends on. */
  annotationContinuationRunId?: string;
  /** Annotation ids this run carries (recorded at start by the annotation lifecycle). */
  annotationIds?: string[];
  /** F13e: another run shared this cwd while this one ran (attribution is per file). */
  artifactBaselineContended?: boolean;
  /**
   * F14g §5.3: a "Combine with the agent" run. cwd is `scratchRoot` (under the
   * user's run-tmp), the isolation subject is the clone's (`cloneRoot`); the
   * run-finish commit hook and own-line push return early — bytes enter
   * history only through the resolve accept.
   */
  resolve?: { sessionId: string; path: string; scratchRoot: string; cloneRoot: string };
  /** F14g: the two original runs behind a combine (theirs, mine) for lineage. */
  parentRunIds?: string[];
  deliverableValid?: boolean;
  deliverableValidation?: ChatRunStatusResponse['deliverableValidation'];
  deliverableEntryFile?: string;
  deliverableArtifactKind?: ChatRunStatusResponse['deliverableArtifactKind'];
  deliverableSyntaxRepair?: ChatRunStatusResponse['deliverableSyntaxRepair'];
  deliverableSyntaxValidation?: ChatRunStatusResponse['deliverableSyntaxValidation'];
  /** Shells staged for an OD Next prototype run, project-relative. */
  odNextStagedDeviceFrames?: string[];
  /** Run-finish observation: did the delivered entry carry the staged handset shell? */
  odNextDeviceShell?: {
    platform: 'ios' | 'android' | 'mobile-neutral';
    resolvedFrom: 'request-text' | 'project-metadata';
    entryFile: string;
    shellPresent: boolean;
  };
  /** Run-finish observation: how the delivered entry carries the staged layout primitives. */
  odNextLayoutPrimitives?: 'verbatim' | 'modified' | 'linked' | 'absent';
  analyticsTelemetry?: RunTelemetryTimestamps;
  resolvedModelId?: string | null;
  preflightAgentCliVersion?: string | null;
  // E-lite root-cause telemetry read at run_finished. `stdinBackpressure`: the
  // prompt write to child stdin was queued (pipe buffer full). `lastAgentActivityAt`:
  // the inactivity-watchdog clock, used to derive `last_progress_age_ms`.
  stdinBackpressure?: boolean;
  lastAgentActivityAt?: number;
  retryAttemptCount?: number;
  retryFinalResult?: string | undefined;
  retrySuppressedReason?: string | undefined;
  retryOriginalFailure?: RunRetryFailureSummary | undefined;
  /** The classification of the attempt that started the current retry chain (copied, not shared). */
  retryOriginFailure?: RunRetryFailureSummary | null;
  retryOriginErrorCode?: string | null;
  retryMaxAttempts?: number;
  retryStrategy?: TrackingRunRetryStrategy | null;
  /** Same-run native-session continuations (`--resume`) attempted so far. */
  nativeSessionContinueAttemptCount?: number;
  /** Set when a retry should continue the live native session instead of restarting cold. */
  nativeSessionContinuePending?: {
    sessionId: string;
    stablePromptHash: string;
    stablePromptSections: unknown;
    lastInputTokens: number | null;
  } | null;
  nativeSessionRecovery?: NativeSessionRecoveryMetadata | null;
  /** The resumed upstream session was gone; this attempt re-seeded a fresh one (at most once per run). */
  resumeAutoReseeded?: boolean;
  resumeAutoReseededFrom?: string | null;
  /** A terminal resumable failure on a session-resuming runtime: the chat offers Continue. */
  resumable?: boolean;
  failureCategory?: string | null;
  failureDetail?: string | null;
  /** Opaque execution-isolation ownership token for this attempt (`encodeOwnership`). */
  processGroupId?: string | number | null;
  /** Set by the run service when a terminal finish is deferred past a pending event flush. */
  pendingTerminalFinish?: unknown;
  /** Streamed text scanned for a `<question-form` marker (run-artifacts `runAskedUserQuestion`). */
  askUserScanText?: string;
  turnCompletedCleanly?: boolean;
  /** Total bytes a plain runtime wrote to stdout (the head is `plainArtifactStdout`). */
  plainStdoutTotalBytes?: number;
  doneKey?: string | null;
  completionMarkerTail?: string;
  completionMarkerAwaitingConclusion?: boolean;
  authenticatedDoneConclusion?: boolean;
  /** The live child process of the current attempt. */
  child?: ChildProcess | null;
  childPid?: number | null;
  /** The attached ACP / pi-rpc / profile-stdio / codex app-server session of the current attempt. */
  acpSession?: (RunAttemptAgentSession & { abort?(): void }) | null;
  /** The execution-isolation handle the current attempt was prepared with. */
  isolationHandle?: IsolationHandle;
  /** Claude stream-json: the child's stdin is still open for mid-turn user messages. */
  stdinOpen?: boolean;
  /** The runtime itself failed before any cancel was requested (the close classifier reads it). */
  runtimeFailureObservedBeforeCancellation?: boolean;
  /** The pending same-run retry restart, cleared when it fires. */
  retryRestartTimer?: ReturnType<typeof setTimeout> | null;
  /** The user text the attempt sent, for telemetry (absent on a native-session continue). */
  userPrompt?: string;
  reasoning?: string;
  serviceTier?: string;
  skillId?: string;
  /** The resolved credential route of the current attempt (names only). */
  credentialRoute?: RunCredentialRouteInfo | null;
  /** Set when the request asked for browser use the agent cannot provide. */
  browserUse?: BrowserUseRunState | null;
  /** Project-relative attachment paths the user message lists for the agent to read. */
  projectAttachmentPaths?: string[];
  promptTelemetry?: PromptStackTelemetry;
  /** Work-completeness signals folded off the stream (`captureRunWorkCompletenessSignals`): the latest TodoWrite `todos`, and a turn cut off by max_tokens. */
  lastTodoSnapshot?: unknown;
  truncatedMidTurn?: boolean;
  artifactOutcome?: {
    artifactCount: number;
    artifactsCreated?: number;
    artifactsModified?: number;
    designSystemCreated: boolean;
    previewModuleCount: number;
    filesWritten?: number;
    filesWrittenUnknown?: boolean;
    filesWrittenSource?: 'filesystem' | 'tool_stream' | 'unknown';
    /** The baseline's cwd when the outcome came from the filesystem diff. */
    projectRoot?: string;
    diff?: RunArtifactDiff;
  };
  /** Mirror of `artifactOutcome.artifactCount`, set together with it at run end. */
  artifactCount?: number;
  artifactPaths?: string[];
  /** Run-service terminal chokepoint hook; `startChatRun` chains the artifact-outcome resolver onto it. */
  onFinalize?: (() => void) | null;
  /** Truncation-proof per-run ledgers the run service folds every emitted event into. */
  sideEffectLedger?: RunSideEffectLedger;
  perRequestUsageLedger?: PerRequestUsageLedger;
  /** The run's media execution policy (`normalizeMediaExecutionPolicyForRun`). */
  mediaExecution?: MediaExecutionPolicy | undefined;
  /** A `plain` runtime's stdout accumulated up to the artifact cap (the text-artifact reply). */
  plainArtifactStdout?: string;
  /** H4: carried by a `project-document` run; `migrateFrom` names the legacy document a migration renames. */
  specRequest?: ProjectSpecRequest & { migrateFrom?: unknown };
  /** H5 V2: carried by a run that adds named states to one page (`POST …/variants/expand`). */
  variantExpansion?: ChatVariantExpansionRef;
  /** Document-first: the `designedFrom` record of a design run, fixed when the run was created. */
  requirementsDesignedFrom?: PageDesignedFrom;
  /** H4: the version current when the spec update was prepared (`POST /spec/update`). */
  specStartVersionId?: string | null;
  /** H4 §7.2: the Flow digest the run's prompt was composed against. */
  specFlowSourceDigest?: string | null;
  /** H4: the spec files this run's merge wrote; exempt from the run-end write guard, included in its version. */
  projectSpecWrittenPaths?: string[];
  projectSpecMerge?: MergeProjectSpecResult;
  designSystemId?: string | null;
  designSystemRequestedId?: string | null;
  designSystemSelectionSource?: string | null;
  designSystemDigest?: string | null;
  promptCache?: {
    stablePromptHash?: string;
    hit?: boolean;
    missReason?: string | null;
    changedSections?: string[] | null;
  };
  strategyTask?: StrategyTaskProjectionV2;
  odNextTaskInputSnapshot?: OdNextTaskInputSnapshotDescriptor | null;
  // F11c run.actor lifecycle (§3.2). `actor` is the sealed in-memory actor;
  // `actorUserId` is the only persisted field. The credential fields hold
  // names only, never values.
  actor?: RunActor | null;
  actorUserId?: string | null;
  /** F13b: `'routine'` for scheduled/manual Automation runs so hub `secret_read` audit rows distinguish them. */
  credentialPurpose?: 'run' | 'routine';
  credentialSource?: CredentialSourceKind;
  credentialOrigin?: CredentialOrigin;
  /** F15: value-free record of the login files this attempt materialized (agent, method, present) for the LOGIN_INVALID remap. */
  loginFiles?: Array<{ agent: string; method: 'oauth_file' | 'config'; present: boolean; fpTail?: string; loginOwnerHubUserId?: string | null }> | undefined;
  credentialInvalidNames?: string[];
  credentialForceLocal?: string[];
  credentialInvalidRetryUsed?: boolean;
}

/**
 * A daemon-created child Run that continues the SAME task (OD Next strategy
 * continuation, design-repair attempt) spends on behalf of the same identity
 * as the Run that caused it: the sealed actor, its persisted `actorUserId`,
 * and the credential purpose. Forgetting the purpose would relabel a
 * routine's continuation as interactive `'run'` spend in the hub's
 * `secret_read` audit rows (F13b §3.3 / D-7). Every child creation site must
 * go through this helper instead of copying fields by hand.
 */
export function inheritRunIdentity(
  child: Pick<ChatRun, 'actor' | 'actorUserId' | 'credentialPurpose'>,
  parent: Pick<ChatRun, 'actor' | 'actorUserId' | 'credentialPurpose'>,
): void {
  child.actor = parent.actor ?? null;
  child.actorUserId = parent.actorUserId ?? null;
  if (parent.credentialPurpose) child.credentialPurpose = parent.credentialPurpose;
}

/** Design-system selection provenance recorded on `run_created`. */
export type DesignSystemSelectionSource =
  | 'request'
  | 'plugin'
  | 'project'
  | 'app-default'
  | 'none';

export interface RunRetryAnalyticsEvent {
  event: string;
  data: Record<string, unknown>;
}

export interface RunArtifactBaselines {
  take(runId: string): RunArtifactBaseline | undefined;
}

export interface RunCreatedFallbackInput {
  analyticsContext: AnalyticsContext | null;
  run: ChatRun;
  status: string;
}

export interface RunProjectKindInput {
  hintProjectKind: string | null;
  projectMetadata?: ProjectMetadata;
}

/** A settled Run, as the analytics lifecycle reads it. */
export type TerminalRunStatus = {
  status: string;
  error?: string | null;
  errorCode?: string | null;
  exitCode?: number | null;
  signal?: string | null;
};
