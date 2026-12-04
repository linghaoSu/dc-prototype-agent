// F13b C1 — `od automation list|get|claim|run` owner surface against a stub
// daemon (`node:http`). Mirrors the harness in `tests/cli-hub-user.test.ts`.

import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const KEY_ENV = 'odc_' + 'x'.repeat(40);

type Seen = { method: string; path: string; auth: string | undefined; body: unknown };
type Scripted = { status: number; body: unknown };

const OWNER_A = { hubUserId: 'u_a', user: { id: 'u_a', email: 'a@example.test', name: 'A' }, claimedAt: 1_700_000_000_000 };

const baseRoutine = (over: Record<string, unknown> = {}) => ({
  id: 'routine-1',
  name: 'Daily digest',
  prompt: 'Summarize.',
  schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
  target: { mode: 'create_each_run' },
  skillId: null,
  agentId: null,
  context: {},
  enabled: true,
  nextRunAt: 1_700_000_360_000,
  lastRun: null,
  owner: null,
  ownerState: 'not_applicable',
  lastSkip: null,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

describe('od automation — owner surface (F13b C1, stub daemon)', () => {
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
      if (url === '/api/version') return json(200, { version: '0.0.0-stub' });
      const scripted = script[`${method} ${url}`];
      if (scripted) return json(scripted.status, scripted.body);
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
      const result = await execFileAsync(process.execPath, ['--import', 'tsx', cliEntry, 'automation', ...args], { cwd: daemonRoot, env: cleanEnv as NodeJS.ProcessEnv });
      return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    } catch (error: unknown) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  }

  it('list prints owner and lastSkip columns; --json is the raw RoutinesResponse', async () => {
    const routines = [
      baseRoutine({ id: 'r-local' }),
      baseRoutine({ id: 'r-owned', owner: OWNER_A, ownerState: 'present' }),
      baseRoutine({ id: 'r-legacy', ownerState: 'absent', lastSkip: { at: 1_700_000_000_000, slotAt: 1_699_999_000_000, reason: 'no_owner' } }),
      baseRoutine({
        id: 'r-out',
        owner: { hubUserId: 'u_b', user: null, claimedAt: null },
        ownerState: 'signed_out',
        lastSkip: { at: 1_700_000_100_000, slotAt: 1_700_000_050_000, reason: 'owner_signed_out' },
      }),
    ];
    script['GET /api/routines'] = { status: 200, body: { routines } };
    const r = await od(['list']);
    expect(r.code, r.stderr).toBe(0);
    const lines = r.stdout.trim().split('\n');
    expect(lines[0]).toBe('# id\tname\tschedule\ttarget\tstatus\tnextRun\towner\tlastSkip');
    const cols = (id: string) => lines.find((l) => l.startsWith(`${id}\t`))!.split('\t');
    expect(cols('r-local').slice(6)).toEqual(['-', '-']);
    expect(cols('r-owned').slice(6)).toEqual(['a@example.test', '-']);
    expect(cols('r-legacy').slice(6)).toEqual(['(none)', 'no_owner@2023-11-14T22:13:20.000Z']);
    expect(cols('r-out').slice(6)).toEqual(['u_b', 'owner_signed_out@2023-11-14T22:15:00.000Z']);

    const j = await od(['list', '--json']);
    expect(j.code).toBe(0);
    expect(JSON.parse(j.stdout)).toEqual({ routines });
  }, 60_000);

  it('get prints owner (state) and last skip before the JSON dump', async () => {
    script['GET /api/routines/r-1'] = {
      status: 200,
      body: { routine: baseRoutine({ id: 'r-1', owner: OWNER_A, ownerState: 'signed_out', lastSkip: { at: 1_700_000_100_000, slotAt: 1, reason: 'owner_signed_out' } }) },
    };
    const r = await od(['get', 'r-1']);
    expect(r.code, r.stderr).toBe(0);
    const lines = r.stdout.split('\n');
    expect(lines[0]).toBe('owner: a@example.test (signed_out)');
    expect(lines[1]).toBe('last skip: owner_signed_out @ 2023-11-14T22:15:00.000Z');
    expect(r.stdout).toContain('"id": "r-1"');
    // Local: no owner lines.
    script['GET /api/routines/r-2'] = { status: 200, body: { routine: baseRoutine({ id: 'r-2' }) } };
    const local = await od(['get', 'r-2']);
    expect(local.stdout.startsWith('{')).toBe(true);
  }, 60_000);

  it('claim POSTs the claim path with the bearer header and prints the owner + no-browser-session note', async () => {
    script['POST /api/routines/r-1/claim'] = {
      status: 200,
      body: { routine: baseRoutine({ id: 'r-1', owner: OWNER_A, ownerState: 'signed_out' }), warnings: ['owner_has_no_browser_session'] },
    };
    const r = await od(['claim', 'r-1'], { OD_CONTROL_KEY: KEY_ENV });
    expect(r.code, r.stderr).toBe(0);
    const post = requests.find((q) => q.method === 'POST');
    expect(post).toMatchObject({ path: '/api/routines/r-1/claim', auth: `Bearer ${KEY_ENV}` });
    expect(r.stdout).toContain('[automation] owner is now a@example.test');
    expect(r.stdout).toContain('note: sign in once through the browser so scheduled runs have a session key to use');

    const j = await od(['claim', 'r-1', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(j.code).toBe(0);
    expect(JSON.parse(j.stdout)).toMatchObject({ routine: { id: 'r-1' }, warnings: ['owner_has_no_browser_session'] });
  }, 60_000);

  it('claim on a single-user daemon prints the od auth wording and exits 2', async () => {
    script['POST /api/routines/r-1/claim'] = {
      status: 409,
      body: { error: { code: 'NOT_AVAILABLE_IN_LOCAL_MODE', message: 'a single-user daemon has no automation owners' } },
    };
    const r = await od(['claim', 'r-1']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('daemon is single-user; automations have no owner');
  }, 60_000);

  it('run prints the claim hint on ROUTINE_NOT_OWNER / ROUTINE_NO_OWNER and a sign-in hint on ROUTINE_OWNER_SIGNED_OUT', async () => {
    script['POST /api/routines/r-1/run'] = {
      status: 403,
      body: { error: { code: 'ROUTINE_NOT_OWNER', message: 'only the owner can edit or run this automation', details: { routineId: 'r-1', ownerHubUserId: 'u_a' } } },
    };
    const notOwner = await od(['run', 'r-1']);
    expect(notOwner.code).toBe(1);
    expect(notOwner.stderr).toContain('hint: run `od automation claim r-1` to run it with your credentials');

    script['POST /api/routines/r-1/run'] = {
      status: 409,
      body: { error: { code: 'ROUTINE_NO_OWNER', message: 'no owner' } },
    };
    const noOwner = await od(['run', 'r-1']);
    expect(noOwner.stderr).toContain('hint: run `od automation claim r-1`');

    script['POST /api/routines/r-1/run'] = {
      status: 409,
      body: { error: { code: 'ROUTINE_OWNER_SIGNED_OUT', message: 'signed out' } },
    };
    const signedOut = await od(['run', 'r-1']);
    expect(signedOut.stderr).toContain('hint: sign in once through the browser');
  }, 60_000);

  it('help lists od automation claim', async () => {
    const r = await od(['help']);
    expect(r.stdout).toContain('designloom automation claim <id>');
    expect(r.stdout).toContain('multi-user only');
  }, 60_000);
});
