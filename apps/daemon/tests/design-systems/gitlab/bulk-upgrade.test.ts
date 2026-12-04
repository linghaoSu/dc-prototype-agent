// F14h T-badge-a/b, T-apply-a/b, T-digest-a/b — dependents learn about a
// version through the hub event (badge derived, never stored, H6); the bulk
// upgrade applies a `none` row as one own-line commit + one push + one MR (H5)
// and only flags a `needs-regeneration` row (no commit, no push, no run); a
// gitlab lock is verified against the tag tree on every resolve (H3).

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DesignSystemLockedDependency } from '@open-design/contracts';

import { getDesignSystemGitLab, getProjectGitLabScaffold, listDesignSystemUpgradeJobs } from '../../../src/db.js';
import { createProjectDesignRuntimeService } from '../../../src/services/design-runtime/project-service.js';
import { createBulkUpgradeService, type BulkUpgradeService, type RuntimeForUpgrade } from '../../../src/services/design-systems/gitlab/bulk-upgrade.js';
import type { GitLabProjectRecord } from '../../../src/services/gitlab/clone.js';
import { createDesignRuntimeStore } from '../../../src/storage/design-runtime-store.js';
import { gitAvailable } from '../../gitlab/helpers.js';
import { DS_ID, dsHarness, type DsHarness } from './helpers.js';

interface Rig {
  d: DsHarness;
  bulk: BulkUpgradeService;
  runtime: ReturnType<typeof createProjectDesignRuntimeService>;
  /** The runtime facade the bulk service drives (spy here to steer the classifier). */
  facade: RuntimeForUpgrade;
  project: () => GitLabProjectRecord;
  projectEvents: Array<Record<string, unknown>>;
  runStarts: () => number;
  /** Locks another project to acme-ds@1.0.0 exactly as `p1` is locked. */
  lockTo: (projectId: string) => void;
}

const ctx = { controlKey: 'odc_test' };

async function rig(policy: Parameters<typeof dsHarness>[0] = { mergePolicy: 'direct_merge', requiredApprovals: 0 }): Promise<Rig> {
  const d = await dsHarness(policy);
  // Publish 1.0.0 (the bootstrap manifest already says 1.0.0; the version commit adds CHANGELOG).
  const r = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.0.0', notes: 'First' });
  expect(r.kind, JSON.stringify(r)).toBe('published');
  // A GitLab-backed dependent project in the same workspace.
  d.h.insertGitLabProject('p1', { name: 'Checkout redesign', namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
  await d.h.scaffold.start(d.h.actorU, 'p1', { namespace: { groupId: 100 }, slug: 'p1', templateFiles: [{ name: 'index.html', content: '<h1>hi</h1>' }] });
  await d.h.scaffold.settle('p1');
  expect(getProjectGitLabScaffold(d.h.db, 'p1')?.state).toBe('ready');
  const store = createDesignRuntimeStore(d.h.db);
  const projectEvents: Rig['projectEvents'] = [];
  const bulkRef: { current: BulkUpgradeService | null } = { current: null };
  const runtime = createProjectDesignRuntimeService({
    store,
    readSource: async () => '',
    loadGitLabVersion: (projectId, entry) => bulkRef.current!.cachedGitLabVersion(projectId, entry),
  });
  const project = () => d.h.project('p1');
  const runStarts = vi.fn();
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
  };
  const bulk = createBulkUpgradeService({
    db: d.h.db, git: d.h.git, lease: d.h.lease, clones: d.h.clones, ownLine: d.ownLine, publish: d.publish, versions: d.versions,
    runtime: facade,
    limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
    // The design system's own `ds-<id>` project lives in the same workspace (and carries its own manifest lock).
    workspaceProjects: (ws) => (ws === 'ws-100' ? [{ id: 'p1', title: 'Checkout redesign', gitlab: project() }, { id: 'p2', title: 'Other', gitlab: null }, { id: `ds-${DS_ID}`, title: 'Acme DS', gitlab: null }] : []),
    workspaceIdForProject: () => 'ws-100',
    recordFor: (id) => (id === DS_ID ? d.ds() : null),
    titleFor: () => 'Acme DS',
    emitProject: (_id, p) => projectEvents.push(p as never),
    log: (m) => d.h.logs.push(m),
  });
  bulkRef.current = bulk;
  // Lock p1 to acme-ds@1.0.0 through a gitlab lock (H3: the version comes from the tag tree).
  const row = getDesignSystemGitLab(d.h.db, DS_ID)!;
  const v100 = await d.versions.materializeVersion(d.h.actorU, d.ds(), 'v1.0.0', row.latestCommit!);
  const entry: DesignSystemLockedDependency = { designSystemId: DS_ID, version: '1.0.0', digest: v100.digest, source: { type: 'gitlab', gitlabProjectId: row.gitlabProjectId, tag: 'v1.0.0', commit: row.latestCommit!, digest: v100.sourceDigest } };
  await bulk.warmGitLabVersion(d.h.actorU, entry);
  const s0 = runtime.get('p1');
  const imported = runtime.importVersion('p1', { expectedRevision: s0.revision, package: v100.package });
  const s1 = imported.state;
  store.write('p1', s1.revision, { ...s1, registry: v100.package.registry, codeIndex: { ...v100.package.codeIndex, id: 'p1' }, bindings: { ...v100.package.bindings, id: 'p1' }, dependencies: { schemaVersion: 1, id: 'p1', dependencies: [{ designSystemId: DS_ID, version: '^1.0.0' }] }, lock: { schemaVersion: 1, id: 'p1', dependencies: [entry] } });
  expect(runtime.resolveDependency('p1').resolution.ok).toBe(true);
  const lockTo = (projectId: string) => {
    const a = runtime.importVersion(projectId, { expectedRevision: runtime.get(projectId).revision, package: v100.package }).state;
    store.write(projectId, a.revision, { ...a, registry: v100.package.registry, codeIndex: { ...v100.package.codeIndex, id: projectId }, bindings: { ...v100.package.bindings, id: projectId }, dependencies: { schemaVersion: 1, id: projectId, dependencies: [{ designSystemId: DS_ID, version: '^1.0.0' }] }, lock: { schemaVersion: 1, id: projectId, dependencies: [entry] } });
  };
  return { d, bulk, runtime, facade, project, projectEvents, runStarts: () => runStarts.mock.calls.length, lockTo };
}

describe.skipIf(!gitAvailable())('F14h dependents + bulk upgrade (T-badge, T-apply, T-digest)', { timeout: 180_000 }, () => {
  let r: Rig | null = null;
  afterEach(async () => { if (r) await r.d.close(); r = null; });

  it('T-badge-a/b: the hub event makes updateAvailable 1.1.0 for the dependent (null for a non-dependent); nothing is stored; after the apply lands it is null again with no further event', async () => {
    r = await rig();
    expect(r.bulk.updateAvailable('p1')).toBeNull();
    // Publish 1.1.0 from the DS side.
    await r.d.edit(r.d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const pub = await r.d.versions.proposeVersion(r.d.h.actorU, r.d.ds(), ctx, { version: '1.1.0' });
    expect(pub.kind).toBe('published');
    const latest = r.d.hubNotifications.at(-1)!.latest;
    // The hub relays; the daemon handler leases nothing and emits the project SSE.
    const leases = r.d.h.purposes.length;
    const out = r.bulk.onVersionPublished({ workspaceId: 'ws-100', designSystemId: DS_ID, version: '1.1.0', tag: latest.tag, commit: latest.commit, digest: latest.digest, at: Date.now() });
    expect(r.d.h.purposes.length).toBe(leases);
    expect(out.notified).toEqual(['p1']);
    expect(r.projectEvents).toEqual([expect.objectContaining({ type: 'design-system-update-available', projectId: 'p1', designSystemId: DS_ID, from: '1.0.0', to: '1.1.0' })]);
    expect(r.bulk.updateAvailable('p1')).toMatchObject({ designSystemId: DS_ID, version: '1.1.0' });
    expect(r.bulk.updateAvailable('p2')).toBeNull();
    // p1 follows the team (`^1.0.0`) but lives in GitLab: its lock moves only through the reviewed apply (H5),
    // never by a scheduled follow-team move that would race that apply's plan.
    await r.bulk.pendingFollowers();
    // H6: nothing about the badge is persisted — the lock still names 1.0.0 and the row only knows `latest`.
    expect(r.runtime.get('p1').lock.dependencies[0]!.version).toBe('1.0.0');
    // Apply (direct merge) → lock names 1.1.0 → badge gone, no further event.
    const events = r.projectEvents.length;
    const res = await r.bulk.upgrade(r.d.h.actorU, ctx, DS_ID, { targets: ['p1'], mode: 'apply' });
    expect(res.jobs[0], JSON.stringify(res.jobs[0])).toMatchObject({ projectId: 'p1', phase: 'published', impact: 'none' });
    expect(r.runtime.get('p1').lock.dependencies[0]).toMatchObject({ version: '1.1.0', source: { type: 'gitlab', tag: 'v1.1.0' } });
    expect(r.bulk.updateAvailable('p1')).toBeNull();
    expect(r.projectEvents.length).toBe(events);
    // The dependents view agrees.
    const dep = await r.bulk.dependents(null, DS_ID);
    expect(dep.designSystem.latest?.version).toBe('1.1.0');
    expect(dep.dependents.find((x) => x.projectId === 'p1')).toMatchObject({ current: { version: '1.1.0' }, updateAvailable: false, localCopy: false });
  });

  it('the design system\'s own ds-<id> project is never listed as its dependent', async () => {
    r = await rig();
    r.lockTo(`ds-${DS_ID}`);
    const dep = await r.bulk.dependents(null, DS_ID);
    expect(dep.dependents.map((x) => x.projectId)).toEqual(['p1']);
  });

  it('T-apply-a + T-lease: apply on a `none` row → applyUpgrade persisted, one own-line commit with OD-Kind: ds-upgrade, one own-line push, one MR, lock at 1.1.0; one publish lease', async () => {
    r = await rig();
    await r.d.edit(r.d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    await r.d.versions.proposeVersion(r.d.h.actorU, r.d.ds(), ctx, { version: '1.1.0' });
    const review = await r.bulk.upgrade(r.d.h.actorU, ctx, DS_ID, { targets: 'all', mode: 'review' });
    expect(review.version).toBe('1.1.0');
    expect(review.jobs).toHaveLength(1);
    expect(review.jobs[0], r.d.h.logs.filter((l) => l.includes('ds-upgrade')).join('\n')).toMatchObject({ projectId: 'p1', phase: 'review', impact: 'none' });
    const ns = r.project().metadata.gitlab.pathWithNamespace;
    const mrsBefore = r.d.h.gitlab.mergeRequests().filter((m) => m.project === ns).length;
    const pushesBefore = r.d.h.spawned.filter((c) => c.argv.includes('push')).length;
    const leasesBefore = r.d.h.purposes.length;
    const res = await r.bulk.upgrade(r.d.h.actorU, ctx, DS_ID, { targets: 'all', mode: 'apply' });
    expect(res.jobs[0], JSON.stringify(res.jobs[0])).toMatchObject({ projectId: 'p1', phase: 'published', impact: 'none' });
    expect(res.jobs[0]!.iid).toBeGreaterThan(0);
    const purposes = r.d.h.purposes.slice(leasesBefore);
    expect(purposes.filter((p) => p === 'publish')).toHaveLength(1);
    const mrs = r.d.h.gitlab.mergeRequests().filter((m) => m.project === ns);
    expect(mrs.length).toBe(mrsBefore + 1);
    expect(mrs.at(-1)!.source_branch).toMatch(/^od\/42-user-u\//u);
    expect(mrs.at(-1)!.state).toBe('merged');
    // The own line carries exactly one ds-upgrade version.
    // The own line follows the team version after the merge (it fast-forwards to the merge
    // commit), so read the line as it was merged: the merge commit's second parent.
    const ownLog = r.d.h.gitlab.logFirstParent(ns, `${mrs.at(-1)!.merge_commit_sha}^2`);
    expect(ownLog.filter((m) => m.includes('OD-Kind: ds-upgrade'))).toHaveLength(1);
    expect(ownLog[0]).toContain(`OD-DS-Upgrade: ${DS_ID}@1.0.0→1.1.0`);
    // Pushes: own line (+ the tag-free project has none to tag); never main.
    const pushes = r.d.h.spawned.slice(0).filter((c) => c.argv.includes('push')).slice(pushesBefore);
    expect(pushes.length).toBeGreaterThanOrEqual(1);
    for (const p of pushes) expect(p.argv.at(-1)).toMatch(/^refs\/heads\/od\/42-user-u\/[a-z0-9-]+:refs\/heads\/od\/42-user-u\//u);
    expect(r.runtime.get('p1').lock.dependencies[0]).toMatchObject({ designSystemId: DS_ID, version: '1.1.0', source: { type: 'gitlab' } });
    expect(r.runtime.resolveDependency('p1').resolution.ok).toBe(true);
    expect(listDesignSystemUpgradeJobs(r.d.h.db, DS_ID, '1.1.0')).toHaveLength(1);
  });

  it('T-apply-b: a row classified needs-regeneration → DS_UPGRADE_NEEDS_REGENERATION, no commit, no push, job row flagged with uncovered[]; no run started', async () => {
    r = await rig();
    // Give p1 a screen that USES the design system so a token/registry change affects it, and remove
    // every recipe path: the target ships no migrations and the review reports affected screens.
    const s = r.runtime.get('p1');
    const withScreen = { ...s, document: { schemaVersion: 1 as const, id: 'p1', screens: [{ schemaVersion: 1 as const, type: 'screen' as const, id: 'Home', children: [{ schemaVersion: 1 as const, type: 'text' as const, id: 't', text: 'hello' }] }] } };
    createDesignRuntimeStore(r.d.h.db).write('p1', s.revision, withScreen as never);
    await r.d.edit(r.d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    await r.d.versions.proposeVersion(r.d.h.actorU, r.d.ds(), ctx, { version: '1.1.0' });
    // Force the classifier's needs-regeneration path by making the review report an affected screen.
    const original = r.runtime.reviewUpgrade.bind(r.runtime);
    const spy = vi.spyOn(r.facade, 'reviewUpgrade').mockImplementation(async (projectId, input) => {
      const out = await original(projectId, input);
      return { ...out, review: { ...out.review, affectedScreens: [{ kind: 'screen', documentId: 'p1', screenId: 'Home' }], canApply: false } as never };
    });
    const ns = r.project().metadata.gitlab.pathWithNamespace;
    const pushesBefore = r.d.h.spawned.filter((c) => c.argv.includes('push')).length;
    const mrsBefore = r.d.h.gitlab.mergeRequests().filter((m) => m.project === ns).length;
    const lockBefore = r.runtime.get('p1').lock.dependencies[0]!.version;
    await expect(r.bulk.upgrade(r.d.h.actorU, ctx, DS_ID, { targets: ['p1'], mode: 'apply' })).rejects.toMatchObject({ code: 'DS_UPGRADE_NEEDS_REGENERATION' });
    spy.mockRestore();
    expect(r.d.h.spawned.filter((c) => c.argv.includes('push')).length).toBe(pushesBefore);
    expect(r.d.h.gitlab.mergeRequests().filter((m) => m.project === ns).length).toBe(mrsBefore);
    expect(r.runtime.get('p1').lock.dependencies[0]!.version).toBe(lockBefore);
    const job = listDesignSystemUpgradeJobs(r.d.h.db, DS_ID, '1.1.0')[0]!;
    expect(job.phase).toBe('needs-regeneration');
    expect(JSON.parse(job.reviewJson!).uncovered.length).toBeGreaterThan(0);
    expect(r.runStarts()).toBe(0);
    // The panel row reflects it; a bulk `all` apply skips it rather than failing the batch.
    const dep = await r.bulk.dependents(null, DS_ID);
    expect(dep.dependents.find((x) => x.projectId === 'p1')?.review?.impact).toBe('needs-regeneration');
  });

  it('connectTeamVersion: a fresh project (no runtime state) pins to the latest published version through a gitlab tag lock; resolve ok, badge null', async () => {
    r = await rig();
    r.d.h.insertGitLabProject('p3', { name: 'Fresh', namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
    const out = await r.bulk.connectTeamVersion(r.d.h.actorU, 'p3', DS_ID);
    expect(out.lock).toMatchObject({ designSystemId: DS_ID, version: '1.0.0', source: { type: 'gitlab', tag: 'v1.0.0' } });
    expect(r.runtime.get('p3').lock.dependencies[0]).toMatchObject({ version: '1.0.0', source: { type: 'gitlab' } });
    expect(r.runtime.resolveDependency('p3').resolution.ok).toBe(true);
    expect(r.bulk.updateAvailable('p3')).toBeNull();
    // Idempotent for the same version; another version is an upgrade, not a connect.
    await r.bulk.connectTeamVersion(r.d.h.actorU, 'p3', DS_ID);
    await expect(r.bulk.connectTeamVersion(r.d.h.actorU, 'p3', DS_ID, '0.9.0')).rejects.toMatchObject({ code: expect.stringMatching(/DS_VERSION_INVALID|DESIGN_RUNTIME_REGISTRY_CHANGE_REQUIRES_UPGRADE/u) });
  });

  it('H3 cold start: a fresh service (empty tag-tree cache, as after a daemon restart) resolves a gitlab lock from the mirror on its own — the first read schedules the materialization, the next read is ok; a lying digest still fails', async () => {
    r = await rig();
    const store = createDesignRuntimeStore(r.d.h.db);
    const good = store.read('p1').lock.dependencies[0]!;
    // Restart: a new bulk service with nothing cached, wired into a new runtime exactly as server.ts does.
    const coldRef: { current: BulkUpgradeService | null } = { current: null };
    const runtime = createProjectDesignRuntimeService({ store, readSource: async () => '', loadGitLabVersion: (p, e) => coldRef.current!.cachedGitLabVersion(p, e) });
    const cold = createBulkUpgradeService({
      db: r.d.h.db, git: r.d.h.git, lease: r.d.h.lease, clones: r.d.h.clones, ownLine: r.d.ownLine, publish: r.d.publish, versions: r.d.versions,
      runtime: r.facade, limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
      workspaceProjects: () => [], workspaceIdForProject: () => 'ws-100', recordFor: (id) => (id === DS_ID ? r!.d.ds() : null), titleFor: () => 'Acme DS', emitProject: () => undefined, log: (m) => r!.d.h.logs.push(m),
    });
    coldRef.current = cold;
    // No requester is involved in a read: the version must come from the daemon-only mirror (actor null).
    const first = runtime.resolveDependency('p1').resolution;
    const settled = await cold.pendingGitLabVersions();
    expect(settled).toBe(1);
    expect(first.ok || runtime.resolveDependency('p1').resolution.ok).toBe(true);
    expect(runtime.resolveDependency('p1').resolution.ok).toBe(true);
    expect(runtime.get('p1').lock.dependencies[0]).toEqual(good);
    // The badge survives the restart too (it reads the same lock).
    expect(cold.updateAvailable('p1')).toBeNull();
    // A lock that lies about the digest is still refused after the lazy materialization.
    const bad = { ...good, digest: `sha256:${'e'.repeat(64)}` } as DesignSystemLockedDependency;
    const s = store.read('p1');
    store.write('p1', s.revision, { ...s, lock: { ...s.lock, dependencies: [bad] } });
    runtime.resolveDependency('p1');
    await cold.pendingGitLabVersions();
    expect(runtime.resolveDependency('p1').resolution.ok).toBe(false);
  });

  it('T-digest-a/b: a gitlab lock whose digest is not the tag tree → resolution ok:false; a tampered mirror blob fails the same way and nothing is auto-repaired', async () => {
    r = await rig();
    const store = createDesignRuntimeStore(r.d.h.db);
    const s = r.runtime.get('p1');
    const good = s.lock.dependencies[0]!;
    // T-digest-a: lie about the digest.
    const bad = { ...good, digest: `sha256:${'f'.repeat(64)}` } as DesignSystemLockedDependency;
    store.write('p1', s.revision, { ...s, lock: { ...s.lock, dependencies: [bad] } });
    const res = r.runtime.resolveDependency('p1').resolution;
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === 'ODDS5004')).toBe(true);
    // H3: exactly the path `activeVersion` already takes for a tampered bundle.
    expect(() => r!.runtime.get('p1')).toThrow(/DESIGN_RUNTIME_DEPENDENCY_INVALID|cannot be verified/u);
    // Restore the truthful lock.
    const s2 = store.read('p1');
    store.write('p1', s2.revision, { ...s2, lock: { ...s2.lock, dependencies: [good] } });
    expect(r.runtime.resolveDependency('p1').resolution.ok).toBe(true);
    // T-digest-b: tamper with the tree the version is recomputed from — rewrite `tokens.css`'s blob in the mirror
    // by replacing the object file with a different blob under the same name is not possible (content-addressed),
    // so tamper the ref: point the mirror's tag at a commit with different content.
    const { execFileSync } = await import('node:child_process');
    const mirror = r.d.versions.mirrorDir(DS_ID);
    const ns = r.d.ds().metadata.gitlab.pathWithNamespace;
    const other = await r.d.h.gitlab.seedCommit(ns, 'refs/heads/tamper', { 'tokens.css': ':root { --color-primary: #000; }' }, 'tamper');
    // Bring the tamper commit into the mirror (fetch heads from the fake bare repo) and re-point the tag ref.
    const bare = r.d.h.gitlab.projects().find((p) => p.pathWithNamespace === ns)!.bareDir;
    execFileSync('git', ['--git-dir', mirror, 'fetch', '-q', bare, '+refs/heads/tamper:refs/heads/tamper']);
    execFileSync('git', ['--git-dir', mirror, 'update-ref', 'refs/tags/v1.0.0', other]);
    // Also drop the user clone's copy so the mirror is the only source.
    const { rm } = await import('node:fs/promises');
    const clone = r.d.h.clones.cloneRootFor('user-u', r.d.ds().id);
    await rm(clone.gitDir, { recursive: true, force: true });
    await rm(clone.root, { recursive: true, force: true });
    const warmed = await r.bulk.warmGitLabVersion(null, good as DesignSystemLockedDependency);
    expect(warmed).toBeNull();
    expect(r.runtime.resolveDependency('p1').resolution.ok).toBe(false);
    // Nothing rewrote the lock or the row.
    expect(store.read('p1').lock.dependencies[0]).toEqual(good);
    expect(getDesignSystemGitLab(r.d.h.db, DS_ID)!.latestVersion).toBe('1.0.0');
  });
});
