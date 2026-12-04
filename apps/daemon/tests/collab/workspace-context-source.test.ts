// Native Hub selection depends only on explicit Native Hub configuration.

import { describe, expect, it } from 'vitest';

import { createWorkspaceContextProviderFromEnv } from '../../src/collab/native-hub-workspace-context.js';
import { shouldUseNativeHubCollabTransport } from '../../src/collab/native-hub-collab-client.js';
import { shouldUseNativeHubResourceTransport } from '../../src/collab/native-hub-resource-adapter.js';
import { shouldUseNativeHubTeamProjectCatalog } from '../../src/collab/native-hub-team-projects.js';
import { workspaceContextSourceIsHub } from '../../src/collab/workspace-context-source.js';

describe('workspaceContextSourceIsHub', () => {

  it('honours an explicit multiUser argument over the env flag', () => {
    expect(workspaceContextSourceIsHub({}, true)).toBe(true);
    expect(workspaceContextSourceIsHub({ OD_MULTI_USER: '1' }, false)).toBe(false);
  });

  it('multi-user forces native HTTP without permitting an ambient binary identity', () => {
    const env = { OD_MULTI_USER: '1' } as NodeJS.ProcessEnv;
    expect(shouldUseNativeHubCollabTransport(env)).toBe(true);
    expect(shouldUseNativeHubResourceTransport(env)).toBe(true);
    expect(shouldUseNativeHubTeamProjectCatalog(env)).toBe(true);
  });

  it('single-user with an explicit native Hub selects the shared HTTP transports', () => {
    const env = {
      OD_WORKSPACE_CONTEXT_SOURCE: 'hub',
      OD_COLLAB_TRANSPORT: 'hub',
      OD_RESOURCE_TRANSPORT: 'hub',
      OD_TEAM_PROJECTS_TRANSPORT: 'hub',
    } as NodeJS.ProcessEnv;
    expect(shouldUseNativeHubCollabTransport(env)).toBe(true);
    expect(shouldUseNativeHubResourceTransport(env)).toBe(true);
    expect(shouldUseNativeHubTeamProjectCatalog(env)).toBe(true);
  });

  it('the multi-user provider is the native authority provider (no spoofable `set`)', () => {
    const provider = createWorkspaceContextProviderFromEnv({ OD_MULTI_USER: '1' } as NodeJS.ProcessEnv, {
      readSession: () => null,
    } as never);
    expect(provider.set).toBeUndefined();
  });
});
