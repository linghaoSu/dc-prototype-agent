// F14d §5 step 3 — merge policy is fail-CLOSED: a group project whose hub
// workspace cannot be resolved is never `direct_merge`; the client cannot name
// a workspace; publish re-resolves the group binding.

import { describe, expect, it } from 'vitest';

import { creatableWorkspaceIdForGroup, mergePolicyFor, workspaceIdForGroup, type MergePolicyHub } from '../../src/services/gitlab/merge-policy.js';

function hub(opts: { groups?: { status: number; body?: unknown; throws?: boolean }; settings?: Record<string, { status: number; body?: unknown }> }): MergePolicyHub & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async gitlabGroups(_k, q) {
      calls.push(`groups:${q.minAccessLevel}`);
      if (opts.groups?.throws) throw new Error('boom');
      return { status: opts.groups?.status ?? 200, body: opts.groups?.body ?? { items: [] } };
    },
    async workspaceSettings(_k, id) {
      calls.push(`settings:${id}`);
      return opts.settings?.[id] ?? { status: 404, body: {} };
    },
  };
}

describe('merge policy (fail-closed)', () => {
  it('personal → direct without touching the hub', async () => {
    const h = hub({});
    expect(await mergePolicyFor(h, 'k', { namespaceKind: 'personal' })).toEqual({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    expect(h.calls).toEqual([]);
  });

  it('group with no workspaceId and no resolvable group → GITLAB_UNAVAILABLE, never direct', async () => {
    await expect(mergePolicyFor(hub({}), 'k', { namespaceKind: 'group', groupId: 10, workspaceId: null })).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE', status: 503 });
    await expect(mergePolicyFor(hub({}), 'k', { namespaceKind: 'group', groupId: null, workspaceId: null })).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE' });
    await expect(mergePolicyFor(null, 'k', { namespaceKind: 'group', groupId: 10 })).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE' });
    await expect(mergePolicyFor(hub({}), null, { namespaceKind: 'group', groupId: 10 })).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE' });
  });

  it('hub 5xx / throw on groups or settings → GITLAB_UNAVAILABLE', async () => {
    await expect(mergePolicyFor(hub({ groups: { status: 503 } }), 'k', { namespaceKind: 'group', groupId: 10 })).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE', details: expect.objectContaining({ hubStatus: 503 }) });
    await expect(mergePolicyFor(hub({ groups: { status: 200, throws: true } }), 'k', { namespaceKind: 'group', groupId: 10 })).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE' });
    const h = hub({ groups: { status: 200, body: { items: [{ id: 10, workspaceId: 'g10' }] } }, settings: { g10: { status: 500 } } });
    await expect(mergePolicyFor(h, 'k', { namespaceKind: 'group', groupId: 10 })).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE' });
  });

  it('group → re-resolved by groupId at publish (a stale persisted workspaceId is ignored); settings parsed', async () => {
    const h = hub({ groups: { status: 200, body: { items: [{ id: 10, workspaceId: 'g10-new' }] } }, settings: { 'g10-new': { status: 200, body: { mergePolicy: 'requires_approval', requiredApprovals: 2 } }, 'g10-old': { status: 200, body: { mergePolicy: 'direct_merge' } } } });
    expect(await mergePolicyFor(h, 'k', { namespaceKind: 'group', groupId: 10, workspaceId: 'g10-old' })).toEqual({ mergePolicy: 'requires_approval', requiredApprovals: 2 });
    expect(h.calls).toEqual(['groups:30', 'settings:g10-new']);
    // Unknown policy strings are the stricter one.
    const h2 = hub({ groups: { status: 200, body: { items: [{ id: 10, workspaceId: 'g10' }] } }, settings: { g10: { status: 200, body: { mergePolicy: 'whatever' } } } });
    expect(await mergePolicyFor(h2, 'k', { namespaceKind: 'group', groupId: 10 })).toEqual({ mergePolicy: 'requires_approval', requiredApprovals: 1 });
  });

  it('workspaceIdForGroup at create (membership floor 30; the Maintainer check is the scaffold\'s live step): unknown group / no binding → GITLAB_UNAVAILABLE; hit → id', async () => {
    const h = hub({ groups: { status: 200, body: { items: [{ id: 10, workspaceId: 'g10' }, { id: 11 }] } } });
    expect(await workspaceIdForGroup(h, 'k', 10, 30)).toBe('g10');
    expect(h.calls).toEqual(['groups:30']);
    await expect(workspaceIdForGroup(h, 'k', 11, 30)).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE' });
    await expect(workspaceIdForGroup(h, 'k', 12, 30)).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE' });
  });
});

describe('creatableWorkspaceIdForGroup (design-system create, project / design-system move)', () => {
  const items = [
    { id: 20, workspaceId: 'g20', accessLevel: 30, projectCreationLevel: 'developer' },
    { id: 21, workspaceId: 'g21', accessLevel: 30, projectCreationLevel: 'maintainer' },
    { id: 22, workspaceId: 'g22', accessLevel: 30, projectCreationLevel: null },
    { id: 23, workspaceId: 'g23', accessLevel: 40, projectCreationLevel: null },
    { id: 24, workspaceId: 'g24', accessLevel: 50, projectCreationLevel: 'noone' },
  ];

  it('a Developer may use a group whose project_creation_level admits Developers (lists at floor 30)', async () => {
    const h = hub({ groups: { status: 200, body: { items } } });
    expect(await creatableWorkspaceIdForGroup(h, 'k', 20)).toBe('g20');
    expect(h.calls).toEqual(['groups:30']);
    expect(await creatableWorkspaceIdForGroup(h, 'k', 23)).toBe('g23');
  });

  it('below the group\'s creation level → 403 GITLAB_MAINTAINER_REQUIRED (not a 503)', async () => {
    const h = hub({ groups: { status: 200, body: { items } } });
    for (const id of [21, 22, 24]) {
      await expect(creatableWorkspaceIdForGroup(h, 'k', id)).rejects.toMatchObject({ code: 'GITLAB_MAINTAINER_REQUIRED', status: 403 });
    }
  });

  it('an unknown group still fails closed as GITLAB_UNAVAILABLE', async () => {
    const h = hub({ groups: { status: 200, body: { items } } });
    await expect(creatableWorkspaceIdForGroup(h, 'k', 99)).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE' });
  });
});
