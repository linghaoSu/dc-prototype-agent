import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execFileP = promisify(execFile);

it('renames through od ds using the same PATCH endpoint and positional title', async () => {
  const preload = `globalThis.fetch = async (url, init) => new Response(JSON.stringify({
    designSystem: { id: 'user:brand', title: 'Renamed Brand' },
    request: { url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) }
  }), { headers: { 'content-type': 'application/json' } });`;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  let result: { code: number; stdout: string; stderr: string };
  try {
    const output = await execFileP(process.execPath, [
      '--import', 'tsx', '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL('../../src/cli.ts', import.meta.url)),
      'ds', 'rename', 'user:brand', 'Renamed Brand', '--json',
      '--workspace', 'workspace-a', '--workspace-member', 'member-a',
      '--daemon-url', 'http://daemon.test',
    ], { env, timeout: 15_000 });
    result = { code: 0, ...output };
  } catch (error) {
    const failure = error as { code: number; stdout: string; stderr: string };
    result = { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }

  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    designSystem: { id: 'user:brand', title: 'Renamed Brand' },
    request: {
      url: 'http://daemon.test/api/design-systems/user%3Abrand', method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-od-workspace-id': 'workspace-a', 'x-od-workspace-member-id': 'member-a',
      },
      body: { title: 'Renamed Brand' },
    },
  });
});
