import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeSubprocess, runOdCli } from '../helpers/subprocess.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('retired official plugin submission CLI', () => {
  it.each(['open-design-pr', 'yank'])('the actual %s command rejects before reading a folder or invoking git/gh', async (command) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'design-loom-retired-plugin-')); dirs.push(dir);
    const marker = path.join(dir, 'called');
    for (const bin of ['git', 'gh']) writeFileSync(path.join(dir, bin), `#!/bin/sh\nprintf called > '${marker}'\nexit 91\n`, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: dir + path.delimiter + process.env.PATH };
    for (const name of ['OD_CONTROL_KEY', 'OD_CONTROL_KEY_FILE', 'OD_AUTH_PROFILE', 'OD_SESSION_COOKIE_FILE']) delete env[name];
    const output = await runOdCli(['plugin', command, '/does-not-exist', '--json'], { localBudgetMs: 15_000, env });
    expect(output.code, describeSubprocess(output)).toBe(1);
    expect(JSON.parse(output.stderr).error).toMatchObject({ code: 'OFFICIAL_SERVICE_DISABLED', retryable: false, details: { service: 'official_plugin_submission' } });
    expect(() => readFileSync(marker)).toThrow();
  });
});
