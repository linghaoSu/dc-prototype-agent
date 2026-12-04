// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Project, WorkspaceCollabContext } from '@open-design/contracts';

import { pendingRepositoryConnectHint, useRepositoryConnectRecovery } from '../../src/runtime/team-work/use-repository-connect-recovery';
import { authSessionStore, getAuthSessionSnapshot } from '../../src/runtime/auth/use-auth-session';
import { setMemorySubject } from '../helpers/memory-auth-session';
import { workspaceContextFixture } from '../helpers/workspace-context';

const project: Project = { id: 'p1', name: 'Checkout', skillId: null, designSystemId: null, createdAt: 1, updatedAt: 1, workspaceId: 'source',
  metadata: { kind: 'prototype', gitlabConnect: { provider: 'gitlab', scaffoldedBy: '4501', workspaceId: 'destination', pathWithNamespace: '' } } as Project['metadata'] };
const source = workspaceContextFixture({ workspaceId: 'source', workspaceMemberId: 'source-member' });
const destination = workspaceContextFixture({ workspaceId: 'destination', workspaceMemberId: 'target-member', workspaceName: 'Atlas' });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
beforeEach(async () => { authSessionStore.reset(); await setMemorySubject('4501'); });
afterEach(() => { cleanup(); authSessionStore.reset(); });

it('treats daemon pending metadata as a creator-bound hint with an unknown repository path', () => {
  expect(pendingRepositoryConnectHint(project, getAuthSessionSnapshot())).toEqual({ projectId: 'p1', actorHubUserId: '4501', sourceWorkspaceId: 'source', destinationWorkspaceId: 'destination' });
  expect(project.metadata?.gitlab).toBeUndefined();
  expect(pendingRepositoryConnectHint({ ...project, workspaceId: null }, getAuthSessionSnapshot())).toBeNull();
  expect(pendingRepositoryConnectHint(project, { ...getAuthSessionSnapshot(), status: 'hub_unavailable' })).toBeNull();
});

it('recovers the exact fresh source and target memberships without inventing setup status or a slug', async () => {
  const resolve = vi.fn(async (id: string) => id === 'source' ? source : destination);
  const { result } = renderHook(() => useRepositoryConnectRecovery(project, getAuthSessionSnapshot(), true, resolve));
  await waitFor(() => expect(result.current.connection).not.toBeNull());
  expect(resolve.mock.calls).toEqual([['source', { fresh: true }], ['destination', { fresh: true }]]);
  expect(result.current.connection).toEqual({ workspaceContext: source, destination: { workspaceId: 'destination', workspaceMemberId: 'target-member' }, teamName: 'Atlas', pathWithNamespace: undefined });
  expect(result.current.connection).not.toHaveProperty('initialStatus');
});

it('does not probe a project already covered by the original accepted-202 record', () => {
  const resolve = vi.fn();
  const { result } = renderHook(() => useRepositoryConnectRecovery(project, getAuthSessionSnapshot(), false, resolve));
  expect(result.current.connection).toBeNull();
  expect(resolve).not.toHaveBeenCalled();
});

it('recovers existing association copy from its persisted profile while retaining the source authority', async () => {
  const existing = { ...project, metadata: { ...project.metadata, gitlabConnect: {
    provider: 'gitlab', scaffoldedBy: '4501', workspaceId: 'destination', pathWithNamespace: 'atlas/existing',
    association: { kind: 'existing', namespaceId: 7, ownerId: null, ciPolicy: 'managed-only' },
  } } } as Project;
  const resolve = vi.fn(async (id: string) => id === 'source' ? source : destination);
  const { result } = renderHook(() => useRepositoryConnectRecovery(existing, getAuthSessionSnapshot(), true, resolve));
  await waitFor(() => expect(result.current.connection).not.toBeNull());
  expect(result.current.connection).toMatchObject({ mode: 'existing', workspaceContext: source, pathWithNamespace: 'atlas/existing' });
  expect(existing.metadata?.gitlab).toBeUndefined();
  expect(result.current.connection).not.toHaveProperty('initialStatus');
});

it('does not recover another creator or promote a GitLab-backed READY project from its leftover hint', async () => {
  await setMemorySubject('4502');
  expect(pendingRepositoryConnectHint(project, getAuthSessionSnapshot())).toBeNull();
  await setMemorySubject('4501');
  const ready = { ...project, metadata: { ...project.metadata, gitlab: { provider: 'gitlab', projectId: 1, pathWithNamespace: 'atlas/checkout', webUrl: '', defaultBranch: 'main' } } } as Project;
  expect(pendingRepositoryConnectHint(ready, getAuthSessionSnapshot())).toBeNull();
});

it('discards an old actor directory result before it can probe or refill a destination', async () => {
  const read = deferred<WorkspaceCollabContext | null>();
  const resolve = vi.fn(() => read.promise);
  const { result, rerender } = renderHook(() => useRepositoryConnectRecovery(project, getAuthSessionSnapshot(), true, resolve));
  expect(resolve).toHaveBeenCalledExactlyOnceWith('source', { fresh: true });
  await setMemorySubject('4502');
  rerender();
  await act(async () => read.resolve(source));
  expect(result.current.connection).toBeNull();
  expect(result.current.loading).toBe(false);
  expect(resolve).toHaveBeenCalledTimes(1);
});

it.each([
  ['missing destination', null],
  ['foreign workspace', { ...destination, workspaceId: 'foreign' }],
  ['removed member', { ...destination, memberStatus: 'removed' as const }],
])('fails closed on %s and retries only fresh directory resolution', async (_name, denied) => {
  let target: WorkspaceCollabContext | null = denied;
  const resolve = vi.fn(async (id: string) => id === 'source' ? source : target);
  const { result } = renderHook(() => useRepositoryConnectRecovery(project, getAuthSessionSnapshot(), true, resolve));
  await waitFor(() => expect(result.current.failure).toBe('forbidden'));
  expect(result.current.connection).toBeNull();
  target = destination;
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.connection?.destination.workspaceMemberId).toBe('target-member'));
  expect(resolve).toHaveBeenNthCalledWith(3, 'source', { fresh: true });
  expect(resolve).toHaveBeenNthCalledWith(4, 'destination', { fresh: true });
});

it('retains a real persisted repository path and retires a source read when its route unmounts', async () => {
  const withPath = { ...project, metadata: { ...project.metadata, gitlabConnect: { provider: 'gitlab', scaffoldedBy: '4501', workspaceId: 'destination', pathWithNamespace: 'atlas/custom-name' } } } as Project;
  expect(pendingRepositoryConnectHint(withPath, getAuthSessionSnapshot())?.repositoryPath).toBe('atlas/custom-name');
  const read = deferred<WorkspaceCollabContext | null>();
  const resolve = vi.fn(() => read.promise);
  const { unmount } = renderHook(() => useRepositoryConnectRecovery(withPath, getAuthSessionSnapshot(), true, resolve));
  unmount();
  await act(async () => read.resolve(source));
  expect(resolve).toHaveBeenCalledTimes(1);
});
