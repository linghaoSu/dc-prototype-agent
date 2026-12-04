import { afterEach, describe, expect, it } from 'vitest';

import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * BYOK → custom-provider migration (byok-migration.ts): reading one's
 * credentials copies each keyed BYOK profile into an owned custom-provider
 * credential exactly once, binds nothing, keeps the profile until the first
 * binding, and that binding retires the profile and its secret.
 */
const GATEWAY_KEY = 'sk-gateway-0000000000-ZULU';
const CHAT_KEY = 'sk-chat-11111111111-YANK';

describe.each([['sqlite'], ['memory']] as const)('BYOK profile migration (%s)', (storeKind) => {
  const fixtures: GitLabHubFixture[] = [];
  afterEach(async () => {
    for (const f of fixtures.splice(0)) await f.close();
  });

  const bearer = (key: string) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json' });
  const call = (f: GitLabHubFixture, key: string, method: string, path: string, body?: unknown) =>
    fetch(`${f.hubUrl}${path}`, { method, headers: bearer(key), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const jsonOf = async (res: Response) => (await res.json()) as Record<string, any>;

  async function seed(f: GitLabHubFixture, key: string) {
    expect((await call(f, key, 'PUT', '/api/v1/me/settings', {
      revision: 0,
      settings: {
        schemaVersion: 1, agentEnv: {}, agentModels: {}, defaultByokProfileId: 'gateway',
        byokProfiles: [
          { id: 'gateway', label: 'Gateway', protocol: 'openai-responses', baseUrl: 'https://gw.example.test/v1', model: 'gpt-5.5', requiresApiKey: true },
          { id: 'chat', label: 'Chat gateway', protocol: 'openai', baseUrl: 'https://chat.example.test/v1', model: 'qwen-max', requiresApiKey: true },
          { id: 'local', label: 'Local', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3', requiresApiKey: false },
        ],
      },
    })).status).toBe(200);
    expect((await call(f, key, 'PUT', '/api/v1/me/secrets/BYOK_API_KEY:gateway', { value: GATEWAY_KEY })).status).toBe(200);
    expect((await call(f, key, 'PUT', '/api/v1/me/secrets/BYOK_API_KEY:chat', { value: CHAT_KEY })).status).toBe(200);
  }

  it('copies keyed profiles once, binds nothing, and retires a profile at its first binding', async () => {
    const f = await startGitLabHub({ store: storeKind, env: { HUB_ADMIN_USERS: String(ALICE.id) } });
    fixtures.push(f);
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    await seed(f, alice.controlKey);

    const first = await jsonOf(await call(f, alice.controlKey, 'GET', '/api/v1/me/credentials'));
    const again = await jsonOf(await call(f, alice.controlKey, 'GET', '/api/v1/me/credentials'));
    const migrated = again.credentials.filter((c: any) => c.kind === 'custom-provider');
    expect(first.credentials.filter((c: any) => c.kind === 'custom-provider')).toHaveLength(2);
    expect(migrated).toHaveLength(2);
    expect(JSON.stringify(again)).not.toContain(GATEWAY_KEY);
    const gateway = migrated.find((c: any) => c.settings.migratedFrom === 'byok:gateway');
    const chat = migrated.find((c: any) => c.settings.migratedFrom === 'byok:chat');
    expect(gateway).toMatchObject({ name: 'Gateway', ownerHubUserId: String(ALICE.id), tail: 'ZULU', settings: { method: 'openai-responses', endpoint: 'https://gw.example.test/v1', byokModel: 'gpt-5.5' } });
    expect(chat.settings.method).toBe('openai-chat');
    // Bob's list is untouched; nothing is bound anywhere.
    expect((await jsonOf(await call(f, bob.controlKey, 'GET', '/api/v1/me/credentials'))).credentials).toEqual([]);
    expect((await jsonOf(await call(f, alice.controlKey, 'GET', '/api/v1/credential-bindings?scope=system'))).bindings).toEqual([]);
    // The profile and its secret are still there until a binding.
    const before = await jsonOf(await call(f, alice.controlKey, 'GET', '/api/v1/me/settings'));
    expect(before.settings.byokProfiles.map((p: any) => p.id)).toEqual(['gateway', 'chat', 'local']);

    expect((await call(f, alice.controlKey, 'PUT', '/api/v1/credential-bindings', { scope: 'system', runner: 'codex', credentialId: gateway.id })).status).toBe(201);
    const after = await jsonOf(await call(f, alice.controlKey, 'GET', '/api/v1/me/settings'));
    expect(after.settings.byokProfiles.map((p: any) => p.id)).toEqual(['chat', 'local']);
    expect(after.settings.defaultByokProfileId).toBeUndefined();
    expect(after.secrets.map((s: any) => s.name)).toEqual(['BYOK_API_KEY:chat']);
    const listed = await jsonOf(await call(f, alice.controlKey, 'GET', '/api/v1/me/credentials'));
    const retired = listed.credentials.find((c: any) => c.id === gateway.id);
    expect(typeof retired.settings.byokRetiredAt).toBe('string');
    // Runs now route through the migrated credential (P1 route), not the BYOK profile.
    const routed = await jsonOf(await call(f, bob.controlKey, 'POST', '/api/v1/credential-route', { projectId: null, workspaceId: null, runner: 'codex' }));
    expect(routed).toMatchObject({ ok: true, layer: 'system', credential: { id: gateway.id, kind: 'custom-provider' } });
    // Re-reading never re-creates the retired profile's credential.
    expect(listed.credentials.filter((c: any) => c.kind === 'custom-provider')).toHaveLength(2);
  });
});
