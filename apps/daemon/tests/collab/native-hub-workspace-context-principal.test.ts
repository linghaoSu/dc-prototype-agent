// F10d §9 — native-hub-workspace-context extensions: the per-session hub endpoint
// builder is exported, and a directory fetch that was handed a `readSession`
// does NOT poison the daemon-global expired-credential set on 401.

import { afterEach, describe, expect, it } from 'vitest';
import { nativeHubCapabilities } from '../helpers/native-hub-capabilities.js';

import {
  createNativeHubWorkspaceEventsEndpoint,
  fetchNativeHubWorkspaceDirectory,
} from '../../src/collab/native-hub-workspace-context.js';
import {
  clearNativeHubAuthorizationState,
  readNativeHubControlApiContext,
} from '../../src/integrations/native-hub-context.js';

const DAEMON_ENV = { OD_HUB_CONTROL_KEY: 'odc_' + 'd'.repeat(40), OD_HUB_URL: 'http://daemon-hub.test' };

afterEach(() => {
  clearNativeHubAuthorizationState();
});

describe('createNativeHubWorkspaceEventsEndpoint', () => {
  it('is exported and builds the endpoint from one captured session', () => {
    const endpoint = createNativeHubWorkspaceEventsEndpoint(
      { apiUrl: 'http://hub.test', controlKey: 'odc_' + 'u'.repeat(40), user: null },
      'ws-1',
    );
    expect(endpoint).toMatchObject({
      url: 'http://hub.test/api/v1/collab/events',
      workspaceId: 'ws-1',
      headers: { authorization: `Bearer odc_${'u'.repeat(40)}`, 'x-design-loom-workspace-id': 'ws-1' },
    });
    expect(createNativeHubWorkspaceEventsEndpoint(null, 'ws-1')).toBeNull();
  });
});

describe('fetchNativeHubWorkspaceDirectory with a per-principal readSession', () => {
  const unauthorized = (async (url: unknown) => new Response(JSON.stringify(new URL(String(url)).pathname === '/api/v1/capabilities' ? nativeHubCapabilities : {}), { status: new URL(String(url)).pathname === '/api/v1/capabilities' ? 200 : 401 })) as typeof fetch;

  it('a 401 for a user session does not mark the daemon credential expired', async () => {
    const before = readNativeHubControlApiContext(DAEMON_ENV, {});
    expect(before?.controlKey).toBe(DAEMON_ENV.OD_HUB_CONTROL_KEY);
    const result = await fetchNativeHubWorkspaceDirectory({
      fetch: unauthorized,
      readSession: () => ({ apiUrl: 'http://hub.test', controlKey: 'odc_' + 'u'.repeat(40), user: null }),
    });
    expect(result).toMatchObject({ ok: false, reason: 'unauthorized', status: 401 });
    expect(readNativeHubControlApiContext(DAEMON_ENV, {})?.controlKey).toBe(DAEMON_ENV.OD_HUB_CONTROL_KEY);
  });

  it('(contrast) the daemon-wide reader path still marks its own credential expired', async () => {
    const result = await fetchNativeHubWorkspaceDirectory({ fetch: unauthorized, configuredEnv: DAEMON_ENV });
    expect(result).toMatchObject({ ok: false, reason: 'unauthorized' });
    expect(readNativeHubControlApiContext(process.env, DAEMON_ENV)).toBeNull();
  });
});
