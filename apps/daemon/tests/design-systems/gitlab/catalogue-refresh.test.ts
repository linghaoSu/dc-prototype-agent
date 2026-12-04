import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeDatabase, ensureWorkspaceProject, insertProject, openDatabase } from '../../../src/db.js';
import { resolveWorkspaceProjectDesignSystemRoot } from '../../../src/design-systems/index.js';
import { readDesignSystemCatalogueBase, refreshDesignSystemCatalogue } from '../../../src/services/design-systems/gitlab/catalogue-refresh.js';
import type { DesignSystemGitLabRecord } from '../../../src/services/design-systems/gitlab/layout.js';
import { createDesignSystemVersionsService, type DesignSystemVersionsServiceWithHook } from '../../../src/services/design-systems/gitlab/versions.js';
import { createFixture, fakeActor, type Fixture } from '../../project-history/helpers.js';

let f: Fixture;
afterEach(async () => { closeDatabase(); await f?.cleanup(); });

describe('merged design-system catalogue', () => {
  it('keeps a tagged package digest stable when the catalogue title changes', async () => {
    f = await createFixture();
    const db = openDatabase(f.dataDir, { dataDir: f.dataDir });
    await f.write('ds-acme', 'manifest.json', JSON.stringify({ name: 'Frozen name', version: '1.0.0' }));
    f.git('ds-acme', ['init', '-q', '-b', 'main']);
    f.git('ds-acme', ['add', '.']);
    f.git('ds-acme', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Version']);
    f.git('ds-acme', ['tag', 'v1.0.0']);
    const commit = f.git('ds-acme', ['rev-parse', 'HEAD']);
    const root = await f.projectDir('ds-acme');
    let title = 'Frozen name';
    const versions = createDesignSystemVersionsService({
      db, dataDir: f.dataDir, git: f.service.git!, api: {} as never, remote: {} as never, lease: {} as never,
      clones: { ensureUserClone: vi.fn(), cloneRootFor: () => ({ root, gitDir: path.join(root, '.git') }) },
      ownLine: {} as never, publish: {} as never, limits: f.service.limits, titleFor: () => title,
      dependentsCount: () => 0, notifyHub: vi.fn(), emit: vi.fn(),
    });
    const ds = { id: 'ds-acme', designSystemId: 'acme', metadata: { gitlab: { defaultBranch: 'main' } } } as DesignSystemGitLabRecord;
    const actor = fakeActor({ hubUserId: 'editor' });
    const before = await versions.materializeVersion(actor, ds, 'v1.0.0', commit);
    title = 'Renamed catalogue';
    const after = await versions.materializeVersion(actor, ds, 'v1.0.0', commit);
    expect(after.digest).toBe(before.digest);
    expect(after.package.name).toBe('Frozen name');
  });

  it.each(['personal', 'team'])('refreshes %s content without a version proposal, propagates deletions and never records another edit', async (visibility) => {
    f = await createFixture();
    const db = openDatabase(f.dataDir, { dataDir: f.dataDir });
    const ds = { id: 'ds-acme', designSystemId: 'acme', metadata: { kind: 'design-system', name: 'Acme', gitlab: {
      provider: 'gitlab', kind: 'design-system', projectId: 42, pathWithNamespace: 'team/acme', defaultBranch: 'main', workspaceId: 'workspace',
    } } } as DesignSystemGitLabRecord;
    insertProject(db, { id: ds.id, name: 'Acme', metadata: ds.metadata, createdAt: 1, updatedAt: 1 });
    ensureWorkspaceProject(db, { projectId: ds.id, workspaceId: 'workspace', visibility });
    const canonicalRoot = path.join(f.dataDir, 'design-systems');
    const root = resolveWorkspaceProjectDesignSystemRoot(canonicalRoot, { workspaceId: 'workspace', visibility });
    const dir = path.join(root, 'acme');
    await mkdir(path.join(dir, 'revisions'), { recursive: true });
    const kept = { 'metadata.json': '{"title":"Acme copy"}', '.od-generated.json': '{}', 'revisions/one.json': '{}', '.od-team-resource.json': '{"sourceKey":"keep"}' };
    for (const [name, body] of Object.entries(kept)) await writeFile(path.join(dir, name), body);
    await writeFile(path.join(dir, 'drawing-old.png'), 'stale');
    await writeFile(path.join(dir, 'DESIGN.md'), '# Old\n');
    if (visibility === 'team') {
      await mkdir(path.join(canonicalRoot, 'acme'), { recursive: true });
      await writeFile(path.join(canonicalRoot, 'acme', 'DESIGN.md'), '# Personal copy\n');
    }
    const manifest = `${JSON.stringify({ name: 'Merged title', version: '1.0.0', fonts: [{ file: 'assets/font.woff2' }] }, null, 2)}\n`;
    await f.write(ds.id, 'DESIGN.md', '# Merged title\n');
    await f.write(ds.id, 'manifest.json', manifest);
    const font = Buffer.from([0, 255, 128, 42]);
    await f.write(ds.id, 'assets/font.woff2', font);
    await f.write(ds.id, 'metadata.json', 'untrusted metadata');
    f.git(ds.id, ['init', '-q', '-b', 'main']);
    f.git(ds.id, ['add', '.']);
    f.git(ds.id, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Published edit']);
    const head = f.git(ds.id, ['rev-parse', 'HEAD']);
    f.git(ds.id, ['update-ref', 'refs/remotes/origin/main', head]);
    const workRoot = await f.projectDir(ds.id);
    const repo = { root: workRoot, gitDir: path.join(workRoot, '.git'), layout: 'in-tree' as const };
    const ownLine = { ensure: vi.fn().mockResolvedValue({ repo, ref: { ref: 'refs/heads/main', slug: 'main' } }), push: vi.fn() };
    const remote = { fetchAllWithToken: vi.fn() };
    const versions = createDesignSystemVersionsService({
      db, dataDir: f.dataDir, git: f.service.git!, api: {} as never, remote: remote as never, lease: {} as never,
      clones: { ensureUserClone: vi.fn().mockResolvedValue({ repo }), cloneRootFor: vi.fn() },
      ownLine: ownLine as never, publish: {} as never, limits: f.service.limits, titleFor: () => 'Acme',
      dependentsCount: () => 0, notifyHub: vi.fn(), emit: vi.fn(),
    }) as DesignSystemVersionsServiceWithHook;
    const actor = fakeActor({ hubUserId: 'editor' });
    await versions.onMerged(actor, ds, 1, 'existing-merge-lease');
    expect(await readFile(path.join(dir, 'DESIGN.md'), 'utf8')).toBe('# Merged title\n');
    expect(await readFile(path.join(dir, 'manifest.json'), 'utf8')).toBe(manifest);
    expect(await readFile(path.join(dir, 'assets/font.woff2'))).toEqual(font);
    expect(await readdir(dir)).not.toContain('drawing-old.png');
    for (const [name, body] of Object.entries(kept)) expect(await readFile(path.join(dir, name), 'utf8')).toBe(body);
    if (visibility === 'team') expect(await readFile(path.join(canonicalRoot, 'acme', 'DESIGN.md'), 'utf8')).toBe('# Personal copy\n');
    expect(remote.fetchAllWithToken).toHaveBeenCalledWith(repo, 'team/acme', 'existing-merge-lease', null);
    expect(ownLine.ensure).not.toHaveBeenCalled();
    expect(ownLine.push).not.toHaveBeenCalled();
  });
});

describe('catalogue refresh ordering (B11)', () => {
  async function twoVersions() {
    f = await createFixture();
    const db = openDatabase(f.dataDir, { dataDir: f.dataDir });
    const ds = { id: 'ds-acme', designSystemId: 'acme', metadata: { kind: 'design-system', name: 'Acme', gitlab: {
      provider: 'gitlab', kind: 'design-system', projectId: 42, pathWithNamespace: 'team/acme', defaultBranch: 'main', workspaceId: 'workspace',
    } } } as DesignSystemGitLabRecord;
    insertProject(db, { id: ds.id, name: 'Acme', metadata: ds.metadata, createdAt: 1, updatedAt: 1 });
    ensureWorkspaceProject(db, { projectId: ds.id, workspaceId: 'workspace', visibility: 'personal' });
    await f.write(ds.id, 'DESIGN.md', '# Version one\n');
    f.git(ds.id, ['init', '-q', '-b', 'main']);
    f.git(ds.id, ['add', '.']);
    f.git(ds.id, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'One']);
    const older = f.git(ds.id, ['rev-parse', 'HEAD']);
    await f.write(ds.id, 'DESIGN.md', '# Version two\n');
    f.git(ds.id, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qam', 'Two']);
    const newer = f.git(ds.id, ['rev-parse', 'HEAD']);
    const workRoot = await f.projectDir(ds.id);
    const repo = { root: workRoot, gitDir: path.join(workRoot, '.git'), layout: 'in-tree' as const };
    const dir = path.join(f.dataDir, 'design-systems', 'acme');
    return { db, ds, older, newer, repo, dir };
  }

  it('never moves the catalogue back to a commit that does not descend from its base', async () => {
    const { db, ds, older, newer, repo, dir } = await twoVersions();
    await refreshDesignSystemCatalogue({ db, dataDir: f.dataDir, git: f.service.git!, repo, ds, commit: newer });
    await refreshDesignSystemCatalogue({ db, dataDir: f.dataDir, git: f.service.git!, repo, ds, commit: older, log: () => {} });

    expect(await readFile(path.join(dir, 'DESIGN.md'), 'utf8')).toBe('# Version two\n');
    expect(await readDesignSystemCatalogueBase(dir)).toBe(newer);
  });

  it('moves forward, and an explicit forced refresh may realign to the team version', async () => {
    const { db, ds, older, newer, repo, dir } = await twoVersions();
    await refreshDesignSystemCatalogue({ db, dataDir: f.dataDir, git: f.service.git!, repo, ds, commit: older });
    expect(await readFile(path.join(dir, 'DESIGN.md'), 'utf8')).toBe('# Version one\n');
    await refreshDesignSystemCatalogue({ db, dataDir: f.dataDir, git: f.service.git!, repo, ds, commit: newer });
    expect(await readDesignSystemCatalogueBase(dir)).toBe(newer);
    await refreshDesignSystemCatalogue({ db, dataDir: f.dataDir, git: f.service.git!, repo, ds, commit: older, force: true } as never);
    expect(await readDesignSystemCatalogueBase(dir)).toBe(older);
  });

  it('a merge done in GitLab\'s UI reaches the catalogue through the publish-finish / dependents refresh fetch', async () => {
    const { db, ds, older, newer, repo, dir } = await twoVersions();
    f.git(ds.id, ['update-ref', 'refs/remotes/origin/main', older]);
    await refreshDesignSystemCatalogue({ db, dataDir: f.dataDir, git: f.service.git!, repo, ds, commit: older });
    // The fetch observes the merge performed in GitLab.
    const remote = { fetchAllWithToken: vi.fn(async () => { f.git(ds.id, ['update-ref', 'refs/remotes/origin/main', newer]); }) };
    const versions = createDesignSystemVersionsService({
      db, dataDir: f.dataDir, git: f.service.git!, api: { mergeRequest: vi.fn() } as never, remote: remote as never,
      lease: { withGitLabToken: (_actor: unknown, _op: unknown, fn: (lease: { token: string }, retry: null) => unknown) => fn({ token: 'leased' }, null) } as never,
      clones: { ensureUserClone: vi.fn().mockResolvedValue({ repo }), cloneRootFor: vi.fn() },
      ownLine: {} as never, publish: {} as never, limits: f.service.limits, titleFor: () => 'Acme',
      dependentsCount: () => 0, notifyHub: vi.fn(), emit: vi.fn(),
    });
    await versions.refresh(fakeActor({ hubUserId: 'editor' }), ds);

    expect(remote.fetchAllWithToken).toHaveBeenCalled();
    expect(await readFile(path.join(dir, 'DESIGN.md'), 'utf8')).toBe('# Version two\n');
    expect(await readDesignSystemCatalogueBase(dir)).toBe(newer);
  });
});
