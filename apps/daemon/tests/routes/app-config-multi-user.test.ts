// F11c §7.7 — `PUT /api/app-config` on a multi-user daemon refuses the shared CLI
// CLI home keys (for example `CLAUDE_CONFIG_DIR` and `CODEX_HOME`) with 400
// USE_USER_SETTINGS, so a shared config dir cannot be reintroduced through
// settings once per-user homes exist. Nothing is written. Single-user accepts them.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { plaintextCredentialKeyInAgentCliEnv, registerMediaRoutes, sharedHomeKeyInAgentCliEnv, SHARED_HOME_ENV_KEYS } from '../../src/routes/media.js';

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); })));
});

function noop() {}
function functionProxy(overrides: Record<string, unknown> = {}) {
  return new Proxy(overrides, { get(target, property) { return property in target ? target[property as string] : noop; } });
}

async function startRouteServer(options: { multiUser: boolean; isSystemAdmin?: boolean; current?: Record<string, unknown> }) {
  const writeAppConfig = vi.fn(async (_dir: string, body: unknown) => body as Record<string, unknown>);
  const deps = {
    db: {},
    design: functionProxy({ readAnalyticsContext: () => null, runs: { get: () => null } }),
    http: {
      sendApiError: (res: express.Response, status: number, code: string, message: string) => res.status(status).json({ error: { code, message } }),
      requireLocalDaemonRequest: (_req: unknown, _res: unknown, next: () => void) => next(),
      isLocalSameOrigin: () => true,
      resolvedPortRef: { current: 0 },
    },
    paths: { PROJECT_ROOT: '/tmp/od-appcfg-root', PROJECTS_DIR: '/tmp/od-appcfg-projects', RUNTIME_DATA_DIR: '/tmp/od-appcfg-data' },
    ids: { randomUUID: () => 'id' },
    auth: functionProxy({ optionalToolGrantFromRequest: () => null }),
    media: functionProxy(),
    appConfig: functionProxy({
      readAppConfig: async () => options.current ?? {},
      writeAppConfig,
      maskAppConfigCredentials: (config: unknown) => config,
    }),
    nativeDialogs: functionProxy(),
    projectStore: functionProxy(),
    projectFiles: functionProxy(),
    conversations: functionProxy(),
    research: functionProxy({ ResearchError: class ResearchError extends Error {} }),
    authorizeProjectRequest: async () => true,
    authorizeProjectToolRequest: async () => true,
    multiUser: options.multiUser,
    isSystemAdminRequest: () => options.isSystemAdmin ?? true,
  } as unknown as Parameters<typeof registerMediaRoutes>[1];
  const app = express();
  app.use(express.json());
  registerMediaRoutes(app, deps);
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, writeAppConfig };
}

async function put(baseUrl: string, body: unknown) {
  const res = await fetch(`${baseUrl}/api/app-config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as any };
}

describe('PUT /api/app-config on a multi-user daemon (F11c §7.7)', () => {

  it('a home key under ANY agent id is refused (the set is name-based, not agent-based)', async () => {
    const api = await startRouteServer({ multiUser: true });
    const r = await put(api.baseUrl, { agentCliEnv: { opencode: { ANTHROPIC_BASE_URL: 'https://x', CLAUDE_CONFIG_DIR: '/x' } } });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('USE_USER_SETTINGS');
  });

  it('non-home keys (base URLs, bins) still write on a multi-user daemon', async () => {
    const api = await startRouteServer({ multiUser: true });
    const body = { agentCliEnv: { claude: { ANTHROPIC_BASE_URL: 'https://proxy.example', CLAUDE_BIN: '/opt/claude' } } };
    const r = await put(api.baseUrl, body);
    expect(r.status).toBe(200);
    expect(api.writeAppConfig).toHaveBeenCalledTimes(1);
    expect(api.writeAppConfig.mock.calls[0]![1]).toEqual(body);
  });

  it('sharedHomeKeyInAgentCliEnv reports the first offending name and tolerates malformed input', () => {
    expect(sharedHomeKeyInAgentCliEnv({ claude: { CODEX_HOME: '/x' } })).toBe('CODEX_HOME');
    expect(sharedHomeKeyInAgentCliEnv({ claude: { ANTHROPIC_BASE_URL: 'https://x' } })).toBeNull();
    expect(sharedHomeKeyInAgentCliEnv(null)).toBeNull();
    expect(sharedHomeKeyInAgentCliEnv('str')).toBeNull();
    expect(sharedHomeKeyInAgentCliEnv({ claude: null, codex: 'x' })).toBeNull();
  });
});

describe('PUT /api/app-config on a multi-user daemon refuses plaintext credentials (F12a §4)', () => {
  it('agentCliEnv.claude.ANTHROPIC_API_KEY plaintext → 400 USE_USER_SETTINGS with details.key; nothing written', async () => {
    const api = await startRouteServer({ multiUser: true });
    const r = await put(api.baseUrl, { agentCliEnv: { claude: { ANTHROPIC_API_KEY: 'sk-live' } } });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('USE_USER_SETTINGS');
    expect(r.json.error.details).toEqual({ agentId: 'claude', key: 'ANTHROPIC_API_KEY', use: 'PUT /api/user/secrets/:name' });
    expect(r.json.error.message).toContain('od secret set ANTHROPIC_API_KEY');
    expect(JSON.stringify(r.json)).not.toContain('sk-live');
    expect(api.writeAppConfig).not.toHaveBeenCalled();
  });

  it('a masked placeholder still passes (F10a whole-map echo)', async () => {
    const api = await startRouteServer({ multiUser: true });
    const body = { agentCliEnv: { claude: { ANTHROPIC_API_KEY: 'od:masked:k9Qz' } } };
    const r = await put(api.baseUrl, body);
    expect(r.status).toBe(200);
    expect(api.writeAppConfig).toHaveBeenCalledTimes(1);
    expect(api.writeAppConfig.mock.calls[0]![1]).toEqual(body);
  });

  it('agentModels still writes locally (unchanged; hub proxy deferred to F12b)', async () => {
    const api = await startRouteServer({ multiUser: true });
    const body = { agentModels: { claude: { model: 'opus' } } };
    const r = await put(api.baseUrl, body);
    expect(r.status).toBe(200);
    expect(api.writeAppConfig.mock.calls[0]![1]).toEqual(body);
  });

  it('plaintextCredentialKeyInAgentCliEnv reports agent + key, ignores placeholders and malformed input', () => {
    expect(plaintextCredentialKeyInAgentCliEnv({ codex: { CODEX_API_KEY: 'x' } })).toEqual({ agentId: 'codex', key: 'CODEX_API_KEY' });
    expect(plaintextCredentialKeyInAgentCliEnv({ codex: { CODEX_API_KEY: 'od:masked:abcd' } })).toBeNull();
    expect(plaintextCredentialKeyInAgentCliEnv({ codex: { OPENAI_BASE_URL: 'https://x' } })).toBeNull();
    expect(plaintextCredentialKeyInAgentCliEnv(null)).toBeNull();
    expect(plaintextCredentialKeyInAgentCliEnv({ codex: 'str' })).toBeNull();
  });
});

describe('PUT /api/app-config in single-user mode (unchanged)', () => {

  it('accepts a plaintext credential key (single-user path byte-identical)', async () => {
    const api = await startRouteServer({ multiUser: false });
    const body = { agentCliEnv: { claude: { ANTHROPIC_API_KEY: 'sk-live' } } };
    const r = await put(api.baseUrl, body);
    expect(r.status).toBe(200);
    expect(api.writeAppConfig.mock.calls[0]![1]).toEqual(body);
  });
});

describe('PUT /api/app-config: the system run-preference layer is admin-only on a multi-user daemon (S13 follow-up)', () => {
  const current = { agentId: 'claude', agentModels: { claude: { model: 'opus', reasoning: 'high' } } };

  it('a member who is not OD_ADMIN_USERS cannot change agentId / agentModels (403, nothing written)', async () => {
    const api = await startRouteServer({ multiUser: true, isSystemAdmin: false, current });
    for (const body of [{ agentId: 'codex' }, { agentModels: { claude: { model: 'sonnet' } } }, { agentId: 'claude', agentModels: { codex: { model: 'gpt-5' } } }]) {
      const r = await put(api.baseUrl, body);
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe('FORBIDDEN');
    }
    expect(api.writeAppConfig).not.toHaveBeenCalled();
  });

  it('a member may still write other keys, and an unchanged echo of the run preferences passes', async () => {
    const api = await startRouteServer({ multiUser: true, isSystemAdmin: false, current });
    expect((await put(api.baseUrl, { customInstructions: 'be brief' })).status).toBe(200);
    expect((await put(api.baseUrl, { ...current, customInstructions: 'be brief' })).status).toBe(200);
    expect(api.writeAppConfig).toHaveBeenCalledTimes(2);
  });

  it('an administrator changes them; single-user is unchanged', async () => {
    const admin = await startRouteServer({ multiUser: true, isSystemAdmin: true, current });
    expect((await put(admin.baseUrl, { agentId: 'codex' })).status).toBe(200);
    const local = await startRouteServer({ multiUser: false, isSystemAdmin: false, current });
    expect((await put(local.baseUrl, { agentId: 'codex' })).status).toBe(200);
  });
});
