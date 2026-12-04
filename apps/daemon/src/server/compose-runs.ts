// Composition root, runs cluster (#24b step 4 batch 1, moved out of
// `startServer` in `server.ts`).
//
// Everything a physical run needs before `startChatRun` exists: the run
// service (`design.runs`) with its usage / diagnostics / strategy-evidence
// observers, the usage ledger and its retention, run preferences, the task
// observation rollout, the finalized-message telemetry reporter and its
// terminal fallback, the run analytics lifecycle, the ONE run-start choke point
// (`internalRunCreation`), the credential seam (local or hub, with the P1
// router) and the media credential seam. `composeRuns(host)` builds them in the
// order `startServer` did and hands every value back under its original name;
// `startServer` destructures them and assigns the three it owns as mutable
// state (`proxyUsageSink`, `runActorLookup`, `loginFileWriteBacks`).
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read. Values the root still assigns after this runs (`executionIsolation`,
// `automaticDiagnostics`) are getters. This file is type-checked.

import { detectAgents } from '../agents.js';
import { readAnalyticsContext } from '../analytics.js';
import { readAppConfig } from '../app-config.js';
import { recordDeliverableSyntaxDelivery } from '../artifacts/deliverable-syntax-metrics.js';
import { type RunActor } from '../auth/principal.js';
import { getMessageTelemetryFinalizationState } from '../db.js';
import { createTaskObservationRolloutService } from '../observability/task-observation-rollout.js';
import { createRunPerRequestUsageLedger, foldEventIntoPerRequestUsageLedger } from '../run-analytics-observability.js';
import { promptBudgetAnalyticsFromDiagnostic } from '../run-diagnostics.js';
import { pinAssistantMessageOnRunCreate } from '../runtimes/chat-run-messages.js';
import {
  createRunSideEffectLedger,
  foldEventIntoRunSideEffectLedger,
  resolveRunProjectKindForAnalytics,
  runRetryEventsForAnalytics,
} from '../runtimes/run-lifecycle-analytics.js';
import { createChatRunService } from '../runtimes/runs.js';
import { createCredentialRouter } from '../services/credentials/router.js';
import { diagnosticFaultFromLifecycle } from '../services/diagnostic-faults.js';
import { createInternalRunCreationService } from '../services/internal-run-service.js';
import type { InternalRunCreateInput, InternalRunRegistry } from '../services/internal-run-service.js';
import { createLoginFileWriteBacks } from '../services/login-file-writeback.js';
import { createLocalMediaCredentialResolver, createMediaCredentialResolver, observeMediaCredentials } from '../services/media-credentials.js';
import { createRunAnalyticsLifecycle } from '../services/run-analytics-lifecycle.js';
import { createAnnotationLifecycleService } from '../services/annotations/lifecycle.js';
import type { AnnotationActorLike, AnnotationLifecycleService } from '../services/annotations/lifecycle.js';
import type { PreviewComment } from '@open-design/contracts';
import { createHubCredentialSource, createLocalCredentialSource } from '../services/run-credentials.js';
import { createRunPreferencesStore } from '../services/run-preferences.js';
import { createUsageCollectionFailureRecorder } from '../services/usage-collection-failure.js';
import { createRunUsageLedger, importHistoricalRunUsage, usageRetentionMs } from '../services/usage-ledger.js';
import { projectStrategyTask } from '../strategies/od-next/automatic-simple-production.js';
import { InvalidFrozenSkillPackageError } from '../strategies/od-next/frozen-skill-package.js';
import { InvalidStrategyTaskRecordError, getStrategyTaskExecutionByRunId, reconcileStrategyTaskRunTerminal } from '../strategies/task-store.js';
import { parseAgentGitLabReadMode, parseCredentialScopesMode } from '@open-design/contracts';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { AnalyticsService } from '../analytics.js';
import type { PreparedMultiUserAuth } from '../auth/multi-user-preflight.js';
import type { registerTelemetryRoutes } from '../routes/telemetry.js';
import type { createRunArtifactBaselines } from '../run-artifact-fs.js';
import type { ChatRun } from '../runtimes/chat-run-records.js';
import type { RunTerminationRunService } from '../runtimes/run-termination.js';
import type { createProviderServices } from '../services/providers/index.js';
import type { ProxyUsageObservation } from '../services/usage-ledger.js';
import type { AutomaticDiagnostics } from '../services/automatic-diagnostics.js';
import type { createCredentialSecretVault } from '../services/credentials/secret-vault.js';
import type { createDiagnosticRunObserver } from '../services/diagnostic-faults.js';
import type { ExecutionIsolation } from '../services/execution-isolation/index.js';
import type { createStrategyRunWriteEvidenceRecorder } from '../strategies/od-next/run-write-evidence.js';

/** What the runs cluster reads from the composition root. */
export interface RunsComposeContext {
  db: Database.Database;
  RUNTIME_DATA_DIR: string;
  PROJECTS_DIR: string;
  PROJECT_ROOT: string;
  LANGFUSE_TERMINAL_FALLBACK_DELAY_MS: number;
  multiUser: boolean;
  principalAuth: PreparedMultiUserAuth | null;
  daemonInstanceId: string;
  /** Assigned by the root before this cluster, replaced on reload paths: read at call time. */
  readonly executionIsolation: ExecutionIsolation;
  readonly automaticDiagnostics: AutomaticDiagnostics | null;
  telemetry: Pick<ReturnType<typeof registerTelemetryRoutes>, 'getCachedAppVersion'>;
  analyticsService: AnalyticsService;
  currentAppVersion: () => string;
  currentAppVersionInfo: () => { version?: string | null } | null | undefined;
  observeDiagnosticRun: ReturnType<typeof createDiagnosticRunObserver>;
  strategyWriteEvidence: ReturnType<typeof createStrategyRunWriteEvidenceRecorder>;
  credentialSecretVault: ReturnType<typeof createCredentialSecretVault>;
  providerServices: Pick<ReturnType<typeof createProviderServices>, 'runtime'>;
  runArtifactBaselines: ReturnType<typeof createRunArtifactBaselines>;
  recordRunMemoryVerification: (run: unknown) => void;
  runActorForRun: (runId: string) => RunActor | null;
  runActorForRequest: (req: unknown) => RunActor | null;
  // `server.ts` module helpers (not importable here without a cycle).
  createFinalizedMessageTelemetryReporter: (deps: Record<string, unknown>) => (...args: unknown[]) => unknown;
  shouldReportRunCompletionTelemetryFallbackStatus: (status: unknown) => boolean;
  createSseErrorPayload: (code: string, message: string, init?: Record<string, unknown>) => unknown;
  createSseResponse: (...args: unknown[]) => unknown;
  /** Annotation lifecycle: the work line a run of this actor writes (GitLab projects), else null. */
  annotationLineRefFor?: (projectId: string, actor: AnnotationActorLike | null) => string | null;
  /** Annotation lifecycle: push daemon-made status changes to the team relay. Best-effort. */
  relayAnnotationChanges?: (comments: PreviewComment[]) => void;
}

/** The run registry as its typed consumers see it (see the `design` literal below). */
export type RunsRegistry = ReturnType<typeof createChatRunService>
  & Parameters<typeof createRunAnalyticsLifecycle>[0]['design']['runs']
  & InternalRunRegistry<InternalRunCreateInput, ChatRun>
  & RunTerminationRunService;

export type RunsServices = ReturnType<typeof composeRuns>;

export function composeRuns(host: RunsComposeContext) {
  // Annotation lifecycle: assigned once the run registry exists (below); the
  // registry's terminal hook reads it at call time.
  const annotationLifecycleRef: { current: AnnotationLifecycleService | null } = { current: null };
  const usageLedger = createRunUsageLedger(host.db);
  const runPreferencesStore = createRunPreferencesStore(host.db);
  // P4 retention: `OD_USAGE_RETENTION_DAYS` (default 90), applied at boot and daily.
  const usageRetention = usageRetentionMs();
  importHistoricalRunUsage(usageLedger, path.join(host.RUNTIME_DATA_DIR, 'runs'), { notBefore: Date.now() - usageRetention });
  usageLedger.recoverInterrupted();
  const pruneUsage = () => {
    try { usageLedger.prune(Date.now() - usageRetention); }
    catch (error) { /* guard:swallow-ok pre-existing before #24a; audit when touched */ console.warn(`[usage] retention prune failed: ${error instanceof Error ? error.message : String(error)}`); }
  };
  pruneUsage();
  setInterval(pruneUsage, 24 * 60 * 60_000).unref();
  const proxyUsageSink = (runId: string, report: ProxyUsageObservation) => {
    try { usageLedger.observeProxyUsage(runId, report); }
    catch { /* guard:swallow-ok pre-existing before #24a; audit when touched */ /* proxy accounting is best-effort; the agent stream stays authoritative */ }
  };
  const recordUsageCollectionFailure = createUsageCollectionFailureRecorder<Parameters<typeof usageLedger.observe>[0]>({
    ledger: usageLedger,
    emit: (run, event, data) => design.runs.emit(run, event, data),
  });
  const design = {
    runs: createChatRunService({
      createSseResponse: host.createSseResponse,
      createSseErrorPayload: host.createSseErrorPayload,
      isolation: host.executionIsolation,
      runsLogDir: path.join(host.RUNTIME_DATA_DIR, 'runs'),
      getAppVersionInfo: host.currentAppVersionInfo,
      // Fold committed side effects into a truncation-proof per-run ledger as
      // each event is emitted, so the finalization verdict (retry safety gate,
      // artifact_count, close-status artifactProducedThisRun) does not depend on
      // early tool_use/artifact events surviving the run.events ring buffer.
      onDiagnosticLifecycle: (run, kind, at, errorType) => {
        const incidentId = host.automaticDiagnostics?.record(diagnosticFaultFromLifecycle(run, kind, at, errorType));
        if (incidentId) run.diagnosticIncidentIds = [...new Set([...(run.diagnosticIncidentIds ?? []), incidentId])].slice(-100);
      },
      onEventEmitted: (run, record) => {
        try { usageLedger.observe(run, record); }
        catch { recordUsageCollectionFailure(run, { live: true }); }
        if (record.event === 'start') host.automaticDiagnostics?.trackRun(run.id, {
          sourceId: `run:${run.id}:interrupted:${run.manualResumeAttemptCount ?? 0}:${record.timestamp}`,
          kind: 'active_run', at: record.timestamp, runId: run.id, agentId: run.agentId,
          projectId: run.projectId, conversationId: run.conversationId,
        });
        const fault = host.observeDiagnosticRun(run, record);
        if (fault) {
          const incidentId = host.automaticDiagnostics?.record(fault);
          if (incidentId) run.diagnosticIncidentIds = [...new Set([...(run.diagnosticIncidentIds ?? []), incidentId])].slice(-100);
        }
        if (record.event === 'end') host.automaticDiagnostics?.finishRun(run.id);
        if (record.event === 'run_retry_finished' && (record.data as { retry_result?: unknown } | null)?.retry_result === 'success') {
          host.automaticDiagnostics?.recovered(run.id, record.timestamp);
        }
        if (!run.sideEffectLedger) run.sideEffectLedger = createRunSideEffectLedger();
        foldEventIntoRunSideEffectLedger(run.sideEffectLedger, record);
        host.strategyWriteEvidence.observeToolStream(run);
        if (!run.perRequestUsageLedger) run.perRequestUsageLedger = createRunPerRequestUsageLedger();
        foldEventIntoPerRequestUsageLedger(run.perRequestUsageLedger, record);
        const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
          ? record.data
          : null;
        const promptBudget = data
          ? promptBudgetAnalyticsFromDiagnostic(data as Record<string, unknown>)
          : null;
        if (promptBudget) run.promptBudgetDiagnostics = promptBudget;
      },
      onTerminal: (run, status, terminalAt, origin) => {
        try { usageLedger.settle({ ...run, terminalAt, status }); }
        catch { recordUsageCollectionFailure(run, origin); }
        finally { host.recordRunMemoryVerification(run); }
        // Server-owned annotation status: settle the annotations this run
        // carried (live, or hydrated after a restart). Never throws.
        annotationLifecycleRef.current?.settleRun({ ...run, status });
      },
      beforeFinish: (run, status, _code, _signal, terminalAt) => {
        if (run.deliverableSyntaxValidation?.metrics) {
          run.deliverableSyntaxValidation = {
            ...run.deliverableSyntaxValidation,
            metrics: recordDeliverableSyntaxDelivery({
              previous: run.deliverableSyntaxValidation.metrics,
              terminalAtMs: terminalAt,
            }),
          };
        }
        if (status !== 'failed' && status !== 'canceled') return;
        host.strategyWriteEvidence.finish(run);
        try {
          reconcileStrategyTaskRunTerminal(host.db, { runId: run.id, status });
          const latestTask = getStrategyTaskExecutionByRunId(host.db, run.id);
          if (latestTask) run.strategyTask = projectStrategyTask(latestTask, run.id);
        } catch (error) {
          if (!(error instanceof InvalidFrozenSkillPackageError) && !(error instanceof InvalidStrategyTaskRecordError)) throw error;
          // The Run is already failing closed for the corrupt task state. Do
          // not let terminal reconciliation throw and prevent persistence of
          // that failure, and never attempt any live Skill reconstruction.
        }
      },
    }),
    analytics: host.analyticsService,
    getAppVersion: host.currentAppVersion,
    readAnalyticsContext,
  } as {
    /**
     * `createChatRunService` lives in a `@ts-nocheck` module, so its return
     * type is what tsc could infer from an unannotated body. The typed consumers
     * below each declare the slice they need; the registry is typed as their
     * intersection, which is what checking those calls amounts to.
     */
    runs: RunsRegistry;
    analytics: AnalyticsService;
    getAppVersion: () => string;
    readAnalyticsContext: typeof readAnalyticsContext;
  };
  const taskObservationRollout = createTaskObservationRolloutService({
    db: host.db,
    dataDir: host.RUNTIME_DATA_DIR,
    getRun: (runId: string) => design.runs.get(runId),
    readTelemetry: async () => {
      const appConfig = await readAppConfig(host.RUNTIME_DATA_DIR);
      return {
        prefs: appConfig.telemetry ?? {},
        installationId: appConfig.installationId ?? null,
        appVersionInfo: host.telemetry.getCachedAppVersion(),
      };
    },
    checkpointMappedRun: (runId, reason) => {
      const mappedRun = design.runs.get(runId);
      if (!mappedRun) return;
      design.runs.beginTelemetryDelivery?.(mappedRun);
      design.runs.finalizeTelemetryDelivery?.(mappedRun, {
        langfuse_expected: false,
        langfuse_delivery_status: 'not_expected',
        langfuse_drop_reason: reason,
        langfuse_attempt_count: 0,
      });
    },
  });
  console.info(
    '[telemetry] effective task observation rollout',
    taskObservationRollout.diagnostic(),
  );

  // Tracks runs whose finalized assistant message has already been forwarded
  // so repeated message updates only enter the reporter once. Terminal
  // fallback and delayed final-message writes share this process-local gate;
  // the durable delivery terminal keeps the same guarantee across restarts.
  const reportedRuns = new Set();
  const terminalTelemetryFallbackTimers = new Set<ReturnType<typeof setTimeout>>();

  const reportFinalizedMessage = host.createFinalizedMessageTelemetryReporter({
    design,
    db: host.db,
    dataDir: host.RUNTIME_DATA_DIR,
    reportedRuns,
    taskObservationRollout,
    getAppVersion: host.telemetry.getCachedAppVersion,
  });
  const reportRunCompletionTelemetryFallback = ({
    analyticsContext,
    run,
    status,
  }: {
    analyticsContext: any;
    run: any;
    status: string;
  }) => {
    if (!host.shouldReportRunCompletionTelemetryFallbackStatus(status)) return;
    const timer = setTimeout(() => {
      terminalTelemetryFallbackTimers.delete(timer);
      if (reportedRuns.has(run.id)) return;
      if (run.assistantMessageId) {
        const messageTelemetry = getMessageTelemetryFinalizationState(host.db, run.assistantMessageId);
        // An empty canceled assistant can be marked finalized by the UI without
        // ever claiming a Task delivery. For Task-owned Runs, let the durable gates in
        // reportFinalizedMessage decide whether delivery is already owned.
        if (messageTelemetry.finalizedAt !== null
          && !getStrategyTaskExecutionByRunId(host.db, run.id)) return;
      }
      reportFinalizedMessage(
        {
          id: run.assistantMessageId ?? `${run.id}-terminal`,
          conversationId: run.conversationId,
          endedAt: run.updatedAt,
          role: 'assistant',
          runId: run.id,
          runStatus: status,
        },
        { telemetryFinalized: true },
        {
          analyticsContext,
          conversationId: run.conversationId,
          projectId: run.projectId,
          reportTrigger: 'terminal_fallback',
        },
      );
    }, host.LANGFUSE_TERMINAL_FALLBACK_DELAY_MS);
    terminalTelemetryFallbackTimers.add(timer);
    timer.unref?.();
  };

  // Every physical Run is started through this service so the analytics
  // lifecycle is installed once, for whoever asked for the Run — an HTTP
  // client, an OD Next automatic continuation, a scheduled Automation, or a
  // live-artifact refresh. Starting a Run any other way drops its analytics
  // silently, which is what OPEND-2365 was.
  const runAnalyticsLifecycle = createRunAnalyticsLifecycle({
    db: host.db,
    design,
    paths: { PROJECTS_DIR: host.PROJECTS_DIR, RUNTIME_DATA_DIR: host.RUNTIME_DATA_DIR },
    // The lifecycle hands over the app-config record as it read it; detection reads the per-agent env out of it.
    agents: { detectAgents: (agentCliEnv) => detectAgents(agentCliEnv as Record<string, Record<string, string>> | undefined) },
    telemetry: {
      reportRunCompletionTelemetryFallback,
      resolveRunProjectKindForAnalytics,
      runArtifactBaselines: host.runArtifactBaselines,
      runRetryEventsForAnalytics,
    },
  });
  const internalRunCreation = createInternalRunCreationService<InternalRunCreateInput, ChatRun>({
    runs: design.runs,
    claimAssistantMessage: (run, options) =>
      pinAssistantMessageOnRunCreate(host.db, run, options),
    analyticsLifecycle: runAnalyticsLifecycle,
    // F11c C5: a multi-user daemon refuses a Run that has nobody to act as.
    requireActor: host.multiUser,
    recordRunAnnotations: (run, body, actor) => annotationLifecycleRef.current?.recordRunStart(run, body, actor),
  });
  const annotationLifecycle = createAnnotationLifecycleService({
    db: host.db,
    getRun: (runId) => design.runs.get(runId) ?? null,
    isTerminal: (status) => design.runs.isTerminal(status as ChatRun['status']),
    ...(host.annotationLineRefFor ? { lineRefFor: host.annotationLineRefFor } : {}),
    ...(host.relayAnnotationChanges ? { onChanged: host.relayAnnotationChanges } : {}),
    // Annotations the run carries but will not settle (another work line, or
    // already closed) are named on the run's own stream so the chat can say why.
    onSendNotice: (run, result) => {
      const live = design.runs.get(run.id);
      if (live) design.runs.emit(live, 'diagnostic', { type: 'annotation_send_notice', otherLine: result.otherLine, refusedClosed: result.refusedClosed });
    },
  });
  annotationLifecycleRef.current = annotationLifecycle;
  annotationLifecycle.start();
  const runActorLookup = (runId: string) => design.runs.get(runId)?.actor ?? null;
  // F11c §2.5 — THE credential seam. Strict on a multi-user daemon; local
  // mode reads only this daemon's app-config and has no Native Hub authority.
  const localCredentialSource = createLocalCredentialSource({ readAppConfig, dataDir: host.RUNTIME_DATA_DIR });
  // P1 credential scopes: `OD_CREDENTIAL_SCOPES` (off | prefer | enforce; a typo fails boot,
  // a security switch never degrades silently). The router is the ONE entry for scoped
  // credentials; copilot / custom routes run through P2's `providerServices.runtime`.
  const credentialScopesMode = parseCredentialScopesMode(process.env.OD_CREDENTIAL_SCOPES);
  // #27: `OD_AGENT_GITLAB_READ` (on | off; unset = on). A typo fails boot like
  // OD_CREDENTIAL_SCOPES: a security switch never degrades silently.
  const agentGitLabReadMode = parseAgentGitLabReadMode(process.env.OD_AGENT_GITLAB_READ);
  const credentialRouter = host.multiUser
    ? createCredentialRouter({ mode: credentialScopesMode, policy: 'strict', hub: host.principalAuth!.hub, daemonInstanceId: host.daemonInstanceId, timeoutMs: 5_000 })
    : null;
  const runCredentials = host.multiUser
    ? createHubCredentialSource({
        policy: 'strict',
        hub: host.principalAuth!.hub,
        local: localCredentialSource,
        dataDir: host.RUNTIME_DATA_DIR,
        daemonInstanceId: host.daemonInstanceId,
        ...(credentialRouter ? { router: credentialRouter } : {}),
        providerRuntime: () => host.providerServices.runtime,
        vault: host.credentialSecretVault,
      })
    : localCredentialSource;
  // F15 §5.3 — write-back of CLI-refreshed login files after the terminal frame (L7).
  const loginFileWriteBacks = createLoginFileWriteBacks({
    dataDir: host.RUNTIME_DATA_DIR,
    runCredentials,
    homeAccess: (hubUserId, runId) => host.executionIsolation.homeAccess(hubUserId, runId),
    emit: (run, diagnostic) => {
      const live = design.runs.get(run.id);
      if (live) design.runs.emit(live, 'diagnostic', diagnostic);
    },
    warn: (line) => console.warn(line),
    // #89: a shared rotating login is claimed while its run is queued/running (memory only, never hydrates).
    isRunActive: (runId) => design.runs.isActive(runId),
  });
  // F13a §2.6 — THE media credential seam. Strict holds no path to the shared
  // media-config (local: null); local/fallback wrap today's cascade.
  const localMediaCredentials = host.multiUser
    ? null
    : createLocalMediaCredentialResolver({ projectRoot: host.PROJECT_ROOT });
  const mediaCredentials = createMediaCredentialResolver({
    credentials: runCredentials,
    local: localMediaCredentials,
    multiUser: host.multiUser,
    projectRoot: host.PROJECT_ROOT,
  });
  // F13a §2.6 — the ONE way a media route obtains the actor for a credential:
  // a tool-token grant binds to the RUN's pinned actor (an evicted run yields
  // null → strict refuses), else the request principal.
  const mediaActorForRequest = (req: unknown, grant: { runId?: string } | null): RunActor | null =>
    grant?.runId ? host.runActorForRun(grant.runId) : host.runActorForRequest(req);
  // F13a §4.4(1) — the seam as seen from a run-driven site (#6 prompt voice
  // list, #10 memory extraction): every resolve reports a names-only
  // `media_credential_source` diagnostic on that run. Same gate as the media
  // task route: a not-logged-in local run stays frame-identical.
  const mediaCredentialsForRun = (run: ChatRun | null | undefined) => {
    if (!run) return mediaCredentials;
    if (mediaCredentials.policy === 'local' && !run.actor) return mediaCredentials;
    return observeMediaCredentials(mediaCredentials, (diagnostic) => {
      design.runs.emit(run, 'diagnostic', { ...diagnostic, actorUserId: run.actor?.hubUserId ?? null });
    });
  };
  return {
    usageLedger, runPreferencesStore, usageRetention, pruneUsage, recordUsageCollectionFailure, design,
    taskObservationRollout, reportedRuns, terminalTelemetryFallbackTimers, reportFinalizedMessage,
    reportRunCompletionTelemetryFallback, runAnalyticsLifecycle, internalRunCreation, localCredentialSource,
    credentialScopesMode, agentGitLabReadMode, credentialRouter, runCredentials, localMediaCredentials,
    mediaCredentials, mediaActorForRequest, mediaCredentialsForRun,
    // The root owns these as mutable state and assigns them from here.
    proxyUsageSink, runActorLookup, loginFileWriteBacks, annotationLifecycle,
  };
}
