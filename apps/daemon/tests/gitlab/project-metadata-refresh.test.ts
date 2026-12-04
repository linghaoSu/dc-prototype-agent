import { describe, expect, it } from 'vitest';

import type { GitLabProjectMetadata } from '@open-design/contracts';

import {
  boundGitLabNamespaceId,
  gitLabProviderMetadataChanged,
  refreshGitLabProviderMetadata,
} from '../../src/services/gitlab/project-metadata.js';

const local: GitLabProjectMetadata = {
  provider: 'gitlab',
  projectId: 42,
  pathWithNamespace: 'example-org/examples/original',
  webUrl: 'https://gitlab.example/example-org/examples/original',
  defaultBranch: 'main',
  visibility: 'internal',
  namespaceKind: 'group',
  namespaceId: 1273,
  groupId: 1273,
  workspaceId: 'g1273',
  pagesMode: 'path-prefix',
  pagesUrl: 'https://pages.example/original',
  scaffold: { state: 'ready', step: 'probe_pages', code: null, attempt: 1, updatedAt: 1 },
};

describe('GitLab immutable-id metadata refresh', () => {
  it('adopts provider rename/default branch/visibility while preserving local authority', () => {
    const refreshed = refreshGitLabProviderMetadata(local, {
      id: 42,
      path_with_namespace: 'example-org/examples/renamed',
      web_url: 'https://gitlab.example/example-org/examples/renamed',
      default_branch: 'trunk',
      empty_repo: false,
      creator_id: 7,
      visibility: 'public',
      namespace: { id: 1273, kind: 'group', full_path: 'example-org/examples' },
    });

    expect(refreshed).toEqual({
      ...local,
      pathWithNamespace: 'example-org/examples/renamed',
      webUrl: 'https://gitlab.example/example-org/examples/renamed',
      defaultBranch: 'trunk',
      visibility: 'public',
    });
    expect(gitLabProviderMetadataChanged(local, refreshed!)).toBe(true);
  });

  it('rejects a provider response for another immutable project id', () => {
    expect(refreshGitLabProviderMetadata(local, {
      id: 99,
      path_with_namespace: 'example-org/examples/renamed',
      web_url: 'https://gitlab.example/example-org/examples/renamed',
      default_branch: 'trunk',
      empty_repo: false,
      creator_id: 7,
      visibility: 'public',
    })).toBeNull();
  });

  it('ties a legacy personal binding without namespaceId to the namespace its path names', () => {
    const { namespaceId: _drop, ...rest } = local;
    const legacy = {
      ...rest,
      pathWithNamespace: 'linghao.su/dce6-cloud-console',
      namespaceKind: 'personal',
      groupId: null,
    } as unknown as GitLabProjectMetadata;
    const remote = {
      id: 42,
      path_with_namespace: 'linghao.su/dce6-cloud-console',
      web_url: 'https://gitlab.example/linghao.su/dce6-cloud-console',
      default_branch: 'main',
      empty_repo: false,
      creator_id: 7,
      namespace: { id: 128, kind: 'user' as const, full_path: 'linghao.su' },
    };
    expect(boundGitLabNamespaceId(legacy, remote)).toBe(128);
    expect(boundGitLabNamespaceId(legacy, { ...remote, namespace: { id: 9, kind: 'user', full_path: 'someone.else' } }))
      .toBeNull();
    expect(boundGitLabNamespaceId(local, { ...remote, namespace: { id: 9, kind: 'group', full_path: 'x' } })).toBe(1273);
  });
});
