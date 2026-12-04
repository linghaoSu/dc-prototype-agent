// F13a §8.1 D6 — the BYOK tool-loop proxy never mirrors a per-user BYOK key into
// the shared `media-config.json` on a multi-user daemon; local mode still seeds.

import http from 'node:http';
import { promises as dnsPromises } from 'node:dns';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

const seedSpy = vi.fn(async () => true);
vi.mock('../../src/media/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/config.js')>();
  return { ...actual, seedProviderIfMissing: (...args: unknown[]) => seedSpy(...(args as [])) };
});

import { DESIGN_LOOM_PRODUCT } from '@open-design/release';
import { registerChatRoutes } from '../../src/routes/chat.js';
import { createUserPrincipal, type Principal } from '../../src/auth/principal.js';
import type { RunCredentialSource } from '../../src/services/run-credentials.js';
import type { MediaCredentialResolver } from '../../src/services/media-credentials.js';

const KEY_A = 'odr_' + 'a'.repeat(40);
let servers: http.Server[] = [];

afterEach(async () => {
  seedSpy.mockClear();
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

async function startUpstream() {
  const app = express();
  app.use(express.json());
  app.post('/v1/chat/completions', (_req, res) => {
    res.setHeader('content-type', 'text/event-stream');
    res.write('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return { baseUrl: `${await listen(app)}/v1` };
}

function principalFor(user: string): Principal {
  return createUserPrincipal({
    kind: 'user', hubUserId: user, user: { id: user, email: `${user}@x` },
    source: { via: 'cookie', sessionId: 's' },
    hubUrl: 'https://hub.example', controlKey: 'odc_' + 'c'.repeat(40), runtimeKey: KEY_A,
  });
}

async function startChat(options: { multiUser: boolean; upstreamBaseUrl: string }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.header('x-test-principal')) (req as any).principal = principalFor(req.header('x-test-principal')!);
    next();
  });
  const credentials = {
    policy: options.multiUser ? 'strict' : 'local',
    resolveByok: vi.fn(async () => ({ protocol: 'senseaudio', apiKey: 'sk-profile-senseaudio-0001', baseUrl: options.upstreamBaseUrl, requiresApiKey: true, model: 'm' })),
    resolve: vi.fn(), revealOne: vi.fn(), settingsNamesFor: vi.fn(), forgetUser: vi.fn(),
  } as unknown as RunCredentialSource;
  const mediaCredentials = { policy: credentials.policy, resolve: vi.fn(), describe: vi.fn() } as unknown as MediaCredentialResolver;
  registerChatRoutes(app, {
    // The proxy reads an optional project row; there is none in this fixture.
    db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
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
    paths: { RUNTIME_DATA_DIR: '/tmp/unused-data-dir', PROJECT_ROOT: '/tmp/unused-root', PROJECTS_DIR: '/tmp/unused-projects' },
    chat: {},
    agents: { getAgentDef: (id: string) => ({ id, name: id, models: [] }), isKnownModel: () => true, isKnownServiceTier: () => false, sanitizeCustomModel: (m: string) => m },
    critique: {
      critiqueArtifactsRoot: '/tmp/unused', critiqueResponseCapBytes: 1024, critiqueRunRegistry: {},
      handleCritiqueArtifact: () => (_req: express.Request, res: express.Response) => res.status(200).send('x'),
      handleCritiqueInterrupt: () => (_req: express.Request, res: express.Response) => res.status(202).json({}),
    },
    appConfig: { readAppConfig: async () => ({}) },
    validation: {},
    lifecycle: { isDaemonShuttingDown: () => false },
    telemetry: { reportFeedback: vi.fn() },
    authorizeProjectRequest: vi.fn(async () => true),
    multiUser: options.multiUser,
    credentials,
    mediaCredentials,
  } as any);
  return { baseUrl: await listen(app) };
}

async function stream(baseUrl: string, body: unknown, principal?: string) {
  const res = await fetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(principal ? { 'x-test-principal': principal } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

describe('BYOK tool-loop proxy and the shared media-config (F13a D6)', () => {
  it('multi-user: a senseaudio stream never calls seedProviderIfMissing', async () => {
    const upstream = await startUpstream();
    const api = await startChat({ multiUser: true, upstreamBaseUrl: upstream.baseUrl });
    const r = await stream(api.baseUrl, { byokProfileId: 'prof-1', model: 'm', messages: [{ role: 'user', content: 'hi' }], projectId: 'proj-1' }, 'user-a');
    expect(r.status, r.text).toBe(200);
    expect(seedSpy).not.toHaveBeenCalled();
    expect(r.text).not.toContain('sk-profile-senseaudio-0001');
  });

  it('local mode: the client key is still mirrored (pre-F13a behaviour)', async () => {
    const upstream = await startUpstream();
    const api = await startChat({ multiUser: false, upstreamBaseUrl: upstream.baseUrl });
    const r = await stream(api.baseUrl, { apiKey: 'sk-client-local-0001', baseUrl: upstream.baseUrl, model: 'm', messages: [{ role: 'user', content: 'hi' }], projectId: 'proj-1' });
    expect(r.status, r.text).toBe(200);
    expect(seedSpy).toHaveBeenCalledTimes(1);
    expect((seedSpy.mock.calls[0] as unknown[])[1]).toBe('senseaudio');
  });

  it('names the Design Loom fork in OpenRouter attribution headers on the OpenAI proxy', async () => {
    const api = await startChat({ multiUser: false, upstreamBaseUrl: 'https://openrouter.ai/api/v1' });
    const dnsSpy = vi.spyOn(dnsPromises, 'lookup')
      .mockImplementation((async () => [{ address: '203.0.113.10', family: 4 }]) as unknown as typeof dnsPromises.lookup);
    const realFetch = globalThis.fetch;
    const upstream = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith('https://openrouter.ai/')) return realFetch(input, init);
      return new Response('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    try {
      const res = await realFetch(`${api.baseUrl}/api/proxy/openai/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: 'sk-or-local-0001', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }),
      });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      const call = upstream.mock.calls.find(([input]) => String(input).startsWith('https://openrouter.ai/'));
      const headers = call?.[1]?.headers as Record<string, string>;
      expect(headers['X-Title']).toBe(DESIGN_LOOM_PRODUCT.name);
      expect(headers['HTTP-Referer']).toBe(DESIGN_LOOM_PRODUCT.repositoryUrl);
      expect(JSON.stringify(headers)).not.toMatch(/OpenDesign|opendesign\.dev/);
    } finally {
      vi.unstubAllGlobals();
      dnsSpy.mockRestore();
    }
  });
});
