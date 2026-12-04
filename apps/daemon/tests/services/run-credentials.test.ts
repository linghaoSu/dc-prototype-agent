// F11c/F11d §11 — `services/run-credentials.ts`: strict and fallback policies,
// every error code, cache/reveal traffic, per-user homes, BYOK profiles, and
// the names-only projection. The fake hub records every call it receives.

import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { HubHttpResult, HubRevealBody, HubSecretsClient } from '../../src/auth/hub-client.js';
import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import type { AppConfigPrefs } from '../../src/app-config.js';
import { spawnEnvForAgent } from '../../src/runtimes/env.js';
import {
  createHubCredentialSource,
  createLocalCredentialSource,
  credentialSourceEventFields,
  FALLBACK_HUB_TIMEOUT_MS,
  RunCredentialError,
  STRICT_HUB_TIMEOUT_MS,
} from '../../src/services/run-credentials.js';
import { __resetUserRuntimeHomesForTests } from '../../src/services/user-runtime-homes.js';

const RUNTIME_KEY = 'odr_' + 'k'.repeat(40);
const SK_HUB = 'sk-hub-value-1234';
const SK_LOCAL = 'sk-local-value-5678';

type Call = { kind: 'settings' | 'reveal'; key: string; body?: HubRevealBody; timeoutMs: number };

function fakeHub(options: {
  secrets?: Record<string, string>;
  settingsStatus?: number;
  revealStatus?: number;
  agentEnv?: Record<string, Record<string, string>>;
  agentModels?: Record<string, Record<string, unknown>>;
  byokProfiles?: unknown[];
  mediaProviders?: Record<string, unknown>;
  network?: boolean;
} = {}): HubSecretsClient & { calls: Call[]; secrets: Record<string, string> } {
  const calls: Call[] = [];
  const secrets = { ...(options.secrets ?? {}) };
  const client = {
    calls,
    secrets,
    async settings(key: string, timeoutMs: number): Promise<HubHttpResult> {
      calls.push({ kind: 'settings', key, timeoutMs });
      if (options.network) return { status: 0, error: 'network' };
      if (options.settingsStatus) return { status: options.settingsStatus, body: { error: 'x' } };
      return {
        status: 200,
        body: {
          settings: {
            schemaVersion: 1,
            agentEnv: options.agentEnv ?? {},
            agentModels: options.agentModels ?? {},
            byokProfiles: options.byokProfiles ?? [],
            ...(options.mediaProviders ? { mediaProviders: options.mediaProviders } : {}),
          },
          revision: 1,
          updatedAt: null,
          secrets: Object.entries(secrets).map(([name, value]) => ({ name, tail: value.slice(-4) })),
          catalog: { fixed: [], prefixes: [], idPattern: '^[a-z0-9-]{1,32}$' },
        },
      };
    },
    async reveal(key: string, body: HubRevealBody, timeoutMs: number): Promise<HubHttpResult> {
      calls.push({ kind: 'reveal', key, body, timeoutMs });
      if (options.revealStatus) return { status: options.revealStatus, body: { error: 'x' } };
      const values: Record<string, string> = {};
      const unavailable: string[] = [];
      const reasons: Record<string, string> = {};
      for (const name of body.names) {
        if (secrets[name]) values[name] = secrets[name]!;
        else {
          unavailable.push(name);
          reasons[name] = 'not_set';
        }
      }
      return { status: 200, body: { values, unavailable, reasons } };
    },
  };
  return client;
}

function actor(overrides: Partial<Parameters<typeof sealRunActor>[0]> = {}): RunActor {
  return sealRunActor({
    hubUserId: 'user-a',
    hubUrl: 'https://hub.example',
    username: 'a@example.test',
    origin: 'principal',
    runtimeKey: RUNTIME_KEY,
    ...overrides,
  });
}

let dataDir: string;
let appConfig: AppConfigPrefs;
const readAppConfig = async () => appConfig;

beforeEach(() => {
  __resetUserRuntimeHomesForTests();
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'od-run-creds-'));
  appConfig = {
    agentCliEnv: {
      claude: {
        ANTHROPIC_API_KEY: SK_LOCAL,
        ANTHROPIC_BASE_URL: 'https://local-base.example',
        CLAUDE_BIN: '/usr/bin/claude',
        CLAUDE_CONFIG_DIR: '/shared/claude',
      },
    },
    agentModels: { claude: { model: 'local-model' } },
  };
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function strict(hub: HubSecretsClient, extra: Partial<Parameters<typeof createHubCredentialSource>[0]> = {}) {
  const local = createLocalCredentialSource({ readAppConfig, dataDir });
  return createHubCredentialSource({ policy: 'strict', hub, local, dataDir, daemonInstanceId: 'daemon-1', ...extra });
}
function fallback(hub: HubSecretsClient, extra: Partial<Parameters<typeof createHubCredentialSource>[0]> = {}) {
  const local = createLocalCredentialSource({ readAppConfig, dataDir });
  return createHubCredentialSource({ policy: 'fallback', hub, local, dataDir, daemonInstanceId: 'daemon-1', warn: () => {}, ...extra });
}

const ctx = { runId: 'run-1', purpose: 'run' as const };

describe('strict policy', () => {

  it('strips the app-config credential and never falls back to it', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } });
    const r = await strict(hub).resolve(actor(), 'claude', ctx);
    expect(JSON.stringify(r)).not.toContain(SK_LOCAL);
    expect(r.agentCliEnv.ANTHROPIC_API_KEY).not.toBe(SK_LOCAL);
  });

  it('hub base URL from settings overrides the app-config base URL', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB }, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://hub-base.example' } } });
    const r = await strict(hub).resolve(actor(), 'claude', ctx);
    expect(r.agentCliEnv.ANTHROPIC_BASE_URL).toBe('https://hub-base.example');
  });

  it('hub 503 → HUB_UNAVAILABLE, retryable, no local value', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB }, settingsStatus: 503 });
    const err = await strict(hub).resolve(actor(), 'claude', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(RunCredentialError);
    expect(err.code).toBe('HUB_UNAVAILABLE');
    expect(err.retryable).toBe(true);
    expect(err.runErrorCode).toBe('HUB_UNAVAILABLE');
  });

  it('reveal 503 → HUB_UNAVAILABLE', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB }, revealStatus: 503 });
    const err = await strict(hub).resolve(actor(), 'claude', ctx).catch((e) => e);
    expect(err.code).toBe('HUB_UNAVAILABLE');
  });

  it('network failure → HUB_UNAVAILABLE', async () => {
    const hub = fakeHub({ network: true });
    const err = await strict(hub).resolve(actor(), 'claude', ctx).catch((e) => e);
    expect(err.code).toBe('HUB_UNAVAILABLE');
  });

  it('hub 401 → RUNTIME_KEY_REJECTED (settings) and 403 (reveal)', async () => {
    const err = await strict(fakeHub({ settingsStatus: 401 })).resolve(actor(), 'claude', ctx).catch((e) => e);
    expect(err.code).toBe('RUNTIME_KEY_REJECTED');
    expect(err.retryable).toBe(false);
    const err2 = await strict(fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB }, revealStatus: 403 })).resolve(actor(), 'claude', ctx).catch((e) => e);
    expect(err2.code).toBe('RUNTIME_KEY_REJECTED');
  });

  it('not_set → SECRET_MISSING names [primary], runErrorCode SECRET_MISSING:ANTHROPIC_API_KEY', async () => {
    const err = await strict(fakeHub({})).resolve(actor(), 'claude', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(RunCredentialError);
    expect(err.code).toBe('SECRET_MISSING');
    expect(err.names).toEqual(['ANTHROPIC_API_KEY']);
    expect(err.runErrorCode).toBe('SECRET_MISSING:ANTHROPIC_API_KEY');
    const codex = await strict(fakeHub({})).resolve(actor(), 'codex', ctx).catch((e) => e);
    expect(codex.runErrorCode).toBe('SECRET_MISSING:CODEX_API_KEY');
  });

  it('only ANTHROPIC_AUTH_TOKEN set satisfies the any-of set', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_AUTH_TOKEN: 'tok-1234-5678' } });
    const r = await strict(hub).resolve(actor(), 'claude', ctx);
    expect(r.agentCliEnv.ANTHROPIC_AUTH_TOKEN).toBe('tok-1234-5678');
    expect(r.agentCliEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(r.hubNames).toEqual(['ANTHROPIC_AUTH_TOKEN']);
    // Names the user never set are not asked for, so `unavailable` only lists
    // names the hub had a row for and could not reveal.
    expect(r.unavailable).toEqual([]);
  });

  it('actor null → RUN_ACTOR_REQUIRED, no hub call', async () => {
    const hub = fakeHub({});
    const err = await strict(hub).resolve(null, 'claude', ctx).catch((e) => e);
    expect(err.code).toBe('RUN_ACTOR_REQUIRED');
    expect(hub.calls).toHaveLength(0);
  });

  it('hubUserId ../x is refused before any mkdir', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } });
    const err = await strict(hub).resolve(actor({ hubUserId: '../x' }), 'claude', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(RunCredentialError);
    expect(err.code).toBe('RUN_ACTOR_REQUIRED');
    expect(existsSync(path.join(dataDir, 'users'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'x'))).toBe(false);
  });

  it('settings cached 60 s (1 GET for N resolves), reveal never cached (N POSTs)', async () => {
    let t = 1_000_000;
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } });
    const source = strict(hub, { now: () => t });
    for (let i = 0; i < 3; i += 1) await source.resolve(actor(), 'claude', ctx);
    expect(hub.calls.filter((c) => c.kind === 'settings')).toHaveLength(1);
    expect(hub.calls.filter((c) => c.kind === 'reveal')).toHaveLength(3);
    t += 60_001;
    await source.resolve(actor(), 'claude', ctx);
    expect(hub.calls.filter((c) => c.kind === 'settings')).toHaveLength(2);
    source.forgetUser('user-a');
    await source.resolve(actor(), 'claude', ctx);
    expect(hub.calls.filter((c) => c.kind === 'settings')).toHaveLength(3);
  });

  it('reveal skipped when the name is not in secrets[]', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_AUTH_TOKEN: 'tok-1234-5678' } });
    await strict(hub).resolve(actor(), 'claude', ctx);
    const reveals = hub.calls.filter((c) => c.kind === 'reveal');
    expect(reveals).toHaveLength(1);
    expect(reveals[0]!.body!.names).toEqual(['ANTHROPIC_AUTH_TOKEN']);
  });

  it('reveal body carries daemonInstanceId, runId, agentId, purpose.kind and the actor runtime key; strict timeout is 5 s', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } });
    await strict(hub).resolve(actor(), 'claude', { runId: 'run-42', purpose: 'routine' });
    const reveal = hub.calls.find((c) => c.kind === 'reveal')!;
    expect(reveal.key).toBe(RUNTIME_KEY);
    expect(reveal.body!.purpose).toEqual({ kind: 'routine', daemonInstanceId: 'daemon-1', runId: 'run-42', agentId: 'claude' });
    expect(reveal.timeoutMs).toBe(STRICT_HUB_TIMEOUT_MS);
    expect(hub.calls.find((c) => c.kind === 'settings')!.timeoutMs).toBe(5_000);
  });

  it('credentialSourceEventFields and the resolution projection contain no value', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } });
    const r = await strict(hub).resolve(actor(), 'claude', ctx);
    const fields = credentialSourceEventFields(r);
    const serialized = JSON.stringify(fields);
    expect(serialized).not.toContain(SK_HUB);
    expect(serialized).not.toContain(SK_LOCAL);
    expect(serialized).not.toContain(RUNTIME_KEY);
    expect(fields).toEqual({
      source: 'hub', hubNames: ['ANTHROPIC_API_KEY'], localNames: [], unavailable: [], origin: { ANTHROPIC_API_KEY: 'hub' }, hub_reachable: true,
    });
  });

  it('strict agentModels come from hub settings only', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB }, agentModels: { claude: { model: 'hub-model' } } });
    const r = await strict(hub).resolve(actor(), 'claude', ctx);
    expect(r.agentModels).toEqual({ claude: { model: 'hub-model' } });
    const r2 = await strict(fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } })).resolve(actor(), 'claude', ctx);
    expect(r2.agentModels).toEqual({});
  });

  it('revealOne follows strict semantics', async () => {
    const hub = fakeHub({ secrets: { 'MEDIA_API_KEY:img': 'media-1234-5678' } });
    const source = strict(hub);
    expect(await source.revealOne(actor(), 'MEDIA_API_KEY:img', { purpose: 'media' })).toBe('media-1234-5678');
    expect(await source.revealOne(actor(), 'MEDIA_API_KEY:none', { purpose: 'media' })).toBeNull();
    const err = await source.revealOne(null, 'MEDIA_API_KEY:img', { purpose: 'media' }).catch((e) => e);
    expect(err.code).toBe('RUN_ACTOR_REQUIRED');
    expect(await fallback(fakeHub({})).revealOne(actor(), 'X', { purpose: 'media' })).toBeNull();
  });
});

describe('fallback policy', () => {
  it('hub value overrides local; localFallbackAvailable populated; timeout 2 s; no homes', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } });
    const r = await fallback(hub).resolve(actor({ origin: 'local-implicit' }), 'claude', ctx);
    expect(r.agentCliEnv.ANTHROPIC_API_KEY).toBe(SK_HUB);
    expect(r.source).toBe('hub');
    expect(r.origin).toEqual({ ANTHROPIC_API_KEY: 'hub' });
    expect([...r.localFallbackAvailable]).toEqual(['ANTHROPIC_API_KEY']);
    expect(r.homes).toBeUndefined();
    expect(r.agentCliEnv.CLAUDE_CONFIG_DIR).toBe('/shared/claude');
    expect(hub.calls.every((c) => c.timeoutMs === FALLBACK_HUB_TIMEOUT_MS)).toBe(true);
    expect(r.hubReachable).toBe(true);
  });

  it('not_set → local value, localNames includes the name, source local', async () => {
    const r = await fallback(fakeHub({})).resolve(actor(), 'claude', ctx);
    expect(r.agentCliEnv.ANTHROPIC_API_KEY).toBe(SK_LOCAL);
    expect(r.localNames).toEqual(['ANTHROPIC_API_KEY']);
    expect(r.hubNames).toEqual([]);
    expect(r.source).toBe('local');
    expect(r.fallbackReason).toBeUndefined();
  });

  it('hub 503 → all local + hub_unavailable; never throws', async () => {
    const r = await fallback(fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB }, settingsStatus: 503 })).resolve(actor(), 'claude', ctx);
    expect(r.agentCliEnv.ANTHROPIC_API_KEY).toBe(SK_LOCAL);
    expect(r.fallbackReason).toBe('hub_unavailable');
    expect(r.hubReachable).toBe(false);
    expect(r.source).toBe('local');
    const r2 = await fallback(fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB }, revealStatus: 500 })).resolve(actor(), 'claude', ctx);
    expect(r2.agentCliEnv.ANTHROPIC_API_KEY).toBe(SK_LOCAL);
    expect(r2.fallbackReason).toBe('hub_unavailable');
  });

  it('hub 401 → all local + hub_auth_rejected', async () => {
    const r = await fallback(fakeHub({ settingsStatus: 401 })).resolve(actor(), 'claude', ctx);
    expect(r.agentCliEnv.ANTHROPIC_API_KEY).toBe(SK_LOCAL);
    expect(r.fallbackReason).toBe('hub_auth_rejected');
  });

  it('forceLocalNames takes the local value and skips the reveal for that name', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } });
    const r = await fallback(hub).resolve(actor(), 'claude', { ...ctx, forceLocalNames: ['ANTHROPIC_API_KEY'] });
    expect(r.agentCliEnv.ANTHROPIC_API_KEY).toBe(SK_LOCAL);
    expect(r.origin.ANTHROPIC_API_KEY).toBe('local');
    expect(hub.calls.filter((c) => c.kind === 'reveal')).toHaveLength(0);
  });

  it('hub+local when one name is hub and another local', async () => {
    appConfig.agentCliEnv!.codex = { CODEX_API_KEY: 'codex-local-1234', OPENAI_API_KEY: 'openai-local-1234' };
    const hub = fakeHub({ secrets: { CODEX_API_KEY: 'codex-hub-1234' } });
    const r = await fallback(hub).resolve(actor(), 'codex', ctx);
    expect(r.source).toBe('hub+local');
    expect(r.origin).toEqual({ CODEX_API_KEY: 'hub', OPENAI_API_KEY: 'local' });
  });

  it('actor null → local resolution (byte-identical env)', async () => {
    const hub = fakeHub({ secrets: { ANTHROPIC_API_KEY: SK_HUB } });
    const r = await fallback(hub).resolve(null, 'claude', ctx);
    expect(r.agentCliEnv).toEqual(appConfig.agentCliEnv!.claude);
    expect(hub.calls).toHaveLength(0);
    expect(r.hubReachable).toBeNull();
  });

  it('fallback agentModels merge per agent (hub wins, app-config elsewhere)', async () => {
    appConfig.agentModels = { claude: { model: 'local-model' }, codex: { model: 'codex-local' } };
    const r = await fallback(fakeHub({ agentModels: { claude: { model: 'hub-model' } } })).resolve(actor(), 'claude', ctx);
    expect(r.agentModels).toEqual({ claude: { model: 'hub-model' }, codex: { model: 'codex-local' } });
  });
});

describe('resolveByok', () => {
  const profiles = [
    { id: 'work', label: 'Work', protocol: 'anthropic', baseUrl: 'https://byok.example/v1', model: 'claude-x', requiresApiKey: true },
    { id: 'free', label: 'Free', protocol: 'openai-responses', baseUrl: 'https://free.example', model: 'gpt-x', requiresApiKey: false },
    { id: 'odd', label: 'Odd', protocol: 'bedrock', baseUrl: 'https://odd.example', model: 'm', requiresApiKey: true },
  ];

  it('happy: profile fields from settings, key from reveal BYOK_API_KEY:<id>', async () => {
    const hub = fakeHub({ byokProfiles: profiles, secrets: { 'BYOK_API_KEY:work': 'byok-1234-5678' } });
    const cfg = await strict(hub).resolveByok(actor(), 'work', ctx);
    expect(cfg).toEqual({ protocol: 'anthropic', apiKey: 'byok-1234-5678', baseUrl: 'https://byok.example/v1', requiresApiKey: true, model: 'claude-x' });
    const reveal = hub.calls.find((c) => c.kind === 'reveal')!;
    expect(reveal.body!.names).toEqual(['BYOK_API_KEY:work']);
    expect(reveal.body!.purpose.runId).toBe('run-1');
  });

  it('unknown profile → BYOK_PROFILE_UNKNOWN', async () => {
    const err = await strict(fakeHub({ byokProfiles: profiles })).resolveByok(actor(), 'nope', ctx).catch((e) => e);
    expect(err.code).toBe('BYOK_PROFILE_UNKNOWN');
  });

  it('missing key → SECRET_MISSING:BYOK_API_KEY:<id>', async () => {
    const err = await strict(fakeHub({ byokProfiles: profiles })).resolveByok(actor(), 'work', ctx).catch((e) => e);
    expect(err.runErrorCode).toBe('SECRET_MISSING:BYOK_API_KEY:work');
  });

  it('requiresApiKey:false succeeds without a key and maps openai-responses → openai', async () => {
    const cfg = await strict(fakeHub({ byokProfiles: profiles })).resolveByok(actor(), 'free', ctx);
    expect(cfg.protocol).toBe('openai');
    expect(cfg.apiKey).toBe('');
    expect(cfg.requiresApiKey).toBe(false);
  });

  it('unmapped protocol → BYOK_PROFILE_UNKNOWN; hub down → HUB_UNAVAILABLE; null actor → RUN_ACTOR_REQUIRED', async () => {
    expect((await strict(fakeHub({ byokProfiles: profiles })).resolveByok(actor(), 'odd', ctx).catch((e) => e)).code).toBe('BYOK_PROFILE_UNKNOWN');
    expect((await strict(fakeHub({ settingsStatus: 503 })).resolveByok(actor(), 'work', ctx).catch((e) => e)).code).toBe('HUB_UNAVAILABLE');
    expect((await strict(fakeHub({})).resolveByok(null, 'work', ctx).catch((e) => e)).code).toBe('RUN_ACTOR_REQUIRED');
    expect((await createLocalCredentialSource({ readAppConfig, dataDir }).resolveByok(null, 'work', ctx).catch((e) => e)).code).toBe('BYOK_PROFILE_UNKNOWN');
  });
});

describe('F13a — settingsNamesFor + revealOne fallback semantics (D2)', () => {
  const mediaCtx = { runId: 'run-m', purpose: 'media' as const, agentId: 'media:generate' };

  it('fallback: hub has MEDIA_API_KEY:img → value, exactly 1 settings GET + 1 reveal, purpose.agentId = ctx.agentId', async () => {
    const hub = fakeHub({ secrets: { 'MEDIA_API_KEY:img': 'media-1234-5678' } });
    const source = fallback(hub);
    expect(await source.revealOne(actor({ origin: 'local-implicit' }), 'MEDIA_API_KEY:img', mediaCtx)).toBe('media-1234-5678');
    expect(hub.calls.filter((c) => c.kind === 'settings')).toHaveLength(1);
    const reveals = hub.calls.filter((c) => c.kind === 'reveal');
    expect(reveals).toHaveLength(1);
    expect(reveals[0]!.body!.purpose.kind).toBe('media');
    expect(reveals[0]!.body!.purpose.runId).toBe('run-m');
    expect(reveals[0]!.body!.purpose.agentId).toBe('media:generate');
    expect(reveals[0]!.body!.names).toEqual(['MEDIA_API_KEY:img']);
  });

  it('fallback: hub lacks the name → null, zero reveals', async () => {
    const hub = fakeHub({ secrets: {} });
    expect(await fallback(hub).revealOne(actor({ origin: 'local-implicit' }), 'MEDIA_API_KEY:img', mediaCtx)).toBeNull();
    expect(hub.calls.filter((c) => c.kind === 'reveal')).toHaveLength(0);
  });

  it('fallback: reveal 503 → null, no throw, one throttled warn', async () => {
    const warns: string[] = [];
    const hub = fakeHub({ secrets: { 'MEDIA_API_KEY:img': 'media-1234-5678' }, revealStatus: 503 });
    const source = fallback(hub, { warn: (m) => warns.push(m) });
    expect(await source.revealOne(actor({ origin: 'local-implicit' }), 'MEDIA_API_KEY:img', mediaCtx)).toBeNull();
    expect(await source.revealOne(actor({ origin: 'local-implicit' }), 'MEDIA_API_KEY:img', mediaCtx)).toBeNull();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('MEDIA_API_KEY:img');
    expect(warns[0]).not.toContain('media-1234-5678');
  });

  it('fallback: settings 401 → null, no throw', async () => {
    const hub = fakeHub({ settingsStatus: 401 });
    expect(await fallback(hub).revealOne(actor({ origin: 'local-implicit' }), 'MEDIA_API_KEY:img', mediaCtx)).toBeNull();
  });

  it('strict revealOne unchanged: value / null for absent name / RUN_ACTOR_REQUIRED / HUB_UNAVAILABLE', async () => {
    const hub = fakeHub({ secrets: { 'MEDIA_API_KEY:img': 'media-1234-5678' } });
    const source = strict(hub);
    expect(await source.revealOne(actor(), 'MEDIA_API_KEY:img', mediaCtx)).toBe('media-1234-5678');
    expect(await source.revealOne(actor(), 'MEDIA_API_KEY:none', mediaCtx)).toBeNull();
    expect((await source.revealOne(null, 'MEDIA_API_KEY:img', mediaCtx).catch((e) => e)).code).toBe('RUN_ACTOR_REQUIRED');
    expect((await strict(fakeHub({ settingsStatus: 503 })).revealOne(actor(), 'MEDIA_API_KEY:img', mediaCtx).catch((e) => e)).code).toBe('HUB_UNAVAILABLE');
    expect((await strict(fakeHub({ secrets: { 'MEDIA_API_KEY:img': 'x' }, revealStatus: 503 })).revealOne(actor(), 'MEDIA_API_KEY:img', mediaCtx).catch((e) => e)).code).toBe('HUB_UNAVAILABLE');
  });

  it('settingsNamesFor carries names, tails and mediaProviders (only {baseUrl, model} strings)', async () => {
    const hub = fakeHub({
      secrets: { 'MEDIA_API_KEY:openai': 'sk-openai-1234' },
      mediaProviders: {
        openai: { baseUrl: 'https://gw.example/v1', model: 'gpt-image-2', apiKey: 'sk-must-drop', extra: 1 },
        tavily: { baseUrl: 42 },
        bad: 'string',
      },
    });
    const s = await strict(hub).settingsNamesFor(actor());
    expect(s.kind).toBe('ok');
    if (s.kind !== 'ok') return;
    expect(s.secretNames.has('MEDIA_API_KEY:openai')).toBe(true);
    expect(s.secretTails['MEDIA_API_KEY:openai']).toBe('1234');
    expect(s.mediaProviders).toEqual({ openai: { baseUrl: 'https://gw.example/v1', model: 'gpt-image-2' }, tavily: {} });
    expect(JSON.stringify(s)).not.toContain('sk-must-drop');
    expect(s.fromCache).toBe(false);
    const again = await strict(hub).settingsNamesFor(actor());
    expect(again.kind).toBe('ok');
  });

  it('settingsNamesFor: unavailable / rejected / null actor / local source', async () => {
    expect((await strict(fakeHub({ settingsStatus: 503 })).settingsNamesFor(actor())).kind).toBe('unavailable');
    expect((await strict(fakeHub({ settingsStatus: 401 })).settingsNamesFor(actor())).kind).toBe('rejected');
    expect((await strict(fakeHub({})).settingsNamesFor(null)).kind).toBe('none');
    expect((await createLocalCredentialSource({ readAppConfig, dataDir }).settingsNamesFor(actor())).kind).toBe('none');
  });
});
