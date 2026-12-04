// P1 — `od credential …` against a stub daemon (`node:http`): secrets only via
// --secret-file (argv refused before any request), --json everywhere, the
// right HTTP surface per subcommand, and `route` exit 3 on a refused route.

import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const SECRET = 'sk-live-' + 'q'.repeat(24);

const CRED = {
  id: 'cred_1', ownerHubUserId: 'u1', name: 'team', kind: 'native-api-key', agents: ['codex'], status: 'active', disabledReason: null,
  envName: 'CODEX_API_KEY', tail: 'qqqq', settings: {}, verification: { lastVerifiedAt: null, ok: null, error: null }, origin: 'stored', readOnly: false,
  createdAt: 'c', updatedAt: 'u',
};

type Seen = { method: string; path: string; body: unknown };

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

describe('od credential (stub daemon)', () => {
  let stub: Server;
  let stubUrl = '';
  let tmp: string;
  const requests: Seen[] = [];
  let routeBody: unknown = null;

  beforeAll(async () => {
    stub = createServer(async (req, res) => {
      const url = req.url ?? '';
      const method = req.method ?? '';
      const body = await readBody(req);
      requests.push({ method, path: url, body });
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(payload === null ? '' : JSON.stringify(payload));
      };
      if (url === '/api/version') return json(200, { version: '0.0.0-credential-stub' });
      if (method === 'GET' && url === '/api/credentials') return json(200, { credentials: [CRED] });
      if (method === 'POST' && url === '/api/credentials') return json(201, CRED);
      if (method === 'PATCH' && url.startsWith('/api/credentials/')) return json(200, { ...CRED, status: (body as { status: string }).status });
      if (method === 'DELETE' && url.startsWith('/api/credentials/')) return json(204, null);
      if (method === 'POST' && url.endsWith('/verify')) return json(200, { credentialId: 'cred_1', verification: { ok: false, error: 'unauthorized', lastVerifiedAt: 't' }, persisted: true });
      if (method === 'GET' && url.startsWith('/api/credential-bindings')) return json(200, { scope: 'workspace:g1', canBind: true, bindings: [{ id: 'cbd_9', runner: 'codex', credentialId: 'cred_1', credential: { name: 'team', ownerHubUserId: 'u1' }, canUnbind: true }] });
      if (method === 'PUT' && url === '/api/credential-bindings') return json(201, { created: true, binding: { id: 'cbd_9' } });
      if (method === 'DELETE' && url.startsWith('/api/credential-bindings/')) return json(204, null);
      if (method === 'GET' && url.startsWith('/api/credential-route')) return json(200, routeBody);
      if (method === 'POST' && url === '/api/admin/credentials/owner-sweep') return json(200, { ownersQueried: 3, disabledBlocked: 1, disabledDeleted: 0, skippedOwners: 1, disabledCredentialIds: ['cred_x'], durationMs: 12 });
      return json(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    stubUrl = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
    tmp = mkdtempSync(path.join(os.tmpdir(), 'od-cli-credential-'));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    rmSync(tmp, { force: true, recursive: true });
  });

  beforeEach(() => {
    requests.length = 0;
  });

  async function od(args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: stubUrl };
    delete env.OD_CONTROL_KEY;
    delete env.OD_CONTROL_KEY_FILE;
    delete env.OD_AUTH_PROFILE;
    try {
      const child = execFileAsync(process.execPath, ['--import', 'tsx', cliEntry, 'credential', ...args], { cwd: daemonRoot, env: env as NodeJS.ProcessEnv });
      if (child.child.stdin) child.child.stdin.end(stdin ?? '');
      const result = await child;
      return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    } catch (error: unknown) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  }
  const apiRequests = () => requests.filter((r) => r.path.startsWith('/api/credential'));

  it('add reads the secret only from --secret-file and never prints it', async () => {
    const r = await od(['add', '--kind', 'native-api-key', '--name', 'team', '--agents', 'codex', '--secret-file', '-', '--json'], `${SECRET}\n`);
    expect(r.code, r.stderr).toBe(0);
    expect(apiRequests()[0]).toMatchObject({ method: 'POST', path: '/api/credentials', body: { kind: 'native-api-key', name: 'team', agents: ['codex'], secret: SECRET } });
    expect(r.stdout).not.toContain(SECRET);
    expect(JSON.parse(r.stdout)).toMatchObject({ id: 'cred_1' });
  }, 60_000);

  it('add refuses argv secrets and a missing --secret-file with exit 2 and zero requests', async () => {
    expect((await od(['add', '--kind', 'native-api-key', '--name', 'x', '--secret', SECRET])).code).toBe(2);
    expect((await od(['add', '--kind', 'native-api-key', '--name', 'x', SECRET])).code).toBe(2);
    expect((await od(['add', '--kind', 'native-api-key', '--name', 'x'])).code).toBe(2);
    expect(apiRequests()).toHaveLength(0);
  }, 60_000);

  it('list / disable / rm / verify / bind / unbind hit the matching routes', async () => {
    const list = await od(['list']);
    expect(list.stdout).toContain('cred_1\tnative-api-key\tteam\tcodex\t…qqqq\tactive\tunverified');
    expect((await od(['disable', 'cred_1', '--json'])).code).toBe(0);
    expect((await od(['rm', 'cred_1'])).code).toBe(0);
    const verify = await od(['verify', 'cred_1']);
    expect(verify.code).toBe(3);
    expect(verify.stdout).toContain('failed: unauthorized');
    expect((await od(['bind', 'cred_1', '--scope', 'workspace:g1', '--runner', 'codex'])).code).toBe(0);
    expect((await od(['unbind', '--scope', 'workspace:g1', '--runner', 'codex'])).code).toBe(0);
    expect(apiRequests().map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/credentials',
      'PATCH /api/credentials/cred_1',
      'DELETE /api/credentials/cred_1',
      'POST /api/credentials/cred_1/verify',
      'PUT /api/credential-bindings',
      'GET /api/credential-bindings?scope=workspace%3Ag1',
      'DELETE /api/credential-bindings/cbd_9',
    ]);
    expect(apiRequests()[1]!.body).toEqual({ status: 'disabled' });
    expect(apiRequests()[4]!.body).toEqual({ scope: 'workspace:g1', runner: 'codex', credentialId: 'cred_1' });
  }, 120_000);

  it('owner-sweep runs the hub owner sweep and summarises it', async () => {
    const human = await od(['owner-sweep']);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('owners checked 3 · disabled 1 (blocked 1, removed 0) · undecided 1');
    expect(human.stdout).toContain('cred_x');
    const json = await od(['owner-sweep', '--json']);
    expect(JSON.parse(json.stdout)).toMatchObject({ disabledCredentialIds: ['cred_x'] });
    expect(requests.filter((r) => r.path === '/api/admin/credentials/owner-sweep').map((r) => r.method)).toEqual(['POST', 'POST']);
  }, 120_000);

  it('route exits 3 only when the run would be refused', async () => {
    routeBody = { mode: 'enforce', fallback: null, route: { ok: false, code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', layer: null } };
    const blocked = await od(['route', '--project', 'p1', '--runner', 'codex']);
    expect(blocked.code).toBe(3);
    expect(blocked.stdout).toContain('BLOCKED_CREDENTIAL_SCOPE\tno_binding');
    routeBody = { mode: 'prefer', fallback: 'personal', route: { ok: false, code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', layer: null } };
    expect((await od(['route', '--project', 'p1', '--runner', 'codex'])).code).toBe(0);
    routeBody = { mode: 'prefer', fallback: null, route: { ok: true, layer: 'project', scope: 'project:p1', credential: { id: 'cred_1', name: 'team', ownerHubUserId: 'u1' } } };
    const ok = await od(['route', '--project', 'p1', '--runner', 'codex', '--json']);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout).route.layer).toBe('project');
    expect(requests.find((r) => r.path.startsWith('/api/credential-route'))!.path).toBe('/api/credential-route?agent=codex&projectId=p1');
  }, 120_000);
});
