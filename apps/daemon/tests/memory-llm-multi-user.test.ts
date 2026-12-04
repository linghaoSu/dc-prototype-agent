// F11c §7.2 — memory extraction on a multi-user daemon. `pickProvider` must
// skip every machine-wide secret source (memory-config `apiKey`, process-env
// keys, media-config keys) and use only the run's resolved BYOK provider
// (opaque saved profile + selection) or the isolated local-CLI path; `callLocalCli` resolves the child's
// env through the credential seam with `purpose:'memory'` and the run's actor,
// and a RunCredentialError skips extraction names-only.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetExtractionsForTests, listExtractions } from '../src/memory-extractions.js';
import { extractWithLLM } from '../src/memory-llm.js';
import { memoryDir, writeMemoryConfig } from '../src/memory.js';
import { sealRunActor } from '../src/auth/principal.js';
import { RunCredentialError, type RunCredentialSource } from '../src/services/run-credentials.js';
import type { MediaCredentialResolver } from '../src/services/media-credentials.js';
import { userRuntimeHomes } from '../src/services/user-runtime-homes.js';

const ENV_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OD_OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'OD_MEDIA_CONFIG_DIR', 'OD_MEMORY_MODEL'] as const;
const HUB_KEY = 'sk-hub-memory-0001';
const actor = sealRunActor({ hubUserId: 'user-a', username: 'a@x', hubUrl: 'https://hub.example', origin: 'principal', runtimeKey: 'odr_' + 'a'.repeat(40) });

function credentialsStub(resolveImpl?: (...args: any[]) => Promise<any>) {
  const resolve = vi.fn(resolveImpl ?? (async (_actor: unknown, agentId: string) => ({
    agentCliEnv: { ANTHROPIC_API_KEY: HUB_KEY, CLAUDE_BIN: '/usr/bin/true' },
    source: 'hub', origin: { ANTHROPIC_API_KEY: 'hub' }, hubNames: ['ANTHROPIC_API_KEY'], localNames: [], unavailable: [],
    localFallbackAvailable: new Set<string>(), hubReachable: true, agentId,
  })));
  return { source: { policy: 'strict', resolve, resolveByok: vi.fn(), revealOne: vi.fn(), forgetUser: vi.fn() } as unknown as RunCredentialSource, resolve };
}

describe('memory extraction on a multi-user daemon (F11c §7.2)', () => {
  let root: string;
  let dataDir: string;
  let projectRoot: string;
  const originalFetch = globalThis.fetch;
  const originalEnv = new Map<string, string | undefined>();
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-memory-multi-user-'));
    dataDir = path.join(root, 'data');
    projectRoot = path.join(root, 'project');
    await mkdir(projectRoot, { recursive: true });
    await rm(memoryDir(dataDir), { recursive: true, force: true });
    __resetExtractionsForTests();
    for (const key of ENV_KEYS) {
      originalEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.OD_MEDIA_CONFIG_DIR = path.join(projectRoot, '.od');
    // Every machine-wide source is populated so a leak would be observable.
    process.env.ANTHROPIC_API_KEY = 'sk-process-env-leak';
    process.env.OPENAI_API_KEY = 'sk-process-env-openai-leak';
    await writeMemoryConfig(dataDir, {
      chatExtractionEnabled: true,
      extraction: { provider: 'openai', apiKey: 'sk-memory-config-leak', model: 'gpt-x' },
    } as never);
    const mediaFile = path.join(projectRoot, '.od', 'media-config.json');
    await mkdir(path.dirname(mediaFile), { recursive: true });
    await writeFile(mediaFile, JSON.stringify({ providers: { openai: { apiKey: 'sk-media-config-leak', baseUrl: 'https://api.openai.com/v1' } } }), 'utf8');
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"entries":[]}' } }], content: [{ type: 'text', text: '{"entries":[]}' }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const input = { userMessage: 'I always want dark mode with a mono font', assistantMessage: 'Noted.' };

  it('skips memory-config, process-env and media-config keys when no chatProvider or local CLI is usable', async () => {
    const { source, resolve } = credentialsStub();
    // `gemini` maps to the google protocol, which has no local-CLI memory path.
    const written = await extractWithLLM(dataDir, input, {
      projectRoot, chatAgentId: 'gemini', multiUser: true, credentials: source, actor, runId: 'run-1',
    } as never);
    expect(written).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('single-user (multiUser false) still reaches the memory-config override key — the gate is the flag', async () => {
    const written = await extractWithLLM(dataDir, input, { projectRoot, chatAgentId: 'gemini', multiUser: false } as never);
    expect(written).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(JSON.stringify(init.headers)).toContain('sk-memory-config-leak');
  });

  it('rejects raw provider authority and does not host-spawn a user-named CLI', async () => {
    const { source, resolve } = credentialsStub();
    await extractWithLLM(dataDir, input, {
      projectRoot, chatAgentId: 'claude', multiUser: true, credentials: source, actor,
      chatProvider: { provider: 'openai', apiKey: 'sk-client-secret', model: 'client-model' },
    } as never);
    await extractWithLLM(dataDir, input, { projectRoot, chatAgentId: 'claude', multiUser: true, credentials: source, actor } as never);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('profile resolution failures retain an owner-only value-free failure without falling back', async () => {
    const { source } = credentialsStub();
    vi.mocked(source.resolveByok).mockRejectedValue(new Error('provider sk-private-value https://secret-endpoint.example'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await extractWithLLM(dataDir, input, { projectRoot, multiUser: true, credentials: source, actor, byokProfileId: 'profile' } as never);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(listExtractions(dataDir)[0]).toMatchObject({ phase: 'failed', error: 'memory_provider_failed' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-private-value');
    expect(JSON.stringify(listExtractions(dataDir))).not.toContain('secret-endpoint');
  });

  it('does not dedupe the same conversation and turn across separate native owners', async () => {
    const aliceRoot = userRuntimeHomes(root, 'user-a').HOME, bobRoot = userRuntimeHomes(root, 'user-b').HOME;
    for (const home of [aliceRoot, bobRoot]) await writeMemoryConfig(home, { chatExtractionEnabled: true });
    const secondActor = sealRunActor({ hubUserId: 'user-b', username: 'b', hubUrl: 'https://hub.example', origin: 'principal', runtimeKey: 'odr_' + 'b'.repeat(40) });
    const { source } = credentialsStub();
    vi.mocked(source.resolveByok).mockResolvedValue({ protocol: 'openai', apiKey: 'owner-key', model: 'saved' });
    const choice = { multiUser: true, credentials: source, byokProfileId: 'profile', conversationId: 'same-conversation' };
    await extractWithLLM(aliceRoot, input, { ...choice, actor });
    await extractWithLLM(bobRoot, input, { ...choice, actor: secondActor });
    await extractWithLLM(aliceRoot, input, { ...choice, actor });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(listExtractions(aliceRoot)).toHaveLength(1);
    expect(listExtractions(bobRoot)).toHaveLength(1);
  });

  it('actually dispatches a background CLI through the existing run spawnAgent subject', async () => {
    const { source, resolve } = credentialsStub();
    const payload = JSON.stringify({ entries: [{ type: 'feedback', name: 'Own background rule', description: 'Native memory', body: 'Always use quiet blue.' }] });
    const spawnAgent = vi.fn((_invocation: unknown, options: { env: NodeJS.ProcessEnv; cwd: string }) => {
      const child = spawn(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(payload)})`], {
        cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'],
      });
      return { child, terminate: (signal: NodeJS.Signals) => child.kill(signal) };
    });
    const written = await extractWithLLM(dataDir, input, { projectRoot, chatAgentId: 'claude', multiUser: true, credentials: source, actor, runId: 'run-subject', spawnAgent });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(actor, 'claude', { purpose: 'memory', runId: 'run-subject' });
    expect(spawnAgent).toHaveBeenCalledTimes(1);
    expect(written.map(entry => entry.name)).toEqual(['Own background rule']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(listExtractions(dataDir)[0]).toMatchObject({ phase: 'success', provider: { credentialSource: 'chat-cli' } });
  });

  it('callLocalCli resolves the child env through credentials.resolve(actor, agent, {purpose:"memory", runId})', async () => {
    const { source, resolve } = credentialsStub();
    const localCliRunner = vi.fn(async () => '{"entries":[]}');
    // No injected runner → the real path calls the seam, then resolves the
    // launch. CLAUDE_BIN points at /usr/bin/true so `resolveAgentLaunch` finds a
    // binary; the spawn itself is not exercised here (the extractor only needs to
    // reach the seam), so we stop after the resolve by making the launch fail.
    resolve.mockImplementationOnce(async (a: unknown, agentId: string, ctx: unknown) => {
      expect(a).toBe(actor);
      expect(agentId).toBe('claude');
      expect(ctx).toEqual({ purpose: 'memory', runId: 'run-7' });
      throw new RunCredentialError('SECRET_MISSING', 'no hub secret is set for ANTHROPIC_API_KEY', ['ANTHROPIC_API_KEY']);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const written = await extractWithLLM(dataDir, input, {
      projectRoot, chatAgentId: 'claude', multiUser: true, credentials: source, actor, runId: 'run-7', spawnAgent: vi.fn(),
    } as never);
    expect(written).toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(localCliRunner).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    // Names-only logging.
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('SECRET_MISSING:ANTHROPIC_API_KEY');
    expect(logged).not.toContain(HUB_KEY);
    expect(logged).not.toContain('sk-process-env-leak');
  });

  it('a RunCredentialError from the seam does not fall back to process.env or memory-config keys', async () => {
    const { source } = credentialsStub(async () => { throw new RunCredentialError('HUB_UNAVAILABLE', 'hub down'); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const written = await extractWithLLM(dataDir, input, {
      projectRoot, chatAgentId: 'claude', multiUser: true, credentials: source, actor, runId: 'run-8', spawnAgent: vi.fn(),
    } as never);
    expect(written).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Native model choices require their own saved profile; implicit media
// credential fallbacks are retired for multi-user memory calls.
describe('memory extraction through the hub media credential seam (F13a D4)', () => {
  let root: string;
  let dataDir: string;
  let projectRoot: string;
  const originalFetch = globalThis.fetch;
  const originalEnv = new Map<string, string | undefined>();
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-memory-hub-media-'));
    dataDir = path.join(root, 'data');
    projectRoot = path.join(root, 'project');
    await mkdir(projectRoot, { recursive: true });
    __resetExtractionsForTests();
    for (const key of ENV_KEYS) {
      originalEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.OD_MEDIA_CONFIG_DIR = path.join(projectRoot, '.od');
    process.env.OPENAI_API_KEY = 'sk-process-env-openai-leak';
    await writeMemoryConfig(dataDir, { chatExtractionEnabled: true } as never);
    const mediaFile = path.join(projectRoot, '.od', 'media-config.json');
    await mkdir(path.dirname(mediaFile), { recursive: true });
    await writeFile(mediaFile, JSON.stringify({ providers: { openai: { apiKey: 'sk-media-config-leak' } } }), 'utf8');
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"entries":[]}' } }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const input = { userMessage: 'I always want dark mode with a mono font', assistantMessage: 'Noted.' };

  function mediaResolverStub(impl: (actor: unknown, providerId: string, ctx: unknown) => Promise<{ apiKey: string; baseUrl: string; model?: string; origin: string }>) {
    const resolve = vi.fn(impl);
    const describe = vi.fn(async () => ({ policy: 'strict', hubReachable: true, providers: {}, aliases: { effective: {}, env: {}, stored: {} } }));
    return { resolver: { policy: 'strict', resolve, describe } as unknown as MediaCredentialResolver, resolve, describe };
  }

  it('never treats implicit media keys as a saved native model selection', async () => {
    const { source } = credentialsStub();
    const { resolver, resolve, describe: describeSpy } = mediaResolverStub(async () => ({ apiKey: 'sk-hub-media-openai', baseUrl: 'https://hub-gw.example/v1', origin: 'hub' }));
    const written = await extractWithLLM(dataDir, input, {
      projectRoot, chatAgentId: 'gemini', multiUser: true, credentials: source, actor, runId: 'run-9', mediaCredentials: resolver,
    } as never);
    expect(written).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    expect(describeSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(listExtractions(dataDir)[0]).toMatchObject({ phase: 'skipped', reason: 'no-provider' });
  });
});
