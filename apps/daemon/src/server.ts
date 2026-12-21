// @ts-nocheck
import { DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS, OD_NEXT_FALLBACK_DIAGNOSTIC, SPEC_DOC_SKILL_ID, buildVariantExpansionMessage, buildVariantExpansionSummary, odNextFallbackFamily, extractProjectSpecDraftArtifact, withGitLabReadFacts } from '@open-design/contracts';
import { createNativeHubCommandRunner } from './integrations/native-hub-command.js';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';
import { createRunUsageLedger, importHistoricalRunUsage, usageRetentionMs } from './services/usage-ledger.js';
import { createUsageCollectionFailureRecorder } from './services/usage-collection-failure.js';
import { registerUsageRoutes } from './routes/usage.js';
import { registerProviderRoutes } from './routes/providers.js';
import { createProviderAccess } from './services/credentials/provider-access.js';
import { createRoutedProviderSecretStore } from './services/credentials/provider-secrets.js';
import { providerFetchFromEnv } from './services/providers/egress.js';
import { createProviderServices, providerProxyMiddleware } from './services/providers/index.js';
import { freshNativeActorDirectory, freshNativePrincipalDirectory, NativeWorkspaceAuthorityError } from './services/native-workspace-authority.js';
import { createProjectPreviewScopeRegistry, type PreviewHolderAccessCheck } from './services/project-preview-scopes.js';
import { createPreviewScopeStore, principalForStoredSession, purgeExpiredPreviewScopes } from './services/preview-scope-store.js';
import { buildWorkspacePermissions, classifyProjectFiles } from '@open-design/contracts';
import { startEvidenceDelivery } from './services/evidence-delivery.js';
import { startFeishuBotIntake } from './services/feishu-bot-intake.js';
import { markRequestAuthResolved, slowRequestLogMiddleware } from './http/slow-request-log.js';
import { registerBundledScanRoot } from './fs-scan-cache.js';
import type {
  DesktopExportArtifactInput,
  DesktopExportArtifactResult,
  DesktopExportPdfInput,
  DesktopExportPdfResult,
  DesktopRenderFramesInput,
  DesktopRenderFramesResult,
  DesktopRenderSlidesInput,
  DesktopRenderSlidesResult,
} from '@open-design/sidecar-proto';
import express from 'express';
import { registerOpenPencilAssets } from './server/openpencil-static.js';
import multer from 'multer';
import JSZip from 'jszip';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { designTemplatePromptContext, planDesignTemplateBasedOn } from './services/design-templates/index.js';
import { createDesignTemplatePageLoader } from './services/design-templates/loader.js';
import { designSystemPreviewUrlFor, parseDesignSystemPreviewAssetPath } from './design-systems/preview-scope.js';
import {
  composeOdNextStrategyBundleHeadV2,
  composeOdNextStrategyCorePromptV2,
  OD_NEXT_BUNDLE_ECHO_GUARD_V2,
  odNextStrategyRecipeIdentityV2,
  renderOdNextRuntimeFactsV2,
  composeOdNextStrategyStableRequestContextV2,
  executionProfileFromStreamFormat,
  PLUGIN_SHARE_ACTION_PLUGIN_IDS,
  renderChatTurnHostProtocolInstructions,
  resolveOdNextDeckFrameworkMode,
} from '@open-design/contracts';
import {
  advanceAuthenticatedDoneCapture,
  CREDENTIAL_ENV_NAMES,
  CREDENTIAL_ROUTE_HINT_KEYS,
  parseCredentialScopesMode,
  parseAgentGitLabReadMode,
  isCredentialRunner,
  resolveRunPreferences,
  type RunPreferences,
} from '@open-design/contracts';
import { DAEMON_ONLY_ENV_KEYS, stripDaemonOnlyEnv } from './runtimes/env.js';
import {
  FORM_ANSWERED_GENERIC_OVERRIDE,
  FORM_ANSWERED_SYSTEM_OVERRIDE,
  FORM_ANSWERS_HEADER_RE,
  composeChatUserRequestForAgent,
  renderResumeContinuationContext,
  telemetryPromptFromRunRequest,
} from './runtimes/chat-run-request.js';
import { agentFailureIdentity, createSseErrorPayload, rewriteKnownAgentStreamError } from './runtimes/run-failure-identity.js';
import {
  ASK_USER_SCAN_CAP,
  captureRunWorkCompletenessSignals,
  filesystemEmptyAnswerFallbackText,
  filesystemWriteFileNamesFromRunEvents,
  reconstructAssistantText,
} from './runtimes/run-artifacts.js';
import { TERMINAL_RUN_STATUSES, deriveRunErrorCode, runResultFromStatus } from './run-result.js';
import {
  recalledTodosFromTodoWriteInput,
  type RecalledTodo,
} from '@open-design/contracts';
import type {
  TeamProject,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import {
  detectOdNextDevicePlatformFromText,
  resolveOdNextDevicePlatform,
  selectOdNextDeviceFrameContextV2,
  selectOdNextLayoutPrimitivesCss,
} from '@open-design/contracts';
import {
  loadOdNextTaskResourcesForSnapshot,
  materializeOdNextDeviceFrames,
  observeOdNextDeviceShell,
  observeOdNextLayoutPrimitives,
} from './strategies/od-next/device-frames.js';
import {
  composeSystemPrompt,
  detectDeckIntentSignal,
  detectMediaIntentSignal,
  detectPlatformIntentSignal,
  extractUserAuthoredSignalText,
  planToolNoteForRuntime,
  resolveExclusiveSurface,
} from './prompts/system.js';
import {
  computeStableSectionHashes,
  serializeStableSections,
  type StableSectionHashes,
} from './prompts/stable-sections.js';
import { emittedRenderableQuestionForm } from './question-form-detect.js';
import { resolveProjectRoot } from './project-root.js';
import { OPEN_DESIGN_PLUGIN_ID } from './mcp-observability.js';
import {
  resolveDaemonCliPath,
  resolveDaemonPluginPreviewsDir,
  resolveDaemonResourceDir,
  resolveDaemonResourceRoot,
  resolveDataDir,
  resolveProcessResourcesPath,
} from './daemon-paths.js';
export {
  resolveDaemonCliPath,
  resolveDaemonPluginPreviewsDir,
  resolveDaemonResourceRoot,
  resolveDataDir,
} from './daemon-paths.js';
import {
  isStaticSpaFallbackRequest,
  registerStaticSpaFallback,
  resolveStaticSpaFallbackPath,
} from './static-spa.js';
export {
  isStaticSpaFallbackRequest,
  resolveStaticSpaFallbackPath,
} from './static-spa.js';
import {
  createCompatApiError,
  createCompatApiErrorResponse,
  sendApiError,
} from './http/api-errors.js';
export {
  createCompatApiError,
  createCompatApiErrorResponse,
} from './http/api-errors.js';
import {
  applyBakedPreviews,
  resolvePluginPreviewsDir,
  PLUGIN_PREVIEWS_ROUTE,
} from './plugins/plugin-preview-bakes.js';
import { userFacingAgentLabel } from './user-facing-agent-label.js';
import {
  buildBrowserUseRunState,
  collectBrowserUseDiscoveryFacts,
  isBrowserUseRequested,
  renderBrowserUseUnavailablePrompt,
} from './browser/index.js';
import {
  UPLOAD_DIR,
  composeChatAgentTextPayload,
  composeLiveInstructionPrompt,
  formatDesignFilesWorkspaceHint,
  formatProjectAttachmentHint,
  normalizeCommentAttachments,
  renderCommentAttachmentHint,
  resolveChatExtraAllowedDirs,
  describeStablePromptCache,
  designSystemIdFromPluginSnapshot,
  resolveEffectiveDesignSystemSelection,
  resolveResearchCommandContract,
  resolveSafeProjectAttachments,
  resolveSafePromptImagePaths,
  resolveOdNextRequestUserPrompt,
  excludeAcpImagePathsAlreadyDeliveredAsResources,
  selectPromptImagePaths,
} from './runtimes/chat-prompt-inputs.js';
import {
  recordPromptDeliveredAtSpawn,
  runtimeReadsPlainTextPromptFromStdin,
  applyClaudeStreamJsonRunBookkeeping,
  assertValidRuntimeDefFirstOutputTimeoutMs,
  assertValidRuntimeDefInactivityTimeoutMs,
  classifyChatRunCloseStatus,
  resolveActiveInactivityTimeoutMs,
  resolveChatRunArtifactQuietPeriodMs,
  resolveChatRunFirstOutputTimeoutMs,
  resolveChatRunInactivityTimeoutMs,
  runtimeEmissionCountsAsAgentProgress,
  resolveChatRunShutdownGraceMs,
} from './runtimes/chat-run-lifecycle.js';
import { inheritRunIdentity } from './runtimes/chat-run-records.js';
// Shared with `POST /api/runs/:id/steer` so the opening prompt and a B11
// mid-turn steering frame are encoded by the same writer.
import { encodeStreamJsonUserMessage } from './runtimes/run-steering.js';
import { assertOdNextSemanticRequestFactProducerCoverage } from './runtimes/od-next-exact-input.js';
import {
  normalizeRunContextSelection,
  renderRunContextPrompt,
} from './runtimes/chat-run-context.js';
import {
  daemonAgentPayloadToPersistedAgentEvent,
  persistRunEventToAssistantMessage,
  flushRunMessageEvents,
  finalizeRunMessageEvents,
  markAssistantMessageRunning,
  persistRunFailureClassification,
  pinAssistantMessageOnRunCreate,
} from './runtimes/chat-run-messages.js';
import { withFailureStderrTail } from './run-diagnostics.js';
import {
  createRunSideEffectLedger,
  foldEventIntoRunSideEffectLedger,
  resolveRunProjectKindForAnalytics,
  retryFinalResultForRunStatus,
  runArtifactCountForRun,
  runAdmissionEvidenceForRun,
  runDesignSystemCreatedForRun,
  runFilesWrittenForRun,
  runWrittenPathsForRun,
  runPreviewModuleCountForRun,
  runRetryEventsForAnalytics,
  runSideEffectsForRun,
  scanRunEventsForFinishedProps,
  scanRunEventsForRetrySideEffects,
} from './runtimes/run-lifecycle-analytics.js';
export {
  composeChatAgentTextPayload,
  composeLiveInstructionPrompt,
  formatDesignFilesWorkspaceHint,
  formatProjectAttachmentHint,
  normalizeCommentAttachments,
  renderCommentAttachmentHint,
  resolveChatExtraAllowedDirs,
  describeStablePromptCache,
  designSystemIdFromPluginSnapshot,
  resolveEffectiveDesignSystemSelection,
  resolveResearchCommandContract,
  resolveSafeProjectAttachments,
  resolveSafePromptImagePaths,
  excludeAcpImagePathsAlreadyDeliveredAsResources,
  selectPromptImagePaths,
} from './runtimes/chat-prompt-inputs.js';
export {
  applyClaudeStreamJsonRunBookkeeping,
  assertValidRuntimeDefFirstOutputTimeoutMs,
  assertValidRuntimeDefInactivityTimeoutMs,
  classifyChatRunCloseStatus,
  resolveActiveInactivityTimeoutMs,
  resolveChatRunArtifactQuietPeriodMs,
  resolveChatRunFirstOutputTimeoutMs,
  resolveChatRunInactivityTimeoutMs,
  runtimeEmissionCountsAsAgentProgress,
} from './runtimes/chat-run-lifecycle.js';
export {
  renderRunContextPrompt,
} from './runtimes/chat-run-context.js';
export {
  daemonAgentPayloadToPersistedAgentEvent,
  persistRunEventToAssistantMessage,
  pinAssistantMessageOnRunCreate,
} from './runtimes/chat-run-messages.js';
export {
  resolveRunProjectKindForAnalytics as __forTestResolveRunProjectKindForAnalytics,
  retryFinalResultForRunStatus as __forTestRetryFinalResultForRunStatus,
  runRetryEventsForAnalytics as __forTestRunRetryEventsForAnalytics,
  scanRunEventsForFinishedProps as __forTestScanRunEventsForFinishedProps,
  scanRunEventsForRetrySideEffects as __forTestScanRunEventsForRetrySideEffects,
} from './runtimes/run-lifecycle-analytics.js';

export { resolveProjectRoot };
import { createCommandInvocation } from '@open-design/platform';
import { SIDECAR_ENV } from '@open-design/sidecar-proto';
import {
  buildLiveArtifactsMcpServersForAgent,
  checkPromptArgvBudget,
  checkWindowsCmdShimCommandLineBudget,
  checkWindowsDirectExeCommandLineBudget,
  detectAgents,
  getAgentDef,
  isKnownModel,
  isKnownReasoningEffort,
  isKnownServiceTier,
  applyAgentLaunchEnv,
  resolveAgentLaunch,
  sanitizeCustomModel,
  spawnEnvForAgent,
} from './agents.js';
import {
  findKnownModel,
  getRememberedLiveModels,
  preferFreshLiveModels,
  rememberLiveModels,
  resolveDefaultModelFromOptions,
  resolveModelForAgent,
  resolveModelForServiceTier,
} from './runtimes/models.js';
import { loadMmdRouteLaunchEnv } from './runtimes/mmd-routes.js';
import { preflightCodexDefaultModel } from './runtimes/codex-model-preflight.js';
import { preparePromptFileForAgent } from './runtimes/prompt-file.js';
import {
  createExecutionIsolation,
  decodeOwnership,
  encodeOwnership,
  isolationErrorCode,
  type CreateExecutionIsolationDeps,
  type ExecutionIsolation,
  type IsolationHandle,
} from './services/execution-isolation/index.js';
import { writeManagedProjectFileNoFollow } from './services/execution-isolation/nofollow.js';
import { userRuntimeHomes } from './services/user-runtime-homes.js';
import { TerminalControlSequenceStripper } from './runtimes/terminal-control.js';
import { stampToolTiming } from './runtimes/tool-timing.js';
import {
  extractPlainStreamArtifacts,
  persistPlainStreamArtifactList,
  plainStdoutFromRunEvents,
} from './runtimes/plain-stream.js';
import { projectResourceIdFor } from './integrations/native-hub-team-projects.js';
import { migrateLegacyDataDirSync } from './migration/index.js';
import {
  consumedImportNonces,
  getDesktopAuthSecret,
  isDesktopAuthGateActive,
  isDesktopAuthRegistered,
  pruneExpiredImportNonces,
  resetDesktopAuthForTests,
  setDesktopAuthSecret,
  signDesktopImportToken,
  verifyDesktopImportToken,
} from './desktop-auth.js';
import { normalizeDaemonBindHost } from './daemon-startup.js';
export {
  isDesktopAuthGateActive,
  isDesktopAuthRegistered,
  resetDesktopAuthForTests,
  setDesktopAuthSecret,
  signDesktopImportToken,
  verifyDesktopImportToken,
} from './desktop-auth.js';
import {
  normalizeTelemetryAppVersionInfo,
  readCurrentAppVersionInfo,
  UNKNOWN_APP_VERSION,
} from './app-version.js';
import {
  findSkillById,
  listSkills,
  resolveSkillId,
  splitDerivedSkillId,
} from './skills.js';
import {
  resolveSkillCatalogScope,
  verifyStagedCatalogScopeForRun,
  type RunActorWorkspaceMembership,
  type SkillCatalogScope,
  type SkillCatalogWorkspaceBinding,
} from './skill-catalog-scope.js';
import {
  activateWorkspaceTeamSkillIfStillShared,
  resolveAndActivateWorkspaceTeamSkill,
  skillIdFromWorkspaceTeamBinding,
  workspaceTeamSkillBindingActivationFence,
  workspaceTeamSkillBindingResourceId,
} from './skills/workspace-team-binding.js';
import { validateLinkedDirs } from './linked-dirs.js';
import { installFromTarget, uninstallById, sanitizeRepoName } from './library-install.js';
import {
  buildWindowsFolderDialogCommand,
  parseFolderDialogStdout,
  parseLinuxFolderDialogResult,
} from './native-folder-dialog.js';
import {
  AssetCacheError,
  assetCacheRewriteUrl,
  createPluginAssetCache,
  isCacheableExternalUrl,
} from './plugins/plugin-asset-cache.js';
import { defaultMediaExecutionPolicy, parseMediaExecutionPolicyInput } from './media/policy.js';
import {
  applySandboxRuntimeEnv,
  ensureSandboxRuntimeDirs,
  isSandboxModeEnabled,
  resolveSandboxRuntimeConfig,
} from './sandbox-mode.js';
import {
  backfillDesignSystemWorkspaceResources,
  buildUserDesignSystemArchive,
  createUserDesignSystem,
  createUserDesignSystemRevision,
  deleteUserDesignSystem,
  digestDesignSystemContext,
  isTeamSyncedUserDesignSystem,
  LEGACY_DESIGN_SYSTEM_ARTIFACTS,
  linkUserDesignSystemProject,
  listDesignSystems,
  listUserDesignSystemFiles,
  listUserDesignSystemRevisions,
  designSystemCatalogueMissing,
  readDesignSystem,
  readDesignSystemPackageInfo,
  readDesignSystemConformanceSources,
  readDesignSystemStaticFile,
  readDesignSystemTemplatePage,
  readDesignSystemTemplatePages,
  resolveDesignSystemTemplatePage,
  readUserDesignSystemFile,
  readUserDesignSystemFileBytes,
  resolveDesignSystemAssets,
  stripPrefixAndValidateId,
  syncUserDesignSystemAssetsFromFiles,
  updateUserDesignSystem,
  updateUserDesignSystemRevisionStatus,
  writeUserDesignSystemWorkspaceClaim,
  type UserDesignSystemInput,
} from './design-systems/index.js';
import {
  createWorkspaceOwnedDesignSystem as persistWorkspaceOwnedDesignSystem,
  deleteWorkspaceOwnedDesignSystem as removeWorkspaceOwnedDesignSystem,
} from './design-systems/workspace-owned-create.js';
import { createDesignSystemGenerationJobStore } from './design-systems/generation-jobs.js';
import { createDesignSystemServerServices } from './design-systems/server-services.js';
import {
  designSystemIdFromWorkspaceTeamBinding,
  designSystemLogicalResourceId,
  runDesignSystemUserRoot,
  workspaceTeamDesignSystemBindingResourceId,
} from './design-systems/workspace-team-binding.js';
import { designSystemLivesInGitLab, ownedDesignSystemSourceIsReady } from './design-systems/team-owner-materialization.js';
import {
  createDesignSystemBackingProjectPreparer,
  createLinkedProjectTeamResourceShareService,
} from './design-systems/team-project-share.js';
import { prepareDesignTokenContractRebuild } from './design-systems/token-contract-rebuild.js';
import { registerBrandRoutes } from './brand-routes.js';
import {
  authorizeCreatedProjectWorkspace,
  bindCreatedProjectToWorkspace,
  createCreatedProjectWorkspaceResolver,
  sendCreatedProjectWorkspaceError,
} from './collab/created-project-workspace.js';
import {
  applyPlugin,
  buildConnectorProbe,
  defaultBundledRoot,
  dismissSkillPluginCandidate,
  doctorPlugin,
  FIRST_PARTY_ATOMS,
  generateSkillPluginDraft,
  getInstalledPlugin,
  getSnapshot,
  installFromLocalFolder,
  installPlugin,
  listSkillPluginCandidates,
  listInstalledPlugins,
  listIterationsForRun,
  MissingInputError,
  pluginPromptBlock,
  pruneExpiredSnapshots,
  readPluginLockfile,
  readVerifiedProjectExampleBinding,
  registerBuiltInAtomWorkers,
  registerBundledPlugins,
  registryRootsForDataDir,
  resolveLocalPluginBySource,
  restoreProjectSnapshotLink,
  resolvePluginSnapshot,
  runPipelineForRun,
  isSafePluginId,
  runStageWithRegistry,
  startSnapshotGc,
  uninstallPlugin,
} from './plugins/index.js';
import {
  activateWorkspaceTeamPluginIfStillShared,
  pluginIdFromWorkspaceTeamPluginBinding,
  resolveAndActivateWorkspaceTeamPlugin,
  resolvePluginFolder,
  resolveWorkspaceTeamPluginWithBindingGate,
  workspaceTeamPluginBindingActivationFence,
  workspaceTeamPluginBindingAllowsRead,
  workspaceTeamPluginBindingResourceId,
} from './plugins/registry.js';
import {
  marketplaceManifestUrlForRegistry,
  marketplaceRegistryIdFromUrl,
} from './plugins/marketplaces.js';
import {
  composeMemoryBody,
  extractFromMessage,
  listActiveRuleEntries,
  readMemoryConfig,
} from './memory.js';
import { runAutoExtractionCleanup } from './memory-cleanup.js';
import { createChatRunPromptComposer } from './runtimes/chat-run-prompt.js';
import { createRunEndHooks } from './runtimes/run-end-hooks.js';
import { createRunTermination } from './runtimes/run-termination.js';
import { composeCollab } from './server/compose-collab.js';
import { composeDesignSystemCatalog, composeDesignSystems } from './server/compose-design-systems.js';
import { composeGitLab } from './server/compose-gitlab.js';
import { composeIsolation } from './server/compose-isolation.js';
import { composeProjectDocs } from './server/compose-project-docs.js';
import { createChatRunStarter } from './runtimes/chat-run-start.js';
import { composeRoutines } from './server/compose-routines.js';
import { composeRuns } from './server/compose-runs.js';
import { composeTeamResources } from './server/compose-team-resources.js';
import { composeWorkspaceAuthority } from './server/compose-workspace-authority.js';
import { stagePromptImagesForSubject } from './runtimes/isolation-image-staging.js';
import { createClaudeStreamHandler } from './runtimes/claude-stream.js';
import { createAgentTitleMarkerStripper } from './title-marker.js';
import {
  createPanelGrammarStripper,
  strippingConsumedTheWholeFrame,
} from './panel-grammar-strip.js';
import { createArtifactFocusMarkerStripper } from './artifact-focus-marker.js';
import { createNextStepMarkerStripper } from './next-step-marker.js';
import { createRoleMarkerGuard } from './role-marker-guard.js';
import { createToolLoopGuard, resolveToolLoopMode, type ToolLoopVerdict } from './tool-loop-guard.js';
import { diagnoseClaudeCliFailure } from './claude-diagnostics.js';
import { loadCritiqueConfigFromEnv } from './critique/config.js';
import { reconcileStaleRuns } from './critique/persistence.js';
import { runOrchestrator } from './critique/orchestrator.js';
import { createRunRegistry } from './critique/run-registry.js';
import { handleCritiqueInterrupt } from './critique/interrupt-handler.js';
import { handleCritiqueArtifact } from './critique/artifact-handler.js';
import {
  isCritiqueEnabled,
  parseEnvEnabled,
  parseRolloutPhase,
  type SkillCritiquePolicy,
} from './critique/rollout.js';
import { narrowProjectCritiqueOverride } from './critique/spawn-inputs.js';
import { createJsonEventStreamHandler } from './runtimes/json-event-stream.js';
import {
  CODEX_APP_SERVER_STREAM_FORMAT,
  applyCodexTransportOverride,
  codexResolvedSandboxMode,
} from './runtimes/defs/codex.js';
import { attachCodexAppServerSession } from './agent-protocol/codex-app-server/session.js';
import { createCodexThreadCleanupOwner, type CodexCleanupInvocation } from './agent-protocol/codex-app-server/cleanup-owner.js';
import {
  ensureDetectedRuntimeVersions,
  getDetectedRuntimeVersions,
  ensureDetectedRuntimeCapabilities,
  setRuntimeProbeTransport,
} from './runtimes/detection.js';
import { resolveBundledOdNextRuntimeCapability } from './runtimes/od-next-capability-gate.js';
import {
  createOdNextNativeBuildPackageBindings,
  nativeBuildPackageBindingMap,
} from './strategies/od-next/native-build-package.js';
import {
  resolveAutomaticContinuationEvidence,
  type OdNextComplexProductionResolver,
  type OdNextExecutionPreflightResolver,
} from './strategies/od-next/automatic-continuation-service.js';
import {
  classifyAgentAuthFailure,
  classifyAgentServiceFailure,
  cursorAuthGuidance,
} from './runtimes/auth.js';
import { subscribe as subscribeFileEvents } from './project-watchers.js';
import { importFigmaFromBytes } from './figma/figma-import.js';
import { renderDesignSystemPreview } from './design-systems/preview.js';
import { renderDesignSystemShowcase } from './design-systems/showcase.js';
import { createChatRunService } from './runtimes/runs.js';
import { reapLeftoverAgentProcesses } from './runtimes/agent-process.js';
import { annotateProjectHtmlFiles } from './services/design-components/index.js';
import { loadDesignComponentCatalog } from './services/design-components/index.js';
import { createProjectSpecService } from './services/project-spec/index.js';
import { createArchifyDiagramRenderer } from './services/project-spec/render.js';
import { registerProjectSpecRoutes } from './routes/project/spec.js';
import { registerDevHandoffRoutes } from './routes/project/dev-handoff.js';
import { createDevHandoffService } from './services/dev-handoff/index.js';
import { designHandoffFactsFromBundle } from '@open-design/contracts';
import { createInternalRunCreationService } from './services/internal-run-service.js';
import {
  createRunAnalyticsLifecycle,
  inheritedRunLineageHints,
} from './services/run-analytics-lifecycle.js';
import {
  createOdNextRunInputProjection,
  OdNextTaskInputSnapshotError,
  removeOdNextRunInputProjection,
} from './strategies/od-next/task-input-snapshot.js';
import {
  createOdNextInitialPromptBundleService,
  resolveOdNextPromptRecipeForRun,
} from './strategies/od-next/initial-prompt-bundle-service.js';
import { createOdNextRunProtocol } from './strategies/od-next/protocol.js';
import {
  blockAutomaticContinuation,
  prepareAutomaticStrategyContinuation,
  projectStrategyTask,
  odNextTurnMayInferDirectEditCompletion,
  odNextTurnMayInferProductionCompletion,
} from './strategies/od-next/automatic-simple-production.js';
import { readOdNextRolloutPolicy } from './strategies/od-next/rollout.js';
import { createStrategyRunWriteEvidenceRecorder, strategyRunWriteEvidence } from './strategies/od-next/run-write-evidence.js';
import { recoverPlanningIntentResolution } from './strategies/od-next/intent-resolution-recovery.js';
import { isStrategyIntentResolutionRun, requiresStrategyIntentResolution, validateStrategyIntentResolutionReply } from './strategies/od-next/intent-resolution.js';
import { startIntentResolution } from './strategies/od-next/intent-resolution-store.js';
import {
  getStrategyTaskExecutionByRunId,
  reconcileStrategyTaskRunTerminal,
  isInitialStrategyTaskRun,
  InvalidStrategyTaskRecordError,
} from './strategies/task-store.js';
import {
  InvalidFrozenSkillPackageError,
  materializeFrozenSkillPackage,
  renderFrozenSkillRosterContext,
} from './strategies/od-next/frozen-skill-package.js';
import { odNextExampleReferenceFact } from './strategies/od-next/example-skill-source.js';
import { runtimeResumesSessionById } from './runtimes/types.js';
import {
  createRunLifecycleTracer,
  runLifecycleMarkersForStreamEvent,
  type RunLifecycleStreamEventMarkers,
} from './run-lifecycle-tracer.js';
import { promptBudgetAnalyticsFromDiagnostic } from './run-diagnostics.js';
import { classifyRunFailure, isResumableFailure } from './run-failure-classification.js';
import {
  deliverableSyntaxFinalizerEnabled,
  finalizeSuccessfulRunDeliverable,
} from './artifacts/successful-run-deliverable-finalization.js';
import type { PluginShareAction, ProjectConversationCreatedSsePayload } from '@open-design/contracts';
import { inferBaselineHtmlEntry, validateRunDeliverable } from './run-deliverable-validation.js';
import { runOwnerIdentity } from './runtimes/run-owner.js';
import { recordDeliverableSyntaxDelivery } from './artifacts/deliverable-syntax-metrics.js';
import {
  POST_TOOL_RESUME_CONTINUATION_PROMPT,
  decidePostToolResumeRecovery,
  decideSafeRunRetry,
} from './run-retry-policy.js';
import {
  createRunPerRequestUsageLedger,
  foldEventIntoPerRequestUsageLedger,
  scanRunEventsForUsageAnalytics,
} from './run-analytics-observability.js';
import {
  createRunArtifactBaselines,
  diffRunArtifacts,
  snapshotProjectArtifacts,
  snapshotProjectArtifactsAsync,
} from './run-artifact-fs.js';
import {
  AiHtmlVersionSnapshotError,
  artifactOriginForRun,
  snapshotAiHtmlVersionsForRun,
} from './run-html-version-snapshots.js';
import { reportRunCompletedFromDaemon } from './langfuse-bridge.js';
import {
  describeRunTelemetrySink,
  readRunTelemetrySinkConfig,
} from './langfuse-trace.js';
import { reconcileDurableRunTerminals } from './runtimes/run-terminal-reconciliation.js';
import {
  startMessageEventPayloadHeal,
  type MessageEventPayloadHealHandle,
} from './storage/message-event-payload-heal.js';
import { createTaskObservationRolloutService } from './observability/task-observation-rollout.js';
import { strategyTaskRunObservationId } from './observability/task-observation-aggregation.js';
import { collectCodexChildEvidence } from './runtimes/codex-child-evidence.js';
import {
  InvalidOdNextExactSendPromptError,
  bindOdNextExactSendPromptEvidence,
  buildPromptStackTelemetry,
} from './prompt-telemetry.js';
import { newInsertId, readAnalyticsContext, type AnalyticsContext, type AnalyticsService } from './analytics.js';
import {
  agentIdToTracking,
  modelIdForTracking,
} from '@open-design/contracts/analytics';
import {
  mergeNoProxyWithLoopbackDefaults,
  redactSecrets,
  testAgentConnection,
  testProviderConnection,
  validateBaseUrl,
  validateBaseUrlResolved,
  type ConnectionTestExecutionSubject,
} from './connectionTest.js';
import { listProviderModels } from './integrations/provider-models.js';
import { importClaudeDesignZip } from './design/index.js';
import {
  defaultBaseUrlForFinalizeProtocol,
  finalizeDesignPackage,
  FinalizePackageLockedError,
  FinalizeUpstreamError,
  isFinalizeProviderProtocol,
} from './design/index.js';
import { buildDocumentPreview } from './document-preview.js';
import { lintArtifact, renderFindingsForAgent } from './lint-artifact.js';
import { loadCraftSections, resolveCraftRequirements } from './craft.js';
import { SKILLS_CWD_ALIAS, skillCwdAliasSegment, stageActiveSkill } from './cwd-aliases.js';
import { rewritePromptHostPaths } from './services/execution-isolation/prompt-paths.js';
import { buildDesktopArtifactExportInput, buildDesktopPdfExportInput } from './pdf-export.js';
import { generateMedia } from './media/index.js';
import { resolveHyperFramesCliPath } from './media/hyperframes-runtime.js';
import { listElevenLabsVoiceOptions } from './integrations/elevenlabs-voices.js';
import { searchResearch, ResearchError } from './research/index.js';
import { openBrowser } from './browser/index.js';
import {
  AUDIO_DURATIONS_SEC,
  AUDIO_MODELS_BY_KIND,
  IMAGE_MODELS,
  MEDIA_ASPECTS,
  MEDIA_PROVIDERS,
  VIDEO_LENGTHS_SEC,
  VIDEO_MODELS,
} from './media/models.js';
import { MEDIA_PROVIDER_ENV_NAMES, writeAliases, writeConfig } from './media/config.js';
import {
  createLocalMediaCredentialResolver,
  createMediaCredentialResolver,
  observeMediaCredentials,
} from './services/media-credentials.js';
import {
  listMediaTasksByProject,
  listRecentMediaTasks,
  reconcileMediaTasksOnBoot,
} from './media/tasks.js';
import { TASK_TTL_AFTER_DONE_MS, createMediaTaskStore } from './media/task-store.js';
import {
  agentCliEnvForAgent,
  maskAppConfigCredentials,
  readAppConfig,
  readAppConfigSync,
  credentialEnvNamesForAgent,
  readPluginEnvKnobs,
  stripCredentialEnv,
  writeAppConfig,
} from './app-config.js';
import { createHubClient } from './auth/hub-client.js';
import {
  createHubCredentialSource,
  createLocalCredentialSource,
  credentialSourceEventFields,
  loginInvalidRecode,
  loginFilesEnabled,
  RunCredentialError,
} from './services/run-credentials.js';
import { createCredentialRouter } from './services/credentials/router.js';
import { createCredentialSecretVault } from './services/credentials/secret-vault.js';
import { registerCredentialRoutes } from './routes/credentials.js';
import { createRunningCredentialRevoker, credentialRevocationCheckMs } from './services/credentials/revocation.js';
import { registerRunPreferencesRoutes } from './routes/run-preferences.js';
import { createRunPreferencesStore, personalRunPreferencesFromHubSettings, runPreferencesFromAgentModels } from './services/run-preferences.js';
import { parseRouteBody } from './services/credentials/router.js';
import { loginFileEventFields } from './services/login-files.js';
import { createLoginFileWriteBacks, type LoginFileWriteBacks } from './services/login-file-writeback.js';
import {
  RoutineService,
  formatLocalProjectTimestamp,
  resolveRoutineTestFireIntervalMs,
  validateSchedule as validateRoutineSchedule,
  validateTarget as validateRoutineTarget,
} from './routines.js';
import { buildMcpInstallPayload } from './mcp-install-info.js';
import { createDiagnosticsExportHandler, buildAutomaticDiagnosticSources, resolveDaemonPreviousLogPath } from './diagnostics-export.js';
import { AutomaticDiagnostics } from './services/automatic-diagnostics.js';
import { createDiagnosticRunObserver, diagnosticFaultFromApi, diagnosticFaultFromLifecycle } from './services/diagnostic-faults.js';
import { diagnosticRelayUrl } from './integrations/diagnostic-relay.js';
import { automaticDiagnosticsConsent, observeAppConfig } from './app-config.js';
import { observeApiFailures } from './http/api-failure-journal.js';
import { configureDiagnosticsEvidence } from './services/diagnostics-evidence.js';
import { beginDaemonHealthSession } from './services/daemon-health.js';
import { readSqlitePageStats } from './storage/db-inspect.js';
import {
  CHAT_SCROLL_FORENSICS_PATH,
  chatScrollForensicsBodyParser,
  chatScrollForensicsHandler,
} from './diagnostics-client-evidence.js';
import { DIAGNOSTIC_DELIVERY_LOG_PREFIX, DIAGNOSTICS_EXPORT_PATH } from '@open-design/diagnostics';
import {
  FLOW_INTERNAL_ACCESS,
  createProjectArchiveStream,
  createBatchArchiveStream,
  createProjectFolder,
  decodeMultipartFilename,
  deleteProjectFile,
  assertSandboxProjectRootAvailable,
  deleteProjectFolder,
  detectEntryFile,
  ensureProject,
  ensureProjectSubdir,
  isRunTouchedProjectFile,
  isSafeId,
  listFiles,
  listProjectFolders,
  mimeFor,
  parseByteRange,
  projectDir,
  readProjectFile,
  renameProjectFile,
  removeProjectDir,
  resolveProjectDir,
  SandboxImportedProjectError,
  sanitizeName,
  sanitizePath,
  searchProjectFiles,
  stageProjectDirsForDelete,
  resolveProjectFilePath,
  writeProjectFile,
  reconcileHtmlArtifactManifest,
  patchArtifactManifestMetadata,
  installGitLabCloneResolver,
  isGitLabBacked,
} from './projects.js';
import { createDesignConformanceService, createDesignSystemConformanceLoader } from './services/design-conformance/index.js';
import { validateArtifactManifestInput } from './artifacts/manifest.js';
import { ArtifactPublicationBlockedError } from './artifacts/publication-guard.js';
import {
  appendMessageStatusEvent,
  confirmPreviewCommentPinSeq,
  createPublicGitLabComment,
  deleteConversation,
  deletePublicGitLabComment,
  deletePreviewComment,
  deleteProject as dbDeleteProject,
  deleteWorkspaceProject,
  deleteWorkspaceResourceByResourceId,
  deleteTemplate,
  getConversation,
  getMessage,
  getMessageTelemetryFinalizationState,
  getPreviewComment,
  getPublicGitLabComment,
  getProjectCommentAnchorConversationId,
  getProjectPreviewComment,
  getProject,
  getWorkspaceDesignSystemDefault,
  setWorkspaceDesignSystemDefault,
  countWorkspaceProjectRefs,
  findTeamWorkspaceIdForProject,
  getWorkspaceProject,
  getWorkspaceProjectByProjectId,
  listWorkspaceProjectBindings,
  listFeishuIntakeBindings,
  getTemplate,
  ensureWorkspaceProject,
  ensureTeamProjectCommentConversations,
  ensureWorkspaceResource,
  getWorkspaceResource,
  getWorkspaceResourceByResourceId,
  insertConversation,
  claimConversationOwner,
  insertProject,
  insertRoutine,
  insertRoutineRun,
  insertScheduledRoutineRun,
  recordRoutineSkip,
  clearRoutineLastSkip,
  refreshRoutineOwnerUser,
  insertTemplate,
  latchConversationIntentSignals,
  latestTodoWriteInputForConversation,
  readConversationIntentSignals,
  findTemplateByNameAndProject,
  updateTemplate,
  listProjectsAwaitingInput,
  listConversations,
  listLatestProjectRunStatuses,
  listMessages,
  listPreviewComments,
  listPublicGitLabComments,
  listProjectPreviewComments,
  listProjects,
  listUnboundProjects,
  listTeamWorkspaceProjectShares,
  listTeamWorkspaceResourceWorkspaceIds,
  listWorkspaceProjects,
  listWorkspaceResources,
  listRoutines,
  listRoutineRuns,
  listTabs,
  listTemplates,
  getLatestRoutineRun,
  getRoutine,
  mergeSyncedPreviewComment,
  normalizeConversationSessionMode,
  deleteRoutine as dbDeleteRoutine,
  openDatabase,
  reorderPreviewComment,
  repairTeamProjectCommentAnchorConversations,
  setTabs,
  SYNC_KEEPS_UPDATED_AT,
  updateConversation,
  updatePublicGitLabComment,
  updatePreviewCommentAnchor,
  updatePreviewCommentStatus,
  updateProject,
  updateWorkspaceProject,
  setWorkspaceProjectMetadataRefreshPending,
  updateWorkspaceResource,
  rebindWorkspaceProject,
  updateRoutine,
  updateRoutineRun,
  clearAgentSession,
  upsertAgentSession,
  upsertMessage,
  upsertPreviewComment,
  getLatestConversationIdForProject,
  ensureProjectCommentRoutingConversation,
  userRequestBeforeAssistantMessage,
  setMessageHistoryVersionId,
} from './db.js';
import {
  createPhysicalAgentSessionUsageTracker,
  computeIncludeStable,
  hashStableInstructions,
  persistCapturedAgentSession,
  resolveAgentResumeContext,
  resolveAgentResumeFailurePolicy,
  resolveAgentResumePromptPolicy,
  resolveResumeContinuationSeed,
} from './agent-session-resume.js';
import {
  initialNativeSessionRecoveryMetadata,
  markNativeSessionAutoReseeded,
  markNativeSessionCaptured,
} from './native-session-recovery.js';
import {
  createLiveArtifact,
  deleteLiveArtifact,
  ensureLiveArtifactPreview,
  getLiveArtifact,
  listLiveArtifacts,
  listLiveArtifactRefreshLogEntries,
  readLiveArtifactCode,
  recoverStaleLiveArtifactRefreshes,
  updateLiveArtifact,
} from './live-artifacts/store.js';
import { refreshLiveArtifact } from './live-artifacts/refresh-service.js';
import {
  sendLiveArtifactRouteError,
  setLiveArtifactCodeHeaders,
  setLiveArtifactPreviewHeaders,
} from './live-artifacts/http-helpers.js';
import { registerActiveContextRoutes } from './routes/active-context.js';
import { registerAutomationRoutes } from './routes/automation.js';
import { registerAttributionRoutes } from './routes/attribution.js';
import { registerDaemonRoutes } from './routes/daemon.js';
import { registerDesignSystemRoutes } from './routes/design-systems.js';
import { createDesignRuntimeStore, DesignRuntimeProjectNotFoundError } from './storage/design-runtime-store.js';
import { agentLoginHealthStore, createAgentLoginHealthStore, installAgentLoginHealthStore } from './services/agent-login-health.js';
import { AgentNotConnectedError, createAgentAccessService, selectRunAgent } from './services/agent-access.js';
import { registerAgentAccessRoutes } from './routes/agent-access.js';
import { createProjectHistoryService, type ProjectHistoryService } from './services/project-history/index.js';
import { ProjectHistoryError as GitLabProjectHistoryError } from './services/project-history/git.js';
import { cloneMaxBytesFromEnv, createCloneService, isUserCloneCwd, type GitLabProjectRecord } from './services/gitlab/clone.js';
import { createWarmGitLabClone } from './services/gitlab/warm.js';
import { probeScope } from './routes/project/gitlab.js';
import { createGitRemote } from './services/gitlab/git-remote.js';
import { GitLabLeaseError, createTokenLeaseService } from './services/gitlab/token-lease.js';
import { createAgentGitLabRead } from './services/gitlab/agent-read/index.js';
import { createAgentReadGitTool } from './services/gitlab/agent-read/git-tool.js';
import { agentGitLabReadPromptContext } from './services/gitlab/agent-read/prompt-context.js';
import { registerGitLabReadRoutes } from './gitlab-read-routes.js';
import { registerGitLabReadConfigRoutes } from './gitlab-read-config-routes.js';
import { createLocalGitLabReadCredentialSource } from './services/gitlab/agent-read/local-credential.js';
import { createGitLabApi, createGitLabReadApi } from './services/gitlab/gitlab-api.js';
import { persistGitLabProviderMetadataRefresh } from './services/gitlab/project-metadata-persistence.js';
import { createAuthenticatedGitLabProjectMetadataRefresh, createGitLabVisibilityService } from './services/gitlab/visibility.js';
import {
  publicGitLabCommentBodyParser,
  registerPublicGitLabProjectRoutes,
} from './routes/public-gitlab-project.js';
import {
  createGitLabRelocationService,
  GitLabRelocationError,
  relocatedProjectMetadata,
  type GitLabRelocationIntent,
} from './services/gitlab/relocate.js';
import { createScaffoldService, createScaffoldStore, slugifyProjectName, type ScaffoldService, type ScaffoldInput } from './services/gitlab/scaffold-index.js';
import { createRepositoryAssociationService, type RepositoryAssociationService } from './services/gitlab/associate.js';
import { clearConnectMetadata, finishConnectProject, patchScaffoldMetadata, preflightConnect, projectRecordForScaffold, CONNECT_PENDING_KEY, type ConnectSource } from './services/gitlab/connect.js';
import { gitLabWorkspaceDestination } from './services/gitlab/workspace-destination.js';
import type { GitLabProjectMetadata, ProjectMetadata } from '@open-design/contracts';
import { createOwnLineService } from './services/gitlab/own-line.js';
import { createWorkService } from './services/gitlab/work.js';
import { createResolveService, type CombineRunReservation, type ResolveService } from './services/gitlab/resolve.js';
import {
  deleteProjectGitLabRelocation,
  getDesignSystemGitLab,
  getProjectGitLabRelocation,
  getProjectGitLabRelocationByRemoteId,
  getProjectGitLabScaffold,
  insertProjectGitLabRelocation,
  listProjectGitLabSyncUsers,
  type ProjectGitLabRelocationRow,
} from './db.js';
import { createPublishService, type MergePolicy } from './services/gitlab/publish.js';
import { createDesignSystemGitLabRegistry, type DesignSystemGitLabRegistry } from './services/design-systems/gitlab/registry.js';
import type { DesignSystemGitLabRecord } from './services/design-systems/gitlab/layout.js';
import { createDesignSystemGitLabDeleteGate, repairDesignSystemGitLabBindings } from './services/design-systems/gitlab/lifecycle.js';
import { createDesignSystemGitLabCopyService } from './services/design-systems/gitlab/copy.js';
import { createDesignSystemGitLabRefreshService } from './services/design-systems/gitlab/refresh.js';
import { createDesignSystemGitLabAuthorityGate } from './services/design-systems/gitlab/authority.js';
import { createDesignSystemGitLabRelocationService } from './services/design-systems/gitlab/relocate.js';
import { createDesignSystemVersionsService, type DesignSystemVersionsServiceWithHook } from './services/design-systems/gitlab/versions.js';
import { createBulkUpgradeService, type BulkUpgradeService } from './services/design-systems/gitlab/bulk-upgrade.js';
import { designSystemCloneId, designSystemIdFromCloneId } from './services/design-systems/gitlab/layout.js';
import { createDesignSystemOwnLineSync } from './services/design-systems/gitlab/own-line-sync.js';
import {
  readDesignSystemCatalogueBase,
  refreshDesignSystemCatalogueFromClone,
  resolveGitLabDesignSystemCatalogueRoot,
  withDesignSystemCatalogueLock,
} from './services/design-systems/gitlab/catalogue-refresh.js';
import { readHead as readRepoHead } from './services/project-history/repo.js';
import { remoteTrackingRef } from './services/gitlab/refs.js';
import { registerDesignSystemGitLabRoutes, registerDesignSystemUpdatesRoute } from './routes/design-system-gitlab.js';
import { createReviewService } from './services/gitlab/review.js';
import { createReviewEventReporter } from './services/gitlab/review-events.js';
import { creatableWorkspaceIdForGroup, mergePolicyFor as resolveMergePolicy, workspaceIdForGroup as resolveWorkspaceIdForGroup } from './services/gitlab/merge-policy.js';
import { pagesUrlForRef } from './services/gitlab/pages-ci.js';
import { ownBranchFor } from './services/gitlab/refs.js';
import { cssLocalRefs, htmlLocalRefs } from './services/project-history/html-local-refs.js';
import { getProjectGitLabSync as getProjectGitLabSyncRow } from './db.js';
import { createGitLabResourcePublishAdapter } from './collab/gitlab-resource-publish-adapter.js';
import { createRequireGitLabScope, type RequireGitLabScope } from './auth/gitlab-scope.js';
import type { ResourcePublishAdapter } from './collab/publish-scheduler.js';
import { lastKnownGitLabPagesUrl, lastKnownGitLabUrl } from './auth/resolve-principal.js';
import { decodeDesignRuntimeSource } from './services/design-runtime/source-text.js';
import { createProjectDesignRuntimeService } from './services/design-runtime/project-service.js';
import { readBoundedPreviewSource, readBoundedProjectSourceBytes } from './services/design-runtime/preview-source.js';
import { DesignPreviewError } from './services/design-runtime/preview-preparation.js';
import { observeInstalledTargetPackages } from './services/design-runtime/installed-package-observer.js';
import { registerHostToolsRoutes } from './routes/host-tools.js';
import { registerPluginAssetRoutes } from './routes/plugins/assets.js';
import { registerPluginMarketplaceRoutes } from './routes/plugins/marketplaces.js';
import { registerPluginEventRoutes, registerPluginRoutes, registerProjectPluginRoutes } from './routes/plugins/index.js';
import { registerPluginRunRoutes } from './routes/plugin-runs.js';
import { registerMcpRoutes } from './mcp-routes.js';
import { registerXaiRoutes } from './routes/xai.js';
import { registerLiveArtifactRoutes } from './routes/live-artifact.js';
import { registerDeliverableSyntaxToolRoutes } from './routes/deliverable-syntax-tool.js';
import { registerDesignSystemToolRoutes } from './routes/design-system-tool.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerProjectRoutes, registerProjectArtifactRoutes, registerProjectFileRoutes, registerProjectUploadRoutes, createEnforceWorkspaceProjectMutation, ARTIFACT_OWNER_ID_RE } from './routes/project/index.js';
import { registerProjectChatArtifactRoutes } from './routes/project/chat-artifacts.js';
import { createChatArtifactBlobStore } from './chat-artifacts/blob-store.js';
import { resolveChatArtifactQuota } from './chat-artifacts/quota.js';
import {
  resolveChatArtifactMaintenanceIntervalMs,
  startChatArtifactMaintenance,
} from './chat-artifacts/maintenance.js';
import {
  captureRunChatArtifactSnapshots,
  type CaptureRunChatArtifactsReport,
} from './chat-artifacts/run-capture.js';
import { associateRunProducedFiles } from './runtimes/run-produced-files.js';
import { chatArtifactCaptureResultProps } from './chat-artifacts/telemetry.js';
import { freezeAndRenderChatArtifactCovers } from './chat-artifacts/cover.js';
import { setMessageArtifactHtmlVersionIds } from './chat-artifacts/store.js';
import { registerUserSettingsRoutes, type RegisterUserSettingsRoutesDeps } from './routes/user-settings.js';
import { registerFeishuLinkRoutes } from './routes/feishu-link.js';
import { registerFeishuSpacesRoutes } from './routes/feishu-spaces.js';
import { registerProjectFeishuBotRoutes } from './routes/project/feishu-bot.js';
import { registerProjectDevTicketRoutes } from './routes/project/dev-tickets.js';
import { registerFigUploadParser } from './routes/fig-upload.js';
import { registerFigLibraryRoutes } from './routes/fig-library.js';
import { registerFeishuGateRoutes } from './routes/feishu-gate.js';
import { feishuCommentsBodyParser, registerFeishuCommentsRoutes } from './routes/project/feishu-comments.js';
import { feishuRequirementBodyParser, registerFeishuRequirementsRoutes } from './routes/project/feishu-requirements.js';
import { createAgentLoginService } from './services/agent-login.js';
import { registerWorkspaceSettingsRoutes } from './routes/workspace-settings.js';
import { registerWorkspaceDesignSystemDefaultRoutes } from './routes/workspace-design-system-default.js';
import { registerDaemonIsolationRoutes } from './routes/daemon-isolation.js';
import { createHubTargetResolver } from './auth/hub-target.js';
import { registerFinalizeRoutes, registerImportRoutes, registerProjectExportRoutes } from './import-export-routes.js';
import { registerHandoffRoutes } from './routes/handoff.js';
import { EmptyTranscriptError, synthesizeHandoffPrompt } from './design/index.js';
import { TranscriptExportLockedError } from './transcript-export.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerRunRoutes, type CapturedRunMutationAuthority } from './routes/runs.js';
import { registerStrategyRolloutRoutes } from './routes/strategy-rollout.js';
import { registerTerminalRoutes } from './routes/terminal.js';
import { registerBrowserSessionRoutes } from './routes/browser-sessions.js';
import { registerSpecSnapshotRoutes } from './routes/spec-snapshots.js';
import { registerProjectFlowRoutes } from './routes/project-flow.js';
import { createProjectFlowService } from './services/project-flow.js';
import { loadProjectFlowProvenanceKey } from './services/project-flow-provenance-key.js';
import { parseSessionEncKey } from './auth/session-cipher.js';
import { createSpecSnapshotService, SpecSnapshotError } from './services/spec-snapshots.js';
import { createTerminalService } from './terminals.js';
import { createBrowserSessionService } from './browser-sessions.js';
import { registerSocialShareRoutes } from './routes/social-share.js';
import { PUBLIC_SHARE_API_PATH_RE, PUBLIC_SHARE_FILE_API_PATH_RE, registerShareRoutes, teamShareProjectId } from './routes/share.js';
import { registerOpenDesignPublicMetadataRoutes } from './routes/open-design-public-metadata.js';
import { registerWhatsNewRoutes } from './routes/whats-new.js';
import { registerMemoryRoutes } from './routes/memory.js';
import {
  createCollabPresenceCloudClient,
  registerCollabPresenceRoutes,
} from './routes/collab-presence.js';
import {
  registerCollabSyncRoutes,
  type OwnLineWriterAnswer,
} from './routes/collab-sync.js';
import {
  emitWorkspaceEventToAllScopes,
  emitWorkspaceEventToScope,
  registerCollabContextRoutes,
} from './routes/collab-context.js';
import { registerTeamResourceRoutes } from './routes/team-resources.js';
import { registerTeamResourceShareRoutes } from './routes/team-resource-share.js';
import { createCollabRuntime } from './collab/runtime.js';
import { CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL, createConversationOwnershipGate } from './collab/conversation-ownership.js';
import {
  createActiveWorkspaceSelectionStore,
} from './collab/active-workspace-selection.js';
import {
  headerValue,
  localWorkspaceAccessLevelForRole,
  resolveOptionalLocalWorkspaceRequestAuthority,
  workspaceResourceContext,
  workspaceResourceContextFromRequest,
} from './collab/workspace-resource-mutation.js';
import {
  createAuthorizeProjectRequest,
} from './collab/project-request-authority.js';
import { unsavedMessagesDiagnostic } from './services/unsaved-messages-diagnostic.js';
import {
  createGitLabOwnLineAccessCheck,
  gitLabProjectPreparing,
  GITLAB_OWN_LINE_MIN_ACCESS_LEVEL,
  isDesignSystemGitLabProject,
  isGitLabOwnLineProject,
} from './collab/gitlab-own-line-authority.js';
import { withLastKnownWorkspaceContext, type WorkspaceContextProvider } from './collab/workspace-context.js';
import {
  createWorkspaceTypeRegistry,
  impossibleTeamShareRows,
  projectCollabScope,
} from './collab/team-share-scope.js';
import { resolveWorkspaceScope } from './collab/workspace-scope.js';
import {
  pinRunWorkspaceScopeForProject,
  type RunWorkspaceScope,
} from './runtimes/project-workspace-scope.js';
import {
  createWorkspaceDirectoryAuthorityBroker,
  createWorkspaceContextProviderFromEnv,
  fetchNativeHubWorkspaceDirectory,
  resolveNativeHubWorkspaceEventsEndpoint,
  nativeHubWorkspaceDirectoryIdentity,
  workspaceContextFromDirectoryItem,
  type WorkspaceDirectoryFetchResult,
} from './collab/native-hub-workspace-context.js';
import { verifyWorkspaceRequestContext } from './collab/request-workspace-context.js';
import {
  AUTHORITATIVE_PROJECT_PRESENCE_CAPABILITY,
  startHubEventsSubscriber,
  WORKSPACE_DIRECTORY_EVENTS_CAPABILITY,
} from './collab/hub-events-subscriber.js';
import {
  createWorkspaceAuthorityHealthCoordinator,
  resolveWorkspaceAuthorityCacheMode,
} from './collab/workspace-authority-health.js';
import {
  recordWorkspaceAuthorityDecision,
  recordWorkspaceAuthorityInvalidation,
  recordWorkspaceAuthorityRealtimeTransition,
  recordWorkspaceAuthorityRevocationClear,
  recordWorkspaceAuthoritySuppressedRequest,
} from './metrics/workspace-authority.js';
import {
  createWorkspaceHubSubscriptionManager,
  type WorkspaceHubSubscriptionManager,
} from './collab/workspace-hub-subscriptions.js';
import { createSwrCache } from './collab/swr-cache.js';
import {
  COLLAB_HUB_FANOUT_CONCURRENCY,
  ConcurrencyGate,
} from './collab/concurrency-gate.js';
import {
  createTeamResourceListCache,
  invalidateTeamResourceListingCaches,
} from './collab/team-resource-list-cache.js';
import { createNativeHubResourcePullBatcher } from './collab/native-hub-resource-pull-batcher.js';
import {
  createRememberedTeamResourceScopes,
  type RememberedTeamResourceScopeLease,
} from './collab/remembered-team-resource-scopes.js';
import { readNativeHubControlApiContext } from './integrations/native-hub-context.js';
import { createEventRefreshCoordinator } from './collab/event-refresh-coordinator.js';
import { createWorkspaceExactAuthorityCache, type WorkspaceExactAuthorityCache } from './collab/workspace-exact-authority-cache.js';
import { recoverPersistedTeamShareOwnership } from './collab/persisted-team-share.js';
import { resolveProjectShareDir } from './collab/project-share-dir.js';
import { createTeamProjectsLister } from './collab/team-projects.js';
import {
  createTeamResourceShareService,
  teamResourceRequestScopeFromContext,
  teamResourceRequestScopeForWorkspaceId,
  unshareIfCurrentlyShared,
  type TeamResourceRequestScope,
  type TeamResourceShareRecord,
  type TeamResourceSharedReadOptions,
  type TeamResourceShareService,
} from './collab/team-resource-share.js';
import {
  materializeWorkspaceScopedTeamResource,
  readTeamResourceMaterialization,
  teamResourceMaterializationDir,
  teamResourceSourceKey,
  teamResourceWorkspaceRoot,
} from './collab/team-resource-materialization.js';
import { createTeamResourceVersionStore } from './collab/team-resource-version-store.js';
import {
  contextToResourceHubPrincipal as unboundResourceHubPrincipal,
  bindResourceHubSession,
  resourceHubSessionReader,
  resourceHubAuthorityPartitionKey,
  type ResourceHubPrincipal,
} from './collab/resource-principal.js';
import { createNativeHubCollabService } from './collab/native-hub-service.js';
import {
  commentRelayLocalBindingMatches,
  createCommentRelayOutboxStore,
} from './collab/comment-relay-outbox.js';
import { createWorkspaceInvalidationPoller } from './collab/workspace-invalidation-poller.js';
import { createWorkspaceExactContextCache, type WorkspaceExactContextCache } from './collab/workspace-exact-context-cache.js';
import {
  createWorkspaceTeamResourceEventCoordinator,
  reconcileWorkspaceResourcesWithRemote,
  type LocalTeamResourceBinding,
  type MaterializedTeamResourceRef,
  type WorkspaceTeamResourceRefreshReason,
} from './collab/workspace-resources-reconciler.js';
import { createNativeHubCollabClientFromEnv } from './collab/native-hub-collab-client.js';
import {
  createScopedNativeHubTeamProjectCatalogClientCache,
  createNativeHubTeamProjectCatalogClientFromEnv,
  createNativeHubTeamProjectCatalogFromEnv,
} from './collab/native-hub-team-projects.js';
import { createTeamProjectsChangeEmitter } from './collab/team-projects-change-emitter.js';
import { registerTelemetryRoutes } from './routes/telemetry.js';
import {
  assembleExample,
  registerAtomRoutes,
  registerStaticResourceRoutes,
  rewriteSkillAssetUrls,
} from './routes/static-resource.js';
export { rewriteSkillAssetUrls } from './routes/static-resource.js';
import { registerRoutineRoutes, routineDbRowToContract } from './routes/routine.js';
import { createRoutineExecutionSelectionResolver } from './services/routine-execution-selection.js';
import { createRoutineOwnerActorResolver, createRoutineOwnerKeyRejectedHandler } from './services/routine-owner-actor.js';
import {
  bindProjectToPersistedAutomationWorkspace,
  normalizePersistedAutomationWorkspaceScope,
} from './automations/workspace-scope.js';
import { createPluginInstallationHelpers, normalizeProjectPluginFolderPath, resolveProjectChildDirectory } from './services/plugin-installation.js';
import { createPluginShareTaskStore } from './services/plugin-share-tasks.js';
import { getRouteRegistrationInventory, installRouteRegistrationGuard } from './route-registration-guard.js';
import { assertServerContextSatisfiesRoutes } from './route-context-contract.js';
import {
  CHAT_TOOL_ENDPOINTS,
  CHAT_TOOL_OPERATIONS,
  PROJECT_EXPORT_TOOL_ENDPOINT,
  resolveChatToolTokenTtlMs,
  toolTokenRegistry,
} from './tool-tokens.js';
import {
  allowedBrowserPorts,
  configuredAllowedOrigins,
  isAllowedBrowserOrigin,
  isLocalSameOrigin,
  isZeroConfigClipperLibraryRequest,
  parseHostHeader,
} from './origin-validation.js';
import { registerLibraryRoutes } from './routes/library.js';
import {
  libraryExtensionAllowedOrigins,
  seedLibraryExtensionOrigins,
} from './library-tokens.js';
import { listLibraryTokenOrigins } from './library-store.js';
import {
  API_TOKEN_BASIC_CHALLENGE,
  apiTokenAuthorizationMatches,
  apiTokenFromEnv,
  isApiAuthDisabled,
  isApiTokenMiddlewareEnabled,
} from './api-token-auth.js';
import { createOpenDesignPublicMetadataService } from './services/open-design-public-metadata.js';
import { createWhatsNewService } from './services/whats-new.js';
import { execCommandViaLoginShell } from './services/login-shell.js';
import {
  OFFICIAL_MARKETPLACE_ID,
  createMarketplaceSeedHelpers,
} from './plugins/marketplace-seed.js';
import { officialMarketplaceEntry } from './plugins/marketplace-catalog.js';
import { rewriteLegacyUpstreamPluginSource } from './plugins/official-plugin-source.js';
import {
  PLUGIN_SHARE_ACTION_LABELS,
  USER_PLUGIN_SOURCE_KINDS,
  copyPluginFolderForProjectContext,
  detectSkillPluginCandidateOnRunSuccess,
  ensureGhReady,
  githubRepoNameFromPluginName,
  hasGeneratedPluginArtifacts,
  isPluginAuthoringRun,
  normalizePluginShareAction,
  reconcileAssistantMessageOnRunEnd,
  renderPluginBriefTemplate,
  renderPluginSharePrompt,
} from './plugins/share-helpers.js';
import { sanitizeArchiveFilename } from './projects/archive-filename.js';
import {
  isLoopbackHostname,
  isLoopbackPeerAddress,
  requireLocalDaemonRequest,
} from './http/local-daemon-request.js';
import { renderOAuthResultPage } from './http/oauth-result-page.js';
import { bearerTokenFromRequest, createToolRequestAuth } from './http/tool-request-auth.js';
import { clearCookie, SESSION_COOKIE } from './auth/cookies.js';
import { cookieCsrfViolation } from './auth/csrf.js';
import { prepareMultiUserAuth, type PreparedMultiUserAuth } from './auth/multi-user-preflight.js';
import { createPendingLoginCache } from './auth/pending-login.js';
import { actorFromPrincipal, principalForToolGrant, projectActorFromPrincipal, requestPrincipal, sealRunActor, type Principal, type RunActor, type UserPrincipal } from './auth/principal.js';
import { currentPrincipal, hasRequestPrincipal, runWithPrincipal, runWithoutPrincipal } from './auth/principal-context.js';
import { nativeHubContextFor } from './collab/principal-native-hub-context.js';
import {
  boundPrincipalOf,
  createWorkspaceAuthorityRegistry,
  readMaxActivePrincipals,
  SINGLETON_IDENTITY_KEY,
  type WorkspaceAuthority,
  type WorkspaceAuthorityRegistry,
} from './collab/workspace-authority-registry.js';
import { createWorkspaceSelectorMiddleware } from './collab/default-workspace-headers.js';
import { workspaceContextSourceIsHub } from './collab/workspace-context-source.js';
import { createPrincipalResolver, shouldClearSessionCookie, type PrincipalResolver } from './auth/resolve-principal.js';
import { safeNextPath } from './auth/safe-next.js';
import { createSessionStore, resolveSessionAbsoluteMaxMs, type SessionStore } from './auth/session-store.js';
import { registerAuthRoutes } from './routes/auth.js';
import { validateToolTokenForPath, type ToolTokenRegistry } from './tool-tokens.js';

/**
 * `OD_PROJECT_CREATE_PREPARATION_TIMEOUT_MS` shortens the POST /api/projects
 * preparation deadline for end-to-end tests. Only a positive finite number is
 * honoured; anything else leaves the route on its production default.
 */
function projectCreatePreparationTimeoutMsFromEnv(): number | null {
  const raw = process.env.OD_PROJECT_CREATE_PREPARATION_TIMEOUT_MS;
  if (raw == null || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** @typedef {import('@open-design/contracts').ApiErrorCode} ApiErrorCode */
/** @typedef {import('@open-design/contracts').ApiError} ApiError */
/** @typedef {import('@open-design/contracts').ApiErrorResponse} ApiErrorResponse */
/** @typedef {import('@open-design/contracts').ChatRequest} ChatRequest */
/** @typedef {import('@open-design/contracts').ChatSseEvent} ChatSseEvent */
/** @typedef {import('@open-design/contracts').ProxyStreamRequest} ProxyStreamRequest */
/** @typedef {import('@open-design/contracts').ProxySseEvent} ProxySseEvent */
/** @typedef {import('@open-design/contracts').ProjectConversationCreatedSsePayload} ProjectConversationCreatedSsePayload */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = resolveProjectRoot(__dirname);
const RESOURCE_ROOT_ENV = 'OD_RESOURCE_ROOT';

const DAEMON_RESOURCE_ROOT = resolveDaemonResourceRoot({
  safeBases: [
    PROJECT_ROOT,
    resolveProcessResourcesPath(),
    process.env.OD_INSTALLATION_DIR,
  ],
});
// Built web app lives in `out/` — that's where Next.js writes the static
// export configured in next.config.ts. The folder name used to be `dist/`
// when this project shipped with Vite; the daemon serves whatever the
// frontend toolchain emits, no further config needed.
const STATIC_DIR = path.join(PROJECT_ROOT, 'apps', 'web', 'out');
// Baked plugin preview clips (scripts/bake-plugin-previews.mjs). Served at
// PLUGIN_PREVIEWS_ROUTE; their manifest rewrites html plugins' previews to a
// cheap poster + hover-play video in the home gallery.
const PLUGIN_PREVIEWS_DIR = resolveDaemonPluginPreviewsDir({
  resourceRoot: DAEMON_RESOURCE_ROOT,
  projectRoot: PROJECT_ROOT,
});
const OD_BIN = resolveDaemonCliPath();
export function resolveOpenDesignNodeBin({
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
  resourceRoot = DAEMON_RESOURCE_ROOT,
  exists = fs.existsSync,
}: {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  execPath?: string;
  platform?: NodeJS.Platform;
  resourceRoot?: string | null;
  exists?: (path: string) => boolean;
} = {}): string {
  const configured = env.OD_NODE_BIN?.trim();
  if (configured) return configured;

  const bundledName = platform === 'win32' ? 'node.exe' : 'node';
  const bundled = resourceRoot
    ? (platform === 'win32' ? path.win32 : path).join(resourceRoot, 'bin', bundledName)
    : null;
  if (bundled && exists(bundled)) return bundled;

  return execPath;
}

const OD_NODE_BIN = resolveOpenDesignNodeBin();
const SKILLS_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  'skills',
  path.join(PROJECT_ROOT, 'skills'),
);
const DESIGN_SYSTEMS_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  'design-systems',
  path.join(PROJECT_ROOT, 'design-systems'),
);
// Renderable templates pulled out of `skills/` by the skills/design-templates
// split (PR #955) so the EntryView Templates tab gets the large rendering
// catalogue and Settings → Skills only carries functional skills the agent
// invokes mid-task. See specs/current/skills-and-design-templates.md.
const DESIGN_TEMPLATES_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  'design-templates',
  path.join(PROJECT_ROOT, 'design-templates'),
);
// The app's own catalogue roots: read-only content, so a burst of catalogue
// reads shares one scan of them (see fs-scan-cache.ts).
for (const bundledRoot of [SKILLS_DIR, DESIGN_SYSTEMS_DIR, DESIGN_TEMPLATES_DIR]) {
  registerBundledScanRoot(bundledRoot);
}
const CRAFT_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  'craft',
  path.join(PROJECT_ROOT, 'craft'),
);
// User-installed skills and design systems live under the runtime data dir
// so they respect OD_DATA_DIR overrides (test isolation, packaged runs).
// Defined after RUNTIME_DATA_DIR is resolved below.
const FRAMES_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  'frames',
  path.join(PROJECT_ROOT, 'assets', 'frames'),
);
// Curated pets baked into the repo via `scripts/bake-community-pets.ts`.
// `listCodexPets` scans this in addition to `~/.codex/pets/` so the
// "Recently hatched" grid is non-empty out-of-the-box and users do not
// need to hit the "Download community pets" button to try a few pets.
const BUNDLED_PETS_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  'community-pets',
  path.join(PROJECT_ROOT, 'assets', 'community-pets'),
);
const PROMPT_TEMPLATES_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  'prompt-templates',
  path.join(PROJECT_ROOT, 'prompt-templates'),
);
const BUNDLED_PLUGINS_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  path.join('plugins', '_official'),
  defaultBundledRoot(PROJECT_ROOT),
);
const PLUGIN_REGISTRY_DIR = resolveDaemonResourceDir(
  DAEMON_RESOURCE_ROOT,
  'plugins/registry',
  path.join(PROJECT_ROOT, 'plugins', 'registry'),
);
const {
  createMarketplaceFetcher,
  defaultMarketplaceSeedConfig,
  marketplaceSeedManifestText,
} = createMarketplaceSeedHelpers({
  bundledPluginsDir: BUNDLED_PLUGINS_DIR,
  projectRoot: PROJECT_ROOT,
  pluginRegistryDir: PLUGIN_REGISTRY_DIR,
  marketplaceManifestUrlForRegistry,
  marketplaceRegistryIdFromUrl,
});

const SANDBOX_MODE_ENABLED = isSandboxModeEnabled(process.env);
const RUNTIME_DATA_DIR = resolveDataDir(process.env.OD_DATA_DIR, PROJECT_ROOT, {
  requireExplicit: SANDBOX_MODE_ENABLED,
});
configureDiagnosticsEvidence(RUNTIME_DATA_DIR);
const SANDBOX_RUNTIME = resolveSandboxRuntimeConfig(SANDBOX_MODE_ENABLED, RUNTIME_DATA_DIR);
ensureSandboxRuntimeDirs(SANDBOX_RUNTIME);
const PLUGIN_LOCKFILE_PATH = path.join(RUNTIME_DATA_DIR, 'od-plugin-lock.json');
// Canonical (realpath-resolved) form of RUNTIME_DATA_DIR for the few callers
// that compare it against a user-supplied realpath() result. On macOS, /var
// is a symlink to /private/var, so an import realpath lands in /private/var
// and would never start-with the raw RUNTIME_DATA_DIR. Keep RUNTIME_DATA_DIR
// itself as the stable, user-shaped path so OD_DATA_DIR resolution stays
// predictable; only this canonical alias is used for symlink-aware checks.
const RUNTIME_DATA_DIR_CANONICAL = (() => {
  try {
    return fs.realpathSync(RUNTIME_DATA_DIR);
  } catch {
    return RUNTIME_DATA_DIR;
  }
})();
// One-shot legacy data migration. When OD_LEGACY_DATA_DIR is set and the
// new data root is fresh (no app.sqlite), copy the 0.3.x .od/ payload
// across before SQLite opens. Synchronous on purpose: openDatabase below
// would race an async copy. See apps/daemon/src/legacy-data-migrator.ts
// and https://github.com/nexu-io/open-design/issues/710.
migrateLegacyDataDirSync({
  legacyDir: process.env.OD_LEGACY_DATA_DIR,
  dataDir: RUNTIME_DATA_DIR,
});
// Immutable chat-artifact snapshot storage. Derived from the SINGLE resolved
// data root per the repository "Daemon data directory contract" — the store
// itself has no default and would throw if handed anything else.
const CHAT_ARTIFACT_BLOBS = createChatArtifactBlobStore({ dataDir: RUNTIME_DATA_DIR });
const CHAT_ARTIFACT_QUOTA = resolveChatArtifactQuota(process.env);
const ARTIFACTS_DIR = path.join(RUNTIME_DATA_DIR, 'artifacts');
// Critique Theater artifacts intentionally live outside the static
// `/artifacts` tree. The per-run artifact endpoint is the sanctioned
// read path so project-membership, size, and CSP guards cannot be bypassed.
const CRITIQUE_ARTIFACTS_DIR = path.join(RUNTIME_DATA_DIR, 'critique-artifacts');
const PROJECTS_DIR = path.join(RUNTIME_DATA_DIR, 'projects');
const USER_SKILLS_DIR = path.join(RUNTIME_DATA_DIR, 'skills');
const USER_DESIGN_SYSTEMS_DIR = path.join(RUNTIME_DATA_DIR, 'design-systems');
// Brand metadata (brand.json + meta.json per brand) lives here; each brand
// also registers a `user:<id>` design system under USER_DESIGN_SYSTEMS_DIR.
const BRANDS_DIR = path.join(RUNTIME_DATA_DIR, 'brands');
const PLUGIN_REGISTRY_ROOTS = registryRootsForDataDir(RUNTIME_DATA_DIR);
// Disk cache + same-origin proxy for external preview media (cross-border CDN
// images/videos referenced by plugin example.html). See plugin-asset-cache.ts.
const pluginAssetCache = createPluginAssetCache({
  cacheDir: path.join(RUNTIME_DATA_DIR, 'plugin-asset-cache'),
});
// User-imported design templates mirror USER_SKILLS_DIR but are scanned
// against DESIGN_TEMPLATES_DIR rather than SKILLS_DIR so the EntryView
// Templates surface and the Settings → Skills surface stay decoupled.
const USER_DESIGN_TEMPLATES_DIR = path.join(RUNTIME_DATA_DIR, 'design-templates');
// Multi-root tuples used everywhere the daemon resolves a skill / template
// id without knowing which surface it came from. SKILL_ROOTS drives
// Settings → Skills; DESIGN_TEMPLATE_ROOTS drives the EntryView Templates
// gallery; ALL_SKILL_LIKE_ROOTS spans both for chat run system-prompt
// composition, where stored project ids
// can resolve to either root after the split.
const SKILL_ROOTS = [USER_SKILLS_DIR, SKILLS_DIR];
const DESIGN_TEMPLATE_ROOTS = [USER_DESIGN_TEMPLATES_DIR, DESIGN_TEMPLATES_DIR];
const ALL_SKILL_LIKE_ROOTS = [
  USER_SKILLS_DIR,
  USER_DESIGN_TEMPLATES_DIR,
  SKILLS_DIR,
  DESIGN_TEMPLATES_DIR,
];
// Global OD Library data root — owned, content-addressed assets captured by
// the clipper / `od library import`. Derived from RUNTIME_DATA_DIR per the
// daemon data directory contract.
const LIBRARY_DIR = path.join(RUNTIME_DATA_DIR, 'library');
fs.mkdirSync(PROJECTS_DIR, { recursive: true });
for (const dir of [USER_SKILLS_DIR, USER_DESIGN_SYSTEMS_DIR, BRANDS_DIR, USER_DESIGN_TEMPLATES_DIR, PLUGIN_REGISTRY_ROOTS.userPluginsRoot, LIBRARY_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.mkdirSync(CRITIQUE_ARTIFACTS_DIR, { recursive: true });
const designSystemGenerationJobs = createDesignSystemGenerationJobStore({
  root: USER_DESIGN_SYSTEMS_DIR,
  // A revision lands in the catalogue's `revisions/`; a concurrent catalogue
  // refresh (F14h) must not swap the directory between its copy and its write.
  createRevision: (root, id, input) => withDesignSystemCatalogueLock(
    RUNTIME_DATA_DIR,
    String(id).replace(/^user:/u, ''),
    () => createUserDesignSystemRevision(root, id, input),
  ),
});
let routineService = null;

/**
 * Resolve the daemon's public base URL — the origin the user's browser
 * (or the OAuth provider) reaches us at. Order of precedence:
 *
 *   1. `OD_PUBLIC_BASE_URL` env var. Cloud and packaged-electron deployments
 *      set this to the externally-routable URL (e.g. `https://app.example.com`).
 *   2. `req.protocol://req.get('host')` from the inbound request. Works in
 *      local dev and most reverse-proxy setups (Express respects
 *      `trust proxy` so X-Forwarded-* headers are honored).
 *
 * The OAuth callback URI is derived from this — it MUST be reachable from
 * the user's browser, otherwise the redirect after auth lands on
 * ERR_CONNECTION_REFUSED. Misconfiguration is loud: the OAuth provider
 * will reject `redirect_uri` mismatches.
 */
function getPublicBaseUrl(req) {
  const env = process.env.OD_PUBLIC_BASE_URL;
  if (env && /^https?:\/\//i.test(env)) {
    return env.replace(/\/+$/u, '');
  }
  const proto = req.protocol || 'http';
  const host = req.get('host');
  if (!host) return `http://localhost:${process.env.OD_PORT ?? '7456'}`;
  return `${proto}://${host}`;
}

const activeChatAgentEventSinks = new Map();
const activeProjectEventSinks = new Map();
// Collab realtime hop-2: subscribers to the WORKSPACE-scoped invalidation SSE
// (`GET /api/workspace/events`). Every connection is freshly verified for an
// exact Workspace/member pair; sinks are partitioned by Workspace so one
// daemon can safely serve tabs viewing A and B concurrently. Delivery is
// workspace-wide within a partition because roster, catalog, and context
// invalidations legitimately affect every member of that Workspace.
const workspaceEventSinks =
  new Map<string, Set<(payload: unknown) => void>>();
// Per-chat-run handles, keyed by runId. Lets non-stream side effects
// (live-artifact create, project events) reach back into the chat
// run's local state — currently used by the artifact quiet-period
// shortcut (#1451) so a successful artifact registration can shorten
// the inactivity watchdog without the chat path having to poll a
// store.
const activeChatRunHandles = new Map();

function emitChatAgentEvent(runId, payload) {
  const sink = activeChatAgentEventSinks.get(runId);
  if (!sink) return false;
  return sink(payload);
}

// Exported for tests covering the artifact quiet-period plumbing
// (#1451). The chat run path is a deep closure inside startServer, so
// pin the hook contract at the emit/handle boundary instead of
// driving a full fake-agent e2e for every invariant.
export const __forTestChatRunHandles = activeChatRunHandles;

export function __forTestEmitLiveArtifactEvent(
  grant: { runId?: string; projectId?: string },
  action: 'created' | 'updated' | 'deleted',
  artifact: { id: string; projectId?: string; title?: string; refreshStatus?: string },
) {
  return emitLiveArtifactEvent(grant, action, artifact);
}

function emitLiveArtifactEvent(grant, action, artifact) {
  if (!artifact?.id) return false;
  const payload = {
    type: 'live_artifact',
    action,
    projectId: artifact.projectId ?? grant.projectId,
    artifactId: artifact.id,
    title: artifact.title ?? artifact.id,
    refreshStatus: artifact.refreshStatus,
  };
  let emitted = emitProjectEvent(payload.projectId, payload);
  if (grant?.runId) emitted = emitChatAgentEvent(grant.runId, payload) || emitted;
  // After the deliverable exists, switch the chat run into a shorter
  // "quiet period" watchdog: agents sometimes keep their child process
  // alive after a successful artifact write (post-write reasoning, log
  // flushes, claude-code stream-json's idle stdin) and the 10-minute
  // default leaves the UI parked on Working until the watchdog fires
  // an unrelated "stalled" error. See #1451.
  if (action === 'created' && grant?.runId) {
    const handle = activeChatRunHandles.get(grant.runId);
    if (handle?.noteArtifactRegistered) {
      try { handle.noteArtifactRegistered(); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ }
    }
  }
  return emitted;
}

function emitLiveArtifactRefreshEvent(grant, payload) {
  if (!payload?.artifactId) return false;
  const event = {
    type: 'live_artifact_refresh',
    projectId: grant.projectId,
    ...payload,
  };
  let emitted = emitProjectEvent(grant.projectId, event);
  if (grant?.runId) emitted = emitChatAgentEvent(grant.runId, event) || emitted;
  return emitted;
}

// Broadcast an event to every SSE subscriber currently watching the given
// project's `/api/projects/:id/events` stream. The payload's `type` field
// becomes the SSE event name (see routes/project/index.ts). Used for live-artifact
// events and `conversation-created` events emitted by routine runs (#1361).
function emitProjectEvent(projectId, payload) {
  const sinks = activeProjectEventSinks.get(projectId);
  if (!sinks || sinks.size === 0) return false;
  for (const sink of Array.from(sinks)) {
    try {
      sink(payload);
    } catch {
      sinks.delete(sink);
    }
  }
  if (sinks.size === 0) activeProjectEventSinks.delete(projectId);
  return true;
}

// Broadcast a thin WORKSPACE-scoped invalidation only to the verified sink
// partition for `workspaceId`. There is deliberately no account-wide fallback:
// every producer below is attached to an explicit hub/poller/project
// scope, and broad delivery would reveal cross-workspace activity timing.
function emitWorkspaceEvent(
  workspaceId: string,
  payload: { type: string; at?: number },
): boolean {
  return emitWorkspaceEventToScope(
    workspaceEventSinks,
    workspaceId,
    payload,
  );
}

function emitWorkspaceDirectoryChanged(): boolean {
  return emitWorkspaceEventToAllScopes(workspaceEventSinks, {
    type: 'workspace-directory-changed',
    at: Date.now(),
  });
}

function hubEventRefreshToken(event: {
  type?: string;
  revision?: string;
  revisionClock?: { epoch: string; counter: string };
  workspaceMemberId?: string;
  memberId?: string;
  projectId?: string;
  resourceId?: string;
  seq?: number;
  version?: number;
  at?: string;
}): string | undefined {
  const scope = [
    event.type ?? '',
    event.workspaceMemberId ?? '',
    event.memberId ?? '',
    event.projectId ?? '',
    event.resourceId ?? '',
  ].join(':');
  if (event.revisionClock) {
    return `${scope}:clock:${event.revisionClock.epoch}:${event.revisionClock.counter}`;
  }
  if (event.revision) return `${scope}:revision:${event.revision}`;
  if (event.seq != null) return `${scope}:seq:${event.seq}`;
  if (event.version != null) return `${scope}:version:${event.version}`;
  if (event.at) return `${scope}:at:${event.at}`;
  return undefined;
}

/**
 * Hub → daemon handling for the `workspace-context-changed` event (see
 * `startHubEventsSubscriber`'s `onEvent` below). The Hub sends this same event
 * both for directory changes and membership changes (e.g. removal from a
 * team). Besides forwarding the thin signal to the web, this kicks one
 * immediate background reconciliation cycle. Request mutations independently
 * perform fresh exact-scope authority checks and do not depend on this poll.
 *
 * Extracted as its own named, exported step (rather than inlined in the
 * switch) so this invariant is directly unit-testable without standing up a
 * real hub connection.
 */
export function handleHubWorkspaceContextChanged(
  workspaceId: string,
  pollWorkspaceInvalidation: () => Promise<void>,
  invalidateWorkspaceDirectory: () => void = () => undefined,
): Promise<void> {
  // Retire the settled authority generation before either the web or the
  // daemon can start a refresh. A directory request that began before this
  // event is allowed to finish for its original caller, but the broker will
  // not let it repopulate the post-event generation.
  invalidateWorkspaceDirectory();
  emitWorkspaceEvent(
    workspaceId,
    { type: 'workspace-context-changed', at: Date.now() },
  );
  return pollWorkspaceInvalidation().catch(() => undefined);
}

/** Terminal counterpart to workspace-context-changed. */
export function handleHubWorkspaceAccessRevoked(
  workspaceId: string,
  pollWorkspaceInvalidation: () => Promise<void>,
  invalidateWorkspaceDirectory: () => void,
): void {
  invalidateWorkspaceDirectory();
  emitWorkspaceEvent(
    workspaceId,
    { type: 'workspace-context-changed', at: Date.now() },
  );
  void pollWorkspaceInvalidation().catch(() => undefined);
}

/**
 * A verified hub connection is itself a freshness boundary, including the
 * daemon's very first connection. Published content may already have changed
 * before the subscriber came online, so it catches up immediately instead of
 * waiting for a later reconnect or poll tick.
 */
// Windows ENAMETOOLONG mitigation constants
const CMD_BAT_RE = /\.(cmd|bat)$/i;
const PROMPT_TEMP_FILE = () =>
  '.od-prompt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.md';
const promptFileBootstrap = (fp) =>
  `Your full instructions are stored in the file: ${fp.replace(/\\/g, '/')}. ` +
  'Open that file first and follow every instruction in it exactly — ' +
  'it contains the system prompt, design system, skill workflow, and user request. ' +
  'Do not begin your response until you have read the entire file.';

// Load Critique Theater config once at startup so a bad OD_CRITIQUE_* value
// surfaces immediately as a boot-time RangeError instead of silently at
// run time. Default: enabled=false (M0 dark launch).
const critiqueCfg = loadCritiqueConfigFromEnv();
// Per-run baselines of the project's artifact files, captured before the agent
// runs and diffed at run-finish to derive `artifact_count` agent-agnostically
// (see `run-artifact-fs.ts`). Keyed by run id because the run-start scope and
// the run-finished analytics scope are different closures. The registry also
// flags runs that overlapped another run in the same cwd as `contended`; those
// must not trust the whole-tree diff (it would cross-attribute writes) and fall
// back to the per-run tool-stream count.
const runArtifactBaselines = createRunArtifactBaselines();
// Tracks adapter streamFormat values that have already received a one-time
// warning explaining why the Critique Theater orchestrator was bypassed.
// Adapter denylist for orchestrator routing is implicit: anything that is
// not the 'plain' streamFormat falls through to legacy single-pass.
const critiqueWarnedAdapters = new Set<string>();

// In-process registry of in-flight critique runs so the interrupt endpoint
// can cascade an AbortController to the matching orchestrator invocation.
// Created once per process; not persisted across daemon restarts.
const critiqueRunRegistry = createRunRegistry();
export const SSE_KEEPALIVE_INTERVAL_MS = 25_000;

/** Daemon credentials / deployment wiring that must never reach an agent child. Lives in runtimes/env.ts. */
export { DAEMON_ONLY_ENV_KEYS };
/**
 * On a multi-user daemon the process env may carry no provider credential a
 * child could inherit; the per-run resolution
 * (`runCredentials.resolve`) is the only source. Assigned in `startServer`
 * (not an import-time env read) so tests that set env after import still work.
 */
let agentRuntimeEnvStripsCredentials = false;
/** Test seam: flip the multi-user strip without booting a server. Returns the previous value. */
export function __setAgentRuntimeEnvStripsCredentialsForTests(next: boolean): boolean {
  const previous = agentRuntimeEnvStripsCredentials;
  agentRuntimeEnvStripsCredentials = next;
  return previous;
}

/** F13a M6: agent credential names ∪ every media provider env name. */
const AGENT_RUNTIME_STRIPPED_CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  ...CREDENTIAL_ENV_NAMES,
  ...MEDIA_PROVIDER_ENV_NAMES,
]);

export function createAgentRuntimeEnv(
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  daemonUrl: string,
  toolTokenGrant: { token?: string } | null = null,
  nodeBin: string = OD_NODE_BIN,
  inheritedEnvironment: (baseEnv?: NodeJS.ProcessEnv) => Record<string, string> = () => ({}),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = applySandboxRuntimeEnv(
    {
      ...baseEnv,
      OD_DATA_DIR: RUNTIME_DATA_DIR,
      OD_DAEMON_URL: daemonUrl,
      OD_NODE_BIN: nodeBin,
    },
    SANDBOX_RUNTIME,
  );
  Object.assign(env, inheritedEnvironment(baseEnv));
  // The daemon API token authorizes the whole non-loopback API surface. Agent
  // children receive only their run-scoped tool capability, never that broad
  // credential inherited from the daemon process (including Windows casing).
  // Likewise the multi-user session-cookie encryption key (which decrypts every
  // user's stored provider credentials) and the hub / public-origin wiring are
  // daemon-only facts, never agent input.
  // F13a M6: on a strict daemon the media provider env names
  // (`OD_*_API_KEY`, `OPENAI_API_KEY`, `FAL_KEY`, …) are stripped alongside
  // the agent credential names — a child reaches media through `od media`
  // over HTTP with its tool token, never through an inherited key.
  stripDaemonOnlyEnv(env, {
    stripCredentials: agentRuntimeEnvStripsCredentials,
    credentialNames: agentRuntimeEnvStripsCredentials
      ? AGENT_RUNTIME_STRIPPED_CREDENTIAL_NAMES
      : CREDENTIAL_ENV_NAMES,
  });
  // A GUI-launched daemon can inherit a broken PATHEXT such as `.CPL` (issue
  // #6934). Nested native commands then lose stdout/stderr or fail with
  // ERROR_NO_DATA. On Windows, recover a usable executable-extension list while
  // preserving an already-valid value and the inherited key casing.
  if (process.platform === 'win32') {
    const pathextKey =
      Object.keys(env).find((key) => key.toLowerCase() === 'pathext') ?? 'PATHEXT';
    const pathextValue = typeof env[pathextKey] === 'string' ? (env[pathextKey] as string) : '';
    if (!/\.exe/i.test(pathextValue)) {
      env[pathextKey] = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';
    }
  }
  if (SANDBOX_RUNTIME.enabled) {
    const noProxy = mergeNoProxyWithLoopbackDefaults(env.NO_PROXY ?? env.no_proxy);
    if (noProxy) {
      env.NO_PROXY = noProxy;
      if (process.platform !== 'win32') env.no_proxy = noProxy;
    }
  }

  // Ensure the node binary directory is on PATH so agent sub-processes —
  // in particular npm .cmd shims on Windows that run `"node" script.js` —
  // can find the same node binary that runs the daemon even when the daemon
  // was launched with a full path to node and the directory was not on PATH.
  const nodeBinDir = path.dirname(nodeBin);
  if (nodeBinDir) {
    // On Windows, process.env spreads with the search path under 'Path' rather
    // than 'PATH'. Locate the key case-insensitively so we read and write the
    // same entry that child_process.spawn consults. If we blindly write a new
    // 'PATH' key alongside an existing 'Path', Node's case-insensitive env
    // de-duplication on Windows lets the new key win — dropping all inherited
    // directories (git, npm, agent shims, etc.) from the child's search path.
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const existingPath = typeof env[pathKey] === 'string' ? (env[pathKey] as string) : '';
    const parts = existingPath.split(path.delimiter).filter((p) => p.length > 0);
    const normalize = (p: string) => p.replace(/[/\\]+$/, '');
    const normalizedDir = normalize(nodeBinDir);
    const alreadyIncluded = parts.some((p) => {
      const n = normalize(p);
      return process.platform === 'win32'
        ? n.toLowerCase() === normalizedDir.toLowerCase()
        : n === normalizedDir;
    });
    if (!alreadyIncluded) {
      env[pathKey] = [nodeBinDir, ...parts].join(path.delimiter);
    }
  }

  if (toolTokenGrant?.token) {
    env.OD_TOOL_TOKEN = toolTokenGrant.token;
  } else {
    delete env.OD_TOOL_TOKEN;
  }

  return env;
}

export function createAgentRuntimeToolPrompt(
  daemonUrl: string,
  toolTokenGrant: { token?: string } | null = null,
): string {
  const tokenLine = toolTokenGrant?.token
    ? '- `OD_TOOL_TOKEN` is available in your environment for this run. Use it only through project wrapper commands; do not print, persist, or override it.'
    : '- `OD_TOOL_TOKEN` is not available for this run, so `/api/tools/*` wrapper commands may be unavailable.';

  return [
    '## Runtime tool environment',
    '',
    `- Daemon URL: \`${daemonUrl}\` (also available as \`OD_DAEMON_URL\`).`,
    '- `OD_NODE_BIN` is the absolute path to the Node-compatible runtime that started the daemon; packaged desktop installs provide this even when the user has no system `node` on PATH.',
    `- \`OD_HYPERFRAMES_BIN\` is the absolute path to ${DESIGN_LOOM_PRODUCT.name}'s pinned HyperFrames CLI. Run lightweight commands through \`OD_NODE_BIN\`; use \`"$OD_NODE_BIN" "$OD_BIN" media scaffold\` for composition setup and never use a user-level \`npx\` cache.`,
    `- \`OD_BIN\` is the absolute path to the ${DESIGN_LOOM_PRODUCT.name} CLI script. On POSIX shells run wrappers with \`"$OD_NODE_BIN" "$OD_BIN" tools ...\`; do not call bare \`od\`, which may resolve to the system octal-dump command on Unix-like systems.`,
    '- On PowerShell use `& $env:OD_NODE_BIN $env:OD_BIN tools ...`; on cmd.exe use `"%OD_NODE_BIN%" "%OD_BIN%" tools ...`.',
    tokenLine,
    '- Prefer project wrapper commands through `OD_NODE_BIN` + `OD_BIN` over raw HTTP. The wrappers read these environment values automatically.',
    '- For dynamic Skill reads pass --workspace "$OD_WORKSPACE_ID" --workspace-member "$OD_WORKSPACE_MEMBER_ID" (use the corresponding environment-variable syntax on other shells). This pair is pinned to this run, not the UI\'s current Workspace. Both values are empty for unbound local runs; never substitute a different Workspace or member when either is missing.',
  ].join('\n');
}

export function createOpenDesignToolEnv({
  daemonUrl,
  hyperFramesBin = resolveHyperFramesCliPath(),
  projectDir,
  projectId,
  workspaceScope,
  gitlab = null,
}: {
  daemonUrl: string;
  hyperFramesBin?: string;
  projectDir?: string | null;
  projectId?: string | null;
  workspaceScope?: RunWorkspaceScope | null | undefined;
  /** F14c/F14d: `metadata.gitlab` of the run's project (+ the actor's own line and its Pages URL), when GitLab-backed. */
  gitlab?: { pathWithNamespace: string; defaultBranch: string; branch?: string | null; pagesUrl?: string | null } | null;
}): NodeJS.ProcessEnv {
  const scope = workspaceScope?.projectId === projectId ? workspaceScope : null;
  return {
    OD_BIN,
    OD_DATA_DIR: RUNTIME_DATA_DIR,
    OD_HYPERFRAMES_BIN: hyperFramesBin,
    OD_NODE_BIN,
    OD_DAEMON_URL: daemonUrl,
    // Always overwrite ambient/configured identities, including unbound runs.
    // An older bound Run without a member keeps its Workspace id so the CLI
    // rejects the incomplete pair rather than silently reading another library.
    OD_WORKSPACE_ID: scope?.workspaceId ?? '',
    OD_WORKSPACE_MEMBER_ID: scope?.workspaceId ? scope.workspaceMemberId ?? '' : '',
    ...(typeof projectId === 'string' && projectId && projectDir
      ? {
          OD_PROJECT_ID: projectId,
          OD_PROJECT_DIR: projectDir,
        }
      : {}),
    // F14c §6.3 / F14d §4.3: non-secret GitLab facts for the subject.
    ...(gitlab
      ? {
          OD_GITLAB_PROJECT_PATH: gitlab.pathWithNamespace,
          OD_GITLAB_DEFAULT_BRANCH: gitlab.defaultBranch,
          ...(gitlab.branch ? { OD_GITLAB_BRANCH: gitlab.branch } : {}),
          ...(gitlab.pagesUrl ? { OD_GITLAB_PAGES_URL: gitlab.pagesUrl } : {}),
        }
      : {}),
  };
}

export function createDaemonDataDirConfiguredAgentEnv(
  configuredAgentEnv: Record<string, string> = {},
): Record<string, string> {
  return {
    ...configuredAgentEnv,
    OD_DATA_DIR: RUNTIME_DATA_DIR,
  };
}

export function normalizeProjectDisplayStatus(status) {
  return status === 'starting' || status === 'queued' ? 'running' : status;
}

export function composeProjectDisplayStatus(
  baseStatus,
  awaitingInputProjects,
  projectId,
) {
  if (
    baseStatus.value === 'succeeded' &&
    awaitingInputProjects.has(projectId)
  ) {
    return { ...baseStatus, value: 'awaiting_input' };
  }
  return {
    ...baseStatus,
    value: normalizeProjectDisplayStatus(baseStatus.value),
  };
}
const LANGFUSE_TERMINAL_FALLBACK_DELAY_MS = 15_000;

export function __forTestFilesystemWriteFileNamesFromRunEvents(events) {
  return filesystemWriteFileNamesFromRunEvents(events);
}

export function __forTestFilesystemEmptyAnswerFallbackText(fileNames) {
  return filesystemEmptyAnswerFallbackText(fileNames);
}


export function shouldReportRunCompletedFromMessage(saved, body = {}) {
  return Boolean(
    saved &&
      saved.runId &&
      typeof saved.runStatus === 'string' &&
      TERMINAL_RUN_STATUSES.has(saved.runStatus) &&
      body?.telemetryFinalized === true,
  );
}

export function createFinalizedMessageTelemetryReporter({
  design,
  db,
  dataDir,
  reportedRuns,
  taskObservationRollout,
  getAppVersion = () => null,
  report = reportRunCompletedFromDaemon,
}: {
  design: any;
  db: unknown;
  dataDir: string;
  reportedRuns: Set<string>;
  taskObservationRollout?: {
    modeForRun(runId: string): 'off' | 'observe' | 'send';
    representationForRun(runId: string):
      | 'single_run'
      | 'task_pending'
      | 'task_accepted'
      | 'task_not_expected';
    beginFinalizeForRun(runId: string): {
      durableTaskTruth: boolean;
      suppressSingleRun: boolean;
      completion: Promise<unknown>;
    };
    finalizeForRun(runId: string): Promise<unknown>;
  };
  getAppVersion?: () => any;
  report?: typeof reportRunCompletedFromDaemon;
}) {
  const appVersionForCapture = () => {
    const appVersion = getAppVersion();
    if (typeof appVersion === 'string') return appVersion;
    if (appVersion && typeof appVersion.version === 'string') return appVersion.version;
    if (typeof design?.getAppVersion === 'function') return design.getAppVersion();
    return 'unknown';
  };
  const captureResult = ({
    analyticsContext,
    conversationId,
    delivery,
    durationMs,
    projectId,
    reportResult,
    reportTrigger = 'final_message',
    run,
    runId,
    skipReason,
    status,
  }) => {
    const context = analyticsContext ?? run?.analyticsContext ?? null;
    if (!context || !design?.analytics?.capture || !runId || !delivery) return;
    const terminalResult = status ? runResultFromStatus(status) : undefined;
    design.analytics.capture({
      eventName: 'langfuse_report_result',
      context,
      appVersion: appVersionForCapture(),
      properties: {
        page_name: 'chat_panel',
        area: 'chat_panel',
        project_id: run?.projectId ?? projectId ?? null,
        conversation_id: run?.conversationId ?? conversationId ?? null,
        run_id: runId,
        langfuse_trace_id: runId,
        langfuse_expected: delivery.langfuse_expected,
        langfuse_delivery_status: delivery.langfuse_delivery_status,
        ...(delivery.langfuse_drop_reason
          ? { langfuse_drop_reason: delivery.langfuse_drop_reason }
          : {}),
        langfuse_report_result: reportResult,
        langfuse_report_trigger: reportTrigger,
        ...(skipReason ? { langfuse_report_skip_reason: skipReason } : {}),
        ...(durationMs !== undefined ? { report_duration_ms: durationMs } : {}),
        ...(terminalResult ? { result: terminalResult } : {}),
        ...(run?.errorCode ? { error_code: run.errorCode } : {}),
        ...(run?.agentId ? { agent_provider_id: agentIdToTracking(run.agentId) } : {}),
        ...(run?.model !== undefined || run?.resolvedModelId !== undefined
          ? { model_id: modelIdForTracking(run.resolvedModelId ?? run.model) }
          : {}),
      },
      insertId: `${runId}-langfuse-report-${reportTrigger}-${reportResult}${skipReason ? `-${skipReason}` : ''}`,
    });
  };
  const reportFinalized = (saved, body = {}, options = {}) => {
    if (!shouldReportRunCompletedFromMessage(saved, body)) return;
    const runId = saved.runId;
    const run = design.runs.get(runId);
    if (!run) {
      captureResult({
        analyticsContext: options.analyticsContext,
        conversationId: options.conversationId ?? saved.conversationId,
        delivery: {
          langfuse_expected: true,
          langfuse_delivery_status: 'failed',
          langfuse_drop_reason: 'network_error',
        },
        projectId: options.projectId,
        reportTrigger: options.reportTrigger,
        reportResult: 'skipped',
        runId,
        skipReason: 'run_not_found',
        status: saved.runStatus,
      });
      return;
    }
    const reportTrigger = options.reportTrigger ?? 'final_message';
    if (reportedRuns.has(run.id)) {
      captureResult({
        analyticsContext: options.analyticsContext,
        conversationId: options.conversationId ?? saved.conversationId,
        delivery: {
          langfuse_expected: true,
          langfuse_delivery_status: 'failed',
          langfuse_drop_reason: 'network_error',
        },
        projectId: options.projectId,
        reportTrigger: options.reportTrigger,
        reportResult: 'skipped',
        run,
        runId: run.id,
        skipReason: 'duplicate_run',
        status: saved.runStatus,
      });
      return;
    }
    let taskObservationMode = 'off';
    try {
      taskObservationMode = taskObservationRollout?.modeForRun(run.id) ?? 'off';
    } catch (error) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
      // Representation persistence is a best-effort optimization. A SQLite
      // claim/insert failure must leave the ordinary single-Run obligation
      // intact instead of aborting the reporter before it reaches that path.
      console.warn('[telemetry] task observation representation failed', String(error));
    }
    if (taskObservationMode === 'observe') {
      void taskObservationRollout!.finalizeForRun(run.id).catch((error) => {
        console.warn('[telemetry] task observation failed in observe mode', String(error));
      });
    } else if (taskObservationMode === 'send') {
      let taskCompletion: Promise<unknown> | null = null;
      try {
        // Establish task-level durable truth before erasing the compatibility
        // single-Run obligation. The returned completion may continue across
        // network I/O, but the SQLite claim is already committed here.
        const handle = taskObservationRollout!.beginFinalizeForRun(run.id);
        if (handle.suppressSingleRun) taskCompletion = handle.completion;
      } catch (error) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
        // A claim/storage failure leaves this Run on the compatibility path;
        // never suppress the only recoverable telemetry obligation.
        console.warn('[telemetry] task observation claim failed', String(error));
      }
      if (!taskCompletion) {
        // Fall through to the existing single-Run reporter below.
      } else {
        // The pending Task row owns this Run, but ownership alone is not a
        // delivery checkpoint. Keep the Run unfinished until the Task is
        // accepted/not-expected. A deterministic pre-network release removes
        // the process-local gate and immediately resumes this same Run through
        // the compatibility reporter.
        reportedRuns.add(run.id);
        void taskCompletion.then(() => {
          if (taskObservationRollout!.representationForRun(run.id) !== 'single_run') {
            return;
          }
          reportedRuns.delete(run.id);
          reportFinalized(saved, body, options);
        }).catch((error) => {
          console.warn('[telemetry] task observation delivery failed', String(error));
        });
        return;
      }
    }
    const existingDelivery = run.telemetryDelivery;
    if (
      existingDelivery?.status === 'in_flight'
      || typeof existingDelivery?.finalizedAt === 'number'
    ) {
      reportedRuns.add(run.id);
      const alreadyTerminal = typeof existingDelivery.finalizedAt === 'number';
      captureResult({
        analyticsContext: options.analyticsContext,
        conversationId: options.conversationId ?? saved.conversationId,
        delivery: {
          langfuse_expected: alreadyTerminal
            ? existingDelivery.status !== 'not_expected'
            : true,
          langfuse_delivery_status: alreadyTerminal
            ? existingDelivery.status
            : 'failed',
          ...(alreadyTerminal && existingDelivery.dropReason
            ? { langfuse_drop_reason: existingDelivery.dropReason }
            : !alreadyTerminal
              ? { langfuse_drop_reason: 'network_error' }
              : {}),
        },
        projectId: options.projectId,
        reportTrigger: options.reportTrigger,
        reportResult: 'skipped',
        run,
        runId: run.id,
        skipReason: 'duplicate_run',
        status: saved.runStatus,
      });
      return;
    }
    const deliveryAttempt = design.runs.beginTelemetryDelivery?.(run);
    reportedRuns.add(run.id);
    void (async () => {
      const start = Date.now();
      let delivery;
      try {
        delivery = await report({
          db,
          dataDir,
          run,
          persistedRunStatus: saved.runStatus,
          persistedEndedAt: saved.endedAt,
          appVersion: getAppVersion(),
          ...(deliveryAttempt?.idempotencyKey
            ? { deliveryIdempotencyKey: deliveryAttempt.idempotencyKey }
            : {}),
          ...(design.runs.recordTelemetryDeliveryAttempt
            ? {
                onDeliveryAttempt: () => {
                  design.runs.recordTelemetryDeliveryAttempt(run);
                },
              }
            : {}),
        });
      } catch {
        // The production bridge already converts provider and assembly errors
        // into a failed result. Keep this final guard so an injected/custom
        // reporter cannot reject out of the detached telemetry task or leave
        // a normal failure looking like a daemon crash window.
        delivery = {
          langfuse_expected: true,
          langfuse_delivery_status: 'failed',
          langfuse_drop_reason: 'network_error',
          langfuse_attempt_count: 0,
          ...(deliveryAttempt?.idempotencyKey
            ? { langfuse_idempotency_key: deliveryAttempt.idempotencyKey }
            : {}),
        };
      }
      const state = delivery ?? {
        langfuse_expected: true,
        langfuse_delivery_status: 'accepted',
      };
      captureResult({
        analyticsContext: options.analyticsContext,
        conversationId: options.conversationId ?? saved.conversationId,
        delivery: state,
        durationMs: Date.now() - start,
        projectId: options.projectId,
        reportTrigger,
        reportResult: state.langfuse_expected === false
          ? 'skipped'
          : state.langfuse_delivery_status === 'accepted'
            ? 'accepted'
            : state.langfuse_delivery_status === 'failed'
              ? 'failed'
              : 'skipped',
        run,
        runId: run.id,
        skipReason: state.langfuse_expected === false ? 'not_expected' : undefined,
        status: saved.runStatus,
      });
      design.runs.finalizeTelemetryDelivery?.(run, state);
    })();
  };
  return reportFinalized;
}

export function shouldReportRunCompletionTelemetryFallbackStatus(status: unknown): boolean {
  return status === 'failed' || status === 'canceled';
}

const PROJECT_PREVIEW_ASSET_PATH_RE = /^\/projects\/([^/]+)\/preview\/([^/]+)\/.+$/u;
const PROJECT_RUN_SCOPED_EXPORT_PATH_RE =
  /^\/projects\/[^/]+\/export(?:\/(?:pptx|pdf-image|image))?$/u;
/** Anonymous, read-only GitLab repository projection. No other project API is open. */
const PUBLIC_GITLAB_API_READ_PATH_RE =
  /^\/public\/gitlab\/projects\/[A-Za-z0-9._-]+(?:\/versions\/[0-9a-f]{40})?(?:\/files\/.+)?$/u;
/** The SPA shell is public for deep links; the public API still proves provider visibility. */
const PUBLIC_PROJECT_SPA_PATH_RE = /^\/projects\/[A-Za-z0-9._-]+(?:\/.*)?$/u;
const PUBLIC_SHARE_SPA_PATH_RE = /^\/share\/[A-Za-z0-9_-]{8,128}(?:\/.*)?$/u;
const RETIRED_PUBLIC_FILE_SHARE_PATH_RE = /^\/share\/files(?:\/|$)/u;
const RETIRED_PUBLIC_FILE_PUBLISH_PATH_RE =
  /^\/api\/projects\/[^/]+\/files\/.+\/publish-public$/u;

function parseProjectPreviewAssetPath(pathname) {
  const match = PROJECT_PREVIEW_ASSET_PATH_RE.exec(String(pathname || ''));
  if (!match) return null;
  try {
    return {
      projectId: decodeURIComponent(match[1]),
      scope: match[2],
    };
  } catch {
    return null;
  }
}

function openNativeFolderDialog() {
  return new Promise((resolve, reject) => {
    const platform = process.platform;
    if (platform === 'darwin') {
      // `choose folder` is handled specially by the system: it presents a fully
      // interactive standard navigation panel that reliably takes key focus
      // (unlike a JXA-driven NSOpenPanel from background-only osascript, which
      // renders but can't be clicked). That standard panel already includes a
      // "New Folder" button in the bottom-left, so users can create a folder
      // inline without any extra wiring.
      execFile(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "Select a code folder to link")'],
        { timeout: 120_000 },
        (err, stdout) => {
          if (err) return resolve(null);
          const p = stdout.trim().replace(/\/$/, '');
          resolve(p || null);
        },
      );
    } else if (platform === 'linux') {
      execFile(
        'zenity',
        ['--file-selection', '--directory', '--title=Select a code folder to link'],
        { timeout: 120_000 },
        (err, stdout, stderr) => {
          try {
            resolve(parseLinuxFolderDialogResult(err, stdout, stderr));
          } catch (folderDialogError) {
            reject(folderDialogError);
          }
        },
      );
    } else if (platform === 'win32') {
      const command = buildWindowsFolderDialogCommand();
      execFile(command.command, command.args, { timeout: 120_000 }, (err, stdout) => {
        resolve(parseFolderDialogStdout(err, stdout));
      });
    } else {
      resolve(null);
    }
  });
}

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      file.originalname = decodeMultipartFilename(file.originalname);
      const safe = sanitizeName(file.originalname);
      cb(
        null,
        `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`,
      );
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const importUpload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      file.originalname = decodeMultipartFilename(file.originalname);
      const safe = sanitizeName(file.originalname);
      cb(
        null,
        `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`,
      );
    },
  }),
  limits: { fileSize: 100 * 1024 * 1024 },
});

const PLUGIN_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
const pluginUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: PLUGIN_UPLOAD_MAX_BYTES,
    files: 500,
    fieldSize: 2 * 1024 * 1024,
  },
});

// Figma `.fig` import — memory storage so the offline decoder gets the raw
// bytes without a temp-file round-trip. The decoder unzips + kiwi-decodes
// in-process and writes the snapshot under the project cwd.
const figmaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },  // community kits run large
});

const pluginShareTaskStore = createPluginShareTaskStore({
  randomUUID,
  execCommandViaLoginShell,
  OD_NODE_BIN,
  OD_BIN,
});

// Project-scoped multi-file upload. Lands files directly in the project
// folder (flat — same shape FileWorkspace expects), so the composer's
// pasted/dropped/picked images become referenceable filenames the agent
// can Read or @-mention without any cross-folder gymnastics.
// Bridge between the multer upload-storage destination (built at module
// init) and the per-process project DB (instantiated inside startServer).
// startServer() sets this so the upload destination can route attachments
// into the right project root, including folder-imported projects whose
// files live under metadata.baseDir.
let projectMetadataLookup: ((id: string) => Record<string, unknown> | null) | null = null;
// F14c: the request actor for the upload destination (per-user clone resolution); set at startServer() boot.
let uploadActorLookup: ((req: express.Request) => RunActor | null) | null = null;

/** Reserve names in multipart order, even when directory preparation finishes out of order. */
function queueProjectUploadNaming(req) {
  const previous = req._uploadNamingTail ?? Promise.resolve();
  let release: () => void;
  req._uploadNamingTail = new Promise<void>((resolve) => { release = resolve; });
  return { previous, release: () => release() };
}

const projectUpload = multer({
  storage: multer.diskStorage({
    destination: async (req, _file, cb) => {
      const naming = queueProjectUploadNaming(req);
      try {
        // Route uploads into the project's actual root: for folder-imported
        // projects (metadata.baseDir set) attachments need to land alongside
        // the user's files so the agent can read them via the same path
        // it sees. projectMetadataLookup is populated at startServer() boot
        // and keyed by project id; null fallback gives the standard
        // .od/projects/<id>/ behavior for non-imported projects.
        const meta = projectMetadataLookup?.(req.params.id) ?? null;
        // Optional `dir` form field (sent BEFORE the file parts by the web
        // client) routes uploads into a subfolder, so files dropped/picked
        // while viewing a folder land there instead of the project root. The
        // sanitized relative dir is stashed on the request so the route can
        // report each file's true project-relative path.
        const subdir = typeof req.body?.dir === 'string' ? req.body.dir : '';
        const { absDir, relDir } = await ensureProjectSubdir(
          PROJECTS_DIR,
          req.params.id,
          subdir,
          meta,
          { actor: uploadActorLookup?.(req) ?? null },
        );
        // Multer invokes filename synchronously from this callback. Keep
        // directory I/O concurrent, but let earlier file parts reserve first.
        await naming.previous;
        (req as any)._uploadRelDir = relDir;
        (req as any)._uploadAbsDir = absDir;
        cb(null, absDir);
      } catch (err) {
        await naming.previous;
        cb(err, '');
      } finally {
        naming.release();
      }
    },
    filename: (req, file, cb) => {
      // multer@1 hands us latin1-decoded multipart filenames; restore the
      // original UTF-8 so the response (and the on-disk name) preserves
      // non-ASCII characters instead of mangling them. Then run the shared
      // sanitiser and only add a suffix when that sanitized source name
      // would collide with an existing or same-batch upload.
      file.originalname = decodeMultipartFilename(file.originalname);
      const safe = sanitizeName(file.originalname);
      const uploadDir = typeof (req as any)._uploadAbsDir === 'string' ? (req as any)._uploadAbsDir : '';
      const reserved = (req as any)._uploadReservedNames instanceof Set
        ? (req as any)._uploadReservedNames
        : ((req as any)._uploadReservedNames = new Set());
      cb(null, uniqueUploadFileName(uploadDir, safe, reserved));
    },
  }),
  limits: { fileSize: 200 * 1024 * 1024 },  // 200MB — covers the largest design assets we expect (PPTX/PDF/raw images)
});

function uniqueUploadFileName(uploadDir, safeName, reserved) {
  const parsed = path.parse(safeName);
  const base = parsed.name || parsed.base || 'file';
  const ext = parsed.ext || '';
  for (let index = 0; index < 10_000; index += 1) {
    const candidate = index === 0 ? safeName : `${base}-${index}${ext}`;
    if (reserved.has(candidate)) continue;
    if (uploadDir && fs.existsSync(path.join(uploadDir, candidate))) continue;
    reserved.add(candidate);
    return candidate;
  }
  const fallback = `${base}-${Date.now().toString(36)}${ext}`;
  reserved.add(fallback);
  return fallback;
}

function handleProjectUpload(req, res, next) {
  projectUpload.array('files', 12)(req, res, (err) => {
    if (err) {
      return sendMulterError(res, err);
    }
    next();
  });
}

function sendMulterError(res, err) {
  if (err instanceof multer.MulterError) {
    const code = err.code || 'UPLOAD_ERROR';
    const statusByCode = {
      LIMIT_FILE_SIZE: 413,
      LIMIT_FILE_COUNT: 400,
      LIMIT_UNEXPECTED_FILE: 400,
      LIMIT_PART_COUNT: 400,
      LIMIT_FIELD_KEY: 400,
      LIMIT_FIELD_VALUE: 400,
      LIMIT_FIELD_COUNT: 400,
      MISSING_FIELD_NAME: 400,
    };
    const errorByCode = {
      LIMIT_FILE_SIZE: 'file too large',
      LIMIT_FILE_COUNT: 'too many files',
      LIMIT_UNEXPECTED_FILE: 'unexpected file field',
      LIMIT_PART_COUNT: 'too many form parts',
      LIMIT_FIELD_KEY: 'field name too long',
      LIMIT_FIELD_VALUE: 'field value too long',
      LIMIT_FIELD_COUNT: 'too many form fields',
      MISSING_FIELD_NAME: 'missing field name',
    };
    const status = statusByCode[code] ?? 400;
    const message = errorByCode[code] ?? 'upload failed';
    return sendApiError(
      res,
      status,
      code === 'LIMIT_FILE_SIZE' ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
      message,
      { details: { legacyCode: code } },
    );
  }

  if (err) {
    return sendApiError(res, 500, 'INTERNAL_ERROR', 'upload failed');
  }

  return sendApiError(res, 500, 'INTERNAL_ERROR', 'upload failed');
}

export function createSseResponse(
  res,
  { keepAliveIntervalMs = SSE_KEEPALIVE_INTERVAL_MS } = {},
) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const canWrite = () => !res.destroyed && !res.writableEnded;
  const writeKeepAlive = () => {
    if (canWrite()) {
      res.write(': keepalive\n\n');
      return true;
    }
    return false;
  };

  let heartbeat = null;
  if (keepAliveIntervalMs > 0) {
    heartbeat = setInterval(writeKeepAlive, keepAliveIntervalMs);
    heartbeat.unref?.();
  }

  const cleanup = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  res.on('close', cleanup);
  res.on('finish', cleanup);

  return {
    /** @param {ChatSseEvent['event'] | ProxySseEvent['event'] | string} event */
    send(event, data, id: string | number | null | undefined = null) {
      if (!canWrite()) return false;
      // Assemble the full SSE event into a single write so id/event/data land
      // in one TCP chunk. Three separate writes would let `event: <type>` flush
      // ahead of the `data:` payload, which produces partial events for
      // consumers that read chunk-by-chunk (e.g. tests using a Response body
      // reader with a substring marker).
      const idLine = id !== null && id !== undefined ? `id: ${id}\n` : '';
      res.write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    },
    writeKeepAlive,
    cleanup,
    end() {
      cleanup();
      if (canWrite()) {
        res.end();
      }
    },
  };
}

export type DesktopPdfExporter = (input: DesktopExportPdfInput) => Promise<DesktopExportPdfResult>;
export type DesktopFrameRenderer = (input: DesktopRenderFramesInput) => Promise<DesktopRenderFramesResult>;
export type DesktopSlideRenderer = (input: DesktopRenderSlidesInput) => Promise<DesktopRenderSlidesResult>;
export type DesktopArtifactExporter = (input: DesktopExportArtifactInput) => Promise<DesktopExportArtifactResult>;

// Loosely typed shape — we only access `namespace`, `base`, `mode`, and
// `source` from the runtime context when building the diagnostics export.
// Anything richer would force a dependency from server.ts into the sidecar
// package, which the boundary checks explicitly forbid.
export interface DaemonRuntimeContext {
  namespace: string;
  base: string;
  mode?: string;
  source?: string;
}

export interface StartServerOptions {
  desktopArtifactExporter?: DesktopArtifactExporter | null;
  desktopFrameRenderer?: DesktopFrameRenderer | null;
  desktopPdfExporter?: DesktopPdfExporter | null;
  desktopSlideRenderer?: DesktopSlideRenderer | null;
  host?: string;
  port?: number;
  returnServer?: boolean;
  runtime?: DaemonRuntimeContext | null;
  staticDir?: string;
  /** Opaque child-process environment supplied by the runtime integration seam. */
  inheritedEnvironment?: (baseEnv?: NodeJS.ProcessEnv) => Record<string, string>;
  /** Daemon-owned host capability facts. HTTP/model output cannot populate it. */
  odNextExecutionPreflightResolver?: OdNextExecutionPreflightResolver | null;
  /**
   * Daemon-owned, runtime-neutral capability/Child facts for complex OD Next
   * Production. Runtime adapters normalize their native events before this
   * boundary; HTTP bodies, assistant prose, and raw stdout are never inputs.
   */
  odNextComplexProductionResolver?: OdNextComplexProductionResolver | null;
  /**
   * F13c test seam: wraps/replaces the `ExecutionIsolation` construction so a
   * server-level test can record every spawn/signal/release. Production
   * callers never pass it; the default is `createExecutionIsolation`.
   */
  isolationFactory?: (deps: CreateExecutionIsolationDeps) => Promise<ExecutionIsolation>;
}

export interface StartServerResult {
  url: string;
  server: import('node:http').Server;
  shutdown: () => Promise<void> | void;
  routeInventory: import('./route-registration-guard.js').RouteRegistration[];
  /**
   * In-process handles for tests that must mint a run-scoped tool token or a
   * preview-asset scope without driving a whole agent run. Not for product code.
   */
  testing: {
    toolTokenRegistry: ToolTokenRegistry;
    mintProjectPreviewScope: (projectId: string) => string;
    /** F10d: the per-principal authority registry (partition inspection only). */
    workspaceAuthorities: WorkspaceAuthorityRegistry;
    /** #58: the boot-time durable run terminal pass; `shutdown()` waits for it to settle. */
    runTerminalReconciliation: Promise<unknown>;
    /** #65: the repair-source read check, for a request built in a test. */
    canReadDesignSystemAnywhere: (req: unknown, catalogueId: string) => Promise<boolean>;
    /** The run registry, so a test can plant a run with a known starter without spawning an agent. */
    runs: { create(meta?: Record<string, unknown>): any; get(id: string): any };
  };
}

export async function startServer({
  port = 7456,
  host = normalizeDaemonBindHost(process.env.OD_BIND_HOST),
  returnServer = false,
  desktopPdfExporter = null,
  desktopFrameRenderer = null,
  desktopSlideRenderer = null,
  desktopArtifactExporter = null,
  runtime = null,
  staticDir = STATIC_DIR,
  inheritedEnvironment = () => ({}),
  odNextExecutionPreflightResolver = null,
  odNextComplexProductionResolver = null,
  isolationFactory = createExecutionIsolation,
}: StartServerOptions = {}) {
  host = normalizeDaemonBindHost(host);
  let resolvedPort = port;
  let daemonShuttingDown = false;
  const extraAllowedOrigins = configuredAllowedOrigins();
  const workspaceAuthorityCacheMode = resolveWorkspaceAuthorityCacheMode(
    process.env.OD_WORKSPACE_AUTHORITY_CACHE_MODE,
  );

  // Plan §3.K1 / spec §15.7 — bound-API-token guard.
  //
  // The daemon refuses to bind to a public interface unless an
  // OD_API_TOKEN is set. This is the spec §16 Phase 5 safety floor:
  // a hosted operator can no longer accidentally publish an unsecured
  // daemon by setting OD_BIND_HOST=0.0.0.0 without a token.
  //
  // Loopback hosts (127.0.0.1 / ::1 / localhost) are always allowed —
  // the desktop / dev flow remains unchanged. Setting OD_API_TOKEN is
  // purely additive: when present, every /api/* request must carry a
  // matching Bearer token or browser Basic credentials (loopback origins
  // are exempted so the desktop UI keeps working).
  const apiToken = apiTokenFromEnv();
  const apiAuthDisabled = isApiAuthDisabled();
  const apiTokenAuthEnabled = apiToken.length > 0 && !apiAuthDisabled;
  const isApiTokenAuthorization = (authorization: string | undefined): boolean =>
    apiTokenAuthEnabled && apiTokenAuthorizationMatches(authorization, apiToken);
  // F10c — multi-user principal layer. `OD_MULTI_USER=1` runs the startup
  // self-checks (a failure rejects startServer before express() is built) and
  // swaps the /api guard + SPA challenge below for the principal middleware.
  // When unset, nothing here is constructed and the single-user text is
  // registered verbatim.
  const multiUser = process.env.OD_MULTI_USER === '1';
  agentRuntimeEnvStripsCredentials = multiUser;
  const principalAuth: PreparedMultiUserAuth | null = multiUser
    ? await prepareMultiUserAuth({ env: process.env, allowedOrigins: extraAllowedOrigins })
    : null;
  // F13c — the ONE spawn/signal path for agent children. Constructed below
  // (after the db opens) so the `onUserInvalidated` closure can reference it.
  let executionIsolation: ExecutionIsolation;
  // F15 §5.3: post-attempt login-file write-backs; bound after `runCredentials` exists.
  let loginFileWriteBacks: LoginFileWriteBacks | null = null;
  // F13e — set once the history service is constructed (after the db opens).
  const projectHistoryRef: { current: ProjectHistoryService | null } = { current: null };
  // Each hook stops one background activity; a returned promise settles once
  // that activity has nothing left in flight, and shutdown waits for it.
  const daemonStopHooks: Array<() => void | Promise<void>> = [];
  let sessionStore: SessionStore | null = null;
  let principalResolver: PrincipalResolver | null = null;
  let onHubUserInvalidated: (hubUserId: string) => void = () => {};
  let workspaceSelectorMiddleware: ReturnType<typeof createWorkspaceSelectorMiddleware> | null = null;
  let evictWorkspaceAuthority: ((identityKey: string) => void) | null = null;
  // Assigned by the collab cluster once the hub subscriber exists; read by the
  // workspace-authority cluster's liveness check (#24b step 4: a root `let`).
  let workspaceHubSubscriptions: WorkspaceHubSubscriptionManager | null = null;
  // Assigned once telemetry is registered; read by the collab cluster's hub-client factory.
  let workspaceAnalyticsService: AnalyticsService | null = null;
  const sessions = (): SessionStore => {
    if (!sessionStore) throw new Error('session store not ready');
    return sessionStore;
  };
  // F11c §3.6 — rebound after `design` exists to `(id) => design.runs.get(id)?.actor`.
  let runActorLookup: (runId: string) => RunActor | null = () => null;
  const runActorForRun = (runId: string): RunActor | null => runActorLookup(runId);
  const pendingLogins = createPendingLoginCache();
  /** Runs nobody asked for (routines) have no native Hub actor to borrow. */
  const backgroundRunActor = (): RunActor | null => null;
  const runActorForRequest = (req): RunActor | null =>
    multiUser ? actorFromPrincipal(requestPrincipal(req)) : null;
  // F14c §5.2 #36/#37 — actor for project-dir resolution in route modules: a
  // tool-token (agent child) principal acts as the granting run's actor, so a
  // GitLab-backed project resolves to the same per-user clone mid-run.
  const projectActorForRequest = (req): RunActor | null =>
    multiUser ? projectActorFromPrincipal(requestPrincipal(req)) : null;
  const memoryDataDirForRunActor = (actor: { hubUserId: string } | null): string | null =>
    multiUser ? actor?.hubUserId ? userRuntimeHomes(RUNTIME_DATA_DIR, actor.hubUserId).HOME : null : RUNTIME_DATA_DIR;
  const memoryActorForRequest = (req): RunActor | null => {
    if (!multiUser) return runActorForRequest(req);
    const principal = requestPrincipal(req);
    if (principal.kind === 'service' && principal.via === 'tool-token'
      && req.toolGrant?.runId === principal.runId) return runActorForRun(principal.runId);
    return runActorForRequest(req);
  };
  const memoryDataDirForRequest = (req): string | null => {
    if (!multiUser) return RUNTIME_DATA_DIR;
    const principal = requestPrincipal(req);
    if (principal.kind === 'user') return isWorkspacePrincipalLive(principal)
      ? userRuntimeHomes(RUNTIME_DATA_DIR, principal.hubUserId).HOME : null;
    return memoryDataDirForRunActor(memoryActorForRequest(req));
  };
  const memoryVerifiedAttempts = new WeakMap<object, number>();
  const recordRunMemoryVerification = (run) => {
    try {
      const dataDir = memoryDataDirForRunActor(runOwnerIdentity(run));
      const hadArtifact = Number(run.artifactCount ?? runArtifactCountForRun(run)) > 0;
      const attempt = (run.retryAttemptCount ?? 0) + 1;
      if (!dataDir || !hadArtifact || memoryVerifiedAttempts.get(run) === attempt) return;
      memoryVerifiedAttempts.set(run, attempt);
      // Capture the terminal facts and original owner before asynchronous I/O.
      const assistantOutput = reconstructAssistantText(run.events ?? []);
      const meta = { runId: run.id, projectId: run.projectId ?? null, ...(multiUser ? { ownerScope: dataDir } : {}) };
      void Promise.all([
        import('./memory-verify.js'), readMemoryConfig(dataDir), listActiveRuleEntries(dataDir),
      ]).then(([verify, config, rules]) => {
        verify.recordVerify(verify.enforceVerify({
          assistantOutput, hadArtifact, verifyEnabled: config.enabled && config.verifyEnabled,
          activeRules: rules.map(rule => ({ name: rule.name, check: /^Check:\s*(.+)$/im.exec(rule.body ?? '')?.[1] ?? '' })),
        }), meta);
      }).catch(() => console.warn('[memory] MEMORY_VERIFY_FAILED'));
    } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ console.warn('[memory] MEMORY_VERIFY_FAILED'); }
  };
  if (!isLoopbackHostname(host) && apiToken.length === 0 && !apiAuthDisabled && !multiUser) {
    throw new Error(
      `OD_BIND_HOST=${host} requires OD_API_TOKEN to be set. ` +
      `Generate one with \`openssl rand -hex 32\` and re-launch. ` +
      `(Loopback hosts 127.0.0.1 / ::1 / localhost do not need a token.) ` +
      `Set OD_DISABLE_API_AUTH=1 only when a trusted reverse proxy already authenticates every request.`,
    );
  }

  // Agent CLIs a previous daemon spawned and never saw finish (it died without
  // running any shutdown path) keep running until this point. Verify them by
  // OS identity and terminate them first thing, in the background: for as
  // long as a leftover runs it may be editing the project unsupervised.
  void reapLeftoverAgentProcesses({ runsLogDir: path.join(RUNTIME_DATA_DIR, 'runs') })
    .then((result) => {
      const unverified = result.skipped.filter((entry) => entry.verdict === 'unverifiable');
      if (result.reaped.length > 0 || unverified.length > 0 || result.stagedPromptsRemoved > 0) {
        console.warn('[runs] leftover agent processes from a previous daemon', {
          reaped: result.reaped,
          unverified,
          stagedPromptsRemoved: result.stagedPromptsRemoved,
        });
      }
    })
    .catch((error) => {
      console.warn('[runs] leftover agent process reap failed', error);
    });

  const app = express();
  // docs/next/agent-access.md: a credential, binding, provider or login change
  // drops the cached agent-access answers so a just-connected agent is not
  // refused for the cache window. Bindings can serve other users: drop all.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && /^\/api\/(credentials|credential-bindings|providers|user\/(credential-files|agent-logins|secrets|settings))(\/|$)/.test(req.path)) {
      res.on('finish', () => {
        if (res.statusCode >= 300) return;
        if (req.path.startsWith('/api/credential-bindings')) agentAccessForget(undefined);
        else agentAccessForget(runActorForRequest(req)?.hubUserId ?? undefined);
      });
    }
    next();
  });
  installRouteRegistrationGuard(app);
  // P2 provider runtime (Copilot / custom gateways). Under kubernetes
  // isolation the Copilot proxy is mounted here — before every body parser
  // and the /api session middleware — because agent Pods reach the daemon
  // only through its Service; elsewhere it gets its own loopback listener.
  // P1 ⇄ P2: provider secrets live only in the hub's credential rows; the
  // runtime reads them through vault refs the run seam / provider routes put.
  const credentialSecretVault = createCredentialSecretVault();
  const providerSecretStore = createRoutedProviderSecretStore(credentialSecretVault);
  let proxyUsageSink: ((runId: string, report: { model: string | null; usage: Record<string, unknown> }) => void) | null = null;
  const providerServices = createProviderServices({
    secrets: providerSecretStore,
    // Kubernetes: the daemon reaches github.com / *.githubcopilot.com through the
    // egress gateway when OD_PROVIDER_HTTPS_PROXY is set (specs/current/provider-runtime.md §部署).
    fetch: providerFetchFromEnv(),
    dataDir: RUNTIME_DATA_DIR,
    isolationKind: principalAuth?.isolation.kind ?? 'process',
    daemonUrlForAgents: () => process.env.OD_ISOLATION_DAEMON_URL?.trim() || daemonUrl || null,
    sessionEncKey: multiUser ? parseSessionEncKey(process.env.OD_SESSION_ENC_KEY) : null,
    log: (line) => console.log(`[providers] ${line}`),
    // P4: counters only; the usage ledger is created later and attached below.
    onProxyUsage: (runId, report) => { proxyUsageSink?.(runId, report); },
  });
  if (providerServices.mountPath) app.use(providerServices.mountPath, providerProxyMiddleware(providerServices.proxyHandler));
  // Prelaunch hard cut: capability snapshots were never a supported data
  // contract. Old local and Hub-backed links stay dead and never reach auth,
  // the SPA fallback, or a compatibility reader.
  app.all(RETIRED_PUBLIC_FILE_SHARE_PATH_RE, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).type('text/plain').send('Not found.');
  });
  app.all(RETIRED_PUBLIC_FILE_PUBLISH_PATH_RE, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'not found' } });
  });
  // Clipper page captures are self-contained HTML with inlined images plus a
  // Figma IR, which for an image-heavy site (The Economist, news front pages)
  // runs to tens of MB — far past a normal JSON body. Give the ingest route a
  // dedicated generous limit so a full-page capture doesn't 413; the rest of the
  // API stays at the conservative 4mb. Registered first so this parser claims
  // the ingest body before the global one (express.json is a no-op once a body
  // has already been read).
  // Latency evidence: one line per /api request slower than 200 ms, split
  // into identity resolution and handler time (see http/slow-request-log.ts).
  app.use('/api', slowRequestLogMiddleware());
  app.use('/api/library/ingest', express.json({ limit: '128mb' }));
  // Brand extract-from-html carries the full rendered page DOM (+ collected CSS)
  // the web read out of the in-app browser tab after the user cleared an anti-bot
  // wall — well past 4mb for image/markup-heavy sites. Give it a dedicated limit
  // (registered before the global parser so it claims the body first).
  app.use('/api/brands/:id/extract-from-html', express.json({ limit: '32mb' }));
  // A chat-scroll forensics capture carries the chat log's full `outerHTML`,
  // and the envelope carries two of them (`live` + `retained`), each truncated
  // renderer-side at 8MB. Registered here for the same reason as the two above
  // — the route itself is declared far below, and by then the global parser has
  // already read and refused the body. The endpoint exists to collect the
  // longest transcripts, so leaving it on the 4mb ceiling made it blind to
  // exactly the incidents it was built for, and silently: the uploader reports
  // `res.ok` and the export continues without the evidence.
  app.use(CHAT_SCROLL_FORENSICS_PATH, chatScrollForensicsBodyParser);
  // Public comment writes have a 64 KiB raw request contract. This parser must
  // run before the generic 4 MiB parser so discarded/unknown fields cannot be
  // used to make the daemon buffer a multi-megabyte request.
  app.use(publicGitLabCommentBodyParser);
  app.use(feishuCommentsBodyParser);
  app.use(feishuRequirementBodyParser);
  registerFigUploadParser(app);
  app.use(express.json({ limit: '4mb' }));
  const projectPreviewScopes = createProjectPreviewScopeRegistry();
  // Package pages (template / component previews) shown in sandboxed frames:
  // same capability model, keyed by design-system id (`design-systems/preview-scope.ts`).
  // Design-system preview scopes keep serving for a grace after expiry: a
  // picker left open past the hour swaps to the renewed scope while the
  // thumbnails it already shows keep loading (#39).
  const designSystemPreviewScopes = createProjectPreviewScopeRegistry({ graceMs: DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS });

  // Plan §3.K1 — API-token middleware.
  //
  // Active only when OD_API_TOKEN is set and API auth is not disabled.
  // Loopback origins skip the check (the desktop UI / local CLI never carry
  // credentials); every other request must present a matching bearer token
  // (CLI / proxy) or matching HTTP Basic credentials (browser UI). A currently
  // valid run-scoped token may pass only an exact screenshot-export endpoint;
  // its route rechecks the operation and project. Health / readiness / version
  // remain open. Server-minted project preview asset scopes are also accepted
  // for GETs so sandboxed
  // browser iframes can load HTML/CSS/JS without privileged headers.
  // Rich daemon status stays authenticated because it includes local
  // runtime paths.
  if (apiTokenAuthEnabled || multiUser) {
    const openProbePaths = new Set([
      '/health',
      '/api/health',
      '/ready',
      '/api/ready',
      '/version',
      '/api/version',
    ]);
    if (multiUser) {
      // Multi-user: no loopback bypass, no Basic, proxy headers never consulted.
      // Every non-open /api request must resolve a principal (I2, I3, I4).
      // `req.path` is mount-relative inside `app.use('/api')`.
      const OPEN_AUTH_PATHS = new Set(['/auth/login', '/auth/callback', '/auth/me', '/auth/gitlab/callback', '/auth/device', '/auth/device/token']);
      const sessionCookieSecure = principalAuth!.publicOrigin.startsWith('https:');
      app.use('/api', async (req, res, next) => {
        if (openProbePaths.has(req.path)) return next();
        if (OPEN_AUTH_PATHS.has(req.path)) return next();
        if (req.method === 'GET' && (PUBLIC_GITLAB_API_READ_PATH_RE.test(req.path) || PUBLIC_SHARE_FILE_API_PATH_RE.test(req.path))) return next();
        if (req.method === 'GET') {
          const previewAsset = parseProjectPreviewAssetPath(req.path);
          if (
            previewAsset &&
            projectPreviewScopes.validate(previewAsset.projectId, previewAsset.scope)
          ) {
            return next();
          }
          const designSystemAsset = parseDesignSystemPreviewAssetPath(req.path);
          if (designSystemAsset && designSystemPreviewScopes.validate(designSystemAsset.designSystemId, designSystemAsset.scope)) {
            return next();
          }
        }
        const isPublicShareRead = req.method === 'GET' && PUBLIC_SHARE_API_PATH_RE.test(req.path);
        const bearer = bearerTokenFromRequest(req);
        if (bearer && !bearer.startsWith('odc_') && !bearer.startsWith('odr_')) {
          const tool = validateToolTokenForPath(toolTokenRegistry, bearer, `/api${req.path}`);
          if (tool.ok) {
            req.toolGrant = tool.grant;
            req.principal = principalForToolGrant(tool.grant, runActorForRun);
            markRequestAuthResolved(req);
            return runWithPrincipal(req.principal, () => next());
          }
          if (tool.code === 'TOOL_ENDPOINT_DENIED') {
            res.setHeader('Cache-Control', 'no-store');
            return sendApiError(res, 403, tool.code, tool.message, { details: { endpoint: `/api${req.path}` } });
          }
        }
        let outcome;
        try {
          outcome = await principalResolver!.resolve(req);
        } catch (error) {
          console.error(`[auth] resolver_failed method=${req.method} path=${req.path}`, error instanceof Error ? error.message : error);
          if (isPublicShareRead) return next();
          res.setHeader('Cache-Control', 'no-store');
          return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'identity resolution failed', { details: { retryable: true } });
        }
        if (outcome.ok) {
          req.principal = outcome.principal;
          if (cookieCsrfViolation(req, outcome.principal, principalAuth!.publicOrigin)) {
            console.warn(`[auth] csrf_rejected method=${req.method} path=${req.path} origin=${req.get('origin') ?? '-'}`);
            res.setHeader('Cache-Control', 'no-store');
            return sendApiError(res, 403, 'CSRF_ORIGIN_MISMATCH', 'cross-origin request rejected');
          }
          markRequestAuthResolved(req);
          // F10d: the rest of the pipeline runs inside this principal's ALS
          // store so no-arg authority readers resolve to its partition.
          return runWithPrincipal(outcome.principal, () => next());
        }
        if (isPublicShareRead) {
          return next();
        }
        res.setHeader('Cache-Control', 'no-store');
        if (outcome.reason === 'hub_unavailable') {
          return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'identity provider unavailable', { details: { retryable: true } });
        }
        if (shouldClearSessionCookie(outcome)) {
          res.append('Set-Cookie', clearCookie(SESSION_COOKIE, '/', { secure: sessionCookieSecure }));
        }
        console.info(`[auth] principal_required method=${req.method} path=${req.path} hadCookie=${outcome.hadCookie} failedCredential=${outcome.failedCredential} hadBearer=${Boolean(bearer)}`);
        // Emitted directly rather than through sendApiError: an anonymous
        // request is not an API failure worth a diagnostics-journal entry, the
        // same way the single-user API_TOKEN_REQUIRED 401 below is not journaled.
        return res.status(401).json(
          createCompatApiErrorResponse(
            'PRINCIPAL_REQUIRED',
            'sign in at /api/auth/login or send Authorization: Bearer <odc_ control key>',
            { details: { loginPath: '/api/auth/login', reason: outcome.reason } },
          ),
        );
      });
      // F10d §5 — workspace selector: for user principals every
      // `x-od-workspace-*` header is rewritten from that principal's own
      // directory row (or the personal row when none is named). Late-bound
      // because the authority registry is built further down.
      app.use('/api', (req, res, next) => {
        if (req.method === 'GET' && (PUBLIC_GITLAB_API_READ_PATH_RE.test(req.path) || PUBLIC_SHARE_FILE_API_PATH_RE.test(req.path))) return next();
        if (req.method === 'GET' && PUBLIC_SHARE_API_PATH_RE.test(req.path)
          && (!req.principal || !teamShareProjectId(db, req.path))) return next();
        return workspaceSelectorMiddleware!(req, res, next);
      });

      // SPA document navigation: unauthenticated → 302 to the login route so
      // the browser lands on the hub consent page instead of a Basic prompt.
      app.use(async (req, res, next) => {
        if (req.method === 'GET' && (PUBLIC_PROJECT_SPA_PATH_RE.test(req.path) || PUBLIC_SHARE_SPA_PATH_RE.test(req.path))) return next();
        if (resolveStaticSpaFallbackPath(req, staticDir) === null) return next();
        let outcome;
        try {
          outcome = await principalResolver!.resolve(req);
        } catch {
          outcome = { ok: false as const, reason: 'hub_unavailable' as const, hadCookie: false, failedCredential: 'none' as const };
        }
        if (outcome.ok) return next();
        res.setHeader('Cache-Control', 'no-store');
        if (outcome.reason === 'hub_unavailable') {
          return res.status(503).type('text/html').send(renderOAuthResultPage({
            ok: false,
            title: 'Sign-in unavailable',
            heading: 'Sign-in unavailable',
            message: 'Identity provider unavailable. Retry shortly.',
          }));
        }
        if (shouldClearSessionCookie(outcome)) {
          res.append('Set-Cookie', clearCookie(SESSION_COOKIE, '/', { secure: sessionCookieSecure }));
        }
        const nextPath = safeNextPath(req.originalUrl, principalAuth!.publicOrigin);
        return res.redirect(302, `/api/auth/login?next=${encodeURIComponent(nextPath)}`);
      });
    } else {
    app.use('/api', (req, res, next) => {
      if (openProbePaths.has(req.path)) return next();
      if (req.method === 'GET' && (PUBLIC_GITLAB_API_READ_PATH_RE.test(req.path) || PUBLIC_SHARE_FILE_API_PATH_RE.test(req.path))) return next();
      if (req.method === 'GET' && PUBLIC_SHARE_API_PATH_RE.test(req.path)) return next();
      if (req.method === 'GET') {
        const previewAsset = parseProjectPreviewAssetPath(req.path);
        if (
          previewAsset &&
          projectPreviewScopes.validate(previewAsset.projectId, previewAsset.scope)
        ) {
          return next();
        }
        const designSystemAsset = parseDesignSystemPreviewAssetPath(req.path);
        if (designSystemAsset && designSystemPreviewScopes.validate(designSystemAsset.designSystemId, designSystemAsset.scope)) {
          return next();
        }
      }
      // Loopback short-circuit. We ignore the proxied X-Forwarded-For
      // header here because a reverse proxy MUST always forward the
      // credentials; the loopback bypass exists for the localhost desktop
      // UI which has no proxy in the path.
      if (isLoopbackPeerAddress(req.socket?.remoteAddress)) return next();
      if (apiTokenAuthorizationMatches(req.get('authorization'), apiToken)) return next();
      if (
        req.method === 'POST'
        && PROJECT_RUN_SCOPED_EXPORT_PATH_RE.test(req.path)
        && toolTokenRegistry.validate(bearerTokenFromRequest(req), {
          endpoint: PROJECT_EXPORT_TOOL_ENDPOINT,
          operation: 'project:export',
        }).ok
      ) {
        return next();
      }
      res.setHeader('WWW-Authenticate', API_TOKEN_BASIC_CHALLENGE);
      return res.status(401).json({
        error: {
          code: 'API_TOKEN_REQUIRED',
          message: 'Authorization: Bearer <OD_API_TOKEN> or browser Basic authentication required',
        },
      });
    });

    // Docker Desktop forwards host-browser traffic across its bridge, so the
    // daemon correctly sees a non-loopback peer. Challenge the SPA document
    // navigation before serving any shell bytes; browsers then cache the Basic
    // credentials for same-origin /api requests. Static assets do not need a
    // separate challenge because the authenticated shell is the only entry
    // point and API routes still enforce credentials independently.
    app.use((req, res, next) => {
      if (req.method === 'GET' && (PUBLIC_PROJECT_SPA_PATH_RE.test(req.path) || PUBLIC_SHARE_SPA_PATH_RE.test(req.path))) return next();
      if (isLoopbackPeerAddress(req.socket?.remoteAddress)) return next();
      if (resolveStaticSpaFallbackPath(req, staticDir) === null) return next();
      if (apiTokenAuthorizationMatches(req.get('authorization'), apiToken)) return next();

      res.setHeader('WWW-Authenticate', API_TOKEN_BASIC_CHALLENGE);
      return res.status(401).type('text/plain').send(
        'OpenDesign authentication required. Use username "open-design" and OD_API_TOKEN as the password.',
      );
    });
    }
  }
  // Design-systems cluster (#24b step 4 batch 2): `server/compose-design-systems.ts`,
  // type-checked. Every value keeps its name here.
  const designSystemCatalogServices = composeDesignSystemCatalog({
    DESIGN_SYSTEMS_DIR,
    PROJECTS_DIR,
    USER_DESIGN_SYSTEMS_DIR,
    SKILL_ROOTS,
    DESIGN_TEMPLATE_ROOTS,
    ALL_SKILL_LIKE_ROOTS,
    get db() { return db; },
  });
  const {
    designSystemGitLabRef, designSystemServices, ensureUserDesignSystemWorkspaceProject,
    isProjectUsableDesignSystem, listAllDesignSystems, listAllDesignTemplates, listAllSkillLikeEntries,
    listAllSkills, readAvailableDesignSystem, readAvailableDesignSystemPackageInfo,
    readAvailableDesignSystemStaticFile, readAvailableDesignSystemTemplatePages,
    readDesignSystemWorkspaceTextFile, resolveUserDesignSystemShareDirectory,
    syncUserDesignSystemAssetsFromWorkspace, validateProjectDesignSystemId, validateProjectSkillId
  } = designSystemCatalogServices;


  // Chrome may strip the port from the Origin header on same-origin GET
  // requests. Only use this as a fallback for safe, idempotent GET requests;
  // mutating routes always require an exact origin/host match.
  function isPortlessLoopbackOrigin(origin) {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])$/.test(origin);
  }

  function reportHostForPoweredPreview(): string {
    return host === '0.0.0.0' || host === '::' || host === '[::]' || host === '::1'
      ? '127.0.0.1'
      : host;
  }

  function poweredPreviewHost(): string | null {
    const reportHost = reportHostForPoweredPreview();
    if (reportHost === '127.0.0.1') return 'localhost';
    if (reportHost === 'localhost') return '127.0.0.1';
    return null;
  }

  // Routes that serve content to sandboxed iframes (Origin: null) for
  // read-only purposes.  All other /api routes reject Origin: null.
  const _NULL_ORIGIN_SAFE_GET_RE =
    /^\/projects\/[^/]+\/(?:raw|preview)\/|^\/public\/gitlab\/projects\/[A-Za-z0-9._-]+\/files\/.+|^\/codex-pets\/[^/]+\/spritesheet$|^\/asset-cache$/;
  const _POWERED_PREVIEW_SAFE_RE = /^\/projects\/[^/]+\/powered\/.+$/u;

  // Reject cross-origin requests to API endpoints.
  // Health/version remain open for monitoring probes.
  // Non-browser clients (no Origin header) are always allowed.
  app.use('/api', (req, res, next) => {
    // Live artifact previews have stricter local-daemon validation and
    // loopback CORS handling on the route itself. Let that middleware produce
    // the structured error shape and preflight headers for preview embeds.
    if (/^\/live-artifacts\/[^/]+\/preview$/.test(req.path)) return next();

    // Zero-config browser extension: the OD Clipper only needs a liveness probe
    // plus POST /api/library/ingest. A web page cannot forge a
    // chrome-extension:// (or moz-extension://) origin, and the daemon is
    // loopback-bound, so these two bootstrap routes are auto-trusted without a
    // pairing handshake. Library read routes still fall through to the normal
    // origin guard.
    // NOTE: `req.path` here is mount-relative (the `/api` prefix is stripped),
    // so the predicate matches `/library/ingest`, not `/api/library/ingest`.
    if (isZeroConfigClipperLibraryRequest(req.method, req.path, req.headers.origin)) {
      return next();
    }

    const poweredHost = poweredPreviewHost();
    if (poweredHost && resolvedPort) {
      const requestHost = parseHostHeader(req.headers.host);
      const fetchMetadataPresent =
        req.headers['sec-fetch-site'] != null ||
        req.headers['sec-fetch-mode'] != null ||
        req.headers['sec-fetch-dest'] != null;
      const poweredReferer = (() => {
        const raw = Array.isArray(req.headers.referer) ? req.headers.referer[0] : req.headers.referer;
        if (typeof raw !== 'string' || raw.length === 0) return false;
        try {
          const parsed = new URL(raw);
          return parsed.hostname === poweredHost &&
            (parsed.port || (parsed.protocol === 'https:' ? '443' : '80')) === String(resolvedPort) &&
            /^\/api\/projects\/[^/]+\/powered\/.+/u.test(parsed.pathname);
        } catch {
          return false;
        }
      })();
      const isPoweredPreviewBrowserRequest =
        requestHost?.hostname === poweredHost &&
        requestHost.port === String(resolvedPort) &&
        (fetchMetadataPresent || poweredReferer);
      if (isPoweredPreviewBrowserRequest && !_POWERED_PREVIEW_SAFE_RE.test(req.path)) {
        return res.status(403).json({
          error: 'Powered preview origin cannot access this API route',
        });
      }
    }

    const origin = req.headers.origin;
    // Non-browser client → allow.
    if (origin == null || origin === '') return next();

    // Origin: null (sandboxed iframes).  Only allowed for safe, read-only
    // routes that set their own CORS headers for canvas drawing.
    if (origin === 'null') {
      const isSafeReadOnly = req.method === 'GET'
        && (_NULL_ORIGIN_SAFE_GET_RE.test(req.path) || PUBLIC_SHARE_FILE_API_PATH_RE.test(req.path));
      if (!isSafeReadOnly) {
        return res.status(403).json({ error: 'Origin: null not allowed for this route' });
      }
      return next();
    }

    // Fail-closed: block all browser origins until port is resolved.
    if (!resolvedPort) {
      return res.status(403).json({ error: 'Server initializing' });
    }

    const ports = allowedBrowserPorts(resolvedPort);
    // Paired browser-extension origins are persisted in library_tokens and
    // seeded into this in-memory allowlist at boot / on pairing.
    const allowedOrigins = [...extraAllowedOrigins, ...libraryExtensionAllowedOrigins()];
    if (!isAllowedBrowserOrigin(origin, req.headers.host, ports, host, allowedOrigins)) {
      if (req.method !== 'GET' || !isPortlessLoopbackOrigin(String(origin))) {
        return res.status(403).json({ error: 'Cross-origin requests are not allowed' });
      }
    }
    next();
  });
  // Heap/SQLite health: begun before the first SQLite open so a daemon that
  // dies seconds into startup still leaves a checkpoint for the next boot.
  const daemonHealth = beginDaemonHealthSession({
    dataRoot: RUNTIME_DATA_DIR,
    previousLogPath: resolveDaemonPreviousLogPath(runtime),
  });
  const db = openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR });
  // docs/next/agent-access.md: per-user `login_expired` verdicts for the shipped agents.
  const agentLoginHealth = createAgentLoginHealthStore(db);
  installAgentLoginHealthStore(agentLoginHealth);
  // Bound once the access service exists (it needs `hubTargetFor`); permissive until then.
  let agentAccessGate = null;
  let agentAccessForget = (_hubUserId) => {};
  // docs/next/agent-access.md: the agent a user-requested run uses (throws AgentNotConnectedError).
  let selectUserRunAgent = async (_actor, input) => input.requested ?? input.preferred ?? null;
  const invalidateUserCredentials = (hubUserId, agent) => {
    runCredentials.forgetUser(hubUserId);
    if (agent) agentLoginHealth.clear(hubUserId, agent);
    agentAccessForget(hubUserId);
  };
  daemonHealth?.setStorageProbe(() => readSqlitePageStats({ db, file: db.name }));
  const sessionPurgeHorizonMs = 7 * 86_400_000;
  if (principalAuth) {
    // Invariant I12: the session store rides the one app.sqlite handle above.
    sessionStore = createSessionStore(db, principalAuth.cipher, {
      absoluteMaxMs: resolveSessionAbsoluteMaxMs(process.env),
    });
    console.info(`[auth] purged ${sessionStore.purgeExpired(Date.now() - sessionPurgeHorizonMs)} expired sessions`);
    // Shared by the principal resolver and the F13b routine self-heal
    // (`routine_owner_key_rejected`): a hub user whose key died takes the
    // per-user credential cache and isolation subject with them.
    onHubUserInvalidated = (hubUserId) => {
      runCredentials.forgetUser(hubUserId);
      void executionIsolation?.destroy(hubUserId, 'revoked').catch((error) => {
        console.warn(`[isolation] destroy(${hubUserId}, revoked) failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    principalResolver = createPrincipalResolver({
      hub: principalAuth.hub,
      sessions,
      apiToken: apiTokenAuthEnabled ? apiToken : null,
      publicOrigin: principalAuth.publicOrigin,
      cacheMs: principalAuth.cacheMs,
      graceMs: principalAuth.graceMs,
      // F10d: a revoked bearer / logged-out session takes its authority
      // partition (directory lease, caches, retained key) with it.
      onIdentityInvalidated: (identityKey) => evictWorkspaceAuthority?.(identityKey),
      onUserInvalidated: (hubUserId) => onHubUserInvalidated(hubUserId),
    });
  }
  // #71: preview scopes survive a restart. Both registries write through to
  // `preview_scopes` from here on and serve the rows still inside their grace;
  // a signed-in holder is rebuilt from its cookie session (no key is stored).
  // Nothing has been served yet, so no scope predates this.
  const purgeExpiredPreviewScopeRows = () => {
    try {
      return purgeExpiredPreviewScopes(db, Date.now());
    } catch (error) {
      console.warn(`[preview-scopes] purge failed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  };
  purgeExpiredPreviewScopeRows();
  const restorePreviewHolder = principalAuth
    ? (sessionId: string, hubUserId: string, at: number) =>
      principalForStoredSession(sessions(), principalAuth.hub.hubUrl, sessionId, hubUserId, at)
    : undefined;
  const restoredPreviewScopes = {
    project: projectPreviewScopes.attachPersistence(createPreviewScopeStore(db, { kind: 'project', restoreUserPrincipal: restorePreviewHolder })),
    designSystem: designSystemPreviewScopes.attachPersistence(createPreviewScopeStore(db, { kind: 'design-system', restoreUserPrincipal: restorePreviewHolder })),
  };
  if (restoredPreviewScopes.project + restoredPreviewScopes.designSystem > 0) {
    console.info(`[preview-scopes] restored ${restoredPreviewScopes.project} project and ${restoredPreviewScopes.designSystem} design-system preview scope(s)`);
  }
  // Hourly row maintenance: expired daemon sessions (multi-user only) and
  // preview scopes past their grace.
  setInterval(() => {
    sessionStore?.purgeExpired(Date.now() - sessionPurgeHorizonMs);
    purgeExpiredPreviewScopeRows();
  }, 3_600_000).unref();
  const commentAnchorRepair = repairTeamProjectCommentAnchorConversations(db);
  if (commentAnchorRepair.created > 0) {
    console.warn(
      `[comments] repaired ${commentAnchorRepair.created} historical Team project comment anchor(s)`,
    );
  }
  // Restore paired browser-extension origins into the in-memory allowlist the
  // /api origin middleware above consults, so a paired clipper survives daemon
  // restarts without re-pairing.
  try {
    seedLibraryExtensionOrigins(listLibraryTokenOrigins(db));
  } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */
    // best-effort: a fresh db with no library_tokens is fine
  }
  const pluginInstallation = createPluginInstallationHelpers({
    db,
    installFromLocalFolder,
    PLUGIN_REGISTRY_ROOTS,
    PLUGIN_LOCKFILE_PATH,
    PLUGIN_UPLOAD_MAX_BYTES,
  });
  const mediaTaskStore = createMediaTaskStore(db, {
    isRunActive: (runId) => toolTokenRegistry.activeRunTokenCount(runId) > 0,
  });
  const {
    authorizeToolRequest,
    optionalToolGrantFromRequest,
    requestProjectOverride,
    requestRunOverride,
  } = createToolRequestAuth(toolTokenRegistry);
  // Wire the upload-destination bridge to this db so multer can route
  // file uploads into baseDir-rooted projects' actual folders.
  projectMetadataLookup = (id) => {
    try { return getProject(db, id)?.metadata ?? null; } catch { return null; }
  };
  uploadActorLookup = (req) => {
    try { return projectActorForRequest(req); } catch { return null; }
  };
  // The third-party connector stack and the external MCP servers were removed
  // (docs/next/removed-connectors.md); delete the secrets they left in the
  // data root. Fire-and-forget, never throws.
  void import('./migration/retired-connector-credentials.js')
    .then(async ({ removeRetiredConnectorCredentials, removeRetiredExternalMcpData, removeStaleProjectMcpJson }) => {
      await removeRetiredConnectorCredentials({ dataDir: RUNTIME_DATA_DIR });
      await removeRetiredExternalMcpData({ dataDir: RUNTIME_DATA_DIR });
      await removeStaleProjectMcpJson({ dataDir: RUNTIME_DATA_DIR, projectsDir: PROJECTS_DIR });
    })
    .catch(() => undefined);

  // RoutineService persistence is a thin adapter over the SQLite helpers.
  // Routines are stored as DB rows; the service holds in-memory timers and
  // delegates "list me everything" / "record a run" back to SQLite.
  const { intervalMs: routineTestFireIntervalMs, refused: routineTestFireRefused } = resolveRoutineTestFireIntervalMs(process.env);
  if (routineTestFireRefused) {
    console.warn(`[routines] ${routineTestFireRefused}`);
  }
  if (routineTestFireIntervalMs !== null) {
    console.warn(`[routines] TEST fire-interval override active: every enabled routine fires every ${routineTestFireIntervalMs} ms`);
  }
  routineService = new RoutineService({
    list: () => listRoutines(db).map((row) => routineDbRowToContract(row, null)),
    insertRun: (run, options) => {
      const row = {
        id: run.id,
        routineId: run.routineId,
        trigger: run.trigger,
        status: run.status,
        projectId: run.projectId,
        conversationId: run.conversationId,
        agentRunId: run.agentRunId,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        summary: run.summary,
        error: run.error,
        errorCode: run.errorCode,
        actorUserId: run.actorUserId,
      };
      if (options?.scheduledSlotAt != null) {
        return Boolean(insertScheduledRoutineRun(db, row, options.scheduledSlotAt));
      }
      insertRoutineRun(db, row);
      return true;
    },
    updateRun: (id, patch) => {
      updateRoutineRun(db, id, patch);
    },
    getLatestRun: (routineId) => getLatestRoutineRun(db, routineId),
    recordSkip: (routineId, skip, at) => {
      recordRoutineSkip(db, routineId, { at, slotAt: skip.slotAt, reason: skip.reason });
    },
    clearSkip: (routineId) => {
      clearRoutineLastSkip(db, routineId);
    },
    refreshOwnerUser: (routineId, hubUserId, user) => {
      refreshRoutineOwnerUser(db, routineId, { hubUserId, userJson: JSON.stringify(user) });
    },
  }, { testFireIntervalMs: routineTestFireIntervalMs });
  let daemonUrl = `http://127.0.0.1:${port}`;

  // Boot reconcile: any critique_runs row left in 'running' state by a prior
  // daemon crash gets flipped to 'interrupted' with rounds_json.recoveryReason
  // = 'daemon_restart' so the spec's daemon-restart-mid-run failure mode is
  // honored on every boot. staleAfterMs comes from CritiqueConfig, not a
  // hardcoded constant.
  const reconciledStaleRuns = reconcileStaleRuns(db, { staleAfterMs: critiqueCfg.totalTimeoutMs });
  if (reconciledStaleRuns > 0) {
    console.warn(`[critique] reconcileStaleRuns flipped ${reconciledStaleRuns} stale running row(s) to interrupted`);
  }
  const mediaReconcile = reconcileMediaTasksOnBoot(db, {
    terminalTtlMs: TASK_TTL_AFTER_DONE_MS,
  });
  if (mediaReconcile.interrupted > 0 || mediaReconcile.deleted > 0) {
    console.warn(
      `[media] reconcileMediaTasksOnBoot interrupted ${mediaReconcile.interrupted} task(s), ` +
        `deleted ${mediaReconcile.deleted} expired terminal task(s)`,
    );
  }
  mediaTaskStore.mediaTasks.clear();
  for (const row of listRecentMediaTasks(db, { terminalTtlMs: TASK_TTL_AFTER_DONE_MS })) {
    mediaTaskStore.hydrateMediaTask(row);
  }

  // Chat-artifact snapshot maintenance: one pass now, then a pass per period
  // for as long as the daemon lives. Blob-store initialization is deliberately
  // separate from the SQLite migration and never blocks startup: a broken
  // snapshot store must degrade the cards, not the daemon.
  //
  // The period defaults to 0 (boot-only, today's behaviour) because no period
  // has been ruled on yet — see `resolveChatArtifactMaintenanceIntervalMs`.
  const chatArtifactMaintenance = startChatArtifactMaintenance({
    db,
    blobs: CHAT_ARTIFACT_BLOBS,
    quota: CHAT_ARTIFACT_QUOTA,
    resolveSourcePath: (projectId, relativePath) => {
      try {
        const project = getProject(db, projectId);
        // F14c #21: background maintenance has no actor; GitLab projects resolve to no source path.
        if (isGitLabBacked(project?.metadata)) return null;
        const dir = resolveProjectDir(PROJECTS_DIR, projectId, project?.metadata, { actor: null });
        return path.join(dir, relativePath.split('/').join(path.sep));
      } catch {
        return null;
      }
    },
    gcDryRun: process.env.OD_CHAT_ARTIFACT_GC !== '1',
    intervalMs: resolveChatArtifactMaintenanceIntervalMs(process.env),
  });

  if (process.env.OD_CODEX_DISABLE_PLUGINS === '1') {
    console.log('[od] Codex plugins disabled via OD_CODEX_DISABLE_PLUGINS=1');
  }

  let bundledMarketplaceEntries = [];
  // Plan §3.I3 / spec §23.3.5 — register every plugin under
  // <resourceRoot>/plugins/_official/** in packaged runs, or
  // <projectRoot>/plugins/_official/** in workspace runs, as bundled plugins. The walker
  // is idempotent (upserts on every boot) so a daemon upgrade rotates
  // the bundled set in lockstep with the code. ENOENT is silent —
  // running the daemon outside the dev tree just skips this step.
  try {
    const result = await registerBundledPlugins({
      db,
      bundledRoot: BUNDLED_PLUGINS_DIR,
      marketplaceProvenance: {
        sourceMarketplaceId: OFFICIAL_MARKETPLACE_ID,
        marketplaceTrust:    'official',
        entryNamePrefix:     'open-design',
      },
    });
    bundledMarketplaceEntries = result.registered.map((plugin) =>
      officialMarketplaceEntry(plugin, { bundledPluginsDir: BUNDLED_PLUGINS_DIR, projectRoot: PROJECT_ROOT }),
    );
    if (result.registered.length > 0) {
      console.log(`[plugins] registered ${result.registered.length} bundled plugin(s)`);
    }
    if (result.warnings.length > 0) {
      for (const w of result.warnings) console.warn(`[plugins] bundled warn: ${w}`);
    }
  } catch (err) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
    console.warn(`[plugins] bundled registration failed: ${(err)?.message ?? err}`);
  }

  try {
    const seedDirs = await fs.promises.readdir(PLUGIN_REGISTRY_DIR, { withFileTypes: true }).catch((err) => {
      if (err?.code === 'ENOENT') return [];
      throw err;
    });
    const { ensureMarketplaceManifest } = await import('./plugins/marketplaces.js');
    for (const dirent of seedDirs) {
      if (!dirent.isDirectory()) continue;
      const id = dirent.name;
      const manifestText = await marketplaceSeedManifestText(id, bundledMarketplaceEntries);
      if (!manifestText) continue;
      const configured = defaultMarketplaceSeedConfig(id);
      const result = ensureMarketplaceManifest(db, {
        id,
        url: configured.url,
        trust: configured.trust,
        manifestText,
      });
      if (result.ok) {
        console.log(`[plugins] seeded ${id} registry source (${result.row.manifest.plugins.length} plugin(s))`);
      } else {
        console.warn(`[plugins] ${id} registry seed failed: ${result.message}`);
      }
    }
  } catch (err) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
    console.warn(`[plugins] registry seed failed: ${(err)?.message ?? err}`);
  }

  // Plan §3.A5 / spec §16 Phase 5 / PB2: periodic snapshot GC. Disabled
  // when OD_SNAPSHOT_GC_INTERVAL_MS is 0; otherwise one-time bootstrap
  // sweep + interval. The function returns a NOOP_HANDLE when disabled
  // so we don't have to branch on the result.
  const snapshotGc = startSnapshotGc({ db });
  // One immediate sweep so a daemon that just gained the ALTER doesn't
  // wait the full interval before reaping pre-existing expired rows.
  try {
    const initialSweep = pruneExpiredSnapshots(db);
    if (initialSweep.removed > 0) {
      console.log(`[plugins] snapshot GC startup sweep removed ${initialSweep.removed} row(s)`);
    }
  } catch (err) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
    console.warn(`[plugins] snapshot GC startup sweep failed: ${(err)?.message ?? err}`);
  }
  void snapshotGc; // keep handle alive for the daemon's lifetime

  // Memory hygiene: one-time removal of entries the retired chat
  // auto-extraction pipelines wrote (regex-pack artifacts + chat-form
  // residue in user_profile). Marker-gated inside, so this is a no-op on
  // every boot after the first. Best-effort — memory cleanup must never
  // block the daemon from serving.
  if (!multiUser) try {
    const memoryCleanup = await runAutoExtractionCleanup(RUNTIME_DATA_DIR);
    if (memoryCleanup.ran && (memoryCleanup.deletedIds.length > 0 || memoryCleanup.profilePruned)) {
      console.log(
        `[memory] auto-extraction cleanup removed ${memoryCleanup.deletedIds.length} entr(y/ies)`
        + `${memoryCleanup.profilePruned ? ' and pruned user_profile to canonical fields' : ''}`,
      );
    }
  } catch (err) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
    console.warn('[memory] auto-extraction cleanup failed:', err);
  }

  // Warm agent-capability probes (e.g. whether the installed Claude Code
  // build advertises --include-partial-messages) so the first /api/chat
  // hits a populated cache even if /api/agents hasn't been called yet.
  void readAppConfig(RUNTIME_DATA_DIR)
    .then((config) => detectAgents(config.agentCliEnv ?? {}))
    .catch(() => detectAgents().catch(() => {}));

  await recoverStaleLiveArtifactRefreshes({ projectsRoot: PROJECTS_DIR }).catch((error) => {
    console.warn('[od] Failed to recover stale live artifact refreshes:', error);
  });

  registerOpenPencilAssets(app, principalAuth?.publicOrigin);
  if (fs.existsSync(staticDir)) {
    app.use(express.static(staticDir));
  }
  // Workspace-authority cluster (#24b step 4 batch 2): `server/compose-workspace-authority.ts`,
  // type-checked. Every value keeps its name here.
  const workspaceAuthorityServices = await composeWorkspaceAuthority({
    RUNTIME_DATA_DIR,
    PROJECTS_DIR,
    workspaceAuthorityCacheMode,
    multiUser,
    principalAuth,
    get sessionStore() { return sessionStore; },
    get principalResolver() { return principalResolver; },
    get workspaceSelectorMiddleware() { return workspaceSelectorMiddleware; },
    set workspaceSelectorMiddleware(value) { workspaceSelectorMiddleware = value; },
    get evictWorkspaceAuthority() { return evictWorkspaceAuthority; },
    set evictWorkspaceAuthority(value) { evictWorkspaceAuthority = value; },
    get workspaceHubSubscriptions() { return workspaceHubSubscriptions; },
    db,
  });
  const {
    describeCollabProject, activeWorkspace, workspaceTypes,
    buildWorkspaceAuthority, singletonSession, singletonAuthority, buildUserAuthority,
    isWorkspacePrincipalLive, workspaceAuthorities, authorityFor, authorityForReq, resourceAuthorities,
    bindResourceAuthority, contextToResourceHubPrincipal, singletonEscapeWarnings, currentAuthority,
    workspaceExactAuthorityCache, workspaceDirectoryAuthority, workspaceExactContextCache,
    fetchWorkspaceDirectory, fetchFreshMutationWorkspaceDirectory, fetchFreshBackgroundWorkspaceDirectory,
    verifyExplicitWorkspaceRequestContext, verifyWorkspaceReadAuthority, verifyWorkspaceRequestAuthority,
    verifyPersonalProjectDeleteLeaseAuthority, fetchProjectCreationWorkspaceDirectory, listWorkspaceDirectory,
    resolveAuthoritativeTeamWorkspaceContext, teamResourceVersions, resolveDesignSystemWorkspaceContext,
    resolveDesignSystemWorkspaceScope, reservedDesignSystemResourceIds,
    createWorkspaceOwnedDesignSystemForContext, createWorkspaceOwnedDesignSystem,
    nativeHubCollabClient, collabTeamProjectCatalog, nativeHubTeamProjectCatalog,
    workspaceTeamProjectCatalog, workspaceHubAccountIdentity,
    resetWorkspaceIdentityCaches, refreshWorkspaceHubAccountIdentity,
    fetchWorkspaceDirectoryForAccountSurface, fetchWorkspaceDirectoryForAccountSurfaceFor,
    workspaceContextProvider, cachedWorkspaceContextForRequest, verifyWorkspaceContextReadAuthority,
    resolveCreatedProjectHome
  } = workspaceAuthorityServices;

  // Collab cluster (#24b step 4 batch 2): `server/compose-collab.ts`,
  // type-checked. Every value keeps its name here.
  const collabServices = composeCollab({
    PROJECTS_DIR,
    USER_DESIGN_SYSTEMS_DIR,
    activeProjectEventSinks,
    workspaceEventSinks,
    emitProjectEvent,
    emitWorkspaceEvent,
    emitWorkspaceDirectoryChanged,
    hubEventRefreshToken,
    handleHubWorkspaceContextChanged,
    handleHubWorkspaceAccessRevoked,
    createSseResponse,
    workspaceAuthorityCacheMode,
    multiUser,
    principalAuth,
    get workspaceHubSubscriptions() { return workspaceHubSubscriptions; },
    set workspaceHubSubscriptions(value) { workspaceHubSubscriptions = value; },
    get workspaceAnalyticsService() { return workspaceAnalyticsService; },
    projectActorForRequest,
    app,
    designSystemGitLabRef,
    db,
    describeCollabProject,
    activeWorkspace,
    workspaceTypes,
    singletonAuthority,
    isWorkspacePrincipalLive,
    authorityForReq,
    contextToResourceHubPrincipal,
    currentAuthority,
    workspaceExactAuthorityCache,
    workspaceDirectoryAuthority,
    workspaceExactContextCache,
    fetchWorkspaceDirectory,
    fetchFreshBackgroundWorkspaceDirectory,
    verifyExplicitWorkspaceRequestContext,
    listWorkspaceDirectory,
    resolveAuthoritativeTeamWorkspaceContext,
    nativeHubCollabClient,
    collabTeamProjectCatalog,
    nativeHubTeamProjectCatalog,
    workspaceTeamProjectCatalog,
    fetchWorkspaceDirectoryForAccountSurfaceFor,
    workspaceContextProvider,
    cachedWorkspaceContextForRequest,
    verifyWorkspaceContextReadAuthority,
    get reconcileTeamResourcesFromRemote() { return reconcileTeamResourcesFromRemote; },
    get gitlabClones() { return gitlabClones; },
  });
  const {
    persistWorkspaceProjectSyncState, persistWorkspaceProjectVisibility,
    invalidatePresenceReadCache, markPresenceReadCacheStale,
    gitlabAdapterRef, gitlabScaffoldRef, gitLabDestinationForRequest, requireGitLabScopeRef,
    repositoryAssociationRef, gitLabRepositoryAccessLevelRef, gitLabOwnLineAccess, gitLabProjectRecentlyReady,
    gitLabProjectPreparingFor, gitLabOwnLineFloorApplies, gitLabOwnLineWriterForStatus, collab,
    reconcileImpossibleTeamShares, backgroundHubJobSkipped, skipBackgroundHubJob,
    resolveBoundProjectWorkspaceContext, teamProjectsLister, nativeHubCollab,
    withoutLocallyUnsharedProjects, revokedTeamProjectMirrors, setTeamProjectMirrorRevoked,
    resolveSharedProjectOwner, authoritativePresenceWorkspaces, presenceScopeFor,
    verifyPresenceWorkspaceRequest, presenceRoutes,
    verifyProjectWorkspaceContextForRequest, verifiedWorkspaceContextForRequest,
    verifiedWorkspaceReadContextForRequest, resolveLocalProjectCommentWorkspaceContext,
    resolveProjectCommentWorkspaceContext, resolveProjectCommentReadWorkspaceContext,
    resolveFreshProjectCommentWorkspaceContext,
    localNativeHubClients, nativeHubForRequest,
    scopedWorkspaceInvalidationPollers, workspaceInvalidationPollerFor, pollWorkspaceInvalidationForWorkspace,
    workspaceAuthorityHealth, dirtyCommentProjects, hubEventRefreshes, workspaceDirectoryRefreshes,
    directoryConnectionIdentities, directoryHealthyConnections, directoryConnectionKey,
    currentWorkspaceDirectoryIdentity, syncWorkspaceDirectoryRealtimeHealth, requestWorkspaceDirectoryRefresh,
    restoreDirtyCommentProject, emitTeamProjectsChanged, startWorkspaceHubSubscriber
  } = collabServices;

  // Team-resources cluster (#24b step 4 batch 2): `server/compose-team-resources.ts`,
  // type-checked. Every value keeps its name here.
  const teamResourcesServices = composeTeamResources({
    USER_SKILLS_DIR,
    USER_DESIGN_SYSTEMS_DIR,
    PLUGIN_REGISTRY_ROOTS,
    emitWorkspaceEvent,
    get workspaceHubSubscriptions() { return workspaceHubSubscriptions; },
    app,
    ensureUserDesignSystemWorkspaceProject,
    listAllDesignSystems,
    listAllSkills,
    resolveUserDesignSystemShareDirectory,
    db,
    authorityForReq,
    resourceAuthorities,
    bindResourceAuthority,
    currentAuthority,
    verifyExplicitWorkspaceRequestContext,
    teamResourceVersions,
    persistWorkspaceProjectVisibility,
    collab,
    skipBackgroundHubJob,
    emitTeamProjectsChanged,
  });
  const {
    rememberedTeamResourceScopes, rememberTeamResourceScope, resolveTeamResourceScope,
    resolveTeamResourceScopeForWorkspaceId, teamResourceScopeStillAuthorized, teamResourceStillShared,
    syncSharedTeamPlugin, syncSharedTeamDesignSystem, syncSharedTeamSkill, sharedTeamResourcesCommands,
    nativeResourceRunner, sharedTeamResourcesCommand, teamResourceMaterializationGate,
    teamResourcePullBatchers, pullTeamResource, cachedTeamResourceList, runTeamResourceCommand,
    designSystemsTeamResourceShare, designSystemBackingProjects, designSystemBackingProjectKey,
    designSystemsTeamShare, designSystemsTeamList, notifyDesignSystemLinkedMutation, pluginsTeamShare,
    pluginsTeamList, skillsTeamShare, skillsTeamList, teamResourceListByKind, RECONCILED_TEAM_RESOURCE_KINDS,
    adoptLegacyWorkspaceTeamPluginBindings, adoptLegacyWorkspaceTeamDesignSystemBindings,
    adoptLegacyWorkspaceTeamSkillBindings, reconcileTeamResourceKind, teamResourceMaterializationIsReady,
    teamResourceEventCoordinator, reconcileTeamResourcesFromRemote,
    persistentTeamResourceBackgroundWorkspaceIds, teamResourceBackgroundWorkspaceIds, teamResourcesPollTimer,
    pollTeamResources
  } = teamResourcesServices;


  registerMemoryRoutes(app, {
    http: { createSseResponse, requireLocalDaemonRequest },
    paths: { RUNTIME_DATA_DIR, PROJECT_ROOT, PROJECTS_DIR },
    appConfig: { readAppConfig },
    // F11c §7.2: the seam is constructed after the run registry below; the
    // route reads it lazily per request.
    credentials: () => runCredentials,
    // F13a §3 #10: the media credential seam, read lazily for the same reason.
    mediaCredentialResolver: () => mediaCredentials,
    runActorForRequest: memoryActorForRequest,
    memoryDataDirForRequest,
    multiUser,
  });

  registerAutomationRoutes(app, {
    paths: { RUNTIME_DATA_DIR },
    multiUser,
    automationDataDirForRequest: memoryDataDirForRequest,
  });

  // Reconcile follow-up — the inline POST /api/projects body that lived
  // on garnet (with baseDir privilege check, linkedDirs validation,
  // template snapshot seeding, plugin snapshot resolution with default
  // scenario fallback) is intentionally dropped here. main moved project
  // route registration into `./routes/project/index.js` via PR #1043, so the
  // simple project-create surface is wired through `registerProjectRoutes`
  // further down. Plugin-snapshot-resolution / default-scenario-fallback
  // from garnet need to be re-integrated into routes/project/index.ts as a
  // follow-up — see reconcile decision log.
  // (legacy POST /api/projects body deleted — see registerProjectRoutes below.)

  let automaticDiagnostics: AutomaticDiagnostics | null = null;
  const telemetry = registerTelemetryRoutes(app, {
    dataDir: RUNTIME_DATA_DIR,
    namespace: runtime?.namespace,
    readAppConfig,
    writeAppConfig,
    onClientExperience: (evidence) => automaticDiagnostics?.record({
      sourceId: `client:${evidence.occurrenceId}`, kind: evidence.category,
      at: Date.now(), runId: evidence.runId, projectId: evidence.projectId,
      conversationId: evidence.conversationId, errorCode: evidence.errorCode, detail: evidence,
    }) ?? null,
    onHostFault: (event, properties) => automaticDiagnostics?.record({
      sourceId: `host:${event}:${typeof properties.previous_session_id === 'string' ? properties.previous_session_id : randomUUID()}`,
      kind: event, at: Date.now(), detail: properties,
    }) ?? null,
    multiUser,
  });
  const resolvedAppVersionInfo = normalizeTelemetryAppVersionInfo(
    await telemetry.resolveAppVersion(),
  );
  const currentAppVersionInfo = () =>
    normalizeTelemetryAppVersionInfo(telemetry.getCachedAppVersion())
    ?? resolvedAppVersionInfo;
  const currentAppVersion = () =>
    currentAppVersionInfo()?.version ?? UNKNOWN_APP_VERSION;
  const { analyticsService } = telemetry;
  registerStrategyRolloutRoutes(app, {
    requireLocalDaemonRequest,
    // Uncaught on purpose: an operator asking which mode is in effect must get
    // an error when the config cannot be read, never `off` / `default`.
    readOdNextPreference: () => readAppConfig(RUNTIME_DATA_DIR),
  });
  workspaceAnalyticsService = analyticsService;
  console.info(
    '[telemetry] effective run sink',
    describeRunTelemetrySink(
      readRunTelemetrySinkConfig(process.env, {}),
    ),
  );
  try {
    automaticDiagnostics = new AutomaticDiagnostics({
      dataRoot: RUNTIME_DATA_DIR,
      relayOrigin: diagnosticRelayUrl(process.env),
      consent: () => automaticDiagnosticsConsent(RUNTIME_DATA_DIR),
      sources: (incident) => buildAutomaticDiagnosticSources({ runtime, projectRoot: PROJECT_ROOT,
        runsDir: path.join(RUNTIME_DATA_DIR, 'runs'), dataDir: RUNTIME_DATA_DIR }, incident),
      baselineSources: () => buildAutomaticDiagnosticSources({ runtime, projectRoot: PROJECT_ROOT,
        runsDir: path.join(RUNTIME_DATA_DIR, 'runs'), dataDir: RUNTIME_DATA_DIR }, { agentId: '*' }),
      context: () => currentAppVersionInfo(),
      onDelivered: (incidentId, receipt, evidence) => {
        console.info(DIAGNOSTIC_DELIVERY_LOG_PREFIX, incidentId, JSON.parse(receipt).object_key);
        void analyticsService.captureSafety({ eventName: 'diagnostic_bundle_uploaded',
          appVersion: currentAppVersion(), properties: { diagnostic_incident_id: incidentId,
            diagnostic_object_key: JSON.parse(receipt).object_key, run_id: evidence.runId,
            fault_kind: evidence.kind } }).catch(() => {});
      },
    });
    automaticDiagnostics.start();
  } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ console.warn('[diagnostics] local outbox unavailable'); }
  const stopDiagnosticConfigObserver = observeAppConfig(RUNTIME_DATA_DIR, () => automaticDiagnostics?.consentChanged());
  const stopDiagnosticApiObserver = observeApiFailures((failure) => {
    const fault = diagnosticFaultFromApi(failure);
    if (fault) automaticDiagnostics?.record(fault);
  });
  const observeDiagnosticRun = createDiagnosticRunObserver();
  const stopEvidenceDelivery = startEvidenceDelivery(RUNTIME_DATA_DIR);
  const strategyWriteEvidence = createStrategyRunWriteEvidenceRecorder(db);
  const codexThreadCleanupOwner = createCodexThreadCleanupOwner();
  const daemonInstanceId =
    `${readAppConfigSync(RUNTIME_DATA_DIR).installationId ?? os.hostname()}:${process.pid}:${randomUUID()}`;
  // Execution-isolation cluster (#24b step 4 batch 2): `server/compose-isolation.ts`,
  // type-checked. Every value keeps its name here; `executionIsolation` is assigned through the setter.
  const isolationServices = await composeIsolation({
    PROJECT_ROOT,
    SKILLS_DIR,
    DESIGN_SYSTEMS_DIR,
    DESIGN_TEMPLATES_DIR,
    CRAFT_DIR,
    RUNTIME_DATA_DIR,
    PROJECTS_DIR,
    USER_SKILLS_DIR,
    USER_DESIGN_SYSTEMS_DIR,
    USER_DESIGN_TEMPLATES_DIR,
    get isolationFactory() { return isolationFactory; },
    multiUser,
    principalAuth,
    get executionIsolation() { return executionIsolation; },
    set executionIsolation(value) { executionIsolation = value; },
    get loginFileWriteBacks() { return loginFileWriteBacks; },
    db,
    currentAppVersionInfo,
    daemonInstanceId,
  });
  const { isolationPreflightReport, isolationSubjectScope, isolationAdminUsers, isAdminUser, isolationNotes, isolationSummaryFor } = isolationServices;

  // Runs cluster (#24b step 4): `server/compose-runs.ts`, type-checked. Every
  // value keeps its name here; the three the root owns as mutable state are
  // assigned from the result (no `await` separated them before either).
  const runsServices = composeRuns({
    db,
    RUNTIME_DATA_DIR,
    PROJECTS_DIR,
    PROJECT_ROOT,
    LANGFUSE_TERMINAL_FALLBACK_DELAY_MS,
    multiUser,
    principalAuth,
    daemonInstanceId,
    get executionIsolation() { return executionIsolation; },
    get automaticDiagnostics() { return automaticDiagnostics; },
    telemetry,
    analyticsService,
    currentAppVersion,
    currentAppVersionInfo,
    observeDiagnosticRun,
    strategyWriteEvidence,
    credentialSecretVault,
    providerServices,
    runArtifactBaselines,
    recordRunMemoryVerification,
    runActorForRun,
    runActorForRequest,
    createFinalizedMessageTelemetryReporter,
    shouldReportRunCompletionTelemetryFallbackStatus,
    createSseErrorPayload,
    createSseResponse,
    // Annotation lifecycle: the line a run lands on (same rule as the comment
    // routes' `currentRefFor`), and the relay of daemon-made status changes.
    annotationLineRefFor: (projectId, actor) => {
      if (!multiUser) return null;
      const project = getProject(db, projectId);
      const runActor = actor as RunActor | null;
      if (!project || !isGitLabBacked(project.metadata) || !runActor?.gitlab || !runActor.hubUserId) return null;
      const row = getProjectGitLabSyncRow(db, projectId, runActor.hubUserId);
      const ref = row?.currentRef ?? (() => { try { return ownBranchFor(runActor).ref; } catch { return null; } })();
      return ref ? ref.replace(/^refs\/heads\//u, '') : null;
    },
    relayAnnotationChanges: (comments) => {
      const projects = new Set<string>();
      for (const comment of comments) {
        projects.add(comment.projectId);
        if (!nativeHubCollab) continue;
        void resolveBoundProjectWorkspaceContext(comment.projectId)
          .then((context) => {
            if (!context || context.workspaceType !== 'team' || context.memberStatus !== 'active') return;
            if (!nativeHubCollab.enqueueComment(comment, context)) {
              console.warn('[od] refused to enqueue an annotation lifecycle update without exact Team authority');
            }
          })
          .catch((error) => console.warn('[od] annotation lifecycle relay skipped', error));
      }
      for (const projectId of projects) emitProjectEvent(projectId, { type: 'comment-changed', projectId, at: Date.now() });
    },
  });
  const {
    usageLedger, runPreferencesStore, usageRetention, pruneUsage, recordUsageCollectionFailure, design,
    taskObservationRollout, reportedRuns, terminalTelemetryFallbackTimers, reportFinalizedMessage,
    reportRunCompletionTelemetryFallback, runAnalyticsLifecycle, internalRunCreation, localCredentialSource,
    credentialScopesMode, agentGitLabReadMode, credentialRouter, runCredentials, localMediaCredentials,
    mediaCredentials, mediaActorForRequest, mediaCredentialsForRun,
  } = runsServices;
  proxyUsageSink = runsServices.proxyUsageSink;
  runActorLookup = runsServices.runActorLookup;
  loginFileWriteBacks = runsServices.loginFileWriteBacks;
  // Conversation ownership (multi-user team projects): teammates read, only
  // the owner changes. One gate shared by the conversation and run routes.
  // Maintainer+ on the backing repository (the same cached `members/all` read
  // the own-line gate uses): may stop any run and delete any conversation.
  const conversationProjectMaintainer = async (req, projectId: string): Promise<boolean> => {
    const actor = projectActorForRequest(req);
    if (!actor?.gitlab || !gitLabOwnLineFloorApplies(projectId)) return false;
    return (await gitLabOwnLineAccess.accessLevel(actor, projectId)) >= CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL;
  };
  const conversationOwnership = createConversationOwnershipGate({
    db,
    multiUser,
    isProjectMaintainer: conversationProjectMaintainer,
    requesterFor: (req) => {
      const principal = requestPrincipal(req);
      if (principal.kind === 'user') {
        const user = principal.user;
        const name = (typeof user.name === 'string' && user.name.trim())
          || (typeof user.gitlab?.username === 'string' && user.gitlab.username)
          || user.email || null;
        return { userId: principal.hubUserId, name };
      }
      if (principal.kind === 'service' && principal.via === 'tool-token' && typeof principal.runId === 'string'
        && (req as { toolGrant?: { runId?: string } }).toolGrant?.runId === principal.runId) {
        const actor = runActorForRun(principal.runId);
        return actor ? { userId: actor.hubUserId, name: actor.displayName ?? actor.gitlab?.username ?? actor.username } : null;
      }
      return null;
    },
    runsFor: (projectId, conversationId) => design.runs.list(conversationId ? { projectId, conversationId } : { projectId }),
    sendApiError,
  });
  // Interactive Terminal sessions (node-pty). In-memory, process-local, and
  // killed on daemon shutdown — see shutdownDaemonRuns below.
  const terminalService = createTerminalService();
  const browserSessionService = createBrowserSessionService(path.join(RUNTIME_DATA_DIR, 'browser-sessions'));

  // Runs are process-local, but their terminal obligations are durable. On a
  // fresh daemon boot, repair stale message rows and replay any PostHog or
  // Langfuse terminal work whose checkpoint was not committed. Network work
  // stays off the startup critical path — but the pass reads and writes the
  // database, so a daemon that stops while it is still walking the runs must
  // disarm it and wait for it (#58): the stop hook below does, bounded, and
  // the runs it skips are revisited on the next boot.
  // A stopped pass ends at the next run boundary; one run's PostHog/Langfuse
  // replay is bounded by their own request timeouts, so this only guards a
  // hung network call from holding shutdown.
  const RUN_TERMINAL_RECONCILIATION_STOP_WAIT_MS = 5_000;
  let stopRunTerminalReconciliation = false;
  const runTerminalReconciliation = reconcileDurableRunTerminals({
    shouldStop: () => stopRunTerminalReconciliation,
    analytics: analyticsService,
    appVersion: currentAppVersion(),
    appVersionInfo: currentAppVersionInfo(),
    db,
    recoverBeforeInterrupt: (state, states, now) => recoverPlanningIntentResolution(db, state, states, now),
    reportLangfuse: reportRunCompletedFromDaemon,
    taskObservationModeForRun: (runId) => taskObservationRollout.modeForRun(runId),
    taskObservationRepresentationForRun: (runId) =>
      taskObservationRollout.representationForRun(runId),
    taskObservationNotExpectedReasonForRun: (runId) =>
      taskObservationRollout.notExpectedReasonForRun(runId),
    seedTaskObservationRunFact: (runId, fact) =>
      taskObservationRollout.seedRepresentationFromRunFact(runId, fact),
    beginTaskObservationForRun: (runId) => taskObservationRollout.beginFinalizeForRun(runId),
    runsLogDir: path.join(RUNTIME_DATA_DIR, 'runs'),
  }).then(async (reconciled) => {
    if (reconciled.interrupted > 0 || reconciled.messagesReconciled > 0) {
      console.warn('[runs] reconciled interrupted run terminals', reconciled);
    }
    const taskObservationsRecovered = await taskObservationRollout.reconcileCrashWindows();
    if (taskObservationsRecovered > 0) {
      console.warn('[telemetry] reconciled task observation crash windows', {
        recovered: taskObservationsRecovered,
      });
    }
  }).catch((error) => {
    console.warn('[runs] terminal reconciliation failed', error);
  });
  daemonStopHooks.push(async () => {
    stopRunTerminalReconciliation = true;
    await Promise.race([
      runTerminalReconciliation,
      new Promise<void>((resolve) => setTimeout(resolve, RUN_TERMINAL_RECONCILIATION_STOP_WAIT_MS).unref?.()),
    ]);
  });

  const reportFeedback = (req) => {
    // Resolve Task ownership on the server, using the same representation as
    // completed-run telemetry. The client does not choose a trace or sink.
    const representation = taskObservationRollout.representationForRun(req.runId);
    const task = (representation === 'task_accepted' || representation === 'task_pending')
      ? getStrategyTaskExecutionByRunId(db, req.runId)
      : null;
    return telemetry.reportFeedback({
      ...req,
      ...(task ? { traceId: `strategy-task:${task.taskExecutionId}` } : {}),
    });
  };

  // DNS-aware wrapper. The sync `validateBaseUrl` only inspects the literal
  // hostname string, so a public DNS name pointing at an internal address
  // (`internal.example.com → 10.0.0.5`) still passes. We delegate to
  // `validateBaseUrlResolved` here so every proxy and finalize handler runs
  // the same resolved-IP check before issuing the upstream request.
  const validateExternalApiBaseUrl = (baseUrl) => validateBaseUrlResolved(baseUrl);

  const resolvedPortRef = {
    get current() {
      return resolvedPort;
    },
  };
  const daemonUrlRef = {
    get current() {
      return daemonUrl;
    },
  };
  const httpDeps = {
    sendApiError,
    sendMulterError,
    sendLiveArtifactRouteError,
    createSseResponse,
    getPublicBaseUrl,
    requireLocalDaemonRequest,
    isLocalSameOrigin,
    resolvedPortRef,
  };
  const attributionService = registerAttributionRoutes(app, {
    analytics: analyticsService,
    appConfig: { readAppConfig },
    http: httpDeps,
    paths: { RUNTIME_DATA_DIR },
    env: process.env,
    officialServicesEnabled: !multiUser,
  });
  const pathDeps = {
    PROJECT_ROOT,
    PROJECTS_DIR,
    ARTIFACTS_DIR,
    LIBRARY_DIR,
    BRANDS_DIR,
    RUNTIME_DATA_DIR,
    RUNTIME_DATA_DIR_CANONICAL,
    DESIGN_SYSTEMS_DIR,
    USER_DESIGN_SYSTEMS_DIR,
    DESIGN_TEMPLATES_DIR,
    USER_DESIGN_TEMPLATES_DIR,
    CRAFT_DIR,
    SKILLS_DIR,
    USER_SKILLS_DIR,
    SKILL_ROOTS,
    PROMPT_TEMPLATES_DIR,
    BUNDLED_PETS_DIR,
    OD_BIN,
  };

  app.get('/api/health', async (_req, res) => {
    const versionInfo = await readCurrentAppVersionInfo();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      version: versionInfo.version,
    });
  });

  app.get('/api/ready', async (_req, res) => {
    const versionInfo = await readCurrentAppVersionInfo();
    const ready = !daemonShuttingDown;
    res.status(ready ? 200 : 503).json({
      ok: ready,
      ready,
      version: versionInfo.version,
    });
  });

  app.get('/api/version', async (_req, res) => {
    const version = await readCurrentAppVersionInfo();
    // Now that this payload carries a runtime capability it is no longer a
    // near-static fact about the build: the same URL answers differently
    // depending on which daemon is behind it. A cached response therefore
    // outlives the daemon that produced it, and a stale `slideRenderer: true`
    // is consumed as authoritative — reopening the export the gate exists to
    // hide. Must not be cached anywhere.
    res.setHeader('Cache-Control', 'no-store');
    // Runtime capabilities ride along on the version payload rather than a
    // dedicated endpoint: this is already the "what runtime am I talking to"
    // channel (packaged/channel/platform/arch), the web fetches it once at
    // boot, and computing the flag from the very binding the export routes
    // guard on means the advertisement cannot drift from the 501 they return.
    res.json({
      version: {
        ...version,
        capabilities: { slideRenderer: typeof desktopSlideRenderer === 'function' },
      },
    });
  });

  // Powered-preview isolation info. Reports the daemon's own directly-reachable
  // http origin so the web host can render WebGL/Worker/WASM/SharedArrayBuffer
  // artifacts in a cross-origin-isolated iframe (see the /powered route and
  // apps/web/src/runtime/powered-preview.ts). The web host always swaps this
  // loopback hostname before loading powered files; the /api origin middleware
  // then treats that swapped browser origin as preview-only.
  app.get('/api/preview/isolation', (_req, res) => {
    const reportHost = reportHostForPoweredPreview();
    const baseOrigin = resolvedPort ? `http://${reportHost}:${resolvedPort}` : null;
    res.setHeader('Cache-Control', 'no-store');
    /** @type {import('@open-design/contracts').ProjectPreviewIsolationResponse} */
    const body = {
      supported: Boolean(baseOrigin),
      baseOrigin,
      pathPrefix: 'powered',
    };
    res.json(body);
  });

  registerDaemonRoutes(app, {
    db,
    paths: {
      PROJECT_ROOT,
      RESOURCE_ROOT: DAEMON_RESOURCE_ROOT ?? PROJECT_ROOT,
      RUNTIME_DATA_DIR,
    },
    http: { requireLocalDaemonRequest, sendApiError },
    host,
    getResolvedPort: () => resolvedPort,
    getDaemonShuttingDown: () => daemonShuttingDown,
    sandboxRuntime: SANDBOX_RUNTIME,
    env: process.env,
  });

  const openDesignPublicMetadata = createOpenDesignPublicMetadataService();
  registerOpenDesignPublicMetadataRoutes(app, {
    http: httpDeps,
    openDesignPublicMetadata,
    enabled: !multiUser,
  });

  registerWhatsNewRoutes(app, {
    whatsNew: createWhatsNewService(),
  });

  registerPluginEventRoutes(app, {
    http: { requireLocalDaemonRequest, sendApiError },
    verifyWorkspaceRequestAuthority,
    plugins: {
      listVisiblePluginIds: async (workspaceId, workspaceMemberId) => new Set(
        (await listWorkspacePlugins(db, workspaceId, workspaceMemberId))
          .map((plugin) => plugin.id),
      ),
    },
  });

  // Gate the diagnostics export behind requireLocalDaemonRequest so it stays
  // unreachable when daemon binds to a non-loopback address (Tailscale,
  // 0.0.0.0, etc.). The bundle contains daemon/web/desktop logs, host
  // metadata, and crash reports — same threat tier as the live-
  // artifact endpoints, which all use the same guard.
  // Renderer-side chat-scroll evidence, pushed just before an export is
  // requested. Same guard and same threat tier as the export itself: the body
  // carries the chat log's DOM. Not a user-facing capability — it is the
  // renderer half of `od diagnostics export`, which already exists on both
  // surfaces — so it gets no CLI subcommand of its own.
  //
  // The 24mb body parser is NOT in this chain: a route-level parser cannot
  // reach a body the app-level 4mb parser has already read, so it is mounted
  // next to the other oversized-body routes, ahead of the global one. Naming it
  // here as well would only make it look like this line is what sizes the route.
  app.post(
    CHAT_SCROLL_FORENSICS_PATH,
    requireLocalDaemonRequest,
    chatScrollForensicsHandler,
  );

  app.get(
    DIAGNOSTICS_EXPORT_PATH,
    requireLocalDaemonRequest,
    createDiagnosticsExportHandler({
      runtime,
      projectRoot: PROJECT_ROOT,
      runsDir: path.join(RUNTIME_DATA_DIR, 'runs'),
      dataDir: RUNTIME_DATA_DIR,
      automaticUploadStatus: () => automaticDiagnostics?.outbox.diagnostics() ?? { available: false },
    }),
  );

  const nodeDeps = { fs, path };
  const idDeps = { randomId, randomUUID };
  const uploadDeps = { upload, importUpload, handleProjectUpload };
  const projectStoreDeps = {
    getProject,
    findTeamWorkspaceIdForProject,
    getWorkspaceProject,
    getWorkspaceProjectByProjectId,
    listWorkspaceProjectBindings,
    ensureWorkspaceProject,
    listWorkspaceProjects,
    updateWorkspaceProject,
    rebindWorkspaceProject,
    deleteWorkspaceProject,
    countWorkspaceProjectRefs,
    insertProject,
    updateProject,
    dbDeleteProject,
    removeProjectDir,
    stageProjectDirsForDelete,
    // F14c / I6: no linked dir may point into RUNTIME_DATA_DIR/users/.
    validateLinkedDirs: (dirs: unknown) => validateLinkedDirs(dirs, { dataDir: RUNTIME_DATA_DIR }),
  };
  // A relocation claims the durable namespace only after its remote read-only
  // preflight. Keep each authenticated GitLab write request visible until the
  // response closes, so prepare can atomically choose between that operation
  // and the relocation intent. Once the intent wins, every later write fails
  // the durable guard below.
  const activeGitLabProjectWrites = new Map<string, number>();
  const gitLabWriteClaims = new WeakMap<object, Set<string>>();
  const claimGitLabProjectWrite = (req: object, res: { once: (event: string, listener: () => void) => unknown }, projectId: string): void => {
    const claims = gitLabWriteClaims.get(req) ?? new Set<string>();
    if (claims.has(projectId)) return;
    claims.add(projectId);
    gitLabWriteClaims.set(req, claims);
    activeGitLabProjectWrites.set(projectId, (activeGitLabProjectWrites.get(projectId) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (activeGitLabProjectWrites.get(projectId) ?? 1) - 1;
      if (remaining > 0) activeGitLabProjectWrites.set(projectId, remaining);
      else activeGitLabProjectWrites.delete(projectId);
    };
    res.once('finish', release);
    res.once('close', release);
  };
  const authorizeProjectRequest = createAuthorizeProjectRequest({
    db,
    getWorkspaceProject,
    getWorkspaceProjectByProjectId,
    isProjectRevoked: (_db, projectId) =>
      revokedTeamProjectMirrors.has(projectId),
    // F10d I-F: legacy unbound projects are nobody's on a multi-user daemon.
    // `undefined` in single-user keeps the default path byte-identical.
    ...(multiUser ? { denyUnboundProjects: true } : {}),
    // F14e K1: a GitLab-backed team project is written per member (own clone,
    // own line, F14c I6); the creator-only rule is for CAS mirrors.
    // Only own-line capabilities pass on that ground (project-level ones keep
    // the creator rule), and only once the team repository is ready.
    ...(multiUser ? { isPerMemberWriteProject: (_db, projectId) => isGitLabOwnLineProject(getProject(db, projectId)?.metadata) } : {}),
    authorizeRepositoryRequest: async (req, res, projectId, options) => {
      const project = getProject(db, projectId) as unknown as GitLabProjectRecord | null;
      const routePath = (req.route as { path?: unknown } | undefined)?.path;
      const relocationContinuation = req.method === 'POST'
        && routePath === '/api/projects/:id/gitlab/transfer';
      const finishWriteAuthorization = (): boolean => {
        if (options.mode !== 'write' || !project?.metadata?.gitlab || relocationContinuation) return true;
        if (getProjectGitLabRelocation(db, projectId)) {
          sendApiError(res, 409, 'GITLAB_TRANSFER_IN_PROGRESS', 'finish the repository transfer before changing this project');
          return false;
        }
        // No await between the durable-intent read and this in-process claim:
        // relocation prepare observes one side or the other. A daemon-internal
        // authority check (scaffold READY) has no response stream to outlive,
        // so it holds no claim.
        if (typeof (res as { once?: unknown }).once === 'function') claimGitLabProjectWrite(req, res, projectId);
        return true;
      };
      if (!project?.metadata?.gitlab?.association) {
        // 2026-10-29: own-line writes on a GitLab team project need GitLab
        // Developer+ on the backing repository — for every member, the
        // creator included; the creator check never stands in for it.
        if (options.mode === 'write' && options.capability === 'writeFiles' && gitLabOwnLineFloorApplies(projectId)) {
          const actor = projectActorForRequest(req);
          if (actor?.gitlab) {
            const recentlyReady = gitLabProjectRecentlyReady(projectId);
            let level: number;
            try {
              level = await gitLabOwnLineAccess.accessLevel(actor, projectId, { refreshDenied: recentlyReady });
            } catch (error) {
              const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 503;
              if (recentlyReady && status !== 403) {
                sendApiError(res, 503, 'GITLAB_PROJECT_PREPARING', 'this project is still being prepared on GitLab; try again in a few seconds', { retryable: true, details: { retryable: true, retryAfterSec: 3 } });
                return false;
              }
              sendApiError(res, status === 403 ? 403 : 503, status === 403 ? 'GITLAB_FORBIDDEN' : 'GITLAB_UNAVAILABLE', status === 403 ? 'current repository access is required' : 'repository access is temporarily unavailable', status === 403 ? undefined : { retryable: true });
              return false;
            }
            if (level < GITLAB_OWN_LINE_MIN_ACCESS_LEVEL) {
              if (gitLabProjectPreparingFor(projectId, level)) {
                sendApiError(res, 503, 'GITLAB_PROJECT_PREPARING', 'this project is still being prepared on GitLab; try again in a few seconds', { retryable: true, details: { retryable: true, retryAfterSec: 3 } });
                return false;
              }
              sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'GitLab Developer access to this project is required to change it');
              return false;
            }
          } else if (requestPrincipal(req).kind === 'user') {
            // A control-key bearer has no runtime key to lease a GitLab token
            // with; the caller may still have verified the member's Group
            // access fresh from the Native Hub, which bounds their repository
            // access from below — only while the repository is bound to that
            // Group. A repository moved out of its Group on the GitLab side
            // (TRANSFER_CONFLICT once a refresh sees it) inherits nothing.
            const verified = options.verifiedGitLabAccessLevel;
            const gitlab = project?.metadata?.gitlab as { namespaceKind?: unknown; groupId?: unknown } | undefined;
            const boundToGroup = gitlab?.namespaceKind === 'group' && typeof gitlab.groupId === 'number' && gitlab.groupId > 0;
            if (typeof verified !== 'number' || !boundToGroup) {
              sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'current repository access is required');
              return false;
            }
            if (verified < GITLAB_OWN_LINE_MIN_ACCESS_LEVEL) {
              sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'GitLab Developer access to this project is required to change it');
              return false;
            }
          }
        }
        return finishWriteAuthorization();
      }
      try {
        const actor = projectActorForRequest(req);
        if (!actor || !repositoryAssociationRef.current) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'current repository access is required'); return false; }
        await repositoryAssociationRef.current.authority(actor, project, options.mode === 'read' ? 20 : 30);
        return finishWriteAuthorization();
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 503;
        if (error instanceof GitLabLeaseError && error.code === 'GITLAB_LEASE_RATE_LIMITED' && status === 429) {
          const seconds = error.details?.retryAfterSec;
          const retryAfterSec = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds <= 60 ? seconds : null;
          sendApiError(res, 429, error.code, retryAfterSec === null
            ? 'Too many GitLab requests. Please wait and retry.'
            : `Too many GitLab requests. Wait ${retryAfterSec} seconds, then refresh and retry.`, {
            details: { retryable: true, ...(retryAfterSec === null ? {} : { retryAfterSec }) },
          });
          return false;
        }
        sendApiError(res, status, typeof error?.code === 'string' ? error.code : 'GITLAB_UNAVAILABLE', status === 503 ? 'repository access is temporarily unavailable' : 'current repository access is required');
        return false;
      }
    },
    sendApiError,
  });
  // P4: whom members ask to raise a workspace budget (free text: a channel, an email).
  const usageAdminContact = process.env.OD_ADMIN_CONTACT?.trim().slice(0, 200) || null;
  registerUsageRoutes(app, {
    ledger: usageLedger,
    multiUser,
    getProject: (id) => getProject(db, id),
    authorizeProjectRequest,
    sendApiError,
    isAdminUser,
    adminContact: usageAdminContact,
    // P4: a workspace-wide usage read needs fresh, active team membership (never a cached directory).
    authorizeWorkspace: async (req, res, workspaceId) => {
      const principal = requestPrincipal(req);
      if (principal.kind !== 'user' || !isWorkspacePrincipalLive(principal)) {
        sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'Current team access is required to read workspace usage.');
        return false;
      }
      const directory = await freshNativePrincipalDirectory(principal).catch(error => error);
      if (directory instanceof Error) {
        if (directory instanceof NativeWorkspaceAuthorityError && directory.status === 403) sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', directory.message);
        else sendApiError(res, 503, 'HUB_UNAVAILABLE', 'Current team access could not be verified.');
        return false;
      }
      if (!teamResourceRequestScopeForWorkspaceId(directory.items, workspaceId)) {
        sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'Workspace usage needs current team membership.');
        return false;
      }
      return true;
    },
    authorizeTeamProject: async (req, res, projectId) => {
      const binding = getWorkspaceProjectByProjectId(db, projectId);
      const gitlab = getProject(db, projectId)?.metadata?.gitlab;
      if (!binding?.workspaceId || binding.resourceState === 'deleted'
        || gitlab?.namespaceKind !== 'group' || gitlab.workspaceId !== binding.workspaceId
        || !Number.isSafeInteger(gitlab.groupId) || gitlab.groupId <= 0) {
        sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'Usage requires the project\'s current GitLab team binding.');
        return null;
      }
      const principal = requestPrincipal(req);
      if (principal.kind !== 'user' || !isWorkspacePrincipalLive(principal)) {
        sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'Current GitLab team access is required to read project usage.');
        return null;
      }
      const directory = await freshNativePrincipalDirectory(principal).catch(error => error);
      if (directory instanceof Error) {
        if (directory instanceof NativeWorkspaceAuthorityError && directory.status === 403) {
          sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', directory.message);
          return null;
        }
        sendApiError(res, 503, 'HUB_UNAVAILABLE', 'Current team access could not be verified.');
        return null;
      }
      const scope = teamResourceRequestScopeForWorkspaceId(directory.items, binding.workspaceId);
      // The authoritative read may have crossed a project rebind. Never use
      // the earlier row's scope to expose a former team's usage history.
      const latestBinding = getWorkspaceProjectByProjectId(db, projectId);
      const latestGitlab = getProject(db, projectId)?.metadata?.gitlab;
      if (!scope || latestBinding?.workspaceId !== binding.workspaceId
        || latestBinding?.resourceState === 'deleted'
        || latestGitlab?.workspaceId !== binding.workspaceId
        || latestGitlab?.groupId !== gitlab.groupId || latestGitlab?.namespaceKind !== 'group') {
        sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'Current GitLab team access is required to read project usage.');
        return null;
      }
      return { workspaceId: binding.workspaceId };
    },
  });
  // Legacy registrars still receive the historical bound mutation-gate shape,
  // but production delegates it to the same central authorizer as newer route
  // modules. This keeps placeholder stamps authoritative across Figma import,
  // library/import helpers, runs/chat, and every project/file mutation route.
  const enforceAuthoritativeProjectMutation = createEnforceWorkspaceProjectMutation(
    verifyWorkspaceRequestAuthority,
    undefined,
    authorizeProjectRequest,
  );
  // B1: a `user` preview-scope holder keeps a scope only while it can still
  // open the project. Same authority as opening it: the holder's own workspace
  // directory (the selector middleware's source) must still list the scope's
  // member pair as active, and the central project authorizer — including the
  // GitLab repository authority — must still grant read to that principal.
  const previewHolderAccess: PreviewHolderAccessCheck = async ({ holder, projectId, workspace }) => {
    if (!multiUser || !workspace) return 'denied';
    let directory: WorkspaceDirectoryFetchResult;
    try {
      directory = await authorityFor(holder.principal).directory.read();
    } catch {
      return 'unavailable';
    }
    if (!directory.ok) return directory.reason === 'unauthorized' ? 'denied' : 'unavailable';
    const member = directory.items.find((row) =>
      row.workspaceId === workspace.workspaceId
      && row.workspaceMemberId === workspace.workspaceMemberId
      && row.memberStatus === 'active'
      && row.lifecycleState !== 'deleted');
    if (!member) return 'denied';
    let deniedStatus = 0;
    const deniedResponse = {
      status: (status: number) => {
        deniedStatus = status;
        throw new Error('preview holder denied');
      },
    };
    const request = {
      principal: holder.principal,
      method: 'GET',
      query: {},
      daemonVouched: true,
      get: (name: string) => {
        const normalized = name.toLowerCase();
        if (normalized === 'x-od-workspace-id') return workspace.workspaceId;
        if (normalized === 'x-od-workspace-member-id') return workspace.workspaceMemberId;
        return undefined;
      },
    };
    try {
      return await runWithPrincipal(holder.principal, () =>
        authorizeProjectRequest(request, deniedResponse as never, projectId, { mode: 'read' }))
        ? 'allowed'
        : 'denied';
    } catch {
      return deniedStatus === 503 || deniedStatus === 429 ? 'unavailable' : 'denied';
    }
  };
  const authorizeProjectToolRequest = async (
    res,
    projectId,
    options,
  ) => {
    const binding = getWorkspaceProjectByProjectId(db, projectId);
    const localRequest = {
      principal: res.req ? requestPrincipal(res.req) : undefined,
      query: {},
      // F10d: the pair below comes from the persisted binding, not from a
      // client; the authorizer's non-user claim rule exempts a vouched request.
      daemonVouched: true,
      get(name) {
        const normalized = name.toLowerCase();
        if (normalized === 'x-od-workspace-id') return binding?.workspaceId ?? undefined;
        if (normalized === 'x-od-workspace-member-id') {
          return binding?.workspaceId
            ? binding.createdByWorkspaceMemberId ?? 'local-user'
            : undefined;
        }
        return undefined;
      },
    };
    if (!await authorizeProjectRequest(localRequest, res, projectId, options)) return null;
    if (!binding?.workspaceId) return { workspace: null };
    return {
      workspace: {
        workspaceId: binding.workspaceId,
        workspaceMemberId:
          binding.createdByWorkspaceMemberId ?? 'local-user',
      },
    };
  };
  const projectFileDeps = {
    ensureProject,
    listFiles,
    listProjectFolders,
    createProjectFolder,
    deleteProjectFolder,
    searchProjectFiles,
    readProjectFile,
    resolveProjectDir,
    resolveProjectFilePath,
    parseByteRange,
    renameProjectFile,
    deleteProjectFile,
    writeProjectFile,
    sanitizeName,
    sanitizePath,
    listTabs,
    setTabs,
  };
  const conversationDeps = {
    insertConversation,
    getConversation,
    listConversations,
    updateConversation,
    deleteConversation,
    getMessage,
    listMessages,
    upsertMessage,
    listPreviewComments,
    listProjectPreviewComments,
    upsertPreviewComment,
    getPreviewComment,
    getProjectPreviewComment,
    updatePreviewCommentStatus,
    updatePreviewCommentAnchor,
    deletePreviewComment,
    reorderPreviewComment,
  };
  const templateDeps = { getTemplate, listTemplates, deleteTemplate, insertTemplate, findTemplateByNameAndProject, updateTemplate };
  const projectStatusDeps = {
    listLatestProjectRunStatuses,
    listProjectsAwaitingInput,
    normalizeProjectDisplayStatus,
    composeProjectDisplayStatus,
    listProjects,
    listUnboundProjects,
  };
  const projectEventDeps = { subscribeFileEvents, activeProjectEventSinks };
  const importDeps = { importClaudeDesignZip, projectDir, detectEntryFile };
  const projectExportDeps = {
    createProjectArchiveStream,
    createBatchArchiveStream,
    buildDesktopPdfExportInput,
    buildDesktopArtifactExportInput,
    desktopPdfExporter,
    desktopSlideRenderer,
    desktopArtifactExporter,
    daemonUrlRef,
    sanitizeArchiveFilename,
  };
  const artifactDeps = {
    sanitizeSlug,
    lintArtifact,
    renderFindingsForAgent,
    validateArtifactManifestInput,
  };
  const mediaDeps = {
    MEDIA_PROVIDERS,
    IMAGE_MODELS,
    VIDEO_MODELS,
    AUDIO_MODELS_BY_KIND,
    MEDIA_ASPECTS,
    VIDEO_LENGTHS_SEC,
    AUDIO_DURATIONS_SEC,
    writeConfig,
    writeAliases,
    generateMedia: (args) => generateMedia({ ...args, desktopFrameRenderer }),
    mediaTasks: mediaTaskStore.mediaTasks,
    createMediaTask: mediaTaskStore.createMediaTask,
    persistMediaTask: mediaTaskStore.persistMediaTask,
    appendTaskProgress: mediaTaskStore.appendTaskProgress,
    notifyTaskWaiters: mediaTaskStore.notifyTaskWaiters,
    getLiveMediaTask: mediaTaskStore.getLiveMediaTask,
    mediaTaskSnapshot: mediaTaskStore.mediaTaskSnapshot,
    listMediaTasksByProject,
    listElevenLabsVoiceOptions,
  };
  const appConfigDeps = {
    readAppConfig,
    writeAppConfig,
    maskAppConfigCredentials,
    onAppConfigWritten: () => {
      // Observe every completed write so even an A -> B -> A transition with
      // no intervening directory/status read fences exact authority from the
      // old session.
      refreshWorkspaceHubAccountIdentity();
      void attributionService.processPending().catch((err: unknown) => {
        console.warn('[attribution] pending claim failed', err);
      });
    },
  };
  const nativeDialogDeps = { openBrowser, openNativeFolderDialog };
  const researchDeps = { searchResearch, ResearchError };
  const liveArtifactDeps = {
    createLiveArtifact,
    listLiveArtifacts,
    updateLiveArtifact,
    refreshLiveArtifact,
    emitLiveArtifactEvent,
    emitLiveArtifactRefreshEvent,
    readLiveArtifactCode,
    setLiveArtifactCodeHeaders,
    ensureLiveArtifactPreview,
    setLiveArtifactPreviewHeaders,
    getLiveArtifact,
    listLiveArtifactRefreshLogEntries,
    deleteLiveArtifact,
  };
  const authDeps = {
    authorizeToolRequest,
    consumedImportNonces,
    desktopAuthSecret: getDesktopAuthSecret,
    isDesktopAuthGateActive,
    pruneExpiredImportNonces,
    optionalToolGrantFromRequest,
    requestProjectOverride,
    requestRunOverride,
    verifyDesktopImportToken,
    // F14c: request actor for per-user clone resolution in route modules.
    runActorForRequest: (req) => projectActorForRequest(req),

  };
  const finalizeDeps = {
    defaultBaseUrlForFinalizeProtocol,
    finalizeDesignPackage,
    FinalizePackageLockedError,
    FinalizeUpstreamError,
    isFinalizeProviderProtocol,
    redactSecrets,
  };
  const handoffDeps = {
    synthesizeHandoffPrompt,
    FinalizeUpstreamError,
    TranscriptExportLockedError,
    EmptyTranscriptError,
    redactSecrets,
  };
  const validationDeps = { isSafeId, validateExternalApiBaseUrl, validateBaseUrl, validateProjectDesignSystemId, validateProjectSkillId };
  const agentDeps = {
    listProviderModels,
    testProviderConnection,
    testAgentConnection,
    getAgentDef,
    isKnownModel,
    isKnownServiceTier,
    sanitizeCustomModel,
  };
  const critiqueDeps = {
    handleCritiqueArtifact,
    handleCritiqueInterrupt,
    critiqueArtifactsRoot: CRITIQUE_ARTIFACTS_DIR,
    critiqueResponseCapBytes: critiqueCfg.parserMaxBlockBytes,
    critiqueRunRegistry,
  };

  // External services
  registerMcpRoutes(app, {
    http: httpDeps,
    paths: pathDeps,
    mcp: { daemonUrlRef, inheritedEnvironment },
  });
  registerXaiRoutes(app, {
    http: httpDeps,
    paths: pathDeps,
    mediaCredentials,
    mediaActorForRequest,
    multiUser,
  });
  // Project workspace
  registerActiveContextRoutes(app, {
    db,
    http: httpDeps,
    projectStore: projectStoreDeps,
  });
  registerHostToolsRoutes(app, {
    db,
    http: httpDeps,
    paths: pathDeps,
    projectStore: projectStoreDeps,
    projectFiles: projectFileDeps,
    authorizeProjectRequest,
    runActorForRequest: (req) => projectActorForRequest(req),
    // F13c S10: `open -a` / editor launch runs on the daemon host.
    hostShellRefused: multiUser && executionIsolation.kind !== 'process',
  });
  // OD Library — global asset registry (clipper ingest, grid, pairing, apply).
  registerLibraryRoutes(app, {
    db,
    http: httpDeps,
    paths: pathDeps,
    projectStore: projectStoreDeps,
    projectFiles: projectFileDeps,
    conversations: conversationDeps,
    auth: authDeps,
    fetchProjectCreationWorkspaceDirectory,
    enforceWorkspaceProjectMutation: enforceAuthoritativeProjectMutation,
  });
  app.post('/api/projects/:id/figma/import', (req, res) => {
    figmaUpload.single('file')(req, res, async (err) => {
      if (err) return sendMulterError(res, err);
      try {
        const project = getProject(db, req.params.id);
        if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
        if (!await enforceAuthoritativeProjectMutation(
          req,
          res,
          sendApiError,
          getWorkspaceProject,
          getWorkspaceProjectByProjectId,
          db,
          project.id,
          'writeFiles',
        )) return;

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const figmaUrl = typeof body.figmaUrl === 'string' ? body.figmaUrl.trim() : '';
        if (!req.file) {
          if (figmaUrl) {
            return sendApiError(
              res,
              409,
              'FIGMA_URL_NEEDS_MIGRATION',
              'Figma URL imports must run through the Figma migration flow.',
              { details: { figmaUrl } },
            );
          }
          return sendApiError(res, 400, 'BAD_REQUEST', 'file is required');
        }

        const projectRoot = resolveProjectDir(PROJECTS_DIR, req.params.id, project.metadata, { actor: projectActorForRequest(req) });
        const notes = typeof body.notes === 'string' ? body.notes : undefined;
        const result = await importFigmaFromBytes(req.file.buffer, {
          cwd: projectRoot,
          label: decodeMultipartFilename(req.file.originalname || 'figma-import.fig'),
          notes,
        });
        return res.json(result);
      } catch (caught) {
        return sendApiError(
          res,
          400,
          'FIGMA_IMPORT_FAILED',
          caught instanceof Error ? caught.message : String(caught),
        );
      }
    });
  });
  registerSocialShareRoutes(app, { http: httpDeps });
  const projectCreatePreparationTimeoutMs = projectCreatePreparationTimeoutMsFromEnv();
  // THE per-request annotation summary (`GET /annotations/summary`), shared with the project outline.
  const annotationSummaryReader = { current: null };
  registerProjectRoutes(app, {
    // Many requirements: the department overview's per-project digest, read as the requester (their own copy).
    // Each project passes the same read authorization as reading its files (a member whose GitLab access was
    // revoked gets FORBIDDEN, never a stale clone), scoped to the member the workspace route verified.
    requirementsDigestForRequest: async (req, project, member) => {
      let refused = 'FORBIDDEN';
      const scoped = Object.assign(Object.create(req), {
        get: (name) => {
          const key = String(name).toLowerCase();
          if (key === 'x-od-workspace-id') return member.workspaceId;
          if (key === 'x-od-workspace-member-id') return member.workspaceMemberId;
          return req.get(name);
        },
      });
      const sink = { headersSent: false, setHeader: () => sink, status: () => ({ json: (body) => { refused = body?.error?.code ?? refused; return sink; }, end: () => sink, send: () => sink }) };
      if (!(await authorizeProjectRequest(scoped, sink, project.id, { mode: 'read' }))) throw Object.assign(new Error('not authorized'), { code: refused });
      return requirementsDocService.digest({ projectId: project.id, metadata: project.metadata ?? null, actor: projectActorForRequest(req), workspace: { workspaceId: member.workspaceId, workspaceMemberId: member.workspaceMemberId } });
    },
    workspaceDefaultDesignSystemId: (workspaceId) => getWorkspaceDesignSystemDefault(db, workspaceId)?.designSystemId ?? null,
    db,
    design,
    // Test seam for the POST /api/projects preparation deadline; production
    // keeps the route's 15s default when the variable is unset or invalid.
    ...(projectCreatePreparationTimeoutMs != null
      ? { projectCreatePreparationTimeoutMs }
      : {}),
    http: httpDeps,
    paths: pathDeps,
    projectStore: projectStoreDeps,
    projectFiles: projectFileDeps,
    conversations: conversationDeps,
    templates: templateDeps,
    status: projectStatusDeps,
    // Same provider `collab` was built with (collab.workspaceContext ===
    // workspaceContext) — see the mutation-gate cross-check note above.
    verifyWorkspaceReadAuthority,
    verifyWorkspaceRequestAuthority,
    verifyPersonalProjectDeleteLeaseAuthority,
    captureResourceHubPrincipal: (resourcePrincipal, req) =>
      bindResourceAuthority(resourcePrincipal, requestPrincipal(req)),
    authorizeProjectRequest,
    conversationOwnership,
    isProjectRevoked: (projectId) =>
      revokedTeamProjectMirrors.has(projectId),
    fetchWorkspaceDirectory,
    configuredEnv: () => ({}),
    fetchProjectCreationWorkspaceDirectory,
    multiUser,
    runActorForRequest: (req) => projectActorForRequest(req),
    removeGitLabClones: (projectId) => gitlabClones.removeAllClones(projectId),
    isGitLabRelocationActive: (projectId) => Boolean(getProjectGitLabRelocation(db, projectId)),
    // Late-bound: the design-system routes register further down this function.
    renameGitLabDesignSystemForRequest: (req, res, designSystemId, title) =>
      designSystemRouteServices.renameGitLabDesignSystemForRequest(req, res, designSystemId, title),
    gitlabScaffold: () => gitlabScaffoldRef.current,
    // F14c #39 (M8): policy in services/gitlab/warm.ts — absent clone only,
    // scope probed before any lease, in-flight joined, failures cooled down.
    warmGitLabClone: (req, project) => { void gitlabWarm.warm(req, project); },
    // F14h: selecting a GitLab design system records the dependency (late-bound: the service is built further down).
    designSystemDependency: {
      read: (projectId, selected) => designSystemGitLabRef.upgrades?.dependency(projectId, selected) ?? null,
      select: async (req, projectId, selected) => designSystemGitLabRef.upgrades?.selectDesignSystem(projectActorForRequest(req), projectId, selected) ?? null,
    },
    createWorkspaceOwnedDesignSystem: createWorkspaceOwnedDesignSystemForContext,
    pluginScope: {
      loadRegistry: loadPluginRegistryView,
      getPlugin: (id, options) => getWorkspacePluginForRequest(
        db,
        id,
        options.workspaceId,
        options.workspaceMemberId,
      ),
      getLocalPluginBySource: (id, source) => getLocalPluginBySource(
        db,
        id,
        source,
      ),
    },
    events: projectEventDeps,
    ids: idDeps,
    telemetry: {
      reportFinalizedMessage,
      captureProductEvent: async (req, eventName, properties) => {
        const analyticsContext = readAnalyticsContext(req);
        if (!analyticsContext) return;
        await analyticsService.capture({
          eventName,
          context: analyticsContext,
          appVersion: currentAppVersion(),
          properties,
          insertId: newInsertId(),
        });
      },
      identifyWorkspaceGroup: async (req, workspaceId, properties) => {
        const analyticsContext = readAnalyticsContext(req);
        if (!analyticsContext) return;
        await analyticsService.identifyGroup({
          context: analyticsContext,
          groupType: 'workspace',
          groupKey: workspaceId,
          properties,
        });
      },
    },
    appConfig: appConfigDeps,
    agents: agentDeps,
    validation: validationDeps,
    // C-lane sync seam for D's project-visibility routes: a personal→team move
    // calls requestTeamShare on success to publish the project for the team.
    collabSync: {
      requestTeamShare: async (projectId, ownerMemberId) => {
        const result = await collab.requestTeamShare(projectId, ownerMemberId);
        // The GET cache also contains the fallback "project is shared"
        // verdict when this Workspace has no authoritative presence stream.
        // A successful visibility mutation changes that verdict immediately.
        invalidatePresenceReadCache(projectId);
        return result;
      },
      requestTeamUnshare: async (projectId, ownerMemberId) => {
        const result = await collab.requestTeamUnshare(projectId, ownerMemberId);
        invalidatePresenceReadCache(projectId);
        return result;
      },
      refreshTeamProjectMetadata: (projectId) => collab.refreshTeamProjectMetadata(projectId),
      invalidateTeamProjectCatalog: () => {
        workspaceTeamProjectCatalog?.invalidate();
      },
    },
    // Second witness for the team-share invariant: refuse a team share aimed at
    // a workspace the directory says is personal, even if the caller's headers
    // claim otherwise. See collab/team-share-scope.ts.
    workspaceTypes,
    // Annotation lifecycle: verify / reopen another member's annotation needs
    // Developer+ where the GitLab own-line floor applies; elsewhere any
    // identified member (today's resolve rule). Reporter reviews only their own.
    mayReviewOthersAnnotations: async (req, projectId) => {
      if (!gitLabOwnLineFloorApplies(projectId)) return true;
      const actor = projectActorForRequest(req);
      if (!actor?.gitlab) return false;
      const level = await gitLabOwnLineAccess.accessLevel(actor, projectId);
      return level >= GITLAB_OWN_LINE_MIN_ACCESS_LEVEL;
    },
    callerDisplayName: (req) => {
      const actor = projectActorForRequest(req);
      return actor ? actor.displayName || actor.username || null : null;
    },
    callerUserId: (req) => projectActorForRequest(req)?.hubUserId ?? null,
    // F14e K5: comments belong to (project, ref). The requester's current line
    // on a GitLab-backed project; null (unfiltered, no line stored) elsewhere.
    currentRefFor: (req, projectId) => {
      if (!multiUser) return null;
      const project = getProject(db, projectId);
      if (!project || !isGitLabBacked(project.metadata)) return null;
      const actor = projectActorForRequest(req);
      if (!actor?.gitlab) return null;
      const row = getProjectGitLabSyncRow(db, projectId, actor.hubUserId);
      const ref = row?.currentRef ?? (() => { try { return ownBranchFor(actor).ref; } catch { return null; } })();
      return ref ? ref.replace(/^refs\/heads\//u, '') : null;
    },
    // Native Hub comment seams (no-op off-team / when unconfigured): stamp the
    // server-authoritative author, gate status/delete on the caller vs the
    // comment author / project owner, and push the comment lifecycle (create/edit,
    // status change, tombstone) to the cross-daemon relay.
    resolveWorkspaceContext: resolveProjectCommentWorkspaceContext,
    resolveReadWorkspaceContext: resolveProjectCommentReadWorkspaceContext,
    // Filled by the comment routes; the project outline reads its chips through it.
    annotationSummaryReader,
    resolveFreshWorkspaceContext: resolveFreshProjectCommentWorkspaceContext,
    resolveProjectOwnerMemberId: async (projectId, context) => {
      if (!context || context.workspaceType !== 'team') return null;
      return resolveSharedProjectOwner(projectId, {
        workspaceId: context.workspaceId,
        workspaceMemberId: context.workspaceMemberId,
      });
    },
    isSharedProject: async (projectId, context) => {
      if (!context || context.workspaceType !== 'team') return false;
      return Boolean(
        await resolveSharedProjectOwner(projectId, {
          workspaceId: context.workspaceId,
          workspaceMemberId: context.workspaceMemberId,
        }),
      );
    },
    ...(nativeHubCollab
      ? {
          onCommentsRead: async (
            projectId,
            leasedContext,
            resolveFreshWorkspaceContext,
          ) => {
            // Consume the hub push channel's dirty mark: first read after
            // opening a project pulls THAT project's missed comments — a
            // targeted pull, because the poll loop only covers projects with
            // a live events subscriber and this read can arrive before (or
            // without) one.
            if (dirtyCommentProjects.delete(projectId)) {
              // The list response may use a short successful authority lease,
              // but the cloud pull mutates local state and therefore must
              // independently prove the same exact member and Workspace with
              // fresh authority. Any denial, outage, identity drift, no-op, or
              // failure restores the dirty mark for a later authorized read.
              if (!leasedContext) {
                dirtyCommentProjects.add(projectId);
                return;
              }
              try {
                const freshResolution = await resolveFreshWorkspaceContext();
                if (!freshResolution.ok || !freshResolution.context) {
                  dirtyCommentProjects.add(projectId);
                  return;
                }
                const freshContext = freshResolution.context;
                if (
                  freshContext.workspaceId !== leasedContext.workspaceId
                  || freshContext.workspaceMemberId
                    !== leasedContext.workspaceMemberId
                ) {
                  dirtyCommentProjects.add(projectId);
                  return;
                }
                if (!await nativeHubCollab.pullProject(projectId, freshContext)) {
                  dirtyCommentProjects.add(projectId);
                }
              } catch {
                dirtyCommentProjects.add(projectId);
              }
            }
          },
          // The durable outbox also reconciles pin_seq (recvq5BVsolIxi): a genuinely
          // new comment on a team-shared project is inserted with a
          // provisional LOCAL pin_seq (pin_seq_confirmed=0 — see
          // upsertPreviewComment); once this push resolves with the
          // Hub's globally serialized seq, confirmPreviewCommentPinSeq
          // overwrites it with that authoritative value, which is what keeps
          // two devices creating a comment in the same ~5s poll window from
          // ever landing on the same number. The guard inside
          // confirmPreviewCommentPinSeq is idempotent, so a coalesced edit can
          // safely supply the first successful relay seq when the create's
          // original delivery failed.
          onCommentCreated: (comment, context) => {
            if (!context) return;
            const enqueued = nativeHubCollab.enqueueComment(comment, context);
            if (!enqueued) {
              console.warn('[od] refused to enqueue comment without exact Team authority');
            }
            return enqueued;
          },
          onCommentUpdated: (comment, context) => {
            if (!context) return;
            const enqueued = nativeHubCollab.enqueueComment(comment, context);
            if (!enqueued) {
              console.warn('[od] refused to enqueue comment update without exact Team authority');
            }
            return enqueued;
          },
          onCommentDeleted: (comment, context) => {
            if (!context) return;
            const enqueued = nativeHubCollab.enqueueCommentDeletion(comment, context);
            if (!enqueued) {
              console.warn('[od] refused to enqueue comment deletion without exact Team authority');
            }
            return enqueued;
          },
        }
      : {}),
    // F14i §3.1 — connect an existing project. The pending record is the only
    // thing the route writes; `metadata.gitlab` stays the machine's (M4).
    // NOTE: this must be a `registerProjectRoutes` dep (it declares
    // `RegisterProjectRoutesDeps.gitlabConnect`, with the `classifyHistory` /
    // `ensureHistory` / etc. fields `registerProjectFileRoutes` does not
    // declare) — it was previously misplaced into the `registerProjectFileRoutes`
    // call below, where the object literal's excess property silently matched a
    // structurally-compatible optional field and the connect route never
    // registered (F14i follow-up).
    gitlabConnect: {
      multiUser,
      requireGitLabScope: (req, res) => (requireGitLabScopeRef.current ? requireGitLabScopeRef.current(req, res) : Promise.resolve(null)),
      destinationWorkspace: gitLabDestinationForRequest,
      association: {
        assertAvailable: (repositoryId, projectId) => {
          if (!repositoryAssociationRef.current) throw new Error('repository association is unavailable');
          repositoryAssociationRef.current.assertAvailable(repositoryId, projectId);
        },
        list: (actor, projectId, namespace, search, cursor) => {
          if (!repositoryAssociationRef.current) throw new Error('repository association is unavailable');
          return repositoryAssociationRef.current.list(actor, projectId, namespace, search, cursor);
        },
        inspect: (actor, projectId, prior, repositoryId, destination) => {
          if (!repositoryAssociationRef.current) throw new Error('repository association is unavailable');
          return repositoryAssociationRef.current.inspect(actor, projectId, prior, repositoryId, destination);
        },
      },
      start: (actor, projectId, input) => gitlabScaffold.start(actor, projectId, input),
      scaffoldStatus: (projectId) => {
        const row = getProjectGitLabScaffold(db, projectId);
        if (!row) return null;
        return {
          state: row.state,
          step: row.step as never,
          code: row.lastErrorCode,
          attempt: row.attempt,
          updatedAt: row.updatedAt,
        };
      },
      slugify: slugifyProjectName,
      classifyHistory: (project) => projectHistory.connectSeam.classify(project as never),
      ensureHistory: (project, actor) => projectHistory.connectSeam.ensureHistory(project as never, actor),
      readHistoryHead: (project) => projectHistory.connectSeam.readHead(project as never),
      resolveSharedProjectOwner: (projectId, scope) => resolveSharedProjectOwner(projectId, scope),
      scaffoldBusy: (projectId) => gitlabScaffold.isRunning(projectId) || getProjectGitLabScaffold(db, projectId)?.state === 'pending',
      beginConnect: (projectId, actor, input) => {
        const project = getProject(db, projectId);
        if (!project) return;
        const meta = (project.metadata ?? {}) as Record<string, unknown>;
        updateProject(db, projectId, {
          metadata: {
            ...meta,
            [CONNECT_PENDING_KEY]: {
              provider: 'gitlab', projectId: 0, pathWithNamespace: '', webUrl: '', defaultBranch: 'main', visibility: null,
              namespaceKind: input.namespace === 'personal' ? 'personal' : 'group',
              namespaceId: 0,
              groupId: input.namespace === 'personal' ? null : input.namespace.groupId,
              workspaceId: input.workspaceId, pagesMode: 'unknown', pagesUrl: null, scaffoldedBy: actor.hubUserId,
            },
          },
          updatedAt: Date.now(),
        });
      },
      abortConnect: (projectId) => {
        const project = getProject(db, projectId);
        if (!project) return;
        updateProject(db, projectId, { metadata: clearConnectMetadata((project.metadata ?? {}) as Record<string, unknown>), updatedAt: Date.now() });
      },
      resetFailedConnect: (projectId) => db.transaction(() => {
        const row = gitlabScaffoldStore.get(projectId);
        if (!row || row.state !== 'failed') return 'not-failed' as const;
        if (row.gitlabProjectId !== null) return 'unsafe' as const;
        const project = getProject(db, projectId);
        if (!project) return 'not-failed' as const;
        updateProject(db, projectId, {
          metadata: clearConnectMetadata((project.metadata ?? {}) as Record<string, unknown>),
          updatedAt: Date.now(),
        });
        gitlabScaffoldStore.remove(projectId);
        return 'reset' as const;
      })(),
    },
  });
  const designRuntimeStore = createDesignRuntimeStore(db);
  const acquireDesignRuntimeSourceAuthority = async (projectId: string, actor: RunActor | null = null) => {
    const capture = () => {
      const project = getProject(db, projectId);
      if (!project) throw new DesignRuntimeProjectNotFoundError();
      const metadata = structuredClone(project.metadata);
      const root = fs.realpathSync(resolveProjectDir(PROJECTS_DIR, projectId, metadata, { actor }));
      return { metadata, root, key: JSON.stringify({ metadata, root,
        workspace: pinRunWorkspaceScopeForProject(db, projectId),
        accountIdentity: currentAuthority().directoryIdentity(),
      }) };
    };
    const captured = capture();
    const assertCurrentSync = () => {
      try { if (capture().key === captured.key) return; } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ /* Deleted or unavailable project authority is a conflict too. */ }
      throw new DesignPreviewError('CONFLICT', 'Project root, workspace or account authority changed during source inspection.');
    };
    const assertCurrent = async () => assertCurrentSync();
    return { projectRoot: captured.root, identity: captured.key, assertCurrent, assertCurrentSync,
      readSource: async (sourcePath: string) => {
        await assertCurrent();
        const file = await resolveProjectFilePath(PROJECTS_DIR, projectId, sourcePath, captured.metadata, { actor });
        return readBoundedPreviewSource(file.filePath, captured.root);
      },
      readSourceFile: async (sourcePath: string, maxBytes?: number) => {
        await assertCurrent();
        const file = await resolveProjectFilePath(PROJECTS_DIR, projectId, sourcePath, captured.metadata, { actor });
        const buffer = await readBoundedProjectSourceBytes(file.filePath, captured.root, maxBytes);
        const isText = /\.(?:css|scss|sass|less|ts|tsx|js|jsx|mjs|cjs|vue|svelte|html?|json|md|txt|yaml|yml|svg|xml)$/i.test(sourcePath);
        return isText
          ? { path: sourcePath, encoding: 'utf8' as const, content: decodeDesignRuntimeSource(buffer) }
          : { path: sourcePath, encoding: 'base64' as const, content: buffer.toString('base64') };
      },
      observeTargetPackages: async (names: readonly string[]) => { await assertCurrent(); return observeInstalledTargetPackages(captured.root, names); },
    };
  };
  const designRuntime = createProjectDesignRuntimeService({
    store: designRuntimeStore,
    acquirePreviewAuthority: acquireDesignRuntimeSourceAuthority,
    acquireComponentPreviewAuthority: acquireDesignRuntimeSourceAuthority,
    acquireMigrationAuthority: acquireDesignRuntimeSourceAuthority,
    acquirePublicationAuthority: acquireDesignRuntimeSourceAuthority,
    acquireCompilationAuthority: acquireDesignRuntimeSourceAuthority,
    // F14h H3: a `gitlab` lock resolves through the tag-tree cache the bulk-upgrade service keeps warm.
    loadGitLabVersion: (projectId, entry) => designSystemGitLabRef.upgrades?.cachedGitLabVersion(projectId, entry) ?? null,
    observeTargetPackages: async (projectId, packageNames, actor = null) => {
      const project = getProject(db, projectId);
      if (!project) throw new DesignRuntimeProjectNotFoundError();
      return observeInstalledTargetPackages(resolveProjectDir(PROJECTS_DIR, projectId, project.metadata, { actor }), packageNames);
    },
    readSource: async (projectId, sourcePath, actor = null) => {
      const authority = await acquireDesignRuntimeSourceAuthority(projectId, actor);
      const source = await authority.readSourceFile(sourcePath);
      authority.assertCurrentSync();
      return decodeDesignRuntimeSource(Buffer.from(source.content, source.encoding));
    },
  });
  const generationProjectRoot = (projectId, actor: RunActor | null = null) => {
    const project = getProject(db, projectId);
    if (!project) throw new DesignRuntimeProjectNotFoundError();
    return resolveProjectDir(PROJECTS_DIR, projectId, project.metadata, { actor });
  };
  // F13e — project version history. One service per daemon, rooted at the
  // resolved data roots; a git failure never fails a run (H2).
  const projectHistory: ProjectHistoryService = await createProjectHistoryService({
    projectsDir: PROJECTS_DIR,
    dataDir: RUNTIME_DATA_DIR,
    multiUser,
    // A5: with an actor, only that user's runs (the service asks this only for a per-user GitLab clone).
    hasActiveRun: (projectId, actor) => design.runs.list({ projectId, status: 'active' })
      .some((r) => !multiUser || !actor || (r as { actor?: { hubUserId?: string } | null }).actor?.hubUserId === actor.hubUserId),
    designSystemFor: (projectId) => {
      try {
        const lock = designRuntime.get(projectId)?.lock;
        const dep = lock?.dependencies?.[0];
        return dep ? { id: dep.designSystemId, version: dep.version, digest: dep.digest ?? null } : null;
      } catch {
        return null;
      }
    },
    log: (message, err) => console.warn(message, err),
    onVersion: (projectId, versionId, kind) => {
      emitProjectEvent(projectId, { type: 'history-changed', projectId, versionId, kind, at: Date.now() });
    },
  });
  projectHistoryRef.current = projectHistory;
  if (projectHistory.available) daemonStopHooks.push(projectHistory.startMaintenance());
  else console.warn('[project-history] git not available; project version history disabled');
  // GitLab cluster (#24b step 4): `server/compose-gitlab.ts`, type-checked.
  // Every value keeps its name here.
  const gitlabServices = await composeGitLab({
    app,
    db,
    design,
    PROJECTS_DIR,
    RUNTIME_DATA_DIR,
    USER_DESIGN_SYSTEMS_DIR,
    multiUser,
    principalAuth,
    daemonInstanceId,
    executionIsolation,
    agentGitLabReadMode,
    get sessionStore() { return sessionStore; },
    get principalResolver() { return principalResolver; },
    get onHubUserInvalidated() { return onHubUserInvalidated; },
    sessions,
    projectActorForRequest,
    isAdminUser,
    isWorkspacePrincipalLive,
    verifyWorkspaceRequestAuthority,
    authorizeProjectRequest,
    gitLabDestinationForRequest,
    nativeHubCollabClient,
    authoritativePresenceWorkspaces,
    presenceRoutes,
    activeGitLabProjectWrites,
    designRuntimeStore,
    designRuntime,
    projectHistory,
    designSystemGitLabRef,
    gitlabAdapterRef,
    gitlabScaffoldRef,
    requireGitLabScopeRef,
    repositoryAssociationRef,
    gitLabRepositoryAccessLevelRef,
    emitProjectEvent,
    emitWorkspaceEvent,
    // F14g: declared below this call; the resolve service reaches it per request.
    get reserveCombineRun() { return reserveCombineRun; },
  });
  const {
    gitlabLease, gitlabRemote, requireGitLabScopeGate, gitlabApi, localGitLabReadConfig, localGitLabRead,
    agentGitLabReadUrl, agentGitLabRead, gitlabReadPromptFor, refreshAuthenticatedGitLabProjectMetadata,
    gitlabVisibility, gitlabClones, gitlabWarm, relocationIntentFromRow, gitlabRelocation,
    gitlabScaffoldStore, gitlabProjectRecord, patchGitLabMetadata, repositoryAssociation, gitlabScaffold,
    gitlabOwnLine, isScaffoldReady, mergePolicyFor, reportReviewEvent, gitlabResolveRef, designSystemOnMerged,
    gitlabPublish, gitlabReview, controlKeyForHubUser, listWorkspaceProjectIds, designSystemTitleFor,
    emitDesignSystemEvent, designSystemGitLabRegistry, designSystemGitLabRelocation, designSystemVersions,
    designSystemUpgrades, designSystemScaffoldFiles, persistDesignSystemWorkspaceClaim,
    refreshDesignSystemCatalogueForActor, designSystemOwnLineSync, gitlabWork, gitlabResolve
  } = gitlabServices;
  // F14c §5.2 #26: `actor` reaches every project-dir resolution behind the
  // generation authority — a GitLab-backed project has no root without one.
  const generationScope = (projectId, workspaceScope = pinRunWorkspaceScopeForProject(db, projectId), actor: RunActor | null = null) => ({
    workspaceId: workspaceScope?.workspaceId ?? null,
    accountIdentity: currentAuthority().directoryIdentity(),
    projectRoot: generationProjectRoot(projectId, actor),
  });
  registerTerminalRoutes(app, {
    db,
    http: httpDeps,
    paths: pathDeps,
    projectStore: projectStoreDeps,
    projectFiles: projectFileDeps,
    terminals: terminalService,
    authorizeProjectRequest,
    runActorForRequest: (req) => projectActorForRequest(req),
    // F13c S10: a host PTY would bypass the per-user subject.
    hostShellRefused: multiUser && executionIsolation.kind !== 'process',
  });
  registerBrowserSessionRoutes(app, {
    db,
    http: httpDeps,
    projectStore: projectStoreDeps,
    browserSessions: browserSessionService,
    authorizeProjectRequest,
  });
  const assertProjectCaptureAuthority = async (req, context, writeLifetime?: EventEmitter) => {
      const principal = requestPrincipal(req);
      if (multiUser && (!context.actor || principal.kind === 'user' && !isWorkspacePrincipalLive(principal))) {
        throw new SpecSnapshotError('FORBIDDEN', 'Current capture access is required.');
      }
      const before = getWorkspaceProjectByProjectId(db, context.projectId);
      const project = getProject(db, context.projectId);
      const gitlabBinding = (metadata) => metadata?.gitlab ? JSON.stringify({
        projectId: metadata.gitlab.projectId, groupId: metadata.gitlab.groupId,
        workspaceId: metadata.gitlab.workspaceId, namespaceKind: metadata.gitlab.namespaceKind,
      }) : null;
      if (!project || gitlabBinding(project.metadata) !== gitlabBinding(context.metadata)) {
        throw new SpecSnapshotError('FORBIDDEN', 'The project capture binding changed.');
      }
      if (multiUser) {
        if (!before?.workspaceId || before.workspaceId !== context.workspace?.workspaceId) throw new SpecSnapshotError('FORBIDDEN', 'The project capture binding changed.');
        const directory = await freshNativeActorDirectory(context.actor!);
        const write = req.method !== 'GET';
        const member = directory.items.find(item => item.workspaceId === before.workspaceId && item.memberStatus === 'active'
          && (write ? item.lifecycleState === 'active' : item.lifecycleState !== 'deleting' && item.lifecycleState !== 'deleted'));
        const after = getWorkspaceProjectByProjectId(db, context.projectId);
        if (!member || JSON.stringify(after) !== JSON.stringify(before)
          || gitlabBinding(getProject(db, context.projectId)?.metadata) !== gitlabBinding(context.metadata)
          || principal.kind === 'user' && !isWorkspacePrincipalLive(principal)) {
          throw new SpecSnapshotError('FORBIDDEN', 'Current capture access is required.');
        }
        context.workspace = { workspaceId: member.workspaceId, workspaceMemberId: member.workspaceMemberId };
      }
      const fixedRequest = multiUser ? {
        principal, daemonVouched: Boolean(req.toolGrant), query: {},
        get: (name: string) => name.toLowerCase() === 'x-od-workspace-id' ? context.workspace?.workspaceId
          : name.toLowerCase() === 'x-od-workspace-member-id' ? context.workspace?.workspaceMemberId : undefined,
      } : req;
      // Reuse the established durable project/creator/GitLab write policy.
      const deniedResponse = {
        status: () => { throw new SpecSnapshotError('FORBIDDEN', 'Current capture access is required.'); },
        once: writeLifetime?.once.bind(writeLifetime),
      };
      await authorizeProjectRequest(fixedRequest, deniedResponse as never, context.projectId,
        req.method === 'GET' ? { mode: 'read' } : { mode: 'write', capability: 'writeFiles' });
  };
  // Project-documents cluster (#24b step 4): `server/compose-project-docs.ts`,
  // type-checked. Every value keeps its name here.
  const projectDocsServices = await composeProjectDocs({
    app,
    // Per user only where each user has their own line (GitLab-backed on a multi-user daemon); a
    // project everyone shares counts every run.
    hasActiveRunFor: (projectId, actor) => {
      const perUser = multiUser && Boolean(actor) && isGitLabBacked(getProject(db, projectId)?.metadata);
      return design.runs.list({ projectId, status: 'active' }).some((r) => !perUser || r.actor?.hubUserId === actor!.hubUserId);
    },
    annotationLineRefFor: (projectId, actor) => {
      if (!multiUser || !actor?.gitlab) return null;
      const project = getProject(db, projectId);
      if (!project || !isGitLabBacked(project.metadata)) return null;
      const row = getProjectGitLabSyncRow(db, projectId, actor.hubUserId);
      const ref = row?.currentRef ?? (() => { try { return ownBranchFor(actor).ref; } catch { return null; } })();
      return ref ? ref.replace(/^refs\/heads\//u, '') : null;
    },
    annotationSummaryReader,
    db,
    PROJECTS_DIR,
    RUNTIME_DATA_DIR,
    DESIGN_SYSTEMS_DIR,
    USER_DESIGN_SYSTEMS_DIR,
    multiUser,
    httpDeps,
    projectStoreDeps,
    projectPreviewScopes,
    browserSessionService,
    daemonUrlRef,
    projectHistory,
    gitlabWarm,
    projectActorForRequest,
    authorizeProjectRequest,
    authorizeProjectToolRequest,
    assertProjectCaptureAuthority,
    emitProjectEvent,
    // Declared below this call; both are reached per request.
    get loadConformanceDesignSystem() { return loadConformanceDesignSystem; },
    get startProjectSpecRun() { return startProjectSpecRun; },
    requirementsGitLab: gitlabPublish && gitlabReview ? {
      publish: gitlabPublish,
      review: gitlabReview,
      requireGitLabScope: requireGitLabScopeGate,
      isCloneBusy: (hubUserId, projectId) => gitlabClones.isBusy(hubUserId, projectId),
      controlKeyForRequest: (req) => { const p = requestPrincipal(req as never); return p.kind === 'user' ? p.controlKey : null; },
    } : null,
    requirementsFeishu: {
      multiUser,
      publicOrigin: principalAuth?.publicOrigin ?? null,
      hubTargetFor: (req) => hubTargetFor(req),
      clearSessionCookie: (res) => {
        res.append('Set-Cookie', clearCookie(SESSION_COOKIE, '/', { secure: (principalAuth?.publicOrigin ?? '').startsWith('https:') }));
      },
    },
  });
  const { projectSnapshotService, projectCaptureRouteDeps, projectFlowService, projectSpecService, ARCHIVE_HANDOFF_FACTS_TIMEOUT_MS, devHandoffService, requirementsDocService, resolveLivePublicSnapshot } = projectDocsServices;
  registerShareRoutes(app, {
    db,
    http: httpDeps,
    projectStore: projectStoreDeps,
    requirementsDoc: requirementsDocService,
    resolveLivePublicSnapshot,
    authorizeProjectRequest,
    runActorForRequest: (req) => projectActorForRequest(req),
    awaitGitLabCloneReady: (req, project) => gitlabWarm.ready(req, project),
    multiUser,
    publicOriginForRequest: (req) => principalAuth?.publicOrigin ?? getPublicBaseUrl(req),
    previewHolderAccess,
    isTeamAuthRequired: (req) =>
      apiTokenAuthEnabled
      && !isLoopbackPeerAddress(req.socket?.remoteAddress)
      && !apiTokenAuthorizationMatches(req.get('authorization'), apiToken),
    listProjectPages: async (project, actor) => {
      const files = await listFiles(PROJECTS_DIR, project.id, { metadata: project.metadata, actor });
      return Array.from(classifyProjectFiles(files))
        .filter(([, entry]) => entry.kind === 'page' || entry.kind === 'variant')
        .map(([name]) => name);
    },
    mintPreviewUrl: async (req, project, page, actor) => {
      const principal = requestPrincipal(req);
      if (multiUser && (!actor || principal.kind !== 'user')) return null;
      const holder = principal.kind === 'user'
        ? { kind: 'user', hubUserId: principal.hubUserId, principal } as const
        : { kind: 'local' } as const;
      const workspace = principal.kind === 'user' ? workspaceResourceContextFromRequest(req) : null;
      const scope = projectPreviewScopes.mint(project.id, workspace && workspace !== 'missing'
        ? { workspaceId: workspace.workspaceId, workspaceMemberId: workspace.workspaceMemberId }
        : null, { actor, holder });
      const encodedPage = page.split('/').map(encodeURIComponent).join('/');
      return `/api/projects/${encodeURIComponent(project.id)}/preview/${scope}/${encodedPage}`;
    },
  });
  // A pending project-outline burst becomes its history version before history flushes on shutdown.
  daemonStopHooks.push(() => projectDocsServices.projectOutlineService.flush());

  const startProjectFeishuIntake = () => {
    const store = sessionStore;
    if (!multiUser || !principalAuth || !store) return;
    const hub = principalAuth.hub;
    const stop = startFeishuBotIntake({
      hub,
      listBindings: () => listFeishuIntakeBindings(db),
      *listPrincipals() {
        const at = Date.now();
        for (const userId of store.liveUserIds(at)) {
          for (const session of store.liveSessionsForUser(userId, at)) {
            const principal = principalForStoredSession(store, hub.hubUrl, session.id, userId, at);
            if (!principal?.runtimeKey) continue;
            yield principal;
            break;
          }
        }
      },
      isLive: isWorkspacePrincipalLive,
      saveDraft: (principal, binding, entry) => runWithPrincipal(principal, async () => {
        const req = { principal, method: 'POST' };
        const actor = projectActorForRequest(req);
        const project = getProject(db, binding.projectId);
        const workspaceId = project && getWorkspaceProjectByProjectId(db, project.id)?.workspaceId;
        if (!actor || !project || !workspaceId) return false;
        const lifetime = new EventEmitter();
        const context = {
          projectId: project.id, metadata: project.metadata, actor,
          workspace: { workspaceId, workspaceMemberId: '' },
          assertAuthorized: async () => {
            await assertProjectCaptureAuthority(req, context, lifetime);
            if (daemonShuttingDown || !listFeishuIntakeBindings(db).some((current) =>
              current.projectId === binding.projectId && current.chatId === binding.chatId && current.boundAt === binding.boundAt)) {
              throw new SpecSnapshotError('FORBIDDEN', 'The project intake binding changed.');
            }
          },
        };
        try {
          await context.assertAuthorized();
          await gitlabWarm.ready(req, project);
          await requirementsDocService.createFeishuIntakeDraft(context, entry);
          return true;
        } catch (error) {
          if ((error instanceof SpecSnapshotError && error.code === 'FORBIDDEN')
            || (error instanceof NativeWorkspaceAuthorityError && error.status === 403)) return false;
          throw error;
        } finally {
          lifetime.emit('finish');
        }
      }),
      onError: (phase) => console.warn('[feishu-intake] ' + phase + ' failed'),
    });
    daemonStopHooks.push(stop);
  };

  registerImportRoutes(app, {
    db,
    http: httpDeps,
    uploads: uploadDeps,
    node: nodeDeps,
    ids: idDeps,
    paths: pathDeps,
    imports: importDeps,
    auth: authDeps,
    projectStore: projectStoreDeps,
    conversations: conversationDeps,
    projectFiles: projectFileDeps,
    validation: validationDeps,
    fetchProjectCreationWorkspaceDirectory,
    enforceWorkspaceProjectMutation: enforceAuthoritativeProjectMutation,
  });
  // Design-systems cluster (#24b step 4 batch 2): `server/compose-design-systems.ts`,
  // type-checked. Every value keeps its name here.
  const designSystemsServices = composeDesignSystems({
    authorityFor,
    SKILLS_DIR,
    DESIGN_SYSTEMS_DIR,
    RUNTIME_DATA_DIR,
    PROJECTS_DIR,
    USER_DESIGN_SYSTEMS_DIR,
    BRANDS_DIR,
    designSystemGenerationJobs,
    multiUser,
    projectHistoryRef,
    runActorForRequest,
    memoryDataDirForRequest,
    app,
    designSystemPreviewScopes,
    ensureUserDesignSystemWorkspaceProject,
    listAllDesignSystems,
    listAllDesignTemplates,
    listAllSkillLikeEntries,
    listAllSkills,
    readAvailableDesignSystem,
    readAvailableDesignSystemPackageInfo,
    readAvailableDesignSystemStaticFile,
    readAvailableDesignSystemTemplatePages,
    readDesignSystemWorkspaceTextFile,
    syncUserDesignSystemAssetsFromWorkspace,
    db,
    bindResourceAuthority,
    verifyExplicitWorkspaceRequestContext,
    verifyWorkspaceReadAuthority,
    verifyWorkspaceRequestAuthority,
    resolveDesignSystemWorkspaceContext,
    resolveDesignSystemWorkspaceScope,
    reservedDesignSystemResourceIds,
    createWorkspaceOwnedDesignSystemForContext,
    createWorkspaceOwnedDesignSystem,
    resolveCreatedProjectHome,
    gitLabDestinationForRequest,
    collab,
    rememberTeamResourceScope,
    resolveTeamResourceScope,
    designSystemsTeamShare,
    designSystemsTeamList,
    notifyDesignSystemLinkedMutation,
    design,
    httpDeps,
    pathDeps,
    projectStoreDeps,
    authorizeProjectRequest,
    projectFileDeps,
    projectHistory,
    gitlabLease,
    gitlabApi,
    requireGitLabScopeGate,
    gitlabVisibility,
    gitlabClones,
    designSystemTitleFor,
    designSystemGitLabRegistry,
    designSystemGitLabRelocation,
    designSystemVersions,
    designSystemUpgrades,
    designSystemScaffoldFiles,
    persistDesignSystemWorkspaceClaim,
    designSystemOwnLineSync,
    gitlabPublish,
    refreshDesignSystemCatalogueForActor,
    get runActorMembershipReader() { return runActorMembershipReader; },
    get runDesignSystemCatalog() { return runDesignSystemCatalog; },
    randomId,
  });
  const {
    canMutateUserDesignSystem, designSystemWorkspaceIdForRequest, designSystemRouteServices,
    designSystemGitLabCopy, designSystemGitLabRefresh, assertDesignSystemGitLabAuthority,
    loadConformanceDesignSystem, designConformance, loadDesignTemplatePage
  } = designSystemsServices;

  registerProjectArtifactRoutes(app, {
    http: httpDeps,
    uploads: uploadDeps,
    paths: pathDeps,
    node: nodeDeps,
    artifacts: artifactDeps,
    multiUser,
    designConformance,
    getProject: (id) => getProject(db, id),
    authorizeProjectRequest,
    runActorForRequest: (req) => projectActorForRequest(req),
  });
  registerLiveArtifactRoutes(app, {
    db,
    http: httpDeps,
    paths: pathDeps,
    auth: authDeps,
    liveArtifacts: liveArtifactDeps,
    projectStore: projectStoreDeps,
    authorizeProjectRequest,
    authorizeProjectToolRequest,
  });
  registerDeliverableSyntaxToolRoutes(app, {
    projectsRoot: PROJECTS_DIR,
    authorizeToolRequest,
    authorizeProjectToolRequest,
    getProject: (id: string) => getProject(db, id),
    getRun: (id: string) => design.runs.get(id),
    persistRunState: (run) => design.runs.persistState(run),
    relatedPathsForRun: async ({ runId, projectRoot }) => {
      const baseline = runArtifactBaselines.peek(runId);
      if (
        !baseline
        || baseline.contended
        || path.resolve(baseline.cwd) !== path.resolve(projectRoot)
      ) {
        return [];
      }
      const current = await snapshotProjectArtifactsAsync(projectRoot);
      return diffRunArtifacts(
        baseline.before,
        current,
      ).renderDependencyTouchedPaths;
    },
  });
  /** The F14h record of a catalogue id (`user:<id>`), or null when it does not live in GitLab. */
  const gitLabDesignSystemRecordFor = (designSystemId: string) => {
    if (!designSystemId.startsWith('user:')) return null;
    return designSystemGitLabRegistry.record(designSystemId.slice('user:'.length));
  };
  /**
   * F14h: a design system in GitLab serves agents from its catalogue, which
   * the first fetch materializes. One fetch per (actor, design system) at a
   * time; a run that starts, or a tool read that lands, before that first
   * fetch waits for it here instead of reading an empty directory.
   */
  const gitLabDesignSystemWarms = new Map<string, Promise<void>>();
  const warmGitLabDesignSystemCatalogue = (actor: RunActor, ds: DesignSystemGitLabRecord): Promise<void> => {
    const key = `${actor.hubUserId}\0${ds.designSystemId}`;
    const inflight = gitLabDesignSystemWarms.get(key);
    if (inflight) return inflight;
    const p = refreshDesignSystemCatalogueForActor(actor, ds)
      .then(() => undefined, (error: unknown) => {
        console.warn(`[ds-gitlab] ${ds.designSystemId}: catalogue warm failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => { gitLabDesignSystemWarms.delete(key); });
    gitLabDesignSystemWarms.set(key, p);
    return p;
  };
  const DESIGN_SYSTEM_CATALOGUE_WAIT_MS = 30_000;
  const awaitGitLabDesignSystemCatalogue = async (actor: RunActor | null, designSystemId: string | null): Promise<void> => {
    if (!multiUser || !actor || !designSystemId) return;
    const ds = gitLabDesignSystemRecordFor(designSystemId);
    if (!ds) return;
    const root = resolveGitLabDesignSystemCatalogueRoot(db, USER_DESIGN_SYSTEMS_DIR, ds);
    if (!(await designSystemCatalogueMissing(root, designSystemId))) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      warmGitLabDesignSystemCatalogue(actor, ds),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, DESIGN_SYSTEM_CATALOGUE_WAIT_MS); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
  };
  registerDesignSystemToolRoutes(app, {
    auth: {
      ...authDeps,
      // A1: the project row naming a design system is not authority on a
      // multi-user daemon. Serve it only when the granting run's actor sees
      // it in the same partition the run's prompt resolved it from.
      authorizeDesignSystemRead: async (grant, designSystemId) => {
        if (!multiUser) return { userRoot: USER_DESIGN_SYSTEMS_DIR };
        const catalog = await runDesignSystemCatalog({
          metadata: getProject(db, grant.projectId)?.metadata,
          workspaceBinding: getWorkspaceProjectByProjectId(db, grant.projectId),
          readActorMemberships: runActorMembershipReader(runActorForRun(grant.runId)),
        });
        const summary = (await listAllDesignSystems(catalog.listOptions)).find(
          (system) => system.id === designSystemId && catalog.visible(system),
        );
        return summary ? { userRoot: catalog.userRootFor(summary) } : null;
      },
    },
    http: httpDeps,
    paths: pathDeps,
    projects: { getProject: (id: string) => getProject(db, id) },
    gitlab: {
      livesInGitLab: (designSystemId) => multiUser && gitLabDesignSystemRecordFor(designSystemId) !== null,
      warmCatalogue: (grant, designSystemId) => {
        const ds = gitLabDesignSystemRecordFor(designSystemId);
        const actor = runActorForRun(grant.runId);
        if (!ds || !actor) return;
        void warmGitLabDesignSystemCatalogue(actor, ds);
      },
    },
  });
  if (multiUser) {
    // F10d §7: saved artifacts are tenant data. `POST /api/artifacts/save`
    // writes them under `users/<hubUserId>/`, and this gate serves a path only
    // to the principal it belongs to. No `?scope` channel: /artifacts opens as
    // a same-site navigation or non-sandboxed iframe, so the session cookie
    // (or a bearer) is present. `/frames` below stays unauthenticated on
    // purpose — see its comment.
    const artifactsGate: express.RequestHandler = async (req, res, next) => {
      const denied = (reason: 'unauthenticated' | 'foreign_tenant' | 'legacy', principal: string) => {
        console.warn(`[authority] static_denied mount=/artifacts principal=${principal} reason=${reason}`);
      };
      let outcome;
      try {
        outcome = await principalResolver!.resolve(req);
      } catch {
        outcome = { ok: false as const, reason: 'hub_unavailable' as const, hadCookie: false, failedCredential: 'none' as const };
      }
      res.setHeader('Cache-Control', 'no-store');
      if (!outcome.ok) {
        denied('unauthenticated', 'none');
        if (outcome.reason === 'hub_unavailable') {
          return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'identity provider unavailable', { details: { retryable: true } });
        }
        if (shouldClearSessionCookie(outcome)) {
          res.append('Set-Cookie', clearCookie(SESSION_COOKIE, '/', {
            secure: principalAuth!.publicOrigin.startsWith('https:'),
          }));
        }
        const accept = req.get('accept') ?? '';
        if ((req.method === 'GET' || req.method === 'HEAD') && accept.includes('text/html')) {
          const nextPath = safeNextPath(req.originalUrl, principalAuth!.publicOrigin);
          return res.redirect(302, `/api/auth/login?next=${encodeURIComponent(nextPath)}`);
        }
        return res.status(401).json(
          createCompatApiErrorResponse('PRINCIPAL_REQUIRED', 'sign in to open this artifact', {
            details: { loginPath: '/api/auth/login', reason: outcome.reason },
          }),
        );
      }
      const principal = outcome.principal;
      if (principal.kind !== 'user') {
        denied('foreign_tenant', 'service');
        return res.status(404).end();
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(req.path);
      } catch {
        denied('legacy', principal.hubUserId);
        return res.status(404).end();
      }
      const home = `/users/${principal.hubUserId}/`;
      const segments = decodedPath.split('/');
      if (!decodedPath.startsWith(home) || segments.includes('..') || segments.includes('.')) {
        denied(decodedPath.startsWith('/users/') ? 'foreign_tenant' : 'legacy', principal.hubUserId);
        return res.status(404).end();
      }
      return next();
    };
    app.use('/artifacts', artifactsGate, express.static(ARTIFACTS_DIR));
  } else {
    app.use('/artifacts', express.static(ARTIFACTS_DIR));
  }
  app.use(
    PLUGIN_PREVIEWS_ROUTE,
    express.static(PLUGIN_PREVIEWS_DIR, { maxAge: '1d', immutable: false }),
  );
  registerFinalizeRoutes(app, {
    db,
    http: httpDeps,
    paths: pathDeps,
    projectStore: projectStoreDeps,
    validation: validationDeps,
    finalize: finalizeDeps,
    authorizeProjectRequest,
    runActorForRequest: (req) => projectActorForRequest(req),
  });
  registerHandoffRoutes(app, {
    db,
    http: httpDeps,
    paths: pathDeps,
    projectStore: projectStoreDeps,
    conversations: conversationDeps,
    validation: validationDeps,
    handoff: handoffDeps,
    authorizeProjectRequest,
  });
  // `/frames` is deliberately unauthenticated in every mode: device frames are
  // repo assets (no tenant data), and agents embed them as
  // `<iframe src="/frames/…">` from sandboxed preview documents whose opaque
  // origin sends no SameSite=Lax cookie — a principal gate would break every
  // device frame while protecting nothing.
  app.use('/frames', express.static(FRAMES_DIR));
  registerProjectExportRoutes(app, {
    db,
    http: httpDeps,
    paths: pathDeps,
    node: nodeDeps,
    ids: idDeps,
    projectStore: projectStoreDeps,
    exports: projectExportDeps,
    projectFiles: projectFileDeps,
    validation: validationDeps,
    auth: authDeps,
    authorizeProjectRequest,
    authorizeProjectToolRequest,
    isApiTokenAuthorization,
    projectPreviewScopes,
    // H6: the archive's DESIGN-HANDOFF.md / DESIGN-MANIFEST.json carry the
    // same design-system facts as `od handoff bundle`. Best effort — a
    // project with no design system or a failing read still exports.
    // A project with no design system gets the plain pair without a scan,
    // and a slow scan gives way to the plain pair rather than holding the
    // download: the archive must never be slower because of its guide.
    designHandoffFacts: async (req, project) => {
      const record = getProject(db, project.id);
      if (!record?.designSystemId) return undefined;
      let timer: NodeJS.Timeout | undefined;
      try {
        const bundle = await Promise.race([
          devHandoffService.bundle({ projectId: project.id, metadata: project.metadata ?? null, actor: projectActorForRequest(req), workspace: null }),
          new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ARCHIVE_HANDOFF_FACTS_TIMEOUT_MS); }),
        ]);
        if (!bundle) {
          console.warn('[dev-handoff] archive facts skipped: bundle took longer than', ARCHIVE_HANDOFF_FACTS_TIMEOUT_MS, 'ms');
          return undefined;
        }
        return designHandoffFactsFromBundle(bundle);
      } catch (error) {
        console.warn('[dev-handoff] archive facts skipped:', error instanceof Error ? error.message : String(error));
        return undefined;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  });
  registerProjectFileRoutes(app, {
    awaitGitLabCloneReady: (req, project) => gitlabWarm.ready(req, project),
    db,
    http: httpDeps,
    paths: pathDeps,
    uploads: uploadDeps,
    node: nodeDeps,
    projectStore: projectStoreDeps,
    authorizeProjectRequest,
    isProjectRevoked: (projectId) =>
      revokedTeamProjectMirrors.has(projectId),
    projectFiles: projectFileDeps,
    documents: { buildDocumentPreview },
    artifacts: artifactDeps,
    projectPreviewScopes,
    previewHolderAccess,
    verifyWorkspaceRequestAuthority,
    designConformance,
    loadDesignTemplatePage,
    designSystemPreviewUrlFor: (req, designSystemId) => {
      const workspaceId = headerValue(req, 'x-od-workspace-id') ?? (typeof req.query?.workspaceId === 'string' ? req.query.workspaceId : null);
      const workspaceMemberId = headerValue(req, 'x-od-workspace-member-id') ?? (typeof req.query?.workspaceMemberId === 'string' ? req.query.workspaceMemberId : null);
      return designSystemPreviewUrlFor(designSystemPreviewScopes, req, designSystemId, workspaceId && workspaceMemberId ? { workspaceId, workspaceMemberId } : null);
    },
    projectHistory,
    runActorForRequest: (req) => projectActorForRequest(req),
    hasActiveRun: (projectId) => design.runs.list({ projectId, status: 'active' }).length > 0,
    // H5 V2 — defined with the other daemon-started runs below; called at request time.
    startVariantExpansionRun: (context, input) => startVariantExpansionRun(context, input),
    // H5 V3 — spec coverage / D4 write-back, state screenshots, A3 fixture axes.
    variantSpec: projectSpecService,
    variantSpecSnapshots: projectSnapshotService,
    loadDesignSystemSources: async (project, actor) => {
      const id = designConformance.designSystemIdFor(project);
      if (!id) return null;
      const system = await loadConformanceDesignSystem(id, project, actor);
      return system?.sources ?? null;
    },
    // F14c §8 — `/api/projects/:id/gitlab/{status,fetch}`.
    gitlab: {
      multiUser,
      clones: gitlabClones,
      requireGitLabScope: requireGitLabScopeGate,
      isCloneBusy: (hubUserId, projectId) => gitlabClones.isBusy(hubUserId, projectId),
      isScaffoldRunning: (projectId) => gitlabScaffold.isRunning(projectId),
      relocation: gitlabRelocation,
      visibility: gitlabVisibility,
      destinationWorkspace: async (req, groupId) => {
        const destination = await gitLabDestinationForRequest(req, { groupId }, 'create');
        if (destination.workspaceType !== 'team') {
          throw new GitLabRelocationError('GITLAB_TRANSFER_DESTINATION_INVALID', 400, 'a Team workspace is required');
        }
        return { ...destination, workspaceType: 'team' as const };
      },
      authorizeRelocation: async (req, res, projectId) => {
        const authority = await verifyWorkspaceRequestAuthority(req);
        if (!authority.ok) {
          sendApiError(res, authority.status, authority.code, authority.message, authority.retryable ? { retryable: true } : undefined);
          return false;
        }
        const project = getProject(db, projectId);
        const binding = getWorkspaceProjectByProjectId(db, projectId);
        const gitlab = project && isGitLabBacked(project.metadata)
          ? project.metadata.gitlab as GitLabProjectMetadata
          : null;
        const context = authority.context;
        const ownsProject = binding?.createdByWorkspaceMemberId === context.workspaceMemberId;
        const managesWorkspace = context.role === 'owner' || context.role === 'admin';
        if (!gitlab || !binding
          || binding.workspaceId !== context.workspaceId
          || gitlab.workspaceId !== binding.workspaceId
          || binding.resourceState !== 'active'
          || context.memberStatus !== 'active'
          || context.lifecycleState !== 'active'
          || !context.permissions.canWriteSyncedFiles
          || (!ownsProject && !managesWorkspace)) {
          sendApiError(res, 403, 'GITLAB_TRANSFER_FORBIDDEN', 'only the project owner or a workspace admin can move this repository');
          return false;
        }
        return true;
      },
      isRelocationBusy: (projectId) =>
        (activeGitLabProjectWrites.get(projectId) ?? 0) > 0
        || gitlabClones.isProjectBusy(projectId)
        || gitlabScaffold.isRunning(projectId)
        || design.runs.list({ projectId, status: 'active' }).length > 0,
      onSyncChanged: (projectId) => emitProjectEvent(projectId, { type: 'gitlab-sync-changed', projectId, at: Date.now() }),
      // F14i §3.1: a project mid-connect has no `metadata.gitlab` yet (M4);
      // `status` reads the scaffold row directly so the whole connect window
      // is visible to `--wait` and the pending view, not just READY onward.
      scaffoldStatus: (projectId) => {
        const row = getProjectGitLabScaffold(db, projectId);
        if (!row) return null;
        return { state: row.state, step: row.step as never, code: row.lastErrorCode, attempt: row.attempt, updatedAt: row.updatedAt };
      },
      // F14d: scaffold / sync / review / pages / policy facts, no network.
      statusExtras: async (actor, project, req) => {
        const g = project.metadata.gitlab;
        const row = actor ? getProjectGitLabSyncRow(db, project.id, actor.hubUserId) : null;
        const ownRef = row?.currentRef ?? null;
        // Read-only: a status poll must never create the own ref (the scaffold's
        // `own_line` step does that under its lock; racing it fails `update-ref`).
        const lastCommit = ownRef && actor ? await (async () => {
          try {
            const { root, gitDir } = gitlabClones.cloneRootFor(actor.hubUserId, project.id);
            const { readHead } = await import('./services/project-history/repo.js');
            return await readHead(projectHistory.git!, { root, gitDir, layout: 'external', ref: ownRef, remote: { name: 'origin', defaultBranch: g.defaultBranch, ownRef } });
          } catch { return null; }
        })() : null;
        const syncState = !row || row.lastPushVersionId === null
          ? 'pending'
          : row.pushFailures > 0 ? 'failed' : lastCommit && lastCommit !== row.lastPushVersionId ? 'pending' : 'pushed';
        let mergePolicy: MergePolicy | null = null;
        try {
          const principal = requestPrincipal(req);
          if (isScaffoldReady(project)) mergePolicy = await mergePolicyFor(project as never, { controlKey: principal.kind === 'user' ? principal.controlKey : null });
        } catch { mergePolicy = null; }
        return {
          ...(g.scaffold ? { scaffold: g.scaffold } : {}),
          sync: { state: syncState, lastPushVersionId: row?.lastPushVersionId ?? null, ownHead: lastCommit, pushFailures: row?.pushFailures ?? 0, lastErrorCode: row?.lastErrorCode ?? null },
          review: row?.openMrIid ? { iid: row.openMrIid } : null,
          pagesUrl: ownRef ? pagesUrlForRef(g.pagesUrl ?? null, ownRef) : (g.pagesUrl ?? null),
          mergePolicy,
        };
      },
    },
    gitlabPublish: {
      multiUser,
      requireGitLabScope: requireGitLabScopeGate,
      isCloneBusy: (hubUserId, projectId) => gitlabClones.isBusy(hubUserId, projectId),
      git: projectHistory.git!,
      scaffold: gitlabScaffold,
      ownLine: gitlabOwnLine,
      publish: gitlabPublish,
      controlKeyForRequest: (req) => { const p = requestPrincipal(req); return p.kind === 'user' ? p.controlKey : null; },
      canRetryScaffold: async (_req, actor) => isAdminUser(actor.hubUserId),
      // F14h one approval: the Publish sheet's "publish as version" on the `ds-<id>` project.
      publishDesignSystemVersion: async (actor, project, ctx, input) => {
        const designSystemId = designSystemIdFromCloneId(project.id);
        const ds = designSystemId ? designSystemGitLabRegistry.record(designSystemId) : null;
        if (!ds) throw new GitLabProjectHistoryError('DS_NOT_GITLAB', 409, 'this design system does not live in GitLab');
        return designSystemVersions.publishWithVersion(actor, ds, ctx, input);
      },
      canPublishDesignSystemVersion: async (req, project) => {
        const designSystemId = designSystemIdFromCloneId(project.id);
        return Boolean(designSystemId) && canMutateUserDesignSystem(USER_DESIGN_SYSTEMS_DIR, `user:${designSystemId}`, req);
      },
    },
    gitlabWork: {
      multiUser,
      requireGitLabScope: requireGitLabScopeGate,
      isCloneBusy: (hubUserId, projectId) => gitlabClones.isBusy(hubUserId, projectId),
      work: gitlabWork,
      controlKeyForRequest: (req) => { const p = requestPrincipal(req); return p.kind === 'user' ? p.controlKey : null; },
      // F14e §4.3: Update from team (fast-forward or the shared combine version) on the own line.
      updateFromTeam: (actor, project, ctx, input) => gitlabPublish.updateFromTeam(actor, project, ctx, input),
    },
    gitlabReview: {
      multiUser,
      requireGitLabScope: requireGitLabScopeGate,
      isCloneBusy: (hubUserId, projectId) => gitlabClones.isBusy(hubUserId, projectId),
      review: gitlabReview,
      controlKeyForRequest: (req) => { const p = requestPrincipal(req); return p.kind === 'user' ? p.controlKey : null; },
    },
    gitlabResolve: {
      multiUser,
      requireGitLabScope: requireGitLabScopeGate,
      isCloneBusy: (hubUserId, projectId) => gitlabClones.isBusy(hubUserId, projectId),
      resolve: gitlabResolve,
      controlKeyForRequest: (req) => { const p = requestPrincipal(req); return p.kind === 'user' ? p.controlKey : null; },
    },
  });
  // Immutable chat-artifact snapshot reads. Same read authority as /raw; see
  // routes/project/chat-artifacts.ts for the gate chain.
  registerProjectChatArtifactRoutes(app, {
    db,
    http: httpDeps,
    paths: pathDeps,
    projectStore: projectStoreDeps,
    authorizeProjectRequest,
  });

  registerMediaRoutes(app, {
    db,
    design,
    http: httpDeps,
    paths: pathDeps,
    ids: idDeps,
    auth: authDeps,
    media: mediaDeps,
    appConfig: appConfigDeps,
    nativeDialogs: nativeDialogDeps,
    projectStore: projectStoreDeps,
    projectFiles: projectFileDeps,
    conversations: conversationDeps,
    research: researchDeps,
    authorizeProjectRequest,
    authorizeProjectToolRequest,
    multiUser,
    mediaCredentials,
    mediaActorForRequest,
    // `hubTargetFor` is constructed further down (F12a); the route only calls
    // it per request, so a lazy closure keeps registration order untouched.
    hubTargetFor: (req) => hubTargetFor(req),
    invalidateCredentials: (hubUserId) => runCredentials.forgetUser(hubUserId),
    isSystemAdminRequest: (req) => {
      const actor = runActorForRequest(req);
      return Boolean(actor && isAdminUser(actor.hubUserId));
    },
  });

  registerAuthRoutes(app, {
    multiUser,
    publicOrigin: principalAuth?.publicOrigin ?? null,
    hub: principalAuth?.hub ?? null,
    localHubOrigin: () => multiUser ? null : singletonAuthority.nativeHubSession()?.apiUrl ?? null,
    sessions: () => sessionStore,
    resolver: () => principalResolver,
    isolation: isolationSummaryFor,
    pendingLogins,
    onLoginPrewarm: (hubUserId) => {
      if (executionIsolation.kind === 'process') return;
      void executionIsolation
        .prepare({ actor: { hubUserId } as RunActor, projectId: null, projectDir: null, extraRoots: [], reason: 'login-prewarm' })
        .catch((error) => {
          console.warn(`[isolation] login prewarm failed for ${hubUserId}: ${error instanceof Error ? error.message : String(error)}`);
        });
    },
    onLogout: (hubUserId) => executionIsolation.destroy(hubUserId, 'logout'),
  });

  // F12a — `/api/user/*` passthrough. `hubTargetFor` is the ONE two-mode rule
  // (I5): multi-user acts as the request principal against `principalAuth.hub`;
  // local acts as the explicitly configured native Hub key (memoised client
  // per origin). Cookie clearing reuses the F10c logout `secure` rule.
  const hubTargetFor = createHubTargetResolver({
    multiUser,
    multiUserHub: principalAuth?.hub ?? null,
    resolver: () => principalResolver,
    sessions: () => sessionStore,
    configuredNativeHubEnv: () => ({}),
    readControlContext: readNativeHubControlApiContext,
    env: process.env,
    createHubClient: (hubUrl) => createHubClient(hubUrl, fetch, { requireNativeProtocol: true }),
  });
  // Interactive agent login: multi-user with Kubernetes isolation only (the
  // login CLI runs in a Pod that mounts just the requester's home).
  const agentLogin = multiUser && executionIsolation.kind === 'kubernetes' && executionIsolation.startLoginSubject
    ? createAgentLoginService({
      dataDir: RUNTIME_DATA_DIR,
      loginFiles: loginFilesEnabled(),
      isolation: executionIsolation,
      invalidateCredentials: (hubUserId, agent) => invalidateUserCredentials(hubUserId, agent),
    })
    : null;
  // F13c S10 / P1 verify: an agent-mode connection test runs inside the caller's isolation subject.
  const prepareConnectionTestSubject = multiUser
    ? async (actor) => {
      const probeRunId = `conn-test-${randomUUID()}`;
      const handle = await executionIsolation.prepare({
        actor,
        projectId: null,
        projectDir: null,
        extraRoots: [],
        reason: 'probe',
      });
      let executionSubject: ConnectionTestExecutionSubject | null = null;
      if (executionIsolation.kind !== 'process') {
        const runTmp = executionIsolation.runTmpDir(handle, probeRunId);
        executionSubject = {
          tmpRoot: runTmp.host,
          mapPath: (hostPath) => executionIsolation.mapPath(handle, hostPath),
          spawn: (invocation, opts) => {
            const spawned = executionIsolation.spawn(handle, invocation, {
              runId: probeRunId,
              attempt: 0,
              env: opts.env,
              cwd: opts.cwd,
              stdio: opts.stdio,
              windowsVerbatimArguments: invocation.windowsVerbatimArguments,
            });
            return {
              child: spawned.child,
              terminate: async (signal) => {
                if (!(await executionIsolation.signal(spawned.ownership, signal))) {
                  try { spawned.child.kill(signal); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ /* already gone */ }
                }
              },
            };
          },
        };
      }
      let released = false;
      return {
        runId: probeRunId,
        ...(actor
          ? { homeAccess: executionIsolation.homeAccess(actor.hubUserId, probeRunId) }
          : {}),
        executionSubject,
        release: async () => {
          if (released) return;
          released = true;
          await executionIsolation.release(handle, probeRunId);
        },
      };
    }
    : null;
  const userSettingsRouteDeps: RegisterUserSettingsRoutesDeps = {
    multiUser,
    loginFilesEnabled: multiUser && loginFilesEnabled(),
    hubTargetFor,
    agentLogin,
    invalidateCredentials: (hubUserId, agent) => invalidateUserCredentials(hubUserId, agent),
    isLocalSameOrigin: (req) => isLocalSameOrigin(req, resolvedPort),
    clearSessionCookie: (res) => {
      res.append('Set-Cookie', clearCookie(SESSION_COOKIE, '/', { secure: (principalAuth?.publicOrigin ?? '').startsWith('https:') }));
    },
  };
  registerUserSettingsRoutes(app, userSettingsRouteDeps);
  registerFeishuSpacesRoutes(app, userSettingsRouteDeps);
  const projectIntegrationDeps = {
    multiUser,
    db,
    getProject: (id: string) => getProject(db, id),
    authorizeProjectRequest,
    runActorForRequest: projectActorForRequest,
    hubTargetFor,
    clearSessionCookie: userSettingsRouteDeps.clearSessionCookie,
    emitProjectEvent,
  };
  registerProjectFeishuBotRoutes(app, projectIntegrationDeps);
  registerFigLibraryRoutes(app, {
    db, multiUser, runActorForRequest, gitlabLease, gitlabApi,
    requireGitLabScope: requireGitLabScopeGate, gitlabUrl: lastKnownGitLabUrl,
  });
  registerProjectDevTicketRoutes(app, {
    ...projectIntegrationDeps,
    requireGitLabScope: requireGitLabScopeGate,
    gitlabLease,
    gitlabApi,
    gitlabUrl: lastKnownGitLabUrl,
  });
  // docs/next/feishu.md: the caller's own Feishu link, proxied to the hub.
  registerFeishuLinkRoutes(app, {
    ...userSettingsRouteDeps,
    publicOrigin: principalAuth?.publicOrigin,
    // specs/current/feishu-requirements.md §4: reading a project's Feishu location
    // needs project read; setting it is a project-level change.
    authorizeProject: (req, res, projectId, mode) => authorizeProjectRequest(req, res, projectId, mode === 'read' ? { mode: 'read' } : { mode: 'write', capability: 'rename' }),
  });
  // specs/current/feishu-requirements.md §7 Step 5: gate probe + requirement Feishu refs & drift.
  registerFeishuGateRoutes(app, {
    ...userSettingsRouteDeps,
    ...projectCaptureRouteDeps,
    readFigRefs: async (projectId, reqId) => {
      const { figBoardRefs } = await import('./services/fig-prototype/summary.js');
      return figBoardRefs(db, projectId, reqId);
    },
    projectsRoot: PROJECTS_DIR,
    awaitGitLabCloneReady: (req, project) => gitlabWarm.ready(req, project),
  });
  // specs/current/feishu-requirements.md §7 step 4: live Feishu document
  // comments for a requirement (resolved via requirement.json.feishu.docToken).
  registerFeishuCommentsRoutes(app, {
    multiUser,
    db,
    projectsRoot: PROJECTS_DIR,
    hubTargetFor,
    clearSessionCookie: userSettingsRouteDeps.clearSessionCookie,
    authorizeProjectRequest,
    runActorForRequest: (req) => projectActorForRequest(req),
    readProjectFile,
    projectHistory,
    awaitGitLabCloneReady: (req, project) => gitlabWarm.ready(req, project),
  });
  // specs/current/feishu-requirements.md §3a, §4, §5, §7: product Feishu requirement routes.
  registerFeishuRequirementsRoutes(app, {
    ...projectCaptureRouteDeps,
    requirementsDoc: requirementsDocService,
    multiUser,
    hubTargetFor,
    clearSessionCookie: userSettingsRouteDeps.clearSessionCookie,
    publicOrigin: principalAuth?.publicOrigin ?? null,
    daemonUrl: () => daemonUrlRef.current,
    awaitGitLabCloneReady: (req, project) => gitlabWarm.ready(req, project),
  });

  // docs/next/agent-access.md step 3: which of Codex / Claude / Cursor this
  // user can run; the same answer gates run creation (424 AGENT_NOT_CONNECTED).
  const agentAccess = createAgentAccessService({
    multiUser,
    credentialRouter: credentialRouter ?? null,
    loginHealth: () => agentLoginHealthStore(),
    detectLocal: async () => {
      const config = await readAppConfig(RUNTIME_DATA_DIR).catch(() => ({}));
      return detectAgents(config.agentCliEnv ?? {});
    },
  });
  agentAccessForget = (hubUserId) => agentAccess.forget(hubUserId);
  // A run actor reads the same names-only facts with its runtime key, so the
  // gate also serves tool-token requests and daemon-started runs.
  const agentAccessTargetForActor = (actor) => (
    multiUser && actor?.hubUserId && actor.runtimeKey && principalAuth?.hub
      ? { hub: principalAuth.hub, controlKey: actor.runtimeKey, hubUserId: actor.hubUserId, onUnauthorized: () => {}, onSelfRevoked: () => {} }
      : null
  );
  // A project's credential bindings only count inside its workspace (the hub
  // layers project and workspace bindings only when both are given).
  const agentAccessScopeFor = (projectId) => {
    if (!projectId) return { projectId: null, workspaceId: null };
    const binding = getWorkspaceProjectByProjectId(db, projectId);
    return { projectId, workspaceId: typeof binding?.workspaceId === 'string' && binding.workspaceId ? binding.workspaceId : null };
  };
  selectUserRunAgent = async (actor, input) => {
    // Callers have authorized the project for this actor before asking.
    const scope = input.projectId ? agentAccessScopeFor(input.projectId) : { projectId: null, workspaceId: input.workspaceId ?? null };
    const access = await agentAccess.gate(agentAccessTargetForActor(actor), scope);
    return selectRunAgent(access, input);
  };
  agentAccessGate = (req, input) => selectUserRunAgent(memoryActorForRequest(req), input);
  registerAgentAccessRoutes(app, {
    multiUser,
    access: agentAccess,
    hubTargetFor,
    actorTargetFor: (req) => agentAccessTargetForActor(memoryActorForRequest(req)),
    implicitProjectId: (req) => (req.toolGrant?.projectId ?? null),
    projectScope: async (req, res, projectId) => {
      if (req.toolGrant) {
        if (req.toolGrant.projectId !== projectId) {
          sendApiError(res, 403, 'FORBIDDEN', 'a run may only read its own project');
          return null;
        }
      } else if (!(await authorizeProjectRequest(req, res, projectId, { mode: 'read' }))) {
        return null;
      }
      return agentAccessScopeFor(projectId);
    },
    sendApiError,
  });

  // P1: revoking a credential (unbind / disable / delete, or the hub's owner sweep)
  // stops the live runs whose grant the hub confirms gone; a periodic re-check
  // catches revocations made elsewhere (OD_CREDENTIAL_REVOCATION_CHECK_MS, 0 = off).
  const runningCredentialRevoker = multiUser
    ? createRunningCredentialRevoker({
      activeRuns: () => design.runs.list({ status: 'active' }),
      hub: () => principalAuth?.hub?.credentials ?? null,
      cancel: async (run, info) => {
        design.runs.emit(run, 'diagnostic', { type: 'credential_revoked', credentialId: info.credentialId, reason: info.reason });
        await design.runs.cancel(run, 'credential_revoked');
      },
      daemonInstanceId,
    })
    : null;
  const stopCredentialRevocationChecks = runningCredentialRevoker?.start(credentialRevocationCheckMs(process.env.OD_CREDENTIAL_REVOCATION_CHECK_MS)) ?? (() => {});

  // P1 credential scopes: `/api/credentials*`, `/api/credential-bindings*`, `/api/credential-route`.
  registerCredentialRoutes(app, {
    multiUser,
    hubTargetFor,
    isLocalSameOrigin: (req) => isLocalSameOrigin(req, resolvedPort),
    clearSessionCookie: userSettingsRouteDeps.clearSessionCookie,
    mode: credentialScopesMode,
    actorForRequest: (req) => (multiUser ? runActorForRequest(req) : null),
    isAdminUser,
    projectScope: async (_req, hubUserId, projectId) => {
      const project = getProject(db, projectId);
      if (!project) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'project not found' };
      const binding = getWorkspaceProjectByProjectId(db, projectId);
      const workspaceId = typeof binding?.workspaceId === 'string' && binding.workspaceId ? binding.workspaceId : null;
      if (!workspaceId) return { ok: false, status: 400, code: 'VALIDATION_FAILED', message: 'this project is not in a workspace; bind at the workspace or system scope' };
      if (!multiUser || !isGitLabOwnLineProject(project.metadata)) return { ok: true, workspaceId, gitlabAccessLevel: null };
      try {
        const level = await gitLabOwnLineAccess.accessLevel({ hubUserId } as RunActor, projectId);
        return { ok: true, workspaceId, gitlabAccessLevel: level };
      } catch {
        return { ok: false, status: 503, code: 'HUB_UNAVAILABLE', message: 'GitLab project access could not be checked; retry' };
      }
    },
    verifyNative: async (actor, credential, agent) => {
      const subject = prepareConnectionTestSubject ? await prepareConnectionTestSubject(actor) : null;
      try {
        const resolved = await runCredentials.resolve(actor, agent, {
          purpose: 'run',
          route: { projectId: null, workspaceId: null, explicitCredentialId: credential.id },
          ...(subject ? { runId: subject.runId, attempt: 1, ...(subject.homeAccess ? { homeAccess: subject.homeAccess } : {}) } : {}),
        });
        if (!resolved.route || resolved.route.credentialId !== credential.id) {
          return { ok: false, error: 'credential scopes are off on this daemon (OD_CREDENTIAL_SCOPES=off)' };
        }
        const result = await testAgentConnection({
          executionSubject: subject?.executionSubject ?? null,
          skipAuthProbe: resolved.loginFiles?.some((file) => file.spec.method === 'oauth_file' && file.present) === true,
          agentId: agent,
          agentCliEnv: { [agent]: resolved.agentCliEnv },
          signal: AbortSignal.timeout(120_000),
        });
        await resolved.provider?.release().catch(() => {});
        return result.ok ? { ok: true } : { ok: false, error: String(result.detail ?? result.kind ?? 'verification failed').slice(0, 300) };
      } catch (error) {
        return { ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
      } finally {
        await subject?.release().catch(() => {});
      }
    },
    providerRuntime: () => providerServices.runtime,
    vault: credentialSecretVault,
    daemonInstanceId,
    onCredentialRevoked: (match) => {
      void runningCredentialRevoker?.recheck(match).catch((error) => console.warn(`[credentials] revocation re-check failed: ${error instanceof Error ? error.message : String(error)}`));
    },
  });
  // Run preferences: runner / model / reasoning per scope (specs/current/run-preferences.md).
  /**
   * Multi-user: the caller's PERSONAL run preferences (hub user settings
   * `defaultAgentId` / `agentModels`); null in single-user or when unknown.
   * The effective answer and a run that names no runner read the same layer.
   */
  async function personalRunPreferencesForRequest(req: Express.Request): Promise<RunPreferences | null> {
    if (!multiUser) return null;
    const actor = runActorForRequest(req);
    const outcome = hubTargetFor(req);
    if (!actor || !outcome.ok) return null;
    const result = await outcome.target.hub.settings(actor.runtimeKey, 2_000);
    if (result.status !== 200) return null;
    return personalRunPreferencesFromHubSettings((result as { body?: unknown }).body);
  }
  registerRunPreferencesRoutes(app, {
    multiUser,
    store: runPreferencesStore,
    hubTargetFor,
    isLocalSameOrigin: (req) => isLocalSameOrigin(req, resolvedPort),
    isAdminUser,
    projectContext: async (req, res, projectId) => {
      if (!(await authorizeProjectRequest(req, res, projectId, { mode: 'read' }))) return null;
      const project = getProject(db, projectId);
      if (!project) {
        sendApiError(res, 404, 'NOT_FOUND', 'project not found');
        return null;
      }
      const binding = getWorkspaceProjectByProjectId(db, projectId);
      const workspaceId = typeof binding?.workspaceId === 'string' && binding.workspaceId ? binding.workspaceId : null;
      if (!multiUser || !isGitLabOwnLineProject(project.metadata)) return { workspaceId, gitlabAccessLevel: null };
      const actor = runActorForRequest(req);
      if (!actor) return { workspaceId, gitlabAccessLevel: null };
      try {
        return { workspaceId, gitlabAccessLevel: await gitLabOwnLineAccess.accessLevel(actor, projectId) };
      } catch {
        sendApiError(res, 503, 'HUB_UNAVAILABLE', 'GitLab project access could not be checked; retry', { retryable: true });
        return null;
      }
    },
    readAppConfig: () => readAppConfig(RUNTIME_DATA_DIR),
    writeAppConfig: (partial) => writeAppConfig(RUNTIME_DATA_DIR, partial),
    personalPreferences: (req) => personalRunPreferencesForRequest(req),
    providerRoute: async (req, { projectId, workspaceId, agent }) => {
      if (!multiUser || credentialScopesMode === 'off' || !isCredentialRunner(agent)) return null;
      const outcome = hubTargetFor(req);
      if (!outcome.ok || !outcome.target.hub.credentials) return null;
      const result = await outcome.target.hub.credentials.route(outcome.target.controlKey, { projectId, workspaceId, runner: agent }, 5_000);
      if (result.status !== 200) return null;
      const route = parseRouteBody((result as { body?: unknown }).body, agent).route;
      if (!route.ok || (route.credential.kind !== 'copilot' && route.credential.kind !== 'custom-provider')) return null;
      return { credentialId: route.credential.id, credentialName: route.credential.name, layer: route.layer };
    },
  });
  // P2 provider routes (Copilot device flow, custom gateways, model mapping), backed by
  // the P1 credential and binding entities on the hub.
  {
    const providerAccess = createProviderAccess({
      hubTargetFor,
      actorForRequest: (req) => (multiUser ? runActorForRequest(req) : null),
      vault: credentialSecretVault,
      daemonInstanceId,
    });
    registerProviderRoutes(app, {
      providers: providerServices.runtime,
      deviceFlows: providerServices.deviceFlows,
      staging: providerSecretStore.staging,
      credentials: providerAccess.credentials,
      bindings: providerAccess.bindings,
      multiUser,
      sendApiError,
    });
  }

  // F14b — `/api/workspaces/:id/settings` + `/api/gitlab/groups` passthrough
  // (multi-user only). Shares the F14a scope deps: PUT and groups sit behind
  // `requireGitLabScope`; GET settings does not (B11).
  registerWorkspaceSettingsRoutes(app, {
    multiUser,
    context: () => {
      const hub = principalAuth?.hub ?? null;
      if (!multiUser || !hub || !sessionStore || !principalResolver) return null;
      return { hub, sessions: sessionStore, resolver: principalResolver };
    },
    secure: (principalAuth?.publicOrigin ?? '').startsWith('https:'),
  });
  registerWorkspaceDesignSystemDefaultRoutes(app, {
    multiUser,
    context: () => {
      const hub = principalAuth?.hub ?? null;
      if (!multiUser || !hub || !sessionStore || !principalResolver) return null;
      return { hub, sessions: sessionStore, resolver: principalResolver };
    },
    secure: (principalAuth?.publicOrigin ?? '').startsWith('https:'),
    read: (workspaceId) => getWorkspaceDesignSystemDefault(db, workspaceId),
    write: (input) => { setWorkspaceDesignSystemDefault(db, input); },
    workspaceDirectory: (principal) => authorityFor(principal).directory.fresh(),
    catalog: (scope) => listAllDesignSystems(scope),
  });

  // F13c §6 — `/api/daemon/isolation/*` (self or OD_ADMIN_USERS; multi-user
  // only). The web Account & keys block and `od daemon isolation …` share it.
  registerDaemonIsolationRoutes(app, {
    multiUser,
    isolation: executionIsolation,
    isAdminUser,
    image: () => isolationPreflightReport?.image ?? null,
    liveRunCountForUser: (hubUserId) =>
      design.runs.list({ status: 'active' }).filter((run) => run.actor?.hubUserId === hubUserId).length,
  });

  const allowScopedPluginReplace = (
    scope: { workspaceId: string; workspaceMemberId: string } | null,
    pluginId: string,
  ): boolean | string => {
    if (!scope) return true;
    const installed = getInstalledPlugin(db, pluginId);
    if (installed?.sourceKind === 'bundled') {
      return `Bundled plugin "${pluginId}" cannot be replaced`;
    }
    const binding = getWorkspaceResourceByResourceId(db, 'plugin', pluginId);
    if (
      binding?.workspaceId === scope.workspaceId
      && binding.visibility === 'personal'
      && binding.createdByWorkspaceMemberId === scope.workspaceMemberId
    ) return true;
    return `Plugin "${pluginId}" is owned by another workspace member`;
  };

  const pluginRouteHelpers = {
    PLUGIN_PREVIEWS_DIR,
    applyBakedPreviews,
    assembleExample,
    pluginUpload,
    pluginInstallation,
    sendMulterError,
    decodeMultipartFilename,
    buildConnectorProbe,
    loadPluginRegistryView,
    requireLocalDaemonRequest,
    getProject,
    sendApiError,
    isLocalSameOrigin,
    resolvedPortRef,
    pluginShareTaskStore,
    installOrUpgradePlugin: async (req, res, mode, installWorkspaceContext) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const id = req.params.id;
      let source = '';
      let marketplaceResolution = null;
      if (mode === 'upgrade') {
        const policy = body.policy === 'pinned' ? 'pinned' : 'latest';
        const plugin = getInstalledPlugin(db, id);
        if (!plugin) return res.status(404).json({ error: { code: 'plugin-not-found', message: `No installed plugin with id "${id}".`, data: { id } } });
        if (plugin.sourceKind === 'bundled') return res.status(409).json({ error: { code: 'bundled-plugin', message: `Plugin "${id}" was shipped bundled with the daemon and upgrades only via daemon-image upgrade. The bundled boot walker re-registers bundled plugins on every boot.`, data: { id, sourceKind: plugin.sourceKind } } });
        // A row installed before the catalog moved to the fork repository
        // still records the upstream source; never fetch that again.
        source = rewriteLegacyUpstreamPluginSource(plugin.source);
        if (policy === 'latest' && plugin.sourceMarketplaceEntryName) {
          const { resolvePluginInMarketplaces } = await import('./plugins/marketplaces.js');
          marketplaceResolution = resolvePluginInMarketplaces(db, plugin.sourceMarketplaceEntryName);
          if (marketplaceResolution) source = marketplaceResolution.source;
        }
        if (!source) return res.status(409).json({ error: { code: 'missing-source', message: `Plugin "${id}" has no recorded install source — cannot upgrade. Reinstall via 'od plugin install --source <...>' to set one.`, data: { id } } });
      } else {
        source = typeof body.source === 'string' ? body.source : '';
        if (!source) return res.status(400).json({ error: 'source is required' });
        const looksAbsolute = source.startsWith('/') || source.startsWith('./') || source.startsWith('~');
        const looksGithub = source.startsWith('github:');
        const looksHttps = /^https:\/\//i.test(source);
        if (!looksAbsolute && !looksGithub && !looksHttps) {
          const { resolvePluginInMarketplaces } = await import('./plugins/marketplaces.js');
          let lookupName = source;
          const lockfile = await readPluginLockfile(PLUGIN_LOCKFILE_PATH);
          const locked = lockfile.plugins[source];
          if (locked?.version && !source.includes('@')) lookupName = `${source}@${locked.version}`;
          const resolved = resolvePluginInMarketplaces(db, lookupName);
          if (!resolved) return res.status(404).json({ error: { code: 'plugin-not-found', message: `No marketplace plugin named "${source}". Add a marketplace via 'od marketplace add <url>' or pass a github: / https:// / local source.`, data: { name: source } } });
          marketplaceResolution = resolved;
          source = resolved.source;
        }
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
      const writeEvent = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (mode === 'upgrade') writeEvent('progress', { kind: 'progress', phase: 'resolving', message: `Upgrading ${id} from ${source} (policy=${body.policy === 'pinned' ? 'pinned' : 'latest'})` });
      // A fresh scoped install is stamped Personal to the exact verified
      // Workspace/member. Replacement is checked before any existing bytes
      // are removed, so another member cannot overwrite a same-id Personal
      // plugin. Headerless local/CLI installs remain unbound and available on
      // that compatibility lane, but explicit Workspaces quarantine them.
      try {
        const basePlugin = mode === 'upgrade' ? getInstalledPlugin(db, id) : null;
        for await (const ev of installPlugin(db, {
          source,
          roots: PLUGIN_REGISTRY_ROOTS,
          ...(mode === 'upgrade' ? { eventKind: 'upgraded' } : {}),
          sourceMarketplaceId: marketplaceResolution?.marketplaceId ?? basePlugin?.sourceMarketplaceId,
          sourceMarketplaceEntryName: marketplaceResolution?.pluginName ?? basePlugin?.sourceMarketplaceEntryName,
          sourceMarketplaceEntryVersion: marketplaceResolution?.pluginVersion ?? basePlugin?.sourceMarketplaceEntryVersion,
          marketplaceTrust: marketplaceResolution?.marketplaceTrust ?? basePlugin?.marketplaceTrust,
          resolvedSource: marketplaceResolution?.source
            ?? (basePlugin?.resolvedSource ? rewriteLegacyUpstreamPluginSource(basePlugin.resolvedSource) : undefined),
          resolvedRef: marketplaceResolution?.ref ?? basePlugin?.resolvedRef,
          manifestDigest: marketplaceResolution?.manifestDigest ?? basePlugin?.manifestDigest,
          archiveIntegrity: marketplaceResolution?.archiveIntegrity ?? basePlugin?.archiveIntegrity,
          lockfilePath: PLUGIN_LOCKFILE_PATH,
          allowReplacePlugin: (pluginId) =>
            allowScopedPluginReplace(installWorkspaceContext, pluginId),
        })) {
          writeEvent(ev.kind, ev);
          if (ev.kind === 'success' && mode === 'install' && installWorkspaceContext && ev.plugin?.id) {
            ensureWorkspaceResource(db, 'plugin', installWorkspaceContext.workspaceId, ev.plugin.id, {
              visibility: 'personal',
              resourceState: 'active',
              createdByWorkspaceMemberId: installWorkspaceContext.workspaceMemberId,
              updatedByWorkspaceMemberId: installWorkspaceContext.workspaceMemberId,
            });
          }
          if (ev.kind === 'success' || ev.kind === 'error') break;
        }
      } catch (err) {
        writeEvent('error', { kind: 'error', message: String(err), warnings: [] });
      } finally {
        res.end();
      }
    },
    handleShareProject: async (req, res, sourcePlugin) => {
      if (multiUser) {
        return sendApiError(res, 404, 'OFFICIAL_SERVICE_DISABLED', 'GitHub publishing and OpenDesign contribution flows are disabled on this self-hosted deployment');
      }
      try {
        if (!USER_PLUGIN_SOURCE_KINDS.has(sourcePlugin.sourceKind)) return res.status(409).json({ ok: false, code: 'plugin-not-shareable', message: 'Only user-installed plugins can start a share project.' });
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const action = normalizePluginShareAction(body.action);
        if (!action) return sendApiError(res, 400, 'BAD_REQUEST', 'action must be publish-github or contribute-open-design');
        const createWorkspace = await authorizeCreatedProjectWorkspace(
          req,
          fetchProjectCreationWorkspaceDirectory,
        );
        if (!createWorkspace.ok) {
          return sendCreatedProjectWorkspaceError(res, createWorkspace);
        }
        const actionPluginId = PLUGIN_SHARE_ACTION_PLUGIN_IDS[action];
        const actionPlugin = getInstalledPlugin(db, actionPluginId);
        if (!actionPlugin) return res.status(409).json({ ok: false, code: 'share-action-plugin-missing', message: `The bundled action plugin "${actionPluginId}" is not installed. Restart the daemon so bundled plugins are registered.` });
        const now = Date.now(); const id = randomId(); const cid = randomId(); const sourceSlug = githubRepoNameFromPluginName(sourcePlugin.id); const stagedPath = `plugin-source/${sourceSlug}`; const prompt = renderPluginSharePrompt({ action, sourcePlugin, stagedPath }); const metadata = { kind: 'prototype' }; const projectRoot = await ensureProject(PROJECTS_DIR, id, metadata, { actor: null }); await copyPluginFolderForProjectContext(sourcePlugin.fsPath, path.join(projectRoot, 'plugin-source', sourceSlug));
        insertProject(db, { id, name: `${PLUGIN_SHARE_ACTION_LABELS[action]}: ${sourcePlugin.title || sourcePlugin.id}`, skillId: null, designSystemId: null, pendingPrompt: prompt, metadata, createdAt: now, updatedAt: now });
        insertConversation(db, { id: cid, projectId: id, title: null, createdAt: now, updatedAt: now });
        // The share task IS a chat project — it opens with a seeded prompt the
        // user immediately runs. `createPluginShareProject` (apps/web) mints no
        // workspace headers at all, so this was permanently unbound, not merely
        // racy: the very first turn 403s on the workspace gate.
        bindCreatedProjectToWorkspace(
          (input) => ensureWorkspaceProject(db, input),
          createWorkspace.context,
          id,
          now,
        );
        const registry = await loadPluginRegistryView(
          createWorkspace.context
            ? {
                workspaceId: createWorkspace.context.workspaceId,
                workspaceMemberId: createWorkspace.context.workspaceMemberId,
              }
            : {},
        );
        const connectorProbe = buildConnectorProbe();
        const resolved = resolvePluginSnapshot({ db, body: { pluginId: actionPluginId, pluginInputs: { source_plugin_id: sourcePlugin.id, source_plugin_title: sourcePlugin.title || sourcePlugin.id, source_plugin_version: sourcePlugin.version, source_plugin_path: sourcePlugin.fsPath, plugin_context_path: stagedPath }, locale: typeof body.locale === 'string' ? body.locale : undefined }, projectId: id, conversationId: cid, registry, connectorProbe });
        if (resolved && !resolved.ok) return res.status(resolved.status).json(resolved.body);
        const project = getProject(db, id); if (!project) return sendApiError(res, 500, 'INTERNAL_ERROR', 'created project could not be loaded');
        res.json({ ok: true, project, conversationId: cid, ...(resolved?.ok ? { appliedPluginSnapshotId: resolved.snapshotId } : {}), actionPluginId, sourcePluginId: sourcePlugin.id, stagedPath, prompt, message: `Created a ${PLUGIN_SHARE_ACTION_LABELS[action]} task for ${sourcePlugin.title || sourcePlugin.id}.` });
      } catch (err) { res.status(400).json({ ok: false, message: String(err?.message || err) }); }
    },
    handlePluginTrust: async (req, res, plugin) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {}; const action = body.action === 'revoke' ? 'revoke' : 'grant';
        const { validateCapabilityList, grantCapabilities, revokeCapabilities } = await import('./plugins/trust.js');
        const { accepted, rejected } = validateCapabilityList(body.capabilities);
        if (rejected.length > 0) return res.status(400).json({ error: { code: 'invalid-capability', message: `Capability validation failed: ${rejected.map((r) => r.capability).join(', ')}`, data: { rejected } } });
        if (accepted.length === 0) return res.status(400).json({ error: { code: 'no-capabilities', message: 'capabilities[] is required and must contain at least one entry' } });
        const next = action === 'revoke' ? revokeCapabilities({ db, pluginId: req.params.id, capabilities: accepted }) : grantCapabilities({ db, pluginId: req.params.id, capabilities: accepted });
        const updated = getInstalledPlugin(db, req.params.id);
        try { const { recordPluginEvent } = await import('./plugins/events.js'); recordPluginEvent({ kind: 'plugin.trust-changed', pluginId: req.params.id, details: { action, capabilities: accepted, total: next.length } }); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ }
        res.status(action === 'grant' ? 201 : 200).json({ ok: true, id: req.params.id, action, capabilitiesGranted: next, plugin: updated });
      } catch (err) { res.status(500).json({ error: String(err) }); }
    },
    handlePluginStats: async (res, scopedInstalled, scopedSnapshotRows) => {
      try { const { pluginInventoryStats, snapshotInventoryStats } = await import('./plugins/stats.js'); const installed = scopedInstalled ?? listInstalledPlugins(db); const inventoryRows = scopedSnapshotRows ?? db.prepare(`SELECT status, project_id, run_id, applied_at FROM applied_plugin_snapshots`).all(); res.json({ plugins: pluginInventoryStats(installed), snapshots: snapshotInventoryStats(inventoryRows), generatedAt: Date.now() }); } catch (err) { res.status(500).json({ error: String(err) }); }
    },
    handleAppliedPluginExport: async (req, res) => {
      try { const body = req.body && typeof req.body === 'object' ? req.body : {}; const target = body.target === 'od' || body.target === 'claude-plugin' || body.target === 'agent-skill' ? body.target : null; if (!target) return res.status(400).json({ error: 'target must be one of: od, claude-plugin, agent-skill' }); const outDir = typeof body.outDir === 'string' && body.outDir.length > 0 ? body.outDir : null; if (!outDir) return res.status(400).json({ error: 'outDir is required' }); const { exportPlugin, ExportError } = await import('./plugins/export.js'); try { const result = await exportPlugin({ db, target, outDir, ...(typeof body.snapshotId === 'string' ? { snapshotId: body.snapshotId } : {}), ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}) }); res.json({ ok: true, ...result }); } catch (err) { if (err instanceof ExportError) return res.status(404).json({ error: err.message }); throw err; } } catch (err) { res.status(500).json({ error: String(err) }); }
    },
    handleProjectInstallFolder: async (req, res) => {
      try { const project = getProject(db, req.params.id); if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); const projectBinding = getWorkspaceProjectByProjectId(db, req.params.id); if (!projectBinding?.workspaceId || !projectBinding.createdByWorkspaceMemberId) return sendApiError(res, 409, 'WORKSPACE_PROJECT_UNBOUND', 'project must have an exact workspace owner before installing a plugin'); const installScope = { workspaceId: String(projectBinding.workspaceId), workspaceMemberId: String(projectBinding.createdByWorkspaceMemberId) }; const body = req.body && typeof req.body === 'object' ? req.body : {}; const relativePath = normalizeProjectPluginFolderPath(body.path); const projectRoot = resolveProjectDir(PROJECTS_DIR, req.params.id, project.metadata, { actor: projectActorForRequest(req) }); const folder = await resolveProjectChildDirectory(projectRoot, relativePath); const warnings = []; const log = []; let plugin = null; let message = 'Install finished.'; for await (const ev of installPlugin(db, { source: folder, roots: PLUGIN_REGISTRY_ROOTS, allowReplacePlugin: (pluginId) => allowScopedPluginReplace(installScope, pluginId) })) { if (ev.message) log.push(ev.message); if (Array.isArray(ev.warnings)) warnings.splice(0, warnings.length, ...ev.warnings); if (ev.kind === 'success') { plugin = ev.plugin; ensureWorkspaceResource(db, 'plugin', installScope.workspaceId, ev.plugin.id, { visibility: 'personal', resourceState: 'active', createdByWorkspaceMemberId: installScope.workspaceMemberId, updatedByWorkspaceMemberId: installScope.workspaceMemberId }); message = `Installed ${ev.plugin.title}.`; break; } if (ev.kind === 'error') { message = ev.message; break; } } res.status(plugin ? 200 : 400).json({ ok: Boolean(plugin), plugin, warnings, message, log }); } catch (err) { const code = err && err.code; const status = code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 400; sendApiError(res, status, status === 404 ? 'PLUGIN_FOLDER_NOT_FOUND' : 'BAD_REQUEST', String(err?.message || err)); }
    },
    handleProjectPluginCli: async (req, res, action) => {
      if (multiUser) {
        return sendApiError(res, 404, 'OFFICIAL_SERVICE_DISABLED', 'GitHub publishing and OpenDesign contribution flows are disabled on this self-hosted deployment');
      }
      try { const project = getProject(db, req.params.id); if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); const body = req.body && typeof req.body === 'object' ? req.body : {}; const relativePath = normalizeProjectPluginFolderPath(body.path); const projectRoot = resolveProjectDir(PROJECTS_DIR, req.params.id, project.metadata, { actor: projectActorForRequest(req) }); const folder = await resolveProjectChildDirectory(projectRoot, relativePath); const subcommand = action === 'publish-github' ? 'publish-repo' : 'open-design-pr'; const timeout = action === 'publish-github' ? 240_000 : 300_000; const result = await execCommandViaLoginShell(OD_NODE_BIN, [OD_BIN, 'plugin', subcommand, folder, '--json'], { timeout }); const payload = result.stdout ? JSON.parse(result.stdout) : null; if (!result.ok || !payload?.ok) return res.status(500).json({ ok: false, code: payload?.error?.label || (action === 'publish-github' ? 'publish-repo-failed' : 'open-design-pr-failed'), message: payload?.error?.stderr || payload?.error?.stdout || (action === 'publish-github' ? 'GitHub repo publish failed.' : 'OpenDesign PR creation failed.'), log: payload?.steps?.map((step) => step.stderr || step.stdout || step.command).filter(Boolean) ?? [result.stderr || result.stdout || `${subcommand} failed`] }); res.json({ ok: true, message: action === 'publish-github' ? (payload.repoUrl ? `Published plugin to ${payload.repoUrl}.` : 'Published plugin to GitHub.') : (payload.prUrl ? `Opened OpenDesign PR flow at ${payload.prUrl}.` : 'Opened OpenDesign PR flow.'), ...(payload.repoUrl ? { url: payload.repoUrl } : {}), ...(payload.prUrl ? { url: payload.prUrl } : {}), log: payload.steps?.map((step) => step.stderr || step.stdout || step.command).filter(Boolean) ?? [] }); } catch (err) { res.status(400).json({ ok: false, message: String(err?.message || err), log: [] }); }
    },
    handleCandidateDraft: async (req, res) => {
      if (!isLocalSameOrigin(req, resolvedPort)) return res.status(403).json({ error: 'cross-origin request rejected' });
      try { const project = getProject(db, req.params.id); if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); const projectRoot = resolveProjectDir(PROJECTS_DIR, req.params.id, project.metadata, { actor: projectActorForRequest(req) }); const result = await generateSkillPluginDraft(db, projectRoot, req.params.id, req.params.candidateId); if (!result) return sendApiError(res, 404, 'NOT_FOUND', 'plugin candidate not found'); res.status(result.ok ? 200 : 422).json(result); } catch (err) { res.status(400).json({ ok: false, message: String(err?.message || err) }); }
    },
    handleCandidateShareTask: async (req, res) => {
      if (multiUser) {
        return sendApiError(res, 404, 'OFFICIAL_SERVICE_DISABLED', 'GitHub publishing and OpenDesign contribution flows are disabled on this self-hosted deployment');
      }
      if (!isLocalSameOrigin(req, resolvedPort)) return res.status(403).json({ error: 'cross-origin request rejected' });
      try { const project = getProject(db, req.params.id); if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); const body = req.body && typeof req.body === 'object' ? req.body : {}; const action = body.action === 'publish-github' || body.action === 'contribute-open-design' ? body.action : null; if (!action) return sendApiError(res, 400, 'BAD_REQUEST', 'plugin share action is required'); const projectRoot = resolveProjectDir(PROJECTS_DIR, req.params.id, project.metadata, { actor: projectActorForRequest(req) }); const draft = await generateSkillPluginDraft(db, projectRoot, req.params.id, req.params.candidateId); if (!draft) return sendApiError(res, 404, 'NOT_FOUND', 'plugin candidate not found'); if (!draft.validation.ok) return res.status(422).json({ ok: false, code: 'plugin-draft-invalid', message: 'Generated plugin draft is invalid.', draft }); const task = pluginShareTaskStore.createAndStart(req.params.id, { action, path: draft.draftPath }, draft.folder); res.status(202).json({ taskId: task.id, action, path: draft.draftPath, status: task.status, startedAt: task.startedAt, draft }); } catch (err) { res.status(400).json({ ok: false, message: String(err?.message || err) }); }
    },
    handleProjectShareTask: async (req, res) => {
      if (multiUser) {
        return sendApiError(res, 404, 'OFFICIAL_SERVICE_DISABLED', 'GitHub publishing and OpenDesign contribution flows are disabled on this self-hosted deployment');
      }
      if (!isLocalSameOrigin(req, resolvedPort)) return res.status(403).json({ error: 'cross-origin request rejected' });
      try { const project = getProject(db, req.params.id); if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); const body = req.body && typeof req.body === 'object' ? req.body : {}; const action: PluginShareAction | null = body.action === 'publish-github' || body.action === 'contribute-open-design' ? body.action : null; if (!action) return sendApiError(res, 400, 'BAD_REQUEST', 'plugin share action is required'); const relativePath = normalizeProjectPluginFolderPath(body.path); const projectRoot = resolveProjectDir(PROJECTS_DIR, req.params.id, project.metadata, { actor: projectActorForRequest(req) }); const folder = await resolveProjectChildDirectory(projectRoot, relativePath); const task = pluginShareTaskStore.createAndStart(req.params.id, { action, path: relativePath }, folder); res.status(202).json({ taskId: task.id, action, path: relativePath, status: task.status, startedAt: task.startedAt }); } catch (err) { const code = err && err.code; const status = code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 400; sendApiError(res, status, status === 404 ? 'PLUGIN_FOLDER_NOT_FOUND' : 'BAD_REQUEST', String(err?.message || err)); }
    },
  };

  // Plan §3.A1: shared helper used by every endpoint that has to resolve
  // plugin context against the live registry. Skills + design systems are
  // walked from disk; craft is empty in v1; atoms come from the
  // first-party catalog. Project-scoped overrides arrive in Phase 4.
  async function loadPluginRegistryView(options: {
    workspaceId?: string | null;
    workspaceMemberId?: string | null;
  } = {}) {
    const [skills, designSystems] = await Promise.all([
      listAllSkills(options),
      listAllDesignSystems(
        options.workspaceId !== undefined
          ? {
              workspaceId: options.workspaceId,
              workspaceMemberId: options.workspaceMemberId ?? null,
            }
          : {},
      ),
    ]);
    // Spec §23.3.3: surface the bundled scenario plugins so apply()
    // can fall back to the matching scenario's pipeline when the
    // consumer plugin omits od.pipeline. Each scenario carries a
    // `taskKind` that picks the match.
    const scenarios = collectBundledScenarios();
    return {
      skills: skills.map((s) => ({ id: s.id, title: s.name, description: s.description })),
      designSystems: designSystems.map((d) => ({ id: d.id, title: d.title })),
      craft: [],
      atoms: FIRST_PARTY_ATOMS.map((a) => ({ id: a.id, label: a.label })),
      scenarios,
    };
  }

  // Pure read off `installed_plugins`: rows whose source_kind='bundled'
  // AND od.kind='scenario' AND od.pipeline is non-empty become entries
  // the apply path can fall back to. Scenario plugins from third-party
  // sources are intentionally NOT trusted as defaults — the bundled
  // boot walker (apps/daemon/src/plugins/bundled.ts) is the only writer
  // of source_kind='bundled', so this function never grants the
  // privilege to user-installed scenarios.
  //
  // Plan §3.O1 / §C-stage of plugin-driven-flow-plan: more than one
  // bundled scenario may share a `taskKind` (e.g. `od-media-generation`
  // also claims `new-generation` so the kind → scenario map can route
  // image / video / audio projects to it). The pipeline-fallback
  // resolver expects ONE scenario per taskKind, so this function
  // dedupes and prefers the canonical id `od-<taskKind>` as the
  // pipeline-fallback winner. Non-canonical scenarios still install
  // and run through their explicit pluginId path; they just don't get
  // to hijack a consumer plugin that omitted `od.pipeline`.
  function collectBundledScenarios() {
    type ScenarioEntry = {
      id: string;
      taskKind: 'new-generation' | 'figma-migration' | 'code-migration' | 'tune-collab';
      pipeline: NonNullable<NonNullable<import('@open-design/contracts').PluginManifest['od']>['pipeline']>;
    };
    const byTaskKind = new Map<ScenarioEntry['taskKind'], ScenarioEntry>();
    try {
      const all = listInstalledPlugins(db);
      for (const row of all) {
        if (row.sourceKind !== 'bundled') continue;
        const od = row.manifest.od;
        if (!od || od.kind !== 'scenario') continue;
        if (!od.pipeline || !Array.isArray(od.pipeline.stages) || od.pipeline.stages.length === 0) continue;
        const taskKind = (od.taskKind ?? 'new-generation') as ScenarioEntry['taskKind'];
        if (taskKind !== 'new-generation' && taskKind !== 'figma-migration' &&
            taskKind !== 'code-migration' && taskKind !== 'tune-collab') continue;
        const entry: ScenarioEntry = { id: row.id, taskKind, pipeline: od.pipeline };
        const existing = byTaskKind.get(taskKind);
        if (!existing || entry.id === `od-${taskKind}`) {
          byTaskKind.set(taskKind, entry);
        }
      }
    } catch {
      // On a fresh install the table may not exist yet; surface no
      // scenarios rather than crash the apply path.
      return [];
    }
    return Array.from(byTaskKind.values());
  }

  const readWorkspaceTeamPlugin = async (
    workspaceId: string,
    pluginId: string,
  ) => {
    const marker = await readTeamResourceMaterialization(
      PLUGIN_REGISTRY_ROOTS.userPluginsRoot,
      workspaceId,
      pluginId,
      pluginId,
    );
    if (!marker) return null;
    if (!workspaceTeamPluginBindingAllowsRead(db, workspaceId, pluginId)) {
      return null;
    }
    // Upgrade compatibility: materializations created before Team plugins
    // joined `workspace_resources` remain readable, but the first exact-scope
    // read adopts them so hub SSE/reconnect/poll retractions can tombstone
    // them from then on. Never takes over a Personal or other-Workspace row.
    const teamBindingResourceId = workspaceTeamPluginBindingResourceId(
      workspaceId,
      pluginId,
    );
    const existingBinding = getWorkspaceResourceByResourceId(
      db,
      'plugin',
      teamBindingResourceId,
    );
    if (!existingBinding) {
      ensureWorkspaceResource(
        db,
        'plugin',
        workspaceId,
        teamBindingResourceId,
        {
          visibility: 'team',
          resourceState: 'active',
          resourceHubResourceId: marker.hubResourceId,
        },
      );
    }
    return resolveWorkspaceTeamPluginWithBindingGate({
      bindingAllowsRead: () =>
        workspaceTeamPluginBindingAllowsRead(db, workspaceId, pluginId),
      resolve: async () => {
        const resolved = await resolvePluginFolder({
          folder: teamResourceMaterializationDir(
            PLUGIN_REGISTRY_ROOTS.userPluginsRoot,
            workspaceId,
            pluginId,
            pluginId,
          ),
          folderId: pluginId,
          sourceKind: 'user',
          source: marker.sourceKey,
        });
        return resolved.ok ? resolved.record : null;
      },
    });
  };
  const listWorkspacePlugins = async (
    dbHandle,
    workspaceId?: string | null,
    workspaceMemberId?: string | null,
  ) => {
    const personal = listInstalledPlugins(dbHandle, workspaceId, workspaceMemberId);
    const exactWorkspaceId = workspaceId?.trim();
    if (!exactWorkspaceId) return personal;
    const workspaceRoot = teamResourceWorkspaceRoot(
      PLUGIN_REGISTRY_ROOTS.userPluginsRoot,
      exactWorkspaceId,
    );
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(workspaceRoot, { withFileTypes: true });
    } catch {
      return personal;
    }
    const team = (
      await Promise.all(
        entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => readWorkspaceTeamPlugin(exactWorkspaceId, entry.name)),
      )
    ).filter((plugin): plugin is NonNullable<typeof plugin> => plugin != null);
    const teamIds = new Set(team.map((plugin) => plugin.id));
    return [...team, ...personal.filter((plugin) => !teamIds.has(plugin.id))];
  };
  const getWorkspacePluginForRequest = async (
    dbHandle,
    id: string,
    workspaceId: string | null,
    workspaceMemberId?: string | null,
  ) => {
    const exactWorkspaceId = workspaceId?.trim();
    if (exactWorkspaceId) {
      const team = await readWorkspaceTeamPlugin(exactWorkspaceId, id);
      if (team) return team;
    }
    return listInstalledPlugins(dbHandle, workspaceId, workspaceMemberId).find(
      (plugin) => plugin.id === id,
    ) ?? null;
  };
  const getLocalPluginBySource = async (
    dbHandle,
    id: string,
    source: string,
  ) => resolveLocalPluginBySource({
    db: dbHandle,
    id,
    source,
    userPluginsRoot: PLUGIN_REGISTRY_ROOTS.userPluginsRoot,
  });

  registerPluginRoutes(app, {
    db,
    authorizeProjectRequest,
    teamResources: collab.teamResources,
    paths: { PROJECTS_DIR, PLUGIN_REGISTRY_ROOTS, PLUGIN_LOCKFILE_PATH },
    ids: idDeps,
    projectStore: projectStoreDeps,
    conversations: conversationDeps,
    fetchProjectCreationWorkspaceDirectory,
    verifyWorkspaceReadAuthority,
    verifyWorkspaceRequestAuthority,
    workspaceResources: {
      getWorkspaceResource,
      getWorkspaceResourceByResourceId,
      workspaceTeamPluginBindingAllowsRead,
      getWorkspaceProjectByProjectId,
    },
    plugins: {
      listInstalledPlugins: listWorkspacePlugins,
      getInstalledPlugin,
      getWorkspacePlugin: getWorkspacePluginForRequest,
      getLocalPluginBySource,
      installPlugin,
      isSafePluginId,
      uninstallPlugin,
      installFromLocalFolder,
      applyPlugin,
      doctorPlugin,
      getSnapshot,
      pruneExpiredSnapshots,
      readPluginLockfile,
      resolvePluginSnapshot,
      MissingInputError,
      pluginPromptBlock,
      listSkillPluginCandidates,
      dismissSkillPluginCandidate,
      generateSkillPluginDraft,
      FIRST_PARTY_ATOMS,
    },
    helpers: pluginRouteHelpers,
  });
  registerAtomRoutes(app, {
    db,
    resources: { FIRST_PARTY_ATOMS },
  });
  registerPluginMarketplaceRoutes(app, {
    db,
    bundledMarketplaceEntries,
    createMarketplaceFetcher,
    marketplaceRegistryIdFromUrl,
  });
  registerPluginAssetRoutes(app, {
    db,
    verifyWorkspaceRequestAuthority,
    getWorkspacePlugin: getWorkspacePluginForRequest,
    pluginAssetCache,
    AssetCacheError,
    assetCacheRewriteUrl,
    isCacheableExternalUrl,
    assembleExample,
  });

  registerPluginRunRoutes(app, {
    db,
    design,
    authorizeProjectRequest,
  });

  registerProjectPluginRoutes(app, {
    db,
    authorizeProjectRequest,
    paths: { PROJECTS_DIR, PLUGIN_REGISTRY_ROOTS, PLUGIN_LOCKFILE_PATH },
    ids: idDeps,
    projectStore: projectStoreDeps,
    conversations: conversationDeps,
    plugins: {
      listInstalledPlugins,
      getInstalledPlugin,
      installPlugin,
      isSafePluginId,
      uninstallPlugin,
      installFromLocalFolder,
      applyPlugin,
      doctorPlugin,
      getSnapshot,
      pruneExpiredSnapshots,
      readPluginLockfile,
      resolvePluginSnapshot,
      MissingInputError,
      pluginPromptBlock,
      listSkillPluginCandidates,
      dismissSkillPluginCandidate,
      generateSkillPluginDraft,
      FIRST_PARTY_ATOMS,
    },
    helpers: pluginRouteHelpers,
  });
  registerProjectUploadRoutes(app, {
    db,
    http: httpDeps,
    uploads: uploadDeps,
    node: nodeDeps,
    paths: { PROJECTS_DIR },
    projectStore: projectStoreDeps,
    runActorForRequest: (req) => projectActorForRequest(req),
    authorizeProjectRequest,
    authorizeProjectToolRequest,
    projectFiles: projectFileDeps,
    verifyWorkspaceRequestAuthority,
  });

  /**
   * The run actor's fresh Workspace memberships, read at most once per caller
   * and only when asked. No actor means nothing can be verified.
   */
  const runActorMembershipReader = (runActor: RunActor | null | undefined) => {
    let pending: Promise<readonly RunActorWorkspaceMembership[]> | null = null;
    return (): Promise<readonly RunActorWorkspaceMembership[]> => {
      pending ??= runActor
        ? freshNativeActorDirectory(runActor).then((directory) => directory.items)
        : Promise.reject(new NativeWorkspaceAuthorityError('FORBIDDEN', 403));
      return pending;
    };
  };
  /**
   * A1: the staged catalogue scope a run may read with. A multi-user project's
   * persisted `localCatalogScopes` entry is client provenance, so it is read
   * only after `verifyStagedCatalogScopeForRun` checked it against the run
   * actor. `undefined` = single-user: the persisted value is read as before.
   */
  const verifiedRunStagedCatalogScope = async (
    staged: unknown,
    workspaceBinding: SkillCatalogWorkspaceBinding | null | undefined,
    readActorMemberships: () => Promise<readonly RunActorWorkspaceMembership[]>,
  ): Promise<SkillCatalogScope | null | undefined> => multiUser
    ? await verifyStagedCatalogScopeForRun({ staged, workspaceBinding, readActorMemberships })
    : undefined;
  /**
   * The design-system catalogue partition one project's run resolves from.
   * Shared by the system-prompt composer and the design-system pull tool so a
   * design system the tool serves is exactly one the run's prompt could see.
   */
  const runDesignSystemCatalog = async ({
    metadata,
    workspaceBinding,
    readActorMemberships,
  }: {
    metadata: ProjectMetadata | null | undefined;
    workspaceBinding: SkillCatalogWorkspaceBinding | null | undefined;
    readActorMemberships: () => Promise<readonly RunActorWorkspaceMembership[]>;
  }) => {
    const projectWorkspaceId =
      typeof workspaceBinding?.workspaceId === 'string'
        ? workspaceBinding.workspaceId.trim()
        : '';
    const projectCreatorMemberId =
      typeof workspaceBinding?.createdByWorkspaceMemberId === 'string'
        ? workspaceBinding.createdByWorkspaceMemberId.trim()
        : '';
    const stagedDesignSystemScope = (
      metadata as { localCatalogScopes?: { designSystem?: unknown } } | null | undefined
    )?.localCatalogScopes?.designSystem;
    const localCatalogScope = (value) => {
      const workspaceId = typeof value?.workspaceId === 'string'
        ? value.workspaceId.trim()
        : '';
      const workspaceMemberId = typeof value?.workspaceMemberId === 'string'
        ? value.workspaceMemberId.trim()
        : '';
      return workspaceId && workspaceMemberId
        ? { workspaceId, workspaceMemberId }
        : null;
    };
    // Resource provenance is intentionally independent from project
    // attribution. A Home selection can be staged while Workspace identity is
    // transitioning; the daemon persists the local catalogue partition so
    // the first run reads the same local record without waiting for identity
    // discovery. On a multi-user daemon that partition must also belong to
    // the run actor (A1), otherwise it is replaced by the actor's own one.
    const verified = await verifiedRunStagedCatalogScope(
      stagedDesignSystemScope,
      workspaceBinding,
      readActorMemberships,
    );
    const designSystemCatalogScope = verified === undefined
      ? localCatalogScope(stagedDesignSystemScope)
      : verified;
    const designSystemWorkspaceId =
      designSystemCatalogScope?.workspaceId ?? projectWorkspaceId;
    const designSystemMemberId = designSystemCatalogScope
      ? designSystemCatalogScope.workspaceMemberId ?? ''
      : projectCreatorMemberId;
    const resourceBinding = (summary) => {
      if (!designSystemWorkspaceId || summary?.source === 'built-in') return null;
      const logicalResourceId =
        typeof summary?.id === 'string' ? summary.id.trim() : '';
      if (!logicalResourceId) return null;
      if (summary?.teamSynced === true) {
        const canonicalTeamBinding = getWorkspaceResource(
          db,
          'design_system',
          designSystemWorkspaceId,
          workspaceTeamDesignSystemBindingResourceId(
            designSystemWorkspaceId,
            logicalResourceId,
          ),
        );
        if (canonicalTeamBinding) return canonicalTeamBinding;
      }
      // Keep legacy rows readable while old local data converges to the
      // Workspace-qualified Team envelope id.
      return getWorkspaceResource(
        db,
        'design_system',
        designSystemWorkspaceId,
        logicalResourceId,
      ) ?? null;
    };
    const visible = (summary) => {
      if (summary?.source === 'built-in') return true;
      // A truly unbound local project is the legacy CLI/BYOK lane. Bound
      // projects must resolve resources from their persisted project scope;
      // shell/current Workspace state never participates.
      if (!designSystemWorkspaceId) return true;
      const binding = resourceBinding(summary);
      if (
        !binding
        || binding.resourceState === 'deleted'
      ) {
        return false;
      }
      if (binding.visibility === 'team') return true;
      return binding.visibility === 'personal'
        && Boolean(designSystemMemberId)
        && binding.createdByWorkspaceMemberId?.trim() === designSystemMemberId;
    };
    return {
      workspaceId: designSystemWorkspaceId,
      memberId: designSystemMemberId,
      listOptions: designSystemWorkspaceId
        ? {
            workspaceId: designSystemWorkspaceId,
            workspaceMemberId: designSystemMemberId || null,
          }
        : {},
      resourceBinding,
      visible,
      userRootFor: (summary) => runDesignSystemUserRoot({
        canonicalRoot: USER_DESIGN_SYSTEMS_DIR,
        teamRoot: (workspaceId) => teamResourceWorkspaceRoot(USER_DESIGN_SYSTEMS_DIR, workspaceId),
        workspaceId: designSystemWorkspaceId,
        summary,
        bindingVisibility: resourceBinding(summary)?.visibility ?? null,
      }),
    };
  };

  // Prompt composition (#24b step 3): `runtimes/chat-run-prompt.ts`, type-
  // checked, over the roots and services below. `startChatRun` and the OD Next
  // bundle service compose the cache-stable head through the same function.
  const chatRunPrompt = createChatRunPromptComposer({
    db,
    // Document-first: the requirements text a run receives, read as the run's actor (their clone on a team daemon).
    loadRequirementsDocPrompt: async ({ project, actor, ref, draftTexts }) => {
      const resolved = await requirementsDocService.promptContext({ projectId: project.id, metadata: project.metadata ?? null, actor, workspace: null }, ref, { draftTexts });
      return resolved ? resolved.prompt : null;
    },
    runtimeDataDir: RUNTIME_DATA_DIR,
    projectsDir: PROJECTS_DIR,
    projectRoot: PROJECT_ROOT,
    designSystemsDir: DESIGN_SYSTEMS_DIR,
    craftDir: CRAFT_DIR,
    bundledPluginsDir: BUNDLED_PLUGINS_DIR,
    critiqueCfg,
    multiUser,
    memoryDataDirForRunActor,
    ensureUserDesignSystemWorkspaceProject,
    isProjectUsableDesignSystem,
    listAllDesignSystems,
    listAllSkillLikeEntries,
    readAvailableDesignSystem,
    readDesignSystemWorkspaceTextFile,
    mediaCredentialsForRun,
    isolationPreflightReport: () => isolationPreflightReport,
    getLocalPluginBySource,
    runActorMembershipReader,
    verifiedRunStagedCatalogScope,
    runDesignSystemCatalog,
    emitRunDiagnostic: (run, data) => design.runs.emit(run, 'diagnostic', data),
    gitlabReadPromptFor,
  });
  const { composeDaemonSystemPrompt } = chatRunPrompt;

  const prepareOdNextInitialPromptBundle = createOdNextInitialPromptBundleService({
    db,
    projectsDir: PROJECTS_DIR,
    runtimeDataDir: RUNTIME_DATA_DIR,
    daemonUrl,
    sandboxEnabled: SANDBOX_RUNTIME.enabled,
    getAgentDef,
    createAgentRuntimeToolPrompt,
    composeDaemonSystemPrompt,
    gitlabReadPrompt: ({ actor, projectId, streamFormat, userText }) => gitlabReadPromptFor({
      actor: (actor as RunActor | null) ?? null,
      runId: null,
      projectId,
      streamFormat,
      userText,
    }),
  });
  // Plan §3.I1 / §3.D / spec §10.1: fire the pipeline schedule on a
  // run's SSE stream. Synchronous first emit (the first
  // pipeline_stage_started event lands before the agent process
  // starts) + async tail. Stage D wires the atom-worker registry as
  // the default stage runner; set OD_PIPELINE_RUNNER=stub to fall
  // back to the canned v1 stub for diagnostic bisection or replay
  // of pre-Stage-D runs. Errors are swallowed (logged) so a bad
  // pipeline never blocks the agent run.
  const firePipelineForRun = (args) => {
    const { run, snapshot, runs, db: dbHandle } = args;
    if (!snapshot?.pipeline?.stages?.length) return;
    const env = { maxIterations: readPluginEnvKnobs().maxDevloopIterations };
    const emitPipeline = (evt) => {
      try { runs.emit(run, evt.kind, evt); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched *//* ignore */}
    };
    const projectIdForRun = run.projectId
      ?? snapshot.resolvedContext?.items?.[0]?.id
      ?? 'project-unknown';
    const runnerMode = process.env.OD_PIPELINE_RUNNER === 'stub'
      ? 'stub'
      : 'registry';
    let runStage;
    if (runnerMode === 'stub') {
      runStage = ({ iteration }) => ({
        signals: {
          'critique.score':  iteration >= 0 ? 4 : 0,
          'preview.ok':      true,
          'user.confirmed':  true,
        },
      });
    } else {
      registerBuiltInAtomWorkers();
      runStage = async ({ stage, iteration, snapshot: stageSnapshot }) => {
        const outcome = await runStageWithRegistry({
          db:             dbHandle,
          runId:          run.id,
          projectId:      projectIdForRun,
          conversationId: run.conversationId ?? null,
          stage,
          iteration,
          snapshot:       stageSnapshot,
          runEvents:      run.events,
        });
        return {
          signals:         outcome.signals,
          critiqueSummary: outcome.critiqueSummary,
          tokensUsed:      outcome.tokensUsed,
        };
      };
    }
    const pipelineDone = runPipelineForRun({
      db: dbHandle,
      runId:           run.id,
      projectId:       projectIdForRun,
      conversationId:  run.conversationId ?? null,
      snapshot,
      pipeline:        snapshot.pipeline,
      env,
      runStage,
      emitPipeline,
    }).catch((err) => {
      try {
        runs.emit(run, 'pipeline_stage_failed', {
          runId:      run.id,
          snapshotId: snapshot.snapshotId,
          message:    String(err?.message ?? err),
        });
      } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ /* ignore */ }
    });
    void Promise.all([runs.wait(run), pipelineDone])
      .then(() => {
        const tokensUsed = scanRunEventsForUsageAnalytics(run.events, null, 0).total_tokens ?? null;
        if (tokensUsed === null) return;
        dbHandle.prepare(
          'UPDATE run_devloop_iterations SET tokens_used = ? WHERE run_id = ?',
        ).run(tokensUsed, run.id);
      })
      .catch((err) => {
        console.warn('[plugins] devloop tokens_used reconciliation failed', err);
      });
  };
  // Run start (#24b step 5): `runtimes/chat-run-start.ts`, type-checked. The
  // function keeps its name and signature; same-run retries call it recursively.
  const startChatRun = createChatRunStarter({
    PROJECT_ROOT,
    OD_BIN,
    OD_NODE_BIN,
    SKILLS_DIR,
    DESIGN_SYSTEMS_DIR,
    BUNDLED_PLUGINS_DIR,
    RUNTIME_DATA_DIR,
    CHAT_ARTIFACT_BLOBS,
    CHAT_ARTIFACT_QUOTA,
    CRITIQUE_ARTIFACTS_DIR,
    PROJECTS_DIR,
    activeChatAgentEventSinks,
    activeChatRunHandles,
    emitProjectEvent,
    critiqueCfg,
    runArtifactBaselines,
    critiqueWarnedAdapters,
    critiqueRunRegistry,
    createAgentRuntimeEnv,
    createAgentRuntimeToolPrompt,
    createOpenDesignToolEnv,
    createDaemonDataDirConfiguredAgentEnv,
    get desktopArtifactExporter() { return desktopArtifactExporter; },
    get inheritedEnvironment() { return inheritedEnvironment; },
    get odNextExecutionPreflightResolver() { return odNextExecutionPreflightResolver; },
    get odNextComplexProductionResolver() { return odNextComplexProductionResolver; },
    multiUser,
    get executionIsolation() { return executionIsolation; },
    get loginFileWriteBacks() { return loginFileWriteBacks; },
    memoryDataDirForRunActor,
    db,
    get daemonUrl() { return daemonUrl; },
    strategyWriteEvidence,
    codexThreadCleanupOwner,
    design,
    usageLedger,
    runPreferencesStore,
    internalRunCreation,
    runCredentials,
    mediaCredentialsForRun,
    usageAdminContact,
    acquireDesignRuntimeSourceAuthority,
    projectHistory,
    agentGitLabRead,
    gitlabClones,
    gitlabProjectRecord,
    gitlabOwnLine,
    generationScope,
    projectSpecService,
    projectFlowService,
    requirementsDocService,
    loadDesignTemplatePage,
    designConformance,
    awaitGitLabDesignSystemCatalogue,
    chatRunPrompt,
  });


  /**
   * F14g §5.3 — the "Combine with the agent" run: a real Run in a real
   * conversation on the GitLab project. `reserve` creates the Run (so its REAL
   * id keys the F13c scratch dir `runTmpDir(handle, run.id).host + '/tree'`)
   * and prepares the user's isolation subject with the CLONE as `projectDir`;
   * the resolve service materializes the tree, then `launch` starts it through
   * the one choke point with the REQUESTER's actor (K4), cwd = the scratch
   * tree, `run.resolve` set so the run-finish commit hook and the own-line
   * push return early; the harvest hook fires on the terminal. `abort` drops a
   * never-started reservation.
   */
  const reserveCombineRun = async (actor: RunActor, project: { id: string; metadata: Record<string, unknown> }, input: { sessionId: string; path: string; message: string; title: string; parentRunIds: string[] }): Promise<CombineRunReservation> => {
    const appConfig = await readAppConfig(RUNTIME_DATA_DIR);
    const agentId = await pickDaemonRunAgent(actor, null, appConfig, project.id);
    if (!agentId) throw Object.assign(new Error('no agent is configured to combine pages; choose one in Settings first'), { code: 'BAD_REQUEST', status: 409 });
    const now = Date.now();
    const conversationId = `resolve-conv-${randomUUID()}`;
    const assistantMessageId = `resolve-assistant-${randomUUID()}`;
    const projectRecord = getProject(db, project.id);
    const cloneRoot = gitlabClones.cloneRootFor(actor.hubUserId, project.id).root;
    const run = design.runs.create({
      projectId: project.id,
      conversationId,
      assistantMessageId,
      clientRequestId: `resolve-${input.sessionId}-${randomUUID()}`,
      agentId,
      projectMetadata: projectRecord?.metadata ?? null,
      sessionMode: 'design',
      mediaExecution: defaultMediaExecutionPolicy(),
      analyticsHints: { source: 'resolve' },
    });
    // The user's normal project subject (same mounts); only cwd differs (§5.3).
    const handle = await executionIsolation.prepare({ actor, projectId: project.id, projectDir: cloneRoot, projectKind: 'gitlab', extraRoots: [], reason: 'run' });
    const scratchRoot = path.join(executionIsolation.runTmpDir(handle, run.id).host, 'tree');
    run.resolve = { sessionId: input.sessionId, path: input.path, scratchRoot, cloneRoot };
    run.parentRunIds = input.parentRunIds;
    const modelPrefs = appConfig.agentModels?.[agentId] ?? {};
    const body = {
      agentId,
      projectId: project.id,
      conversationId,
      assistantMessageId,
      clientRequestId: run.clientRequestId,
      designSystemId: projectRecord?.designSystemId ?? null,
      model: modelPrefs.model ?? null,
      reasoning: modelPrefs.reasoning ?? null,
      serviceTier: modelPrefs.serviceTier ?? null,
      message: input.message,
      sessionMode: 'design',
    };
    const agentName = getAgentDef(agentId)?.name ?? agentId;
    return {
      runId: run.id,
      conversationId,
      scratchRoot,
      launch: async () => {
        insertConversation(db, { id: conversationId, projectId: project.id, title: input.title, createdAt: now, updatedAt: now });
        upsertMessage(db, conversationId, { id: `resolve-user-${run.id}`, role: 'user', content: input.message });
        upsertMessage(db, conversationId, { id: assistantMessageId, role: 'assistant', content: '', agentId, agentName, runId: run.id, runStatus: 'queued', startedAt: now });
        internalRunCreation.start(run, { body, requestAnalyticsContext: null }, () => startChatRun(body, run), actor);
        void design.runs.wait(run).then((final) => {
          const outcome = final.status === 'succeeded' ? 'succeeded' : final.status === 'canceled' || final.status === 'cancelled' ? 'cancelled' : 'failed';
          db.prepare(`UPDATE messages SET run_status = ?, ended_at = ? WHERE id = ?`).run(final.status, Date.now(), assistantMessageId);
          return gitlabResolve.harvest(run.id, outcome);
        }).catch((err) => { console.warn(`[gitlab-resolve] harvest of run ${run.id} failed: ${err instanceof Error ? err.message : String(err)}`); });
      },
      abort: async () => {
        design.runs.drop(run);
        await executionIsolation.release(handle, run.id).catch(() => undefined);
      },
    };
  };

  /**
   * H4 §3.4 — `POST /api/projects/:id/spec/update`: a real Run in the user's
   * conversation (or a new one) started through the one choke point with the
   * REQUESTER's actor. The conversation gets a short user row and a queued
   * assistant row; the web re-reads the conversation and reattaches to the run
   * the way it does for any run it did not start itself. `od-spec/draft.lock`
   * is taken right after the Run id exists and released by the run-end cleanup.
   */
  // Daemon-started runs that write into a conversation the request names (the
  // requirement-spec run, the page-states run): the same ownership rule as
  // sending a message — only the owner adds a turn; an ownerless conversation
  // becomes the requester's. Throws the route-shaped 403.
  const assertDaemonRunConversationOwner = (projectId: string, conversationId: string, actor: RunActor | null | undefined) => {
    if (!multiUser) return;
    const owner = conversationOwnership.ownerOf(projectId, conversationId);
    if (owner && owner.userId !== actor?.hubUserId) {
      throw Object.assign(new Error(`This conversation belongs to ${owner.name ?? 'another member'}; it is read-only for you. Fork it into your own conversation to continue.`), { code: 'CONVERSATION_NOT_OWNER', status: 403 });
    }
  };
  const claimDaemonRunConversation = (conversationId: string, actor: RunActor | null | undefined) => {
    if (multiUser && actor?.hubUserId) claimConversationOwner(db, conversationId, actor.hubUserId, actor.displayName ?? actor.username ?? null);
  };
  const daemonRunConversationOwnerFields = (actor: RunActor | null | undefined) => (
    multiUser && actor?.hubUserId ? { ownerUserId: actor.hubUserId, ownerName: actor.displayName ?? actor.username ?? null } : {}
  );
  /** The team run preference (project, then workspace layer) for a project. */
  const teamRunnerForProject = (projectId) => {
    const binding = getWorkspaceProjectByProjectId(db, projectId);
    const workspaceId = typeof binding?.workspaceId === 'string' && binding.workspaceId ? binding.workspaceId : null;
    return resolveRunPreferences(runPreferencesStore.teamLayers({ projectId, workspaceId })).runner.value;
  };
  /** The actor's personal default runner (hub user settings); null in single-user or unknown. */
  const personalRunnerForActor = async (actor) => {
    if (!multiUser || !actor?.runtimeKey || !principalAuth?.hub) return null;
    const result = await principalAuth.hub.settings(actor.runtimeKey, 2_000);
    if (result.status !== 200) return null;
    return personalRunPreferencesFromHubSettings((result as { body?: unknown }).body)?.runner ?? null;
  };
  /**
   * Agent for a daemon-started run a user asked for (requirement spec, page
   * states, combine pages): the same rule as `POST /api/runs` — an explicit
   * agent must be connected for the requester, a default falls back to a
   * connected one — so a user with no agent gets 424 AGENT_NOT_CONNECTED
   * before any lock, conversation row or run exists.
   */
  const pickDaemonRunAgent = async (actor, requested, appConfig, projectId, options: { inherited?: string | null } = {}) => {
    // Defaults in `POST /api/runs` order: team (project / workspace run
    // preferences), the requester's personal default, the daemon config, the
    // first detected CLI. `inherited` (a retry's source run agent) comes first
    // but is not explicit: when it is no longer connected the rule falls back.
    const known = (id) => (typeof id === 'string' && id && getAgentDef(id) ? id : null);
    let preferred = known(options.inherited);
    if (!requested && !preferred && projectId) preferred = known(teamRunnerForProject(projectId));
    if (!requested && !preferred) preferred = known(await personalRunnerForActor(actor).catch(() => null));
    if (!requested && !preferred) preferred = typeof appConfig.agentId === 'string' && appConfig.agentId ? appConfig.agentId : null;
    if (!requested && !preferred) {
      const agents = await detectAgents(appConfig.agentCliEnv ?? {}).catch(() => []);
      preferred = agents.find((agent) => agent.available)?.id ?? null;
    }
    const chosen = await selectUserRunAgent(actor ?? null, { requested: requested ?? null, explicit: Boolean(requested), preferred, projectId: projectId ?? null });
    return chosen ?? requested ?? preferred;
  };
  const startProjectSpecRun = async (context, input) => {
    // Ownership first: nothing is composed for a conversation the requester may not write.
    const requestedSpecConversationId = input.conversationId ?? (input.retryOfRunId ? design.runs.get(input.retryOfRunId)?.conversationId ?? null : null);
    if (requestedSpecConversationId) {
      const requested = getConversation(db, requestedSpecConversationId);
      if (requested && requested.projectId === context.projectId) assertDaemonRunConversationOwner(context.projectId, requestedSpecConversationId, context.actor);
    }
    const appConfig = await readAppConfig(RUNTIME_DATA_DIR);
    // A retry runs on the source run's agent unless the request names one.
    const retrySourceAgent = input.retryOfRunId ? design.runs.get(input.retryOfRunId)?.agentId ?? null : null;
    let agentId = await pickDaemonRunAgent(context.actor, input.agentId ?? null, appConfig, context.projectId, { inherited: retrySourceAgent });
    if (!agentId) throw Object.assign(new Error('no agent is configured to write the requirement spec; choose one in Settings first'), { code: 'AGENT_UNAVAILABLE', status: 409 });
    const agentDef = getAgentDef(agentId);
    if (!agentDef) throw Object.assign(new Error(`unknown agent: ${agentId}`), { code: 'BAD_REQUEST', status: 400 });
    const isRunActive = (runId) => {
      const other = design.runs.get(runId);
      return Boolean(other) && !design.runs.isTerminal(other.status);
    };
    const executionProfile = (agentDef.streamFormat ?? 'plain') === 'plain' ? 'text_artifact' : 'filesystem';
    // Composed once, for the agent's execution profile (a plain-text BYOK agent
    // cannot write the draft file), after the busy check and before any write.
    // A retry re-issues the ended run's own request against the CURRENT spec.
    let prepared;
    if (input.retryOfRunId) {
      const source = design.runs.get(input.retryOfRunId);
      if (!source || source.projectId !== context.projectId || source.deliveryIntent !== 'project-document' || !source.specRequest) {
        throw Object.assign(new Error('retryOfRunId is not a document run of this project'), { code: 'BAD_REQUEST', status: 400 });
      }
      if (!design.runs.isTerminal(source.status)) throw Object.assign(new Error('that run is still in progress'), { code: 'SPEC_UPDATE_BUSY', status: 409 });
      const current = await projectSpecService.readSpec(context).catch(() => null);
      const { mode, sectionIds, newScreens, reason, migrateFrom } = source.specRequest;
      const body = { mode, baseFingerprint: current?.spec.fingerprint ?? null, ...(sectionIds ? { sectionIds } : {}), ...(newScreens ? { newScreens } : {}), ...(reason ? { reason } : {}), ...(migrateFrom && !current ? { migrateFrom } : {}) };
      prepared = await projectSpecService.prepareUpdate(context, body, { conversationId: input.conversationId ?? source.conversationId ?? null, executionProfile, isRunActive });
    } else {
      prepared = await input.prepare(executionProfile, isRunActive);
    }
    const projectRecord = getProject(db, context.projectId);
    if (!projectRecord) throw Object.assign(new Error('project not found'), { code: 'PROJECT_NOT_FOUND', status: 404 });
    const now = Date.now();
    let conversationId = input.conversationId ?? (input.retryOfRunId ? design.runs.get(input.retryOfRunId)?.conversationId ?? null : null);
    if (conversationId) {
      const conversation = getConversation(db, conversationId);
      if (!conversation || conversation.projectId !== context.projectId) throw Object.assign(new Error('conversation does not belong to this project'), { code: 'BAD_REQUEST', status: 400 });
      assertDaemonRunConversationOwner(context.projectId, conversationId, context.actor);
      claimDaemonRunConversation(conversationId, context.actor);
    } else {
      conversationId = `spec-conv-${randomUUID()}`;
      insertConversation(db, { id: conversationId, projectId: context.projectId, title: prepared.summary, createdAt: now, updatedAt: now, ...daemonRunConversationOwnerFields(context.actor) });
    }
    const assistantMessageId = `spec-assistant-${randomUUID()}`;
    const specRequest = { ...prepared.request, ...(prepared.migrateFrom ? { migrateFrom: prepared.migrateFrom } : {}) };
    const run = design.runs.create({
      projectId: context.projectId,
      conversationId,
      assistantMessageId,
      clientRequestId: `spec-${randomUUID()}`,
      agentId,
      projectMetadata: projectRecord.metadata ?? null,
      sessionMode: 'design',
      mediaExecution: defaultMediaExecutionPolicy(),
      deliveryIntent: 'project-document',
      specRequest,
      analyticsHints: { source: 'spec-update' },
    });
    run.specStartVersionId = prepared.startVersionId;
    run.specFlowSourceDigest = prepared.flowSourceDigest;
    try {
      await projectSpecService.acquireLock(context, run.id, isRunActive);
    } catch (error) {
      design.runs.drop(run);
      throw error;
    }
    // The lock and the draft belong to the run until its FINAL terminal state
    // (a same-run retry keeps them); every exit — spawn failure, cancel, an
    // early return in the close handler, a retry that gives up — ends here.
    const specRunContext = { projectId: context.projectId, metadata: context.metadata, actor: context.actor ?? null, workspace: context.workspace };
    void design.runs.wait(run).then(async () => {
      try {
        const cleaned = await projectSpecService.cleanupAfterRun(specRunContext, run.id);
        if (cleaned.lockReleased || cleaned.draftRemoved) {
          try { design.runs.emit(run, 'diagnostic', { type: 'project_spec_run_cleaned', ...cleaned }); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ /* finalized */ }
        }
      } catch (err) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
        console.warn('[project-spec] run cleanup failed', err);
      }
    }).catch(() => undefined);
    const modelPrefs = appConfig.agentModels?.[agentId] ?? {};
    const body = {
      agentId,
      projectId: context.projectId,
      conversationId,
      assistantMessageId,
      clientRequestId: run.clientRequestId,
      designSystemId: projectRecord.designSystemId ?? null,
      model: input.model ?? modelPrefs.model ?? null,
      reasoning: modelPrefs.reasoning ?? null,
      serviceTier: modelPrefs.serviceTier ?? null,
      message: prepared.prompt,
      skillId: SPEC_DOC_SKILL_ID,
      skillIds: [SPEC_DOC_SKILL_ID],
      sessionMode: 'design',
      deliveryIntent: 'project-document',
      specRequest,
    };
    if (prepared.truncatedPages.length > 0) {
      try { design.runs.emit(run, 'diagnostic', { type: 'project_spec_prompt_truncated', pages: prepared.truncatedPages }); } catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ /* best-effort */ }
    }
    upsertMessage(db, conversationId, { id: `spec-user-${run.id}`, role: 'user', content: prepared.summary });
    upsertMessage(db, conversationId, { id: assistantMessageId, role: 'assistant', content: '', agentId, agentName: agentDef.name ?? agentId, runId: run.id, runStatus: 'queued', startedAt: now });
    reconcileAssistantMessageOnRunEnd(db, design.runs, run);
    internalRunCreation.start(run, { body, requestAnalyticsContext: context.analytics ?? null }, () => startChatRun(body, run), context.actor ?? null);
    return { runId: run.id, conversationId, assistantMessageId };
  };

  /**
   * H5 V2 §3.3 — `POST /api/projects/:id/files/<file>/variants/expand`: one
   * real Run that adds named states to a page, started through the one choke
   * point with the REQUESTER's actor. The run record carries
   * `variantExpansion`, which the prompt composers render as the page-states
   * directive and the run-end hook `recordVariantStatesBeforeSuccess` checks
   * against the page afterwards. Same conversation shape as the spec run: a
   * short user row and a queued assistant row the web reattaches to.
   */
  const startVariantExpansionRun = async (context, input) => {
    const projectRecord = getProject(db, context.projectId);
    if (!projectRecord) throw Object.assign(new Error('project not found'), { code: 'PROJECT_NOT_FOUND', status: 404 });
    let conversationId = input.conversationId ?? null;
    // Ownership first (as for the requirement spec): only the owner adds a
    // turn, and that is settled before the agent gate.
    if (conversationId) {
      const conversation = getConversation(db, conversationId);
      if (!conversation || conversation.projectId !== context.projectId) throw Object.assign(new Error('conversation does not belong to this project'), { code: 'BAD_REQUEST', status: 400 });
      assertDaemonRunConversationOwner(context.projectId, conversationId, context.actor);
    }
    const appConfig = await readAppConfig(RUNTIME_DATA_DIR);
    const agentId = await pickDaemonRunAgent(context.actor, input.agentId ?? null, appConfig, context.projectId);
    if (!agentId) throw Object.assign(new Error('no agent is configured to add page states; choose one in Settings first'), { code: 'AGENT_UNAVAILABLE', status: 409 });
    const agentDef = getAgentDef(agentId);
    if (!agentDef) throw Object.assign(new Error(`unknown agent: ${agentId}`), { code: 'BAD_REQUEST', status: 400 });
    const variantExpansion = { file: input.file, mode: input.mode, states: input.states };
    const now = Date.now();
    if (conversationId) {
      claimDaemonRunConversation(conversationId, context.actor);
    } else {
      conversationId = `variants-conv-${randomUUID()}`;
      insertConversation(db, {
        id: conversationId, projectId: context.projectId, title: buildVariantExpansionSummary(variantExpansion).slice(0, 120), createdAt: now, updatedAt: now,
        ...daemonRunConversationOwnerFields(context.actor),
      });
    }
    const assistantMessageId = `variants-assistant-${randomUUID()}`;
    const run = design.runs.create({
      projectId: context.projectId,
      conversationId,
      assistantMessageId,
      clientRequestId: `variants-${randomUUID()}`,
      agentId,
      projectMetadata: projectRecord.metadata ?? null,
      sessionMode: 'design',
      mediaExecution: defaultMediaExecutionPolicy(),
      variantExpansion,
      analyticsHints: { source: 'variant-expansion' },
    });
    const modelPrefs = appConfig.agentModels?.[agentId] ?? {};
    const message = buildVariantExpansionMessage(variantExpansion);
    const body = {
      agentId,
      projectId: context.projectId,
      conversationId,
      assistantMessageId,
      clientRequestId: run.clientRequestId,
      designSystemId: projectRecord.designSystemId ?? null,
      model: input.model ?? modelPrefs.model ?? null,
      reasoning: modelPrefs.reasoning ?? null,
      serviceTier: modelPrefs.serviceTier ?? null,
      message,
      skillId: projectRecord.skillId ?? null,
      sessionMode: 'design',
      variantExpansion,
    };
    // The designer's row reads in product words (like the spec run's summary); the model gets `message`.
    upsertMessage(db, conversationId, { id: `variants-user-${run.id}`, role: 'user', content: buildVariantExpansionSummary(variantExpansion) });
    upsertMessage(db, conversationId, { id: assistantMessageId, role: 'assistant', content: '', agentId, agentName: agentDef.name ?? agentId, runId: run.id, runStatus: 'queued', startedAt: now });
    reconcileAssistantMessageOnRunEnd(db, design.runs, run);
    internalRunCreation.start(run, { body, requestAnalyticsContext: context.analytics ?? null }, () => startChatRun(body, run), context.actor ?? null);
    return { file: input.file, mode: input.mode, runId: run.id, conversationId, assistantMessageId, states: input.states.map((entry) => entry.state) };
  };

  const captureRunMutationAuthority = (req, res): CapturedRunMutationAuthority | null => {
    const principal = requestPrincipal(req);
    const toolToken = bearerTokenFromRequest(req);
    const endpoint = req.path;
    const grantRunId = req.toolGrant?.runId;
    const grantProjectId = req.toolGrant?.projectId;
    const toolActor = principal.kind === 'service' && principal.via === 'tool-token'
      && principal.runId === grantRunId && principal.projectId === grantProjectId
      ? projectActorFromPrincipal(principal) : null;
    const claimed = req.workspaceSelector?.source === 'default' ? null : workspaceResourceContextFromRequest(req);
    if (claimed === 'missing' || principal.kind !== 'user' && !toolActor) return null;
    const currentPrincipal = () => {
      if (principal.kind === 'user') return isWorkspacePrincipalLive(principal);
      const validation = validateToolTokenForPath(toolTokenRegistry, toolToken, endpoint);
      const grantingRun = grantRunId ? design.runs.get(grantRunId) : null;
      return validation.ok && validation.grant.runId === grantRunId && validation.grant.projectId === grantProjectId
        && grantingRun?.projectId === grantProjectId && grantingRun.actor === toolActor
        && grantingRun.actorUserId === toolActor!.hubUserId;
    };
    if (!currentPrincipal()) return null;
    const bindingIdentity = (projectId: string) => {
      const binding = getWorkspaceProjectByProjectId(db, projectId);
      const project = getProject(db, projectId);
      if (!binding?.workspaceId || !project || revokedTeamProjectMirrors.has(projectId)
        || project.metadata?.gitlab
        && project.metadata.gitlab.workspaceId !== binding.workspaceId) return null;
      return JSON.stringify({ binding, gitlab: project.metadata?.gitlab ?? null });
    };
    // A logical task can redirect and retry onto several physical Runs. Keep
    // each authorized target rather than replacing the earlier Run's guard.
    const targets = new Map<string, { projectId: string; conversationId: string | null; actorUserId: string | null | undefined; binding: string }>();
    const isCurrent = (run): boolean => {
      const target = targets.get(run.id);
      return Boolean(target && currentPrincipal() && run.projectId === target.projectId
        && run.conversationId === target.conversationId && run.actorUserId === target.actorUserId
        && bindingIdentity(target.projectId) === target.binding);
    };
    const deny = (status = 403) => {
      sendApiError(res, status, status === 503 ? 'HUB_UNAVAILABLE' : 'WORKSPACE_PROJECT_PERMISSION_DENIED',
        status === 503 ? 'Current project write access could not be verified.' : 'Current project write access is required to cancel this run.');
      return false;
    };
    let verifiedAccessLevel: number | null = null;
    return {
      isCurrent,
      verifiedGitLabAccessLevel: () => verifiedAccessLevel,
      authorize: async (run) => {
        if (!run.projectId || !currentPrincipal() || toolActor && run.projectId !== grantProjectId) return deny();
        const before = bindingIdentity(run.projectId);
        if (!before || targets.has(run.id) && !isCurrent(run)) return deny();
        targets.set(run.id, { projectId: run.projectId, conversationId: run.conversationId, actorUserId: run.actorUserId, binding: before });
        const binding = getWorkspaceProjectByProjectId(db, run.projectId)!;
        try {
          const directory = principal.kind === 'user'
            ? await freshNativePrincipalDirectory(principal)
            : await freshNativeActorDirectory(toolActor!);
          const member = directory.items.find(item => item.workspaceId === binding.workspaceId
            && item.memberStatus === 'active' && item.lifecycleState === 'active');
          if (!member || !isCurrent(run) || claimed && (claimed.workspaceId !== member.workspaceId
            || claimed.workspaceMemberId !== member.workspaceMemberId)) return deny();
          const fixedRequest = {
            principal, daemonVouched: Boolean(toolActor), query: {},
            get: (name: string) => name.toLowerCase() === 'x-od-workspace-id' ? member.workspaceId
              : name.toLowerCase() === 'x-od-workspace-member-id' ? member.workspaceMemberId : undefined,
          };
          if (!await authorizeProjectRequest(fixedRequest, res, run.projectId, { mode: 'write', capability: 'writeFiles', verifiedGitLabAccessLevel: member.gitlabAccessLevel })) return false;
          verifiedAccessLevel = typeof member.gitlabAccessLevel === 'number' ? member.gitlabAccessLevel : null;
          return isCurrent(run) || deny();
        } catch (error) {
          return deny(error instanceof NativeWorkspaceAuthorityError && error.status === 403 ? 403 : 503);
        }
      },
    };
  };
  registerRunRoutes(app, {
    db,
    agentAccessGate: (req, input) => (agentAccessGate ? agentAccessGate(req, input) : Promise.resolve(input.requested ?? input.preferred ?? null)),
    design,
    loadDesignTemplatePage,
    // Document-first: the text a design run is designed from, fixed when the run is created.
    requirementsDesignedFromSnapshot: (project, actor, ref) => requirementsDocService.designedFromSnapshot({ projectId: project.id, metadata: project.metadata ?? null, actor, workspace: null }, ref),
    resolveRequirementId: (project, actor, reqId, opts) => requirementsDocService.resolveRequirementId({ projectId: project.id, metadata: project.metadata ?? null, actor, workspace: null }, reqId, opts),
    requirementsRenumbering: (project, actor) => requirementsDocService.isRenumbering({ projectId: project.id, metadata: project.metadata ?? null, actor, workspace: null }),
    resources: {
      listAllSkillLikeEntries,
      verifyStagedSkillCatalogScope: ({ staged, workspaceBinding, actor: runActor }) =>
        verifiedRunStagedCatalogScope(
          staged,
          workspaceBinding,
          runActorMembershipReader(runActor),
        ),
    },
    http: httpDeps,
    paths: { BUNDLED_PLUGINS_DIR, PROJECTS_DIR, RUNTIME_DATA_DIR },
    agents: {
      detectAgents,
      getAgentDef,
      teamRunner: teamRunnerForProject,
      personalRunner: async (req) => (await personalRunPreferencesForRequest(req).catch(() => null))?.runner ?? null,
    },
    chat: { prepareOdNextInitialPromptBundle, startChatRun },
    lifecycle: { isDaemonShuttingDown: () => daemonShuttingDown },
    plugins: {
      detectSkillPluginCandidateOnRunSuccess,
      firePipelineForRun,
      loadPluginRegistryView,
      renderPluginBriefTemplate,
      getLocalPluginBySource: (id, source) => getLocalPluginBySource(db, id, source),
      authorizePluginRequest: async (req, res, pluginId) => {
        const authority = resolveOptionalLocalWorkspaceRequestAuthority(req);
        if (!authority.ok) {
          sendApiError(
            res,
            authority.status,
            authority.code,
            authority.message,
          );
          return false;
        }
        const plugin = await getWorkspacePluginForRequest(
          db,
          pluginId,
          authority.context?.workspaceId ?? null,
          authority.context?.workspaceMemberId ?? null,
        );
        if (!plugin) {
          sendApiError(res, 404, 'PLUGIN_NOT_FOUND', 'plugin not found');
          return false;
        }
        return true;
      },
    },
    telemetry: {
      reportRunCompletionTelemetryFallback,
      resolveRunProjectKindForAnalytics,
      runArtifactBaselines,
      runRetryEventsForAnalytics,
    },
    messages: {
      pinAssistantMessageOnRunCreate,
      reconcileAssistantMessageOnRunEnd,
    },
    internalRuns: internalRunCreation,
    // POST /api/runs and POST /api/chat are this file's "create a run" entry
    // points — see RegisterRunRoutesDeps.enforceWorkspaceProjectMutation.
    // Same provider `collab` was built with (collab.workspaceContext ===
    // workspaceContext), matching the cross-check `registerProjectRoutes`
    // wires up for its own mutation routes above.
    enforceWorkspaceProjectMutation: enforceAuthoritativeProjectMutation,
    projectStore: {
      getWorkspaceProject,
      getWorkspaceProjectByProjectId,
      ensureWorkspaceProject,
    },
    // F11c §3.3: the run actor per request (multi-user: from the principal;
    // local: the implicit hub login or null).
    runActorForRequest,
    multiUser,
    captureRunMutationAuthority,
    authorizeProjectRequest,
    conversationOwnership,
    projectMaintainerForRequest: conversationProjectMaintainer,
  });
  // Routines cluster (#24b step 4 batch 2): `server/compose-routines.ts`, type-checked.
  // Every value keeps its name here; the run handler itself stays with `startChatRun` (step 5).
  const routinesServices = composeRoutines({
    RUNTIME_DATA_DIR,
    get routineService() { return routineService; },
    multiUser,
    principalAuth,
    get onHubUserInvalidated() { return onHubUserInvalidated; },
    sessions,
    backgroundRunActor,
    runActorForRequest,
    memoryDataDirForRequest,
    app,
    db,
    isAdminUser,
  });
  const { resolveRoutineOwnerActor, handleRoutineOwnerKeyRejected, resolveRoutineExecutionSelection } = routinesServices;


  routineService.setRunHandler(async ({ routine, trigger, startedAt, runId, actor }) => {
    // "Run now" is a run the user asked for: the same agent gate as
    // `POST /api/runs` (424 AGENT_NOT_CONNECTED before any project or
    // conversation exists). Scheduled slots are not gated; a missing
    // credential fails that run as before. A routine with no stored agent
    // whose defaults name nothing usable here (no CLI detected on the daemon
    // host, as in a Kubernetes deployment) is left to the gate.
    let executionSelection = null;
    let selectionError = null;
    try {
      executionSelection = await resolveRoutineExecutionSelection({ agentId: routine.agentId, actor });
    } catch (error) {
      if (trigger !== 'manual' || routine.agentId) throw error;
      selectionError = error;
    }
    let agentId = executionSelection?.agentId ?? null;
    if (trigger === 'manual') {
      const gated = await selectUserRunAgent(actor ?? null, {
        requested: routine.agentId ? agentId : null,
        explicit: Boolean(routine.agentId),
        preferred: agentId,
        projectId: routine.target?.mode === 'reuse' ? routine.target.projectId : null,
        workspaceId: normalizePersistedAutomationWorkspaceScope(routine.context?.workspaceScope)?.workspaceId ?? null,
      });
      if (gated) agentId = gated;
    }
    if (!agentId) throw selectionError ?? new Error('No available agent is configured. Choose an agent in Settings first.');

    const now = startedAt;
    const storedRoutineWorkspaceScope =
      normalizePersistedAutomationWorkspaceScope(routine.context.workspaceScope);
    const routineContext = normalizeRunContextSelection(routine.context);
    // Routines saved before the connector stack and the external MCP servers
    // were removed may still carry `connectorIds` / `mcpServerIds`; that
    // context is no longer available. Say so in the run summary (shown in the
    // routine's run history) instead of dropping it silently.
    const retiredIds = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id.trim()) : []);
    const retiredConnectorIds = retiredIds(routine.context?.connectorIds);
    const retiredMcpServerIds = retiredIds(routine.context?.mcpServerIds);
    const retiredConnectorNote = [
      retiredConnectorIds.length > 0
        ? ` Connector context (${retiredConnectorIds.join(', ')}) was ignored: connectors were removed; edit the routine to drop it.`
        : '',
      retiredMcpServerIds.length > 0
        ? ` MCP server context (${retiredMcpServerIds.join(', ')}) was ignored: external MCP servers were removed; edit the routine to drop it.`
        : '',
    ].join('');
    if (retiredConnectorNote) console.warn(`[routines] ${routine.id}:${retiredConnectorNote}`);
    const routineSkillId = routine.skillId ?? routineContext.skillIds?.[0] ?? null;
    const contextMetadata = {
      ...(routineContext.pluginIds?.length
        ? {
            contextPlugins: routineContext.pluginIds.map((id) => {
              const plugin = getInstalledPlugin(db, id);
              return {
                id,
                title: plugin?.title ?? id,
                ...(plugin?.manifest?.description ? { description: plugin.manifest.description } : {}),
              };
            }),
          }
        : {}),
    };
    const stamp = formatLocalProjectTimestamp(new Date(now).toISOString());
    let projectId;
    let projectName;
    const scheduledPlaceholderProjectId = `routine-pending-project-${runId}`;
    const scheduledPlaceholderConversationId = `routine-pending-conv-${runId}`;
    let createdProjectId: string | null = null;
    let createdConversationId: string | null = null;
    let previousProjectSnapshotId: string | null = null;
    const createRoutineProject = () => {
      if (createdProjectId) return;
      projectId = `routine-${randomUUID()}`;
      projectName = `${routine.name} · ${stamp}`;
      insertProject(db, {
        id: projectId,
        name: projectName,
        skillId: routineSkillId,
        // A background routine has no live request authority from which to
        // prove an ambient app default. Persist no brand for a new project;
        // reused projects carry their own already-persisted selection.
        designSystemId: null,
        pendingPrompt: null,
        metadata: {
          kind: 'other',
          intent: 'automation',
          automationId: routine.id,
          routineId: routine.id,
          trigger,
          ...contextMetadata,
        },
        createdAt: now,
        updatedAt: now,
      });
      bindProjectToPersistedAutomationWorkspace(
        (input) => ensureWorkspaceProject(db, input),
        storedRoutineWorkspaceScope,
        projectId,
        now,
      );
      createdProjectId = projectId;
    };
    if (routine.target.mode === 'reuse') {
      const project = getProject(db, routine.target.projectId);
      if (!project) throw new Error(`Routine target project ${routine.target.projectId} not found`);
      assertSandboxProjectRootAvailable(project.metadata);
      projectId = project.id;
      projectName = project.name;
      previousProjectSnapshotId = project.appliedPluginSnapshotId ?? null;
    }

    let conversationId = `routine-conv-${randomUUID()}`;
    let conversationCreatedEvent: ProjectConversationCreatedSsePayload | null = null;
    const routineConversationTitle = () => routine.target.mode === 'reuse'
      ? `${routine.name} · ${stamp}`
      : projectName;
    const createRoutineConversation = () => {
      if (createdConversationId) return;
      if (!projectId) createRoutineProject();
      if (!projectId) throw new Error('Routine project could not be prepared');
      conversationId = `routine-conv-${randomUUID()}`;
      insertConversation(db, {
        id: conversationId,
        projectId,
        title: routineConversationTitle(),
        createdAt: now,
        updatedAt: now,
      });
      createdConversationId = conversationId;
      conversationCreatedEvent = {
        type: 'conversation-created',
        projectId,
        conversationId,
        title: routineConversationTitle(),
        createdAt: now,
      };
    };

    const assistantMessageId = `routine-assistant-${randomUUID()}`;
    let resolvedRoutineSnapshot = null;
    // Tracks any snapshot id that `resolvePluginSnapshot()` already pinned
    // to the reused project before the resolver threw on a later linking
    // step. `finalizeOk()` performs `linkSnapshotToProject()` BEFORE
    // `linkSnapshotToConversation()` / `linkSnapshotToRun()`, so a failure
    // mid-resolve can leave `projects.applied_plugin_snapshot_id` repointed
    // at a snapshot the routine never durably claimed. The rollback path in
    // `discard()` falls back to this id when `resolvedRoutineSnapshot` is
    // still null so the reused project pin is restored either way.
    let partiallyAppliedSnapshotId: string | null = null;
    const primaryPluginId = routineContext.pluginIds?.[0] ?? null;
    const resolveRoutinePluginSnapshot = async () => {
      if (!primaryPluginId || resolvedRoutineSnapshot) return;
      const routineProjectBinding = getWorkspaceProjectByProjectId(db, projectId);
      const routinePlugin = await getWorkspacePluginForRequest(
        db,
        primaryPluginId,
        routineProjectBinding?.workspaceId
          ? String(routineProjectBinding.workspaceId)
          : null,
        typeof routineProjectBinding?.createdByWorkspaceMemberId === 'string'
          ? routineProjectBinding.createdByWorkspaceMemberId
          : null,
      );
      if (!routinePlugin) {
        throw new Error(
          `Automation plugin ${primaryPluginId} is not visible to the persisted project owner`,
        );
      }
      const registry = await loadPluginRegistryView(
        routineProjectBinding?.workspaceId
          ? {
              workspaceId: String(routineProjectBinding.workspaceId),
              workspaceMemberId:
                typeof routineProjectBinding.createdByWorkspaceMemberId === 'string'
                  ? routineProjectBinding.createdByWorkspaceMemberId
                  : null,
            }
          : undefined,
      );
      const projectSnapshotBefore = routine.target.mode === 'reuse'
        ? getProject(db, routine.target.projectId)?.appliedPluginSnapshotId ?? null
        : null;
      const persistedDesignSystemId = getProject(db, projectId)?.designSystemId ?? null;
      if (
        persistedDesignSystemId
        && !registry.designSystems.some((system) => system.id === persistedDesignSystemId)
      ) {
        throw new Error(
          `Automation design system ${persistedDesignSystemId} is not visible to the persisted project owner`,
        );
      }
      let resolved;
      try {
        resolved = resolvePluginSnapshot({
          db,
          body: {
            pluginId: primaryPluginId,
            pluginInputs: { prompt: routine.prompt },
          },
          projectId,
          conversationId,
          registry,
          activeProjectDesignSystem:
            typeof persistedDesignSystemId === 'string' && persistedDesignSystemId.length > 0
              ? { id: persistedDesignSystemId }
              : undefined,
        });
      } catch (resolverError) {
        // `resolvePluginSnapshot()` may have already updated the reused
        // project's pin via `linkSnapshotToProject()` before throwing on
        // `linkSnapshotToConversation()` (or `linkSnapshotToRun()`). Capture
        // whatever pin it left behind so `discard()` can roll it back even
        // though `resolvedRoutineSnapshot` will stay null.
        if (routine.target.mode === 'reuse') {
          const after = getProject(db, routine.target.projectId)?.appliedPluginSnapshotId ?? null;
          if (after && after !== projectSnapshotBefore) {
            partiallyAppliedSnapshotId = after;
          }
        }
        throw resolverError;
      }
      if (resolved && !resolved.ok) {
        // Non-throwing resolver failures cannot have called `finalizeOk()`,
        // so the project pin is still the previous one — nothing to roll
        // back beyond the loser cleanup the caller will perform.
        throw new Error(`Automation plugin ${primaryPluginId} could not be applied: ${JSON.stringify(resolved.body)}`);
      }
      resolvedRoutineSnapshot = resolved;
    };
    const run = design.runs.create({
      projectId: projectId ?? scheduledPlaceholderProjectId,
      conversationId: createdConversationId ? conversationId : scheduledPlaceholderConversationId,
      assistantMessageId,
      clientRequestId: `routine-${trigger}-${randomUUID()}`,
      agentId,
      mediaExecution: defaultMediaExecutionPolicy(),
      ...(resolvedRoutineSnapshot?.ok
        ? {
            appliedPluginSnapshotId: resolvedRoutineSnapshot.snapshotId,
            pluginId: resolvedRoutineSnapshot.snapshot.pluginId,
          }
        : {}),
    });
    const persistPreparedRun = async (routineRun = null) => {
      if (!projectId) {
        createRoutineProject();
      }
      if (projectId) {
        run.projectId = projectId;
        const preparedProject = getProject(db, projectId);
        run.projectMetadata =
          preparedProject?.metadata && typeof preparedProject.metadata === 'object'
            ? preparedProject.metadata
            : null;
        if (routineRun) {
          routineRun.projectId = projectId;
        }
      }
      createRoutineConversation();
      run.conversationId = conversationId;
      if (routineRun) {
        routineRun.conversationId = conversationId;
        routineRun.agentRunId = run.id;
      }
      await resolveRoutinePluginSnapshot();
      if (resolvedRoutineSnapshot?.ok) {
        run.appliedPluginSnapshotId = resolvedRoutineSnapshot.snapshotId;
        run.pluginId = resolvedRoutineSnapshot.snapshot.pluginId;
        const { linkSnapshotToRun } = await import('./plugins/snapshots.js');
        linkSnapshotToRun(db, resolvedRoutineSnapshot.snapshotId, run.id);
      }
      upsertMessage(db, conversationId, {
        id: `routine-user-${run.id}`,
        role: 'user',
        content: routine.prompt,
      });
      upsertMessage(db, conversationId, {
        id: assistantMessageId,
        role: 'assistant',
        content: '',
        agentId,
        agentName: getAgentDef(agentId)?.name ?? agentId,
        runId: run.id,
        runStatus: 'queued',
        startedAt: now,
      });
    };

    const start = () => {
      // Notify any open `ProjectView` only after the routine run row has
      // been accepted and preparation has completed, so failed setup does not
      // surface phantom conversations (#1361).
      if (conversationCreatedEvent) emitProjectEvent(projectId, conversationCreatedEvent);
      const persistedDesignSystemId = getProject(db, projectId)?.designSystemId ?? null;
      const routineRunBody = {
        agentId,
        projectId,
        conversationId: run.conversationId,
        assistantMessageId: run.assistantMessageId,
        clientRequestId: run.clientRequestId,
        skillId: routineSkillId,
        designSystemId: persistedDesignSystemId,
        context: routineContext,
        // The selection's model belongs to its agent; a gate fallback to
        // another agent runs that agent's default.
        ...(executionSelection && agentId === executionSelection.agentId
          ? {
            model: executionSelection.model,
            reasoning: executionSelection.reasoning,
            serviceTier: executionSelection.serviceTier,
            ...(executionSelection.byokProfileRef ? { byokProfileRef: executionSelection.byokProfileRef } : {}),
          }
          : { model: null, reasoning: null, serviceTier: null }),
        message: routine.prompt,
        systemPrompt: [
          `You are running an unattended scheduled routine named "${routine.name}".`,
          'Do not ask follow-up questions, do not emit <question-form>, and do not wait for user input. Pick reasonable defaults and finish the task.',
        ].join('\n'),
      };
      // A scheduled Automation has no caller either — see the live-artifact
      // note above. Same start path, same reason. F13b: the actor is the
      // owner's session actor (scheduled) or the requester (manual), resolved
      // by the caller; hub reveals carry `purpose:'routine'`.
      run.credentialPurpose = 'routine';
      internalRunCreation.start(
        run,
        { body: routineRunBody, requestAnalyticsContext: null },
        () => startChatRun(routineRunBody, run),
        actor,
      );
    };

    // Tear-down for the case where the durable routine_run row was never
    // inserted (sibling daemon won the slot, or insertRun threw). The
    // in-memory chat run was created speculatively above, but the deferred
    // `persistPreparedRun()` has not run yet — so no project / conversation
    // / snapshot writes have to be rolled back. Dropping the run keeps it
    // off `/api/runs` instead of leaving a phantom canceled entry there.
    const discardUnstarted = () => {
      design.runs.drop(run);
    };

    const discard = () => {
      if (typeof run.projectId === 'string' && run.projectId.startsWith('routine-pending-')) {
        run.projectId = null;
      }
      if (typeof run.conversationId === 'string' && run.conversationId.startsWith('routine-pending-')) {
        run.conversationId = null;
      }
      design.runs.finish(run, 'canceled');
      if (routine.target.mode === 'reuse') {
        // Prefer the fully-resolved snapshot id; fall back to whatever id
        // `resolvePluginSnapshot()` left pinned on the project if it threw
        // partway through linking — see the comment on
        // `partiallyAppliedSnapshotId` above.
        const snapshotIdToDiscard =
          resolvedRoutineSnapshot?.ok
            ? resolvedRoutineSnapshot.snapshotId
            : partiallyAppliedSnapshotId;
        if (snapshotIdToDiscard) {
          restoreProjectSnapshotLink(
            db,
            projectId,
            snapshotIdToDiscard,
            previousProjectSnapshotId,
            run.id,
          );
        }
      }
      if (createdConversationId) {
        deleteConversation(db, createdConversationId);
      }
      if (createdProjectId) {
        dbDeleteProject(db, createdProjectId);
      }
    };

    const completion = (async () => {
      const finalStatus = await design.runs.wait(run);
      const failureError = finalStatus.status === 'failed'
        ? (typeof finalStatus.error === 'string' && finalStatus.error.trim() ? finalStatus.error.trim() : null)
        : null;
      const failureErrorCode = finalStatus.status === 'failed'
        ? (typeof finalStatus.errorCode === 'string' && finalStatus.errorCode.trim() ? finalStatus.errorCode.trim() : null)
        : null;
      if (multiUser) {
        handleRoutineOwnerKeyRejected({
          routineId: routine.id,
          runId,
          actorUserId: run.actorUserId ?? actor?.hubUserId ?? null,
          errorCode: failureErrorCode,
        });
      }
      if (failureError) {
        appendMessageStatusEvent(db, assistantMessageId, {
          label: 'error',
          detail: failureError,
        });
      }
      db.prepare(`UPDATE messages SET run_status = ?, ended_at = ? WHERE id = ?`)
        .run(finalStatus.status, Date.now(), assistantMessageId);
      return {
        status: finalStatus.status,
        summary: failureError
          ? `Routine "${routine.name}" failed: ${failureError}${retiredConnectorNote}`
          : `Routine "${routine.name}" ${finalStatus.status}.${retiredConnectorNote}`,
        error: failureError ?? undefined,
        errorCode: failureErrorCode ?? undefined,
      };
    })();

    return {
      projectId: run.projectId,
      conversationId: run.conversationId,
      agentRunId: run.id,
      completion,
      prepare: persistPreparedRun,
      start,
      discard,
      discardUnstarted,
    };
  });
  routineService.start();

  assertServerContextSatisfiesRoutes({
    db,
    designRuntime,
    design,
    http: httpDeps,
    paths: pathDeps,
    ids: idDeps,
    uploads: uploadDeps,
    node: nodeDeps,
    projectStore: projectStoreDeps,
    authorizeProjectRequest,
    authorizeProjectToolRequest,
    isApiTokenAuthorization,
    multiUser,
    publicOrigin: principalAuth?.publicOrigin ?? null,
    hub: principalAuth?.hub ?? null,
    sessions: () => sessionStore,
    resolver: () => principalResolver,
    isolation: principalAuth?.isolation ?? { kind: 'process', sharedProcessAcknowledged: true },
    pendingLogins,
    hubTargetFor,
    invalidateCredentials: userSettingsRouteDeps.invalidateCredentials,
    isLocalSameOrigin: userSettingsRouteDeps.isLocalSameOrigin,
    clearSessionCookie: userSettingsRouteDeps.clearSessionCookie,
    projectFiles: projectFileDeps,
    conversations: conversationDeps,
    templates: templateDeps,
    status: projectStatusDeps,
    events: projectEventDeps,
    imports: importDeps,
    exports: projectExportDeps,
    artifacts: artifactDeps,
    documents: { buildDocumentPreview },
    auth: authDeps,
    liveArtifacts: liveArtifactDeps,
    media: mediaDeps,
    appConfig: appConfigDeps,
    nativeDialogs: nativeDialogDeps,
    research: researchDeps,
    mcp: { daemonUrlRef },
    plugins: {
      detectSkillPluginCandidateOnRunSuccess,
      firePipelineForRun,
      loadPluginRegistryView,
      renderPluginBriefTemplate,
    },
    resources: {
      listAllSkills,
      listAllDesignTemplates,
      listAllSkillLikeEntries,
      listAllDesignSystems,
      mimeFor,
    },
    routines: { routineService },
    projectPreviewScopes,
    validation: validationDeps,
    finalize: finalizeDeps,
    handoff: handoffDeps,
    chat: { prepareOdNextInitialPromptBundle, startChatRun },
    messages: {
      pinAssistantMessageOnRunCreate,
      reconcileAssistantMessageOnRunEnd,
    },
    agents: agentDeps,
    critique: critiqueDeps,
    openDesignPublicMetadata,
    lifecycle: { isDaemonShuttingDown: () => daemonShuttingDown },
  });

  // proxy routes (anthropic / openai / azure / google / ollama) live
  // in chat-routes.ts now — garnet had a partial duplicate here that
  // referenced helpers (rejectPluginInProxyBody, extractGeminiText, …)
  // dropped during the reconcile merge. Deleted to fix the BYOK crash.
  // Restore the plugin-runs-must-go-through-daemon gate by adding it
  // to chat-routes.ts if needed.


  registerChatRoutes(app, {
    mediaCredentials,
    db,
    design,
    http: httpDeps,
    authorizeProjectRequest,
    multiUser,
    // F11c §6.4 / §7.4: proxy BYOK profiles and connection-test agent
    // credentials resolve through the run credential seam.
    credentials: runCredentials,
    // F13c S10: the agent-mode connection test runs inside the caller's
    // isolation subject on an isolated multi-user daemon.
    connectionTestSubject: prepareConnectionTestSubject ?? undefined,
    // P1: the agent connection test asks the same credential route as a run in the project.
    connectionTestWorkspaceFor: (projectId) => pinRunWorkspaceScopeForProject(db, projectId)?.workspaceId ?? null,
    paths: pathDeps,
    chat: { prepareOdNextInitialPromptBundle, startChatRun },
    agents: agentDeps,
    critique: critiqueDeps,
    appConfig: { readAppConfig },
    validation: validationDeps,
    lifecycle: { isDaemonShuttingDown: () => daemonShuttingDown },
    telemetry: { reportFinalizedMessage, reportFeedback },
  });

  registerStaticSpaFallback(app, staticDir);

  // Wait for `listen` to bind so callers always see the resolved URL —
  // critical when port=0 (ephemeral port) and when the embedding sidecar
  // needs to advertise the port to a parent process before any request
  // can flow. Three callers depend on this contract:
  //   - `apps/daemon/src/cli.ts`            → expects `{ url, server, shutdown }`
  //   - `apps/daemon/sidecar/server.ts`     → expects `{ url, server }`
  //   - `apps/daemon/tests/version-route.test.ts` → expects `{ url, server }`
  return await new Promise((resolve, reject) => {
    let daemonShutdownStarted = false;
    const clearTerminalTelemetryFallbackTimers = () => {
      for (const timer of terminalTelemetryFallbackTimers) clearTimeout(timer);
      terminalTelemetryFallbackTimers.clear();
    };
    // One-time heal of run events stored before the payload budget existed
    // (storage/message-event-payload-heal.ts). Started once the daemon is
    // listening, never on a request path; stopped with the other background
    // work below.
    let messageEventPayloadHeal: MessageEventPayloadHealHandle | null = null;
    const cleanupDaemonBackgroundWork = () => {
      stopDiagnosticConfigObserver();
      stopDiagnosticApiObserver();
      void automaticDiagnostics?.stop();
      daemonHealth?.markCleanShutdown();
      daemonHealth?.stop();
      void messageEventPayloadHeal?.stop();
      stopEvidenceDelivery();
      void providerServices.stop();
      clearTerminalTelemetryFallbackTimers();
      telemetry.disposeFatalHandlers();
      routineService?.stop();
      clearInterval(teamResourcesPollTimer);
      stopCredentialRevocationChecks();
      // Disarms synchronously; the returned promise drains an in-flight pass.
      // Nothing here awaits it — the point is that no NEW pass can start once
      // the daemon is coming down.
      void chatArtifactMaintenance.stop();
      workspaceHubSubscriptions?.dispose();
      hubEventRefreshes.dispose();
      workspaceDirectoryRefreshes.dispose();
      nativeHubCollab?.dispose();
    };
    const shutdownDaemonRuns = async () => {
      if (daemonShutdownStarted) return;
      daemonShutdownStarted = true;
      daemonShuttingDown = true;
      clearTerminalTelemetryFallbackTimers();
      await Promise.allSettled(daemonStopHooks.splice(0).map(async (stop) => stop()));
      const shutdownGraceMs = resolveChatRunShutdownGraceMs();
      await design.runs.shutdownActive({ graceMs: shutdownGraceMs });
      // Cleanup runs independently of user terminal classification. Give
      // confirmed closed writers at most three additional seconds at shutdown.
      const cleanupDrain = await codexThreadCleanupOwner.drain(shutdownGraceMs);
      if (cleanupDrain.pending > 0) {
        console.warn('[codex] closed-thread cleanup shutdown deadline reached', cleanupDrain);
      }
      await projectHistoryRef.current?.flushEdits().catch(() => undefined);
      await executionIsolation.shutdown().catch((error) => {
        console.warn(`[isolation] shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      await terminalService.shutdownActive();
      await browserSessionService.shutdownActive();
      await design.analytics.shutdown();
    };
    let server;
    try {
      server = app.listen(port, host);
      server.once('listening', () => {
        // Widen the between-request idle window so kept-alive sockets
        // belonging to chat/SSE clients survive the gaps between bursts.
        //
        // Node's `keepAliveTimeout` (default 5s) only arms *after* a
        // response finishes writing, bounding the idle gap before the next
        // request on the same socket — it does not fire while an SSE
        // response is still streaming. A streaming `/api/runs/:id/events`
        // response stays open until the agent finishes, so middlebox idle
        // timers (nginx, socat/docker bridges, EC2 SG NAT) are typically
        // the proximate cause when an SSE stream drops; this listener-
        // side change cannot extend a connection past those middleboxes.
        //
        // What it *does* fix: chat clients that pipeline multiple requests
        // on the same TCP socket (status polls, run-status fetches, the
        // initial GET before the SSE upgrade). With the default 5s window
        // a sluggish client can lose the connection between two normal
        // calls and reconnect-storm. 120s aligns with the in-band
        // SSE_KEEPALIVE_INTERVAL_MS (25s) so kept-alive sockets used
        // around an SSE stream stay warm across reasonable client pauses.
        //
        // `headersTimeout` must exceed `keepAliveTimeout` per the Node
        // docs; otherwise a slow-loris client can stall request parsing.
        server.keepAliveTimeout = 120_000;
        server.headersTimeout = 125_000;
        const address = server.address();
        // `address()` can in theory return `string | AddressInfo | null`. For
        // a TCP listener it's always `AddressInfo` with a `.port` — the guard
        // is belt-and-braces so an unexpected null never silently produces a
        // `http://127.0.0.1:0` URL that callers would then try to fetch.
        const boundPort =
          address && typeof address === 'object' ? address.port : null;
        if (!boundPort) {
          reject(
            new Error(
              `[od] daemon failed to resolve listening port (address=${JSON.stringify(address)})`,
            ),
          );
          return;
        }
        resolvedPort = boundPort;
        messageEventPayloadHeal ??= startMessageEventPayloadHeal({ db });
        startProjectFeishuIntake();
        // Only once listening: a startup-time fatal report would add lines to
        // the log tail that packaged startup telemetry samples.
        daemonHealth?.enableFatalReports();
        daemonHealth?.setAppVersion(currentAppVersion());
        daemonHealth?.attachSink(({ eventName, properties, insertId }) =>
          analyticsService.captureSafety({
            eventName,
            appVersion: currentAppVersion(),
            properties,
            insertId,
          }));
        // When binding to all interfaces report localhost for local callers;
        // when binding to a specific address (e.g. a Tailscale IP) report that
        // address so remote callers and the sidecar use the correct URL.
        const reportHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
        const url = `http://${reportHost}:${resolvedPort}`;
        if (!returnServer) {
          console.log(`[od] daemon listening on ${url}`);
        }
        daemonUrl = url;
        executionIsolation.setDaemonUrl(url);
        providerServices.start().catch((error) => {
          console.warn(`[providers] proxy failed to start: ${error instanceof Error ? error.message : String(error)}`);
        });
        // F13c §4 restart prewarm: warm the subjects of users with unexpired
        // sessions, sequentially and bounded, so the first run after a daemon
        // restart does not pay the Pod cold start. Fire-and-forget.
        if (multiUser && executionIsolation.kind !== 'process') {
          const prewarmMax = Math.max(0, Number(process.env.OD_ISOLATION_PREWARM_MAX ?? '20') || 20);
          const rows = prewarmMax > 0
            ? (db.prepare(
                `SELECT hub_user_id AS hubUserId, MAX(last_seen_at) AS lastSeenAt FROM daemon_sessions
                 WHERE revoked_at IS NULL AND expires_at > ? GROUP BY hub_user_id ORDER BY lastSeenAt DESC LIMIT ?`,
              ).all(Date.now(), prewarmMax) as Array<{ hubUserId: string }>)
            : [];
          void (async () => {
            for (const { hubUserId } of rows) {
              try {
                await executionIsolation.prepare({
                  actor: { hubUserId } as RunActor, projectId: null, projectDir: null, extraRoots: [], reason: 'restart-prewarm',
                });
              } catch (error) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
                console.warn(`[isolation] restart prewarm failed for ${hubUserId}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          })();
        }
        resolve(returnServer ? {
          url,
          server,
          shutdown: shutdownDaemonRuns,
          routeInventory: getRouteRegistrationInventory(app),
          testing: {
            toolTokenRegistry,
            runTerminalReconciliation,
            mintProjectPreviewScope: (projectId: string) => projectPreviewScopes.mint(projectId, null, { holder: { kind: 'daemon', job: 'test' } }),
            workspaceAuthorities,
            canReadDesignSystemAnywhere: (req: unknown, catalogueId: string) => designSystemsServices.canReadDesignSystemAnywhere(req as never, catalogueId),
            runs: { create: (meta) => design.runs.create(meta), get: (id) => design.runs.get(id) },
          },
        } : url);
      });
    } catch (error) {
      cleanupDaemonBackgroundWork();
      reject(error);
      return;
    }
    server.once('close', () => {
      void shutdownDaemonRuns().finally(cleanupDaemonBackgroundWork);
    });
    // `app.listen` throws synchronously when the port is already in use on
    // some Node versions, but emits an `error` event on others (and for
    // EACCES / EADDRNOTAVAIL even on the same Node). Wire the event so the
    // returned Promise always settles instead of hanging forever.
    server.on('error', (error) => {
      cleanupDaemonBackgroundWork();
      reject(error);
    });
  });
}

function randomId() {
  return randomUUID();
}

function sanitizeSlug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}
