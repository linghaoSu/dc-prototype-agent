import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  TRANSIENT_EXIT_CODE, TransientScanner, classifyTransientText, loadTransientPatterns, parseTransientPatterns, runClassified, transientVerdict,
} from '../ci/transient.ts';
import {
  collectRetryReport, retrySummaryLine, retryWarnings, summarizeRetries, transientAttemptInLog, transientReasonInLog, type PipelineJob,
} from '../ci/retry-report.ts';

const exec = promisify(execFile);
const shellRunner = fileURLToPath(new URL('../ci/transient-run.sh', import.meta.url));
const nodeRunner = fileURLToPath(new URL('../ci/transient.ts', import.meta.url));

// Verbatim output lines from the GitLab jobs that needed a manual Retry.
const transientLines: Record<string, string[]> = {
  'docker-daemon': [
    'ERROR: listing workers: failed to list workers: Unavailable: connection error: desc = "error reading server preface: read unix @->/run/docker.sock: use of closed network connection"',
    'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
  ],
  buildkit: ['ERROR: failed to receive status: rpc error: code = Unavailable desc = closing transport due to: connection error'],
  'registry-blob-upload': [
    '2026-11-01T08:03:09.661675Z 01O ERROR: failed to solve: failed to push ghcr.io/linghaosu/dc-prototype-agent-daemon:6e02a2777822ff97ae74bd0e075bbccb898c33dc: unknown: blob upload invalid',
    '2026-10-31T08:42:25.274102Z 01O ERROR: failed to solve: failed to push registry.example.test/ci/design-loom-ci-workspace:pipeline-461248: unknown: blob upload unknown to registry',
  ],
  'npm-network': [
    '#19 262.7 npm error code ECONNRESET',
    '#19 262.7 npm error network read ECONNRESET',
    ' ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmmirror.com/vitest: request to https://registry.npmmirror.com/vitest failed, reason: socket hang up',
  ],
  'registry-network': [
    'ERROR: failed to push ghcr.io/linghaosu/dc-prototype-agent-agent:abc: failed to do request: Put "https://registry.example.test/v2/": read tcp 10.0.0.2:4321->10.0.0.3:443: read: connection reset by peer',
    'wget: server returned error: HTTP/1.1 502 Bad Gateway',
  ],
  'vitest-worker-start': [
    // job 2928314 and again 2932289 (pipeline 461549): same file, same Runner.
    'Error: [vitest-pool]: Failed to start forks worker for test files /app/apps/web/tests/components/PublicGitLabProjectView.test.tsx.',
    'Error: [vitest-pool]: Timeout starting forks runner.',
    'Error: [vitest-pool]: Timeout starting vmForks runner.',
    'Caused by: Error: [vitest-pool-runner]: Timeout waiting for worker to respond',
  ],
  // Vitest's own console.warn, no `Error:` prefix; anchored so a quoted copy does not match.
  'vitest-worker-teardown': ['close timed out after 10000ms'],
  'test-timeout': [
    // pipeline 461256 job 2930321: FileWorkspace.flow at the old 5 s web default.
    'Error: Test timed out in 5000ms.',
    // The hub SSE / daemon-boot hooks before 9aa7368e01 (Vitest follows this with
    // "If this is a long-running hook, pass a timeout value…" on the next line).
    'Error: Hook timed out in 10000ms.',
    'Error: Hook timed out in 60000ms.',
  ],
  'keepalive-socket': [
    // job 2963039: multi-user-credential-route-refusal, one fetch on a pooled connection the daemon had closed.
    "Serialized Error: { code: 'UND_ERR_SOCKET', socket: { localAddress: '127.0.0.1', localPort: 50606, remoteAddress: undefined } }",
  ],
  'port-in-use': ['Error: listen EADDRINUSE: address already in use 127.0.0.1:39242'],
  'browser-startup': ['[project-flow] request failed: Error: system browser startup timed out'],
  'runtime-startup': [
    'web did not expose status in time',
    'Error: daemon did not expose status in time',
  ],
};

// Real-failure signatures that veto a soft (timing) match in the same output.
const vetoLines: Record<string, string[]> = {
  real: [
    'AssertionError: expected "spy" to be called 2 times, but got 1 times',
    'AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:',
    'TestingLibraryElementError: Unable to find an element with the text: Saved. This could be because the text is broken up by multiple elements.',
    'error TS2345: Argument of type \'string\' is not assignable to parameter of type \'number\'.',
  ],
  quota: [
    'ERROR: failed to push ghcr.io/linghaosu/dc-prototype-agent-agent:4059c052: denied: adding 1.0 GiB of storage resource, which when updated to current usage of 99.0 GiB will exceed the configured upper limit of 100.0 GiB.',
    'ERROR: Harbor quota is insufficient: 0.84 GiB free (99.16 GiB used of 100.00 GiB), 3.00 GiB required. Free space in registry.example.test/ci (see deploy/ci/README.md, Retention) and retry.',
  ],
};

// Real failures from the same jobs; none of these may trigger a retry.
const realFailures = [
  'AssertionError: {"error":{"code":"BAD_REQUEST","message":"The project Flow request could not be completed."}}: expected 400 to be 200 // Object.is equality',
  ...vetoLines.real!,
  'Error: timed out waiting for review status; observed ["pending"]',
  'Error: timed out waiting for sidecar lifecycle lock after 30000ms',
  ' ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command failed with exit code 1: vitest run -c vitest.config.ts tests/auth/project-flow-multi-user.test.ts',
  'ERROR: failed to push ghcr.io/linghaosu/dc-prototype-agent-daemon:99bf: denied: adding 319.9 MiB of storage resource, which when updated to current usage of 99.8 GiB will exceed the configured upper limit of 100.0 GiB.',
  'ERROR: registry.example.test/ci/design-loom-ci-node-validate@sha256:a6b3: not found',
  'npm error code E404',
  'npm error 404 Not Found - GET https://registry.npmmirror.com/@anthropic-ai%2fmissing - Not found',
  'ERROR: Job failed: exit code 1',
  'Error: web exited before exposing status',
];

test('every transient reason matches its recorded log line and no real failure', () => {
  const patterns = loadTransientPatterns();
  const reasons = (kinds: string[]) => [...new Set(patterns.filter(pattern => kinds.includes(pattern.kind)).map(pattern => pattern.reason))].sort();
  assert.deepEqual(reasons(['hard', 'soft']), Object.keys(transientLines).sort(), 'every reason needs a recorded line');
  assert.deepEqual(reasons(['veto']), Object.keys(vetoLines).sort(), 'every veto needs a recorded line');
  assert.deepEqual(patterns.filter(pattern => pattern.kind === 'soft').map(pattern => pattern.reason), ['registry-network', 'registry-blob-upload', 'test-timeout', 'keepalive-socket']);
  for (const [reason, lines] of Object.entries(transientLines)) {
    for (const line of lines) assert.equal(classifyTransientText(`noise\n${line}\nmore noise\n`, patterns), reason, line);
  }
  for (const line of realFailures) assert.equal(classifyTransientText(line, patterns), undefined, line);
  for (const line of Object.values(vetoLines).flat()) {
    const scanner = new TransientScanner(patterns);
    scanner.push(`${line}\n`);
    scanner.end();
    assert.equal(scanner.veto, line);
  }
  // A full quota is never retried, even when a budget timeout or a dropped
  // upload/transport error from the same push shares the log.
  for (const line of vetoLines.quota!) {
    for (const soft of [transientLines['test-timeout']![0]!, ...transientLines['registry-blob-upload']!, transientLines['registry-network']![0]!]) {
      assert.equal(classifyTransientText(`${soft}\n${line}`, patterns), undefined, `${line} + ${soft}`);
    }
  }
  // ANSI colour and CRLF from Vitest/pnpm do not hide a signature.
  assert.equal(classifyTransientText('\x1b[31mError: listen EADDRINUSE: address already in use 127.0.0.1:1\x1b[39m\r\n', patterns), 'port-in-use');
});

test('a budget timeout next to a real failure is a failure; a broken environment next to one still retries', () => {
  // Reviewer reproduction: an assertion elsewhere in the run plus a case that timed out.
  const mixed = ['AssertionError: expected 1 to be 2', 'Error: Test timed out in 20000ms.'].join('\n');
  assert.equal(classifyTransientText(mixed), undefined);
  assert.equal(classifyTransientText([...realFailures, ...transientLines['test-timeout']!].join('\n')), undefined);
  // Job 2928313: the Flow suite asserted 200 after Chromium never came up — the assertion is a consequence.
  assert.equal(classifyTransientText([realFailures[0]!, transientLines['browser-startup']![0]!].join('\n')), 'browser-startup');
  assert.equal(classifyTransientText([...realFailures, transientLines['browser-startup']![0], transientLines['docker-daemon']![0]].join('\n')), 'docker-daemon');
  // A soft match alone counts, and names the case that timed out.
  const scanner = new TransientScanner(loadTransientPatterns());
  scanner.push(' ✓ tests/a.test.tsx > fine 12ms\n FAIL  tests/components/FileWorkspace.flow.test.tsx > FileWorkspace flow > does not save an empty fallback\nError: Test timed out in 5000ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".\n');
  scanner.end();
  assert.equal(scanner.reason, 'test-timeout');
  assert.equal(scanner.detail, 'FAIL  tests/components/FileWorkspace.flow.test.tsx > FileWorkspace flow > does not save an empty fallback');
  const bare = new TransientScanner(loadTransientPatterns());
  bare.push('Error: Hook timed out in 10000ms.\n');
  bare.end();
  assert.equal(bare.detail, 'Error: Hook timed out in 10000ms.');
});

// Job 2940489 (validate:packages-tests, pipeline 462896): a pnpm -r lane whose log
// holds one budget timeout (tools/serve) and thirteen real `zstd CLI is required`
// failures (tools/release) — plain `Error:` lines, not assertions, so the veto
// list did not catch them and the lane was wrongly retried as `test-timeout`.
const mixedPackagesLaneLog = [
  'tools/serve test:  ❯ tests/release-metadata-publish.test.ts (4 tests | 1 failed) 7284ms',
  'tools/serve test:      × publishes complete beta, prerelease, preview, and stable metadata through the release storage fixture 5016ms',
  'tools/serve test: ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  'tools/serve test:  FAIL  tests/release-metadata-publish.test.ts > shared release metadata publisher > publishes complete beta, prerelease, preview, and stable metadata through the release storage fixture',
  'tools/serve test: Error: Test timed out in 5000ms.',
  'tools/serve test: If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
  'tools/serve test:  Test Files  1 failed | 4 passed (5)',
  'tools/release test: ⎯⎯⎯⎯⎯⎯ Failed Tests 13 ⎯⎯⎯⎯⎯⎯⎯',
  'tools/release test:  FAIL  tests/catalog-pack.test.ts > catalog pack > writes checksums, provenance, previews, and runnable entry assets',
  'tools/release test: Error: zstd CLI is required to pack catalog bundles (install zstd)',
  'tools/release test:  ❯ createBundleTarZst src/catalog/pack.ts:93:11',
  'tools/release test:  FAIL  tests/catalog-pack.test.ts > catalog pack > verify rejects tampering with catalog.json',
  'tools/release test: Error: zstd CLI is required to pack catalog bundles (install zstd)',
  ' ERR_PNPM_RECURSIVE_FAIL  ',
  'Summary: 4 fails, 20 passes',
].join('\n');

// Job 2940481 (validate:daemon-tests-full 5/8, same pipeline): six failures, six timeouts.
const allTimeoutsLog = [
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 6 ⎯⎯⎯⎯⎯⎯⎯',
  ' FAIL   daemon  tests/brand-prefetch.test.ts > prefetchFromHtml (extract from already-rendered DOM) > flags an anti-bot challenge page as blocked and thin',
  'Error: Test timed out in 20000ms.',
  'If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
  ...[968, 1029, 1092, 1407, 1474].flatMap(line => [
    ` FAIL   daemon  tests/brand-routes.test.ts > brand routes > case at line ${line}`,
    'Error: Test timed out in 20000ms.',
  ]),
  ' Test Files  2 failed | 151 passed (153)',
  '      Tests  6 failed | 1636 passed (1642)',
].join('\n');

// S12 review reproduction (vitest 4.1.6): one beforeEach past its budget fails three
// cases; Vitest prints three FAIL lines and the error ONCE.
const sharedHookTimeoutLog = [
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯',
  ' FAIL  hook.test.ts > boot > a',
  ' FAIL  hook.test.ts > boot > b',
  ' FAIL  hook.test.ts > boot > c',
  'Error: Hook timed out in 300ms.',
  'If this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".',
  '      Tests  3 failed (3)',
].join('\n');

test('a soft timeout counts only when every failed case under the Vitest summary is a timeout', () => {
  const patterns = loadTransientPatterns();
  const scan = (text: string) => { const scanner = new TransientScanner(patterns); scanner.push(`${text}\n`); scanner.end(); return scanner; };
  const mixed = scan(mixedPackagesLaneLog);
  assert.equal(mixed.reason, undefined);
  assert.match(mixed.softRejected!, /Vitest reports 14 failure\(s\) but only 1 timed out/);
  const timeouts = scan(allTimeoutsLog);
  assert.equal(timeouts.reason, 'test-timeout');
  assert.equal(timeouts.softRejected, undefined);
  assert.equal(timeouts.detail, 'FAIL   daemon  tests/brand-prefetch.test.ts > prefetchFromHtml (extract from already-rendered DOM) > flags an anti-bot challenge page as blocked and thin');
  // Cases sharing one error block: three FAIL lines, one message, all three are timeouts.
  const shared = scan(sharedHookTimeoutLog);
  assert.equal(shared.reason, 'test-timeout');
  assert.equal(shared.detail, 'FAIL  hook.test.ts > boot > c');
  // A real error's FAIL lines are consumed by that error, never by a later timeout in the same run.
  assert.equal(scan([
    '⎯⎯ Failed Tests 3 ⎯⎯', ' FAIL  a.test.ts > x', ' FAIL  a.test.ts > y', 'Error: zstd CLI is required to pack catalog bundles (install zstd)',
    '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯', ' FAIL  a.test.ts > z', 'Error: Test timed out in 5000ms.',
  ].join('\n')).softRejected, 'Vitest reports 3 failure(s) but only 1 timed out');
  // Failed Suites (a hook timeout) is counted like Failed Tests; our own CI_TRANSIENT echo is not a second occurrence.
  assert.equal(scan('⎯⎯ Failed Suites 1 ⎯⎯\n FAIL  tests/a.test.ts\nError: Hook timed out in 10000ms.\nCI_TRANSIENT_DETAIL=Error: Hook timed out in 10000ms.').reason, 'test-timeout');
  assert.equal(scan('⎯⎯ Failed Suites 2 ⎯⎯\n FAIL  tests/a.test.ts\nError: Hook timed out in 10000ms.\n FAIL  tests/b.test.ts\nError: Cannot find package "x"').reason, undefined);
  // No summary header at all (a runner that is not Vitest): the soft match stands on its own, as before.
  assert.equal(scan('Error: Test timed out in 5000ms.').reason, 'test-timeout');
});

test('patterns stay in the regex subset JavaScript and POSIX grep -E agree on', async () => {
  const source = await readFile(new URL('../ci/transient-patterns.tsv', import.meta.url), 'utf8');
  for (const pattern of parseTransientPatterns(source)) {
    assert.doesNotMatch(pattern.source, /\\[dDsSwWbB]|\(\?|\[\[:/, `${pattern.reason}: ${pattern.source}`);
  }
  assert.throws(() => parseTransientPatterns('no-tab-here'), /expected <reason><TAB><regex>/);
  assert.throws(() => parseTransientPatterns('Bad Reason\tx'), /expected/);
  assert.deepEqual(parseTransientPatterns('!real\ta\n?soft\tb\nhard\tc').map(({ reason, kind }) => ({ reason, kind })),
    [{ reason: 'real', kind: 'veto' }, { reason: 'soft', kind: 'soft' }, { reason: 'hard', kind: 'hard' }]);
});

test('verdicts retry only classified failures and never inherit the transient exit code', () => {
  assert.deepEqual(transientVerdict(0, null, 'port-in-use'), { exitCode: 0 });
  assert.deepEqual(transientVerdict(1, null, 'port-in-use'), { exitCode: TRANSIENT_EXIT_CODE, reason: 'port-in-use' });
  assert.deepEqual(transientVerdict(1, null, 'test-timeout', 'FAIL  tests/a.test.ts > case'), { exitCode: TRANSIENT_EXIT_CODE, reason: 'test-timeout', detail: 'FAIL  tests/a.test.ts > case' });
  assert.deepEqual(transientVerdict(1, null, undefined), { exitCode: 1 });
  assert.deepEqual(transientVerdict(TRANSIENT_EXIT_CODE, null, undefined), { exitCode: 1 });
  assert.deepEqual(transientVerdict(null, 'SIGKILL', undefined), { exitCode: 137 });
});

function script(lines: string[], code: number): string[] {
  return ['-e', `${lines.map(line => `console.error(${JSON.stringify(line)});`).join('')}process.exit(${code})`];
}

test('the Node runner streams output unchanged and classifies the failed command', async () => {
  const sink = () => { const chunks: string[] = []; return { chunks, write: (chunk: string | Buffer) => { chunks.push(String(chunk)); } }; };
  const transient = sink(), real = sink(), passed = sink();
  assert.deepEqual(await runClassified(process.execPath, script([transientLines['port-in-use']![0]!], 1), { stdout: sink(), stderr: transient }),
    { exitCode: TRANSIENT_EXIT_CODE, reason: 'port-in-use', detail: transientLines['port-in-use']![0] });
  assert.match(transient.chunks.join(''), /listen EADDRINUSE[\s\S]*\nCI_TRANSIENT=port-in-use\n/);
  assert.deepEqual(await runClassified(process.execPath, script([realFailures[0]!], 3), { stdout: sink(), stderr: real }), { exitCode: 3 });
  assert.doesNotMatch(real.chunks.join(''), /CI_TRANSIENT/);
  const timedOut = sink(), vetoed = sink();
  assert.deepEqual(await runClassified(process.execPath, script([' FAIL  tests/x.test.ts > slow', 'Error: Test timed out in 5000ms.'], 1), { stdout: sink(), stderr: timedOut }),
    { exitCode: TRANSIENT_EXIT_CODE, reason: 'test-timeout', detail: 'FAIL  tests/x.test.ts > slow' });
  assert.match(timedOut.chunks.join(''), /\nCI_TRANSIENT=test-timeout\nCI_TRANSIENT_DETAIL=FAIL  tests\/x\.test\.ts > slow\n/);
  assert.deepEqual(await runClassified(process.execPath, script(['AssertionError: expected 1 to be 2', 'Error: Test timed out in 5000ms.'], 1), { stdout: sink(), stderr: vetoed }), { exitCode: 1 });
  assert.match(vetoed.chunks.join(''), /not retrying .*real failure: AssertionError: expected 1 to be 2\n/);
  assert.doesNotMatch(vetoed.chunks.join(''), /CI_TRANSIENT=/);
  // Job 2932643: an assertion with no timing signature at all is a plain failure, and says nothing about retries.
  const plain = sink();
  assert.deepEqual(await runClassified(process.execPath, script(['AssertionError: expected { …(53) } to match object { status: \'succeeded\', …(2) }'], 1), { stdout: sink(), stderr: plain }), { exitCode: 1 });
  assert.doesNotMatch(plain.chunks.join(''), /not retrying|CI_TRANSIENT/);
  assert.deepEqual(await runClassified(process.execPath, script([transientLines['port-in-use']![0]!], 0), { stdout: sink(), stderr: passed }), { exitCode: 0 });
  assert.deepEqual(await runClassified(process.execPath, script(['plain'], TRANSIENT_EXIT_CODE), { stdout: sink(), stderr: sink() }), { exitCode: 1 });
});

async function exitOf(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(command, args);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code: number; stdout: string; stderr: string };
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
}

test('the Node CLI and the POSIX port agree on every recorded line', { skip: process.platform === 'win32' }, async () => {
  const cases = [
    ...Object.entries(transientLines).flatMap(([reason, lines]) => lines.map(line => ({ line, reason: reason as string | undefined }))),
    ...realFailures.map(line => ({ line, reason: undefined })),
    // Soft next to a veto: failure. Hard next to a veto: still transient.
    { line: `AssertionError: expected 1 to be 2\n${transientLines['test-timeout']![0]}`, reason: undefined },
    { line: `${vetoLines.real![0]}\n${transientLines['port-in-use']![0]}`, reason: 'port-in-use' },
    // The Vitest failure count rule, in both runners.
    { line: mixedPackagesLaneLog, reason: undefined },
    { line: allTimeoutsLog, reason: 'test-timeout' },
    { line: sharedHookTimeoutLog, reason: 'test-timeout' },
    // A quota denial in the same push log vetoes the soft blob-upload signature.
    { line: `${transientLines['registry-blob-upload']![0]}\n${vetoLines.quota![0]}`, reason: undefined },
  ];
  for (const { line, reason } of cases) {
    const command = ['-c', 'printf "%s\\n" "$1" >&2; exit 1', 'fail', line];
    const viaNode = await exitOf(process.execPath, [nodeRunner, 'run', '--', 'sh', ...command]);
    const viaShell = await exitOf('sh', [shellRunner, 'sh', ...command]);
    for (const [name, result] of [['node', viaNode], ['sh', viaShell]] as const) {
      assert.equal(result.code, reason ? TRANSIENT_EXIT_CODE : 1, `${name}: ${line}`);
      assert.equal(/CI_TRANSIENT=([a-z-]+)/.exec(result.stderr)?.[1], reason, `${name}: ${line}`);
      assert.ok((result.stdout + result.stderr).includes(line), `${name} must stream the output`);
    }
  }
  assert.equal((await exitOf('sh', [shellRunner, 'sh', '-c', 'exit 0'])).code, 0);
  assert.equal((await exitOf('sh', [shellRunner, 'sh', '-c', `exit ${TRANSIENT_EXIT_CODE}`])).code, 1);
  assert.equal((await exitOf('sh', [shellRunner, 'sh', '-c', 'exit 7'])).code, 7);
});

/**
 * GitLab Runner's Bash shell (shells/bash.go, v18.11.3) runs the job script as
 * `: | eval '<script>'` under errexit, or as `: | (eval '<script>')` with
 * FF_USE_NEW_BASH_EVAL_STRATEGY. Bash exits the pipeline subshell with 1 when
 * errexit fires inside the legacy eval, so the command's own status is lost.
 */
function runnerBashTemplate(script: string, newEvalStrategy: boolean): string {
  const quoted = `$'${script.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
  return [
    'trap exit 1 TERM',
    'if set -o | grep pipefail > /dev/null; then set -o pipefail; fi; set -o errexit',
    'set +o noclobber',
    newEvalStrategy ? `: | (eval ${quoted})` : `: | eval ${quoted}`,
    'exit 0',
    '',
  ].join('\n');
}

test('the Runner Bash template forwards exit 75 only with the new eval strategy', { skip: process.platform === 'win32' }, async () => {
  const bash = await exitOf('bash', ['-c', 'echo "$BASH_VERSION"']);
  if (bash.code !== 0) return; // no Bash here: the Node-less Docker carrier is the same case, and it did retry (job 2932294).
  const line = transientLines['vitest-worker-start']![0]!;
  // One script line per .gitlab-ci.yml entry, as the Runner writes them.
  const script = `echo "$ validate"\n${process.execPath} ${nodeRunner} run -- sh -c 'printf "%s\\n" "$1" >&2; exit 1' fail ${JSON.stringify(line)}\necho never\n`;
  const legacy = await exitOf('bash', ['-c', runnerBashTemplate(script, false)]);
  const subshell = await exitOf('bash', ['-c', runnerBashTemplate(script, true)]);
  for (const result of [legacy, subshell]) {
    assert.match(result.stderr, /CI_TRANSIENT=vitest-worker-start/);
    assert.doesNotMatch(result.stdout, /never/);
  }
  // Pipeline 461549, jobs 2932289 / 2932287: "exiting 75" in the log, "Job failed: exit code 1" from the Runner.
  assert.equal(legacy.code, 1, `legacy template (bash ${bash.stdout.trim()})`);
  assert.equal(subshell.code, TRANSIENT_EXIT_CODE, `new eval strategy (bash ${bash.stdout.trim()})`);
  // A block script (`|`) with its own set -eu, as prepare:workspace and build:images write them.
  const block = `set -eu\nstarted=1\nsh ${shellRunner} sh -c 'printf "%s\\n" "$1" >&2; exit 1' fail ${JSON.stringify(transientLines['docker-daemon']![0])}\necho never\n`;
  assert.equal((await exitOf('bash', ['-c', runnerBashTemplate(block, true)])).code, TRANSIENT_EXIT_CODE);
});

const job = (id: number, name: string, status: string, failure_reason: string | null = null): PipelineJob =>
  ({ id, name, status, failure_reason, created_at: `2026-10-31T00:00:${String(id).padStart(2, '0')}Z` });

test('the retry report counts attempts per job and names each earlier failure', () => {
  const jobs = [
    job(1, 'validate:daemon-tests', 'failed', 'script_failure'), job(4, 'validate:daemon-tests', 'failed', 'runner_system_failure'),
    job(7, 'validate:daemon-tests', 'success'), job(2, 'validate:web-tests', 'success'), job(3, 'build:images: [agent]', 'failed', 'script_failure'),
    job(5, 'build:images: [agent]', 'failed', 'script_failure'), job(6, 'report:retries', 'running'), job(8, 'build:validate-image', 'manual'),
  ];
  const report = summarizeRetries('99', jobs, new Map([[1, 'port-in-use']]), 'report:retries');
  assert.deepEqual(report, {
    pipelineId: '99', totalRetries: 3, jobs: [
      { name: 'build:images: [agent]', attempts: 2, retries: 1, reasons: ['script_failure'], details: [], finalStatus: 'failed' },
      { name: 'validate:daemon-tests', attempts: 3, retries: 2, reasons: ['transient:port-in-use', 'runner_system_failure'], details: [], finalStatus: 'success' },
      { name: 'validate:web-tests', attempts: 1, retries: 0, reasons: [], details: [], finalStatus: 'success' },
    ],
  });
  assert.equal(retrySummaryLine(report), 'ci-retries: pipeline 99 total=3 build:images: [agent]=1(script_failure); validate:daemon-tests=2(transient:port-in-use,runner_system_failure)');
  assert.deepEqual(retryWarnings(report), [], 'infrastructure retries are not warnings');
  assert.equal(retrySummaryLine(summarizeRetries('5', [job(1, 'a', 'success')], new Map())), 'ci-retries: pipeline 5 total=0 (no job was retried)');
  assert.equal(transientReasonInLog('2026-10-31T00:00:00Z 01E CI_TRANSIENT=npm-network\n'), 'npm-network');
  assert.equal(transientReasonInLog('echo CI_TRANSIENT=$reason'), undefined);
  // A retry-only pass after a budget timeout is reported as a warning with the case that timed out.
  const detail = 'FAIL  tests/components/FileWorkspace.flow.test.tsx > FileWorkspace flow > does not save an empty fallback';
  assert.deepEqual(transientAttemptInLog(`vitest...\nCI_TRANSIENT=test-timeout\nCI_TRANSIENT_DETAIL=${detail}\r\n`), { reason: 'test-timeout', detail });
  assert.deepEqual(transientAttemptInLog('CI_TRANSIENT=port-in-use\n'), { reason: 'port-in-use' });
  const timedOut = summarizeRetries('7', [job(1, 'validate:web-tests', 'failed', 'script_failure'), job(2, 'validate:web-tests', 'success')],
    new Map([[1, { reason: 'test-timeout', detail }]]));
  assert.deepEqual(timedOut.jobs[0]!.details, [detail]);
  assert.deepEqual(retryWarnings(timedOut), [`validate:web-tests passed only after a retry (transient:test-timeout): ${detail}`]);
});

test('the retry report reads only retried script failures through the API', async () => {
  const requested: string[] = [];
  const jobs = [job(1, 'validate:static', 'failed', 'script_failure'), job(2, 'validate:static', 'success'), job(3, 'release:images', 'failed', 'script_failure')];
  const fake: typeof fetch = async input => {
    const url = String(input); requested.push(url.replace('https://gitlab.test/api/v4/projects/3533', ''));
    if (url.includes('/pipelines/42/jobs')) return new Response(JSON.stringify(jobs));
    if (url.endsWith('/jobs/1/trace')) return new Response('vitest...\nCI_TRANSIENT=vitest-worker-start\n');
    return new Response('', { status: 404 });
  };
  const report = await collectRetryReport({ CI_API_V4_URL: 'https://gitlab.test/api/v4', CI_PROJECT_ID: '3533', CI_PIPELINE_ID: '42', CI_JOB_TOKEN: 't' }, fake);
  assert.deepEqual(requested, ['/pipelines/42/jobs?include_retried=true&per_page=100&page=1', '/jobs/1/trace']);
  assert.deepEqual(report.jobs.find(entry => entry.name === 'validate:static')?.reasons, ['transient:vitest-worker-start']);
  await assert.rejects(collectRetryReport({ CI_API_V4_URL: 'https://gitlab.test/api/v4', CI_PROJECT_ID: '3533', CI_PIPELINE_ID: 'x' }, fake), /Missing/);
});

