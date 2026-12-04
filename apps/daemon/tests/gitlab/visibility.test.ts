// F16b — GitLab-owned repository visibility for a GitLab-backed project. The
// write goes to GitLab with the requester's own token; GitLab's role check
// (Maintainer) and namespace cap decide; the value GitLab reports is cached in
// `metadata.gitlab` only. A change made directly in GitLab converges on the
// next authenticated refresh.

import { rm } from 'node:fs/promises';

import type { GitLabProjectMetadata } from '@open-design/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { closeDatabase, getProject, insertProject, insertProjectGitLabRelocation } from '../../src/db.js';
import { createGitLabVisibilityService } from '../../src/services/gitlab/visibility.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness } from './helpers.js';

const describeGit = gitAvailable() ? describe.sequential : describe.skip;

describeGit('GitLab repository visibility (F16b)', () => {
  let h: ScaffoldHarness | null = null;

  afterEach(async () => {
    if (h) {
      await h.gitlab.close();
      closeDatabase();
      await rm(h.dataDir, { recursive: true, force: true });
    }
    h = null;
  });

  async function setup(opts: { groupVisibility: 'private' | 'internal' | 'public'; groupId?: 100 | 200 }) {
    h = await scaffoldHarness({ groupVisibility: opts.groupVisibility });
    const groupId = opts.groupId ?? 100;
    const namespace = groupId === 100 ? 'platform-design' : 'marketing/web';
    const created = await h.gitlab.createProject({ pathWithNamespace: `${namespace}/checkout`, groupId, creatorId: 42 });
    const remote = h.gitlab.projects().find((p) => p.id === created.id)!;
    const gitlab: GitLabProjectMetadata = {
      provider: 'gitlab',
      projectId: created.id,
      pathWithNamespace: remote.pathWithNamespace,
      webUrl: remote.webUrl,
      defaultBranch: 'main',
      visibility: 'private',
      namespaceKind: 'group',
      namespaceId: groupId,
      groupId,
      workspaceId: `ws-${groupId}`,
    };
    insertProject(h.db, { id: 'p1', name: 'Checkout', metadata: { kind: 'prototype', gitlab }, createdAt: 1, updatedAt: 1 });
    insertProject(h.db, { id: 'local', name: 'Local', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
    const service = createGitLabVisibilityService({ db: h.db, api: h.api, lease: h.lease });
    return { service, remote, gitlab };
  }

  const stored = () => (getProject(h!.db, 'p1')?.metadata?.gitlab as GitLabProjectMetadata).visibility;

  it('writes visibility with the Maintainer\'s token and caches what GitLab reports', async () => {
    const { service, remote } = await setup({ groupVisibility: 'public' });
    const out = await service.set(h!.actorU, 'p1', 'public');
    expect(out.visibility).toBe('public');
    expect(out.gitlab.visibility).toBe('public');
    expect(remote.visibility).toBe('public');
    expect(stored()).toBe('public');
    const put = h!.gitlab.requestLog.find((r) => r.method === 'PUT' && /\/projects\/\d+$/u.test(r.path));
    expect(put?.body).toEqual({ visibility: 'public' });
    // The requester's own token (user-u's), never another identity.
    expect(put?.token4).toBe('glpa');
    expect(h!.leases.at(-1)?.runtimeKey).toBe('odr_user-u');
  });

  it('a Developer is refused by GitLab: 403 GITLAB_VISIBILITY_FORBIDDEN, cache untouched', async () => {
    const { service, remote } = await setup({ groupVisibility: 'public' });
    await expect(service.set(h!.actorV, 'p1', 'internal')).rejects.toMatchObject({ code: 'GITLAB_VISIBILITY_FORBIDDEN', status: 403 });
    expect(remote.visibility).toBe('private');
    expect(stored()).toBe('private');
  });

  it('a namespace cap is GitLab\'s 400 → 409 GITLAB_VISIBILITY_REJECTED with GitLab\'s message', async () => {
    const { service, remote } = await setup({ groupVisibility: 'internal' });
    const err = await service.set(h!.actorU, 'p1', 'public').catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'GITLAB_VISIBILITY_REJECTED', status: 409 });
    expect((err as Error).message).toContain('public is not allowed in a internal group.');
    expect(remote.visibility).toBe('private');
    expect(stored()).toBe('private');
  });

  it('an unlinked project is fixed private → 409 GITLAB_NOT_CONNECTED; a relocating one is refused', async () => {
    const { service, gitlab } = await setup({ groupVisibility: 'public' });
    await expect(service.set(h!.actorU, 'local', 'public')).rejects.toMatchObject({ code: 'GITLAB_NOT_CONNECTED', status: 409 });
    insertProjectGitLabRelocation(h!.db, {
      projectId: 'p1', gitlabProjectId: gitlab.projectId, actorHubUserId: 'user-u', sourceGitLab: gitlab as unknown as Record<string, unknown>,
      sourceWorkspaceId: 'ws-100', destinationWorkspaceId: 'ws-200', destinationWorkspaceMemberId: 'm1', destinationGroupId: 200,
      createdAt: 2, updatedAt: 2,
    });
    await expect(service.set(h!.actorU, 'p1', 'public')).rejects.toMatchObject({ code: 'GITLAB_TRANSFER_IN_PROGRESS' });
    expect(h!.gitlab.requestLog.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('a visibility change made directly in GitLab converges on the next authenticated refresh', async () => {
    const { service, remote } = await setup({ groupVisibility: 'public' });
    expect(stored()).toBe('private');
    remote.visibility = 'internal';
    const out = await service.current(h!.actorV, 'p1');
    expect(out.visibility).toBe('internal');
    expect(stored()).toBe('internal');
  });
});
