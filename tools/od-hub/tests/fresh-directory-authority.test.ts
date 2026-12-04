import { afterEach, describe, expect, it } from 'vitest';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';
import { DirectoryService } from '../src/server/directory-service.js';
import { createHttpGitLabClient } from '../src/server/gitlab.js';

const fixtures: GitLabHubFixture[] = [];
const fx = async () => { const fixture = await startGitLabHub(); fixtures.push(fixture); return fixture; };
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.close(); });
const directory = (f: GitLabHubFixture, key: string, strict = true) => fetch(f.hubUrl + '/api/v1/workspaces' + (strict ? '?fresh=required' : ''), { headers: { authorization: 'Bearer ' + key } });

describe('required fresh native workspace authority over actual HTTP', () => {
  it('waits for an older in-flight refresh and then performs its own GitLab read', async () => {
    const f = await fx(), a = await loginViaHttp(f, ALICE.id), user = (await f.store.getUser(a.user.id))!;
    const token = await f.hub.auth.ensureGitLabAccess(user);
    let release!: () => void, observed!: () => void, first = true;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { observed = resolve; });
    const gitlab = createHttpGitLabClient({ baseUrl: f.gitlab.url, clientId: 'unused', clientSecret: 'unused', fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).includes('/groups?') && first) { first = false; observed(); await held; }
      return response;
    } });
    const service = new DirectoryService({ store: f.store, gitlab, config: f.config, auth: f.hub.auth });
    const old = service.ensureFresh(user, token); await started;
    const strict = service.requireFresh(user, token);
    expect(f.gitlab.requests.filter(row => row.path.startsWith('/api/v4/groups?'))).toHaveLength(1);
    f.gitlab.groups.get(1000)!.members[ALICE.id] = 10; release();
    await Promise.all([old, strict]);
    expect(f.gitlab.requests.filter(row => row.path.startsWith('/api/v4/groups?'))).toHaveLength(2);
    expect((await service.directoryFor(user)).find(row => row.workspaceId === 'g1000')).toBeUndefined();
  });
  it('supports the fixed runtime identity, bypasses TTL and applies the existing GitLab access floor immediately', async () => {
    const f = await fx(), a = await loginViaHttp(f, ALICE.id), b = await loginViaHttp(f, BOB.id);
    const first = await directory(f, a.runtimeKey); expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ schemaVersion: 1, authority: 'fresh', userId: a.user.id });
    const own = await directory(f, b.runtimeKey); expect(await own.json()).toMatchObject({ userId: b.user.id });
    f.gitlab.groups.get(1000)!.members[ALICE.id] = 10;
    const changed = await directory(f, a.runtimeKey); expect(changed.status).toBe(200);
    const body = await changed.json() as { items: Array<{ workspaceId: string; memberStatus: string }> };
    expect(body.items.find(item => item.workspaceId === 'g1000')).toBeUndefined();
    expect(await f.store.getMembership(a.user.id, 'g1000')).toBeNull();
    expect(f.gitlab.requests.filter(row => row.path.startsWith('/api/v4/groups?'))).toHaveLength(3);
  });
  it('fails closed on GitLab outage while preserving the ordinary cached directory behavior', async () => {
    const f = await fx(), a = await loginViaHttp(f, ALICE.id);
    await directory(f, a.runtimeKey); f.gitlab.apiOutageStatus = 502;
    const strict = await directory(f, a.runtimeKey); expect(strict.status).toBe(503);
    expect(await strict.json()).toEqual({ error: 'fresh_workspace_authority_unavailable' });
    const compatible = await directory(f, a.runtimeKey, false); expect(compatible.status).toBe(200);
    expect(await compatible.json()).not.toHaveProperty('authority');
    expect(await f.store.authenticate(a.runtimeKey, f.clock.now)).not.toBeNull();
  });
  it('refuses a revoked runtime key and a GitLab session whose refresh was rejected', async () => {
    const f = await fx(), a = await loginViaHttp(f, ALICE.id), b = await loginViaHttp(f, BOB.id);
    await f.store.revokeApiKey(a.runtimeKey, f.clock.now); expect((await directory(f, a.runtimeKey)).status).toBe(401);
    f.gitlab.expireAccessTokens(); f.gitlab.failRefresh = true;
    expect((await directory(f, b.runtimeKey)).status).toBe(401);
    expect(await f.store.authenticate(b.runtimeKey, f.clock.now)).toBeNull();
  });
});
