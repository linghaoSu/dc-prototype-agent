import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { CREDENTIAL_ENV_NAMES } from '@open-design/contracts';
import { ALICE, BOB, loginViaHttp, startGitLabHub } from '../helpers/native-gitlab-hub.js';
import { createHubClient } from '../../src/auth/hub-client.js';
import { sealRunActor } from '../../src/auth/principal.js';
import { createHubCredentialSource, createLocalCredentialSource, loginFilesEnabled } from '../../src/services/run-credentials.js';
import { loginFileSpec } from '../../src/services/login-files.js';
import { spawnEnvForAgent } from '../../src/runtimes/env.js';
import { resolveCodexConfigPath } from '../../src/codex-config-normalize.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentLoginCommand, createAgentLoginService } from '../../src/services/agent-login.js';
import type { LoginSubjectInput } from '../../src/services/execution-isolation/index.js';
import { daemonOwnedHomeAccess } from '../../src/services/execution-isolation/index.js';
import { userRuntimeHomes } from '../../src/services/user-runtime-homes.js';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  written = '';
  constructor() {
    super();
    this.stdin.on('data', (c) => { this.written += String(c); });
  }
  kill() { this.exit(null); return true; }
  exit(code: number | null) { this.emit('exit', code); }
}

const codexAuth = JSON.stringify({ tokens: { access_token: 'at-new', refresh_token: 'rt-new' } });

describe('interactive agent login', () => {
  let dataDir: string;
  let started: LoginSubjectInput[];
  let child: FakeChild;
  let removed: string[];
  let puts: Array<{ agent: string; fileKey: string; value: string }>;
  let forgotten: string[];
  const hubStatus = { value: 200 };

  const target = () => ({
    hubUserId: '79',
    controlKey: 'odc_test',
    onUnauthorized: vi.fn(),
    onSelfRevoked: vi.fn(),
    hub: {
      credentialFilePut: async (_key: string, agent: string, fileKey: string, body: { value: string }) => {
        puts.push({ agent, fileKey, value: body.value });
        return { status: hubStatus.value, body: { bytes: body.value.length, fingerprintTail: 'abcd', revision: 3, updatedAt: '2026-09-28T00:00:00.000Z', created: false } };
      },
    },
  }) as never;

  const service = () => createAgentLoginService({
    dataDir,
    loginFiles: true,
    isolation: {
      kind: 'kubernetes',
      homeAccess: () => daemonOwnedHomeAccess(),
      startLoginSubject: (input) => { started.push(input); child = new FakeChild(); return child as unknown as ChildProcess; },
      removeLoginSubject: async (name) => { removed.push(name); },
    },
    invalidateCredentials: (id, agent) => forgotten.push(agent ? `${id}:${agent}` : id),
  });

  const writeCodexLogin = (value: string) => {
    const homes = userRuntimeHomes(dataDir, '79');
    fs.mkdirSync(homes.CODEX_HOME, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(homes.CODEX_HOME, 'auth.json'), value, { mode: 0o600 });
  };

  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-agent-login-'));
    started = []; removed = []; puts = []; forgotten = []; hubStatus.value = 200;
  });
  afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  it('runs the device-code login, streams output with replay and stores the new login on the hub', async () => {
    const logins = service();
    const view = await logins.start(target(), 'codex');
    expect(view.status).toBe('running');
    expect(started[0]!.command).toEqual(['codex', 'login', '--device-auth']);
    expect(started[0]!.hubUserId).toBe('79');

    child.stdout.write('Open https://auth.openai.com/codex/device\nCode 22PH-78H9B\n');
    await settle();
    const seen: string[] = [];
    const statuses: string[] = [];
    // A late subscriber still sees the device code.
    logins.subscribe('79', 'codex', 0, (e) => { if (e.kind === 'data') seen.push(e.data); else statuses.push(e.view.status); });
    expect(seen.join('')).toContain('22PH-78H9B');

    writeCodexLogin(codexAuth);
    child.exit(0);
    await vi.waitFor(() => expect(['succeeded', 'failed']).toContain(logins.get('79', 'codex')?.status));

    expect(statuses.at(-1)).toBe('succeeded');
    expect(puts).toEqual([{ agent: 'codex', fileKey: 'auth.json', value: codexAuth }]);
    expect(forgotten).toEqual(['79:codex']);
    expect(logins.get('79', 'codex')?.file?.fingerprintTail).toBe('abcd');
    expect(removed).toHaveLength(1);
  });

  it('runs Claude login in a pty sized to the client terminal', async () => {
    const logins = service();
    await logins.start(target(), 'claude', { cols: 88, rows: 20 });
    expect(started[0]!.command).toEqual(['script', '-qfec', 'stty cols 88 rows 20; exec claude auth login', '/dev/null']);
    expect(agentLoginCommand('claude', { cols: 100, rows: 24 })[2]).toContain('stty cols 100 rows 24');
  });

  it('forwards keystrokes to the Claude login terminal (it asks for the code back)', async () => {
    const logins = service();
    await logins.start(target(), 'claude');
    expect(logins.input('79', 'claude', 'code-123\r')).toBe(true);
    expect(child.written).toBe('code-123\r');
  });

  it('stores a Cursor interactive login read back from ~/.config/cursor/auth.json', async () => {
    const cursorAuth = JSON.stringify({ accessToken: 'cursor-access', refreshToken: 'cursor-refresh' });
    const logins = service();
    await logins.start(target(), 'cursor-agent');
    expect(started[0]!.command).toEqual(['cursor-agent', 'login']);
    const homes = userRuntimeHomes(dataDir, '79');
    fs.mkdirSync(path.join(homes.HOME, '.config', 'cursor'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(homes.HOME, '.config', 'cursor', 'auth.json'), cursorAuth, { mode: 0o600 });
    child.exit(0);
    await vi.waitFor(() => expect(['succeeded', 'failed']).toContain(logins.get('79', 'cursor-agent')?.status));
    expect(logins.get('79', 'cursor-agent')?.status).toBe('succeeded');
    expect(puts).toEqual([{ agent: 'cursor-agent', fileKey: 'auth.json', value: cursorAuth }]);
    expect(forgotten).toEqual(['79:cursor-agent']);
  });

  it('answers the running session instead of starting a second Pod', async () => {
    const logins = service();
    await logins.start(target(), 'codex');
    await logins.start(target(), 'codex');
    expect(started).toHaveLength(1);
  });

  it('fails without uploading when the CLI exits without writing a new login', async () => {
    writeCodexLogin(codexAuth);
    const logins = service();
    await logins.start(target(), 'codex');
    child.exit(1);
    await vi.waitFor(() => expect(logins.get('79', 'codex')?.status).toBe('failed'));
    expect(logins.get('79', 'codex')?.status).toBe('failed');
    expect(logins.get('79', 'codex')?.failure?.code).toBe('login_not_completed');
    expect(puts).toHaveLength(0);
  });

  it('reports a hub refusal as a failed login', async () => {
    hubStatus.value = 503;
    const logins = service();
    await logins.start(target(), 'codex');
    writeCodexLogin(codexAuth);
    child.exit(0);
    await vi.waitFor(() => expect(['succeeded', 'failed']).toContain(logins.get('79', 'codex')?.status));
    expect(logins.get('79', 'codex')?.failure?.code).toBe('hub_rejected');
    expect(forgotten).toHaveLength(0);
  });

  it('cancel removes the Pod and never uploads', async () => {
    const logins = service();
    await logins.start(target(), 'codex');
    writeCodexLogin(codexAuth);
    await logins.cancel('79', 'codex');
    await vi.waitFor(() => expect(logins.get('79', 'codex')?.status).toBe('cancelled'));
    expect(logins.get('79', 'codex')?.status).toBe('cancelled');
    expect(puts).toHaveLength(0);
    expect(removed.length).toBeGreaterThan(0);
  });

  it('expiry waits for Pod creation cleanup before killing the login bridge', async () => {
    let completeRemoval!: () => void;
    const removal = new Promise<void>((resolve) => { completeRemoval = resolve; });
    const loginChild = new FakeChild();
    const kill = vi.spyOn(loginChild, 'kill');
    const remove = vi.fn(async () => removal);
    const logins = createAgentLoginService({
      dataDir, loginFiles: true, timeoutMs: 1,
      isolation: {
        kind: 'kubernetes', homeAccess: () => daemonOwnedHomeAccess(),
        startLoginSubject: () => loginChild as unknown as ChildProcess,
        removeLoginSubject: remove,
      },
      invalidateCredentials: vi.fn(),
    });
    await logins.start(target(), 'codex');
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    expect(kill).not.toHaveBeenCalled();
    completeRemoval();
    await vi.waitFor(() => expect(logins.get('79', 'codex')?.status).toBe('expired'));
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(puts).toHaveLength(0);
  });

  it('a failed Pod cleanup does not prevent login harvest or reject in the background', async () => {
    const loginChild = new FakeChild();
    const logins = createAgentLoginService({
      dataDir, loginFiles: true,
      isolation: {
        kind: 'kubernetes', homeAccess: () => daemonOwnedHomeAccess(),
        startLoginSubject: () => loginChild as unknown as ChildProcess,
        removeLoginSubject: async () => { throw new Error('cluster unavailable'); },
      },
      invalidateCredentials: vi.fn(),
    });
    await logins.start(target(), 'codex');
    writeCodexLogin(codexAuth);
    loginChild.exit(0);
    await vi.waitFor(() => expect(logins.get('79', 'codex')?.status).toBe('succeeded'));
    expect(puts).toHaveLength(1);
  });



  it('saves an actor login through the real Hub and gives the same actor subprocess OAuth without an API key', async () => {
    const fixture = await startGitLabHub();
    try {
      const a = await loginViaHttp(fixture, ALICE.id);
      const b = await loginViaHttp(fixture, BOB.id);
      const hub = createHubClient(fixture.hubUrl, fetch, { requireNativeProtocol: true });
      const local = createLocalCredentialSource({ dataDir, readAppConfig: async () => ({
        agentCliEnv: { codex: { CODEX_API_KEY: 'fixture-local-key', OPENAI_API_KEY: 'fixture-ambient-key' } },
      }) });
      const enabled = loginFilesEnabled({ OD_LOGIN_FILES: 'on' });
      const credentials = createHubCredentialSource({
        policy: 'strict', hub, local, dataDir, daemonInstanceId: 'login-test', loginFiles: enabled,
      });
      const source = path.join(dataDir, 'login-fixture.json');
      fs.writeFileSync(source, codexAuth, { mode: 0o600 });
      const logins = createAgentLoginService({
        dataDir, loginFiles: enabled,
        isolation: {
          kind: 'kubernetes', homeAccess: () => daemonOwnedHomeAccess(),
          // Exercise a real process and on-disk login harvest. The provider's
          // device authorization itself is a fixture, without a network login.
          startLoginSubject: (input) => {
            const homes = userRuntimeHomes(dataDir, input.hubUserId);
            return spawn(process.execPath, ['-e', "const fs=require('fs');fs.copyFileSync(process.env.LOGIN_SOURCE,process.env.LOGIN_DEST)"], {
              env: { HOME: homes.HOME, CODEX_HOME: homes.CODEX_HOME, LOGIN_SOURCE: source,
                LOGIN_DEST: loginFileSpec('codex', 'auth.json')!.subjectPath(homes) },
              stdio: ['pipe', 'pipe', 'pipe'],
            });
          },
          removeLoginSubject: async () => {},
        },
        invalidateCredentials: id => credentials.forgetUser(id),
      });
      const target = { hub, hubUserId: String(ALICE.id), controlKey: a.controlKey,
        onUnauthorized: vi.fn(), onSelfRevoked: vi.fn() };
      await logins.start(target, 'codex');
      await vi.waitFor(() => expect(logins.get(String(ALICE.id), 'codex')?.status).toBe('succeeded'));
      const metadata = await hub.settings(a.controlKey, 5_000);
      expect(metadata.status).toBe(200);
      expect(JSON.stringify(metadata)).not.toContain('at-new');
      const actor = (userId: number, runtimeKey: string) => sealRunActor({
        hubUserId: String(userId), hubUrl: fixture.hubUrl, username: 'login-fixture-' + userId,
        origin: 'principal', runtimeKey,
      });
      const homes = userRuntimeHomes(dataDir, String(ALICE.id));
      const resolved = await credentials.resolve(actor(ALICE.id, a.runtimeKey), 'codex', { purpose: 'run', runId: 'real-login-run' });
      const env = spawnEnvForAgent('codex', {}, resolved.agentCliEnv, {});
      expect(env.HOME).toBe(homes.HOME);
      expect(env.CODEX_HOME).toBe(homes.CODEX_HOME);
      for (const name of CREDENTIAL_ENV_NAMES) expect(env[name]).toBeUndefined();
      expect(resolveCodexConfigPath(env)).toBe(path.join(homes.CODEX_HOME, 'config.toml'));
      expect(fs.existsSync(resolveCodexConfigPath(env))).toBe(false);
      const output = execFileSync(process.execPath, ['-e', `
        const fs=require('fs'),path=require('path');
        const login=JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME,'auth.json'),'utf8'));
        console.log(JSON.stringify({oauth:Boolean(login.tokens?.access_token),key:Boolean(process.env.CODEX_API_KEY||process.env.OPENAI_API_KEY),home:process.env.HOME,codexHome:process.env.CODEX_HOME}));
      `], { env, encoding: 'utf8' });
      expect(JSON.parse(output)).toEqual({ oauth: true, key: false, home: homes.HOME, codexHome: homes.CODEX_HOME });
      expect(output).not.toContain('at-new');
      await expect(credentials.resolve(actor(BOB.id, b.runtimeKey), 'codex', { purpose: 'run', runId: 'other-actor-run' }))
        .rejects.toMatchObject({ code: 'LOGIN_MISSING' });
      expect(fs.existsSync(loginFileSpec('codex', 'auth.json')!.subjectPath(userRuntimeHomes(dataDir, String(BOB.id))))).toBe(false);
    } finally { await fixture.close(); }
  });


  it('preserves a separately selected Codex BYOK provider and its env-key requirement', () => {
    const homes = userRuntimeHomes(dataDir, '79');
    fs.mkdirSync(homes.CODEX_HOME, { recursive: true });
    const config = 'model_provider = "own"\n[model_providers.own]\nname = "Own provider"\nbase_url = "https://provider.example.test"\nenv_key = "OWN_API_KEY"\n';
    fs.writeFileSync(path.join(homes.CODEX_HOME, 'config.toml'), config);
    const env = spawnEnvForAgent('codex', {}, { HOME: homes.HOME, CODEX_HOME: homes.CODEX_HOME }, {});
    expect(fs.readFileSync(resolveCodexConfigPath(env), 'utf8')).toBe(config);
    expect(env.OWN_API_KEY).toBeUndefined();
  });

  it('refuses disabled login files before creating homes or starting a login process', async () => {
    const startLoginSubject = vi.fn();
    const logins = createAgentLoginService({
      dataDir, loginFiles: false,
      isolation: { kind: 'kubernetes', homeAccess: () => daemonOwnedHomeAccess(), startLoginSubject },
      invalidateCredentials: vi.fn(),
    });
    await expect(logins.start(target(), 'codex')).rejects.toMatchObject({ status: 424, code: 'LOGIN_DISABLED' });
    expect(startLoginSubject).not.toHaveBeenCalled();
    expect(fs.readdirSync(dataDir)).toEqual([]);
  });

  it('refuses when the daemon has no Kubernetes isolation', async () => {
    const logins = createAgentLoginService({
      dataDir,
      loginFiles: true,
      isolation: { kind: 'process', homeAccess: () => daemonOwnedHomeAccess() },
      invalidateCredentials: () => {},
    });
    await expect(logins.start(target(), 'codex')).rejects.toMatchObject({ code: 'ISOLATION_UNSUPPORTED_SURFACE' });
  });
});
