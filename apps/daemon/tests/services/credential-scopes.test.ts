// P1 credential scopes — the run seam (`services/run-credentials.ts` +
// `services/credentials/router.ts`): route priority is decided by the hub;
// the daemon must (a) consult it only for strict/fallback run & routine
// purposes with a `route` context, (b) never fall back to the actor's own keys
// once a layer refused, (c) inject ONLY the routed value, (d) hand
// copilot/custom credentials to the ProviderRuntime by opaque ref and release
// them, and (e) keep the local (single-user) source byte-identical.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CREDENTIAL_ENV_NAMES, type ProviderRuntime } from '@open-design/contracts';

import type { HubCredentialRouteBody, HubCredentialsApi, HubHttpResult, HubRevealBody, HubSecretsClient } from '../../src/auth/hub-client.js';
import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import type { AppConfigPrefs } from '../../src/app-config.js';
import { loginFileSpec, type ReadBack } from '../../src/services/login-files.js';
import { createCredentialRouter } from '../../src/services/credentials/router.js';
import { unavailableProviderRuntime } from '../../src/services/credentials/provider-runtime.js';
import { createCredentialSecretVault } from '../../src/services/credentials/secret-vault.js';
import {
  createHubCredentialSource,
  createLocalCredentialSource,
  credentialSourceEventFields,
  RunCredentialError,
} from '../../src/services/run-credentials.js';
import { __resetUserRuntimeHomesForTests, userRuntimeHomes } from '../../src/services/user-runtime-homes.js';

const RUNTIME_KEY = 'odr_' + 'r'.repeat(40);
const OWN_KEY = 'sk-own-actor-key-0000';
const TEAM_KEY = 'sk-team-routed-key-9999';
const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

type RouteAnswer = { status: number; body?: unknown };

function credentialWire(over: Record<string, unknown> = {}) {
  return {
    id: 'cred_team', ownerHubUserId: 'owner-1', name: 'team', kind: 'native-api-key', agents: ['codex'], status: 'active',
    disabledReason: null, envName: 'OPENAI_API_KEY', tail: '9999', settings: {}, verification: {}, origin: 'stored', readOnly: false,
    createdAt: 'x', updatedAt: 'x', ...over,
  };
}

function okRoute(credential: Record<string, unknown>, secret: unknown, layer = 'project'): RouteAnswer {
  return { status: 200, body: { ok: true, layer, scope: 'project:p1', bindingId: 'cbd_1', credential, modelMapping: { primary: 'gpt-x' }, secret } };
}

function fakeHub(options: { secrets?: Record<string, string>; route?: RouteAnswer; noCredentials?: boolean } = {}) {
  const calls: Array<{ kind: string; body?: unknown }> = [];
  const secrets = options.secrets ?? {};
  const unused = async (): Promise<HubHttpResult> => ({ status: 500, body: null });
  const credentials: HubCredentialsApi = {
    list: unused, create: unused, update: unused, remove: unused, putVerification: unused, reveal: unused, audit: unused,
    bindings: unused, bind: unused, unbind: unused, binding: unused, setModelMapping: unused,
    async route(key, body: HubCredentialRouteBody) {
      calls.push({ kind: 'route', body: { ...body, key } });
      return (options.route ?? { status: 200, body: { ok: false, reason: 'no_binding', layer: null } }) as HubHttpResult;
    },
    async loginWriteBack(key, id, body) {
      calls.push({ kind: 'loginWriteBack', body: { key, id, fileKey: body.fileKey, expectedRevision: body.expectedRevision, route: body.route } });
      return { status: 200, body: { revision: body.expectedRevision + 1 } };
    },
  };
  const hub: HubSecretsClient = {
    async settings() {
      calls.push({ kind: 'settings' });
      return { status: 200, body: { settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] }, revision: 1, secrets: Object.entries(secrets).map(([name, value]) => ({ name, tail: value.slice(-4) })) } };
    },
    async reveal(_key, body: HubRevealBody) {
      calls.push({ kind: 'reveal', body });
      const values: Record<string, string> = {};
      for (const name of body.names) if (secrets[name]) values[name] = secrets[name]!;
      return { status: 200, body: { values, unavailable: [] } };
    },
    async credentialFilesReveal() {
      calls.push({ kind: 'files' });
      return { status: 200, body: { files: {} } };
    },
    ...(options.noCredentials ? {} : { credentials }),
  };
  return { hub, calls };
}

function actor(): RunActor {
  return sealRunActor({ hubUserId: 'actor-1', hubUrl: 'https://hub.example', username: 'a@example.test', origin: 'principal', runtimeKey: RUNTIME_KEY });
}

let dataDir: string;
const appConfig: AppConfigPrefs = { agentCliEnv: { codex: { OPENAI_API_KEY: 'sk-local-app-config', CODEX_BIN: '/usr/bin/codex' } } };
const readAppConfig = async () => appConfig;
const route = { projectId: 'p1', workspaceId: 'g1000', explicitCredentialId: null };
const ctx = { runId: 'run-1', purpose: 'run' as const, route };

beforeEach(() => {
  __resetUserRuntimeHomesForTests();
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'od-cred-scopes-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function source(hub: HubSecretsClient, mode: 'off' | 'prefer' | 'enforce' = 'prefer', extra: { runtime?: ProviderRuntime; vault?: ReturnType<typeof createCredentialSecretVault> } = {}) {
  const local = createLocalCredentialSource({ readAppConfig, dataDir });
  const router = createCredentialRouter({ mode, policy: 'strict', hub, daemonInstanceId: 'daemon-1', timeoutMs: 1_000 });
  return createHubCredentialSource({
    policy: 'strict', hub, local, dataDir, daemonInstanceId: 'daemon-1', loginFiles: false, router,
    providerRuntime: () => extra.runtime ?? unavailableProviderRuntime,
    vault: extra.vault ?? createCredentialSecretVault(),
  });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RunCredentialError) return error.runErrorCode;
    throw error;
  }
  return 'resolved';
}

describe('P1 credential route in the strict run seam', () => {
  it('injects only the routed value — no personal reveal, app-config stripped, route named in the event fields', async () => {
    const { hub, calls } = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY }, route: okRoute(credentialWire(), { type: 'value', value: TEAM_KEY, envName: 'OPENAI_API_KEY', fingerprint: sha(TEAM_KEY), revision: 1 }) });
    const res = await source(hub).resolve(actor(), 'codex', ctx);
    expect(res.agentCliEnv.OPENAI_API_KEY).toBe(TEAM_KEY);
    for (const name of CREDENTIAL_ENV_NAMES) if (name !== 'OPENAI_API_KEY') expect(res.agentCliEnv[name]).toBeUndefined();
    expect(res.hubNames).toEqual(['OPENAI_API_KEY']);
    expect(calls.map((c) => c.kind)).toEqual(['settings', 'route']);
    expect(calls[1]!.body).toMatchObject({ projectId: 'p1', workspaceId: 'g1000', runner: 'codex', reveal: true, key: RUNTIME_KEY, purpose: { kind: 'run', runId: 'run-1', daemonInstanceId: 'daemon-1' } });
    expect(res.route).toEqual({ credentialId: 'cred_team', kind: 'native-api-key', layer: 'project', scope: 'project:p1', bindingId: 'cbd_1', ownerHubUserId: 'owner-1' });
    const fields = JSON.stringify(credentialSourceEventFields(res));
    expect(fields).toContain('cred_team');
    expect(fields).not.toContain(TEAM_KEY);
  });

  it('prefer: no binding anywhere keeps the actor own-key path; enforce refuses with BLOCKED_CREDENTIAL_SCOPE:no_binding', async () => {
    const preferHub = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY } });
    const res = await source(preferHub.hub, 'prefer').resolve(actor(), 'codex', ctx);
    expect(res.agentCliEnv.OPENAI_API_KEY).toBe(OWN_KEY);
    expect(res.route).toBeUndefined();
    const enforceHub = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY } });
    expect(await codeOf(source(enforceHub.hub, 'enforce').resolve(actor(), 'codex', ctx))).toBe('BLOCKED_CREDENTIAL_SCOPE:no_binding');
    expect(enforceHub.calls.some((c) => c.kind === 'reveal')).toBe(false);
  });

  it('a refused layer never falls back to the actor own keys, even under prefer', async () => {
    for (const reason of ['credential_disabled', 'owner_not_member', 'owner_not_manager', 'actor_not_member', 'credential_missing']) {
      const { hub, calls } = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY }, route: { status: 200, body: { ok: false, reason, layer: 'project' } } });
      expect(await codeOf(source(hub, 'prefer').resolve(actor(), 'codex', ctx))).toBe(`BLOCKED_CREDENTIAL_SCOPE:${reason}`);
      expect(calls.some((c) => c.kind === 'reveal')).toBe(false);
    }
  });

  it('a migration-view secret bound for a runner that cannot use its env name is refused (runner_mismatch)', async () => {
    const { hub } = fakeHub({ route: okRoute(credentialWire({ id: 'legacy:secret:owner-1:ANTHROPIC_API_KEY', origin: 'legacy-secret', envName: 'ANTHROPIC_API_KEY', agents: [] }), { type: 'value', value: TEAM_KEY, envName: 'ANTHROPIC_API_KEY', fingerprint: '', revision: 0 }) });
    expect(await codeOf(source(hub).resolve(actor(), 'codex', ctx))).toBe('BLOCKED_CREDENTIAL_SCOPE:runner_mismatch');
  });

  it('a hub without credential scopes (404 / no client) keeps the personal path under prefer and fails closed under enforce', async () => {
    const legacyHub = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY }, route: { status: 404, body: { error: 'not_found' } } });
    expect((await source(legacyHub.hub, 'prefer').resolve(actor(), 'codex', ctx)).agentCliEnv.OPENAI_API_KEY).toBe(OWN_KEY);
    const noApi = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY }, noCredentials: true });
    expect((await source(noApi.hub, 'prefer').resolve(actor(), 'codex', ctx)).agentCliEnv.OPENAI_API_KEY).toBe(OWN_KEY);
    expect(await codeOf(source(fakeHub({ route: { status: 404 } }).hub, 'enforce').resolve(actor(), 'codex', ctx))).toBe('BLOCKED_CREDENTIAL_SCOPE:route_unavailable');
    expect(await codeOf(source(fakeHub({ route: { status: 503 } }).hub, 'prefer').resolve(actor(), 'codex', ctx))).toBe('HUB_UNAVAILABLE');
  });

  it('off, no route context, or a non-run purpose never asks the route', async () => {
    const off = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY } });
    await source(off.hub, 'off').resolve(actor(), 'codex', ctx);
    const noCtx = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY } });
    await source(noCtx.hub).resolve(actor(), 'codex', { runId: 'run-1', purpose: 'run' });
    const media = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY } });
    await source(media.hub).resolve(actor(), 'codex', { ...ctx, purpose: 'media' });
    for (const hub of [off, noCtx, media]) expect(hub.calls.some((c) => c.kind === 'route')).toBe(false);
  });

  it('materializes a routed login into the actor HOME and writes a refresh back through the route', async () => {
    const login = JSON.stringify({ tokens: { access_token: 'tok-owner', refresh_token: 'rt' }, last_refresh: '2026-10-01T00:00:00Z' });
    const { hub, calls } = fakeHub({
      route: okRoute(credentialWire({ id: 'legacy:file:owner-1:codex', kind: 'native-login-json', origin: 'legacy-login-file', envName: null, agents: ['codex'] }), { type: 'files', files: { 'auth.json': { value: login, fingerprint: sha(login), revision: 4 } } }, 'workspace'),
    });
    const src = source(hub);
    const res = await src.resolve(actor(), 'codex', ctx);
    const homes = userRuntimeHomes(dataDir, 'actor-1');
    expect(readFileSync(loginFileSpec('codex', 'auth.json')!.subjectPath(homes), 'utf8')).toBe(login);
    for (const name of CREDENTIAL_ENV_NAMES) expect(res.agentCliEnv[name]).toBeUndefined();
    expect(res.loginFiles?.[0]).toMatchObject({ revision: 4, credentialRef: { credentialId: 'legacy:file:owner-1:codex', route: { projectId: 'p1', workspaceId: 'g1000', runner: 'codex' } } });

    const rb: ReadBack = { spec: res.loginFiles![0]!.spec, fingerprint: sha(login), revision: 4, outcome: 'changed', value: Buffer.from('{"tokens":{"access_token":"tok-2"}}'), credentialRef: res.loginFiles![0]!.credentialRef! };
    expect(await src.writeBackLoginFile(actor(), rb, { runId: 'run-1' })).toEqual({ kind: 'ok' });
    expect(rb.value).toBeUndefined();
    expect(calls.at(-1)).toMatchObject({ kind: 'loginWriteBack', body: { key: RUNTIME_KEY, id: 'legacy:file:owner-1:codex', fileKey: 'auth.json', expectedRevision: 4 } });
  });

  it('copilot / custom: prepare gets an opaque secretRef + model mapping, its env passes the guard, release drops the vault entry', async () => {
    const vault = createCredentialSecretVault();
    const seen: Array<Record<string, unknown>> = [];
    let released = 0;
    const runtime: ProviderRuntime = {
      async prepare(input) {
        seen.push({ ...input, vaultValue: vault.read(input.credential.secretRef)?.value, settings: vault.read(input.credential.secretRef)?.settings });
        return { env: { OPENAI_BASE_URL: 'http://127.0.0.1:4141/v1', OPENAI_API_KEY: 'one-time-proxy-token' }, async release() { released += 1; } };
      },
      async verify(credential) {
        seen.push({ verified: credential, verifyValue: vault.read(credential.secretRef)?.value });
        return { ok: true, models: ['gpt-x'] };
      },
    };
    const { hub } = fakeHub({ secrets: { OPENAI_API_KEY: OWN_KEY }, route: okRoute(credentialWire({ kind: 'custom-provider', agents: [], envName: null, settings: { protocol: 'openai-responses', baseUrl: 'https://gw.example/v1' } }), { type: 'value', value: 'sk-gateway-key', envName: null, fingerprint: '', revision: 1 }) });
    const res = await source(hub, 'prefer', { runtime, vault }).resolve(actor(), 'codex', ctx);
    expect(seen[0]).toMatchObject({ runId: 'run-1', agent: 'codex', credential: { id: 'cred_team', kind: 'custom' }, modelMapping: { primary: 'gpt-x' }, vaultValue: 'sk-gateway-key', settings: { protocol: 'openai-responses' } });
    expect(String((seen[0]!.credential as { secretRef: string }).secretRef)).toMatch(/^vault_/);
    expect(res.agentCliEnv.OPENAI_API_KEY).toBe('one-time-proxy-token');
    expect(res.agentCliEnv.OPENAI_BASE_URL).toBe('http://127.0.0.1:4141/v1');
    expect(res.hubNames).toEqual(['OPENAI_API_KEY']);
    expect(vault.size()).toBe(1);
    // The connection test verifies the very routed credential through the lease.
    expect(await res.provider!.verify()).toEqual({ ok: true, models: ['gpt-x'] });
    expect(seen[1]).toMatchObject({ verified: { id: 'cred_team', kind: 'custom' }, verifyValue: 'sk-gateway-key' });
    await res.provider!.release();
    await res.provider!.release();
    expect(released).toBe(1);
    expect(vault.size()).toBe(0);
    expect(await res.provider!.verify()).toMatchObject({ ok: false });
  });
});

describe('P1 credential route — single-user (local) source is unchanged', () => {
  it('local resolve ignores a route context and never touches a hub', async () => {
    const local = createLocalCredentialSource({ readAppConfig, dataDir });
    const withRoute = await local.resolve(null, 'codex', ctx);
    const without = await local.resolve(null, 'codex', { runId: 'run-1', purpose: 'run' });
    expect(withRoute).toEqual(without);
    expect(withRoute.agentCliEnv.OPENAI_API_KEY).toBe('sk-local-app-config');
    expect(withRoute.route).toBeUndefined();
  });
});
