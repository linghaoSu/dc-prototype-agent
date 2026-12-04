import { describe, expect, it, vi } from 'vitest';

import { createUsageCollectionFailureRecorder } from '../../src/services/usage-collection-failure.js';

const drainMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('usage collection failure recorder', () => {
  it('records a durable record\'s failure without emitting into an event stream it does not have', async () => {
    const ledger = { recordCollectionFailure: vi.fn() };
    const emit = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const record = createUsageCollectionFailureRecorder({ ledger, emit });
    // The shape `backfillDurableTerminal` hands over: state.json, no event ring.
    const durable = { schemaVersion: 1, id: 'run-1', status: 'succeeded' };

    expect(() => record(durable, { live: false })).not.toThrow();
    await drainMicrotasks();

    expect(ledger.recordCollectionFailure).toHaveBeenCalledWith(durable);
    expect(emit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('run-1'));
    warn.mockRestore();
  });

  it('emits one diagnostic per attempt onto a live run, after the current event', async () => {
    const ledger = { recordCollectionFailure: vi.fn() };
    const emit = vi.fn();
    const record = createUsageCollectionFailureRecorder({ ledger, emit });
    const live = { id: 'run-2', events: [], manualResumeAttemptCount: 0 };

    record(live, { live: true });
    record(live, { live: true });
    expect(emit).not.toHaveBeenCalled();
    await drainMicrotasks();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(live, 'diagnostic', expect.objectContaining({
      type: 'usage_collection_failed', code: 'USAGE_COLLECTION_FAILED',
    }));
    live.manualResumeAttemptCount = 1;
    record(live, { live: true });
    await drainMicrotasks();
    expect(emit).toHaveBeenCalledTimes(2);
    expect(ledger.recordCollectionFailure).toHaveBeenCalledTimes(3);
  });
});
