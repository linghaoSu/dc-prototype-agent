// #24b step 2 — the termination code never fails silently: each `catch` emits
// a `diagnostic` run event. The full close handler needs a spawned child, so
// the real-run suites cover its branches; this drives the one path that needs
// no child — a late close of a superseded attempt — through a fake context and
// asserts the `finally` releases report, and that a refused emit (the run is
// already finalized) never throws out of the handler.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRun } from '../../src/runtimes/chat-run-records.js';
import { createRunTermination, type RunAttemptContext } from '../../src/runtimes/run-termination.js';

afterEach(() => { vi.restoreAllMocks(); });

function makeContext(overrides: Partial<RunAttemptContext> = {}): { ctx: RunAttemptContext; diagnostics: Array<Record<string, unknown>>; calls: string[] } {
  const diagnostics: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const unreachable = (name: string) => () => { throw new Error(`${name} must not be called on this path`); };
  const run = { id: 'run-1', projectId: 'proj-1', conversationId: 'conv-1', assistantMessageId: 'msg-1', agentId: 'claude', status: 'running', createdAt: 0, updatedAt: 0, events: [], clients: new Set(), processGroupId: null } as unknown as ChatRun;
  const ctx = {
    run,
    chatBody: {},
    agentId: 'claude',
    startChatRun: unreachable('startChatRun'),
    def: { id: 'claude', name: 'Claude', streamFormat: 'json' },
    cwd: null,
    projectRecord: null,
    creds: { hubNames: [], localFallbackAvailable: new Set<string>() },
    lifecycle: { mark: () => undefined },
    runEndHooks: {},
    strategyTaskAtStart: null,
    strategyProtocol: null,
    strategyProtocolResult: null,
    strategyToolUseCount: 0,
    pendingStrategyContinuation: null,
    isIntentResolution: false,
    isOdNextInitialRun: false,
    forceInternalResume: false,
    agentResumeCtx: { isResuming: false, resumeSessionId: null, newSessionId: null },
    agentResumePromptPolicy: { skipTranscript: false, resumeSessionId: null },
    agentCapturesSessionId: false,
    capturedSessionId: null,
    agentSessionCwd: null,
    currentStableHash: 'h',
    currentStableSections: [],
    currentStableSectionsJson: '[]',
    safeModel: null,
    executionProfile: 'chat',
    agentLaunch: { launchPath: null, selectedPath: null },
    runStartTimeMs: 0,
    baselineEntryFile: undefined,
    visibleAssistantText: '',
    child: {},
    spawnedAgentEnv: null,
    isolationHandle: {},
    jsonEventStreamHandler: null,
    acpSession: null,
    acpAttemptTermination: null,
    acpFatalErrorObservedBeforeCancellation: false,
    agentStreamError: null,
    agentStreamErrorObservedBeforeCancellation: false,
    agentStdoutTail: '',
    agentStderrTail: '',
    agentProducedOutput: false,
    trackingSubstantiveOutput: false,
    childStdoutSeen: false,
    artifactQuietShutdownRequested: false,
    watchdogRetryRestarted: false,
    loginFileWriteBackDue: false,
    send: unreachable('send'),
    sendAgentEvent: unreachable('sendAgentEvent'),
    finishRun: unreachable('finishRun'),
    scheduleRetryRestart: unreachable('scheduleRetryRestart'),
    retryAnalyticsBase: () => ({}),
    finalizeRetryTelemetry: () => undefined,
    observedInputTokensForSession: () => null,
    publishNativeSessionRecoveryMetadata: () => undefined,
    persistDeliveredAgentSessionState: () => undefined,
    passDesignCompletionGate: async () => true,
    recordRunTelemetry: (_label: string, record: () => void) => record(),
    applyVisibleOutputMarks: () => undefined,
    // The superseded-attempt path: another retry generation owns the run now.
    attemptStillOwnsRun: () => false,
    revokeToolToken: (reason: string) => { calls.push(`revokeToolToken:${reason}`); },
    unregisterChatAgentEventSink: unreachable('unregisterChatAgentEventSink'),
    beginAcpAttemptTermination: unreachable('beginAcpAttemptTermination'),
    completeCodexEvidenceCollection: () => { calls.push('completeCodexEvidenceCollection'); },
    clearInactivityWatchdog: () => { calls.push('clearInactivityWatchdog'); },
    clearFirstOutputWatchdog: () => { calls.push('clearFirstOutputWatchdog'); },
    clearForcedChildShutdown: () => { calls.push('clearForcedChildShutdown'); },
    flushVisibleAgentStderr: () => { calls.push('flushVisibleAgentStderr'); },
    flushBufferedPlaintextStdout: unreachable('flushBufferedPlaintextStdout'),
    flushAgentTitleMarkerBuffer: unreachable('flushAgentTitleMarkerBuffer'),
    cleanupPromptFile: () => { calls.push('cleanupPromptFile'); },
    releaseProviderLease: () => { calls.push('releaseProviderLease'); },
    db: {},
    design: {
      runs: {
        emit: (_run: unknown, _event: string, data: unknown) => { diagnostics.push(data as Record<string, unknown>); },
        isTerminal: () => false,
        finish: unreachable('runs.finish'),
        cancel: unreachable('runs.cancel'),
        persistState: () => undefined,
        terminateProcessTree: unreachable('runs.terminateProcessTree'),
      },
    },
    PROJECTS_DIR: '/nonexistent',
    BUNDLED_PLUGINS_DIR: '/nonexistent',
    executionIsolation: { kind: 'process', release: async () => { throw new Error('release exploded'); } },
    internalRunCreation: { start: unreachable('internalRunCreation.start'), prepare: unreachable('internalRunCreation.prepare') },
    runCredentials: { policy: 'local' },
    designConformance: { refreshProjectFile: unreachable('refreshProjectFile') },
    odNextExecutionPreflightResolver: null,
    odNextComplexProductionResolver: null,
    loginFileWriteBacks: null,
    reconcileAssistantMessageOnRunEnd: unreachable('reconcileAssistantMessageOnRunEnd'),
    createSseErrorPayload: (code: string, message: string) => ({ message, error: { code } }),
    rewriteKnownAgentStreamError: (_agentId: string, message: string) => message,
    agentFailureIdentity: () => ({ agentName: null }),
    filesystemWriteFileNamesFromRunEvents: () => [],
    filesystemEmptyAnswerFallbackText: () => '',
    ...overrides,
  } as unknown as RunAttemptContext;
  return { ctx, diagnostics, calls };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('run termination: every catch is a diagnostic (#24b step 2)', () => {
  it('a late close of a superseded attempt only revokes its token, and a failed isolation release is reported', async () => {
    const { ctx, diagnostics, calls } = makeContext();
    const termination = createRunTermination(ctx);
    await expect(termination.onChildClose(0, null)).resolves.toBeUndefined();
    await flush();
    expect(calls).toEqual([
      'clearInactivityWatchdog', 'clearFirstOutputWatchdog', 'clearForcedChildShutdown', 'flushVisibleAgentStderr',
      'revokeToolToken:child_exit',
      // the `finally` block still runs for a superseded attempt
      'completeCodexEvidenceCollection', 'cleanupPromptFile', 'releaseProviderLease',
    ]);
    expect(diagnostics).toEqual([{ type: 'isolation_release_failed', message: 'release exploded' }]);
  });

  it('a refused diagnostic emit (run already finalized) is logged, never thrown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx } = makeContext({
      design: { runs: { emit: () => { throw new Error('finalized'); }, isTerminal: () => true, finish: () => undefined, cancel: () => undefined, persistState: () => undefined, terminateProcessTree: async () => undefined } },
    } as unknown as Partial<RunAttemptContext>);
    await expect(createRunTermination(ctx).onChildClose(0, null)).resolves.toBeUndefined();
    await flush();
    expect(warn.mock.calls.some(([line]) => String(line).includes('diagnostic isolation_release_failed not emitted'))).toBe(true);
  });

  it('a combine run (`run.resolve`) leaves its run-tmp to the harvest and releases nothing', async () => {
    const release = vi.fn(async () => undefined);
    const { ctx, diagnostics } = makeContext({ executionIsolation: { kind: 'process', release } } as unknown as Partial<RunAttemptContext>);
    (ctx.run as ChatRun).resolve = { sessionId: 's', path: 'p', scratchRoot: '/tmp/x', cloneRoot: '/tmp/y' };
    await createRunTermination(ctx).onChildClose(0, null);
    await flush();
    expect(release).not.toHaveBeenCalled();
    expect(diagnostics).toEqual([]);
  });
});
