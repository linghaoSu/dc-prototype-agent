import { mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROVIDER_AGENT_HOME_PLACEHOLDER } from '@open-design/contracts';

import { createCopilotSessions } from '../../src/services/providers/copilot/sessions.js';
import { isBlockedAddress, normalizeCustomEndpoint } from '../../src/services/providers/custom.js';
import { createModelMappingStore, effectiveMapping, mappingResponse } from '../../src/services/providers/model-mapping.js';
import { createProxyTokenRegistry } from '../../src/services/providers/proxy.js';
import { createProviderRuntime, materializeProviderHandle } from '../../src/services/providers/runtime.js';
import { createMemorySecretStore } from '../../src/services/providers/secret-store.js';
import { startMockCopilot, type MockCopilotServer } from './mock-copilot.js';

let mock: MockCopilotServer;
const now = () => 1_800_000_000_000;

/** Rewrites the fake public gateway host to the local mock; DNS answers a public address. */
const gatewayFetch: typeof fetch = (input, init) => fetch(String(input).replace('https://gw.example', mock.url), init);
const publicLookup = async () => ['93.184.216.34'];

function setup(proxyBase: string | null = 'http://127.0.0.1:41234') {
  const secrets = createMemorySecretStore(now);
  const sessions = createCopilotSessions({ secrets, now, endpoints: { github: mock.url, githubApi: mock.url, copilotApi: mock.url } });
  const tokens = createProxyTokenRegistry({ now });
  const runtime = createProviderRuntime({ secrets, sessions, tokens, proxyBaseUrl: () => proxyBase, fetch: gatewayFetch, lookup: publicLookup });
  return { secrets, sessions, tokens, runtime };
}

beforeEach(async () => {
  mock = await startMockCopilot(now);
});
afterEach(async () => {
  await mock.close();
});

describe('ProviderRuntime.prepare — copilot', () => {
  it('Claude: proxy base, one-time token and the four model slots; release revokes', async () => {
    const { secrets, tokens, runtime } = setup();
    const secretRef = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    const handle = await runtime.prepare({ runId: 'run-1', agent: 'claude', credential: { id: 'cred-1', kind: 'copilot', secretRef }, modelMapping: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-4.5' } });
    expect(handle.files).toBeUndefined();
    expect(handle.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:41234',
      ANTHROPIC_MODEL: 'claude-sonnet-4.5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-4.5',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4.5',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4.5',
    });
    const token = handle.env.ANTHROPIC_AUTH_TOKEN!;
    expect(token).toMatch(/^odp_/u);
    expect(JSON.stringify(handle.env)).not.toContain('cop_bearer');
    expect(JSON.stringify(handle.env)).not.toContain('gho_x');
    expect(tokens.resolve(token)).toEqual({ runId: 'run-1', credentialId: 'cred-1', secretRef });
    await handle.release();
    await handle.release();
    expect(tokens.resolve(token)).toBeUndefined();
  });

  it('Codex: provider CODEX_HOME with a Responses config.toml and the token in an env key', async () => {
    const { secrets, runtime } = setup();
    const secretRef = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    const handle = await runtime.prepare({ runId: 'run-2', agent: 'codex', credential: { id: 'cred-1', kind: 'copilot', secretRef } });
    expect(handle.env.CODEX_HOME).toMatch(new RegExp(`^${PROVIDER_AGENT_HOME_PLACEHOLDER.replace(/[{}]/gu, '\\$&')}/od-providers/[0-9a-f]{16}$`, 'u'));
    expect(handle.env.OD_PROVIDER_API_KEY).toMatch(/^odp_/u);
    const config = handle.files![0]!;
    expect(config.path).toMatch(/^od-providers\/[0-9a-f]{16}\/config\.toml$/u);
    expect(config.content).toContain('model_provider = "od_copilot"');
    expect(config.content).toContain('model = "gpt-5"');
    expect(config.content).toContain('base_url = "http://127.0.0.1:41234"');
    expect(config.content).toContain('env_key = "OD_PROVIDER_API_KEY"');
    expect(config.content).toContain('wire_api = "responses"');
    expect(config.content).not.toContain('odp_');

    const home = await mkdtemp(path.join(os.tmpdir(), 'od-codex-home-'));
    const owned: string[] = [];
    const env = await materializeProviderHandle(handle, { agentHome: home, ownFile: async (p) => { owned.push(p); } });
    expect(env.CODEX_HOME).toBe(path.join(home, config.path.replace('/config.toml', '')));
    const written = path.join(home, config.path);
    expect(await readFile(written, 'utf8')).toBe(config.content);
    expect((await stat(written)).mode & 0o777).toBe(0o600);
    expect(owned).toContain(written);
    await expect(materializeProviderHandle({ env: {}, files: [{ path: '../escape', content: 'x' }] }, { agentHome: home })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('refuses a slot missing from the catalog, or served on the wrong endpoint, naming it', async () => {
    const { secrets, runtime } = setup();
    const secretRef = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    await expect(runtime.prepare({ runId: 'r', agent: 'claude', credential: { id: 'c', kind: 'copilot', secretRef }, modelMapping: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-9' } }))
      .rejects.toMatchObject({ code: 'PROVIDER_MODEL_UNAVAILABLE', message: expect.stringContaining('ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-9') });
    await expect(runtime.prepare({ runId: 'r', agent: 'codex', credential: { id: 'c', kind: 'copilot', secretRef }, modelMapping: { model: 'claude-haiku-4.5' } }))
      .rejects.toMatchObject({ code: 'PROVIDER_MODEL_UNAVAILABLE', message: expect.stringContaining('/responses') });
    await expect(runtime.checkMapping({ id: 'c', kind: 'copilot', secretRef }, 'claude', { ANTHROPIC_MODEL: 'gpt-5' }))
      .rejects.toMatchObject({ code: 'PROVIDER_MODEL_UNAVAILABLE' });
  });

  it('keeps the compatible launch when the catalog is unreachable, but not when auth fails', async () => {
    const { secrets, runtime } = setup();
    const secretRef = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    mock.state.modelsStatus = 503;
    await expect(runtime.prepare({ runId: 'r', agent: 'claude', credential: { id: 'c', kind: 'copilot', secretRef } })).resolves.toBeTruthy();
    mock.state.tokenStatus = 401;
    const fresh = setup();
    const ref2 = await fresh.secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_y' });
    await expect(fresh.runtime.prepare({ runId: 'r', agent: 'claude', credential: { id: 'c', kind: 'copilot', secretRef: ref2 } })).rejects.toMatchObject({ code: 'PROVIDER_AUTH_FAILED' });
  });

  it('fails closed when the proxy is not running', async () => {
    const { secrets, runtime } = setup(null);
    const secretRef = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    await expect(runtime.prepare({ runId: 'r', agent: 'claude', credential: { id: 'c', kind: 'copilot', secretRef } })).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE' });
  });
});

describe('ProviderRuntime — custom', () => {
  it('Claude: direct base without /v1, API key, required main model fills empty slots', async () => {
    const { runtime } = setup();
    const { secretRef, catalog } = await runtime.saveCustom('u1', { method: 'anthropic-messages', endpoint: 'https://gw.example/anthropic/v1/', apiKey: 'sk-ant-1' });
    expect(catalog.models.map((m) => m.id)).toContain('claude-sonnet-4.5');
    const listCall = mock.state.requests.find((r) => r.path === '/anthropic/v1/models')!;
    expect(listCall.headers['x-api-key']).toBe('sk-ant-1');
    expect(listCall.headers['anthropic-version']).toBe('2023-06-01');
    await expect(runtime.prepare({ runId: 'r', agent: 'claude', credential: { id: 'c', kind: 'custom', secretRef } })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const handle = await runtime.prepare({ runId: 'r', agent: 'claude', credential: { id: 'c', kind: 'custom', secretRef }, modelMapping: { ANTHROPIC_MODEL: 'my-model' } });
    expect(handle.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://gw.example/anthropic',
      ANTHROPIC_API_KEY: 'sk-ant-1',
      ANTHROPIC_MODEL: 'my-model',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'my-model',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'my-model',
    });
    expect(handle.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    await expect(runtime.prepare({ runId: 'r', agent: 'codex', credential: { id: 'c', kind: 'custom', secretRef }, modelMapping: { model: 'x' } })).rejects.toMatchObject({ code: 'PROVIDER_UNSUPPORTED' });
  });

  it('Codex: responses gateway config; chat-completions is refused for Codex', async () => {
    const { runtime } = setup();
    const { secretRef } = await runtime.saveCustom(null, { method: 'openai-responses', endpoint: 'https://gw.example/v1', apiKey: 'sk-1' });
    expect(mock.state.requests.find((r) => r.path === '/v1/models')!.headers.authorization).toBe('Bearer sk-1');
    const handle = await runtime.prepare({ runId: 'r', agent: 'codex', credential: { id: 'c', kind: 'custom', secretRef }, modelMapping: { model: 'gpt-5' } });
    expect(handle.env.OD_PROVIDER_API_KEY).toBe('sk-1');
    expect(handle.files![0]!.content).toContain('base_url = "https://gw.example/v1"');
    expect(handle.files![0]!.content).not.toContain('sk-1');
    const chat = await runtime.saveCustom(null, { method: 'openai-chat', endpoint: 'https://gw.example/v1', apiKey: 'sk-1' });
    await expect(runtime.prepare({ runId: 'r', agent: 'codex', credential: { id: 'c', kind: 'custom', secretRef: chat.secretRef }, modelMapping: { model: 'gpt-5' } }))
      .rejects.toMatchObject({ code: 'PROVIDER_UNSUPPORTED', message: expect.stringContaining('Responses') });
  });

  it('verify reads the catalog; a refused key and a bad endpoint fail with a reason', async () => {
    const { runtime, secrets } = setup();
    const { secretRef } = await runtime.saveCustom(null, { method: 'openai-responses', endpoint: 'https://gw.example/v1', apiKey: 'sk-1' });
    expect(await runtime.verify({ id: 'c', kind: 'custom', secretRef })).toMatchObject({ ok: true, models: expect.arrayContaining(['gpt-5']) });
    mock.state.modelsStatus = 401;
    expect(await runtime.verify({ id: 'c', kind: 'custom', secretRef })).toMatchObject({ ok: false, error: expect.stringContaining('API key') });
    const copilotRef = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    mock.state.modelsStatus = 200;
    expect(await runtime.verify({ id: 'c2', kind: 'copilot', secretRef: copilotRef })).toMatchObject({ ok: true });
  });
});

describe('custom endpoint guard', () => {
  it('rejects loopback, link-local, metadata and non-http endpoints', () => {
    for (const bad of ['http://localhost:8080/v1', 'http://127.0.0.1/v1', 'http://[::1]/v1', 'http://169.254.169.254/latest', 'http://[fe80::1]/v1', 'http://0.0.0.0/v1', 'http://[::ffff:127.0.0.1]/v1', 'http://metadata.google.internal/', 'ftp://gw.example/v1', 'https://user:pw@gw.example/v1', 'https://gw.example/v1?x=1', 'http://api.localhost/v1']) {
      expect(() => normalizeCustomEndpoint(bad), bad).toThrow();
    }
    expect(normalizeCustomEndpoint('https://gw.example/v1/')).toBe('https://gw.example/v1');
    expect(isBlockedAddress('10.0.0.1')).toBe(false);
  });

  it('rejects a hostname that resolves to a blocked address', async () => {
    const secrets = createMemorySecretStore(now);
    const runtime = createProviderRuntime({ secrets, sessions: createCopilotSessions({ secrets }), tokens: createProxyTokenRegistry(), proxyBaseUrl: () => null, fetch: gatewayFetch, lookup: async () => ['127.0.0.1'] });
    await expect(runtime.testCustom({ method: 'openai-responses', endpoint: 'https://gw.example/v1', apiKey: 'k' })).rejects.toMatchObject({ code: 'PROVIDER_ENDPOINT_REJECTED' });
    expect(mock.count('/v1/models')).toBe(0);
  });
});

describe('model mapping store', () => {
  it('stores per binding and reports effective/suggested slots', () => {
    const store = createModelMappingStore(new Database(':memory:'), now);
    expect(mappingResponse('b1', 'claude', 'copilot', store.get('b1'))).toMatchObject({ mapping: null, effective: { ANTHROPIC_MODEL: 'claude-sonnet-4.5' } });
    store.put({ bindingId: 'b1', runner: 'claude', mapping: { ANTHROPIC_MODEL: 'claude-opus-4.5' }, updatedBy: 'u1' });
    const view = mappingResponse('b1', 'claude', 'copilot', store.get('b1'));
    expect(view.effective).toMatchObject({ ANTHROPIC_MODEL: 'claude-opus-4.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4.5' });
    expect(view.updatedAt).toBe(now());
    expect(() => effectiveMapping('codex', 'copilot', { bogus: 'x' })).toThrow(/Unknown codex model slot/u);
    expect(() => effectiveMapping('claude', 'copilot', { ANTHROPIC_MODEL: 'a"b' })).toThrow();
  });
});
