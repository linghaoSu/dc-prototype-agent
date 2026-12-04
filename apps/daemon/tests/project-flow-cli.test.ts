import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference } from '@open-design/contracts';
import { effectiveBudgetMs, exitCodeOrThrow } from './helpers/subprocess.js';

const exec = promisify(execFile), cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
const tuple = normalizePrototypeStateReference({ file: 'pages/main.html', state: 'drawer', viewport: { width: 390, height: 844 } });
let server: Server, origin: string, temporary: string, denied: boolean;
let requests: Array<{ method: string; path: string; authorization: string | undefined; workspace: string | undefined; body: unknown }>;
beforeEach(async () => {
  requests = []; denied = false; temporary = await mkdtemp(path.join(os.tmpdir(), 'design-loom-flow-cli-'));
  server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += String(chunk);
    requests.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization, workspace: req.headers['x-od-workspace-id'] as string | undefined, body: body ? JSON.parse(body) : null });
    res.writeHead(denied ? 403 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(denied ? { error: { code: 'FORBIDDEN', message: 'Current capture access is required.' } } : req.method === 'PUT'
      ? { revision: 2, positions: { [tuple.id]: { x: 2, y: 3 } } }
      : { version: 1, revision: 'opaque-revision', sourceDigest: 'source', layout: { revision: 1, positions: {} }, captureAvailable: true, edges: [], nodes: [{ ...tuple, title: 'Main drawer', sourceDigest: 'page', capture: { status: req.method === 'GET' ? 'stale' : 'fresh', imageUrl: null, capturedDigest: null, capturedAt: null, error: null } }], ...(req.url?.endsWith('/sync') ? { captured: [tuple.id], failed: [] } : {}) }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
});
afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(temporary, { recursive: true, force: true }); });
async function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const childEnv = { ...process.env, OD_DAEMON_URL: '', OD_TOOL_TOKEN: '', OD_PROJECT_ID: '', OD_SESSION_COOKIE_FILE: '', OD_AUTH_PROFILE: '', ...env };
  try { const result = await exec(process.execPath, ['--import', 'tsx', cli, 'project', 'flow', ...args, '--daemon-url', origin, '--json'], { cwd: daemonRoot, env: childEnv, timeout: effectiveBudgetMs(15_000) }); return { code: 0, ...result }; }
  catch (error) { const result = error as { code?: number; stdout?: string; stderr?: string }; return { code: exitCodeOrThrow(result, 'od CLI'), stdout: result.stdout ?? '', stderr: result.stderr ?? '' }; }
}
describe('Flow CLI uses the same authorized HTTP endpoints', () => {
  it('status is a read-only GET, reports non-fresh rows as exit 3 and carries only explicit workspace headers', async () => {
    const result = await run(['status', '--project', 'project', '--workspace', 'workspace', '--workspace-member', 'member']);
    expect(result.code).toBe(3); expect(JSON.parse(result.stdout).nodes[0].id).toBe(tuple.id); expect(requests).toEqual([{ method: 'GET', path: '/api/projects/project/flow', workspace: 'workspace', authorization: undefined, body: null }]);
  });
  it('sync retains the exact tuple id and revision while forwarding the Run tool bearer', async () => {
    const result = await run(['sync', '--id', tuple.id, '--force', '--expected-revision', 'opaque-revision'], { OD_PROJECT_ID: 'project', OD_TOOL_TOKEN: 'tool-proof' });
    expect(result.code, result.stderr).toBe(0); expect(requests).toEqual([{ method: 'POST', path: '/api/projects/project/flow/sync', authorization: 'Bearer tool-proof', workspace: undefined, body: { ids: [tuple.id], force: true, expectedRevision: 'opaque-revision' } }]);
  });
  it('layout PUT transports the integer CAS payload from a reviewable JSON file', async () => {
    const file = path.join(temporary, 'layout.json'), body = { expectedRevision: 1, positions: { [tuple.id]: { x: 2, y: 3 } } }; await writeFile(file, JSON.stringify(body));
    const result = await run(['layout', '--project', 'project', '--request-file', file]); expect(result.code, result.stderr).toBe(0); expect(JSON.parse(result.stdout).revision).toBe(2); expect(requests[0]).toMatchObject({ method: 'PUT', path: '/api/projects/project/flow/layout', body });
  });
  it('edge POST transports explicit observed tuples without making capture requests', async () => {
    const file = path.join(temporary, 'edge.json'), body = { from: tuple, to: { ...tuple, state: null }, provenance: 'observed', label: 'Back' }; await writeFile(file, JSON.stringify(body));
    const result = await run(['edge', '--project', 'project', '--request-file', file]); expect(result.code, result.stderr).toBe(0); expect(requests).toHaveLength(1); expect(requests[0]).toMatchObject({ method: 'POST', path: '/api/projects/project/flow/edges', body });
  });
  it('status --entry --observe pins the entry and observes before reading, and edit-edge PATCHes one relation', async () => {
    const result = await run(['status', '--project', 'project', '--entry', 'pages/main.html', '--observe', '--file', 'pages/main.html', '--max-elements', '5']);
    expect(result.code).toBe(3);
    expect(requests.map(request => [request.method, request.path, request.body])).toEqual([
      ['PUT', '/api/projects/project/flow/entry', { file: 'pages/main.html' }],
      ['POST', '/api/projects/project/flow/observe', { files: ['pages/main.html'], maxElementsPerPage: 5 }],
      ['GET', '/api/projects/project/flow', null],
    ]);
    requests = []; const file = path.join(temporary, 'edit.json'), body = { action: 'hide', edgeId: 'edge-0123456789abcdef01234567' }; await writeFile(file, JSON.stringify(body));
    expect((await run(['edit-edge', '--project', 'project', '--request-file', file])).code).toBe(0);
    expect(requests).toEqual([expect.objectContaining({ method: 'PATCH', path: '/api/projects/project/flow/edges', body })]);
    requests = []; expect((await run(['entry', '--project', 'project'])).code).toBe(2); expect(requests).toEqual([]);
    expect((await run(['entry', '--project', 'project', '--auto'])).code).toBe(0); expect(requests[0]).toMatchObject({ method: 'PUT', body: { file: null } });
  });
  it('returns the daemon authority denial and rejects invalid local input before issuing HTTP', async () => {
    denied = true; const result = await run(['status', '--project', 'project']); expect(result.code).not.toBe(0); expect(result.stderr).toContain('FORBIDDEN');
    requests = []; const file = path.join(temporary, 'invalid.json'); await writeFile(file, '{broken'); expect((await run(['layout', '--project', 'project', '--request-file', file])).code).toBe(2); expect(requests).toEqual([]);
  });
});
