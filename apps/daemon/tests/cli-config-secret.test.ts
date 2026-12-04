// F10a — `od config secret …`: the CLI surface for stored agentCliEnv
// credentials. The daemon prints credentials as `od:masked:<tail>`, so the
// CLI must (a) never accept a secret through argv, (b) never print one, and
// (c) round-trip the rest of the map untouched (placeholders included — the
// daemon restores them).
//
// Stub-server + exec-the-real-cli pattern follows cli-files-write.test.ts.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve as pathResolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = pathResolve(__dirname, '..');
const REPO_ROOT = pathResolve(__dirname, '../../..');
const CLI_SRC = pathResolve(__dirname, '../src/cli.ts');
const TSX_CLI = pathResolve(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
}

interface StubServer {
  baseUrl: string;
  requests: CapturedRequest[];
  /** What GET /api/app-config answers with. Mutable per test. */
  config: Record<string, unknown>;
  getStatus: number;
  /** When set, the PUT echo omits this env key — the daemon dropped it. */
  dropEchoKey: string | null;
  close: () => Promise<void>;
}

async function startStubServer(): Promise<StubServer> {
  const requests: CapturedRequest[] = [];
  const state: Pick<StubServer, 'config' | 'getStatus' | 'dropEchoKey'> = {
    config: structuredClone(MASKED_CONFIG),
    getStatus: 200,
    dropEchoKey: null,
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', body: raw });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') {
        res.statusCode = state.getStatus;
        res.end(
          state.getStatus === 200
            ? JSON.stringify({ config: state.config })
            : JSON.stringify({ error: 'boom' }),
        );
        return;
      }
      // PUT echo: mask the way the daemon would so the CLI's stdout path is
      // exercised against a realistic response.
      const body = JSON.parse(raw) as { agentCliEnv?: Record<string, Record<string, string>> };
      const masked = structuredClone(body) as typeof body & { credentialSource?: Record<string, Record<string, string>> };
      masked.credentialSource = {};
      for (const [agentId, env] of Object.entries(masked.agentCliEnv ?? {})) {
        for (const [key, value] of Object.entries(env)) {
          if (!/_(API_KEY|AUTH_TOKEN|RUNTIME_KEY)$/.test(key)) continue;
          if (key === state.dropEchoKey) {
            delete env[key];
            continue;
          }
          if (!value.startsWith('od:masked:')) {
            env[key] = `od:masked:${value.length > 8 ? value.slice(-4) : ''}`;
          }
          masked.credentialSource[agentId] = { ...(masked.credentialSource[agentId] ?? {}), [key]: 'app-config' };
        }
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ config: masked }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('stub server has no address');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    get config() { return state.config; },
    set config(next) { state.config = next; },
    get getStatus() { return state.getStatus; },
    set getStatus(next) { state.getStatus = next; },
    get dropEchoKey() { return state.dropEchoKey; },
    set dropEchoKey(next) { state.dropEchoKey = next; },
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

function runCli(
  args: string[],
  options: { stdin?: string } = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolveRun) => {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, [TSX_CLI, CLI_SRC, ...args], {
      cwd: DAEMON_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    child.on('close', (code) => resolveRun({ stdout, stderr, code }));
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

const MASKED_CONFIG = {
  agentId: 'claude',
  agentCliEnv: {
    claude: { ANTHROPIC_BASE_URL: 'https://proxy.example', ANTHROPIC_API_KEY: 'od:masked:k9Qz' },
    codex: { OPENAI_API_KEY: 'od:masked:' },
  },
  agentCliEnvIntent: { claude: { apiKeyOverride: true } },
  credentialSource: {
    claude: { ANTHROPIC_API_KEY: 'app-config' },
    codex: { OPENAI_API_KEY: 'app-config' },
  },
};

describe('od config secret', () => {
  let stub: StubServer;
  let scratchDir: string;

  beforeAll(async () => {
    stub = await startStubServer();
    scratchDir = mkdtempSync(join(tmpdir(), 'od-config-secret-cli-'));
  });

  afterAll(async () => {
    await stub.close();
    rmSync(scratchDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    stub.requests.length = 0;
    stub.config = structuredClone(MASKED_CONFIG);
    stub.getStatus = 200;
    stub.dropEchoKey = null;
  });

  const daemonFlag = () => ['--daemon-url', stub.baseUrl];

  it('`secret set` reports stored:false and exits 1 when the daemon echo drops the key', async () => {
    stub.dropEchoKey = 'OPENAI_API_KEY';
    const result = await runCli(
      ['config', 'secret', 'set', 'codex', 'OPENAI_API_KEY', '--value-file', '-', '--json', ...daemonFlag()],
      { stdin: 'sk-dropped\n' },
    );
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ agentId: 'codex', envKey: 'OPENAI_API_KEY', stored: false });
    expect(result.stdout).not.toContain('source');
    expect(result.stdout).not.toContain('sk-dropped');
  });

  it('refuses a positional or --value secret before any HTTP call', async () => {
    const positional = await runCli(
      ['config', 'secret', 'set', 'claude', 'ANTHROPIC_API_KEY', 'sk-leaked', ...daemonFlag()],
    );
    expect(positional.code).toBe(2);
    expect(positional.stderr).toContain('--value-file');
    const flag = await runCli(
      ['config', 'secret', 'set', 'claude', 'ANTHROPIC_API_KEY', '--value', 'sk-leaked', ...daemonFlag()],
    );
    expect(flag.code).toBe(2);
    expect(stub.requests).toHaveLength(0);
  });

  it('refuses an env key that is not a credential', async () => {
    const result = await runCli(
      ['config', 'secret', 'set', 'claude', 'ANTHROPIC_BASE_URL', '--value-file', '-', ...daemonFlag()],
      { stdin: 'https://x' },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('ANTHROPIC_API_KEY');
    expect(stub.requests).toHaveLength(0);
  });

  it('does not PUT when the preceding GET fails', async () => {
    stub.getStatus = 500;
    const result = await runCli(
      ['config', 'secret', 'set', 'claude', 'ANTHROPIC_API_KEY', '--value-file', '-', ...daemonFlag()],
      { stdin: 'sk-new' },
    );
    expect(result.code).not.toBe(0);
    expect(stub.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);
  });

  it('`secret list` prints a human table with tails only', async () => {
    const result = await runCli(['config', 'secret', 'list', ...daemonFlag()]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/claude\s+ANTHROPIC_API_KEY\s+configured\s+…k9Qz\s+app-config/);
  });

  it('`secret unset` drops the key and an emptied agent entry', async () => {
    const result = await runCli(['config', 'secret', 'unset', 'codex', 'OPENAI_API_KEY', ...daemonFlag()]);
    expect(result.code).toBe(0);
    const put = stub.requests.find((r) => r.method === 'PUT');
    const body = JSON.parse(put!.body);
    expect(body.agentCliEnv).not.toHaveProperty('codex');
    expect(body.agentCliEnv.claude.ANTHROPIC_API_KEY).toBe('od:masked:k9Qz');
    expect(result.stdout).toContain('[config] unset codex OPENAI_API_KEY');
  });

  it('`config list` passes the daemon placeholders through unchanged', async () => {
    const result = await runCli(['config', 'list', ...daemonFlag()]);
    expect(result.code).toBe(0);
    const printed = JSON.parse(result.stdout);
    expect(printed.agentCliEnv.claude.ANTHROPIC_API_KEY).toBe('od:masked:k9Qz');
    expect(printed.credentialSource.claude.ANTHROPIC_API_KEY).toBe('app-config');
  });
});
