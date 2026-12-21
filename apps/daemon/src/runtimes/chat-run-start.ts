// Run START for a chat run (#24b step 5.1, moved out of `startServer` in
// `server.ts` as one piece): the per-turn admission and identity stamping,
// credentials, workspace and inputs, the prompt slice, the attempt plumbing
// (`send`, retry helpers, `RunAttemptContext` → `createRunTermination`), the
// launch preparation and spawn, the watchdogs and the stream handling. The
// run's END lives in `run-termination.ts` / `run-end-hooks.ts`; the prompt head
// in `chat-run-prompt.ts`.
//
// `createChatRunStarter(deps)` returns the same `(chatBody, run) => Promise<void>`
// `startServer` used to define inline; the body is that closure with `deps.` on
// the root values it read. Root `let`s and the four injectable `startServer`
// options are getters, read when the run starts. `startChatRun` calls itself
// for same-run retries, so the closure keeps its own name.

import type { CodexCleanupInvocation, createCodexThreadCleanupOwner } from '../agent-protocol/codex-app-server/cleanup-owner.js';
import { attachCodexAppServerSession } from '../agent-protocol/codex-app-server/session.js';
import { computeIncludeStable, createPhysicalAgentSessionUsageTracker, hashStableInstructions, resolveAgentResumeContext, resolveAgentResumeFailurePolicy, resolveAgentResumePromptPolicy, resolveResumeContinuationSeed } from '../agent-session-resume.js';
import type { AgentResumeContext } from '../agent-session-resume.js';
import { applyAgentLaunchEnv, buildLiveArtifactsMcpServersForAgent, checkPromptArgvBudget, checkWindowsCmdShimCommandLineBudget, checkWindowsDirectExeCommandLineBudget, getAgentDef, isKnownModel, isKnownReasoningEffort, isKnownServiceTier, resolveAgentLaunch, sanitizeCustomModel, spawnEnvForAgent } from '../agents.js';
import type { AnalyticsContext, AnalyticsService, readAnalyticsContext } from '../analytics.js';
import { readAppConfig, stripCredentialEnv } from '../app-config.js';
import { createArtifactFocusMarkerStripper } from '../artifact-focus-marker.js';
import type { RunActor } from '../auth/principal.js';
import { buildBrowserUseRunState, isBrowserUseRequested, renderBrowserUseUnavailablePrompt } from '../browser/index.js';
import type { createChatArtifactBlobStore } from '../chat-artifacts/blob-store.js';
import type { resolveChatArtifactQuota } from '../chat-artifacts/quota.js';
import { diagnoseClaudeCliFailure } from '../claude-diagnostics.js';
import type { loadCritiqueConfigFromEnv } from '../critique/config.js';
import { runOrchestrator } from '../critique/orchestrator.js';
import type { createRunRegistry } from '../critique/run-registry.js';
import { SKILLS_CWD_ALIAS, skillCwdAliasSegment, stageActiveSkill } from '../cwd-aliases.js';
import type { resolveDaemonCliPath, resolveDaemonResourceDir, resolveDataDir } from '../daemon-paths.js';
import { clearAgentSession, getConversation, getProject, latestTodoWriteInputForConversation, normalizeConversationSessionMode, upsertAgentSession, userRequestBeforeAssistantMessage } from '../db.js';
import type { openDatabase } from '../db.js';
import { validateLinkedDirs } from '../linked-dirs.js';
import { isManagedProjectCwd } from '../managed-project-cwd.js';
import { OPEN_DESIGN_PLUGIN_ID } from '../mcp-observability.js';
import { extractFromMessage } from '../memory.js';
import { initialNativeSessionRecoveryMetadata, markNativeSessionCaptured } from '../native-session-recovery.js';
import { createNextStepMarkerStripper } from '../next-step-marker.js';
import { createPanelGrammarStripper, strippingConsumedTheWholeFrame } from '../panel-grammar-strip.js';
import { getInstalledPlugin, getSnapshot } from '../plugins/index.js';
import { reconcileAssistantMessageOnRunEnd } from '../plugins/share-helpers.js';
import type { resolveProjectRoot } from '../project-root.js';
import { SandboxImportedProjectError, assertSandboxProjectRootAvailable, ensureProject, isGitLabBacked, listFiles, listProjectFolders } from '../projects.js';
import type { projectDir } from '../projects.js';
import { InvalidOdNextExactSendPromptError, bindOdNextExactSendPromptEvidence, buildPromptStackTelemetry } from '../prompt-telemetry.js';
import { computeStableSectionHashes, serializeStableSections } from '../prompts/stable-sections.js';
import type { StableSectionHashes } from '../prompts/stable-sections.js';
import { createRoleMarkerGuard } from '../role-marker-guard.js';
import { snapshotProjectArtifactsAsync } from '../run-artifact-fs.js';
import type { createRunArtifactBaselines } from '../run-artifact-fs.js';
import { inferBaselineHtmlEntry, validateRunDeliverable } from '../run-deliverable-validation.js';
import { withFailureStderrTail } from '../run-diagnostics.js';
import { classifyRunFailure } from '../run-failure-classification.js';
import { createRunLifecycleTracer, runLifecycleMarkersForStreamEvent } from '../run-lifecycle-tracer.js';
import type { RunLifecycleMark, RunLifecycleStreamEventMarkers } from '../run-lifecycle-tracer.js';
import { TERMINAL_RUN_STATUSES, runResultFromStatus } from '../run-result.js';
import { classifyAgentAuthFailure, classifyAgentServiceFailure, cursorAuthGuidance } from './auth.js';
import { UPLOAD_DIR, composeChatAgentTextPayload, describeStablePromptCache, excludeAcpImagePathsAlreadyDeliveredAsResources, formatDesignFilesWorkspaceHint, formatProjectAttachmentHint, normalizeCommentAttachments, renderCommentAttachmentHint, resolveChatExtraAllowedDirs, resolveOdNextRequestUserPrompt, resolveResearchCommandContract, resolveSafeProjectAttachments, resolveSafePromptImagePaths, selectPromptImagePaths } from './chat-prompt-inputs.js';
import { renderRunContextPrompt } from './chat-run-context.js';
import { applyClaudeStreamJsonRunBookkeeping, assertValidRuntimeDefFirstOutputTimeoutMs, assertValidRuntimeDefInactivityTimeoutMs, recordPromptDeliveredAtSpawn, resolveActiveInactivityTimeoutMs, resolveChatRunArtifactQuietPeriodMs, resolveChatRunFirstOutputTimeoutMs, resolveChatRunInactivityTimeoutMs, runtimeEmissionCountsAsAgentProgress, runtimeReadsPlainTextPromptFromStdin } from './chat-run-lifecycle.js';
import { finalizeRunMessageEvents, markAssistantMessageRunning, persistRunEventToAssistantMessage, persistRunFailureClassification } from './chat-run-messages.js';
import type { createChatRunPromptComposer } from './chat-run-prompt.js';
import { FORM_ANSWERED_GENERIC_OVERRIDE, FORM_ANSWERED_SYSTEM_OVERRIDE, FORM_ANSWERS_HEADER_RE, composeChatUserRequestForAgent, telemetryPromptFromRunRequest } from './chat-run-request.js';
import { createClaudeStreamHandler } from './claude-stream.js';
import { preflightCodexDefaultModel } from './codex-model-preflight.js';
import { CODEX_APP_SERVER_STREAM_FORMAT, applyCodexTransportOverride, codexResolvedSandboxMode } from './defs/codex.js';
import { ensureDetectedRuntimeCapabilities, ensureDetectedRuntimeVersions, getDetectedRuntimeVersions } from './detection.js';
import { stagePromptImagesForSubject } from './isolation-image-staging.js';
import { createJsonEventStreamHandler } from './json-event-stream.js';
import { loadMmdRouteLaunchEnv } from './mmd-routes.js';
import { findKnownModel, resolveModelForAgent, resolveModelForServiceTier } from './models.js';
import { resolveBundledOdNextRuntimeCapability } from './od-next-capability-gate.js';
import { assertOdNextSemanticRequestFactProducerCoverage } from './od-next-exact-input.js';
import { pinRunWorkspaceScopeForProject } from './project-workspace-scope.js';
import { preparePromptFileForAgent } from './prompt-file.js';
import { ASK_USER_SCAN_CAP, captureRunWorkCompletenessSignals, filesystemEmptyAnswerFallbackText, filesystemWriteFileNamesFromRunEvents } from './run-artifacts.js';
import { createRunEndHooks } from './run-end-hooks.js';
import { agentFailureIdentity, createSseErrorPayload, rewriteKnownAgentStreamError } from './run-failure-identity.js';
import { resolveRunProjectKindForAnalytics } from './run-lifecycle-analytics.js';
import { runOwnerIdentity } from './run-owner.js';
import { encodeStreamJsonUserMessage } from './run-steering.js';
import { createRunTermination } from './run-termination.js';
import type { PendingStrategyContinuation, RetryAnalyticsDecision, RetryTelemetryDecision, RunAttemptAgentSession, RunAttemptContext, RunTerminalStatus } from './run-termination.js';
import type { ChatRun, RunRetryFailureSummary } from './chat-run-records.js';
import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import { TerminalControlSequenceStripper } from './terminal-control.js';
import { stampToolTiming } from './tool-timing.js';
import { runtimeResumesSessionById } from './types.js';
import { encodeOwnership, isolationErrorCode } from '../services/execution-isolation/index.js';
import type { ExecutionIsolation, IsolationHandle } from '../services/execution-isolation/index.js';
import { writeManagedProjectFileNoFollow } from '../services/execution-isolation/nofollow.js';
import { rewritePromptHostPaths } from '../services/execution-isolation/prompt-paths.js';
import type { GitLabProjectRecord } from '../services/gitlab/clone.js';
import { pagesUrlForRef } from '../services/gitlab/pages-ci.js';
import { ownBranchFor } from '../services/gitlab/refs.js';
import type { LoginFileWriteBacks } from '../services/login-file-writeback.js';
import { loginFileEventFields } from '../services/login-files.js';
import type { ProjectHistoryService } from '../services/project-history/index.js';
import { RunCredentialError, credentialSourceEventFields } from '../services/run-credentials.js';
import { runPreferencesFromAgentModels } from '../services/run-preferences.js';
import { unsavedMessagesDiagnostic } from '../services/unsaved-messages-diagnostic.js';
import { userRuntimeHomes } from '../services/user-runtime-homes.js';
import { resolveSkillId } from '../skills.js';
import type { OdNextComplexProductionResolver, OdNextExecutionPreflightResolver } from '../strategies/od-next/automatic-continuation-service.js';
import { blockAutomaticContinuation, projectStrategyTask } from '../strategies/od-next/automatic-simple-production.js';
import { loadOdNextTaskResourcesForSnapshot, materializeOdNextDeviceFrames } from '../strategies/od-next/device-frames.js';
import { InvalidFrozenSkillPackageError, materializeFrozenSkillPackage, renderFrozenSkillRosterContext } from '../strategies/od-next/frozen-skill-package.js';
import { startIntentResolution } from '../strategies/od-next/intent-resolution-store.js';
import { isStrategyIntentResolutionRun } from '../strategies/od-next/intent-resolution.js';
import { createOdNextNativeBuildPackageBindings, nativeBuildPackageBindingMap } from '../strategies/od-next/native-build-package.js';
import { createOdNextRunProtocol } from '../strategies/od-next/protocol.js';
import type { OdNextMachineProtocolResult } from '../strategies/od-next/protocol.js';
import type { createStrategyRunWriteEvidenceRecorder } from '../strategies/od-next/run-write-evidence.js';
import { OdNextTaskInputSnapshotError, createOdNextRunInputProjection, removeOdNextRunInputProjection } from '../strategies/od-next/task-input-snapshot.js';
import type { OdNextRunInputProjection } from '../strategies/od-next/task-input-snapshot.js';
import { getStrategyTaskExecutionByRunId, isInitialStrategyTaskRun } from '../strategies/task-store.js';
import type { StrategyTaskExecutionRecord } from '../strategies/task-store.js';
import { createAgentTitleMarkerStripper } from '../title-marker.js';
import { createToolLoopGuard, resolveToolLoopMode } from '../tool-loop-guard.js';
import type { ToolLoopVerdict } from '../tool-loop-guard.js';
import { CHAT_TOOL_ENDPOINTS, CHAT_TOOL_OPERATIONS, resolveChatToolTokenTtlMs, toolTokenRegistry } from '../tool-tokens.js';
import type { ToolTokenRevocationReason } from '../tool-tokens.js';
import { userFacingAgentLabel } from '../user-facing-agent-label.js';
import { CREDENTIAL_ROUTE_HINT_KEYS, parseChatRequirementsDocRef, readRequirementsDraftTexts, OD_NEXT_BUNDLE_ECHO_GUARD_V2, OD_NEXT_FALLBACK_DIAGNOSTIC, advanceAuthenticatedDoneCapture, executionProfileFromStreamFormat, odNextFallbackFamily, recalledTodosFromTodoWriteInput, renderChatTurnHostProtocolInstructions, resolveRunPreferences, withConversationReferences, withGitLabReadFacts } from '@open-design/contracts';
import type { ApiErrorCode, ChatRequirementsDocRef, GitLabProjectMetadata, RecalledTodo } from '@open-design/contracts';
import { agentIdToTracking, modelIdForTracking } from '@open-design/contracts/analytics';
import { createCommandInvocation } from '@open-design/platform';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type Database from 'better-sqlite3';
import type { createAgentRuntimeEnv, createAgentRuntimeToolPrompt, createDaemonDataDirConfiguredAgentEnv, createOpenDesignToolEnv, DesktopArtifactExporter } from '../server.js';
import type { GitLabServices } from '../server/compose-gitlab.js';
import type { ProjectDocsServices } from '../server/compose-project-docs.js';
import type { RunsServices } from '../server/compose-runs.js';
import type { DesignSystemsServices } from '../server/compose-design-systems.js';
import type { RunWorkspaceScope } from './project-workspace-scope.js';

/** The session an attempt attaches over the child's stdio, by runtime family. */
type AttemptAgentSession = ReturnType<typeof attachCodexAppServerSession>;

/**
 * `resolveAgentResumeContext`'s stand-in when the agent cannot resume at all:
 * nothing stored, no session id minted. `newSessionId` is `undefined` rather
 * than `null` and `storedLastMessageId` is absent; every reader tests truthiness
 * or `== null`, so the two shapes behave alike.
 */
type NoResumeContext = Omit<AgentResumeContext, 'newSessionId' | 'storedLastMessageId'> & {
  newSessionId: undefined;
  storedLastMessageId?: undefined;
};

/** What starting a chat run reads from `startServer`'s composition root. */
export interface ChatRunStartDeps {
  PROJECT_ROOT: string;
  OD_BIN: string;
  OD_NODE_BIN: string;
  SKILLS_DIR: string;
  DESIGN_SYSTEMS_DIR: string;
  BUNDLED_PLUGINS_DIR: string;
  RUNTIME_DATA_DIR: string;
  CHAT_ARTIFACT_BLOBS: ReturnType<typeof createChatArtifactBlobStore>;
  CHAT_ARTIFACT_QUOTA: ReturnType<typeof resolveChatArtifactQuota>;
  CRITIQUE_ARTIFACTS_DIR: string;
  PROJECTS_DIR: string;
  /** Process-level registries the root owns; keyed by run id. */
  activeChatAgentEventSinks: Map<string, unknown>;
  activeChatRunHandles: Map<string, unknown>;
  emitProjectEvent: (projectId: string, payload: unknown) => boolean;
  critiqueCfg: ReturnType<typeof loadCritiqueConfigFromEnv>;
  runArtifactBaselines: ReturnType<typeof createRunArtifactBaselines>;
  critiqueWarnedAdapters: Set<string>;
  critiqueRunRegistry: ReturnType<typeof createRunRegistry>;
  createAgentRuntimeEnv: typeof createAgentRuntimeEnv;
  createAgentRuntimeToolPrompt: typeof createAgentRuntimeToolPrompt;
  createOpenDesignToolEnv: typeof createOpenDesignToolEnv;
  createDaemonDataDirConfiguredAgentEnv: typeof createDaemonDataDirConfiguredAgentEnv;
  /** `startServer` options, injectable by tests; read when a run starts. */
  readonly desktopArtifactExporter: DesktopArtifactExporter | null;
  readonly inheritedEnvironment: (baseEnv?: NodeJS.ProcessEnv) => Record<string, string>;
  readonly odNextExecutionPreflightResolver: OdNextExecutionPreflightResolver | null;
  readonly odNextComplexProductionResolver: OdNextComplexProductionResolver | null;
  multiUser: boolean;
  /** Root `let`s assigned during startup; read when a run starts. */
  readonly executionIsolation: ExecutionIsolation;
  readonly loginFileWriteBacks: LoginFileWriteBacks | null;
  readonly daemonUrl: string;
  memoryDataDirForRunActor: (actor: { hubUserId: string } | null) => string | null;
  db: Database.Database;
  strategyWriteEvidence: ReturnType<typeof createStrategyRunWriteEvidenceRecorder>;
  codexThreadCleanupOwner: ReturnType<typeof createCodexThreadCleanupOwner>;
  // Runs cluster.
  design: RunsServices['design'];
  usageLedger: RunsServices['usageLedger'];
  runPreferencesStore: RunsServices['runPreferencesStore'];
  internalRunCreation: RunsServices['internalRunCreation'];
  runCredentials: RunsServices['runCredentials'];
  mediaCredentialsForRun: RunsServices['mediaCredentialsForRun'];
  usageAdminContact: string | null;
  acquireDesignRuntimeSourceAuthority: (projectId: string, actor?: RunActor | null) => Promise<{ projectRoot: string; identity: string; assertCurrent: () => Promise<void>; assertCurrentSync: () => void; readSource: (sourcePath: string) => Promise<string>; readSourceFile: (sourcePath: string, maxBytes?: number | undefined) => Promise<{ path: string; encoding: "utf8"; content: string; } | { path: string; encoding: "base64"; content: string; }>; observeTargetPackages: (names: readonly string[]) => Promise<{ name: string; installation: { status: "observed"; version: string; } | { status: "unknown"; }; declaredRange?: string | undefined; }[]>; }>;
  projectHistory: ProjectHistoryService;
  // GitLab cluster.
  agentGitLabRead: GitLabServices['agentGitLabRead'];
  gitlabClones: GitLabServices['gitlabClones'];
  gitlabProjectRecord: GitLabServices['gitlabProjectRecord'];
  gitlabOwnLine: GitLabServices['gitlabOwnLine'];
  generationScope: (projectId: any, workspaceScope?: Readonly<{ schemaVersion: 1; projectId: string; workspaceId: string; workspaceMemberId?: string | null; source: "persisted_project_binding"; }> | null, actor?: RunActor | null) => { workspaceId: string | null; accountIdentity: string; projectRoot: string; };
  // Project-documents and design-systems clusters.
  projectSpecService: ProjectDocsServices['projectSpecService'];
  projectFlowService: ProjectDocsServices['projectFlowService'];
  /** Document-first: resolves the text a design run received, so the run-end hook can record `designedFrom`. */
  requirementsDocService?: ProjectDocsServices['requirementsDocService'];
  loadDesignTemplatePage: DesignSystemsServices['loadDesignTemplatePage'];
  designConformance: DesignSystemsServices['designConformance'];
  /** #48 (F14h): bounded wait for a GitLab design system's first catalogue fetch before the run starts. */
  awaitGitLabDesignSystemCatalogue: (actor: RunActor | null, designSystemId: string | null) => Promise<void>;
  chatRunPrompt: ReturnType<typeof createChatRunPromptComposer>;
}


export function createChatRunStarter(deps: ChatRunStartDeps) {

  const startChatRun = async (chatBody: Record<string, any>, run: ChatRun) => {
    const lifecycle = createRunLifecycleTracer(run);
    lifecycle.mark('chat_run_started');
    const pendingNativeSessionContinue =
      run.nativeSessionContinuePending &&
      typeof run.nativeSessionContinuePending.sessionId === 'string'
        ? run.nativeSessionContinuePending
        : null;
    run.nativeSessionContinuePending = null;
    /** @type {Partial<ChatRequest> & { imagePaths?: string[] }} */
    chatBody = chatBody || {};
    const figPlanner = chatBody.figPlanner === true;
    const runMemoryActor = run.actor ?? null;
    const runMemoryDataDir = deps.memoryDataDirForRunActor(runMemoryActor);
    const memoryByokProfileRef = typeof chatBody.byokProfileRef?.id === 'string'
      ? { id: chatBody.byokProfileRef.id }
      : null;
    let strategyTaskAtStart: StrategyTaskExecutionRecord | null;
    try {
      strategyTaskAtStart = getStrategyTaskExecutionByRunId(deps.db, run.id);
    } catch (error) {
      return deps.design.runs.fail(
        run,
        error instanceof InvalidFrozenSkillPackageError
          ? 'OD_NEXT_SKILL_SNAPSHOT_INVALID'
          : 'OD_NEXT_TASK_STATE_INVALID',
        error instanceof Error ? error.message : String(error),
      );
    }
    const taskInputOwner = run.odNextTaskInputSnapshot ?? null;
    if (taskInputOwner && !strategyTaskAtStart) {
      return deps.design.runs.fail(
        run,
        'OD_NEXT_TASK_STATE_INVALID',
        'OD Next Run retains an immutable input owner but has no persisted task mapping.',
      );
    }
    const strategyRunMapping = strategyTaskAtStart?.runs.find(
      (mapping) => mapping.runId === run.id,
    ) ?? null;
    if (
      strategyTaskAtStart
      && (
        !strategyRunMapping
        || strategyTaskAtStart.latestRunId !== run.id
        || strategyRunMapping.inputStage !== strategyTaskAtStart.inputStage
        || !taskInputOwner
        || taskInputOwner.taskExecutionId !== strategyTaskAtStart.taskExecutionId
        || taskInputOwner.manifestSha256
          !== strategyTaskAtStart.frozenInputIdentity.taskInputManifestSha256
        || strategyTaskAtStart.frozenInputIdentity.snapshotId
          !== strategyTaskAtStart.snapshotId
        || run.projectId !== strategyTaskAtStart.projectId
        || run.conversationId !== strategyTaskAtStart.conversationId
        || run.agentId !== strategyTaskAtStart.selectedAgentId
        || run.appliedPluginSnapshotId !== strategyTaskAtStart.snapshotId
        || chatBody.projectId !== strategyTaskAtStart.projectId
        || chatBody.conversationId !== strategyTaskAtStart.conversationId
        || chatBody.agentId !== strategyTaskAtStart.selectedAgentId
        || chatBody.appliedPluginSnapshotId !== strategyTaskAtStart.snapshotId
      )
    ) {
      return deps.design.runs.fail(
        run,
        'OD_NEXT_TASK_STATE_INVALID',
        'OD Next Run, request, immutable input owner, and persisted task mapping are not one exact scope.',
      );
    }
    const persistedStrategyFinalText = strategyRunMapping?.finalText.text ?? null;
    const isOdNextInitialRun = Boolean(strategyTaskAtStart && isInitialStrategyTaskRun(strategyTaskAtStart, run.id));
    const isIntentResolution = Boolean(strategyTaskAtStart && isStrategyIntentResolutionRun(strategyTaskAtStart, run.id));
    const isOdNextRequestStage = strategyRunMapping?.inputStage === 'request';
    const hasExplicitCurrentPrompt = Object.prototype.hasOwnProperty.call(
      chatBody,
      'currentPrompt',
    );
    const strategyProtocol = strategyTaskAtStart
      ? createOdNextRunProtocol(strategyRunMapping)
      : null;
    let strategyProtocolResult: OdNextMachineProtocolResult | null = null;
    let strategyToolUseCount = 0;
    let pendingStrategyContinuation: PendingStrategyContinuation | null = null;
    const {
      agentId,
      message,
      currentPrompt,
      priorTranscript,
      resumeContinuation,
      systemPrompt,
      imagePaths = [],
      projectId,
      conversationId,
      assistantMessageId,
      clientRequestId,
      skillId,
      skillIds,
      designSystemId,
      designTemplate = null,
      requirementsDoc = null,
      requirementsDraftText = null,
      sessionMode,
      attachments = [],
      commentAttachments = [],
      model,
      reasoning,
      serviceTier,
      locale,
      research,
      context,
      titleGeneration,
      byokMediaDefaults,
    } = chatBody;
    lifecycle.mark('prompt_build_start');
    if (typeof projectId === 'string' && projectId) run.projectId = projectId;
    if (typeof conversationId === 'string' && conversationId)
      run.conversationId = conversationId;
    if (typeof assistantMessageId === 'string' && assistantMessageId)
      run.assistantMessageId = assistantMessageId;
    if (typeof clientRequestId === 'string' && clientRequestId)
      run.clientRequestId = clientRequestId;
    if (typeof agentId === 'string' && agentId) run.agentId = agentId;
    const unsavedMessages = unsavedMessagesDiagnostic(chatBody.unsavedMessageIds);
    if (unsavedMessages) {
      console.warn(`[conversation] run ${run.id} starts with ${unsavedMessages.count} message(s) the client could not save (project ${run.projectId ?? '-'}, conversation ${run.conversationId ?? '-'})`);
      deps.design.runs.emit(run, 'diagnostic', unsavedMessages);
    }
    let odNextTaskInputSnapshot: OdNextRunInputProjection | null = null;
    const cleanupOdNextRunInputProjection = () => {
      if (!odNextTaskInputSnapshot) return;
      try {
        removeOdNextRunInputProjection(odNextTaskInputSnapshot);
      } catch (error) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
        console.warn(
          '[od-next] run input projection cleanup failed',
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        odNextTaskInputSnapshot = null;
      }
    };
    // P1: the provider runtime lease of a copilot / custom-provider route; released once per attempt.
    let providerLease: { release(): Promise<void> } | null = null;
    const releaseProviderLease = () => {
      const lease = providerLease;
      providerLease = null;
      if (lease) void lease.release().catch((error) => console.warn(`[credentials] provider release failed for run ${run.id}: ${error instanceof Error ? error.message : String(error)}`));
    };
    const finishRun = (status: RunTerminalStatus, code: number | null = null, signal: NodeJS.Signals | string | null = null) => {
      cleanupOdNextRunInputProjection();
      releaseProviderLease();
      finalizeRunMessageEvents(deps.db, run);
      return deps.design.runs.finish(run, status, code, signal);
    };
    const failRun = (code: string, message: string) => {
      cleanupOdNextRunInputProjection();
      releaseProviderLease();
      return deps.design.runs.fail(run, code, message);
    };
    /**
     * F11c §2.6 — a credential preflight failure never spawns a child, so the
     * close-hook classification at `finishWithRetryDecision` never runs for it.
     * Stamp the classifier's verdict here so `statusBody`, the SSE `error`
     * frame and the persisted assistant message carry `failureDetail` /
     * `failureAction` / `retryable` exactly like a post-spawn failure would.
     * Names only: `code` is `SECRET_MISSING:<name>` at most, never a value.
     */
    const failRunWithCredentialClassification = (code: string, message: string) => {
      const failure = classifyRunFailure({
        result: 'failed',
        status: { status: 'failed', error: message, errorCode: code, exitCode: null, signal: null },
        errorCode: code,
        agentId: run.agentId,
        events: run.events,
      });
      run.failureCategory = failure?.failure_category ?? null;
      run.failureDetail = failure?.failure_detail ?? null;
      run.failureAction = failure?.user_action ?? null;
      run.retryable = typeof failure?.retryable === 'boolean' ? failure.retryable : null;
      cleanupOdNextRunInputProjection();
      releaseProviderLease();
      const routeReason = code.startsWith('BLOCKED_CREDENTIAL_SCOPE:') ? code.slice('BLOCKED_CREDENTIAL_SCOPE:'.length) : null;
      const result = deps.design.runs.fail(run, code, message, {
        ...(typeof failure?.retryable === 'boolean' ? { retryable: failure.retryable } : {}),
        details: {
          ...(failure?.failure_category ? { failureCategory: failure.failure_category } : {}),
          ...(failure?.failure_detail ? { failureDetail: failure.failure_detail } : {}),
          ...(failure?.user_action ? { failureAction: failure.user_action } : {}),
          ...(code.includes(':') ? { name: code.slice(code.indexOf(':') + 1) } : {}),
          // P1: a refused credential route names its reason and the i18n hint that says where to bind.
          ...(routeReason ? { code: 'BLOCKED_CREDENTIAL_SCOPE', reason: routeReason, hintKey: CREDENTIAL_ROUTE_HINT_KEYS[routeReason as keyof typeof CREDENTIAL_ROUTE_HINT_KEYS] ?? CREDENTIAL_ROUTE_HINT_KEYS.route_unavailable } : {}),
        },
      });
      persistRunFailureClassification(deps.db, run);
      return result;
    };
    // Freeze the Workspace address once, before the first asynchronous setup
    // step. HTTP-created runs already carry the scope captured by the request
    // authorization transaction. Internal runs pin here. Retries reuse the
    // existing property and therefore never consult a later project rebind.
    if (!Object.prototype.hasOwnProperty.call(run, 'workspaceScope')) {
      run.workspaceScope =
        typeof projectId === 'string' && projectId
          ? pinRunWorkspaceScopeForProject(deps.db, projectId)
          : null;
      deps.design.runs.persistState(run);
    }
    const designAuthority = typeof run.projectId === 'string' && run.projectId
      ? { projectId: run.projectId, conversationId: run.conversationId ?? null, scope: deps.generationScope(run.projectId, run.workspaceScope, run.actor ?? null), actor: run.actor ?? null } : null;
    const passDesignCompletionGate = async () => {
      if (!designAuthority) return true;
      try {
        const project = getProject(deps.db, designAuthority.projectId);
        await validateRunDeliverable({ projectsRoot: deps.PROJECTS_DIR, projectId: run.projectId,
          projectMetadata: project?.metadata, actor: runOwnerIdentity(run), runStatus: 'succeeded', artifactCount: 1 });
        return !run.cancelRequested && !TERMINAL_RUN_STATUSES.has(run.status);
      } catch (error) {
        failRun('DELIVERABLE_VALIDATION_FAILED', error instanceof Error ? error.message : String(error));
        return false;
      }
    };
    // Stash the original user prompt + per-turn config so the
    // langfuse-bridge report path can include them without reaching back
    // into chatBody across the createChatRunService boundary. Each field
    // is optional and only set when the chat body actually carried it.
    const telemetryPrompt = telemetryPromptFromRunRequest(message, currentPrompt);
    if (
      !pendingNativeSessionContinue &&
      typeof telemetryPrompt === 'string'
    ) {
      run.userPrompt = telemetryPrompt;
    }
    if (typeof model === 'string' && model) run.model = model;
    if (typeof reasoning === 'string' && reasoning) run.reasoning = reasoning;
    if (typeof serviceTier === 'string' && serviceTier) run.serviceTier = serviceTier;
    if (typeof skillId === 'string' && skillId) run.skillId = skillId;
    if (typeof designSystemId === 'string' && designSystemId)
      run.designSystemId = designSystemId;
    const conversationSession =
      typeof conversationId === 'string' && conversationId
        ? getConversation(deps.db, conversationId)
        : null;
    const runSessionMode =
      sessionMode === 'chat' || sessionMode === 'design' || sessionMode === 'plan'
        ? normalizeConversationSessionMode(sessionMode)
        : normalizeConversationSessionMode(conversationSession?.sessionMode);
    // Single choke point for the codex transport switch. Every other
    // agent — and codex with the switch off — gets back the identical
    // registry object, so nothing below can tell this call happened.
    const def = applyCodexTransportOverride(getAgentDef(agentId));
    if (!def)
      return failRun(
        'AGENT_UNAVAILABLE',
        `unknown agent: ${agentId}`,
      );
    if (!def.bin)
      return failRun('AGENT_UNAVAILABLE', 'agent has no binary');
    if (figPlanner) {
      if (!projectId || runSessionMode !== 'chat' || strategyTaskAtStart || run.resolve ||
        typeof currentPrompt !== 'string' || !currentPrompt.trim() || currentPrompt.length > 64000 ||
        imagePaths?.length || attachments?.length || commentAttachments?.length || requirementsDoc ||
        skillId || skillIds?.length || designSystemId || designTemplate || research || chatBody.taskExecutionId)
        return failRun('BAD_REQUEST', 'FIG 对话只接受与当前需求关联的文字请求。');
      if (def.id !== 'codex' && def.id !== 'claude')
        return failRun('BAD_REQUEST', '请为 FIG 对话选择支持只读规划的 Codex 或 Claude。');
    }
    // P4: a workspace that already spent its daily token budget starts no Run.
    const budgetWorkspaceId = run.workspaceScope?.workspaceId ?? null;
    if (budgetWorkspaceId) {
      let budget = null;
      try { budget = deps.usageLedger.workspaceBudget(budgetWorkspaceId); }
      catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ /* an unreadable ledger never blocks work; the budget is re-read next attempt */ }
      if (budget?.status === 'exceeded') {
        return failRun('USAGE_BUDGET_EXCEEDED', `this workspace reached its daily budget of ${budget.dailyTokenLimit} tokens (UTC day); ask an administrator${deps.usageAdminContact ? ` (${deps.usageAdminContact})` : ''} to raise it or try again tomorrow`);
      }
    }
    // F11c §4 C — THE credential seam. Resolved once per attempt, before the
    // prompt-side runtime probe reads any configured env. A RunCredentialError
    // fails the run with names only; anything else is a programming error and
    // must not be swallowed into `{}`.
    let creds;
    // F13b D-7: CLI and BYOK reveals share the captured routine purpose.
    const credentialPurpose = run.credentialPurpose ?? 'run';
    try {
      // F15: attempt counter names the materialize tmp file; homeAccess comes from the isolation kind (§5.5).
      // #89: a rotating login is admitted into one home at a time (`claimLoginFile`).
      const loginFileActor = run.actor;
      const loginFileWriteBacks = deps.loginFileWriteBacks;
      const loginFileCtx = loginFileActor
        ? {
          attempt: (run.retryAttemptCount ?? 0) + 1,
          homeAccess: deps.executionIsolation.homeAccess(loginFileActor.hubUserId, run.id),
          ...(loginFileWriteBacks ? { claimLoginFile: (subject: string) => loginFileWriteBacks.claim(subject, loginFileActor.hubUserId, run.id) } : {}),
        }
        : {};
      // P1: where the run happens; the credential route is the only entry for scoped credentials.
      const routeCtx = {
        route: {
          projectId: run.workspaceScope?.projectId ?? (typeof projectId === 'string' && projectId ? projectId : null),
          workspaceId: run.workspaceScope?.workspaceId ?? null,
          explicitCredentialId: typeof chatBody.credentialId === 'string' && chatBody.credentialId ? chatBody.credentialId : null,
        },
      };
      creds = run.credentialForceLocal && run.credentialForceLocal.length > 0
        ? await deps.runCredentials.resolve(run.actor ?? null, def.id, { runId: run.id, purpose: credentialPurpose, forceLocalNames: run.credentialForceLocal, ...loginFileCtx, ...routeCtx })
        : await deps.runCredentials.resolve(run.actor ?? null, def.id, { runId: run.id, purpose: credentialPurpose, ...loginFileCtx, ...routeCtx });
      providerLease = creds.provider ?? null;
      deps.loginFileWriteBacks?.noteMaterialized(run, creds.loginFiles);
    } catch (error) {
      if (error instanceof RunCredentialError) {
        run.credentialSource = 'none';
        return failRunWithCredentialClassification(error.runErrorCode, error.message);
      }
      throw error;
    }
    run.credentialSource = creds.source;
    run.credentialOrigin = creds.origin;
    run.credentialRoute = creds.route ?? null;
    run.loginFiles = creds.loginFiles?.map((m) => ({
      agent: m.spec.agent, method: m.spec.method, present: m.present, fpTail: m.fpTail,
      // Whose F15 login file this is: the actor's own, or a teammate's routed
      // `legacy:file:` row; null for a stored login credential (it has its own
      // verification and is not a per-user login file).
      loginOwnerHubUserId: !m.credentialRef
        ? run.actor?.hubUserId ?? null
        : m.credentialRef.credentialId.startsWith('legacy:file:') ? m.credentialRef.ownerHubUserId ?? /^legacy:file:([^:]+):/.exec(m.credentialRef.credentialId)?.[1] ?? null : null,
    }));
    // Emission gated so a not-logged-in single-user run stays frame-identical.
    if (deps.runCredentials.policy !== 'local' || run.actor) {
      deps.design.runs.emit(run, 'diagnostic', {
        type: 'credential_source',
        policy: deps.runCredentials.policy,
        ...credentialSourceEventFields(creds),
        // F15: names only, and only when a file was materialized — fallback/local frames stay byte-identical (L8).
        ...(creds.loginFiles && creds.loginFiles.length > 0 ? loginFileEventFields(creds.loginFiles) : {}),
        actorUserId: run.actorUserId ?? null,
      });
    }
    // F11c §6 — server-side BYOK: a hub profile ref replaces the client key.
    let byokProvider = chatBody.byokProvider;
    if (chatBody.byokProfileRef && typeof chatBody.byokProfileRef.id === 'string') {
      try {
        byokProvider = await deps.runCredentials.resolveByok(run.actor ?? null, chatBody.byokProfileRef.id, { runId: run.id, purpose: credentialPurpose });
      } catch (error) {
        if (error instanceof RunCredentialError) {
          return failRunWithCredentialClassification(error.runErrorCode, error.message);
        }
        throw error;
      }
    }
    // The BYOK profile above feeds memory extraction only; the agent runs the
    // model the user picked (a gateway is a custom-provider credential).
    const requestedRuntimeModel = model;
    // Validate the checked-in runtime timeout hints immediately
    // after the runtime def is selected and before any side-effectful
    // setup (auto-memory extract, `.mcp.json` write/unlink,
    // composeSystemPrompt, prompt persistence). A bad def value would
    // otherwise abort the run only at watchdog-arm time, after that
    // setup has already mutated local state, leaving confusing partial
    // residue behind (issue #2467 review on PR #2579).
    //
    // Catch is intentionally narrowed to `RangeError`, the only kind
    // the runtime timeout validators are allowed to throw
    // for invalid checked-in values. Anything else (a regression that
    // makes the helper throw on a valid value, an unrelated bug
    // introduced while touching this path) should bubble up to the
    // outer chat-run starter — which surfaces it as
    // `AGENT_EXECUTION_FAILED` — rather than being misreported as
    // "the runtime def is bad" and burying the real failure.
    try {
      assertValidRuntimeDefInactivityTimeoutMs(def.inactivityTimeoutMs);
      assertValidRuntimeDefFirstOutputTimeoutMs(def.firstOutputTimeoutMs);
    } catch (err) {
      if (err instanceof RangeError) {
        return failRun('AGENT_RUNTIME_DEF_INVALID', err.message);
      }
      throw err;
    }
    const safeCommentAttachments =
      normalizeCommentAttachments(commentAttachments);
    if (
      (typeof message !== 'string' || !message.trim()) &&
      safeCommentAttachments.length === 0
    ) {
      return failRun('BAD_REQUEST', 'message required');
    }
    const browserUseRunState = buildBrowserUseRunState({
      requested: isBrowserUseRequested(message, currentPrompt, systemPrompt),
      agentId: def.id,
    });
    if (browserUseRunState) {
      run.browserUse = browserUseRunState;
      deps.design.runs.emit(run, 'diagnostic', {
        type: 'browser_use_unavailable',
        ...browserUseRunState,
      });
    }
    if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) return;
    const runId = run.id;

    // Auto-memory hook. Pulls explicit "remember:" / "我是 X" / "I prefer Y"
    // markers out of the just-arrived user message and writes them as MD
    // files under <dataDir>/memory/. We await so the very next
    // composeSystemPrompt() call (a few lines below) re-reads memory from
    // disk and a marker inside this turn's message is reflected in this
    // turn's prompt. Failures are swallowed — memory is best-effort and
    // must never block the agent run.
    if (
      (run.retryAttemptCount ?? 0) === 0 &&
      runMemoryDataDir &&
      typeof message === 'string' &&
      message.trim().length > 0
    ) {
      try {
        await extractFromMessage(runMemoryDataDir, message, deps.multiUser ? { ownerScope: runMemoryDataDir } : {});
      } catch (err) {
        if (deps.multiUser) console.warn('[memory] MEMORY_PRE_EXTRACTION_FAILED');
        else console.warn('[memory] extractFromMessage failed', err);
      }
    }

    // Resolve the project working directory (creating the folder if it
    // doesn't exist yet). Without one we don't pass cwd to spawn — the
    // agent then runs in whatever inherited dir, which still lets API
    // mode work but loses file-tool addressability.
    // Project directory resolution lives in projects.ts so sandbox mode can
    // consistently reject imported-folder metadata that has no managed copy.
    let cwd = null;
    let existingProjectFiles = [];
    let existingProjectFolders = [];
    if (!figPlanner && typeof projectId === 'string' && projectId) {
      let chatMeta = null;
      try {
        const chatProject = getProject(deps.db, projectId);
        chatMeta = chatProject?.metadata ?? null;
        // ensureProject/resolveProjectDir now resolve external baseDir folders
        // internally (and assertSandboxProjectRootAvailable rejects imported
        // folders with no managed copy in sandbox mode), so we pass chatMeta
        // through instead of branching on baseDir here.
        assertSandboxProjectRootAvailable(chatMeta);
        // F14c #29 (A + F): a GitLab-backed project's cwd is the actor's clone;
        // `ensureUserClone` (init + fetch + materialize) runs BEFORE
        // `ensureProject` so a failure fails the run with the GitLab code and
        // leaves no phantom directory.
        if (isGitLabBacked(chatMeta)) {
          if (!chatProject) throw new Error('project not found');
          // F14d §3.3: a project whose team space is not set up yet cannot run.
          const scaffold = (chatMeta as { gitlab?: { scaffold?: { state?: string; step?: string } } }).gitlab?.scaffold;
          if (scaffold && scaffold.state !== 'ready') {
            throw Object.assign(new Error(scaffold.state === 'failed' ? 'the team space setup failed; retry it first' : 'the team space is still being set up'), { code: 'PROJECT_SCAFFOLD_PENDING' });
          }
          await deps.gitlabClones.ensureUserClone(run.actor ?? null, { id: projectId, metadata: chatMeta });
        }
        // F14h: the project's design system may live in GitLab too. Its
        // catalogue is what the run's prompt and `od tools design-systems`
        // read; wait (bounded) for the first materialization so the first
        // turn does not see an empty package and give up on its fonts.
        await deps.awaitGitLabDesignSystemCatalogue(run.actor ?? null, chatProject?.designSystemId ?? null);
        cwd = await ensureProject(deps.PROJECTS_DIR, projectId, chatMeta, { actor: run.actor ?? null });
        // F14g §5.3: a combine run keeps the user's clone as the isolation
        // `projectDir` (same subject, same mounts) but works in the scratch tree.
        if (run.resolve && typeof run.resolve.scratchRoot === 'string') cwd = run.resolve.scratchRoot;
      } catch (err) {
        if (err instanceof SandboxImportedProjectError) {
          return failRun('BAD_REQUEST', err.message);
        }
        if (isGitLabBacked(chatMeta) && err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string') {
          return failRun((err as { code: string }).code, err instanceof Error ? err.message : String(err));
        }
        cwd = null;
      }
      if (cwd) {
        try {
          existingProjectFiles = await listFiles(deps.PROJECTS_DIR, projectId, { metadata: chatMeta, actor: run.actor ?? null });
        } catch {
          // Inventory is advisory prompt context. A concurrent project-tree
          // mutation must not erase the authoritative cwd/session identity.
          existingProjectFiles = [];
        }
        try {
          existingProjectFolders = await listProjectFolders(deps.PROJECTS_DIR, projectId, { metadata: chatMeta, actor: run.actor ?? null });
        } catch {
          // Keep cwd stable even when a directory disappears mid-enumeration.
          existingProjectFolders = [];
        }
      } else {
        existingProjectFiles = [];
        existingProjectFolders = [];
      }
    }
    if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) return;

    // Sanitise supplied image paths: must live under UPLOAD_DIR and stay
    // below the prompt-image safety cap.
    if (run.odNextTaskInputSnapshot) {
      if (
        strategyTaskAtStart
        && run.odNextTaskInputSnapshot.manifestSha256
          !== strategyTaskAtStart.frozenInputIdentity.taskInputManifestSha256
      ) {
        return failRun(
          'OD_NEXT_INPUT_SNAPSHOT_TAMPERED',
          'OD Next Run input descriptor no longer matches the persisted task identity.',
        );
      }
      try {
        odNextTaskInputSnapshot = createOdNextRunInputProjection({
          descriptor: run.odNextTaskInputSnapshot,
          snapshotsRoot: path.join(deps.RUNTIME_DATA_DIR, 'od-next-task-inputs'),
          // F13c: on an isolated daemon the projection must sit in the
          // actor's mountable per-user tree (`users/<id>/run-inputs`); the
          // process kind keeps the daemon-global root byte-for-byte.
          projectionsRoot:
            deps.executionIsolation.kind !== 'process' && runOwnerIdentity(run)
              ? path.join(userRuntimeHomes(deps.RUNTIME_DATA_DIR, runOwnerIdentity(run)!.hubUserId).root, 'run-inputs')
              : path.join(deps.RUNTIME_DATA_DIR, 'od-next-run-inputs'),
          runId: run.id,
        });
      } catch (error) {
        return failRun(
          error instanceof OdNextTaskInputSnapshotError
            ? error.code
            : 'OD_NEXT_INPUT_SNAPSHOT_INVALID',
          error instanceof Error ? error.message : String(error),
        );
      }
    } else if (isOdNextInitialRun) {
      return failRun(
        'OD_NEXT_INPUT_SNAPSHOT_INVALID',
        'OD Next request Run is missing its immutable task input snapshot.',
      );
    }
    const { safeImages, oversizedImages, failedImages } =
      resolveSafePromptImagePaths(odNextTaskInputSnapshot ? [] : imagePaths);
    if (oversizedImages.length > 0) {
      return failRun(
        'BAD_REQUEST',
        'Image attachments must be 1 MB or smaller.',
      );
    }
    if (failedImages.length > 0) {
      return failRun(
        'INTERNAL_ERROR',
        'Failed to read one or more image attachments.',
      );
    }
    const transportSourceImages = odNextTaskInputSnapshot?.imagePaths ?? safeImages;

    // Project-scoped attachments: project-relative paths inside cwd. Each
    // is run through the same path-traversal guard the file CRUD endpoints
    // use, then existence-checked. Whatever survives shows up as an
    // explicit list at the bottom of the user message so the agent knows
    // to Read it.
    const safeAttachments = !odNextTaskInputSnapshot && cwd
      ? resolveSafeProjectAttachments(cwd, attachments)
      : [];
    run.projectAttachmentPaths = odNextTaskInputSnapshot
      ? odNextTaskInputSnapshot.attachmentReferences
      : safeAttachments;

    // Local code agents don't accept a separate "system" channel the way the
    // Messages API does — we fold the skill + design-system prompt into the
    // user message. The <artifact> wrapping instruction comes from
    // systemPrompt. We also stitch in the cwd hint so the agent knows
    // where its file tools should write, and the attachment list so it
    // doesn't have to guess what the user just dropped in.
    const projectRecord =
      !figPlanner && typeof projectId === 'string' && projectId
        ? getProject(deps.db, projectId)
        : null;
    const effectiveRunSkillId = resolveSkillId(
      typeof skillId === 'string' && skillId
        ? skillId
        : projectRecord?.skillId,
    );
    const runContextPrompt = renderRunContextPrompt(context, projectRecord?.metadata);
    const linkedDirs = (() => {
      if (!Array.isArray(projectRecord?.metadata?.linkedDirs)) return [];
      const v = validateLinkedDirs(projectRecord.metadata.linkedDirs, { dataDir: deps.RUNTIME_DATA_DIR });
      return v.dirs ?? [];
    })();
    // F13c S4 — start preparing the execution-isolation subject as early as
    // the actor is known so its cold start overlaps prompt composition. The
    // result is awaited (and any failure surfaced) at S6 below; the early
    // `.catch` only prevents an unhandled rejection in between.
    const importedBaseDirForIsolation =
      typeof projectRecord?.metadata?.baseDir === 'string' && path.isAbsolute(projectRecord.metadata.baseDir)
        ? projectRecord.metadata.baseDir
        : null;
    const isolationPrepare = deps.executionIsolation.prepare({
      actor: run.actor ?? null,
      projectId: !figPlanner && typeof projectId === 'string' ? projectId : null,
      // F14g: the combine scratch tree sits under the user's run-tmp (already mounted); the subject is the clone's.
      projectDir: run.resolve && typeof run.resolve.cloneRoot === 'string' ? run.resolve.cloneRoot : (cwd ?? null),
      projectKind: !projectRecord ? null : isGitLabBacked(projectRecord.metadata) ? 'gitlab' : importedBaseDirForIsolation ? 'imported' : 'managed',
      extraRoots: [
        ...linkedDirs.map((host) => ({ host, mode: 'ro' as const })),
        ...(importedBaseDirForIsolation ? [{ host: importedBaseDirForIsolation, mode: 'rw' as const }] : []),
      ],
      reason: 'run',
    });
    isolationPrepare.catch(() => {});
    // Not a `RunLifecycleMark`: the tracer has no field for it, so this (and
    // `isolation_prepare_end` below) has stamped an `undefined` key on the run's
    // telemetry since F13c. Kept as the F13c code reads, through a cast — adding
    // the two marks is a telemetry decision for the isolation owners, not this move.
    lifecycle.mark('isolation_prepare_start' as RunLifecycleMark);
    const cwdHint = cwd
      ? formatDesignFilesWorkspaceHint(cwd, existingProjectFiles, existingProjectFolders)
      : '';
    const linkedDirsHint = linkedDirs.length > 0
      ? `\n\nLinked code folders (read-only reference code the user wants you to see):\n${
          linkedDirs.map((d) => `- \`${d}\``).join('\n')
        }`
      : '';
    const attachmentHint = formatProjectAttachmentHint(safeAttachments);
    // Plan §3.A3 / spec §9: thread plugin context onto every tool token
    // so the connector execute route can re-validate the §5.3
    // capability gate without re-reading the SQLite snapshot row.
    let pluginGrantContext = null;
    if (cwd && typeof projectId === 'string' && projectId && run?.appliedPluginSnapshotId) {
      const snap = getSnapshot(deps.db, run.appliedPluginSnapshotId);
      if (snap) {
        const installed = getInstalledPlugin(deps.db, snap.pluginId);
        pluginGrantContext = {
          pluginSnapshotId: snap.snapshotId,
          pluginTrust: installed?.trust ?? 'restricted',
          pluginCapabilitiesGranted: snap.capabilitiesGranted ?? [],
        };
      }
    }
    const inactivityTimeoutMs = resolveChatRunInactivityTimeoutMs(def.inactivityTimeoutMs);
    const toolTokenTtlMs = resolveChatToolTokenTtlMs(inactivityTimeoutMs);
    const toolTokenGrant = cwd && typeof projectId === 'string' && projectId
      ? toolTokenRegistry.mint({
          runId,
          projectId,
          allowedEndpoints: CHAT_TOOL_ENDPOINTS,
          allowedOperations: CHAT_TOOL_OPERATIONS,
          ttlMs: toolTokenTtlMs,
          ...(pluginGrantContext ?? {}),
        })
      : null;
    let toolTokenRevoked = false;
    const revokeToolToken = (reason: ToolTokenRevocationReason) => {
      if (toolTokenRevoked || !toolTokenGrant) return;
      toolTokenRevoked = true;
      toolTokenRegistry.revokeToken(toolTokenGrant.token, reason);
      deps.agentGitLabRead.forgetRun(toolTokenGrant.runId);
    };
    // The async startup phase below (compose prompt, prepare prompt file,
    // probe models, …) has many awaits and no blanket try/finally; an
    // exception there finalizes the run via runs.fail() without running the
    // per-attempt cleanup wired to the child lifecycle. Register the grant +
    // sink release on the run's terminal chokepoint so any exit path — startup
    // throw included — revokes the capability token instead of leaking it for
    // the token TTL. Idempotent with the explicit pre-spawn/child-close cleanup.
    if (toolTokenGrant) {
      run.onFinalize = () => {
        revokeToolToken('run_finalized');
        const sinkRunId = toolTokenGrant.runId ?? runId;
        deps.activeChatAgentEventSinks.delete(sinkRunId);
        deps.activeChatRunHandles.delete(sinkRunId);
      };
    }
    const runtimeToolPrompt = deps.createAgentRuntimeToolPrompt(deps.daemonUrl, toolTokenGrant);
    const commentHint = renderCommentAttachmentHint(safeCommentAttachments);


    // Intent signals, this turn's GitLab references and the cache-stable head
    // (#24b step 3: `runtimes/chat-run-prompt.ts`). An OD Next task run gets
    // the empty context: its prompt was frozen when the task was created.
    // `gitlabReadPrompt` is also what the per-turn run context carries (G2:
    // `withGitLabReadFacts` below), so it stays in scope here by that name.
    const { intentSignals: _intentSignals, gitlabReadPrompt, ...promptContext } = await deps.chatRunPrompt.composeChatRunPrompt({
      run,
      def,
      strategyTaskAtStart,
      agentCliEnv: creds.agentCliEnv,
      request: { message, currentPrompt, agentId, projectId, skillId, skillIds, designSystemId, designTemplate, requirementsDoc: parseChatRequirementsDocRef(requirementsDoc), requirementsDraftText: readRequirementsDraftTexts(requirementsDraftText), locale, sessionMode: runSessionMode, byokMediaDefaults },
    });
    const {
      prompt: daemonSystemPrompt,
      activeSkillDirs,
      critiqueShouldRun,
      designSystemSelection,
      designTemplatePage: runDesignTemplatePage,
      designTemplateResolution: runDesignTemplateResolution,
      promptTelemetryParts,
      stableSectionInputs,
      odNextStableContextPrompt,
    } = promptContext;

    run.designSystemId = designSystemSelection?.id ?? null;
    run.designSystemRequestedId = designSystemSelection?.requestedId ?? null;
    run.designSystemSelectionSource = designSystemSelection?.source ?? 'none';
    run.designSystemDigest = designSystemSelection?.digest ?? null;

    // Make skill side files reachable through three layers, in order of
    // preference. The skill preamble emitted by `withSkillRootPreamble()`
    // advertises both the cwd-relative path (1) and the absolute path
    // (2/3) so the agent can pick whichever works.
    //
    //   1. CWD-relative copy. Stage every active/composed skill into
    //      `<cwd>/.od-skills/<folder>/` so any agent CLI — not just the
    //      ones that honour `--add-dir` — can reach those files via a
    //      path inside its working directory. We copy (not symlink) so
    //      each staged directory is a true write barrier — agents cannot
    //      mutate the shipped repo resource through their cwd.
    //   2. `--add-dir` allowlist. For non-Codex agents, pass `SKILLS_DIR`
    //      and `DESIGN_SYSTEMS_DIR` so the absolute fallback path in the
    //      preamble is reachable when staging fails (e.g. the project has
    //      no on-disk cwd, or fs.cp errored). Codex treats `--add-dir`
    //      entries as writable, so Codex receives only the narrow
    //      `${CODEX_HOME:-$HOME/.codex}/generated_images` output folder
    //      for allowlisted gpt-image image projects.
    //   3. PROJECT_ROOT cwd. When `cwd` is null, the agent runs with
    //      `cwd: PROJECT_ROOT` — there the absolute path is already an
    //      in-cwd path, so neither (1) nor (2) is required for it to
    //      resolve.
    //
    // Design systems are *not* staged here. Their bodies are read by the
    // daemon and folded into the system prompt directly (see
    // `readDesignSystem`), so an agent never has to open them via the
    // filesystem.
    if (cwd && strategyTaskAtStart?.frozenSkillPackage) {
      await materializeFrozenSkillPackage({
        frozen: strategyTaskAtStart.frozenSkillPackage,
        cwd,
      });
    }
    // OD Next task-profile resources (the handheld shells for prototype
    // tasks) are staged beside the frozen Skills on every strategy run, so the
    // rule card's `.od-frames/<shell>.html` paths resolve even when no platform
    // was resolved up front. Fail-soft: a staging error costs the shells, not
    // the run.
    if (cwd && strategyTaskAtStart && typeof run.appliedPluginSnapshotId === 'string') {
      try {
        const staging = await materializeOdNextDeviceFrames({
          cwd,
          resources: await loadOdNextTaskResourcesForSnapshot({
            bundledPluginsDir: deps.BUNDLED_PLUGINS_DIR,
            snapshot: getSnapshot(deps.db, run.appliedPluginSnapshotId),
          }),
        });
        if (staging.staged.length > 0) run.odNextStagedDeviceFrames = staging.staged;
        if (staging.skipped.length > 0) {
          console.warn(
            `[od-next-device-frames] left pre-existing project files in place: ${staging.skipped.join(', ')}`,
          );
        }
      } catch (err) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
        console.warn(
          `[od-next-device-frames] staging skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // Host skill roots paired with their staged in-cwd copies, for the isolated-prompt rewrite.
    const stagedSkillRoots: Array<[string, string]> = [];
    if (cwd && !strategyTaskAtStart?.frozenSkillPackage && activeSkillDirs.length > 0) {
      for (const skillDir of activeSkillDirs) {
        const result = await stageActiveSkill(
          cwd,
          skillCwdAliasSegment(skillDir),
          skillDir,
          (msg) => console.warn(msg),
        );
        if (!result.staged) {
          console.warn(
            `[od] skill-stage skipped: ${result.reason ?? 'unknown reason'}; falling back to absolute paths`,
          );
        } else {
          stagedSkillRoots.push([skillDir, path.join(cwd, SKILLS_CWD_ALIAS, skillCwdAliasSegment(skillDir))]);
        }
      }
    }
    // Resolve the agent's effective working directory once and use it
    // everywhere the agent could read it (buildArgs runtimeContext, spawn
    // cwd, ACP session new). Falling back to PROJECT_ROOT — rather than
    // letting `spawn` inherit the daemon process cwd — is what makes the
    // absolute-path fallback in the skill preamble actually in-cwd for
    // no-project runs (packaged daemons / service launches do not start
    // their working directory from the workspace root).
    let effectiveCwd = cwd ?? deps.PROJECT_ROOT;
    // Codex app-server stores cwd inside its durable thread. A resumed thread
    // ignores the cwd repeated on `thread/resume`, so the resume identity must
    // describe the path Codex actually saw, not the daemon-host path. This also
    // invalidates pre-fix isolated sessions once: their stored host cwd no
    // longer matches the projected subject cwd, causing a safe transcript-
    // seeded `thread/start` instead of resuming a permanently unwritable thread.
    const agentSessionCwd =
      def.streamFormat === CODEX_APP_SERVER_STREAM_FORMAT &&
      deps.executionIsolation.kind === 'kubernetes'
        ? await isolationPrepare
            .then((handle) => deps.executionIsolation.mapPath(handle, effectiveCwd))
            // The canonical isolation error is still surfaced at the guarded
            // prepare await below; keep prompt setup from changing that path.
            .catch(() => effectiveCwd)
        : effectiveCwd;
    // Baseline the project's artifact files before the agent runs, so the
    // run-finished handler can diff against them and report `artifact_count`
    // for ANY agent (not just claude_code). Only for real project runs: a
    // null `cwd` means a no-project run rooted at PROJECT_ROOT, whose churn is
    // not the user's artifacts — those fall back to the tool-stream count.
    let baselineEntryFile: string | undefined;
    if (run?.id && cwd) {
      try {
        const before = await snapshotProjectArtifactsAsync(cwd);
        // Async I/O lets cancellation/finalization interleave with the scan.
        // In that case onFinalize already recorded the fallback outcome, so
        // do not leave a stale baseline behind for a completed run.
        if (!run.artifactOutcome && !deps.design.runs.isTerminal(run.status)) {
          deps.runArtifactBaselines.remember(run.id, cwd, before);
          baselineEntryFile = inferBaselineHtmlEntry(cwd, before.keys());
        }
      } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */
        // Snapshotting is best-effort; finish falls back to the tool-stream count.
      }
    }
    // Run-end hooks (#24b step 1): built once per attempt from explicit deps in
    // `runtimes/run-end-hooks.ts` (type-checked); this closure only calls them.
    // Every value below is fixed before the agent child starts.
    const runEndHooks = createRunEndHooks({
      run,
      cwd,
      currentPrompt,
      message,
      streamFormat: def?.streamFormat,
      designTemplate,
      requirementsDoc: parseChatRequirementsDocRef(requirementsDoc),
      projectRecord: projectRecord ?? null,
      designSystemSelection: designSystemSelection ?? null,
      designSystemComponentCatalog: stableSectionInputs?.designSystemComponentCatalog ?? null,
      designTemplatePage: runDesignTemplatePage ?? null,
      designTemplateResolution: runDesignTemplateResolution ?? null,
      designAuthority,
      strategyTaskAtStart: strategyTaskAtStart ?? null,
      db: deps.db,
      projectsDir: deps.PROJECTS_DIR,
      runs: deps.design.runs,
      analytics: deps.design.analytics,
      getAppVersion: deps.design.getAppVersion,
      runArtifactBaselines: deps.runArtifactBaselines,
      strategyWriteEvidence: deps.strategyWriteEvidence,
      chatArtifacts: { blobs: deps.CHAT_ARTIFACT_BLOBS, quota: deps.CHAT_ARTIFACT_QUOTA },
      desktopArtifactExporter: deps.desktopArtifactExporter,
      emitProjectEvent: deps.emitProjectEvent,
      loadDesignTemplatePage: deps.loadDesignTemplatePage,
      projectSpecService: deps.projectSpecService,
      ...(deps.requirementsDocService ? { loadRequirementRelocations: async (ctx: { projectId: string; metadata: unknown; actor: RunActor | null }, conversationId: string | null) => {
        const since = conversationId ? getConversation(deps.db, conversationId)?.createdAt : null;
        return deps.requirementsDocService!.relocations({ ...ctx, workspace: null }, typeof since === 'number' ? since : null);
      } } : {}),
      ...(deps.requirementsDocService ? { loadRetiredRequirementIds: (ctx: { projectId: string; metadata: unknown; actor: RunActor | null }) => deps.requirementsDocService!.retiredIds({ ...ctx, workspace: null }) } : {}),
      ...(deps.requirementsDocService ? { loadRequirementsDesignedFrom: async (ctx: { projectId: string; metadata: unknown; actor: RunActor | null }, ref: ChatRequirementsDocRef) => (await deps.requirementsDocService!.designedFromSnapshot({ ...ctx, workspace: null }, ref))?.record ?? null } : {}),
      acquireDesignRuntimeSourceAuthority: deps.acquireDesignRuntimeSourceAuthority,
      generationScope: deps.generationScope,
      projectHistory: deps.projectHistory,
      projectFlowService: deps.projectFlowService,
      gitlabProjectRecord: deps.gitlabProjectRecord,
      gitlabOwnLine: deps.gitlabOwnLine,
      designConformance: deps.designConformance,
    });
    // Chain onto the run service's terminal chokepoint so startup rejection,
    // direct cancellation, shutdown, and every explicit finish path all consume
    // their filesystem baseline before the terminal SSE frame is published.
    const previousOnFinalize = run.onFinalize;
    run.onFinalize = () => {
      try {
        previousOnFinalize?.();
      } finally {
        runEndHooks.resolveRunArtifactOutcomeBeforeFinish();
      }
    };
    const extraAllowedDirs = [
      ...resolveChatExtraAllowedDirs({
        agentId,
        skillsDir: deps.SKILLS_DIR,
        designSystemsDir: deps.DESIGN_SYSTEMS_DIR,
        linkedDirs,
        activeSkillDirs,
      }),
      ...(odNextTaskInputSnapshot
        ? [odNextTaskInputSnapshot.projectionAccessRoot]
        : []),
    ];
    const researchCommandContract = resolveResearchCommandContract(
      research,
      isOdNextInitialRun
        ? resolveOdNextRequestUserPrompt({
            message,
            currentPrompt,
            hasCurrentPrompt: hasExplicitCurrentPrompt,
          })
        : message,
    );
    // Resume-capable adapters continue their own upstream session so they
    // keep working memory across turns. Decide once per run; reuse for the
    // prompt-composition skipTranscript choice, the buildArgs flags, and the
    // create-turn persistence below.
    const agentSupportsSessionResume = !figPlanner && runtimeResumesSessionById(def);
    // Capture-style adapters (codex) mint their OWN session id and report it on
    // the stream; the daemon captures it here and persists THAT as the resume
    // handle instead of `agentResumeCtx.newSessionId` (which such CLIs ignore).
    // Set from the `status` event's `sessionId` in `sendAgentEvent` below.
    const agentCapturesSessionId = def.capturesSessionIdFromStream === true;
    let capturedSessionId: string | null = null;
    // --- Model resolution hoisted above the resume-identity guard ---
    // The guard (and the persisted `agent_sessions.model`) must key off the
    // model identity actually requested for this turn. Explicit `default` is
    // kept as a real identity because ACP runtimes can leave model selection to
    // the upstream session's own configured default; omitted models may still
    // resolve to an available fallback below.
    // F11c §4 C: the env comes from the credential seam resolved above; the
    // app-config read stays for its non-model fields, with `agentModels`
    // overlaid by the resolution (hub settings in strict/fallback).
    let configuredAgentEnv = creds.agentCliEnv;
    let appConfigForRun = null;
    try {
      const appConfig = await readAppConfig(deps.RUNTIME_DATA_DIR);
      appConfigForRun = { ...appConfig, agentModels: creds.agentModels ?? appConfig.agentModels };
    } catch {
      appConfigForRun = creds.agentModels ? { agentModels: creds.agentModels } : null;
    }
    const requestedLiveModelScope = null;
    // Run preferences (specs/current/run-preferences.md): explicit request >
    // project > workspace > personal/system (app-config, overlaid by the actor's
    // hub settings through the credential seam above), field by field.
    const runPreferenceChain = resolveRunPreferences(
      [
        {
          layer: 'explicit',
          preferences: {
            agents: {
              [def.id]: {
                model: typeof requestedRuntimeModel === 'string' && requestedRuntimeModel ? requestedRuntimeModel : null,
                reasoningEffort: typeof reasoning === 'string' && reasoning ? reasoning : null,
              },
            },
          },
        },
        ...deps.runPreferencesStore.teamLayers({
          projectId: typeof run.projectId === 'string' && run.projectId ? run.projectId : null,
          workspaceId: run.workspaceScope?.workspaceId ?? null,
        }),
        { layer: 'system', preferences: runPreferencesFromAgentModels(null, appConfigForRun?.agentModels) },
      ],
      { agentOverride: def.id },
    );
    const chainModel = runPreferenceChain.model.value;
    const chainReasoning = runPreferenceChain.reasoningEffort.value;
    let safeModel = resolveModelForAgent(
      def,
      typeof chainModel === 'string'
        ? runPreferenceChain.model.source === 'system' || isKnownModel(def, chainModel, requestedLiveModelScope)
          ? chainModel
          : sanitizeCustomModel(chainModel)
        : null,
      process.env,
      requestedLiveModelScope,
    );
    const safeReasoning =
      typeof chainReasoning === 'string' &&
      isKnownReasoningEffort(def, safeModel, chainReasoning, requestedLiveModelScope)
        ? chainReasoning
        : null;
    safeModel = resolveModelForServiceTier(
      def,
      safeModel,
      typeof serviceTier === 'string' ? serviceTier : null,
      requestedLiveModelScope,
    );
    const safeServiceTier =
      typeof serviceTier === 'string' &&
      isKnownServiceTier(def, safeModel, serviceTier, requestedLiveModelScope)
        ? serviceTier
        : null;
    // P1 ⇄ P2: on a copilot / custom route the binding's model mapping decides the
    // model; a `--model` from preferences would override it. Reasoning stays.
    const providerRouted = run.credentialRoute?.kind === 'copilot' || run.credentialRoute?.kind === 'custom-provider';
    const agentOptions = {
      model: providerRouted ? undefined : safeModel,
      reasoning: safeReasoning,
      serviceTier: safeServiceTier,
    };
    const agentLaunch = resolveAgentLaunch(def, configuredAgentEnv);
    const resolvedBin = agentLaunch.selectedPath;
    const resolvedAgentResumeCtx: AgentResumeContext | NoResumeContext =
      agentSupportsSessionResume && run.conversationId
        ? resolveAgentResumeContext(deps.db, {
            conversationId: run.conversationId,
            agentId: def.id,
            currentModel: safeModel ?? null,
            currentCwd: agentSessionCwd,
            currentAssistantMessageId: run.assistantMessageId ?? null,
            currentActorUserId: run.actorUserId ?? null,
          })
        : { storedSessionId: null, resumeSessionId: null, newSessionId: undefined, isResuming: false, storedStablePromptHash: null, storedInputTokens: null, storedStableSections: null, invalidationReason: null };
    // A same-run post-tool recovery resumes the exact session id captured from
    // the interrupted attempt. The ordinary cross-turn cursor guard cannot
    // admit it yet because the current assistant placeholder is still in
    // flight, so this daemon-only path supplies the already-validated handle
    // directly. Public chat requests cannot reach this branch.
    const forceInternalResume =
      pendingNativeSessionContinue != null &&
      agentSupportsSessionResume &&
      pendingNativeSessionContinue.sessionId.length > 0;
    const agentResumeCtx = forceInternalResume
      ? {
          ...resolvedAgentResumeCtx,
          storedSessionId: pendingNativeSessionContinue.sessionId,
          resumeSessionId: pendingNativeSessionContinue.sessionId,
          isResuming: true,
          storedStablePromptHash:
            pendingNativeSessionContinue.stablePromptHash ?? null,
          storedStableSections:
            pendingNativeSessionContinue.stablePromptSections ?? null,
          storedInputTokens:
            pendingNativeSessionContinue.lastInputTokens ?? null,
          invalidationReason: null,
        }
      : resolvedAgentResumeCtx;
    if (
      (strategyTaskAtStart && !isOdNextInitialRun)
      && !agentResumeCtx.isResuming
    ) {
      // #24a: name why the locked session could not be continued — in the
      // log, in a run diagnostic, in the task's visible text and in the
      // failure code the web turns into specific copy.
      const continuityReason = agentResumeCtx.invalidationReason
        ?? (agentResumeCtx.storedSessionId ? 'unsupported' : 'no_stored_session');
      console.warn('[od-next-task] native session not resumable', {
        taskExecutionId: strategyTaskAtStart.taskExecutionId,
        runId: run.id,
        agentId: def.id,
        continuityReason,
        storedSessionPresent: Boolean(agentResumeCtx.storedSessionId),
      });
      deps.design.runs.emit(run, 'diagnostic', {
        type: 'native_session_resume_refused',
        agentId: def.id,
        invalidationReason: continuityReason,
        storedSessionPresent: Boolean(agentResumeCtx.storedSessionId),
      });
      const blocked = blockAutomaticContinuation(deps.db, { runId: run.id, continuityReason });
      if (blocked) run.strategyTask = projectStrategyTask(blocked, run.id);
      throw Object.assign(
        new Error('OD Next continuation requires the locked native session; cold re-seeding is forbidden.'),
        { runErrorCode: 'OD_NEXT_SESSION_CONTINUITY_LOST' },
      );
    }
    const publishNativeSessionRecoveryMetadata = () => {
      if (!run.nativeSessionRecovery) return;
      deps.design.runs.emit(run, 'diagnostic', {
        type: 'native_session_recovery',
        nativeSessionRecovery: run.nativeSessionRecovery,
      });
    };
    // Physical attempts share run.events, so scanning that logical-run tail can
    // assign attempt A's usage to attempt B's different session. Keep only this
    // attempt's usage frames here; a fresh startChatRun closure starts empty.
    const physicalSessionUsage = createPhysicalAgentSessionUsageTracker(
      pendingNativeSessionContinue?.lastInputTokens ?? null,
    );
    const observedInputTokensForSession = physicalSessionUsage.inputTokens;
    run.nativeSessionRecovery = initialNativeSessionRecoveryMetadata({
      agent: def,
      supportsSessionResume: agentSupportsSessionResume,
      isResuming: agentResumeCtx.isResuming,
      resumeSessionId: agentResumeCtx.resumeSessionId,
      storedSessionId: agentResumeCtx.storedSessionId,
      invalidationReason: agentResumeCtx.invalidationReason,
    });
    publishNativeSessionRecoveryMetadata();
    /*
     * The plan the previous turn last declared — whole, finished rows included.
     *
     * Read here, on the path that already queries this conversation for the
     * resume cursor, and handed to the agent as a fact it decides about — see
     * `renderUnfinishedTodoRecall`, which decides whether any of it is still
     * open and renders nothing when none of it is. Every runtime gets it, not
     * just the 6 with native resume: the 21 that start a fresh process each
     * turn are exactly the ones with no other way to know. A read failure
     * degrades to "nothing outstanding" rather than failing the run.
     *
     * NOTE(sync/main): the OD Next request stage composes its own user prompt
     * from the frozen task bundle, so recall is not threaded into that branch —
     * the bundle IS the turn's stated input. Recall still applies to every
     * ordinary chat turn, which is where it was measured.
     */
    const previousTurnTaskList: RecalledTodo[] = run.conversationId
      ? (() => {
          try {
            return recalledTodosFromTodoWriteInput(
              latestTodoWriteInputForConversation(
                deps.db,
                run.conversationId,
                run.assistantMessageId ?? '',
              ),
            );
          } catch {
            return [];
          }
        })()
      : [];
    const agentResumePromptPolicy = resolveAgentResumePromptPolicy(agentResumeCtx);
    // A continuation directive whose stored session the daemon just refused has
    // to be told which request it is continuing; see
    // `resolveResumeContinuationSeed`. Callers that ship their own transcript
    // never set `resumeContinuation`, so this stays null for them.
    const resumeContinuationSeed = resolveResumeContinuationSeed({
      isContinuation: resumeContinuation === true,
      requiresFullTranscript: agentResumePromptPolicy.requiresFullTranscript,
      storedSessionId: agentResumeCtx.storedSessionId,
      storedLastMessageId: agentResumeCtx.storedLastMessageId ?? null,
    });
    const resumeContinuationOriginalRequest =
      resumeContinuationSeed.required
      && run.conversationId
      && resumeContinuationSeed.anchorAssistantMessageId
        ? userRequestBeforeAssistantMessage(
            deps.db,
            run.conversationId,
            resumeContinuationSeed.anchorAssistantMessageId,
          )
        : null;
    const userRequestPrompt = isOdNextInitialRun
      ? resolveOdNextRequestUserPrompt({
          message,
          currentPrompt,
          hasCurrentPrompt: hasExplicitCurrentPrompt,
        })
      : composeChatUserRequestForAgent(
          message,
          currentPrompt,
          // Only trim to the latest turn when we are actually resuming an
          // existing session. A create turn still sends the full transcript so
          // a brand-new session (incl. first turn after another agent)
          // is seeded with prior context.
          {
            skipTranscript: agentResumePromptPolicy.skipTranscript,
            previousTurnTaskList,
            resumeContinuationOriginalRequest,
            // #29: a screenshot sent without words is a request too.
            attachments: {
              imageCount: transportSourceImages.length,
              attachmentCount: safeAttachments.length,
              commentCount: safeCommentAttachments.length,
            },
          },
        );
    // The stable instruction slice (daemon prompt + tool contract + system
    // prompt = design system / skills / memory) is identical across turns of
    // a conversation in the common case. A resumed Claude session already
    // holds it, so on resume turns we skip it unless it changed since the
    // session was seeded — keyed by a hash stored on agent_sessions. Create
    // turns and changed-hash turns send the full block (byte-identical to the
    // previous behavior); non-resume agents have isResuming === false and so
    // always send the full block.
    const stableInstructionFingerprint = (strategyTaskAtStart
      ? [daemonSystemPrompt, odNextStableContextPrompt, runtimeToolPrompt, systemPrompt]
      : [daemonSystemPrompt, runtimeToolPrompt, systemPrompt])
      .map((part) => (typeof part === 'string' ? part.trim() : ''))
      .join('\n\n---\n\n');
    const currentStableHash = hashStableInstructions(stableInstructionFingerprint);
    // Per-section digests of the SAME inputs the fingerprint is built from, so a
    // drift event can name which one moved. `currentStableHash` above stays the
    // sole re-send decider — these only label a decision already made.
    const currentStableSections = computeStableSectionHashes({
      ...(stableSectionInputs ?? {}),
      runtimeToolPrompt,
      clientSystemPrompt: systemPrompt,
    });
    // `runtimeToolPrompt` is part of the fingerprint and varies only when the
    // tool-token grant's presence flips between turns (rare cwd/projectId edge
    // cases); any such change correctly forces a full re-send that turn.
    const includeStableInstructions = computeIncludeStable(
      agentResumePromptPolicy.skipTranscript,
      agentResumeCtx.storedStablePromptHash,
      currentStableHash,
    );
    run.promptCache = describeStablePromptCache({
      isResuming: agentResumePromptPolicy.skipTranscript,
      storedStablePromptHash: agentResumeCtx.storedStablePromptHash,
      currentStableHash,
      storedStableSections: agentResumeCtx.storedStableSections,
      currentStableSections,
    });
    const currentStableSectionsJson = serializeStableSections(currentStableSections);
    const browserUsePromptGuard = renderBrowserUseUnavailablePrompt(run.browserUse ?? null);
    const titleGenerationRequested =
      titleGeneration &&
      typeof titleGeneration === 'object' &&
      titleGeneration.enabled === true &&
      !agentResumeCtx.isResuming;
    const titleGenerationPrompt = titleGenerationRequested
      ? [
          'Internal title task:',
          'Before answering the user request, emit exactly one short title marker:',
          '<od-title>Title Here</od-title>',
          'Rules: 2-6 words, preserve the user request language, no quotes, no markdown, no punctuation unless necessary.',
          'Do not mention this title task to the user. Continue with the normal answer after the title marker.',
        ].join('\n')
      : '';
    /*
     * This turn's done-marker contract.
     *
     * It lives in the per-turn slice for the same reason the connected-MCP
     * directive does (see the note just below): the key is a fresh nonce every
     * run, so putting it in `daemonSystemPrompt` would move the cached stable
     * prefix on EVERY turn of EVERY conversation — a guaranteed
     * `stable-prompt-changed` miss that also invalidates the upstream cache for
     * the whole conversation history downstream of it. The rules are cheap to
     * restate per turn; the prefix is not cheap to lose.
     *
     * Wording mirrors the `<od-title>` task above it — same shape of contract
     * (emit one inline marker the host parses and strips), same "don't narrate
     * this to the user" clause.
     */
    /*
     * The run's UI locale rides along (OPEND-2765).
     *
     * `# UI locale override` states the same rule, but it lives in
     * `daemonSystemPrompt` — the cache-stable head, which the payload below
     * drops whenever `includeStableForPayload` is false. These three markers
     * are re-sent every turn because of the nonce, so on a resume turn the
     * marker contract was arriving with no locale attached and the follow-up
     * suggestions came back in English on a zh-CN run.
     */
    const hostProtocol = renderChatTurnHostProtocolInstructions(
      typeof run.doneKey === 'string' ? run.doneKey : '',
      'ordinary',
      typeof locale === 'string' ? locale : undefined,
    );
    /*
     * This turn's follow-up suggestions.
     *
     * Shares the per-turn nonce with the done marker above — see
     * `packages/contracts/src/api/next-step-marker.ts` for why this marker is
     * keyed at all (clicking a suggestion sends that exact sentence as the
     * user's next message, so an unkeyed marker would let any text the agent
     * read plant a sentence in the user's own composer path). Reusing the
     * existing nonce keeps the cost at one prompt sentence: no second key to
     * mint, no second event on the wire, and the model has already copied this
     * exact string once in the same turn.
     *
     * Per-turn slice for the same cache reason as the done marker: a fresh
     * nonce in the stable prefix would miss the prompt cache on every turn.
     */
    /*
     * This turn's display intent.
     *
     * Same per-turn slice and same shared nonce as the two markers above — see
     * `packages/contracts/src/api/artifact-focus-marker.ts` for why this one is
     * keyed (it names a path the host then reads and renders, so an unkeyed
     * form would let any document the agent merely READ steer the preview).
     *
     * The body lives next to the parser rather than here, so the instruction,
     * the example it shows, and the regexes that accept it cannot drift apart —
     * and so a BYOK path composing its own per-turn slice reads the same string
     * instead of a second copy of it. `renderArtifactFocusInstruction` returns
     * '' without a key, which is the same guard the two markers above spell out
     * inline.
     */
    /*
     * NOTE(sync/main): this branch used to hand-roll the client instruction
     * slice here (`clientInstructionParts` + `composeLiveInstructionPrompt`).
     * origin/main extracted that composition into `composeChatAgentTextPayload`
     * (see the call below), which owns the contributor registry and the OD Next
     * exact-input coverage assertion. We adopt main's composer and feed this
     * branch's three per-turn directives — done key, `<od-next>` suggestions and
     * `<od-focus>` — through its `clientSystemPrompt` slot, which is the same
     * position they occupied in the old array (after the title directive,
     * ahead of the system prompt). Unlike `systemPrompt` they are NOT gated on
     * `includeStableForPayload`: each carries this turn's nonce, so it has to be
     * restated every turn or the marker it authorises cannot be validated.
     */
    // Some models (notably claude-opus-4-7 with --include-partial-messages)
    // start their reply by echoing the top of the user message verbatim,
    // so the rendered chat shows a "# Instructions ..." block ahead of the
    // real answer. Closing every Instructions block with an explicit
    // "do not echo" line cuts the regression in practice without changing
    // the turn-shape every agent CLI expects (user message carrying both
    // instructions and request) — see server.ts:9920 composer notes.
    const ECHO_GUARD =
      '\n\n(Do not quote, restate, or echo the # Instructions block above in your reply. Begin your response with the answer to the # User request below.)';
    const formAnswerMatch = FORM_ANSWERS_HEADER_RE.exec(
      typeof currentPrompt === 'string' ? currentPrompt : '',
    );
    const formIdForOverride = formAnswerMatch
      ? ((formAnswerMatch[1] || 'form').trim().replace(/[^\w.-]/g, '') || 'form').toLowerCase()
      : null;
    const formOverride =
      formIdForOverride === 'discovery' || formIdForOverride === 'task-type'
        ? FORM_ANSWERED_SYSTEM_OVERRIDE
        : formIdForOverride !== null
          ? FORM_ANSWERED_GENERIC_OVERRIDE
          : '';
    const agentFormOverride = isOdNextInitialRun && formIdForOverride
      ? formIdForOverride === 'discovery' || formIdForOverride === 'task-type'
        ? `The <user_first_prompt> contains submitted answers for the ${formIdForOverride} form. Apply them to the active OD Next plan. Do not re-emit that answered form or repeat fields it already answered.`
        : `The <user_first_prompt> contains submitted answers for the ${formIdForOverride} form. Treat them as the active user turn and do not replay the answered form.`
      : formOverride;
    const agentEchoGuard = isOdNextInitialRun
      ? OD_NEXT_BUNDLE_ECHO_GUARD_V2
      : ECHO_GUARD;
    const includeStableForPayload = isOdNextInitialRun || includeStableInstructions;
    const promptImagePaths = selectPromptImagePaths(transportSourceImages);
    const acpPromptImagePaths = odNextTaskInputSnapshot
      ? excludeAcpImagePathsAlreadyDeliveredAsResources(
          promptImagePaths,
          odNextTaskInputSnapshot.attachmentPaths,
        )
      : promptImagePaths;
    const taskConfigPendingFact = isOdNextInitialRun
      ? odNextTaskInputSnapshot?.taskConfigText ?? ''
      : '';
    const requestInputPendingFact = isOdNextInitialRun
      ? [
          strategyTaskAtStart?.frozenSkillPackage
            ? renderFrozenSkillRosterContext(strategyTaskAtStart.frozenSkillPackage)
            : JSON.stringify({
                schema: 'open-design.od-next-frozen-skill-package/v1',
                state: 'missing',
              }),
          odNextTaskInputSnapshot?.requestInputText ?? '',
        ].filter(Boolean).join('\n\n---\n\n')
      : '';
    // FIG uses a distinct JSON contract. No prior file editing session,
    // project mount, artifact directives, or project tool token is inherited.
    const composedResult = figPlanner
      ? { composedPrompt: currentPrompt!, clientInstructionPrompt: '', instructionPrompt: '' }
      : strategyTaskAtStart
      ? {
          composedPrompt: persistedStrategyFinalText!,
          clientInstructionPrompt: '',
          instructionPrompt: '',
        }
      : composeChatAgentTextPayload({
      formOverride: agentFormOverride,
      daemonSystemPrompt: includeStableForPayload ? daemonSystemPrompt : '',
      runtimeToolPrompt: includeStableForPayload ? runtimeToolPrompt : '',
      researchCommandContract,
      // #27 G2: this turn's GitLab facts ride in the per-turn run context so
      // they never move the stable prompt hash (the directive stays stable).
      runContextPrompt: withConversationReferences(withGitLabReadFacts(runContextPrompt, gitlabReadPrompt), typeof chatBody.conversationReferencesPrompt === 'string' ? chatBody.conversationReferencesPrompt : ''),
      // External MCP servers were removed; the slot stays, always empty.
      connectedExternalMcpReference: '',
      browserUnavailableGuard: browserUsePromptGuard,
      titleGenerationDirective: titleGenerationPrompt,
      // This branch's per-turn directives ride in ahead of the system prompt,
      // exactly where they sat in the pre-merge `clientInstructionParts` array.
      // Each is keyed on this run's nonce, so they are unconditional while
      // `systemPrompt` stays gated on the stable-slice decision.
      clientSystemPrompt: [
        hostProtocol.doneMarker,
        hostProtocol.nextSteps,
        hostProtocol.artifactFocus,
        includeStableForPayload ? systemPrompt : '',
      ]
        .map((part) => (typeof part === 'string' ? part.trim() : ''))
        .filter(Boolean)
        .join('\n\n---\n\n'),
      cwdReference: cwdHint,
      linkedDirectoryReferences: linkedDirsHint,
      echoGuard: agentEchoGuard,
      requestOrStageText: userRequestPrompt,
      projectAttachmentReferences: attachmentHint,
      commentAttachmentReferences: commentHint,
      imageReferences: promptImagePaths.map((p) => `@${p}`).join(' '),
      // This is the non-task branch, so the checker narrows `strategyTaskAtStart`
      // to `null` and the read is always `null`; kept as written, through a cast.
      strategyInputStage: (strategyTaskAtStart as StrategyTaskExecutionRecord | null)?.inputStage ?? null,
        });
    const { clientInstructionPrompt } = composedResult;
    let composed = composedResult.composedPrompt;
    if (isOdNextRequestStage) {
      assertOdNextSemanticRequestFactProducerCoverage('request', {
        prior_transcript: typeof priorTranscript === 'string' ? priorTranscript : '',
        current_user_turn: currentPrompt,
        headless_message_fallback: hasExplicitCurrentPrompt ? null : message,
        stable_context_prompt: odNextStableContextPrompt ?? '',
        task_config_pending_fact: taskConfigPendingFact,
        request_input_pending_fact: requestInputPendingFact,
        request_execution_configuration: {
          sessionMode: runSessionMode,
          locale,
          research,
          titleGeneration,
          model,
          reasoning,
          serviceTier,
          mediaExecution: run.mediaExecution,
          executionProfile: executionProfileFromStreamFormat(def.streamFormat),
        },
        run_context_selection: context,
        project_attachment_selection: safeAttachments,
        comment_attachment_selection: safeCommentAttachments,
        image_attachment_selection: promptImagePaths,
      });
    }
    const promptTelemetry = buildPromptStackTelemetry({
      composedPrompt: composed,
      sections: strategyRunMapping
        ? [{ kind: 'odNextExactFinalText', content: composed }]
        : [
            { kind: 'formOverride', content: agentFormOverride },
            // Phase 1 explicitly needs redactedContent for these aggregate prompts:
            // they are the quickest way to inspect the system context sent to the
            // model when diagnosing Langfuse traces.
            { kind: 'daemonSystemPrompt', content: daemonSystemPrompt },
            { kind: 'runtimeToolPrompt', content: runtimeToolPrompt },
            { kind: 'researchCommandContract', content: researchCommandContract },
            { kind: 'runContextPrompt', content: withConversationReferences(withGitLabReadFacts(runContextPrompt, gitlabReadPrompt), typeof chatBody.conversationReferencesPrompt === 'string' ? chatBody.conversationReferencesPrompt : '') },
            { kind: 'browserUsePromptGuard', content: browserUsePromptGuard },
            { kind: 'clientSystemPrompt', content: clientInstructionPrompt },
            { kind: 'echoGuard', content: ECHO_GUARD },
            { kind: 'userRequest', content: userRequestPrompt },
            { kind: 'skillPrompt', content: promptTelemetryParts?.skillPrompt },
            {
              kind: 'designSystemPrompt',
              content: promptTelemetryParts?.designSystemPrompt,
            },
            {
              kind: 'pluginStagePrompt',
              content: promptTelemetryParts?.pluginStagePrompt,
            },
            { kind: 'cwdHint', content: cwdHint, metadata: cwd ? [cwd] : [] },
            {
              kind: 'linkedDirsHint',
              content: linkedDirsHint,
              metadata: linkedDirs,
            },
            {
              kind: 'attachments',
              content: attachmentHint,
              metadata: safeAttachments,
            },
            {
              kind: 'commentAttachments',
              content: commentHint,
              metadata: safeCommentAttachments,
            },
            {
              kind: 'promptImagePaths',
              content: promptImagePaths.join('\n'),
              metadata: promptImagePaths,
            },
          ],
    });
    try {
      run.promptTelemetry = strategyRunMapping
        ? bindOdNextExactSendPromptEvidence({
            telemetry: promptTelemetry,
            finalText: composed,
            persisted: strategyRunMapping.finalText,
            stage: strategyRunMapping.inputStage,
            ...(strategyRunMapping.purpose ? { purpose: strategyRunMapping.purpose } : {}),
          })
        : promptTelemetry;
    } catch (error) {
      if (!(error instanceof InvalidOdNextExactSendPromptError)) throw error;
      return failRun(
        'OD_NEXT_TASK_STATE_INVALID',
        error.message,
      );
    }
    lifecycle.mark('prompt_build_end');
    lifecycle.mark('launch_preflight_start');
    // Model resolution is hoisted above the resume guard.
    const executionProfile = executionProfileFromStreamFormat(def.streamFormat);
    // The agent's visible text this run accumulates onto `run.askUserScanText`
    // (see the `send` hook below), so BOTH consumers of "did this turn end on a
    // clarifying question form?" read one buffer:
    //
    //   · the missing-artifacts guard at child close. The `od-plugin-authoring`
    //     plugin's turn-1 flow is to emit a `<question-form>` collecting the
    //     brief, then STOP and wait for the user (see the
    //     `discovery-question-form` atom in `plugins/scaffold.ts`). That turn
    //     legitimately closes with `code === 0` and no `generated-plugin/`
    //     artifacts yet, so the guard must not call it a failure;
    //   · `finish()` in `runtimes/runs.ts`, which asks the canonical
    //     `turnEndedByAskingUser` whether the turn handed the baton back to the
    //     user before it stamps `endedWithUnfinishedWork`.
    //
    // It lives on the run rather than in this closure because `finish()` runs in
    // the run service, which cannot see route locals. We buffer the streamed
    // text rather than read the persisted message because the assistant message
    // row may not be wired up at close time, and cap it because a clarification
    // form streams near the top of the turn — enough to validate the first
    // complete block (see `emittedRenderableQuestionForm`). Past the cap the
    // signal fails CLOSED: the turn keeps reporting its TodoWrite verdict rather
    // than inventing a form.
    let visibleAssistantText = '';
    // Reply text handed to the background memory extractor at child-close.
    // Captures the GUARDED, visible reply from BOTH channels a run can emit on:
    // structured agents' `agent` `text_delta` (Claude/Codex/Gemini/Copilot/ACP/
    // qoder/pi-rpc) and the plain/BYOK/antigravity family's `stdout` chunks. So
    // every agent family contributes its actual reply, and none leak raw
    // transport frames (system:init, stream_event, hooks). Kept separate from
    // `visibleAssistantText` so the filesystem empty-output guard that reads
    // that variable keeps its text_delta-only semantics. Bounded — the
    // extractor only needs the head of the reply.
    const MEMORY_REPLY_CAP = 32 * 1024;
    let memoryReplyText = '';
    // Upper bound for the truncation-proof plain-stream stdout accumulator used
    // by the artifact finalizer (see the emit handler below). 8 MiB comfortably
    // covers realistic artifact-bearing runs while bounding per-run memory.
    const PLAIN_ARTIFACT_STDOUT_CAP = 8 * 1024 * 1024;
    // Everything this attempt put on stderr, kept as a bounded rolling window so
    // the terminal `error` frame can carry the ORIGINAL cause and not only the
    // daemon's own generic sentence. The window is deliberately larger than the
    // tail the card shows, so the tail is always computed over a full slice of
    // final output rather than over whatever happened to arrive last. Scoped to
    // one spawn attempt: a same-run retry re-enters startChatRun and gets a
    // fresh closure, so a failed attempt's output can never be attributed to the
    // next one's error frame.
    const FAILURE_STDERR_WINDOW_CAP = 32 * 1024;
    let failureStderrWindow = '';
    // Run instrumentation sits ON the path the model's bytes travel: `send`
    // is the single choke point every stream event passes through on its way
    // to the user, and the strategy's close-time tail is broadcast from the
    // child-close handler. A throw from instrumentation there does not cost an
    // analytics field, it costs the user the entire reply — so every mark goes
    // through here and its failures are contained to itself. The guard is
    // scoped to the marks alone; nothing that decides what the user receives
    // is inside it.
    let lifecycleTelemetryFaultWarned = false;
    const recordRunTelemetry = (label: string, record: () => void): void => {
      try {
        record();
      } catch (error) {
        // One line per run, not per event: a broken classifier would otherwise
        // log once per delta and bury the runs around it.
        if (lifecycleTelemetryFaultWarned) return;
        lifecycleTelemetryFaultWarned = true;
        console.warn(
          `[telemetry] run lifecycle instrumentation failed (${label}); run timing will be incomplete`,
          error,
        );
      }
    };
    // The single rule for "did the user actually receive something". Both
    // emission paths apply it: `send` for the live stream, and the strategy's
    // close-time tail, which cannot re-enter `send` because the protocol is
    // already finished. Keeping one rule is what stops the two paths from
    // disagreeing about what counts as visible output.
    const applyVisibleOutputMarks = (
      markers: RunLifecycleStreamEventMarkers,
    ): void => {
      // Sole owner of `first_visible_output`. A mark here means the bytes
      // really did leave the daemon — past the title-marker stripper, past the
      // role-marker guard, past the strategy protocol, past close-time
      // buffering. Do not stamp this mark from a decode site: doing so is what
      // made `time_to_first_visible_output_ms` identical to
      // `time_to_first_token_ms` on every run.
      if (markers.firstVisibleOutput) {
        lifecycle.mark('first_visible_output');
      }
      if (markers.firstArtifactWrite) {
        lifecycle.mark('first_artifact_write');
      }
    };
    const send = (event: string, data: any) => {
      if (event === 'agent' && data?.type === 'usage') {
        physicalSessionUsage.observe(event, data);
      }
      if (strategyProtocol && event === 'agent' && data?.type === 'tool_use') {
        strategyToolUseCount += 1;
      }
      if (
        strategyProtocol
        && event === 'agent'
        && data?.type === 'text_delta'
        && typeof data.delta === 'string'
      ) {
        const delta = strategyProtocol.push(data.delta);
        if (!delta) return;
        data = { ...data, delta };
      } else if (
        strategyProtocol
        && event === 'stdout'
        && typeof data?.chunk === 'string'
      ) {
        const chunk = strategyProtocol.push(data.chunk);
        if (!chunk) return;
        data = { ...data, chunk };
      }
      recordRunTelemetry(`stream event ${event}`, () => {
        const lifecycleMarkers = runLifecycleMarkersForStreamEvent(event, data);
        if (lifecycleMarkers.firstModelEventType) {
          // Second argument is the PRODUCER's start, used only for the phase
          // anchor. ACP emits `tool_use` at terminal status, so without it the
          // anchor lands at tool completion. `time_to_first_model_event_ms`
          // still measures to arrival and is unaffected.
          //
          // Stamped only from this live path. It records when the daemon SAW
          // the model respond, so the close-time tail below — a re-emission of
          // something seen long before — must not claim it, or a withheld
          // reply would drag every phase boundary to the end of the run.
          lifecycle.markFirstModelEvent(
            lifecycleMarkers.firstModelEventType,
            lifecycleMarkers.firstModelEventAt,
          );
        }
        applyVisibleOutputMarks(lifecycleMarkers);
      });
      // `send` is the ONE sink every visible-text path reaches: `emitAgentEvent`
      // funnels here, and so does `emitGuardedTextDelta`, which bypasses
      // `emitAgentEvent` entirely for json-event-stream / copilot / ACP. Folding
      // this signal at `emitAgentEvent` instead silently dropped those runtime
      // families — the whole opencode family included.
      if (
        event === 'agent' &&
        data &&
        data.type === 'text_delta' &&
        typeof data.delta === 'string' &&
        (run.askUserScanText?.length ?? 0) < ASK_USER_SCAN_CAP
      ) {
        run.askUserScanText = ((run.askUserScanText ?? '') + data.delta).slice(
          0,
          ASK_USER_SCAN_CAP,
        );
      }
      if (
        event === 'agent' &&
        data &&
        data.type === 'text_delta' &&
        typeof data.delta === 'string'
      ) {
        visibleAssistantText += data.delta;
        const doneCapture = advanceAuthenticatedDoneCapture({
          fullVisibleText: visibleAssistantText,
          delta: data.delta,
          key: typeof run.doneKey === 'string' ? run.doneKey : '',
          state: {
            markerTail: run.completionMarkerTail,
            awaitingConclusion: run.completionMarkerAwaitingConclusion,
            authenticatedConclusion: run.authenticatedDoneConclusion,
          },
        });
        run.completionMarkerTail = doneCapture.markerTail;
        run.completionMarkerAwaitingConclusion = doneCapture.awaitingConclusion;
        run.authenticatedDoneConclusion = doneCapture.authenticatedConclusion;
      } else if (event === 'stdout' && data && typeof data.chunk === 'string') {
        // Plain runtimes have no existing full text_delta accumulator. Reuse
        // the bounded artifact stdout head rather than retaining a second
        // unbounded copy solely for completion detection. The cap is already
        // the daemon's declared realistic-output bound; once exceeded we fail
        // closed on a NEW marker, but can still finish a marker seen before it.
        const plainStdoutTotalBytes = (run.plainStdoutTotalBytes ?? 0) + data.chunk.length;
        run.plainStdoutTotalBytes = plainStdoutTotalBytes;
        if ((run.plainArtifactStdout?.length ?? 0) < PLAIN_ARTIFACT_STDOUT_CAP) {
          run.plainArtifactStdout =
            ((run.plainArtifactStdout ?? '') + data.chunk).slice(0, PLAIN_ARTIFACT_STDOUT_CAP);
        }
        if (
          plainStdoutTotalBytes <= PLAIN_ARTIFACT_STDOUT_CAP
          || run.completionMarkerAwaitingConclusion
        ) {
          const doneCapture = advanceAuthenticatedDoneCapture({
            fullVisibleText: run.plainArtifactStdout ?? '',
            delta: data.chunk,
            key: typeof run.doneKey === 'string' ? run.doneKey : '',
            state: {
              markerTail: run.completionMarkerTail,
              awaitingConclusion: run.completionMarkerAwaitingConclusion,
              authenticatedConclusion: run.authenticatedDoneConclusion,
            },
          });
          run.completionMarkerTail = doneCapture.markerTail;
          run.completionMarkerAwaitingConclusion = doneCapture.awaitingConclusion;
          run.authenticatedDoneConclusion = doneCapture.authenticatedConclusion;
        }
      }
      // Accumulate the visible reply for the memory extractor from whichever
      // channel this agent family uses: `agent` text_delta (structured streams)
      // or `stdout` chunks (plain/BYOK/antigravity). Both carry already-guarded,
      // user-visible text, so this never captures thinking, tool traffic, or raw
      // transport frames.
      if (memoryReplyText.length < MEMORY_REPLY_CAP) {
        const replyPiece =
          event === 'agent' && data && data.type === 'text_delta' && typeof data.delta === 'string'
            ? data.delta
            : event === 'stdout' && data && typeof data.chunk === 'string'
              ? data.chunk
              : '';
        if (replyPiece) {
          memoryReplyText = (memoryReplyText + replyPiece).slice(0, MEMORY_REPLY_CAP);
        }
      }
      // Keep enough of the plain-stream stdout on the run itself that the
      // finalizer's artifact extraction does not depend on the <artifact> tag
      // surviving the 2000-event run.events ring buffer. A long run that streams
      // a complete <artifact> early and then floods >2000 later stdout events
      // would evict the opening tag, making a scan of run.events miss it and
      // silently drop the delivered file (#5351 fixed the same truncation class
      // for the verdict consumers). We keep the HEAD (first CAP bytes, bounded)
      // and separately track the TOTAL byte count; the finalizer stitches the
      // head to the tail-biased run.events at their exact stream offset, so no
      // artifact is lost and none is double-counted regardless of where in the
      // stream it appears.
      if (event === 'stderr' && data && typeof data.chunk === 'string' && data.chunk) {
        failureStderrWindow = `${failureStderrWindow}${data.chunk}`.slice(
          -FAILURE_STDERR_WINDOW_CAP,
        );
      }
      // One decoration point for both consumers below: the live SSE client and
      // the persisted assistant message get the same error payload, so a reload
      // shows exactly what the run showed.
      const outgoing = withFailureStderrTail(event, data, failureStderrWindow);
      persistRunEventToAssistantMessage(deps.db, run, event, outgoing);
      deps.design.runs.emit(run, event, outgoing);
    };
    const retryAnalyticsBase = (decision: RetryAnalyticsDecision, failure: RunRetryFailureSummary | undefined, errorCode: string | null | undefined) => {
      const runProjectKind = resolveRunProjectKindForAnalytics({
        hintProjectKind: null,
        projectMetadata: projectRecord?.metadata,
      });
      const isDesignSystemRun =
        runProjectKind === 'design_system' ||
        (typeof designSystemId === 'string' && designSystemId.length > 0);
      return {
        page_name: isDesignSystemRun ? 'design_system_project' : 'chat_panel',
        area: isDesignSystemRun ? 'design_system_generation' : 'chat_panel',
        project_id: typeof projectId === 'string' ? projectId : run.projectId,
        conversation_id:
          typeof conversationId === 'string' ? conversationId : run.conversationId ?? null,
        run_id: run.id,
        retry_of_run_id: run.id,
        retry_attempt_index: decision.retryAttemptIndex,
        retry_max_attempts: decision.retryMaxAttempts,
        retry_strategy: decision.retryStrategy,
        agent_provider_id: agentIdToTracking(agentId),
        model_id: modelIdForTracking(safeModel ?? model),
        ...(failure?.failure_category ? { failure_category: failure.failure_category } : {}),
        ...(failure?.failure_detail ? { failure_detail: failure.failure_detail } : {}),
        ...(failure?.failure_stage ? { failure_stage: failure.failure_stage } : {}),
        ...(failure?.terminal_trigger ? { terminal_trigger: failure.terminal_trigger } : {}),
        ...(errorCode ? { error_code: errorCode } : {}),
      };
    };
    const destroyChildStdio = (child: ChildProcess | null | undefined) => {
      // Best-effort cleanup of stdio streams on a child process we're about
      // to drop. The daemon-sidecar (apps/daemon) keeps listeners attached
      // to child.stdout / child.stderr / child.stdin across the run
      // lifecycle (line ~12890..~13500+ in this file). Those listeners hold
      // the Stream objects alive, and the Stream objects own the read side
      // of the OS pipes — so dropping the child reference via
      // `run.child = null` without destroying the streams leaks the pipe
      // file descriptors. After a few hundred retries the daemon
      // accumulates 10k+ FDs and posix_spawn returns EBADF.
      //
      // See: https://github.com/nexu-io/open-design/issues/4100
      if (!child) return;
      const destroyStream = (stream: { destroyed?: boolean; removeAllListeners(): unknown; destroy(): unknown } | null | undefined) => {
        if (!stream || stream.destroyed) return;
        try { stream.removeAllListeners(); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ }
        try { stream.destroy(); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ }
      };
      destroyStream(child.stdout);
      destroyStream(child.stderr);
      destroyStream(child.stdin);
    };
    // Synchronously detach the failed attempt: kill the old child and move the
    // run back to `queued` *now*, even when the re-spawn is delayed by backoff.
    // This must not be deferred — leaving the old child alive during the backoff
    // window lets a follow-on signal (e.g. the inactivity watchdog's SIGTERM)
    // drive a second close-handler pass that finalizes the run as failed before
    // the retry ever spawns.
    const tearDownAttemptForRetry = () => {
      cleanupOdNextRunInputProjection();
      // Snapshot the failing attempt's child + process group BEFORE we detach
      // them, so the reap targets THIS attempt's group and never the next one.
      const priorChild = run.child;
      const priorProcessGroupId = run.processGroupId;
      // Release the previous child's stdio streams before letting the
      // reference drop — see destroyChildStdio for rationale.
      destroyChildStdio(priorChild);
      // Disband the WHOLE process group of the failed attempt, not just the
      // direct child. A same-run retry that only SIGTERMs run.child leaves the
      // CLI's spawned descendants (MCP servers, tool subprocesses) orphaned
      // (re-parented to PID 1), accumulating one leaked group per retry. Reap by
      // the CAPTURED pgid — the SIGKILL escalation is bound to it, so it can
      // never hit the next attempt's group (the cross-generation kill fixed in
      // #5202). On win32 / no pgid, fall back to signalling the direct child.
      const termination = deps.design.runs.terminateProcessTree(
        run,
        priorChild,
        priorProcessGroupId,
        { reason: 'retry_generation_replaced' },
      );
      run.status = 'queued';
      run.updatedAt = Date.now();
      run.child = null;
      run.processGroupId = null;
      run.acpSession = null;
      run.exitCode = null;
      run.signal = null;
      run.error = null;
      run.errorCode = null;
      run.stdinOpen = false;
      // Any run-scoped state that a single attempt writes and that later feeds
      // terminal classification must be cleared before the next attempt spawns,
      // or the prior attempt's verdict leaks forward. turnCompletedCleanly is
      // set by a clean `turn_end` (applyClaudeStreamJsonRunBookkeeping); without
      // this reset, a clean-but-empty attempt 1 would vouch for a crashed
      // attempt 2, classifying the run 'succeeded' off a stale flag.
      run.turnCompletedCleanly = false;
      run.terminalTrigger = null;
      lifecycle.resetForAttempt(run.retryAttemptCount ?? 0);
      // Spread, not replace: `resetForAttempt` has just stamped this attempt's
      // `attemptStartedAt`/`attemptIndex`, and replacing the object wholesale
      // dropped them, so nothing downstream could tell which attempt a run
      // event belonged to. Only the `run.createdAt` fallback for the logical
      // run start is added on top.
      run.analyticsTelemetry = {
        ...run.analyticsTelemetry,
        startRequestedAt: run.analyticsTelemetry?.startRequestedAt ?? run.createdAt,
      };
      return termination;
    };
    const spawnRetryAttempt = (retryChatBody = chatBody) => {
      void startChatRun(retryChatBody, run).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        deps.design.runs.emit(
          run,
          'error',
          createSseErrorPayload('AGENT_EXECUTION_FAILED', message),
        );
        // Route the retried-start failure through the same finalizer as child
        // close/error so it emits terminal retry telemetry (run_retry_finished
        // with retry_result: 'failed') and sets run.retryFinalResult, instead
        // of finishing directly and leaving run_finished to report the fallback
        // retry_final_result: 'not_attempted'. retryAttemptCount is already 1
        // here, so decideSafeRunRetry suppresses with attempt_limit_reached and
        // cannot trigger another restart loop.
        finishWithRetryDecision('failed', 1, null);
      });
    };
    // Tear the failed attempt down now (moving the run to `queued`), then wait
    // out the policy's backoff before re-spawning. Stays cancel-aware: a cancel
    // or shutdown during the backoff window clears the timer (runtimes/runs.ts)
    // and finalizes the queued run, and the callback re-checks cancel/terminal
    // state in case it fires first.
    const scheduleRetryRestart = (delayMs: number, retryChatBody: Record<string, any> = chatBody) => {
      const termination = tearDownAttemptForRetry();
      const wait = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
      const spawnWhenQuiescent = () => {
        void Promise.resolve(termination).then((result) => {
          if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) return;
          if (!result?.quiescent) {
            send('error', createSseErrorPayload(
              'AGENT_EXECUTION_FAILED',
              'The previous agent process tree could not be terminated; the retry was stopped before another model request was started.',
              { retryable: false },
            ));
            finishWithRetryDecision('failed', 1, null, { allowRetry: false });
            return;
          }
          spawnRetryAttempt(retryChatBody);
        });
      };
      if (wait <= 0) {
        spawnWhenQuiescent();
        return;
      }
      run.retryRestartTimer = setTimeout(() => {
        run.retryRestartTimer = null;
        if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) return;
        spawnWhenQuiescent();
      }, wait);
    };
    const finalizeRetryTelemetry = (status: RunTerminalStatus, decision: RetryTelemetryDecision, failure: RunRetryFailureSummary | undefined, errorCode: string | null | undefined) => {
      const attemptCount = run.retryAttemptCount ?? 0;
      const result = runResultFromStatus(status);
      if (attemptCount <= 0 && result !== 'failed') {
        run.retryFinalResult = 'not_attempted';
        run.retrySuppressedReason = undefined;
        return;
      }
      const retryResult =
        attemptCount > 0
          ? result === 'success'
            ? 'success'
            : result === 'failed'
              ? 'failed'
              : 'suppressed'
          : 'suppressed';
      const retrySuppressedReason =
        retryResult === 'suppressed'
          ? run.cancelRequested
            ? 'cancel_requested'
            : decision?.retrySuppressedReason
          : undefined;
      const eventDecision =
        attemptCount > 0
          ? {
              ...decision,
              retryAttemptIndex: attemptCount,
              retryMaxAttempts:
                run.retryMaxAttempts ?? decision.retryMaxAttempts,
              retryStrategy: run.retryStrategy ?? decision.retryStrategy,
            }
          : decision;
      // A successful retry has no current failure classification or error code.
      // Fall back to the failure that caused attempt 0 to be retried so success
      // recovery can still be attributed by root cause. Failed/suppressed retry
      // events retain their existing current-attempt semantics.
      const eventFailure = retryResult === 'success'
        ? run.retryOriginFailure ?? failure
        : failure;
      const eventErrorCode = retryResult === 'success'
        ? run.retryOriginErrorCode ?? errorCode
        : errorCode;
      run.retryFinalResult = retryResult;
      run.retrySuppressedReason = retrySuppressedReason;
      deps.design.runs.emit(run, 'run_retry_finished', {
        ...retryAnalyticsBase(eventDecision, eventFailure, eventErrorCode),
        retry_result: retryResult,
        ...(retrySuppressedReason
          ? { retry_suppressed_reason: retrySuppressedReason }
          : {}),
      });
    };
    // Run termination (#24b step 2): retry decision, continuation hand-off and
    // the child close handler live in `runtimes/run-termination.ts`, type-
    // checked, and read this attempt's state through `RunAttemptContext`. The
    // getters are read at call time, so the `let`s the spawn path assigns
    // later (child, stream tails, session handles) are seen as they are then.
    const attemptContext: RunAttemptContext = {
      run,
      chatBody,
      agentId,
      startChatRun,
      get def() { return def; },
      get cwd() { return cwd; },
      get projectRecord() { return projectRecord ?? null; },
      get creds() { return creds; },
      get lifecycle() { return lifecycle; },
      get runEndHooks() { return runEndHooks; },
      get strategyTaskAtStart() { return strategyTaskAtStart ?? null; },
      get strategyProtocol() { return strategyProtocol; },
      get strategyProtocolResult() { return strategyProtocolResult; },
      set strategyProtocolResult(value) { strategyProtocolResult = value; },
      get strategyToolUseCount() { return strategyToolUseCount; },
      get pendingStrategyContinuation() { return pendingStrategyContinuation; },
      set pendingStrategyContinuation(value) { pendingStrategyContinuation = value; },
      get isIntentResolution() { return isIntentResolution; },
      get isOdNextInitialRun() { return isOdNextInitialRun; },
      get forceInternalResume() { return forceInternalResume; },
      get agentResumeCtx() { return agentResumeCtx; },
      get agentResumePromptPolicy() { return agentResumePromptPolicy; },
      get agentCapturesSessionId() { return agentCapturesSessionId; },
      get capturedSessionId() { return capturedSessionId; },
      get agentSessionCwd() { return agentSessionCwd; },
      get currentStableHash() { return currentStableHash; },
      get currentStableSections() { return currentStableSections; },
      get currentStableSectionsJson() { return currentStableSectionsJson; },
      get safeModel() { return safeModel; },
      get executionProfile() { return executionProfile; },
      get agentLaunch() { return agentLaunch; },
      get runStartTimeMs() { return runStartTimeMs; },
      get baselineEntryFile() { return baselineEntryFile; },
      get visibleAssistantText() { return visibleAssistantText; },
      get child() { return child; },
      get spawnedAgentEnv() { return spawnedAgentEnv; },
      get isolationHandle() { return isolationHandle; },
      get jsonEventStreamHandler() { return jsonEventStreamHandler; },
      // The codex app-server session has no `hasFatalError`; termination only
      // calls it behind `acpFatalErrorObservedBeforeCancellation`, which the
      // pi / ACP / DSH paths alone set. Asserted rather than widened so the
      // termination contract keeps naming what it reads.
      get acpSession() { return acpSession as RunAttemptAgentSession | null; },
      get acpAttemptTermination() { return acpAttemptTermination; },
      get acpFatalErrorObservedBeforeCancellation() { return acpFatalErrorObservedBeforeCancellation; },
      get agentStreamError() { return agentStreamError; },
      get agentStreamErrorObservedBeforeCancellation() { return agentStreamErrorObservedBeforeCancellation; },
      get agentStdoutTail() { return agentStdoutTail; },
      get agentStderrTail() { return agentStderrTail; },
      get agentProducedOutput() { return agentProducedOutput; },
      get trackingSubstantiveOutput() { return trackingSubstantiveOutput; },
      get childStdoutSeen() { return childStdoutSeen; },
      get artifactQuietShutdownRequested() { return artifactQuietShutdownRequested; },
      get acpCompletionShutdownRequested() { return acpCompletionShutdownRequested; },
      get watchdogRetryRestarted() { return watchdogRetryRestarted; },
      get loginFileWriteBackDue() { return loginFileWriteBackDue; },
      set loginFileWriteBackDue(value) { loginFileWriteBackDue = value; },
      send: (event, data) => send(event, data),
      sendAgentEvent: (ev) => sendAgentEvent(ev),
      finishRun: (status, code, signal) => finishRun(status, code, signal),
      scheduleRetryRestart: (delayMs, retryChatBody) => (retryChatBody === undefined ? scheduleRetryRestart(delayMs) : scheduleRetryRestart(delayMs, retryChatBody)),
      retryAnalyticsBase: (decision, failure, errorCode) => retryAnalyticsBase(decision, failure, errorCode),
      finalizeRetryTelemetry: (status, decision, failure, errorCode) => finalizeRetryTelemetry(status, decision, failure, errorCode),
      observedInputTokensForSession: () => observedInputTokensForSession(),
      publishNativeSessionRecoveryMetadata: () => publishNativeSessionRecoveryMetadata(),
      persistDeliveredAgentSessionState: () => persistDeliveredAgentSessionState(),
      passDesignCompletionGate: () => passDesignCompletionGate(),
      recordRunTelemetry: (label, record) => recordRunTelemetry(label, record),
      applyVisibleOutputMarks: (marks) => applyVisibleOutputMarks(marks),
      attemptStillOwnsRun: () => attemptStillOwnsRun(),
      revokeToolToken: (reason) => revokeToolToken(reason),
      unregisterChatAgentEventSink: () => unregisterChatAgentEventSink(),
      beginAcpAttemptTermination: (reason) => beginAcpAttemptTermination(reason),
      completeCodexEvidenceCollection: () => completeCodexEvidenceCollection(),
      clearInactivityWatchdog: () => clearInactivityWatchdog(),
      clearFirstOutputWatchdog: () => clearFirstOutputWatchdog(),
      clearForcedChildShutdown: () => clearForcedChildShutdown(),
      flushVisibleAgentStderr: () => flushVisibleAgentStderr(),
      flushBufferedPlaintextStdout: () => flushBufferedPlaintextStdout(),
      flushAgentTitleMarkerBuffer: () => flushAgentTitleMarkerBuffer(),
      cleanupPromptFile: () => cleanupPromptFile(),
      releaseProviderLease: () => releaseProviderLease(),
      // Composition-root services and server.ts module helpers.
      db: deps.db,
      design: deps.design,
      PROJECTS_DIR: deps.PROJECTS_DIR,
      BUNDLED_PLUGINS_DIR: deps.BUNDLED_PLUGINS_DIR,
      executionIsolation: deps.executionIsolation,
      internalRunCreation: deps.internalRunCreation,
      runCredentials: deps.runCredentials,
      designConformance: deps.designConformance,
      odNextExecutionPreflightResolver: deps.odNextExecutionPreflightResolver,
      odNextComplexProductionResolver: deps.odNextComplexProductionResolver,
      get loginFileWriteBacks() { return deps.loginFileWriteBacks; },
      reconcileAssistantMessageOnRunEnd,
      createSseErrorPayload,
      rewriteKnownAgentStreamError,
      agentFailureIdentity,
      filesystemWriteFileNamesFromRunEvents,
      filesystemEmptyAnswerFallbackText,
    };
    const runTermination = createRunTermination(attemptContext);
    const {
      markRpcCloseReason,
      finishStrategyAwarePhysicalRun,
      finishWithRetryDecision,
      startPendingContinuation,
    } = runTermination;
    const mcpServers = buildLiveArtifactsMcpServersForAgent(def, {
      enabled: Boolean(toolTokenGrant?.token),
      command: process.execPath,
      argsPrefix: [deps.OD_BIN],
    });

    // External MCP servers were removed (docs/next/removed-connectors.md).
    // Earlier daemons wrote the user's external servers, OAuth Bearer
    // included, to `.mcp.json` in a daemon-managed project cwd for Claude.
    // Remove a leftover one so no token lingers in a project. Never touch a
    // file outside PROJECTS_DIR: that is the user's own repository.
    if (def.id === 'claude' && isManagedProjectCwd(cwd, deps.PROJECTS_DIR)) {
      try {
        await fs.promises.unlink(path.join(cwd, '.mcp.json'));
      } catch (err: any) {
        if ((err && err.code) !== 'ENOENT') {
          console.warn(
            '[mcp-config] failed to remove stale .mcp.json:',
            err && err.message ? err.message : err,
          );
        }
      }
    }
    // Pre-flight the composed prompt against any argv-byte budget the
    // adapter declared (only DeepSeek TUI today — its CLI doesn't accept
    // a `-` stdin sentinel, so the prompt has to ride argv). Doing this
    // before bin resolution means the test harness pins the guard
    // independently of whether the adapter binary happens to be on PATH
    // in the CI environment, and the user gets the actionable
    // adapter-named error even if /api/agents hadn't refreshed yet.
    const promptBudgetError = checkPromptArgvBudget(def, composed);
    if (promptBudgetError) {
      deps.design.runs.emit(
        run,
        'error',
        createSseErrorPayload(
          promptBudgetError.code,
          promptBudgetError.message,
          { retryable: false },
        ),
      );
      return finishStrategyAwarePhysicalRun('failed', 1, null);
    }

    let mmdRouteLaunchEnv = null;
    if (def.id === 'claude' && safeModel) {
      mmdRouteLaunchEnv = await loadMmdRouteLaunchEnv(
        {
          ...process.env,
          ...(def.env || {}),
          ...configuredAgentEnv,
        },
        safeModel,
      ).catch(() => null);
    }

    // Plain-streaming adapters that own a "continue most recent
    // conversation" CLI flag (today: only `agy -c`) read this signal
    // to resume upstream session state on follow-up turns. The query
    // matches any persisted assistant message in the same conversation
    // EXCEPT the placeholder row this run just inserted (it's still
    // `pending` and has no body — counting it as prior would always
    // force `-c` on the very first turn). Adapters that don't consume
    // this field ignore it.
    const hasPriorAssistantTurn = run.conversationId
      ? Boolean(
          deps.db
            .prepare(
              `SELECT 1 FROM messages
               WHERE conversation_id = ?
                 AND role = 'assistant'
                 AND COALESCE(content, '') <> ''
                 AND id <> COALESCE(?, '')
               LIMIT 1`,
            )
            .get(run.conversationId, run.assistantMessageId ?? ''),
        )
      : false;

    // F13c S6 — the subject must be ready before any run-scoped file is
    // written into its tree. A prepare failure fails the run with the
    // isolation code only; the original message/stack stays host-side.
    let isolationHandle: IsolationHandle;
    try {
      isolationHandle = await isolationPrepare;
    } catch (error) {
      const code = isolationErrorCode(error);
      console.warn(
        `[isolation] prepare failed for run ${run.id} (${code}): ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
      );
      cleanupOdNextRunInputProjection();
      revokeToolToken('isolation_unavailable');
      return failRun(code, `The execution sandbox for this account is unavailable (${code}).`);
    }
    lifecycle.mark('isolation_prepare_end' as RunLifecycleMark);
    if (isolationHandle.envOverrides.OD_ISOLATION_SUBJECT) {
      configuredAgentEnv = {
        ...configuredAgentEnv,
        OD_ISOLATION_SUBJECT: isolationHandle.envOverrides.OD_ISOLATION_SUBJECT,
      };
    }
    // An isolated agent cannot open the host paths the prompt was composed with;
    // name its subject paths instead (the staged skill copy stands in for the
    // absolute skill root). OD Next reuses its exact durable text.
    if (deps.executionIsolation.kind !== 'process' && !strategyTaskAtStart && !figPlanner) {
      const subjectPath = (hostPath: string) => { try { return deps.executionIsolation.mapPath(isolationHandle, hostPath); } catch { return null; } };
      const pairs: Array<[string, string]> = [];
      const subjectCwd = subjectPath(effectiveCwd);
      if (subjectCwd) pairs.push([effectiveCwd, subjectCwd]);
      for (const [hostSkill, stagedSkill] of stagedSkillRoots) {
        const subjectSkill = subjectPath(stagedSkill);
        if (subjectSkill) pairs.push([hostSkill, subjectSkill]);
      }
      composed = rewritePromptHostPaths(composed, pairs);
    }
    const runTmp = deps.executionIsolation.runTmpDir(isolationHandle, run.id);
    if (figPlanner) effectiveCwd = runTmp.host;
    // Host → subject path projection for every path the CHILD consumes.
    const sp = (hostPath: string): string => deps.executionIsolation.mapPath(isolationHandle, hostPath);
    // F13c S5 — prompt images the subject cannot map (daemon `uploads/`,
    // os.tmpdir()) are copied into this run's mounted `run-tmp/<run>/uploads/`
    // instead of failing the run ISOLATION_PATH_UNMOUNTED. Process kind maps
    // everything, so `canMap` is always true and the list is untouched.
    // Host-side readers (pi-rpc base64 forwarding) keep `promptImagePaths`.
    const subjectPromptImagePaths =
      deps.executionIsolation.kind === 'process'
        ? promptImagePaths
        : stagePromptImagesForSubject({
            imagePaths: promptImagePaths,
            canMap: (hostPath) => {
              try {
                deps.executionIsolation.mapPath(isolationHandle, hostPath);
                return true;
              } catch {
                return false;
              }
            },
            stagingDir: path.join(runTmp.host, 'uploads'),
          });
    const subjectAcpPromptImagePaths =
      subjectPromptImagePaths === promptImagePaths
        ? acpPromptImagePaths
        : excludeAcpImagePathsAlreadyDeliveredAsResources(
            subjectPromptImagePaths,
            odNextTaskInputSnapshot?.attachmentPaths ?? [],
          );
    const subjectCodexImagePaths = subjectPromptImagePaths;
    const promptFile = await preparePromptFileForAgent(def, composed, run.id, { baseDir: runTmp.host });
    const cleanupPromptFile = () => {
      if (promptFile) promptFile.cleanup().catch(() => {});
    };

    // Codex CLI parses config.toml before processing any -c overrides. An
    // invalid `service_tier` value (the Codex app has written "priority",
    // "default", and other values the CLI rejects) causes an immediate parse
    // error and exit-1 before any work starts. Normalize it in-place — any
    // value outside {fast,flex} has its line removed so the CLI uses its
    // built-in default — so the launch succeeds. Errors are silently swallowed
    // — a missing or read-only config.toml is fine, and the Codex CLI still
    // surfaces the original error if the write fails. See issue #4276 / #3408.
    if (def.id === 'codex') {
      const { normalizeCodexConfigFile } = await import('../codex-config-normalize.js');
      // Route through spawnEnvForAgent so resolveCodexConfigPath sees the same
      // fully-expanded CODEX_HOME the Codex child process will see. In
      // particular, spawnEnvForAgent calls expandConfiguredEnv which expands
      // `~/` / `~\` prefixes — a user-configured CODEX_HOME="~/.codex-alt"
      // would otherwise resolve to the literal path "~/.codex-alt/config.toml"
      // in the normalizer while the child resolves it to the absolute path,
      // leaving the real config untouched. Mirrors the diagnostics-export.ts
      // `envFor('codex')` pattern. See issue #4276.
      const codexConfigEnv = spawnEnvForAgent(
        'codex',
        process.env,
        configuredAgentEnv,
        undefined,
        { resolvedBin: agentLaunch.selectedPath },
      );
      await normalizeCodexConfigFile(codexConfigEnv);

      // When OpenDesign leaves model selection at `default`, Codex resolves
      // the concrete model from config.toml. A known-old CLI can accept the
      // config, start `exec`, and only then reject a newer configured model.
      // Gate only evidence-backed stable-version/model combinations before
      // buildArgs/spawn. Every uncertain boundary (custom provider, API-key
      // auth, config overlays, project config, unknown/prerelease version)
      // fails open so Codex keeps its existing forward compatibility.
      if (agentLaunch.launchPath) {
        if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) {
          lifecycle.mark('launch_preflight_end');
          cleanupPromptFile();
          cleanupOdNextRunInputProjection();
          return;
        }
        const preflight = await preflightCodexDefaultModel({
          launchPath: agentLaunch.launchPath,
          env: applyAgentLaunchEnv(codexConfigEnv, agentLaunch),
          requestedModel: safeModel,
          projectRoot: effectiveCwd,
        });
        if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) {
          lifecycle.mark('launch_preflight_end');
          cleanupPromptFile();
          cleanupOdNextRunInputProjection();
          return;
        }
        if (preflight.status === 'compatible' || preflight.status === 'incompatible') {
          run.resolvedModelId = preflight.model;
          run.preflightAgentCliVersion = preflight.cliVersion;
        }
        if (preflight.status === 'incompatible') {
          lifecycle.mark('launch_preflight_end');
          const message =
            `The '${preflight.model}' model requires a newer version of Codex. ` +
            `The installed Codex CLI (${preflight.cliVersion}) is older than the known-compatible ` +
            `minimum (${preflight.requiredCliVersion}). ` +
            'Upgrade the Codex CLI or choose a model supported by this installation, then retry.';
          deps.design.runs.emit(run, 'diagnostic', {
            type: 'model_capability_preflight',
            status: 'incompatible',
            model: preflight.model,
            cli_version: preflight.cliVersion,
            required_cli_version: preflight.requiredCliVersion,
          });
          send('error', createSseErrorPayload(
            'AGENT_EXECUTION_FAILED',
            message,
            {
              retryable: false,
              details: {
                failureCategory: 'model_unavailable',
                failureDetail: 'cli_version_incompatible',
                model: preflight.model,
                requiredCliVersion: preflight.requiredCliVersion,
              },
            },
          ));
          cleanupPromptFile();
          // No child was spawned, so there is no process exit code to report.
          // Passing null preserves the preflight attribution instead of
          // polluting exit_nonzero transport metrics with a synthetic exit 1.
          finishWithRetryDecision('failed', null, null);
          return;
        }
      }
    }

    let args;
    const observeClaudeNativeChildBehavior =
      def.id === 'claude' && strategyTaskAtStart !== null;
    const nativeBuildPackageBindings =
      def.id === 'claude'
      && strategyTaskAtStart?.executionMode === 'complex'
      && strategyTaskAtStart.inputStage === 'production'
      && strategyTaskAtStart.planContract
      && strategyTaskAtStart.planContractHash
      && strategyRunMapping
        ? (() => {
            const version = run.preflightAgentCliVersion
              ?? getDetectedRuntimeVersions(def.id)?.agentCliVersion;
            const capability = resolveBundledOdNextRuntimeCapability({
              agentId: def.id,
              agentCliVersion: version,
            });
            if (capability.reason !== 'capability_resolved') {
              throw new TypeError(
                'Claude native Build Package bindings require the exact verified CLI tuple.',
              );
            }
            return createOdNextNativeBuildPackageBindings({
              taskExecutionId: strategyTaskAtStart.taskExecutionId,
              taskRunIndex: strategyRunMapping.taskRunIndex,
              planContractHash: strategyTaskAtStart.planContractHash,
              plan: strategyTaskAtStart.planContract,
            });
          })()
        : [];
    try {
      // Optional argv flags are gated on the `--help` capability map, which used
      // to be filled only by `GET /api/agents`. Probe it here so a daemon that
      // has never served that route still builds the same argv as one that has.
      // `--help` needs `*_BIN` only; the credential never rides on a probe.
      await ensureDetectedRuntimeCapabilities(def.id, stripCredentialEnv(configuredAgentEnv));
      args = def.buildArgs(
        composed,
        subjectPromptImagePaths.map(sp),
        figPlanner ? [] : extraAllowedDirs.map(sp),
        agentOptions,
        {
          cwd: sp(effectiveCwd),
          hasPriorAssistantTurn,
          promptFilePath: promptFile ? sp(promptFile.path) : undefined,
          resumeSessionId: agentResumePromptPolicy.resumeSessionId,
          newSessionId: agentResumeCtx.newSessionId,
          figPlanner,
          disablePlugins: figPlanner ||
            def.id === 'codex'
            && run.externalPluginAnalytics?.externalPluginId
              === OPEN_DESIGN_PLUGIN_ID,
          ...(nativeBuildPackageBindings.length > 0
            ? { nativeBuildPackageBindings }
            : {}),
          ...(observeClaudeNativeChildBehavior
            ? { observeNativeChildBehavior: true }
            : {}),
        },
      );
    } catch (err) {
      cleanupPromptFile();
      throw err;
    }
    // Second-pass budget check that knows about the Windows `.cmd` shim
    // wrap. The pre-buildArgs `checkPromptArgvBudget` only looks at the
    // raw composed prompt; on Windows an npm-installed adapter resolves
    // to e.g. `deepseek.cmd`, the spawn path goes through `cmd.exe /d /s
    // /c "<inner>"`, and `quoteForWindowsCmdShim` doubles every embedded
    // `"` plus wraps any whitespace/special-char arg in outer quotes —
    // so a quote-heavy prompt that fit under `maxPromptArgBytes` can
    // still expand past CreateProcess's 32_767-char cap. Fail fast with
    // the same `AGENT_PROMPT_TOO_LARGE` shape so the SSE error path
    // doesn't have to special-case it.
    const cmdShimBudgetError = checkWindowsCmdShimCommandLineBudget(
      def,
      agentLaunch.launchPath ?? resolvedBin,
      args,
    );
    if (cmdShimBudgetError) {
      cleanupPromptFile();
      deps.design.runs.emit(
        run,
        'error',
        createSseErrorPayload(
          cmdShimBudgetError.code,
          cmdShimBudgetError.message,
          { retryable: false },
        ),
      );
      return finishStrategyAwarePhysicalRun('failed', 1, null);
    }

    // Companion guard for non-shim Windows installs (e.g. a cargo-built
    // `deepseek.exe` rather than the npm `.cmd` shim). Direct `.exe`
    // spawns skip the cmd.exe wrap above, but Node/libuv still composes
    // a CreateProcess `lpCommandLine` by walking each argv element
    // through `quote_cmd_arg`, which escapes every embedded `"` as `\"`
    // and doubles backslashes adjacent to quotes. A quote-heavy prompt
    // under `maxPromptArgBytes` can expand past the 32_767-char kernel
    // cap there too, so the cmd-shim early-return alone would let those
    // users hit a generic `spawn ENAMETOOLONG`.
    const directExeBudgetError = checkWindowsDirectExeCommandLineBudget(
      def,
      agentLaunch.launchPath ?? resolvedBin,
      args,
    );
    if (directExeBudgetError) {
      cleanupPromptFile();
      deps.design.runs.emit(
        run,
        'error',
        createSseErrorPayload(
          directExeBudgetError.code,
          directExeBudgetError.message,
          { retryable: false },
        ),
      );
      return finishStrategyAwarePhysicalRun('failed', 1, null);
    }

    let persistDeliveredAgentSessionState = () => {};
    if (runtimeResumesSessionById(def) && run.conversationId) {
      let persisted = false;
      // Narrowed once here: the closure below runs after the child exits.
      const resumeConversationId = run.conversationId;
      persistDeliveredAgentSessionState = () => {
        if (persisted) return;
        persisted = true;
        if (!getConversation(deps.db, resumeConversationId)) {
          console.warn(
            '[sessions] skipped delivered session persistence because the conversation is not persisted',
          );
          return;
        }
        // The id to persist for a create turn: capture-style adapters store the
        // session id the CLI minted and reported on the stream; specify-style
        // adapters store the daemon-minted id they passed to the CLI. A
        // capture-style run that never reported an id (CLI died before
        // `thread.started`) leaves nothing to resume — correct, the next turn
        // starts fresh and re-seeds the transcript.
        const createTurnSessionId = agentCapturesSessionId
          ? capturedSessionId
          : agentResumeCtx.newSessionId;
        if (!agentResumeCtx.isResuming && createTurnSessionId) {
          upsertAgentSession(deps.db, {
            conversationId: resumeConversationId,
            agentId: def.id,
            actorUserId: run.actorUserId ?? null,
            sessionId: createTurnSessionId,
            stablePromptHash: currentStableHash,
            stablePromptSections: currentStableSectionsJson,
            model: safeModel ?? null,
            cwd: agentSessionCwd,
            lastMessageId: run.assistantMessageId ?? null,
            lastInputTokens: observedInputTokensForSession(),
          });
          if (!agentCapturesSessionId) {
            run.nativeSessionRecovery = markNativeSessionCaptured({
              previous: run.nativeSessionRecovery,
              agentId: def.id,
              sessionId: createTurnSessionId,
              resumed: false,
            });
            publishNativeSessionRecoveryMetadata();
          }
          return;
        }
        if (agentResumeCtx.isResuming && agentResumeCtx.resumeSessionId) {
          // Advance the resume identity guard after a successful resume turn:
          // the conversation grew by this turn, so the cursor must move to the
          // new max position (otherwise the next turn sees `cursor + 4` and
          // falsely reseeds). model/cwd are unchanged (they matched on resume);
          // refresh the stable hash to what the session now holds.
          upsertAgentSession(deps.db, {
            conversationId: resumeConversationId,
            agentId: def.id,
            actorUserId: run.actorUserId ?? null,
            sessionId: agentResumeCtx.resumeSessionId,
            stablePromptHash: currentStableHash,
            stablePromptSections: currentStableSectionsJson,
            model: safeModel ?? null,
            cwd: agentSessionCwd,
            lastMessageId: run.assistantMessageId ?? null,
            lastInputTokens: observedInputTokensForSession(),
          });
          if (!agentCapturesSessionId) {
            run.nativeSessionRecovery = markNativeSessionCaptured({
              previous: run.nativeSessionRecovery,
              agentId: def.id,
              sessionId: agentResumeCtx.resumeSessionId,
              resumed: true,
            });
            publishNativeSessionRecoveryMetadata();
          }
        }
      };
    }

    // `runStartTimeMs` is consumed by the run-end artifact-manifest
    // reconciler (#2893 / #3110) to skip artifacts whose mtime predates
    // this run.
    const runStartTimeMs = Date.now();
    const firstOutputTimeoutMs =
      resolveChatRunFirstOutputTimeoutMs(def.firstOutputTimeoutMs);
    const artifactQuietPeriodMs = resolveChatRunArtifactQuietPeriodMs();
    // Grace before the inactivity watchdog escalates a stalled child from
    // SIGTERM to SIGKILL. Env-tunable like its OD_CHAT_RUN_* cancel-grace
    // siblings so the escalation path can be exercised deterministically.
    const inactivityKillGraceMs = (() => {
      const raw = Number(process.env.OD_CHAT_RUN_INACTIVITY_KILL_GRACE_MS);
      return Number.isFinite(raw) && raw > 0 ? raw : 3_000;
    })();
    let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
    let firstOutputTimer: ReturnType<typeof setTimeout> | null = null;
    let firstOutputSeen = false;
    let childStdoutSeen = false;
    let lastAgentEventPhase = 'spawn pending';
    let lastToolResultChars = 0;
    // Becomes true once any live-artifact create has been registered for
    // this run. Subsequent watchdog scheduling uses the shorter quiet
    // period, and a watchdog trip after this point is treated as
    // "agent finished the deliverable and went idle" rather than
    // "agent stalled with nothing to show" (issue #1451).
    let artifactRegistered = false;
    // Only daemon-initiated quiet-period termination should be treated
    // as `succeeded` in the close handler. A later unrelated SIGTERM /
    // SIGKILL (external `kill`, OOM, container shutdown) must keep its
    // existing `failed` classification even when `artifactRegistered`
    // is true — those signals don't mean the agent finished cleanly,
    // they just terminated the process. Set strictly inside
    // `failForInactivity`'s quiet-period branch.
    let artifactQuietShutdownRequested = false;
    // Set when the no-output inactivity watchdog routed this attempt through
    // the same-run retry finalizer AND that finalizer restarted the run on a
    // fresh child. The stalled child is then SIGTERM'd, so its later `close`
    // must NOT finalize the run a second time or unregister the new attempt's
    // event sink / run handle (both keyed by the shared runId). The close
    // handler bails early when this is true, revoking only this attempt's own
    // tool token.
    let watchdogRetryRestarted = false;
    const summarizeAgentEventForInactivity = (payload: any) => {
      const type = payload?.type ? String(payload.type) : 'unknown';
      if (type === 'tool_result') {
        const content = typeof payload.content === 'string' ? payload.content : '';
        lastToolResultChars = Math.max(lastToolResultChars, content.length);
        return `tool_result:${content.length} chars`;
      }
      if (type === 'tool_use') {
        const name = payload?.name ? String(payload.name) : 'unknown';
        return `tool_use:${name}`;
      }
      if (type === 'text_delta' || type === 'thinking_delta') {
        const text = typeof payload.delta === 'string'
          ? payload.delta
          : typeof payload.text === 'string'
            ? payload.text
            : '';
        return `${type}:${text.length} chars`;
      }
      if (type === 'status') {
        const label = payload?.label ? String(payload.label) : 'unknown';
        return `status:${label}`;
      }
      return type;
    };
    const clearInactivityWatchdog = () => {
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = null;
      }
    };
    const clearFirstOutputWatchdog = () => {
      if (firstOutputTimer) {
        clearTimeout(firstOutputTimer);
        firstOutputTimer = null;
      }
    };
    let forcedChildShutdownTimers: ReturnType<typeof setTimeout>[] = [];
    let acpAttemptTermination: Promise<{ quiescent: boolean } | null> | null = null;
    let acpCompletionShutdownRequested = false;
    const beginAcpAttemptTermination = (
      reason = 'acp_terminal',
      { gracefulWaitMs = 0, onChildSignal = undefined as (() => void) | undefined } = {},
    ) => {
      if (acpAttemptTermination) return acpAttemptTermination;
      acpAttemptTermination = deps.design.runs.terminateProcessTree(
        run,
        child,
        run.processGroupId,
        {
          gracefulWaitMs,
          termGraceMs: inactivityKillGraceMs,
          killGraceMs: inactivityKillGraceMs,
          reason,
          onChildSignal,
        },
      );
      return acpAttemptTermination;
    };
    const clearForcedChildShutdown = () => {
      for (const timer of forcedChildShutdownTimers) clearTimeout(timer);
      forcedChildShutdownTimers = [];
    };
    const scheduleForcedChildShutdown = () => {
      if (!child) return;
      clearForcedChildShutdown();
      // Capture THIS attempt's child and its process group. A same-run retry
      // can swap `run.child` to a fresh child within the grace window; these
      // timers must escalate the stalled child they were scheduled for, never
      // whatever now occupies `run.child` — otherwise the healthy retry gets
      // killed and this stalled child is left unreaped. See runs.ts
      // `signalChildProcess`.
      const targetChild = child;
      const targetProcessGroupId = run.processGroupId;
      forcedChildShutdownTimers = [
        setTimeout(() => {
          deps.design.runs.signalChildProcess(targetChild, targetProcessGroupId, 'SIGTERM');
        }, inactivityKillGraceMs),
        setTimeout(() => {
          deps.design.runs.signalChildProcess(targetChild, targetProcessGroupId, 'SIGKILL');
        }, inactivityKillGraceMs * 2),
      ];
    };
    const failForInactivity = (reason: 'inactivity' | 'first_output' = 'inactivity') => {
      if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) return;
      clearInactivityWatchdog();
      clearFirstOutputWatchdog();
      if (artifactRegistered) {
        // The deliverable already exists. The agent process is either
        // genuinely idle (claude-code's stream-json child sitting on an
        // open stdin) or wedged in post-write reasoning that never
        // emits stdout. Either way, finishing the run via the normal
        // child-exit path (status decision in child.on('close') below)
        // is safer than tearing it down with a failure banner — the
        // tool token, cancel state, and exit-code classification stay
        // owned by the existing lifecycle. SIGTERM the child and let
        // the close handler classify the run as succeeded (via the
        // artifactQuietShutdown branch). Mark this termination as
        // daemon-initiated so an unrelated later signal (external
        // kill, OOM) is NOT silently reclassified to `succeeded` —
        // only signals from this watchdog branch should be.
        artifactQuietShutdownRequested = true;
        if (acpSession?.abort) {
          beginAcpAttemptTermination(
            'acp_artifact_quiet_timeout',
            { gracefulWaitMs: 100 },
          );
          acpSession.abort();
        } else {
          if (child && !child.killed) deps.design.runs.signalChild(run, 'SIGTERM');
          scheduleForcedChildShutdown();
        }
        return;
      }
      let stallPayload = null;
      if (!stallPayload) {
        const timeoutMs =
          reason === 'first_output' ? firstOutputTimeoutMs : inactivityTimeoutMs;
        const timeoutDescription =
          reason === 'first_output'
            ? 'without emitting a first output'
            : 'without emitting any new output';
        const message =
          `Agent stalled ${timeoutDescription} for ${Math.round(timeoutMs / 1000)}s. ` +
          'The model or CLI likely hung while generating. ' +
          `Phase details: spawned agent ${userFacingAgentLabel(agentId, resolvedBin)}; stdout arrived: ${childStdoutSeen ? 'yes' : 'no'}; ` +
          `last agent event: ${lastAgentEventPhase}; largest tool result observed: ${lastToolResultChars} chars. ` +
          'Retry the turn, pick a different model, or start a new conversation if the prior context is very large.';
        stallPayload = createSseErrorPayload('AGENT_EXECUTION_FAILED', message, { retryable: true });
      }
      run.terminalTrigger = reason === 'first_output'
        ? 'first_output_deadline'
        : 'inactivity_watchdog';
      send('error', stallPayload);
      if (acpSession?.abort) {
        beginAcpAttemptTermination(
          `acp_${reason}_timeout`,
          { gracefulWaitMs: 100 },
        );
        acpSession.abort();
      }
      // A silent first-token hang is one of the safe transient failure shapes
      // this run is allowed to recover: classifyRunFailure maps the stall text
      // to a retryable `timeout` at `first_token_wait`, and decideSafeRunRetry
      // permits the same-run retry when no output/tools/artifacts were seen.
      // Route through the shared finalizer (after surfacing stallPayload) so
      // the watchdog path gets the same run_retry_attempted/run_retry_finished
      // telemetry as child close/error — not a bare terminal failure.
      const retried = finishWithRetryDecision('failed', 1, null);
      if (retried) {
        watchdogRetryRestarted = true;
      }
      if (!acpSession?.abort) {
        if (child && !child.killed) deps.design.runs.signalChild(run, 'SIGTERM');
        scheduleForcedChildShutdown();
      }
    };
    const armFirstOutputWatchdog = () => {
      if (firstOutputSeen || firstOutputTimer || firstOutputTimeoutMs <= 0) return;
      firstOutputTimer = setTimeout(
        () => failForInactivity('first_output'),
        firstOutputTimeoutMs,
      );
      firstOutputTimer.unref?.();
    };
    const noteFirstOutputEvent = (payload: any) => {
      const type = payload?.type ? String(payload.type) : '';
      const statusLabel =
        type === 'status' && payload?.label ? String(payload.label) : '';
      const isAcpToolActivity =
        statusLabel === 'tool_call' || statusLabel === 'tool_call_update';
      if (
        type !== 'text_delta' &&
        type !== 'thinking_delta' &&
        type !== 'tool_use' &&
        type !== 'tool_result' &&
        type !== 'artifact' &&
        !isAcpToolActivity
      ) {
        return;
      }
      firstOutputSeen = true;
      clearFirstOutputWatchdog();
    };
    const activeInactivityTimeoutMs = () =>
      resolveActiveInactivityTimeoutMs({
        inactivityTimeoutMs,
        artifactQuietPeriodMs,
        artifactRegistered,
      });
    /**
     * The progress clock (`run.lastAgentActivityAt` → `last_progress_age_ms`)
     * stops at the moment the daemon gives up on this attempt.
     *
     * After a terminal verdict the agent is no longer making progress toward
     * the user's task; whatever it emits next is a reaction to our teardown —
     * a shutdown line on stderr, a late diagnostic promoted from that stderr,
     * the bridge's own flushed bookkeeping. Letting any of it re-stamp the
     * clock is what makes a run that sat silent for the whole timeout window
     * report an age of a few hundred milliseconds, which is exactly the reading
     * that can send incident triage after the wrong window.
     *
     * Scoped to the attempt, not the run: a retry (or the resume-failed reseed)
     * builds a fresh `startChatRun` closure, so the next attempt starts with an
     * unfrozen clock and measures its own silence.
     */
    let progressClockFrozen = false;
    const freezeProgressClock = () => {
      progressClockFrozen = true;
    };
    /**
     * The ACP bridge has reached a terminal verdict for this attempt. Hand the
     * attempt over to the close handler under THAT verdict while the
     * generation-bound process-tree terminator owns teardown.
     *
     * Retiring the outer chat inactivity watchdog is the point. Without that
     * ownership transfer, a child that lingers past the ceiling lets
     * `failForInactivity` overwrite `terminal_trigger` with
     * `inactivity_watchdog` and emit a second failure.
     *
     * The terminator captures this attempt's child and process group, waits for
     * quiescence, and escalates without ever consulting a retry's replacement
     * `run.child`.
     */
    const retireAttemptOnAcpVerdict = () => {
      freezeProgressClock();
      clearInactivityWatchdog();
      beginAcpAttemptTermination('acp_verdict');
    };
    const noteAgentActivity = () => {
      // Once this attempt has a terminal verdict, nothing the child says may
      // restart any of its clocks — not the progress timestamp, and not the
      // inactivity watchdog. Bailing here rather than only skipping the
      // timestamp is load-bearing: the raw `child.stderr` handler routes every
      // late byte through this helper, so a child that logs while ignoring
      // SIGTERM would otherwise re-arm the very watchdog
      // `retireAttemptOnAcpVerdict` just cleared, and that timer firing before
      // forced shutdown reaps the child terminalizes the run a second time
      // under `inactivity_watchdog`. The token TTL is moot for the same reason:
      // this attempt is over, and a retry builds a fresh closure.
      if (progressClockFrozen) return;
      // E-lite: stamp the last-activity clock BEFORE the disabled-watchdog bail
      // so `last_progress_age_ms` is recorded even when the watchdog is off.
      run.lastAgentActivityAt = Date.now();
      if (toolTokenGrant) {
        toolTokenRegistry.refreshToken(toolTokenGrant.token, { ttlMs: toolTokenTtlMs });
      }
      const delay = activeInactivityTimeoutMs();
      if (delay <= 0) return;
      clearInactivityWatchdog();
      inactivityTimer = setTimeout(failForInactivity, delay);
      inactivityTimer.unref?.();
    };
    const noteArtifactRegistered = () => {
      if (artifactRegistered) return;
      artifactRegistered = true;
      firstOutputSeen = true;
      clearFirstOutputWatchdog();
      // Switch the watchdog to the shorter quiet-period window
      // immediately so we don't have to wait for the next agent event
      // before the new ceiling takes effect. Call unconditionally:
      // an earlier `if (inactivityTimer)` gate left the run in limbo
      // when `OD_CHAT_RUN_INACTIVITY_TIMEOUT_MS=0` but
      // `OD_CHAT_RUN_ARTIFACT_QUIET_PERIOD_MS>0` — noteAgentActivity()
      // had returned early at run start (pre-artifact delay = 0,
      // no timer set), so the guard then skipped the re-arm and the
      // newly-positive quiet-period delay never armed a timer at all.
      // `noteAgentActivity` itself is the one that decides whether to
      // schedule (it bails when the active delay is 0), so leaving the
      // decision there keeps the behavior coherent across all four
      // combinations of pre / quiet timeouts.
      noteAgentActivity();
    };
    const unregisterChatAgentEventSink = () => {
      const sinkRunId = toolTokenGrant?.runId ?? runId;
      deps.activeChatAgentEventSinks.delete(sinkRunId);
      deps.activeChatRunHandles.delete(sinkRunId);
    };
    if (toolTokenGrant?.runId) {
      deps.activeChatAgentEventSinks.set(toolTokenGrant.runId, (payload: any) => {
        lastAgentEventPhase = summarizeAgentEventForInactivity(payload);
        noteAgentActivity();
        noteFirstOutputEvent(payload);
        send('agent', payload);
      });
      deps.activeChatRunHandles.set(toolTokenGrant.runId, { noteArtifactRegistered });
    }
    // If detection can't find the binary, surface a friendly SSE error
    // pointing at /api/agents instead of silently falling back to
    // spawn(def.bin) — that fallback re-introduces the exact ENOENT symptom
    // from issue #10.
    if (!resolvedBin || !agentLaunch.launchPath) {
      cleanupPromptFile();
      revokeToolToken('child_exit');
      unregisterChatAgentEventSink();
      send('error', createSseErrorPayload(
        'AGENT_UNAVAILABLE',
        `Agent "${def.name}" (\`${def.bin}\`) is not installed or not on PATH. ` +
          'Install it and refresh the agent list (GET /api/agents) before retrying.',
        { retryable: true },
      ));
      return finishStrategyAwarePhysicalRun('failed', 1, null);
    }
    const browserUseRuntimeEnv = run.browserUse
      ? {
          OD_BROWSER_USE_REQUESTED: run.browserUse.requested ? '1' : '0',
          OD_BROWSER_USE_AVAILABLE: run.browserUse.available ? '1' : '0',
          ...(run.browserUse.reason ? { OD_BROWSER_USE_UNAVAILABLE_REASON: run.browserUse.reason } : {}),
          OD_BROWSER_USE_REGISTRY_PATH: run.browserUse.diagnostics?.registryPath ?? '',
        }
      : {};
    const configuredAgentSpawnEnv = deps.createDaemonDataDirConfiguredAgentEnv(configuredAgentEnv);
    const agentSpawnEnv = spawnEnvForAgent(
      def.id,
      {
        ...deps.createAgentRuntimeEnv(process.env, deps.daemonUrl, toolTokenGrant, deps.OD_NODE_BIN, deps.inheritedEnvironment),
        ...(def.env || {}),
        ...browserUseRuntimeEnv,
      },
      configuredAgentSpawnEnv,
      undefined,
      { resolvedBin: agentLaunch.selectedPath },
    );
    // Narrowed once: the GitLab facts are read inside the IIFE below.
    const projectMetadataForToolEnv = projectRecord?.metadata;
    const odMediaEnv = deps.createOpenDesignToolEnv({
      daemonUrl: deps.daemonUrl,
      projectDir: cwd,
      projectId: typeof projectId === 'string' ? projectId : null,
      workspaceScope: run.workspaceScope,
      gitlab: isGitLabBacked(projectMetadataForToolEnv)
        ? (() => {
            const g = projectMetadataForToolEnv.gitlab;
            let branch: string | null = null;
            try { branch = run.actor?.gitlab ? ownBranchFor(run.actor).ref.slice('refs/heads/'.length) : null; } catch { branch = null; }
            return { pathWithNamespace: g.pathWithNamespace, defaultBranch: g.defaultBranch, branch, pagesUrl: branch ? pagesUrlForRef(g.pagesUrl ?? null, branch) : null };
          })()
        : null,
    });
    if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) {
      cleanupPromptFile();
      revokeToolToken('child_exit');
      unregisterChatAgentEventSink();
      cleanupOdNextRunInputProjection();
      return;
    }

    run.status = 'running';
    run.updatedAt = Date.now();
    markAssistantMessageRunning(deps.db, run);
    send('start', {
      runId,
      agentId,
      bin: userFacingAgentLabel(agentId, resolvedBin),
      streamFormat: def.streamFormat ?? 'plain',
      projectId: typeof projectId === 'string' ? projectId : null,
      cwd,
      model: safeModel,
      reasoning: safeReasoning,
      serviceTier: safeServiceTier,
      toolTokenExpiresAt: toolTokenGrant?.expiresAt ?? null,
    });
    /*
     * This turn's done key, published BEFORE the child is spawned.
     *
     * Ordering is the whole contract: the chat client only honours a
     * `<od-done key="…"/>` marker whose key matches the one it has already
     * seen for this turn, so the key event must land ahead of the first
     * `text_delta` on both the live stream and the persisted event list. It is
     * emitted as a normal agent event so it rides the same path as everything
     * else — persisted into the assistant message and replayed on reconnect —
     * rather than needing a message column of its own.
     */
    if (typeof run.doneKey === 'string' && run.doneKey) {
      send('agent', { type: 'done_key', key: run.doneKey });
    }
    // #29 (b): the user asked for the Design Harness and this run takes the
    // ordinary flow instead. Said once per run, on the run's own stream (the
    // execution record renders it from the persisted event) and as a run
    // diagnostic — never silently.
    if (
      run.strategyRolloutDecision?.requestedMode === 'active'
      && run.strategyRolloutDecision.effectiveMode !== 'active'
      && !run.odNextFallbackReported
    ) {
      const family = odNextFallbackFamily(run.strategyRolloutDecision.primaryReasonCode);
      if (family) {
        run.odNextFallbackReported = true;
        const payload = {
          reason: run.strategyRolloutDecision.primaryReasonCode,
          family,
          ...(run.odNextPrestartFailure ? { detail: run.odNextPrestartFailure } : {}),
        };
        send('agent', { type: 'diagnostic', name: OD_NEXT_FALLBACK_DIAGNOSTIC, source: 'daemon-run-start', ...payload });
        deps.design.runs.emit(run, 'diagnostic', { type: OD_NEXT_FALLBACK_DIAGNOSTIC, ...payload });
      }
    }
    noteAgentActivity();

    // stdout and stderr are always piped (`stdio: [stdinMode, 'pipe', 'pipe']` at spawn).
    let child: ChildProcess & { stdout: Readable; stderr: Readable };
    let acpSession: AttemptAgentSession | null = null;
    let writePromptToChildStdin = false;
    let promptDeliveredAtSpawn = false;
    let spawnedAgentEnv: NodeJS.ProcessEnv | null = null;
    let codexCleanupInvocation: CodexCleanupInvocation | null = null;
    let completeCodexEvidenceCollection = () => {};
    const codexEvidenceCollected = def.id === 'codex'
      ? new Promise<void>((resolve) => { completeCodexEvidenceCollection = resolve; })
      : undefined;
    // The stream handler is block-scoped to its parser branch, but the OpenCode
    // post-run child export runs in the shared close handler below — after the
    // stream that produced the candidates is gone.
    let jsonEventStreamHandler: ReturnType<typeof createJsonEventStreamHandler> | null = null;
    let agentStdoutTail = '';
    let agentStderrTail = '';
    const emitVisibleAgentStderr = (chunk: unknown) => {
      const visibleChunk = String(chunk ?? '');
      if (!visibleChunk) return;
      agentStderrTail = `${agentStderrTail}${visibleChunk}`.slice(-2000);
      send('stderr', { chunk: visibleChunk });
    };
    const flushVisibleAgentStderr = () => {};
    try {
      // Prompt delivery via stdin is now the universal default. This bypasses
      // both the cmd.exe 8KB limit and the CreateProcess 32KB limit.
      const stdinMode =
        def.promptViaStdin ||
        def.streamFormat === CODEX_APP_SERVER_STREAM_FORMAT
          ? 'pipe'
          : 'ignore';
      const env = applyAgentLaunchEnv({
        ...agentSpawnEnv,
        ...(mmdRouteLaunchEnv || {}),
        ...odMediaEnv,
        // Daemon-owned resolver for task-input: references. Keep this last so
        // configured/BYOK/runtime env cannot redirect the Agent from the
        // verified Run projection back to mutable or canonical bytes.
        ...(odNextTaskInputSnapshot
          ? { OD_TASK_INPUT_DIR: sp(odNextTaskInputSnapshot.projectionDir) }
          : {}),
      }, agentLaunch);
      // Version detection and plugin staging above can yield while a cancel
      // request arrives. Never spawn a child after that cancellation.
      if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) {
        cleanupPromptFile();
        revokeToolToken('child_exit');
        unregisterChatAgentEventSink();
        cleanupOdNextRunInputProjection();
        return;
      }
      spawnedAgentEnv = env;
      const invocation = createCommandInvocation({
        command: agentLaunch.launchPath,
        args,
        env,
      });
      if (def.streamFormat === CODEX_APP_SERVER_STREAM_FORMAT) {
        codexCleanupInvocation = {
          command: invocation.command, args: [...invocation.args], env: { ...env }, cwd: effectiveCwd,
          ...(invocation.windowsVerbatimArguments !== undefined
            ? { windowsVerbatimArguments: invocation.windowsVerbatimArguments } : {}),
          // Native process cleanup retains the upstream Windows tree proof.
          // UID/Pod cleanup must stay in the original actor's subject.
          ...(deps.executionIsolation.kind === 'process' ? {} : {
            execution: (() => {
              const cleanupId = `${run.id}-codex-cleanup-${randomUUID()}`;
              let cleanupSpawn: ReturnType<ExecutionIsolation['spawn']> | null = null;
              return {
                spawn: () => {
                  cleanupSpawn = deps.executionIsolation.spawn(isolationHandle, invocation, {
                    runId: cleanupId, attempt: 0, env, cwd: effectiveCwd,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
                  });
                  return cleanupSpawn.child;
                },
                terminate: async () => {
                  if (!cleanupSpawn) return true;
                  await deps.executionIsolation.signal(cleanupSpawn.ownership, 'SIGKILL');
                  const quiescent = await deps.executionIsolation.waitForExit(cleanupSpawn.ownership, 500);
                  if (quiescent) await deps.executionIsolation.release(isolationHandle, cleanupId);
                  return quiescent;
                },
              };
            })(),
          }),
        };
      }
      lifecycle.mark('launch_preflight_end');
      lifecycle.mark('process_spawn_start');
      if (isIntentResolution) {
        if (run.cancelRequested || deps.design.runs.isTerminal(run.status)) {
          cleanupPromptFile();
          revokeToolToken('child_exit');
          unregisterChatAgentEventSink();
          cleanupOdNextRunInputProjection();
          return;
        }
        // `isIntentResolution` is computed from a present `strategyTaskAtStart`.
        startIntentResolution(deps.db, strategyTaskAtStart!.taskExecutionId, run.id);
      }
      // F13c S8 — the ONE agent spawn path. `env` and `cwd` are host-side;
      // the isolation implementation applies `mapEnv`/`mapPath` itself and
      // returns the env the child actually received plus an opaque ownership
      // token that every later signal decodes (`runs.ts`).
      const spawned = deps.executionIsolation.spawn(isolationHandle, invocation, {
        runId: run.id,
        attempt: run.retryAttemptCount ?? 0,
        env,
        cwd: effectiveCwd,
        stdio: [stdinMode, 'pipe', 'pipe'],
        ...(stdinMode === 'pipe' && runtimeReadsPlainTextPromptFromStdin(def) ? { stdinPrompt: composed } : {}),
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        lifecycle,
      });
      promptDeliveredAtSpawn = spawned.promptDeliveredAtSpawn === true;
      lifecycle.mark('process_spawned');
      child = spawned.child as typeof child;
      spawnedAgentEnv = spawned.subjectEnv;
      run.child = child;
      run.childPid = typeof child.pid === 'number' ? child.pid : null;
      run.processGroupId = encodeOwnership(spawned.ownership);
      run.isolationHandle = isolationHandle;
      if (
        (def.promptViaStdin || def.streamFormat === CODEX_APP_SERVER_STREAM_FORMAT) &&
        child.stdin
      ) {
        // EPIPE from a fast-exiting CLI (bad auth, missing model, exit on
        // launch) would otherwise surface as an unhandled stream error and
        // crash the daemon. Swallow it — the regular exit/close handlers
        // below already route the underlying failure to SSE via stderr.
        child.stdin.on('error', (err: NodeJS.ErrnoException) => {
          // EPIPE = Unix broken-pipe when child closes its stdin read end
          // early. 'write EOF' (err.code 'EOF') = Windows equivalent of
          // the same condition via UV_EOF. Both mean the child exited before
          // reading stdin — the process exit/close handlers already route
          // the underlying failure to SSE via stderr, so swallow these here.
          if (err.code !== 'EPIPE' && err.code !== 'EOF' && err.message !== 'write EOF') {
            send(
              'error',
              createSseErrorPayload(
                'AGENT_EXECUTION_FAILED',
                `stdin: ${err.message}`,
              ),
            );
          }
        });
        // The app-server transport owns its own stdin writes (JSON-RPC
        // frames); only the plain stdin-prompt adapters hand the composed
        // prompt over on this channel — and a prompt already delivered as the
        // child's file-backed stdin at spawn must never be written twice.
        writePromptToChildStdin = def.promptViaStdin === true && !promptDeliveredAtSpawn;
      }
    } catch (err) {
      cleanupPromptFile();
      revokeToolToken('child_exit');
      unregisterChatAgentEventSink();
      send('error', createSseErrorPayload(
        'AGENT_EXECUTION_FAILED',
        `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
      ));
      finishStrategyAwarePhysicalRun('failed', 1, null);
      return;
    }

    let designPromptDelivered = false;
    const deliverPromptToChild = () => {
      if (!designPromptDelivered && writePromptToChildStdin && child.stdin) {
        designPromptDelivered = true;
        const promptInputFormat = def.promptInputFormat ?? 'text';
        lifecycle.mark('model_call_start');
        lifecycle.mark('stdin_write_start');
        const markStdinWriteEnd = (err?: Error | null) => {
          if (err) return;
          lifecycle.mark('stdin_write_end');
        };
        if (promptInputFormat === 'stream-json') {
          // Wrap the prompt as an Anthropic user message and write it as one
          // JSONL line. Do NOT close stdin: claude-code keeps reading further
          // messages until EOF, which is what lets the daemon stream more user
          // messages into the same turn. The stdin is closed on a clean terminal
          // turn (see applyClaudeStreamJsonRunBookkeeping) or when the child
          // exits (run terminates, user cancels).
          //
          // Shared encoder with B11 steering (`run-steering.ts`): a mid-turn
          // frame the model does not recognise fails invisibly, so the opening
          // prompt and the steering write must never drift apart.
          const userMessage = encodeStreamJsonUserMessage(composed);
          try {
            // E-lite: `write` returns false when the chunk was buffered because the
            // OS pipe is full (the child isn't draining stdin) — the corroborating
            // signal for a `stdin_write`-phase inactivity stall.
            const accepted = child.stdin.write(userMessage, 'utf8', markStdinWriteEnd);
            run.stdinBackpressure = accepted === false;
          } catch (err: any) {
            // Swallow EPIPE here for the same reason as the listener above —
            // a fast-exiting child has already routed its failure through
            // stderr / exit handlers.
            if (err && err.code !== 'EPIPE') throw err;
          }
          run.stdinOpen = true;
        } else {
          throw new Error('Plain-text prompt must be delivered as complete file-backed stdin at isolated spawn.');
        }
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    // Reset the inactivity watchdog on every raw stdout byte so that
    // structured adapters that buffer partial lines (Codex item.completed,
    // pi-rpc session/prompt, ACP agent messages) and models that spend a
    // long time in non-streamed reasoning still keep the run alive.
    child.stdout.on('data', (chunk) => {
      childStdoutSeen = true;
      noteAgentActivity();
      agentStdoutTail = `${agentStdoutTail}${chunk}`.slice(-2000);
    });

    // ---- Memory: assistant-reply capture for LLM extraction --------------
    // Hand the extractor the guarded, rendered reply (`memoryReplyText`, fed
    // through `send()` from either the `agent` text_delta or the `stdout`
    // channel), NOT the child's raw stdout. For stream-json agents (Claude Code)
    // raw stdout is JSONL transport — system:init, stream_event thinking deltas,
    // hook_started/hook_response frames — none of which is the reply; mining it
    // produced empty extractions that, near-identical across a build's re-fires,
    // caused the same turn to be re-analyzed dozens of times.
    child.on('close', () => {
      if (!runMemoryDataDir) return;
      const userMsg = typeof message === 'string' ? message : '';
      // Forward the chat agent id so memory-llm.pickProvider can
      // constrain its auto-pick to the chat protocol's family — keeps
      // a Claude Code (anthropic) chat from triggering OpenAI/gpt-4o-
      // mini extraction in the background just because the user has
      // an OpenAI key parked in media-config.
      //
      // Normalize the run-scoped BYOK provider shape for the memory extractor.
      // The raw secret never enters the persisted run body; it is held only by
      // this run closure while the child is alive.
      const memoryChatProvider: {
        provider?: string | undefined;
        apiKey?: string | undefined;
        baseUrl?: string | undefined;
        apiVersion?: string | undefined;
        model?: string | undefined;
        requiresApiKey?: boolean | undefined;
      } | null = !deps.multiUser && byokProvider
        ? {
            provider: (byokProvider as { protocol?: string }).protocol ?? undefined,
            apiKey: (byokProvider as { apiKey?: string }).apiKey,
            baseUrl: (byokProvider as { baseUrl?: string }).baseUrl,
            apiVersion: (byokProvider as { apiVersion?: string }).apiVersion,
            model: typeof safeModel === 'string' ? safeModel : undefined,
            requiresApiKey: (byokProvider as { requiresApiKey?: boolean }).requiresApiKey,
          }
        : null;
      const memoryOptions = {
        projectRoot: deps.PROJECT_ROOT,
        chatAgentId: typeof agentId === 'string' ? agentId : null,
        chatModel: typeof safeModel === 'string' ? safeModel : null,
        // Local mode keeps its provider snapshot. Native extraction seals
        // the saved profile under the original run actor.
        chatProvider: memoryChatProvider,
        ...(memoryByokProfileRef ? {
          byokProfileId: memoryByokProfileRef.id,
        } : {}),
        // Scope the extractor's duplicate-turn de-dup to this conversation, so a
        // re-fired turn collapses but an identical (message, reply) in another
        // conversation is still examined.
        conversationId: run.conversationId ?? null,
        // F11c §7.2: the extractor's local-CLI spawn takes this run's actor
        // through the same credential seam (`purpose: 'memory'`).
        actor: runMemoryActor,
        runId: run.id,
        credentials: deps.runCredentials,
        // F13a §3 #10: the user's own hub media keys through the ONE seam,
        // reporting `media_credential_source` on this run (§4.4).
        mediaCredentials: deps.mediaCredentialsForRun(run),
        multiUser: deps.multiUser,
        // F13c S10: the extractor's local-CLI child runs inside this run's
        // execution-isolation subject, signalled through the same layer.
        spawnAgent: (memoryInvocation: any, memoryOpts: any) => {
          const memorySpawn = deps.executionIsolation.spawn(isolationHandle, memoryInvocation, {
            runId: `${run.id}-memory`,
            attempt: 0,
            env: memoryOpts.env,
            cwd: memoryOpts.cwd,
            stdio: memoryOpts.stdio,
            windowsVerbatimArguments: memoryInvocation.windowsVerbatimArguments,
          });
          memorySpawn.child.once('close', () => {
            void deps.executionIsolation.release(isolationHandle, `${run.id}-memory`).catch(() => {});
          });
          return {
            child: memorySpawn.child,
            terminate: async (signal: NodeJS.Signals) => {
              if (!(await deps.executionIsolation.signal(memorySpawn.ownership, signal))) {
                try { memorySpawn.child.kill(signal); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ /* already gone */ }
              }
            },
          };
        },
      };
      void import('../memory-llm.js')
        .then(({ extractWithLLM, distillAnnotationsToMemory }) => {
          // Read the reply HERE, in the post-import microtask, not in the
          // synchronous close handler: the Claude stream flush is a later
          // 'close' listener, so deferring the read lets flush() emit the reply's
          // final buffered frame first and a reply that ends without a trailing
          // newline isn't truncated.
          const captured = memoryReplyText;
          const generalPass = extractWithLLM(
            runMemoryDataDir,
            {
              userMessage: userMsg,
              assistantMessage: captured,
            },
            memoryOptions,
          );
          // Auto-distill any inline preview feedback (comments / highlights /
          // drawn marks) from this turn into durable feedback + rule memory.
          // This closes the "interaction → memory" loop automatically: the
          // agent no longer has to propose a rule and the user no longer has
          // to click Keep — a review turn that carried annotations mines
          // itself in the background and writes straight to the store.
          const annotationPass =
            safeCommentAttachments.length > 0
              ? distillAnnotationsToMemory(
                  runMemoryDataDir,
                  {
                    annotations: safeCommentAttachments,
                    userMessage: userMsg,
                    assistantMessage: captured,
                  },
                  memoryOptions,
                )
              : Promise.resolve([]);
          return Promise.allSettled([generalPass, annotationPass]);
        })
        .catch((err) => {
          if (deps.multiUser) console.warn('[memory] MEMORY_POST_EXTRACTION_FAILED');
          else console.warn('[memory-llm] background failed', err);
        });
    });

    // Critique Theater branch (M0 dark launch, default disabled).
    // Only plain-stream adapters are routed through runOrchestrator in v1.
    // Adapters that emit structured wrappers (claude-stream-json,
    // qoder-stream-json, copilot-stream-json, json-event-stream,
    // acp-json-rpc, pi-rpc) fall
    // through to the legacy single-pass code path below with a one-time
    // stderr warning so the parser never sees wrapper bytes. Per-format
    // decoding into the orchestrator is a v2 concern.
    //
    // Use critiqueShouldRun (computed in the prompt builder) instead of
    // just the env var or the rollout resolver so the orchestrator gate
    // is in lockstep with the panel addendum. Media surfaces and runs
    // missing brand/skill context never get the panel prompt, so they
    // must also skip the orchestrator and fall through to legacy
    // generation; otherwise the parser waits for <CRITIQUE_RUN> tags
    // the model was never told to emit.
    if (critiqueShouldRun) {
      const adapterStreamFormat: string = def.streamFormat ?? 'plain';
      if (adapterStreamFormat !== 'plain') {
        if (!deps.critiqueWarnedAdapters.has(adapterStreamFormat)) {
          deps.critiqueWarnedAdapters.add(adapterStreamFormat);
          console.warn(`[critique] adapter format=${adapterStreamFormat} is not plain-stream; skipping orchestrator and falling through to legacy generation`);
        }
      } else {
        const critiqueRunId = run.id;
        // Per-run artifact directory keeps concurrent or sequential runs in the
        // same project from overwriting each other's transcript or final HTML.
        // Spec: artifacts/<projectId>/<runId>/transcript.ndjson(.gz).
        const critiqueProjectKey = typeof projectId === 'string' && projectId ? projectId : critiqueRunId;
        const critiqueArtifactDir = path.join(deps.CRITIQUE_ARTIFACTS_DIR, critiqueProjectKey, critiqueRunId);
        const stdoutIterable = (async function* () {
          for await (const chunk of child.stdout) yield String(chunk);
        })();
        // Forward each CritiqueSseEvent on its own contract-defined channel
        // (critique.run_started, critique.ship, critique.failed, ...) rather
        // than wrapping the frame inside the legacy 'agent' channel. Clients
        // that subscribe to the new event names see them directly with the
        // contract payload as event.data.
        //
        // Critique events go to TWO sinks (codex P1 on PR #1338):
        //
        //   1. `design.runs.emit(...)` via `send(...)`, which fans out on
        //      `/api/runs/:runId/events`. Existing transport, unchanged.
        //   2. The per-project event-sinks map, which fans out on
        //      `/api/projects/:projectId/events`. This is the transport the
        //      web `CritiqueTheaterMount` actually subscribes to (the mount
        //      is project-scoped, not run-scoped, because it lives at the
        //      project workspace level and follows the user across runs).
        //      Without this second sink the mount sees no frames in
        //      production and only the e2e tests' stubbed routes deliver
        //      anything to the reducer.
        //
        // The project-events route emits via `sse.send(payload.type,
        // payload)`, so we pack the SSE channel name onto `payload.type`
        // and let the sink push the right channel name. The web's
        // `sseToPanelEvent` overwrites `type` from the channel name on the
        // way back into a PanelEvent, so this round-trip stays correct.
        const critiqueProjectIdForBus =
          typeof projectId === 'string' && projectId ? projectId : null;
        const critiqueBus = {
          emit: (e: any) => {
            // Two transports for every critique event: the run-scoped
            // SSE send back to the originating chat run, plus the
            // project-scoped fan-out so the Theater mount (subscribed
            // to /api/projects/:id/events) sees it too. Route the
            // project fan-out through emitProjectEvent so empty-sink
            // cleanup and any future broadcast policy (rate limiting,
            // schema validation, telemetry) apply uniformly across
            // every project emitter (PerishCode P3 on PR #1338).
            send(e.event, e.data);
            if (critiqueProjectIdForBus) {
              deps.emitProjectEvent(critiqueProjectIdForBus, { ...e.data, type: e.event });
            }
          },
        };

        // Register this run with the in-process registry so the interrupt
        // endpoint can cascade an AbortController to the orchestrator. The
        // register call must run BEFORE runOrchestrator is invoked, so a
        // request that arrives between spawn and orchestrator-start cannot
        // miss a runId that already has a live child process.
        const critiqueAbort = new AbortController();
        deps.critiqueRunRegistry.register({
          runId: critiqueRunId,
          projectId: critiqueProjectKey,
          abort: critiqueAbort,
          startedAt: Date.now(),
        });

        // Stderr forwarding and child.on('error') must be wired BEFORE the
        // orchestrator awaits stdout. Otherwise a CLI that floods stderr can
        // fill the OS pipe and deadlock the run until the total timeout, and
        // an early child error fired before the orchestrator returns has no
        // listener. Both registrations are idempotent and the run lifecycle
        // is owned solely by the orchestrator's awaited result below.
        child.stderr.on('data', (chunk) => {
          noteAgentActivity();
          emitVisibleAgentStderr(chunk);
        });
        child.on('error', (err) => {
          flushVisibleAgentStderr();
          send('error', createSseErrorPayload('AGENT_EXECUTION_FAILED', err.message));
        });

        // Wrap the child's close event so the orchestrator can race child
        // exit against parser completion, abort, and timeouts in one awaited
        // flow. Without this the orchestrator can't tell a non-zero exit
        // apart from a clean ship and may misclassify failures.
        const childExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          child.once('close', (code, signal) => {
            flushVisibleAgentStderr();
            resolve({ code, signal });
          });
        });
        try {
          const orchestration = runOrchestrator({
            runId: critiqueRunId,
            projectId: typeof projectId === 'string' ? projectId : '',
            conversationId: typeof conversationId === 'string' ? conversationId : null,
            artifactId: critiqueRunId,
            artifactDir: critiqueArtifactDir,
            adapter: typeof agentId === 'string' ? agentId : 'unknown',
            // startChatRun resolves this once after loading the project:
            // request-level skill first, persisted project skill second.
            skill: typeof effectiveRunSkillId === 'string' && effectiveRunSkillId
              ? effectiveRunSkillId
              : undefined,
            cfg: deps.critiqueCfg,
            db: deps.db,
            bus: critiqueBus,
            stdout: stdoutIterable,
            child,
            childExitPromise,
            signal: critiqueAbort.signal,
            validateArtifact: async () => ({
              allowed: await passDesignCompletionGate() && !pendingStrategyContinuation,
              reason: 'Critique artifact deliverable validation failed.',
            }),
          });
          deliverPromptToChild();
          const orchestratorResult = await orchestration;
          // Map the critique terminal status to the chat run lifecycle.
          // 'shipped' and 'below_threshold' both ran to a ship decision and
          // finalize as 'succeeded'; every other status (timed_out,
          // interrupted, degraded, failed, legacy) is a failure path so the
          // run reflects the real outcome instead of a misleading success.
          const succeeded = orchestratorResult.status === 'shipped'
            || orchestratorResult.status === 'below_threshold';
          if (run.cancelRequested) {
            finishStrategyAwarePhysicalRun('canceled', 1, null);
          } else if (pendingStrategyContinuation) {
            finishRun('succeeded', 0, null);
            startPendingContinuation();
          } else if (succeeded) {
            if (await passDesignCompletionGate()) finishRun('succeeded', 0, null);
          } else {
            finishStrategyAwarePhysicalRun('failed', 1, null);
          }
        } catch (err) {
          flushVisibleAgentStderr();
          send('error', createSseErrorPayload('AGENT_EXECUTION_FAILED', err instanceof Error ? err.message : String(err)));
          finishStrategyAwarePhysicalRun('failed', 1, null);
        } finally {
          deps.critiqueRunRegistry.unregister(critiqueProjectKey, critiqueRunId);
        }
        return;
      }
    }

    // Structured streams (Claude Code) go through a line-delimited JSON
    // parser that turns stream_event objects into UI-friendly events. For
    // plain streams (most other CLIs) we forward raw chunks unchanged so
    // the browser can append them to the assistant's text buffer.
    let agentStreamError: string | null = null;
    // Preserve whether a latched error predates a later cancel request. The
    // close handler runs after cancel() has already flipped cancelRequested,
    // so consulting only the current flag loses the ordering of those events.
    let agentStreamErrorObservedBeforeCancellation = false;
    let acpFatalErrorObservedBeforeCancellation = false;
    run.runtimeFailureObservedBeforeCancellation = false;
    // Holds buffered plain-text stdout chunks for agents (currently
    // antigravity) where we need to inspect the full output at close
    // time before deciding whether to forward it. The auth-prompt guard
    // in the close handler suppresses the buffer when the output is an
    // OAuth prompt; otherwise the flush below sends the chunks in order.
    const plaintextStdoutBuffer: Array<{ text: string; receivedAt: number }> = [];
    // Arrival time of the first buffered plain-text stdout chunk
    // (antigravity). First-token timing is stamped from this value only
    // when the buffer is actually flushed to the client at close time. If
    // the auth-prompt guard suppresses the buffer (the OAuth login URL is
    // printed to stdout), no token ever reaches the user, so TTFT must not
    // be recorded for that failure mode. See PR #3412.
    let firstBufferedStdoutAt: number | null = null;
    // Tracks whether any stream the run is using actually emitted user-
    // visible content or a deliverable. Only the streams routed through
    // `sendAgentEvent` contribute to this flag; ACP sessions and plain stdout
    // streams are covered by their own success/failure paths and the
    // empty-output guard below skips them via `trackingSubstantiveOutput`.
    let agentProducedOutput = false;
    let trackingSubstantiveOutput = false;
    // Event types that count as "the agent actually produced a response or a
    // deliverable." Lifecycle markers (`status`), meter readings (`usage`),
    // reasoning deltas, and tool activity deliberately do NOT count: a run can
    // think/read/call tools and still terminate before returning text/artifacts
    // to the user. Treat that as empty output instead of a silent success
    // (issues #691, #4814).
    const SUBSTANTIVE_AGENT_EVENT_TYPES = new Set([
      'text_delta',
      'artifact',
    ]);
    // First-token timing must reflect when the user actually starts seeing
    // model output, so only token-producing events qualify. `tool_use` is
    // deliberately excluded: a run that opens with a Read/Glob/MCP call would
    // otherwise stamp `firstTokenAt` before any `text_delta` streamed,
    // making `time_to_first_token_ms` / `spawn_to_first_token_ms` under-report
    // TTFT for tool-first runs. `thinking_delta` stays in because it is the
    // first visible model activity the user perceives.
    const FIRST_TOKEN_AGENT_EVENT_TYPES = new Set([
      'text_delta',
      'thinking_delta',
    ]);
    /*
     * `first_token` only. `first_visible_output` has exactly ONE owner: the
     * `send()` path, which asks `runLifecycleMarkersForStreamEvent` whether the
     * frame actually carried characters.
     *
     * Co-stamping both here made the two boundaries the same number by
     * construction, and Claude is the case where they genuinely differ: its
     * extended thinking arrives as `thinking_delta` frames whose `thinking` is
     * the empty string (20 of 20 frames on a 26.5s turn measured straight off
     * the CLI). A token really was produced — thinking tokens are billed — so
     * `first_token` belongs here; nothing was drawn, so the pixel boundary does
     * not. Run 1cc48454-e9a7-411a-981e-4325fcca95dd reported
     * `time_to_first_visible_output_ms: 9926` for a turn whose first on-screen
     * character landed at 46,729ms.
     *
     * A runtime whose visible output never reaches `send()` simply leaves the
     * mark unset, and `summarizeRunTimingAnalytics` already falls back to
     * `firstTokenAt` — i.e. exactly the value this line used to write.
     */
    const noteFirstTokenAt = (timestamp = Date.now()) => {
      // Telemetry-only, and every call site sits inside a live stream handler
      // that is mid-way through delivering a delta. Same contract as the marks
      // in `send`: a fault here costs a timing field, never the reply.
      recordRunTelemetry('first token', () => {
        if (run.analyticsTelemetry?.firstTokenAt) return;
        lifecycle.mark('first_token', timestamp);
      });
    };
    // Subsegment markers inside `processSpawnedAt -> firstTokenAt` (#3408 §4).
    // `cliReadyAt` is the first well-formed adapter output and is stamped for
    // every runtime family from its own decode choke point: first JSONL line
    // (claude-stream-json), first decoded stream event (json-event-stream /
    // qoder / pi-rpc), first non-empty stdout chunk (plain), or first ACP
    // JSON-RPC message (acp-json-rpc). `sessionInitDoneAt` is only observable
    // for ACP (the resume/`session/new` ack); for stream/plain families that
    // gap is folded into `spawn_to_first_token_remainder_ms` rather than
    // anchored to a fabricated marker. Both are first-write-wins like
    // `firstTokenAt` so a later chunk cannot move an already-stamped boundary.
    const noteCliReadyAt = (timestamp = Date.now()) => {
      if (run.analyticsTelemetry?.cliReadyAt) return;
      run.analyticsTelemetry = {
        ...(run.analyticsTelemetry ?? {}),
        cliReadyAt: timestamp,
      };
    };
    const noteSessionInitDoneAt = (timestamp = Date.now()) => {
      if (run.analyticsTelemetry?.sessionInitDoneAt) return;
      run.analyticsTelemetry = {
        ...(run.analyticsTelemetry ?? {}),
        sessionInitDoneAt: timestamp,
      };
    };
    const noteFirstTokenFromAgentEvent = (ev: any) => {
      if (ev?.type && FIRST_TOKEN_AGENT_EVENT_TYPES.has(ev.type)) {
        noteFirstTokenAt();
      }
    };

    // Per-run role-marker guard for non-Claude structured streams (#3247).
    // Claude has its own per-message guards in claude-stream.ts.
    const runGuard = createRoleMarkerGuard('run');
    let runWarned = false;
    const visibleStdoutControlStripper = new TerminalControlSequenceStripper();
    // Strip on every Run, announce on the Runs that asked for a title. The
    // directive lives in the agent's own session history, so a resumed CLI can
    // repeat the marker on a later turn that never requested one — gating the
    // stripper on the request is what let `<od-title>` reach the chat.
    //
    // NOTE(sync/main): origin/main fixed that leak AT THIS CALL SITE (pass
    // `enabled: true`, swap the announce callback). This branch fixed the same
    // leak one layer down, in `title-marker.ts`: the stripper now always scans,
    // and `enabled` means "adopt this title", not "strip it". Both fixes are
    // kept — the call site below reads correctly against the new semantics, and
    // main's regression test (`enabled: true` + no-op emit) still passes.
    const rawTitleMarkerStripper = createAgentTitleMarkerStripper({
      enabled: Boolean(titleGenerationRequested),
      emitTitle: (title) => send('agent', { type: 'conversation_title', title }),
    });
    /*
     * 评审剧场的通信语法**兜底剥离**(见 `panel-grammar-strip.ts` 的注释)。
     *
     * 挂在这里而不是逐个改五个调用点:所有可见文本都要先过 `titleMarkerStripper`,
     * 把它包一层,五处自动都有,以后再多一处也不会漏。
     * 顺序是「先剥标题、再剥面板语法」—— 两者互不重叠,谁先都行,
     * 但两个都必须有各自的半截缓冲,否则会闪出半截标签。
     */
    const panelGrammarStripper = createPanelGrammarStripper();
    /*
     * **思考流**的那一份 —— 独立实例,不和正文共用。
     *
     * 上面那个只盖住 `text_delta`。`thinking_delta` 走的是另一条路
     * (`sendAgentEvent` 里非 text_delta 一律直接 `emitAgentEvent`),
     * 2026-08-26 建兜底时漏掉了它,于是剧场语法照旧原样进思考区**并落库**
     * (`chat-run-messages.ts` 把 `thinking_delta` 存成 `{ kind: 'thinking' }`),
     * 刷新之后永远还在。用户第五次撞到的就有这一半。
     *
     * 为什么必须是**第二个实例**而不是复用上面那个:剥离器带「半截标记」缓冲,
     * 两条流交错喂进同一个缓冲会互相串位 —— 正文的半截会被思考流的下一片接上,
     * 拼出一个两边都没写过的东西。各自一份缓冲是唯一安全的做法。
     */
    const thinkingGrammarStripper = createPanelGrammarStripper();
    /*
     * 这一轮的「下一步建议」(`<od-next key="…">`,见 `next-step-marker.ts`)。
     *
     * 和上面两个剥离器串在同一条链上,理由一样:所有可见文本都要过这条链,
     * 挂在这里就不会漏掉任何一个调用点。它排在最外层 —— 看到的正是客户端
     * 将要看到的文本,判据和最终屏幕上的东西一致。
     *
     * key 只管**采纳**,不管**剥离**:key 不对、没写 key、这一轮压根没 key,
     * 标记照样吃掉。这是 `<od-title>` 拿线上事故换来的规矩。
     */
    const nextStepMarkerStripper = createNextStepMarkerStripper({
      key: typeof run.doneKey === 'string' && run.doneKey ? run.doneKey : null,
      emit: (suggestions) => send('agent', { type: 'next_steps', suggestions }),
    });
    /*
     * 这一轮的「显示什么」(`<od-focus …/>`,见 `artifact-focus-marker.ts`)。
     *
     * 和上面三个剥离器串在同一条链上,理由一样:所有可见文本都要过这条链,
     * 挂在这里就不会漏掉任何一个调用点。
     *
     * key 只管**采纳**,不管**剥离** —— 和 `<od-next>` 同一条规矩,也是
     * `<od-title>` 拿线上事故换来的。
     *
     * `open` 还要过一道文件系统门:声明的路径必须落在项目根之内(realpath 之后
     * 再判一次,软链走不出去),而且文件必须**非空**。空白预览在用户眼里就是
     * bug,所以标记先到、字节后到时,标记是**攒着**而不是丢掉 —— 由
     * `settle()` 在每个 tool_result 之后补发。
     */
    const artifactFocusStripper = createArtifactFocusMarkerStripper({
      key: typeof run.doneKey === 'string' && run.doneKey ? run.doneKey : null,
      projectRoot: typeof cwd === 'string' && cwd ? cwd : null,
      emit: (selection) => send('agent', { type: 'artifact_focus', ...selection }),
    });
    const titleMarkerStripper = {
      strip: (delta: string) =>
        nextStepMarkerStripper.strip(
          artifactFocusStripper.strip(
            panelGrammarStripper.strip(rawTitleMarkerStripper.strip(delta)),
          ),
        ),
      flush: () => {
        const head = nextStepMarkerStripper.strip(
          artifactFocusStripper.strip(
            panelGrammarStripper.strip(rawTitleMarkerStripper.flush()),
          ),
        );
        const mid = nextStepMarkerStripper.strip(
          artifactFocusStripper.strip(panelGrammarStripper.flush()),
        );
        const tail = nextStepMarkerStripper.strip(artifactFocusStripper.flush());
        return head + mid + tail + nextStepMarkerStripper.flush();
      },
    };

    function flushAgentTitleMarkerBuffer() {
      const visible = titleMarkerStripper.flush();
      if (visible) emitGuardedTextDelta(visible);
      /*
       * 思考流攒着的半截 —— 流结束了,它终究不是标记,原样吐回去。
       *
       * 「不吞用户的字」和「不闪半截标签」是同一条规矩的两面(见
       * `panel-grammar-strip.ts` 开头的两条硬要求)。走 `send` 而不是
       * `emitAgentEvent`,是因为这里已经出了剥离器,再进一次收口会被自己
       * 重新扣住,永远吐不出来。
       */
      const heldThinking = thinkingGrammarStripper.flush();
      if (heldThinking) send('agent', { type: 'thinking_delta', delta: heldThinking });
      /*
       * Backstop for the empty-file gate. The normal release path is the
       * `tool_result` hook in `emitAgentEvent` — the write lands, the result
       * frame arrives, the bytes are there. This covers the runtime that
       * reports no write event at all: the file is on disk by the time the
       * stream ends, so one last probe turns a held marker into an event.
       * Fire-and-forget on purpose; the run must not block on a stat.
       */
      void artifactFocusStripper.settle();
    }

    function guardTextDelta(delta: string) {
      return runGuard.feedText(delta);
    }

    // Shared helper for emitting guarded text deltas across all agent
    // stream handlers (sendAgentEvent, copilot, ACP).
    function emitGuardedTextDelta(delta: string) {
      const safe = guardTextDelta(delta);
      if (safe.length > 0) {
        noteFirstOutputEvent({ type: 'text_delta' });
        send('agent', { type: 'text_delta', delta: safe });
      }
      if (runGuard.contaminated && !runWarned) {
        runWarned = true;
        const warn = runGuard.warningEvent();
        if (warn) {
          send('agent', warn);
          abortForRoleMarker(warn.marker);
        }
      }
    }

    function emitTitleFilteredGuardedTextDelta(delta: string) {
      const visibleDelta = titleMarkerStripper.strip(delta);
      if (!visibleDelta) return false;
      emitGuardedTextDelta(visibleDelta);
      return true;
    }

    // Detection-only is necessary but not sufficient: by the time we see
    // the role marker the model has already burned tokens, and the
    // subprocess will keep generating downstream tokens (including
    // `tool_use` blocks built on the fabricated context) until it exits
    // on its own. We terminate the child immediately so:
    //   1. Token billing stops at the detection point, not at the
    //      model's natural completion of the contaminated response.
    //   2. `tool_use` content blocks emitted AFTER the marker cannot
    //      reach the daemon's tool-call dispatcher. Blocks emitted
    //      BEFORE the marker have already been dispatched; this guard
    //      can't help with those — they're a separate hardening.
    //   3. The UI distinguishes "completed" from "killed by safety
    //      guard" through a structured SSE error rather than seeing a
    //      `fabricated_role_marker` warning followed by an eventual
    //      normal turn-end.
    // Idempotent — multiple guard paths (per-message Claude, run-scoped
    // non-Claude, plain stdout) can all call it.
    let roleMarkerAbortFired = false;
    function abortForRoleMarker(marker: string) {
      if (roleMarkerAbortFired) return;
      roleMarkerAbortFired = true;
      send(
        'error',
        createSseErrorPayload(
          'ROLE_MARKER_HALLUCINATION',
          `Run terminated: model emitted fabricated role marker (\`${marker}\`). ` +
            'No further tokens or tool calls accepted from this turn. ' +
            'See https://github.com/nexu-io/open-design/issues/3247.',
          { retryable: true },
        ),
      );
      // ACP sessions (Hermes, Kimi, Devin, Kiro, etc.) need explicit
      // abort because their I/O is multiplexed and they won't
      // necessarily exit on child SIGTERM alone.
      if (acpSession?.abort) {
        try {
          acpSession.abort();
        } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */
          // ignore — best-effort
        }
      }
      if (child && !child.killed) deps.design.runs.signalChild(run, 'SIGTERM');
      scheduleForcedChildShutdown();
    }

    // Per-run tool-loop guard. Agents sometimes fixate on a failing tool call
    // and grind through dozens of identical attempts (e.g. re-running an Edit
    // whose `old_string` never matches, or a shell assertion against an element
    // that does not exist). Unlike the BYOK proxy path — bounded by
    // MAX_BYOK_TOOL_LOOPS — the autonomous chat agents had no such bound. This
    // guard observes the normalized tool_use/tool_result events EVERY agent
    // path emits, so one instance covers Claude, Codex/OpenCode, Copilot, ACP,
    // … It emits a one-shot `tool_loop` warning, then (in halt mode) terminates
    // the run at a hard ceiling. Mode via OD_TOOL_LOOP_GUARD (halt|warn|off).
    const toolLoopGuard = createToolLoopGuard({ mode: resolveToolLoopMode() });
    let toolLoopAbortFired = false;

    // Idempotent — both agent-event paths (sendAgentEvent, the Claude
    // stream-json callback) can route a halt verdict here.
    function abortForToolLoop(verdict: ToolLoopVerdict) {
      if (toolLoopAbortFired) return;
      toolLoopAbortFired = true;
      send(
        'error',
        createSseErrorPayload(
          'TOOL_LOOP_DETECTED',
          `Run terminated: the agent repeated a failing ${verdict.toolName} call ` +
            `${verdict.count}× without progress (\`${verdict.signature}\`). Re-check the ` +
            'actual target — the file, the element, the command — before retrying ' +
            'instead of resubmitting the same turn.',
          { retryable: true },
        ),
      );
      if (acpSession?.abort) {
        try {
          acpSession.abort();
        } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */
          // ignore — best-effort
        }
      }
      // Route through signalChild (not a bare child.kill) so the halt escalates
      // to the whole process group when one exists, matching abortForRoleMarker,
      // cancel, and the inactivity watchdog. A bare child.kill leaves Bash/build
      // grandchildren alive to keep mutating the workspace until the forced
      // shutdown fires — exactly the loop class this guard is meant to stop.
      if (child && !child.killed) deps.design.runs.signalChild(run, 'SIGTERM');
      scheduleForcedChildShutdown();
    }

    // Feed a normalized agent event into the loop guard and act on a verdict.
    // Safe to call for every event; non-tool events are ignored. Emit the
    // `tool_loop` warning to the UI/CLI, and on a halt verdict tear the run
    // down so it cannot keep grinding.
    function observeToolEventForLoop(ev: any) {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'tool_use' && typeof ev.id === 'string') {
        toolLoopGuard.observeToolUse(ev.id, typeof ev.name === 'string' ? ev.name : 'tool', ev.input);
        return;
      }
      if (ev.type === 'tool_result' && typeof ev.toolUseId === 'string') {
        const verdict = toolLoopGuard.observeToolResult(
          ev.toolUseId,
          Boolean(ev.isError),
          typeof ev.content === 'string' ? ev.content : '',
        );
        if (verdict) {
          send('agent', verdict);
          if (verdict.action === 'halt') abortForToolLoop(verdict);
        }
      }
    }

    // Single choke point for emitting an agent event to the client. EVERY
    // stream handler (sendAgentEvent, the Claude callback, Copilot, ACP, …)
    // emits through here, never via a bare send('agent', …), so the tool-loop
    // guard sees every runtime's tool activity and no handler can drift out of
    // coverage. observe runs AFTER the send so a `tool_loop` warning/halt
    // follows the result that triggered it in the stream. (PR #3375 review:
    // Copilot and ACP bypassed the guard by calling send('agent', …) directly.)
    function emitAgentEvent(ev: any) {
      /*
       * 思考流的剧场语法剥离 —— 位置是判据的一部分,不是随手挑的。
       *
       * 必须在 `send('agent', …)` **之前**:落库(`persistRunEventToAssistantMessage`)
       * 就挂在 `send()` 里,晚一步这段协议就永久写进 `{ kind: 'thinking' }`,
       * 刷新之后再也擦不掉。
       *
       * 必须在 `emitAgentEvent` 这一层而不是某个适配器里:这是 27 个 runtime
       * 唯一都要经过的收口(见下面 tool timing 的同款理由),挂在这里就没有
       * runtime 能从覆盖面里漂出去 —— 上一次正是"某条路径漏挂"栽的跟头。
       *
       * 整片都是标记时连事件都不发,免得思考区多出一格空的「Thoughts」;
       * 但"模型已经在出字"这件事照记,否则首字时延会被记晚。
       *
       * ⚠️ 该不该扔看的是 `strippingConsumedTheWholeFrame` ——「上游到底送没送字符」,
       * 不是「剥完还剩没剩」。W102(2026-09-03)在这里栽过:原来写的是 `if (!visible)`,
       * 而 claude 的思考帧正文 100% 是空串,`strip('')` 也返回空串,于是**整个
       * claude 家族的思考帧被 100% 丢掉** —— 壳头「思考中」永远不亮(规格 W11 明写
       * 「哪怕 delta 为空」也要进入思考中),传输层拿这些帧当心跳的静默计时也一起谎报。
       * 判据与真机数字见 `panel-grammar-strip.ts` 上那个函数的注释。
       */
      if (ev?.type === 'thinking_delta' && typeof ev.delta === 'string') {
        const visible = thinkingGrammarStripper.strip(ev.delta);
        if (strippingConsumedTheWholeFrame(ev.delta, visible)) {
          noteFirstOutputEvent(ev);
          return;
        }
        if (visible !== ev.delta) ev = { ...ev, delta: visible };
      }
      // Stamp tool call start/finish time here — the one choke point every runtime
      // funnels through — so all 27 adapters get per-call durations without each
      // one growing its own clock. Only fills what is missing (ACP already carries
      // `startedAt`). See `runtimes/tool-timing.ts` for why both ends can be absent
      // and why the web treats a sub-100ms difference as "unknown", not "fast".
      stampToolTiming(ev);
      // Fold work-completeness signals (TodoWrite snapshot / truncation) off the
      // stream BEFORE the send, so run.lastTodoSnapshot / run.truncatedMidTurn are
      // set by the time finish() derives run.endedWithUnfinishedWork (#1247/#1060).
      captureRunWorkCompletenessSignals(run, ev);
      noteFirstOutputEvent(ev);
      send('agent', ev);
      observeToolEventForLoop(ev);
      /*
       * The `<od-focus open="…">` release point.
       *
       * A tool result is the daemon's only runtime-agnostic "the filesystem may
       * have changed" signal — Write, Edit, and a Bash heredoc all land here,
       * and this is the choke point every one of the 27 adapters funnels
       * through, so no runtime can drift out of coverage. `settle()` is a no-op
       * unless a marker is actually waiting on bytes, and it is idempotent, so
       * calling it on every result costs one branch.
       */
      if (ev?.type === 'tool_result') void artifactFocusStripper.settle();
    }

    const sendAgentEvent = (ev: any) => {
      if (ev?.type === 'error') {
        // Cancellation is the terminal user intent. Some CLIs flush a final
        // error record while reacting to SIGTERM; treating that late frame as
        // a run failure races the cancel route and can make it return failed.
        if (run.cancelRequested) return;
        if (agentStreamError) return;
        flushVisibleAgentStderr();
        const failureText = [
          String(ev.message || 'Agent stream error'),
          typeof ev.raw === 'string' ? ev.raw : '',
          agentStdoutTail,
          agentStderrTail,
        ].join('\n');
        agentStreamError = rewriteKnownAgentStreamError(
          agentId,
          String(ev.message || 'Agent stream error'),
          failureText,
        );
        agentStreamErrorObservedBeforeCancellation = true;
        run.runtimeFailureObservedBeforeCancellation = true;
        clearInactivityWatchdog();
        const authFailure = classifyAgentAuthFailure(agentId, failureText);
        if (authFailure?.status === 'missing') {
          send('error', createSseErrorPayload(
            'AGENT_AUTH_REQUIRED',
            authFailure.message ?? cursorAuthGuidance(),
            { retryable: true },
          ));
          return;
        }
        // Recover the specific model-service failure class (auth / quota /
        // upstream) for agents without a tailored probe (Claude Code, codex,
        // …), so the chat shows an accurate reason instead of the generic
        // execution-failed bucket.
        const serviceCode = classifyAgentServiceFailure(failureText);
        if (serviceCode) {
          send('error', createSseErrorPayload(serviceCode, agentStreamError, {
            details: ev.raw ? { raw: ev.raw } : undefined,
            retryable: true,
          }));
          return;
        }
        send('error', createSseErrorPayload('AGENT_EXECUTION_FAILED', agentStreamError, {
            details: ev.raw ? { raw: ev.raw } : undefined,
          }));
        return;
      }
      // First well-formed decoded stream event = CLI ready for the
      // json-event-stream / qoder / pi-rpc families (#3408 §4 marker).
      noteCliReadyAt();
      // Capture-style resume: codex reports its own thread id on the
      // `thread.started` status event. Persist the most recent non-empty id we
      // see so the create-turn store (and the resumable-failure store) use the
      // CLI's real session handle, not the unused daemon-minted `newSessionId`.
      if (
        agentCapturesSessionId &&
        ev?.type === 'status' &&
        typeof ev.sessionId === 'string' &&
        ev.sessionId.length > 0
      ) {
        capturedSessionId = ev.sessionId;
        run.nativeSessionRecovery = markNativeSessionCaptured({
          previous: run.nativeSessionRecovery,
          agentId: def.id,
          sessionId: capturedSessionId,
          resumed: agentResumeCtx.isResuming,
        });
        publishNativeSessionRecoveryMetadata();
      }
      lastAgentEventPhase = summarizeAgentEventForInactivity(ev);
      noteAgentActivity();
      // Role-marker guard for qoder / json-event-stream / pi-rpc (#3247).
      if (ev?.type === 'text_delta' && typeof ev.delta === 'string') {
        // Decode time, captured BEFORE the emit. The gate has to run first to
        // learn whether these bytes are a token at all, but the emit inside it
        // fans the delta out to every SSE client and stamps
        // `first_visible_output` on the way — reading the clock afterwards
        // charges our own write latency to TTFT and can leave the visible-output
        // mark a millisecond AHEAD of the token that produced it. See the
        // matching sites in the Copilot and ACP handlers.
        const decodedAt = Date.now();
        if (emitTitleFilteredGuardedTextDelta(ev.delta)) {
          noteFirstTokenAt(decodedAt);
          agentProducedOutput = true;
        }
        return;
      }
      noteFirstTokenFromAgentEvent(ev);
      if (ev?.type && SUBSTANTIVE_AGENT_EVENT_TYPES.has(ev.type)) {
        agentProducedOutput = true;
      }
      emitAgentEvent(ev);
    };
    const flushBufferedPlaintextStdout = () => {
      // Stamp from the first chunk's arrival only once the buffer is known to
      // be visible; suppressed OAuth prompts must never report a first token.
      if (plaintextStdoutBuffer.length > 0 && firstBufferedStdoutAt !== null) {
        noteFirstTokenAt(firstBufferedStdoutAt);
      }
      for (const chunk of plaintextStdoutBuffer) {
        const strippedText = visibleStdoutControlStripper.write(chunk.text);
        const visibleText = titleMarkerStripper.strip(strippedText);
        if (visibleText) send('stdout', { chunk: visibleText });
      }
      const flushedControlText = visibleStdoutControlStripper.flush();
      const flushedTitleMarkerText =
        titleMarkerStripper.strip(flushedControlText) + titleMarkerStripper.flush();
      if (flushedTitleMarkerText) send('stdout', { chunk: flushedTitleMarkerText });
      plaintextStdoutBuffer.length = 0;
    };
    const publishRuntimeChildEvidenceCoverage = (coverage: any) => {
      if (!strategyTaskAtStart || !coverage) return;
      sendAgentEvent({
        type: 'diagnostic',
        name: 'child_evidence_coverage_v1',
        coverage,
      });
    };

    if (def.streamFormat === 'claude-stream-json') {
      const claude = createClaudeStreamHandler((ev) => {
        // First parsed claude-stream-json event = CLI ready (#3408 §4); the
        // init/system line arrives well before the model's first token.
        noteCliReadyAt();
        if (ev?.type === 'error') {
          // Claude commonly reports its SIGTERM shutdown as an assistant or
          // result error frame. Once cancellation has been requested, that
          // frame is shutdown noise rather than a new user-visible failure.
          if (run.cancelRequested) return;
          if (agentStreamError) return;
          // Hold back a resume-failure error so the close handler's transparent
          // reseed stays invisible. An is_error result frame on a dead --resume
          // now surfaces here as a stream error; the resume-target-missing
          // block in the close handler clears the stale handle and re-runs the
          // turn fresh, so forwarding this error would flash an execution
          // failure a beat before the invisible recovery. Mirrors the ACP
          // resume_failed suppression below; the close handler stays the sole
          // authority on how a resume failure ends.
          if (
            runtimeResumesSessionById(def) &&
            !run.resumeAutoReseeded &&
            resolveAgentResumeFailurePolicy({
              agentId: def.id,
              stderr: agentStderrTail,
              stdout: agentStdoutTail,
              isResuming: agentResumePromptPolicy.skipTranscript,
              resumeSessionId: agentResumePromptPolicy.resumeSessionId,
            }).resumeFailed
          ) {
            deps.design.runs.emit(run, 'diagnostic', {
              type: 'agent_resume_failed_suppressed',
              agent_id: def.id,
              reason: 'resume_failed',
              previous_session_id: agentResumePromptPolicy.resumeSessionId ?? null,
            });
            return;
          }
          flushVisibleAgentStderr();
          const message = String((ev as any).message || 'Claude Code stream error');
          const failureText = [
            message,
            typeof (ev as any).code === 'string' ? (ev as any).code : '',
            agentStdoutTail,
            agentStderrTail,
          ].join('\n');
          clearInactivityWatchdog();
          // A parsed terminal Claude result has stronger provenance than text
          // sniffing across the combined stdout/stderr tail. In particular,
          // Claude can log `apiKeySource: none` alongside an upstream
          // `Prompt is too long` result; letting the broad auth diagnostic see
          // that tail first sends users to /login instead of reducing context.
          // Only accept the stable code emitted by claude-stream for this
          // terminal result shape; other Claude errors keep the existing
          // diagnostic/service fallback behavior.
          const structuredCode =
            (ev as any).terminal === true &&
            (ev as any).code === 'AGENT_PROMPT_TOO_LARGE'
              ? 'AGENT_PROMPT_TOO_LARGE'
              : null;
          // Claude surfaces a connection drop / reset as an in-stream `error`
          // frame (assistant `error:"unknown"` + the raw SDK string), which
          // would otherwise reach the UI verbatim as a non-retryable
          // AGENT_EXECUTION_FAILED. Run the same per-agent diagnostic used at
          // child-exit so this path emits the specific class
          // (AGENT_CONNECTION_DROPPED) — retryable, with copy the web can
          // localize and triage can count by code.
          const diagnostic = structuredCode
            ? null
            : diagnoseClaudeCliFailure({
                agentId: def.id,
                exitCode: 1,
                stderrTail: agentStderrTail,
                stdoutTail: failureText,
                env: spawnedAgentEnv,
                resolvedBin: agentLaunch.selectedPath,
              });
          const serviceCode = structuredCode
            ? null
            : classifyAgentServiceFailure(failureText);
          agentStreamError = structuredCode
            ? message
            : diagnostic?.message
              ?? rewriteKnownAgentStreamError(agentId, message, failureText);
          agentStreamErrorObservedBeforeCancellation = true;
          run.runtimeFailureObservedBeforeCancellation = true;
          send('error', createSseErrorPayload(
              structuredCode ?? diagnostic?.code ?? serviceCode ?? 'AGENT_EXECUTION_FAILED',
              agentStreamError,
              {
                retryable: structuredCode
                  ? false
                  : diagnostic?.retryable
                    ?? (serviceCode === 'AGENT_AUTH_REQUIRED' || serviceCode === 'RATE_LIMITED'),
                ...(diagnostic ? { details: { detail: diagnostic.detail } } : {}),
              },
            ));
          return;
        }
        lastAgentEventPhase = summarizeAgentEventForInactivity(ev);
        noteAgentActivity();
        if (ev?.type === 'text_delta' && typeof ev.delta === 'string') {
          const visibleDelta = titleMarkerStripper.strip(ev.delta);
          if (visibleDelta) {
            noteFirstTokenAt();
            emitAgentEvent({ ...ev, delta: visibleDelta });
          }
          return;
        }
        noteFirstTokenFromAgentEvent(ev);
        emitAgentEvent(ev);
        // Claude uses per-message guards (claude-stream.ts) rather than the
        // run-scoped guard above, so its `fabricated_role_marker` events
        // surface here directly from the stream handler, not via
        // emitGuardedTextDelta. Same abort semantics apply.
        if (ev && (ev as any).type === 'fabricated_role_marker') {
          const m = (ev as any).marker;
          abortForRoleMarker(typeof m === 'string' ? m : 'role marker');
        }
        // Stream-json input mode keeps the child's stdin open across the
        // turn so the daemon can stream further user messages mid-turn. The
        // child has no other way to know the turn is over, though — without
        // an EOF it sits idle until the inactivity watchdog kills it.
        // Bookkeeping here closes stdin on a clean terminal turn:
        //   - turn_end (per-turn synthesized from `stop_reason`): fire on
        //     `end_turn` etc. but NOT on `tool_use` — that stop reason
        //     means the model paused mid-tool, not "turn complete".
        //   - usage (session result at EOF in single-shot mode).
        try {
          applyClaudeStreamJsonRunBookkeeping(run, ev);
        } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ }
      }, {
        suppressHtmlArtifactsAfterFileWrite: def.id === 'claude',
        ...(observeClaudeNativeChildBehavior
          ? {
              suppressForwardedSubagentEvents: true,
              onChildRuntimeFact: (fact) => sendAgentEvent({
                type: 'diagnostic',
                name: 'claude_child_runtime_fact',
                ...fact,
              }),
              onChildToolRuntimeFact: (fact) => sendAgentEvent({
                type: 'diagnostic',
                name: 'claude_child_tool_runtime_fact',
                ...fact,
              }),
            }
          : {}),
        ...(nativeBuildPackageBindings.length > 0
          ? {
              nativeBuildPackageBindings: nativeBuildPackageBindingMap(
                nativeBuildPackageBindings,
              ),
            }
          : {}),
      });
      child.stdout.on('data', (chunk) => claude.feed(chunk));
      child.on('close', (code, signal) => {
        claude.flush();
        claude.finishOpenChildEvidence(
          run.cancelRequested
            ? 'canceled'
            : run.terminalTrigger === 'first_output_deadline'
              || run.terminalTrigger === 'inactivity_watchdog'
              ? 'timeout'
              : code === 0 && signal === null && !agentStreamError
                ? 'complete'
                : 'stream_incomplete',
        );
        publishRuntimeChildEvidenceCoverage(claude.childEvidenceCoverage());
      });
    } else if (def.streamFormat === CODEX_APP_SERVER_STREAM_FORMAT) {
      // codex over the JSON-RPC `app-server` transport. Everything flows
      // through `sendAgentEvent`, exactly as it does for `exec --json`: the
      // normalizer translates app-server notifications back into the codex
      // stream frames the shipping parser already understands, so tool rows,
      // file changes, warnings, errors and usage take the same code path they
      // always did. The transport's own additions are token-level text and
      // reasoning deltas.
      trackingSubstantiveOutput = true;
      const codexSession = attachCodexAppServerSession({
        child,
        prompt: composed,
        // app-server receives its cwd over JSON-RPC after the child has
        // already entered the execution subject. Unlike argv and spawn cwd,
        // that protocol value does not pass through ExecutionIsolation, so a
        // host path here makes containerized Codex sandbox the invisible
        // `/app/.od/...` tree instead of the mounted `/workspace/...` tree.
        cwd: sp(effectiveCwd),
        model: safeModel,
        reasoning: safeReasoning,
        serviceTier: safeServiceTier,
        sandboxMode: figPlanner ? 'read-only' : codexResolvedSandboxMode(),
        manageThreadVisibility: true,
        // This handle came from our captured agent_sessions record (or a
        // same-run daemon continuation), never from the public chat payload.
        resumeSessionOwned: agentResumeCtx.isResuming,
        imagePaths: def.supportsImagePaths ? subjectCodexImagePaths.map(sp) : [],
        clientVersion: deps.design.getAppVersion?.() ?? '0.0.0',
        // Capture-style resume, same contract as `exec resume <thread_id>`:
        // the id comes off the stream, and the daemon replays it here.
        resumeSessionId:
          agentResumeCtx.isResuming && agentResumeCtx.resumeSessionId
            ? agentResumeCtx.resumeSessionId
            : null,
        onAgentEvent: (event) => sendAgentEvent(event),
        onCliReady: () => noteCliReadyAt(),
        onSessionReady: () => noteSessionInitDoneAt(),
        // The prompt boundary for this transport is the `turn/start` write, not
        // a stdin write that never happens. Marking it keeps the Langfuse
        // `stdin-write` and `agent-call` spans — and therefore the tool spans
        // nested under `agent-call` — present on app-server runs.
        onPromptSendStart: () => {
          lifecycle.mark('model_call_start');
          lifecycle.mark('stdin_write_start');
        },
        onPromptSendEnd: () => lifecycle.mark('stdin_write_end'),
        onTurnComplete: () => clearFirstOutputWatchdog(),
      });
      acpSession = codexSession;
      if (codexCleanupInvocation) {
        const cleanupRunId = run.id;
        // Attach installs the session's physical-close proof first. This
        // listener is independent of the later retry-generation close guard.
        deps.codexThreadCleanupOwner.bind(child, codexSession, codexCleanupInvocation, (result) => {
          const details = { runId: cleanupRunId, ...result };
          if (result.status === 'archived' && result.treeVerified !== false) {
            console.info('[codex] closed-thread cleanup completed', details);
          } else console.warn('[codex] closed-thread cleanup incomplete', details);
        }, codexEvidenceCollected);
      }
    } else if (def.streamFormat === 'json-event-stream') {
      // Pipe through sendAgentEvent so the OpenCode `type:'error'` frame
      // (now emitted as a real error event by json-event-stream.ts after
      // #691) actually triggers `agentStreamError` instead of being
      // forwarded as a no-op `agent` SSE event. This also wires the
      // substantive-output tracking the close handler reads below.
      trackingSubstantiveOutput = true;
      const handler = createJsonEventStreamHandler(
        def.eventParser || def.id,
        sendAgentEvent,
      );
      jsonEventStreamHandler = handler;
      child.stdout.on('data', (chunk) => handler.feed(chunk));
      child.on('close', (code, signal) => {
        handler.flush();
        publishRuntimeChildEvidenceCoverage(handler.childEvidenceCoverage(
          code === 0 && signal === null && !run.cancelRequested && !agentStreamError,
        ));
      });
    } else {
      // Plain / BYOK mode: guard raw stdout chunks (#3247).
      child.stdout.on('data', (chunk) => {
        noteAgentActivity();
        const text = typeof chunk === 'string' ? chunk : String(chunk);
        // First non-empty stdout chunk = CLI ready for the plain family
        // (#3408 §4 marker). A plain adapter has no structured preamble, so
        // this typically coincides with its first model output.
        if (text.length > 0) noteCliReadyAt();
        const strippedText = visibleStdoutControlStripper.write(text);
        const visibleText = titleMarkerStripper.strip(strippedText);
        const safe = guardTextDelta(visibleText);
        if (safe.length > 0) {
          noteFirstTokenAt();
          send('stdout', { chunk: safe });
        }
        if (runGuard.contaminated && !runWarned) {
          runWarned = true;
          const warn = runGuard.warningEvent();
          if (warn) {
            send('agent', warn);
            abortForRoleMarker(warn.marker);
          }
        }
      });
    }
    // Wire the acpSession onto the run so cancel() can call abort()
    // instead of raw SIGTERM (applies to pi-rpc and acp-json-rpc).
    // Same assertion as the attempt-context getter: codex has no `hasFatalError`.
    run.acpSession = acpSession as RunAttemptAgentSession | null;
    child.stderr.on('data', (chunk) => {
      noteAgentActivity();
      emitVisibleAgentStderr(chunk);
    });

    // A retry reuses the same run object but replaces run.child. Treat that
    // exact child identity as the attempt generation token: once ownership has
    // moved, this attempt may still receive a late error/close event, but it
    // must not emit errors, unregister the new sink, or make a terminal retry
    // decision for the new attempt.
    const attemptStillOwnsRun = () => run.child === child;
    let loginFileWriteBackDue = false;
    const finishCanceledIfRequested = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): boolean => {
      if (!run.cancelRequested) return false;
      if (!deps.design.runs.isTerminal(run.status)) {
        // Harness has already durably established the session by the time its
        // validated `session` frame reaches `capturedSessionId`. Preserve that
        // handle when the user cancels the current process so a later OD run
        // can cold-resume the same conversation. Keep this scoped to the
        // profile-stdio contract: other capture-style CLIs do not promise that
        // a session interrupted mid-turn is safe to continue.
        if (def.resumesSessionViaProfileStdio === true && capturedSessionId) {
          try {
            persistDeliveredAgentSessionState();
          } catch (err) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
            console.warn('[sessions] canceled profile session persistence failed', err);
          }
        }
        markRpcCloseReason('cancel_requested');
        finishWithRetryDecision('canceled', code, signal);
      }
      return true;
    };

    child.on('error', (err) => {
      clearInactivityWatchdog();
      clearFirstOutputWatchdog();
      cleanupPromptFile();
      flushVisibleAgentStderr();
      revokeToolToken('child_exit');
      if (!attemptStillOwnsRun()) return;
      unregisterChatAgentEventSink();
      if (run.pendingTerminalFinish) return;
      if (finishCanceledIfRequested(1, null)) return;
      if (acpSession) beginAcpAttemptTermination('acp_child_error');
      send('error', createSseErrorPayload('AGENT_EXECUTION_FAILED', err.message));
      finishWithRetryDecision('failed', 1, null);
    });
    child.on('close', runTermination.onChildClose);
    if (promptDeliveredAtSpawn && typeof child.pid === 'number') recordPromptDeliveredAtSpawn(run, lifecycle);
    deliverPromptToChild();
  };
  return startChatRun;
}
