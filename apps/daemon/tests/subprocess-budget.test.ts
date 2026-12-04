import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { describeSubprocess, effectiveBudgetMs, exitCodeOrThrow, remainingTestBudgetMs, runSubprocess, subprocessBudgetMs, SubprocessFailure } from './helpers/subprocess.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('subprocess failure budget (#26a)', () => {
  it('doubles the local budget under CI with a 30 s floor', () => {
    expect(subprocessBudgetMs(8_000, {})).toBe(8_000);
    expect(subprocessBudgetMs(8_000, { CI: 'true' })).toBe(30_000);
    expect(subprocessBudgetMs(60_000, { CI: 'true' })).toBe(120_000);
    expect(() => subprocessBudgetMs(0, {})).toThrow();
  });

  it('reports a child that outlives its budget as a timeout, with elapsed time and the CI budget', async () => {
    vi.stubEnv('CI', '');
    const failure = await runSubprocess(process.execPath, ['-e', 'process.stdout.write("partial out"); setTimeout(() => {}, 10_000)'], { localBudgetMs: 1, label: 'fixture sleeper' })
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SubprocessFailure);
    const { kind, outcome, message } = failure as SubprocessFailure;
    expect(kind).toBe('timeout');
    expect(outcome.code).toBeNull();
    expect(message).toMatch(/^fixture sleeper: timed out after \d+ ms \(budget 1 ms, local budget; CI=true would allow 30000 ms\); killed with SIG[A-Z]+$/m);
    expect(message).toContain('stderr (last 2000 chars): (empty)');
    // Under CI the same failure names the CI budget it ran out of.
    expect(describeSubprocess(outcome, { kind: 'timeout' }, { CI: 'true' })).toContain('budget 1 ms, the CI budget: 1 ms locally, scaled x2 with a 30000 ms floor');
  });

  it('tells a child that never started apart from one that failed', async () => {
    const failure = await runSubprocess('/nonexistent/od-fake-cli', ['run'], { localBudgetMs: 5_000 }).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SubprocessFailure);
    expect((failure as SubprocessFailure).kind).toBe('start');
    expect((failure as SubprocessFailure).message).toMatch(/^\/nonexistent\/od-fake-cli run: could not start \(ENOENT: /);
  });

  it('names an output overflow instead of calling it a start failure', async () => {
    const failure = await runSubprocess(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'], { localBudgetMs: 10_000, maxBuffer: 16, label: 'chatty' })
      .then(() => null, (error: unknown) => error);
    expect((failure as SubprocessFailure).kind).toBe('overflow');
    expect((failure as SubprocessFailure).message).toMatch(/^chatty: output exceeded maxBuffer after \d+ ms \(killed\)$/m);
  });

  it('returns ordinary exits, with any code, and describes them with both stream tails', async () => {
    const outcome = await runSubprocess(process.execPath, ['-e', 'console.log("out"); console.error("protocol error: bad frame"); process.exit(3)'], { localBudgetMs: 10_000, label: 'fake agent' });
    expect(outcome).toMatchObject({ code: 3, signal: null, stdout: 'out\n', stderr: 'protocol error: bad frame\n' });
    const text = describeSubprocess(outcome);
    expect(text).toMatch(/^fake agent: exited 3 after \d+ ms \(budget \d+ ms\)$/m);
    expect(text).toContain('stderr (last 2000 chars): \nprotocol error: bad frame');
  });

  it('returns a child that killed itself by signal and says so', async () => {
    const outcome = await runSubprocess(process.execPath, ['-e', 'process.kill(process.pid, "SIGKILL")'], { localBudgetMs: 10_000, label: 'crasher' });
    expect(outcome).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(describeSubprocess(outcome)).toMatch(/^crasher: killed by SIGKILL after \d+ ms/m);
  });

  it('never outlasts the running test: the budget is capped to the time the test has left', async () => {
    vi.stubEnv('CI', '');
    const left = remainingTestBudgetMs();
    expect(left).not.toBeNull();
    expect(left!).toBeLessThanOrEqual(3_000 - 2_000);
    const failure = await runSubprocess(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { localBudgetMs: 60_000, label: 'slow cli' })
      .then(() => null, (error: unknown) => error);
    expect((failure as SubprocessFailure).kind).toBe('timeout');
    expect((failure as SubprocessFailure).outcome.cappedByTest).toBe(true);
    expect((failure as SubprocessFailure).message).toMatch(/^slow cli: timed out after \d+ ms \(budget \d+ ms, capped to what the test had left before its own timeout; local budget; CI=true would allow 120000 ms\)/m);
  }, 3_000);

  it('exitCodeOrThrow returns real exit codes and refuses to call a timeout "exit 1"', async () => {
    const settle = (args: string[], timeout: number) => new Promise<unknown>((resolve) => {
      execFile(process.execPath, args, { timeout }, (error, stdout, stderr) => resolve(Object.assign(error ?? {}, { stdout, stderr })));
    });
    expect(exitCodeOrThrow(await settle(['-e', 'process.exit(3)'], 10_000))).toBe(3);
    // The old `failed.code ?? 1` read exactly this object as exit 1.
    const timedOut = await settle(['-e', 'process.stdout.write("half"); setTimeout(() => {}, 10_000)'], 200) as { code: unknown; killed: unknown };
    expect(timedOut.code).toBeNull();
    expect(() => exitCodeOrThrow(timedOut, 'od lint')).toThrow(/^od lint: killed by SIGTERM — the execFile timeout \(budget from effectiveBudgetMs\) ran out\nstdout \(last 2000 chars\): \nhalf/u);
    expect(() => exitCodeOrThrow(Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }), 'x')).toThrow(/^x: could not start \(ENOENT: spawn x ENOENT\)/u);
  });

  it('effectiveBudgetMs scales like subprocessBudgetMs and stays inside the running test', () => {
    vi.stubEnv('CI', '');
    expect(effectiveBudgetMs(500)).toBe(500);
    expect(effectiveBudgetMs(60_000)).toBeLessThanOrEqual(remainingTestBudgetMs()!);
  }, 5_000);
});
