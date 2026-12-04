// D1 — every git spawn is hardened: neutralization `-c` set first, allowlisted
// subcommand, `--end-of-options` before revisions, literal pathspecs after
// `--`, env ⊆ allowlist with no credential names, and invalid ids/paths are
// rejected before any spawn.

import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';

import { CREDENTIAL_ENV_NAMES } from '@open-design/contracts';

import { GIT_ENV_ALLOWLIST, GIT_SUBCOMMANDS } from '../../src/services/project-history/git.js';
import { createFixture, gitAvailable, spyExecFile, type Fixture } from './helpers.js';

const SUBCOMMANDS = new Set<string>(GIT_SUBCOMMANDS);

describe.skipIf(!gitAvailable())('project history git invocation (D1)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('prefixes every argv with the neutralization set and an allowlisted subcommand', async () => {
    const spy = spyExecFile();
    fx = await createFixture({ execFileImpl: spy });
    const project = { id: 'p1' };
    await fx.write('p1', 'index.html', '<h1>hi</h1>');
    const result = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'Make a page.', paths: ['index.html'] });
    expect(result.kind).toBe('committed');
    await fx.service.list(project);
    const gitCalls = spy.records.filter((r) => r.args.length > 0 && r.args[0] !== '--version');
    expect(gitCalls.length).toBeGreaterThan(5);
    for (const call of gitCalls) {
      let i = 0;
      const seen: string[] = [];
      while (call.args[i] === '-c') { seen.push(call.args[i + 1]!); i += 2; }
      expect(seen.some((s) => s.startsWith('core.hooksPath='))).toBe(true);
      expect(seen).toContain('core.fsmonitor=false');
      expect(seen).toContain('commit.gpgsign=false');
      expect(seen).toContain('gc.auto=0');
      expect(seen.some((s) => s.startsWith('safe.directory='))).toBe(true);
      expect(SUBCOMMANDS.has(call.args[i]!)).toBe(true);
      const rest = call.args.slice(i + 1);
      // Revisions (40-hex or refs) appear only after --end-of-options.
      const eoo = rest.indexOf('--end-of-options');
      rest.forEach((arg, idx) => {
        // `-p <sha>` is an option value (validated 40-hex, cannot be an option itself).
        if (idx > 0 && rest[idx - 1] === '-p') return;
        if (/^[0-9a-f]{40}(\^.*)?$/u.test(arg) || arg.startsWith('refs/')) {
          expect(eoo).toBeGreaterThanOrEqual(0);
          expect(idx).toBeGreaterThan(eoo);
        }
      });
      // Pathspecs are literal and after `--`.
      const dd = rest.indexOf('--');
      rest.forEach((arg, idx) => {
        if (arg.startsWith(':(')) {
          expect(dd).toBeGreaterThanOrEqual(0);
          expect(idx).toBeGreaterThan(dd);
          expect(arg.startsWith(':(literal,top)') || arg.startsWith(':(exclude,top)')).toBe(true);
        }
      });
      // Env: allowlist only, never a credential key, global config neutralized.
      for (const key of Object.keys(call.env)) {
        expect(GIT_ENV_ALLOWLIST.has(key)).toBe(true);
        expect(CREDENTIAL_ENV_NAMES.has(key)).toBe(false);
      }
      expect(call.env.GIT_CONFIG_GLOBAL).toBe(process.platform === 'win32' ? expect.any(String) : os.devNull);
      expect(call.env.GIT_CONFIG_NOSYSTEM).toBe('1');
      expect(call.env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(call.env.HOME?.startsWith(fx!.dataDir)).toBe(true);
      expect(call.env.GIT_DIR).toBeUndefined();
      expect(call.env.GIT_WORK_TREE).toBeUndefined();
    }
  });

  it('rejects malformed version ids with 400 before any spawn', async () => {
    const spy = spyExecFile();
    fx = await createFixture({ execFileImpl: spy });
    const project = { id: 'p2' };
    await fx.write('p2', 'index.html', '<h1>hi</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const before = spy.records.length;
    for (const bad of ['--output=/tmp/x', 'HEAD', 'main', '@{1}', '0123456789abcdef0123456789abcdef0123456', 'refs/heads/main']) {
      await expect(fx.service.detail(project, bad)).rejects.toMatchObject({ code: 'HISTORY_INVALID_VERSION_ID', status: 400 });
      await expect(fx.service.blob(project, bad, 'index.html')).rejects.toMatchObject({ code: 'HISTORY_INVALID_VERSION_ID', status: 400 });
      await expect(fx.service.restore(project, bad, {})).rejects.toMatchObject({ code: 'HISTORY_INVALID_VERSION_ID', status: 400 });
      await expect(fx.service.compare(project, bad, 'working')).rejects.toMatchObject({ code: 'HISTORY_INVALID_VERSION_ID', status: 400 });
    }
    expect(spy.records.length).toBe(before);
  });

  it('rejects escaping, reserved, and NUL paths with 400 before any spawn', async () => {
    const spy = spyExecFile();
    fx = await createFixture({ execFileImpl: spy });
    const project = { id: 'p3' };
    await fx.write('p3', 'index.html', '<h1>hi</h1>');
    const committed = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const versionId = committed.kind === 'committed' ? committed.versionId : '';
    const before = spy.records.length;
    for (const bad of ['../x', '.file-versions/a', '.git/config', 'a\0b', '/etc/passwd']) {
      await expect(fx.service.blob(project, versionId, bad)).rejects.toMatchObject({ status: 400 });
      await expect(fx.service.fileHistory(project, bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(spy.records.length).toBe(before);
  });
});
