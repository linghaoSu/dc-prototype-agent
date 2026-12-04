// `od project tabs` drives the same GET|PUT /api/projects/:id/tabs the
// workspace tab strip uses. The daemon keys the set by the verified caller,
// so the CLI sends no identity of its own — only the tab list.
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { effectiveBudgetMs, exitCodeOrThrow } from './helpers/subprocess.js';

const exec = promisify(execFile), cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
type Saved = { tabs: string[]; active: string | null; browserTabs?: unknown[] };
let server: Server, origin: string, saved: Saved;
let requests: Array<{ method: string; path: string; body: any }>;

beforeEach(async () => {
  requests = [];
  saved = { tabs: ['a.html', 'b.html', 'c.html', 'd.html'], active: 'b.html', browserTabs: [{ id: '__browser__:1', label: 'Browser' }] };
  server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += String(chunk);
    const parsed = body ? JSON.parse(body) : null;
    requests.push({ method: req.method!, path: req.url!, body: parsed });
    if (req.method === 'PUT') saved = { ...parsed };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...saved, hasSavedState: true }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
});
afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

async function run(args: string[]) {
  const childEnv = { ...process.env, OD_DAEMON_URL: '', OD_TOOL_TOKEN: '', OD_PROJECT_ID: '', OD_SESSION_COOKIE_FILE: '', OD_AUTH_PROFILE: '' };
  try { const result = await exec(process.execPath, ['--import', 'tsx', cli, 'project', 'tabs', ...args, '--daemon-url', origin, '--json'], { cwd: daemonRoot, env: childEnv, timeout: effectiveBudgetMs(15_000) }); return { code: 0, ...result }; }
  catch (error) { const result = error as { code?: number; stdout?: string; stderr?: string }; return { code: exitCodeOrThrow(result, 'od CLI'), stdout: result.stdout ?? '', stderr: result.stderr ?? '' }; }
}

describe('od project tabs', () => {
  it('shows the caller\'s own tabs with one GET', async () => {
    const result = await run(['p1']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ tabs: ['a.html', 'b.html', 'c.html', 'd.html'], active: 'b.html' });
    expect(requests).toEqual([{ method: 'GET', path: '/api/projects/p1/tabs', body: null }]);
  });

  it('close-others keeps only the named tab', async () => {
    const result = await run(['p1', 'close-others', 'c.html']);
    expect(result.code, result.stderr).toBe(0);
    expect(requests[1]).toMatchObject({ method: 'PUT', path: '/api/projects/p1/tabs', body: { tabs: ['c.html'], active: 'c.html' } });
  });

  it('close-right closes the tabs after the named one and keeps the active tab', async () => {
    const result = await run(['p1', 'close-right', 'b.html']);
    expect(result.code, result.stderr).toBe(0);
    expect(requests[1]!.body).toMatchObject({ tabs: ['a.html', 'b.html'], active: 'b.html' });
  });

  it('close-all closes every file tab and leaves browser tabs alone, like the other verbs', async () => {
    const result = await run(['p1', 'close-all']);
    expect(result.code, result.stderr).toBe(0);
    expect(requests[1]!.body).toEqual({ tabs: [], active: null, browserTabs: [{ id: '__browser__:1', label: 'Browser' }] });
  });

  it('open adds and focuses a tab; usage errors exit 2 without a request', async () => {
    expect((await run(['p1', 'open', 'e.html'])).code).toBe(0);
    expect(requests[1]!.body).toMatchObject({ tabs: ['a.html', 'b.html', 'c.html', 'd.html', 'e.html'], active: 'e.html' });
    requests = [];
    expect((await run(['p1', 'close-others'])).code).toBe(2);
    expect(requests).toEqual([]);
  });
});
