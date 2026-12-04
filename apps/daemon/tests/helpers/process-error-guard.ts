/**
 * Every daemon test file fails when its process sees an uncaught exception or
 * an unhandled rejection.
 *
 * Vitest reports such an error as an "Unhandled Error" but still marks every
 * test passed, so a daemon microtask that throws after its test finished went
 * unnoticed for weeks (#33, #36). `tests/setup.ts` installs this guard for
 * every file; the file's `afterAll` turns anything collected into a failure
 * that prints each stack.
 *
 * A file whose subject IS process-level fatal handling (it raises uncaught
 * errors on purpose and asserts what the handler does) calls
 * `declareUncaughtExceptionsExpected()` at module scope. The guard then never
 * attaches its listeners there, so it cannot change the handler count or the
 * delivery order that file asserts on.
 */
let uncaughtExpected = false;

export function declareUncaughtExceptionsExpected(): void {
  uncaughtExpected = true;
}

export interface ProcessErrorGuard {
  /** Attach the listeners, unless the file declared uncaught errors expected. */
  start(): void;
  /** Detach and return what was collected, after letting late work settle. */
  stop(): Promise<string[]>;
}

/** How long a file's late microtasks and timers get to surface after its tests. */
const SETTLE_MS = 50;

export function createProcessErrorGuard(): ProcessErrorGuard {
  const collected: string[] = [];
  let attached = false;
  const record = (kind: string) => (error: unknown) => {
    collected.push(`${kind}: ${error instanceof Error ? error.stack ?? `${error.name}: ${error.message}` : String(error)}`);
  };
  const onException = record('uncaughtException');
  const onRejection = record('unhandledRejection');
  return {
    start() {
      if (uncaughtExpected || attached) return;
      attached = true;
      process.on('uncaughtException', onException);
      process.on('unhandledRejection', onRejection);
    },
    async stop() {
      if (!attached) return [];
      await new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS));
      process.off('uncaughtException', onException);
      process.off('unhandledRejection', onRejection);
      attached = false;
      return collected.splice(0);
    },
  };
}
