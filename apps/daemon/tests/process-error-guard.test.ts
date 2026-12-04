import { afterEach, describe, expect, it, vi } from 'vitest';

import { createProcessErrorGuard } from './helpers/process-error-guard.js';

// The guard's listeners are captured and invoked directly: emitting a real
// 'uncaughtException' would also reach Vitest's own handler and fail the run.
function captureListeners() {
  const listeners = new Map<string, (error: unknown) => void>();
  const on = vi.spyOn(process, 'on').mockImplementation(((event: string, listener: (error: unknown) => void) => {
    listeners.set(event, listener);
    return process;
  }) as typeof process.on);
  const off = vi.spyOn(process, 'off').mockImplementation(((event: string) => {
    listeners.delete(event);
    return process;
  }) as typeof process.off);
  return { listeners, on, off };
}

afterEach(() => vi.restoreAllMocks());

describe('process error guard', () => {
  it('returns every uncaught exception and unhandled rejection with its stack, then detaches', async () => {
    const { listeners } = captureListeners();
    const guard = createProcessErrorGuard();
    guard.start();
    listeners.get('uncaughtException')!(new TypeError("Cannot read properties of undefined (reading 'push')"));
    listeners.get('unhandledRejection')!('rejected with a string');

    const errors = await guard.stop();

    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/^uncaughtException: TypeError: Cannot read properties of undefined \(reading 'push'\)\n\s+at /);
    expect(errors[1]).toBe('unhandledRejection: rejected with a string');
    expect(listeners.size).toBe(0);
  });

  it('reports nothing for a clean file', async () => {
    captureListeners();
    const guard = createProcessErrorGuard();
    guard.start();
    await expect(guard.stop()).resolves.toEqual([]);
  });
});
