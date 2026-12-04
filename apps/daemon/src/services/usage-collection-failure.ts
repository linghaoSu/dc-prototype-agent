/**
 * What to do when provider usage could not be written for a Run.
 *
 * The failure is always recorded in the ledger. A `usage_collection_failed`
 * diagnostic is emitted only onto a LIVE Run — the in-memory record the run
 * registry owns, with an event ring and connected clients. After a daemon
 * restart, `backfillDurableTerminal` settles usage for a finished Run read back
 * from `state.json`; that record has no event stream to append to, and
 * emitting onto it threw from a microtask nobody could catch (#33). Such a
 * failure is reported to the daemon log instead.
 */
export interface UsageCollectionFailureRun {
  id?: unknown;
  manualResumeAttemptCount?: number | null;
}

export interface UsageCollectionFailureOrigin {
  /** The registry's in-memory Run, as opposed to a record read back from disk. */
  live: boolean;
}

export function createUsageCollectionFailureRecorder<R extends UsageCollectionFailureRun>(deps: {
  ledger: { recordCollectionFailure(run: R): void };
  emit: (run: R, event: 'diagnostic', data: Record<string, unknown>) => unknown;
}): (run: R, origin: UsageCollectionFailureOrigin) => void {
  const diagnosedAttempts = new WeakMap<object, number>();
  return (run, origin) => {
    deps.ledger.recordCollectionFailure(run);
    if (!origin.live) {
      console.warn(`[usage] collection failed for finished run ${String(run.id)}; accounting remains incomplete.`);
      return;
    }
    const attempt = run.manualResumeAttemptCount ?? 0;
    if (diagnosedAttempts.get(run) === attempt) return;
    diagnosedAttempts.set(run, attempt);
    // Emit after the current event has entered the ring. Recording this
    // diagnostic may also encounter the storage failure; the attempt fence
    // prevents recursion while the original observers continue normally.
    queueMicrotask(() => deps.emit(run, 'diagnostic', {
      type: 'usage_collection_failed',
      code: 'USAGE_COLLECTION_FAILED',
      message: 'Provider usage could not be recorded; accounting remains incomplete.',
    }));
  };
}
