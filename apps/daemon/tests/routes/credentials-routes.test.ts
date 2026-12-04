// P1 credential scopes — `/api/credentials*`, `/api/credential-bindings*`,
// `/api/credential-route` daemon layer: the daemon-only gates that sit in
// front of the hub (OD_ADMIN_USERS for system scope, GitLab Developer+ on a
// project, own-credential + runner fit before bind), project → workspace
// mapping, explicit field picks that never echo a secret, and the
// prefer/enforce `fallback` answer of the effective route.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HubClient, HubCredentialsApi, HubHttpResult } from '../../src/auth/hub-client.js';
import { registerCredentialRoutes, type CredentialProjectScope, type RegisterCredentialRoutesDeps } from '../../src/routes/credentials.js';
import type { HubTargetOutcome } from '../../src/routes/user-settings.js';
import { unavailableProviderRuntime } from '../../src/services/credentials/provider-runtime.js';
import { createCredentialSecretVault } from '../../src/services/credentials/secret-vault.js';

const CONTROL = 'odc_' + 'c'.repeat(40);
const SECRET = 'sk-never-echo-me-1234';

const OWN = {
  id: 'cred_own', ownerHubUserId: 'user-a', name: 'mine', kind: 'native-api-key', agents: ['codex'], status: 'active', disabledReason: null,
  envName: 'OPENAI_API_KEY', tail: '1234', settings: {}, verification: {}, origin: 'stored', readOnly: false, revision: 1, createdAt: 'c', updatedAt: 'u',
};

type Call = { method: string; args: unknown[] };

function fakeHub(respond: Partial<Record<keyof HubCredentialsApi | 'me', HubHttpResult>> = {}) {
  const calls: Call[] = [];
  const defaults: Record<keyof HubCredentialsApi, HubHttpResult> = {
    list: { status: 200, body: { credentials: [OWN] } },
    create: { status: 201, body: { ...OWN, secret: SECRET } },
    update: { status: 200, body: OWN },
    remove: { status: 204, body: null },
    putVerification: { status: 200, body: { verification: { ok: true, lastVerifiedAt: 'now', error: null }, persisted: true } },
    reveal: { status: 200, body: { credential: OWN, secret: { type: 'value', value: SECRET } } },
    audit: { status: 200, body: { credentialId: 'cred_own', entries: [{ id: 3, at: 't', action: 'credential_used', actorUserId: 'user-b', details: { ownerUserId: 'user-a', runner: 'codex', runId: 'r1' } }] } },
    bindings: { status: 200, body: { scope: 'system', canBind: true, bindings: [] } },
    binding: { status: 404, body: { error: 'binding_not_found' } },
    setModelMapping: { status: 200, body: {} },
    bind: { status: 201, body: { created: true, binding: { id: 'cbd_1', scope: 'project:p1', workspaceId: 'g1', runner: 'codex', credentialId: 'cred_own', order: -1, createdBy: 'user-a', createdAt: 't', modelMapping: null, credential: { ...OWN, secret: SECRET }, canUnbind: true } } },
    unbind: { status: 204, body: null },
    route: { status: 200, body: { ok: false, reason: 'no_binding', layer: null } },
    loginWriteBack: { status: 200, body: {} },
    revokedRunning: { status: 200, body: { revoked: false } },
    ownerSweep: { status: 200, body: { ownersQueried: 2, disabledBlocked: 1, disabledDeleted: 0, skippedOwners: 0, disabledCredentialIds: ['cred_b'], durationMs: 3, extra: 'dropped' } },
  };
  const api = {} as HubCredentialsApi;
  for (const method of Object.keys(defaults) as Array<keyof HubCredentialsApi>) {
    (api as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      calls.push({ method, args });
      return respond[method] ?? defaults[method];
    };
  }
  const me = async (...args: unknown[]) => {
    calls.push({ method: 'me', args });
    return respond.me ?? { status: 200, body: { user: { id: 'user-a' }, admin: false } };
  };
  const hub = { hubUrl: 'https://hub.example.test', credentials: api, me } as unknown as HubClient;
  return { hub, calls };
}

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); })));
});

async function start(options: { respond?: Parameters<typeof fakeHub>[0]; admin?: boolean; project?: CredentialProjectScope; mode?: 'off' | 'prefer' | 'enforce' } = {}) {
  const { hub, calls } = fakeHub(options.respond);
  const hubTargetFor = (): HubTargetOutcome => ({
    ok: true,
    principal: { via: 'bearer' },
    target: { hub, controlKey: CONTROL, hubUserId: 'user-a', onUnauthorized: vi.fn(), onSelfRevoked: vi.fn() },
  });
  const verifyNative = vi.fn(async () => ({ ok: true }));
  const onCredentialRevoked = vi.fn();
  const deps: RegisterCredentialRoutesDeps = {
    multiUser: true,
    hubTargetFor,
    isLocalSameOrigin: () => true,
    clearSessionCookie: vi.fn(),
    mode: options.mode ?? 'prefer',
    actorForRequest: () => ({ hubUserId: 'user-a', runtimeKey: 'odr_x' }) as never,
    isAdminUser: () => options.admin === true,
    projectScope: async () => options.project ?? { ok: true, workspaceId: 'g1', gitlabAccessLevel: 30 },
    verifyNative,
    providerRuntime: () => unavailableProviderRuntime,
    vault: createCredentialSecretVault(),
    daemonInstanceId: 'd1',
    onCredentialRevoked,
  };
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  registerCredentialRoutes(app, deps);
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : null };
  };
  return { calls, call, verifyNative, onCredentialRevoked };
}

describe('P1 /api/credentials', () => {
  it('create forwards the secret once, derives the env name, and never echoes it', async () => {
    const h = await start();
    const res = await h.call('POST', '/api/credentials', { name: 'mine', kind: 'native-api-key', agents: ['codex'], secret: SECRET });
    expect(res.status).toBe(201);
    expect(res.text).not.toContain(SECRET);
    expect(h.calls[0]!.args[1]).toMatchObject({ kind: 'native-api-key', agents: ['codex'], envName: 'CODEX_API_KEY', secret: SECRET });
    expect((await h.call('POST', '/api/credentials', { name: 'x', kind: 'native-api-key', agents: ['codex'], envName: 'ANTHROPIC_API_KEY', secret: SECRET })).status).toBe(400);
    expect((await h.call('POST', '/api/credentials', { name: 'x', kind: 'nope', secret: SECRET })).status).toBe(400);
    expect(h.calls).toHaveLength(1);
  });

  it('audit entries are an explicit pick', async () => {
    const h = await start();
    const res = await h.call('GET', '/api/credentials/cred_own/audit');
    expect(res.json.entries).toEqual([{ id: 3, at: 't', action: 'credential_used', credentialId: 'cred_own', actorHubUserId: 'user-b', ownerHubUserId: 'user-a', bindingId: null, scope: null, runner: 'codex', runId: 'r1', reason: null }]);
  });

  it('verify: native goes through the connection probe; copilot without a provider runtime is 424 PROVIDER_RUNTIME_UNAVAILABLE', async () => {
    const h = await start();
    const res = await h.call('POST', '/api/credentials/cred_own/verify', {});
    expect(res.status).toBe(200);
    expect(h.verifyNative).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'cred_own' }), 'codex');
    expect(res.json).toMatchObject({ credentialId: 'cred_own', verification: { ok: true }, persisted: true });

    const copilot = { ...OWN, id: 'cred_cp', kind: 'copilot', agents: [], envName: null };
    const h2 = await start({ respond: { list: { status: 200, body: { credentials: [copilot] } } } });
    const res2 = await h2.call('POST', '/api/credentials/cred_cp/verify', {});
    expect(res2.status).toBe(424);
    expect(res2.json.error.code).toBe('PROVIDER_RUNTIME_UNAVAILABLE');
    expect(res2.text).not.toContain(SECRET);
  });
});

describe('P1 /api/credential-bindings', () => {
  it('system scope needs OD_ADMIN_USERS before any hub write', async () => {
    const h = await start({ admin: false });
    const res = await h.call('PUT', '/api/credential-bindings', { scope: 'system', runner: 'codex', credentialId: 'cred_own' });
    expect(res.status).toBe(403);
    expect(h.calls.find((c) => c.method === 'bind')).toBeUndefined();
    const admin = await start({ admin: true });
    expect((await admin.call('PUT', '/api/credential-bindings', { scope: 'system', runner: 'codex', credentialId: 'cred_own' })).status).toBe(201);
  });

  it('project scope needs GitLab Developer+ and forwards the governing workspace', async () => {
    const reporter = await start({ project: { ok: true, workspaceId: 'g1', gitlabAccessLevel: 20 } });
    expect((await reporter.call('PUT', '/api/credential-bindings', { scope: 'project:p1', runner: 'codex', credentialId: 'cred_own' })).status).toBe(403);
    const dev = await start();
    const res = await dev.call('PUT', '/api/credential-bindings', { scope: 'project:p1', runner: 'codex', credentialId: 'cred_own', modelMapping: { primary: 'm' } });
    expect(res.status).toBe(201);
    expect(res.text).not.toContain(SECRET);
    expect(dev.calls.find((c) => c.method === 'bind')!.args[1]).toEqual({ scope: 'project:p1', workspaceId: 'g1', runner: 'codex', credentialId: 'cred_own', modelMapping: { primary: 'm' } });
  });

  it('#89: binding a codex sign-in login answers warning shared_login_serialized; an API key binding does not', async () => {
    const LOGIN = { ...OWN, id: 'cred_login', kind: 'native-login-json', envName: null, tail: '' };
    const h = await start({ respond: { list: { status: 200, body: { credentials: [OWN, LOGIN] } } } });
    const login = await h.call('PUT', '/api/credential-bindings', { scope: 'workspace:g1', runner: 'codex', credentialId: 'cred_login' });
    expect(login.status).toBe(201);
    expect(JSON.parse(login.text).warning).toBe('shared_login_serialized');
    const key = await h.call('PUT', '/api/credential-bindings', { scope: 'workspace:g1', runner: 'codex', credentialId: 'cred_own' });
    expect(JSON.parse(key.text).warning).toBeUndefined();
  });

  it('only the caller own credential that fits the runner can be bound', async () => {
    const h = await start();
    expect((await h.call('PUT', '/api/credential-bindings', { scope: 'workspace:g1', runner: 'codex', credentialId: 'cred_someone_else' })).status).toBe(404);
    expect((await h.call('PUT', '/api/credential-bindings', { scope: 'workspace:g1', runner: 'claude', credentialId: 'cred_own' })).status).toBe(400);
    expect(h.calls.find((c) => c.method === 'bind')).toBeUndefined();
  });

  it('hub refusals (role gates) surface as 403 with the hub code', async () => {
    const h = await start({ respond: { unbind: { status: 403, body: { error: 'unbind_forbidden' } } } });
    const res = await h.call('DELETE', '/api/credential-bindings/cbd_x');
    expect(res.status).toBe(403);
    expect(res.json.error.details.hubError).toBe('unbind_forbidden');
  });
});

describe('P1 /api/credential-route', () => {
  it('maps the project to its workspace and reports the personal fallback under prefer only', async () => {
    const prefer = await start();
    const res = await prefer.call('GET', '/api/credential-route?projectId=p1&agent=codex');
    expect(res.json).toMatchObject({ projectId: 'p1', workspaceId: 'g1', agent: 'codex', mode: 'prefer', fallback: 'personal', route: { ok: false, code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', hintKey: 'credentialRoute.hint.noBinding' } });
    expect(prefer.calls.find((c) => c.method === 'route')!.args[1]).toEqual({ projectId: 'p1', workspaceId: 'g1', runner: 'codex' });
    const enforce = await start({ mode: 'enforce' });
    expect((await enforce.call('GET', '/api/credential-route?projectId=p1&agent=codex')).json.fallback).toBeNull();
  });

  it('shows the winning route without any secret', async () => {
    const h = await start({ respond: { route: { status: 200, body: { ok: true, layer: 'workspace', scope: 'workspace:g1', bindingId: 'cbd_1', credential: OWN, modelMapping: null, secret: { type: 'value', value: SECRET } } } } });
    const res = await h.call('GET', '/api/credential-route?projectId=p1&agent=codex');
    expect(res.json.route).toMatchObject({ ok: true, layer: 'workspace', credential: { id: 'cred_own' } });
    expect(res.text).not.toContain(SECRET);
  });

  it('names the owner with an explicit pick of the hub display facts (no email, http avatars only)', async () => {
    const owner = { hubUserId: 'user-b', name: 'Bob Builder', username: 'bob', avatarUrl: 'https://gitlab.example/bob.png', email: 'bob@example.test' };
    const h = await start({ respond: {
      route: { status: 200, body: { ok: true, layer: 'workspace', scope: 'workspace:g1', bindingId: 'cbd_1', credential: { ...OWN, ownerHubUserId: 'user-b' }, modelMapping: null, owner } },
      bindings: { status: 200, body: { scope: 'workspace:g1', canBind: true, bindings: [{ id: 'cbd_1', scope: 'workspace:g1', workspaceId: 'g1', runner: 'codex', credentialId: 'cred_own', order: 0, createdBy: 'user-b', createdAt: 't', modelMapping: null, credential: { ...OWN, ownerHubUserId: 'user-b' }, owner: { ...owner, avatarUrl: 'javascript:alert(1)' }, canUnbind: false }] } },
    } });
    const route = await h.call('GET', '/api/credential-route?projectId=p1&agent=codex');
    expect(route.json.route.owner).toEqual({ hubUserId: 'user-b', name: 'Bob Builder', username: 'bob', avatarUrl: 'https://gitlab.example/bob.png' });
    const listed = await h.call('GET', '/api/credential-bindings?scope=workspace:g1');
    expect(listed.json.bindings[0].owner).toEqual({ hubUserId: 'user-b', name: 'Bob Builder', username: 'bob', avatarUrl: null });
    expect(route.text + listed.text).not.toContain('bob@example.test');
  });

  it('answers the model mapping a provider-routed run actually injects (stored slots over suggestions); null for native', async () => {
    const copilot = { ...OWN, id: 'cred_cp', kind: 'copilot', agents: [], envName: null };
    const h = await start({ respond: { route: { status: 200, body: { ok: true, layer: 'project', scope: 'project:p1', bindingId: 'cbd_1', credential: copilot, modelMapping: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4.6' } } } } });
    const res = await h.call('GET', '/api/credential-route?projectId=p1&agent=claude');
    expect(res.json.effectiveModelMapping).toEqual({
      ANTHROPIC_MODEL: 'claude-sonnet-4.5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4.5',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4.5',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4.6',
    });
    expect(res.json.route.modelMapping).toEqual({ ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4.6' });
    const native = await start({ respond: { route: { status: 200, body: { ok: true, layer: 'project', scope: 'project:p1', bindingId: 'cbd_1', credential: OWN, modelMapping: null } } } });
    expect((await native.call('GET', '/api/credential-route?projectId=p1&agent=codex')).json.effectiveModelMapping).toBeNull();
    // A custom provider without its required main model has no effective mapping (the run would refuse it).
    const custom = { ...OWN, id: 'cred_gw', kind: 'custom-provider', agents: [], envName: null };
    const h3 = await start({ respond: { route: { status: 200, body: { ok: true, layer: 'project', scope: 'project:p1', bindingId: 'cbd_2', credential: custom, modelMapping: null } } } });
    expect((await h3.call('GET', '/api/credential-route?projectId=p1&agent=codex')).json.effectiveModelMapping).toBeNull();
  });
});

describe('revocation stops live runs', () => {
  it('disable, delete and unbind ask for the live runs to be re-checked — only after the hub accepted the change', async () => {
    const h = await start();
    expect((await h.call('PATCH', '/api/credentials/cred_own', { name: 'renamed' })).status).toBe(200);
    expect(h.onCredentialRevoked).not.toHaveBeenCalled();
    expect((await h.call('PATCH', '/api/credentials/cred_own', { status: 'disabled' })).status).toBe(200);
    expect(h.onCredentialRevoked).toHaveBeenLastCalledWith({ credentialId: 'cred_own' });
    expect((await h.call('DELETE', '/api/credentials/cred_own')).status).toBe(204);
    expect(h.onCredentialRevoked).toHaveBeenLastCalledWith({ credentialId: 'cred_own' });
    expect((await h.call('DELETE', '/api/credential-bindings/cbd_1')).status).toBe(204);
    expect(h.onCredentialRevoked).toHaveBeenLastCalledWith({ bindingId: 'cbd_1' });
    expect(h.onCredentialRevoked).toHaveBeenCalledTimes(3);
    const refused = await start({ respond: { unbind: { status: 403, body: { error: 'unbind_forbidden' } } } });
    await refused.call('DELETE', '/api/credential-bindings/cbd_1');
    expect(refused.onCredentialRevoked).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/credentials/owner-sweep', () => {
  it('OD_ADMIN_USERS only; forwards to the hub sweep and re-checks the live runs of every credential it disabled', async () => {
    const member = await start({ admin: false });
    expect((await member.call('POST', '/api/admin/credentials/owner-sweep')).status).toBe(403);
    expect(member.calls.find((c) => c.method === 'ownerSweep')).toBeUndefined();
    const admin = await start({ admin: true });
    const res = await admin.call('POST', '/api/admin/credentials/owner-sweep');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ownersQueried: 2, disabledBlocked: 1, disabledDeleted: 0, skippedOwners: 0, disabledCredentialIds: ['cred_b'], durationMs: 3 });
    expect(admin.onCredentialRevoked).toHaveBeenCalledWith({ credentialId: 'cred_b' });
    const refused = await start({ admin: true, respond: { ownerSweep: { status: 403, body: { error: 'admin_required' } } } });
    expect((await refused.call('POST', '/api/admin/credentials/owner-sweep')).status).toBe(403);
  });
});

describe('GET /api/auth/capabilities', () => {
  it('isSystemAdmin needs OD_ADMIN_USERS on this daemon AND HUB_ADMIN_USERS on the hub', async () => {
    const both = await start({ admin: true, respond: { me: { status: 200, body: { user: { id: 'user-a' }, admin: true } } } });
    expect((await both.call('GET', '/api/auth/capabilities')).json).toEqual({ isSystemAdmin: true, daemonAdmin: true, hubAdmin: true });
    const daemonOnly = await start({ admin: true });
    expect((await daemonOnly.call('GET', '/api/auth/capabilities')).json).toEqual({ isSystemAdmin: false, daemonAdmin: true, hubAdmin: false });
    const hubOnly = await start({ admin: false, respond: { me: { status: 200, body: { user: { id: 'user-a' }, admin: true } } } });
    expect((await hubOnly.call('GET', '/api/auth/capabilities')).json).toEqual({ isSystemAdmin: false, daemonAdmin: false, hubAdmin: true });
  });

  it('a hub that cannot answer leaves hubAdmin unknown and never grants', async () => {
    const down = await start({ admin: true, respond: { me: { status: 0, error: 'timeout' } } });
    const res = await down.call('GET', '/api/auth/capabilities');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ isSystemAdmin: false, daemonAdmin: true, hubAdmin: null });
    // A /me answer for somebody else is not about the caller.
    const other = await start({ admin: true, respond: { me: { status: 200, body: { user: { id: 'user-z' }, admin: true } } } });
    expect((await other.call('GET', '/api/auth/capabilities')).json.isSystemAdmin).toBe(false);
  });
});
