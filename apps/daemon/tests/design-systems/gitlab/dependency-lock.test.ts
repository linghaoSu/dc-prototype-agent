// F14h dependency lock — selecting a GitLab design system on a project records
// a dependency through the existing tag lock (no second lock format): a
// follow-team lock at the latest version (declared `^<v>`), or pinned (exact
// `<v>`). Dependents and the workspace updates list include those projects;
// a follow-team lock moves to a newly published version when the review finds
// no impact, a pinned one keeps the `updateAvailable` badge; a project
// selected before the first version is locked once one exists.

import { afterEach, describe, expect, it } from 'vitest';

import { getDesignSystemGitLab } from '../../../src/db.js';
import { createProjectDesignRuntimeService } from '../../../src/services/design-runtime/project-service.js';
import { createBulkUpgradeService, type BulkUpgradeService, type RuntimeForUpgrade, type UpgradeProject } from '../../../src/services/design-systems/gitlab/bulk-upgrade.js';
import { createDesignRuntimeStore } from '../../../src/storage/design-runtime-store.js';
import { gitAvailable } from '../../gitlab/helpers.js';
import { DS_ID, dsHarness, type DsHarness } from './helpers.js';

const ctx = { controlKey: 'odc_test' };

interface Rig {
  d: DsHarness;
  bulk: BulkUpgradeService;
  runtime: ReturnType<typeof createProjectDesignRuntimeService>;
  /** Catalogue selections the workspace listing reports (`projects.design_system_id`). */
  selections: Map<string, string | null>;
  /** Projects of each workspace. */
  workspaces: Map<string, string[]>;
}

async function rig(opts: { publishFirst?: boolean } = {}): Promise<Rig> {
  const d = await dsHarness();
  if (opts.publishFirst !== false) {
    const r = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.0.0', notes: 'First' });
    expect(r.kind, JSON.stringify(r)).toBe('published');
  }
  const store = createDesignRuntimeStore(d.h.db);
  const bulkRef: { current: BulkUpgradeService | null } = { current: null };
  const runtime = createProjectDesignRuntimeService({
    store,
    readSource: async () => '',
    loadGitLabVersion: (projectId, entry) => bulkRef.current!.cachedGitLabVersion(projectId, entry),
  });
  const facade: RuntimeForUpgrade = {
    get: (p) => runtime.get(p),
    importVersion: (p, i) => runtime.importVersion(p, i),
    reviewUpgrade: (p, i) => runtime.reviewUpgrade(p, i),
    applyUpgrade: (p, i) => runtime.applyUpgrade(p, i),
    migrationRecipes: (p, id, v) => runtime.migrationRecipes(p, id, v),
    instantiateMigrationRecipe: (p, i) => runtime.instantiateMigrationRecipe(p, i),
    readVersion: (p, id, v) => store.readVersion(p, id, v),
    activateDependency: (p, i) => runtime.activateDependency(p, i),
    setLock: (p, i) => runtime.setLock(p, i),
    clearDependency: (p, i) => runtime.clearDependency(p, i),
    stored: (p) => store.read(p),
  };
  const selections = new Map<string, string | null>();
  const workspaces = new Map<string, string[]>([['ws-100', []], ['ws-me', []]]);
  const titles: Record<string, string> = {};
  const bulk = createBulkUpgradeService({
    db: d.h.db, git: d.h.git, lease: d.h.lease, clones: d.h.clones, ownLine: d.ownLine, publish: d.publish, versions: d.versions,
    runtime: facade,
    limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
    workspaceProjects: (ws) => (workspaces.get(ws) ?? []).map((id): UpgradeProject => ({ id, title: titles[id] ?? id, gitlab: null, designSystemId: selections.get(id) ?? null })),
    workspaceIdForProject: (id) => [...workspaces.entries()].find(([, ids]) => ids.includes(id))?.[0] ?? null,
    recordFor: (id) => (id === DS_ID ? d.ds() : null),
    titleFor: () => 'Acme DS',
    emitProject: () => undefined,
    log: (m) => d.h.logs.push(m),
  });
  bulkRef.current = bulk;
  return { d, bulk, runtime, selections, workspaces };
}

/** A plain (not GitLab-backed) prototype project in `ws` that selected `selected`. */
function addProject(r: Rig, id: string, ws: string, selected: string | null): void {
  r.d.h.insertGitLabProject(id, { name: id, namespaceKind: 'group', groupId: 100, workspaceId: ws });
  r.workspaces.get(ws)!.push(id);
  r.selections.set(id, selected);
}

async function publish(r: Rig, version: string, tokens: string): Promise<void> {
  await r.d.edit(r.d.h.actorU, { 'tokens.css': tokens });
  const out = await r.d.versions.proposeVersion(r.d.h.actorU, r.d.ds(), ctx, { version });
  expect(out.kind, JSON.stringify(out)).toBe('published');
  const latest = r.d.hubNotifications.at(-1)!.latest;
  r.bulk.onVersionPublished({ workspaceId: 'ws-100', designSystemId: DS_ID, version, tag: latest.tag, commit: latest.commit, digest: latest.digest, at: Date.now() });
  await r.bulk.pendingFollowers();
}

describe.skipIf(!gitAvailable())('F14h dependency lock on design-system selection', { timeout: 180_000 }, () => {
  let r: Rig | null = null;
  afterEach(async () => { if (r) await r.d.close(); r = null; });

  it('selecting a GitLab design system (catalogue id user:<id>) writes a follow-team tag lock; dependents count it and the updates list carries it', async () => {
    r = await rig();
    addProject(r, 'proto', 'ws-100', `user:${DS_ID}`);
    const dep = await r.bulk.selectDesignSystem(r.d.h.actorU, 'proto', `user:${DS_ID}`);
    expect(dep).toEqual({ designSystemId: DS_ID, mode: 'follow', version: '1.0.0', label: '1.0.0', latest: { version: '1.0.0', label: '1.0.0' }, updateAvailable: false });
    const state = r.runtime.get('proto');
    expect(state.lock.dependencies[0]).toMatchObject({ designSystemId: DS_ID, version: '1.0.0', source: { type: 'gitlab', tag: 'v1.0.0' } });
    expect(state.dependencies.dependencies[0]).toEqual({ designSystemId: DS_ID, version: '^1.0.0' });
    const dependents = await r.bulk.dependents(null, DS_ID);
    expect(dependents.dependents).toEqual([expect.objectContaining({ projectId: 'proto', current: { version: '1.0.0' }, mode: 'follow', updateAvailable: false, localCopy: false })]);
    const updates = await r.bulk.updates(null, 'ws-100');
    expect(updates.find((u) => u.designSystem.id === DS_ID)?.dependents.map((x) => x.projectId)).toEqual(['proto']);
    expect(r.bulk.dependency('proto', `user:${DS_ID}`)).toEqual(dep);
  });

  it('a project in the requester\'s own workspace is a dependent of a team design system when that workspace is asked for', async () => {
    r = await rig();
    addProject(r, 'mine', 'ws-me', DS_ID);
    await r.bulk.selectDesignSystem(r.d.h.actorU, 'mine', DS_ID);
    expect((await r.bulk.dependents(null, DS_ID)).dependents).toEqual([]);
    expect((await r.bulk.dependents(null, DS_ID, { alsoWorkspaceId: 'ws-me' })).dependents.map((x) => x.projectId)).toEqual(['mine']);
  });

  it('follow-team moves to a new version with no impact; pinned stays and shows an update', async () => {
    r = await rig();
    addProject(r, 'follows', 'ws-100', DS_ID);
    addProject(r, 'pinned', 'ws-100', DS_ID);
    await r.bulk.selectDesignSystem(r.d.h.actorU, 'follows', DS_ID);
    await r.bulk.selectDesignSystem(r.d.h.actorU, 'pinned', DS_ID);
    await r.bulk.connectTeamVersion(r.d.h.actorU, 'pinned', DS_ID, undefined, 'pinned');
    expect(r.bulk.dependency('pinned', DS_ID)).toMatchObject({ mode: 'pinned', version: '1.0.0' });
    expect(r.runtime.get('pinned').dependencies.dependencies[0]!.version).toBe('1.0.0');
    await publish(r, '2.0.0', ':root {\n  --color-primary: #ff6600;\n}\n');
    expect(r.bulk.dependency('follows', DS_ID)).toMatchObject({ mode: 'follow', version: '2.0.0', updateAvailable: false });
    expect(r.runtime.get('follows').lock.dependencies[0]).toMatchObject({ version: '2.0.0', source: { type: 'gitlab', tag: 'v2.0.0' } });
    expect(r.runtime.resolveDependency('follows').resolution.ok).toBe(true);
    expect(r.bulk.dependency('pinned', DS_ID)).toEqual({ designSystemId: DS_ID, mode: 'pinned', version: '1.0.0', label: '1.0.0', latest: { version: '2.0.0', label: '2.0.0' }, updateAvailable: true });
    // Upgrading the pinned project (a project outside GitLab: the lock moves, nothing is published) keeps it pinned.
    const res = await r.bulk.upgrade(r.d.h.actorU, ctx, DS_ID, { targets: ['pinned'], mode: 'apply' });
    expect(res.jobs[0], JSON.stringify(res.jobs[0])).toMatchObject({ projectId: 'pinned', phase: 'published', iid: null });
    expect(r.bulk.dependency('pinned', DS_ID)).toMatchObject({ mode: 'pinned', version: '2.0.0', updateAvailable: false });
  });

  it('a project selected before the first version is pending, then locked (follow) once the version is published', async () => {
    r = await rig({ publishFirst: false });
    addProject(r, 'early', 'ws-100', DS_ID);
    expect(await r.bulk.selectDesignSystem(r.d.h.actorU, 'early', DS_ID)).toEqual({ designSystemId: DS_ID, mode: 'follow', version: null, label: null, latest: null, updateAvailable: false });
    expect(r.runtime.get('early').lock.dependencies).toEqual([]);
    await publish(r, '1.0.0', ':root {\n  --color-primary: #ff6600;\n}\n');
    expect(getDesignSystemGitLab(r.d.h.db, DS_ID)?.latestVersion).toBe('1.0.0');
    expect(r.bulk.dependency('early', DS_ID)).toMatchObject({ mode: 'follow', version: '1.0.0' });
    expect((await r.bulk.dependents(null, DS_ID)).dependents.map((x) => x.projectId)).toEqual(['early']);
  });

  it('switching to another design system (or none) unpins the team lock; a non-GitLab design system records nothing', async () => {
    r = await rig();
    addProject(r, 'switch', 'ws-100', DS_ID);
    await r.bulk.selectDesignSystem(r.d.h.actorU, 'switch', DS_ID);
    expect(r.runtime.get('switch').lock.dependencies).toHaveLength(1);
    expect(await r.bulk.selectDesignSystem(r.d.h.actorU, 'switch', 'user:local-only')).toBeNull();
    expect(r.runtime.get('switch').lock.dependencies).toEqual([]);
    await r.bulk.selectDesignSystem(r.d.h.actorU, 'switch', DS_ID);
    expect(r.runtime.get('switch').lock.dependencies).toHaveLength(1);
    expect(await r.bulk.selectDesignSystem(r.d.h.actorU, 'switch', null)).toBeNull();
    expect(r.runtime.get('switch').lock.dependencies).toEqual([]);
    expect((await r.bulk.dependents(null, DS_ID)).dependents).toEqual([]);
  });
});
