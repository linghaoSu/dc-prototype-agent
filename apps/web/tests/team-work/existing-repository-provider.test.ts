import { afterEach, expect, it, vi } from 'vitest';
import { fetchProjectGitLabRepositories, previewProjectGitLabRepository } from '../../src/providers/project-gitlab';
import { workspaceContextFixture } from '../helpers/workspace-context';

afterEach(() => vi.unstubAllGlobals());
const workspace = workspaceContextFixture({ workspaceId: 'source', workspaceMemberId: 'member-source' });

it('encodes personal search and pagination and reads using the original workspace pair', async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ items: [], nextCursor: null })));
  vi.stubGlobal('fetch', fetch);
  await fetchProjectGitLabRepositories('p/1', { namespace: 'personal', search: 'design & test', cursor: '2' }, workspace);
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  const parsed = new URL(url, 'http://test');
  expect(parsed.pathname).toBe('/api/projects/p%2F1/gitlab/repositories');
  expect(Object.fromEntries(parsed.searchParams)).toEqual({ namespace: 'personal', search: 'design & test', cursor: '2' });
  expect(init.cache).toBe('no-store'); expect(init.body).toBeUndefined();
  const headers = new Headers(init.headers);
  expect(headers.get('x-od-workspace-id')).toBe('source');
  expect(headers.get('x-od-workspace-member-id')).toBe('member-source');
});

it('selects a Group by its numeric identifier and preview sends no actor, clone or destination authority', async () => {
  const fetch = vi.fn(async () => new Response('{}')); vi.stubGlobal('fetch', fetch);
  await fetchProjectGitLabRepositories('p1', { namespace: { groupId: 8 } }, workspace);
  await previewProjectGitLabRepository('p1', { repositoryId: 71 }, workspace);
  const calls = fetch.mock.calls as unknown as Array<[string, RequestInit]>;
  expect(calls[0]?.[0]).toBe('/api/projects/p1/gitlab/repositories?groupId=8');
  expect(calls[1]?.[0]).toBe('/api/projects/p1/gitlab/connect/preview');
  expect(calls[1]?.[1].method).toBe('POST');
  expect(JSON.parse(calls[1]?.[1].body as string)).toEqual({ repositoryId: 71 });
  const headers = new Headers(calls[1]?.[1].headers);
  expect(headers.get('x-od-workspace-member-id')).toBe('member-source');
});
