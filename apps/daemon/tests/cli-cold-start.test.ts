// #26a — `od --help` must stay a thin cold start. Every subcommand file is
// imported at the top of `cli.ts`, so a heavy daemon service wired into one of
// them becomes part of every `od` invocation (an agent's `od project flow
// status` inside a run pays it too, and a loaded CI runner turned that into a
// timeout). This pins the daemon modules `--help` resolves: no services beyond
// the small `cli-format` helpers and the Archify path resolver, and a count
// budget so a new import is a deliberate decision.

import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { describeSubprocess, runSubprocess } from './helpers/subprocess.js';

const DAEMON_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_DIST = path.join(DAEMON_ROOT, 'dist', 'cli.js');

/** Daemon `dist/` modules `--help` may load: command parsers, help text and tiny formatters. */
const ALLOWED_SERVICE_MODULES = new Set([
  'services/archify-runtime.js',
  'services/design-components/cli-format.js',
  'services/design-systems/gitlab/cli-format.js',
  'services/design-templates/cli-format.js',
  'services/project-history/cli-format.js',
  'services/variant-expansion/cli-format.js',
]);
/**
 * 49 today (44 at d97e9c957a + G2's `cli/gitlab-read-cli`, `cli/gitlab`,
 * `mcp-gitlab-read`, H6's `cli/handoff`, H3's and H5's `cli-format`); a bump
 * needs a reason in the commit that moves it.
 */
const DAEMON_MODULE_BUDGET = 56;
/**
 * #26a(b): the WHOLE resolved graph, dependencies included — 313 today, 307 at
 * d97e9c957a, both ~215–230 ms of `--help`. The contracts bundle (and through
 * it zod and cheerio) was already part of it before `od doc spec` landed; what
 * this guards is a heavy dependency reaching the CLI's top-level imports
 * (jsdom, playwright, archify's vendor tree, sqlite — each adds dozens of
 * modules), which is what would move the cold start by the +100 ms that
 * turns a loaded CI runner's `od project flow status` into a timeout.
 */
const TOTAL_MODULE_BUDGET = 340;
const FORBIDDEN_DEPENDENCY_ROOTS = ['jsdom', 'playwright', 'better-sqlite3', 'express', 'ws', 'archify', 'node-pty', 'sharp'];

describe.skipIf(!existsSync(CLI_DIST))('od cli cold start (#26a)', () => {
  it('--help loads no daemon service beyond the CLI formatters, within the module budget', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-cli-cold-start-'));
    try {
      const log = path.join(dir, 'modules.txt');
      const hook = path.join(dir, 'hook.mjs');
      const register = path.join(dir, 'register.mjs');
      await writeFile(hook, `import { appendFileSync } from 'node:fs';
export async function resolve(specifier, context, next) { const r = await next(specifier, context); appendFileSync(${JSON.stringify(log)}, r.url + '\\n'); return r; }
`);
      await writeFile(register, `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(hook)}));
`);
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.NODE_OPTIONS;
      const help = await runSubprocess(process.execPath, ['--import', register, CLI_DIST, '--help'], { localBudgetMs: 30_000, cwd: dir, env, label: 'od --help (module hook)' });
      expect(help.code, describeSubprocess(help)).toBe(0);
      const distPrefix = `${path.join(DAEMON_ROOT, 'dist').replace(/\\/g, '/')}/`;
      const resolved = [...new Set((await readFile(log, 'utf8')).split('\n').filter((url) => url.startsWith('file:')))]
        .map((url) => fileURLToPath(url).replace(/\\/g, '/'));
      const dependencyRoots = resolved
        .map((file) => /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1])
        .filter((root): root is string => typeof root === 'string');
      expect(dependencyRoots.filter((root) => FORBIDDEN_DEPENDENCY_ROOTS.includes(root)), 'heavy dependencies reached `od --help`').toEqual([]);
      expect(resolved.length, `modules resolved by \`od --help\`: ${resolved.length}`).toBeLessThanOrEqual(TOTAL_MODULE_BUDGET);
      const loaded = resolved
        .filter((file) => file.startsWith(distPrefix))
        .map((file) => file.slice(distPrefix.length))
        .sort();
      const services = loaded.filter((file) => file.startsWith('services/') && !ALLOWED_SERVICE_MODULES.has(file));
      expect(services, `daemon services loaded by \`od --help\`: ${services.join(', ')}`).toEqual([]);
      expect(loaded.some((file) => file.startsWith('services/project-spec/') || file.startsWith('runtimes/') || file === 'server.js')).toBe(false);
      expect(loaded.length, `daemon modules loaded by \`od --help\`:\n${loaded.join('\n')}`).toBeLessThanOrEqual(DAEMON_MODULE_BUDGET);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
