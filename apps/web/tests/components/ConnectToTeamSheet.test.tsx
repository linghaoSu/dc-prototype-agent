// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConnectProjectResponse, GitLabGroupsResponse } from '@open-design/contracts';
import { ConnectToTeamSheet, type ConnectToTeamSheetProps } from '../../src/components/ConnectToTeamSheet';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { ProjectGitLabRequestError } from '../../src/providers/project-gitlab';
import { GitLabScopeRequiredError, UserAccountError } from '../../src/providers/user-account';
import { setMemorySubject } from '../helpers/memory-auth-session';
import { workspaceContextFixture } from '../helpers/workspace-context';

beforeEach(async () => {
  authSessionStore.reset();
  await setMemorySubject('owner');
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); authSessionStore.reset(); });

it('explains new repository creation and keeps an unresolved GitLab destination disabled', () => {
  render(<I18nProvider initial="en"><ConnectToTeamSheet projectId="p1" projectName="Checkout" onClose={vi.fn()} onStarted={vi.fn()} fetchHistory={vi.fn(() => new Promise<never>(() => {}))} /></I18nProvider>);
  expect(screen.getByRole('dialog').textContent).toContain('Create a GitLab repository');
  expect(screen.getByRole('dialog').textContent).toContain('choose “Associate an existing GitLab repository” in the project menu.');
  expect(screen.getByTestId('connect-cta').hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('dialog').textContent).not.toContain('Only me');
});

const groups: GitLabGroupsResponse = {
  personal: { workspaceId: 'u1', fullPath: 'ada', mergePolicy: 'direct_merge' },
  items: [
    { id: 7, fullPath: 'design/product', fullName: 'Product Design', accessLevel: 40, workspaceId: 'g7', workspaceMemberId: 'member-7', lifecycleState: 'active', mergePolicy: 'requires_approval', requiredApprovals: 1, parentId: null, isWorkspace: true, projectCreationLevel: null },
    { id: 8, fullPath: 'dev-only', fullName: 'Developer', accessLevel: 30, workspaceId: 'g8', workspaceMemberId: 'member-8', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: null },
    { id: 9, fullPath: 'unlinked', fullName: 'Unlinked', accessLevel: 40, workspaceId: 'g9', workspaceMemberId: null, lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: false, projectCreationLevel: null },
  ], page: 1, perPage: 100, total: 3,
};
const accepted = { project: { id: 'p1', name: 'Checkout', metadata: { kind: 'prototype' }, skillId: null, designSystemId: null, createdAt: 1, updatedAt: 1 }, scaffold: { state: 'pending', step: 'verify_access', code: null, attempt: 1, updatedAt: 1 }, source: { kind: 'managed', priorVersionId: 'a'.repeat(40) } } as ConnectProjectResponse;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function form(props: Partial<ConnectToTeamSheetProps> = {}) {
  return <I18nProvider initial="en"><ConnectToTeamSheet projectId="p1" projectName="Checkout Redesign" onClose={vi.fn()} onStarted={vi.fn()} fetchGroups={vi.fn(async () => groups)} fetchHistory={vi.fn(async () => ({ available: true, readOnly: false, versions: [], nextCursor: null, current: null }) as Awaited<ReturnType<NonNullable<ConnectToTeamSheetProps['fetchHistory']>>>)} {...props} /></I18nProvider>;
}

it('shows authoritative namespace paths, editable repository name, history and distinct personal/group access; submits the original workspace', async () => {
  const workspaceContext = workspaceContextFixture({ workspaceId: 'original', workspaceMemberId: 'member-a' });
  const fetchGroups = vi.fn(async () => groups);
  const connect = vi.fn(async () => accepted);
  const onStarted = vi.fn();
  render(form({ workspaceContext, fetchGroups, connect, onStarted }));
  await waitFor(() => expect(screen.getByTestId('repository-path').textContent).toBe('ada/checkout-redesign'));
  expect(fetchGroups).toHaveBeenCalledWith({ minAccessLevel: 30, refresh: true });
  expect(screen.getByText(/personal repository starts private/u)).toBeTruthy();
  expect(screen.queryByText(/Group members can find/u)).toBeNull();
  expect(screen.getByText('This project’s local version history will be preserved.')).toBeTruthy();
  const options = Array.from(screen.getByTestId('repository-namespace-select').querySelectorAll('option')).map((o) => o.textContent);
  expect(options).toContain('Personal · ada');
  expect(options).toContain('Group · design/product');
  expect(options.join(' ')).not.toMatch(/dev-only|unlinked|Only me|publishes directly/u);
  fireEvent.change(screen.getByTestId('repository-namespace-select'), { target: { value: 'group:7' } });
  fireEvent.change(screen.getByTestId('repository-name'), { target: { value: 'checkout-v2' } });
  expect(screen.getByTestId('repository-path').textContent).toBe('design/product/checkout-v2');
  expect(screen.getByText(/Group members can find/u)).toBeTruthy();
  expect(screen.queryByText(/personal repository starts private/u)).toBeNull();
  fireEvent.click(screen.getByTestId('connect-cta'));
  await waitFor(() => expect(onStarted).toHaveBeenCalledWith(accepted, { teamName: 'Product Design', pathWithNamespace: 'design/product/checkout-v2' }));
  expect(connect).toHaveBeenCalledExactlyOnceWith('p1', { namespace: { groupId: 7 }, slug: 'checkout-v2' }, workspaceContext);
});

it('validates the same ASCII name grammar as the daemon and prevents double submission or changing destination while creating', async () => {
  const pending = deferred<ConnectProjectResponse>();
  const connect = vi.fn(() => pending.promise);
  const onStarted = vi.fn();
  const onClose = vi.fn();
  render(form({ connect, onStarted, onClose }));
  await waitFor(() => expect(screen.getByTestId('repository-path')).toBeTruthy());
  for (const name of ['', '中文', '-leading', 'UPPER', 'has space']) {
    fireEvent.change(screen.getByTestId('repository-name'), { target: { value: name } });
    expect(screen.getByTestId('connect-cta').hasAttribute('disabled')).toBe(true);
  }
  fireEvent.change(screen.getByTestId('repository-name'), { target: { value: 'checkout.v2_test' } });
  fireEvent.click(screen.getByTestId('connect-cta'));
  fireEvent.click(screen.getByTestId('connect-cta'));
  expect(connect).toHaveBeenCalledExactlyOnceWith('p1', { namespace: 'personal', slug: 'checkout.v2_test' }, undefined);
  expect(screen.getByTestId('repository-namespace-select').hasAttribute('disabled')).toBe(true);
  expect(screen.getByTestId('repository-name').hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => pending.resolve(accepted));
  expect(onStarted).toHaveBeenCalledOnce();
});

it('blocks creation when consent or namespace identity is unavailable, without substituting a managed destination', async () => {
  const connect = vi.fn(async () => accepted);
  const view = render(form({ connect, fetchGroups: vi.fn(async () => { throw new GitLabScopeRequiredError(new UserAccountError(428, 'GITLAB_SCOPE_UPGRADE_REQUIRED', 'secret stderr', {})); }) }));
  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('scope'));
  expect(screen.getByRole('button', { name: 'Reconnect GitLab' })).toBeTruthy();
  expect(screen.getByTestId('connect-cta').hasAttribute('disabled')).toBe(true);
  expect(document.body.textContent).not.toContain('secret stderr');
  view.rerender(form({ connect, projectId: 'p2', fetchGroups: vi.fn(async () => ({ ...groups, personal: { ...groups.personal, fullPath: null }, items: [] })) }));
  await waitFor(() => expect(screen.getByTestId('repository-namespace-picker').getAttribute('data-state')).toBe('ready'));
  expect(screen.queryByTestId('repository-path')).toBeNull();
  expect(screen.getByTestId('connect-cta').hasAttribute('disabled')).toBe(true);
  expect(connect).not.toHaveBeenCalled();
});

it('maps a name collision to an actionable error and never renders provider stderr', async () => {
  const connect = vi.fn(async () => { throw new ProjectGitLabRequestError(409, 'GITLAB_PROJECT_EXISTS', 'Authorization: confidential'); });
  render(form({ connect }));
  await waitFor(() => expect(screen.getByTestId('repository-path')).toBeTruthy());
  fireEvent.click(screen.getByTestId('connect-cta'));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('A repository already exists at this path. Change the name or destination.'));
  expect(document.body.textContent).not.toContain('confidential');
  fireEvent.change(screen.getByTestId('repository-name'), { target: { value: 'available-name' } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByTestId('connect-cta').hasAttribute('disabled')).toBe(false);
});

it('re-reads history for the original workspace and drops a late result from the previous scope', async () => {
  type History = Awaited<ReturnType<NonNullable<ConnectToTeamSheetProps['fetchHistory']>>>;
  const first = deferred<History>();
  const second = deferred<History>();
  const fetchHistory = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const a = workspaceContextFixture({ workspaceId: 'a', workspaceMemberId: 'member-a' });
  const b = workspaceContextFixture({ workspaceId: 'b', workspaceMemberId: 'member-b' });
  const view = render(form({ fetchHistory, workspaceContext: a }));
  view.rerender(form({ fetchHistory, workspaceContext: b }));
  expect(fetchHistory).toHaveBeenNthCalledWith(1, 'p1', { limit: 1 }, a);
  expect(fetchHistory).toHaveBeenNthCalledWith(2, 'p1', { limit: 1 }, b);
  await act(async () => second.resolve({ available: false, versions: [] } as unknown as History));
  expect(screen.getByTestId('connect-versions-sentence').textContent).toBe('Local version history will be validated before the repository is created.');
  await act(async () => first.resolve({ available: true, versions: [{ id: 'old' }] } as unknown as History));
  expect(screen.getByTestId('connect-versions-sentence').textContent).not.toContain('will be preserved');
});

it.each(['account', 'workspace', 'unmount'] as const)('discards an accepted connect response after %s changes', async (change) => {
  const pending = deferred<ConnectProjectResponse>();
  const connect = vi.fn(() => pending.promise);
  const onStarted = vi.fn();
  const a = workspaceContextFixture({ workspaceId: 'a', workspaceMemberId: 'member-a' });
  const view = render(form({ connect, onStarted, workspaceContext: a }));
  await waitFor(() => expect(screen.getByTestId('repository-path')).toBeTruthy());
  fireEvent.click(screen.getByTestId('connect-cta'));
  if (change === 'account') await setMemorySubject('other-user');
  if (change === 'workspace') view.rerender(form({ connect, onStarted, workspaceContext: workspaceContextFixture({ workspaceId: 'b', workspaceMemberId: 'member-b' }) }));
  if (change === 'unmount') view.unmount();
  await act(async () => pending.resolve(accepted));
  expect(onStarted).not.toHaveBeenCalled();
});

it('rejects late namespace results from a former account', async () => {
  const old = deferred<GitLabGroupsResponse>();
  const fetchGroups = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...groups, personal: { ...groups.personal, fullPath: 'bob' } });
  render(form({ fetchGroups }));
  await setMemorySubject('bob');
  await waitFor(() => expect(screen.getByTestId('repository-path').textContent).toBe('bob/checkout-redesign'));
  await act(async () => old.resolve(groups));
  expect(screen.getByTestId('repository-path').textContent).toBe('bob/checkout-redesign');
});
