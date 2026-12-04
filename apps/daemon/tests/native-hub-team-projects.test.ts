import { describe, expect, it } from 'vitest';
import {
  createNativeHubTeamProjectCatalog,
  createNativeHubTeamProjectCatalogClient,
  createScopedNativeHubTeamProjectCatalogClientCache,
  shouldUseNativeHubTeamProjectCatalog,
} from '../src/collab/native-hub-team-projects.js';

const PRINCIPAL_A = {
  memberId: 'member-a',
  teamId: 'team-a',
  role: 'member' as const,
  lifecycleState: 'active' as const,
};

describe('native Hub team-project catalog adapter', () => {
  it('gets one published project through the exact workspace-scoped command', async () => {
    const calls: Array<{ args: string[]; workspaceId: string | undefined }> = [];
    const catalog = createNativeHubTeamProjectCatalog({
      run: async (args, workspaceId) => {
        calls.push({ args, workspaceId });
        return JSON.stringify({
          projectId: 'p1',
          ownerMemberId: 'wm-owner',
          displayName: 'Electric Studio 2',
          syncState: 'synced',
          publishedVersionId: 'version-1',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-02T00:00:00.000Z',
        });
      },
    });

    await expect(catalog.get('p1', 'team-captured')).resolves.toMatchObject({
      projectId: 'p1',
      ownerMemberId: 'wm-owner',
      name: 'Electric Studio 2',
    });
    expect(calls).toEqual([{
      args: ['get', 'p1', '--json'],
      workspaceId: 'team-captured',
    }]);
  });

  it('returns null only for the authoritative not-found error', async () => {
    const calls: string[][] = [];
    const catalog = createNativeHubTeamProjectCatalog({
      run: async (args) => {
        calls.push(args);
        throw new Error(
          'get team project: API request failed with status 404: team_project_not_found',
        );
      },
    });

    await expect(catalog.get('missing', 'team-1')).resolves.toBeNull();
    expect(calls).toEqual([['get', 'missing', '--json']]);
  });

  it.each([
    'unknown command "get" for "team-projects"',
    'get team project: API request failed with status 404',
    'get team project: API request failed with status 401: unauthenticated',
    'get team project: API request failed with status 403: workspace_forbidden',
    'get team project: API request failed with status 500',
    'connect ECONNRESET',
  ])('does not hide %s behind another catalog request', async (message) => {
    let calls = 0;
    const catalog = createNativeHubTeamProjectCatalog({
      run: async () => {
        calls += 1;
        throw new Error(message);
      },
    });

    await expect(catalog.get('p1', 'team-1')).rejects.toThrow(message);
    expect(calls).toBe(1);
  });

  it('uses an explicitly captured workspace for catalog reads', async () => {
    const calls: Array<{ args: string[]; workspaceId: string | undefined }> = [];
    const client = createNativeHubTeamProjectCatalogClient({
      run: async (args, workspaceId) => {
        calls.push({ args, workspaceId });
        return JSON.stringify({ projects: [] });
      },
    });

    await expect(client.list(PRINCIPAL_A)).resolves.toEqual([]);
    expect(calls).toEqual([{ args: ['list'], workspaceId: 'team-a' }]);
  });

  it('maps rich records without conflating catalog and project timestamps', async () => {
    const client = createNativeHubTeamProjectCatalogClient({
      run: async () => JSON.stringify({
        projects: [{
          id: 'catalog-row-1',
          workspaceId: 'team-a',
          projectId: 'project-a',
          resourceId: 'resource-a',
          ownerMemberId: 'owner-a',
          displayName: 'Renamed by owner',
          syncState: 'synced',
          publishedVersionId: 'version-1',
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-04T09:30:00.000Z',
          metadata: { updatedAt: 1785776400000 },
        }],
      }),
    });

    await expect(client.list(PRINCIPAL_A)).resolves.toEqual([
      expect.objectContaining({
        projectId: 'project-a',
        displayName: 'Renamed by owner',
        publishedVersionId: 'version-1',
        updatedAt: '2026-08-04T09:30:00.000Z',
        originProjectUpdatedAt: 1785776400000,
      }),
    ]);
  });

  it('partitions cached reads by the complete captured principal', async () => {
    const calls: string[] = [];
    const cached = createScopedNativeHubTeamProjectCatalogClientCache({
      list: async (principal) => {
        calls.push(`${principal.teamId}:${principal.memberId}`);
        return [];
      },
      upsert: async () => null,
    });
    const principalB = {
      memberId: 'member-b',
      teamId: 'team-b',
      role: 'member' as const,
      lifecycleState: 'active' as const,
    };

    await cached.list(PRINCIPAL_A);
    await cached.list(principalB);
    await cached.list(PRINCIPAL_A);

    expect(calls).toEqual(['team-a:member-a', 'team-b:member-b']);
  });

  it('invalidates the exact cached list after a successful upsert', async () => {
    let projectId = 'project-before';
    let listCalls = 0;
    const cached = createScopedNativeHubTeamProjectCatalogClientCache({
      list: async () => {
        listCalls += 1;
        return [record(projectId, 'team-a')];
      },
      upsert: async (input) => {
        projectId = input.projectId;
        return null;
      },
    });

    await expect(cached.list(PRINCIPAL_A)).resolves.toMatchObject([
      { projectId: 'project-before' },
    ]);
    await cached.upsert({
      projectId: 'project-after',
      resourceId: 'resource-project-after',
    }, PRINCIPAL_A);
    await expect(cached.list(PRINCIPAL_A)).resolves.toMatchObject([
      { projectId: 'project-after' },
    ]);
    expect(listCalls).toBe(2);
  });

  it('invalidates every member in one workspace without evicting another workspace', async () => {
    const calls: string[] = [];
    const cached = createScopedNativeHubTeamProjectCatalogClientCache({
      list: async (principal) => {
        calls.push(`${principal.teamId}:${principal.memberId}`);
        return [];
      },
      upsert: async () => null,
    });
    const principalA2 = { ...PRINCIPAL_A, memberId: 'member-a2' };
    const principalB = { ...PRINCIPAL_A, memberId: 'member-b', teamId: 'team-b' };

    await cached.list(PRINCIPAL_A);
    await cached.list(principalA2);
    await cached.list(principalB);
    cached.invalidateWorkspace('team-a');
    await cached.list(PRINCIPAL_A);
    await cached.list(principalA2);
    await cached.list(principalB);

    expect(calls).toEqual([
      'team-a:member-a',
      'team-a:member-a2',
      'team-b:member-b',
      'team-a:member-a',
      'team-a:member-a2',
    ]);
  });

  it('rejects records outside the explicit workspace', async () => {
    const client = createNativeHubTeamProjectCatalogClient({
      run: async () => JSON.stringify({ projects: [record('project-b', 'team-b')] }),
    });

    await expect(client.list(PRINCIPAL_A)).rejects.toThrow(
      /incomplete team project catalog: workspace mismatch/,
    );
  });

  it('rejects a partially parseable catalog', async () => {
    const client = createNativeHubTeamProjectCatalogClient({
      run: async () => JSON.stringify({
        projects: [record('project-valid', 'team-a'), {
          id: 'row-malformed',
          workspaceId: 'team-a',
          projectId: 'project-malformed',
        }],
      }),
    });

    await expect(client.list(PRINCIPAL_A)).rejects.toThrow(
      /incomplete team project catalog: invalid project row/,
    );
  });

  it('keeps catalog mutations on their explicit principal', async () => {
    const calls: Array<{ args: string[]; workspaceId: string | undefined }> = [];
    const catalog = createNativeHubTeamProjectCatalog({
      run: async (args, workspaceId) => {
        calls.push({ args, workspaceId });
        return '';
      },
    });

    await catalog.upsert({ projectId: 'project-a' }, PRINCIPAL_A);
    await catalog.remove('project-a', PRINCIPAL_A);

    expect(calls).toEqual([
      {
        args: ['upsert', 'project-a', '--resource-id', 'project-project-a'],
        workspaceId: 'team-a',
      },
      { args: ['remove', 'project-a'], workspaceId: 'team-a' },
    ]);
  });

  it('maps published list output into team-project DTOs', async () => {
    const catalog = createNativeHubTeamProjectCatalog({
      run: async (args, workspaceId) => {
        expect(args).toEqual(['list']);
        expect(workspaceId).toBe('team-selected');
        return JSON.stringify({
          projects: [{
            projectId: 'p1',
            ownerMemberId: 'wm-owner',
            displayName: 'Electric Studio 2',
            syncState: 'synced',
            publishedVersionId: 'version-1',
            metadata: {
              skillId: 'deck-builder',
              designSystemId: 'ds-emerald',
              createdAt: 1719820800000,
              updatedAt: 1719907200000,
              metadata: { kind: 'deck', entryFile: 'index.html' },
            },
            createdAt: '2026-07-01T00:00:00.000Z',
            updatedAt: '2026-07-02T00:00:00.000Z',
          }],
        });
      },
    });

    await expect(catalog.list('team-selected')).resolves.toEqual([{
      projectId: 'p1',
      ownerMemberId: 'wm-owner',
      sharedAt: '2026-07-01T00:00:00.000Z',
      name: 'Electric Studio 2',
      skillId: 'deck-builder',
      designSystemId: 'ds-emerald',
      createdAt: 1719820800000,
      updatedAt: 1719907200000,
      metadata: { kind: 'deck', entryFile: 'index.html' },
    }]);
  });

  it('uses the published version as the display boundary', async () => {
    const catalog = createNativeHubTeamProjectCatalog({
      run: async () => JSON.stringify({
        projects: [
          {
            projectId: 'pending',
            ownerMemberId: 'wm-owner',
            syncState: 'pending_upload',
            publishedVersionId: null,
            createdAt: '2026-07-01T00:00:00.000Z',
          },
          {
            projectId: 'failed',
            ownerMemberId: 'wm-owner',
            syncState: 'failed',
            publishedVersionId: 'version-1',
            createdAt: '2026-07-01T00:00:00.000Z',
          },
        ],
      }),
    });

    await expect(catalog.list('team-selected')).resolves.toEqual([
      expect.objectContaining({ projectId: 'failed' }),
    ]);
  });

  it('preserves whether publishedVersionId is absent, null, or a version id', async () => {
    const client = createNativeHubTeamProjectCatalogClient({
      run: async () => JSON.stringify({
        projects: [
          record('absent', 'team-a'),
          { ...record('empty', 'team-a'), publishedVersionId: null },
          { ...record('published', 'team-a'), publishedVersionId: 'version-1' },
        ],
      }),
    });

    const records = await client.list(PRINCIPAL_A);
    expect(records[0]).not.toHaveProperty('publishedVersionId');
    expect(records[1]).toHaveProperty('publishedVersionId', null);
    expect(records[2]).toHaveProperty('publishedVersionId', 'version-1');
  });

  it('uses native Hub commands for upsert and remove', async () => {
    const calls: string[][] = [];
    const catalog = createNativeHubTeamProjectCatalog({
      run: async (args) => {
        calls.push(args);
        return '{}';
      },
    });

    await catalog.upsert({
      projectId: 'p1',
      displayName: 'Electric Studio 2',
      syncState: 'pending_upload',
      lastSyncedVersionId: 'v2',
      metadata: {
        skillId: 'deck-builder',
        designSystemId: 'ds-emerald',
        metadata: { kind: 'deck' },
      },
    }, PRINCIPAL_A);
    await catalog.remove('p1', PRINCIPAL_A);

    expect(calls).toEqual([
      [
        'upsert',
        'p1',
        '--resource-id',
        'project-p1',
        '--display-name',
        'Electric Studio 2',
        '--sync-state',
        'pending_upload',
        '--last-synced-version-id',
        'v2',
        '--metadata-json',
        JSON.stringify({
          skillId: 'deck-builder',
          designSystemId: 'ds-emerald',
          metadata: { kind: 'deck' },
        }),
      ],
      ['remove', 'p1'],
    ]);
  });

  it('selects the native Hub source and transport', () => {
    expect(shouldUseNativeHubTeamProjectCatalog({
      OD_WORKSPACE_CONTEXT_SOURCE: 'hub',
    })).toBe(true);
    expect(shouldUseNativeHubTeamProjectCatalog({
      OD_TEAM_PROJECTS_TRANSPORT: 'hub',
    })).toBe(true);
    expect(shouldUseNativeHubTeamProjectCatalog({
      OD_RESOURCE_TRANSPORT: 'hub',
    })).toBe(true);
  });
});

function record(projectId: string, workspaceId: string) {
  return {
    id: `row-${projectId}`,
    workspaceId,
    projectId,
    resourceId: `resource-${projectId}`,
    ownerMemberId: 'owner',
    displayName: projectId,
    syncState: 'synced' as const,
    lastSyncedVersionId: null,
    createdAt: '2026-07-01T00:00:00.000Z',
    originProjectUpdatedAt: null,
    updatedAt: '2026-07-01T00:00:00.000Z',
    access: {
      canView: true,
      canComment: true,
      canEdit: false,
      frozen: false,
    },
  };
}
