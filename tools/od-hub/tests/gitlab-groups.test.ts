import { afterEach, describe, expect, it } from 'vitest';

import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';
import { CONTROL_KEY, seededStore, startHub } from './helpers.js';

/**
 * F14b §5 — `GET /api/v1/me/gitlab/groups` (T5-j). Default data: Alice is
 * owner (50) of g1000 "design", maintainer (40) of g2000 "platform", guest (10)
 * in g3000, developer (30) in the subgroup 1001; Bob is developer in g1000.
 */
const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

async function fx(options: Parameters<typeof startGitLabHub>[0] = {}): Promise<GitLabHubFixture> {
  const created = await startGitLabHub(options);
  fixtures.push(created);
  return created;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const groups = (f: GitLabHubFixture, key: string, query = '') => fetch(`${f.hubUrl}/api/v1/me/gitlab/groups${query}`, { headers: bearer(key) });
const groupListCalls = (f: GitLabHubFixture) => f.gitlab.requests.filter((r) => r.path.startsWith('/api/v4/groups?'));

type GroupsBody = {
  personal: { workspaceId: string; fullPath: string | null; mergePolicy: string };
  items: Array<{ id: number; fullPath: string; fullName: string; accessLevel: number; workspaceId: string; mergePolicy: string; requiredApprovals: number }>;
  page: number;
  perPage: number;
  total: number;
};

describe('GET /api/v1/me/gitlab/groups', () => {
  it('lists groups at or above the Developer floor with mergePolicy folded in; personal first; odr_ allowed', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    // Store a policy on g1000 first so the fold is observable.
    await fetch(`${f.hubUrl}/api/v1/workspaces/g1000/settings`, {
      method: 'PUT', headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' }, body: JSON.stringify({ mergePolicy: 'direct_merge', revision: 0 }),
    });
    await fetch(`${f.hubUrl}/api/v1/workspaces/g2000/settings`, {
      method: 'PUT', headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' }, body: JSON.stringify({ mergePolicy: 'requires_approval', requiredApprovals: 3, revision: 0 }),
    });
    const res = await groups(f, alice.runtimeKey);
    expect(res.status).toBe(200);
    const body = (await res.json()) as GroupsBody;
    expect(body.personal).toEqual({ workspaceId: `u${ALICE.id}`, fullPath: ALICE.username, mergePolicy: 'direct_merge' });
    expect(body.items.map((i) => i.fullPath)).toEqual(['design', 'design/sub', 'platform']);
    expect(body.items).toEqual([
      { id: 1000, fullPath: 'design', fullName: 'Design Team', accessLevel: 50, workspaceId: 'g1000', workspaceMemberId: expect.any(String), lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: null },
      { id: 1001, fullPath: 'design/sub', fullName: 'Design Team / Sub', accessLevel: 30, workspaceId: 'g1001', workspaceMemberId: expect.any(String), lifecycleState: 'active', mergePolicy: 'requires_approval', requiredApprovals: 1, parentId: 1000, isWorkspace: true, projectCreationLevel: null },
      { id: 2000, fullPath: 'platform', fullName: 'Platform', accessLevel: 40, workspaceId: 'g2000', workspaceMemberId: expect.any(String), lifecycleState: 'active', mergePolicy: 'requires_approval', requiredApprovals: 3, parentId: null, isWorkspace: true, projectCreationLevel: null },
    ]);
    expect(body).toMatchObject({ page: 1, perPage: 100, total: 3 });
    // Nothing token-shaped on the wire.
    expect(JSON.stringify(body)).not.toContain('gl-access');
  });

  it('carries each group\'s GitLab project_creation_level, so a Developer can tell where they may create', async () => {
    const f = await fx();
    f.gitlab.groups.get(1001)!.project_creation_level = 'developer';
    f.gitlab.groups.get(2000)!.project_creation_level = 'maintainer';
    const alice = await loginViaHttp(f, ALICE.id);
    const body = (await (await groups(f, alice.runtimeKey, '?refresh=1')).json()) as { items: Array<{ id: number; projectCreationLevel: unknown }> };
    expect(body.items.map((i) => [i.id, i.projectCreationLevel])).toEqual([[1000, null], [1001, 'developer'], [2000, 'maintainer']]);
  });

  it('clamps minAccessLevel to >= 30 (never below Developer) and honours the config floor when higher', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const low = (await (await groups(f, alice.controlKey, '?minAccessLevel=10')).json()) as GroupsBody;
    expect(low.items.map((i) => i.id)).toEqual([1000, 1001, 2000]);
    const asked = groupListCalls(f).at(-1)!;
    expect(asked.path).toContain('min_access_level=30');
    const high = (await (await groups(f, alice.controlKey, '?minAccessLevel=40&refresh=1')).json()) as GroupsBody;
    expect(high.items.map((i) => i.id)).toEqual([1000, 2000].filter((id) => id !== 1001));
    expect(groupListCalls(f).at(-1)!.path).toContain('min_access_level=40');
    expect((await groups(f, alice.controlKey, '?minAccessLevel=abc')).status).toBe(400);
    expect((await groups(f, alice.controlKey, '?page=0')).status).toBe(400);
    expect((await groups(f, alice.controlKey, '?perPage=101')).status).toBe(400);

    const floor = await fx({ env: { GITLAB_MIN_ACCESS_LEVEL: '40' } });
    const owner = await loginViaHttp(floor, ALICE.id);
    const floored = (await (await groups(floor, owner.controlKey, '?minAccessLevel=10')).json()) as GroupsBody;
    expect(floored.items.map((i) => i.id)).toEqual([1000, 2000]);
    expect(groupListCalls(floor).at(-1)!.path).toContain('min_access_level=40');
  });

  it('caches per (user, minAccessLevel) for 30 s; refresh=1 and the clock bypass it; a member sees their own view', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    // The directory refresh on login-time calls also lists groups; count from here.
    await groups(f, alice.controlKey);
    const before = groupListCalls(f).length;
    await groups(f, alice.controlKey);
    await groups(f, alice.controlKey);
    expect(groupListCalls(f).length).toBe(before);
    await groups(f, alice.controlKey, '?refresh=1');
    expect(groupListCalls(f).length).toBe(before + 1);
    f.clock.now = new Date(f.clock.now.getTime() + 31_000);
    await groups(f, alice.controlKey);
    expect(groupListCalls(f).length).toBe(before + 2);
    const bobBody = (await (await groups(f, bob.runtimeKey)).json()) as GroupsBody;
    expect(bobBody.items.map((i) => ({ id: i.id, accessLevel: i.accessLevel }))).toEqual([{ id: 1000, accessLevel: 30 }]);
    expect(bobBody.personal.workspaceId).toBe(`u${BOB.id}`);
  });

  it('projects a newly eligible nested Group into the directory in the same forced picker read', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    f.gitlab.addGroup({
      id: 4000,
      name: 'new-destination',
      full_name: 'Design Team / New destination',
      full_path: 'design/new-destination',
      path: 'new-destination',
      parent_id: 1000,
      members: { [ALICE.id]: 40 },
    });

    const response = await groups(f, alice.controlKey, '?minAccessLevel=40&refresh=1');
    expect(response.status).toBe(200);
    const body = (await response.json()) as GroupsBody & {
      items: Array<GroupsBody['items'][number] & { workspaceMemberId: string | null; lifecycleState: string; isWorkspace: boolean }>;
    };
    expect(body.items.find((item) => item.id === 4000)).toMatchObject({
      fullPath: 'design/new-destination',
      workspaceId: 'g4000',
      workspaceMemberId: expect.any(String),
      lifecycleState: 'active',
      isWorkspace: true,
    });
    expect(await f.store.getMembership(alice.user.id, 'g4000')).toMatchObject({
      gitlabAccessLevel: 40,
      role: 'admin',
    });
  });

  it('no grant and insufficient scope require reconnect; unauthenticated is 401', async () => {
    const seeded = await startHub(seededStore(), { grantGitLabScope: false });
    try {
      const res = await fetch(`${seeded.url}/api/v1/me/gitlab/groups`, { headers: bearer(CONTROL_KEY) });
      expect(res.status).toBe(428);
      expect(await res.json()).toEqual({ error: 'gitlab_scope_upgrade_required' });
      expect((await fetch(`${seeded.url}/api/v1/me/gitlab/groups`)).status).toBe(401);
    } finally {
      await seeded.hub.close();
    }
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const grant = (await f.store.getOAuthGrant(alice.user.id))!;
    await f.store.putOAuthGrant({ ...grant, scope: 'read_user' });
    const res = await groups(f, alice.controlKey);
    expect(res.status).toBe(428);
    expect(await res.json()).toEqual({ error: 'gitlab_scope_upgrade_required' });
  });

  it('a GitLab 401 mid-list triggers one forced refresh and then succeeds; a rejected refresh is 401; an outage is 503', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    await groups(f, alice.controlKey);
    const refreshCalls = () => f.gitlab.requests.filter((r) => r.path === '/oauth/token' && r.body.includes('grant_type=refresh_token')).length;
    expect(refreshCalls()).toBe(0);
    // GitLab forgets the access token but the hub still believes in it.
    f.gitlab.expireAccessTokens();
    const res = await groups(f, alice.controlKey, '?refresh=1');
    expect(res.status).toBe(200);
    expect(refreshCalls()).toBe(1);
    expect(((await res.json()) as GroupsBody).items).toHaveLength(3);

    f.gitlab.expireAccessTokens();
    f.gitlab.refreshOutageStatus = 502;
    expect((await groups(f, alice.controlKey, '?refresh=1')).status).toBe(503);
    expect(await f.store.authenticate(alice.controlKey, f.clock.now)).not.toBeNull();
    f.gitlab.refreshOutageStatus = null;
    f.gitlab.failRefresh = true;
    const dead = await groups(f, alice.controlKey, '?refresh=1');
    expect(dead.status).toBe(401);
    expect(await f.store.getOAuthGrant(alice.user.id)).toBeNull();
  });

  it('a GitLab 5xx during the LIST itself (not the refresh) is 503 gitlab_unavailable, keys intact; recovers when GitLab returns', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    await groups(f, alice.controlKey);
    f.gitlab.apiOutageStatus = 502;
    const down = await groups(f, alice.controlKey, '?refresh=1');
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: 'gitlab_unavailable' });
    expect(await f.store.authenticate(alice.controlKey, f.clock.now)).not.toBeNull();
    f.gitlab.apiOutageStatus = null;
    expect((await groups(f, alice.controlKey, '?refresh=1')).status).toBe(200);
  });

  // Since e6f5e3ce64 a missing grant is a reconnect (428), not an empty list.
  it('a user whose grant was removed is told to reconnect without touching GitLab', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    await f.store.deleteOAuthGrant(alice.user.id);
    const before = groupListCalls(f).length;
    const res = await groups(f, alice.controlKey, '?refresh=1');
    expect(res.status).toBe(428);
    expect(await res.json()).toEqual({ error: 'gitlab_scope_upgrade_required' });
    expect(groupListCalls(f).length).toBe(before);
  });
});

describe('POST /api/v1/workspaces', () => {
  it('creates the backing GitLab group and immediately mirrors an owner Workspace', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const res = await fetch(`${f.hubUrl}/api/v1/workspaces`, {
      method: 'POST',
      headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'AI Platform', path: 'ai-platform', visibility: 'private' }),
    });
    expect(res.status).toBe(201);
    const body = await res.json() as {
      workspace: { workspaceId: string; workspaceName: string; workspaceType: string; role: string; memberStatus: string };
      gitlab: { id: number; fullPath: string; visibility: string };
    };
    expect(body.gitlab).toMatchObject({ fullPath: 'ai-platform', visibility: 'private' });
    expect(body.workspace).toMatchObject({
      workspaceId: `g${body.gitlab.id}`,
      workspaceName: 'AI Platform',
      workspaceType: 'team',
      role: 'owner',
      memberStatus: 'active',
    });
    expect(f.gitlab.groups.get(body.gitlab.id)?.members[ALICE.id]).toBe(50);
    expect((await f.store.listAudit(body.workspace.workspaceId)).some((row) => row.action === 'workspace_create')).toBe(true);

    const duplicate = await fetch(`${f.hubUrl}/api/v1/workspaces`, {
      method: 'POST',
      headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Again', path: 'ai-platform' }),
    });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: 'workspace_path_taken' });
  });
});
