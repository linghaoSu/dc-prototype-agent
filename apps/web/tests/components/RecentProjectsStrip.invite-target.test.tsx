// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

const workspaceState = vi.hoisted(() => ({
  context: null as WorkspaceCollabContext | null,
}));

vi.mock('../../src/collab/useTeamMembers', () => ({
  useTeamMembers: () => ({ resolve: () => null }),
}));

vi.mock('../../src/collab/useWorkspaceContext', () => ({
  notifyTeamProjectsChanged: vi.fn(),
  useWorkspaceContext: () => ({ context: workspaceState.context }),
}));

vi.mock('../../src/collab/workspace-events', () => ({
  useWorkspaceInvalidation: vi.fn(),
}));

vi.mock('../../src/providers/registry', () => ({
  fetchProjectFiles: vi.fn(async () => []),
  fetchProjectFileText: vi.fn(async () => null),
  projectFileUrl: (projectId: string, fileName: string) =>
    `/api/projects/${projectId}/files/${fileName}`,
}));

import { RecentProjectsStrip } from '../../src/components/RecentProjectsStrip';

function teamContext(): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-team',
    workspaceType: 'team',
    workspaceMemberId: 'wm-owner',
    role: 'owner',
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: {
      canInviteMembers: true,
      canShareProjects: true,
      canManageSharedResources: true,
    },
    teamId: 'team-1',
  } as unknown as WorkspaceCollabContext;
}

function renderTeamProjects() {
  return render(
    <RecentProjectsStrip
      projects={[]}
      heading="All projects"
      onOpen={() => {}}
      space="team"
    />,
  );
}

afterEach(() => {
  cleanup();
  workspaceState.context = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('RecentProjectsStrip GitLab Group member entry', () => {
  it('opens the direct member form for an authorized team owner', () => {
    workspaceState.context = teamContext();
    renderTeamProjects();

    fireEvent.click(screen.getByRole('button', { name: /Invite teammates|邀请同事/ }));

    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('hides the entry without native Group membership permission', () => {
    const context = teamContext();
    workspaceState.context = {
      ...context,
      permissions: { ...context.permissions, canInviteMembers: false },
    } as WorkspaceCollabContext;
    renderTeamProjects();

    expect(screen.queryByRole('button', { name: /Invite teammates|邀请同事/ })).toBeNull();
  });

  it('hides the entry from ordinary members', () => {
    workspaceState.context = { ...teamContext(), role: 'member' } as WorkspaceCollabContext;
    renderTeamProjects();

    expect(screen.queryByRole('button', { name: /Invite teammates|邀请同事/ })).toBeNull();
  });

  it('does not expose GitLab Group membership management in a personal workspace', () => {
    workspaceState.context = {
      ...teamContext(),
      workspaceType: 'personal',
    } as WorkspaceCollabContext;
    renderTeamProjects();

    expect(screen.queryByRole('button', { name: /Invite teammates|邀请同事/ })).toBeNull();
  });
});
