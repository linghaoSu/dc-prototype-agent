// Run termination of a chat run (#24b step 2, moved out of `startChatRun`).
//
// What ends an attempt: the child close handler (`onChildClose`), the retry /
// resume / credential-swap decision that follows every terminal status
// (`finishWithRetryDecision`), and the hand-off to a daemon-created
// continuation of the same task (`startPendingContinuation`). `startChatRun`
// still owns run START (prompt assembly, baseline, spawn) and keeps the dozens
// of per-attempt values these functions read; it hands them over through one
// `RunAttemptContext` whose getters are read at call time, so a value the spawn
// path assigns later (the child, the stream tails, a captured session id) is
// seen as it is when the child closes, exactly as the closure saw it.
//
// Contract: this file is type-checked. A name the termination code reads
// must be on `RunAttemptContext`; an out-of-scope read is a compile error here,
// not a `ReferenceError` swallowed at run end. Every `catch` emits a
// `diagnostic` run event, sends an `error` frame, or rethrows — a step that
// failed must be visible on the run's own event stream, not only in the daemon
// log. A missing temp file (`ENOENT`) on cleanup is the one silent case.

import { persistCapturedAgentSession, resolveAgentResumeFailurePolicy } from '../agent-session-resume.js';
import { credentialEnvNamesForAgent } from '../app-config.js';
import { deliverableSyntaxFinalizerEnabled, finalizeSuccessfulRunDeliverable } from '../artifacts/successful-run-deliverable-finalization.js';
import { diagnoseClaudeCliFailure } from '../claude-diagnostics.js';
import {
  SYNC_KEEPS_UPDATED_AT,
  clearAgentSession,
  getProject,
  readConversationIntentSignals,
  updateProject,
  upsertAgentSession,
} from '../db.js';
import { markNativeSessionAutoReseeded, markNativeSessionCaptured } from '../native-session-recovery.js';
import { strategyTaskRunObservationId } from '../observability/task-observation-aggregation.js';
import { getSnapshot } from '../plugins/index.js';
import { hasGeneratedPluginArtifacts, isPluginAuthoringRun } from '../plugins/share-helpers.js';
import type { RunLike, RunWaiter } from '../plugins/share-helpers.js';
import {
  isRunTouchedProjectFile,
  listFiles,
  reconcileHtmlArtifactManifest,
  resolveProjectDir,
  writeProjectFile,
} from '../projects.js';
import { emittedRenderableQuestionForm } from '../question-form-detect.js';
import { classifyRunFailure, isResumableFailure } from '../run-failure-classification.js';
import { AiHtmlVersionSnapshotError } from '../run-html-version-snapshots.js';
import { runLifecycleMarkersForStreamEvent } from '../run-lifecycle-tracer.js';
import { deriveRunErrorCode, runResultFromStatus } from '../run-result.js';
import { POST_TOOL_RESUME_CONTINUATION_PROMPT, decidePostToolResumeRecovery, decideSafeRunRetry } from '../run-retry-policy.js';
import type { RunRetryPolicyDecision } from '../run-retry-policy.js';
import type { TrackingRunRetrySuppressedReason } from '@open-design/contracts/analytics';
import { decodeOwnership } from '../services/execution-isolation/index.js';
import { inheritedRunLineageHints } from '../services/run-analytics-lifecycle.js';
import { loginInvalidRecode } from '../services/run-credentials.js';
import { noteAgentLoginOutcome } from '../services/agent-login-health.js';
import { resolveAutomaticContinuationEvidence } from '../strategies/od-next/automatic-continuation-service.js';
import {
  blockAutomaticContinuation,
  odNextTurnMayInferDirectEditCompletion,
  odNextTurnMayInferProductionCompletion,
  prepareAutomaticStrategyContinuation,
  projectStrategyTask,
} from '../strategies/od-next/automatic-simple-production.js';
import { loadOdNextTaskResourcesForSnapshot, observeOdNextDeviceShell, observeOdNextLayoutPrimitives } from '../strategies/od-next/device-frames.js';
import { requiresStrategyIntentResolution, validateStrategyIntentResolutionReply } from '../strategies/od-next/intent-resolution.js';
import { readOdNextRolloutPolicy } from '../strategies/od-next/rollout.js';
import { strategyRunWriteEvidence } from '../strategies/od-next/run-write-evidence.js';
import { getStrategyTaskExecutionByRunId, reconcileStrategyTaskRunTerminal } from '../strategies/task-store.js';
import {
  classifyAgentAuthFailure,
  classifyAgentServiceFailure,
  cursorAuthGuidance,
} from './auth.js';
import { classifyChatRunCloseStatus } from './chat-run-lifecycle.js';
import { flushRunMessageEvents, persistRunEventToAssistantMessage, persistRunFailureClassification } from './chat-run-messages.js';
import { inheritRunIdentity } from './chat-run-records.js';
import { collectCodexChildEvidence } from './codex-child-evidence.js';
import { extractPlainStreamArtifacts, persistPlainStreamArtifactList, plainStdoutFromRunEvents } from './plain-stream.js';
import { runAdmissionEvidenceForRun, runSideEffectsForRun } from './run-lifecycle-analytics.js';
import { runOwnerIdentity } from './run-owner.js';
import { runtimeResumesSessionById } from './types.js';
import { advanceAuthenticatedDoneCapture, resolveOdNextDevicePlatform, selectOdNextLayoutPrimitivesCss } from '@open-design/contracts';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { executionProfileFromStreamFormat } from '@open-design/contracts';
import type { resolveAgentResumePromptPolicy } from '../agent-session-resume.js';
import type { createRunLifecycleTracer } from '../run-lifecycle-tracer.js';
import type { DesignConformanceService } from '../services/design-conformance/service.js';
import type { ExecutionIsolation, IsolationHandle } from '../services/execution-isolation/index.js';
import type { InternalRunCreationService, InternalRunCreateInput } from '../services/internal-run-service.js';
import type { LoginFileWriteBacks } from '../services/login-file-writeback.js';
import type { RunCredentialResolution } from '../services/run-credentials.js';
import type { OdNextMachineProtocolResult, createOdNextRunProtocol } from '../strategies/od-next/protocol.js';
import type { StrategyTaskExecutionRecord } from '../strategies/task-store.js';
import type { ChatRun, ProjectMetadata, RunRetryFailureSummary } from './chat-run-records.js';
import type { createJsonEventStreamHandler } from './json-event-stream.js';
import type { resolveAgentLaunch } from './launch.js';
import type { RunEndHooks } from './run-end-hooks.js';
import type { StableSectionHashes } from '../prompts/stable-sections.js';
import type { ToolTokenRevocationReason } from '../tool-tokens.js';
import type { RuntimeAgentDef } from './types.js';

type RpcCloseReason = 'cancel_requested' | 'signal' | 'exit_0' | 'exit_nonzero' | 'unknown' | 'fatal_rpc_error' | 'stream_error' | 'empty_output';

/** What `send('error', …)` and the retry policy exchange: a terminal status plus the process facts. */
export type RunTerminalStatus = 'succeeded' | 'failed' | 'canceled';

export interface PendingStrategyContinuation {
  run: ChatRun;
  chatBody: Record<string, unknown>;
}

/** The three retry facts every `run_retry_*` analytics row carries (a policy decision, or the secret-invalid literal). */
export type RetryAnalyticsDecision = Pick<RunRetryPolicyDecision, 'retryAttemptIndex' | 'retryMaxAttempts' | 'retryStrategy'>;

/** A retry decision as the final telemetry reads it: the suppressed reason is read on both branches (absent on a retrying one). */
export type RetryTelemetryDecision = RunRetryPolicyDecision & { retrySuppressedReason?: TrackingRunRetrySuppressedReason | undefined };

/** An attached ACP / pi-rpc / profile-stdio session; only the hooks termination reads are named. */
export interface RunAttemptAgentSession {
  hasFatalError(): boolean;
  completedSuccessfully?(): boolean;
  getLastSessionPath?(): string | null;
}

export interface RunAttemptAgentResumeContext {
  isResuming: boolean;
  resumeSessionId: string | null;
  /** `undefined` when the agent cannot resume at all; every reader tests truthiness. */
  newSessionId: string | null | undefined;
}

/**
 * The per-attempt state of `startChatRun` that termination reads. Fixed values
 * are plain properties; values the spawn path assigns after this object is
 * built are getters (and the three the termination code writes back are
 * getter/setter pairs). Functions wrap the closure's helpers by name.
 */
export interface RunAttemptContext {
  readonly run: ChatRun;
  readonly chatBody: Record<string, any>;
  readonly agentId: string;
  /** Starts a continuation Run of the same task through the run-start closure. */
  readonly startChatRun: (chatBody: Record<string, unknown>, run: ChatRun) => Promise<unknown>;
  readonly def: RuntimeAgentDef;
  readonly cwd: string | null;
  readonly projectRecord: { id: string; metadata?: ProjectMetadata } | null;
  readonly creds: Pick<RunCredentialResolution, 'hubNames' | 'localFallbackAvailable'>;
  readonly lifecycle: ReturnType<typeof createRunLifecycleTracer>;
  readonly runEndHooks: RunEndHooks;
  readonly strategyTaskAtStart: StrategyTaskExecutionRecord | null;
  readonly strategyProtocol: ReturnType<typeof createOdNextRunProtocol> | null;
  strategyProtocolResult: OdNextMachineProtocolResult | null;
  readonly strategyToolUseCount: number;
  pendingStrategyContinuation: PendingStrategyContinuation | null;
  readonly isIntentResolution: boolean;
  readonly isOdNextInitialRun: boolean;
  readonly forceInternalResume: boolean;
  readonly agentResumeCtx: RunAttemptAgentResumeContext;
  readonly agentResumePromptPolicy: ReturnType<typeof resolveAgentResumePromptPolicy>;
  readonly agentCapturesSessionId: boolean;
  readonly capturedSessionId: string | null;
  readonly agentSessionCwd: string | null;
  readonly currentStableHash: string;
  /** The per-section digests behind `currentStableHash` (the JSON form is `currentStableSectionsJson`). */
  readonly currentStableSections: StableSectionHashes;
  readonly currentStableSectionsJson: string;
  readonly safeModel: string | null;
  readonly executionProfile: ReturnType<typeof executionProfileFromStreamFormat>;
  readonly agentLaunch: ReturnType<typeof resolveAgentLaunch>;
  readonly runStartTimeMs: number;
  readonly baselineEntryFile: string | undefined;
  readonly visibleAssistantText: string;
  readonly child: ChildProcess;
  readonly spawnedAgentEnv: NodeJS.ProcessEnv | null;
  readonly isolationHandle: IsolationHandle;
  readonly jsonEventStreamHandler: ReturnType<typeof createJsonEventStreamHandler> | null;
  readonly acpSession: RunAttemptAgentSession | null;
  readonly acpAttemptTermination: Promise<{ quiescent: boolean } | null> | null;
  readonly acpFatalErrorObservedBeforeCancellation: boolean;
  readonly agentStreamError: string | null;
  readonly agentStreamErrorObservedBeforeCancellation: boolean;
  readonly agentStdoutTail: string;
  readonly agentStderrTail: string;
  readonly agentProducedOutput: boolean;
  readonly trackingSubstantiveOutput: boolean;
  readonly childStdoutSeen: boolean;
  readonly artifactQuietShutdownRequested: boolean;
  /** The daemon delivered a signal to this ACP attempt after its prompt completed. */
  readonly acpCompletionShutdownRequested: boolean;
  readonly watchdogRetryRestarted: boolean;
  loginFileWriteBackDue: boolean;
  send(event: string, data: unknown): void;
  sendAgentEvent(ev: Record<string, unknown>): void;
  finishRun(status: RunTerminalStatus, code: number | null, signal: NodeJS.Signals | string | null): unknown;
  scheduleRetryRestart(delayMs: number, retryChatBody?: Record<string, unknown>): void;
  retryAnalyticsBase(decision: RetryAnalyticsDecision, failure: RunRetryFailureSummary | undefined, errorCode: string | null | undefined): Record<string, unknown>;
  finalizeRetryTelemetry(status: RunTerminalStatus, decision: RetryTelemetryDecision, failure: RunRetryFailureSummary | undefined, errorCode: string | null | undefined): void;
  observedInputTokensForSession(): number | null;
  publishNativeSessionRecoveryMetadata(): void;
  persistDeliveredAgentSessionState(): void;
  passDesignCompletionGate(): Promise<boolean>;
  recordRunTelemetry(label: string, record: () => void): void;
  applyVisibleOutputMarks(marks: ReturnType<typeof runLifecycleMarkersForStreamEvent>): void;
  attemptStillOwnsRun(): boolean;
  revokeToolToken(reason: ToolTokenRevocationReason): void;
  unregisterChatAgentEventSink(): void;
  beginAcpAttemptTermination(reason: string): void;
  completeCodexEvidenceCollection(): void;
  clearInactivityWatchdog(): void;
  clearFirstOutputWatchdog(): void;
  clearForcedChildShutdown(): void;
  flushVisibleAgentStderr(): void;
  flushBufferedPlaintextStdout(): void;
  flushAgentTitleMarkerBuffer(): void;
  cleanupPromptFile(): void;
  releaseProviderLease(): void;
  // Composition-root services and `server.ts` module helpers.
  readonly db: Database.Database;
  readonly design: { runs: RunTerminationRunService };
  readonly PROJECTS_DIR: string;
  readonly BUNDLED_PLUGINS_DIR: string;
  readonly executionIsolation: ExecutionIsolation;
  readonly internalRunCreation: InternalRunCreationService<InternalRunCreateInput, ChatRun>;
  readonly runCredentials: { policy: 'strict' | 'fallback' | 'local' };
  readonly designConformance: Pick<DesignConformanceService, 'refreshProjectFile'>;
  readonly odNextExecutionPreflightResolver: NonNullable<Parameters<typeof resolveAutomaticContinuationEvidence>[0]['executionPreflightResolver']> | null;
  readonly odNextComplexProductionResolver: NonNullable<Parameters<typeof resolveAutomaticContinuationEvidence>[0]['complexProductionResolver']> | null;
  readonly loginFileWriteBacks: LoginFileWriteBacks | null;
  reconcileAssistantMessageOnRunEnd(db: Database.Database, runs: RunWaiter, run: RunLike): void;
  createSseErrorPayload(code: string, message: string, init?: Record<string, unknown>): unknown;
  rewriteKnownAgentStreamError(agentId: string, message: string, failureText?: string): string;
  agentFailureIdentity(def: RuntimeAgentDef): { agentName: string | null };
  filesystemWriteFileNamesFromRunEvents(events: unknown): string[];
  filesystemEmptyAnswerFallbackText(fileNames: string[]): string;
}

/** The slice of the run service (`runtimes/runs.ts`, untyped) termination calls. */
export interface RunTerminationRunService extends RunWaiter {
  emit(run: ChatRun, event: string, data: unknown): void;
  isTerminal(status: ChatRun['status']): boolean;
  finish(run: ChatRun, status: RunTerminalStatus, code: number | null, signal: NodeJS.Signals | string | null): unknown;
  cancel(run: ChatRun): void;
  persistState(run: ChatRun): void;
  setDeliverableValidation?(run: ChatRun, result: unknown): void;
  terminateProcessTree(run: ChatRun, child: ChildProcess, processGroupId: unknown, opts: { reason: string }): Promise<unknown>;
}

export interface RunTermination {
  /** Records why the transport closed before `finishWithRetryDecision` classifies the attempt. */
  markRpcCloseReason(reason: RpcCloseReason): void;
  finishStrategyAwarePhysicalRun(status: RunTerminalStatus, code?: number | null, signal?: NodeJS.Signals | string | null): unknown;
  /** Returns true when a same-run retry was scheduled (the run is not finished). */
  finishWithRetryDecision(status: RunTerminalStatus, code?: number | null, signal?: NodeJS.Signals | string | null, opts?: { allowRetry?: boolean }): boolean;
  startPendingContinuation(): void;
  /** The `child.on('close')` handler of the attempt. */
  onChildClose(rawCode: number | null, rawSignal: NodeJS.Signals | null): Promise<unknown>;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const errnoCode = (err: unknown): string | null =>
  typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : null;

export function createRunTermination(ctx: RunAttemptContext): RunTermination {
  /** Emits on the run's own event stream; a run already finalized refuses, and the daemon log is then the last place left. */
  const emitDiagnostic = (data: Record<string, unknown>): void => {
    try {
      ctx.design.runs.emit(ctx.run, 'diagnostic', data);
    } catch (err) {
      console.warn(`[run-termination] run ${ctx.run.id}: diagnostic ${String(data.type)} not emitted (${errorMessage(err)})`, data);
    }
  };
  let pendingRpcCloseReason: RpcCloseReason | null = null;
  const markRpcCloseReason = (reason: RpcCloseReason): void => {
    pendingRpcCloseReason = reason;
  };
  const deriveRpcCloseReason = (status: RunTerminalStatus, code: number | null, signal: NodeJS.Signals | string | null): RpcCloseReason => {
    if (pendingRpcCloseReason) return pendingRpcCloseReason;
    if (ctx.run.cancelRequested || status === 'canceled') return 'cancel_requested';
    if (signal) return 'signal';
    if (typeof code === 'number') return code === 0 ? 'exit_0' : 'exit_nonzero';
    return 'unknown';
  };
  // The protocol withholds any text that might still turn out to be a
  // reserved `<open-design-…>` block, including a reply's last line until
  // its newline arrives; `finish()` is what finally rules that out, so the
  // tail it returns is the first moment those bytes are user-visible. Every
  // way a Run ends must release it, not only success: a Run that fails or is
  // stopped right after an unterminated line would otherwise drop text the
  // agent already produced from the conversation.
  type FinishedStrategyProtocol = ReturnType<NonNullable<RunAttemptContext['strategyProtocol']>['finish']>;
  let strategyProtocolFinished: { protocol: NonNullable<RunAttemptContext['strategyProtocol']>; finished: FinishedStrategyProtocol } | null = null;
  const finishStrategyProtocol = (): FinishedStrategyProtocol | null => {
    const protocol = ctx.strategyProtocol;
    if (!protocol) return null;
    if (strategyProtocolFinished?.protocol === protocol) return strategyProtocolFinished.finished;
    const finished = protocol.finish();
    strategyProtocolFinished = { protocol, finished };
    const tail = finished.visibleTail;
    if (tail) {
      const tailEvent = ctx.def.streamFormat === 'plain' ? 'stdout' : 'agent';
      const tailData = tailEvent === 'stdout'
        ? { chunk: tail }
        : { type: 'text_delta', delta: tail };
      // It cannot go back through `send`, which would hold it again, so it
      // applies the same visible output rule here. For a reply whose visible
      // text was withheld in its entirety this is the ONLY thing the run ever
      // puts on screen; without the mark the run reports no visible output at
      // all and the analytics fallback collapses a real close-time wait back
      // to `firstTokenAt`.
      ctx.recordRunTelemetry('strategy close-time tail', () => {
        ctx.applyVisibleOutputMarks(
          runLifecycleMarkersForStreamEvent(tailEvent, tailData),
        );
      });
      persistRunEventToAssistantMessage(ctx.db, ctx.run, tailEvent, tailData);
      ctx.design.runs.emit(ctx.run, tailEvent, tailData);
    }
    return finished;
  };
  const finishStrategyAwarePhysicalRun = (status: RunTerminalStatus, code: number | null = null, signal: NodeJS.Signals | string | null = null): unknown => {
    const finished = ctx.finishRun(status, code, signal);
    return finished;
  };
  const finishWithRetryDecision = (
    status: RunTerminalStatus,
    code: number | null = null,
    signal: NodeJS.Signals | string | null = null,
    { allowRetry = true }: { allowRetry?: boolean } = {},
  ): boolean => {
    ctx.lifecycle.mark('finalize_start');
    // Success releases the held tail itself, before it reads the verdict.
    if (
      ctx.strategyProtocol && status !== 'succeeded'
      && !ctx.design.runs.isTerminal(ctx.run.status)
    ) {
      finishStrategyProtocol();
    }
    // The Run records how the process ended; the strategy task records its
    // own verdict. A task blocked at any stage keeps a cleanly exited Run
    // succeeded: the task projection on the terminal event carries the
    // blocked outcome and its reason codes, and the client decides from
    // those and the deliverable on disk what this turn produced.
    flushRunMessageEvents(ctx.run);
    // Persist the transport-level close mechanism before classifying this
    // attempt. Runtime fatal/stream signals are only known in the close
    // handler, and the retry classifier reads this diagnostic to distinguish
    // them from a generic process exit. Clear the pending value immediately
    // so a scheduled retry cannot inherit the previous attempt's reason.
    const rpcCloseReason = deriveRpcCloseReason(status, code, signal);
    ctx.design.runs.emit(ctx.run, 'diagnostic', {
      type: 'runtime_close',
      rpc_close_reason: rpcCloseReason,
      status,
      ...(typeof code === 'number' ? { exit_code: code } : {}),
      ...(signal ? { signal } : {}),
    });
    pendingRpcCloseReason = null;
    const result = runResultFromStatus(status);
    const errorCode = deriveRunErrorCode({
      status,
      errorCode: ctx.run.errorCode ?? null,
      exitCode: code,
      signal,
    });
    const failure = classifyRunFailure({
      result,
      status: {
        status,
        error: ctx.run.error ?? null,
        errorCode: ctx.run.errorCode ?? null,
        exitCode: code,
        signal,
      },
      ...(errorCode ? { errorCode } : {}),
      agentId: ctx.run.agentId,
      cancelOrigin: ctx.run.cancelOrigin ?? null,
      terminalTrigger: ctx.run.terminalTrigger ?? null,
      events: ctx.run.events,
      admissionEvidence: runAdmissionEvidenceForRun(ctx.run),
    });
    const sideEffects = {
      ...runSideEffectsForRun(ctx.run),
      cancelRequested: !!ctx.run.cancelRequested,
    };
    const liveSessionId = ctx.agentResumeCtx.isResuming
      ? ctx.agentResumeCtx.resumeSessionId
      : ctx.agentCapturesSessionId
        ? ctx.capturedSessionId
        : ctx.agentResumeCtx.newSessionId;
    const postToolResumeDecision = decidePostToolResumeRecovery({
      result,
      failure,
      continuationAttemptCount:
        ctx.run.nativeSessionContinueAttemptCount ?? 0,
      totalRetryAttemptCount: ctx.run.retryAttemptCount ?? 0,
      sideEffects,
      supportsNativeSessionContinue: runtimeResumesSessionById(ctx.def),
      hasNativeSession: !!ctx.run.conversationId && !!liveSessionId,
    });
    if (
      allowRetry && !ctx.isIntentResolution &&
      postToolResumeDecision?.shouldRetry &&
      !ctx.design.runs.isTerminal(ctx.run.status) &&
      ctx.run.conversationId &&
      liveSessionId
    ) {
      ctx.run.retryOriginalFailure ??= failure ?? undefined;
      ctx.run.retryOriginFailure = failure ? { ...failure } : null;
      ctx.run.retryOriginErrorCode = errorCode ?? null;
      ctx.run.retryAttemptCount = postToolResumeDecision.retryAttemptIndex;
      ctx.run.nativeSessionContinueAttemptCount =
        (ctx.run.nativeSessionContinueAttemptCount ?? 0) + 1;
      ctx.run.retryMaxAttempts = postToolResumeDecision.retryMaxAttempts;
      ctx.run.retryStrategy = postToolResumeDecision.retryStrategy;
      ctx.run.retryFinalResult = undefined;
      ctx.run.retrySuppressedReason = undefined;
      upsertAgentSession(ctx.db, {
        conversationId: ctx.run.conversationId,
        agentId: ctx.def.id,
        actorUserId: ctx.run.actorUserId ?? null,
        sessionId: liveSessionId,
        stablePromptHash: ctx.currentStableHash,
        stablePromptSections: ctx.currentStableSectionsJson,
        model: ctx.safeModel ?? null,
        cwd: ctx.agentSessionCwd,
        lastMessageId: ctx.run.assistantMessageId ?? null,
        lastInputTokens: ctx.observedInputTokensForSession(),
      });
      ctx.run.nativeSessionRecovery = markNativeSessionCaptured({
        previous: ctx.run.nativeSessionRecovery,
        agentId: ctx.def.id,
        sessionId: liveSessionId,
        resumed: ctx.agentResumeCtx.isResuming,
      });
      ctx.publishNativeSessionRecoveryMetadata();
      ctx.design.runs.emit(ctx.run, 'run_retry_attempted', {
        ...ctx.retryAnalyticsBase(postToolResumeDecision, failure, errorCode),
        retry_reason: postToolResumeDecision.retryReason,
        retry_delay_ms: postToolResumeDecision.retryDelayMs,
      });
      ctx.run.nativeSessionContinuePending = {
        sessionId: liveSessionId,
        stablePromptHash: ctx.currentStableHash,
        stablePromptSections: ctx.currentStableSections,
        lastInputTokens: ctx.observedInputTokensForSession(),
      };
      ctx.scheduleRetryRestart(postToolResumeDecision.retryDelayMs, {
        ...ctx.chatBody,
        message: POST_TOOL_RESUME_CONTINUATION_PROMPT,
        currentPrompt: POST_TOOL_RESUME_CONTINUATION_PROMPT,
        titleGeneration: undefined,
      });
      return true;
    }
    // F11d §4 J — same-run SECRET_INVALID swap. Sits before decideSafeRunRetry
    // because run-retry-policy files `auth` as non_retryable_category. Only the
    // fallback policy (machine owner implicitly logged into a hub) may swap a
    // provider-rejected hub secret for the local app-config value; a real
    // principal (strict) is never downgraded to the owner's key.
    const secretInvalid =
      allowRetry
      && ctx.runCredentials.policy === 'fallback'
      && result === 'failed'
      && failure?.failure_category === 'auth'
      && ctx.run.actor?.origin === 'local-implicit'
      && ctx.run.credentialInvalidRetryUsed !== true
      && ctx.creds.hubNames.length > 0
      && !sideEffects.toolCallSeen
      && !sideEffects.artifactWriteSeen
      && ctx.creds.hubNames.some((name) => ctx.creds.localFallbackAvailable.has(name))
      && !ctx.design.runs.isTerminal(ctx.run.status);
    if (secretInvalid) {
      ctx.run.credentialInvalidRetryUsed = true;
      ctx.run.credentialForceLocal = [...ctx.creds.hubNames];
      ctx.run.credentialInvalidNames = [...ctx.creds.hubNames];
      for (const name of ctx.creds.hubNames) {
        ctx.design.runs.emit(ctx.run, 'diagnostic', {
          type: 'credential_secret_invalid',
          name,
          code: `SECRET_INVALID:${name}`,
          action: 'local-fallback',
          actorUserId: ctx.run.actorUserId ?? null,
        });
      }
      ctx.run.retryOriginalFailure ??= failure ?? undefined;
      if ((ctx.run.retryAttemptCount ?? 0) === 0) {
        ctx.run.retryOriginFailure = failure ? { ...failure } : null;
        ctx.run.retryOriginErrorCode = errorCode ?? null;
      }
      ctx.run.retryAttemptCount = (ctx.run.retryAttemptCount ?? 0) + 1;
      ctx.run.retryMaxAttempts = 1;
      ctx.run.retryStrategy = 'secret_invalid_local_fallback';
      ctx.run.retryFinalResult = undefined;
      ctx.run.retrySuppressedReason = undefined;
      ctx.design.runs.emit(ctx.run, 'run_retry_attempted', {
        ...ctx.retryAnalyticsBase(
          { retryAttemptIndex: ctx.run.retryAttemptCount, retryMaxAttempts: 1, retryStrategy: 'secret_invalid_local_fallback' },
          failure,
          errorCode,
        ),
        retry_reason: 'secret_invalid',
        retry_delay_ms: 0,
      });
      ctx.scheduleRetryRestart(0);
      return true;
    }
    // A terminal auth failure whose primary credential came from the hub is
    // reported as SECRET_INVALID:<name> so the user fixes the right place
    // (hub account settings, not the local CLI). Names only.
    if (
      result === 'failed'
      && failure?.failure_category === 'auth'
      && ctx.runCredentials.policy !== 'local'
      && !(typeof ctx.run.errorCode === 'string' && ctx.run.errorCode.startsWith('SECRET_'))
    ) {
      const primary = credentialEnvNamesForAgent(ctx.def.id).primary;
      if (primary && ctx.run.credentialOrigin?.[primary] === 'hub') {
        ctx.run.errorCode = `SECRET_INVALID:${primary}`;
      } else {
        // F15 §6 (M7): satisfied by a present login file → the login itself is what expired.
        const recoded = loginInvalidRecode({
          failureCategory: failure?.failure_category,
          failureDetail: failure?.failure_detail,
          currentErrorCode: ctx.run.errorCode,
          primarySecretOrigin: primary ? ctx.run.credentialOrigin?.[primary] : undefined,
          loginFiles: ctx.run.loginFiles,
        });
        if (recoded) ctx.run.errorCode = recoded;
      }
    }
    // docs/next/agent-access.md: remember a refused login (or a login that
    // worked again) so the agent-access view can say `login_expired`.
    noteAgentLoginOutcome({
      result,
      errorCode: ctx.run.errorCode,
      loginFiles: ctx.run.loginFiles,
    });
    const decision = decideSafeRunRetry({
      result,
      failure,
      attemptCount: ctx.run.retryAttemptCount ?? 0,
      sideEffects,
    });
    if (allowRetry && !ctx.isIntentResolution && decision.shouldRetry && !ctx.design.runs.isTerminal(ctx.run.status)) {
      ctx.run.retryOriginalFailure ??= failure ?? undefined;
      if ((ctx.run.retryAttemptCount ?? 0) === 0) {
        ctx.run.retryOriginFailure = failure ? { ...failure } : null;
        ctx.run.retryOriginErrorCode = errorCode ?? null;
      }
      ctx.run.retryAttemptCount = decision.retryAttemptIndex;
      ctx.run.retryMaxAttempts = decision.retryMaxAttempts;
      ctx.run.retryStrategy = decision.retryStrategy;
      ctx.run.retryFinalResult = undefined;
      ctx.run.retrySuppressedReason = undefined;
      ctx.design.runs.emit(ctx.run, 'run_retry_attempted', {
        ...ctx.retryAnalyticsBase(decision, failure, errorCode),
        retry_reason: decision.retryReason,
        retry_delay_ms: decision.retryDelayMs,
      });
      ctx.scheduleRetryRestart(decision.retryDelayMs);
      return true;
    }
    // Resume-on-failure: a terminal *resumable* failure (transient mid-stream
    // drop / inactivity) on a session-resuming runtime is not a dead end.
    // Persist the live CLI session so the next turn in this conversation
    // continues it (`--resume <id>`) instead of opening a fresh session, and
    // flag the run so the chat can surface a Continue affordance. The session
    // id is the one we actually drove this attempt with: the resumed id when
    // continuing, otherwise the freshly minted id we passed via --session-id.
    //
    // Gate on a real *committed* boundary this attempt, not merely on bytes
    // having reached the UI. A completed tool_use / artifact / live-artifact
    // corresponds to a block the agent has committed to its session (Claude
    // commits a tool_use block before running the tool), so `--resume` has
    // something concrete to pick up. We deliberately EXCLUDE
    // `userVisibleOutputSeen`: it flips true on the first streamed text
    // delta, but a single-turn drop can stream a few tokens with
    // `output_tokens == 0` and never commit a text block — resuming that
    // continues from the prior user turn (nothing to pick up), which is
    // exactly the "resume something with nothing to continue" case this
    // feature is meant to avoid. A text-only turn that is cut therefore stays
    // a from-scratch restart (auto-retry above or a manual Retry).
    // NOTE: `userVisibleOutputSeen` cannot by itself distinguish "half a text
    // block, zero commit" from "a committed text block then more streaming";
    // until the stream exposes a committed-text signal, tool/artifact blocks
    // are the only reliable resume boundary.
    const committedWorkSeen = !!(
      sideEffects.toolCallSeen ||
      sideEffects.artifactWriteSeen ||
      sideEffects.liveArtifactSeen
    );
    const resumableFailure =
      !ctx.isIntentResolution && result === 'failed' &&
      runtimeResumesSessionById(ctx.def) &&
      !!ctx.run.conversationId &&
      !!liveSessionId &&
      committedWorkSeen &&
      isResumableFailure(failure);
    ctx.run.resumable = resumableFailure;
    // Surface the daemon's failure classification (already computed for
    // retry-policy + telemetry) on the run so statusBody / the SSE `end` frame
    // carry it to the chat, which maps failureDetail -> a specific named
    // failure type + fix. Only meaningful on a failed result.
    ctx.run.failureCategory = result === 'failed' ? failure?.failure_category ?? null : null;
    ctx.run.failureDetail = result === 'failed' ? failure?.failure_detail ?? null : null;
    ctx.run.failureAction = result === 'failed' ? failure?.user_action ?? null : null;
    // The classifier's own retryability verdict. Kept alongside `user_action`
    // rather than derived from it: the two are written independently, so a
    // failure can be non-retryable while still carrying an action other than
    // `'none'` (install the CLI or switch model). Without this the
    // chat can only re-derive retryability from the detail NAME, which is the
    // drift the classification fields exist to end.
    ctx.run.retryable =
      result === 'failed' && typeof failure?.retryable === 'boolean'
        ? failure.retryable
        : null;
    // Stamp the classification onto the persisted assistant message too, so a
    // reload (or any daemon-side persistence without the live web error
    // handler) keeps the specific failure guidance instead of the coarse
    // errorCode UI. Mirrors what statusBody / the SSE `end` frame carry live.
    if (result === 'failed') persistRunFailureClassification(ctx.db, ctx.run);
    if (resumableFailure && ctx.run.conversationId) {
      upsertAgentSession(ctx.db, {
        conversationId: ctx.run.conversationId,
        agentId: ctx.def.id,
        actorUserId: ctx.run.actorUserId ?? null,
        sessionId: liveSessionId,
        stablePromptHash: ctx.currentStableHash,
        stablePromptSections: ctx.currentStableSectionsJson,
        model: ctx.safeModel ?? null,
        cwd: ctx.agentSessionCwd,
        lastMessageId: ctx.run.assistantMessageId ?? null,
        lastInputTokens: ctx.observedInputTokensForSession(),
      });
      ctx.run.nativeSessionRecovery = markNativeSessionCaptured({
        previous: ctx.run.nativeSessionRecovery,
        agentId: ctx.def.id,
        sessionId: liveSessionId,
        resumed: ctx.agentResumeCtx.isResuming,
      });
      ctx.publishNativeSessionRecoveryMetadata();
    }
    ctx.finalizeRetryTelemetry(status, decision, failure, errorCode);
    if (ctx.executionProfile === 'filesystem' && result === 'success' && ctx.visibleAssistantText.trim().length === 0) {
      const fileNames = ctx.filesystemWriteFileNamesFromRunEvents(ctx.run.events);
      if (fileNames.length > 0) {
        ctx.send('agent', {
          type: 'diagnostic',
          name: 'filesystem_empty_answer_autofilled',
          source: 'daemon-run-finalize',
          fileCount: fileNames.length,
          files: fileNames.slice(0, 8),
        });
        ctx.send('agent', {
          type: 'text_delta',
          delta: ctx.filesystemEmptyAnswerFallbackText(fileNames),
        });
      }
    }
    finishStrategyAwarePhysicalRun(status, code, signal);
    return false;
  };
  const startPendingContinuation = (): void => {
    if (!ctx.pendingStrategyContinuation) return;
    if (ctx.run.cancelRequested) {
      ctx.design.runs.cancel(ctx.pendingStrategyContinuation.run);
      ctx.pendingStrategyContinuation = null;
      return;
    }
    const continuation = ctx.pendingStrategyContinuation;
    // This turn is not over: the daemon is about to run the next stage of
    // the SAME logical task, with no user prompt of its own. Record the
    // hand-off on the source stream — it lands in the Run's event log,
    // which is where a multi-Run turn is reconstructed when diagnosing one.
    //
    // Observability only. Do NOT drive rendering from it: the client keeps
    // the turn whole through `strategyTaskRunIndex` (folded at render time),
    // and a consumer that re-pointed the existing message at `nextRunId`
    // instead would print the continuation's answer twice.
    const continuationTask = getStrategyTaskExecutionByRunId(ctx.db, continuation.run.id);
    if (continuationTask) ctx.design.runs.emit(ctx.run, 'diagnostic', {
      type: 'strategy_task_continuation',
      taskExecutionId: continuationTask?.taskExecutionId
        ?? ctx.strategyTaskAtStart?.taskExecutionId
        ?? null,
      sourceRunId: ctx.run.id,
      nextRunId: continuation.run.id,
      inputStage: continuationTask?.inputStage ?? null,
      taskRunIndex: continuationTask?.runs.length
        ? continuationTask.runs.length - 1
        : null,
    });
    ctx.reconcileAssistantMessageOnRunEnd(ctx.db, ctx.design.runs, continuation.run);
    ctx.internalRunCreation.start(
      continuation.run,
      {
        // The continuation is composed from the source Run's body, so it
        // carries the same project, agent, plugin and Skill facts. Identity
        // is inherited rather than re-derived: nobody made a request for
        // this Run, and the task it continues is the user's.
        body: continuation.chatBody,
        requestAnalyticsContext:
          ctx.run.analyticsContext ?? ctx.run.analyticsRecovery?.context ?? null,
        creationKind: 'created',
        resumed: false,
      },
      async () => {
        try {
          return await ctx.startChatRun(continuation.chatBody, continuation.run);
        } catch (error) {
          reconcileStrategyTaskRunTerminal(ctx.db, {
            runId: continuation.run.id,
            status: 'failed',
          });
          const latestTask = getStrategyTaskExecutionByRunId(ctx.db, continuation.run.id);
          if (latestTask) {
            continuation.run.strategyTask = projectStrategyTask(
              latestTask,
              continuation.run.id,
            );
          }
          throw error;
        }
      },
      // F11c C5: the continuation is the same user's task; it inherits the
      // source Run's actor rather than deriving one (nobody made a request).
      ctx.run.actor ?? null,
    );
    ctx.pendingStrategyContinuation = null;
  };
  const onChildClose = async (rawCode: number | null, rawSignal: NodeJS.Signals | null): Promise<unknown> => {
    // F13c §4 step 7 — under Kubernetes isolation `child` is the exec
    // client, so its exit needs reclassifying before any decision below:
    // 125/126 → ISOLATION_EXEC_FAILED, 127 with no agent output →
    // ISOLATION_AGENT_NOT_IN_IMAGE, 128+n after a daemon signal → that
    // signal (so cancel reports canceled/SIGTERM), client death while the
    // agent is alive → ISOLATION_EXEC_LOST. Process returns null.
    let code = rawCode;
    let signal = rawSignal;
    let isolationExitFailure: { code: string; message: string } | null = null;
    if (ctx.executionIsolation.kind !== 'process' && ctx.run.processGroupId != null) {
      const ownership = decodeOwnership(ctx.run.processGroupId, ctx.executionIsolation.kind);
      const classified = ownership
        ? await ctx.executionIsolation.classifyExecExit(ownership, {
            code: rawCode,
            signal: rawSignal,
            agentOutputBytes: ctx.agentStdoutTail.length + ctx.agentStderrTail.length,
          }).catch((err: unknown) => {
            // Unclassified, the raw exit code decides below; the attempt says why.
            emitDiagnostic({ type: 'isolation_exit_classify_failed', message: errorMessage(err) });
            return null;
          })
        : null;
      if (classified && 'signal' in classified) {
        code = null;
        signal = classified.signal;
      } else if (classified && 'code' in classified) {
        isolationExitFailure = classified;
      }
    }
    try {
    ctx.clearInactivityWatchdog();
    ctx.clearFirstOutputWatchdog();
    ctx.clearForcedChildShutdown();
    ctx.flushVisibleAgentStderr();
    if (!ctx.attemptStillOwnsRun() || ctx.watchdogRetryRestarted) {
      // Finalization and event-sink / run-handle ownership (keyed by the
      // shared runId) now belong to another retry generation, so this
      // child's late close must not re-run them.
      // Revoke only THIS attempt's tool token (idempotent, keyed by its own
      // token string) and bail; the `finally` block still cleans up logs.
      ctx.revokeToolToken('child_exit');
      return;
    }
    ctx.revokeToolToken('child_exit');
    ctx.unregisterChatAgentEventSink();
    // F15 L7: the read-back + CAS write-back runs in the `finally` below,
    // AFTER `release` dropped this run from the isolation's live set (M5),
    // so a Tier B home is not spuriously "busy" with the run that just ended.
    ctx.loginFileWriteBackDue = true;
    // #89: the run turns terminal before `afterAttempt` settles; its login claim stays until then.
    ctx.loginFileWriteBacks?.expectWriteBack(ctx.run.id);
    if (ctx.run.pendingTerminalFinish) return;
    if (ctx.acpSession) ctx.beginAcpAttemptTermination('acp_child_close');
    if (isolationExitFailure && !ctx.run.cancelRequested) {
      console.warn(`[isolation] run ${ctx.run.id} exec exit reclassified as ${isolationExitFailure.code}: ${isolationExitFailure.message}`);
      if (isolationExitFailure.code === 'ISOLATION_EXEC_LOST') {
        void ctx.design.runs.terminateProcessTree(ctx.run, ctx.child, ctx.run.processGroupId, { reason: 'isolation_exec_lost' });
      }
      ctx.send('error', ctx.createSseErrorPayload(isolationExitFailure.code, isolationExitFailure.message, { retryable: false }));
      return finishWithRetryDecision('failed', code ?? 1, signal ?? null);
    }
    if (
      ctx.def.id === 'codex' &&
      ctx.strategyTaskAtStart &&
      ctx.capturedSessionId &&
      typeof ctx.spawnedAgentEnv?.CODEX_HOME === 'string'
    ) {
      const mapping = ctx.strategyTaskAtStart.runs.find((candidate) => (
        candidate.runId === ctx.run.id
      ));
      if (mapping) {
        try {
          const childEvidence = await collectCodexChildEvidence({
            codexHome: ctx.spawnedAgentEnv.CODEX_HOME,
            parentSessionId: ctx.capturedSessionId,
            taskExecutionId: ctx.strategyTaskAtStart.taskExecutionId,
            runId: ctx.run.id,
            taskRunIndex: mapping.taskRunIndex,
            stage: mapping.inputStage,
            parentObservationId: strategyTaskRunObservationId(
              ctx.strategyTaskAtStart.taskExecutionId,
              ctx.run.id,
            ),
            ...(ctx.run.preflightAgentCliVersion
              ? { agentCliVersion: ctx.run.preflightAgentCliVersion }
              : {}),
            runStartedAtMs: ctx.run.createdAt,
            runEndedAtMs: Date.now(),
          });
          for (const observation of childEvidence.observations) {
            ctx.sendAgentEvent({
              type: 'diagnostic',
              name: 'normalized_agent_observation_v1',
              observation,
            });
          }
          // The adapter owns this figure: Codex identifies a Child
          // observation per (session, turn), so deriving the count from
          // observation ids here reported one re-invoked Child once per
          // invocation, which no other runtime does.
          const { knownChildCount } = childEvidence;
          ctx.sendAgentEvent({
            type: 'diagnostic',
            name: 'child_evidence_coverage_v1',
            coverage: {
              availability: childEvidence.availability,
              source: childEvidence.source,
              knownChildCount,
              explicitZero: childEvidence.availability === 'complete' && knownChildCount === 0,
              limitations: childEvidence.limitations,
              diagnosticCounts: childEvidence.diagnostics,
            },
          });
        } catch (error) {
          console.warn('[observability] Codex child evidence unavailable', String(error));
          ctx.sendAgentEvent({
            type: 'diagnostic',
            name: 'child_evidence_coverage_v1',
            coverage: {
              availability: 'unavailable',
              source: 'codex_rollout',
              knownChildCount: 0,
              explicitZero: false,
              limitations: ['codex_child_evidence_collection_failed'],
              diagnosticCounts: [{ code: 'collector_exception', count: 1 }],
            },
          });
        }
      }
    }
    ctx.completeCodexEvidenceCollection();

    // Resume-target-missing recovery runs BEFORE the generic fatal/stream-error
    // short-circuits. Codex reports "no rollout found for thread id" as a
    // stream `error` event. It would otherwise be swallowed by the
    // `fatal_rpc_error` / `stream_error` paths below and leave the dead session
    // id stored — so every later turn would retry the same broken resume (#4275
    // class). Clearing the stale handle here lets the next turn start fresh +
    // re-seed the full transcript: one cold turn, never a broken conversation.
    if (
      !ctx.run.cancelRequested &&
      !ctx.forceInternalResume &&
      runtimeResumesSessionById(ctx.def) &&
      ctx.run.conversationId &&
      resolveAgentResumeFailurePolicy({
        agentId: ctx.def.id,
        stderr: ctx.agentStderrTail,
        stdout: ctx.agentStdoutTail,
        isResuming: ctx.agentResumePromptPolicy.skipTranscript,
        resumeSessionId: ctx.agentResumePromptPolicy.resumeSessionId,
      }).autoReseedFullTranscript
    ) {
      if (ctx.strategyTaskAtStart && !ctx.isOdNextInitialRun) {
        const blocked = blockAutomaticContinuation(ctx.db, { runId: ctx.run.id, continuityReason: 'resume_failed' });
        if (blocked) ctx.run.strategyTask = projectStrategyTask(blocked, ctx.run.id);
        ctx.send('error', ctx.createSseErrorPayload(
          'OD_NEXT_SESSION_CONTINUITY_LOST',
          'The locked OD Next native session is unavailable; the task was blocked without cold re-seeding.',
          { retryable: false },
        ));
        return finishWithRetryDecision('failed', code ?? 1, signal ?? null);
      }
      // The resumed upstream session is gone (expired / pruned). Clear the dead
      // handle and TRANSPARENTLY re-run this same turn with a fresh session +
      // the full transcript rebuilt from the DB — exactly the pre-session-reuse
      // path. The user sees one (slightly slower) turn, never an error or a
      // "resend" prompt. Re-spawn reuses the same-run retry machinery; because
      // the session row is now cleared, the re-spawn resolves isResuming=false
      // (fresh session, full transcript), so it CANNOT resume-fail again — the
      // `resumeAutoReseeded` guard is belt-and-suspenders against any loop.
      clearAgentSession(ctx.db, ctx.run.conversationId, ctx.def.id);
      if (!ctx.run.resumeAutoReseeded) {
        ctx.run.resumeAutoReseeded = true;
        ctx.run.resumeAutoReseededFrom = ctx.agentResumePromptPolicy.resumeSessionId ?? null;
        ctx.run.nativeSessionRecovery = markNativeSessionAutoReseeded({
          previous: ctx.run.nativeSessionRecovery,
          agentId: ctx.def.id,
          previousSessionId: ctx.agentResumePromptPolicy.resumeSessionId,
        });
        ctx.publishNativeSessionRecoveryMetadata();
        // Persisted to the per-run events.jsonl that the help → diagnostics
        // export bundles, so the whole resume → fail → auto-reseed chain is
        // visible in a support bundle without any user-facing signal.
        ctx.design.runs.emit(ctx.run, 'diagnostic', {
          type: 'agent_resume_auto_reseed',
          agent_id: ctx.def.id,
          reason: 'resume_failed',
          previous_session_id: ctx.agentResumePromptPolicy.resumeSessionId ?? null,
          stale_session_cleared: true,
          nativeSessionRecovery: ctx.run.nativeSessionRecovery,
        });
        ctx.scheduleRetryRestart(0);
        return;
      }
      // Unreachable in practice (the reseed runs fresh); if a second resume
      // failure ever surfaces in one run, fall back to the explicit affordance.
      ctx.send('error', ctx.createSseErrorPayload(
        'AGENT_EXECUTION_FAILED',
        'The previous session could not be resumed (it may have expired). Resend your message to continue with a fresh session.',
        { retryable: true },
      ));
      return finishStrategyAwarePhysicalRun('failed', code ?? 1, signal ?? null);
    }
    if (ctx.acpFatalErrorObservedBeforeCancellation && ctx.acpSession?.hasFatalError()) {
      markRpcCloseReason('fatal_rpc_error');
      return finishWithRetryDecision('failed', code ?? 1, signal ?? null);
    }
    ctx.flushAgentTitleMarkerBuffer();
    if (ctx.agentStreamErrorObservedBeforeCancellation && ctx.agentStreamError) {
      markRpcCloseReason('stream_error');
      return finishWithRetryDecision('failed', code === 0 ? 1 : (code ?? 1), signal ?? null);
    }
    if (
      code !== 0 &&
      !ctx.run.cancelRequested
    ) {
      const authFailure = classifyAgentAuthFailure(
        ctx.agentId,
        `${ctx.agentStderrTail}\n${ctx.agentStdoutTail}`,
      );
      if (authFailure?.status === 'missing') {
        ctx.send('error', ctx.createSseErrorPayload(
          'AGENT_AUTH_REQUIRED',
          authFailure.message ?? cursorAuthGuidance(),
          { retryable: true },
        ));
        return finishWithRetryDecision('failed', code ?? 1, signal ?? null);
      }
    }
    // Empty-output guard: a clean `code === 0` exit with no visible
    // output means the run silently finished without producing anything.
    // Surface an explicit failure so the chat shows a clear reason.
    if (
      code === 0 &&
      !ctx.run.cancelRequested &&
      ctx.trackingSubstantiveOutput &&
      !ctx.agentProducedOutput
    ) {
      markRpcCloseReason('empty_output');
      ctx.send('error', ctx.createSseErrorPayload(
        'AGENT_EXECUTION_FAILED',
        'Agent completed without producing any output. The model or provider may have returned an empty response. Check the agent logs for upstream errors, then try re-authenticating the agent or switching models.',
        { retryable: true },
      ));
      return finishWithRetryDecision('failed', code, signal);
    }
    if (
      code === 0 &&
      !ctx.run.cancelRequested &&
      isPluginAuthoringRun(ctx.db, ctx.run, getSnapshot) &&
      !(await hasGeneratedPluginArtifacts(ctx.cwd)) &&
      !emittedRenderableQuestionForm(ctx.run.askUserScanText)
    ) {
      ctx.send('error', ctx.createSseErrorPayload(
        'AGENT_EXECUTION_FAILED',
        'Plugin authoring ended before generating the required generated-plugin artifacts.',
        { retryable: true },
      ));
      return finishWithRetryDecision('failed', code, signal);
    }
    // Plain-stream auth-failure guard: plain adapters (today
    // antigravity, deepseek's TUI variants) may exit cleanly with
    // visible stdout that's actually an auth prompt — agy prints
    // "Authentication required. Please visit the URL to log in:
    // <URL>" + "Error: authentication timed out." rather than
    // failing with a non-zero exit. Without this guard the chat
    // shows that raw prompt as the agent's "reply", and the user
    // has no way to actually complete OAuth from inside the chat.
    // Override the apparent success with a proper
    // AGENT_AUTH_REQUIRED error carrying actionable guidance.
    if (
      code === 0 &&
      !ctx.run.cancelRequested &&
      !ctx.trackingSubstantiveOutput &&
      ctx.childStdoutSeen
    ) {
      const authFailure = classifyAgentAuthFailure(
        ctx.agentId,
        `${ctx.agentStderrTail}\n${ctx.agentStdoutTail}`,
      );
      if (authFailure?.status === 'missing') {
        ctx.send('error', ctx.createSseErrorPayload(
          'AGENT_AUTH_REQUIRED',
          authFailure.message ?? `${ctx.def.name} authentication required. Please re-authenticate and retry.`,
          { retryable: true },
        ));
        return finishWithRetryDecision('failed', 0, signal);
      }
    }
    // Plain-stream empty-output guard: plain agents send raw stdout
    // chunks without structured event tracking. Detect auth failures
    // and quota / upstream errors when exit 0 but no stdout was
    // seen. agy in print mode is silent on stdout/stderr for both
    // missing-auth AND quota-exhausted failures; the daemon piped
    // agy's `--log-file` to `agentLogFilePath` precisely so this
    // guard can grep the upstream error code (RESOURCE_EXHAUSTED 429
    // for quota, "not logged into Antigravity" for auth) and route
    // to the right user-facing guidance.
    if (
      code === 0 &&
      !ctx.run.cancelRequested &&
      !ctx.trackingSubstantiveOutput &&
      !ctx.childStdoutSeen
    ) {
      markRpcCloseReason('empty_output');
      const combinedDetail = `${ctx.agentStderrTail}\n${ctx.agentStdoutTail}`;
      const authFailure = classifyAgentAuthFailure(ctx.agentId, combinedDetail);
      const serviceFailure = !authFailure
        ? classifyAgentServiceFailure(combinedDetail)
        : null;
      const errorCode = authFailure ? 'AGENT_AUTH_REQUIRED' : 'AGENT_EXECUTION_FAILED';
      const msg = authFailure
        ? authFailure.message ?? `${ctx.def.name} authentication expired. Please re-authenticate and retry.`
        : serviceFailure
          ? `${ctx.def.name} could not reach its model service. Check the connection and retry.`
          : `${ctx.def.name} returned an empty response. This may indicate an expired session — try re-authenticating the agent.`;
      ctx.send('error', ctx.createSseErrorPayload(
        errorCode,
        msg,
        { retryable: true },
      ));
      return finishWithRetryDecision('failed', 0, signal);
    }
    // ACP agents that don't shut down on stdin.end() (e.g. Devin for
    // Terminal) are forced to exit via SIGTERM from attachAcpSession after
    // a clean prompt completion. Without an override, the chat run would
    // be marked `failed` because `code === 0` fails (code is null on a
    // signal exit). `completedSuccessfully()` reports whether the ACP
    // session resolved without a fatal error or abort.
    //
    // The override covers SIGTERM (or code 130) after clean completion, and
    // any exit after the daemon itself signalled the completed attempt
    // (`acpCompletionShutdownRequested`; Windows reports that kill as code 1
    // with no signal). Other post-response failures, including a non-zero
    // exit during the grace wait, still propagate as `failed`.
    const acpCleanCompletion =
      typeof ctx.acpSession?.completedSuccessfully === 'function' &&
      ctx.acpSession.completedSuccessfully();
    const runArtifactSideEffects = runSideEffectsForRun(ctx.run);
    const status = classifyChatRunCloseStatus({
      cancelRequested: !!ctx.run.cancelRequested,
      code,
      signal,
      acpCleanCompletion,
      acpCompletionShutdownRequested: ctx.acpCompletionShutdownRequested,
      artifactQuietShutdownRequested: ctx.artifactQuietShutdownRequested,
      turnCompletedCleanly: !!ctx.run.turnCompletedCleanly,
      artifactProducedThisRun:
        runArtifactSideEffects.artifactWriteSeen ||
        runArtifactSideEffects.liveArtifactSeen,
    });
    // Authentication guards above have now ruled out Antigravity's OAuth
    // prompt. Publish any remaining guarded plaintext before a close error
    // so both the emit-time admission ledger and durable-log reconciliation
    // observe the genuine assistant response before the terminal boundary.
    ctx.flushBufferedPlaintextStdout();
    // Skip the close-handler failure emit when the run is already
    // terminal: the inactivity watchdog (failForInactivity) finishes the
    // run — sending its error and clearing run.clients/eventsLogStream —
    // before SIGTERM, so re-emitting here would double-send the error and
    // reopen the closed events-log stream. The run is finalized below
    // regardless (finish() no-ops once terminal).
    if (status === 'failed' && !ctx.design.runs.isTerminal(ctx.run.status)) {
      const diagnostic = diagnoseClaudeCliFailure({
        agentId: ctx.def.id,
        exitCode: code,
        signal,
        stderrTail: ctx.agentStderrTail,
        stdoutTail: ctx.agentStdoutTail,
        env: ctx.spawnedAgentEnv,
        resolvedBin: ctx.agentLaunch.selectedPath,
      });
      // A non-zero exit whose output reads as an auth / quota / upstream
      // problem (typical of Claude Code, codex, …) gets the specific code
      // rather than the generic execution-failed bucket; the human-readable
      // message still prefers the richer CLI diagnostic when we have one.
      const serviceCode = classifyAgentServiceFailure(
        `${ctx.agentStderrTail}\n${ctx.agentStdoutTail}`,
      );
      if (diagnostic) {
        ctx.send('error', ctx.createSseErrorPayload(
          // A diagnostic that named its own failure class (e.g.
          // AGENT_CONNECTION_DROPPED) wins over the generic service-failure
          // sniff so the UI can localize by code and triage can count it.
          diagnostic.code ?? serviceCode ?? 'AGENT_EXECUTION_FAILED',
          diagnostic.message,
          { retryable: diagnostic.retryable, details: { detail: diagnostic.detail } },
        ));
      } else if (serviceCode) {
        const detail = (ctx.agentStderrTail || ctx.agentStdoutTail || '').trim();
        ctx.send('error', ctx.createSseErrorPayload(
          serviceCode,
          detail || 'The model service returned an error.',
          { retryable: true },
        ));
      } else {
        {
          const rewritten = ctx.rewriteKnownAgentStreamError(
            ctx.def.id,
            (ctx.agentStderrTail || ctx.agentStdoutTail || '').trim(),
            `${ctx.agentStderrTail}\n${ctx.agentStdoutTail}`,
          );
          if (rewritten !== 'Agent stream error') {
            ctx.send('error', ctx.createSseErrorPayload(
                'AGENT_EXECUTION_FAILED',
                rewritten,
                { retryable: true },
              ));
          }
        }
      }
    }
    // Reconcile any HTML artifacts that were written during this run
    // without a manifest sidecar (e.g. agent used write_file instead of
    // create_artifact, or the run terminated between HTML write and
    // sidecar write). Only files modified after the run started are
    // touched — pre-existing HTML in imported-folder projects must not
    // receive spurious manifests. Best-effort; must not block finalisation.
    // See issue #2893.
    if (ctx.run.projectId) {
      const projectId = ctx.run.projectId;
      (async () => {
        try {
          const project = getProject(ctx.db, projectId);
          const files = await listFiles(ctx.PROJECTS_DIR, projectId, {
            metadata: project?.metadata,
            actor: runOwnerIdentity(ctx.run),
          });
          const dir = resolveProjectDir(ctx.PROJECTS_DIR, projectId, project?.metadata, { actor: runOwnerIdentity(ctx.run) });
          for (const f of files) {
            const ext = f.name.slice(f.name.lastIndexOf('.')).toLowerCase();
            if (ext !== '.html' && ext !== '.htm') continue;
            try {
              const filePath = path.join(dir, f.name);
              const st = await fs.promises.stat(filePath);
              if (!isRunTouchedProjectFile(st.mtimeMs, ctx.runStartTimeMs)) continue;
              await reconcileHtmlArtifactManifest(
                ctx.PROJECTS_DIR,
                projectId,
                f.name,
                project?.metadata,
                { actor: runOwnerIdentity(ctx.run) },
              );
              // H1: cache the page's design-conformance summary in the same
              // sidecar so the viewer badge and the execution record can show
              // it without recomputing. No-op when the project has no design system.
              if (project) await ctx.designConformance.refreshProjectFile(project, f.name, ctx.run.actor ?? null);
            } catch (err) {
              // Per-file best-effort: the next file still gets its manifest.
              emitDiagnostic({ type: 'html_manifest_reconcile_failed', path: f.name, message: errorMessage(err) });
            }
          }
        } catch (err) {
          emitDiagnostic({ type: 'html_manifest_reconcile_failed', message: errorMessage(err) });
        }
      })();
    }
    if (
      status === 'succeeded' &&
      (ctx.def.streamFormat ?? 'plain') === 'plain' &&
      ctx.run.projectId
    ) {
      // Reconstruct the agent's stdout for artifact extraction from two
      // truncation-complementary windows over the SAME underlying stream:
      //   - head: `run.plainArtifactStdout`, the FIRST CAP bytes (bounded), and
      //   - tail: run.events, the LAST 2000 events.
      // Using stream offsets (total byte count) we stitch them into a single
      // continuous string at their exact seam, then extract ONCE. This is
      // correct by construction:
      //   - not truncated  -> head == whole stream (or tail == whole stream);
      //   - overlapping    -> seam removes the double-covered span, so the
      //                        same artifact is never counted twice AND two
      //                        distinct artifacts that share a body are both
      //                        kept (no value-level dedup);
      //   - a true gap (a run with both >CAP early bytes AND >2000 later
      //     events whose tail does not reach back to CAP) -> extract each
      //     window separately and concatenate the artifact lists. The windows
      //     do not overlap there, so there are no duplicate occurrences; only
      //     an artifact buried entirely in the un-covered middle is lost, which
      //     was already unrecoverable before this change (the old code only
      //     ever had the tail).
      const head = ctx.run.plainArtifactStdout ?? '';
      const tail = plainStdoutFromRunEvents(ctx.run.events);
      const totalBytes = ctx.run.plainStdoutTotalBytes ?? head.length;
      const tailStart = Math.max(0, totalBytes - tail.length);
      let plainArtifacts: ReturnType<typeof extractPlainStreamArtifacts>;
      if (head.length === 0) {
        plainArtifacts = extractPlainStreamArtifacts(tail);
      } else if (tailStart <= head.length) {
        // Overlap or contiguous: splice tail on at the seam and extract once.
        const stitched = head + tail.slice(head.length - tailStart);
        plainArtifacts = extractPlainStreamArtifacts(stitched);
      } else {
        // Gap: no overlap, so extracting each window and concatenating cannot
        // produce a duplicate occurrence or a false cross-gap artifact.
        plainArtifacts = [
          ...extractPlainStreamArtifacts(head),
          ...extractPlainStreamArtifacts(tail),
        ];
      }
      if (plainArtifacts.length > 0) {
        try {
          const project = getProject(ctx.db, ctx.run.projectId);
          const persistedPlainArtifacts = await persistPlainStreamArtifactList({
            projectsRoot: ctx.PROJECTS_DIR,
            projectId: ctx.run.projectId,
            artifacts: plainArtifacts,
            metadata: project?.metadata,
            writeProjectFile,
            actor: runOwnerIdentity(ctx.run),
          });
          if (persistedPlainArtifacts.length > 0) {
            for (const artifact of persistedPlainArtifacts) {
              ctx.send('agent', {
                type: 'artifact',
                source: 'plain-stream',
                name: artifact.name,
                path: artifact.name,
                identifier: artifact.identifier,
                artifactType: artifact.artifactType,
              });
            }
            ctx.send('agent', {
              type: 'diagnostic',
              name: 'plain_stream_artifacts_persisted',
              source: 'daemon-run-finalize',
              fileCount: persistedPlainArtifacts.length,
              files: persistedPlainArtifacts.map((artifact) => artifact.name),
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const failureMessage = `Failed to persist plain-stream artifact(s): ${message}`;
          console.warn(`[plain-stream] failed to persist stdout artifact(s): ${message}`);
          ctx.send('agent', {
            type: 'diagnostic',
            name: 'plain_stream_artifacts_persist_failed',
            source: 'daemon-run-finalize',
            message,
          });
          ctx.send('error', ctx.createSseErrorPayload(
            'AGENT_EXECUTION_FAILED',
            failureMessage,
          ));
          return finishWithRetryDecision('failed', 1, null);
        }
      }
    }
    // Capture the pi session file path for conversational continuity.
    // The session path is discovered by attachPiRpcSession when it
    // processes agent_end; persist it under (conversationId, agentId) so
    // another conversation in the same cwd cannot inherit this history.
    if (ctx.acpSession && typeof ctx.acpSession.getLastSessionPath === 'function') {
      const sessionPath = ctx.acpSession.getLastSessionPath();
      if (status === 'succeeded' && ctx.def.streamFormat === 'pi-rpc') {
        persistCapturedAgentSession(ctx.db, {
          conversationId: ctx.run.conversationId,
          agentId: ctx.def.id,
          actorUserId: ctx.run.actorUserId ?? null,
          sessionId: sessionPath,
          stablePromptHash: ctx.currentStableHash,
          stablePromptSections: ctx.currentStableSectionsJson,
          model: ctx.safeModel ?? null,
          cwd: ctx.agentSessionCwd,
          lastMessageId: ctx.run.assistantMessageId ?? null,
          lastInputTokens: ctx.observedInputTokensForSession(),
        });
        ctx.run.nativeSessionRecovery = markNativeSessionCaptured({
          previous: ctx.run.nativeSessionRecovery,
          agentId: ctx.def.id,
          sessionId: sessionPath,
          resumed: ctx.agentResumeCtx.isResuming,
        });
        ctx.publishNativeSessionRecoveryMetadata();
      }
    }
    if (status === 'succeeded') {
      let designCompletionChecked = false;
      if (ctx.strategyProtocol && !ctx.strategyProtocolResult) {
        const finishedProtocol = finishStrategyProtocol()!;
        ctx.strategyProtocolResult = finishedProtocol.parsed;
        const tail = finishedProtocol.visibleTail;
        if (tail) {
          // The frozen Harness prompt currently does not receive the nonce,
          // so its authoritative completion signal remains the verified
          // strategy verdict. Still fold a marker if a future frozen bundle
          // explicitly carries the protocol; this close-time tail bypasses
          // send() and would otherwise be the only uncovered visible path.
          const doneCapture = advanceAuthenticatedDoneCapture({
            fullVisibleText: ctx.strategyProtocolResult.visibleText,
            delta: tail,
            key: typeof ctx.run.doneKey === 'string' ? ctx.run.doneKey : '',
            state: {
              markerTail: ctx.run.completionMarkerTail ?? '',
              awaitingConclusion: ctx.run.completionMarkerAwaitingConclusion ?? false,
              authenticatedConclusion: ctx.run.authenticatedDoneConclusion ?? false,
            },
          });
          ctx.run.completionMarkerTail = doneCapture.markerTail;
          ctx.run.completionMarkerAwaitingConclusion = doneCapture.awaitingConclusion;
          ctx.run.authenticatedDoneConclusion = doneCapture.authenticatedConclusion;
        }
      }
      let deliverableValid = false;
      // A turn that emitted no Runtime State can still have delivered. The
      // coordinator may only infer that Direct Edit completion from verified
      // physical delivery, so resolve the evidence here too — otherwise the
      // inference has nothing to accept and correct work is discarded.
      const mayInferDirectEditCompletion = Boolean(
        ctx.strategyTaskAtStart
        && (
          odNextTurnMayInferDirectEditCompletion(
            ctx.strategyTaskAtStart,
            ctx.strategyProtocolResult,
          )
          || odNextTurnMayInferProductionCompletion(
            ctx.strategyTaskAtStart,
            ctx.strategyProtocolResult,
          )
        ),
      );
      const strategyPlanningOnly = ctx.isIntentResolution || ctx.strategyTaskAtStart?.executionIntent === 'plan_only'
        || ctx.strategyProtocolResult?.runtimeState?.executionIntent === 'plan_only';
      const strategyCompletionCandidate = Boolean(
        ctx.strategyTaskAtStart
        && !strategyPlanningOnly
        && (
          ctx.strategyProtocolResult?.runtimeState?.outcome === 'completed'
          || mayInferDirectEditCompletion
        ),
      );
      let processTreeQuiescentForFinalization = true;
      // Every successful physical Run can produce a final Web deliverable,
      // even when OD Next Runtime State is absent. Resolve the settled
      // filesystem before deciding whether the host syntax gate applies.
      if (ctx.acpAttemptTermination) {
        const termination = await ctx.acpAttemptTermination;
        processTreeQuiescentForFinalization = termination?.quiescent === true;
      }
      await ctx.runEndHooks.resolveRunArtifactOutcomeBeforeFinishAsync();
      const deliverableFinalization = await finalizeSuccessfulRunDeliverable({
        ...(ctx.run.artifactOutcome?.diff && ctx.baselineEntryFile ? { baselineEntryFile: ctx.baselineEntryFile } : {}),
        projectsRoot: ctx.PROJECTS_DIR,
        projectId: ctx.run.projectId ?? null,
        ...(ctx.projectRecord?.metadata !== undefined ? { projectMetadata: ctx.projectRecord.metadata } : {}),
        actor: runOwnerIdentity(ctx.run),
        artifactCount: typeof ctx.run.artifactCount === 'number' && Number.isFinite(ctx.run.artifactCount) ? ctx.run.artifactCount : 0,
        ...(Array.isArray(ctx.run.artifactPaths) ? { touchedPaths: ctx.run.artifactPaths } : {}),
        relatedPaths:
          ctx.run.artifactOutcome?.diff?.renderDependencyTouchedPaths ?? [],
        processTreeQuiescent: processTreeQuiescentForFinalization,
        syntaxFinalizerEnabled: deliverableSyntaxFinalizerEnabled(),
        ...(ctx.run.deliverableSyntaxRepair
          ? { repairState: ctx.run.deliverableSyntaxRepair }
          : {}),
        ...(ctx.run.deliverableSyntaxValidation?.metrics
          ? { previousMetrics: ctx.run.deliverableSyntaxValidation.metrics }
          : {}),
      });
      const { deliverable } = deliverableFinalization;
      // Adding a second page must not erase an unambiguous pre-run entry.
      // Retain only a verified baseline identity, without replacing a user's
      // explicit selection or metadata changed while this Run was executing.
      if (
        deliverable.valid && deliverable.linkedPage
        && deliverable.entryFile === ctx.baselineEntryFile
        && ctx.run.artifactOutcome?.diff && ctx.run.projectId && ctx.cwd
      ) {
        try {
          const current = getProject(ctx.db, ctx.run.projectId);
          if (
            current?.metadata?.kind === 'prototype'
            && !current.metadata.entryFile
            && resolveProjectDir(ctx.PROJECTS_DIR, current.id, current.metadata, { actor: runOwnerIdentity(ctx.run) }) === ctx.cwd
          ) {
            updateProject(ctx.db, current.id, {
              metadata: { ...current.metadata, entryFile: deliverable.entryFile },
              updatedAt: SYNC_KEEPS_UPDATED_AT,
            });
          }
        } catch (err) {
          console.warn('[deliverable] could not retain verified prototype entry');
          emitDiagnostic({ type: 'deliverable_entry_retain_failed', entryFile: deliverable.entryFile, message: errorMessage(err) });
        }
      }
      if (strategyCompletionCandidate) {
        ctx.design.runs.setDeliverableValidation?.(ctx.run, deliverable);
        deliverableValid = deliverable.valid;
        if (!deliverable.valid && ctx.strategyTaskAtStart) {
          console.info('[od-next-task] completion evidence rejected', {
            taskExecutionId: ctx.strategyTaskAtStart.taskExecutionId,
            runId: ctx.run.id,
            inputStage: ctx.strategyTaskAtStart.inputStage,
            validation: deliverable.validation,
          });
        }
      }
      // Host-owned syntax finalization is based on physical delivery, not on
      // OD Next strategy identity. It never resumes or prompts the Agent.
      if (deliverableFinalization.syntax.action !== 'skip') {
        const syntaxFinalization = deliverableFinalization.syntax;
        ctx.run.deliverableSyntaxValidation = syntaxFinalization.validation;
        if ('repairState' in syntaxFinalization.validation && syntaxFinalization.validation.repairState) {
          ctx.run.deliverableSyntaxRepair = syntaxFinalization.validation.repairState;
        }
        ctx.design.runs.persistState(ctx.run);
        {
          ctx.design.runs.emit(ctx.run, 'diagnostic', {
            type: 'deliverable_syntax_validation',
            source: 'run_finalizer',
            status: syntaxFinalization.validation.status,
            checker: 'checker' in syntaxFinalization.validation ? syntaxFinalization.validation.checker : null,
            candidateHash:
              'candidateHash' in syntaxFinalization.validation ? syntaxFinalization.validation.candidateHash : null,
            checkedFileCount:
              'checkedFiles' in syntaxFinalization.validation ? syntaxFinalization.validation.checkedFiles.length : 0,
            checkCount:
              syntaxFinalization.validation.metrics?.checkCount ?? null,
            checkerDurationMs:
              syntaxFinalization.validation.metrics?.checkerDurationMs ?? null,
            repairableCheckCount:
              syntaxFinalization.validation.metrics?.repairableCheckCount ?? null,
            repairExecutor:
              syntaxFinalization.validation.metrics?.repairExecutor ?? null,
            repairDurationMs:
              syntaxFinalization.validation.metrics?.repairDurationMs ?? null,
            appliedRepairRules:
              syntaxFinalization.validation.metrics?.appliedRepairRules ?? [],
            finalization: syntaxFinalization.validation.finalization,
            safeFixProposalCount: syntaxFinalization.validation.metrics?.safeFixProposalCount ?? null,
            safeFixProposalDurationMs: syntaxFinalization.validation.metrics?.safeFixProposalDurationMs ?? null,
          });
        }
        // A syntax warning is durable quality evidence, not an execution
        // failure. Continue the normal artifact/ref/version delivery path.
      }
      if (strategyCompletionCandidate) {
        // Observation only (this branch has no repair loop): did a phone-app
        // prototype actually ship inside the staged handset shell? Feeds
        // run_finished analytics so the rollout can measure shell adoption.
        if (
          deliverable.valid
          && ctx.projectRecord?.metadata?.kind === 'prototype'
          && typeof ctx.run.projectId === 'string'
        ) {
          try {
            const observation = await observeOdNextDeviceShell({
              projectRoot: resolveProjectDir(ctx.PROJECTS_DIR, ctx.run.projectId, ctx.projectRecord.metadata, { actor: runOwnerIdentity(ctx.run) }),
              entryFile: deliverable.entryFile,
              resolution: resolveOdNextDevicePlatform({
                metadata: ctx.projectRecord.metadata,
                textPlatform: typeof ctx.run.conversationId === 'string' && ctx.run.conversationId
                  ? readConversationIntentSignals(ctx.db, ctx.run.conversationId).devicePlatform
                  : null,
              }),
            });
            if (observation) {
              ctx.run.odNextDeviceShell = observation;
              console.info('[od-next-device-shell]', {
                runId: ctx.run.id,
                platform: observation.platform,
                resolvedFrom: observation.resolvedFrom,
                entryFile: observation.entryFile,
                shellPresent: observation.shellPresent,
              });
            }
            const primitives = await observeOdNextLayoutPrimitives({
              projectRoot: resolveProjectDir(ctx.PROJECTS_DIR, ctx.run.projectId, ctx.projectRecord.metadata, { actor: runOwnerIdentity(ctx.run) }),
              entryFile: deliverable.entryFile,
              primitivesCss: typeof ctx.run.appliedPluginSnapshotId === 'string'
                ? selectOdNextLayoutPrimitivesCss(await loadOdNextTaskResourcesForSnapshot({
                    bundledPluginsDir: ctx.BUNDLED_PLUGINS_DIR,
                    snapshot: getSnapshot(ctx.db, ctx.run.appliedPluginSnapshotId),
                  }))
                : null,
            });
            if (primitives) {
              ctx.run.odNextLayoutPrimitives = primitives.presence;
              console.info('[od-next-layout-primitives]', {
                runId: ctx.run.id,
                entryFile: primitives.entryFile,
                presence: primitives.presence,
              });
            }
          } catch (err) {
            console.warn(
              `[od-next-device-shell] observation skipped: ${errorMessage(err)}`,
            );
            emitDiagnostic({ type: 'od_next_device_shell_observation_skipped', message: errorMessage(err) });
          }
        }
      }
      // Capture after best-effort syntax repair: verified committed bytes on
      // success, or the retained original on refusal. Snapshotting denotes
      // delivery, not syntax correctness; the Run keeps the warning evidence.
      // Freeze the delivered bytes before linking the HTML version below;
      // cover rendering remains asynchronous and does not delay the Run.
      await ctx.runEndHooks.annotateDesignComponentsBeforeSuccess();
      await ctx.runEndHooks.recordDesignTemplateBasedOnBeforeSuccess();
      await ctx.runEndHooks.recordVariantStatesBeforeSuccess();
      await ctx.runEndHooks.captureChatArtifactsBeforeSuccess();
      try {
        await ctx.runEndHooks.snapshotAiHtmlVersionsBeforeSuccess();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const details = err instanceof AiHtmlVersionSnapshotError
          ? { failures: err.failures }
          : undefined;
        ctx.send('error', ctx.createSseErrorPayload(
          'HTML_VERSION_SNAPSHOT_FAILED',
          message,
          {
            retryable: false,
            ...(details ? { details } : {}),
          },
        ));
        finishStrategyAwarePhysicalRun('failed', 1, signal);
        return;
      }
      try {
        ctx.persistDeliveredAgentSessionState();
      } catch (err) {
        console.warn('[sessions] delivered session persistence failed', err);
        emitDiagnostic({ type: 'session_persist_failed', message: errorMessage(err) });
      }
      if (ctx.strategyTaskAtStart && ctx.strategyProtocolResult) {
        const strategyTaskAtStart = ctx.strategyTaskAtStart;
        let automaticContinuationChatBody: Record<string, unknown> | null = null;
        let executionPreflight;
        let complexRuntimeEvidence;
        try {
          let resolution: ReturnType<typeof validateStrategyIntentResolutionReply> | null = null;
          if (ctx.isIntentResolution) {
            try {
              resolution = validateStrategyIntentResolutionReply(strategyTaskAtStart, {
                runId: ctx.run.id, parsed: ctx.strategyProtocolResult, toolUseCount: ctx.strategyToolUseCount,
                completionEvidence: { physicalStatus: 'succeeded', deliverableValid, ...strategyRunWriteEvidence(ctx.run) },
              });
            } catch (err) {
              // The coordinator below persists and rejects the actual reply.
              // Invalid supplemental output must never prepare production facts.
              emitDiagnostic({ type: 'strategy_intent_resolution_invalid', message: errorMessage(err) });
            }
          }
          const effectiveParsed = resolution?.parsed ?? ctx.strategyProtocolResult;
          const planningOnly = resolution ? resolution.executionIntent === 'plan_only' : strategyPlanningOnly;
          const intentPending = requiresStrategyIntentResolution(strategyTaskAtStart, effectiveParsed);
          if (!planningOnly && !intentPending) {
            const lockedPlan = effectiveParsed.planContract ?? effectiveParsed.repairPlanContract ?? strategyTaskAtStart.planContract;
            const evidence = await resolveAutomaticContinuationEvidence({
              plan: lockedPlan,
              phase: effectiveParsed.runtimeState?.outcome === 'completed'
                ? 'completion'
                : 'eligibility',
              task: strategyTaskAtStart,
              run: ctx.run,
              localSyntheticCanary: readOdNextRolloutPolicy().localSyntheticCanary
                && process.env.NODE_ENV !== 'production',
              executionPreflightResolver: ctx.odNextExecutionPreflightResolver,
              complexProductionResolver: ctx.odNextComplexProductionResolver,
              runtimeCapabilitySnapshot: ctx.chatBody.runtimeCapabilitySnapshot,
            });
            executionPreflight = evidence.executionPreflight;
            complexRuntimeEvidence = evidence.complexRuntimeEvidence;
          }
        } catch (error) {
          if (ctx.run.cancelRequested || ctx.design.runs.isTerminal(ctx.run.status)) return;
          ctx.send('error', ctx.createSseErrorPayload(
            'OD_NEXT_EXECUTION_PREFLIGHT_FAILED',
            error instanceof Error ? error.message : String(error),
            { retryable: false },
          ));
          finishStrategyAwarePhysicalRun('failed', 1, signal);
          return;
        }
        // Cancellation can win while the daemon-owned resolver is awaiting
        // host facts. Never let the stale continuation allocate a new Run or
        // mutate the already-terminal task after that boundary.
        if (ctx.run.cancelRequested || ctx.design.runs.isTerminal(ctx.run.status)) return;
        if (!await ctx.passDesignCompletionGate()) return;
        designCompletionChecked = true;
        let transition;
        try {
          transition = prepareAutomaticStrategyContinuation({
            db: ctx.db,
            service: ctx.internalRunCreation,
            task: strategyTaskAtStart,
            parsed: ctx.strategyProtocolResult,
            toolUseCount: ctx.strategyToolUseCount,
            // OPEND-2765: the production stage closes with the keyed host
            // protocols, whose follow-up suggestions are user-visible prose.
            ...(typeof ctx.chatBody.locale === 'string' && ctx.chatBody.locale
              ? { locale: ctx.chatBody.locale }
              : {}),
            ...(executionPreflight ? { executionPreflight } : {}),
            ...(complexRuntimeEvidence ? { complexRuntimeEvidence } : {}),
            ...(
              strategyTaskAtStart.intentResolution
              || ctx.strategyProtocolResult.runtimeState?.outcome === 'completed'
              || strategyPlanningOnly
              || mayInferDirectEditCompletion
                ? {
                    completionEvidence: {
                      physicalStatus: 'succeeded',
                      deliverableValid,
                      ...strategyRunWriteEvidence(ctx.run),
                    },
                  }
                : {}),
            createMeta: (stage, instruction, taskRunIndex) => {
              const identity = createHash('sha256')
                .update(`${strategyTaskAtStart.taskExecutionId}:${stage}:${taskRunIndex}`)
                .digest('hex');
              const meta = {
                ...ctx.chatBody,
                // One logical task, several physical Runs. The chain is only
                // reassemblable downstream if each Run reports the lineage of
                // the Run that caused it.
                analyticsHints: {
                  ...(ctx.chatBody.analyticsHints ?? {}),
                  ...inheritedRunLineageHints(ctx.run, ctx.chatBody, taskRunIndex),
                },
                projectId: strategyTaskAtStart.projectId,
                conversationId: strategyTaskAtStart.conversationId,
                agentId: strategyTaskAtStart.selectedAgentId,
                appliedPluginSnapshotId: strategyTaskAtStart.snapshotId,
                pluginId: strategyTaskAtStart.strategyId,
                assistantMessageId: `odnext_assistant_${identity.slice(0, 32)}`,
                clientRequestId: `odnext_run_${identity.slice(0, 40)}`,
                message: instruction,
                currentPrompt: instruction,
                titleGeneration: undefined,
                userMessageId: undefined,
                odNextTaskInputSnapshot:
                  ctx.run.odNextTaskInputSnapshot ?? ctx.chatBody.odNextTaskInputSnapshot ?? null,
              };
              automaticContinuationChatBody = {
                ...meta,
                requestFingerprint: createHash('sha256')
                  .update(JSON.stringify({
                    taskExecutionId: strategyTaskAtStart.taskExecutionId,
                    sourceRunId: ctx.run.id,
                    stage,
                    taskRunIndex,
                    instruction,
                    projectId: meta.projectId,
                    conversationId: meta.conversationId,
                    agentId: meta.agentId,
                    snapshotId: meta.appliedPluginSnapshotId,
                  }))
                  .digest('hex'),
              };
              return automaticContinuationChatBody;
            },
          });
        } catch (error) {
          if (ctx.run.cancelRequested || ctx.design.runs.isTerminal(ctx.run.status)) return;
          ctx.send('error', ctx.createSseErrorPayload(
            'OD_NEXT_CONTINUATION_FAILED',
            error instanceof Error ? error.message : String(error),
            { retryable: false },
          ));
          finishStrategyAwarePhysicalRun('failed', 1, signal);
          return;
        }
        ctx.run.strategyTask = projectStrategyTask(transition.result.task, ctx.run.id);
        if (transition.start && transition.prepared?.kind === 'ready') {
          const nextRun = transition.prepared.run;
          nextRun.strategyTask = projectStrategyTask(transition.result.task, nextRun.id);
          inheritRunIdentity(nextRun, ctx.run);
          // Annotation lifecycle: the continuation carries this run's
          // annotation sends on — one send, settled when the chain ends.
          ctx.run.annotationContinuationRunId = nextRun.id;
          ctx.pendingStrategyContinuation = {
            run: nextRun,
            // `prepared.kind === 'ready'` means createMeta ran for this stage.
            chatBody: automaticContinuationChatBody!,
          };
        }
      }
      if (!designCompletionChecked && !await ctx.passDesignCompletionGate()) return;
      // H1: the version is recorded only once every path that could still
      // turn this attempt into `failed` (snapshot, preflight, continuation,
      // deliverable check) has passed. A run failed or canceled after
      // this point does not exist, so a `run` version never outlives its run.
      if (ctx.run.cancelRequested || ctx.design.runs.isTerminal(ctx.run.status)) return;
      await ctx.runEndHooks.mergeProjectSpecBeforeSuccess();
      await ctx.runEndHooks.guardProjectSpecWritesBeforeSuccess();
      await ctx.runEndHooks.commitRunVersionBeforeSuccess();
      if (ctx.run.cancelRequested || ctx.design.runs.isTerminal(ctx.run.status)) return;
      await ctx.runEndHooks.refreshProjectSpecOutdatedAfterCommit();
      if (ctx.run.cancelRequested || ctx.design.runs.isTerminal(ctx.run.status)) return;
    } else {
      // A failed or canceled run records no version, but its work tree is
      // still what `GET /spec` reads and what the next version will commit:
      // an agent-written spec file is put back on this path too.
      await ctx.runEndHooks.guardProjectSpecWritesBeforeSuccess();
    }
    const retried = finishWithRetryDecision(status, code, signal);
    if (!retried) startPendingContinuation();
    } finally {
      // Superseded attempts and early/error exits also release their own
      // receipt. The cleanup owner separately fences the shutdown deadline.
      ctx.completeCodexEvidenceCollection();
      ctx.cleanupPromptFile();
      // F14g §5.4: a combine run's run-tmp holds the scratch tree the harvest still
      // has to read; the resolve service releases it (through the same
      // `executionIsolation.release`) once the page is harvested.
      ctx.releaseProviderLease();
      const released = ctx.run.resolve
        ? Promise.resolve()
        : ctx.executionIsolation.release(ctx.isolationHandle, ctx.run.id).catch((err: unknown) => {
            emitDiagnostic({ type: 'isolation_release_failed', message: errorMessage(err) });
          });
      if (ctx.loginFileWriteBackDue && ctx.loginFileWriteBacks) {
        // Never affects status; materialize of a same-run retry waits on the
        // per-file lock, so the order between this and the retry is safe.
        void released.then(() => ctx.loginFileWriteBacks!.afterAttempt(ctx.run));
      } else {
        void released;
      }
    }
  };  return { markRpcCloseReason, finishStrategyAwarePhysicalRun, finishWithRetryDecision, startPendingContinuation, onChildClose };
}
