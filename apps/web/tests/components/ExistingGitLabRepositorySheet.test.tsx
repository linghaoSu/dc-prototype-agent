// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConnectProjectResponse, GitLabGroupsResponse, GitLabRepositoryCandidate, GitLabRepositoryPreview } from '@open-design/contracts';
import { ExistingGitLabRepositorySheet, type ExistingGitLabRepositorySheetProps } from '../../src/components/ExistingGitLabRepositorySheet';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { ProjectGitLabRequestError } from '../../src/providers/project-gitlab';
import { setMemorySubject } from '../helpers/memory-auth-session';
import { workspaceContextFixture } from '../helpers/workspace-context';

const source = workspaceContextFixture({ workspaceId: 'source', workspaceMemberId: 'source-member' });
const repository: GitLabRepositoryCandidate = { repositoryId: 71, pathWithNamespace: 'ursula/prototype', webUrl: 'https://gitlab.test/ursula/prototype',
  namespace: { kind: 'personal', id: 4501, fullPath: 'ursula' }, defaultBranch: 'main', empty: false, visibility: 'private', blockers: [] };
const groupRepository: GitLabRepositoryCandidate = { ...repository, repositoryId: 72, pathWithNamespace: 'atlas/prototype', namespace: { kind: 'group', id: 8, fullPath: 'atlas' } };
const groups: GitLabGroupsResponse = { personal: { workspaceId: 'personal', fullPath: 'ursula', mergePolicy: 'direct_merge' },
  items: [{ id: 8, fullPath: 'atlas', fullName: 'Atlas', workspaceId: 'target', workspaceMemberId: 'member-target', lifecycleState: 'active', accessLevel: 30, mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: null }], page: 1, perPage: 100, total: 1 };
const inspected: GitLabRepositoryPreview = { repository, source: { projectId: 'p1', priorVersionId: 'a'.repeat(40) }, remoteVersionId: 'b'.repeat(40),
  destination: { workspaceId: 'target', workspaceMemberId: 'target-member' }, ownBranch: 'od/4501-ursula/prototype',
  counts: { localOnly: 2, remoteOnly: 3, unchanged: 1, conflicts: 0 }, conflicts: [], conflictsTruncated: false, blockers: [], canAssociate: true };
const accepted: ConnectProjectResponse = { project: { id: 'p1', name: 'Checkout', skillId: null, designSystemId: null, createdAt: 1, updatedAt: 1, workspaceId: 'source', metadata: { kind: 'prototype' } },
  source: { kind: 'managed', priorVersionId: 'a'.repeat(40) }, destination: inspected.destination,
  scaffold: { state: 'pending', step: 'inspect_repo', code: null, attempt: 1, updatedAt: 1 },
  target: { kind: 'existing', repository, ownBranch: inspected.ownBranch! } };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
function form(props: Partial<ExistingGitLabRepositorySheetProps> = {}, locale: 'en' | 'zh-CN' = 'en') {
  return <I18nProvider initial={locale}><ExistingGitLabRepositorySheet projectId="p1" projectName="Checkout" workspaceContext={source}
    onClose={vi.fn()} onStarted={vi.fn()} fetchGroups={vi.fn(async () => groups)}
    fetchRepositories={vi.fn(async () => ({ items: [repository], nextCursor: null }))} previewRepository={vi.fn(async () => inspected)} connect={vi.fn(async () => accepted)} {...props} /></I18nProvider>;
}
async function select(id = 71) { await waitFor(() => expect(screen.getByTestId(`existing-repository-${id}`)).toBeTruthy()); fireEvent.click(screen.getByTestId(`existing-repository-${id}`)); }
beforeEach(async () => { authSessionStore.reset(); await setMemorySubject('4501'); vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {}))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); authSessionStore.reset(); });

it('inspects without writing and submits only the numeric repository and observed versions with the original source headers', async () => {
  const connect = vi.fn(async () => accepted); const previewRepository = vi.fn(async () => inspected); const onStarted = vi.fn(); const fetchGroups = vi.fn(async () => groups);
  render(form({ connect, previewRepository, onStarted, fetchGroups }));
  await select();
  await waitFor(() => expect(screen.getByText('aaaaaaaa')).toBeTruthy());
  expect(fetchGroups).toHaveBeenCalledWith({ minAccessLevel: 30, refresh: true });
  expect(previewRepository).toHaveBeenCalledWith('p1', { repositoryId: 71 }, source, expect.any(AbortSignal));
  expect(connect).not.toHaveBeenCalled();
  expect(screen.getByText(/main stays unchanged/u)).toBeTruthy();
  fireEvent.click(screen.getByTestId('existing-repository-confirm'));
  await waitFor(() => expect(onStarted).toHaveBeenCalledWith(accepted, { teamName: null, pathWithNamespace: 'ursula/prototype' }));
  expect(connect).toHaveBeenCalledExactlyOnceWith('p1', { repositoryId: 71, expectedLocalVersionId: 'a'.repeat(40), expectedRemoteVersionId: 'b'.repeat(40) }, source);
});

it('allows a linked Group Developer to inspect a repository with separately verified project permission', async () => {
  const fetchRepositories = vi.fn(async () => ({ items: [groupRepository], nextCursor: null }));
  render(form({ fetchRepositories, previewRepository: vi.fn(async () => ({ ...inspected, repository: groupRepository })) }));
  await waitFor(() => expect(screen.getByTestId('repository-namespace-select').textContent).toContain('Group · atlas'));
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  await select(72);
  await waitFor(() => expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(false));
  expect(fetchRepositories).toHaveBeenLastCalledWith('p1', { namespace: { groupId: 8 }, search: '', cursor: null }, source, expect.any(AbortSignal));
});

it.each([
  ['ordinary', 'index.html', 'Save changes or rename'],
  ['managed configuration', '.gitlab-ci.yml', 'managed configuration file conflicts'],
])('blocks %s conflicts and gives an actionable, distinct explanation', async (_label, path, expected) => {
  const connect = vi.fn();
  render(form({ connect, previewRepository: vi.fn(async () => ({ ...inspected, canAssociate: false, counts: { ...inspected.counts, conflicts: 1 }, conflicts: [{ path, reason: 'content' as const }] })) }));
  await select();
  await waitFor(() => expect(screen.getByText(new RegExp(expected, 'u'))).toBeTruthy());
  expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByTestId('existing-repository-confirm'));
  expect(connect).not.toHaveBeenCalled();
  if (path.startsWith('.')) expect(document.body.textContent).not.toContain('Save changes or rename');
});

it.each([
  ['empty_repository', 'Initialize the repository with a commit'],
  ['unsupported_ci', 'custom CI configuration'],
  ['history_unavailable', 'complete history could not be verified'],
] as const)('explains %s without suggesting an overwrite or claiming old CAS versions are included', async (blocker, expected) => {
  render(form({ previewRepository: vi.fn(async () => ({ ...inspected, canAssociate: false, blockers: [blocker] })) }));
  await select(); await waitFor(() => expect(screen.getByText(new RegExp(expected, 'u'))).toBeTruthy());
  expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(true);
});

it('distinguishes a GitLab outage from an empty result and retries a read without writing', async () => {
  const fetchRepositories = vi.fn().mockRejectedValueOnce(new Error('private stderr')).mockResolvedValueOnce({ items: [], nextCursor: null }); const connect = vi.fn();
  render(form({ fetchRepositories, connect }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry search' })).toBeTruthy());
  expect(screen.queryByText(/No repositories match/u)).toBeNull();
  expect(document.body.textContent).not.toContain('private stderr');
  fireEvent.click(screen.getByRole('button', { name: 'Retry search' }));
  await waitFor(() => expect(screen.getByText(/No repositories match/u)).toBeTruthy());
  expect(connect).not.toHaveBeenCalled();
});

it('drops a late preview after changing repository or actor and permits cancellation during read-only inspection', async () => {
  const pending = deferred<GitLabRepositoryPreview>(); const connect = vi.fn(); const onClose = vi.fn();
  render(form({ previewRepository: vi.fn(() => pending.promise), connect, onClose }));
  await select();
  fireEvent.click(screen.getByRole('button', { name: 'Choose another repository' }));
  await act(async () => pending.resolve(inspected));
  expect(screen.queryByTestId('existing-repository-preview')).toBeNull();
  expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onClose).toHaveBeenCalledOnce(); expect(connect).not.toHaveBeenCalled();
});

it('requires another inspection after either version changes and never retries confirmation automatically', async () => {
  const connect = vi.fn(async () => { throw new ProjectGitLabRequestError(409, 'GITLAB_ASSOCIATION_REF_MOVED', 'secret', {}); }); const previewRepository = vi.fn(async () => inspected);
  render(form({ connect, previewRepository })); await select();
  await waitFor(() => expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByTestId('existing-repository-confirm'));
  await waitFor(() => expect(screen.getByText(/A saved version changed/u)).toBeTruthy());
  expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(true); expect(connect).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Inspect repository' }));
  await waitFor(() => expect(previewRepository).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(false));
  expect(document.body.textContent).not.toContain('secret');
});

it('rejects late confirmation from a previous actor without invoking the accepted handoff', async () => {
  const pending = deferred<ConnectProjectResponse>(); const onStarted = vi.fn();
  const view = render(form({ connect: vi.fn(() => pending.promise), onStarted }));
  await select(); await waitFor(() => expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByTestId('existing-repository-confirm'));
  await setMemorySubject('4502'); view.rerender(form({ onStarted }));
  await act(async () => pending.resolve(accepted));
  expect(onStarted).not.toHaveBeenCalled();
});

it('fails closed on a foreign repository, incomplete versions or a scaffold-only malformed handoff', async () => {
  const foreign = { ...repository, namespace: { kind: 'personal' as const, id: 99, fullPath: 'someone-else' } };
  const view = render(form({ fetchRepositories: vi.fn(async () => ({ items: [foreign], nextCursor: null })) }));
  await waitFor(() => expect(screen.getByText(/No repositories match/u)).toBeTruthy());
  view.rerender(form({ projectId: 'p2', previewRepository: vi.fn(async () => ({ ...inspected, source: { projectId: 'p2', priorVersionId: null } })) }));
  await select(); await waitFor(() => expect(screen.getByText('bbbbbbbb')).toBeTruthy());
  expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(true);
});

it('does not hand off an accepted response that does not identify the inspected existing repository', async () => {
  const onStarted = vi.fn();
  render(form({ onStarted, connect: vi.fn(async () => ({ ...accepted, target: undefined })) }));
  await select(); await waitFor(() => expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByTestId('existing-repository-confirm'));
  await waitFor(() => expect(screen.getByText(/Association could not finish/u)).toBeTruthy());
  expect(onStarted).not.toHaveBeenCalled();
  expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(true);
});

it('retires a late search response after the namespace changes', async () => {
  const old = deferred<{ items: GitLabRepositoryCandidate[]; nextCursor: null }>();
  const fetchRepositories = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce({ items: [groupRepository], nextCursor: null });
  render(form({ fetchRepositories }));
  await waitFor(() => expect(fetchRepositories).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:8' } });
  await waitFor(() => expect(screen.getByTestId('existing-repository-72')).toBeTruthy());
  await act(async () => old.resolve({ items: [repository], nextCursor: null }));
  expect(screen.queryByTestId('existing-repository-71')).toBeNull();
  expect(screen.getByTestId('existing-repository-72')).toBeTruthy();
});

it('exposes a consent failure as reconnect instead of an empty list or repeated outage retry', async () => {
  render(form({ fetchRepositories: vi.fn(async () => { throw new ProjectGitLabRequestError(428, 'GITLAB_SCOPE_UPGRADE_REQUIRED', 'private response'); }) }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Reconnect GitLab' })).toBeTruthy());
  expect(screen.queryByText(/No repositories match/u)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry search' })).toBeNull();
  expect(document.body.textContent).not.toContain('private response');
});

it('shows a typed CI blocker returned as an HTTP error without printing server details', async () => {
  render(form({ previewRepository: vi.fn(async () => { throw new ProjectGitLabRequestError(409, 'GITLAB_ASSOCIATION_UNSUPPORTED', 'private yaml', { blockers: ['unsupported_ci'] }); }) }));
  await select(); await waitFor(() => expect(screen.getByText(/custom CI configuration/u)).toBeTruthy());
  expect(screen.getByTestId('existing-repository-confirm').hasAttribute('disabled')).toBe(true);
  expect(document.body.textContent).not.toContain('private yaml');
});

it('re-inspects a failed association without silently submitting and explicitly confirms the newly inspected versions', async () => {
  const newer = { ...inspected, remoteVersionId: 'c'.repeat(40), ownBranch: 'od/4501-ursula/association-new' };
  const connect = vi.fn(async () => accepted); const onStarted = vi.fn();
  render(form({ isReinspection: true, previewRepository: vi.fn(async () => newer), connect, onStarted }));
  expect(screen.getByTestId('existing-reinspection-hint').textContent).toContain('preserved');
  await select(); await waitFor(() => expect(screen.getByText('cccccccc')).toBeTruthy());
  expect(connect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('existing-repository-confirm'));
  await waitFor(() => expect(onStarted).toHaveBeenCalledOnce());
  expect(connect).toHaveBeenCalledExactlyOnceWith('p1', { repositoryId: 71, expectedLocalVersionId: 'a'.repeat(40), expectedRemoteVersionId: 'c'.repeat(40) }, source);
});
