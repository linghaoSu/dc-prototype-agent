// CLI parity (D-section): `od ds rename` resolves the caller's current
// Workspace like every other `od ds` verb, and the GitLab design-system
// actions the UI offers (refresh from team, copy, move, retry setup) are
// `od ds` verbs on the same routes.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execFileP = promisify(execFile);

const preload = `globalThis.fetch = async (url, init = {}) => {
  const href = String(url);
  if (href.endsWith('/api/workspace/directory')) {
    return new Response(JSON.stringify({ items: [{ workspaceId: 'ws-current', workspaceMemberId: 'member-current', workspaceType: 'team', memberStatus: 'active', lifecycleState: 'active' }] }), { headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({
    designSystemId: 'acme', outcome: 'refreshed', base: null,
    request: { url: href, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null },
  }), { headers: { 'content-type': 'application/json' } });
};`;

async function od(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  try {
    const output = await execFileP(process.execPath, [
      '--import', 'tsx', '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL('../../src/cli.ts', import.meta.url)),
      ...args, '--json', '--daemon-url', 'http://daemon.test',
    ], { env, timeout: 20_000 });
    return { code: 0, ...output };
  } catch (error) {
    const failure = error as { code: number; stdout: string; stderr: string };
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
}

it('od ds rename falls back to the current Workspace when no --workspace is given', async () => {
  const result = await od(['ds', 'rename', 'user:acme', 'Renamed Acme']);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).request).toMatchObject({
    url: 'http://daemon.test/api/design-systems/user%3Aacme', method: 'PATCH',
    headers: { 'x-od-workspace-id': 'ws-current', 'x-od-workspace-member-id': 'member-current' },
    body: { title: 'Renamed Acme' },
  });
}, 30_000);

it.each([
  [['ds', 'refresh', 'acme'], '/api/design-systems/acme/gitlab/catalogue/refresh', {}],
  [['ds', 'scaffold-retry', 'acme'], '/api/design-systems/acme/gitlab/scaffold/retry', {}],
  [['ds', 'copy', 'acme', '--group', '7', '--title', 'Acme Copy', '--slug', 'acme-copy'], '/api/design-systems/acme/gitlab/copy', { groupId: 7, title: 'Acme Copy', slug: 'acme-copy' }],
  [['ds', 'move', 'acme', '--group', '9'], '/api/design-systems/acme/gitlab/transfer', { groupId: 9 }],
] as const)('%j posts to the UI route', async (args, route, body) => {
  const result = await od([...args]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).request).toMatchObject({
    url: `http://daemon.test${route}`, method: 'POST',
    headers: { 'x-od-workspace-id': 'ws-current' },
    body,
  });
}, 30_000);
