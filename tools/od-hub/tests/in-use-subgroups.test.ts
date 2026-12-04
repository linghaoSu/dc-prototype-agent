import { afterEach, describe, expect, it } from 'vitest';

import type { SideEffects } from '../src/server/store.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * GITLAB_WORKSPACE_GROUP_MODE=in-use-subgroups: every top-level group is a
 * Workspace; a subgroup becomes one only once it is used through OD — adopted,
 * created here, or already holding hub content. Default data: Alice is a
 * developer in the subgroup design/sub (1001) and owner of design (1000).
 */
const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});
const noEffects = (): SideEffects => ({});
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

async function fx(storeKind: 'memory' | 'sqlite'): Promise<GitLabHubFixture> {
  const f = await startGitLabHub({ store: storeKind, env: { GITLAB_WORKSPACE_GROUP_MODE: 'in-use-subgroups' } });
  fixtures.push(f);
  return f;
}
async function directoryIds(f: GitLabHubFixture, key: string): Promise<string[]> {
  const { items } = await (await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: bearer(key) })).json() as { items: Array<{ workspaceId: string; memberStatus: string }> };
  return items.filter((i) => i.memberStatus === 'active').map((i) => i.workspaceId);
}
const post = (f: GitLabHubFixture, key: string, body: unknown) => fetch(`${f.hubUrl}/api/v1/workspaces`, {
  method: 'POST', headers: { ...bearer(key), 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe.each(['memory', 'sqlite'] as const)('in-use-subgroups (%s)', (storeKind) => {
  it('lists an unused subgroup as pickable but not as a Workspace; adopting it makes it one', async () => {
    const f = await fx(storeKind);
    const alice = await loginViaHttp(f, ALICE.id);
    expect(await directoryIds(f, alice.controlKey)).toEqual([`u${ALICE.id}`, 'g1000', 'g2000']);

    const groups = await (await fetch(`${f.hubUrl}/api/v1/me/gitlab/groups`, { headers: bearer(alice.controlKey) })).json() as { items: Array<{ id: number; isWorkspace: boolean; parentId: number | null }> };
    expect(groups.items.map((g) => [g.id, g.parentId, g.isWorkspace])).toEqual([[1000, null, true], [1001, 1000, false], [2000, null, true]]);

    const adopt = await post(f, alice.controlKey, { groupId: 1001 });
    expect(adopt.status).toBe(200);
    expect(((await adopt.json()) as { workspace: { workspaceId: string } }).workspace.workspaceId).toBe('g1001');
    expect(await directoryIds(f, alice.controlKey)).toEqual([`u${ALICE.id}`, 'g1000', 'g1001', 'g2000']);
  });

  it('refuses to adopt a group the caller is not a member of', async () => {
    const f = await fx(storeKind);
    const bob = await loginViaHttp(f, BOB.id);
    expect((await post(f, bob.controlKey, { groupId: 2000 })).status).toBe(403);
  });

  it('a subgroup that already holds hub content is a Workspace without adoption', async () => {
    const f = await fx(storeKind);
    await f.store.upsertTeamProject({ workspaceId: 'g1001', projectId: 'p1', resourceId: 'r1', actorMemberId: 'm1' }, { actorCanManageAll: true }, noEffects);
    const alice = await loginViaHttp(f, ALICE.id);
    expect(await directoryIds(f, alice.controlKey)).toContain('g1001');
  });

  it('creates a subgroup under a parent the caller maintains, and it is a Workspace at once', async () => {
    const f = await fx(storeKind);
    const alice = await loginViaHttp(f, ALICE.id);
    const created = await post(f, alice.controlKey, { name: 'Mobile', path: 'mobile', parentId: 1000 });
    expect(created.status).toBe(201);
    const body = await created.json() as { workspace: { workspaceId: string }; gitlab: { id: number; fullPath: string } };
    expect(body.gitlab.fullPath).toBe('design/mobile');
    expect(await directoryIds(f, alice.controlKey)).toContain(body.workspace.workspaceId);

    // Bob is only a developer on design: GitLab refuses the subgroup.
    const bob = await loginViaHttp(f, BOB.id);
    expect((await post(f, bob.controlKey, { name: 'X', path: 'x', parentId: 1000 })).status).toBe(403);
  });
});
