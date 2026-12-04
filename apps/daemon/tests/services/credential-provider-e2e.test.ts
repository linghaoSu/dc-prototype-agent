// P1 ⇄ P2 end to end at the run seam: a multi-user (strict) run whose project
// binding routes to a copilot / custom-provider credential goes through the
// real P2 runtime (mock GitHub/Copilot), and the child env holds ONLY the
// proxy / gateway URL, the one-time token or gateway key and the mapped model
// slots — never a native key (not the actor's own hub secret, not app-config).
// Releasing the run revokes the one-time token and empties the vault.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { HubCredentialsApi, HubHttpResult, HubSecretsClient } from '../../src/auth/hub-client.js';
import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import type { AppConfigPrefs } from '../../src/app-config.js';
import { createCredentialRouter } from '../../src/services/credentials/router.js';
import { createRoutedProviderSecretStore } from '../../src/services/credentials/provider-secrets.js';
import { createCredentialSecretVault } from '../../src/services/credentials/secret-vault.js';
import { createCopilotSessions } from '../../src/services/providers/copilot/sessions.js';
import { createProxyTokenRegistry } from '../../src/services/providers/proxy.js';
import { createProviderRuntime } from '../../src/services/providers/runtime.js';
import { createHubCredentialSource, createLocalCredentialSource } from '../../src/services/run-credentials.js';
import { __resetUserRuntimeHomesForTests, userRuntimeHomes } from '../../src/services/user-runtime-homes.js';
import { startMockCopilot, type MockCopilotServer } from '../providers/mock-copilot.js';

const NATIVE_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY'];
const OWN_HUB_KEY = 'sk-actor-own-hub-key-0000';
const APP_CONFIG_KEY = 'sk-app-config-local-1111';
const GITHUB_TOKEN = 'gho_project_bound_token';
const GATEWAY_KEY = 'sk-gateway-project-2222';
const now = () => 1_800_000_000_000;

let mock: MockCopilotServer;
let dataDir: string;

beforeEach(async () => {
  __resetUserRuntimeHomesForTests();
  mock = await startMockCopilot(now);
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'od-p1p2-'));
});
afterEach(async () => {
  await mock.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function credential(kind: 'copilot' | 'custom-provider', settings: Record<string, unknown> = {}) {
  return { id: `cred_${kind}`, ownerHubUserId: 'owner-9', name: kind, kind, agents: [], status: 'active', disabledReason: null, envName: null, tail: '', settings, verification: {}, origin: 'stored', readOnly: false, createdAt: 't', updatedAt: 't' };
}

function setup(route: { kind: 'copilot' | 'custom-provider'; secret: string; settings?: Record<string, unknown>; mapping: Record<string, string> | null }) {
  const vault = createCredentialSecretVault({ now });
  const secrets = createRoutedProviderSecretStore(vault);
  const sessions = createCopilotSessions({ secrets, now, endpoints: { github: mock.url, githubApi: mock.url, copilotApi: mock.url } });
  const tokens = createProxyTokenRegistry({ now });
  const runtime = createProviderRuntime({ secrets, sessions, tokens, proxyBaseUrl: () => 'http://127.0.0.1:47001' });
  const unused = async (): Promise<HubHttpResult> => ({ status: 500, body: null });
  const credentials: HubCredentialsApi = {
    list: unused, create: unused, update: unused, remove: unused, putVerification: unused, reveal: unused, audit: unused,
    bindings: unused, bind: unused, unbind: unused, binding: unused, setModelMapping: unused, loginWriteBack: unused,
    async route() {
      return {
        status: 200,
        body: {
          ok: true, layer: 'project', scope: 'project:p1', bindingId: 'cbd_p1', modelMapping: route.mapping,
          credential: credential(route.kind, route.settings),
          secret: { type: 'value', value: route.secret, envName: null, fingerprint: 'f', revision: 1 },
        },
      };
    },
  };
  const hub: HubSecretsClient = {
    async settings() {
      return { status: 200, body: { settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] }, revision: 1, secrets: [{ name: 'ANTHROPIC_API_KEY', tail: '0000' }, { name: 'OPENAI_API_KEY', tail: '0000' }] } };
    },
    async reveal(_key, body) {
      return { status: 200, body: { values: Object.fromEntries(body.names.map((n) => [n, OWN_HUB_KEY])), unavailable: [] } };
    },
    credentials,
  };
  const appConfig: AppConfigPrefs = { agentCliEnv: { claude: { ANTHROPIC_API_KEY: APP_CONFIG_KEY }, codex: { OPENAI_API_KEY: APP_CONFIG_KEY } } };
  const local = createLocalCredentialSource({ readAppConfig: async () => appConfig, dataDir });
  const source = createHubCredentialSource({
    policy: 'strict', hub, local, dataDir, daemonInstanceId: 'daemon-1', loginFiles: false,
    router: createCredentialRouter({ mode: 'prefer', policy: 'strict', hub, daemonInstanceId: 'daemon-1', timeoutMs: 1_000 }),
    providerRuntime: () => runtime,
    vault,
  });
  return { source, tokens, vault };
}

const actor = (): RunActor => sealRunActor({ hubUserId: 'member-1', hubUrl: 'https://hub.example', username: 'm@example.test', origin: 'principal', runtimeKey: 'odr_' + 'm'.repeat(40) });
const ctx = { runId: 'run-77', purpose: 'run' as const, route: { projectId: 'p1', workspaceId: 'g1', explicitCredentialId: null } };

function assertNoNativeKeys(env: Record<string, string>, allowed: string[] = []) {
  for (const name of NATIVE_NAMES) if (!allowed.includes(name)) expect(env[name], name).toBeUndefined();
  const text = JSON.stringify(env);
  for (const value of [OWN_HUB_KEY, APP_CONFIG_KEY, GITHUB_TOKEN]) expect(text).not.toContain(value);
}

describe('project-bound copilot credential, strict multi-user run', () => {
  it('Claude: proxy URL + one-time token + mapped slots only; release revokes the token', async () => {
    const { source, tokens, vault } = setup({ kind: 'copilot', secret: GITHUB_TOKEN, mapping: { ANTHROPIC_MODEL: 'claude-opus-4.5' } });
    const res = await source.resolve(actor(), 'claude', ctx);
    const env = res.agentCliEnv;
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:47001');
    expect(env.ANTHROPIC_AUTH_TOKEN).toMatch(/^odp_/u);
    expect(env).toMatchObject({ ANTHROPIC_MODEL: 'claude-opus-4.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4.5', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4.5', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4.5' });
    assertNoNativeKeys(env, ['ANTHROPIC_AUTH_TOKEN']);
    expect(res.hubNames).toEqual(['ANTHROPIC_AUTH_TOKEN']);
    expect(res.route).toMatchObject({ credentialId: 'cred_copilot', kind: 'copilot', layer: 'project' });
    const token = env.ANTHROPIC_AUTH_TOKEN!;
    expect(tokens.resolve(token)).toMatchObject({ runId: 'run-77', credentialId: 'cred_copilot' });
    expect(vault.size()).toBe(1);

    await res.provider!.release();
    expect(tokens.resolve(token)).toBeUndefined();
    expect(vault.size()).toBe(0);
  });

  it('Codex: a per-credential CODEX_HOME inside the actor home holds the config; the token is an env key', async () => {
    const { source, tokens } = setup({ kind: 'copilot', secret: GITHUB_TOKEN, mapping: { model: 'gpt-5' } });
    const res = await source.resolve(actor(), 'codex', ctx);
    const env = res.agentCliEnv;
    const homes = userRuntimeHomes(dataDir, 'member-1');
    expect(env.CODEX_HOME!.startsWith(`${homes.CODEX_HOME}${path.sep}od-providers${path.sep}`)).toBe(true);
    const config = readFileSync(path.join(env.CODEX_HOME!, 'config.toml'), 'utf8');
    expect(config).toContain('model = "gpt-5"');
    expect(config).toContain('base_url = "http://127.0.0.1:47001"');
    expect(config).not.toContain('odp_');
    expect(env.OD_PROVIDER_API_KEY).toMatch(/^odp_/u);
    assertNoNativeKeys(env);
    await res.provider!.release();
    expect(tokens.resolve(env.OD_PROVIDER_API_KEY!)).toBeUndefined();
  });
});

describe('project-bound custom-provider credential, strict multi-user run', () => {
  it('Claude: gateway base (no /v1) + gateway key + mapped slots, nothing native', async () => {
    const { source, vault } = setup({ kind: 'custom-provider', secret: GATEWAY_KEY, settings: { method: 'anthropic-messages', endpoint: 'https://gw.example/anthropic/v1' }, mapping: { ANTHROPIC_MODEL: 'gw-claude' } });
    const res = await source.resolve(actor(), 'claude', ctx);
    const env = res.agentCliEnv;
    expect(env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://gw.example/anthropic', ANTHROPIC_API_KEY: GATEWAY_KEY, ANTHROPIC_MODEL: 'gw-claude', ANTHROPIC_DEFAULT_OPUS_MODEL: 'gw-claude' });
    assertNoNativeKeys(env, ['ANTHROPIC_API_KEY']);
    expect(res.hubNames).toEqual(['ANTHROPIC_API_KEY']);
    await res.provider!.release();
    expect(vault.size()).toBe(0);
  });

  it('Codex: Responses gateway in the provider CODEX_HOME, key only in OD_PROVIDER_API_KEY', async () => {
    const { source } = setup({ kind: 'custom-provider', secret: GATEWAY_KEY, settings: { method: 'openai-responses', endpoint: 'https://gw.example/v1' }, mapping: { model: 'gw-gpt' } });
    const res = await source.resolve(actor(), 'codex', ctx);
    const env = res.agentCliEnv;
    const config = readFileSync(path.join(env.CODEX_HOME!, 'config.toml'), 'utf8');
    expect(config).toContain('base_url = "https://gw.example/v1"');
    expect(config).toContain('model = "gw-gpt"');
    expect(config).not.toContain(GATEWAY_KEY);
    expect(env.OD_PROVIDER_API_KEY).toBe(GATEWAY_KEY);
    assertNoNativeKeys(env);
    await res.provider!.release();
  });

  it('a gateway that cannot drive the runner fails the run and leaves no lease behind', async () => {
    const { source, vault } = setup({ kind: 'custom-provider', secret: GATEWAY_KEY, settings: { method: 'openai-responses', endpoint: 'https://gw.example/v1' }, mapping: { ANTHROPIC_MODEL: 'x' } });
    await expect(source.resolve(actor(), 'claude', ctx)).rejects.toMatchObject({ code: 'PROVIDER_UNSUPPORTED' });
    expect(vault.size()).toBe(0);
    expect(existsSync(path.join(userRuntimeHomes(dataDir, 'member-1').CODEX_HOME, 'od-providers'))).toBe(false);
  });
});
