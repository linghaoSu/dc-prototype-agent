// `od tools design-intake` is the new name of `od tools connectors`; the old
// name stays as a hidden alias for one release (docs/next/removed-connectors.md).
// Both must route through cli.ts to the same command group.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DAEMON_ROOT, runSubprocess } from './helpers/subprocess.js';

const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function od(...args: string[]) {
  return runSubprocess(process.execPath, ['--import', 'tsx', cliEntry, ...args], {
    localBudgetMs: 30_000,
    cwd: DAEMON_ROOT,
    env: { ...process.env, OD_DAEMON_URL: 'http://127.0.0.1:9', OD_TOOL_TOKEN: '' },
    label: `od ${args.join(' ')}`,
  });
}

describe('od tools design-intake / connectors alias', () => {
  it('routes the new name and the hidden alias to the same usage', async () => {
    const current = await od('tools', 'design-intake', '--help');
    const alias = await od('tools', 'connectors', '--help');
    expect(current.code).toBe(0);
    expect(alias.code).toBe(0);
    expect(current.stdout).toContain('od tools design-intake design-system-package-audit');
    expect(alias.stdout).toBe(current.stdout);
  }, 90_000);

  it('the alias reaches the real commands, not just the usage', async () => {
    const result = await od('tools', 'connectors', 'local-design-context');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('local-design-context requires --path');
  }, 60_000);

  it('the top-level help names only the new command', async () => {
    const help = await od('--help');
    // The help prints the branded CLI name, so match the command words only.
    expect(help.stdout).toContain(' tools design-intake ');
    expect(help.stdout).not.toContain(' tools connectors ');
  }, 60_000);
});
