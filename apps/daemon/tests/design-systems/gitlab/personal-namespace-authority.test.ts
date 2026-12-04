// A design system connected to GitLab in its owner's PERSONAL namespace
// (registry row with no Group): every design-system GitLab route used to
// answer 409 DS_GITLAB_AUTHORITY_STALE "no exact GitLab Group authority".
// Per F16 the backing repository is the authority, so the owner's personal
// workspace must pass the gate, the provider refresh and the visibility write,
// while another person's personal workspace stays refused.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { GitLabProjectMetadata } from '@open-design/contracts';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import type { RunActor } from '../../../src/auth/principal.js';
import {
  closeDatabase,
  ensureWorkspaceProject,
  ensureWorkspaceResource,
  getDesignSystemGitLab,
  getProject,
  insertProject,
  openDatabase,
  upsertDesignSystemGitLab,
} from '../../../src/db.js';
import { createDesignSystemGitLabAuthorityGate } from '../../../src/services/design-systems/gitlab/authority.js';
import { designSystemCloneId } from '../../../src/services/design-systems/gitlab/layout.js';
import { createDesignSystemGitLabRefreshService } from '../../../src/services/design-systems/gitlab/refresh.js';
import { createDesignSystemGitLabRegistry } from '../../../src/services/design-systems/gitlab/registry.js';
import type { GitLabProject } from '../../../src/services/gitlab/gitlab-api.js';
import { persistGitLabProviderMetadataRefresh } from '../../../src/services/gitlab/project-metadata-persistence.js';
import type { TokenLeaseService } from '../../../src/services/gitlab/token-lease.js';
import { createGitLabVisibilityService } from '../../../src/services/gitlab/visibility.js';

const DS = 'dce6-cloud-console';
const PROJECT_ID = designSystemCloneId(DS);
const OWNER = { workspaceId: 'u79', workspaceMemberId: 'member-u79', workspaceType: 'personal' as const };
const OTHER = { workspaceId: 'u80', workspaceMemberId: 'member-u80', workspaceType: 'personal' as const };
const NAMESPACE_ID = 5079;

const personalGitLab: GitLabProjectMetadata & { kind: 'design-system' } = {
  provider: 'gitlab',
  kind: 'design-system',
  projectId: 4242,
  pathWithNamespace: 'linghao.su/dce6-cloud-console',
  webUrl: 'https://gitlab.example/linghao.su/dce6-cloud-console',
  defaultBranch: 'main',
  visibility: 'private',
  namespaceKind: 'personal',
  namespaceId: NAMESPACE_ID,
  groupId: null,
  workspaceId: OWNER.workspaceId,
  pagesMode: 'none',
  pagesUrl: null,
  scaffold: { state: 'ready', step: 'probe_pages', code: null, attempt: 1, updatedAt: 1 },
};

const actor = { hubUserId: 'u79', gitlab: { id: 79, username: 'linghao.su' } } as unknown as RunActor;

describe('design systems in a personal GitLab namespace', () => {
  let dir: string | null = null;
  afterEach(async () => {
    closeDatabase();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  async function seed(overrides: { gitlab?: Partial<GitLabProjectMetadata>; resourceVisibility?: 'personal' | 'team' } = {}) {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-ds-personal-'));
    const db = openDatabase(dir, { dataDir: dir });
    const gitlab = { ...personalGitLab, ...(overrides.gitlab ?? {}) };
    insertProject(db, {
      id: PROJECT_ID,
      name: 'DCE6 Cloud Console',
      designSystemId: `user:${DS}`,
      metadata: { kind: 'design-system', name: 'DCE6 Cloud Console', gitlab },
      createdAt: 1,
      updatedAt: 1,
    });
    const visibility = overrides.resourceVisibility ?? 'personal';
    ensureWorkspaceProject(db, {
      projectId: PROJECT_ID,
      workspaceId: OWNER.workspaceId,
      visibility,
      resourceState: 'active',
      createdByWorkspaceMemberId: OWNER.workspaceMemberId,
      updatedByWorkspaceMemberId: OWNER.workspaceMemberId,
      createdAt: 1,
      updatedAt: 1,
    });
    ensureWorkspaceResource(db, 'design_system', OWNER.workspaceId, `user:${DS}`, {
      visibility,
      resourceState: 'active',
      createdByWorkspaceMemberId: OWNER.workspaceMemberId,
      updatedByWorkspaceMemberId: OWNER.workspaceMemberId,
      createdAt: 1,
      updatedAt: 1,
    });
    upsertDesignSystemGitLab(db, {
      designSystemId: DS,
      gitlabProjectId: personalGitLab.projectId,
      pathWithNamespace: personalGitLab.pathWithNamespace,
      defaultBranch: 'main',
      workspaceId: OWNER.workspaceId,
      updatedAt: 1,
    });
    const registry = createDesignSystemGitLabRegistry({
      db,
      scaffold: {} as never,
      scaffoldStore: {} as never,
      titleFor: () => 'DCE6 Cloud Console',
      emit: () => undefined,
    });
    return { db, registry };
  }

  function harness(seeded: Awaited<ReturnType<typeof seed>>, requester: typeof OWNER | typeof OTHER) {
    const errors: Array<{ status: number; code: string; message: string }> = [];
    const namespaces: unknown[] = [];
    const gate = createDesignSystemGitLabAuthorityGate({
      db: seeded.db,
      row: (id) => seeded.registry.row(id),
      destinationFor: async (_req, namespace) => {
        namespaces.push(namespace);
        if (namespace !== 'personal') throw new Error('no Group membership');
        return requester;
      },
      requestedContext: async () => requester,
      sendApiError: (_res, status, code, message) => { errors.push({ status, code, message }); },
    });
    const check = (min: 20 | 30) => gate({} as Request, {} as Response, seeded.registry.record(DS)!, min);
    return { check, errors, namespaces };
  }

  function remoteProject(overrides: Partial<GitLabProject> = {}): GitLabProject {
    return {
      id: personalGitLab.projectId,
      path_with_namespace: personalGitLab.pathWithNamespace,
      web_url: personalGitLab.webUrl,
      default_branch: 'main',
      empty_repo: false,
      creator_id: 79,
      visibility: 'internal',
      namespace: { id: NAMESPACE_ID, kind: 'user', full_path: 'linghao.su' },
      ...overrides,
    };
  }

  const lease: TokenLeaseService = {
    withGitLabToken: (_actor, _op, fn) => fn({ token: 'tok' } as never, { rejected: () => new Error('rejected') }),
  };

  it('lets the owner through the read and mutation gates of a personal-namespace design system', async () => {
    const seeded = await seed();
    const { check, errors, namespaces } = harness(seeded, OWNER);
    expect(await check(20)).toBe(true);
    expect(await check(30)).toBe(true);
    expect(errors).toEqual([]);
    expect(namespaces).toEqual(['personal', 'personal']);
  });

  it('refuses another person\'s personal workspace with an access error, not a stale-binding error', async () => {
    const seeded = await seed();
    const { check, errors } = harness(seeded, OTHER);
    expect(await check(20)).toBe(false);
    expect(errors).toEqual([expect.objectContaining({ status: 403, code: 'WORKSPACE_ACCESS_DENIED' })]);
  });

  it('refuses the owner when the request names a team workspace', async () => {
    const seeded = await seed();
    const team = { workspaceId: 'g1273', workspaceMemberId: 'member-team', workspaceType: 'team' as const };
    const errors: string[] = [];
    const gate = createDesignSystemGitLabAuthorityGate({
      db: seeded.db,
      row: (id) => seeded.registry.row(id),
      destinationFor: async () => OWNER,
      requestedContext: async () => team,
      sendApiError: (_res, _status, code) => { errors.push(code); },
    });
    expect(await gate({} as Request, {} as Response, seeded.registry.record(DS)!, 20)).toBe(false);
    expect(errors).toEqual(['WORKSPACE_ACCESS_DENIED']);
  });

  it('keeps refusing a personal binding whose three authorities disagree', async () => {
    const seeded = await seed({ resourceVisibility: 'team' });
    const { check, errors } = harness(seeded, OWNER);
    expect(await check(20)).toBe(false);
    expect(errors).toEqual([expect.objectContaining({ status: 409, code: 'DS_GITLAB_AUTHORITY_STALE' })]);
    expect(errors[0]!.message).not.toMatch(/Group/);
  });

  it('refuses a personal binding that also names a Group', async () => {
    const seeded = await seed({ gitlab: { groupId: 77 } });
    const { check, errors } = harness(seeded, OWNER);
    expect(await check(20)).toBe(false);
    expect(errors.map((e) => e.code)).toEqual(['DS_GITLAB_AUTHORITY_STALE']);
  });

  it('refreshes the GitLab-owned fields of a personal-namespace design system', async () => {
    const seeded = await seed();
    const refresh = createDesignSystemGitLabRefreshService({
      db: seeded.db,
      api: { project: async () => remoteProject() },
      lease,
      registry: seeded.registry,
    });
    const result = await refresh.refresh(actor, seeded.registry.record(DS)!);
    expect(result.gitlab).toMatchObject({ projectId: 4242, groupId: null, workspaceId: OWNER.workspaceId, visibility: 'internal' });
    expect((getProject(seeded.db, PROJECT_ID)?.metadata?.gitlab as GitLabProjectMetadata).visibility).toBe('internal');
  });

  it('refuses to adopt a personal design-system repository moved into another namespace', async () => {
    const seeded = await seed();
    const refresh = createDesignSystemGitLabRefreshService({
      db: seeded.db,
      api: { project: async () => remoteProject({ namespace: { id: 900, kind: 'group', full_path: 'some-group' } }) },
      lease,
      registry: seeded.registry,
    });
    await expect(refresh.refresh(actor, seeded.registry.record(DS)!)).rejects.toMatchObject({ code: 'GITLAB_TRANSFER_CONFLICT', status: 409 });
    expect((getProject(seeded.db, PROJECT_ID)?.metadata?.gitlab as GitLabProjectMetadata).visibility).toBe('private');
  });

  it('persists provider metadata for a consistent personal design-system binding only', async () => {
    const seeded = await seed();
    expect(persistGitLabProviderMetadataRefresh(seeded.db, PROJECT_ID, {
      ...personalGitLab,
      pathWithNamespace: 'linghao.su/dce6-console',
      webUrl: 'https://gitlab.example/linghao.su/dce6-console',
      visibility: 'public',
    }, 2)).toBe(true);
    expect(getDesignSystemGitLab(seeded.db, DS)).toMatchObject({ pathWithNamespace: 'linghao.su/dce6-console', workspaceId: OWNER.workspaceId });

    seeded.db.prepare("UPDATE workspace_resources SET visibility = 'team' WHERE resource_type = 'design_system' AND resource_id = ?").run(`user:${DS}`);
    expect(persistGitLabProviderMetadataRefresh(seeded.db, PROJECT_ID, {
      ...personalGitLab,
      pathWithNamespace: 'linghao.su/dce6-console',
      webUrl: 'https://gitlab.example/linghao.su/dce6-console',
      visibility: 'internal',
    }, 3)).toBe(false);
  });

  it('writes the visibility of a personal design-system repository with the owner\'s token', async () => {
    const seeded = await seed();
    const visibility = createGitLabVisibilityService({
      db: seeded.db,
      api: {
        project: async () => remoteProject(),
        setProjectVisibility: async (_token, id, value) => ({ ...remoteProject(), id, visibility: value }),
      },
      lease,
    });
    const out = await visibility.set(actor, PROJECT_ID, 'internal');
    expect(out.visibility).toBe('internal');
    expect(seeded.registry.metadata(DS)?.visibility).toBe('internal');
  });
});
