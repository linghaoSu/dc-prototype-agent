import { afterEach, describe, expect, it, vi } from 'vitest';
import { splitThinkingBlocks } from '../../src/workbench/components/ContextPanel';
import {
  emptyProjectRepoMapping,
  fetchProjectRepoMapping,
  persistProjectRepoMapping,
  searchGitLabRepos,
  resolveRepoForModule,
  type ProjectRepoMapping,
} from '../../src/workbench/components/project-repo-mapping';

describe('GitLab mapping for a project', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const repository = { repositoryId: 41, pathWithNamespace: 'team/sample', webUrl: 'https://gitlab.example.test/team/sample' };
  const expected = { projectId: 41, label: 'team/sample', webUrl: repository.webUrl };

  it('maps repositoryId from the GitLab picker and resolves a path, a URL or an ID directly', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ items: [repository], nextCursor: null }))
      .mockImplementation(async () => Response.json({ repository }));
    vi.stubGlobal('fetch', request);
    expect(await searchGitLabRepos('sample')).toEqual([expected]);
    expect(request.mock.calls[0]?.[0]).toBe('/api/gitlab/repos?search=sample');
    for (const reference of ['team/sample', repository.webUrl, '41']) {
      expect(await searchGitLabRepos(reference)).toEqual([expected]);
      expect(request).toHaveBeenLastCalledWith('/api/gitlab/resolve', expect.objectContaining({
        method: 'POST', body: JSON.stringify({ reference }),
      }));
    }
  });

  it('distinguishes no matches from a failed lookup and an empty mapping from a failed save', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ mapping: null }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 })));
    expect(await searchGitLabRepos('missing')).toEqual([]);
    await expect(searchGitLabRepos('sample')).rejects.toMatchObject({ status: 403 });
    expect(await fetchProjectRepoMapping('one')).toEqual(emptyProjectRepoMapping());
    expect(await persistProjectRepoMapping('one', { ...emptyProjectRepoMapping(), frontend: expected })).toBeNull();
  });
});

describe('v0.2.0 workbench helpers', () => {
  it('resolves frontend, backend, and QA repo reuse modes', () => {
    const base: ProjectRepoMapping = {
      ...emptyProjectRepoMapping(),
      frontend: { projectId: 4120, label: 'ndx/frontend-ui' },
      backend: { projectId: 4121, label: 'ndx/infery-server' },
      qaMode: 'reuse_frontend',
      qa: { projectId: 4122, label: 'ndx/e2e-suite' },
    };

    expect(resolveRepoForModule(base, 'frontend')?.projectId).toBe(4120);
    expect(resolveRepoForModule(base, 'backend')?.projectId).toBe(4121);
    expect(resolveRepoForModule(base, 'qa')?.projectId).toBe(4120);

    const reuseBe: ProjectRepoMapping = { ...base, qaMode: 'reuse_backend' };
    expect(resolveRepoForModule(reuseBe, 'qa')?.projectId).toBe(4121);

    const customQa: ProjectRepoMapping = { ...base, qaMode: 'custom' };
    expect(resolveRepoForModule(customQa, 'qa')?.projectId).toBe(4122);
  });

  it('extracts <thinking> blocks separately from assistant response body', () => {
    const raw = '<thinking>先核对 GitLab #56</thinking>\n已更新模型测试草稿。';
    expect(splitThinkingBlocks(raw)).toEqual({
      thinking: '先核对 GitLab #56',
      body: '已更新模型测试草稿。',
    });
  });
});
