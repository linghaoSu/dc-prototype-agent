// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkspacePermissions, normalizePrototypeStateReference, type ProjectTabsState, type WorkspaceCollabContext } from '@open-design/contracts';
import type { ProjectWorkspaceScopeState } from '../../src/collab/useProjectWorkspaceScope';

import { ProjectView } from '../../src/components/ProjectView';
import { navigate } from '../../src/router';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { setMemorySubject } from '../helpers/memory-auth-session';
import type {
  AgentInfo,
  AppConfig,
  Conversation,
  DesignSystemSummary,
  Project,
  SkillSummary,
} from '../../src/types';
import {
  cacheTabsLocally,
  createConversation,
  listConversations,
  listMessages,
  loadTabs,
} from '../../src/state/projects';
import { fetchPreviewComments, fetchProjectFiles } from '../../src/providers/registry';

vi.mock('../../src/i18n', () => ({
  useI18n: () => ({
    locale: 'en',
    setLocale: () => undefined,
    t: (key: string) => key,
  }),
  useT: () => (key: string) => key,
}));

vi.mock('../../src/router', () => ({
  navigate: vi.fn(),
}));

const workspaceScope = vi.hoisted(() => ({ state: { loading: true, scope: null } as ProjectWorkspaceScopeState }));
vi.mock('../../src/collab/useProjectWorkspaceScope', async original => ({
  ...await original<typeof import('../../src/collab/useProjectWorkspaceScope')>(),
  useProjectWorkspaceScope: () => workspaceScope.state,
}));

vi.mock('../../src/providers/anthropic', () => ({
  streamMessage: vi.fn(),
}));

vi.mock('../../src/providers/daemon', () => ({
  fetchChatRunStatus: vi.fn(),
  listActiveChatRuns: vi.fn().mockResolvedValue([]),
  listProjectRuns: vi.fn().mockResolvedValue([]),
  publishDaemonRunFinishedEvent: vi.fn(),
  reattachDaemonRun: vi.fn(),
  streamViaDaemon: vi.fn(),
}));

vi.mock('../../src/providers/project-events', () => ({
  useProjectFileEvents: vi.fn(),
}));

vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>(
    '../../src/providers/registry',
  );
  return {
    ...actual,
    deletePreviewComment: vi.fn(),
    fetchDesignSystem: vi.fn(),
    fetchLiveArtifacts: vi.fn().mockResolvedValue([]),
    fetchPreviewComments: vi.fn(),
    fetchProjectFiles: vi.fn().mockResolvedValue([]),
    fetchSkill: vi.fn(),
    getTemplate: vi.fn(),
    patchPreviewCommentStatus: vi.fn(),
    upsertPreviewComment: vi.fn(),
    writeProjectTextFile: vi.fn(),
  };
});

vi.mock('../../src/state/projects', async () => {
  const actual = await vi.importActual<typeof import('../../src/state/projects')>(
    '../../src/state/projects',
  );
  return {
    ...actual,
    cacheTabsLocally: vi.fn((_projectId: string, state: { tabs: string[]; active: string | null }) => state),
    createConversation: vi.fn(),
    listConversations: vi.fn(),
    listMessages: vi.fn(),
    loadTabs: vi.fn(),
    patchConversation: vi.fn(),
    patchProject: vi.fn(),
    persistTabsToDaemonNow: vi.fn(),
    saveMessage: vi.fn(),
    saveTabs: vi.fn(),
  };
});

vi.mock('../../src/components/AppChromeHeader', () => ({
  AppChromeHeader: ({ children }: { children: ReactNode }) => (
    <header>{children}</header>
  ),
}));

vi.mock('../../src/components/AvatarMenu', () => ({
  AvatarMenu: () => null,
}));

vi.mock('../../src/components/FileWorkspace', () => ({
  DESIGN_SYSTEM_TAB: '__design_system__',
  FileWorkspace: ({ tabsState, onTabsStateChange, designSystemProject, openRequest }: {
    tabsState: ProjectTabsState;
    onTabsStateChange: (state: { tabs: string[]; active: string | null }) => void;
    designSystemProject?: DesignSystemSummary | null;
    openRequest?: { name: string; nonce: number } | null;
  }) => {
    const [shareOpen, setShareOpen] = useState(false);
    useEffect(() => {
      if (!openRequest?.name) return;
      if (tabsState.active === openRequest.name && tabsState.tabs.includes(openRequest.name)) return;
      const tabs = tabsState.tabs.includes(openRequest.name)
        ? tabsState.tabs
        : [...tabsState.tabs, openRequest.name];
      onTabsStateChange({ tabs, active: openRequest.name });
    }, [onTabsStateChange, openRequest?.name, openRequest?.nonce, tabsState.tabs]);
    return (
      <div data-testid="file-workspace">
        <output data-testid="workspace-active-tab">{tabsState.active ?? ''}</output>
        <output data-testid="workspace-prototype-states">{JSON.stringify(tabsState.prototypeStates ?? [])}</output>
        <output data-testid="workspace-design-system-id">{designSystemProject?.id ?? ''}</output>
        <button type="button" data-testid="open-flow" onClick={() => onTabsStateChange({ tabs: tabsState.tabs, active: '__project_flow__' })}>Open Flow</button>
        <button type="button" data-testid="select-design-files" onClick={() => onTabsStateChange({ tabs: tabsState.tabs, active: '__design_files__' })}>Design Files</button>
        <button type="button" data-testid="select-new-file" onClick={() => onTabsStateChange({ tabs: ['chosen.html'], active: 'chosen.html' })}>Open chosen file</button>
        <button type="button" data-testid="open-project-share" onClick={() => setShareOpen(true)}>Share project</button>
        {shareOpen && (!tabsState.active || tabsState.active === '__design_files__') ? <div role="dialog">Project share</div> : null}
        <button
          type="button"
          data-testid="close-all-tabs"
          onClick={() => onTabsStateChange({ tabs: [], active: null })}
        >
          close all tabs
        </button>
      </div>
    );
  },
}));

vi.mock('../../src/components/Loading', () => ({
  CenteredLoader: () => <div data-testid="loader" />,
}));

vi.mock('../../src/components/ChatPane', () => ({
  ChatPane: () => <div data-testid="chat-pane" />,
}));

const mockedListConversations = vi.mocked(listConversations);
const mockedCreateConversation = vi.mocked(createConversation);
const mockedListMessages = vi.mocked(listMessages);
const mockedLoadTabs = vi.mocked(loadTabs);
const mockedCacheTabsLocally = vi.mocked(cacheTabsLocally);
const mockedFetchPreviewComments = vi.mocked(fetchPreviewComments);
const mockedFetchProjectFiles = vi.mocked(fetchProjectFiles);
const mockedNavigate = vi.mocked(navigate);

const config: AppConfig = {
  mode: 'api',
  apiKey: '',
  baseUrl: '',
  model: '',
  agentId: null,
  skillId: null,
  designSystemId: null,
};

const project: Project = {
  id: 'project-1',
  name: 'Project 1',
  skillId: null,
  designSystemId: null,
  createdAt: 1,
  updatedAt: 1,
};

const conversation: Conversation = {
  id: 'conv-1',
  projectId: project.id,
  title: null,
  createdAt: 1,
  updatedAt: 1,
};

function projectView(props?: {
  project?: Project;
  designSystems?: DesignSystemSummary[];
  routeFileName?: string | null;
  routeConversationId?: string | null;
  routeReviewIid?: number | null;
}) {
  return (
    <ProjectView
      project={props?.project ?? project}
      routeFileName={props?.routeFileName ?? null}
      routeConversationId={props?.routeConversationId ?? null}
      routeReviewIid={props?.routeReviewIid ?? null}
      config={config}
      agents={[] as AgentInfo[]}
      skills={[] as SkillSummary[]}
      designTemplates={[] as SkillSummary[]}
      designSystems={props?.designSystems ?? ([] as DesignSystemSummary[])}
      daemonLive
      onModeChange={vi.fn()}
      onAgentChange={vi.fn()}
      onAgentModelChange={vi.fn()}
      onRefreshAgents={vi.fn()}
      onOpenSettings={vi.fn()}
      onBack={vi.fn()}
      onClearPendingPrompt={vi.fn()}
      onTouchProject={vi.fn()}
      onProjectChange={vi.fn()}
      onProjectsRefresh={vi.fn()}
    />
  );
}

function renderProjectView(props?: Parameters<typeof projectView>[0]) { return render(projectView(props)); }

describe('ProjectView tab URL hydration', () => {
  beforeEach(() => {
    workspaceScope.state = { loading: true, scope: null };
    mockedListConversations.mockResolvedValue([conversation]);
    mockedCreateConversation.mockResolvedValue(conversation);
    mockedListMessages.mockResolvedValue([]);
    mockedLoadTabs.mockResolvedValue({ tabs: ['index.html'], active: 'index.html' });
    mockedFetchProjectFiles.mockResolvedValue([]);
    mockedFetchPreviewComments.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    authSessionStore.reset();
    vi.clearAllMocks();
  });

  it('waits for saved tabs before sending the initial routed file open request', async () => {
    let resolveTabs!: (state: ProjectTabsState) => void;
    mockedLoadTabs.mockReturnValue(new Promise(resolve => { resolveTabs = resolve; }));
    const reference = normalizePrototypeStateReference({ file: 'index.html', state: 'drawer', viewport: { width: 960, height: 640 } });
    renderProjectView({ routeFileName: reference.file });
    await screen.findByTestId('file-workspace');
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe('');
    // The empty state is a hydration placeholder, not a tab choice. Reflecting
    // it into the real router would erase the routed file before loadTabs can
    // apply the saved named tuple.
    expect(mockedNavigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ fileName: null }),
      { replace: true },
    );
    await act(async () => resolveTabs({ tabs: [reference.file], active: reference.file, prototypeStates: [reference], hasSavedState: true }));
    await waitFor(() => expect(screen.getByTestId('workspace-active-tab').textContent).toBe(reference.file));
    expect(JSON.parse(screen.getByTestId('workspace-prototype-states').textContent!)).toEqual([reference]);
    expect(mockedCacheTabsLocally).not.toHaveBeenCalled();
  });

  it.each(['open-flow', 'close-all-tabs'] as const)('preserves %s over the initial route while saved named tabs hydrate', async control => {
    let resolveTabs!: (state: ProjectTabsState) => void;
    mockedLoadTabs.mockReturnValue(new Promise(resolve => { resolveTabs = resolve; }));
    const reference = normalizePrototypeStateReference({ file: 'index.html', state: 'drawer', viewport: { width: 960, height: 640 } });
    renderProjectView({ routeFileName: reference.file });
    await screen.findByTestId('file-workspace');
    fireEvent.click(screen.getByTestId(control));
    const selected = control === 'open-flow' ? '__project_flow__' : '';
    await act(async () => resolveTabs({ tabs: [reference.file], active: reference.file, prototypeStates: [reference], hasSavedState: true }));
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe(selected);
    expect(JSON.parse(screen.getByTestId('workspace-prototype-states').textContent!)).toEqual([]);
    expect(mockedCacheTabsLocally).toHaveBeenLastCalledWith(project.id, { tabs: [], active: selected || null }, null);
  });

  it.each([
    ['open-flow', '__project_flow__', 'index.html'], ['close-all-tabs', '', 'index.html'],
    ['open-flow', '__project_flow__', null], ['close-all-tabs', '', null],
  ] as const)('preserves %s while saved tabs hydrate after the user selection (saved %s)', async (control, active, savedActive) => {
    let resolveTabs!: (state: { tabs: string[]; active: string | null; hasSavedState: boolean }) => void;
    mockedLoadTabs.mockReturnValue(new Promise(resolve => { resolveTabs = resolve; }));
    mockedFetchProjectFiles.mockResolvedValue([{ name: 'index.html', path: 'index.html', type: 'file', size: 1, mtime: 1, mime: 'text/html', kind: 'html' }]);
    renderProjectView();
    await screen.findByTestId('file-workspace');
    fireEvent.click(screen.getByTestId(control));
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe(active);
    await act(async () => resolveTabs({ tabs: savedActive ? [savedActive] : [], active: savedActive, hasSavedState: savedActive !== null }));
    await waitFor(() => expect(screen.getByTestId('workspace-active-tab').textContent).toBe(active));
    expect(mockedCacheTabsLocally).toHaveBeenLastCalledWith(project.id, { tabs: [], active: active || null }, null);
  });

  it('keeps the new project choice when the previous project hydration returns late', async () => {
    let resolveOld!: (state: { tabs: string[]; active: string | null }) => void;
    let resolveNew!: (state: { tabs: string[]; active: string | null }) => void;
    mockedLoadTabs.mockImplementation(id => new Promise(resolve => {
      if (id === project.id) resolveOld = resolve;
      else resolveNew = resolve;
    }));
    const view = renderProjectView(); await screen.findByTestId('file-workspace');
    fireEvent.click(screen.getByTestId('open-flow'));
    const nextProject = { ...project, id: 'project-2' };
    view.rerender(projectView({ project: nextProject }));
    fireEvent.click(screen.getByTestId('close-all-tabs'));
    await act(async () => resolveOld({ tabs: ['old.html'], active: 'old.html' }));
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe('');
    expect(mockedCacheTabsLocally).not.toHaveBeenCalled();
    await act(async () => resolveNew({ tabs: ['new.html'], active: 'new.html' }));
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe('');
    expect(mockedCacheTabsLocally).toHaveBeenLastCalledWith(nextProject.id, { tabs: [], active: null }, null);
  });

  it('rejects a previous workspace member hydration after B chooses Flow', async () => {
    const context: WorkspaceCollabContext = {
      workspaceId: 'team', workspaceType: 'team', workspaceMemberId: 'A', role: 'member',
      gitlabAccessLevel: 30 as const,
      memberStatus: 'active', lifecycleState: 'active', permissions: buildWorkspacePermissions({ role: 'member', gitlabAccessLevel: 30 as const, lifecycleState: 'active' }),
    };
    const memberB = { ...context, workspaceMemberId: 'B' };
    const selectMember = (current: WorkspaceCollabContext) => {
      workspaceScope.state = { loading: false, scope: { kind: 'team', projectId: project.id, workspaceId: 'team', visibility: 'personal', context: current as WorkspaceCollabContext & { workspaceType: 'team' } } };
    };
    let resolveA!: (state: { tabs: string[]; active: string | null }) => void;
    let resolveB!: (state: { tabs: string[]; active: string | null }) => void;
    mockedLoadTabs.mockImplementation((_id, current) => new Promise(resolve => {
      if (current?.workspaceMemberId === 'A') resolveA = resolve;
      else resolveB = resolve;
    }));
    selectMember(context);
    const view = renderProjectView(); await screen.findByTestId('file-workspace');
    fireEvent.click(screen.getByTestId('close-all-tabs'));
    selectMember(memberB); view.rerender(projectView());
    fireEvent.click(screen.getByTestId('open-flow'));
    await act(async () => resolveA({ tabs: ['A.html'], active: 'A.html' }));
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe('__project_flow__');
    expect(mockedCacheTabsLocally).not.toHaveBeenCalled();
    await act(async () => resolveB({ tabs: ['B.html'], active: 'B.html' }));
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe('__project_flow__');
    expect(mockedCacheTabsLocally).toHaveBeenLastCalledWith(project.id, { tabs: [], active: '__project_flow__' }, memberB);
  });

  it.each([
    ['select-design-files', false], ['close-all-tabs', false], ['select-new-file', false],
    ['select-design-files', true], ['close-all-tabs', true], ['select-new-file', true],
  ] as const)('keeps %s during a same-principal owner-to-member scope revalidation (initial read settled: %s)', async (control, hydratedBeforeSelection) => {
    const owner: WorkspaceCollabContext = {
      workspaceId: 'personal', workspaceType: 'personal', workspaceMemberId: 'A', role: 'owner',
      gitlabAccessLevel: 50 as const,
      memberStatus: 'active', lifecycleState: 'active', permissions: buildWorkspacePermissions({ role: 'owner', gitlabAccessLevel: 50 as const, lifecycleState: 'active' }),
    };
    const member = { ...owner, role: 'member' as const, permissions: buildWorkspacePermissions({ role: 'member', gitlabAccessLevel: 30 as const, lifecycleState: 'active' }) };
    const selectScope = (context: WorkspaceCollabContext) => {
      workspaceScope.state = { loading: false, scope: { kind: 'personal', projectId: project.id, workspaceId: context.workspaceId, visibility: 'personal', context: context as WorkspaceCollabContext & { workspaceType: 'personal' } } };
    };
    let resolveOwner!: (state: ProjectTabsState) => void;
    let resolveMember!: (state: ProjectTabsState) => void;
    mockedLoadTabs.mockImplementation((_id, context) => new Promise(resolve => {
      if (context?.role === 'owner') resolveOwner = resolve;
      else resolveMember = resolve;
    }));
    mockedFetchProjectFiles.mockResolvedValue([{ name: 'business.html', path: 'business.html', type: 'file', size: 1, mtime: 1, mime: 'text/html', kind: 'html' }]);
    selectScope(owner);
    const view = renderProjectView(); await screen.findByTestId('file-workspace');
    if (hydratedBeforeSelection) await act(async () => resolveOwner({ tabs: [], active: null, hasSavedState: false }));
    fireEvent.click(screen.getByTestId(control));
    const selected = control === 'select-design-files' ? '__design_files__' : control === 'select-new-file' ? 'chosen.html' : '';
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe(selected);
    selectScope(member); view.rerender(projectView());
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe(selected);
    if (!hydratedBeforeSelection) await act(async () => resolveOwner({ tabs: ['old.html'], active: 'old.html', hasSavedState: true }));
    await act(async () => resolveMember({ tabs: [], active: null, hasSavedState: false }));
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe(selected);
    expect(mockedCacheTabsLocally).toHaveBeenLastCalledWith(project.id, { tabs: control === 'select-new-file' ? ['chosen.html'] : [], active: selected || null }, member);
  });

  it.each(['principal', 'grant', 'account'] as const)('does not carry an accepted root choice across a changed %s authority', async change => {
    await setMemorySubject('actor-A');
    const owner: WorkspaceCollabContext = {
      workspaceId: 'personal', workspaceType: 'personal', workspaceMemberId: 'A', role: 'owner',
      gitlabAccessLevel: 50 as const,
      memberStatus: 'active', lifecycleState: 'active', permissions: buildWorkspacePermissions({ role: 'owner', gitlabAccessLevel: 50 as const, lifecycleState: 'active' }),
    };
    const nextContext = change === 'principal' ? { ...owner, workspaceMemberId: 'B' }
      : change === 'grant' ? { ...owner, permissions: { ...owner.permissions, canWriteSyncedFiles: false } }
        : owner;
    const selectScope = (context: WorkspaceCollabContext) => {
      workspaceScope.state = { loading: false, scope: { kind: 'personal', projectId: project.id, workspaceId: context.workspaceId, visibility: 'personal', context: context as WorkspaceCollabContext & { workspaceType: 'personal' } } };
    };
    let resolveOld!: (state: ProjectTabsState) => void;
    let resolveFresh!: (state: ProjectTabsState) => void;
    let reads = 0;
    mockedLoadTabs.mockImplementation(() => new Promise(resolve => {
      if (++reads === 1) resolveOld = resolve;
      else resolveFresh = resolve;
    }));
    selectScope(owner);
    const view = renderProjectView(); await screen.findByTestId('file-workspace');
    fireEvent.click(screen.getByTestId('select-design-files'));
    if (change === 'account') await setMemorySubject('actor-B');
    selectScope(nextContext); view.rerender(projectView());
    await waitFor(() => expect(mockedLoadTabs).toHaveBeenCalledTimes(2));
    await act(async () => resolveOld({ tabs: ['old.html'], active: 'old.html', hasSavedState: true }));
    await act(async () => resolveFresh({ tabs: ['fresh.html'], active: 'fresh.html', hasSavedState: true }));
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe('fresh.html');
    expect(mockedCacheTabsLocally).not.toHaveBeenCalled();
  });

  it('syncs a persisted active tab to the URL before the file list has hydrated', async () => {
    renderProjectView();

    await waitFor(() => {
      expect(mockedNavigate).toHaveBeenCalledWith(
        // The active conversation id is threaded into the URL alongside
        // the active tab so a reload / share preserves the conversation
        // segment of `/projects/:id/conversations/:cid/files/...`
        // (PerishCode + Codex P1 on PR #1508).
        {
          kind: 'project',
          projectId: project.id,
          conversationId: 'conv-1',
          fileName: 'index.html',
        },
        { replace: true },
      );
    });
  });

  it('passes brand-extracted backing systems to the in-project Design System tab', async () => {
    const extractedSystem: DesignSystemSummary = {
      id: 'user:baidu',
      title: '百度一下，你就知道',
      category: 'Custom',
      summary: 'Programmatic extraction from DESIGN.md.',
      swatches: [],
      surface: 'web',
      source: 'user',
      status: 'draft',
      isEditable: true,
    };
    renderProjectView({
      project: {
        ...project,
        name: '百度一下，你就知道',
        designSystemId: null,
        metadata: {
          kind: 'brand',
          importedFrom: 'brand-extraction',
          brandDesignSystemId: 'user:baidu',
        },
      },
      designSystems: [extractedSystem],
    });

    await waitFor(() => {
      expect(screen.getByTestId('workspace-design-system-id').textContent).toBe('user:baidu');
    });
  });

  it('does not auto-open the brand design system over a routed file', async () => {
    mockedLoadTabs.mockResolvedValue({ tabs: [], active: null });
    const extractedSystem: DesignSystemSummary = {
      id: 'user:baidu',
      title: '百度一下，你就知道',
      category: 'Custom',
      summary: 'Programmatic extraction from DESIGN.md.',
      swatches: [],
      surface: 'web',
      source: 'user',
      status: 'draft',
      isEditable: true,
    };
    renderProjectView({
      project: {
        ...project,
        name: '百度一下，你就知道',
        metadata: {
          kind: 'brand',
          importedFrom: 'brand-extraction',
          brandDesignSystemId: 'user:baidu',
        },
      },
      designSystems: [extractedSystem],
      routeFileName: 'brand.html',
    });

    await waitFor(() => expect(screen.getByTestId('workspace-active-tab').textContent).toBe('brand.html'));
    expect(mockedCacheTabsLocally.mock.calls.at(-1)).toEqual([
      project.id,
      { tabs: ['brand.html'], active: 'brand.html' },
      null,
    ]);
  });

  it('does not auto-open the brand design system over a persisted active tab', async () => {
    mockedLoadTabs.mockResolvedValue({ tabs: ['brand.html'], active: 'brand.html', hasSavedState: true });
    const extractedSystem: DesignSystemSummary = {
      id: 'user:baidu',
      title: '百度一下，你就知道',
      category: 'Custom',
      summary: 'Programmatic extraction from DESIGN.md.',
      swatches: [],
      surface: 'web',
      source: 'user',
      status: 'draft',
      isEditable: true,
    };
    renderProjectView({
      project: {
        ...project,
        name: '百度一下，你就知道',
        metadata: {
          kind: 'brand',
          importedFrom: 'brand-extraction',
          brandDesignSystemId: 'user:baidu',
        },
      },
      designSystems: [extractedSystem],
    });

    await waitFor(() => expect(screen.getByTestId('workspace-active-tab').textContent).toBe('brand.html'));
    expect(mockedCacheTabsLocally).not.toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({ active: '__design_system__' }),
    );
  });

  it('keeps a deep-linked review open while the project auto-selects its conversation and tab', async () => {
    // A pasted `/projects/:id/review/:iid` link loads with no conversation and
    // no file in the route. Hydration then picks the latest conversation and
    // restores the saved tab; reflecting that state into the URL must keep the
    // review, or the review page silently becomes `/conversations/:cid`.
    renderProjectView({ routeReviewIid: 7 });

    await waitFor(() => {
      expect(mockedNavigate).toHaveBeenCalledWith(
        {
          kind: 'project',
          projectId: project.id,
          conversationId: 'conv-1',
          fileName: 'index.html',
          review: 7,
        },
        { replace: true },
      );
    });
    for (const [route] of mockedNavigate.mock.calls) {
      expect(route).toMatchObject({ kind: 'project', review: 7 });
    }
  });

  it('keeps a deep-linked review open while a design-system project auto-opens its Design System tab', async () => {
    mockedLoadTabs.mockResolvedValue({ tabs: [], active: null });
    const extractedSystem: DesignSystemSummary = {
      id: 'user:baidu',
      title: 'Baidu',
      category: 'Custom',
      summary: 'Programmatic extraction from DESIGN.md.',
      swatches: [],
      surface: 'web',
      source: 'user',
      status: 'draft',
      isEditable: true,
    };
    renderProjectView({
      project: {
        ...project,
        designSystemId: null,
        metadata: { kind: 'brand', importedFrom: 'brand-extraction', brandDesignSystemId: 'user:baidu' },
      },
      designSystems: [extractedSystem],
      routeReviewIid: 3,
    });

    await waitFor(() => {
      expect(mockedNavigate).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'conv-1', fileName: '__design_system__', review: 3 }),
        { replace: true },
      );
    });
    for (const [route] of mockedNavigate.mock.calls) {
      expect(route).toMatchObject({ kind: 'project', review: 3 });
    }
  });

  it('preserves a restarted deep-linked conversation while its DB conversation list hydrates', async () => {
    // Race shape: `loadTabs` resolves and sets the active tab BEFORE
    // `listConversations` resolves and restores `activeConversationId`. The
    // route already identifies the persisted DB conversation, so the interim
    // tab sync must retain it instead of replacing
    // `/projects/:id/conversations/:cid/files/...` with `/projects/:id/files/...`.
    // Once the list resolves, the same id becomes active and remains canonical.
    let resolveConversations: (value: Conversation[]) => void = () => {};
    const conversationsPromise = new Promise<Conversation[]>((resolve) => {
      resolveConversations = resolve;
    });
    mockedListConversations.mockReturnValue(conversationsPromise);
    mockedLoadTabs.mockResolvedValue({ tabs: ['index.html'], active: 'index.html' });

    renderProjectView({ routeConversationId: conversation.id });

    // First navigate: active tab synced, conversation still loading. The
    // existing route is the only conversation authority available.
    await waitFor(() => {
      expect(mockedNavigate).toHaveBeenCalledWith(
        {
          kind: 'project',
          projectId: project.id,
          conversationId: conversation.id,
          fileName: 'index.html',
        },
        { replace: true },
      );
    });
    expect(mockedNavigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: null }),
      { replace: true },
    );

    // Now resolve the conversation list. The routed conversation is present in
    // DB and becomes the active conversation without an intermediate route loss.
    resolveConversations([conversation]);

    await waitFor(() => {
      expect(mockedNavigate).toHaveBeenCalledWith(
        {
          kind: 'project',
          projectId: project.id,
          conversationId: 'conv-1',
          fileName: 'index.html',
        },
        { replace: true },
      );
    });
  });

  it('does not reopen the primary file after the user closes the last tab', async () => {
    mockedLoadTabs.mockResolvedValue({ tabs: [], active: null });
    mockedFetchProjectFiles.mockResolvedValue([
      {
        name: 'index.html',
        path: 'index.html',
        type: 'file',
        size: 1,
        mtime: 1,
        mime: 'text/html',
        kind: 'html',
        artifactManifest: {
          version: 1,
          kind: 'html',
          title: 'Index',
          entry: 'index.html',
          renderer: 'html',
          primary: true,
          exports: ['html'],
        },
      },
    ]);

    renderProjectView();

    await waitFor(() => expect(screen.getByTestId('workspace-active-tab').textContent).toBe('index.html'));
    // Tab state persists synchronously through cacheTabsLocally (the daemon PUT
    // is debounced via persistTabsToDaemonNow); assert on the synchronous cache
    // write so the test stays deterministic without driving the debounce timer.
    expect(mockedCacheTabsLocally).toHaveBeenCalledWith(
      project.id,
      { tabs: ['index.html'], active: 'index.html' },
      null,
    );

    fireEvent.click(screen.getByTestId('close-all-tabs'));

    await waitFor(() => expect(screen.getByTestId('workspace-active-tab').textContent).toBe(''));
    await waitFor(() => {
      expect(mockedCacheTabsLocally.mock.calls.at(-1)).toEqual([
        project.id,
        { tabs: [], active: null },
        null,
      ]);
    });
    // Exactly two writes — the initial primary open and the close-all — proving
    // the primary file is not silently reopened after the last tab closes.
    expect(mockedCacheTabsLocally).toHaveBeenCalledTimes(2);
  });

  it.each(['select-design-files', 'close-all-tabs'] as const)('keeps the user %s selection and its share panel when initial files arrive late', async control => {
    mockedLoadTabs.mockResolvedValue({ tabs: [], active: null, hasSavedState: false });
    let resolveFiles!: (files: Awaited<ReturnType<typeof fetchProjectFiles>>) => void;
    mockedFetchProjectFiles.mockReturnValue(new Promise(resolve => { resolveFiles = resolve; }));
    renderProjectView();
    await screen.findByTestId('file-workspace');
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByTestId(control));
    fireEvent.click(screen.getByTestId('open-project-share'));
    expect(screen.getByRole('dialog').textContent).toBe('Project share');
    await act(async () => resolveFiles([{ name: 'business.html', path: 'business.html', type: 'file', size: 1, mtime: 1,
      mime: 'text/html', kind: 'html', artifactManifest: { version: 1, kind: 'html', title: 'Business document',
        entry: 'business.html', renderer: 'html', primary: true, exports: ['html'] } }]));
    expect(screen.getByRole('dialog').textContent).toBe('Project share');
    expect(screen.getByTestId('workspace-active-tab').textContent).toBe(control === 'select-design-files' ? '__design_files__' : '');
    expect(mockedCacheTabsLocally.mock.calls.some(([, state]) => state.active === 'business.html')).toBe(false);
  });

  it.each([
    { tabs: ['restore-me.png'], active: '__design_files__' },
    { tabs: [], active: null },
  ])('keeps a locally restored selection over the default primary file: $active', async (selection) => {
    const actual = await vi.importActual<typeof import('../../src/state/projects')>(
      '../../src/state/projects',
    );
    const cachedProjectId = `local-restoration-${selection.active ?? 'empty'}`;
    const cacheKey = `open-design:project-tabs:v2:${cachedProjectId}`;
    window.localStorage.setItem(cacheKey, JSON.stringify({ ...selection, updatedAt: 2 }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
      tabs: [], active: null, hasSavedState: false,
    }));
    let restored;
    try {
      restored = await actual.loadTabs(cachedProjectId, null, {
        reconcileNewerCacheToDaemon: false,
      });
    } finally {
      fetchSpy.mockRestore();
      window.localStorage.removeItem(cacheKey);
    }
    mockedLoadTabs.mockResolvedValue(restored);
    mockedFetchProjectFiles.mockResolvedValue([{
      name: 'restore-me.png', path: 'restore-me.png', type: 'file',
      size: 1, mtime: 1, mime: 'image/png', kind: 'image',
    }]);

    renderProjectView({ project: { ...project, id: cachedProjectId } });

    await waitFor(() => expect(mockedFetchProjectFiles).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('workspace-active-tab').textContent)
      .toBe(selection.active ?? ''));
    expect(mockedCacheTabsLocally).not.toHaveBeenCalledWith(
      cachedProjectId, expect.objectContaining({ active: 'restore-me.png' }), null,
    );
  });

  it('does not auto-open the primary file when saved tabs were explicitly empty', async () => {
    mockedLoadTabs.mockResolvedValue({ tabs: [], active: null, hasSavedState: true });
    mockedFetchProjectFiles.mockResolvedValue([
      {
        name: 'index.html',
        path: 'index.html',
        type: 'file',
        size: 1,
        mtime: 1,
        mime: 'text/html',
        kind: 'html',
        artifactManifest: {
          version: 1,
          kind: 'html',
          title: 'Index',
          entry: 'index.html',
          renderer: 'html',
          primary: true,
          exports: ['html'],
        },
      },
    ]);

    renderProjectView();

    await waitFor(() => expect(screen.getByTestId('workspace-active-tab').textContent).toBe(''));
    expect(mockedCacheTabsLocally).not.toHaveBeenCalled();
  });
});
