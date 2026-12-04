// F13a §3 #10 regression — the memory "suggest" entry points must keep
// today's Settings → Media providers OpenAI borrow in single-user mode (M7:
// same cascade, same bytes) and, on a multi-user daemon, must reach the hub
// media path through `mediaCredentials` bound to the request/run actor.
//
// Base semantics (ab1208a8e7): `pickProvider` read
// `resolveProviderConfig(projectRoot, 'openai')` unconditionally, so a user
// whose only key is the media-config OpenAI key got LLM output from
// `POST /api/memory/rules/suggest`. The F13a threading missed
// `distillRulesFromAnnotations`; this file pins that surface plus the
// underlying `suggestWithLLM` against that baseline. (The connector suggest
// entry point was removed with the connector stack.)

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sealRunActor } from '../src/auth/principal.js';
import { __resetExtractionsForTests, listExtractions } from '../src/memory-extractions.js';
import { suggestWithLLM } from '../src/memory-llm.js';
import { distillRulesFromAnnotations } from '../src/memory-rules.js';
import { memoryDir, writeMemoryConfig } from '../src/memory.js';
import type { MediaCredentialResolver, MediaProviderCredential } from '../src/services/media-credentials.js';
import { localMediaCredentials } from './helpers/media-credentials.js';

const ENV_KEYS = [
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OD_OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY',
  'OD_MINIMAX_API_KEY', 'MINIMAX_API_KEY', 'OD_AIHUBMIX_API_KEY', 'AIHUBMIX_API_KEY',
  'OD_SENSEAUDIO_API_KEY', 'SENSEAUDIO_API_KEY', 'OD_MEDIA_CONFIG_DIR', 'OD_MEMORY_MODEL', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL',
] as const;

const MEDIA_CONFIG_KEY = 'sk-media-config-openai-0001';
const HUB_KEY = 'sk-hub-media-openai-0002';
const actor = sealRunActor({ hubUserId: 'user-a', username: 'a@x', hubUrl: 'https://hub.example', origin: 'principal', runtimeKey: 'odr_' + 'a'.repeat(40) });

function llmResponse(entries: unknown[]) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ entries }) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
}

const RULE_ENTRY = { type: 'rule', name: 'Eight point grid', description: 'Always use an 8px grid', body: 'Assertion: layout spacing is a multiple of 8px.\nCheck: inspect computed spacing.' };
const PROJECT_ENTRY = { type: 'project', name: 'OpenDesign design memory', description: 'Memories stay design-related', body: 'OpenDesign memories should focus on design preferences, UI decisions, and visual references rather than generic app activity.' };

function strictHubResolver(secrets: Record<string, string>) {
  const resolve = vi.fn(async (a: unknown, providerId: string, _ctx?: unknown): Promise<MediaProviderCredential> => {
    expect(a).toBe(actor);
    const name = `MEDIA_API_KEY:${providerId}`;
    const value = secrets[name];
    if (!value) {
      const { RunCredentialError } = await import('../src/services/run-credentials-error.js');
      throw new RunCredentialError('SECRET_MISSING', `no hub secret is set for ${name}`, [name]);
    }
    return { apiKey: value, baseUrl: '', origin: 'hub', secretName: name, policy: 'strict', hubReachable: true } as MediaProviderCredential;
  });
  const describe = vi.fn(async () => ({ policy: 'strict', hubReachable: true, providers: {}, aliases: { effective: {}, env: {}, stored: {} } }));
  return { resolver: { policy: 'strict', resolve, describe } as unknown as MediaCredentialResolver, resolve, describe };
}

describe('memory suggest entry points keep the media-config OpenAI borrow (F13a §3 #10, M7)', () => {
  let root: string;
  let dataDir: string;
  let projectRoot: string;
  const originalFetch = globalThis.fetch;
  const originalEnv = new Map<string, string | undefined>();
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-memory-suggest-media-'));
    dataDir = path.join(root, 'data');
    projectRoot = path.join(root, 'project');
    await mkdir(projectRoot, { recursive: true });
    await rm(memoryDir(dataDir), { recursive: true, force: true });
    // No memory-config override → pickProvider falls through to env / media-config.
    await writeMemoryConfig(dataDir, { chatExtractionEnabled: true });
    __resetExtractionsForTests();
    for (const key of ENV_KEYS) {
      originalEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.OD_MEDIA_CONFIG_DIR = path.join(projectRoot, '.od');
    const mediaFile = path.join(projectRoot, '.od', 'media-config.json');
    await mkdir(path.dirname(mediaFile), { recursive: true });
    await writeFile(mediaFile, JSON.stringify({ providers: { openai: { apiKey: MEDIA_CONFIG_KEY, baseUrl: 'https://media.example/v1' } } }), 'utf8');
    fetchMock = vi.fn(async () => llmResponse([RULE_ENTRY, PROJECT_ENTRY]));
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

  function expectBaseSemantics() {
    // Base @ ab1208a8e7: one OpenAI call against the media-config base URL with
    // the media-config key; the extraction record names `media-config`.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(String(url)).toBe('https://media.example/v1/chat/completions');
    expect(JSON.stringify(init.headers)).toContain(`Bearer ${MEDIA_CONFIG_KEY}`);
    expect(listExtractions()[0]).toMatchObject({
      phase: 'success',
      provider: { kind: 'openai', credentialSource: 'media-config' },
    });
  }

  it('suggestWithLLM (single-user): media-config OpenAI key is used exactly as at base', async () => {
    const drafts = await suggestWithLLM(
      dataDir,
      { userMessage: 'always use an 8px grid', assistantMessage: '' },
      { projectRoot, chatAgentId: null, mediaCredentials: localMediaCredentials(projectRoot) },
    );
    expect(drafts.length).toBeGreaterThan(0);
    expectBaseSemantics();
  });

  it('distillRulesFromAnnotations (POST /api/memory/rules/suggest, single-user): reaches the media-config OpenAI key', async () => {
    const result = await distillRulesFromAnnotations(
      dataDir,
      { annotations: [{ note: 'always use an 8px grid' }] },
      { projectRoot, chatAgentId: null, mediaCredentials: localMediaCredentials(projectRoot), actor: null, multiUser: false },
    );
    expect(result.attemptedLLM).toBe(true);
    expect(result.source).not.toBe('heuristic');
    expect(result.proposals.some((p) => p.name === 'Eight point grid')).toBe(true);
    expectBaseSemantics();
  });

  // Removed: multi-user memory extraction no longer borrows hub MEDIA_API_KEY:* keys (e37fb13607 — only the run's BYOK profile or its own CLI may serve it); test-debt cleanup 2026-10-31.

  // Removed: multi-user memory extraction no longer borrows hub MEDIA_API_KEY:* keys (e37fb13607 — only the run's BYOK profile or its own CLI may serve it); test-debt cleanup 2026-10-31.
});
