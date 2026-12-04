// Run preferences — `/api/run-preferences*`: the scope chain is resolved field
// by field (explicit > project > workspace > personal > system), the provider
// route blanks the model but keeps reasoning, and the write authority is the
// credential-binding one (hub canBind for project / workspace, GitLab
// Developer+ on a GitLab project, OD_ADMIN_USERS for system).

import http from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfigPrefs } from '@open-design/contracts';

import type { HubClient, HubCredentialsApi, HubHttpResult } from '../../src/auth/hub-client.js';
import type { HubTargetOutcome } from '../../src/auth/hub-target.js';
import { registerRunPreferencesRoutes, type ProviderRouteSummary, type RunPreferencesProjectContext } from '../../src/routes/run-preferences.js';
import { appConfigPartialForSystemPreferences, createRunPreferencesStore, personalRunPreferencesFromHubSettings } from '../../src/services/run-preferences.js';

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); })));
});

interface StartOptions {
  multiUser?: boolean;
  admin?: boolean;
  canBind?: boolean;
  bindingsStatus?: number;
  project?: RunPreferencesProjectContext;
  appConfig?: AppConfigPrefs;
  personal?: { runner?: string; agents?: Record<string, { model?: string; reasoningEffort?: string }> } | null;
  providerRoute?: ProviderRouteSummary | null;
  sameOrigin?: boolean;
}

async function start(options: StartOptions = {}) {
  const db = new Database(':memory:');
  const store = createRunPreferencesStore(db);
  let appConfig: AppConfigPrefs = options.appConfig ?? {};
  const bindings = vi.fn(async (): Promise<HubHttpResult> => ({ status: options.bindingsStatus ?? 200, body: { canBind: options.canBind ?? true, bindings: [] } }));
  const hub = { hubUrl: 'https://hub.test', credentials: { bindings } as unknown as HubCredentialsApi } as unknown as HubClient;
  const hubTargetFor = (): HubTargetOutcome => ({
    ok: true,
    principal: { via: 'bearer' },
    target: { hub, controlKey: 'odc_x', hubUserId: 'user-a', onUnauthorized: vi.fn(), onSelfRevoked: vi.fn() },
  });
  const app = express();
  registerRunPreferencesRoutes(app, {
    multiUser: options.multiUser ?? true,
    store,
    hubTargetFor,
    isLocalSameOrigin: () => options.sameOrigin ?? true,
    isAdminUser: () => options.admin === true,
    projectContext: async () => options.project ?? { workspaceId: 'g1', gitlabAccessLevel: null },
    readAppConfig: async () => appConfig,
    writeAppConfig: async (partial) => { appConfig = { ...appConfig, ...partial }; return appConfig; },
    personalPreferences: async () => options.personal ?? null,
    providerRoute: async () => options.providerRoute ?? null,
  });
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  return { call, store, bindings, appConfig: () => appConfig };
}

describe('run preferences routes', () => {
  it('resolves each field from the nearest layer that sets it', async () => {
    const t = await start({
      appConfig: { agentId: 'claude', agentModels: { codex: { model: 'gpt-5', reasoning: 'medium' } } },
      personal: { agents: { codex: { model: 'gpt-5-mini' } } },
    });
    expect((await t.call('PUT', '/api/run-preferences', { scope: 'workspace:g1', preferences: { runner: 'codex', agents: { codex: { reasoningEffort: 'high' } } } })).status).toBe(200);
    expect((await t.call('PUT', '/api/run-preferences', { scope: 'project:p1', preferences: { agents: { codex: { reasoningEffort: 'low' } } } })).status).toBe(200);
    const effective = await t.call('GET', '/api/run-preferences/effective?projectId=p1');
    expect(effective.body).toMatchObject({
      projectId: 'p1',
      workspaceId: 'g1',
      agent: 'codex',
      runner: { value: 'codex', source: 'workspace' },
      model: { value: 'gpt-5-mini', source: 'personal' },
      reasoningEffort: { value: 'low', source: 'project' },
      providerRoute: null,
    });
    // Clearing the project layer inherits the workspace value again.
    await t.call('PUT', '/api/run-preferences', { scope: 'project:p1', preferences: {} });
    const after = await t.call('GET', '/api/run-preferences/effective?projectId=p1');
    expect(after.body.reasoningEffort).toEqual({ value: 'high', source: 'workspace' });
  });

  it('a provider route ignores the model and keeps reasoning', async () => {
    const t = await start({
      appConfig: { agentId: 'codex', agentModels: { codex: { model: 'gpt-5', reasoning: 'medium' } } },
      providerRoute: { credentialId: 'cred_cp', credentialName: 'Team Copilot', layer: 'workspace' },
    });
    const effective = await t.call('GET', '/api/run-preferences/effective?projectId=p1');
    expect(effective.body.model).toEqual({ value: null, source: 'provider-mapping' });
    expect(effective.body.reasoningEffort).toEqual({ value: 'medium', source: 'system' });
    expect(effective.body.providerRoute).toEqual({ credentialId: 'cred_cp', credentialName: 'Team Copilot', layer: 'workspace' });
  });

  it('system scope reads and writes app-config, admin only on a multi-user daemon', async () => {
    const t = await start({ appConfig: { agentId: 'claude', agentModels: { codex: { model: 'gpt-5', serviceTier: 'fast' } } } });
    const read = await t.call('GET', '/api/run-preferences?scope=system');
    expect(read.body).toMatchObject({ scope: 'system', canEdit: false, preferences: { runner: 'claude', agents: { codex: { model: 'gpt-5' } } } });
    const denied = await t.call('PUT', '/api/run-preferences', { scope: 'system', preferences: { runner: 'codex' } });
    expect(denied.status).toBe(403);
    expect(t.appConfig().agentId).toBe('claude');

    const admin = await start({ admin: true, appConfig: { agentId: 'claude', agentModels: { codex: { model: 'gpt-5', serviceTier: 'fast' } } } });
    const ok = await admin.call('PUT', '/api/run-preferences', { scope: 'system', preferences: { runner: 'codex', agents: { codex: { reasoningEffort: 'high' } } } });
    expect(ok.status).toBe(200);
    expect(admin.appConfig()).toMatchObject({ agentId: 'codex', agentModels: { codex: { serviceTier: 'fast', reasoning: 'high' } } });
    expect(admin.appConfig().agentModels?.codex?.model).toBeUndefined();
  });

  it('project / workspace writes follow the binding authority', async () => {
    const notDeveloper = await start({ canBind: false });
    expect((await notDeveloper.call('GET', '/api/run-preferences?scope=workspace:g1')).body.canEdit).toBe(false);
    expect((await notDeveloper.call('PUT', '/api/run-preferences', { scope: 'workspace:g1', preferences: { runner: 'codex' } })).status).toBe(403);
    expect((await notDeveloper.call('PUT', '/api/run-preferences', { scope: 'project:p1', preferences: { runner: 'codex' } })).status).toBe(403);

    const reporter = await start({ project: { workspaceId: 'g1', gitlabAccessLevel: 20 } });
    expect((await reporter.call('PUT', '/api/run-preferences', { scope: 'project:p1', preferences: { runner: 'codex' } })).status).toBe(403);
    expect(reporter.bindings).not.toHaveBeenCalled();

    const outsider = await start({ bindingsStatus: 403 });
    expect((await outsider.call('GET', '/api/run-preferences?scope=workspace:g9')).status).toBe(403);

    const developer = await start({ project: { workspaceId: 'g1', gitlabAccessLevel: 30 } });
    const written = await developer.call('PUT', '/api/run-preferences', { scope: 'project:p1', preferences: { runner: 'codex' } });
    expect(written.status).toBe(200);
    expect(written.body).toMatchObject({ scope: 'project:p1', preferences: { runner: 'codex' }, updatedBy: 'user-a', canEdit: true });
    expect(developer.bindings).toHaveBeenCalledWith('odc_x', 'project:p1', 'g1');
  });

  it('rejects malformed preferences and cross-origin local writes', async () => {
    const t = await start();
    expect((await t.call('PUT', '/api/run-preferences', { scope: 'project:p1', preferences: { agents: { codex: { model: 'a b' } } } })).status).toBe(400);
    expect((await t.call('GET', '/api/run-preferences?scope=team')).status).toBe(400);
    const local = await start({ multiUser: false, sameOrigin: false });
    expect((await local.call('PUT', '/api/run-preferences', { scope: 'project:p1', preferences: { runner: 'codex' } })).status).toBe(403);
    expect((await local.call('GET', '/api/run-preferences?scope=workspace:g1')).status).toBe(404);
  });
});

describe('appConfigPartialForSystemPreferences', () => {
  it('replaces model / reasoning and keeps service tiers', () => {
    expect(appConfigPartialForSystemPreferences(
      { agentModels: { codex: { model: 'old', reasoning: 'low', serviceTier: 'fast' }, claude: { model: 'opus' } } },
      { runner: 'claude', agents: { claude: { reasoningEffort: 'high' } } },
    )).toEqual({ agentId: 'claude', agentModels: { codex: { serviceTier: 'fast' }, claude: { reasoning: 'high' } } });
  });
});

// A web run that names no runner (the composer left it to the chain) resolves
// project > workspace > PERSONAL > system: the personal layer is the caller's
// hub settings, read the same way for the effective answer and the run.
describe('personalRunPreferencesFromHubSettings', () => {
  it('reads defaultAgentId / agentModels from a hub settings body', () => {
    expect(personalRunPreferencesFromHubSettings({ settings: { defaultAgentId: 'codex', agentModels: { codex: { model: 'gpt-5', reasoning: 'high' } } } }))
      .toEqual({ runner: 'codex', agents: { codex: { model: 'gpt-5', reasoningEffort: 'high' } } });
    expect(personalRunPreferencesFromHubSettings({ settings: {} })).toEqual({});
    expect(personalRunPreferencesFromHubSettings(null)).toBeNull();
    expect(personalRunPreferencesFromHubSettings({ settings: 'x' })).toBeNull();
  });
});
