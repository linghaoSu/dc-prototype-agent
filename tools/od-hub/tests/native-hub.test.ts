import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HubServer } from '../src/server/http.js';
import type { MemoryHubStore } from '../src/server/memory-store.js';
import { CONTROL_KEY, OTHER_KEY, PERSONAL_WORKSPACE, TEAM_WORKSPACE, authHeaders, startHub } from './helpers.js';

const workspaceHeader = 'x-design-loom-workspace-id';
let hub: HubServer;
let url: string;
let store: MemoryHubStore;
beforeEach(async () => { ({ hub, url, store } = await startHub()); });
afterEach(async () => { await hub.close(); });

function request(headers: Record<string, string>) {
  return fetch(`${url}/api/v1/collab/sync-digest`, { headers });
}

describe('native hub capability discovery', () => {
  it('reports only implemented native capabilities publicly without an identity', async () => {
    const response = await fetch(`${url}/api/v1/capabilities`);
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({ schemaVersion: 1, protocol: 'design-loom-hub', workspaceHeader });
    expect(body.capabilities).toEqual(['gitlab-authority-v1', 'workspace-authority-fresh-v1', 'user-settings-cas-v1', 'user-secrets-v1', 'resources-cas-v1', 'collaboration-v1', 'review-events-v1']);
    expect(body.authentication).toEqual({ gitlab: false, controlKeys: true });
    expect(body.invocationSourceHeader).toBe('x-design-loom-invocation-source');
    expect(body).not.toHaveProperty('user');
    expect(JSON.stringify(body)).not.toContain('999999');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it('returns the authenticated identity without legacy account metadata', async () => {
    const me = await fetch(`${url}/api/v1/me`, { headers: authHeaders() });
    expect(await me.json()).toEqual({ user: { id: 'u1', email: 'alice@example.test', name: 'Alice' }, admin: false });
  });

});

describe('native workspace headers preserve bearer/GitLab authority', () => {
  it('uses the native workspace header through the real membership gate', async () => {
    const response = await request({ ...authHeaders(), [workspaceHeader]: TEAM_WORKSPACE });
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty('membersToken');
  });

  it('accepts the advertised native header through the shared request helper', async () => {
    expect((await request(authHeaders(CONTROL_KEY, TEAM_WORKSPACE))).status).toBe(200);
  });

  it.each(['', 'bad id!', 'g42,g42'])('rejects malformed native scope %j', async (value) => {
    const response = await request({ ...authHeaders(CONTROL_KEY), [workspaceHeader]: value });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_workspace_header' });
  });

  it('does not grant another bearer access to the selected workspace', async () => {
    const response = await request({ ...authHeaders(OTHER_KEY), [workspaceHeader]: PERSONAL_WORKSPACE });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'workspace_not_authorized' });
  });

  it('fails closed for revoked credentials and removed membership using the native header', async () => {
    store.revokeKey(CONTROL_KEY);
    expect((await request({ ...authHeaders(), [workspaceHeader]: TEAM_WORKSPACE })).status).toBe(401);
    store.removeMember('u2', TEAM_WORKSPACE);
    expect((await request({ ...authHeaders(OTHER_KEY), [workspaceHeader]: TEAM_WORKSPACE })).status).toBe(403);
  });
});
