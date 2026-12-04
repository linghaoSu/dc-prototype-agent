import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Transient CI failure classifier.
 *
 * GitLab retries a job whose exit code is listed in `retry:exit_codes`, OR-ed
 * with `retry:when`. A wrapped command that fails with a known infrastructure
 * signature (deploy/ci/transient-patterns.tsv) therefore exits with
 * TRANSIENT_EXIT_CODE and prints `CI_TRANSIENT=<reason>`; every other failure
 * keeps its own exit code, so a real test failure is never retried. A command
 * that itself exits with TRANSIENT_EXIT_CODE is reported as 1 for the same
 * reason. deploy/ci/transient-run.sh is the POSIX port for the Docker CLI
 * carrier, which has no Node; both read the same pattern file and both report
 * the first pattern (in file order) that matched any output line.
 *
 * Two refinements for ambiguous output. A reason starting with `?` is soft:
 * a timing symptom (a Vitest budget timeout) that only counts when nothing
 * says the run failed for real. A reason starting with `!` is a veto: the
 * signature of a real failure (an assertion, a type error). A veto line
 * cancels every soft match — a log holding both `AssertionError: expected 1
 * to be 2` and `Test timed out in 20000ms` is a failed run that also timed
 * out, not a flake. Hard signatures (the daemon socket closed, a worker never
 * started, Chromium never came up) stay transient next to a veto line: the
 * assertion that follows a broken environment is a consequence, and job
 * 2928313's `system browser startup timed out` was followed by exactly one.
 */
export const TRANSIENT_EXIT_CODE = 75;
export const transientPatternsFile = fileURLToPath(new URL('./transient-patterns.tsv', import.meta.url));

export type TransientPattern = { reason: string; source: string; regex: RegExp; kind: 'hard' | 'soft' | 'veto' };

export function parseTransientPatterns(text: string): TransientPattern[] {
  const patterns: TransientPattern[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim() || line.startsWith('#')) continue;
    const tab = line.indexOf('\t');
    const reason = line.slice(0, tab), source = line.slice(tab + 1);
    if (tab <= 0 || !/^[!?]?[a-z][a-z0-9-]*$/.test(reason) || !source || source.includes('\t')) {
      throw new Error(`transient-patterns.tsv:${index + 1}: expected <reason><TAB><regex>`);
    }
    const kind = reason.startsWith('!') ? 'veto' : reason.startsWith('?') ? 'soft' : 'hard';
    patterns.push({ reason: kind === 'hard' ? reason : reason.slice(1), source, regex: new RegExp(source), kind });
  }
  return patterns;
}

export function loadTransientPatterns(file = transientPatternsFile): TransientPattern[] {
  return parseTransientPatterns(readFileSync(file, 'utf8'));
}

const ansi = /\x1b\[[0-9;?]*[A-Za-z]/g;
const maxLine = 64 * 1024;

/** `pnpm -r … test` prefixes every line of a package's output with `<dir> test: `. */
const pnpmPrefix = /^\S+ test: /;
/** The reporter line Vitest prints before a failed case's error, e.g. ` FAIL  tests/a.test.tsx > suite > case`. */
const failedCaseLine = /^ *(FAIL|×|✗|✖) +\S/;
/** Vitest's summary headers; one run prints each at most once, a pnpm -r lane prints one per package. */
const failedHeader = /Failed (Tests|Suites) ([0-9]+)/;
/** Blank lines and the `⎯⎯⎯[1/13]⎯` separators between error blocks carry no error. */
const noContent = /^[ ⎯\[\]0-9/]*$/;
/** Our own echo of a classified line must not count as a second occurrence. */
const ownOutput = /CI_TRANSIENT(_DETAIL)?=/;
const maxDetail = 512;

/** Line-buffered scanner over streamed output; remembers which patterns matched. */
export class TransientScanner {
  #pending = '';
  #lastFailedCase: string | undefined;
  /** Sum of every `Failed Tests N` / `Failed Suites N` header, or null when no Vitest summary was seen. */
  #failedTotal: number | null = null;
  /**
   * Failed cases whose error is a soft (timing) signature. Vitest prints one
   * error block per distinct error: the `FAIL …` lines of every case that hit
   * it, then the message once. So a `beforeEach` that timed out for three cases
   * is three FAIL lines and ONE `Hook timed out` line; counting lines would
   * read that as "3 failures, 1 timeout" and refuse a retry (S12 review).
   * FAIL lines are therefore attributed to the first content line after them.
   */
  #softCases = 0;
  #pendingFails = 0;
  readonly #matched = new Map<number, string>();
  readonly patterns: readonly TransientPattern[];
  constructor(patterns: readonly TransientPattern[]) { this.patterns = patterns; }

  push(chunk: string | Buffer): void {
    const lines = (this.#pending + String(chunk)).split('\n');
    this.#pending = lines.pop()!.slice(-maxLine);
    for (const line of lines) this.#scan(line);
  }

  end(): void {
    if (this.#pending) this.#scan(this.#pending);
    this.#pending = '';
  }

  /** A soft (timing) signature matched; only meaningful together with `veto`. */
  get softMatched(): boolean {
    return this.patterns.some((pattern, index) => pattern.kind === 'soft' && this.#matched.has(index));
  }

  /** The first veto line seen, if any: a real failure that cancels soft matches. */
  get veto(): string | undefined {
    for (const [index, pattern] of this.patterns.entries()) if (pattern.kind === 'veto' && this.#matched.has(index)) return this.#matched.get(index);
    return undefined;
  }

  /**
   * Why a soft match does not count, if it does not: a veto line, or a Vitest
   * summary whose failure count exceeds the timed-out lines (job 2940489: 13
   * `zstd CLI is required` failures beside one timeout — a failed run, not a
   * flake). Without a summary header the soft match stands on its own.
   */
  get softRejected(): string | undefined {
    if (!this.softMatched) return undefined;
    if (this.veto !== undefined) return `the output holds a real failure: ${this.veto}`;
    if (this.#failedTotal !== null && this.#failedTotal !== this.#softCases) {
      return `Vitest reports ${this.#failedTotal} failure(s) but only ${this.#softCases} timed out`;
    }
    return undefined;
  }

  #winner(): number {
    const softCounts = this.softRejected === undefined;
    return this.patterns.findIndex((pattern, index) => this.#matched.has(index)
      && (pattern.kind === 'hard' || (pattern.kind === 'soft' && softCounts)));
  }

  /** The first transient pattern in file order that counts: hard always, soft only when every failure is a timeout. */
  get reason(): string | undefined {
    const index = this.#winner();
    return index < 0 ? undefined : this.patterns[index]!.reason;
  }

  /**
   * What timed out or broke, for the retry report: the last failed-case line
   * Vitest printed before the signature (file > suite > case), else the
   * matching line itself.
   */
  get detail(): string | undefined {
    const index = this.#winner();
    return index < 0 ? undefined : this.#matched.get(index);
  }

  #scan(line: string): void {
    const plain = line.replace(ansi, '').replace(/\r$/, '');
    if (ownOutput.test(plain)) return;
    const content = plain.replace(pnpmPrefix, '');
    if (failedCaseLine.test(content)) {
      this.#lastFailedCase = plain.trim().slice(0, maxDetail);
      this.#pendingFails += 1;
      return;
    }
    const header = failedHeader.exec(plain);
    if (header) this.#failedTotal = (this.#failedTotal ?? 0) + Number(header[2]);
    let soft = false;
    for (const [index, pattern] of this.patterns.entries()) {
      if (!pattern.regex.test(plain)) continue;
      if (pattern.kind === 'soft') soft = true;
      if (this.#matched.has(index)) continue;
      const detail = (pattern.kind !== 'veto' && this.#lastFailedCase) || plain.trim().slice(0, maxDetail);
      this.#matched.set(index, detail);
    }
    if (noContent.test(content)) return;
    // The first content line after a FAIL group is that group's error message.
    if (soft) this.#softCases += this.#pendingFails > 0 ? this.#pendingFails : 1;
    this.#pendingFails = 0;
  }
}

export function classifyTransientText(text: string, patterns = loadTransientPatterns()): string | undefined {
  const scanner = new TransientScanner(patterns);
  scanner.push(text);
  scanner.end();
  return scanner.reason;
}

export type TransientVerdict = { exitCode: number; reason?: string; detail?: string };

export function transientVerdict(
  code: number | null,
  signal: NodeJS.Signals | null,
  reason: string | undefined,
  detail?: string,
): TransientVerdict {
  const exitCode = code ?? 128 + (signal ? constants.signals[signal] ?? 0 : 0);
  if (exitCode === 0) return { exitCode: 0 };
  if (reason) return detail ? { exitCode: TRANSIENT_EXIT_CODE, reason, detail } : { exitCode: TRANSIENT_EXIT_CODE, reason };
  return { exitCode: exitCode === TRANSIENT_EXIT_CODE ? 1 : exitCode };
}

type Sink = { write(chunk: string | Buffer): unknown };

/** Run a command, stream its output unchanged, and classify a failure. */
export async function runClassified(
  command: string,
  args: readonly string[],
  options: { patterns?: readonly TransientPattern[]; stdout?: Sink; stderr?: Sink } = {},
): Promise<TransientVerdict> {
  const scanner = new TransientScanner(options.patterns ?? loadTransientPatterns());
  const stdout = options.stdout ?? process.stdout, stderr = options.stderr ?? process.stderr;
  const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'] });
  const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
  process.on('SIGTERM', forward).on('SIGINT', forward);
  child.stdout.on('data', (chunk: Buffer) => { stdout.write(chunk); scanner.push(chunk); });
  child.stderr.on('data', (chunk: Buffer) => { stderr.write(chunk); scanner.push(chunk); });
  try {
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, exitSignal) => resolveExit([exitCode, exitSignal]));
    });
    scanner.end();
    const verdict = transientVerdict(code, signal, scanner.reason, scanner.detail);
    if (verdict.reason) {
      stderr.write(`CI_TRANSIENT=${verdict.reason}\n`);
      if (verdict.detail) stderr.write(`CI_TRANSIENT_DETAIL=${verdict.detail}\n`);
      stderr.write(`transient: ${command} failed (${code ?? signal}) with a known infrastructure signature; exiting ${TRANSIENT_EXIT_CODE} so GitLab retries the job\n`);
    } else if (verdict.exitCode !== 0 && scanner.softRejected !== undefined) {
      stderr.write(`transient: not retrying ${command} (${code ?? signal}): a timing signature matched but ${scanner.softRejected}\n`);
    }
    return verdict;
  } finally {
    process.off('SIGTERM', forward).off('SIGINT', forward);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'run' && rest[0] === '--' && rest[1]) {
    process.exitCode = (await runClassified(rest[1], rest.slice(2))).exitCode;
  } else if (mode === 'classify' && rest.length === 1) {
    const scanner = new TransientScanner(loadTransientPatterns());
    scanner.push(readFileSync(rest[0]!, 'utf8'));
    scanner.end();
    if (scanner.reason) console.log(`CI_TRANSIENT=${scanner.reason}`);
    if (scanner.detail) console.log(`CI_TRANSIENT_DETAIL=${scanner.detail}`);
    process.exitCode = scanner.reason ? 0 : 1;
  } else {
    console.error('usage: node deploy/ci/transient.ts run -- <command> [args...] | classify <log-file>');
    process.exitCode = 2;
  }
}
