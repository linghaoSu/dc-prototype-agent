// F16 version contract on GitLab-backed design systems — tags created directly
// in GitLab are discovered on every tag fetch (`v<n>` or `v<semver>`, annotated
// or lightweight, reachable from the team version), ambiguous duplicates are
// flagged invalid, and a removed or moved tag is retracted: the row persists,
// a lock pinned to the recorded commit keeps resolving its digest and carries a
// warning, and nothing ever silently resolves to the new tree.

import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { DesignSystemLockedDependency } from '@open-design/contracts';

import { getDesignSystemGitLab, getDesignSystemVersionRow, getProjectGitLabScaffold } from '../../../src/db.js';
import { createProjectDesignRuntimeService } from '../../../src/services/design-runtime/project-service.js';
import { createBulkUpgradeService, type BulkUpgradeService } from '../../../src/services/design-systems/gitlab/bulk-upgrade.js';
import { formatDependents, formatVersions } from '../../../src/services/design-systems/gitlab/cli-format.js';
import { createDesignRuntimeStore } from '../../../src/storage/design-runtime-store.js';
import { gitAvailable } from '../../gitlab/helpers.js';
import { DS_ID, dsHarness, type DsHarness } from './helpers.js';

const ctx = { controlKey: 'odc_test' };

function bare(d: DsHarness): string {
  const p = d.h.gitlab.projects().find((x) => x.pathWithNamespace === d.ds().metadata.gitlab.pathWithNamespace);
  if (!p) throw new Error('no bare repo');
  return p.bareDir;
}

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' };
function g(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, env: gitEnv }).toString('utf8').trim();
}

/** A commit with main's tree that main never reaches (a side line). */
function sideCommit(d: DsHarness, message = 'side'): string {
  const dir = bare(d);
  return g(dir, ['commit-tree', 'refs/heads/main^{tree}', '-p', 'refs/heads/main', '-m', message]);
}

async function published(): Promise<DsHarness> {
  const d = await dsHarness();
  const r = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.0.0', notes: 'First' });
  expect(r.kind, JSON.stringify(r)).toBe('published');
  return d;
}

describe.skipIf(!gitAvailable())('F16 GitLab tag discovery + retraction', { timeout: 180_000 }, () => {
  let d: DsHarness | null = null;
  let extraCleanup: (() => Promise<void>) | null = null;
  afterEach(async () => {
    if (extraCleanup) await extraCleanup();
    extraCleanup = null;
    if (d) await d.close();
    d = null;
  });

  it('a lightweight v<n> tag created in GitLab on the team version becomes the latest version (ordered as <n>.0.0)', async () => {
    d = await published();
    const dir = bare(d);
    g(dir, ['tag', 'v2', 'refs/heads/main']);
    await d.versions.refresh(d.h.actorU, d.ds());
    const row = getDesignSystemGitLab(d.h.db, DS_ID)!;
    expect(row).toMatchObject({ latestVersion: '2.0.0', latestTag: 'v2', latestCommit: g(dir, ['rev-parse', 'refs/heads/main']) });
    expect(row.latestDigest).toMatch(/^sha256:/u);
    const list = d.versions.list(DS_ID);
    expect(list.map((v) => [v.tag, v.version, v.state])).toEqual([['v2', '2.0.0', 'current'], ['v1.0.0', '1.0.0', 'current']]);
    // The tag's package is materialized as version 2.0.0 even though manifest.json still says 1.0.0.
    const v2 = await d.versions.materializeVersion(null, d.ds(), 'v2', row.latestCommit!);
    expect(v2.package.version).toBe('2.0.0');
    expect(v2.digest).toBe(row.latestDigest);
    expect(d.dsEvents.some((e) => e.type === 'design-system-changed' && (e.latest as { tag?: string } | null)?.tag === 'v2')).toBe(true);
  });

  it('an annotated tag is accepted; a tag on a commit the team version never reached is invalid and never chosen', async () => {
    d = await published();
    const dir = bare(d);
    g(dir, ['tag', '-a', '-m', 'Version 1.1.0', 'v1.1.0', 'refs/heads/main']);
    g(dir, ['tag', 'v5', sideCommit(d)]);
    await d.versions.refresh(d.h.actorU, d.ds());
    const byTag = new Map(d.versions.list(DS_ID).map((v) => [v.tag, v]));
    expect(byTag.get('v1.1.0')).toMatchObject({ state: 'current', version: '1.1.0' });
    expect(byTag.get('v5')).toMatchObject({ state: 'invalid', reason: 'not-on-team-version' });
    expect(getDesignSystemGitLab(d.h.db, DS_ID)).toMatchObject({ latestVersion: '1.1.0', latestTag: 'v1.1.0' });
  });

  it('ambiguous duplicates: v2 known first, v2.0.0 discovered later is invalid and never chosen', async () => {
    d = await published();
    const dir = bare(d);
    g(dir, ['tag', 'v2', 'refs/heads/main']);
    await d.versions.refresh(d.h.actorU, d.ds());
    g(dir, ['tag', 'v2.0.0', 'refs/heads/main']);
    await d.versions.refresh(d.h.actorU, d.ds());
    const byTag = new Map(d.versions.list(DS_ID).map((v) => [v.tag, v]));
    expect(byTag.get('v2')).toMatchObject({ state: 'current' });
    expect(byTag.get('v2.0.0')).toMatchObject({ state: 'invalid', reason: 'duplicate' });
    expect(getDesignSystemGitLab(d.h.db, DS_ID)).toMatchObject({ latestTag: 'v2' });
  });

  it('a moved tag is retracted (row kept); the recorded commit keeps resolving and never the new tree; a deleted tag is retracted too', async () => {
    d = await published();
    const dir = bare(d);
    const before = getDesignSystemGitLab(d.h.db, DS_ID)!;
    const recorded = before.latestCommit!;
    const recordedDigest = before.latestDigest!;
    // Somebody adds a later version, then force-moves v1.0.0 onto another commit in GitLab.
    g(dir, ['tag', 'v1.1.0', 'refs/heads/main']);
    const moved = sideCommit(d, 'moved');
    g(dir, ['tag', '-f', 'v1.0.0', moved]);
    await d.versions.refresh(d.h.actorU, d.ds());
    const byTag = new Map(d.versions.list(DS_ID).map((v) => [v.tag, v]));
    expect(byTag.get('v1.0.0')).toMatchObject({ state: 'retracted', reason: 'moved', commit: recorded, digest: recordedDigest });
    // No throw (no DS_VERSION_TAG_EXISTS): the pinned digest keeps resolving from the mirror's object store.
    const resolved = await d.versions.resolveVersion(null, d.ds(), 'v1.0.0', recorded);
    expect(resolved.state).toBe('retracted');
    expect(resolved.state !== 'unavailable' ? resolved.version.digest : null).toBe(recordedDigest);
    const viaMaterialize = await d.versions.materializeVersion(null, d.ds(), 'v1.0.0', recorded);
    expect(viaMaterialize.digest).toBe(recordedDigest);
    // Asking for the moved target under that tag never resolves.
    await expect(d.versions.materializeVersion(null, d.ds(), 'v1.0.0', moved)).rejects.toMatchObject({ code: 'DS_VERSION_RETRACTED' });
    // A later refresh keeps it retracted; deleting a tag retracts it as well.
    g(dir, ['tag', '-d', 'v1.1.0']);
    await d.versions.refresh(d.h.actorU, d.ds());
    const after = new Map(d.versions.list(DS_ID).map((v) => [v.tag, v]));
    expect(after.get('v1.0.0')).toMatchObject({ state: 'retracted' });
    expect(after.get('v1.1.0')).toMatchObject({ state: 'retracted', reason: 'deleted' });
    // No current version left → no latest.
    expect(getDesignSystemGitLab(d.h.db, DS_ID)?.latestVersion).toBeNull();
    // Human output never prints tag names (H7) but shows the state.
    const human = formatVersions({ designSystemId: DS_ID, latest: null, versions: d.versions.list(DS_ID) }, 'Acme DS');
    expect(human).toContain('withdrawn');
    expect(human).not.toContain('v1.0.0');
  });

  it('publishing continues the v<n> scheme once the design system uses it; a retracted version cannot be reused', async () => {
    d = await published();
    const dir = bare(d);
    g(dir, ['tag', 'v2', 'refs/heads/main']);
    await d.versions.refresh(d.h.actorU, d.ds());
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const r = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '3' });
    expect(r, JSON.stringify(r)).toMatchObject({ kind: 'published', version: '3.0.0' });
    const tags = d.h.gitlab.tagsOf(d.ds().metadata.gitlab.pathWithNamespace);
    expect(tags.has('v3')).toBe(true);
    expect(tags.has('v3.0.0')).toBe(false);
    expect(getDesignSystemGitLab(d.h.db, DS_ID)).toMatchObject({ latestVersion: '3.0.0', latestTag: 'v3' });
    // A non-integer version is refused under the v<n> scheme.
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #00aa00;\n}\n' });
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '3.1.0' })).rejects.toMatchObject({ code: 'DS_VERSION_INVALID' });
    // Retract v3 in GitLab; 3 cannot be published again.
    g(dir, ['tag', '-d', 'v3']);
    await d.versions.refresh(d.h.actorU, d.ds());
    expect(getDesignSystemGitLab(d.h.db, DS_ID)).toMatchObject({ latestTag: 'v2' });
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '3' })).rejects.toMatchObject({ code: 'DS_VERSION_RETRACTED' });
  });

  it('dependents: a GitLab-created tag makes updateAvailable true; a retracted pinned version keeps its digest and carries a warning', async () => {
    d = await published();
    const h = d;
    h.h.insertGitLabProject('p1', { name: 'Checkout redesign', namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
    await h.h.scaffold.start(h.h.actorU, 'p1', { namespace: { groupId: 100 }, slug: 'p1', templateFiles: [{ name: 'index.html', content: '<h1>hi</h1>' }] });
    await h.h.scaffold.settle('p1');
    expect(getProjectGitLabScaffold(h.h.db, 'p1')?.state).toBe('ready');
    const store = createDesignRuntimeStore(h.h.db);
    const bulkRef: { current: BulkUpgradeService | null } = { current: null };
    const runtime = createProjectDesignRuntimeService({ store, readSource: async () => '', loadGitLabVersion: (projectId, entry) => bulkRef.current!.cachedGitLabVersion(projectId, entry) });
    const bulk = createBulkUpgradeService({
      db: h.h.db, git: h.h.git, lease: h.h.lease, clones: h.h.clones, ownLine: h.ownLine, publish: h.publish, versions: h.versions,
      runtime: {
        get: (p) => runtime.get(p), importVersion: (p, i) => runtime.importVersion(p, i), reviewUpgrade: (p, i) => runtime.reviewUpgrade(p, i),
        applyUpgrade: (p, i) => runtime.applyUpgrade(p, i), migrationRecipes: (p, id, v) => runtime.migrationRecipes(p, id, v),
        instantiateMigrationRecipe: (p, i) => runtime.instantiateMigrationRecipe(p, i), readVersion: (p, id, v) => store.readVersion(p, id, v),
        activateDependency: (p, i) => runtime.activateDependency(p, i), setLock: (p, i) => runtime.setLock(p, i),
      },
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
      workspaceProjects: (ws) => (ws === 'ws-100' ? [{ id: 'p1', title: 'Checkout redesign', gitlab: h.h.project('p1') }] : []),
      workspaceIdForProject: () => 'ws-100',
      recordFor: (id) => (id === DS_ID ? h.ds() : null),
      titleFor: () => 'Acme DS',
      emitProject: () => undefined,
      log: (m) => h.h.logs.push(m),
    });
    bulkRef.current = bulk;
    const row = getDesignSystemGitLab(h.h.db, DS_ID)!;
    const v100 = await h.versions.materializeVersion(h.h.actorU, h.ds(), 'v1.0.0', row.latestCommit!);
    const entry: DesignSystemLockedDependency = { designSystemId: DS_ID, version: '1.0.0', digest: v100.digest, source: { type: 'gitlab', gitlabProjectId: row.gitlabProjectId, tag: 'v1.0.0', commit: row.latestCommit!, digest: v100.sourceDigest } };
    await bulk.warmGitLabVersion(h.h.actorU, entry);
    const s0 = runtime.get('p1');
    const s1 = runtime.importVersion('p1', { expectedRevision: s0.revision, package: v100.package }).state;
    store.write('p1', s1.revision, { ...s1, registry: v100.package.registry, codeIndex: { ...v100.package.codeIndex, id: 'p1' }, bindings: { ...v100.package.bindings, id: 'p1' }, dependencies: { schemaVersion: 1, id: 'p1', dependencies: [{ designSystemId: DS_ID, version: '^1.0.0' }] }, lock: { schemaVersion: 1, id: 'p1', dependencies: [entry] } });
    expect(runtime.resolveDependency('p1').resolution.ok).toBe(true);

    const dir = bare(h);
    g(dir, ['tag', 'v2', 'refs/heads/main']);
    const first = await bulk.dependents(h.h.actorU, DS_ID, { refresh: true });
    expect(first.designSystem.latest).toMatchObject({ version: '2.0.0', tag: 'v2' });
    expect(first.dependents[0]).toMatchObject({ projectId: 'p1', current: { version: '1.0.0' }, updateAvailable: true, warning: null });
    expect(bulk.updateAvailable('p1')).toMatchObject({ version: '2.0.0' });

    // v1.0.0 is moved in GitLab: the pinned lock keeps its digest and gets a warning.
    g(dir, ['tag', '-f', 'v1.0.0', sideCommit(h, 'rewrite')]);
    const second = await bulk.dependents(h.h.actorU, DS_ID, { refresh: true });
    expect(second.dependents[0]).toMatchObject({ projectId: 'p1', current: { version: '1.0.0' }, warning: { code: 'version-retracted', version: '1.0.0' } });
    expect(runtime.get('p1').lock.dependencies[0]!.digest).toBe(v100.digest);
    expect(formatDependents(second)).toContain('withdrawn');
    const review = await bulk.upgrade(h.h.actorU, ctx, DS_ID, { targets: ['p1'], mode: 'review' });
    expect(review.warnings).toEqual([{ projectId: 'p1', code: 'version-retracted', version: '1.0.0' }]);

    // Without the objects (mirror and clone gone), the retracted version is reported unavailable, never re-resolved.
    await rm(h.versions.mirrorDir(DS_ID), { recursive: true, force: true });
    await rm(path.dirname(h.h.clones.cloneRootFor(h.h.actorU.hubUserId, h.ds().id).gitDir), { recursive: true, force: true });
    extraCleanup = async () => undefined;
    const third = await bulk.dependents(null, DS_ID);
    expect(third.dependents[0]).toMatchObject({ warning: { code: 'version-unavailable', version: '1.0.0' } });
  });

  // Live race (two users): A's publish records v1.0.0 and pushes its tag; B's clone fetch, which pruned
  // `refs/tags/v*` BEFORE the tag reached GitLab, scans AFTER the row was written. A scan may only retract
  // versions it could have observed; a false 'deleted' heals once the tag is seen at the recorded commit.
  describe('a scan may only retract versions it could have observed', () => {
    async function aClone(h: DsHarness) {
      return (await h.h.clones.ensureUserClone(h.h.actorU, h.ds())).repo;
    }
    function dropLocalTag(gitDir: string, tag: string): void {
      g(gitDir, ['--git-dir', gitDir, 'tag', '-d', tag]);
    }

    it('a scan whose fetch started before the version was recorded does not retract it', async () => {
      d = await published();
      const recorded = getDesignSystemVersionRow(d.h.db, DS_ID, 'v1.0.0')!;
      expect(recorded.state).toBe('current');
      const repo = await aClone(d);
      // The racing fetch pruned the tag: it started before the tag existed in GitLab.
      dropLocalTag(repo.gitDir, 'v1.0.0');
      const r = await d.versions.syncTags(repo, d.ds(), { fetchStartedAt: recorded.updatedAt - 1 });
      expect(r.retracted).toEqual([]);
      expect(getDesignSystemVersionRow(d.h.db, DS_ID, 'v1.0.0')).toMatchObject({ state: 'current', reason: null });
      expect(getDesignSystemGitLab(d.h.db, DS_ID)).toMatchObject({ latestTag: 'v1.0.0', latestVersion: '1.0.0' });
    });

    it('a genuinely deleted tag observed by a fetch that started after the version was recorded is still retracted', async () => {
      d = await published();
      const recorded = getDesignSystemVersionRow(d.h.db, DS_ID, 'v1.0.0')!;
      g(bare(d), ['tag', '-d', 'v1.0.0']);
      const repo = await aClone(d);
      dropLocalTag(repo.gitDir, 'v1.0.0');
      const r = await d.versions.syncTags(repo, d.ds(), { fetchStartedAt: recorded.updatedAt + 1 });
      expect(r.retracted).toEqual(['v1.0.0']);
      expect(getDesignSystemVersionRow(d.h.db, DS_ID, 'v1.0.0')).toMatchObject({ state: 'retracted', reason: 'deleted' });
      expect(getDesignSystemGitLab(d.h.db, DS_ID)?.latestVersion).toBeNull();
    });

    it('a version retracted as deleted whose tag reappears at the same commit is current again and latest again', async () => {
      d = await published();
      const before = getDesignSystemGitLab(d.h.db, DS_ID)!;
      const dir = bare(d);
      g(dir, ['tag', '-d', 'v1.0.0']);
      await d.versions.refresh(d.h.actorU, d.ds());
      expect(getDesignSystemVersionRow(d.h.db, DS_ID, 'v1.0.0')).toMatchObject({ state: 'retracted', reason: 'deleted' });
      expect(getDesignSystemGitLab(d.h.db, DS_ID)?.latestVersion).toBeNull();
      g(dir, ['tag', 'v1.0.0', before.latestCommit!]);
      await d.versions.refresh(d.h.actorU, d.ds());
      expect(getDesignSystemVersionRow(d.h.db, DS_ID, 'v1.0.0')).toMatchObject({ state: 'current', reason: null, commit: before.latestCommit, digest: before.latestDigest });
      expect(getDesignSystemGitLab(d.h.db, DS_ID)).toMatchObject({ latestTag: 'v1.0.0', latestVersion: '1.0.0', latestCommit: before.latestCommit, latestDigest: before.latestDigest });
    });

    it('a tag that reappears at a different commit stays retracted', async () => {
      d = await published();
      const before = getDesignSystemGitLab(d.h.db, DS_ID)!;
      const dir = bare(d);
      g(dir, ['tag', '-d', 'v1.0.0']);
      await d.versions.refresh(d.h.actorU, d.ds());
      const elsewhere = g(dir, ['rev-parse', 'refs/heads/main^']);
      expect(elsewhere).not.toBe(before.latestCommit);
      g(dir, ['tag', 'v1.0.0', elsewhere]);
      await d.versions.refresh(d.h.actorU, d.ds());
      expect(getDesignSystemVersionRow(d.h.db, DS_ID, 'v1.0.0')).toMatchObject({ state: 'retracted', commit: before.latestCommit, digest: before.latestDigest });
      expect(getDesignSystemGitLab(d.h.db, DS_ID)?.latestVersion).toBeNull();
    });
  });
});
