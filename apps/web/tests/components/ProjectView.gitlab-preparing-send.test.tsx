// @vitest-environment jsdom
// Production 2026-11-04 (infer-prototype): a GitLab team project created from
// Home was sent to while GitLab did not list its creator on the new
// repository yet. The daemon refused the first saves, the client dropped the
// refusals, and the original request vanished from every later prompt rebuilt
// from history. Two invariants:
//   - while `/collab/status` says `repository_preparing`, sends are queued
//     (not refused, not lost) and go out by themselves once it is ready;
//   - a refused save marks the message unsaved and the next send saves it
//     again, in order, before its own turn.

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { forwardRef, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectView } from '../../src/components/ProjectView';
import type { ProjectWorkspaceScopeState } from '../../src/collab/useProjectWorkspaceScope';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import type {
  AgentInfo,
  AppConfig,
  ChatMessage,
  Conversation,
  Project,
} from '../../src/types';

const listConversations = vi.fn();
const listMessages = vi.fn();
const fetchPreviewComments = vi.fn();
const loadTabs = vi.fn();
const fetchProjectFiles = vi.fn();
const fetchLiveArtifacts = vi.fn();
const fetchChatRunStatus = vi.fn();
const listActiveChatRuns = vi.fn();
const listProjectRuns = vi.fn();
const streamViaDaemon = vi.fn();
const saveMessage = vi.fn();
const createConversation = vi.fn();
const fetchBrands = vi.fn();

const workspaceScopeMocks = vi.hoisted(() => {
  const personalContext = (): WorkspaceCollabContext => ({
    workspaceId: 'workspace-personal',
    workspaceMemberId: 'member-personal',
    workspaceType: 'personal',
    role: 'owner',
    gitlabAccessLevel: 50,
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: {
      canManageMembers: true,
      canInviteMembers: true,
      canShareProjects: true,
      canWriteSyncedFiles: true,
      canViewWorkspaceSettings: true,
      canManageSharedResources: true,
    },
  } as WorkspaceCollabContext);
  return {
    personalContext,
    ambientContext: null as WorkspaceCollabContext | null,
    projectScope: {
      loading: false,
      scope: {
        kind: 'personal' as const,
        projectId: 'project-1',
        workspaceId: 'workspace-personal',
        visibility: 'personal' as const,
        context: personalContext(),
      },
    } as ProjectWorkspaceScopeState,
  };
});

const projectCollabMocks = vi.hoisted(() => ({
  viewerOnly: false,
  writerAuthority: 'allowed' as 'allowed' | 'denied' | 'pending',
  readOnlyReason: null as string | null,
}));

vi.mock('../../src/analytics/provider', () => ({
  useAnalytics: () => ({ track: vi.fn() }),
}));

vi.mock('../../src/i18n', () => ({
  useI18n: () => ({ locale: 'zh-CN', setLocale: () => undefined, t: (key: string) => key }),
  useT: () => (key: string) => key,
}));

vi.mock('../../src/router', () => ({ navigate: vi.fn() }));

vi.mock('../../src/providers/anthropic', () => ({ streamMessage: vi.fn() }));

vi.mock('../../src/collab/useWorkspaceContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/collab/useWorkspaceContext')>()),
  useWorkspaceContext: () => ({
    context: workspaceScopeMocks.ambientContext,
    loading: false,
  }),
  lastResolvedWorkspaceContext: () => workspaceScopeMocks.ambientContext,
}));

vi.mock('../../src/collab/useProjectWorkspaceScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/collab/useProjectWorkspaceScope')>()),
  useProjectWorkspaceScope: () => workspaceScopeMocks.projectScope,
}));

vi.mock('../../src/collab/useProjectCollab', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/collab/useProjectCollab')>()),
  useProjectCollab: () => ({
    enabled: false,
    member: null,
    present: [],
    publishedVersion: null,
    syncState: 'local_only',
    viewerOnly: projectCollabMocks.viewerOnly,
    isOwner: true,
    writerAuthority: projectCollabMocks.writerAuthority,
    readOnlyReason: projectCollabMocks.readOnlyReason,
    ownerDisplayName: null,
    ownerRole: null,
    refreshPresence: vi.fn(),
    checkStatusNow: vi.fn(),
  }),
}));

vi.mock('../../src/providers/daemon', () => ({
  GENERIC_DAEMON_DISCONNECT_CODE: 'GENERIC_DAEMON_DISCONNECT',
  GENERIC_DAEMON_DISCONNECT_MESSAGE: 'daemon stream disconnected before run completed',
  fetchChatRunStatus: (...args: unknown[]) => fetchChatRunStatus(...args),
  listActiveChatRuns: (...args: unknown[]) => listActiveChatRuns(...args),
  listProjectRuns: (...args: unknown[]) => listProjectRuns(...args),
  publishDaemonRunFinishedEvent: vi.fn(),
  reattachDaemonRun: vi.fn(),
  streamViaDaemon: (...args: unknown[]) => streamViaDaemon(...args),
  launchAntigravityOauth: vi.fn(),
}));

vi.mock('../../src/providers/project-events', () => ({
  useProjectFileEvents: vi.fn(),
}));

vi.mock('../../src/runtime/brands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/runtime/brands')>()),
  fetchBrands: (...args: unknown[]) => fetchBrands(...args),
}));

vi.mock('../../src/providers/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/registry')>()),
  deletePreviewComment: vi.fn(),
  fetchDesignSystem: vi.fn(),
  fetchLiveArtifacts: (...args: unknown[]) => fetchLiveArtifacts(...args),
  fetchPreviewComments: (...args: unknown[]) => fetchPreviewComments(...args),
  fetchProjectFiles: (...args: unknown[]) => fetchProjectFiles(...args),
  fetchSkill: vi.fn(),
  getTemplate: vi.fn(),
  patchPreviewCommentStatus: vi.fn(),
  upsertPreviewComment: vi.fn(),
  writeProjectTextFile: vi.fn(),
}));

vi.mock('../../src/state/projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/state/projects')>()),
  createConversation: (...args: unknown[]) => createConversation(...args),
  deleteConversation: vi.fn(),
  listConversations: (...args: unknown[]) => listConversations(...args),
  listMessages: (...args: unknown[]) => listMessages(...args),
  loadTabs: (...args: unknown[]) => loadTabs(...args),
  patchConversation: vi.fn(),
  patchProject: vi.fn(),
  persistTabsToDaemonNow: vi.fn(),
  saveMessage: (...args: unknown[]) => saveMessage(...args),
  saveTabs: vi.fn(),
  cacheTabsLocally: (_projectId: string, state: unknown) => state,
}));

vi.mock('../../src/components/AppChromeHeader', () => ({
  AppChromeHeader: ({ children }: { children: ReactNode }) => <header>{children}</header>,
}));
vi.mock('../../src/components/AvatarMenu', () => ({ AvatarMenu: () => null }));
vi.mock('../../src/components/Loading', () => ({ CenteredLoader: () => null }));
vi.mock('../../src/components/FileWorkspace', () => ({
  DESIGN_SYSTEM_TAB: '__design_system__',
  FileWorkspace: () => <div data-testid="file-workspace" />,
}));


const chatSurface = vi.hoisted(() => ({
  props: null as null | {
    onSend?: (prompt: string, attachments: unknown[], commentAttachments: unknown[]) => unknown;
  },
}));

vi.mock('../../src/components/AssistantMessage', () => ({
  AssistantMessage: ({ message }: { message: ChatMessage }) => (
    <output data-testid={`history-${message.id}`}>{JSON.stringify(message)}</output>
  ),
}));
vi.mock('../../src/components/ChatComposer', () => ({
  ChatComposer: forwardRef((_props, _ref) => <div data-testid="composer" />),
}));

vi.mock('../../src/components/ChatPane', () => ({
  ChatPane: (props: {
    activeConversationId?: string | null;
    messages?: ChatMessage[];
    queuedItems?: Array<{ id: string; prompt: string }>;
    composerHint?: string | null;
    onSend?: (prompt: string, attachments: unknown[], commentAttachments: unknown[]) => unknown;
  }) => {
    chatSurface.props = props;
    return (
      <section>
        <output data-testid="active-conversation">{props.activeConversationId ?? ''}</output>
        <output data-testid="queued-prompts">{(props.queuedItems ?? []).map((item) => item.prompt).join('|')}</output>
        <output data-testid="composer-hint">{props.composerHint ?? ''}</output>
        <output data-testid="user-turns">
          {(props.messages ?? [])
            .filter((message) => message.role === 'user')
            .map((message) => `${message.content}${message.saveFailed ? ' [unsaved]' : ''}`)
            .join('|')}
        </output>
      </section>
    );
  },
}));
const project: Project = {
  id: 'project-1',
  name: 'Project',
  skillId: null,
  designSystemId: null,
  createdAt: 1,
  updatedAt: 1,
};

const conversation: Conversation = {
  id: 'conv-a',
  projectId: project.id,
  title: 'A',
  createdAt: 1,
  updatedAt: 1,
};

const localConfig: AppConfig = {
  mode: 'daemon',
  apiProtocol: 'openai',
  apiKey: '',
  baseUrl: '',
  model: '',
  agentId: 'agent-1',
  agentModels: {},
  skillId: null,
  designSystemId: null,
};

const agents = [
  { id: 'agent-1', name: 'OpenCode', bin: 'opencode', available: true, models: [] },
] as unknown as AgentInfo[];

function projectViewElement() {
  return (
    <ProjectView
      project={project}
      routeFileName={null}
      config={localConfig}
      agents={agents}
      skills={[]}
      designTemplates={[]}
      designSystems={[]}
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

async function waitForConversation() {
  await waitFor(() =>
    expect(screen.getByTestId('active-conversation').textContent).toBe('conv-a'),
  );
}

/** The daemon's message rows for conv-a, in arrival order (position = max + 1). */
let stored: ChatMessage[] = [];
/** How many more user-message PUTs the daemon refuses (a project still preparing). */
let refuseUserSaves = 0;
let runs = 0;

beforeEach(() => {
  chatSurface.props = null;
  window.localStorage.clear();
  window.sessionStorage.clear();
  stored = [];
  refuseUserSaves = 0;
  runs = 0;
  workspaceScopeMocks.ambientContext = workspaceScopeMocks.personalContext();
  projectCollabMocks.viewerOnly = false;
  projectCollabMocks.writerAuthority = 'allowed';
  projectCollabMocks.readOnlyReason = null;
  listConversations.mockResolvedValue([conversation]);
  createConversation.mockResolvedValue(conversation);
  listMessages.mockImplementation(async () => []);
  fetchPreviewComments.mockResolvedValue([]);
  fetchProjectFiles.mockResolvedValue([]);
  fetchLiveArtifacts.mockResolvedValue([]);
  fetchBrands.mockResolvedValue([]);
  loadTabs.mockResolvedValue({ tabs: [], active: null });
  fetchChatRunStatus.mockResolvedValue(null);
  listActiveChatRuns.mockResolvedValue([]);
  listProjectRuns.mockResolvedValue([]);
  saveMessage.mockImplementation(async (_projectId: string, _conversationId: string, message: ChatMessage, options?: { createOnly?: boolean; onOutcome?: (outcome: unknown) => void }) => {
    if (message.role === 'user' && refuseUserSaves > 0) {
      refuseUserSaves -= 1;
      options?.onOutcome?.({ ok: false, status: 503, code: 'GITLAB_PROJECT_PREPARING' });
      return null;
    }
    const existing = stored.findIndex((row) => row.id === message.id);
    const { saveFailed: _clientOnly, ...row } = message;
    if (existing >= 0) {
      if (!options?.createOnly) stored[existing] = row as ChatMessage;
    } else {
      stored.push(row as ChatMessage);
    }
    options?.onOutcome?.({ ok: true, message: row });
    return row;
  });
  // A run that is created and finishes at once; it never pins the user row
  // (the daemon only pins on a run it accepts after the refusals here).
  streamViaDaemon.mockImplementation(async (options: { onRunCreated?: (runId: string) => void; handlers: { onDone: (text: string) => void } }) => {
    runs += 1;
    options.onRunCreated?.(`run-${runs}`);
    options.handlers.onDone('ok');
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function send(prompt: string) {
  return act(async () => {
    await chatSurface.props?.onSend?.(prompt, [], []);
  });
}

function storedUserTurns(): string[] {
  return stored.filter((row) => row.role === 'user').map((row) => row.content);
}

describe('a GitLab project that is still being prepared does not lose the first request', () => {
  it('two refused saves, then a third send: all three user turns are stored in order and the next prompt carries the original request', async () => {
    const original = '这是前端已经实现的功能：推理控制台、模型列表、调用日志——按这个做一版原型';
    refuseUserSaves = 2;
    const view = render(projectViewElement());
    await waitForConversation();

    await send(original);
    await waitFor(() => expect(screen.getByTestId('user-turns').textContent).toContain(`${original} [unsaved]`));
    await send('功能清单');
    await waitFor(() => expect(screen.getByTestId('user-turns').textContent).toContain('功能清单 [unsaved]'));
    expect(storedUserTurns()).toEqual([]);

    await send('继续');
    await waitFor(() => expect(storedUserTurns()).toEqual([original, '功能清单', '继续']));
    await waitFor(() => expect(screen.getByTestId('user-turns').textContent).not.toContain('[unsaved]'));

    // The next turn's prompt is rebuilt from what the daemon stored.
    listMessages.mockImplementation(async () => stored);
    view.unmount();
    render(projectViewElement());
    await waitForConversation();
    await waitFor(() => expect(screen.getByTestId('user-turns').textContent).toBe(`${original}|功能清单|继续`));
    await send('再细化一下');
    await waitFor(() => expect(runs).toBe(4));
    const history = (streamViaDaemon.mock.calls.at(-1)?.[0] as { history: ChatMessage[] }).history;
    expect(history.map((message) => message.content)).toContain(original);
  });

  it('while the project is preparing a send is queued with a notice, and goes out by itself once it is ready', async () => {
    projectCollabMocks.readOnlyReason = 'repository_preparing';
    const view = render(projectViewElement());
    await waitForConversation();
    expect(screen.getByTestId('composer-hint').textContent).toBe('chat.projectPreparing');

    await send('做一版推理控制台原型');
    expect(screen.getByTestId('queued-prompts').textContent).toBe('做一版推理控制台原型');
    expect(streamViaDaemon).not.toHaveBeenCalled();
    expect(saveMessage).not.toHaveBeenCalled();

    projectCollabMocks.readOnlyReason = null;
    view.rerender(projectViewElement());
    await waitFor(() => expect(streamViaDaemon).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('queued-prompts').textContent).toBe(''));
    expect(screen.getByTestId('composer-hint').textContent).toBe('');
    await waitFor(() => expect(storedUserTurns()).toEqual(['做一版推理控制台原型']));
  });
});
