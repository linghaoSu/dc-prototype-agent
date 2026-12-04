import { describe, expect, it } from 'vitest';
import {
  buildWorkspacePermissions,
  type WorkspaceCollabContext,
} from '@open-design/contracts';

import { workspaceEventsUrl } from '../src/collab/workspace-events';

function teamContext(): WorkspaceCollabContext {
  return {
    workspaceId: 'workspace-a',
    workspaceType: 'team',
    workspaceMemberId: 'member-a',
    role: 'member',
    gitlabAccessLevel: 30 as const,
    memberStatus: 'active',
    lifecycleState: 'active',
    teamId: 'team-a',
    permissions: buildWorkspacePermissions({
      role: 'member',
      gitlabAccessLevel: 30 as const,
      lifecycleState: 'active',
    }),
  };
}

describe('workspace invalidation EventSource scope', () => {
  it('encodes the exact workspace/member pair into the browser-owned URL', () => {
    const url = workspaceEventsUrl(teamContext());
    if (!url) throw new Error('expected a scoped workspace events URL');
    const parsed = new URL(url, 'https://od.local');
    expect(parsed.pathname).toBe('/api/workspace/events');
    expect(parsed.searchParams.get('workspaceId')).toBe('workspace-a');
    expect(parsed.searchParams.get('workspaceMemberId')).toBe('member-a');
  });

  it('does not create a headerless workspace stream without a resolved identity', () => {
    expect(workspaceEventsUrl(null)).toBeNull();
  });
});
