import { describe, expect, it, vi } from 'vitest';

import {
  buildPersistedConfig,
  isAutosaveDraftOnlyChange,
  mergeAgentModelChoice,
  projectViewAuthorizationLifetimeKey,
  projectRouteSurfaceState,
  resolveSettingsCloseConfig,
  shouldRouteToFirstRunOnboarding,
  shouldSyncMediaProvidersOnSave,
  settingsContextProject,
  settingsReturnRoute,
  settingsUsageProject,
  settingsWorkspaceIdentity,
  workspaceProjectListViewForRoute,
} from '../src/App';
import type { AppConfig, Project } from '../src/types';
import type {
  WorkspaceCollabContext,
} from '@open-design/contracts';

describe('settingsUsageProject', () => {
  const project: Project = { id: 'gitlab-project', name: 'Shared repository', skillId: null, designSystemId: null, createdAt: 1, updatedAt: 1, metadata: { kind: 'prototype', gitlab: { provider: 'gitlab', projectId: 12, namespaceId: 10, pathWithNamespace: 'group/repository', webUrl: 'https://gitlab.example.test/group/repository', defaultBranch: 'main', visibility: 'internal' } } };
  const target = { route: { kind: 'project' as const, projectId: project.id, fileName: null }, accountGeneration: 7, identityScopeKey: 'actor:A', workspaceIdentity: 'ws-1:wm-1' };
  const input = { route: { kind: 'home' as const, view: 'settings' as const }, returnTarget: target, accountGeneration: 7, identityScopeKey: 'actor:A', workspaceIdentity: 'ws-1:wm-1', projects: [project] };

  it('offers the originating GitLab project after navigation to settings', () => {
    expect(settingsUsageProject(input)).toBe(project);
    expect(settingsUsageProject({ ...input, route: target.route })).toBe(project);
  });

  it('does not carry a previous actor or account generation into settings', () => {
    expect(settingsUsageProject({ ...input, identityScopeKey: 'actor:B' })).toBeNull();
    expect(settingsUsageProject({ ...input, accountGeneration: 8 })).toBeNull();
    expect(settingsUsageProject({ ...input, identityScopeKey: null })).toBeNull();
    expect(settingsUsageProject({ ...input, workspaceIdentity: 'ws-2:wm-2' })).toBeNull();
  });

  it('does not invent an originating project on a cold settings route', () => {
    expect(settingsUsageProject({ ...input, returnTarget: null })).toBeNull();
    expect(settingsUsageProject({ ...input, route: { kind: 'home', view: 'home' } })).toBeNull();
  });

  it('does not offer removed projects or ordinary local projects as GitLab scopes', () => {
    expect(settingsUsageProject({ ...input, projects: [] })).toBeNull();
    expect(settingsUsageProject({ ...input, projects: [{ ...project, metadata: undefined }] })).toBeNull();
  });
});

describe('settingsContextProject (P3 project Runner credentials)', () => {
  const local: Project = { id: 'local-project', name: 'Checkout', skillId: null, designSystemId: null, createdAt: 1, updatedAt: 1 };
  const target = { route: { kind: 'project' as const, projectId: local.id, fileName: null }, accountGeneration: 7, identityScopeKey: 'actor:A', workspaceIdentity: 'ws-1:wm-1' };
  const input = { route: { kind: 'home' as const, view: 'settings' as const }, returnTarget: target, accountGeneration: 7, identityScopeKey: 'actor:A', workspaceIdentity: 'ws-1:wm-1', projects: [local] };

  it('offers the originating project whatever its storage', () => {
    expect(settingsContextProject(input)).toBe(local);
    expect(settingsUsageProject(input)).toBeNull();
  });

  it('keeps the same identity and generation guards as the usage scope', () => {
    expect(settingsContextProject({ ...input, identityScopeKey: 'actor:B' })).toBeNull();
    expect(settingsContextProject({ ...input, accountGeneration: 8 })).toBeNull();
    expect(settingsContextProject({ ...input, workspaceIdentity: 'ws-2:wm-2' })).toBeNull();
    expect(settingsContextProject({ ...input, returnTarget: null })).toBeNull();
  });
});

describe('projectRouteSurfaceState', () => {
  it('only shows an unbounded loader while the initial project list is loading', () => {
    expect(projectRouteSurfaceState({
      projectsLoading: true,
      hasActiveProject: false,
      daemonLive: false,
    })).toBe('loading-projects');
  });

  it('makes an absent project terminal when the daemon is unavailable', () => {
    expect(projectRouteSurfaceState({
      projectsLoading: false,
      hasActiveProject: false,
      daemonLive: false,
    })).toBe('daemon-unavailable');
  });

  it('exposes bounded deep-link failures instead of leaving the route loading forever', () => {
    expect(projectRouteSurfaceState({
      projectsLoading: false,
      hasActiveProject: false,
      daemonLive: true,
      resolutionFailure: 'missing',
    })).toBe('missing');
    expect(projectRouteSurfaceState({
      projectsLoading: false,
      hasActiveProject: false,
      daemonLive: true,
      resolutionFailure: 'materialization-failed',
    })).toBe('materialization-failed');
  });

  it('renders a loaded project regardless of stale failure metadata', () => {
    expect(projectRouteSurfaceState({
      projectsLoading: false,
      hasActiveProject: true,
      daemonLive: true,
      resolutionFailure: 'missing',
    })).toBe('ready');
  });
});

const baseConfig: AppConfig = {
  mode: 'api',
  apiKey: 'sk-test',
  apiProtocol: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-sonnet-4-5',
  apiProviderBaseUrl: 'https://api.anthropic.com',
  agentId: null,
  skillId: null,
  designSystemId: null,
};

describe('shouldRouteToFirstRunOnboarding', () => {
  it('never hijacks an explicit project deep link while daemon config is hydrating', () => {
    const unfinished = { ...baseConfig, onboardingCompleted: false };

    expect(shouldRouteToFirstRunOnboarding(unfinished, '/projects/project-a')).toBe(false);
    expect(shouldRouteToFirstRunOnboarding(unfinished, '/')).toBe(true);
  });
});

describe('projectViewAuthorizationLifetimeKey', () => {
  const projectId = 'same-project';
  const baseContext = {
    workspaceId: 'workspace-a',
    workspaceType: 'team',
    workspaceMemberId: 'member-a',
    memberStatus: 'active',
    lifecycleState: 'active',
    teamId: 'team-a',
  } as WorkspaceCollabContext;

  it('changes when any Workspace authorization field changes', () => {
    const initial = projectViewAuthorizationLifetimeKey(projectId, baseContext);

    expect(projectViewAuthorizationLifetimeKey(projectId, {
      ...baseContext,
      workspaceId: 'workspace-b',
    })).not.toBe(initial);
    expect(projectViewAuthorizationLifetimeKey(projectId, {
      ...baseContext,
      workspaceMemberId: 'member-b',
    })).not.toBe(initial);
    expect(projectViewAuthorizationLifetimeKey(projectId, {
      ...baseContext,
      role: 'admin',
    })).not.toBe(initial);
    expect(projectViewAuthorizationLifetimeKey(projectId, {
      ...baseContext,
      lifecycleState: 'locked',
    })).not.toBe(initial);
    expect(projectViewAuthorizationLifetimeKey(projectId, {
      ...baseContext,
      permissions: {
        ...baseContext.permissions,
        canShareProjects: true,
        canWriteSyncedFiles: false,
      },
    })).not.toBe(initial);
    expect(projectViewAuthorizationLifetimeKey(projectId, null)).not.toBe(initial);
  });
});

describe('mergeAgentModelChoice', () => {
  it('preserves serviceTier when an unrelated update omits the key', () => {
    expect(
      mergeAgentModelChoice(
        { model: 'gpt-5.5', reasoning: 'default', serviceTier: 'priority' },
        { reasoning: 'high' },
      ),
    ).toEqual({
      model: 'gpt-5.5',
      reasoning: 'high',
      serviceTier: 'priority',
    });
  });

  it('removes serviceTier only when the update explicitly clears it', () => {
    const merged = mergeAgentModelChoice(
      { model: 'gpt-5.5', reasoning: 'default', serviceTier: 'priority' },
      { serviceTier: undefined },
    );

    expect(merged).toEqual({
      model: 'gpt-5.5',
      reasoning: 'default',
    });
    expect(Object.prototype.hasOwnProperty.call(merged, 'serviceTier')).toBe(false);
  });
});

describe('shouldSyncMediaProvidersOnSave', () => {
  it('keeps bootstrap-style empty media maps from syncing by default', () => {
    expect(shouldSyncMediaProvidersOnSave({})).toBe(false);
  });

  it('syncs an explicit empty media map when the user save should force a clear', () => {
    expect(shouldSyncMediaProvidersOnSave({}, { force: true })).toBe(true);
  });
});

describe('buildPersistedConfig', () => {
  it('preserves onboarding completion when a stale autosave snapshot says false', () => {
    expect(
      buildPersistedConfig(
        { ...baseConfig, onboardingCompleted: false },
        { ...baseConfig, onboardingCompleted: true },
      ),
    ).toMatchObject({ onboardingCompleted: true });
  });

  it('preserves a current privacy decision when settings autosaves a stale pre-consent snapshot', () => {
    expect(
      buildPersistedConfig(
        {
          ...baseConfig,
          apiProtocol: 'google',
          privacyDecisionAt: null,
          telemetry: { metrics: true, content: true, artifactManifest: false },
        },
        {
          ...baseConfig,
          installationId: 'inst-current',
          privacyDecisionAt: 12345,
          telemetry: { metrics: false, content: false, artifactManifest: false },
        },
      ),
    ).toMatchObject({
      apiProtocol: 'google',
      installationId: 'inst-current',
      privacyDecisionAt: 12345,
      telemetry: { metrics: false, content: false, artifactManifest: false },
    });
  });
});

describe('isAutosaveDraftOnlyChange', () => {
  it('flags a real change as persist-worthy', () => {
    const flipped: AppConfig = { ...baseConfig, model: 'claude-opus-4-7' };
    expect(isAutosaveDraftOnlyChange(flipped, baseConfig)).toBe(false);
  });

  it('returns true for an identical snapshot (no-op autosave tick)', () => {
    expect(isAutosaveDraftOnlyChange(baseConfig, baseConfig)).toBe(true);
  });
});

describe('resolveSettingsCloseConfig', () => {
  it('marks onboarding complete without discarding the latest persisted draft', () => {
    expect(
      resolveSettingsCloseConfig(
        {
          ...baseConfig,
          onboardingCompleted: false,
          customInstructions: 'stale draft',
        },
        {
          ...baseConfig,
          onboardingCompleted: false,
          customInstructions: 'fresh draft',
        },
      ),
    ).toMatchObject({
      onboardingCompleted: true,
      customInstructions: 'fresh draft',
    });
  });
});

describe('workspaceProjectListViewForRoute', () => {
  // B4: the 全部项目 page (/drafts) asked the daemon for `view=drafts` only and
  // took its 团队项目 tab from the hub team catalog. A GitLab-backed Team
  // project is never in that catalog, so no member — its creator included —
  // could discover it. The page must read the projection carrying Team rows.
  it('lists Team rows on the 全部项目 page and its legacy deep link', () => {
    expect(workspaceProjectListViewForRoute({ kind: 'home', view: 'drafts' })).toBe('all');
    expect(workspaceProjectListViewForRoute({ kind: 'home', view: 'all-projects' })).toBe('all');
  });

  it('keeps Home on the recent projection and a project route on all', () => {
    expect(workspaceProjectListViewForRoute({ kind: 'home', view: 'home' })).toBe('recent');
    expect(
      workspaceProjectListViewForRoute({ kind: 'project', projectId: 'p', fileName: null } as never),
    ).toBe('all');
  });
});

describe('settingsReturnRoute', () => {
  const route = { kind: 'project' as const, projectId: 'p1', fileName: null };
  const target = { route, accountGeneration: 7, identityScopeKey: 'anon::none', workspaceIdentity: 'ws-1:wm-1' };
  const same = { returnTarget: target, accountGeneration: 7, identityScopeKey: 'anon::none', workspaceIdentity: 'ws-1:wm-1' };
  const home = { kind: 'home', view: 'home' };

  it('returns to the originating project under the same account, scope and workspace', () => {
    expect(settingsReturnRoute(same)).toBe(route);
  });

  it('fails closed to Home when the workspace changed inside Settings, even if the tab scope key did not', () => {
    expect(settingsReturnRoute({ ...same, workspaceIdentity: 'ws-2:wm-2' })).toEqual(home);
    expect(settingsReturnRoute({ ...same, workspaceIdentity: '' })).toEqual(home);
  });

  it('fails closed on an account generation or scope change, and without a target', () => {
    expect(settingsReturnRoute({ ...same, accountGeneration: 8 })).toEqual(home);
    expect(settingsReturnRoute({ ...same, identityScopeKey: 'u1::ws-1' })).toEqual(home);
    expect(settingsReturnRoute({ ...same, identityScopeKey: null })).toEqual(home);
    expect(settingsReturnRoute({ ...same, returnTarget: null })).toEqual(home);
  });

  it('derives the workspace identity from the selected workspace and membership', () => {
    expect(settingsWorkspaceIdentity(null)).toBe('');
    expect(settingsWorkspaceIdentity({ workspaceId: 'ws-1', workspaceMemberId: 'wm-1' })).toBe('ws-1:wm-1');
  });
});
