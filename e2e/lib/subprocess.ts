import { execFile, spawnSync, type ExecFileOptions, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process';

/**
 * Synchronous subprocess run for e2e cases, with the budget taken from
 * `@/timeouts` (CI-scaled) and a failure that names what happened.
 *
 * `spawnSync` reports a timed-out or unstartable child through `error` and
 * `status: null`; callers that read only `status` turn a timeout into "exit
 * code N" — or, where a non-zero exit is the expected outcome (a refused git
 * push), into a passing assertion. `runSync` throws for those two cases with
 * the elapsed time, the budget and both stream tails, and returns every
 * ordinary exit, whatever its code. Mirrors `apps/daemon/tests/helpers/subprocess.ts`.
 *
 * `runSync` blocks the event loop: never point it at a server that lives in
 * the test process (the fake GitLab, a fake hub, an in-process daemon) — the
 * server cannot answer, so the call only ever times out. Use `runAsync`.
 */
export interface SyncOutcome {
  label: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  budgetMs: number;
}

const tail = (text: string): string => (text.length > 2_000 ? `…${text.slice(-2_000)}` : text);

export function describeSync(outcome: SyncOutcome, headline?: string): string {
  const what = headline ?? (outcome.signal
    ? `killed by ${outcome.signal} after ${outcome.elapsedMs} ms`
    : `exited ${outcome.status} after ${outcome.elapsedMs} ms`);
  return [
    `${outcome.label}: ${what} (budget ${outcome.budgetMs} ms${process.env.CI ? ', CI-scaled by @/timeouts' : ''})`,
    `stdout (last 2000 chars): ${outcome.stdout ? `\n${tail(outcome.stdout)}` : '(empty)'}`,
    `stderr (last 2000 chars): ${outcome.stderr ? `\n${tail(outcome.stderr)}` : '(empty)'}`,
  ].join('\n');
}

const stdioOverflow = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

export function runSync(label: string, file: string, args: readonly string[], budgetMs: number, options: Omit<SpawnSyncOptions, 'timeout' | 'encoding'> = {}): SyncOutcome {
  const started = performance.now();
  const result = spawnSync(file, [...args], { ...options, encoding: 'utf8', timeout: budgetMs }) as SpawnSyncReturns<string>;
  const outcome: SyncOutcome = {
    label,
    status: result.status,
    signal: result.signal,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    elapsedMs: Math.round(performance.now() - started),
    budgetMs,
  };
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ETIMEDOUT') throw new Error(describeSync(outcome, `timed out after ${outcome.elapsedMs} ms`));
  if (code === 'ENOBUFS' || code === stdioOverflow) throw new Error(describeSync(outcome, `output exceeded maxBuffer after ${outcome.elapsedMs} ms`));
  if (result.error) throw new Error(describeSync(outcome, `could not start (${code ?? 'error'}: ${result.error.message})`));
  return outcome;
}

/**
 * `runSync` without blocking the event loop — required whenever the child
 * talks to a server running in this test process. Same contract: throws on a
 * timeout, an output overflow or a child that could not start, and resolves
 * with every ordinary exit.
 */
export function runAsync(label: string, file: string, args: readonly string[], budgetMs: number, options: Omit<ExecFileOptions, 'timeout' | 'encoding'> & { stdin?: string } = {}): Promise<SyncOutcome> {
  const { stdin, ...execOptions } = options;
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = execFile(file, [...args], { maxBuffer: 4 * 1024 * 1024, ...execOptions, encoding: 'utf8', timeout: budgetMs }, (error, stdout, stderr) => {
      const failed = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null; code?: number | string | null }) | null;
      const outcome: SyncOutcome = {
        label,
        status: failed ? (typeof failed.code === 'number' ? failed.code : null) : 0,
        signal: failed?.signal ?? null,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        elapsedMs: Math.round(performance.now() - started),
        budgetMs,
      };
      if (failed?.code === stdioOverflow) reject(new Error(describeSync(outcome, `output exceeded maxBuffer after ${outcome.elapsedMs} ms`)));
      else if (failed && typeof failed.code === 'string') reject(new Error(describeSync(outcome, `could not start (${failed.code}: ${failed.message})`)));
      else if (failed?.killed && outcome.elapsedMs >= budgetMs) reject(new Error(describeSync(outcome, `timed out after ${outcome.elapsedMs} ms`)));
      else resolve(outcome);
    });
    child.stdin?.end(stdin);
  });
}

/**
 * For a hand-rolled `execFile` catch block: the exit status of a child that
 * exited on its own. A signal death (an `execFile` timeout included), an
 * output overflow or a child that never started throws a described error
 * rather than becoming "exit 1". Mirrors daemon `exitCodeOrThrow`.
 */
export function exitStatusOrThrow(error: unknown, label = 'subprocess'): number {
  const failed = error as { code?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown } | null;
  if (typeof failed?.code === 'number') return failed.code;
  const headline = failed?.code === stdioOverflow
    ? 'output exceeded maxBuffer (killed)'
    : typeof failed?.code === 'string'
      ? `could not start (${failed.code}: ${String(failed.message ?? '')})`
      : failed?.signal ? `killed by ${String(failed.signal)}` : `failed without an exit status (${String(failed?.message ?? failed)})`;
  throw new Error([
    `${label}: ${headline}`,
    `stdout (last 2000 chars): ${failed?.stdout ? `\n${tail(String(failed.stdout))}` : '(empty)'}`,
    `stderr (last 2000 chars): ${failed?.stderr ? `\n${tail(String(failed.stderr))}` : '(empty)'}`,
  ].join('\n'));
}
