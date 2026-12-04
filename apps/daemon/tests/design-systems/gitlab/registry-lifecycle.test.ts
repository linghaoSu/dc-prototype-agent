import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  closeDatabase,
  ensureWorkspaceProject,
  ensureWorkspaceResource,
  getDesignSystemGitLab,
  getProject,
  getProjectGitLabRelocation,
  getProjectGitLabScaffold,
  getWorkspaceProjectByProjectId,
  getWorkspaceResourceByResourceId,
  insertProject,
} from '../../../src/db.js';
import { writeUserDesignSystemWorkspaceClaim } from '../../../src/design-systems/index.js';
import { createDesignSystemGitLabCopyService } from '../../../src/services/design-systems/gitlab/copy.js';
import { designSystemCloneId } from '../../../src/services/design-systems/gitlab/layout.js';
import { createDesignSystemGitLabRegistry } from '../../../src/services/design-systems/gitlab/registry.js';
import { createDesignSystemGitLabRefreshService } from '../../../src/services/design-systems/gitlab/refresh.js';
import { createDesignSystemGitLabRelocationService } from '../../../src/services/design-systems/gitlab/relocate.js';
import { createGitLabVisibilityService } from '../../../src/services/gitlab/visibility.js';
import { scaffoldHarness, type ScaffoldHarness } from '../../gitlab/helpers.js';
import { dsRoster } from './helpers.js';

const DESIGN_SYSTEM_ID = 'canonical-acme';
const PROJECT_ID = designSystemCloneId(DESIGN_SYSTEM_ID);
const SOURCE = { workspaceId: 'personal-u', workspaceMemberId: 'member-u' };
const DESTINATION = {
  workspaceId: 'ws-100',
  workspaceMemberId: 'member-100',
  workspaceType: 'team' as const,
};

describe.sequential('GitLab design-system canonical lifecycle', () => {
  let h: ScaffoldHarness | null = null;

  afterEach(async () => {
    if (h) {
      await h.gitlab.close();
      closeDatabase();
      await rm(h.dataDir, { recursive: true, force: true });
    }
    h = null;
  });

  async function setup(options: { visibility?: 'private' | 'internal' | 'public' } = {}) {
    h = await scaffoldHarness({
      ...(options.visibility ? { groupVisibility: options.visibility } : {}),
    });
    const systemRoot = path.join(h.dataDir, 'design-systems', DESIGN_SYSTEM_ID);
    await mkdir(systemRoot, { recursive: true });
    await writeFile(path.join(systemRoot, 'DESIGN.md'), '# Canonical Acme\n', 'utf8');
    await writeFile(path.join(systemRoot, 'user-screen.html'), '<main>keep me</main>\n', 'utf8');
    insertProject(h.db, {
      id: PROJECT_ID,
      name: 'Canonical Acme',
      designSystemId: `user:${DESIGN_SYSTEM_ID}`,
      metadata: {
        kind: 'design-system',
        importedFrom: 'design-system',
        entryFile: 'DESIGN.md',
        userOwnedMarker: { keep: true },
      },
      createdAt: 1,
      updatedAt: 1,
    });
    ensureWorkspaceProject(h.db, {
      projectId: PROJECT_ID,
      workspaceId: SOURCE.workspaceId,
      visibility: 'personal',
      resourceState: 'active',
      createdByWorkspaceMemberId: SOURCE.workspaceMemberId,
      updatedByWorkspaceMemberId: SOURCE.workspaceMemberId,
      createdAt: 1,
      updatedAt: 1,
    });
    ensureWorkspaceResource(
      h.db,
      'design_system',
      SOURCE.workspaceId,
      `user:${DESIGN_SYSTEM_ID}`,
      {
        visibility: 'personal',
        resourceState: 'active',
        createdByWorkspaceMemberId: SOURCE.workspaceMemberId,
        updatedByWorkspaceMemberId: SOURCE.workspaceMemberId,
        createdAt: 1,
        updatedAt: 1,
      },
    );
    const events: Array<Record<string, unknown>> = [];
    const registry = createDesignSystemGitLabRegistry({
      db: h.db,
      scaffold: h.scaffold,
      scaffoldStore: h.store,
      titleFor: () => 'Canonical Acme',
      emit: (event) => events.push(event as unknown as Record<string, unknown>),
      now: () => 10,
    });
    return { registry, events, systemRoot };
  }

  async function connect(
    registry: ReturnType<typeof createDesignSystemGitLabRegistry>,
  ) {
    return registry.create(h!.actorU, {
      designSystemId: DESIGN_SYSTEM_ID,
      title: 'Canonical Acme',
      groupId: 100,
      destination: DESTINATION,
      source: SOURCE,
      slug: DESIGN_SYSTEM_ID,
      templateFiles: dsRoster('0.0.0', {
        'user-screen.html': '<main>keep me</main>\n',
      }),
    });
  }

  it('upgrades ds-<id> in place, preserves user files and exposes public metadata', async () => {
    const { registry, systemRoot } = await setup({ visibility: 'public' });

    const pending = await connect(registry);
    expect(pending).toMatchObject({
      backingProjectId: PROJECT_ID,
      projectId: 0,
      workspaceId: DESTINATION.workspaceId,
      scaffold: { state: 'pending' },
    });
    await h!.scaffold.settle(PROJECT_ID);
    registry.onScaffoldEvent(PROJECT_ID, {
      type: 'scaffold-changed',
      state: 'ready',
      step: 'probe_pages',
      at: 20,
    });

    const project = getProject(h!.db, PROJECT_ID)!;
    const metadata = registry.metadata(DESIGN_SYSTEM_ID)!;
    expect(project.designSystemId).toBe(`user:${DESIGN_SYSTEM_ID}`);
    expect(project.metadata).toMatchObject({
      kind: 'design-system',
      importedFrom: 'design-system',
      entryFile: 'DESIGN.md',
      userOwnedMarker: { keep: true },
      gitlab: {
        kind: 'design-system',
        visibility: 'public',
        groupId: 100,
        workspaceId: DESTINATION.workspaceId,
        scaffold: { state: 'ready' },
      },
    });
    expect(metadata).toMatchObject({
      backingProjectId: PROJECT_ID,
      visibility: 'public',
      groupId: 100,
      workspaceId: DESTINATION.workspaceId,
      scaffold: { state: 'ready' },
    });
    expect(getWorkspaceProjectByProjectId(h!.db, PROJECT_ID)).toMatchObject({
      workspaceId: DESTINATION.workspaceId,
      createdByWorkspaceMemberId: DESTINATION.workspaceMemberId,
      visibility: 'team',
      resourceState: 'active',
    });
    expect(getWorkspaceResourceByResourceId(
      h!.db,
      'design_system',
      `user:${DESIGN_SYSTEM_ID}`,
    )).toMatchObject({
      workspaceId: DESTINATION.workspaceId,
      createdByWorkspaceMemberId: DESTINATION.workspaceMemberId,
      visibility: 'team',
      resourceState: 'active',
    });
    expect(getDesignSystemGitLab(h!.db, DESIGN_SYSTEM_ID)).toMatchObject({
      gitlabProjectId: metadata.projectId,
      pathWithNamespace: metadata.pathWithNamespace,
      workspaceId: DESTINATION.workspaceId,
    });
    expect(h!.db.prepare('SELECT id FROM projects WHERE id = ?').all(PROJECT_ID)).toHaveLength(1);
    expect(h!.db.prepare("SELECT id FROM projects WHERE id LIKE '__od_gitlab_design_system__-%'").all()).toEqual([]);
    expect(await readFile(path.join(systemRoot, 'DESIGN.md'), 'utf8')).toBe('# Canonical Acme\n');
    expect(await readFile(path.join(systemRoot, 'user-screen.html'), 'utf8')).toBe('<main>keep me</main>\n');
  });

  it('treats createdBy as audit metadata instead of current-member authorization', async () => {
    const { registry } = await setup();
    const result = await registry.create(h!.actorU, {
      designSystemId: DESIGN_SYSTEM_ID,
      title: 'Canonical Acme',
      groupId: 100,
      destination: DESTINATION,
      source: { workspaceId: SOURCE.workspaceId },
      slug: DESIGN_SYSTEM_ID,
      templateFiles: dsRoster('0.0.0'),
    });

    expect(result).toMatchObject({
      backingProjectId: PROJECT_ID,
      workspaceId: DESTINATION.workspaceId,
      scaffold: { state: 'pending' },
    });
    await h!.scaffold.settle(PROJECT_ID);
  });

  it('persists a failed scaffold and makes the same canonical project retryable', async () => {
    const { registry } = await setup();
    h!.beforeStep.current = (step, attempt) => {
      if (step === 'protect_tags' && attempt === 1) throw new Error('injected protect failure');
    };

    await connect(registry);
    await h!.scaffold.settle(PROJECT_ID);
    expect(getProjectGitLabScaffold(h!.db, PROJECT_ID)).toMatchObject({
      state: 'failed',
      step: 'protect_tags',
      attempt: 1,
    });
    expect(registry.metadata(DESIGN_SYSTEM_ID)?.scaffold).toMatchObject({
      state: 'failed',
      step: 'protect_tags',
    });

    h!.beforeStep.current = null;
    await registry.retry(h!.actorU, DESIGN_SYSTEM_ID);
    await h!.scaffold.settle(PROJECT_ID);
    expect(getProjectGitLabScaffold(h!.db, PROJECT_ID)).toMatchObject({
      state: 'ready',
      step: 'probe_pages',
      attempt: 2,
    });
    expect(registry.metadata(DESIGN_SYSTEM_ID)?.backingProjectId).toBe(PROJECT_ID);
  });

  it('rolls back every registry row when the durable scaffold plan cannot be stored', async () => {
    await setup();
    const registry = createDesignSystemGitLabRegistry({
      db: h!.db,
      scaffold: h!.scaffold,
      scaffoldStore: {
        get: h!.store.get,
        fail: h!.store.fail,
        begin: () => { throw new Error('injected scaffold-store failure'); },
      },
      titleFor: () => 'Canonical Acme',
      emit: () => {},
      now: () => 10,
    });

    await expect(connect(registry)).rejects.toThrow('injected scaffold-store failure');
    expect(getDesignSystemGitLab(h!.db, DESIGN_SYSTEM_ID)).toBeNull();
    expect(getProjectGitLabScaffold(h!.db, PROJECT_ID)).toBeNull();
    expect(getProject(h!.db, PROJECT_ID)?.metadata).toEqual({
      kind: 'design-system',
      importedFrom: 'design-system',
      entryFile: 'DESIGN.md',
      userOwnedMarker: { keep: true },
    });
    expect(getWorkspaceProjectByProjectId(h!.db, PROJECT_ID)).toMatchObject({
      workspaceId: SOURCE.workspaceId,
      createdByWorkspaceMemberId: SOURCE.workspaceMemberId,
    });
    expect(getWorkspaceResourceByResourceId(h!.db, 'design_system', `user:${DESIGN_SYSTEM_ID}`)).toMatchObject({
      workspaceId: SOURCE.workspaceId,
      createdByWorkspaceMemberId: SOURCE.workspaceMemberId,
    });
  });

  it('keeps a durable failed target when the scaffold launcher hand-off rejects', async () => {
    await setup();
    const events: Array<Record<string, unknown>> = [];
    const registry = createDesignSystemGitLabRegistry({
      db: h!.db,
      scaffold: {
        start: async () => { throw new Error('injected launcher rejection'); },
        retry: h!.scaffold.retry,
      },
      scaffoldStore: h!.store,
      titleFor: () => 'Canonical Acme',
      emit: (event) => events.push(event as unknown as Record<string, unknown>),
      now: () => 10,
    });

    const result = await connect(registry);
    expect(result).toMatchObject({
      backingProjectId: PROJECT_ID,
      workspaceId: DESTINATION.workspaceId,
      scaffold: { state: 'failed', step: 'verify_access', code: 'SCAFFOLD_FAILED' },
    });
    expect(getProjectGitLabScaffold(h!.db, PROJECT_ID)).toMatchObject({
      state: 'failed', step: 'verify_access', lastErrorCode: 'SCAFFOLD_FAILED',
    });
    expect(getDesignSystemGitLab(h!.db, DESIGN_SYSTEM_ID)).toMatchObject({
      workspaceId: DESTINATION.workspaceId,
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: 'design-system-scaffold-changed',
      designSystemId: DESIGN_SYSTEM_ID,
      state: 'failed',
      code: 'SCAFFOLD_FAILED',
    }));
  });

  it('moves the remote and all local authorities to the exact destination Group atomically', async () => {
    const { registry } = await setup();
    await connect(registry);
    await h!.scaffold.settle(PROJECT_ID);
    registry.onScaffoldEvent(PROJECT_ID, {
      type: 'scaffold-changed',
      state: 'ready',
      step: 'probe_pages',
      at: 20,
    });
    const source = registry.record(DESIGN_SYSTEM_ID)!;
    let remote = {
      id: source.metadata.gitlab.projectId,
      path_with_namespace: source.metadata.gitlab.pathWithNamespace,
      web_url: source.metadata.gitlab.webUrl,
      default_branch: source.metadata.gitlab.defaultBranch,
      empty_repo: false,
      creator_id: 42,
      visibility: source.metadata.gitlab.visibility ?? 'private',
      namespace: { id: 100, kind: 'group' as const, full_path: 'platform-design' },
    };
    const relocation = createDesignSystemGitLabRelocationService({
      db: h!.db,
      api: {
        project: async () => remote,
        transferProject: async (_token, projectId, namespaceId) => {
          expect(projectId).toBe(remote.id);
          expect(namespaceId).toBe(200);
          remote = {
            ...remote,
            path_with_namespace: `marketing/web/${remote.path_with_namespace.split('/').at(-1)}`,
            web_url: `${h!.gitlab.url}/marketing/web/${remote.path_with_namespace.split('/').at(-1)}`,
            namespace: { id: 200, kind: 'group', full_path: 'marketing/web' },
          };
          return remote;
        },
      },
      lease: h!.lease,
      now: () => 30,
    });

    const moved = await relocation.move(h!.actorU, source, {
      workspaceId: 'ws-200',
      workspaceMemberId: 'member-200',
      workspaceType: 'team',
      groupId: 200,
    });

    expect(moved).toMatchObject({
      projectId: registry.metadata(DESIGN_SYSTEM_ID)!.projectId,
      groupId: 200,
      workspaceId: 'ws-200',
    });
    expect(getProject(h!.db, PROJECT_ID)?.metadata?.gitlab).toMatchObject({
      kind: 'design-system',
      groupId: 200,
      workspaceId: 'ws-200',
      pathWithNamespace: expect.stringMatching(/^marketing\/web\//u),
    });
    expect(getWorkspaceProjectByProjectId(h!.db, PROJECT_ID)).toMatchObject({
      workspaceId: 'ws-200',
      createdByWorkspaceMemberId: 'member-200',
    });
    expect(getWorkspaceResourceByResourceId(
      h!.db,
      'design_system',
      `user:${DESIGN_SYSTEM_ID}`,
    )).toMatchObject({
      workspaceId: 'ws-200',
      createdByWorkspaceMemberId: 'member-200',
    });
    expect(getDesignSystemGitLab(h!.db, DESIGN_SYSTEM_ID)).toMatchObject({
      gitlabProjectId: moved.projectId,
      pathWithNamespace: moved.pathWithNamespace,
      workspaceId: 'ws-200',
    });
    expect(getProjectGitLabRelocation(h!.db, PROJECT_ID)).toBeNull();
  });

  it('F16b: writes design-system visibility with the requester\'s token and persists it through the three-authority seam', async () => {
    const { registry } = await setup({ visibility: 'internal' });
    await connect(registry);
    await h!.scaffold.settle(PROJECT_ID);
    registry.onScaffoldEvent(PROJECT_ID, {
      type: 'scaffold-changed', state: 'ready', step: 'probe_pages', at: 20,
    });
    const source = registry.record(DESIGN_SYSTEM_ID)!;
    const remote = h!.gitlab.projects().find((project) => project.id === source.metadata.gitlab.projectId)!;
    const visibility = createGitLabVisibilityService({ db: h!.db, api: h!.api, lease: h!.lease });

    const out = await visibility.set(h!.actorU, PROJECT_ID, 'internal');
    expect(out.visibility).toBe('internal');
    expect(remote.visibility).toBe('internal');
    expect(registry.metadata(DESIGN_SYSTEM_ID)?.visibility).toBe('internal');

    // The Group caps at internal: GitLab's 400 surfaces as a 409 and nothing is cached.
    await expect(visibility.set(h!.actorU, PROJECT_ID, 'public')).rejects.toMatchObject({ code: 'GITLAB_VISIBILITY_REJECTED', status: 409 });
    // A Developer is not a Maintainer: GitLab's 403 passes through.
    await expect(visibility.set(h!.actorV, PROJECT_ID, 'private')).rejects.toMatchObject({ code: 'GITLAB_VISIBILITY_FORBIDDEN', status: 403 });
    expect(registry.metadata(DESIGN_SYSTEM_ID)?.visibility).toBe('internal');
    expect(remote.visibility).toBe('internal');
  });

  it('refreshes public visibility from the immutable GitLab project id and rejects an out-of-band Group move', async () => {
    const { registry } = await setup({ visibility: 'private' });
    await connect(registry);
    await h!.scaffold.settle(PROJECT_ID);
    registry.onScaffoldEvent(PROJECT_ID, {
      type: 'scaffold-changed', state: 'ready', step: 'probe_pages', at: 20,
    });
    const source = registry.record(DESIGN_SYSTEM_ID)!;
    const remote = h!.gitlab.projects().find((project) => project.id === source.metadata.gitlab.projectId)!;
    expect(remote).toBeTruthy();
    expect(registry.metadata(DESIGN_SYSTEM_ID)?.visibility).toBe('private');

    remote.visibility = 'public';
    const refresh = createDesignSystemGitLabRefreshService({
      db: h!.db,
      api: h!.api,
      lease: h!.lease,
      registry,
    });
    const publicResult = await refresh.refresh(h!.actorU, source);
    expect(publicResult.gitlab.visibility).toBe('public');
    expect(registry.metadata(DESIGN_SYSTEM_ID)?.visibility).toBe('public');
    expect(getProject(h!.db, PROJECT_ID)?.metadata?.gitlab).toMatchObject({
      projectId: remote.id,
      namespaceKind: 'group',
      namespaceId: 100,
      groupId: 100,
      visibility: 'public',
    });

    remote.groupId = 200;
    await expect(refresh.refresh(h!.actorU, registry.record(DESIGN_SYSTEM_ID)!)).rejects.toMatchObject({
      code: 'GITLAB_TRANSFER_CONFLICT',
      status: 409,
    });
    expect(registry.metadata(DESIGN_SYSTEM_ID)).toMatchObject({
      projectId: remote.id,
      groupId: 100,
      visibility: 'public',
    });
  });

  it('copies source files into a distinct design system and scaffolds its canonical repository in another Group', async () => {
    const { registry, systemRoot } = await setup();
    await connect(registry);
    await h!.scaffold.settle(PROJECT_ID);
    registry.onScaffoldEvent(PROJECT_ID, {
      type: 'scaffold-changed', state: 'ready', step: 'probe_pages', at: 20,
    });
    const source = registry.record(DESIGN_SYSTEM_ID)!;
    const userDesignSystemsRoot = path.dirname(systemRoot);
    const copy = createDesignSystemGitLabCopyService({
      db: h!.db,
      userDesignSystemsRoot,
      registry,
      titleFor: () => 'Canonical Acme',
      reservedResourceIds: () => [`user:${DESIGN_SYSTEM_ID}`],
      persistWorkspaceClaim: (designSystemId, workspaceId) =>
        writeUserDesignSystemWorkspaceClaim(userDesignSystemsRoot, designSystemId, workspaceId),
      scaffoldFiles: async (designSystemId, title) => [
        { name: 'DESIGN.md', content: await readFile(path.join(userDesignSystemsRoot, designSystemId, 'DESIGN.md'), 'utf8') },
        { name: 'user-screen.html', content: await readFile(path.join(userDesignSystemsRoot, designSystemId, 'user-screen.html'), 'utf8') },
        { name: 'manifest.json', content: `${JSON.stringify({ schemaVersion: 'od-design-system-project/v1', id: designSystemId, name: title, version: '0.0.0' })}\n` },
      ],
    });

    const result = await copy.copy(h!.actorV, source, {}, {
      workspaceId: 'ws-200',
      workspaceMemberId: 'member-200',
      workspaceType: 'team',
      groupId: 200,
    });

    expect(result.designSystemId).not.toBe(DESIGN_SYSTEM_ID);
    expect(result.backingProjectId).toBe(designSystemCloneId(result.designSystemId));
    expect(result.gitlab).toMatchObject({
      backingProjectId: result.backingProjectId,
      groupId: 200,
      workspaceId: 'ws-200',
      scaffold: { state: 'pending' },
    });
    expect(await readFile(path.join(userDesignSystemsRoot, result.designSystemId, 'DESIGN.md'), 'utf8')).toBe('# Canonical Acme\n');
    expect(await readFile(path.join(userDesignSystemsRoot, result.designSystemId, 'user-screen.html'), 'utf8')).toBe('<main>keep me</main>\n');
    expect(await readFile(path.join(systemRoot, 'user-screen.html'), 'utf8')).toBe('<main>keep me</main>\n');

    await h!.scaffold.settle(result.backingProjectId);
    registry.onScaffoldEvent(result.backingProjectId, {
      type: 'scaffold-changed', state: 'ready', step: 'probe_pages', at: 30,
    });
    const metadata = registry.metadata(result.designSystemId)!;
    expect(metadata).toMatchObject({
      backingProjectId: result.backingProjectId,
      groupId: 200,
      workspaceId: 'ws-200',
      pathWithNamespace: expect.stringMatching(/^marketing\/web\//u),
      scaffold: { state: 'ready' },
    });
    expect(getProject(h!.db, result.backingProjectId)).toMatchObject({
      designSystemId: `user:${result.designSystemId}`,
      metadata: { gitlab: { namespaceKind: 'group', namespaceId: 200, groupId: 200, workspaceId: 'ws-200' } },
    });
    expect(getWorkspaceProjectByProjectId(h!.db, result.backingProjectId)).toMatchObject({
      workspaceId: 'ws-200', visibility: 'team', resourceState: 'active',
    });
    expect(getWorkspaceResourceByResourceId(h!.db, 'design_system', `user:${result.designSystemId}`)).toMatchObject({
      workspaceId: 'ws-200', visibility: 'team', resourceState: 'active',
    });
    expect(getDesignSystemGitLab(h!.db, result.designSystemId)).toMatchObject({
      gitlabProjectId: metadata.projectId,
      pathWithNamespace: metadata.pathWithNamespace,
      workspaceId: 'ws-200',
    });
    expect(h!.gitlab.pushLog).toContainEqual(expect.objectContaining({
      project: metadata.pathWithNamespace,
      result: 'ok',
    }));
  });
});
