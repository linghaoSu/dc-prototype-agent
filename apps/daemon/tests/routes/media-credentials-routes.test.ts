// F13a §8.1 D3 — the media routes on a multi-user daemon: actor pre-flight
// (RUN_ACTOR_REQUIRED / RUNTIME_KEY_REQUIRED) before any task row, the tool
// token lane binding to the RUN's actor, `GET /api/media/config` as a names-only
// hub view, `PUT /api/media/config` refusing plaintext keys and proxying
// baseUrl/model to the hub, xAI OAuth gated, the research tool lane, and the
// voices route mapping credential failures. Local mode is unchanged.

import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { plaintextMediaApiKeyInProviders, registerMediaRoutes } from '../../src/routes/media.js';
import { registerXaiRoutes } from '../../src/routes/xai.js';
import { mediaCredentialHttpError } from '../../src/routes/media-credential-error.js';
import { createUserPrincipal, sealRunActor, type Principal, type RunActor } from '../../src/auth/principal.js';
import type { MediaCredentialContext, MediaCredentialResolver, MediaProviderCredential } from '../../src/services/media-credentials.js';
import { RunCredentialError } from '../../src/services/run-credentials.js';
import type { HubHttpResult } from '../../src/auth/hub-client.js';
import { isLocalSameOrigin } from '../../src/origin-validation.js';
import { writeAliases as realWriteAliases } from '../../src/media/config.js';
import { generateMedia as realGenerateMedia } from '../../src/media/index.js';
import { formatMediaTaskDiagnostic } from '../../src/media/diagnostics.js';

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); })));
});

function noop() {}
function functionProxy(overrides: Record<string, unknown> = {}) {
  return new Proxy(overrides, { get(target, property) { return property in target ? target[property as string] : noop; } });
}

const ACTOR_A = sealRunActor({ hubUserId: 'user-a', hubUrl: 'https://hub.example', username: 'a@x', origin: 'principal', runtimeKey: 'odr_' + 'a'.repeat(40) });
const ACTOR_RUN = sealRunActor({ hubUserId: 'user-run', hubUrl: 'https://hub.example', username: 'r@x', origin: 'principal', runtimeKey: 'odr_' + 'r'.repeat(40) });

function principalFor(user: string, runtimeKey: string | null): Principal {
  return createUserPrincipal({
    kind: 'user', hubUserId: user, user: { id: user, email: `${user}@x` },
    source: { via: 'cookie', sessionId: 's' },
    hubUrl: 'https://hub.example', controlKey: 'odc_' + 'c'.repeat(40), runtimeKey,
  });
}

function credential(overrides: Partial<MediaProviderCredential> = {}): MediaProviderCredential {
  return { apiKey: 'sk-test', baseUrl: '', origin: 'hub', secretName: 'MEDIA_API_KEY:openai', policy: 'strict', hubReachable: true, ...overrides } as MediaProviderCredential;
}

type Harness = Awaited<ReturnType<typeof startRouteServer>>;

async function startRouteServer(options: {
  multiUser: boolean;
  resolve?: (actor: RunActor | null, providerId: string, ctx: unknown) => Promise<MediaProviderCredential>;
  runActor?: RunActor | null;
  hubSettings?: Record<string, unknown>;
  /** Defaults to "always local"; pass the real `isLocalSameOrigin` to exercise the browser-origin gate. */
  isLocalSameOrigin?: typeof isLocalSameOrigin;
  /** Defaults to a spy; pass the real `writeAliases` (with `OD_MEDIA_CONFIG_DIR` pointed at a scratch dir) to observe the shared file. */
  writeAliases?: typeof realWriteAliases;
  /** Defaults to a stub returning a done image; pass the real `generateMedia` to drive a provider. */
  generateMedia?: typeof realGenerateMedia;
  /** Scratch roots for the real `generateMedia`. */
  paths?: { PROJECT_ROOT: string; PROJECTS_DIR: string };
}) {
  const resolve = vi.fn(options.resolve ?? (async () => credential()));
  const describe = vi.fn(async (actor: RunActor | null) => ({
    policy: options.multiUser ? 'strict' : 'local',
    hubReachable: actor ? true : false,
    providers: { openai: { configured: Boolean(actor), source: actor ? 'hub' : 'unset', apiKeyTail: '', baseUrl: actor ? 'https://hub-gw.example/v1' : '' } },
    aliases: { effective: {}, env: {}, stored: {} },
  }));
  const mediaCredentials = { policy: options.multiUser ? 'strict' : 'local', resolve, describe } as unknown as MediaCredentialResolver;
  const liveTasks = new Map<string, any>();
  const createMediaTask = vi.fn((taskId: string, projectId: string, info: { runId?: string }) => {
    const task = { id: taskId, projectId, runId: info.runId, status: 'queued', progress: [], file: null, error: null, startedAt: Date.now(), endedAt: null, waiters: new Set<() => void>() };
    liveTasks.set(taskId, task);
    return task;
  });
  const notifyTaskWaiters = (task: { waiters: Set<() => void> }) => { for (const w of [...task.waiters]) w(); };
  const mediaTaskSnapshot = (task: any) => ({ taskId: task.id, status: task.status, startedAt: task.startedAt, endedAt: task.endedAt, progress: task.progress, nextSince: task.progress.length, ...(task.status === 'failed' ? { error: task.error } : {}), ...(task.status === 'done' ? { file: task.file } : {}) });
  const generateMedia = vi.fn(options.generateMedia ?? (async () => ({ name: 'out.png', size: 1, mtime: 1, kind: 'image', mime: 'image/png', providerId: 'openai', providerError: null, usedStubFallback: false, credentialOrigin: 'hub' })));
  const searchResearch = vi.fn(async (input: { actor: RunActor | null; credentialContext: MediaCredentialContext; mediaCredentials: MediaCredentialResolver }) => {
    const cred = await input.mediaCredentials.resolve(input.actor, 'tavily', input.credentialContext);
    return { query: 'q', summary: 's', sources: [], provider: 'tavily', depth: 'shallow', fetchedAt: 1, tail: cred.apiKey.slice(-4) };
  });
  const listElevenLabsVoiceOptions = vi.fn(async (_root: string, opts: { actor: RunActor | null; credentialContext: MediaCredentialContext; mediaCredentials: MediaCredentialResolver }) => {
    await opts.mediaCredentials.resolve(opts.actor, 'elevenlabs', opts.credentialContext);
    return [{ voiceId: 'v1', name: 'Voice' }];
  });
  const hubCalls: Array<{ kind: string; body?: unknown }> = [];
  const hubTargetFor = vi.fn(() => ({
    ok: true as const,
    principal: { via: 'cookie' as const, sessionId: 's' },
    target: {
      hubUserId: 'user-a',
      controlKey: 'odc_' + 'c'.repeat(40),
      onUnauthorized: noop,
      onSelfRevoked: noop,
      hub: {
        settings: async (): Promise<HubHttpResult> => { hubCalls.push({ kind: 'settings' }); return { status: 200, body: { settings: options.hubSettings ?? { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] }, revision: 3 } }; },
        settingsPut: async (_key: string, body: unknown): Promise<HubHttpResult> => { hubCalls.push({ kind: 'settingsPut', body }); return { status: 200, body: { revision: 4 } }; },
      },
    },
  }));
  const invalidateCredentials = vi.fn();
  const writeConfig = vi.fn(async () => ({ providers: {}, aliases: { effective: {}, env: {}, stored: {} } }));
  const writeAliases = vi.fn(options.writeAliases ?? (async () => ({ providers: {}, aliases: { effective: {}, env: {}, stored: {} } })));
  const grant = { runId: 'run-1', projectId: 'p1', token: 'tok' };
  const authorizeToolRequest = vi.fn((req: express.Request, res: express.Response) => {
    if (req.header('authorization') === 'Bearer tok') return grant;
    res.status(401).json({ error: { code: 'TOOL_TOKEN_INVALID' } });
    return null;
  });
  const runs = {
    get: (runId: string) => (runId === 'run-1' && options.runActor !== null ? { id: runId, actor: options.runActor ?? ACTOR_RUN, mediaExecution: { mode: 'enabled' } } : null),
    emit: vi.fn(),
  };
  const design = functionProxy({
    readAnalyticsContext: () => null,
    runs,
    analytics: { capture: noop },
    getAppVersion: () => '0.0.0',
  });
  const deps = {
    db: {},
    design,
    http: {
      sendApiError: (res: express.Response, status: number, code: string, message: string, extra?: { details?: unknown }) => res.status(status).json({ error: { code, message, ...(extra?.details ? { details: extra.details } : {}) } }),
      requireLocalDaemonRequest: (_req: unknown, _res: unknown, next: () => void) => next(),
      isLocalSameOrigin: options.isLocalSameOrigin ?? (() => true),
      resolvedPortRef: { current: 7456 },
    },
    paths: { PROJECT_ROOT: options.paths?.PROJECT_ROOT ?? '/tmp/od-media-creds-root', PROJECTS_DIR: options.paths?.PROJECTS_DIR ?? '/tmp/od-media-creds-projects', RUNTIME_DATA_DIR: '/tmp/od-media-creds-data' },
    ids: { randomUUID: () => 'task-1' },
    auth: functionProxy({
      optionalToolGrantFromRequest: (req: express.Request) => (req.header('authorization') === 'Bearer tok' ? grant : null),
      authorizeToolRequest,
      requestProjectOverride: () => false,
    }),
    media: functionProxy({
      MEDIA_PROVIDERS: [], IMAGE_MODELS: [], VIDEO_MODELS: [], AUDIO_MODELS_BY_KIND: {}, MEDIA_ASPECTS: [], VIDEO_LENGTHS_SEC: [], AUDIO_DURATIONS_SEC: [],
      writeConfig, writeAliases, generateMedia, createMediaTask,
      persistMediaTask: noop, appendTaskProgress: noop, notifyTaskWaiters, getLiveMediaTask: (id: string) => liveTasks.get(id) ?? null,
      mediaTaskSnapshot, listMediaTasksByProject: () => [], listElevenLabsVoiceOptions,
    }),
    appConfig: functionProxy({ readAppConfig: async () => ({}), writeAppConfig: async () => ({}), maskAppConfigCredentials: (c: unknown) => c }),
    nativeDialogs: functionProxy(),
    projectStore: functionProxy({ getProject: () => ({ id: 'p1', metadata: {} }), getWorkspaceProjectByProjectId: () => null }),
    projectFiles: functionProxy({ resolveProjectDir: () => path.join(options.paths?.PROJECTS_DIR ?? '/tmp/od-media-creds-projects', 'p1') }),
    conversations: functionProxy(),
    research: { searchResearch, ResearchError: class ResearchError extends Error { status = 400; code = 'RESEARCH_FAILED'; } },
    authorizeProjectRequest: async () => true,
    authorizeProjectToolRequest: async () => true,
    multiUser: options.multiUser,
    mediaCredentials,
    mediaActorForRequest: (req: express.Request, g: { runId?: string } | null) => {
      if (g?.runId) return runs.get(g.runId)?.actor ?? null;
      const header = req.header('x-test-principal');
      if (!header) return options.multiUser ? null : null;
      const [user, kind] = header.split(':');
      if (kind === 'bearer' || kind === 'service') return null;
      return user === 'user-a' ? ACTOR_A : null;
    },
    hubTargetFor,
    invalidateCredentials,
  } as unknown as Parameters<typeof registerMediaRoutes>[1];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const header = req.header('x-test-principal');
    if (header) {
      const [user, kind] = header.split(':');
      if (kind === 'service') (req as any).principal = { kind: 'service', source: 'api-token' };
      else (req as any).principal = principalFor(user!, kind === 'bearer' ? null : 'odr_' + 'a'.repeat(40));
    }
    next();
  });
  registerMediaRoutes(app, deps);
  registerXaiRoutes(app, {
    http: deps.http as never,
    paths: deps.paths as never,
    mediaCredentials,
    mediaActorForRequest: (req) => deps.mediaActorForRequest(req, null),
    multiUser: options.multiUser,
  });
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, resolve, describe, createMediaTask, generateMedia, hubCalls, writeConfig, writeAliases, invalidateCredentials, design, liveTasks };
}

async function call(h: Harness, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${h.baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}

const GENERATE = { surface: 'image', model: 'gpt-image-2', prompt: 'x' };

describe('POST /api/projects/:id/media/generate on a multi-user daemon (F13a D3)', () => {
  it('service principal → 403 RUN_ACTOR_REQUIRED before any task row', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'POST', '/api/projects/p1/media/generate', GENERATE, { 'x-test-principal': 'svc:service' });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('RUN_ACTOR_REQUIRED');
    expect(h.createMediaTask).not.toHaveBeenCalled();
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('bare odc_ user (no runtime key) → 403 RUNTIME_KEY_REQUIRED', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'POST', '/api/projects/p1/media/generate', GENERATE, { 'x-test-principal': 'user-b:bearer' });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('RUNTIME_KEY_REQUIRED');
    expect(h.createMediaTask).not.toHaveBeenCalled();
  });

  it('user with a runtime key → 202 and generateMedia receives that actor + media:generate context', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'POST', '/api/projects/p1/media/generate', GENERATE, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status).toBe(202);
    expect(h.createMediaTask).toHaveBeenCalledTimes(1);
    const args = (h.generateMedia.mock.calls as unknown as any[][])[0]![0];
    expect(args.actor).toBe(ACTOR_A);
    expect(args.credentialContext).toEqual({ purpose: 'media', caller: 'media:generate' });
    expect(args.mediaCredentials).toBeDefined();
  });

  it('tool token for run actor A → generateMedia sees the RUN actor although the principal is a service; evicted run → 403', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'POST', '/api/tools/media/generate', GENERATE, { authorization: 'Bearer tok', 'x-test-principal': 'svc:service' });
    expect(r.status, r.text).toBe(202);
    const args = (h.generateMedia.mock.calls as unknown as any[][])[0]![0];
    expect(args.actor).toBe(ACTOR_RUN);
    expect(args.credentialContext).toEqual({ purpose: 'media', caller: 'media:generate', runId: 'run-1' });

    const evicted = await startRouteServer({ multiUser: true, runActor: null });
    const r2 = await call(evicted, 'POST', '/api/tools/media/generate', GENERATE, { authorization: 'Bearer tok', 'x-test-principal': 'svc:service' });
    expect(r2.status).toBe(403);
    expect(evicted.createMediaTask).not.toHaveBeenCalled();
  });

  it('local mode: no principal → 202 with actor null (unchanged path)', async () => {
    const h = await startRouteServer({ multiUser: false });
    const r = await call(h, 'POST', '/api/projects/p1/media/generate', GENERATE);
    expect(r.status).toBe(202);
    expect((h.generateMedia.mock.calls as unknown as any[][])[0]![0].actor).toBeNull();
  });
});

describe('GET/PUT /api/media/config on a multi-user daemon (F13a D3)', () => {
  it('GET → per-provider hub view for the request actor, no tail', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'GET', '/api/media/config', undefined, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status).toBe(200);
    expect(r.json.policy).toBe('strict');
    expect(r.json.providers.openai).toEqual({ configured: true, source: 'hub', apiKeyTail: '', baseUrl: 'https://hub-gw.example/v1' });
    expect(h.describe).toHaveBeenCalledWith(ACTOR_A);
  });

  it('PUT with a plaintext apiKey → 400 USE_USER_SETTINGS naming the secret; nothing written locally or to the hub', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'PUT', '/api/media/config', { providers: { openai: { apiKey: 'sk-x' } } }, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('USE_USER_SETTINGS');
    expect(r.json.error.details).toMatchObject({ providerId: 'openai', secretName: 'MEDIA_API_KEY:openai' });
    expect(JSON.stringify(r.json)).not.toContain('sk-x');
    expect(h.writeConfig).not.toHaveBeenCalled();
    expect(h.hubCalls).toEqual([]);
  });

  it('PUT with baseUrl/model → hub PUT /me/settings carrying mediaProviders.openai; cache invalidated', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'PUT', '/api/media/config', { providers: { openai: { baseUrl: 'https://gw.example/v1', model: 'gpt-image-2', apiKey: 'od:masked:abcd' } } }, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status, r.text).toBe(200);
    const put = h.hubCalls.find((c) => c.kind === 'settingsPut') as { body: { settings: { mediaProviders: Record<string, unknown> }; revision: number } };
    expect(put).toBeDefined();
    expect(put.body.revision).toBe(3);
    expect(put.body.settings.mediaProviders.openai).toEqual({ baseUrl: 'https://gw.example/v1', model: 'gpt-image-2' });
    expect(JSON.stringify(put.body)).not.toContain('apiKey');
    expect(h.invalidateCredentials).toHaveBeenCalledWith('user-a');
    expect(r.json.providers.openai.source).toBe('hub');
  });

  it('PUT with aliases → only the alias map is written; the shared providers block (operator-seeded baseUrl/model) is untouched', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'od-media-creds-aliases-'));
    const savedDir = process.env.OD_MEDIA_CONFIG_DIR;
    process.env.OD_MEDIA_CONFIG_DIR = scratch;
    try {
      const file = path.join(scratch, 'media-config.json');
      await mkdir(scratch, { recursive: true });
      const seeded = { providers: { openai: { apiKey: '', baseUrl: 'https://gw', model: 'm' } } };
      await writeFile(file, JSON.stringify(seeded), 'utf8');
      const h = await startRouteServer({ multiUser: true, writeAliases: realWriteAliases });
      const r = await call(h, 'PUT', '/api/media/config', { providers: {}, aliases: { 'gpt-image-2': 'x' } }, { 'x-test-principal': 'user-a:cookie' });
      expect(r.status, r.text).toBe(200);
      const onDisk = JSON.parse(await readFile(file, 'utf8'));
      expect(onDisk.providers).toEqual(seeded.providers);
      expect(onDisk.aliases).toEqual({ 'gpt-image-2': 'x' });
      expect(h.writeConfig).not.toHaveBeenCalled();
      expect(h.writeAliases).toHaveBeenCalledTimes(1);
    } finally {
      if (savedDir === undefined) delete process.env.OD_MEDIA_CONFIG_DIR;
      else process.env.OD_MEDIA_CONFIG_DIR = savedDir;
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('plaintextMediaApiKeyInProviders ignores placeholders, empty keys and malformed input', () => {
    expect(plaintextMediaApiKeyInProviders({ openai: { apiKey: 'sk-live' } })).toBe('openai');
    expect(plaintextMediaApiKeyInProviders({ openai: { apiKey: 'od:masked:abcd' } })).toBeNull();
    expect(plaintextMediaApiKeyInProviders({ openai: { apiKey: '', baseUrl: 'https://x' } })).toBeNull();
    expect(plaintextMediaApiKeyInProviders(null)).toBeNull();
    expect(plaintextMediaApiKeyInProviders({ openai: 'str' })).toBeNull();
  });
});

describe('request-driven media surfaces on a multi-user daemon (F13a D3)', () => {
  it.each(['/api/xai/oauth/start', '/api/xai/oauth/complete', '/api/xai/oauth/cancel', '/api/xai/oauth/disconnect'])('%s → 403 NOT_AVAILABLE_IN_MULTI_USER', async (path) => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'POST', path, {}, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('NOT_AVAILABLE_IN_MULTI_USER');
  });

  it('GET /api/xai/auth/status → 403 NOT_AVAILABLE_IN_MULTI_USER', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'GET', '/api/xai/auth/status', undefined, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('NOT_AVAILABLE_IN_MULTI_USER');
  });

  it('POST /api/xai/search: SECRET_MISSING → 424 with details.name', async () => {
    const h = await startRouteServer({
      multiUser: true,
      resolve: async () => { throw new RunCredentialError('SECRET_MISSING', 'no hub secret is set for MEDIA_API_KEY:grok', ['MEDIA_API_KEY:grok']); },
    });
    const r = await call(h, 'POST', '/api/xai/search', { query: 'x' }, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status).toBe(424);
    expect(r.json.error.code).toBe('SECRET_MISSING');
    expect(r.json.error.details).toEqual({ name: 'MEDIA_API_KEY:grok', providerId: 'grok' });
    expect(h.resolve.mock.calls[0]![2]).toEqual({ purpose: 'media', caller: 'xai:search' });
  });

  it('POST /api/research/search with a tool token → resolver called with the RUN actor and caller research:tavily', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'POST', '/api/research/search', { query: 'q' }, { authorization: 'Bearer tok', 'x-test-principal': 'svc:service' });
    expect(r.status, r.text).toBe(200);
    const [actor, providerId, ctx] = h.resolve.mock.calls[0]!;
    expect(actor).toBe(ACTOR_RUN);
    expect(providerId).toBe('tavily');
    expect(ctx).toEqual({ purpose: 'media', caller: 'research:tavily', runId: 'run-1' });
  });

  it('POST /api/research/search from a F13c container child (Host host.docker.internal, valid tool grant) bypasses the browser-origin gate like /api/tools/media/generate', async () => {
    const h = await startRouteServer({ multiUser: true, isLocalSameOrigin });
    const r = await call(h, 'POST', '/api/research/search', { query: 'q' }, { authorization: 'Bearer tok', host: 'host.docker.internal:7456' });
    expect(r.status, r.text).toBe(200);
    const [actor, providerId] = h.resolve.mock.calls[0]!;
    expect(actor).toBe(ACTOR_RUN);
    expect(providerId).toBe('tavily');
  });

  it('POST /api/research/search from a foreign host WITHOUT a valid grant is still refused 403 before any resolve', async () => {
    const h = await startRouteServer({ multiUser: true, isLocalSameOrigin });
    const noBearer = await call(h, 'POST', '/api/research/search', { query: 'q' }, { host: 'host.docker.internal:7456', 'x-test-principal': 'user-a:cookie' });
    expect(noBearer.status).toBe(403);
    expect(String(noBearer.json.error)).toContain('cross-origin');
    const badBearer = await call(h, 'POST', '/api/research/search', { query: 'q' }, { host: 'host.docker.internal:7456', authorization: 'Bearer odc_' + 'a'.repeat(40), 'x-test-principal': 'user-a:cookie' });
    expect(badBearer.status).toBe(403);
    expect(String(badBearer.json.error)).toContain('cross-origin');
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('POST /api/research/search: service principal without a token → 403 RUN_ACTOR_REQUIRED; SECRET_MISSING → 424', async () => {
    const h = await startRouteServer({ multiUser: true });
    const refused = await call(h, 'POST', '/api/research/search', { query: 'q' }, { 'x-test-principal': 'svc:service' });
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe('RUN_ACTOR_REQUIRED');
    const missing = await startRouteServer({
      multiUser: true,
      resolve: async () => { throw new RunCredentialError('SECRET_MISSING', 'no hub secret is set for MEDIA_API_KEY:tavily', ['MEDIA_API_KEY:tavily']); },
    });
    const r = await call(missing, 'POST', '/api/research/search', { query: 'q' }, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status).toBe(424);
    expect(r.json.error.code).toBe('SECRET_MISSING');
  });

  it('POST /api/research/search: a bearer that is not a tool token falls through to the principal lane (operator odc_ → 403 RUNTIME_KEY_REQUIRED, not 401)', async () => {
    const h = await startRouteServer({ multiUser: true });
    const r = await call(h, 'POST', '/api/research/search', { query: 'q' }, { authorization: 'Bearer odc_' + 'a'.repeat(40), 'x-test-principal': 'user-a:bearer' });
    expect(r.status, r.text).toBe(403);
    expect(r.json.error.code).toBe('RUNTIME_KEY_REQUIRED');
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('GET /api/media/providers/elevenlabs/voices: SECRET_MISSING → 424; HUB_UNAVAILABLE → 503 retryable', async () => {
    const missing = await startRouteServer({
      multiUser: true,
      resolve: async () => { throw new RunCredentialError('SECRET_MISSING', 'x', ['MEDIA_API_KEY:elevenlabs']); },
    });
    const r = await call(missing, 'GET', '/api/media/providers/elevenlabs/voices', undefined, { 'x-test-principal': 'user-a:cookie' });
    expect(r.status).toBe(424);
    expect(r.json.error.code).toBe('SECRET_MISSING');
    expect(missing.resolve.mock.calls[0]![2]).toEqual({ purpose: 'media', caller: 'media:voices' });
    const down = await startRouteServer({
      multiUser: true,
      resolve: async () => { throw new RunCredentialError('HUB_UNAVAILABLE', 'x', ['MEDIA_API_KEY:elevenlabs']); },
    });
    const r2 = await call(down, 'GET', '/api/media/providers/elevenlabs/voices', undefined, { 'x-test-principal': 'user-a:cookie' });
    expect(r2.status).toBe(503);
    expect(r2.json.error.code).toBe('HUB_UNAVAILABLE');
    expect(r2.json.error.details).toEqual({ retryable: true });
  });
});

describe('M5 at the HTTP surfaces: an odd-shaped hub key echoed by the provider never reaches wait / SSE diagnostic (F13a)', () => {
  // Not `sk-` shaped, not Bearer/JWT/phone/Luhn — no `redactSecrets` pattern fires; only the exact-value scrub can.
  const ODD_KEY = 'tvly-EchoedKeyAbcDefGhiJklMnoPqr7';

  it('POST /api/tools/media/generate → provider 401 echoing the key → wait body, task.error and the failed diagnostic line carry no value', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'od-media-creds-m5-'));
    const savedStubs = process.env.OD_MEDIA_ALLOW_STUBS;
    delete process.env.OD_MEDIA_ALLOW_STUBS;
    const realFetch = globalThis.fetch;
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const projectsDir = path.join(scratch, 'projects');
      await mkdir(path.join(projectsDir, 'p1'), { recursive: true });
      const h = await startRouteServer({
        multiUser: true,
        generateMedia: realGenerateMedia,
        paths: { PROJECT_ROOT: scratch, PROJECTS_DIR: projectsDir },
        resolve: async (_actor, providerId) => {
          if (providerId === 'custom-image') throw new RunCredentialError('SECRET_MISSING', 'no hub secret is set for MEDIA_API_KEY:custom-image', ['MEDIA_API_KEY:custom-image']);
          return credential({ apiKey: ODD_KEY, secretName: `MEDIA_API_KEY:${providerId}` });
        },
      });
      // Only the provider call goes to the fake; the route calls itself go to the real server.
      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith(h.baseUrl)) return realFetch(input, init);
        return new Response(`{"error":"bad key ${ODD_KEY}"}`, { status: 401, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;

      const dispatched = await call(h, 'POST', '/api/tools/media/generate', GENERATE, { authorization: 'Bearer tok', 'x-test-principal': 'svc:service' });
      expect(dispatched.status, dispatched.text).toBe(202);
      const taskId = dispatched.json.taskId as string;

      const waited = await call(h, 'POST', `/api/media/tasks/${taskId}/wait`, { timeoutMs: 5_000 }, { authorization: 'Bearer tok' });
      expect(waited.status, waited.text).toBe(200);
      expect(waited.json.status).toBe('failed');
      expect(waited.json.error.message).toContain('openai 401');
      expect(waited.text).not.toContain(ODD_KEY);
      expect(waited.json.error.message).toContain('[REDACTED:media_key]');

      const task = h.liveTasks.get(taskId);
      expect(JSON.stringify(task.error)).not.toContain(ODD_KEY);
      // The SSE / stderr diagnostic line is rendered from task.error.message.
      const lines = stderr.mock.calls.map((c) => c.map(String).join(' '));
      const failed = lines.find((l) => l.includes('"event":"failed"'));
      expect(failed).toBeDefined();
      expect(failed).not.toContain(ODD_KEY);
      expect(formatMediaTaskDiagnostic({ event: 'failed', taskId, projectId: 'p1', surface: 'image', model: 'gpt-image-2', error: task.error.message, code: task.error.code })).not.toContain(ODD_KEY);
    } finally {
      globalThis.fetch = realFetch;
      stderr.mockRestore();
      if (savedStubs === undefined) delete process.env.OD_MEDIA_ALLOW_STUBS;
      else process.env.OD_MEDIA_ALLOW_STUBS = savedStubs;
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
