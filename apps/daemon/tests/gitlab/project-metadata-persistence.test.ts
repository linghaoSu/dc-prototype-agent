import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { GitLabProjectMetadata } from '@open-design/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  closeDatabase,
  ensureWorkspaceProject,
  ensureWorkspaceResource,
  getDesignSystemGitLab,
  getProject,
  insertProject,
  insertProjectGitLabRelocation,
  openDatabase,
  upsertDesignSystemGitLab,
} from '../../src/db.js';
import { designSystemCloneId } from '../../src/services/design-systems/gitlab/layout.js';
import { persistGitLabProviderMetadataRefresh } from '../../src/services/gitlab/project-metadata-persistence.js';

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
};

describe('GitLab provider metadata persistence', () => {
  let dir: string | null = null;
  afterEach(async () => {
    closeDatabase();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  async function database() {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-gitlab-metadata-'));
    return openDatabase(dir, { dataDir: dir });
  }

  function bindDesignSystem(db: Awaited<ReturnType<typeof database>>, projectId: string, designSystemId: string): void {
    ensureWorkspaceProject(db, {
      projectId,
      workspaceId: 'g1273',
      visibility: 'team',
      resourceState: 'active',
      createdByWorkspaceMemberId: 'member-1',
      updatedByWorkspaceMemberId: 'member-1',
      createdAt: 1,
      updatedAt: 1,
    });
    ensureWorkspaceResource(db, 'design_system', 'g1273', `user:${designSystemId}`, {
      visibility: 'team',
      resourceState: 'active',
      createdByWorkspaceMemberId: 'member-1',
      updatedByWorkspaceMemberId: 'member-1',
      createdAt: 1,
      updatedAt: 1,
    });
  }

  it('updates only provider fields and ignores observed Workspace authority', async () => {
    const db = await database();
    insertProject(db, { id: 'p1', name: 'p1', metadata: { kind: 'prototype', gitlab: local }, createdAt: 1, updatedAt: 1 });

    expect(persistGitLabProviderMetadataRefresh(db, 'p1', {
      ...local,
      pathWithNamespace: 'example-org/examples/renamed',
      webUrl: 'https://gitlab.example/example-org/examples/renamed',
      defaultBranch: 'trunk',
      visibility: 'public',
      workspaceId: 'attacker-controlled',
      groupId: 999,
      pagesUrl: 'https://attacker.invalid',
    }, 2)).toBe(true);

    expect(getProject(db, 'p1')?.metadata?.gitlab).toEqual({
      ...local,
      pathWithNamespace: 'example-org/examples/renamed',
      webUrl: 'https://gitlab.example/example-org/examples/renamed',
      defaultBranch: 'trunk',
      visibility: 'public',
    });
  });

  it('skips persistence while a relocation intent owns the binding', async () => {
    const db = await database();
    insertProject(db, { id: 'p1', name: 'p1', metadata: { kind: 'prototype', gitlab: local }, createdAt: 1, updatedAt: 1 });
    insertProjectGitLabRelocation(db, {
      projectId: 'p1', gitlabProjectId: 42, actorHubUserId: 'u1', sourceGitLab: local as unknown as Record<string, unknown>,
      sourceWorkspaceId: 'g1273', destinationWorkspaceId: 'g200', destinationWorkspaceMemberId: 'm1', destinationGroupId: 200,
      createdAt: 2, updatedAt: 2,
    });

    expect(persistGitLabProviderMetadataRefresh(db, 'p1', {
      ...local,
      pathWithNamespace: 'example-org/examples/renamed',
      webUrl: 'https://gitlab.example/example-org/examples/renamed',
      visibility: 'public',
    }, 3)).toBe(false);
    expect(getProject(db, 'p1')?.metadata?.gitlab).toEqual(local);
  });

  it('atomically refreshes a design-system backing project and its read model', async () => {
    const db = await database();
    const projectId = designSystemCloneId('acme');
    const gitlab = { ...local, kind: 'design-system' as const, pagesMode: 'none' as const, pagesUrl: null };
    insertProject(db, { id: projectId, name: 'Acme', metadata: { kind: 'design-system', gitlab }, createdAt: 1, updatedAt: 1 });
    bindDesignSystem(db, projectId, 'acme');
    upsertDesignSystemGitLab(db, {
      designSystemId: 'acme', gitlabProjectId: 42, pathWithNamespace: local.pathWithNamespace,
      defaultBranch: 'main', workspaceId: 'g1273', latestVersion: '1.0.0', updatedAt: 1,
    });

    expect(persistGitLabProviderMetadataRefresh(db, projectId, {
      ...gitlab,
      pathWithNamespace: 'example-org/examples/renamed',
      webUrl: 'https://gitlab.example/example-org/examples/renamed',
      defaultBranch: 'trunk',
      visibility: 'public',
    }, 2)).toBe(true);

    expect(getProject(db, projectId)?.metadata?.gitlab).toMatchObject({
      pathWithNamespace: 'example-org/examples/renamed',
      defaultBranch: 'trunk', visibility: 'public', workspaceId: 'g1273', groupId: 1273,
    });
    expect(getDesignSystemGitLab(db, 'acme')).toMatchObject({
      pathWithNamespace: 'example-org/examples/renamed',
      defaultBranch: 'trunk', workspaceId: 'g1273', latestVersion: '1.0.0',
    });
  });

  it('does not partially refresh a stale design-system authority pair', async () => {
    const db = await database();
    const projectId = designSystemCloneId('acme');
    const gitlab = { ...local, kind: 'design-system' as const, pagesMode: 'none' as const, pagesUrl: null };
    insertProject(db, { id: projectId, name: 'Acme', metadata: { kind: 'design-system', gitlab }, createdAt: 1, updatedAt: 1 });
    bindDesignSystem(db, projectId, 'acme');
    upsertDesignSystemGitLab(db, {
      designSystemId: 'acme', gitlabProjectId: 42, pathWithNamespace: 'stale/path',
      defaultBranch: 'main', workspaceId: 'g1273', updatedAt: 1,
    });

    expect(persistGitLabProviderMetadataRefresh(db, projectId, {
      ...gitlab,
      pathWithNamespace: 'example-org/examples/renamed',
      webUrl: 'https://gitlab.example/example-org/examples/renamed',
      visibility: 'public',
    }, 2)).toBe(false);
    expect(getProject(db, projectId)?.metadata?.gitlab).toEqual(gitlab);
    expect(getDesignSystemGitLab(db, 'acme')?.pathWithNamespace).toBe('stale/path');
  });

  it('fails closed when any canonical design-system Workspace authority drifts', async () => {
    const db = await database();
    const projectId = designSystemCloneId('acme');
    const gitlab = { ...local, kind: 'design-system' as const, pagesMode: 'none' as const, pagesUrl: null };
    insertProject(db, { id: projectId, name: 'Acme', metadata: { kind: 'design-system', gitlab }, createdAt: 1, updatedAt: 1 });
    bindDesignSystem(db, projectId, 'acme');
    upsertDesignSystemGitLab(db, {
      designSystemId: 'acme', gitlabProjectId: 42, pathWithNamespace: local.pathWithNamespace,
      defaultBranch: 'main', workspaceId: 'g1273', updatedAt: 1,
    });
    db.prepare("UPDATE workspace_resources SET visibility = 'personal' WHERE resource_type = 'design_system' AND resource_id = 'user:acme'").run();

    expect(persistGitLabProviderMetadataRefresh(db, projectId, {
      ...gitlab,
      visibility: 'public',
    }, 2)).toBe(false);
    expect((getProject(db, projectId)?.metadata?.gitlab as GitLabProjectMetadata).visibility).toBe('internal');
  });
});
