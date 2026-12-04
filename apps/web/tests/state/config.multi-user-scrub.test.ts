// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG, loadConfig, saveConfig, scrubRetiredMultiUserFields, setConfigDeploymentMode } from '../../src/state/config';

afterEach(() => {
  setConfigDeploymentMode('local');
  localStorage.clear();
});

const nested = {
  ...DEFAULT_CONFIG,
  apiKey: '',
  apiProtocolConfigs: { anthropic: { apiKey: 'sk-per-protocol', baseUrl: '', model: 'm' } },
  byokProviderConfigDrafts: { 'anthropic:x': { apiConfig: { apiKey: 'sk-per-draft', baseUrl: '', model: 'm' } } },
};

describe('F12b · apiKey is retired in multi-user only', () => {
  it('local keeps apiKey', () => {
    setConfigDeploymentMode('local');
    saveConfig({ ...DEFAULT_CONFIG, apiKey: 'sk-local' });
    expect(JSON.parse(localStorage.getItem('open-design:config')!).apiKey).toBe('sk-local');
  });
  it('multi-user never persists apiKey', () => {
    setConfigDeploymentMode('multi-user');
    saveConfig({ ...DEFAULT_CONFIG, apiKey: 'sk-should-not-persist' });
    const raw = Object.keys(localStorage).map((k) => localStorage.getItem(k)).join('\n');
    expect(raw).not.toContain('sk-should-not-persist');
    expect(scrubRetiredMultiUserFields({ apiKey: 'x' }).apiKey).toBe('');
  });
  it('multi-user scrubs per-protocol and draft apiKeys on save', () => {
    setConfigDeploymentMode('multi-user');
    saveConfig(nested);
    const raw = Object.keys(localStorage).map((k) => localStorage.getItem(k)).join('\n');
    expect(raw).not.toContain('sk-per-protocol');
    expect(raw).not.toContain('sk-per-draft');
    // Structure survives; only the secret is blanked.
    const stored = JSON.parse(localStorage.getItem('open-design:config')!);
    expect(stored.apiProtocolConfigs.anthropic.model).toBe('m');
    expect(stored.byokProviderConfigDrafts['anthropic:x'].apiConfig.model).toBe('m');
  });
  it('multi-user scrubs a carried-over localStorage payload on load', () => {
    setConfigDeploymentMode('local');
    saveConfig({ ...nested, apiKey: 'sk-top' });
    setConfigDeploymentMode('multi-user');
    const loaded = loadConfig();
    expect(loaded.apiKey).toBe('');
    expect(loaded.apiProtocolConfigs?.anthropic?.apiKey).toBe('');
    expect(loaded.byokProviderConfigDrafts?.['anthropic:x']?.apiConfig.apiKey).toBe('');
  });
  it('local mode leaves nested keys intact', () => {
    setConfigDeploymentMode('local');
    expect(scrubRetiredMultiUserFields(nested)).toBe(nested);
  });
});

// F13a §6.4 — media provider save on a multi-user daemon: never a plaintext
// `apiKey` in the PUT body; a daemon `400 USE_USER_SETTINGS` surfaces as a
// typed error naming the hub secret instead of the generic "save failed".
import { vi } from 'vitest';
import { MediaKeyUseAccountError, stripMediaProviderApiKeys, syncMediaProvidersToDaemon } from '../../src/state/config';

describe('F13a · syncMediaProvidersToDaemon on a multi-user daemon', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('strips apiKey / preserveApiKey from the payload; baseUrl and model still travel', async () => {
    setConfigDeploymentMode('multi-user');
    const calls: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => { calls.push(JSON.parse(String(init?.body))); return new Response('{}', { status: 200 }); }));
    await syncMediaProvidersToDaemon({ openai: { apiKey: 'sk-plaintext', baseUrl: 'https://gw.example/v1', model: 'gpt-image-1' } }, { force: true, throwOnError: true });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0])).not.toContain('sk-plaintext');
    expect(calls[0]).toMatchObject({ providers: { openai: { baseUrl: 'https://gw.example/v1', model: 'gpt-image-1' } } });
    expect(stripMediaProviderApiKeys({ providers: { a: { apiKey: 'x' }, b: { apiKey: 'y', baseUrl: 'u' } }, force: false })).toEqual({ providers: { b: { baseUrl: 'u' } }, force: false });
  });

  it('local mode keeps sending apiKey (byte-identical to today)', async () => {
    setConfigDeploymentMode('local');
    const calls: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => { calls.push(JSON.parse(String(init?.body))); return new Response('{}', { status: 200 }); }));
    await syncMediaProvidersToDaemon({ openai: { apiKey: 'sk-local', baseUrl: '' } }, { force: true, throwOnError: true });
    expect(calls[0]).toMatchObject({ providers: { openai: { apiKey: 'sk-local' } } });
  });

  it('400 USE_USER_SETTINGS → MediaKeyUseAccountError with providerId + secretName (even without throwOnError)', async () => {
    setConfigDeploymentMode('local');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'USE_USER_SETTINGS', message: 'x', details: { providerId: 'openai', secretName: 'MEDIA_API_KEY:openai' } } }), { status: 400 })));
    const err = await syncMediaProvidersToDaemon({ openai: { apiKey: 'sk-x', baseUrl: '' } }, { force: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MediaKeyUseAccountError);
    expect((err as MediaKeyUseAccountError).providerId).toBe('openai');
    expect((err as MediaKeyUseAccountError).secretName).toBe('MEDIA_API_KEY:openai');
  });
});
