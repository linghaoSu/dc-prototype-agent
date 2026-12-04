// F12a §5 / §7 — `od settings | secret | keys` against a stub daemon
// (`node:http`). Mirrors the harness in `tests/cli-auth.test.ts`.

import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const KEY_ENV = 'odc_' + 'x'.repeat(40);
const SECRET = 'sk-live-' + 's'.repeat(24);

type Seen = { method: string; path: string; auth: string | undefined; body: unknown };
type Scripted = { status: number; body: unknown };

const SNAPSHOT = {
  settings: {
    schemaVersion: 1,
    agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://proxy.example' } },
    agentModels: { claude: { model: 'opus' }, codex: { model: 'gpt-5' } },
    byokProfiles: [],
    defaultAgentId: 'claude',
  },
  revision: 4,
  updatedAt: '2026-09-01T00:00:00.000Z',
  secrets: [{ name: 'ANTHROPIC_API_KEY', tail: 'k9Qz', createdAt: 'c', updatedAt: '2026-09-02T00:00:00.000Z' }],
  catalog: { fixed: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY'], prefixes: ['BYOK_API_KEY:'], idPattern: '^[a-z0-9-]{1,32}$' },
};

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

describe('od settings | secret | keys (stub daemon)', () => {
  let stub: Server;
  let stubUrl = '';
  let tmp: string;
  const requests: Seen[] = [];
  /** Per-(method+path) scripted answers; arrays are consumed in order, last entry repeats. */
  let script: Record<string, Scripted[] | Scripted> = {};
  /** Overrides for every route: `{status, body}` answered for anything not scripted. */
  let fallback: Scripted | null = null;

  const answer = (key: string): Scripted | null => {
    const entry = script[key];
    if (!entry) return null;
    if (Array.isArray(entry)) {
      if (entry.length === 0) return null;
      return entry.length > 1 ? entry.shift()! : entry[0]!;
    }
    return entry;
  };

  beforeAll(async () => {
    stub = createServer(async (req, res) => {
      const url = req.url ?? '';
      const method = req.method ?? '';
      const body = await readBody(req);
      requests.push({ method, path: url, auth: req.headers.authorization, body });
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(payload === null ? '' : JSON.stringify(payload));
      };
      if (url === '/api/version') return json(200, { version: '0.0.0-hub-user-stub' });
      const scripted = answer(`${method} ${url}`);
      if (scripted) return json(scripted.status, scripted.body);
      if (fallback) return json(fallback.status, fallback.body);
      if (method === 'GET' && url === '/api/user/settings') return json(200, SNAPSHOT);
      if (method === 'PUT' && url === '/api/user/settings') return json(200, { revision: (body as { revision: number }).revision + 1, updatedAt: 'u2' });
      if (method === 'GET' && url === '/api/user/secrets') return json(200, { secrets: SNAPSHOT.secrets, catalog: SNAPSHOT.catalog });
      if (method === 'PUT' && url.startsWith('/api/user/secrets/')) {
        const value = (body as { value: string }).value;
        return json(200, { name: decodeURIComponent(url.slice('/api/user/secrets/'.length)), tail: value.slice(-4), createdAt: 'c', updatedAt: 'u', created: true });
      }
      if (method === 'DELETE' && url.startsWith('/api/user/secrets/')) return json(204, null);
      if (method === 'GET' && url === '/api/user/keys') {
        return json(200, { keys: [
          { id: 'k1', kind: 'control', deviceLabel: 'laptop', createdAt: 'c', lastSeenAt: 'l', expiresAt: null, current: true },
          { id: 'k2', kind: 'runtime', deviceLabel: null, createdAt: 'c', lastSeenAt: null, expiresAt: null, current: false },
        ] });
      }
      if (method === 'DELETE' && url.startsWith('/api/user/keys/')) {
        const id = decodeURIComponent(url.slice('/api/user/keys/'.length));
        return json(200, { ok: true, id, current: id === 'k1' });
      }
      if (method === 'GET' && url === '/api/app-config') return json(200, { config: { agentCliEnv: {} } });
      if (method === 'PUT' && url === '/api/app-config') {
        return json(400, { error: { code: 'USE_USER_SETTINGS', message: 'per-user credential', details: { agentId: 'claude', key: 'ANTHROPIC_API_KEY', use: 'PUT /api/user/secrets/:name' } } });
      }
      return json(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    stubUrl = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
    tmp = mkdtempSync(path.join(os.tmpdir(), 'od-cli-hub-user-'));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    rmSync(tmp, { force: true, recursive: true });
  });

  beforeEach(() => {
    requests.length = 0;
    script = {};
    fallback = null;
  });

  async function od(args: string[], env: Record<string, string> = {}, stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const cleanEnv: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: stubUrl };
    delete cleanEnv.OD_CONTROL_KEY;
    delete cleanEnv.OD_CONTROL_KEY_FILE;
    delete cleanEnv.OD_AUTH_PROFILE;
    for (const [k, v] of Object.entries(env)) cleanEnv[k] = v;
    try {
      const child = execFileAsync(process.execPath, ['--import', 'tsx', cliEntry, ...args], { cwd: daemonRoot, env: cleanEnv as NodeJS.ProcessEnv });
      if (child.child.stdin) child.child.stdin.end(stdin ?? '');
      const result = await child;
      return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    } catch (error: unknown) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  }

  const userRequests = () => requests.filter((r) => r.path.startsWith('/api/user/') || r.path.startsWith('/api/app-config'));

  it('secret set --value-file - sends {value} minus one trailing newline; value never in argv or stdout', async () => {
    const r = await od(['secret', 'set', 'ANTHROPIC_API_KEY', '--value-file', '-', '--json'], {}, `${SECRET}\n`);
    expect(r.code, r.stderr).toBe(0);
    const put = userRequests().find((q) => q.method === 'PUT');
    expect(put).toMatchObject({ path: '/api/user/secrets/ANTHROPIC_API_KEY', body: { value: SECRET } });
    expect(r.stdout).toContain(SECRET.slice(-4));
    expect(r.stdout).not.toContain(SECRET);
    expect(JSON.parse(r.stdout)).toMatchObject({ name: 'ANTHROPIC_API_KEY', created: true });
    const text = await od(['secret', 'set', 'BYOK_API_KEY:acme', '--value-file', '-'], {}, SECRET);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(`BYOK_API_KEY:acme …${SECRET.slice(-4)} (created)`);
    expect(requests.some((q) => q.path === '/api/user/secrets/BYOK_API_KEY%3Aacme')).toBe(true);
  }, 60_000);

  it('secret set rejects argv values and missing --value-file with exit 2 and zero requests', async () => {
    const viaFlag = await od(['secret', 'set', 'X', '--value', 'v']);
    expect(viaFlag.code).toBe(2);
    expect(viaFlag.stderr).toContain('--value-file');
    const positional = await od(['secret', 'set', 'X', 'v', '--value-file', '-'], {}, 'v');
    expect(positional.code).toBe(2);
    const missing = await od(['secret', 'set', 'X']);
    expect(missing.code).toBe(2);
    const empty = await od(['secret', 'set', 'X', '--value-file', '-'], {}, '\n');
    expect(empty.code).toBe(2);
    expect(empty.stderr).toContain('od secret rm');
    expect(userRequests()).toHaveLength(0);
  }, 60_000);

  it('secret list / rm', async () => {
    const list = await od(['secret', 'list']);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain('ANTHROPIC_API_KEY\t…k9Qz\t2026-09-02T00:00:00.000Z\thub');
    const rm = await od(['secret', 'rm', 'ANTHROPIC_API_KEY', '--json']);
    expect(rm.code).toBe(0);
    expect(JSON.parse(rm.stdout)).toEqual({ ok: true, name: 'ANTHROPIC_API_KEY' });
    expect(requests.some((q) => q.method === 'DELETE' && q.path === '/api/user/secrets/ANTHROPIC_API_KEY')).toBe(true);
  }, 60_000);

  it('settings get prints the doc and secrets tails', async () => {
    const r = await od(['settings', 'get']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('revision 4');
    expect(r.stdout).toContain('agentModels: claude=opus');
    expect(r.stdout).toContain('secrets: ANTHROPIC_API_KEY …k9Qz');
    const j = await od(['settings', 'get', '--json']);
    expect(JSON.parse(j.stdout)).toEqual(SNAPSHOT);
  }, 60_000);

  it('settings set merges per agent and sends the revision from the GET', async () => {
    const r = await od(['settings', 'set', '--json-file', '-', '--json'], {}, JSON.stringify({ agentModels: { claude: { model: 'sonnet' } } }));
    expect(r.code, r.stderr).toBe(0);
    const put = userRequests().find((q) => q.method === 'PUT' && q.path === '/api/user/settings')!;
    expect(put.body).toEqual({
      revision: 4,
      settings: {
        ...SNAPSHOT.settings,
        agentModels: { claude: { model: 'sonnet' }, codex: { model: 'gpt-5' } },
      },
    });
    expect(JSON.parse(r.stdout)).toEqual({ revision: 5, updatedAt: 'u2', attempts: 1 });
  }, 60_000);

  it('settings set retries on 409 then succeeds (attempts:2); exhausted → exit 3 CONFLICT; --replace never retries', async () => {
    script['PUT /api/user/settings'] = [
      { status: 409, body: { error: { code: 'CONFLICT', message: 'conflict', details: { hubError: 'resource_version_conflict', hubStatus: 409, revision: 5 } } } },
      { status: 200, body: { revision: 6, updatedAt: 'u3' } },
    ];
    const ok = await od(['settings', 'set', '--json-file', '-', '--json'], {}, '{"defaultAgentId":"codex"}');
    expect(ok.code, ok.stderr).toBe(0);
    expect(userRequests().filter((q) => q.method === 'PUT')).toHaveLength(2);
    expect(JSON.parse(ok.stdout)).toEqual({ revision: 6, updatedAt: 'u3', attempts: 2 });

    requests.length = 0;
    script['PUT /api/user/settings'] = { status: 409, body: { error: { code: 'CONFLICT', message: 'conflict', details: { revision: 9 } } } };
    const exhausted = await od(['settings', 'set', '--json-file', '-', '--retries', '2'], {}, '{"defaultAgentId":"codex"}');
    expect(exhausted.code).toBe(3);
    const envelope = JSON.parse(exhausted.stderr.trim().split('\n').pop()!);
    expect(envelope.error.code).toBe('CONFLICT');
    expect(envelope.error.data.revision).toBe(9);
    expect(userRequests().filter((q) => q.method === 'PUT')).toHaveLength(3);

    requests.length = 0;
    const replace = await od(['settings', 'set', '--json-file', '-', '--replace', '--revision', '4'], {}, JSON.stringify(SNAPSHOT.settings));
    expect(replace.code).toBe(3);
    expect(userRequests().filter((q) => q.method === 'PUT')).toHaveLength(1);
    expect(userRequests().filter((q) => q.method === 'GET')).toHaveLength(0);
  }, 90_000);

  it('exit codes: 401 PRINCIPAL_REQUIRED → 4 with sign-in options; 404 HUB_LOGIN_REQUIRED → 2; 503 → 5', async () => {
    fallback = { status: 401, body: { error: { code: 'PRINCIPAL_REQUIRED', message: 'sign in' } } };
    const unauthorized = await od(['secret', 'list']);
    expect(unauthorized.code).toBe(4);
    expect(unauthorized.stderr).toContain('Sign in options');
    expect(unauthorized.stderr).toContain(`${stubUrl}/api/auth/login`);

    fallback = { status: 404, body: { error: { code: 'HUB_LOGIN_REQUIRED', message: 'not logged in' } } };
    const local = await od(['settings', 'get']);
    expect(local.code).toBe(2);
    expect(local.stderr).toContain('designloom auth login');
    expect(local.stderr).toContain('designloom config secret');

    fallback = { status: 503, body: { error: { code: 'HUB_UNAVAILABLE', message: 'down' } } };
    const down = await od(['keys', 'list']);
    expect(down.code).toBe(5);

    fallback = { status: 404, body: { error: { code: 'NOT_FOUND', message: 'no key' } } };
    const notFound = await od(['keys', 'revoke', 'zzz']);
    expect(notFound.code).toBe(1);
  }, 90_000);

  it('keys list / revoke; revoking the current key prints the note', async () => {
    const list = await od(['keys', 'list']);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain('k1\tcontrol\tlaptop\tl\tcurrent');
    expect(list.stdout).toContain('k2\truntime\t-\t-');
    const other = await od(['keys', 'revoke', 'k2']);
    expect(other.code).toBe(0);
    expect(other.stdout).toContain('revoked k2');
    expect(other.stdout).not.toContain('note:');
    const own = await od(['keys', 'revoke', 'k1']);
    expect(own.code).toBe(0);
    expect(own.stdout).toContain('revoked k1');
    expect(own.stdout).toContain('note: that was the key this command used');
    expect(requests.some((q) => q.method === 'DELETE' && q.path === '/api/user/keys/k1')).toBe(true);
  }, 60_000);

  it('od config secret set on a multi-user daemon → exit 2 pointing at od secret set', async () => {
    const r = await od(['config', 'secret', 'set', 'claude', 'ANTHROPIC_API_KEY', '--value-file', '-'], {}, `${SECRET}\n`);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('od secret set ANTHROPIC_API_KEY --value-file -');
    expect(r.stderr).not.toContain(SECRET);
  }, 60_000);

  it('help texts cross-reference each other under the Design Loom CLI name', async () => {
    // Every account help speaks the fork's binary and product name, never the
    // upstream `od` / OpenDesign it was written against.
    const upstream = /(?:^|[\s`(])od (?:secret|keys|config|settings|auth)\b|OpenDesign/;
    const secret = await od(['secret', '--help']);
    expect(secret.code).toBe(0);
    expect(secret.stdout).toContain('designloom config secret');
    expect(secret.stdout).toContain('designloom secret set <NAME>');
    expect(secret.stdout).toContain('PER-USER credentials stored in your hub account');
    expect(secret.stdout).not.toMatch(upstream);
    const config = await od(['config', '--help']);
    expect(config.stdout).toContain('designloom secret');
    expect(config.stdout).toContain('USE_USER_SETTINGS');
    const auth = await od(['auth', '--help']);
    expect(auth.stdout).toContain('designloom settings get');
    const settings = await od(['settings', '--help']);
    expect(settings.stdout).toContain('--json-file');
    expect(settings.stdout).toContain('designloom settings set --json-file');
    expect(settings.stdout).not.toMatch(upstream);
    const keys = await od(['keys', '--help']);
    expect(keys.stdout).toContain('designloom keys revoke');
    expect(keys.stdout).toContain('(designloom auth login)');
    expect(keys.stdout).not.toMatch(upstream);
  }, 90_000);

  it('OD_CONTROL_KEY is sent as Authorization: Bearer on every request', async () => {
    const keyFile = path.join(tmp, 'settings.json');
    writeFileSync(keyFile, '{"defaultAgentId":"codex"}');
    await od(['settings', 'set', '--json-file', keyFile], { OD_CONTROL_KEY: KEY_ENV });
    await od(['secret', 'list'], { OD_CONTROL_KEY: KEY_ENV });
    await od(['keys', 'list'], { OD_CONTROL_KEY: KEY_ENV });
    const user = userRequests();
    expect(user.length).toBeGreaterThanOrEqual(4);
    for (const q of user) expect(q.auth).toBe(`Bearer ${KEY_ENV}`);
  }, 90_000);
});
