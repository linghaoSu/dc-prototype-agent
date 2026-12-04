// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, HubUserSettingsSnapshot } from '@open-design/contracts';

import { authSessionStore, refreshAuthSession } from '../../../src/runtime/auth/use-auth-session';
import { getUserAccountSnapshot, userAccountStore } from '../../../src/runtime/account/use-user-account';
import { hubByokProfileForRun, hubByokProfileIdForRun, resolveHubByokProfileForRun, resolveHubByokProfileIdForRun } from '../../../src/runtime/account/hub-byok-profile';

const multiUser: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '1', via: 'cookie', user: { id: '1', email: 'ada@example.test', name: 'Ada' } },
  mode: 'multi-user',
  isolation: { kind: 'process', sharedProcessAcknowledged: true },
  hubOrigin: 'https://hub.example.test',
  loginPath: '/api/auth/login',
};
const localMe: AuthMeResponse = { ...multiUser, principal: { kind: 'local-implicit' }, mode: 'local', hubOrigin: null };

const settingsBody: HubUserSettingsSnapshot = {
  settings: {
    schemaVersion: 1,
    agentEnv: {},
    agentModels: {},
    byokProfiles: [{ id: 'acme', label: 'Acme', protocol: 'anthropic', baseUrl: '', model: 'claude' }],
  },
  revision: 1,
  updatedAt: null,
  secrets: [],
  catalog: { fixed: [], prefixes: ['BYOK_API_KEY:'], idPattern: '^[a-z0-9-]{1,32}$' },
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('hub BYOK profile for a run', () => {
  beforeEach(() => {
    authSessionStore.reset();
    userAccountStore.reset();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/user/settings') return json(200, settingsBody);
      if (url === '/api/user/keys') return json(200, { keys: [] });
      throw new TypeError(`unrouted ${url}`);
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    authSessionStore.reset();
    userAccountStore.reset();
  });

  it('resolves the sole profile on a fresh tab without Settings having been opened', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiUser }));
    await refreshAuthSession();
    expect(getUserAccountSnapshot().status).toBe('idle');
    expect(hubByokProfileIdForRun()).toBeNull();
    await expect(resolveHubByokProfileIdForRun()).resolves.toBe('acme');
    expect(hubByokProfileIdForRun()).toBe('acme');
  });

  it('returns only the saved profile id for a local daemon with its own native Hub', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: { ...localMe, hubOrigin: 'https://hub.example.test' } }));
    await refreshAuthSession();
    const choice = await resolveHubByokProfileForRun();
    expect(choice).toEqual({ id: 'acme' });
    expect(hubByokProfileForRun()).toEqual(choice);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never touches /api/user/* in local mode', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    await refreshAuthSession();
    await expect(resolveHubByokProfileIdForRun()).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
