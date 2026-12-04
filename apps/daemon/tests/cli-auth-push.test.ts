// F15 §8 CLI — `od auth push | files` against a stub daemon (`node:http`),
// mirroring `tests/cli-hub-user.test.ts`. Uploads go through the daemon
// passthrough with the user's control key; stdout never carries the token or
// a filesystem path; exit codes 2/4/5 as specified.

import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { checkLoginBytes, localLoginSources, readClaudeKeychain, readLocalLogin, CLAUDE_KEYCHAIN_SERVICE } from '../src/cli/auth-push-sources.js';

const execFileAsync = promisify(execFile);
const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const KEY = 'odc_' + 'x'.repeat(40);
const TOKEN = 'eyJ-secret-token-ALPHA-' + 'z'.repeat(24);
const CODEX_AUTH = JSON.stringify({ tokens: { access_token: TOKEN, refresh_token: 'rt' }, last_refresh: '2026-09-01T00:00:00Z' });
const OPENCODE_AUTH = JSON.stringify({ anthropic: { type: 'oauth', access: TOKEN } });
const OPENCODE_CONFIG = JSON.stringify({ model: 'anthropic/claude' });

type Seen = { method: string; path: string; auth: string | undefined; body: unknown };

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

describe('od auth push | files (stub daemon)', () => {
  let stub: Server;
  let stubUrl = '';
  let tmp: string;
  const requests: Seen[] = [];
  let mode: 'local' | 'multi-user' = 'multi-user';
  let putStatus = 200;
  const stored: Array<Record<string, unknown>> = [];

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
      if (url === '/api/version') return json(200, { version: '0.0.0-stub' });
      if (url === '/api/auth/me') {
        if (mode === 'local') return json(200, { principal: { kind: 'local-implicit' }, mode: 'local', isolation: { kind: 'process' }, hubOrigin: null, loginPath: '/api/auth/login' });
        const principal = req.headers.authorization === `Bearer ${KEY}` ? { kind: 'user', hubUserId: 'u1', via: 'bearer' } : null;
        return json(200, { principal, mode: 'multi-user', isolation: { kind: 'process' }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login' });
      }
      if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, { error: { code: 'PRINCIPAL_REQUIRED', message: 'sign in' } });
      const m = /^\/api\/user\/credential-files\/([^/]+)\/([^/]+)$/.exec(url);
      if (m && method === 'PUT') {
        if (putStatus === 503) return json(503, { error: { code: 'HUB_UNAVAILABLE', message: 'down', details: { hubStatus: 0, retryable: true } } });
        if (putStatus === 409) return json(409, { error: { code: 'CONFLICT', message: 'quota', details: { hubError: 'credential_file_quota', hubStatus: 409 } } });
        if (putStatus === 429) return json(429, { error: { code: 'RATE_LIMITED', message: 'too many', details: { hubError: 'rate_limited', hubStatus: 429, retryable: true, retryAfterSec: 1800 } } });
        const value = (body as { value: string; method: string }).value;
        const row = { agent: m[1], fileKey: decodeURIComponent(m[2]!), method: (body as { method: string }).method, bytes: Buffer.byteLength(value), fingerprintTail: 'a9f2', revision: stored.length + 1, updatedAt: 'u', updatedBy: 'control', disabledReason: null, created: true };
        stored.push(row);
        return json(200, row);
      }
      if (m && method === 'DELETE') return json(204, null);
      if (url === '/api/user/settings' && method === 'GET') {
        return json(200, { settings: {}, revision: 1, updatedAt: null, secrets: [], catalog: { fixed: [], prefixes: [], idPattern: '' }, credentialFiles: stored.map(({ created: _c, ...meta }) => meta) });
      }
      return json(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    stubUrl = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
    tmp = mkdtempSync(path.join(os.tmpdir(), 'od-cli-auth-push-'));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    rmSync(tmp, { force: true, recursive: true });
  });

  beforeEach(() => {
    requests.length = 0;
    stored.length = 0;
    mode = 'multi-user';
    putStatus = 200;
  });

  async function od(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const cleanEnv: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: stubUrl, HOME: path.join(tmp, 'nohome') };
    delete cleanEnv.OD_CONTROL_KEY;
    delete cleanEnv.OD_CONTROL_KEY_FILE;
    delete cleanEnv.OD_AUTH_PROFILE;
    delete cleanEnv.CODEX_HOME;
    delete cleanEnv.CLAUDE_CONFIG_DIR;
    delete cleanEnv.XDG_DATA_HOME;
    delete cleanEnv.XDG_CONFIG_HOME;
    for (const [k, v] of Object.entries(env)) cleanEnv[k] = v;
    try {
      const result = await execFileAsync(process.execPath, ['--import', 'tsx', cliEntry, ...args], { cwd: daemonRoot, env: cleanEnv as NodeJS.ProcessEnv });
      return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    } catch (error: unknown) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  }

  function codexHome(contents = CODEX_AUTH): string {
    const dir = mkdtempSync(path.join(tmp, 'codex-'));
    writeFileSync(path.join(dir, 'auth.json'), contents);
    return dir;
  }

  it('push codex: uploads auth.json via the passthrough with the control key; stdout has the tail, never the token or a path', async () => {
    const home = codexHome();
    const r = await od(['auth', 'push', 'codex'], { OD_CONTROL_KEY: KEY, CODEX_HOME: home });
    expect(r.code, r.stderr).toBe(0);
    const put = requests.find((q) => q.method === 'PUT');
    expect(put).toMatchObject({ path: '/api/user/credential-files/codex/auth.json', auth: `Bearer ${KEY}`, body: { value: CODEX_AUTH, method: 'oauth_file' } });
    expect(r.stdout).toContain('codex · auth.json · ••••a9f2');
    expect(r.stdout).toContain('created (rev 1)');
    expect(r.stdout).toContain("agents you run there act as your account");
    expect(r.stdout).not.toContain(TOKEN);
    expect(r.stdout).not.toContain(home);
    expect(r.stderr).not.toContain(TOKEN);
    const j = await od(['auth', 'push', 'codex', '--json'], { OD_CONTROL_KEY: KEY, CODEX_HOME: home });
    expect(j.code).toBe(0);
    const parsed = JSON.parse(j.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.files[0]).toMatchObject({ agent: 'codex', fileKey: 'auth.json' });
    expect(j.stdout).not.toContain(TOKEN);
    expect(j.stdout).not.toContain('value');
  });

  it('push claude on darwin without .credentials.json → --from-keychain hint, exit 2, no /tmp; --from-keychain reads via execFile(security) in memory', async () => {
    const p = { platform: 'darwin' as const, env: { CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-none') }, homedir: tmp };
    const [source] = localLoginSources('claude', p);
    expect(source!.keychain).toEqual({ service: CLAUDE_KEYCHAIN_SERVICE });
    expect(await readLocalLogin(source!)).toEqual({ kind: 'missing' });
    if (process.platform === 'darwin') {
      const r = await od(['auth', 'push', 'claude'], { OD_CONTROL_KEY: KEY, CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-none') });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('od auth push claude --from-keychain');
      expect(r.stdout + r.stderr).not.toContain('/tmp');
      expect(requests.filter((q) => q.method === 'PUT')).toEqual([]);
    }
    const calls: Array<[string, string[]]> = [];
    const value = JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } });
    const out = await readClaudeKeychain(async (cmd, args) => { calls.push([cmd, args]); return { stdout: `${value}\n` }; });
    expect(calls).toEqual([['security', ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE, '-w']]]);
    expect(out).toEqual({ kind: 'ok', value, bytes: Buffer.byteLength(value) });
    expect(await readClaudeKeychain(async () => { throw new Error('not found'); })).toEqual({ kind: 'missing' });
    expect(checkLoginBytes('')).toEqual({ kind: 'missing' });
    // --from-keychain is refused for other agents before any I/O.
    expect((await od(['auth', 'push', 'codex', '--from-keychain'], { OD_CONTROL_KEY: KEY })).code).toBe(2);
  });
});
