// F11c §6.4 / §7.4 — `routes/chat.ts` on a multi-user daemon: the five proxy
// stream routes, `/api/provider/models` and `/api/test/connection` refuse a
// client-held `apiKey` (400 BYOK_CLIENT_KEY_REFUSED), accept a `byokProfileId`
// resolved server-side through the credential seam, use the PROFILE's baseUrl
// (never the body's), reject a protocol mismatch (400), and map
// HUB_UNAVAILABLE → 503 {retryable} / SECRET_MISSING → 424 {name}. The
// connection test in agent mode resolves the request actor through the seam
// and never calls `restoreMaskedCredentials`. Local mode keeps the client path.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerChatRoutes } from '../../src/routes/chat.js';
import { createUserPrincipal, type Principal, type RunActor } from '../../src/auth/principal.js';
import { RunCredentialError, type RunCredentialSource } from '../../src/services/run-credentials.js';
import type { ByokChatProviderConfig } from '@open-design/contracts';

const restoreMaskedSpy = vi.fn();
vi.mock('@open-design/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@open-design/contracts')>();
  return {
    ...actual,
    restoreMaskedCredentials: (...args: Parameters<typeof actual.restoreMaskedCredentials>) => {
      restoreMaskedSpy(...args);
      return actual.restoreMaskedCredentials(...args);
    },
  };
});

const KEY_A = 'odr_' + 'a'.repeat(40);
const PROFILE_KEY = 'sk-profile-secret-0001';

let servers: http.Server[] = [];

afterEach(async () => {
  const toClose = servers;
  servers = [];
  await Promise.all(toClose.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

async function listen(app: express.Express): Promise<string> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return `http://127.0.0.1:${address.port}`;
}

/** Fake provider upstream: records host + auth header, answers a minimal stream. */
async function startUpstream() {
  const seen: Array<{ path: string; host: string; auth: string | undefined; xApiKey: string | undefined }> = [];
  const app = express();
  app.use(express.json());
  app.use((req, res) => {
    seen.push({ path: req.path, host: req.headers.host ?? '', auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined });
    if (req.path.endsWith('/models')) {
      return res.json({ data: [{ id: 'm-1' }], object: 'list' });
    }
    res.setHeader('content-type', 'text/event-stream');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  return { baseUrl: await listen(app), seen };
}

function principalFor(user: string, runtimeKey: string | null): Principal {
  return createUserPrincipal({
    kind: 'user', hubUserId: user, user: { id: user, email: `${user}@x` },
    source: { via: 'cookie', sessionId: 's' },
    hubUrl: 'https://hub.example', controlKey: 'odc_' + 'c'.repeat(40), runtimeKey,
  });
}

type Harness = {
  baseUrl: string;
  providerRelease: ReturnType<typeof vi.fn>;
  credentials: { resolveByok: ReturnType<typeof vi.fn>; resolve: ReturnType<typeof vi.fn> };
  connectionTestSubject: ReturnType<typeof vi.fn>;
  releaseConnectionTestSubject: ReturnType<typeof vi.fn>;
  testAgentConnection: ReturnType<typeof vi.fn>;
  testProviderConnection: ReturnType<typeof vi.fn>;
  listProviderModels: ReturnType<typeof vi.fn>;
};

async function startChat(options: {
  multiUser: boolean;
  profile?: Partial<ByokChatProviderConfig> & { protocol: ByokChatProviderConfig['protocol'] };
  resolveByokError?: RunCredentialError;
  resolveError?: RunCredentialError;
  invalidModel?: boolean;
  /** The run seam answers a P1 route (copilot / custom go through the provider runtime). */
  routed?: { kind: 'native-api-key' | 'copilot' | 'custom-provider'; verify?: { ok: boolean; models?: string[]; error?: string } };
}): Promise<Harness> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const header = req.header('x-test-principal');
    if (header) {
      const [user, kind] = header.split(':');
      (req as any).principal = principalFor(user!, kind === 'bearer' ? null : KEY_A);
    }
    next();
  });
  const resolveByok = vi.fn(async (actor: RunActor | null, profileId: string) => {
    if (options.resolveByokError) throw options.resolveByokError;
    if (!actor) throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'run actor required', []);
    if (profileId !== 'prof-1') throw new RunCredentialError('BYOK_PROFILE_UNKNOWN', `unknown profile ${profileId}`, [profileId]);
    return { apiKey: PROFILE_KEY, ...options.profile } as ByokChatProviderConfig;
  });
  const resolve = vi.fn(async (actor: RunActor | null, agentId: string) => {
    if (options.resolveError) throw options.resolveError;
    if (!actor) throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'run actor required', []);
    const routed = options.routed;
    return {
      agentCliEnv: { ANTHROPIC_API_KEY: 'sk-from-hub-for-' + actor.hubUserId, CLAUDE_BIN: '/bin/true' },
      source: 'hub', origin: { ANTHROPIC_API_KEY: 'hub' }, hubNames: ['ANTHROPIC_API_KEY'], localNames: [], unavailable: [],
      localFallbackAvailable: new Set<string>(), hubReachable: true, agentId,
      ...(routed ? { route: { credentialId: 'cred_routed', kind: routed.kind, layer: 'project', scope: 'project:p1', bindingId: 'cbd_1', ownerHubUserId: 'user-b' } } : {}),
      ...(routed && routed.kind !== 'native-api-key' ? { provider: { release: providerRelease, verify: vi.fn(async () => routed.verify ?? { ok: true, models: ['claude-sonnet-4.5'] }) } } : {}),
    };
  });
  const providerRelease = vi.fn(async () => {});
  const credentials = { policy: options.multiUser ? 'strict' : 'local', resolveByok, resolve, revealOne: vi.fn(), forgetUser: vi.fn() } as unknown as RunCredentialSource;
  const testAgentConnection = vi.fn(async () => ({ ok: true, kind: 'ok', latencyMs: 1 }));
  const testProviderConnection = vi.fn(async () => ({ ok: true, kind: 'ok', latencyMs: 1 }));
  const listProviderModels = vi.fn(async (input: { baseUrl: string; apiKey: string }) => ({ models: [{ id: 'm-1' }], baseUrl: input.baseUrl, apiKey: input.apiKey }));
  const readAppConfig = vi.fn(async () => ({ agentCliEnv: { claude: { ANTHROPIC_API_KEY: 'sk-SHARED-APP-CONFIG' } } }));
  const releaseConnectionTestSubject = vi.fn(async () => {});
  const connectionTestSubject = vi.fn(async () => ({
    runId: 'conn-test-unit',
    executionSubject: null,
    release: releaseConnectionTestSubject,
  }));
  registerChatRoutes(app, {
    db: {},
    design: { runs: { get: () => null } },
    http: {
      createSseResponse: (res: express.Response) => {
        res.setHeader('content-type', 'text/event-stream');
        return {
          send: (event: string, data: unknown) => { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); return true; },
          end: () => res.end(),
        };
      },
      sendApiError: (res: express.Response, status: number, code: string, message: string, details?: Record<string, unknown>) =>
        res.status(status).json({ error: { code, message, ...(details ? { details } : {}) } }),
    },
    paths: { RUNTIME_DATA_DIR: '/tmp/unused-data-dir' },
    chat: {},
    agents: {
      testProviderConnection,
      testAgentConnection,
      listProviderModels,
      getAgentDef: (id: string) => ({ id, name: id, models: [] }),
      isKnownModel: () => !options.invalidModel,
      isKnownServiceTier: () => false,
      sanitizeCustomModel: (m: string) => options.invalidModel ? null : m,
    },
    critique: {
      critiqueArtifactsRoot: '/tmp/unused',
      critiqueResponseCapBytes: 1024,
      critiqueRunRegistry: {},
      handleCritiqueArtifact: () => (_req: express.Request, res: express.Response) => res.status(200).send('x'),
      handleCritiqueInterrupt: () => (_req: express.Request, res: express.Response) => res.status(202).json({}),
    },
    appConfig: { readAppConfig },
    validation: {},
    lifecycle: { isDaemonShuttingDown: () => false },
    telemetry: { reportFeedback: vi.fn() },
    authorizeProjectRequest: vi.fn(async () => true),
    multiUser: options.multiUser,
    credentials,
    connectionTestSubject: options.multiUser ? connectionTestSubject : undefined,
    connectionTestWorkspaceFor: (projectId: string) => (projectId === 'p1' ? 'g1' : null),
  } as any);
  return {
    providerRelease,
    baseUrl: await listen(app),
    credentials: { resolveByok, resolve },
    connectionTestSubject,
    releaseConnectionTestSubject,
    testAgentConnection,
    testProviderConnection,
    listProviderModels,
  };
}

async function post(baseUrl: string, path: string, body: unknown, principal = 'user-a') {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(principal ? { 'x-test-principal': principal } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE body */ }
  return { status: res.status, json, text };
}

const STREAM_ROUTES: Array<{ path: string; protocol: ByokChatProviderConfig['protocol'] }> = [
  { path: '/api/proxy/anthropic/stream', protocol: 'anthropic' },
  { path: '/api/proxy/openai/stream', protocol: 'openai' },
  { path: '/api/proxy/azure/stream', protocol: 'azure' },
  { path: '/api/proxy/google/stream', protocol: 'google' },
  { path: '/api/proxy/ollama/stream', protocol: 'ollama' },
];

describe('chat proxy routes on a multi-user daemon (F11c §6.4)', () => {
  it.each(STREAM_ROUTES)('$path refuses a client apiKey with 400 BYOK_CLIENT_KEY_REFUSED', async ({ path, protocol }) => {
    const api = await startChat({ multiUser: true, profile: { protocol } });
    const r = await post(api.baseUrl, path, { apiKey: 'sk-client', model: 'm', messages: [], baseUrl: 'https://api.example' });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('BYOK_CLIENT_KEY_REFUSED');
    expect(api.credentials.resolveByok).not.toHaveBeenCalled();
  });

  it.each(STREAM_ROUTES)('$path requires a well-formed byokProfileId (400 VALIDATION_FAILED)', async ({ path, protocol }) => {
    const api = await startChat({ multiUser: true, profile: { protocol } });
    for (const bad of [undefined, '', 'Has Upper', 'x'.repeat(33), '../etc']) {
      const r = await post(api.baseUrl, path, { model: 'm', messages: [], ...(bad === undefined ? {} : { byokProfileId: bad }) });
      expect(r.status, String(bad)).toBe(400);
      expect(r.json.error.code).toBe('VALIDATION_FAILED');
    }
    expect(api.credentials.resolveByok).not.toHaveBeenCalled();
  });

  it('anthropic stream uses the PROFILE baseUrl/key and ignores the body baseUrl', async () => {
    const upstream = await startUpstream();
    const api = await startChat({ multiUser: true, profile: { protocol: 'anthropic', baseUrl: upstream.baseUrl } });
    const r = await post(api.baseUrl, '/api/proxy/anthropic/stream', {
      byokProfileId: 'prof-1', model: 'claude-x', messages: [{ role: 'user', content: 'hi' }],
      baseUrl: 'http://attacker.invalid', apiVersion: 'ignored',
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain('event: end');
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]!.host).toBe(new URL(upstream.baseUrl).host);
    expect(upstream.seen[0]!.xApiKey).toBe(PROFILE_KEY);
    expect(api.credentials.resolveByok).toHaveBeenCalledWith(
      expect.objectContaining({ hubUserId: 'user-a', origin: 'principal' }), 'prof-1', expect.objectContaining({ purpose: 'run' }),
    );
    expect(api.credentials.resolveByok.mock.calls[0]![0].runtimeKey).toBe(KEY_A);
    // The response never carries the resolved key.
    expect(r.text).not.toContain(PROFILE_KEY);
  });

  it.each(STREAM_ROUTES)('$path rejects a profile whose protocol does not match the route (400)', async ({ path, protocol }) => {
    const other: ByokChatProviderConfig['protocol'] = protocol === 'openai' ? 'anthropic' : 'openai';
    const api = await startChat({ multiUser: true, profile: { protocol: other, baseUrl: 'https://api.example' } });
    const r = await post(api.baseUrl, path, { byokProfileId: 'prof-1', model: 'm', messages: [] });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION_FAILED');
    expect(r.json.error.message).toContain(other);
  });

  it('maps HUB_UNAVAILABLE → 503 {retryable:true} and SECRET_MISSING → 424 {name}', async () => {
    const down = await startChat({ multiUser: true, resolveByokError: new RunCredentialError('HUB_UNAVAILABLE', 'hub is down', []) });
    const r1 = await post(down.baseUrl, '/api/proxy/openai/stream', { byokProfileId: 'prof-1', model: 'm', messages: [] });
    expect(r1.status).toBe(503);
    expect(r1.json.error.code).toBe('HUB_UNAVAILABLE');
    expect(r1.json.error.details).toMatchObject({ retryable: true });

    const missing = await startChat({ multiUser: true, resolveByokError: new RunCredentialError('SECRET_MISSING', 'not set', ['BYOK_API_KEY:prof-1']) });
    const r2 = await post(missing.baseUrl, '/api/proxy/openai/stream', { byokProfileId: 'prof-1', model: 'm', messages: [] });
    expect(r2.status).toBe(424);
    expect(r2.json.error.code).toBe('SECRET_MISSING');
    expect(r2.json.error.details).toMatchObject({ name: 'BYOK_API_KEY:prof-1' });

    const unknown = await startChat({ multiUser: true, profile: { protocol: 'openai' } });
    const r3 = await post(unknown.baseUrl, '/api/proxy/openai/stream', { byokProfileId: 'prof-9', model: 'm', messages: [] });
    expect(r3.status).toBe(400);
    expect(r3.json.error.code).toBe('BYOK_PROFILE_UNKNOWN');
    expect(JSON.stringify(r3.json)).not.toContain(PROFILE_KEY);
  });

  it('bearer principal (no runtime key) → 403 RUN_ACTOR_REQUIRED; service → 403', async () => {
    const api = await startChat({ multiUser: true, profile: { protocol: 'openai' } });
    const r = await post(api.baseUrl, '/api/proxy/openai/stream', { byokProfileId: 'prof-1', model: 'm', messages: [] }, 'user-a:bearer');
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('RUN_ACTOR_REQUIRED');
  });

  it('/api/provider/models refuses apiKey, resolves the profile and calls listProviderModels with the profile endpoint', async () => {
    const api = await startChat({ multiUser: true, profile: { protocol: 'openai', baseUrl: 'https://models.profile.example/v1', apiVersion: 'pv' } });
    const refused = await post(api.baseUrl, '/api/provider/models', { protocol: 'openai', apiKey: 'sk-client', baseUrl: 'https://x.example' });
    expect(refused.status).toBe(400);
    expect(refused.json.error.code).toBe('BYOK_CLIENT_KEY_REFUSED');

    const ok = await post(api.baseUrl, '/api/provider/models', { protocol: 'openai', byokProfileId: 'prof-1', baseUrl: 'https://attacker.invalid', apiVersion: 'bad' });
    expect(ok.status, ok.text).toBe(200);
    expect(api.listProviderModels).toHaveBeenCalledTimes(1);
    expect(api.listProviderModels.mock.calls[0]![0]).toMatchObject({ protocol: 'openai', baseUrl: 'https://models.profile.example/v1', apiKey: PROFILE_KEY, apiVersion: 'pv' });

    const mismatch = await post(api.baseUrl, '/api/provider/models', { protocol: 'anthropic', byokProfileId: 'prof-1' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error.code).toBe('VALIDATION_FAILED');
  });

  it('/api/test/connection provider mode refuses apiKey and uses the profile endpoint', async () => {
    const api = await startChat({ multiUser: true, profile: { protocol: 'anthropic', baseUrl: 'https://test.profile.example' } });
    const refused = await post(api.baseUrl, '/api/test/connection', { mode: 'provider', protocol: 'anthropic', apiKey: 'sk-client', baseUrl: 'https://x.example', model: 'm' });
    expect(refused.status).toBe(400);
    expect(refused.json.error.code).toBe('BYOK_CLIENT_KEY_REFUSED');

    const ok = await post(api.baseUrl, '/api/test/connection', { mode: 'provider', protocol: 'anthropic', byokProfileId: 'prof-1', baseUrl: 'https://attacker.invalid', model: 'm' });
    expect(ok.status, ok.text).toBe(200);
    expect(api.testProviderConnection).toHaveBeenCalledTimes(1);
    expect(api.testProviderConnection.mock.calls[0]![0]).toMatchObject({ protocol: 'anthropic', baseUrl: 'https://test.profile.example', apiKey: PROFILE_KEY, model: 'm' });
  });

  it('/api/test/connection agent mode resolves through the seam and never restores masked credentials', async () => {
    restoreMaskedSpy.mockClear();
    {
      const api = await startChat({ multiUser: true });
      const r = await post(api.baseUrl, '/api/test/connection', {
        mode: 'agent', agentId: 'claude', agentCliEnv: { claude: { ANTHROPIC_BASE_URL: 'https://x.example' } },
      });
      expect(r.status, r.text).toBe(200);
      expect(api.credentials.resolve).toHaveBeenCalledTimes(1);
      expect(api.credentials.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ hubUserId: 'user-a' }), 'claude', expect.objectContaining({ purpose: 'run' }),
      );
      expect(api.testAgentConnection).toHaveBeenCalledTimes(1);
      const passed = api.testAgentConnection.mock.calls[0]![0] as { agentCliEnv: Record<string, Record<string, string>> };
      expect(passed.agentCliEnv.claude!.ANTHROPIC_API_KEY).toBe('sk-from-hub-for-user-a');
      expect(JSON.stringify(passed)).not.toContain('sk-SHARED-APP-CONFIG');
      expect(restoreMaskedSpy).not.toHaveBeenCalled();

      // A body carrying a credential/identity name is refused outright.
      const refused = await post(api.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'claude', agentCliEnv: { claude: { ANTHROPIC_API_KEY: 'sk-x' } } });
      expect(refused.status).toBe(400);
      // Errors from the seam keep their status mapping.
      const bearer = await post(api.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'claude' }, 'user-a:bearer');
      expect(bearer.status).toBe(403);
      expect(bearer.json.error.code).toBe('RUN_ACTOR_REQUIRED');
      expect(api.connectionTestSubject).toHaveBeenCalledTimes(1);
    }
  });

  it('/api/test/connection releases a prepared subject once on resolve failure and pre-spawn return', async () => {
    const missing = await startChat({
      multiUser: true,
      resolveError: new RunCredentialError('LOGIN_MISSING', 'login is not set', ['claude']),
    });
    const failed = await post(missing.baseUrl, '/api/test/connection', {
      mode: 'agent', agentId: 'claude',
    });
    expect(failed.status).toBe(424);
    expect(failed.json.error.code).toBe('LOGIN_MISSING');
    expect(missing.credentials.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ hubUserId: 'user-a' }),
      'claude',
      expect.objectContaining({ purpose: 'run', runId: 'conn-test-unit', attempt: 1 }),
    );
    expect(missing.releaseConnectionTestSubject).toHaveBeenCalledTimes(1);
    expect(missing.testAgentConnection).not.toHaveBeenCalled();

    const invalid = await startChat({ multiUser: true, invalidModel: true });
    const returned = await post(invalid.baseUrl, '/api/test/connection', {
      mode: 'agent', agentId: 'claude', model: 'bad model',
    });
    expect(returned.status).toBe(200);
    expect(returned.json.kind).toBe('invalid_model_id');
    expect(invalid.releaseConnectionTestSubject).toHaveBeenCalledTimes(1);
    expect(invalid.testAgentConnection).not.toHaveBeenCalled();
  });

  it.each([
    'SECRET_MISSING',
    'LOGIN_MISSING',
    'LOGIN_INVALID',
    'LOGIN_FILE_INVALID',
    'LOGIN_FILE_TAMPERED',
    'LOGIN_DISABLED',
  ] as const)('/api/test/connection maps %s to HTTP 424', async (code) => {
    const api = await startChat({
      multiUser: true,
      resolveError: new RunCredentialError(code, 'credential unavailable', ['claude']),
    });
    const response = await post(api.baseUrl, '/api/test/connection', {
      mode: 'agent', agentId: 'claude',
    });

    expect(response.status).toBe(424);
    expect(response.json.error).toMatchObject({
      code,
      details: { names: ['claude'] },
    });
    expect(api.releaseConnectionTestSubject).toHaveBeenCalledTimes(1);
  });
});

describe('/api/test/connection agent mode takes the run credential route', () => {
  it('asks the route a run in the same place would take (project → its workspace; no project → system layer)', async () => {
    const api = await startChat({ multiUser: true });
    expect((await post(api.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'claude' })).status).toBe(200);
    expect(api.credentials.resolve).toHaveBeenLastCalledWith(expect.anything(), 'claude', expect.objectContaining({ purpose: 'run', route: { projectId: null, workspaceId: null } }));
    expect((await post(api.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'claude', projectId: 'p1' })).status).toBe(200);
    expect(api.credentials.resolve).toHaveBeenLastCalledWith(expect.anything(), 'claude', expect.objectContaining({ route: { projectId: 'p1', workspaceId: 'g1' } }));
  });

  it('a native route spawns the agent probe and names the routed credential', async () => {
    const api = await startChat({ multiUser: true, routed: { kind: 'native-api-key' } });
    const res = await post(api.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'claude' });
    expect(res.json).toMatchObject({ ok: true, credentialRoute: { credentialId: 'cred_routed', kind: 'native-api-key', layer: 'project', scope: 'project:p1' } });
    expect(api.testAgentConnection).toHaveBeenCalledTimes(1);
  });

  it('a copilot / custom route is verified by the provider runtime, not by spawning the agent, and released', async () => {
    const api = await startChat({ multiUser: true, routed: { kind: 'copilot' } });
    const res = await post(api.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'claude', model: 'should-be-ignored' });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ ok: true, kind: 'success', agentName: 'claude', credentialRoute: { kind: 'copilot' } });
    expect(api.testAgentConnection).not.toHaveBeenCalled();
    expect(api.providerRelease).toHaveBeenCalledTimes(1);
    expect(api.releaseConnectionTestSubject).toHaveBeenCalledTimes(1);

    const failing = await startChat({ multiUser: true, routed: { kind: 'custom-provider', verify: { ok: false, error: 'gateway answered 401' } } });
    const bad = await post(failing.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'codex' });
    expect(bad.json).toMatchObject({ ok: false, kind: 'auth_failed', detail: 'gateway answered 401', credentialRoute: { kind: 'custom-provider' } });
    expect(failing.providerRelease).toHaveBeenCalledTimes(1);
  });

  it('a refused route answers 424 with its reason and hint key', async () => {
    const api = await startChat({ multiUser: true, resolveError: new RunCredentialError('BLOCKED_CREDENTIAL_SCOPE', 'credential route refused: no_binding', ['no_binding']) });
    const res = await post(api.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'claude' });
    expect(res.status).toBe(424);
    expect(res.json.error).toMatchObject({ code: 'BLOCKED_CREDENTIAL_SCOPE:no_binding', details: { reason: 'no_binding', hintKey: 'credentialRoute.hint.noBinding' } });
  });
});

describe('chat proxy routes in local mode (single-user unchanged)', () => {
  it('anthropic stream forwards the client apiKey/baseUrl verbatim and never consults the seam', async () => {
    const upstream = await startUpstream();
    const api = await startChat({ multiUser: false });
    const r = await post(api.baseUrl, '/api/proxy/anthropic/stream', {
      apiKey: 'sk-client-local', baseUrl: upstream.baseUrl, model: 'claude-x', messages: [{ role: 'user', content: 'hi' }],
    }, '');
    expect(r.status).toBe(200);
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]!.xApiKey).toBe('sk-client-local');
    expect(api.credentials.resolveByok).not.toHaveBeenCalled();
    expect(api.credentials.resolve).not.toHaveBeenCalled();
  });

  it('/api/provider/models and the provider connection test pass the client key through', async () => {
    const api = await startChat({ multiUser: false });
    const models = await post(api.baseUrl, '/api/provider/models', { protocol: 'openai', apiKey: 'sk-client', baseUrl: 'https://models.example/v1' }, '');
    expect(models.status, models.text).toBe(200);
    expect(api.listProviderModels.mock.calls[0]![0]).toMatchObject({ apiKey: 'sk-client', baseUrl: 'https://models.example/v1' });
    const test = await post(api.baseUrl, '/api/test/connection', { mode: 'provider', protocol: 'openai', apiKey: 'sk-client', baseUrl: 'https://models.example/v1', model: 'm' }, '');
    expect(test.status, test.text).toBe(200);
    expect(api.testProviderConnection.mock.calls[0]![0]).toMatchObject({ apiKey: 'sk-client' });
    expect(api.credentials.resolveByok).not.toHaveBeenCalled();
  });

  it('agent connection test restores masked placeholders from app-config (pre-F11c path)', async () => {
    const api = await startChat({ multiUser: false });
    restoreMaskedSpy.mockClear();
    const r = await post(api.baseUrl, '/api/test/connection', { mode: 'agent', agentId: 'claude', agentCliEnv: { claude: { ANTHROPIC_API_KEY: 'od:masked:0001' } } }, '');
    expect(r.status, r.text).toBe(200);
    expect(api.credentials.resolve).not.toHaveBeenCalled();
    expect(restoreMaskedSpy).toHaveBeenCalledTimes(1);
    expect(api.testAgentConnection).toHaveBeenCalledTimes(1);
  });
});
