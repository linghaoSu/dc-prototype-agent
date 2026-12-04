import { describe, expect, it, vi } from 'vitest';
import { sealRunActor } from '../../src/auth/principal.js';
import {
  createInternalRunCreationService,
  RunActorMismatchError,
  RunActorRequiredError,
  type InternalPhysicalRun,
  type InternalRunCreateInput,
  type InternalRunRegistry,
} from '../../src/services/internal-run-service.js';

interface TestRun extends InternalPhysicalRun {
  assistantMessageId: string | null;
}

function createHarness(initial: {
  creation?: 'created' | 'reused' | 'conflict';
  claimOk?: boolean;
  claimThrows?: boolean;
  restartOk?: boolean;
  requireActor?: boolean;
} = {}) {
  const run: TestRun = {
    id: 'run-1',
    status: initial.creation === 'reused' ? 'failed' : 'queued',
    assistantMessageId: 'assistant-1',
  };
  const drop = vi.fn();
  const start = vi.fn((startedRun: TestRun, starter: () => Promise<unknown>) => {
    void starter();
    return startedRun;
  });
  const registry: InternalRunRegistry<InternalRunCreateInput, TestRun> = {
    createOrReuse: vi.fn(() => ({
      kind: initial.creation ?? 'created',
      run,
    } as
      | { kind: 'created'; run: TestRun }
      | { kind: 'reused'; run: TestRun }
      | { kind: 'conflict'; run: TestRun })),
    prepareRestart: vi.fn(() => {
      if (initial.restartOk === false) return null;
      run.status = 'queued';
      return run;
    }),
    get: vi.fn(() => null),
    drop,
    start,
    isTerminal: vi.fn((status) => ['succeeded', 'failed', 'canceled'].includes(status)),
  };
  const claimAssistantMessage = vi.fn((
    _claimedRun: TestRun,
    options?: { beforeClaimCommit?: () => void },
  ) => {
    if (initial.claimThrows) throw new Error('claim failed');
    if (initial.claimOk === false) {
      return { ok: false as const, reason: 'active' as const };
    }
    options?.beforeClaimCommit?.();
    return { ok: true as const };
  });
  const install = vi.fn();
  const service = createInternalRunCreationService({
    runs: registry,
    claimAssistantMessage,
    analyticsLifecycle: { install },
    ...(initial.requireActor !== undefined ? { requireActor: initial.requireActor } : {}),
  });
  return { claimAssistantMessage, drop, install, registry, run, service, start };
}

describe('internal run creation service', () => {
  it('creates, claims, and starts a prepared physical run with the same resolved input', async () => {
    const harness = createHarness();
    const meta: InternalRunCreateInput = {
      projectId: 'project-1',
      conversationId: 'conversation-1',
      agentId: 'codex',
      currentPrompt: 'Build the page',
      appliedPluginSnapshotId: 'snapshot-1',
      sessionMode: 'design',
      analyticsHints: { sourceRunId: 'run-0' },
    };
    const prepared = harness.service.prepare({ meta });

    expect(prepared).toEqual({
      kind: 'ready',
      run: harness.run,
      creationKind: 'created',
      resumed: false,
    });
    expect(harness.registry.createOrReuse).toHaveBeenCalledWith(meta);
    expect(harness.claimAssistantMessage).toHaveBeenCalledOnce();

    const starter = vi.fn(async () => undefined);
    if (prepared.kind !== 'ready') throw new Error('expected ready run');
    harness.service.start(
      prepared.run,
      { body: { ...meta }, requestAnalyticsContext: null },
      starter,
      null,
    );
    expect(harness.start).toHaveBeenCalledOnce();
    expect(starter).toHaveBeenCalledWith(harness.run);
  });

  // Every physical Run is started here, so this is the one place that can
  // guarantee analytics without each caller remembering to ask for it. Four
  // daemon-internal callers used to start Runs another way and reported
  // nothing at all (OPEND-2365).
  it('arms the analytics lifecycle for the run before it starts', async () => {
    const harness = createHarness();
    const starter = vi.fn(async () => undefined);
    const facts = {
      body: { projectId: 'project-1' },
      requestAnalyticsContext: {
        deviceId: 'device-1',
        sessionId: 'session-1',
        clientType: 'web' as const,
        locale: 'en',
        requestId: null,
      },
      creationKind: 'created' as const,
      resumed: false,
    };

    harness.service.start(harness.run, facts, starter, null);

    expect(harness.install).toHaveBeenCalledWith({ ...facts, run: harness.run });
    expect(harness.install.mock.invocationCallOrder[0]!)
      .toBeLessThan(harness.start.mock.invocationCallOrder[0]!);
  });

  it('starts the run even when no caller identity is available', async () => {
    // A scheduled Automation has nobody to attribute the Run to. It still goes
    // through the one start path so the Run is never silently uninstrumented
    // for a reason other than "there was no identity".
    const harness = createHarness();
    const starter = vi.fn(async () => undefined);

    harness.service.start(harness.run, { body: {}, requestAnalyticsContext: null }, starter, null);

    expect(harness.install).toHaveBeenCalledOnce();
    expect(harness.start).toHaveBeenCalledOnce();
  });

  it('drops an optimistic run when the assistant ownership claim is rejected', () => {
    const harness = createHarness({ claimOk: false });
    const beforeClaimCommit = vi.fn();

    expect(harness.service.prepare({ meta: {}, beforeClaimCommit })).toEqual({
      kind: 'assistant_claim_conflict',
      run: harness.run,
      reason: 'active',
    });
    expect(beforeClaimCommit).not.toHaveBeenCalled();
    expect(harness.drop).toHaveBeenCalledWith(harness.run);
    expect(harness.start).not.toHaveBeenCalled();
  });

  it('runs message seeding inside a successful ownership claim', () => {
    const harness = createHarness();
    const beforeClaimCommit = vi.fn();

    expect(harness.service.prepare({ meta: {}, beforeClaimCommit }).kind).toBe('ready');
    expect(beforeClaimCommit).toHaveBeenCalledOnce();
    expect(beforeClaimCommit).toHaveBeenCalledWith(harness.run);
  });

  it('drops an optimistic run when the claim transaction throws', () => {
    const harness = createHarness({ claimThrows: true });

    expect(() => harness.service.prepare({ meta: {} })).toThrow('claim failed');
    expect(harness.drop).toHaveBeenCalledWith(harness.run);
    expect(harness.start).not.toHaveBeenCalled();
  });

  it('returns an existing idempotent run without claiming or starting it', () => {
    const harness = createHarness({ creation: 'reused' });

    expect(harness.service.prepare({ meta: {} })).toEqual({
      kind: 'reused',
      run: harness.run,
    });
    expect(harness.claimAssistantMessage).not.toHaveBeenCalled();
    expect(harness.start).not.toHaveBeenCalled();
  });

  it('reclaims and rearms an eligible resumed run before it can start', () => {
    const harness = createHarness({ creation: 'reused' });

    expect(harness.service.prepare({
      meta: {},
      resume: { requested: true, canResume: () => true },
    })).toEqual({
      kind: 'ready',
      run: harness.run,
      creationKind: 'reused',
      resumed: true,
    });
    expect(harness.claimAssistantMessage).toHaveBeenCalledWith(
      harness.run,
      expect.objectContaining({ status: 'queued' }),
    );
    expect(harness.registry.prepareRestart).toHaveBeenCalledWith(harness.run);
  });

  it('preserves a reused terminal run when resume eligibility fails', () => {
    const harness = createHarness({ creation: 'reused' });

    expect(harness.service.prepare({
      meta: {},
      resume: { requested: true, canResume: () => false },
    })).toEqual({ kind: 'resume_not_allowed', run: harness.run });
    expect(harness.drop).not.toHaveBeenCalled();
    expect(harness.claimAssistantMessage).not.toHaveBeenCalled();
  });

  function actor(id: string, key = 'fixture-runtime-key') {
    return sealRunActor({ hubUserId: id, runtimeKey: key, username: id, hubUrl: 'https://hub.example.test', origin: 'principal' });
  }

  it('rejects another persisted owner before eligibility, assistant claim or restart', () => {
    const h = createHarness({ creation: 'reused', requireActor: true });
    h.run.actorUserId = 'a';
    const canResume = vi.fn(() => true);
    expect(() => h.service.prepare({ meta: {}, actor: actor('b'), resume: { requested: true, canResume } })).toThrow(RunActorMismatchError);
    expect(canResume).not.toHaveBeenCalled();
    expect(h.claimAssistantMessage).not.toHaveBeenCalled();
    expect(h.registry.prepareRestart).not.toHaveBeenCalled();
    expect(h.run).toMatchObject({ status: 'failed', actorUserId: 'a' });
    expect(h.run.actor).toBeUndefined();
    expect(h.drop).not.toHaveBeenCalled();
    expect(h.install).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it.each([null, undefined])('requires the original native reuse actor when it is %s', originalActor => {
    const h = createHarness({ creation: 'reused', requireActor: true });
    h.run.actorUserId = 'a';
    const canResume = vi.fn(() => true);
    expect(() => h.service.prepare({ meta: {}, ...(originalActor === null ? { actor: null } : {}), resume: { requested: true, canResume } })).toThrow(RunActorRequiredError);
    expect(canResume).not.toHaveBeenCalled();
    expect(h.claimAssistantMessage).not.toHaveBeenCalled();
    expect(h.registry.prepareRestart).not.toHaveBeenCalled();
    expect(h.run.status).toBe('failed');
  });

  it('checks ordinary reused responses before returning another owner run', () => {
    const h = createHarness({ creation: 'reused', requireActor: true });
    h.run.actorUserId = 'a';
    expect(() => h.service.prepare({ meta: {}, actor: actor('b') })).toThrow(RunActorMismatchError);
    expect(h.claimAssistantMessage).not.toHaveBeenCalled();
    expect(h.registry.prepareRestart).not.toHaveBeenCalled();
  });

  it('preserves legacy local omitted-actor preparation and rejects a supplied missing owner', () => {
    const legacy = createHarness({ creation: 'reused' });
    legacy.run.actorUserId = 'a';
    expect(legacy.service.prepare({ meta: {}, resume: { requested: true, canResume: () => true } }).kind).toBe('ready');
    const explicit = createHarness({ creation: 'reused' });
    explicit.run.actorUserId = 'a';
    expect(() => explicit.service.prepare({ meta: {}, actor: null, resume: { requested: true, canResume: () => true } })).toThrow(RunActorMismatchError);
    expect(explicit.claimAssistantMessage).not.toHaveBeenCalled();
    expect(explicit.registry.prepareRestart).not.toHaveBeenCalled();
  });

  it('allows the same owner with a rotated key and pins the new credential only at start', () => {
    const h = createHarness({ creation: 'reused', requireActor: true });
    const oldActor = actor('a', 'fixture-old-key');
    const rotated = actor('a', 'fixture-new-key');
    h.run.actorUserId = 'a';
    h.run.actor = oldActor;
    expect(h.service.prepare({ meta: {}, actor: rotated, resume: { requested: true, canResume: () => true } })).toMatchObject({ kind: 'ready', resumed: true });
    expect(h.run.actor).toBe(oldActor);
    h.service.start(h.run, { body: {}, requestAnalyticsContext: null }, async () => undefined, rotated);
    expect(h.run.actor).toBe(rotated);
    expect(h.run.actorUserId).toBe('a');
  });
});
