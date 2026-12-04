import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll } from 'vitest';

import { createProcessErrorGuard } from './helpers/process-error-guard.js';

const daemonRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemonCliDist = path.join(daemonRoot, 'dist', 'cli.js');

function pnpmInvocation(): { args: string[]; command: string } {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && /\.(?:cjs|js)$/iu.test(npmExecPath)) {
    return { command: process.execPath, args: [npmExecPath] };
  }
  return { command: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', args: [] };
}

function ensureDaemonCliBuilt() {
  if (existsSync(daemonCliDist)) return;
  const pnpm = pnpmInvocation();
  execFileSync(pnpm.command, [...pnpm.args, 'run', 'build'], {
    cwd: daemonRoot,
    stdio: 'inherit',
    env: process.env,
  });
}

const TEST_DATA_DIR_SYMBOL = Symbol.for('open-design.daemon.vitestDataDir');

const globalState = globalThis as typeof globalThis & {
  [TEST_DATA_DIR_SYMBOL]?: string;
};

if (!globalState[TEST_DATA_DIR_SYMBOL]) {
  globalState[TEST_DATA_DIR_SYMBOL] = mkdtempSync(path.join(tmpdir(), 'od-daemon-vitest-'));

  process.once('exit', () => {
    rmSync(globalState[TEST_DATA_DIR_SYMBOL]!, { force: true, recursive: true });
  });
}

// Server paths are resolved at module import time. Force every daemon test
// process to use one isolated data directory before any test imports server.ts,
// so tests can never read or overwrite the developer's real repo `.od` data.
process.env.OD_DATA_DIR = globalState[TEST_DATA_DIR_SYMBOL];
// No real network in a unit test: the public favicon-service tier (google /
// duckduckgo) would otherwise be contacted for every logo-less brand fixture,
// and on a Runner without egress each of those waits on DNS.
process.env.OD_BRAND_FAVICON_SERVICES = 'off';
// Keep unit tests from reading a developer's stored OpenCode profile and routing
// Langfuse-shaped telemetry through the authenticated OpenCode sink by accident.

// A daemon test run launched from inside an agent host (Claude Code / Claude
// Desktop, an IDE extension) inherits that host's own Anthropic endpoint and
// session variables. Fake Claude bins spawned by the suites would then see a
// custom ANTHROPIC_BASE_URL and change their guidance, so drop the host's
// agent-session environment before any suite reads process.env. CI never sets
// these; tests that need one stub it explicitly.
for (const key of Object.keys(process.env)) {
  if (/^CLAUDE_CODE_/u.test(key) || key === 'ANTHROPIC_BASE_URL' || key === 'ANTHROPIC_AUTH_TOKEN' || key === 'CLAUDECODE') delete process.env[key];
}

// Publish/share endpoints shell out through OD_NODE_BIN + OD_BIN (dist/cli.js).
// Build the CLI artifact once per vitest process so package tests do not depend
// on a prior manual `pnpm --filter @open-design/daemon build`.
ensureDaemonCliBuilt();
process.env.OD_DAEMON_CLI_PATH = daemonCliDist;

// A file whose process sees an uncaught exception or unhandled rejection fails
// with every stack printed; see tests/helpers/process-error-guard.ts for the
// rationale and the opt-out for files that test fatal handling itself.
const processErrorGuard = createProcessErrorGuard();
beforeAll(() => processErrorGuard.start());
afterAll(async () => {
  const errors = await processErrorGuard.stop();
  if (errors.length > 0) {
    throw new Error(
      `${errors.length} uncaught error(s) in this test file's process:\n\n${errors.join('\n\n')}`,
    );
  }
});
