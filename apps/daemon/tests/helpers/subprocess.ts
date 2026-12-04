/**
 * Failure budgets and diagnostics for the subprocesses a daemon test starts
 * itself: the `od` CLI, fake agent CLIs, helper node scripts.
 *
 * A test's subprocess timeout is a failure budget, not an expected duration
 * (docs/testing/test-efficiency.zh-CN.md, "真实等待"). The shared CI Runner
 * has needed several seconds just to cold-start a second Node process (job
 * 2933504: 142 s in Vitest's import phase alone), so `subprocessBudgetMs`
 * doubles the local budget under `CI` with a 30 s floor — the same 2x the e2e
 * suites take from `e2e/lib/timeouts.ts`.
 *
 * The other half is diagnosability. Node's `execFile` reports a timed-out
 * child as `killed` with signal SIGTERM and `code: null`, and the ad-hoc
 * helpers this replaces turned that into "exit 1, empty stdout" — on a slow
 * Runner indistinguishable from a CLI that failed (job 2932643). Here a
 * child that could not start or ran past its budget always throws a
 * `SubprocessFailure` whose message names what happened, the elapsed time,
 * the budget and the tail of both streams. A child that exits on its own,
 * with any code, returns normally: exit codes are often the thing under test.
 *
 * The budget never outlasts the running test: it is capped at the time the
 * test has left (minus a 2 s margin), so the subprocess's own diagnostic —
 * not Vitest's bare "Test timed out" — is what a slow Runner produces.
 */

import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TestRunner } from 'vitest';

const HELPERS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DAEMON_ROOT = path.resolve(HELPERS_DIR, '../..');
const CLI_SRC = path.join(DAEMON_ROOT, 'src/cli.ts');
const TSX_CLI = path.resolve(DAEMON_ROOT, '../../node_modules/tsx/dist/cli.mjs');

const CI_FLOOR_MS = 30_000;
const TEST_MARGIN_MS = 2_000;
const TAIL_CHARS = 2_000;

/** The budget to pass as `timeout`: the local value, or twice it (at least 30 s) under CI. */
export function subprocessBudgetMs(localMs: number, env: NodeJS.ProcessEnv = process.env): number {
  if (!Number.isFinite(localMs) || localMs <= 0) throw new Error('a subprocess budget must be a positive number of milliseconds');
  return env.CI ? Math.max(localMs * 2, CI_FLOOR_MS) : localMs;
}

/** Milliseconds the running Vitest test has left before its own timeout, minus a margin; null outside a test. */
export function remainingTestBudgetMs(now: number = Date.now()): number | null {
  const test = TestRunner.getCurrentTest();
  const startTime = test?.result?.startTime;
  if (!test?.timeout || typeof startTime !== 'number') return null;
  return Math.max(1, test.timeout - (now - startTime) - TEST_MARGIN_MS);
}

export interface SubprocessOutcome {
  command: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  /** The budget actually applied, after CI scaling. */
  budgetMs: number;
  /** The budget the caller asked for locally. */
  localBudgetMs: number;
  /** Set when the running test's remaining time, not the scaled budget, decided `budgetMs`. */
  cappedByTest?: boolean;
}

export type SubprocessFailureKind = 'start' | 'timeout' | 'overflow';

const tail = (text: string): string => (text.length > TAIL_CHARS ? `…${text.slice(-TAIL_CHARS)}` : text);

/** Multi-line account of a subprocess for an assertion or failure message. */
export function describeSubprocess(outcome: SubprocessOutcome, failure?: { kind: SubprocessFailureKind; reason?: string }, env: NodeJS.ProcessEnv = process.env): string {
  const ciBudget = env.CI
    ? `the CI budget: ${outcome.localBudgetMs} ms locally, scaled x2 with a ${CI_FLOOR_MS} ms floor`
    : `local budget; CI=true would allow ${subprocessBudgetMs(outcome.localBudgetMs, { CI: 'true' })} ms`;
  const budget = outcome.cappedByTest
    ? `budget ${outcome.budgetMs} ms, capped to what the test had left before its own timeout; ${ciBudget}`
    : `budget ${outcome.budgetMs} ms, ${ciBudget}`;
  const headline = failure?.kind === 'start'
    ? `could not start (${failure.reason ?? 'unknown error'})`
    : failure?.kind === 'overflow'
      ? `output exceeded maxBuffer after ${outcome.elapsedMs} ms (killed)`
    : failure?.kind === 'timeout'
      ? `timed out after ${outcome.elapsedMs} ms (${budget}); killed with ${outcome.signal ?? 'SIGTERM'}`
      : outcome.signal
        ? `killed by ${outcome.signal} after ${outcome.elapsedMs} ms (budget ${outcome.budgetMs} ms)`
        : `exited ${outcome.code} after ${outcome.elapsedMs} ms (budget ${outcome.budgetMs} ms)`;
  return [
    `${outcome.command}: ${headline}`,
    `stdout (last ${TAIL_CHARS} chars): ${outcome.stdout ? `\n${tail(outcome.stdout)}` : '(empty)'}`,
    `stderr (last ${TAIL_CHARS} chars): ${outcome.stderr ? `\n${tail(outcome.stderr)}` : '(empty)'}`,
  ].join('\n');
}

/** A subprocess that never ran, ran past its budget, or overflowed its output buffer. Never an expected test outcome. */
export class SubprocessFailure extends Error {
  readonly kind: SubprocessFailureKind;
  readonly outcome: SubprocessOutcome;
  constructor(kind: SubprocessFailureKind, outcome: SubprocessOutcome, reason?: string) {
    super(describeSubprocess(outcome, { kind, ...(reason ? { reason } : {}) }));
    this.name = 'SubprocessFailure';
    this.kind = kind;
    this.outcome = outcome;
  }
}

/**
 * The `timeout` for a hand-rolled `execFile` that cannot move to `runSubprocess`:
 * `subprocessBudgetMs(localMs)`, capped at the running test's remaining time.
 */
export function effectiveBudgetMs(localMs: number): number {
  const scaled = subprocessBudgetMs(localMs);
  const left = remainingTestBudgetMs();
  return left !== null && left < scaled ? left : scaled;
}

/**
 * For a hand-rolled `execFile` catch block: the exit code of a child that
 * exited on its own. A child killed by a signal (an `execFile` timeout is a
 * SIGTERM with `code: null`), one whose output overflowed `maxBuffer`, or one
 * that never started throws a described error instead — the old
 * `failed.code ?? 1` turned those into "exit 1", which a test asserting a
 * non-zero exit then counted as a pass.
 */
export function exitCodeOrThrow(error: unknown, label = 'subprocess'): number {
  const failed = error as { code?: unknown; signal?: unknown; killed?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown } | null;
  if (typeof failed?.code === 'number') return failed.code;
  const tails = [
    `stdout (last ${TAIL_CHARS} chars): ${failed?.stdout ? `\n${tail(String(failed.stdout))}` : '(empty)'}`,
    `stderr (last ${TAIL_CHARS} chars): ${failed?.stderr ? `\n${tail(String(failed.stderr))}` : '(empty)'}`,
  ].join('\n');
  const headline = failed?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    ? 'output exceeded maxBuffer (killed)'
    : typeof failed?.code === 'string'
      ? `could not start (${failed.code}: ${String(failed.message ?? '')})`
      : failed?.signal
        ? `killed by ${String(failed.signal)}${failed.killed ? ' — the execFile timeout (budget from effectiveBudgetMs) ran out' : ''}`
        : `failed without an exit code (${String(failed?.message ?? failed)})`;
  throw new Error(`${label}: ${headline}\n${tails}`);
}

export interface RunSubprocessOptions {
  /** The budget on a developer machine; CI scales it with `subprocessBudgetMs`. */
  localBudgetMs: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Written to stdin, which is then closed. Without it stdin is closed at once. */
  stdin?: string;
  maxBuffer?: number;
  /** How the command is named in messages (default: file and arguments). */
  label?: string;
}

/**
 * Runs `file args` to completion. Resolves with the outcome for any exit code;
 * throws `SubprocessFailure` when the child could not start or outlived its
 * budget.
 */
export function runSubprocess(file: string, args: readonly string[], options: RunSubprocessOptions): Promise<SubprocessOutcome> {
  const scaledMs = subprocessBudgetMs(options.localBudgetMs);
  const testLeftMs = remainingTestBudgetMs();
  const cappedByTest = testLeftMs !== null && testLeftMs < scaledMs;
  const budgetMs = cappedByTest ? testLeftMs : scaledMs;
  const command = options.label ?? [file, ...args].join(' ');
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = execFile(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      timeout: budgetMs,
      maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const elapsedMs = Math.round(performance.now() - started);
      const failed = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null; code?: number | string | null }) | null;
      const outcome: SubprocessOutcome = {
        command,
        code: failed ? (typeof failed.code === 'number' ? failed.code : null) : 0,
        signal: failed?.signal ?? null,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        elapsedMs,
        budgetMs,
        localBudgetMs: options.localBudgetMs,
        ...(cappedByTest ? { cappedByTest } : {}),
      };
      if (failed?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(new SubprocessFailure('overflow', outcome));
      } else if (failed && typeof failed.code === 'string') {
        reject(new SubprocessFailure('start', outcome, `${failed.code}: ${failed.message}`));
      } else if (failed?.killed && elapsedMs >= budgetMs) {
        reject(new SubprocessFailure('timeout', outcome));
      } else {
        resolve(outcome);
      }
    });
    child.stdin?.end(options.stdin);
  });
}

/**
 * Runs the daemon's `od` CLI from source (tsx), as the CLI test suites do,
 * without the parent's NODE_OPTIONS.
 */
export function runOdCli(args: readonly string[], options: Omit<RunSubprocessOptions, 'localBudgetMs'> & { localBudgetMs?: number } = {}): Promise<SubprocessOutcome> {
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  delete env.NODE_OPTIONS;
  return runSubprocess(process.execPath, [TSX_CLI, CLI_SRC, ...args], {
    ...options,
    localBudgetMs: options.localBudgetMs ?? 30_000,
    cwd: options.cwd ?? DAEMON_ROOT,
    env,
    label: options.label ?? `od ${args.join(' ')}`,
  });
}

/**
 * Plain-JS prelude for fake agent CLIs (`withFakeAgent` scripts) that the
 * daemon spawns as a Run's child, where this module cannot be imported. It
 * defines `__odFixture.fail(message, extra)` — stderr plus an opencode text
 * frame `FIXTURE_FAILURE=<json>=FIXTURE_FAILURE` that reaches the Run's event
 * log before exit 1 — and `__odFixture.runHostCli(args, { localMs, okCodes,
 * cwd })`, which runs the inherited `od` with the same budget rule as
 * `subprocessBudgetMs` and fails with `kind` start | timeout | signal | exit,
 * the elapsed time, the budget and both stream tails. Read it back with
 * `fixtureFailureIn`.
 */
export const FAKE_AGENT_FIXTURE_JS = String.raw`const __odFixture = (() => {
  const { spawnSync } = require('node:child_process');
  const scaled = (localMs) => Math.max(localMs * 2, 30000);
  const tail = (text) => { const value = String(text || ''); return value.length > 2000 ? '…' + value.slice(-2000) : value; };
  const fail = (message, extra = {}) => {
    const detail = JSON.stringify({ message, ...extra });
    console.error('fixture failed: ' + detail);
    console.log(JSON.stringify({ type: 'text', part: { text: 'FIXTURE_FAILURE=' + detail + '=FIXTURE_FAILURE' } }));
    process.exit(1);
  };
  const runHostCli = (args, { localMs = 8000, okCodes = [0], cwd } = {}) => {
    if (!process.env.OD_NODE_BIN || !process.env.OD_BIN) fail('Expected the inherited host CLI', { kind: 'start', OD_NODE_BIN: process.env.OD_NODE_BIN || null, OD_BIN: process.env.OD_BIN || null });
    const budgetMs = process.env.CI ? scaled(localMs) : localMs;
    const started = Date.now();
    const result = spawnSync(process.env.OD_NODE_BIN, [process.env.OD_BIN, ...args], { cwd, env: process.env, encoding: 'utf8', timeout: budgetMs });
    const elapsedMs = Date.now() - started;
    const code = result.error && result.error.code;
    const kind = code === 'ETIMEDOUT' ? 'timeout' : result.error ? 'start' : result.signal ? 'signal' : okCodes.includes(result.status) ? null : 'exit';
    if (kind) fail('od ' + args.slice(0, 3).join(' ') + ': ' + kind, {
      kind, status: result.status, signal: result.signal, error: result.error ? String(result.error) : null, elapsedMs, budgetMs,
      budget: process.env.CI ? 'CI budget: ' + localMs + ' ms locally, scaled x2 with a 30000 ms floor' : 'local budget; CI=true would allow ' + scaled(localMs) + ' ms',
      stdout: tail(result.stdout), stderr: tail(result.stderr),
    });
    return result;
  };
  return { fail, runHostCli };
})();
`;

/** The `FIXTURE_FAILURE` detail a fake agent reported in a Run's text or event stream, or null. */
export function fixtureFailureIn(text: string | null | undefined): Record<string, unknown> | null {
  const match = /FIXTURE_FAILURE=([\s\S]*?)=FIXTURE_FAILURE/u.exec(text ?? '');
  if (!match) return null;
  try { return JSON.parse(match[1]!) as Record<string, unknown>; } catch { return { unparsed: match[1] }; }
}
