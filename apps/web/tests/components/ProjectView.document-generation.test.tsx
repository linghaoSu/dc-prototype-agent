// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { normalizePrototypeStateReference, type ProjectFlowResponse } from '@open-design/contracts';
import { ProjectView } from '../../src/components/ProjectView';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { listConversations, listMessages, patchConversation } from '../../src/state/projects';
import { fetchProjectFiles } from '../../src/providers/registry';
import { fetchProjectFlow } from '../../src/providers/project-flow';
import type { AgentInfo, AppConfig, Conversation, Project } from '../../src/types';

vi.mock('../../src/i18n', () => ({ useI18n: () => ({ locale: 'en', setLocale: () => undefined, t: (key: string) => key }), useT: () => (key: string) => key }));
vi.mock('../../src/router', () => ({ navigate: vi.fn() }));
vi.mock('../../src/providers/anthropic', () => ({ streamMessage: vi.fn() }));
vi.mock('../../src/providers/daemon', async original => ({ ...await original<typeof import('../../src/providers/daemon')>(),
  fetchChatRunStatus: vi.fn(), listActiveChatRuns: vi.fn().mockResolvedValue([]), listProjectRuns: vi.fn().mockResolvedValue([]),
  publishDaemonRunFinishedEvent: vi.fn(), reattachDaemonRun: vi.fn(),
  // Keep streamViaDaemon real: the assertion observes the actual POST body.
}));
vi.mock('../../src/providers/project-events', () => ({ useProjectFileEvents: vi.fn() }));
vi.mock('../../src/providers/project-flow', async original => ({ ...await original<typeof import('../../src/providers/project-flow')>(), fetchProjectFlow: vi.fn() }));
vi.mock('../../src/providers/registry', async original => ({ ...await original<typeof import('../../src/providers/registry')>(),
  deletePreviewComment: vi.fn(), fetchDesignSystem: vi.fn(), fetchSkill: vi.fn(), fetchLiveArtifacts: vi.fn().mockResolvedValue([]),
  fetchPreviewComments: vi.fn().mockResolvedValue([]), fetchProjectFiles: vi.fn().mockResolvedValue([]),
  getTemplate: vi.fn(), patchPreviewCommentStatus: vi.fn(), upsertPreviewComment: vi.fn(), writeProjectTextFile: vi.fn(),
}));
vi.mock('../../src/runtime/brands', async original => ({ ...await original<typeof import('../../src/runtime/brands')>(), fetchBrands: vi.fn().mockResolvedValue([]) }));
vi.mock('../../src/collab/useProjectWorkspaceScope', async original => ({ ...await original<typeof import('../../src/collab/useProjectWorkspaceScope')>(),
  useProjectWorkspaceScope: () => ({ loading: false, scope: null }),
}));
vi.mock('../../src/state/projects', async original => ({ ...await original<typeof import('../../src/state/projects')>(),
  createConversation: vi.fn(), listConversations: vi.fn(), listMessages: vi.fn(),
  loadTabs: vi.fn().mockResolvedValue({ tabs: [], active: null }), patchConversation: vi.fn(), patchProject: vi.fn(),
  persistTabsToDaemonNow: vi.fn(), saveMessage: vi.fn(), saveTabs: vi.fn(),
}));
vi.mock('../../src/components/AppChromeHeader', () => ({ AppChromeHeader: ({ children }: { children: ReactNode }) => <header>{children}</header> }));
vi.mock('../../src/components/AvatarMenu', () => ({ AvatarMenu: () => null }));
vi.mock('../../src/components/ChatPane', () => ({ ChatPane: () => <div /> }));
vi.mock('../../src/components/FileWorkspace', () => ({ DESIGN_SYSTEM_TAB: '__design_system__',
  FileWorkspace: ({ onGenerateProjectDocument }: { onGenerateProjectDocument?: () => Promise<boolean> }) => (
    <button type="button" onClick={() => { void onGenerateProjectDocument?.(); }}>Generate project document</button>
  ),
}));

const project: Project = { id: 'document-project', name: 'Document fixture', skillId: null, designSystemId: null, createdAt: 1, updatedAt: 1 };
const config: AppConfig = { mode: 'daemon', apiKey: '', baseUrl: '', model: '', agentId: 'codex', skillId: null, designSystemId: null };
const flow: ProjectFlowResponse = { version: 1, revision: 'a'.repeat(64), sourceDigest: 'b'.repeat(64),
  nodes: [{ ...normalizePrototypeStateReference({ file: 'orders.html', state: null, viewport: { width: 960, height: 640 } }), title: 'Orders', sourceDigest: 'c'.repeat(64),
    capture: { status: 'missing', imageUrl: null, capturedDigest: null, capturedAt: null, error: null } }],
  edges: [], layout: { revision: 0, positions: {} }, captureAvailable: true, entry: null, observation: { status: 'none' as const, observedAt: null, pages: [] } };
beforeEach(() => {
  window.localStorage.clear(); window.sessionStorage.clear();
  vi.mocked(listMessages).mockResolvedValue([]);
  vi.mocked(fetchProjectFiles).mockResolvedValue([]); vi.mocked(fetchProjectFlow).mockResolvedValue(flow);
});
afterEach(() => { cleanup(); authSessionStore.reset(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each(['plan', 'chat'] as const)('the document action starts the run through POST /spec/update in the open conversation for stored %s without a conversation mode PATCH', async sessionMode => {
  const conversation: Conversation = { id: 'document-conversation', projectId: project.id, title: 'Existing conversation', sessionMode, createdAt: 1, updatedAt: 1 };
  vi.mocked(listConversations).mockResolvedValue([conversation]);
  const transport = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/spec/update')) return new Response(JSON.stringify({ runId: 'run-1', conversationId: conversation.id, assistantMessageId: 'asst-1' }), { status: 202 });
    if (url.endsWith('/spec')) return new Response(JSON.stringify({ error: { code: 'SPEC_NOT_FOUND', message: 'none' }, legacyHtml: false }), { status: 404 });
    return new Response(JSON.stringify({ error: { code: 'FINITE_TRANSPORT_STOP', message: 'Stop before model execution.' } }), { status: 503 });
  });
  vi.stubGlobal('fetch', transport);
  render(<ProjectView project={project} routeFileName={null} config={config}
    agents={[{ id: 'codex', name: 'Codex', available: true, models: [] }] as unknown as AgentInfo[]}
    skills={[]} designTemplates={[]} designSystems={[]} daemonLive
    onModeChange={vi.fn()} onAgentChange={vi.fn()} onAgentModelChange={vi.fn()} onRefreshAgents={vi.fn()} onOpenSettings={vi.fn()}
    onBack={vi.fn()} onClearPendingPrompt={vi.fn()} onTouchProject={vi.fn()} onProjectChange={vi.fn()} onProjectsRefresh={vi.fn()} />);
  await waitFor(() => expect(listMessages).toHaveBeenCalled());
  const before = vi.mocked(listMessages).mock.calls.length;
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Generate project document' })));
  await waitFor(() => expect(transport.mock.calls.some(args => String(args[0]) === `/api/projects/${project.id}/spec/update`)).toBe(true));
  const outgoing = transport.mock.calls.find(args => String(args[0]) === `/api/projects/${project.id}/spec/update`)!;
  const request = JSON.parse(String((outgoing[1] as RequestInit).body));
  // The composer's agent travels with the request (the daemon would otherwise use its default agent).
  expect(request).toEqual({ mode: 'full', baseFingerprint: null, conversationId: conversation.id, agentId: 'codex' });
  expect(transport.mock.calls.some(args => args[0] === '/api/runs')).toBe(false);
  // The daemon created the rows; the view re-reads the conversation to attach the queued assistant row.
  await waitFor(() => expect(vi.mocked(listMessages).mock.calls.length).toBeGreaterThan(before));
  expect(vi.mocked(patchConversation).mock.calls.some(call => Object.hasOwn(call[2], 'sessionMode'))).toBe(false);
  expect(conversation.sessionMode).toBe(sessionMode);
});
