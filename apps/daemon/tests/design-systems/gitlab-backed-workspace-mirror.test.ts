// A user design system whose backing `ds-<id>` project lives in GitLab (F14h)
// is edited through each user's clone, never through the daemon's local
// mirror. Preparing a run with that design system must not try to resolve the
// clone without an actor — on a multi-user daemon that throws
// GITLAB_ACTOR_REQUIRED and failed every run that used the design system.

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import {
  createUserDesignSystem,
  LEGACY_DESIGN_SYSTEM_ARTIFACTS,
  linkUserDesignSystemProject,
  listDesignSystems,
  listUserDesignSystemFiles,
  readDesignSystem,
  readDesignSystemPackageInfo,
  readDesignSystemStaticFile,
  readUserDesignSystemFile,
  readUserDesignSystemFileBytes,
  syncUserDesignSystemAssetsFromFiles,
} from '../../src/design-systems/index.js';
import { createDesignSystemServerServices } from '../../src/design-systems/server-services.js';
import { closeDatabase, getProject, insertProject, openDatabase, updateProject } from '../../src/db.js';
import {
  __resetGitLabCloneResolverForTests,
  installGitLabCloneResolver,
  isSafeId,
  listFiles,
  readProjectFile,
  resolveProjectDir,
  writeProjectFile,
} from '../../src/projects.js';

let workRoot = '';
let db: ReturnType<typeof openDatabase>;

beforeEach(async () => {
  workRoot = await mkdtemp(path.join(tmpdir(), 'od-ds-gitlab-mirror-'));
  db = openDatabase(workRoot, { dataDir: workRoot });
  installGitLabCloneResolver((projectId, actor) => path.join(workRoot, 'users', actor!.hubUserId, 'clones', projectId));
});

afterEach(async () => {
  __resetGitLabCloneResolverForTests();
  closeDatabase();
  if (workRoot) await rm(workRoot, { recursive: true, force: true });
});

it('leaves a GitLab-backed design-system project to its clones instead of mirroring into it without an actor', async () => {
  const userDesignSystemsDir = path.join(workRoot, 'design-systems');
  const projectsDir = path.join(workRoot, 'projects');
  await mkdir(userDesignSystemsDir, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  const services = createDesignSystemServerServices({
    roots: { SKILL_ROOTS: [], DESIGN_TEMPLATE_ROOTS: [], ALL_SKILL_LIKE_ROOTS: [] },
    paths: { PROJECTS_DIR: projectsDir, DESIGN_SYSTEMS_DIR: path.join(workRoot, 'built-in'), USER_DESIGN_SYSTEMS_DIR: userDesignSystemsDir },
    skills: { listSkills: async () => [], findSkillById: () => undefined },
    designSystems: {
      listDesignSystems, readDesignSystem, readDesignSystemPackageInfo, readDesignSystemStaticFile,
      listUserDesignSystemFiles, readUserDesignSystemFile, readUserDesignSystemFileBytes,
      linkUserDesignSystemProject, syncUserDesignSystemAssetsFromFiles, LEGACY_DESIGN_SYSTEM_ARTIFACTS,
    } as unknown as Parameters<typeof createDesignSystemServerServices>[0]['designSystems'],
    projects: { getProject, insertProject, updateProject, readProjectFile, writeProjectFile, listFiles, resolveProjectDir, isSafeId },
  });
  const created = await createUserDesignSystem(userDesignSystemsDir, { title: 'Acme', body: '# Acme\n\nBody.' });
  const projectId = `ds-${created.id.replace(/^user:/, '')}`;
  const gitlab = { provider: 'gitlab', projectId: 7, pathWithNamespace: 'u/acme', defaultBranch: 'main', namespaceKind: 'personal' };
  insertProject(db, {
    id: projectId, name: 'Acme', designSystemId: created.id,
    metadata: { kind: 'other', importedFrom: 'design-system', entryFile: 'DESIGN.md', sourceFileName: created.id, gitlab },
    createdAt: Date.now(), updatedAt: Date.now(),
  });

  const result = await services.ensureUserDesignSystemWorkspaceProject(db, created.id);
  expect(result?.project.id).toBe(projectId);
  expect((getProject(db, projectId)?.metadata as { gitlab?: unknown }).gitlab).toEqual(gitlab);
});

it('opens the GitLab backing project even when the catalogue still names an older mirror project', async () => {
  const userDesignSystemsDir = path.join(workRoot, 'design-systems');
  const projectsDir = path.join(workRoot, 'projects');
  await mkdir(userDesignSystemsDir, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  const services = createDesignSystemServerServices({
    roots: { SKILL_ROOTS: [], DESIGN_TEMPLATE_ROOTS: [], ALL_SKILL_LIKE_ROOTS: [] },
    paths: { PROJECTS_DIR: projectsDir, DESIGN_SYSTEMS_DIR: path.join(workRoot, 'built-in'), USER_DESIGN_SYSTEMS_DIR: userDesignSystemsDir },
    skills: { listSkills: async () => [], findSkillById: () => undefined },
    designSystems: {
      listDesignSystems, readDesignSystem, readDesignSystemPackageInfo, readDesignSystemStaticFile,
      listUserDesignSystemFiles, readUserDesignSystemFile, readUserDesignSystemFileBytes,
      linkUserDesignSystemProject, syncUserDesignSystemAssetsFromFiles, LEGACY_DESIGN_SYSTEM_ARTIFACTS,
    } as unknown as Parameters<typeof createDesignSystemServerServices>[0]['designSystems'],
    projects: { getProject, insertProject, updateProject, readProjectFile, writeProjectFile, listFiles, resolveProjectDir, isSafeId },
  });
  const created = await createUserDesignSystem(userDesignSystemsDir, { title: 'Acme', body: '# Acme\n\nBody.' });
  const dirId = created.id.replace(/^user:/, '');
  // A copy records the workspace mirror it was first opened in.
  await linkUserDesignSystemProject(userDesignSystemsDir, created.id, `ds-${dirId}-0123456789abcdef`);
  const projectId = `ds-${dirId}`;
  const gitlab = { provider: 'gitlab', kind: 'design-system', projectId: 7, pathWithNamespace: 'team/acme', defaultBranch: 'main', namespaceKind: 'group' };
  insertProject(db, {
    id: projectId, name: 'Acme', designSystemId: created.id,
    metadata: { kind: 'design-system', importedFrom: 'design-system', entryFile: 'DESIGN.md', sourceFileName: created.id, gitlab },
    createdAt: Date.now(), updatedAt: Date.now(),
  });

  const result = await services.ensureUserDesignSystemWorkspaceProject(db, created.id);
  expect(result?.project.id).toBe(projectId);
  expect(getProject(db, `ds-${dirId}-0123456789abcdef`)).toBeFalsy();
  expect((getProject(db, projectId)?.metadata as { kind?: unknown }).kind).toBe('design-system');
});
