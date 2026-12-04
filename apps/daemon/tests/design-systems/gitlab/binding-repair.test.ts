import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeDatabase, ensureWorkspaceProject, ensureWorkspaceResource, getDesignSystemGitLab,
  getProject, getProjectGitLabScaffold, getWorkspaceResourceByResourceId, updateProject, insertProjectGitLabRelocation,
  insertProject, openDatabase, upsertDesignSystemGitLab, upsertProjectGitLabScaffold, deleteWorkspaceResourceByResourceId,
  listDesignSystemUpgradeJobs, listDesignSystemVersionProposals, upsertDesignSystemUpgradeJob, upsertDesignSystemVersionProposal,
} from '../../../src/db.js';
import { deleteUserDesignSystem } from '../../../src/design-systems/index.js';
import { registerDesignSystemRoutes } from '../../../src/routes/design-systems.js';
import { workspaceTeamDesignSystemBindingResourceId } from '../../../src/design-systems/workspace-team-binding.js';
import { teamResourceWorkspaceRoot } from '../../../src/collab/team-resource-materialization.js';
import { createDesignSystemGitLabDeleteGate, repairDesignSystemGitLabBindings, deleteDesignSystemGitLabBinding } from '../../../src/services/design-systems/gitlab/lifecycle.js';
import { createScaffoldStore } from '../../../src/services/gitlab/scaffold-store.js';
import { createDesignSystemGitLabRegistry } from '../../../src/services/design-systems/gitlab/registry.js';

let dataDir = '';
afterEach(async () => { closeDatabase(); if (dataDir) await rm(dataDir, { recursive: true, force: true }); });

async function setup() {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-ds-bindings-'));
  const db = openDatabase(dataDir, { dataDir });
  const root = path.join(dataDir, 'design-systems');
  await mkdir(path.join(root, 'legacy'), { recursive: true });
  await writeFile(path.join(root, 'legacy', 'DESIGN.md'), '# Legacy\n');
  insertProject(db, { id: 'ds-legacy', name: 'Legacy', designSystemId: 'user:legacy', metadata: {
    importedFrom: 'design-system', marker: 'keep', gitlab: {
      provider: 'gitlab', projectId: 12, pathWithNamespace: 'alice/legacy', webUrl: 'https://gitlab.test/alice/legacy',
      defaultBranch: 'main', namespaceKind: 'personal', workspaceId: 'personal-alice', visibility: 'private',
    },
  }, createdAt: 1, updatedAt: 1 });
  ensureWorkspaceProject(db, { projectId: 'ds-legacy', workspaceId: 'personal-alice', visibility: 'personal', resourceState: 'active', createdAt: 1, updatedAt: 1 });
  ensureWorkspaceResource(db, 'design_system', 'personal-alice', 'user:legacy', { visibility: 'personal', resourceState: 'active' });
  upsertProjectGitLabScaffold(db, { projectId: 'ds-legacy', state: 'ready', step: 'probe_pages', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
  return { db, root };
}

it('finalizes the design-system registry in the scaffold READY transaction without an event subscriber', async () => {
  const { db } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', updatedAt: 1 });
  const store = createScaffoldStore({ db });
  store.ready('ds-legacy', 2);
  expect(getProjectGitLabScaffold(db, 'ds-legacy')?.state).toBe('ready');
  expect(getDesignSystemGitLab(db, 'legacy')).toMatchObject({ gitlabProjectId: 12, pathWithNamespace: 'alice/legacy' });
});

it('repairs a legacy user DS on first registry touch without a GitLab lease and preserves its personal namespace', async () => {
  const { db, root } = await setup();
  const scaffold = { start: vi.fn(), retry: vi.fn() };
  const registry = createDesignSystemGitLabRegistry({ db, scaffold, scaffoldStore: createScaffoldStore({ db }), titleFor: () => 'Legacy', emit: () => {}, userDesignSystemsRoot: root } as Parameters<typeof createDesignSystemGitLabRegistry>[0]);
  expect(registry.record('legacy')).toMatchObject({ metadata: { kind: 'design-system', gitlab: { kind: 'design-system', projectId: 12, namespaceKind: 'personal' } } });
  expect(getProject(db, 'ds-legacy')?.metadata).toMatchObject({ kind: 'design-system', marker: 'keep', gitlab: { kind: 'design-system' } });
  expect(getProject(db, 'ds-legacy')?.metadata?.gitlab).not.toHaveProperty('namespaceId');
  expect(getDesignSystemGitLab(db, 'legacy')).toMatchObject({ gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', workspaceId: 'personal-alice' });
  const before = getProject(db, 'ds-legacy');
  registry.record('legacy');
  expect(getProject(db, 'ds-legacy')).toEqual(before);
  expect(scaffold.start).not.toHaveBeenCalled();
  expect(await readFile(path.join(root, 'legacy', 'DESIGN.md'), 'utf8')).toBe('# Legacy\n');
});

it('deleting a GitLab DS removes its catalogue, team materialization, registry and hidden project together', async () => {
  const { db, root } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
  const teamDir = path.join(teamResourceWorkspaceRoot(root, 'personal-alice'), 'legacy');
  await mkdir(teamDir, { recursive: true });
  await writeFile(path.join(teamDir, 'DESIGN.md'), '# Stale mirror\n');
  const routes = new Map<string, (...args: any[]) => unknown>();
  const app = { get: () => {}, post: () => {}, patch: () => {}, delete: (route: string, handler: (...args: any[]) => unknown) => routes.set(route, handler) };
  registerDesignSystemRoutes(app as never, {
    db, paths: { USER_DESIGN_SYSTEMS_DIR: root, CRAFT_DIR: '' }, projectFiles: {}, projectStore: {},
    workspaceResources: { getWorkspaceResource: () => undefined, getWorkspaceResourceByResourceId: () => undefined },
    verifyWorkspaceRequestAuthority: async () => { throw new Error('unexpected authority call'); },
    designSystems: { canMutateUserDesignSystem: async () => true, deleteUserDesignSystem, unshareTeamDesignSystemIfShared: async () => false },
    generationJobs: {},
  } as never);
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), end: vi.fn() };
  await routes.get('/api/design-systems/:id')!({ params: { id: 'user:legacy' }, headers: {}, get: () => undefined }, res);
  expect(res.status).toHaveBeenCalledWith(204);
  expect(getDesignSystemGitLab(db, 'legacy')).toBeNull();
  expect(getProject(db, 'ds-legacy')).toBeNull();
  expect(getProjectGitLabScaffold(db, 'ds-legacy')).toBeNull();
  expect(getWorkspaceResourceByResourceId(db, 'design_system', 'user:legacy')).toBeUndefined();
  await expect(readFile(path.join(root, 'legacy', 'DESIGN.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(path.join(teamDir, 'DESIGN.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps a binding whose catalogue directory is missing: the next fetch refreshes it (B15)', async () => {
  const { db, root } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
  await rm(path.join(root, 'legacy'), { recursive: true });
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  expect(getDesignSystemGitLab(db, 'legacy')).toMatchObject({ gitlabProjectId: 12 });
  expect(getProject(db, 'ds-legacy')).not.toBeNull();
  expect(getWorkspaceResourceByResourceId(db, 'design_system', 'user:legacy')?.workspaceId).toBe('personal-alice');
});

it.each(['resource'])('repairs existing orphans whose %s is gone and is idempotent', async () => {
  const { db, root } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
  deleteWorkspaceResourceByResourceId(db, 'design_system', 'user:legacy');
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  expect(getDesignSystemGitLab(db, 'legacy')).toBeNull();
  expect(getProject(db, 'ds-legacy')).toBeNull();
  expect(getProjectGitLabScaffold(db, 'ds-legacy')).toBeNull();
  await expect(readFile(path.join(root, 'legacy', 'DESIGN.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('startup repairs ready placeholder rows without replacing published versions', async () => {
  const { db, root } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', latestVersion: '1.2.3', latestTag: 'v1.2.3', updatedAt: 1 });
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  const repaired = getDesignSystemGitLab(db, 'legacy');
  expect(repaired).toMatchObject({ gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', latestVersion: '1.2.3', latestTag: 'v1.2.3' });
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  expect(getDesignSystemGitLab(db, 'legacy')).toEqual(repaired);
});

it('keeps a finalized binding after relocation even when its bootstrap scaffold has the original path', async () => {
  const { db, root } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'new-team/legacy', updatedAt: 3 });
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  expect(getDesignSystemGitLab(db, 'legacy')?.pathWithNamespace).toBe('new-team/legacy');
});

it('deleting a Team GitLab binding preserves a same-id Personal design system', async () => {
  const { db, root } = await setup();
  const teamId = workspaceTeamDesignSystemBindingResourceId('team-1', 'user:legacy');
  ensureWorkspaceResource(db, 'design_system', 'team-1', teamId, { visibility: 'team', resourceState: 'active' });
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'team-1', gitlabProjectId: 55, pathWithNamespace: 'team/legacy', updatedAt: 1 });
  const teamDir = path.join(teamResourceWorkspaceRoot(root, 'team-1'), 'legacy');
  await mkdir(teamDir, { recursive: true });
  await writeFile(path.join(teamDir, 'DESIGN.md'), '# Team\n');
  await deleteDesignSystemGitLabBinding({ db, userDesignSystemsRoot: root }, 'legacy', teamId);
  expect(getWorkspaceResourceByResourceId(db, 'design_system', 'user:legacy')?.workspaceId).toBe('personal-alice');
  expect(getProject(db, 'ds-legacy')).not.toBeNull();
  expect(await readFile(path.join(root, 'legacy', 'DESIGN.md'), 'utf8')).toBe('# Legacy\n');
  expect(getDesignSystemGitLab(db, 'legacy')).toBeNull();
  expect(getWorkspaceResourceByResourceId(db, 'design_system', teamId)).toBeUndefined();
  await expect(readFile(path.join(teamDir, 'DESIGN.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('recognizes a legacy hidden backing project without designSystemId from its user catalogue', async () => {
  const { db, root } = await setup();
  updateProject(db, 'ds-legacy', { designSystemId: null });
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  expect(getProject(db, 'ds-legacy')).toMatchObject({ designSystemId: 'user:legacy', metadata: { kind: 'design-system' } });
  expect(getDesignSystemGitLab(db, 'legacy')).toMatchObject({ gitlabProjectId: 12 });
});

it('leaves an orphan with an active repository relocation for the existing recovery flow', async () => {
  const { db, root } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
  insertProjectGitLabRelocation(db, { projectId: 'ds-legacy', gitlabProjectId: 12, actorHubUserId: 'alice', sourceGitLab: {}, sourceWorkspaceId: 'personal-alice', destinationWorkspaceId: 'team-1', destinationWorkspaceMemberId: 'alice-team', destinationGroupId: 100, createdAt: 1, updatedAt: 1 });
  await rm(path.join(root, 'legacy'), { recursive: true });
  await expect(repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root })).resolves.toBeUndefined();
  expect(getDesignSystemGitLab(db, 'legacy')).not.toBeNull();
  expect(getProject(db, 'ds-legacy')).not.toBeNull();
});

it('rolls back all SQLite deletion rows when registry cleanup fails', async () => {
  const { db, root } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
  db.exec("CREATE TRIGGER fail_registry_delete BEFORE DELETE ON design_system_gitlab BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END");
  await expect(deleteDesignSystemGitLabBinding({ db, userDesignSystemsRoot: root }, 'legacy')).rejects.toThrow('injected delete failure');
  expect(getProject(db, 'ds-legacy')).not.toBeNull();
  expect(getProjectGitLabScaffold(db, 'ds-legacy')).not.toBeNull();
  expect(getWorkspaceResourceByResourceId(db, 'design_system', 'user:legacy')).toBeDefined();
  expect(getDesignSystemGitLab(db, 'legacy')).not.toBeNull();
});

it('recovers an interrupted catalogue swap before orphan cleanup and retains the binding idempotently', async () => {
  const { db, root } = await setup();
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
  const scratch = path.join(root, '.catalogue-refresh', 'legacy');
  await mkdir(scratch, { recursive: true });
  await rename(path.join(root, 'legacy'), path.join(scratch, 'previous'));

  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  expect(await readFile(path.join(root, 'legacy', 'DESIGN.md'), 'utf8')).toBe('# Legacy\n');
  const registry = getDesignSystemGitLab(db, 'legacy');
  const project = getProject(db, 'ds-legacy');
  expect(registry).toMatchObject({ gitlabProjectId: 12, pathWithNamespace: 'alice/legacy' });
  expect(project).toMatchObject({ designSystemId: 'user:legacy', metadata: { kind: 'design-system' } });
  expect(getWorkspaceResourceByResourceId(db, 'design_system', 'user:legacy')?.workspaceId).toBe('personal-alice');

  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root });
  expect(getDesignSystemGitLab(db, 'legacy')).toEqual(registry);
  expect(getProject(db, 'ds-legacy')).toEqual(project);
  expect(await readFile(path.join(root, 'legacy', 'DESIGN.md'), 'utf8')).toBe('# Legacy\n');
});

it('backfills the repository identity a READY scaffold created when the binding never learned it', async () => {
  const { db, root } = await setup();
  const project = getProject(db, 'ds-legacy')!;
  const gitlab = project.metadata!.gitlab as Record<string, unknown>;
  updateProject(db, 'ds-legacy', { metadata: { ...project.metadata, gitlab: { ...gitlab, kind: 'design-system', projectId: 0, pathWithNamespace: '', webUrl: '' } }, updatedAt: 1 });
  upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
  await repairDesignSystemGitLabBindings({ db, userDesignSystemsRoot: root, gitlabUrl: () => 'https://gitlab.test/' });
  expect(getProject(db, 'ds-legacy')?.metadata?.gitlab).toMatchObject({
    kind: 'design-system', projectId: 12, pathWithNamespace: 'alice/legacy', webUrl: 'https://gitlab.test/alice/legacy',
  });
});

describe('deleting a design system in GitLab (B15)', () => {
  function routesFor(db: ReturnType<typeof openDatabase>, root: string, gate?: (req: unknown, id: string) => Promise<void>) {
    const routes = new Map<string, (...args: any[]) => unknown>();
    const app = { get: () => {}, post: () => {}, patch: () => {}, delete: (route: string, handler: (...args: any[]) => unknown) => routes.set(route, handler) };
    registerDesignSystemRoutes(app as never, {
      db, paths: { USER_DESIGN_SYSTEMS_DIR: root, CRAFT_DIR: '' }, projectFiles: {}, projectStore: {},
      workspaceResources: { getWorkspaceResource: () => undefined, getWorkspaceResourceByResourceId: () => undefined },
      verifyWorkspaceRequestAuthority: async () => { throw new Error('unexpected authority call'); },
      designSystems: { canMutateUserDesignSystem: async () => true, deleteUserDesignSystem, unshareTeamDesignSystemIfShared: async () => false },
      generationJobs: {},
      ...(gate ? { authorizeDesignSystemDelete: gate } : {}),
    } as never);
    return async () => {
      const res = { req: { method: 'DELETE' }, status: vi.fn(), json: vi.fn(), end: vi.fn() };
      res.status.mockReturnValue(res);
      res.json.mockReturnValue(res);
      await routes.get('/api/design-systems/:id')!({ params: { id: 'user:legacy' }, headers: {}, get: () => undefined }, res);
      return res;
    };
  }

  function gateFor(db: ReturnType<typeof openDatabase>, role: 'owner' | 'admin' | 'member', accessLevel: number | null) {
    return createDesignSystemGitLabDeleteGate({
      db,
      workspaceRole: async () => ({ workspaceId: 'personal-alice', role }),
      repositoryAccessLevel: vi.fn(async () => accessLevel),
    });
  }

  it('refuses a Developer who is not a workspace owner/admin and removes nothing', async () => {
    const { db, root } = await setup();
    upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
    const res = await routesFor(db, root, gateFor(db, 'member', 30))();

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: 'GITLAB_MAINTAINER_REQUIRED' }) });
    expect(getDesignSystemGitLab(db, 'legacy')).not.toBeNull();
    expect(getProject(db, 'ds-legacy')).not.toBeNull();
    expect(await readFile(path.join(root, 'legacy', 'DESIGN.md'), 'utf8')).toBe('# Legacy\n');
  });

  it.each([['a repository Maintainer', 'member', 40], ['a workspace admin', 'admin', 30], ['a workspace owner', 'owner', null]] as const)(
    'lets %s delete it, removing proposals, upgrade jobs, scaffold, mirror and every user\'s clone',
    async (_label, role, level) => {
      const { db, root } = await setup();
      upsertDesignSystemGitLab(db, { designSystemId: 'legacy', workspaceId: 'personal-alice', gitlabProjectId: 12, pathWithNamespace: 'alice/legacy', updatedAt: 1 });
      upsertDesignSystemVersionProposal(db, { designSystemId: 'legacy', version: '1.0.0', state: 'open', updatedAt: 1 });
      upsertDesignSystemUpgradeJob(db, { id: 'job-1', designSystemId: 'legacy', version: '1.0.0', projectId: 'p1', requesterHubUserId: 'alice', phase: 'review', updatedAt: 1 } as never);
      const mirror = path.join(root, 'gitlab', 'legacy.git');
      await mkdir(mirror, { recursive: true });
      await writeFile(path.join(mirror, 'HEAD'), 'ref: refs/heads/main\n');
      const clones = ['alice', 'bob'].flatMap((user) => [
        path.join(dataDir, 'users', user, 'clones', 'ds-legacy'),
        path.join(dataDir, 'users', user, 'clones', 'ds-legacy.git'),
      ]);
      for (const dir of clones) await mkdir(dir, { recursive: true });
      const other = path.join(dataDir, 'users', 'bob', 'clones', 'ds-other');
      await mkdir(other, { recursive: true });

      const res = await routesFor(db, root, gateFor(db, role, level))();

      expect(res.status, JSON.stringify(res.json.mock.calls)).toHaveBeenCalledWith(204);
      expect(getDesignSystemGitLab(db, 'legacy')).toBeNull();
      expect(listDesignSystemVersionProposals(db, 'legacy')).toEqual([]);
      expect(listDesignSystemUpgradeJobs(db, 'legacy')).toEqual([]);
      expect(getProjectGitLabScaffold(db, 'ds-legacy')).toBeNull();
      await expect(stat(mirror)).rejects.toMatchObject({ code: 'ENOENT' });
      for (const dir of clones) await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await stat(other)).isDirectory()).toBe(true);
    },
  );
});
