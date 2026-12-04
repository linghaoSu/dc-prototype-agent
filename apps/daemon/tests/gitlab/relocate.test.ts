import { describe, expect, it, vi } from 'vitest';

import { createGitLabApi, type GitLabProject } from '../../src/services/gitlab/gitlab-api.js';
import {
  createGitLabRelocationService,
  duplicateProjectMetadata,
  relocatedProjectMetadata,
} from '../../src/services/gitlab/relocate.js';
import type { RunActor } from '../../src/auth/principal.js';

function project(pathWithNamespace: string, namespaceId = 200) {
  return {
    id: 17,
    path_with_namespace: pathWithNamespace,
    web_url: `https://gitlab.example.test/${pathWithNamespace}`,
    default_branch: 'main',
    empty_repo: false,
    creator_id: 9,
    visibility: 'internal',
    namespace: { id: namespaceId, kind: 'group' as const, full_path: pathWithNamespace.split('/').slice(0, -1).join('/') },
  };
}

describe('GitLab project relocation', () => {
  it('a normal duplicate drops every remote identity instead of sharing the source repository', () => {
    expect(duplicateProjectMetadata({
      kind: 'prototype',
      gitlab: {
        provider: 'gitlab',
        projectId: 17,
        pathWithNamespace: 'source/design',
        webUrl: 'https://gitlab.example.test/source/design',
        defaultBranch: 'main',
        namespaceKind: 'group',
        groupId: 100,
        workspaceId: 'g100',
      },
      gitlabConnect: { provider: 'gitlab', projectId: 18 },
      history: { mode: 'gitlab' },
      baseDir: '/outside',
      projectLocationId: 'external',
    }, { id: 'source-id', name: 'Source' })).toEqual({
      kind: 'prototype',
      sourceProjectId: 'source-id',
      sourceProjectName: 'Source',
    });
  });

  it('preserves managed history settings when duplicating a local project', () => {
    expect(duplicateProjectMetadata({
      kind: 'prototype',
      history: { mode: 'managed', enabledAt: 42 },
    }, { id: 'source-id', name: 'Source' })).toEqual({
      kind: 'prototype',
      history: { mode: 'managed', enabledAt: 42 },
      sourceProjectId: 'source-id',
      sourceProjectName: 'Source',
    });
  });

  it('updates only daemon-owned GitLab destination fields after a verified transfer', () => {
    expect(relocatedProjectMetadata({
      kind: 'prototype',
      gitlab: {
        provider: 'gitlab',
        projectId: 17,
        pathWithNamespace: 'source/design',
        webUrl: 'https://gitlab.example.test/source/design',
        defaultBranch: 'main',
        namespaceKind: 'group',
        groupId: 100,
        workspaceId: 'g100',
        pagesMode: 'subfolder',
        pagesUrl: 'https://pages.example.test/source/design',
      },
      history: { mode: 'gitlab' },
    }, project('target/design', 200), {
      workspaceId: 'g200',
      workspaceMemberId: 'member-9',
      workspaceType: 'team',
      groupId: 200,
    })).toMatchObject({
      kind: 'prototype',
      history: { mode: 'gitlab' },
      gitlab: {
        provider: 'gitlab',
        projectId: 17,
        pathWithNamespace: 'target/design',
        webUrl: 'https://gitlab.example.test/target/design',
        defaultBranch: 'main',
        namespaceKind: 'group',
        groupId: 200,
        workspaceId: 'g200',
        pagesMode: 'unknown',
        pagesUrl: null,
      },
    });
  });

  it('uses GitLab project transfer with the destination namespace id', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(JSON.stringify(project('source/design', 100)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const api = createGitLabApi({
      gitlabUrl: () => 'https://gitlab.example.test',
      fetchImpl,
    });

    await api.transferProject('secret-token', 17, 200);

    expect(calls).toEqual([{
      url: 'https://gitlab.example.test/api/v4/projects/17/transfer',
      method: 'PUT',
      body: { namespace: 200 },
    }]);
  });

  it('leases once, verifies the remote destination, then persists server-owned metadata', async () => {
    const calls: string[] = [];
    let reads = 0;
    const service = createGitLabRelocationService({
      api: {
        async project() {
          calls.push(`project:${reads}`);
          return reads++ === 0 ? project('source/design', 100) : project('target/design', 200);
        },
        async transferProject(_token, projectId, namespaceId) {
          calls.push(`transfer:${projectId}:${namespaceId}`);
          return project('target/design', namespaceId);
        },
      },
      lease: {
        async withGitLabToken(_actor, op, fn) {
          calls.push(`lease:${op.operation}:${op.projectId}`);
          return fn({ token: 'secret', expiresAt: Date.now() + 60_000, tail: 'cret' }, { rejected: () => new Error('rejected') as never });
        },
      },
      prepare: ({ actor, project: local, previous, target }) => {
        calls.push('prepare');
        return { projectId: local.id, gitlabProjectId: previous.projectId, actorHubUserId: actor.hubUserId, previous, target, createdAt: 1 };
      },
      finalize: ({ intent, remote }) => {
        const metadata = relocatedProjectMetadata({ kind: 'prototype', gitlab: intent.previous }, remote, intent.target);
        calls.push(`finalize:${(metadata.gitlab as { pathWithNamespace: string }).pathWithNamespace}`);
        return metadata.gitlab as never;
      },
    });
    const result = await service.move({ hubUserId: 'u1' } as RunActor, {
      id: 'p1',
      metadata: {
        kind: 'prototype',
        gitlab: {
          provider: 'gitlab', projectId: 17, pathWithNamespace: 'source/design', webUrl: 'https://gitlab.example.test/source/design',
          defaultBranch: 'main', visibility: 'internal', namespaceKind: 'group', namespaceId: 100, groupId: 100, workspaceId: 'g100',
        },
      },
    }, { groupId: 200, workspaceId: 'g200', workspaceMemberId: 'm1', workspaceType: 'team' });

    expect(result.gitlab.pathWithNamespace).toBe('target/design');
    expect(calls).toEqual([
      'lease:api:p1',
      'project:0',
      'prepare',
      'transfer:17:200',
      'project:1',
      'finalize:target/design',
    ]);
  });

  it.each([
    { name: 'missing remote project', remote: null, code: 'GITLAB_PROJECT_NOT_FOUND' },
    { name: 'archived remote project', remote: { ...project('source/design', 100), archived: true }, code: 'GITLAB_PROJECT_ARCHIVED' },
    { name: 'out-of-band rename', remote: project('source/renamed', 100), code: 'GITLAB_TRANSFER_CONFLICT' },
  ] satisfies Array<{ name: string; remote: GitLabProject | null; code: string }>)('does not claim a durable intent for $name', async ({ remote, code }) => {
    const prepare = vi.fn(() => ({
      projectId: 'p1', gitlabProjectId: 17, actorHubUserId: 'u1',
      previous: {
        provider: 'gitlab' as const, projectId: 17, pathWithNamespace: 'source/design', webUrl: 'https://gitlab.example.test/source/design',
        defaultBranch: 'main', visibility: 'internal' as const, namespaceKind: 'group' as const, namespaceId: 100, groupId: 100, workspaceId: 'g100',
      },
      target: { groupId: 200, workspaceId: 'g200', workspaceMemberId: 'm1', workspaceType: 'team' as const },
      createdAt: 1,
    }));
    const transferProject = vi.fn(async () => project('target/design', 200));
    const service = createGitLabRelocationService({
      api: { project: async () => remote, transferProject },
      lease: { withGitLabToken: async (_actor, _op, fn) => fn({ token: 'secret', expiresAt: Date.now() + 60_000, tail: 'cret' }, { rejected: () => new Error('rejected') as never }) },
      prepare,
      finalize: () => { throw new Error('unexpected finalize'); },
    });

    await expect(service.move({ hubUserId: 'u1' } as RunActor, {
      id: 'p1',
      metadata: { gitlab: {
        provider: 'gitlab', projectId: 17, pathWithNamespace: 'source/design', webUrl: 'https://gitlab.example.test/source/design',
        defaultBranch: 'main', visibility: 'internal', namespaceKind: 'group', namespaceId: 100, groupId: 100, workspaceId: 'g100',
      } },
    }, { groupId: 200, workspaceId: 'g200', workspaceMemberId: 'm1', workspaceType: 'team' })).rejects.toMatchObject({ code });
    expect(prepare).not.toHaveBeenCalled();
    expect(transferProject).not.toHaveBeenCalled();
  });

  it('is idempotent when GitLab already reports the requested group', async () => {
    let transfers = 0;
    const service = createGitLabRelocationService({
      api: {
        project: async () => project('target/design', 200),
        transferProject: async () => { transfers += 1; return project('target/design', 200); },
      },
      lease: { withGitLabToken: async (_actor, _op, fn) => fn({ token: 'secret', expiresAt: Date.now() + 60_000, tail: 'cret' }, { rejected: () => new Error('rejected') as never }) },
      prepare: ({ actor, project: local, previous, target }) => ({ projectId: local.id, gitlabProjectId: previous.projectId, actorHubUserId: actor.hubUserId, previous, target, createdAt: 1 }),
      finalize: ({ intent, remote }) => relocatedProjectMetadata({ gitlab: intent.previous }, remote, intent.target).gitlab as never,
    });
    await service.move({ hubUserId: 'u1' } as RunActor, {
      id: 'p1',
      metadata: {
        gitlab: { provider: 'gitlab', projectId: 17, pathWithNamespace: 'source/design', webUrl: '', defaultBranch: 'main', visibility: 'internal', namespaceId: 100, workspaceId: 'g100' },
      },
    }, { groupId: 200, workspaceId: 'g200', workspaceMemberId: 'm1', workspaceType: 'team' });
    expect(transfers).toBe(0);
  });

  it('keeps the durable intent across an ambiguous transfer timeout and reconciles by immutable project id', async () => {
    const target = { groupId: 200, workspaceId: 'g200', workspaceMemberId: 'm1', workspaceType: 'team' as const };
    const local = {
      id: 'p1',
      metadata: {
        kind: 'prototype',
        gitlab: {
          provider: 'gitlab' as const, projectId: 17, pathWithNamespace: 'source/design', webUrl: 'https://gitlab.example.test/source/design',
          defaultBranch: 'main', visibility: 'internal' as const, namespaceKind: 'group' as const, namespaceId: 100, groupId: 100, workspaceId: 'g100',
        },
      },
    };
    let active: Awaited<ReturnType<Parameters<typeof createGitLabRelocationService>[0]['prepare']>> | null = null;
    let remote = project('source/design', 100);
    let timeOutAfterMove = true;
    let transfers = 0;
    let finalizes = 0;
    const service = () => createGitLabRelocationService({
      api: {
        project: async (_token, projectId) => {
          expect(projectId).toBe(17);
          return remote;
        },
        transferProject: async (_token, projectId, groupId) => {
          expect(projectId).toBe(17);
          transfers += 1;
          remote = project('target/design', groupId);
          if (timeOutAfterMove) throw new Error('socket timed out after GitLab committed');
          return remote;
        },
      },
      lease: { withGitLabToken: async (_actor, _op, fn) => fn({ token: 'secret', expiresAt: Date.now() + 60_000, tail: 'cret' }, { rejected: () => new Error('rejected') as never }) },
      prepare: ({ actor, project: p, previous, target: destination }) => {
        active ??= { projectId: p.id, gitlabProjectId: previous.projectId, actorHubUserId: actor.hubUserId, previous, target: destination, createdAt: 1 };
        return active;
      },
      finalize: ({ intent, remote: verified }) => {
        expect(active?.gitlabProjectId).toBe(verified.id);
        finalizes += 1;
        active = null;
        return relocatedProjectMetadata(local.metadata, verified, intent.target).gitlab as never;
      },
    });

    await expect(service().move({ hubUserId: 'u1' } as RunActor, local, target)).rejects.toThrow(/timed out/u);
    expect(active).not.toBeNull();
    expect(remote.namespace?.id).toBe(200);
    timeOutAfterMove = false;
    const recovered = await service().move({ hubUserId: 'u1' } as RunActor, local, target);
    expect(recovered.gitlab.pathWithNamespace).toBe('target/design');
    expect(transfers).toBe(1);
    expect(finalizes).toBe(1);
    expect(active).toBeNull();
  });

  it('reconciles after a crash between the verified transfer and local finalize', async () => {
    const actor = { hubUserId: 'u1' } as RunActor;
    const target = { groupId: 200, workspaceId: 'g200', workspaceMemberId: 'm1', workspaceType: 'team' as const };
    const local = {
      id: 'p1',
      metadata: {
        gitlab: {
          provider: 'gitlab' as const, projectId: 17, pathWithNamespace: 'source/design', webUrl: 'https://gitlab.example.test/source/design',
          defaultBranch: 'main', visibility: 'internal' as const, namespaceKind: 'group' as const, namespaceId: 100, groupId: 100, workspaceId: 'g100',
        },
      },
    };
    let active: Awaited<ReturnType<Parameters<typeof createGitLabRelocationService>[0]['prepare']>> | null = null;
    let remote = project('source/design', 100);
    let transfers = 0;
    let crashBeforeCommit = true;
    const make = () => createGitLabRelocationService({
      api: {
        project: async () => remote,
        transferProject: async (_token, _projectId, groupId) => {
          transfers += 1;
          remote = project('target/design', groupId);
          return remote;
        },
      },
      lease: { withGitLabToken: async (_actor, _op, fn) => fn({ token: 'secret', expiresAt: Date.now() + 60_000, tail: 'cret' }, { rejected: () => new Error('rejected') as never }) },
      prepare: ({ actor, project: p, previous, target: destination }) => {
        active ??= { projectId: p.id, gitlabProjectId: previous.projectId, actorHubUserId: actor.hubUserId, previous, target: destination, createdAt: 1 };
        return active;
      },
      finalize: ({ intent, remote: verified }) => {
        if (crashBeforeCommit) throw new Error('simulated daemon crash before local commit');
        active = null;
        return relocatedProjectMetadata(local.metadata, verified, intent.target).gitlab as never;
      },
    });

    await expect(make().move(actor, local, target)).rejects.toThrow(/simulated daemon crash/u);
    expect(active).not.toBeNull();
    expect(remote.namespace?.id).toBe(200);
    crashBeforeCommit = false;
    await expect(make().move(actor, local, target)).resolves.toMatchObject({
      gitlab: { projectId: 17, pathWithNamespace: 'target/design' },
    });
    expect(transfers).toBe(1);
    expect(active).toBeNull();
  });

  it('uses the durable claim as the cross-service concurrency lock', async () => {
    const actorU = { hubUserId: 'u1' } as RunActor;
    const local = {
      id: 'p1',
      metadata: {
        gitlab: {
          provider: 'gitlab' as const, projectId: 17, pathWithNamespace: 'source/design', webUrl: '',
          defaultBranch: 'main', visibility: 'internal' as const, namespaceKind: 'group' as const, namespaceId: 100, groupId: 100, workspaceId: 'g100',
        },
      },
    };
    let active: Awaited<ReturnType<Parameters<typeof createGitLabRelocationService>[0]['prepare']>> | null = null;
    let remote = project('source/design', 100);
    let markTransferStarted!: () => void;
    const transferStarted = new Promise<void>((resolve) => { markTransferStarted = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const make = () => createGitLabRelocationService({
      api: {
        project: async () => remote,
        transferProject: async () => {
          markTransferStarted();
          await held;
          remote = project('target/design', 200);
          return remote;
        },
      },
      lease: { withGitLabToken: async (_actor, _op, fn) => fn({ token: 'secret', expiresAt: Date.now() + 60_000, tail: 'cret' }, { rejected: () => new Error('rejected') as never }) },
      prepare: ({ actor, project: p, previous, target }) => {
        if (active && (active.target.groupId !== target.groupId || active.target.workspaceId !== target.workspaceId)) {
          throw new Error('durable destination conflict');
        }
        active ??= { projectId: p.id, gitlabProjectId: previous.projectId, actorHubUserId: actor.hubUserId, previous, target, createdAt: 1 };
        return active;
      },
      finalize: ({ intent, remote }) => relocatedProjectMetadata(local.metadata, remote, intent.target).gitlab as never,
    });
    const first = make().move(actorU, local, { groupId: 200, workspaceId: 'g200', workspaceMemberId: 'm1', workspaceType: 'team' });
    await transferStarted;
    await expect(make().move(actorU, local, { groupId: 300, workspaceId: 'g300', workspaceMemberId: 'm1', workspaceType: 'team' })).rejects.toThrow(/destination conflict/u);
    release();
    await expect(first).resolves.toMatchObject({ destination: { groupId: 200 } });
  });
});
