import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { sendApiError } from '../../src/http/api-errors.js';
import type { HubCredentialsApi, HubHttpResult } from '../../src/auth/hub-client.js';
import { registerProviderRoutes } from '../../src/routes/providers.js';
import { createProviderAccess } from '../../src/services/credentials/provider-access.js';
import { createRoutedProviderSecretStore } from '../../src/services/credentials/provider-secrets.js';
import { createCredentialSecretVault } from '../../src/services/credentials/secret-vault.js';
import { createCopilotDeviceFlows } from '../../src/services/providers/copilot/device-flow.js';
import { createCopilotSessions } from '../../src/services/providers/copilot/sessions.js';
import { createProxyTokenRegistry } from '../../src/services/providers/proxy.js';
import { createProviderRuntime } from '../../src/services/providers/runtime.js';
import { startMockCopilot, type MockCopilotServer } from './mock-copilot.js';

let mock: MockCopilotServer;
let base: string;
let close: () => Promise<void>;
let clock = 1_800_000_000_000;
const now = () => clock;

type Cred = { id: string; owner: string; kind: string; name: string; settings: Record<string, unknown>; secret: string };
type Binding = { id: string; owner: string; runner: string; credentialId: string; modelMapping: Record<string, string> | null };
let hubCreds: Cred[] = [];
let hubBindings: Binding[] = [];

/** In-memory stand-in for the hub's credential scopes: owner-only reveal, creator-only mapping edits. */
function fakeHubCredentials(): HubCredentialsApi {
  const userOf = (key: string) => key.slice(4);
  const wire = (c: Cred) => ({ id: c.id, ownerHubUserId: c.owner, name: c.name, kind: c.kind, agents: [], status: 'active', disabledReason: null, envName: null, tail: '', settings: c.settings, verification: {}, origin: 'stored', readOnly: false, createdAt: 't', updatedAt: 't' });
  const ok = (status: number, body: unknown): HubHttpResult => ({ status, body });
  const unused = async (): Promise<HubHttpResult> => ok(500, null);
  return {
    list: unused, update: unused, remove: unused, putVerification: unused, audit: unused, bindings: unused, bind: unused, unbind: unused, route: unused, loginWriteBack: unused,
    async create(key, body) {
      const c: Cred = { id: `cred_${hubCreds.length + 1}`, owner: userOf(key), kind: String(body.kind), name: String(body.name), settings: body.settings as Record<string, unknown>, secret: String(body.secret) };
      hubCreds.push(c);
      return ok(201, wire(c));
    },
    async reveal(key, id) {
      const c = hubCreds.find((x) => x.id === id && x.owner === userOf(key));
      return c ? ok(200, { credential: wire(c), secret: { type: 'value', value: c.secret } }) : ok(404, { error: 'credential_not_found' });
    },
    async binding(key, id) {
      const b = hubBindings.find((x) => x.id === id);
      const c = b && hubCreds.find((x) => x.id === b.credentialId);
      return b && c ? ok(200, { id: b.id, runner: b.runner, credentialId: b.credentialId, modelMapping: b.modelMapping, credential: wire(c), canEdit: b.owner === userOf(key) }) : ok(404, { error: 'binding_not_found' });
    },
    async setModelMapping(key, id, body) {
      const b = hubBindings.find((x) => x.id === id);
      if (!b) return ok(404, { error: 'binding_not_found' });
      if (b.owner !== userOf(key)) return ok(403, { error: 'mapping_forbidden' });
      b.modelMapping = body.modelMapping;
      return ok(200, {});
    },
  };
}

/** Multi-user: the `x-test-user` header stands in for the resolved principal. */
async function boot() {
  hubCreds = [];
  hubBindings = [];
  const vault = createCredentialSecretVault({ now });
  const secrets = createRoutedProviderSecretStore(vault);
  const endpoints = { github: mock.url, githubApi: mock.url, copilotApi: mock.url };
  const sessions = createCopilotSessions({ secrets, now, endpoints });
  const gatewayFetch: typeof fetch = (input, init) => fetch(String(input).replace('https://gw.example', mock.url), init);
  const runtime = createProviderRuntime({ secrets, sessions, tokens: createProxyTokenRegistry({ now }), proxyBaseUrl: () => 'http://127.0.0.1:1', fetch: gatewayFetch, lookup: async () => ['93.184.216.34'] });
  const hub = { hubUrl: 'https://hub.test', credentials: fakeHubCredentials() };
  const access = createProviderAccess({
    hubTargetFor: (req) => {
      const user = req.get('x-test-user')!;
      return { ok: true, principal: { via: 'bearer' }, target: { hub: hub as never, controlKey: `odc_${user}`, hubUserId: user, onUnauthorized: () => {}, onSelfRevoked: () => {} } };
    },
    actorForRequest: (req) => ({ hubUserId: req.get('x-test-user')!, runtimeKey: `odr_${req.get('x-test-user')}` }) as never,
    vault,
    daemonInstanceId: 'd1',
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const user = req.get('x-test-user');
    if (user) (req as unknown as { principal: unknown }).principal = { kind: 'user', hubUserId: user };
    next();
  });
  registerProviderRoutes(app, {
    providers: runtime,
    deviceFlows: createCopilotDeviceFlows({ secrets, now, endpoints }),
    staging: secrets.staging,
    credentials: access.credentials,
    bindings: access.bindings,
    multiUser: true,
    sendApiError: (res, status, code, message, init) => sendApiError(res, status, code, message, init ?? {}),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise((resolve) => server.close(() => resolve()));
}

const call = async (method: string, path: string, user: string | null, body?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
};

beforeEach(async () => {
  clock = 1_800_000_000_000;
  mock = await startMockCopilot(now);
  await boot();
});
afterEach(async () => {
  await close();
  await mock.close();
});

describe('provider routes', () => {
  it('requires a signed-in user on a multi-user daemon', async () => {
    expect((await call('POST', '/api/providers/copilot/device/start', null)).status).toBe(403);
  });

  it('device start → poll → models → mapping round trip', async () => {
    const start = await call('POST', '/api/providers/copilot/device/start', 'u1');
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' });
    expect(JSON.stringify(start.body)).not.toContain('dev_123');
    expect((await call('POST', '/api/providers/copilot/device/poll', 'u1', { flowId: start.body.flowId })).body).toMatchObject({ status: 'pending' });
    expect((await call('POST', '/api/providers/copilot/device/poll', 'u2', { flowId: start.body.flowId })).status).toBe(404);
    clock += 5_000;
    const done = await call('POST', '/api/providers/copilot/device/poll', 'u1', { flowId: start.body.flowId });
    expect(done.body).toMatchObject({ status: 'authorized', login: 'octo', credential: { kind: 'copilot', ownerHubUserId: 'u1', name: 'GitHub Copilot (octo)' } });
    const credentialId = done.body.credentialId as string;
    // The GitHub token became the hub credential's secret; nothing is left staged.
    expect(hubCreds[0]).toMatchObject({ id: credentialId, kind: 'copilot', owner: 'u1' });
    expect(JSON.stringify(done.body)).not.toContain(hubCreds[0]!.secret);
    hubBindings.push({ id: 'bind-1', owner: 'u1', runner: 'claude', credentialId, modelMapping: null });
    hubBindings.push({ id: 'bind-2', owner: 'u1', runner: 'codex', credentialId, modelMapping: null });

    const models = await call('GET', `/api/providers/${credentialId}/models`, 'u1');
    expect(models.status).toBe(200);
    expect(models.body.account).toMatchObject({ tokenBasedBilling: true, sku: 'copilot_enterprise_seat' });
    expect(models.body.models.map((m: { id: string }) => m.id)).toContain('gpt-5');
    // Another user cannot see the credential.
    expect((await call('GET', `/api/providers/${credentialId}/models`, 'u2')).status).toBe(404);

    const path = `/api/providers/bindings/bind-1/model-mapping`;
    const initial = await call('GET', path, 'u1');
    expect(initial.body).toMatchObject({ runner: 'claude', credentialId, canEdit: true, mapping: null, effective: { ANTHROPIC_MODEL: 'claude-sonnet-4.5' } });
    expect((await call('PUT', path, 'u2', { mapping: { ANTHROPIC_MODEL: 'claude-opus-4.5' } })).status).toBe(403);
    expect((await call('PUT', path, 'u1', { runner: 'codex', mapping: { model: 'gpt-5' } })).status).toBe(400);
    const bad = await call('PUT', path, 'u1', { mapping: { ANTHROPIC_MODEL: 'claude-sonnet-4.5', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-9' } });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('PROVIDER_MODEL_UNAVAILABLE');
    expect(bad.body.error.message).toContain('claude-opus-9');
    const good = await call('PUT', path, 'u1', { mapping: { ANTHROPIC_MODEL: 'claude-opus-4.5' } });
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ mapping: { ANTHROPIC_MODEL: 'claude-opus-4.5' }, effective: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4.5' }, warning: null });
    // Stored on the binding entity itself.
    expect(hubBindings[0]!.modelMapping).toEqual({ ANTHROPIC_MODEL: 'claude-opus-4.5' });
    // Unreadable catalog: saved with a warning.
    mock.state.modelsStatus = 503;
    clock += 11 * 60_000;
    const manual = await call('PUT', '/api/providers/bindings/bind-2/model-mapping', 'u1', { mapping: { model: 'gpt-9' } });
    expect(manual.status).toBe(200);
    expect(manual.body.warning).toContain('catalog');
  });

  it('custom test never stores and never echoes the key; save creates a custom-provider credential', async () => {
    const tested = await call('POST', '/api/providers/custom/test', 'u1', { method: 'openai-responses', endpoint: 'https://gw.example/v1/', apiKey: 'sk-secret' });
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({ ok: true, endpoint: 'https://gw.example/v1' });
    expect(JSON.stringify(tested.body)).not.toContain('sk-secret');
    const rejected = await call('POST', '/api/providers/custom/test', 'u1', { method: 'openai-responses', endpoint: 'http://169.254.169.254/v1', apiKey: 'k' });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe('PROVIDER_ENDPOINT_REJECTED');
    mock.state.modelsStatus = 401;
    expect((await call('POST', '/api/providers/custom/test', 'u1', { method: 'openai-responses', endpoint: 'https://gw.example/v1', apiKey: 'k' })).body).toMatchObject({ ok: false, error: expect.stringContaining('API key') });
    mock.state.modelsStatus = 200;
    const saved = await call('POST', '/api/providers/custom', 'u1', { method: 'anthropic-messages', endpoint: 'https://gw.example/v1', apiKey: 'sk-secret', name: 'Team gateway' });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ credentialId: 'cred_1', credential: { kind: 'custom-provider', name: 'Team gateway', settings: { method: 'anthropic-messages', endpoint: 'https://gw.example/v1' } } });
    expect(JSON.stringify(saved.body)).not.toContain('sk-secret');
    // The hub row holds only the key; method and endpoint are non-secret settings.
    expect(hubCreds[0]).toMatchObject({ secret: 'sk-secret', settings: { method: 'anthropic-messages', endpoint: 'https://gw.example/v1' } });
    expect((await call('GET', `/api/providers/${saved.body.credentialId}/models`, 'u1')).status).toBe(200);
    expect((await call('GET', `/api/providers/${saved.body.credentialId}/models`, 'u2')).status).toBe(404);
  });
});
