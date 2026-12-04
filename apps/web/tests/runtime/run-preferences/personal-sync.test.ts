// @vitest-environment jsdom
//
// S13 follow-up: on a multi-user daemon the Personal default runner / model /
// reasoning belong to the user's hub settings (`defaultAgentId`,
// `agentModels` — the daemon's personal layer), not to the shared app-config
// every user reads as the SYSTEM layer.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG, setConfigDeploymentMode, syncConfigToDaemon } from '../../../src/state/config';
import {
  hubSettingsWithPersonalRunPreferences,
  personalRunPreferencesChanged,
} from '../../../src/runtime/run-preferences/personal-sync';

afterEach(() => {
  setConfigDeploymentMode('local');
  vi.unstubAllGlobals();
});

function capturePut() {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') bodies.push(JSON.parse(String(init.body)));
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  }));
  return bodies;
}

describe('personal run preferences on a multi-user daemon', () => {
  const config = { ...DEFAULT_CONFIG, agentId: 'codex', agentModels: { codex: { model: 'gpt-5', reasoning: 'high' } } };

  it('the app-config sync leaves agentId / agentModels out (they are the admin-only system layer)', async () => {
    setConfigDeploymentMode('multi-user');
    const bodies = capturePut();
    await syncConfigToDaemon(config);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty('agentId');
    expect(bodies[0]).not.toHaveProperty('agentModels');
  });

  it('single-user still syncs them (personal and system are the same app-config there)', async () => {
    setConfigDeploymentMode('local');
    const bodies = capturePut();
    await syncConfigToDaemon(config);
    expect(bodies[0]).toMatchObject({ agentId: 'codex', agentModels: config.agentModels });
  });

  // Only what the user changed, and only where it differs from the system
  // value, lands in hub settings — otherwise a later admin change to the
  // system default would stay hidden behind a stale personal copy.
  it('writes only the changed entries that differ from the system values', () => {
    const doc = { schemaVersion: 1 as const, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://x' } }, agentModels: { gemini: { model: 'pro' } }, byokProfiles: [] };
    const system = { agentId: 'claude', agentModels: { claude: { model: 'opus', reasoning: 'high' }, codex: { model: 'gpt-5' } } };
    const previous = { agentId: 'claude', agentModels: { ...system.agentModels, gemini: { model: 'pro' } } };
    // Changing one model: only that runner's entry is written; no defaultAgentId.
    const next = { agentId: 'claude', agentModels: { ...previous.agentModels, codex: { model: 'gpt-5', reasoning: 'low' } } };
    expect(hubSettingsWithPersonalRunPreferences(doc, previous, next, system)).toEqual({ ...doc, agentModels: { gemini: { model: 'pro' }, codex: { model: 'gpt-5', reasoning: 'low' } } });
    // Picking a runner writes defaultAgentId.
    expect(hubSettingsWithPersonalRunPreferences(doc, previous, { ...previous, agentId: 'codex' }, system)).toMatchObject({ defaultAgentId: 'codex', agentModels: { gemini: { model: 'pro' } } });
    // Going back to the system value removes the personal copy (inherit again).
    const pinned = { ...doc, defaultAgentId: 'codex', agentModels: { codex: { model: 'gpt-5', reasoning: 'low' } } };
    const back = hubSettingsWithPersonalRunPreferences(pinned, { agentId: 'codex', agentModels: { ...system.agentModels, codex: { model: 'gpt-5', reasoning: 'low' } } }, { agentId: 'claude', agentModels: system.agentModels }, system);
    expect(back).not.toHaveProperty('defaultAgentId');
    expect(back.agentModels).toEqual({});
  });

  it('only a changed runner or model map counts as a personal edit', () => {
    expect(personalRunPreferencesChanged(config, { ...config })).toBe(false);
    expect(personalRunPreferencesChanged(config, { ...config, agentId: 'claude' })).toBe(true);
    expect(personalRunPreferencesChanged(config, { ...config, agentModels: { codex: { model: 'gpt-5', reasoning: 'low' } } })).toBe(true);
    expect(personalRunPreferencesChanged(config, { ...config, skillId: 'x' } as typeof config)).toBe(false);
  });
});

describe('overlayPersonalRunPreferences', () => {
  const system = { ...DEFAULT_CONFIG, agentId: 'claude', agentModels: { claude: { model: 'opus' } } };
  it('a user with saved defaults sees theirs over the system values', async () => {
    const { overlayPersonalRunPreferences } = await import('../../../src/runtime/run-preferences/personal-sync');
    const next = overlayPersonalRunPreferences(system, { defaultAgentId: 'codex', agentModels: { codex: { model: 'gpt-5' } } });
    expect(next.agentId).toBe('codex');
    expect(next.agentModels).toEqual({ claude: { model: 'opus' }, codex: { model: 'gpt-5' } });
    expect(overlayPersonalRunPreferences(system, { agentModels: {} })).toBe(system);
    expect(overlayPersonalRunPreferences(system, null)).toBe(system);
  });
});
