// #65 — `od ds repair` drives the same `/api/design-systems/:id/repair`
// routes the design-system card's "Repair" entry uses: `--check` reads the
// report (exit 3 when files are damaged), `--yes` posts the repair, and a
// non-interactive run without `--yes` prints the plan and exits 2 without
// writing anything.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execFileP = promisify(execFile);

const REPORT = {
  designSystemId: 'acme', base: 'a'.repeat(40),
  damaged: [
    { path: 'assets/fonts/Icons.woff2', size: 900, reason: 'decodes-as-utf8', source: { kind: 'design-system', designSystemId: 'acme-source', size: 512 } },
    { path: 'assets/logo.png', size: 400, reason: 'decodes-as-utf8', source: null },
  ],
  repairable: ['assets/fonts/Icons.woff2'], manual: ['assets/logo.png'], canRepair: true,
};

const preload = `globalThis.fetch = async (url, init = {}) => {
  const href = String(url);
  const method = init.method ?? 'GET';
  globalThis.__odCalls = (globalThis.__odCalls ?? 0) + 1;
  if (href.endsWith('/api/workspace/directory')) {
    return new Response(JSON.stringify({ items: [{ workspaceId: 'ws-current', workspaceMemberId: 'member-current', workspaceType: 'team', memberStatus: 'active', lifecycleState: 'active' }] }), { headers: { 'content-type': 'application/json' } });
  }
  if (href.includes('/repair') && method === 'POST') {
    process.stderr.write('POSTED ' + href + ' ' + (init.body ?? '') + '\\n');
    return new Response(JSON.stringify({ ...${JSON.stringify(REPORT)}, canRepair: false, repaired: ['assets/fonts/Icons.woff2'], publish: process.env.OD_TEST_PUBLISH_KIND === 'in_review' ? { kind: 'in_review', iid: 3, webUrl: 'http://gl/mr/3', approvals: { required: 1, current: 0 }, pagesUrl: null } : { kind: 'merged', iid: 3, mergeCommit: 'b'.repeat(40), webUrl: 'http://gl/mr/3', pagesUrl: null }, catalogueRefreshed: true }), { headers: { 'content-type': 'application/json' } });
  }
  if (href.includes('/repair')) {
    process.stderr.write('GOT ' + href + '\\n');
    return new Response(JSON.stringify(${JSON.stringify(REPORT)}), { headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({ title: 'Acme' }), { headers: { 'content-type': 'application/json' } });
};`;

async function od(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_OPTIONS;
  delete env.OD_CLI_ASSUME_TTY;
  try {
    const output = await execFileP(process.execPath, [
      '--import', 'tsx', '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL('../../src/cli.ts', import.meta.url)),
      ...args, '--daemon-url', 'http://daemon.test',
    ], { env, timeout: 20_000 });
    return { code: 0, ...output };
  } catch (error) {
    const failure = error as { code: number; stdout: string; stderr: string };
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
}

it('--check reads the report and exits 3 when files are damaged', async () => {
  const result = await od(['ds', 'repair', 'acme', '--check', '--json']);
  expect(result.code, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({ repairable: ['assets/fonts/Icons.woff2'], manual: ['assets/logo.png'] });
  expect(result.stderr).toContain('GOT http://daemon.test/api/design-systems/acme/repair');
  expect(result.stderr).not.toContain('POSTED');
}, 30_000);

it('without --yes on a non-TTY it prints the plan, writes nothing and exits 2', async () => {
  const human = await od(['ds', 'repair', 'acme']);
  expect(human.code).toBe(2);
  expect(human.stdout).toContain('assets/fonts/Icons.woff2');
  expect(human.stdout).toContain('upload it by hand');
  expect(human.stderr).toContain('--yes');
  expect(human.stderr).not.toContain('POSTED');
  const json = await od(['ds', 'repair', 'acme', '--json']);
  expect(json.code).toBe(2);
  expect(JSON.parse(json.stdout)).toMatchObject({ confirmed: false, plan: { repairable: ['assets/fonts/Icons.woff2'] } });
  expect(json.stderr).not.toContain('POSTED');
}, 30_000);

it('--yes posts the repair (with --source) and reports the outcome', async () => {
  const result = await od(['ds', 'repair', 'acme', '--yes', '--source', 'acme-source', '--json']);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain('POSTED http://daemon.test/api/design-systems/acme/repair {"sourceDesignSystemId":"acme-source"}');
  expect(JSON.parse(result.stdout)).toMatchObject({ repaired: ['assets/fonts/Icons.woff2'], publish: { kind: 'merged' } });
  const human = await od(['ds', 'repair', 'acme', '--yes']);
  expect(human.code, human.stderr).toBe(0);
  expect(human.stdout).toContain('Publish a new version');
  expect(human.stdout).toContain('upload by hand: assets/logo.png');
}, 30_000);

it('--check with --yes is a usage error', async () => {
  const result = await od(['ds', 'repair', 'acme', '--check', '--yes']);
  expect(result.code).toBe(2);
}, 30_000);

it('a repair sent for review exits 3 with and without --json (the team version is not repaired yet)', async () => {
  const env = { OD_TEST_PUBLISH_KIND: 'in_review' };
  const json = await od(['ds', 'repair', 'acme', '--yes', '--json'], env);
  expect(json.code).toBe(3);
  expect(JSON.parse(json.stdout)).toMatchObject({ publish: { kind: 'in_review' } });
  const human = await od(['ds', 'repair', 'acme', '--yes'], env);
  expect(human.code).toBe(3);
  expect(human.stdout).toContain('in review');
}, 30_000);
