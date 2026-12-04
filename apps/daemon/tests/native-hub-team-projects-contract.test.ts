import { describe, expect, it } from 'vitest';

import type { ResourceHubPrincipal } from '../src/collab/resource-principal.js';
import {
  projectResourceIdFor,
  projectSyncStateToNativeHub,
  nativeHubProjectSyncStateToProject,
} from '../src/integrations/native-hub-team-projects.js';

const principalA: ResourceHubPrincipal = {
  memberId: 'member-a',
  teamId: 'team-1',
  role: 'admin',
  lifecycleState: 'active',
};

const principalB: ResourceHubPrincipal = {
  memberId: 'member-b',
  teamId: 'team-1',
  role: 'admin',
  lifecycleState: 'active',
};

describe('team project catalog identity', () => {
  it('derives collision-safe project resource ids from the workspace principal', () => {
    expect(projectResourceIdFor('landing', principalA)).not.toBe(
      projectResourceIdFor('landing', principalB),
    );
    expect(projectResourceIdFor('landing', principalA)).toMatch(
      /^project-[A-Za-z0-9_-]+$/,
    );
  });

  it('maps local and native Hub sync states without an HTTP client', () => {
    expect(projectSyncStateToNativeHub('sync_failed')).toBe('failed');
    expect(nativeHubProjectSyncStateToProject('synced')).toBe('synced');
    expect(nativeHubProjectSyncStateToProject('syncing')).toBe('pending_upload');
  });
});
