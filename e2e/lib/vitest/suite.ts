import { mkdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';

import { expect } from 'vitest';

import {
  createToolsDevSuite,
  e2eWorkspaceRoot as resolveE2eWorkspaceRoot,
} from '../tools-dev/runtime.ts';
import type {
  ToolsDevCheckResult,
  ToolsDevEnvInput,
  ToolsDevLogResult,
  ToolsDevPortAllocation,
  ToolsDevStartResult,
  ToolsDevStatusResult,
} from '../tools-dev/types.ts';
import { assertRelativeReportPath, createReport, type E2eReport } from './report.ts';

export { e2eWorkspaceRoot } from '../tools-dev/runtime.ts';

export type SmokeSuite = {
  codexHomeDir: string;
  dataDir: string;
  namespace: string;
  report: E2eReport;
  root: string;
  scratchDir: string;
  toolsDevRoot: string;
  with: SmokeSuiteWith;
  writeScratchJson: (name: string, value: unknown) => Promise<string>;
  finalize: (result: SmokeSuiteFinalizeInput) => Promise<string>;
};

export type SmokeSuiteOptions = {
  /** Reuse one explicit daemon data root across process-restart witnesses. */
  dataDir?: string;
};

export type SmokeSuiteFinalizeInput = {
  diagnostics?: unknown;
  error?: unknown;
  success: boolean;
};

export type SmokeSuiteWith = {
  env: <T>(patch: EnvPatch, run: () => Promise<T>) => Promise<T>;
  pathEntry: <T>(entry: string, run: () => Promise<T>) => Promise<T>;
  toolsDev: (
    run: (context: ToolsDevSuiteContext) => Promise<void>,
    options?: ToolsDevSuiteOptions,
  ) => Promise<string>;
  /**
   * Assert that `tools-dev start web` with `env` fails to bring the daemon up
   * and that the daemon log matches `matcher` (startup preflight refusals).
   * Always stops the namespace afterwards.
   */
  toolsDevExpectStartFailure: (env: ToolsDevEnvInput, matcher: RegExp) => Promise<void>;
};

export type EnvPatch = Record<string, string | null | undefined>;


export type ToolsDevSuiteContext = {
  check: () => Promise<ToolsDevCheckResult>;
  logs: () => Promise<Record<string, ToolsDevLogResult>>;
  runtime: ToolsDevPortAllocation;
  start: ToolsDevStartResult;
  status: ToolsDevStatusResult;
  webUrl: string;
};

export type ToolsDevSuiteOptions = {
  /** Plain env, or a function of the allocated ports (see `ToolsDevEnvInput`). */
  env?: ToolsDevEnvInput;
  /** Used when an external fixture must register the daemon's origin before startup. */
  allocatePorts?: () => Promise<ToolsDevPortAllocation>;
  onFailure?: (input: {
    context: ToolsDevSuiteContext | null;
    error: unknown;
    suite: SmokeSuite;
  }) => Promise<void>;
  skipFatalLogCheck?: boolean;
};

export function resolveVitestToolsDevEnv(
  env: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    // The hermetic Codex fixture emits the legacy `exec --json` stream. Pin
    // its matching transport here; app-server protocol coverage lives in the
    // daemon transport/parity suites, not in these fake-CLI smoke tests.
    OD_CODEX_TRANSPORT: 'exec-json',
    ...env,
  };
}

function resolveVitestToolsDevEnvInput(env: ToolsDevEnvInput = {}): ToolsDevEnvInput {
  if (typeof env === 'function') return (ports) => resolveVitestToolsDevEnv(env(ports));
  return resolveVitestToolsDevEnv(env);
}

const workspaceRoot = resolveE2eWorkspaceRoot();

export async function createSmokeSuite(
  name: string,
  options: SmokeSuiteOptions = {},
): Promise<SmokeSuite> {
  const namespace = `e2e-${sanitizeSegment(name)}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const root = join(workspaceRoot, '.tmp', 'e2e', namespace);
  const reportDir = join(root, 'report');
  const scratchDir = join(root, 'scratch');
  const codexHomeDir = join(scratchDir, 'codex-home');
  const toolsDevRoot = join(scratchDir, 'tools-dev');
  const dataDir = options.dataDir ?? join(scratchDir, 'data');

  await mkdir(reportDir, { recursive: true });
  await mkdir(scratchDir, { recursive: true });
  const report = await createReport(reportDir);

  async function writeJson(baseDir: string, name: string, value: unknown): Promise<string> {
    const safeName = assertRelativeReportPath(name);
    const outputPath = join(baseDir, safeName);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    return outputPath;
  }

  const suite: SmokeSuite = {
    codexHomeDir,
    dataDir,
    namespace,
    report,
    root,
    scratchDir,
    toolsDevRoot,
    with: {
      env: withEnv,
      pathEntry: (entry, run) => withEnv({ PATH: prependPathEntry(entry, process.env.PATH) }, run),
      toolsDev: (run, options) => runToolsDevSuite(suite, run, options),
      toolsDevExpectStartFailure: (env, matcher) => expectToolsDevStartFailure(suite, env, matcher),
    },
    writeScratchJson: (name, value) => writeJson(scratchDir, name, value),
    async finalize(result) {
      await report.json('suite-result.json', {
        namespace,
        reportPath: report.root,
        root,
        status: result.success ? 'success' : 'failed',
        timestamp: new Date().toISOString(),
      });

      if (result.success) {
        await rm(scratchDir, { force: true, recursive: true });
        return report.root;
      }

      await report.json('failure/preserved-site.json', {
        diagnostics: result.diagnostics ?? null,
        error: formatUnknown(result.error),
        preservedScratchDir: scratchDir,
      });
      return report.root;
    },
  };
  return suite;
}


async function withEnv<T>(patch: EnvPatch, run: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(patch)) {
    previous.set(key, process.env[key]);
  }
  applyEnvPatch(process.env, patch);
  try {
    return await run();
  } finally {
    const restorePatch: EnvPatch = {};
    for (const [key, value] of previous) {
      restorePatch[key] = value;
    }
    applyEnvPatch(process.env, restorePatch);
  }
}

function applyEnvPatch(target: NodeJS.ProcessEnv, patch: EnvPatch): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value == null) delete target[key];
    else target[key] = value;
  }
}

function prependPathEntry(entry: string, currentPath: string | undefined): string {
  return currentPath == null || currentPath === ''
    ? entry
    : `${entry}${delimiter}${currentPath}`;
}

async function expectToolsDevStartFailure(
  suite: SmokeSuite,
  env: ToolsDevEnvInput,
  matcher: RegExp,
): Promise<void> {
  const toolsDev = createToolsDevSuite({
    codexHomeDir: suite.codexHomeDir,
    dataDir: suite.dataDir,
    namespace: suite.namespace,
    root: suite.root,
    toolsDevRoot: suite.toolsDevRoot,
  });
  let startError: unknown = null;
  try {
    await toolsDev.startWeb(resolveVitestToolsDevEnvInput(env));
  } catch (error) {
    startError = error;
  }
  const stopEnv = toolsDev.lastStartEnv ?? {};
  try {
    let combined = startError instanceof Error ? (startError.stack ?? startError.message) : String(startError ?? '');
    try {
      const logs = await toolsDev.logs(stopEnv);
      combined += '\n' + Object.values(logs).flatMap((entry) => entry.lines).join('\n');
    } catch {
      // no logs is fine when the daemon died before writing any
    }
    expect(startError, 'tools-dev start web was expected to fail').not.toBeNull();
    expect(combined).toMatch(matcher);
  } finally {
    await toolsDev.stopWeb(stopEnv).catch(() => {});
  }
}

async function runToolsDevSuite(
  suite: SmokeSuite,
  run: (context: ToolsDevSuiteContext) => Promise<void>,
  options: ToolsDevSuiteOptions = {},
): Promise<string> {
  const runtimeEnvInput = resolveVitestToolsDevEnvInput(options.env);
  let runtimeEnv: Record<string, string | undefined> = typeof runtimeEnvInput === 'function' ? {} : runtimeEnvInput;
  const toolsDev = createToolsDevSuite({
    codexHomeDir: suite.codexHomeDir,
    dataDir: suite.dataDir,
    namespace: suite.namespace,
    root: suite.root,
    toolsDevRoot: suite.toolsDevRoot,
  }, options.allocatePorts ? { allocatePorts: options.allocatePorts } : {});
  let context: ToolsDevSuiteContext | null = null;
  let diagnostics: unknown = null;
  let caughtError: unknown = null;
  let success = false;

  try {
    const start = await toolsDev.startWeb(runtimeEnvInput);
    runtimeEnv = toolsDev.lastStartEnv ?? runtimeEnv;
    const runtime = toolsDev.portAllocation;
    if (runtime == null) throw new Error('tools-dev did not expose its allocated ports');
    const webUrl = assertRuntimeUrl(start.web?.status.url, 'web');
    const status = await toolsDev.status(runtimeEnv);
    assertToolsDevStatus(suite, status);

    context = {
      check: () => toolsDev.check(runtimeEnv),
      logs: () => toolsDev.logs(runtimeEnv),
      runtime,
      start,
      status,
      webUrl,
    };

    await run(context);
    if (options.skipFatalLogCheck !== true) {
      assertNoFatalLogs(await context.logs());
    }
    success = true;
  } catch (error) {
    caughtError = error;
    runtimeEnv = toolsDev.lastStartEnv ?? runtimeEnv;
    diagnostics = await toolsDev.check(runtimeEnv).catch((diagnosticError: unknown) => ({
      error: diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
    }));
    await options.onFailure?.({ context, error, suite }).catch((failureHookError: unknown) => {
      diagnostics = {
        diagnostics,
        failureHookError: failureHookError instanceof Error ? failureHookError.message : String(failureHookError),
      };
    });
    throw error;
  } finally {
    // tools-dev may have spawned namespace processes even if startWeb threw before
    // resolving, so cleanup must run unconditionally — otherwise orphans poison the
    // next smoke run on a shared CI runner.
    let stopError: unknown = null;
    try {
      await toolsDev.stopWeb(runtimeEnv);
    } catch (error) {
      stopError = error;
    }
    if (stopError != null) {
      diagnostics = {
        diagnostics,
        stopError: stopError instanceof Error ? stopError.message : String(stopError),
      };
      // If the test body already failed, the catch block rethrew it; treat the stop
      // failure as a side effect. If the body succeeded, the stop failure is the
      // test failure — silent leaks are worse than a noisy assertion.
      if (caughtError == null) {
        success = false;
        caughtError = stopError;
      }
    }
    await suite.finalize({ diagnostics, error: caughtError, success });
    if (stopError != null && caughtError === stopError) {
      throw stopError;
    }
  }
  return suite.report.root;
}

function assertRuntimeUrl(value: string | null | undefined, app: string): string {
  if (typeof value !== 'string' || !value.startsWith('http://')) {
    throw new Error(`${app} runtime did not expose an http URL: ${String(value)}`);
  }
  return value;
}

function assertToolsDevStatus(suite: SmokeSuite, status: ToolsDevStatusResult): void {
  expect(status.namespace).toBe(suite.namespace);
  expect(status.apps?.daemon?.state).toBe('running');
  expect(status.apps?.web?.state).toBe('running');
}

function assertNoFatalLogs(logs: Record<string, { lines: string[] }>): void {
  const combined = Object.values(logs)
    .flatMap((entry) => entry.lines)
    .join('\n');
  expect(combined).not.toMatch(/ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/);
  expect(combined).not.toMatch(/standalone Next\.js server exited/i);
  expect(combined).not.toMatch(/packaged runtime failed/i);
  expect(combined).not.toMatch(/Agent completed without producing any output/i);
}

function sanitizeSegment(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe || 'suite';
}

function formatUnknown(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Error) {
    return value.stack ?? value.message;
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
