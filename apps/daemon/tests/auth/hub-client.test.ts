// F12a §2.3 — hub client methods added for the `/api/user/*` passthrough. Each
// hits the documented method/path, encodes the name/id, carries the control
// key as a bearer, never throws on status, and reports `status: 0` on abort.

import { describe, expect, it } from 'vitest';

import { createHubClient, type FetchLike } from '../../src/auth/hub-client.js';

const KEY = 'odc_' + 'k'.repeat(40);

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | null };

function recordingFetch(status: number, body: unknown = { ok: true }): { fetch: FetchLike; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({
      url,
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, seen };
}

describe('hub client F12a methods', () => {
  it('uses native Hub GitLab Group member mutation and roster endpoints', async () => {
    const { fetch, seen } = recordingFetch(200, { ok: true });
    const hub = createHubClient('https://hub.example.test/', fetch);

    await hub.workspaceMemberGrant(KEY, 'ws/a', {
      target: { kind: 'username', username: 'alice' },
      accessRole: 'maintainer',
    });
    expect(seen[0]).toMatchObject({
      url: 'https://hub.example.test/api/v1/workspaces/ws%2Fa/members',
      method: 'POST',
    });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(seen[0]!.body!)).toEqual({
      target: { kind: 'username', username: 'alice' },
      accessRole: 'maintainer',
    });

    await hub.workspaceMembers(KEY, 'ws-team-1');
    expect(seen[1]).toMatchObject({
      url: 'https://hub.example.test/api/v1/collab/members',
      method: 'GET',
    });
    expect(seen[1]!.headers['x-design-loom-workspace-id']).toBe('ws-team-1');
  });

  it('settingsPut → PUT /api/v1/me/settings with JSON body and bearer', async () => {
    const { fetch, seen } = recordingFetch(200, { revision: 2, updatedAt: 'now' });
    const hub = createHubClient('https://hub.example.test/', fetch);
    const result = await hub.settingsPut(KEY, { settings: { schemaVersion: 1 }, revision: 1 });
    expect(result).toEqual({ status: 200, body: { revision: 2, updatedAt: 'now' } });
    expect(seen[0]).toMatchObject({ url: 'https://hub.example.test/api/v1/me/settings', method: 'PUT' });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.headers['content-type']).toBe('application/json');
    expect(JSON.parse(seen[0]!.body!)).toEqual({ settings: { schemaVersion: 1 }, revision: 1 });
  });

  it('secretPut / secretDelete encode the name (colon in BYOK_API_KEY:acme)', async () => {
    const { fetch, seen } = recordingFetch(200, { name: 'BYOK_API_KEY:acme', tail: 'cret', created: true });
    const hub = createHubClient('https://hub.example.test', fetch);
    await hub.secretPut(KEY, 'BYOK_API_KEY:acme', 'sk-secret');
    expect(seen[0]).toMatchObject({ url: 'https://hub.example.test/api/v1/me/secrets/BYOK_API_KEY%3Aacme', method: 'PUT' });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(seen[0]!.body!)).toEqual({ value: 'sk-secret' });

    await hub.secretDelete(KEY, 'BYOK_API_KEY:acme');
    expect(seen[1]).toMatchObject({ url: 'https://hub.example.test/api/v1/me/secrets/BYOK_API_KEY%3Aacme', method: 'DELETE', body: null });
    expect(seen[1]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('keys / keyDelete', async () => {
    const { fetch, seen } = recordingFetch(200, { keys: [] });
    const hub = createHubClient('https://hub.example.test', fetch);
    await hub.keys(KEY);
    expect(seen[0]).toMatchObject({ url: 'https://hub.example.test/api/v1/me/keys', method: 'GET' });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    await hub.keyDelete(KEY, 'key/with slash');
    expect(seen[1]).toMatchObject({ url: 'https://hub.example.test/api/v1/me/keys/key%2Fwith%20slash', method: 'DELETE' });
  });

  it('never throws on 4xx/5xx and reports status 0 on abort', async () => {
    const { fetch } = recordingFetch(409, { error: 'resource_version_conflict', revision: 7 });
    const hub = createHubClient('https://hub.example.test', fetch);
    expect(await hub.settingsPut(KEY, { settings: {}, revision: 1 })).toEqual({ status: 409, body: { error: 'resource_version_conflict', revision: 7 } });
    const five = createHubClient('https://hub.example.test', recordingFetch(500, { error: 'boom' }).fetch);
    expect((await five.keys(KEY)).status).toBe(500);

    const aborting: FetchLike = async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    };
    const dead = createHubClient('https://hub.example.test', aborting);
    expect(await dead.secretDelete(KEY, 'X')).toEqual({ status: 0, error: 'timeout' });
    const network: FetchLike = async () => { throw new TypeError('fetch failed'); };
    expect(await createHubClient('https://hub.example.test', network).keyDelete(KEY, 'k')).toEqual({ status: 0, error: 'network' });
  });
});
