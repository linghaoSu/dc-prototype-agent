// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GitLabScaffoldStatus, Project, ProjectGitLabStatus } from '@open-design/contracts';
import { ProjectCreationPendingView } from '../../src/components/ProjectCreationPendingView';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { setMemorySubject } from '../helpers/memory-auth-session';
import { workspaceContextFixture } from '../helpers/workspace-context';
import { ProjectGitLabRequestError } from '../../src/providers/project-gitlab';

// These ownership tests isolate polling; the browser witness exercises real SSE.
vi.mock('../../src/providers/project-events', () => ({ useProjectFileEvents: vi.fn() }));

type Config = NonNullable<Parameters<typeof ProjectCreationPendingView>[0]['scaffold']>;
const project: Project = { id: 'p1', name: 'Checkout', skillId: null, designSystemId: null, createdAt: 1, updatedAt: 1, metadata: { kind: 'prototype' } };
const pending: GitLabScaffoldStatus = { state: 'pending', step: 'bootstrap', code: null, attempt: 1, updatedAt: 1 };
const workspace = workspaceContextFixture({ workspaceId: 'original', workspaceMemberId: 'member-a' });
function status(scaffold: GitLabScaffoldStatus): ProjectGitLabStatus {
  return { projectId: 'p1', gitlab: { provider: 'gitlab', projectId: 101, namespaceId: 4501, pathWithNamespace: 'ada/checkout', webUrl: 'https://gitlab.example.test/ada/checkout', defaultBranch: 'main', visibility: 'internal', scaffold }, clone: { state: 'absent', bytes: null, lastFetchAt: null, lastPushAt: null, pushFailures: 0, lastErrorCode: null }, defaultBranchHead: null, ownBranch: null, scopeSufficient: true, scaffold };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}
function view(config: Partial<Config> = {}, currentProject = project) {
  return <I18nProvider initial="en"><ProjectCreationPendingView project={currentProject} prompt="" scaffold={{ mode: 'connect', teamName: null, repositoryPath: 'ada/checkout', workspaceContext: workspace, initialStatus: pending, fetchStatus: vi.fn(() => new Promise<never>(() => {})), onSettled: vi.fn(), ...config }} /></I18nProvider>;
}
beforeEach(async () => {
  authSessionStore.reset();
  await setMemorySubject('owner');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); authSessionStore.reset(); });

it('renders the accepted 202 scaffold and exact personal repository path before metadata exists', () => {
  const fetchStatus = vi.fn(() => new Promise<never>(() => {}));
  render(view({ fetchStatus }));
  const strip = screen.getByTestId('scaffold-pending');
  expect(strip.textContent).toContain('Creating ada/checkout…');
  expect(strip.textContent).toContain('Saving your current files and local version history…');
  expect(strip.textContent).not.toMatch(/Only me|Moving to/u);
  expect(fetchStatus).toHaveBeenCalledExactlyOnceWith('p1', workspace);
});

it('names a reloaded project and its confirmed destination without inventing the unknown repository path', () => {
  render(view({ repositoryPath: undefined, teamName: 'Atlas' }));
  const text = screen.getByTestId('scaffold-pending').textContent;
  expect(text).toContain('Creating a GitLab repository for Checkout');
  expect(text).toContain('Destination: Atlas');
  expect(text).not.toContain('Atlas/Checkout');
});

it.each([
  ['inspect_repo', 'Checking the existing repository'],
  ['import_history', 'Preserving both reachable Git histories'],
  ['prepare_work_line', 'Preparing your work branch'],
] as const)('uses existing association progress for %s without claiming repository creation', (step, label) => {
  render(view({ mode: 'existing', initialStatus: { ...pending, step } }));
  const text = screen.getByTestId('scaffold-pending').textContent;
  expect(text).toContain('Associating ada/checkout');
  expect(text).toContain(label);
  expect(text).toContain('Repository main stays unchanged');
  expect(text).not.toContain('Creating');
  expect(project.metadata?.gitlab).toBeUndefined();
});

it('reloads an existing association failure and retries only the sealed setup in its source scope', async () => {
  const retry = vi.fn(async () => ({ scaffold: { ...pending, step: 'inspect_repo' as const } }));
  render(view({ mode: 'existing', initialStatus: { ...pending, step: 'prepare_work_line', state: 'failed', code: 'GITLAB_ASSOCIATION_REF_MOVED' }, retry }));
  expect(screen.getByTestId('scaffold-failed').textContent).toContain('Association could not finish for ada/checkout');
  fireEvent.click(screen.getByRole('button', { name: 'Details' }));
  expect(screen.getByTestId('scaffold-details').textContent).toContain('A saved version changed');
  fireEvent.click(screen.getByTestId('scaffold-retry'));
  await waitFor(() => expect(retry).toHaveBeenCalledExactlyOnceWith('p1', workspace));
  expect(project.metadata?.gitlab).toBeUndefined();
});

it('opens a fresh inspection after a cold scaffold-only REF_MOVED failure without replacing the sealed retry input', async () => {
  const onInspectExistingRepository = vi.fn();
  const retry = vi.fn();
  const fetchStatus = vi.fn(async () => ({ projectId: 'p1', scaffold: { ...pending, step: 'inspect_repo' as const, state: 'failed' as const, code: 'GITLAB_ASSOCIATION_REF_MOVED' } }));
  const cfg = { mode: 'existing' as const, initialStatus: undefined, fetchStatus, retry, onInspectExistingRepository };
  render(view(cfg));
  await waitFor(() => expect(screen.getByTestId('scaffold-failed')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Inspect repository again' }));
  expect(onInspectExistingRepository).toHaveBeenCalledExactlyOnceWith();
  expect(fetchStatus).toHaveBeenCalledWith('p1', workspace);
  expect(retry).not.toHaveBeenCalled();
  expect(project.metadata?.gitlab).toBeUndefined();
});

it('starts a fresh reader for the next explicit 202 even when its attempt and timestamp equal the failed receipt', async () => {
  const failure = { ...pending, state: 'failed' as const, step: 'inspect_repo' as const, code: 'GITLAB_ASSOCIATION_REF_MOVED' };
  const next = { ...pending, step: 'inspect_repo' as const };
  const fetchStatus = vi.fn().mockResolvedValueOnce({ projectId: 'p1', scaffold: failure }).mockResolvedValueOnce({ projectId: 'p1', scaffold: next });
  const rendered = render(view({ mode: 'existing', setupRevision: 1, initialStatus: failure, fetchStatus }));
  await waitFor(() => expect(screen.getByTestId('scaffold-failed')).toBeTruthy());
  rendered.rerender(view({ mode: 'existing', setupRevision: 2, initialStatus: next, fetchStatus }));
  await waitFor(() => expect(fetchStatus).toHaveBeenCalledTimes(2));
  expect(screen.getByTestId('scaffold-pending').textContent).toContain('Associating ada/checkout');
  expect(project.metadata?.gitlab).toBeUndefined();
});

it('reads the real scaffold-only HTTP status without requiring GitLab metadata', async () => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ projectId: 'p1', scaffold: { ...pending, step: 'create_repo' } }), { headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetch);
  render(view({ fetchStatus: undefined }));
  await waitFor(() => expect(screen.getByTestId('scaffold-pending')).toHaveAttribute('data-step', 'create_repo'));
  expect(fetch).toHaveBeenCalledWith('/api/projects/p1/gitlab/status', expect.objectContaining({ cache: 'no-store' }));
  const request = fetch.mock.calls.find(([url]) => url === '/api/projects/p1/gitlab/status');
  const headers = new Headers(request?.[1]?.headers);
  expect(headers.get('x-od-workspace-id')).toBe(workspace.workspaceId);
  expect(headers.get('x-od-workspace-member-id')).toBe(workspace.workspaceMemberId);
});

it('renders a scaffold-only failure and retries in the original scope without promoting metadata', async () => {
  let retried = false;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/scaffold/retry')) {
      retried = true;
      return new Response(JSON.stringify({ scaffold: pending }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ projectId: 'p1', scaffold: { ...pending, state: retried ? 'pending' : 'failed', step: 'create_repo', code: retried ? null : 'GITLAB_PROJECT_EXISTS' } }), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetch);
  const settled = vi.fn();
  render(view({ fetchStatus: undefined, onSettled: settled }));
  await waitFor(() => expect(screen.getByTestId('scaffold-failed')).toBeTruthy());
  expect(settled).toHaveBeenCalledWith('failed', project, workspace);
  fireEvent.click(screen.getByTestId('scaffold-retry'));
  await waitFor(() => expect(screen.getByTestId('scaffold-pending')).toHaveAttribute('data-step', 'create_repo'));
  const request = fetch.mock.calls.find(([url]) => url.endsWith('/scaffold/retry'));
  expect(request?.[1]?.method).toBe('POST');
  expect(request?.[1]?.body).toBe('{}');
  const headers = new Headers(request?.[1]?.headers);
  expect(headers.get('x-od-workspace-id')).toBe(workspace.workspaceId);
  expect(headers.get('x-od-workspace-member-id')).toBe(workspace.workspaceMemberId);
  expect(project.metadata?.gitlab).toBeUndefined();
});

it('keeps the chosen path on failure, maps a safe error and retries exactly once in the original workspace', async () => {
  const restart = deferred<Awaited<ReturnType<NonNullable<Config['retry']>>>>();
  const retry = vi.fn(() => restart.promise);
  const failed = { ...pending, state: 'failed' as const, code: 'GITLAB_PROJECT_EXISTS' };
  render(view({ initialStatus: failed, retry }));
  expect(screen.getByTestId('scaffold-failed').textContent).toContain('Setup could not finish for ada/checkout');
  fireEvent.click(screen.getByRole('button', { name: 'Details' }));
  expect(screen.getByTestId('scaffold-details').textContent).toContain('GitLab reported that this repository path already exists. Check its contents in GitLab before retrying.');
  fireEvent.click(screen.getByTestId('scaffold-retry'));
  fireEvent.click(screen.getByTestId('scaffold-retry'));
  expect(retry).toHaveBeenCalledExactlyOnceWith('p1', workspace);
  await act(async () => restart.resolve({ scaffold: pending }));
  expect(screen.getByTestId('scaffold-pending').textContent).toContain('Creating ada/checkout…');
});

it('delivers a ready project with real GitLab metadata to the caller', async () => {
  const settled = vi.fn();
  render(view({ fetchStatus: vi.fn(async () => status({ ...pending, state: 'ready' })), onSettled: settled }));
  await waitFor(() => expect(settled).toHaveBeenCalledOnce());
  expect(settled).toHaveBeenCalledWith('ready', expect.objectContaining({ id: 'p1', metadata: expect.objectContaining({ gitlab: expect.objectContaining({ pathWithNamespace: 'ada/checkout' }) }) }), workspace);
});

it('follows a READY binding change only through the freshly verified destination pair', async () => {
  const target = workspaceContextFixture({ workspaceId: 'destination', workspaceMemberId: 'destination-member' });
  const fetchStatus = vi.fn().mockRejectedValueOnce(new ProjectGitLabRequestError(403, 'WORKSPACE_PROJECT_FORBIDDEN', 'denied')).mockResolvedValueOnce(status({ ...pending, state: 'ready' }));
  const resolveWorkspaceContext = vi.fn(async () => target);
  const settled = vi.fn();
  render(view({ fetchStatus, resolveWorkspaceContext, destination: { workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId }, onSettled: settled }));
  await waitFor(() => expect(settled).toHaveBeenCalledOnce());
  expect(fetchStatus).toHaveBeenNthCalledWith(1, 'p1', workspace);
  expect(resolveWorkspaceContext).toHaveBeenCalledExactlyOnceWith('destination', { fresh: true });
  expect(fetchStatus).toHaveBeenNthCalledWith(2, 'p1', target);
  expect(settled).toHaveBeenCalledWith('ready', expect.objectContaining({ id: 'p1', workspaceId: 'destination' }), target);
});

it.each(['different-member', 'still-pending', 'account-changed'] as const)('keeps the accepted source pending frame when destination verification is %s', async (scenario) => {
  const target = workspaceContextFixture({ workspaceId: 'destination', workspaceMemberId: scenario === 'different-member' ? 'other-member' : 'destination-member' });
  const contextRead = deferred<typeof target>();
  const fetchStatus = vi.fn().mockRejectedValueOnce(new ProjectGitLabRequestError(403, 'WORKSPACE_PROJECT_FORBIDDEN', 'denied')).mockResolvedValueOnce(status(pending));
  const resolveWorkspaceContext = vi.fn(() => contextRead.promise);
  const settled = vi.fn();
  render(view({ fetchStatus, resolveWorkspaceContext, destination: { workspaceId: 'destination', workspaceMemberId: 'destination-member' }, onSettled: settled }));
  await waitFor(() => expect(resolveWorkspaceContext).toHaveBeenCalledOnce());
  if (scenario === 'account-changed') await setMemorySubject('other');
  await act(async () => contextRead.resolve(target));
  expect(settled).not.toHaveBeenCalled();
  if (scenario !== 'still-pending') expect(fetchStatus.mock.calls.some((call) => call[1] === target)).toBe(false);
  expect(screen.getByTestId('scaffold-pending')).toBeTruthy();
});

it('uses a newly created project’s persisted destination instead of the ambient creation workspace', async () => {
  const target = workspaceContextFixture({ workspaceId: 'created-destination', workspaceMemberId: 'destination-member' });
  const fetchStatus = vi.fn(async () => status(pending));
  const resolveWorkspaceContext = vi.fn(async () => target);
  render(view({ mode: 'create', fetchStatus, resolveWorkspaceContext }, { ...project, workspaceId: target.workspaceId }));
  await waitFor(() => expect(fetchStatus).toHaveBeenCalledOnce());
  expect(resolveWorkspaceContext).toHaveBeenCalledExactlyOnceWith('created-destination', { fresh: true });
  expect(fetchStatus).toHaveBeenCalledExactlyOnceWith('p1', target);
});

it.each(['workspace', 'account', 'unmount'] as const)('discards a late ready status after %s changes', async (change) => {
  const old = deferred<ProjectGitLabStatus>();
  const current = deferred<ProjectGitLabStatus>();
  const fetchStatus = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const settled = vi.fn();
  const mounted = render(view({ fetchStatus, onSettled: settled }));
  if (change === 'workspace') mounted.rerender(view({ fetchStatus, onSettled: settled, workspaceContext: workspaceContextFixture({ workspaceId: 'new', workspaceMemberId: 'member-b' }), repositoryPath: 'bob/checkout' }));
  if (change === 'account') await setMemorySubject('other');
  if (change === 'unmount') mounted.unmount();
  await act(async () => old.resolve(status({ ...pending, state: 'ready' })));
  expect(settled).not.toHaveBeenCalled();
  if (change === 'workspace') expect(screen.getByTestId('scaffold-pending').textContent).toContain('Creating bob/checkout…');
});
