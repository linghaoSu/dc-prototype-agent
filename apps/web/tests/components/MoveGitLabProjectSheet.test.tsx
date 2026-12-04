// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  ConnectProjectResponse,
  DuplicateProjectResponse,
  GitLabGroupsResponse,
  ProjectGitLabTransferResponse,
} from '@open-design/contracts';

import { MoveGitLabProjectSheet } from '../../src/components/MoveGitLabProjectSheet';
import { I18nProvider } from '../../src/i18n';
import { ProjectGitLabRequestError } from '../../src/providers/project-gitlab';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { setMemorySubject } from '../helpers/memory-auth-session';
import { workspaceContextFixture } from '../helpers/workspace-context';

beforeEach(async () => {
  authSessionStore.reset();
  await setMemorySubject('owner');
});

afterEach(() => {
  cleanup();
  authSessionStore.reset();
});

const groups: GitLabGroupsResponse = {
  personal: { workspaceId: 'personal', fullPath: 'linghao.su', mergePolicy: 'direct_merge' },
  items: [
    { id: 7, fullPath: 'ruby.hu/current', fullName: 'Current', accessLevel: 50, workspaceId: 'g7', workspaceMemberId: 'member-7', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: null },
    { id: 8, fullPath: 'ruby.hu/destination', fullName: 'Destination', accessLevel: 40, workspaceId: 'g8', workspaceMemberId: 'member-8', lifecycleState: 'active', mergePolicy: 'requires_approval', requiredApprovals: 1, parentId: null, isWorkspace: true, projectCreationLevel: null },
  ],
  page: 1,
  perPage: 100,
  total: 2,
};

const moved: ProjectGitLabTransferResponse = {
  projectId: 'p1',
  gitlab: {
    provider: 'gitlab',
    projectId: 123,
    namespaceId: 8,
    pathWithNamespace: 'ruby.hu/destination/design-system',
    webUrl: 'https://gitlab.example/ruby.hu/destination/design-system',
    defaultBranch: 'main',
    visibility: 'internal',
    namespaceKind: 'group',
    groupId: 8,
    workspaceId: 'g8',
  },
  destination: { workspaceId: 'g8', workspaceMemberId: 'member-8', workspaceType: 'team', groupId: 8 },
};

it('offers only another linked Group and transfers the repository with the source workspace authority', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'g7', workspaceMemberId: 'member-7' });
  const fetchGroups = vi.fn(async () => groups);
  const transfer = vi.fn(async () => moved);
  const onMoved = vi.fn();

  render(
    <I18nProvider initial="en">
      <MoveGitLabProjectSheet
        projectId="p1"
        projectName="Design system"
        pathWithNamespace="ruby.hu/current/design-system"
        currentGroupId={7}
        workspaceContext={workspaceContext}
        onClose={vi.fn()}
        onMoved={onMoved}
        fetchGroups={fetchGroups}
        transfer={transfer}
      />
    </I18nProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  expect(fetchGroups).toHaveBeenCalledExactlyOnceWith({ minAccessLevel: 30, refresh: true });
  const options = Array.from(screen.getByTestId('repository-namespace-select').querySelectorAll('option')).map((option) => option.textContent);
  expect(options.join(' ')).not.toContain('ruby.hu/current');
  expect(options.join(' ')).not.toContain('linghao.su');
  expect(options).toContain('Group · ruby.hu/destination');

  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  expect(screen.getByText('ruby.hu/destination/design-system')).toBeTruthy();
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  await waitFor(() => expect(onMoved).toHaveBeenCalledExactlyOnceWith(moved));
  expect(transfer).toHaveBeenCalledExactlyOnceWith('p1', { groupId: 8 }, workspaceContext);
});

it('a move destination follows the group\'s project creation level, like creating a project', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'g7', workspaceMemberId: 'member-7' });
  const developerGroups: GitLabGroupsResponse = {
    ...groups,
    items: [
      ...groups.items,
      { id: 9, fullPath: 'ruby.hu/open', fullName: 'Open', accessLevel: 30, workspaceId: 'g9', workspaceMemberId: 'member-9', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: 'developer' },
      { id: 10, fullPath: 'ruby.hu/closed', fullName: 'Closed', accessLevel: 30, workspaceId: 'g10', workspaceMemberId: 'member-10', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: 'maintainer' },
    ],
  };
  const transfer = vi.fn(async () => moved);
  render(
    <I18nProvider initial="en">
      <MoveGitLabProjectSheet
        projectId="p1"
        projectName="Design system"
        pathWithNamespace="ruby.hu/current/design-system"
        currentGroupId={7}
        workspaceContext={workspaceContext}
        onClose={vi.fn()}
        onMoved={vi.fn()}
        fetchGroups={vi.fn(async () => developerGroups)}
        transfer={transfer}
      />
    </I18nProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  const options = Array.from(screen.getByTestId('repository-namespace-select').querySelectorAll('option')).map((option) => option.textContent);
  expect(options).toContain('Group · ruby.hu/open');
  expect(options).not.toContain('Group · ruby.hu/closed');
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:9' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));
  await waitFor(() => expect(transfer).toHaveBeenCalledExactlyOnceWith('p1', { groupId: 9 }, workspaceContext));
});

it('creates an independent local project before connecting its new repository and retries without duplicating again', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'g7', workspaceMemberId: 'member-7' });
  const copy: DuplicateProjectResponse = {
    project: {
      id: 'copy-1',
      name: 'Design system Copy',
      skillId: null,
      designSystemId: null,
      metadata: { kind: 'prototype', sourceProjectId: 'p1', sourceProjectName: 'Design system' },
      createdAt: 10,
      updatedAt: 10,
      workspaceId: 'g7',
    },
    conversationId: 'conversation-copy-1',
    copiedFiles: ['app-card-layout.html'],
  };
  const connected: ConnectProjectResponse = {
    project: copy.project,
    scaffold: { state: 'pending', step: 'verify_access', code: null, attempt: 1, updatedAt: 20 },
    source: { kind: 'managed', priorVersionId: 'a'.repeat(40) },
    destination: { workspaceId: 'g8', workspaceMemberId: 'member-8' },
  };
  const ready = { ...connected, scaffold: { ...connected.scaffold, state: 'ready' as const, step: 'probe_pages' as const, updatedAt: 21 } };
  const fetchGroups = vi.fn(async () => groups);
  const fetchStatus = vi.fn(async () => ({ projectId: 'copy-1', scaffold: ready.scaffold }));
  const duplicate = vi.fn(async () => copy);
  const connect = vi.fn()
    .mockRejectedValueOnce(new ProjectGitLabRequestError(409, 'GITLAB_PROJECT_EXISTS', 'exists'))
    .mockResolvedValueOnce(connected);
  const onLocalCopyCreated = vi.fn();
  const onCopyStarted = vi.fn();
  const onOpenLocalCopy = vi.fn();

  render(
    <I18nProvider initial="en">
      <MoveGitLabProjectSheet
        projectId="p1"
        projectName="Design system"
        pathWithNamespace="ruby.hu/current/design-system"
        currentGroupId={7}
        workspaceContext={workspaceContext}
        onClose={vi.fn()}
        onMoved={vi.fn()}
        onLocalCopyCreated={onLocalCopyCreated}
        onCopyStarted={onCopyStarted}
        onOpenLocalCopy={onOpenLocalCopy}
        fetchGroups={fetchGroups}
        duplicate={duplicate}
        connect={connect}
        fetchStatus={fetchStatus}
        pollMs={0}
      />
    </I18nProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.click(screen.getByTestId('gitlab-project-copy-mode'));
  await waitFor(() => {
    const options = Array.from(screen.getByTestId('repository-namespace-select').querySelectorAll('option')).map((option) => option.textContent);
    expect(options).toContain('Group · ruby.hu/current');
    expect(options).toContain('Group · ruby.hu/destination');
    expect(options.join(' ')).not.toContain('linghao.su');
  });

  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  fireEvent.change(screen.getByTestId('copy-repository-name'), { target: { value: 'design-system-independent' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  await waitFor(() => expect(screen.getByTestId('gitlab-copy-retained')).toBeTruthy());
  expect(duplicate).toHaveBeenCalledExactlyOnceWith('p1', {}, workspaceContext);
  expect(onLocalCopyCreated).toHaveBeenCalledExactlyOnceWith(copy);
  expect(connect).toHaveBeenCalledExactlyOnceWith('copy-1', {
    namespace: { groupId: 8 },
    slug: 'design-system-independent',
  }, workspaceContext);
  expect(duplicate.mock.invocationCallOrder[0]).toBeLessThan(connect.mock.invocationCallOrder[0]!);
  expect(screen.getByText(/independent local project/i).textContent).toContain('Design system Copy');

  fireEvent.click(screen.getByTestId('open-retained-gitlab-copy'));
  expect(onOpenLocalCopy).toHaveBeenCalledExactlyOnceWith(copy);

  fireEvent.change(screen.getByTestId('copy-repository-name'), { target: { value: 'design-system-independent-2' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  await waitFor(() => expect(onCopyStarted).toHaveBeenCalledExactlyOnceWith(copy, ready, {
    teamName: 'Destination',
    pathWithNamespace: 'ruby.hu/destination/design-system-independent-2',
  }));
  expect(duplicate).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(connect).toHaveBeenLastCalledWith('copy-1', {
    namespace: { groupId: 8 },
    slug: 'design-system-independent-2',
  }, workspaceContext);
  expect(fetchStatus).toHaveBeenCalledExactlyOnceWith('copy-1', expect.objectContaining({
    workspaceId: 'g8', workspaceMemberId: 'member-8', gitlabAccessLevel: 40, role: 'admin',
  }));
});

it('clears a failed no-repository setup before retargeting the retained local copy', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'g7', workspaceMemberId: 'member-7' });
  const copy: DuplicateProjectResponse = {
    project: {
      id: 'copy-reset', name: 'Resettable Copy', skillId: null, designSystemId: null,
      metadata: { kind: 'prototype', sourceProjectId: 'p1' }, createdAt: 10, updatedAt: 10, workspaceId: 'g7',
    },
    conversationId: 'conversation-copy-reset', copiedFiles: ['app-card-layout.html'],
  };
  const pending: ConnectProjectResponse = {
    project: copy.project,
    scaffold: { state: 'pending', step: 'create_repo', code: null, attempt: 1, updatedAt: 20 },
    source: { kind: 'managed', priorVersionId: 'a'.repeat(40) },
    destination: { workspaceId: 'g8', workspaceMemberId: 'member-8' },
  };
  const ready = { ...pending, scaffold: { ...pending.scaffold, state: 'ready' as const, step: 'probe_pages' as const, updatedAt: 30 } };
  const failed = { ...pending.scaffold, state: 'failed' as const, code: 'GITLAB_PROJECT_EXISTS', updatedAt: 25 };
  const duplicate = vi.fn(async () => copy);
  const connect = vi.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(ready);
  const fetchStatus = vi.fn(async () => ({ projectId: copy.project.id, scaffold: failed }));
  const resetFailed = vi.fn(async () => ({ reset: true as const }));
  const onCopyStarted = vi.fn();

  render(
    <I18nProvider initial="en">
      <MoveGitLabProjectSheet
        projectId="p1" projectName="Design system" pathWithNamespace="ruby.hu/current/design-system"
        currentGroupId={7} workspaceContext={workspaceContext} onClose={vi.fn()} onMoved={vi.fn()}
        onCopyStarted={onCopyStarted} fetchGroups={vi.fn(async () => groups)} duplicate={duplicate}
        connect={connect} fetchStatus={fetchStatus} resetFailed={resetFailed} pollMs={0}
      />
    </I18nProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.click(screen.getByTestId('gitlab-project-copy-mode'));
  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  fireEvent.change(screen.getByTestId('copy-repository-name'), { target: { value: 'first-target' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  await waitFor(() => expect(screen.getByTestId('gitlab-copy-retained')).toBeTruthy());
  expect(resetFailed).toHaveBeenCalledExactlyOnceWith(copy.project.id, expect.objectContaining({
    workspaceId: 'g8', workspaceMemberId: 'member-8', gitlabAccessLevel: 40, role: 'admin',
  }));
  expect(onCopyStarted).not.toHaveBeenCalled();

  fireEvent.change(screen.getByTestId('copy-repository-name'), { target: { value: 'second-target' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  await waitFor(() => expect(onCopyStarted).toHaveBeenCalledExactlyOnceWith(copy, ready, {
    teamName: 'Destination', pathWithNamespace: 'ruby.hu/destination/second-target',
  }));
  expect(duplicate).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledTimes(2);
});

it('hands an unsafe failed setup to same-plan retry instead of allowing a retarget', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'g7', workspaceMemberId: 'member-7' });
  const copy: DuplicateProjectResponse = {
    project: {
      id: 'copy-unsafe', name: 'Unsafe Copy', skillId: null, designSystemId: null,
      metadata: { kind: 'prototype', sourceProjectId: 'p1' }, createdAt: 10, updatedAt: 10, workspaceId: 'g7',
    },
    conversationId: 'conversation-copy-unsafe', copiedFiles: ['app-card-layout.html'],
  };
  const pending: ConnectProjectResponse = {
    project: copy.project,
    scaffold: { state: 'pending', step: 'bootstrap', code: null, attempt: 1, updatedAt: 20 },
    source: { kind: 'managed', priorVersionId: 'a'.repeat(40) },
    destination: { workspaceId: 'g8', workspaceMemberId: 'member-8' },
  };
  const failed = { ...pending.scaffold, state: 'failed' as const, code: 'GITLAB_UNAVAILABLE', updatedAt: 25 };
  const onCopyStarted = vi.fn();

  render(
    <I18nProvider initial="en">
      <MoveGitLabProjectSheet
        projectId="p1" projectName="Design system" pathWithNamespace="ruby.hu/current/design-system"
        currentGroupId={7} workspaceContext={workspaceContext} onClose={vi.fn()} onMoved={vi.fn()}
        onCopyStarted={onCopyStarted} fetchGroups={vi.fn(async () => groups)} duplicate={vi.fn(async () => copy)}
        connect={vi.fn(async () => pending)} fetchStatus={vi.fn(async () => ({ projectId: copy.project.id, scaffold: failed }))}
        resetFailed={vi.fn(async () => { throw new ProjectGitLabRequestError(409, 'GITLAB_CONNECT_REBIND_UNSAFE', 'unsafe'); })}
        pollMs={0}
      />
    </I18nProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.click(screen.getByTestId('gitlab-project-copy-mode'));
  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  fireEvent.change(screen.getByTestId('copy-repository-name'), { target: { value: 'unsafe-target' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  await waitFor(() => expect(onCopyStarted).toHaveBeenCalledExactlyOnceWith(copy, { ...pending, scaffold: failed }, {
    teamName: 'Destination', pathWithNamespace: 'ruby.hu/destination/unsafe-target',
  }));
  expect(screen.queryByTestId('gitlab-copy-retained')).toBeNull();
});

it('reconciles an ambiguous copy POST through setup status before opening the accepted copy', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'g7', workspaceMemberId: 'member-7' });
  const copy: DuplicateProjectResponse = {
    project: {
      id: 'copy-ambiguous', name: 'Ambiguous Copy', skillId: null, designSystemId: null,
      metadata: { kind: 'prototype', sourceProjectId: 'p1' }, createdAt: 10, updatedAt: 10, workspaceId: 'g7',
    },
    conversationId: 'conversation-copy-ambiguous', copiedFiles: ['app-card-layout.html'],
  };
  const pendingProject: DuplicateProjectResponse['project'] = {
    ...copy.project,
    metadata: {
      kind: 'prototype',
      sourceProjectId: 'p1',
      gitlabConnect: {
        provider: 'gitlab' as const,
        projectId: 91,
        pathWithNamespace: 'ruby.hu/destination/accepted-copy',
        webUrl: 'https://gitlab.example/ruby.hu/destination/accepted-copy',
        defaultBranch: 'main',
        visibility: null,
        namespaceKind: 'group' as const,
        groupId: 8,
        workspaceId: 'g8',
        scaffoldedBy: 'owner',
      },
    } as DuplicateProjectResponse['project']['metadata'],
  };
  const scaffold = { state: 'pending' as const, step: 'create_repo' as const, code: null, attempt: 1, updatedAt: 20 };
  const connect = vi.fn(async () => { throw new ProjectGitLabRequestError(503, 'GITLAB_UNAVAILABLE', 'response lost after accept'); });
  const fetchStatus = vi.fn(async () => ({ projectId: copy.project.id, scaffold }));
  const fetchProject = vi.fn(async () => pendingProject);
  const onLocalCopyCreated = vi.fn();
  const onOpenLocalCopy = vi.fn();

  render(
    <I18nProvider initial="en">
      <MoveGitLabProjectSheet
        projectId="p1" projectName="Design system" pathWithNamespace="ruby.hu/current/design-system"
        currentGroupId={7} workspaceContext={workspaceContext} onClose={vi.fn()} onMoved={vi.fn()}
        onLocalCopyCreated={onLocalCopyCreated} onOpenLocalCopy={onOpenLocalCopy}
        fetchGroups={vi.fn(async () => groups)} duplicate={vi.fn(async () => copy)} connect={connect}
        fetchStatus={fetchStatus} fetchProject={fetchProject} pollMs={0}
      />
    </I18nProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.click(screen.getByTestId('gitlab-project-copy-mode'));
  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  fireEvent.change(screen.getByTestId('copy-repository-name'), { target: { value: 'accepted-copy' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  const reconciled = { ...copy, project: pendingProject };
  await waitFor(() => expect(onOpenLocalCopy).toHaveBeenCalledExactlyOnceWith(reconciled));
  expect(fetchStatus).toHaveBeenCalledExactlyOnceWith(copy.project.id, expect.objectContaining({
    workspaceId: 'g8', workspaceMemberId: 'member-8', gitlabAccessLevel: 40, role: 'admin',
  }));
  expect(fetchProject).toHaveBeenCalledExactlyOnceWith(copy.project.id, expect.objectContaining({
    workspaceId: 'g8', workspaceMemberId: 'member-8', gitlabAccessLevel: 40, role: 'admin',
  }));
  expect(onLocalCopyCreated).toHaveBeenNthCalledWith(1, copy);
  expect(onLocalCopyCreated).toHaveBeenNthCalledWith(2, reconciled);
  expect(connect.mock.invocationCallOrder[0]).toBeLessThan(fetchStatus.mock.invocationCallOrder[0]!);
  expect(fetchStatus.mock.invocationCallOrder[0]).toBeLessThan(fetchProject.mock.invocationCallOrder[0]!);
  expect(screen.getByTestId('gitlab-copy-accepted')).toBeTruthy();
  expect(screen.queryByTestId('gitlab-copy-retained')).toBeNull();
  expect(screen.getByTestId('copy-repository-name')).toHaveProperty('disabled', true);
  expect(screen.getByTestId('move-gitlab-project-cta')).toHaveProperty('disabled', true);
});

it('fails closed when both an ambiguous copy POST and its status read lose transport', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'g7', workspaceMemberId: 'member-7' });
  const copy: DuplicateProjectResponse = {
    project: {
      id: 'copy-unknown', name: 'Unknown Copy', skillId: null, designSystemId: null,
      metadata: { kind: 'prototype', sourceProjectId: 'p1' }, createdAt: 10, updatedAt: 10, workspaceId: 'g7',
    },
    conversationId: 'conversation-copy-unknown', copiedFiles: ['app-card-layout.html'],
  };
  const onOpenLocalCopy = vi.fn();

  render(
    <I18nProvider initial="en">
      <MoveGitLabProjectSheet
        projectId="p1" projectName="Design system" pathWithNamespace="ruby.hu/current/design-system"
        currentGroupId={7} workspaceContext={workspaceContext} onClose={vi.fn()} onMoved={vi.fn()}
        onOpenLocalCopy={onOpenLocalCopy} fetchGroups={vi.fn(async () => groups)}
        duplicate={vi.fn(async () => copy)}
        connect={vi.fn(async () => { throw new TypeError('connection closed'); })}
        fetchStatus={vi.fn(async () => { throw new TypeError('status connection closed'); })}
        fetchProject={vi.fn(async () => null)} pollMs={0}
      />
    </I18nProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.click(screen.getByTestId('gitlab-project-copy-mode'));
  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  fireEvent.change(screen.getByTestId('copy-repository-name'), { target: { value: 'unknown-copy' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  await waitFor(() => expect(onOpenLocalCopy).toHaveBeenCalledExactlyOnceWith(copy));
  expect(screen.getByTestId('gitlab-copy-accepted')).toBeTruthy();
  expect(screen.queryByTestId('gitlab-copy-retained')).toBeNull();
  expect(screen.getByTestId('move-gitlab-project-cta')).toHaveProperty('disabled', true);
});

it('copies a design system with the requested title and slug, never through project duplicate', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'u1', workspaceMemberId: 'member-1' });
  const fetchGroups = vi.fn(async () => groups);
  const duplicate = vi.fn();
  const connect = vi.fn();
  const copyDesignSystem = vi.fn(async () => ({
    designSystemId: 'acme-copy',
    backingProjectId: 'ds-acme-copy',
    gitlab: { ...moved.gitlab, kind: 'design-system' as const, pathWithNamespace: 'ruby.hu/destination/acme-copy' } as never,
  }));
  const onDesignSystemChanged = vi.fn();

  render(
    <I18nProvider initial="en">
      <MoveGitLabProjectSheet
        projectId="ds-acme"
        projectName="Acme"
        pathWithNamespace="linghao.su/acme"
        currentGroupId={null}
        designSystemId="user:acme"
        workspaceContext={workspaceContext}
        onClose={vi.fn()}
        onMoved={vi.fn()}
        onDesignSystemChanged={onDesignSystemChanged}
        fetchGroups={fetchGroups}
        duplicate={duplicate as never}
        connect={connect as never}
        copyDesignSystem={copyDesignSystem}
      />
    </I18nProvider>,
  );

  fireEvent.click(screen.getByTestId('gitlab-project-copy-mode'));
  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  fireEvent.change(screen.getByTestId('copy-repository-name'), { target: { value: 'acme-independent' } });
  fireEvent.click(screen.getByTestId('move-gitlab-project-cta'));

  await waitFor(() => expect(copyDesignSystem).toHaveBeenCalledExactlyOnceWith('acme', { groupId: 8, title: 'acme-independent', slug: 'acme-independent' }, workspaceContext));
  expect(duplicate).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  await waitFor(() => expect(onDesignSystemChanged).toHaveBeenCalledOnce());
});
