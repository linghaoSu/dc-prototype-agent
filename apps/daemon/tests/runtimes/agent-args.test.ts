import { existsSync, readFileSync } from 'node:fs';
import { test } from 'vitest';
import {
  AGENT_DEFS, assert, claude, codex, cursorAgent, detectAgents, join, mkdtempSync, rmSync, spawnEnvForAgent, tmpdir, writeFileSync, chmodSync,
} from './helpers/test-helpers.js';
import { agentCapabilities } from '../../src/runtimes/capabilities.js';
import {
  getRememberedLiveModels,
  rememberLiveModels,
} from '../../src/runtimes/models.js';
import type { TestAgentDef } from './helpers/test-helpers.js';

// ---- Cursor Agent --trust capability (issue #4461) -------------------------
// `--trust` is only honored in `-p`/headless mode and only exists on newer
// cursor-agent builds. Older installs reject it with "unknown option
// '--trust'" and exit 1, killing Test and task execution. The flag is gated
// on the `--help` probe (capabilityFlags) like claude's --add-dir, so the
// baseline (no probe / probe failed -> caps = {}) must omit it.

test('cursor-agent omits --trust by default until the --help probe confirms support (issue #4461)', () => {
  // Default state before any capability probe: agentCapabilities has no entry
  // -> buildArgs gets `caps = {}` -> caps.trust is undefined -> falsy -> no
  // --trust. This is also the "probe threw" case (timeout, binary missing,
  // non-zero --help exit), which is exactly the older cursor-agent that
  // rejects the flag. Omitting it keeps Test working there.
  agentCapabilities.delete('cursor-agent');
  const args = cursorAgent.buildArgs(
    '',
    [],
    [],
    {},
    { cwd: '/tmp/od-project' },
  );

  assert.deepEqual(args, [
    '--print',
    '--output-format',
    'stream-json',
    '--stream-partial-output',
    '--force',
    '--workspace',
    '/tmp/od-project',
  ]);
  assert.equal(args.includes('--trust'), false);
  assert.equal(args.includes('--sandbox'), false);
});

test('cursor-agent passes --trust once the --help probe detects it', () => {
  agentCapabilities.set('cursor-agent', { trust: true });
  try {
    const args = cursorAgent.buildArgs(
      '',
      [],
      [],
      {},
      { cwd: '/tmp/od-project' },
    );

    assert.deepEqual(args, [
      '--print',
      '--output-format',
      'stream-json',
      '--stream-partial-output',
      '--force',
      '--trust',
      '--workspace',
      '/tmp/od-project',
    ]);
  } finally {
    agentCapabilities.delete('cursor-agent');
  }
});

test('cursor-agent turns its own sandbox off once the --help probe sees --sandbox (the Pod is the sandbox)', () => {
  agentCapabilities.set('cursor-agent', { trust: true, sandbox: true });
  try {
    const args = cursorAgent.buildArgs('', [], [], { model: 'gpt-5' }, { cwd: '/tmp/od-project' });
    assert.deepEqual(args.slice(args.indexOf('--trust')), ['--trust', '--sandbox', 'disabled', '--workspace', '/tmp/od-project', '--model', 'gpt-5']);
  } finally {
    agentCapabilities.delete('cursor-agent');
  }
});

test('cursor-agent passes --disable-auto-update / --disable-indexing only where the switch probe saw them', () => {
  agentCapabilities.set('cursor-agent', { disableAutoUpdate: true, disableIndexing: true });
  try {
    const args = cursorAgent.buildArgs('', [], [], {}, { cwd: '/tmp/od-project' });
    assert.deepEqual(args.slice(0, 3), ['--disable-auto-update', '--disable-indexing', '--print']);
  } finally {
    agentCapabilities.delete('cursor-agent');
  }
  assert.deepEqual(cursorAgent.hiddenCapabilityFlags?.switches, { '--disable-auto-update': 'disableAutoUpdate', '--disable-indexing': 'disableIndexing' });
  assert.deepEqual(cursorAgent.hiddenCapabilityFlags?.switchProbeArgs, ['--version']);
});

test('detection probes hidden switches as `<switch> --version` and records only accepted ones', async () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'od-cursor-switches-'));
  const previous = { PATH: process.env.PATH, OD_AGENT_HOME: process.env.OD_AGENT_HOME };
  try {
    const bin = join(dir, 'cursor-agent');
    // Knows --disable-indexing, not --disable-auto-update (an older build).
    writeFileSync(bin, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "2026.05.07-test"; exit 0; fi',
      'if [ "$1" = "--disable-indexing" ] && [ "$2" = "--version" ]; then echo "2026.05.07-test"; exit 0; fi',
      'case "$1" in --*) echo "error: unknown option \'$1\'" >&2; exit 1;; esac',
      'if [ "$1" = "models" ]; then echo "auto"; exit 0; fi',
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(bin, 0o755);
    process.env.PATH = dir;
    process.env.OD_AGENT_HOME = dir;
    agentCapabilities.delete('cursor-agent');
    await detectAgents();
    const args = cursorAgent.buildArgs('', [], [], {}, { cwd: '/tmp/od-project' });
    assert.equal(args.includes('--disable-indexing'), true);
    assert.equal(args.includes('--disable-auto-update'), false);
  } finally {
    agentCapabilities.delete('cursor-agent');
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cursor-agent declares the --trust and --sandbox capability probes (issue #4461 root cause)', () => {
  assert.deepEqual(cursorAgent.helpArgs, ['--help']);
  assert.equal(cursorAgent.capabilityFlags?.['--trust'], 'trust');
  assert.equal(cursorAgent.capabilityFlags?.['--sandbox'], 'sandbox');
});

test('cursor-agent checks auth with `models`, not `status` (status exits 0 when signed out)', () => {
  assert.deepEqual(cursorAgent.authProbe?.args, ['models']);
});

// ---- reasoning-effort clamp ------------------------------------------------
// Drives clampCodexReasoning through the public buildArgs surface so the
// helper stays non-exported. The wire-level `-c model_reasoning_effort="..."`
// flag is what the codex CLI (and ultimately OpenAI) actually sees.

test('codex buildArgs clamps reasoning effort per model', () => {
  const cases: Array<[string | undefined, string, string]> = [
    // [model, reasoning, expected wire-level effort]
    // gpt-5.5 family (and unknown / 'default' which we treat as 5.5):
    // minimal -> low, others pass through.
    [undefined, 'minimal', 'low'],
    ['default', 'minimal', 'low'],
    ['gpt-5.2', 'minimal', 'low'],
    ['gpt-5.3', 'minimal', 'low'],
    ['gpt-5.4', 'minimal', 'low'],
    ['gpt-5.5', 'minimal', 'low'],
    ['gpt-5.5', 'low', 'low'],
    ['gpt-5.5', 'medium', 'medium'],
    ['gpt-5.5', 'high', 'high'],
    ['vendor/gpt-5.5-foo', 'minimal', 'low'], // path-style id
    // gpt-5.1: xhigh isn't supported, others pass through.
    ['gpt-5.1', 'xhigh', 'high'],
    ['gpt-5.1', 'high', 'high'],
    // gpt-5.1-codex-mini: caps at medium / high only.
    ['gpt-5.1-codex-mini', 'minimal', 'medium'],
    ['gpt-5.1-codex-mini', 'low', 'medium'],
    ['gpt-5.1-codex-mini', 'medium', 'medium'],
    ['gpt-5.1-codex-mini', 'high', 'high'],
    ['gpt-5.1-codex-mini', 'xhigh', 'high'],
    // Unknown / future families: pass through; let the API surface its error
    // as the signal a new rule belongs in clampCodexReasoning.
    ['gpt-6', 'minimal', 'minimal'],
  ];
  for (const [model, reasoning, expected] of cases) {
    const args = codex.buildArgs(
      '',
      [],
      [],
      { ...(model === undefined ? {} : { model }), reasoning },
      { cwd: '/tmp/od-project' },
    );
    assert.ok(
      args.includes(`model_reasoning_effort="${expected}"`),
      `(model=${model ?? '<none>'}, reasoning=${reasoning}) → expected ${expected}; args=${JSON.stringify(args)}`,
    );
  }
});

test('codex buildArgs omits model_reasoning_effort when reasoning is "default"', () => {
  const args = codex.buildArgs(
    '',
    [],
    [],
    { reasoning: 'default' },
    { cwd: '/tmp/od-project' },
  );

  assert.equal(
    args.some(
      (a) => typeof a === 'string' && a.startsWith('model_reasoning_effort='),
    ),
    false,
  );
});

test('claude flags promptViaStdin and never embeds the prompt in argv', () => {
  // Long composed prompts (system prompt + design system + skill body +
  // user message) routinely exceed Linux MAX_ARG_STRLEN (~128 KB) and the
  // Windows CreateProcess command-line cap (~32 KB direct, ~8 KB via .cmd
  // shim). The fix is to deliver the prompt on stdin instead of argv —
  // these assertions guard that contract.
  assert.equal(claude.promptViaStdin, true);

  const longPrompt = 'x'.repeat(200_000);
  const args = claude.buildArgs(
    longPrompt,
    [],
    [],
    {},
    { cwd: '/tmp/od-project' },
  );

  assert.ok(Array.isArray(args), 'claude.buildArgs must return argv');
  assert.equal(
    args.includes(longPrompt),
    false,
    'prompt must not appear in argv',
  );
  for (const arg of args) {
    assert.ok(
      typeof arg === 'string' && arg.length < 1000,
      `no argv entry should carry the prompt body (saw length ${arg.length})`,
    );
  }
  // `-p` (print mode) must still be present; without it claude drops into
  // an interactive REPL that the daemon has no TTY for.
  assert.ok(args.includes('-p'), 'claude argv must include -p');
});

test('claude enables native Child behavior frames only for an observed OD Next Run', () => {
  assert.equal(
    claude.buildArgs('', [], [], {}, {}).includes('--forward-subagent-text'),
    false,
  );
  assert.equal(
    claude.capabilityFlags?.['--forward-subagent-text'],
    'forwardSubagentText',
  );
  agentCapabilities.set('claude', { forwardSubagentText: true });
  try {
    assert.equal(claude.buildArgs('', [], [], {}, {
      observeNativeChildBehavior: true,
    }).includes('--forward-subagent-text'), true);
  } finally {
    agentCapabilities.delete('claude');
  }
  assert.throws(
    () => claude.buildArgs('', [], [], {}, { observeNativeChildBehavior: true }),
    /advertised --forward-subagent-text support/,
  );
});

test('claude registers daemon-issued Build Package handles and rejects an unadvertised CLI', () => {
  const bindings = [{ nativeAgentHandle: 'od-build-1-0123456789abcdef', buildPackageId: 'package-a' }];
  agentCapabilities.set('claude', { customAgents: true });
  try {
    const args = claude.buildArgs('', [], [], {}, { nativeBuildPackageBindings: bindings });
    const flag = args.indexOf('--agents');
    assert.ok(flag >= 0);
    const definitions = JSON.parse(args[flag + 1]!);
    assert.deepEqual(Object.keys(definitions), ['od-build-1-0123456789abcdef']);
    assert.equal(JSON.stringify(definitions).includes('package-a'), false);
  } finally {
    agentCapabilities.delete('claude');
  }
  assert.throws(
    () => claude.buildArgs('', [], [], {}, { nativeBuildPackageBindings: bindings }),
    /advertised --agents support/,
  );
});

// ---- Claude Code --add-dir capability (issue #430) -------------------------
// Skill seeds (`skills/<id>/assets/template.html`) and design-system specs
// (`design-systems/<id>/DESIGN.md`) live outside the project cwd. Without
// `--add-dir`, Claude Code's directory access policy blocks reads on any
// path outside the working directory. Bug was that we probed global `claude
// --help` for `--add-dir` but that flag only appears in `claude -p --help`.

test('claude buildArgs passes --add-dir when dirs are supplied (issue #430, probing-failed baseline)', () => {
  // This is the default state before any capability probe runs: agentCapabilities
  // has no entry -> buildArgs gets `caps = {}` -> caps.addDir is undefined ->
  // undefined !== false -> true. This is also the "probing threw" case: timeout,
  // binary not found, non-zero exit code from --help. Dirs are always passed
  // unless capability probing explicitly detected --help and found no --add-dir.
  const args = claude.buildArgs(
    '',
    [],
    ['/repo/skills', '/repo/design-systems'],
    {},
  );

  const addDirIndex = args.indexOf('--add-dir');
  assert.ok(addDirIndex >= 0, '--add-dir must be present by default (safe baseline)');
  assert.equal(args[addDirIndex + 1], '/repo/skills');
  assert.equal(args[addDirIndex + 2], '/repo/design-systems');
  // Check flag ordering: --add-dir comes before --permission-mode
  const permModeIndex = args.indexOf('--permission-mode');
  assert.ok(
    addDirIndex < permModeIndex,
    `--add-dir (index ${addDirIndex}) should appear before --permission-mode (index ${permModeIndex})`,
  );
});

test('claude buildArgs drops empty / null dirs but keeps valid ones (issue #430 edge case)', () => {
  const args = claude.buildArgs('', [], ['', null, '/repo/skills', undefined] as unknown as string[], {});

  const addDirIndex = args.indexOf('--add-dir');
  assert.ok(addDirIndex >= 0, '--add-dir should survive filter');
  // Only the one valid path survives after --add-dir.
  assert.equal(args[addDirIndex + 1], '/repo/skills');
  // Should NOT have multiple --add-dir flags (one flag, N arguments).
  assert.equal(args.filter((a) => a === '--add-dir').length, 1);
  // Should NOT have null / undefined / '' sneaking into argv.
  assert.equal(args.includes(''), false);
  assert.equal(args.includes(null as unknown as string), false);
  assert.equal(args.includes(undefined as unknown as string), false);
});

test('claude helpArgs probes the -p subcommand where --add-dir lives (issue #430 root cause)', () => {
  assert.deepEqual(
    claude.helpArgs,
    ['-p', '--help'],
    `claude.helpArgs must be ['-p', '--help'], not just ['--help'], because --add-dir lives under the -p subcommand. Probing global help never finds it! Got: ${JSON.stringify(claude.helpArgs)}`,
  );
});
