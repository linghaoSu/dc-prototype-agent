// F13c §6 — `od daemon isolation status|stop|purge` against a stub daemon.
// Mirrors the harness in `tests/cli-hub-user.test.ts`.

import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

type Seen = { method: string; path: string; auth: string | undefined; body: unknown };
type Scripted = { status: number; body: unknown };

const SUBJECTS = {
  kind: 'kubernetes',
  admin: true,
  image: { ref: 'ghcr.io/example/od-agent:1', digest: 'sha256:' + 'ab'.repeat(32) },
  subjects: [
    { subjectId: 'od-user-u_a', hubUserId: 'u_a', projectId: null, state: 'running', liveRuns: 1, lastActivityAt: 1_700_000_000_000 },
    { subjectId: 'od-user-u_b', hubUserId: 'u_b', projectId: null, state: 'stopped', liveRuns: 0, lastActivityAt: 1_700_000_100_000 },
  ],
};

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

describe('od daemon isolation (stub daemon)', () => {
  let stub: Server;
  let stubUrl = '';
  const requests: Seen[] = [];
  let script: Record<string, Scripted> = {};

  beforeAll(async () => {
    stub = createServer(async (req, res) => {
      const url = req.url ?? '';
      const method = req.method ?? '';
      const body = await readBody(req);
      requests.push({ method, path: url, auth: req.headers.authorization, body });
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (url === '/api/version') return json(200, { version: '0.0.0-isolation-stub' });
      const scripted = script[`${method} ${url}`];
      if (scripted) return json(scripted.status, scripted.body);
      if (method === 'GET' && url === '/api/daemon/isolation/subjects') return json(200, SUBJECTS);
      if (method === 'POST' && url === '/api/daemon/isolation/subjects/u_b/stop') {
        return json(200, { ok: true, action: 'stop', hubUserId: 'u_b', removed: ['od-user-u_b'] });
      }
      if (method === 'POST' && url === '/api/daemon/isolation/subjects/u_b/purge') {
        return json(200, { ok: true, action: 'purge', hubUserId: 'u_b', removed: ['od-user-u_b'], leaseReleased: false });
      }
      if (method === 'POST' && url === '/api/daemon/isolation/subjects/u_a/purge') {
        return json(409, { error: { code: 'ISOLATION_SUBJECT_BUSY', message: 'user has 1 live run(s); cancel them first', details: { hubUserId: 'u_a', liveRuns: 1 } } });
      }
      return json(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    stubUrl = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  beforeEach(() => {
    requests.length = 0;
    script = {};
  });

  async function od(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const cleanEnv: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: stubUrl };
    delete cleanEnv.OD_CONTROL_KEY;
    delete cleanEnv.OD_CONTROL_KEY_FILE;
    delete cleanEnv.OD_AUTH_PROFILE;
    for (const [k, v] of Object.entries(env)) cleanEnv[k] = v;
    try {
      const result = await execFileAsync(process.execPath, ['--import', 'tsx', cliEntry, ...args], { cwd: daemonRoot, env: cleanEnv as NodeJS.ProcessEnv });
      return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    } catch (error: unknown) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  }

  it('status prints one row per subject; --json emits the body raw; bearer from OD_CONTROL_KEY', async () => {
    const key = 'odc_' + 'x'.repeat(40);
    const text = await od(['daemon', 'isolation', 'status'], { OD_CONTROL_KEY: key });
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain('kubernetes');
    expect(text.stdout).toContain('od-user-u_a');
    expect(text.stdout).toContain('u_b');
    expect(text.stdout).toContain('stopped');
    const get = requests.find((r) => r.path === '/api/daemon/isolation/subjects');
    expect(get?.auth).toBe(`Bearer ${key}`);
    const json = await od(['daemon', 'isolation', 'status', '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(SUBJECTS);
  }, 60_000);

  it('stop <user> / purge <user> POST the route; missing user → exit 2 with zero requests', async () => {
    const stop = await od(['daemon', 'isolation', 'stop', 'u_b']);
    expect(stop.code, stop.stderr).toBe(0);
    expect(stop.stdout).toContain('od-user-u_b');
    expect(requests.map((r) => `${r.method} ${r.path}`)).toContain('POST /api/daemon/isolation/subjects/u_b/stop');
    const purge = await od(['daemon', 'isolation', 'purge', 'u_b', '--json']);
    expect(purge.code).toBe(0);
    expect(JSON.parse(purge.stdout)).toMatchObject({ ok: true, action: 'purge', hubUserId: 'u_b' });
    requests.length = 0;
    const missing = await od(['daemon', 'isolation', 'stop']);
    expect(missing.code).toBe(2);
    expect(requests.filter((r) => r.path.startsWith('/api/daemon/isolation'))).toHaveLength(0);
  }, 60_000);

  it('a 409 ISOLATION_SUBJECT_BUSY surfaces the code and a non-zero exit', async () => {
    const r = await od(['daemon', 'isolation', 'purge', 'u_a', '--json']);
    expect(r.code).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toContain('ISOLATION_SUBJECT_BUSY');
  }, 60_000);

  it('local-mode 404 is explained', async () => {
    script['GET /api/daemon/isolation/subjects'] = { status: 404, body: { error: { code: 'NOT_AVAILABLE_IN_LOCAL_MODE', message: 'single-user' } } };
    const r = await od(['daemon', 'isolation', 'status']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('multi-user');
  }, 60_000);
});
