import { describe, expect, it, vi } from 'vitest';

import { parseHubConfig } from '../src/server/config.js';
import { DirectoryService } from '../src/server/directory-service.js';
import type { GitLabClient, GitLabGroup } from '../src/server/gitlab.js';
import type { HubStore, StoreBatch, UserRow } from '../src/server/store.js';

const user: UserRow = {
  id: 'u-1',
  gitlabId: 101,
  gitlabUsername: 'alice',
  email: 'alice@example.test',
  name: 'Alice',
  avatarUrl: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function group(id: number): GitLabGroup {
  return {
    id,
    name: `Group ${id}`,
    full_name: `Root / Group ${id}`,
    full_path: `root/group-${String(id).padStart(2, '0')}`,
    path: `group-${id}`,
    parent_id: 1,
  };
}

describe('eligible GitLab group discovery', () => {
  it('projects a cache-miss lookup when a forced picker refresh joins it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const listGroups = vi.fn(async () => {
      await gate;
      return [group(10)];
    });
    const applyBatch = vi.fn(async (_batch: StoreBatch) => ({ outbox: [] }));
    const service = new DirectoryService({
      store: {
        listMemberships: async () => [],
        getWorkspace: async () => null,
        applyBatch,
      } as unknown as HubStore,
      gitlab: {
        listGroups,
        getGroupMember: async () => ({ id: user.gitlabId!, username: 'alice', name: 'Alice', access_level: 40 }),
      } as unknown as GitLabClient,
      config: parseHubConfig({}),
    });

    const cacheMiss = service.listEligibleGroups(user, 'token', { minAccessLevel: 30 });
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledOnce());
    const pickerRefresh = service.listEligibleGroups(user, 'token', { minAccessLevel: 30, refresh: true });
    release();
    await Promise.all([cacheMiss, pickerRefresh]);

    expect(listGroups).toHaveBeenCalledOnce();
    expect(applyBatch).toHaveBeenCalledOnce();
    expect(applyBatch.mock.calls[0]![0].members).toEqual(expect.arrayContaining([
      expect.objectContaining({ workspaceId: 'g10', userId: user.id, gitlabAccessLevel: 40 }),
    ]));
  });

  it('coalesces concurrent refreshes and bounds membership lookups', async () => {
    const groups = Array.from({ length: 24 }, (_, index) => group(index + 10));
    let active = 0;
    let peak = 0;
    const listGroups = vi.fn(async (_token: string, _input: unknown, signal?: AbortSignal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      return groups;
    });
    const getGroupMember = vi.fn(async (_token: string, groupId: number, _userId: number, signal?: AbortSignal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { id: user.gitlabId!, username: 'alice', name: 'Alice', access_level: groupId % 2 === 0 ? 40 : 30 };
    });
    const service = new DirectoryService({
      store: {
        listMemberships: async () => [],
        getWorkspace: async () => null,
        applyBatch: async () => ({ outbox: [] }),
      } as unknown as HubStore,
      gitlab: { listGroups, getGroupMember } as unknown as GitLabClient,
      config: parseHubConfig({}),
    });

    const [first, second] = await Promise.all([
      service.listEligibleGroups(user, 'token', { minAccessLevel: 30, refresh: true }),
      service.listEligibleGroups(user, 'token', { minAccessLevel: 30, refresh: true }),
    ]);

    expect(first).toEqual(second);
    expect(first).toHaveLength(24);
    expect(listGroups).toHaveBeenCalledTimes(1);
    expect(getGroupMember).toHaveBeenCalledTimes(24);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);

    await service.listEligibleGroups(user, 'token', { minAccessLevel: 30 });
    expect(listGroups).toHaveBeenCalledTimes(1);
  });
});
