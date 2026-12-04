/**
 * Daemon-internal seam for preparing and starting one physical chat Run.
 *
 * HTTP routes remain responsible for parsing, authorization, snapshot
 * resolution, response formatting, and lifecycle observers. Callers hand this
 * service the already-resolved run identity/prompt/session inputs so a future
 * coordinator can reuse the same create -> claim -> start transaction without
 * calling the daemon through HTTP.
 */
import type { RunActor } from '../auth/principal.js';
import type { RunAnalyticsFacts } from './run-analytics-lifecycle.js';

/**
 * F11c invariant C5: `run.actor` is pinned once, at this choke point. A daemon
 * that requires an actor (`OD_MULTI_USER=1`) refuses to start a Run without one
 * BEFORE analytics install and BEFORE the registry start, so nothing observes a
 * Run that could not have acted as anyone.
 */
export class RunActorRequiredError extends Error {
  readonly code = 'RUN_ACTOR_REQUIRED' as const;
  constructor(message = 'a run actor is required to start a Run on a multi-user daemon') {
    super(message);
    this.name = 'RunActorRequiredError';
  }
}

/** An idempotent replay or resume presented an actor for another hub user. */
export class RunActorMismatchError extends Error {
  readonly code = 'RUN_ACTOR_MISMATCH' as const;
  constructor(message = 'this Run belongs to another user') {
    super(message);
    this.name = 'RunActorMismatchError';
  }
}

/**
 * `RunAnalyticsFacts` is a REQUIRED argument of `start` on purpose. Analytics
 * used to be installed by whichever caller remembered to do it, and four
 * daemon-internal Run creators silently reported nothing (OPEND-2365). Making
 * the facts part of the start contract means a new caller has to state its
 * analytics identity — including stating that it has none — instead of dropping
 * the Run. The type is owned by the lifecycle so the choke point and the
 * lifecycle cannot drift apart.
 */
export interface InternalRunCreateInput extends Record<string, unknown> {
  /** Daemon-owned nonce shared by this run's keyed host protocol markers. */
  doneKey?: string;
  projectId?: string;
  conversationId?: string;
  userMessageId?: string | undefined;
  assistantMessageId?: string;
  clientRequestId?: string;
  requestFingerprint?: string;
  agentId?: string;
  pluginId?: string;
  appliedPluginSnapshotId?: string;
  message?: string;
  currentPrompt?: string;
  sessionMode?: string;
  analyticsHints?: Record<string, unknown>;
  /** F14g §5.3: set by the resolve service for a combine run; never accepted from HTTP callers. */
  resolve?: { sessionId: string; path: string; scratchRoot: string } | null;
  /** Daemon-owned immutable OD Next task input descriptor; never accepted from callers. */
  odNextTaskInputSnapshot?: {
    taskExecutionId: string;
    snapshotDir: string;
    manifestSha256: string;
  } | null;
}

export interface InternalPhysicalRun {
  id: string;
  status: string;
  /** F11c: sealed run actor; in-memory only. */
  actor?: RunActor | null;
  /** F11c: the only persisted actor field. */
  actorUserId?: string | null;
}

export interface InternalRunAnalyticsLifecycle<TRun> {
  install(input: RunAnalyticsFacts & { run: TRun }): void;
}

export interface InternalRunRegistry<
  TMeta extends InternalRunCreateInput,
  TRun extends InternalPhysicalRun,
> {
  createOrReuse(meta: TMeta):
    | { kind: 'created'; run: TRun }
    | { kind: 'reused'; run: TRun }
    | { kind: 'conflict'; run: TRun };
  prepareRestart(run: TRun): TRun | null;
  get(id: string): TRun | null;
  drop(run: TRun): void;
  start(run: TRun, starter: () => Promise<unknown>): TRun;
  isTerminal(status: TRun['status']): boolean;
}

export interface AssistantRunClaimOptions {
  status?: string;
  beforeClaimCommit?: () => void;
  isRunActive?: (runId: string) => boolean;
}

export type AssistantRunClaimResult = {
  ok: boolean;
  reason?: 'active' | 'scope';
};

export interface PrepareInternalRunInput<TMeta extends InternalRunCreateInput, TRun> {
  meta: TMeta;
  /** Original caller identity for reuse; omitted only by legacy local callers. */
  actor?: RunActor | null;
  /**
   * Runs inside the assistant-message claim transaction. The newly allocated
   * physical Run is supplied so a logical coordinator can CAS-claim that exact
   * id before either record becomes visible.
   */
  beforeClaimCommit?: (run: TRun) => void;
  resume?: {
    requested: boolean;
    canResume: (run: TRun) => boolean;
  };
}

export type PreparedInternalRunResult<TRun> =
  | { kind: 'ready'; run: TRun; creationKind: 'created' | 'reused'; resumed: boolean }
  | { kind: 'reused'; run: TRun }
  | { kind: 'idempotency_conflict'; run: TRun }
  | { kind: 'resume_not_allowed'; run: TRun }
  | { kind: 'assistant_claim_conflict'; run: TRun; reason?: 'active' | 'scope' };

export interface InternalRunCreationService<
  TMeta extends InternalRunCreateInput,
  TRun extends InternalPhysicalRun,
> {
  prepare(input: PrepareInternalRunInput<TMeta, TRun>): PreparedInternalRunResult<TRun>;
  /**
   * `actor` is REQUIRED (F11c). A caller with no identity to act as — a
   * scheduled Automation, a background refresh — passes `null` explicitly; a
   * multi-user daemon then refuses with `RunActorRequiredError`.
   */
  start(
    run: TRun,
    analytics: RunAnalyticsFacts,
    starter: (run: TRun) => Promise<unknown>,
    actor: RunActor | null,
  ): TRun;
}

export function createInternalRunCreationService<
  TMeta extends InternalRunCreateInput,
  TRun extends InternalPhysicalRun,
>(deps: {
  runs: InternalRunRegistry<TMeta, TRun>;
  claimAssistantMessage: (
    run: TRun,
    options?: AssistantRunClaimOptions,
  ) => AssistantRunClaimResult;
  /**
   * Armed for every physical Run this service starts, whoever asked for it.
   * Required: an optional dependency would let a future factory construct this
   * service, satisfy the `.runs.start` guard, and still emit nothing. A harness
   * that wants silence injects a no-op lifecycle and says so.
   */
  analyticsLifecycle: InternalRunAnalyticsLifecycle<TRun>;
  /** `OD_MULTI_USER=1`: refuse a Run with no actor (F11c C4/C5). */
  requireActor?: boolean;
  /**
   * Annotation lifecycle: records which review annotations this run carries
   * (from the request body) once its actor is pinned, before the child can
   * start. Every physical Run passes here, so no run can carry annotations
   * the daemon does not know about. Best-effort: a failure is logged and the
   * run still starts.
   */
  recordRunAnnotations?: (run: TRun, body: Record<string, unknown>, actor: RunActor | null) => void;
}): InternalRunCreationService<TMeta, TRun> {
  const isRunActive = (runId: string): boolean => {
    const existing = deps.runs.get(runId);
    return Boolean(existing && !deps.runs.isTerminal(existing.status));
  };

  const prepare = (
    input: PrepareInternalRunInput<TMeta, TRun>,
  ): PreparedInternalRunResult<TRun> => {
    const creation = deps.runs.createOrReuse(input.meta);
    if (creation.kind === 'conflict') {
      return { kind: 'idempotency_conflict', run: creation.run };
    }

    const run = creation.run;
    if (creation.kind === 'reused') {
      // Reuse can claim an assistant and reset durable restart state. Check
      // the original caller before either mutation, without replacing the
      // owner or refreshing its credentials until the eventual start.
      if (deps.requireActor === true && input.actor == null) throw new RunActorRequiredError();
      if (input.actor !== undefined) {
        if (run.actorUserId && input.actor?.hubUserId !== run.actorUserId) throw new RunActorMismatchError();
        if (run.actor && input.actor && run.actor.hubUserId !== input.actor.hubUserId) throw new RunActorMismatchError();
      }
      if (!input.resume?.requested) return { kind: 'reused', run };
      if (!input.resume.canResume(run)) return { kind: 'resume_not_allowed', run };

      const claim = deps.claimAssistantMessage(run, {
        status: 'queued',
        isRunActive,
      });
      if (!claim.ok) {
        return {
          kind: 'assistant_claim_conflict',
          run,
          ...(claim.reason ? { reason: claim.reason } : {}),
        };
      }
      if (!deps.runs.prepareRestart(run)) {
        return { kind: 'resume_not_allowed', run };
      }
      return { kind: 'ready', run, creationKind: 'reused', resumed: true };
    }

    let claim: AssistantRunClaimResult;
    try {
      claim = deps.claimAssistantMessage(run, {
        ...(input.beforeClaimCommit
          ? { beforeClaimCommit: () => input.beforeClaimCommit?.(run) }
          : {}),
        isRunActive,
      });
    } catch (error) {
      // The registry create is optimistic. A failed ownership transaction must
      // not leave a physical Run that can be listed, streamed, or reconciled.
      deps.runs.drop(run);
      throw error;
    }
    if (!claim.ok) {
      deps.runs.drop(run);
      return {
        kind: 'assistant_claim_conflict',
        run,
        ...(claim.reason ? { reason: claim.reason } : {}),
      };
    }
    return { kind: 'ready', run, creationKind: 'created', resumed: false };
  };

  return {
    prepare,
    start(run, analytics, starter, actor) {
      // F11c C5 — pin the actor first. A first start sets it; an HTTP resume by
      // the same user refreshes a rotated runtime key; another user is refused.
      if (deps.requireActor === true && actor === null) throw new RunActorRequiredError();
      if (run.actor && actor && run.actor.hubUserId !== actor.hubUserId) throw new RunActorMismatchError();
      // Hydration deliberately restores only the owner id, never a runtime
      // key. Require that same owner before a resume can install new authority.
      if (run.actorUserId && (actor ?? run.actor)?.hubUserId !== run.actorUserId) throw new RunActorMismatchError();
      if (actor !== null) run.actor = actor;
      run.actor ??= null;
      run.actorUserId = run.actor?.hubUserId ?? null;
      if (deps.recordRunAnnotations) {
        try {
          deps.recordRunAnnotations(run, analytics.body, run.actor ?? null);
        } catch (error) {
          console.warn('[runs] annotation send record failed', error);
        }
      }
      // Before the child is spawned: `run_created` describes a Run that has
      // been accepted, and the terminal half must already be attached when the
      // Run settles — including a Run that fails on its first tick.
      deps.analyticsLifecycle.install({ ...analytics, run });
      return deps.runs.start(run, () => starter(run));
    },
  };
}
