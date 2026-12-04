import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HubHttpResult } from '../../src/auth/hub-client.js';
import { createHubClient } from '../../src/auth/hub-client.js';
import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { createRoutineExecutionSelectionResolver } from '../../src/services/routine-execution-selection.js';
import { createHubCredentialSource, createLocalCredentialSource } from '../../src/services/run-credentials.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub } from '../helpers/native-gitlab-hub.js';

function actor(id = 'a', runtimeKey = 'fixture-runtime-a', hubUrl = 'https://hub.example.test'): RunActor {
  return sealRunActor({ hubUserId: id, runtimeKey, hubUrl, username: id, origin: 'principal' });
}

function snapshot(settings: Record<string, unknown> = {}) {
  return { revision: 7, settings: { schemaVersion: 1, agentModels: {}, byokProfiles: [], ...settings }, secrets: [] };
}

function native(body: unknown = snapshot({ defaultAgentId: 'codex', agentModels: { codex: { model: 'owner-model' } } })) {
  const readOwnerSettings = vi.fn(async (_actor: RunActor): Promise<HubHttpResult> => ({ status: 200, body }));
  const readLocalAppConfig = vi.fn(async () => ({ agentId: 'ambient-agent' }));
  const detectLocalAgents = vi.fn(async () => [{ id: 'ambient-detected', available: true }]);
  return { readOwnerSettings, readLocalAppConfig, detectLocalAgents,
    resolve: createRoutineExecutionSelectionResolver({ multiUser: true, readOwnerSettings, readLocalAppConfig, detectLocalAgents }),
  };
}

const profile = { id: 'work', label: 'Work', protocol: 'openai', baseUrl: 'https://provider.example.test', model: 'saved-model', requiresApiKey: false };

describe('routine execution selection', () => {
  it('keeps local explicit/default/detected precedence and the existing local model preferences', async () => {
    const config = { agentId: 'claude', agentModels: { codex: { model: 'local-codex', reasoning: 'high', serviceTier: 'fast' }, claude: { model: 'local-claude' } } };
    const readLocalAppConfig = vi.fn(async () => config);
    const detectLocalAgents = vi.fn(async () => [{ id: 'unavailable', available: false }, { id: 'gemini', available: true }]);
    const readOwnerSettings = vi.fn();
    const resolve = createRoutineExecutionSelectionResolver({ multiUser: false, readLocalAppConfig, detectLocalAgents, readOwnerSettings });
    expect(await resolve({ agentId: 'codex', actor: null })).toEqual({ agentId: 'codex', model: 'local-codex', reasoning: 'high', serviceTier: 'fast' });
    expect(await resolve({ agentId: null, actor: null })).toMatchObject({ agentId: 'claude', model: 'local-claude' });
    expect(detectLocalAgents).not.toHaveBeenCalled();
    readLocalAppConfig.mockResolvedValueOnce({ ...config, agentId: '' });
    expect(await resolve({ agentId: null, actor: null })).toMatchObject({ agentId: 'gemini', model: null });
    expect(readOwnerSettings).not.toHaveBeenCalled();
  });

  it('uses explicit routine agent before the owner default and projects only that agent model preferences', async () => {
    const h = native(snapshot({ defaultAgentId: 'claude', agentModels: {
      claude: { model: 'owner-claude' }, codex: { model: 'owner-codex', reasoning: 'medium', serviceTier: 'flex', injected: 'discard' },
    } }));
    const a = actor();
    const selected = await h.resolve({ agentId: 'codex', actor: a });
    expect(selected).toEqual({ agentId: 'codex', model: 'owner-codex', reasoning: 'medium', serviceTier: 'flex' });
    expect(Object.isFrozen(selected)).toBe(true);
    expect(h.readOwnerSettings).toHaveBeenCalledWith(a);
    expect(h.readLocalAppConfig).not.toHaveBeenCalled();
    expect(h.detectLocalAgents).not.toHaveBeenCalled();
  });

  it('requires an owner and never replaces a missing owner setting with a machine default or detected CLI', async () => {
    const h = native(snapshot());
    await expect(h.resolve({ agentId: null, actor: null })).rejects.toMatchObject({ code: 'RUN_ACTOR_REQUIRED' });
    expect(h.readOwnerSettings).not.toHaveBeenCalled();
    await expect(h.resolve({ agentId: null, actor: actor() })).rejects.toThrow('Choose an agent in Settings');
    expect(h.readLocalAppConfig).not.toHaveBeenCalled();
    expect(h.detectLocalAgents).not.toHaveBeenCalled();
  });

  it.each([401, 403, 0, 503])('fails closed on owner settings status %s', async status => {
    const h = native();
    h.readOwnerSettings.mockResolvedValue({ status, body: snapshot({ defaultAgentId: 'codex' }) });
    await expect(h.resolve({ agentId: 'codex', actor: actor() })).rejects.toMatchObject({ code: status === 401 || status === 403 ? 'RUNTIME_KEY_REJECTED' : 'HUB_UNAVAILABLE' });
    expect(h.readLocalAppConfig).not.toHaveBeenCalled();
    expect(h.detectLocalAgents).not.toHaveBeenCalled();
  });

  // The user-model catalog revision check left with e6f5e3ce64; a thrown read still fails closed.
  it('fails closed on thrown reads rather than accepting settings or provider fallbacks', async () => {
    const h = native(snapshot({ defaultAgentId: 'codex' }));
    h.readOwnerSettings.mockRejectedValueOnce(new Error('transport failure'));
    await expect(h.resolve({ agentId: 'codex', actor: actor() })).rejects.toMatchObject({ code: 'HUB_UNAVAILABLE' });
    expect(h.readLocalAppConfig).not.toHaveBeenCalled();
  });

  // A missing profile credential is no longer refused at selection time
  // (e6f5e3ce64): the run credential resolver reports SECRET_MISSING when the run starts.

  it('keeps actual native A/B settings and delayed selection bound to the captured owner, and rejects a revoked key', async () => {
    const fixture = await startGitLabHub();
    try {
      const a = await loginViaHttp(fixture, ALICE.id);
      const b = await loginViaHttp(fixture, BOB.id);
      const hub = createHubClient(fixture.hubUrl, fetch, { requireNativeProtocol: true });
      for (const [login, id] of [[a, 'codex'], [b, 'claude']] as const) {
        const current = await hub.settings(login.controlKey, 5_000);
        const body = 'body' in current ? current.body as { revision: number } : null;
        expect(current.status).toBe(200);
        expect((await hub.settingsPut(login.controlKey, { revision: body!.revision,
          settings: { schemaVersion: 1, agentEnv: {}, byokProfiles: [], defaultAgentId: id, agentModels: { [id]: { model: `owner-${id}` } } },
        })).status).toBe(200);
      }
      let release!: () => void;
      let read!: () => void;
      const started = new Promise<void>(resolve => { read = resolve; });
      const pending = new Promise<void>(resolve => { release = resolve; });
      const readLocalAppConfig = vi.fn(async () => ({ agentId: 'ambient-agent' }));
      const detectLocalAgents = vi.fn(async () => []);
      const resolve = createRoutineExecutionSelectionResolver({ multiUser: true, readLocalAppConfig, detectLocalAgents,
        readOwnerSettings: async owner => {
          const result = await hub.settings(owner.runtimeKey, 5_000);
          if (owner.hubUserId === a.user.id) { read(); await pending; }
          return result;
        },
      });
      let currentActor = actor(a.user.id, a.runtimeKey, fixture.hubUrl);
      const selectedA = resolve({ agentId: null, actor: currentActor });
      await started;
      currentActor = actor(b.user.id, b.runtimeKey, fixture.hubUrl);
      expect(await resolve({ agentId: null, actor: currentActor })).toMatchObject({ agentId: 'claude', model: 'owner-claude' });
      release();
      expect(await selectedA).toMatchObject({ agentId: 'codex', model: 'owner-codex' });
      await fixture.store.revokeApiKey(b.runtimeKey, fixture.clock.now);
      await expect(resolve({ agentId: 'codex', actor: currentActor })).rejects.toMatchObject({ code: 'RUNTIME_KEY_REJECTED' });
      expect(readLocalAppConfig).not.toHaveBeenCalled();
      expect(detectLocalAgents).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
  });
});
