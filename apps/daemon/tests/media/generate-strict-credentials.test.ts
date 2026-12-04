// F13a — `generateMedia` against a strict (multi-user) resolver.
//
//  * The `custom-image` twin lookup for an OpenAI image model is opportunistic:
//    a user who holds `MEDIA_API_KEY:openai` but no `MEDIA_API_KEY:custom-image`
//    must reach the OpenAI renderer with their key, not fail the task with
//    `SECRET_MISSING:MEDIA_API_KEY:custom-image` (M8 parity for the most common
//    provider).
//  * M5: every resolved key is scrubbed by exact value from the error a
//    provider echo produces — independent of the key's shape — so a hub key
//    that no `redactSecrets` pattern recognises still never reaches
//    `task.error`, the SSE diagnostic, the wait response or the CLI's stderr.

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateMedia } from '../../src/media/index.js';
import { mediaTaskErrorFromFailure } from '../../src/media/task-error.js';
import { redactSecrets } from '../../src/redact.js';
import type { MediaCredentialResolver, MediaProviderCredential } from '../../src/services/media-credentials.js';
import { RunCredentialError } from '../../src/services/run-credentials-error.js';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2uoAAAAASUVORK5CYII=';
// Deliberately NOT `sk-` shaped and not a Bearer/JWT/phone/Luhn shape, so no
// pattern in `redactSecrets` fires on it — only the exact-value scrub can.
const ODD_KEY = 'tvly-EchoedKeyAbcDefGhiJklMnoPqr7';
const TWIN_KEY = 'fal-TwinKeyZyxWvuTsrQponMlkJihG9';

function cred(apiKey: string, providerId: string, extra: Partial<MediaProviderCredential> = {}): MediaProviderCredential {
  return { apiKey, baseUrl: '', origin: 'hub', secretName: `MEDIA_API_KEY:${providerId}`, policy: 'strict', hubReachable: true, ...extra } as MediaProviderCredential;
}

/** Strict resolver: `openai` is set for the actor; `custom-image` is whatever `twin` says. */
function strictResolver(options: { openaiKey: string; twin: 'missing' | MediaProviderCredential }) {
  const resolve = vi.fn(async (_actor: unknown, providerId: string) => {
    if (providerId === 'openai') return cred(options.openaiKey, 'openai');
    if (providerId === 'custom-image') {
      if (options.twin === 'missing') throw new RunCredentialError('SECRET_MISSING', 'no hub secret is set for MEDIA_API_KEY:custom-image', ['MEDIA_API_KEY:custom-image']);
      return options.twin;
    }
    throw new RunCredentialError('SECRET_MISSING', `no hub secret is set for MEDIA_API_KEY:${providerId}`, [`MEDIA_API_KEY:${providerId}`]);
  });
  return { resolver: { policy: 'strict', resolve, describe: vi.fn() } as unknown as MediaCredentialResolver, resolve };
}

describe('generateMedia on a strict resolver (F13a)', () => {
  let root: string;
  let projectRoot: string;
  let projectsRoot: string;
  const savedStubs = process.env.OD_MEDIA_ALLOW_STUBS;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-media-strict-'));
    projectRoot = path.join(root, 'project');
    projectsRoot = path.join(projectRoot, '.od', 'projects');
    await mkdir(path.join(projectsRoot, 'p1'), { recursive: true });
    delete process.env.OD_MEDIA_ALLOW_STUBS;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (savedStubs === undefined) delete process.env.OD_MEDIA_ALLOW_STUBS;
    else process.env.OD_MEDIA_ALLOW_STUBS = savedStubs;
    await rm(root, { recursive: true, force: true });
  });

  const baseArgs = () => ({
    projectRoot, projectsRoot, projectId: 'p1', surface: 'image' as const, model: 'gpt-image-2', prompt: 'canary',
    actor: null, credentialContext: { purpose: 'media' as const, caller: 'media:generate' as const },
  });

  it('MEDIA_API_KEY:openai without MEDIA_API_KEY:custom-image renders through OpenAI with the openai key', async () => {
    const { resolver, resolve } = strictResolver({ openaiKey: 'sk-A-openai-0000000000000000', twin: 'missing' });
    let seenAuth = '';
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
      expect(String(url)).toBe('https://api.openai.com/v1/images/generations');
      return new Response(JSON.stringify({ data: [{ b64_json: PNG_BASE64 }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateMedia({ ...baseArgs(), mediaCredentials: resolver, output: 'out.png' });

    expect(result.providerId).toBe('openai');
    expect(result.usedStubFallback).toBe(false);
    expect(seenAuth).toBe('Bearer sk-A-openai-0000000000000000');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The twin WAS probed (opportunistic) but its absence is not a failure.
    expect(resolve.mock.calls.map((c) => c[1])).toEqual(['openai', 'custom-image']);
  });

  it('a strict refusal on the MAIN provider still fails the task as a RunCredentialError', async () => {
    const resolve = vi.fn(async (_a: unknown, providerId: string) => {
      throw new RunCredentialError('SECRET_MISSING', `no hub secret is set for MEDIA_API_KEY:${providerId}`, [`MEDIA_API_KEY:${providerId}`]);
    });
    const resolver = { policy: 'strict', resolve, describe: vi.fn() } as unknown as MediaCredentialResolver;
    vi.stubGlobal('fetch', vi.fn());
    const err = await generateMedia({ ...baseArgs(), mediaCredentials: resolver }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunCredentialError);
    expect((err as RunCredentialError).names).toEqual(['MEDIA_API_KEY:openai']);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('M5: an odd-shaped key echoed by the provider is scrubbed by exact value from the thrown error and the task record', async () => {
    // Sanity: the pattern redactor alone does NOT catch this shape.
    expect(redactSecrets(`bad key ${ODD_KEY}`)).toContain(ODD_KEY);
    const { resolver } = strictResolver({ openaiKey: ODD_KEY, twin: 'missing' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`{"error":"bad key ${ODD_KEY}"}`, { status: 401, headers: { 'content-type': 'application/json' } })));

    const err = await generateMedia({ ...baseArgs(), mediaCredentials: resolver }).catch((e: unknown) => e) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toContain(ODD_KEY);
    expect(err.message).toContain('[REDACTED:media_key]');
    expect(err.message).toContain('openai 401');
    const record = mediaTaskErrorFromFailure(err, { model: 'gpt-image-2' });
    expect(JSON.stringify(record)).not.toContain(ODD_KEY);

    // Stub fallback: providerNote / providerError are scrubbed too.
    process.env.OD_MEDIA_ALLOW_STUBS = '1';
    const stub = await generateMedia({ ...baseArgs(), mediaCredentials: strictResolver({ openaiKey: ODD_KEY, twin: 'missing' }).resolver });
    expect(stub.usedStubFallback).toBe(true);
    expect(JSON.stringify(stub)).not.toContain(ODD_KEY);
    expect(stub.providerError).toContain('[REDACTED:media_key]');
  });

  it('M5: the custom-image TWIN key is scrubbed too when the override renderer echoes it', async () => {
    const twin = cred(TWIN_KEY, 'custom-image', { baseUrl: 'https://images.example.test/v1', model: 'gpt-image-2' });
    const { resolver } = strictResolver({ openaiKey: ODD_KEY, twin });
    let seenAuth = '';
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
      expect(String(url)).toBe('https://images.example.test/v1/images/generations');
      return new Response(`{"error":"rejected ${TWIN_KEY} and ${ODD_KEY}"}`, { status: 400, headers: { 'content-type': 'application/json' } });
    }));

    const err = await generateMedia({ ...baseArgs(), mediaCredentials: resolver }).catch((e: unknown) => e) as Error;
    expect(seenAuth).toBe(`Bearer ${TWIN_KEY}`);
    expect(err.message).not.toContain(TWIN_KEY);
    expect(err.message).not.toContain(ODD_KEY);
    expect(err.message.match(/\[REDACTED:media_key\]/g)?.length).toBe(2);
  });
});
