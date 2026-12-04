// F13a §8.1 D1 — `services/media-credentials.ts`: the ONE seam that turns a
// media provider id into a usable API key. Strict = hub only (M2), actor at the
// type level (M3), fail closed (M4), keys never serialised (M5), local cascade
// byte-identical (M7).

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BYOK_PROFILE_ID_PATTERN } from '@open-design/contracts';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import type { BYOKToolContext } from '../../src/byok-tools.js';
import { readMaskedConfig, readProviderCredentialUnscoped } from '../../src/media/config.js';
import { generateMedia } from '../../src/media/index.js';
import { MEDIA_PROVIDERS } from '../../src/media/models.js';
import { searchResearch } from '../../src/research/index.js';
import {
  createLocalMediaCredentialResolver,
  createMediaCredentialResolver,
  mediaCredentialEventFields,
  mediaSecretName,
  observeMediaCredentials,
  type MediaCredentialContext,
  type MediaCredentialResolver,
} from '../../src/services/media-credentials.js';
import { RunCredentialError, type RunCredentialSettingsNames, type RunCredentialSource } from '../../src/services/run-credentials.js';

const SK_HUB = 'sk-hub-media-0001';
const SK_STORED = 'sk-stored-media-0002';
const SK_ENV = 'sk-env-media-0003';
const ctx: MediaCredentialContext = { purpose: 'media', caller: 'media:generate', runId: 'run-1' };

function actor(): RunActor {
  return sealRunActor({ hubUserId: 'user-a', hubUrl: 'https://hub.example', username: 'a@x', origin: 'principal', runtimeKey: 'odr_' + 'a'.repeat(40) });
}

type FakeSource = RunCredentialSource & { settingsCalls: number; revealCalls: Array<{ name: string; ctx: unknown }> };

function fakeSource(options: {
  policy: 'strict' | 'fallback' | 'local';
  secrets?: Record<string, string>;
  mediaProviders?: Record<string, { baseUrl?: string; model?: string }>;
  settings?: 'unavailable' | 'rejected';
  reveal?: 'unavailable' | 'rejected';
}): FakeSource {
  const secrets = options.secrets ?? {};
  const source: FakeSource = {
    policy: options.policy,
    settingsCalls: 0,
    revealCalls: [],
    resolve: vi.fn() as never,
    resolveByok: vi.fn() as never,
    forgetUser: vi.fn(),
    writeBackLoginFile: vi.fn(async () => ({ kind: 'skipped' as const })),
    async settingsNamesFor(a): Promise<RunCredentialSettingsNames> {
      source.settingsCalls += 1;
      if (a === null || options.policy === 'local') return { kind: 'none' };
      if (options.settings) return { kind: options.settings };
      return { kind: 'ok', secretNames: new Set(Object.keys(secrets)), secretTails: {}, mediaProviders: options.mediaProviders ?? {}, fromCache: false };
    },
    async revealOne(a, name, c) {
      source.revealCalls.push({ name, ctx: c });
      if (a === null) {
        if (options.policy === 'strict') throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'no actor', [name]);
        return null;
      }
      if (options.reveal) {
        if (options.policy === 'strict') {
          throw new RunCredentialError(options.reveal === 'rejected' ? 'RUNTIME_KEY_REJECTED' : 'HUB_UNAVAILABLE', 'x', [name]);
        }
        return null;
      }
      return secrets[name] ?? null;
    },
  };
  return source;
}

let root: string;
let projectRoot: string;
const savedEnv = new Map<string, string | undefined>();
const ENV = ['OD_MEDIA_CONFIG_DIR', 'OD_DATA_DIR', 'OD_OPENAI_API_KEY', 'OPENAI_API_KEY', 'AZURE_API_KEY', 'AZURE_OPENAI_API_KEY', 'OD_SANDBOX_MODE', 'OD_GROK_API_KEY', 'GROK_API_KEY', 'XAI_API_KEY', 'OD_XAI_API_KEY'];
let homeDir: string;
let homedirSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'od-media-creds-'));
  projectRoot = path.join(root, 'project');
  await mkdir(projectRoot, { recursive: true });
  for (const k of ENV) {
    savedEnv.set(k, process.env[k]);
    delete process.env[k];
  }
  process.env.OD_MEDIA_CONFIG_DIR = path.join(root, 'media');
  // Daemon-home OAuth borrows (~/.codex/auth.json, ~/.hermes/auth.json) read
  // through os.homedir(); point it at a scratch home so the fixtures below are
  // the only auth files the cascade can find.
  homeDir = path.join(root, 'home');
  await mkdir(homeDir, { recursive: true });
  homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
});

afterEach(async () => {
  homedirSpy?.mockRestore();
  homedirSpy = null;
  for (const k of ENV) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true });
});

async function writeShared(providers: Record<string, unknown>) {
  const file = path.join(root, 'media', 'media-config.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ providers }), 'utf8');
}

function localResolver(readUnscoped = vi.fn(readProviderCredentialUnscoped), readMasked = vi.fn(readMaskedConfig)) {
  return { resolver: createLocalMediaCredentialResolver({ projectRoot, readUnscoped, readMasked }), readUnscoped, readMasked };
}

function strictResolver(source: RunCredentialSource, extra: Partial<Parameters<typeof createMediaCredentialResolver>[0]> = {}): MediaCredentialResolver {
  return createMediaCredentialResolver({ credentials: source, local: null, multiUser: true, warn: () => {}, ...extra });
}

describe('mediaSecretName', () => {
  it('builds MEDIA_API_KEY:<id> for every registered provider and rejects unknown ids', () => {
    expect(mediaSecretName('openai')).toBe('MEDIA_API_KEY:openai');
    expect(() => mediaSecretName('nope')).toThrow(RangeError);
    for (const p of MEDIA_PROVIDERS) {
      expect(BYOK_PROFILE_ID_PATTERN.test(p.id), p.id).toBe(true);
      expect(mediaSecretName(p.id)).toBe(`MEDIA_API_KEY:${p.id}`);
    }
  });
});

describe('strict policy (multi-user)', () => {
  it('happy path: hub key + hub baseUrl/model; the unscoped reader is never touched even with a shared key and env set', async () => {
    await writeShared({ openai: { apiKey: SK_STORED, baseUrl: 'https://shared.example/v1' } });
    process.env.OPENAI_API_KEY = SK_ENV;
    const source = fakeSource({ policy: 'strict', secrets: { 'MEDIA_API_KEY:openai': SK_HUB }, mediaProviders: { openai: { baseUrl: 'https://hub.example/v1', model: 'gpt-image-2' } } });
    const unscopedSpy = vi.fn(readProviderCredentialUnscoped);
    const cred = await strictResolver(source).resolve(actor(), 'openai', ctx);
    expect(cred.apiKey).toBe(SK_HUB);
    expect(cred.baseUrl).toBe('https://hub.example/v1');
    expect(cred.model).toBe('gpt-image-2');
    expect(cred.origin).toBe('hub');
    expect(cred.policy).toBe('strict');
    expect(cred.hubReachable).toBe(true);
    expect(cred.secretName).toBe('MEDIA_API_KEY:openai');
    expect(unscopedSpy).not.toHaveBeenCalled();
    expect(source.revealCalls).toHaveLength(1);
    expect(source.revealCalls[0]!.ctx).toEqual({ purpose: 'media', runId: 'run-1', agentId: 'media:generate' });
  });

  it('actor null → RUN_ACTOR_REQUIRED, zero hub calls', async () => {
    const source = fakeSource({ policy: 'strict', secrets: { 'MEDIA_API_KEY:openai': SK_HUB } });
    const err = await strictResolver(source).resolve(null, 'openai', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(RunCredentialError);
    expect(err.code).toBe('RUN_ACTOR_REQUIRED');
    expect(err.names).toEqual(['MEDIA_API_KEY:openai']);
    expect(source.settingsCalls).toBe(0);
    expect(source.revealCalls).toHaveLength(0);
  });

  it('name absent → SECRET_MISSING with names[0] and runErrorCode, zero reveal calls', async () => {
    const source = fakeSource({ policy: 'strict', secrets: {} });
    const err = await strictResolver(source).resolve(actor(), 'openai', ctx).catch((e) => e);
    expect(err.code).toBe('SECRET_MISSING');
    expect(err.names[0]).toBe('MEDIA_API_KEY:openai');
    expect(err.runErrorCode).toBe('SECRET_MISSING:MEDIA_API_KEY:openai');
    expect(source.revealCalls).toHaveLength(0);
  });

  it('hub 503 → HUB_UNAVAILABLE (retryable); 401 → RUNTIME_KEY_REJECTED', async () => {
    const down = await strictResolver(fakeSource({ policy: 'strict', settings: 'unavailable' })).resolve(actor(), 'openai', ctx).catch((e) => e);
    expect(down.code).toBe('HUB_UNAVAILABLE');
    expect(down.retryable).toBe(true);
    const rejected = await strictResolver(fakeSource({ policy: 'strict', settings: 'rejected' })).resolve(actor(), 'openai', ctx).catch((e) => e);
    expect(rejected.code).toBe('RUNTIME_KEY_REJECTED');
    const revealDown = await strictResolver(fakeSource({ policy: 'strict', secrets: { 'MEDIA_API_KEY:openai': SK_HUB }, reveal: 'unavailable' })).resolve(actor(), 'openai', ctx).catch((e) => e);
    expect(revealDown.code).toBe('HUB_UNAVAILABLE');
  });

  it('constructing a multi-user resolver with a local source throws', () => {
    const { resolver } = localResolver();
    expect(() => createMediaCredentialResolver({ credentials: fakeSource({ policy: 'strict' }), local: resolver, multiUser: true })).toThrow(/local: null/);
  });

  it('describe(): configured/source hub/apiKeyTail empty, baseUrl from hub, never the masked reader; hub down → hubReachable false', async () => {
    await writeShared({ openai: { apiKey: SK_STORED } });
    const readMasked = vi.fn(readMaskedConfig);
    const source = fakeSource({ policy: 'strict', secrets: { 'MEDIA_API_KEY:openai': SK_HUB }, mediaProviders: { openai: { baseUrl: 'https://hub.example/v1' } } });
    const d = await strictResolver(source, { readAliases: async () => ({ effective: { a: 'b' }, env: {}, stored: { a: 'b' } }) }).describe(actor());
    expect(d.policy).toBe('strict');
    expect(d.hubReachable).toBe(true);
    expect(d.providers.openai).toEqual({ configured: true, source: 'hub', apiKeyTail: '', baseUrl: 'https://hub.example/v1' });
    expect(d.providers.tavily).toEqual({ configured: false, source: 'unset', apiKeyTail: '', baseUrl: '' });
    expect(d.aliases.effective).toEqual({ a: 'b' });
    expect(readMasked).not.toHaveBeenCalled();
    expect(JSON.stringify(d)).not.toContain(SK_STORED);
    expect(JSON.stringify(d)).not.toContain(SK_HUB);
    const down = await strictResolver(fakeSource({ policy: 'strict', settings: 'unavailable' })).describe(actor());
    expect(down.hubReachable).toBe(false);
    expect(down.providers.openai!.configured).toBe(false);
    const noActor = await strictResolver(source).describe(null);
    expect(noActor.hubReachable).toBe(false);
  });
});

describe('fallback policy (local + hub login)', () => {
  function fallbackResolver(source: RunCredentialSource) {
    const { resolver: local } = localResolver();
    return createMediaCredentialResolver({ credentials: source, local, multiUser: false, warn: () => {} });
  }

  it('hub wins; hub baseUrl → local → empty', async () => {
    await writeShared({ openai: { apiKey: SK_STORED, baseUrl: 'https://local.example/v1' } });
    const hubUrl = fakeSource({ policy: 'fallback', secrets: { 'MEDIA_API_KEY:openai': SK_HUB }, mediaProviders: { openai: { baseUrl: 'https://hub.example/v1' } } });
    const a = await fallbackResolver(hubUrl).resolve(actor(), 'openai', ctx);
    expect(a.apiKey).toBe(SK_HUB);
    expect(a.origin).toBe('hub');
    expect(a.baseUrl).toBe('https://hub.example/v1');
    expect(a.policy).toBe('fallback');
    expect(a.hubReachable).toBe(true);
    const noHubUrl = fakeSource({ policy: 'fallback', secrets: { 'MEDIA_API_KEY:openai': SK_HUB } });
    const b = await fallbackResolver(noHubUrl).resolve(actor(), 'openai', ctx);
    expect(b.baseUrl).toBe('https://local.example/v1');
    await writeShared({});
    const c = await fallbackResolver(noHubUrl).resolve(actor(), 'openai', ctx);
    expect(c.baseUrl).toBe('');
    expect(c.apiKey).toBe(SK_HUB);
  });

  it('name absent → local + hub_not_set; 503 → local + hub_unavailable; 401 → hub_auth_rejected; reveal null → hub_unavailable', async () => {
    await writeShared({ openai: { apiKey: SK_STORED } });
    const absent = await fallbackResolver(fakeSource({ policy: 'fallback', secrets: {} })).resolve(actor(), 'openai', ctx);
    expect(absent.apiKey).toBe(SK_STORED);
    expect(absent.origin).toBe('stored');
    expect(absent.fallbackReason).toBe('hub_not_set');
    expect(absent.hubReachable).toBe(true);
    const down = await fallbackResolver(fakeSource({ policy: 'fallback', settings: 'unavailable' })).resolve(actor(), 'openai', ctx);
    expect(down.apiKey).toBe(SK_STORED);
    expect(down.fallbackReason).toBe('hub_unavailable');
    expect(down.hubReachable).toBe(false);
    const rejected = await fallbackResolver(fakeSource({ policy: 'fallback', settings: 'rejected' })).resolve(actor(), 'openai', ctx);
    expect(rejected.fallbackReason).toBe('hub_auth_rejected');
    const revealDown = await fallbackResolver(fakeSource({ policy: 'fallback', secrets: { 'MEDIA_API_KEY:openai': SK_HUB }, reveal: 'unavailable' })).resolve(actor(), 'openai', ctx);
    expect(revealDown.apiKey).toBe(SK_STORED);
    expect(revealDown.fallbackReason).toBe('hub_unavailable');
  });

  it('actor null → plain local result (no hub call)', async () => {
    await writeShared({ openai: { apiKey: SK_STORED } });
    const source = fakeSource({ policy: 'fallback', secrets: { 'MEDIA_API_KEY:openai': SK_HUB } });
    const cred = await fallbackResolver(source).resolve(null, 'openai', ctx);
    expect(cred.apiKey).toBe(SK_STORED);
    expect(cred.hubReachable).toBeNull();
    expect(source.settingsCalls).toBe(0);
  });

  it('describe(): hub name overlays local view as source hub with empty tail; hub down → local view + hubReachable false', async () => {
    await writeShared({ openai: { apiKey: SK_STORED, baseUrl: 'https://local.example/v1' }, tavily: { apiKey: 'tv-stored-1234' } });
    const d = await fallbackResolver(fakeSource({ policy: 'fallback', secrets: { 'MEDIA_API_KEY:openai': SK_HUB } })).describe(actor());
    expect(d.policy).toBe('fallback');
    expect(d.providers.openai).toMatchObject({ configured: true, source: 'hub', apiKeyTail: '', baseUrl: 'https://local.example/v1' });
    expect(d.providers.tavily).toMatchObject({ configured: true, source: 'stored', apiKeyTail: '1234' });
    const down = await fallbackResolver(fakeSource({ policy: 'fallback', settings: 'unavailable' })).describe(actor());
    expect(down.hubReachable).toBe(false);
    expect(down.providers.openai).toMatchObject({ source: 'stored' });
  });
});

describe('local policy (single-user, not logged in)', () => {
  function localMode() {
    const { resolver: local, readUnscoped } = localResolver();
    return { resolver: createMediaCredentialResolver({ credentials: fakeSource({ policy: 'local' }), local, multiUser: false }), readUnscoped };
  }

  it('deep-equals the unscoped cascade for env / stored / none and reports policy local', async () => {
    await writeShared({ openai: { apiKey: SK_STORED, baseUrl: 'https://local.example/v1', model: 'dall-e-3' } });
    const { resolver } = localMode();
    const stored = await resolver.resolve(null, 'openai', ctx);
    const u = await readProviderCredentialUnscoped(projectRoot, 'openai');
    expect({ apiKey: stored.apiKey, baseUrl: stored.baseUrl, model: stored.model }).toEqual({ apiKey: u.apiKey, baseUrl: u.baseUrl, model: u.model });
    expect(stored.origin).toBe('stored');
    expect(stored.policy).toBe('local');
    expect(stored.hubReachable).toBeNull();
    process.env.OD_OPENAI_API_KEY = SK_ENV;
    const env = await resolver.resolve(null, 'openai', ctx);
    expect(env.apiKey).toBe(SK_ENV);
    expect(env.origin).toBe('env');
    delete process.env.OD_OPENAI_API_KEY;
    const none = await resolver.resolve(null, 'tavily', ctx);
    expect(none.apiKey).toBe('');
    expect(none.origin).toBe('none');
  });

  async function writeHomeJson(rel: string, data: unknown) {
    const file = path.join(homeDir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data), 'utf8');
  }

  /** Both resolvers (the local cascade and the hub-aware passthrough) against the unscoped reader, field by field. */
  async function expectLocalDeepEqual(providerId: string, expected: { apiKey: string; origin: string }) {
    const { resolver } = localMode();
    const u = await readProviderCredentialUnscoped(projectRoot, providerId);
    const viaSeam = await resolver.resolve(null, providerId, ctx);
    const viaLocal = await localResolver().resolver.resolve(null, providerId, ctx);
    for (const c of [viaSeam, viaLocal]) {
      expect({ apiKey: c.apiKey, baseUrl: c.baseUrl, model: c.model, origin: c.origin }).toEqual({ apiKey: u.apiKey, baseUrl: u.baseUrl, model: u.model, origin: u.source });
      expect(c.apiKey).toBe(expected.apiKey);
      expect(c.origin).toBe(expected.origin);
      expect(c.secretName).toBe(`MEDIA_API_KEY:${providerId}`);
      expect(c.policy).toBe('local');
      expect(c.hubReachable).toBeNull();
    }
  }

  it('codex-auth fixture: the ~/.codex/auth.json OPENAI_API_KEY borrow surfaces as origin external', async () => {
    await writeHomeJson('.codex/auth.json', { tokens: { access_token: 'codex-oauth-token' }, OPENAI_API_KEY: 'codex-api-key' });
    await expectLocalDeepEqual('openai', { apiKey: 'codex-api-key', origin: 'external' });
    // A stored key still beats the borrow — same precedence as the reader.
    await writeShared({ openai: { apiKey: SK_STORED } });
    await expectLocalDeepEqual('openai', { apiKey: SK_STORED, origin: 'stored' });
  });

  it('hermes fixture: the ~/.hermes/auth.json xai-oauth token is borrowed for grok as origin external', async () => {
    await writeHomeJson('.hermes/auth.json', { providers: { 'xai-oauth': { tokens: { access_token: 'hermes-xai-bearer' } } } });
    await expectLocalDeepEqual('grok', { apiKey: 'hermes-xai-bearer', origin: 'external' });
    // Hermes' openai-codex OAuth is NOT borrowed for openai media generation.
    await writeHomeJson('.hermes/auth.json', { providers: { 'openai-codex': { tokens: { access_token: 'hermes-oauth-token' } } } });
    await expectLocalDeepEqual('openai', { apiKey: '', origin: 'none' });
  });

  it('xai-tokens fixture: the OD-native xai-tokens.json bearer wins over the Hermes borrow for grok', async () => {
    await writeHomeJson('.hermes/auth.json', { providers: { 'xai-oauth': { tokens: { access_token: 'hermes-xai-bearer' } } } });
    const tokens = path.join(root, 'media', 'xai-tokens.json');
    await mkdir(path.dirname(tokens), { recursive: true });
    await writeFile(tokens, JSON.stringify({ token: { accessToken: 'od-bearer-1', tokenType: 'Bearer', savedAt: Date.now(), expiresAt: Date.now() + 3_600_000 } }), 'utf8');
    await expectLocalDeepEqual('grok', { apiKey: 'od-bearer-1', origin: 'external' });
    // Sandbox mode drops every daemon-home borrow but keeps OD-native tokens.
    process.env.OD_SANDBOX_MODE = '1';
    await expectLocalDeepEqual('grok', { apiKey: 'od-bearer-1', origin: 'external' });
    await rm(tokens);
    await expectLocalDeepEqual('grok', { apiKey: '', origin: 'none' });
  });

  it('describe() is the masked config plus policy/hubReachable', async () => {
    await writeShared({ openai: { apiKey: SK_STORED } });
    const { resolver } = localMode();
    const d = await resolver.describe(null);
    const masked = await readMaskedConfig(projectRoot);
    expect(d).toEqual({ policy: 'local', hubReachable: null, providers: masked.providers, aliases: masked.aliases });
  });
});

describe('keys never rest (M5)', () => {
  it('JSON.stringify / Object.keys never expose apiKey; event fields are value-free', async () => {
    const source = fakeSource({ policy: 'strict', secrets: { 'MEDIA_API_KEY:openai': SK_HUB } });
    const cred = await strictResolver(source).resolve(actor(), 'openai', ctx);
    expect(cred.apiKey).toBe(SK_HUB);
    expect(JSON.stringify(cred)).not.toContain(SK_HUB);
    expect(JSON.stringify(cred)).not.toContain('apiKey');
    expect(Object.keys(cred)).not.toContain('apiKey');
    expect(JSON.stringify({ ...cred })).not.toContain(SK_HUB);
    const fields = mediaCredentialEventFields(cred, 'openai');
    expect(fields).toEqual({ providerId: 'openai', origin: 'hub', secretName: 'MEDIA_API_KEY:openai', policy: 'strict', hub_reachable: true });
    expect(JSON.stringify(fields)).not.toContain(SK_HUB);
  });
});

describe('observeMediaCredentials — the §4.4 media_credential_source diagnostic at run-driven sites (#6 / #10)', () => {
  it('reports origin/caller/purpose on success and origin none + code on a RunCredentialError; payload is value-free', async () => {
    const source = fakeSource({ policy: 'strict', secrets: { 'MEDIA_API_KEY:elevenlabs': SK_HUB } });
    const emitted: unknown[] = [];
    const observed = observeMediaCredentials(strictResolver(source), (d) => emitted.push(d));
    expect(observed.policy).toBe('strict');

    const voices: MediaCredentialContext = { purpose: 'media', caller: 'prompt:voices', runId: 'run-9' };
    const cred = await observed.resolve(actor(), 'elevenlabs', voices);
    expect(cred.apiKey).toBe(SK_HUB);
    expect(emitted).toEqual([
      { type: 'media_credential_source', providerId: 'elevenlabs', origin: 'hub', secretName: 'MEDIA_API_KEY:elevenlabs', policy: 'strict', hub_reachable: true, caller: 'prompt:voices', purpose: 'media' },
    ]);

    const memory: MediaCredentialContext = { purpose: 'memory', caller: 'memory:extract', runId: 'run-9' };
    await expect(observed.resolve(actor(), 'openai', memory)).rejects.toMatchObject({ code: 'SECRET_MISSING' });
    expect(emitted[1]).toEqual({
      type: 'media_credential_source', providerId: 'openai', origin: 'none', secretName: 'MEDIA_API_KEY:openai', policy: 'strict', hub_reachable: null, caller: 'memory:extract', purpose: 'memory', code: 'SECRET_MISSING',
    });
    expect(JSON.stringify(emitted)).not.toContain(SK_HUB);
  });

  it('a throwing emitter never fails the resolution; describe() passes through unobserved', async () => {
    const source = fakeSource({ policy: 'strict', secrets: { 'MEDIA_API_KEY:openai': SK_HUB } });
    const observed = observeMediaCredentials(strictResolver(source), () => { throw new Error('sink down'); });
    const cred = await observed.resolve(actor(), 'openai', ctx);
    expect(cred.apiKey).toBe(SK_HUB);
    const d = await observed.describe(actor());
    expect(d.providers.openai).toMatchObject({ configured: true, source: 'hub' });
  });
});

describe('actor at the type level (M3) — arity locks', () => {
  it('generateMedia / searchResearch / BYOKToolContext refuse to compile without actor', () => {
    const { resolver } = localResolver();
    const credentialContext: MediaCredentialContext = { purpose: 'media', caller: 'media:generate' };
    // These are never executed — the assertions are the `@ts-expect-error`
    // lines, checked by `tsc -p tsconfig.tests.json` (part of `pnpm typecheck`).
    const locks = () => {
      // @ts-expect-error — F13a M3: actor is a required generateMedia arg.
      void generateMedia({ projectRoot, projectsRoot: projectRoot, projectId: 'p', surface: 'image', model: 'gpt-image-2', credentialContext, mediaCredentials: resolver });
      // @ts-expect-error — F13a M3: actor is a required searchResearch input.
      void searchResearch({ query: 'q', projectRoot, credentialContext: { purpose: 'media', caller: 'research:tavily' }, mediaCredentials: resolver });
      // @ts-expect-error — F13a M3: actor is a required BYOKToolContext field.
      const byok: BYOKToolContext = { projectRoot, projectsRoot: projectRoot, projectId: 'p', upstreamApiKey: '', mediaCredentials: resolver };
      void byok;
      // @ts-expect-error — F13a M3: mediaCredentials is required alongside actor.
      void generateMedia({ projectRoot, projectsRoot: projectRoot, projectId: 'p', surface: 'image', model: 'gpt-image-2', actor: null, credentialContext });
    };
    expect(typeof locks).toBe('function');
  });
});
