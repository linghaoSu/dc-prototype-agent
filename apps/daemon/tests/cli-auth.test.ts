// F10c §7 — `od auth` CLI helpers and verbs.

import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CliAuthError,
  decorateFetchWithDaemonAuth,
  formatGitLabGroups,
  formatMergePolicy,
  formatWhoami,
  formatWorkspaceSettings,
  installCliDaemonAuth,
  resolveCliBearer,
  signInOptionsText,
} from '../src/cli-auth.js';

const execFileAsync = promisify(execFile);
const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const KEY_ENV = 'odc_' + 'e'.repeat(40);
const KEY_FILE = 'odc_' + 'f'.repeat(40);

describe('resolveCliBearer', () => {

  it('explicit --key-file wins over env', () => {
    const readFile = (p: string) => (p === '-' ? KEY_FILE : 'nope');
    expect(resolveCliBearer({ OD_CONTROL_KEY: KEY_ENV }, { keyFile: '-', readFile })).toEqual({
      token: KEY_FILE,
      source: 'env-file',
    });
  });

  it('rejects odr_ and malformed values with exit code 2', () => {
    for (const bad of ['odr_' + 'a'.repeat(40), 'garbage', 'odc_short']) {
      let error: unknown;
      try {
        resolveCliBearer({ OD_CONTROL_KEY: bad });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(CliAuthError);
      expect((error as CliAuthError).exitCode).toBe(2);
      expect((error as CliAuthError).message).toMatch(/invalid control key/);
    }
  });
});

describe('decorateFetchWithDaemonAuth', () => {
  it('decorates only same-origin daemon calls and preserves explicit authorization', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const original = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, auth: headers.get('authorization') });
      return new Response('{}');
    }) as typeof fetch;
    const wrapped = decorateFetchWithDaemonAuth(original, 'http://127.0.0.1:7456', KEY_ENV);
    await wrapped('http://127.0.0.1:7456/api/projects');
    await wrapped('http://127.0.0.1:7456/api/tools/media/generate', { headers: { authorization: 'Bearer odtt_tool' } });
    await wrapped('https://hub.example.test/api/v1/me');
    await wrapped(new URL('http://127.0.0.1:7456/api/auth/me'));
    await wrapped('http://127.0.0.1:7457/api/projects');
    expect(seen).toEqual([
      { url: 'http://127.0.0.1:7456/api/projects', auth: `Bearer ${KEY_ENV}` },
      { url: 'http://127.0.0.1:7456/api/tools/media/generate', auth: 'Bearer odtt_tool' },
      { url: 'https://hub.example.test/api/v1/me', auth: null },
      { url: 'http://127.0.0.1:7456/api/auth/me', auth: `Bearer ${KEY_ENV}` },
      { url: 'http://127.0.0.1:7457/api/projects', auth: null },
    ]);
  });

  it('installCliDaemonAuth is a no-op when no bearer resolved and restores on uninstall', () => {
    const before = globalThis.fetch;
    const restoreNoop = installCliDaemonAuth('http://127.0.0.1:7456', null);
    expect(globalThis.fetch).toBe(before);
    restoreNoop();
    const restore = installCliDaemonAuth('http://127.0.0.1:7456', { token: KEY_ENV, source: 'env' });
    expect(globalThis.fetch).not.toBe(before);
    restore();
    expect(globalThis.fetch).toBe(before);
  });
});

describe('formatting', () => {
  it('formatWhoami renders each principal kind', () => {
    expect(formatWhoami({
      mode: 'multi-user',
      principal: { kind: 'user', hubUserId: 'u1', user: { id: 'u1', email: 'a@x' }, via: 'bearer' },
      isolation: { kind: 'process', sharedProcessAcknowledged: true },
      hubOrigin: 'https://hub',
    })).toBe('mode: multi-user\nprincipal: user a@x (u1) via bearer\nisolation: process ⚠ shared process\nhub: https://hub');
    expect(formatWhoami({
      mode: 'local',
      principal: { kind: 'local-implicit' },
      isolation: { kind: 'process', sharedProcessAcknowledged: true },
      hubOrigin: null,
    })).toContain('principal: local-implicit');
    expect(formatWhoami({
      mode: 'multi-user',
      principal: null,
      isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false },
      hubOrigin: 'https://hub',
    })).toContain('principal: none');
    expect(signInOptionsText('http://d')).toContain('browser: http://d/api/auth/login');
    expect(signInOptionsText('http://d')).toContain('--key-file -');
  });

  it('F14b formatters use product vocabulary and never a git noun', () => {
    expect(formatMergePolicy({ mergePolicy: 'direct_merge', requiredApprovals: 0 })).toBe('publishes directly');
    expect(formatMergePolicy({ mergePolicy: 'requires_approval', requiredApprovals: 1 })).toBe('needs 1 approval');
    expect(formatMergePolicy({ mergePolicy: 'requires_approval', requiredApprovals: 3 })).toBe('needs 3 approvals');
    const settings = formatWorkspaceSettings('g1000', { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 4, source: 'stored', canEdit: false });
    expect(settings).toBe('workspace: g1000\npublishing: needs 2 approvals (revision 4)\nyou can change it: no');
    const groups = formatGitLabGroups({ personal: { workspaceId: 'u7', fullPath: 'alice', mergePolicy: 'direct_merge' }, items: [{ fullName: 'Platform Design', fullPath: 'platform', workspaceId: 'g2000', mergePolicy: 'direct_merge', requiredApprovals: 0 }, { fullName: 'Design Team', fullPath: 'design', workspaceId: 'g1000', mergePolicy: 'requires_approval', requiredApprovals: 3 }, { fullName: 'Ops', fullPath: 'ops', workspaceId: 'g3000', mergePolicy: 'requires_approval', requiredApprovals: 1 }], total: 3 });
    expect(groups).toContain('Platform Design (g2000) · publishes directly');
    // The team's configured count is printed, not a hardcoded 1.
    expect(groups).toContain('Design Team (g1000) · needs 3 approvals');
    expect(groups).toContain('Ops (g3000) · needs 1 approval');
    for (const text of [settings, groups]) expect(text).not.toMatch(/\b(sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/);
  });
});

// ---------------------------------------------------------------------------
// exit codes against a stub daemon
// ---------------------------------------------------------------------------

describe('od auth verbs against a stub daemon', () => {
  let stub: Server;
  let stubUrl = '';
  let mode: 'multi-user' | 'local' = 'multi-user';
  let meStatus = 200;
  let scopeState: 'sufficient' | 'insufficient' = 'sufficient';
  let policyState = { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0 };
  let conflictOnce = false;
  const putBodies: Array<{ workspaceId: string; body: { mergePolicy: string; requiredApprovals?: number; revision: number } }> = [];
  const requests: Array<{ path: string; auth: string | undefined; method: string }> = [];
  let tmp: string;

  beforeAll(async () => {
    stub = createServer((req, res) => {
      requests.push({ path: req.url ?? '', auth: req.headers.authorization, method: req.method ?? '' });
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/api/auth/me') {
        if (meStatus !== 200) return json(meStatus, { error: { code: 'HUB_UNAVAILABLE', message: 'down' } });
        if (mode === 'local') {
          return json(200, { principal: { kind: 'local-implicit' }, mode: 'local', isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: null, loginPath: '/api/auth/login' });
        }
        const auth = req.headers.authorization ?? '';
        const principal = auth === `Bearer ${KEY_ENV}`
          ? { kind: 'user', hubUserId: 'user-e', user: { id: 'user-e', email: 'e@example.test' }, via: 'bearer' }
          : null;
        return json(200, { principal, mode: 'multi-user', isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login' });
      }
      if (req.url === '/api/version') {
        return json(200, { version: '0.0.0-cli-auth-stub' });
      }
      if (req.url === '/api/auth/capabilities' && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${KEY_ENV}`) return json(401, { error: { code: 'PRINCIPAL_REQUIRED', message: 'nope' } });
        return json(200, { isSystemAdmin: true, daemonAdmin: true, hubAdmin: true });
      }
      if (req.url === '/api/auth/logout' && req.method === 'POST') {
        return json(200, { ok: true, revoked: { local: false, hub: 'revoked' } });
      }
      if (req.url === '/api/auth/gitlab' && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${KEY_ENV}`) return json(401, { error: { code: 'UNAUTHORIZED', message: 'nope' } });
        return json(200, { url: 'https://gitlab.example.test', pagesUrl: null, id: 7, username: 'e', scope: ['api', 'read_user', 'write_repository'], scopeSufficient: true, reconsentPath: '/api/auth/gitlab/reconsent' });
      }
      // F14b passthrough stubs.
      if (req.url?.startsWith('/api/gitlab/groups') && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${KEY_ENV}`) return json(401, { error: { code: 'PRINCIPAL_REQUIRED', message: 'nope' } });
        if (scopeState === 'insufficient') return json(428, { error: { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'consent', details: { reconsentPath: '/api/auth/gitlab/reconsent' } } });
        return json(200, { personal: { workspaceId: 'u7', fullPath: 'e', mergePolicy: 'direct_merge' }, items: [{ id: 2000, fullPath: 'platform', fullName: 'Platform Design', accessLevel: 40, workspaceId: 'g2000', mergePolicy: 'direct_merge', requiredApprovals: 0 }], page: 1, perPage: 100, total: 1 });
      }
      if (req.url === '/api/workspace/directory' && req.method === 'GET') {
        return json(200, { items: [], activeWorkspaceId: 'g2000' });
      }
      const settingsMatch = /^\/api\/workspaces\/([^/]+)\/settings$/.exec(req.url ?? '');
      if (settingsMatch && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${KEY_ENV}`) return json(401, { error: { code: 'PRINCIPAL_REQUIRED', message: 'nope' } });
        if (scopeState === 'insufficient') return json(428, { error: { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'consent', details: { reconsentPath: '/api/auth/gitlab/reconsent' } } });
        return json(200, { mergePolicy: policyState.mergePolicy, requiredApprovals: policyState.requiredApprovals, revision: policyState.revision, updatedAt: null, updatedBy: null, source: policyState.revision === 0 ? 'default' : 'stored', canEdit: true });
      }
      if (settingsMatch && req.method === 'PUT') {
        if (req.headers.authorization !== `Bearer ${KEY_ENV}`) return json(401, { error: { code: 'PRINCIPAL_REQUIRED', message: 'nope' } });
        if (scopeState === 'insufficient') return json(428, { error: { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'consent', details: { reconsentPath: '/api/auth/gitlab/reconsent' } } });
        let raw = '';
        req.on('data', (c: Buffer) => { raw += c.toString(); });
        req.on('end', () => {
          const body = JSON.parse(raw) as { mergePolicy: string; requiredApprovals?: number; revision: number };
          putBodies.push({ workspaceId: settingsMatch[1]!, body });
          if (conflictOnce) {
            // Someone else wrote between the CLI's GET and PUT: live revision moved on by one.
            conflictOnce = false;
            policyState = { ...policyState, revision: policyState.revision + 1 };
            return json(409, { error: { code: 'WORKSPACE_SETTINGS_CONFLICT', message: 'conflict', details: { revision: policyState.revision } } });
          }
          if (body.revision !== policyState.revision) return json(409, { error: { code: 'WORKSPACE_SETTINGS_CONFLICT', message: 'conflict', details: { revision: policyState.revision } } });
          policyState = { mergePolicy: body.mergePolicy, requiredApprovals: body.requiredApprovals ?? 0, revision: policyState.revision + 1 };
          json(200, { revision: policyState.revision, updatedAt: '2026-09-12T00:00:00.000Z' });
        });
        return;
      }
      if (req.url === '/api/auth/gitlab/reconsent' && req.method === 'POST') {
        if (req.headers.authorization !== `Bearer ${KEY_ENV}`) return json(401, { error: { code: 'UNAUTHORIZED', message: 'nope' } });
        return json(200, { authorizationUrl: 'https://hub.example.test/console/oauth/reconsent?rc=x', scope: ['read_user', 'api', 'write_repository'] });
      }
      return json(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    stubUrl = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
    tmp = mkdtempSync(path.join(os.tmpdir(), 'od-cli-auth-'));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    rmSync(tmp, { force: true, recursive: true });
  });

  async function od(args: string[], env: Record<string, string> = {}, stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const cleanEnv: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: stubUrl, ...env };
    delete cleanEnv.OD_CONTROL_KEY;
    delete cleanEnv.OD_CONTROL_KEY_FILE;
    delete cleanEnv.OD_AUTH_PROFILE;
    for (const [k, v] of Object.entries(env)) cleanEnv[k] = v;
    try {
      const child = execFileAsync(process.execPath, ['--import', 'tsx', cliEntry, ...args], { cwd: daemonRoot, env: cleanEnv as NodeJS.ProcessEnv });
      if (stdin !== undefined && child.child.stdin) {
        child.child.stdin.end(stdin);
      }
      const result = await child;
      return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    } catch (error: unknown) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  }

  it('whoami: not signed in → exit 1; signed in via OD_CONTROL_KEY → exit 0 with the user', async () => {
    mode = 'multi-user';
    meStatus = 200;
    const anon = await od(['auth', 'whoami']);
    expect(anon.code).toBe(1);
    expect(anon.stdout).toContain('not signed in');
    const signed = await od(['auth', 'whoami', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(signed.code).toBe(0);
    expect(JSON.parse(signed.stdout).principal).toMatchObject({ kind: 'user', hubUserId: 'user-e' });
    expect(signed.stdout).not.toContain(KEY_ENV);
  }, 60_000);

  it('login: key from file via --key-file and from stdin via --key-file -; rejected key → 4; hub down → 5; local → 2', async () => {
    mode = 'multi-user';
    meStatus = 200;
    const keyFile = path.join(tmp, 'key.txt');
    writeFileSync(keyFile, `${KEY_ENV}\n`);
    const viaFile = await od(['auth', 'login', '--key-file', keyFile]);
    expect(viaFile.code).toBe(0);
    expect(viaFile.stdout).toContain('Signed in as e@example.test (user-e)');
    expect(viaFile.stdout).toContain('The key was not stored');

    const viaStdin = await od(['auth', 'login', '--key-file', '-', '--json'], {}, `${KEY_ENV}\n`);
    expect(viaStdin.code).toBe(0);
    expect(JSON.parse(viaStdin.stdout)).toMatchObject({ ok: true, source: 'env-file' });

    const rejected = await od(['auth', 'login'], { OD_CONTROL_KEY: 'odc_' + 'z'.repeat(40) });
    expect(rejected.code).toBe(4);
    expect(rejected.stderr).toContain('key rejected');

    const noKey = await od(['auth', 'login']);
    expect(noKey.code).toBe(2);
    expect(noKey.stdout).toContain('Sign in options');
    expect(noKey.stdout).toContain(`${stubUrl}/api/auth/login`);

    const runtime = await od(['auth', 'login'], { OD_CONTROL_KEY: 'odr_' + 'a'.repeat(40) });
    expect(runtime.code).toBe(2);
    expect(runtime.stderr).toContain('invalid control key');

    meStatus = 503;
    const down = await od(['auth', 'login'], { OD_CONTROL_KEY: KEY_ENV });
    expect(down.code).toBe(5);
    expect(down.stderr).toContain('hub unavailable');
    meStatus = 200;

    mode = 'local';
    const local = await od(['auth', 'login'], { OD_CONTROL_KEY: KEY_ENV });
    expect(local.code).toBe(2);
    expect(local.stdout).toContain('single-user');
    mode = 'multi-user';
  }, 120_000);

  it('capabilities: prints the system-administrator verdict; --json is the daemon answer; signed out → non-zero', async () => {
    mode = 'multi-user';
    const human = await od(['auth', 'capabilities'], { OD_CONTROL_KEY: KEY_ENV });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('system administrator: yes');
    const json = await od(['auth', 'capabilities', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(JSON.parse(json.stdout)).toEqual({ isSystemAdmin: true, daemonAdmin: true, hubAdmin: true });
    expect((await od(['auth', 'capabilities'])).code).not.toBe(0);
  }, 60_000);

  it('logout: posts the bearer and prints revoked.hub; nothing to log out → 0', async () => {
    mode = 'multi-user';
    requests.length = 0;
    const done = await od(['auth', 'logout'], { OD_CONTROL_KEY: KEY_ENV });
    expect(done.code).toBe(0);
    expect(done.stdout).toContain('revoked.hub: revoked');
    expect(requests.find((r) => r.path === '/api/auth/logout')?.auth).toBe(`Bearer ${KEY_ENV}`);
    const nothing = await od(['auth', 'logout']);
    expect(nothing.code).toBe(0);
    expect(nothing.stdout).toContain('nothing to log out');
  }, 60_000);

  it('gitlab: the action is the first positional; flags may precede or follow it (F14a)', async () => {
    mode = 'multi-user';
    meStatus = 200;
    requests.length = 0;
    const flagFirst = await od(['auth', 'gitlab', '--json', 'status'], { OD_CONTROL_KEY: KEY_ENV });
    expect(flagFirst.code).toBe(0);
    expect(JSON.parse(flagFirst.stdout)).toMatchObject({ scopeSufficient: true, username: 'e' });
    const actionFirst = await od(['auth', 'gitlab', 'status', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(actionFirst.code).toBe(0);
    expect(JSON.parse(actionFirst.stdout)).toMatchObject({ scopeSufficient: true });
    // A string flag's value placed before the action must not be taken as the action.
    const daemonUrlFirst = await od(['auth', 'gitlab', '--daemon-url', stubUrl, 'status', '--json'], { OD_CONTROL_KEY: KEY_ENV, OD_DAEMON_URL: 'http://127.0.0.1:1' });
    expect(daemonUrlFirst.code).toBe(0);
    expect(JSON.parse(daemonUrlFirst.stdout)).toMatchObject({ scopeSufficient: true });
    const keyFile = path.join(tmp, 'gitlab-key.txt');
    writeFileSync(keyFile, `${KEY_ENV}\n`);
    const keyFileFirst = await od(['auth', 'gitlab', '--key-file', keyFile, 'status', '--json']);
    expect(keyFileFirst.code).toBe(0);
    expect(JSON.parse(keyFileFirst.stdout)).toMatchObject({ scopeSufficient: true });

    const reconsent = await od(['auth', 'gitlab', 'reconsent', '--no-open', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(reconsent.code).toBe(0);
    expect(JSON.parse(reconsent.stdout)).toMatchObject({ authorizationUrl: 'https://hub.example.test/console/oauth/reconsent?rc=x', opened: false });
    expect(requests.find((r) => r.path === '/api/auth/gitlab/reconsent')?.method).toBe('POST');

    const bare = await od(['auth', 'gitlab', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(bare.code).toBe(0);
    expect(JSON.parse(bare.stdout)).toMatchObject({ scopeSufficient: true });

    const unknown = await od(['auth', 'gitlab', 'frobnicate'], { OD_CONTROL_KEY: KEY_ENV });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('unknown subcommand: designloom auth gitlab frobnicate');
  }, 120_000);

  it('F14b: od auth gitlab groups and od workspace merge-policy get|set (exit 0/3/6, --force, active-workspace default)', async () => {
    mode = 'multi-user';
    meStatus = 200;
    scopeState = 'sufficient';
    policyState = { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0 };
    putBodies.length = 0;
    requests.length = 0;

    const groups = await od(['auth', 'gitlab', 'groups', '--json', '--min-access-level', '40'], { OD_CONTROL_KEY: KEY_ENV });
    expect(groups.code).toBe(0);
    expect(JSON.parse(groups.stdout)).toMatchObject({ personal: { workspaceId: 'u7' }, items: [{ workspaceId: 'g2000' }] });
    expect(requests.find((r) => r.path.startsWith('/api/gitlab/groups'))?.path).toBe('/api/gitlab/groups?minAccessLevel=40');
    const human = await od(['auth', 'gitlab', 'groups'], { OD_CONTROL_KEY: KEY_ENV });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('Platform Design (g2000) · publishes directly');

    // get: explicit id and the active-workspace default.
    const get = await od(['workspace', 'merge-policy', 'get', 'g1000', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(get.code).toBe(0);
    expect(JSON.parse(get.stdout)).toMatchObject({ workspaceId: 'g1000', mergePolicy: 'requires_approval', revision: 0, canEdit: true });
    const getActive = await od(['workspace', 'merge-policy', 'get'], { OD_CONTROL_KEY: KEY_ENV });
    expect(getActive.code).toBe(0);
    expect(getActive.stdout).toContain('workspace: g2000');
    expect(getActive.stdout).toContain('publishing: needs 1 approval (default)');

    // set: alias normalised, GET → PUT with the fetched revision.
    const set = await od(['workspace', 'merge-policy', 'set', 'direct', 'g2000', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(set.code).toBe(0);
    expect(JSON.parse(set.stdout)).toMatchObject({ ok: true, workspaceId: 'g2000', mergePolicy: 'direct_merge', revision: 1 });
    expect(putBodies.at(-1)).toEqual({ workspaceId: 'g2000', body: { mergePolicy: 'direct_merge', revision: 0 } });
    const approvals = await od(['workspace', 'merge-policy', 'set', 'requires-approval', 'g2000', '--approvals', '3'], { OD_CONTROL_KEY: KEY_ENV });
    expect(approvals.code).toBe(0);
    expect(approvals.stdout).toContain('needs 3 approvals (revision 2)');
    expect(putBodies.at(-1)!.body).toEqual({ mergePolicy: 'requires_approval', requiredApprovals: 3, revision: 1 });

    const badPolicy = await od(['workspace', 'merge-policy', 'set', 'nope', 'g2000'], { OD_CONTROL_KEY: KEY_ENV });
    expect(badPolicy.code).toBe(2);
    expect(badPolicy.stderr).toContain('unknown policy');

    // 428 → exit 3 with the consent hint, on both verbs.
    scopeState = 'insufficient';
    const consentGroups = await od(['auth', 'gitlab', 'groups', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(consentGroups.code).toBe(3);
    expect(JSON.parse(consentGroups.stdout)).toMatchObject({ ok: false, error: { code: 'gitlab-consent-required' }, reconsentPath: '/api/auth/gitlab/reconsent' });
    const consentSet = await od(['workspace', 'merge-policy', 'set', 'direct_merge', 'g2000'], { OD_CONTROL_KEY: KEY_ENV });
    expect(consentSet.code).toBe(3);
    expect(consentSet.stderr).toContain('designloom auth gitlab reconsent');
    expect((await od(['workspace', 'merge-policy', 'get', 'g2000'], { OD_CONTROL_KEY: KEY_ENV })).code).toBe(3);
    scopeState = 'sufficient';

    // Key rejected → 4; local mode → 2; no key → 2.
    expect((await od(['workspace', 'merge-policy', 'get', 'g2000'], { OD_CONTROL_KEY: 'odc_' + 'z'.repeat(40) })).code).toBe(4);
    expect((await od(['workspace', 'merge-policy', 'get', 'g2000'])).code).toBe(2);
    mode = 'local';
    expect((await od(['workspace', 'merge-policy', 'get', 'g2000'], { OD_CONTROL_KEY: KEY_ENV })).code).toBe(2);
    mode = 'multi-user';
  }, 180_000);

  it('F14b: a revision conflict exits 6 with the live revision; --force re-reads and retries once', async () => {
    mode = 'multi-user';
    meStatus = 200;
    scopeState = 'sufficient';
    putBodies.length = 0;
    // The stub answers GET with `revision`, but PUT compares against `conflictLive` when set.
    policyState = { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 2 };
    conflictOnce = true;
    const conflict = await od(['workspace', 'merge-policy', 'set', 'direct_merge', 'g2000', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(conflict.code).toBe(6);
    expect(JSON.parse(conflict.stdout)).toMatchObject({ ok: false, error: { code: 'revision-conflict' }, revision: 3 });
    expect(putBodies).toHaveLength(1);
    policyState = { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 2 };
    conflictOnce = true;
    putBodies.length = 0;
    const forced = await od(['workspace', 'merge-policy', 'set', 'direct_merge', 'g2000', '--force', '--json'], { OD_CONTROL_KEY: KEY_ENV });
    expect(forced.code).toBe(0);
    expect(putBodies.map((p) => p.body.revision)).toEqual([2, 3]);
    expect(JSON.parse(forced.stdout)).toMatchObject({ ok: true, revision: 4 });
  }, 120_000);

  it('never accepts a --control-key argv flag', async () => {
    const resp = await od(['auth', 'login', '--control-key', KEY_ENV]);
    expect(resp.code).not.toBe(0);
    expect(`${resp.stdout}${resp.stderr}`).toMatch(/unknown flag: --control-key/);
  }, 60_000);

  it('a malformed env control key only warns for non-auth subcommands; od auth still exits 2', async () => {
    requests.length = 0;
    // Malformed OD_CONTROL_KEY must not take down `od version`.
    const version = await od(['version', '--json'], { OD_CONTROL_KEY: 'odr_not-a-control-key' });
    expect(version.code).toBe(0);
    expect(JSON.parse(version.stdout)).toEqual({ version: '0.0.0-cli-auth-stub' });
    expect(version.stderr).toMatch(/OD_CONTROL_KEY/);
    expect(version.stderr).not.toContain('odr_not-a-control-key');
    // …and the request went out without a bearer.
    expect(requests.find((r) => r.path === '/api/version')?.auth).toBeUndefined();
    // Nor does a missing OD_CONTROL_KEY_FILE.
    const missingFile = await od(['version', '--json'], { OD_CONTROL_KEY_FILE: path.join(tmp, 'does-not-exist') });
    expect(missingFile.code).toBe(0);
    expect(missingFile.stderr).toMatch(/OD_CONTROL_KEY_FILE/);
    // `od auth …` keeps the hard failure: the key IS the subject of the command.
    const auth = await od(['auth', 'whoami'], { OD_CONTROL_KEY: 'odr_not-a-control-key' });
    expect(auth.code).toBe(2);
  }, 60_000);
});
