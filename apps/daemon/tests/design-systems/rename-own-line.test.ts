import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { closeDatabase, ensureWorkspaceProject, ensureWorkspaceResource, insertProject, openDatabase } from '../../src/db.js';
import { planGitLabDesignSystemUpdate, resolveWorkspaceProjectDesignSystemRoot } from '../../src/design-systems/index.js';
import type { DesignSystemGitLabRecord } from '../../src/services/design-systems/gitlab/layout.js';
import { createDesignSystemOwnLineSync } from '../../src/services/design-systems/gitlab/own-line-sync.js';
import { resolveGitLabDesignSystemCatalogueRoot } from '../../src/services/design-systems/gitlab/catalogue-refresh.js';
import { createFixture, fakeActor, type Fixture } from '../project-history/helpers.js';

let fixture: Fixture | undefined;
afterEach(async () => { closeDatabase(); await fixture?.cleanup(); });

it('uses the canonical root for a newly copied Team package until it has a namespaced materialization', async () => {
  fixture = await createFixture();
  const db = openDatabase(fixture.dataDir, { dataDir: fixture.dataDir });
  insertProject(db, { id: 'ds-acme', name: 'Team Acme', createdAt: 1, updatedAt: 1 });
  ensureWorkspaceProject(db, { projectId: 'ds-acme', workspaceId: 'team', visibility: 'team' });
  ensureWorkspaceResource(db, 'design_system', 'team', 'user:acme', { visibility: 'team', resourceState: 'active' });
  const root = path.join(fixture.dataDir, 'design-systems');
  const ds = { id: 'ds-acme', designSystemId: 'acme' } as DesignSystemGitLabRecord;
  expect(resolveGitLabDesignSystemCatalogueRoot(db, root, ds)).toBe(root);
  ensureWorkspaceResource(db, 'design_system', 'team', 'team-mirror:team:user%3Aacme', { visibility: 'team', resourceState: 'active' });
  expect(resolveGitLabDesignSystemCatalogueRoot(db, root, ds)).toBe(resolveWorkspaceProjectDesignSystemRoot(root, { workspaceId: 'team', visibility: 'team' }));
});

it('a rename to the current name records nothing and keeps a minified manifest byte-identical', async () => {
  fixture = await createFixture();
  const manifest = '{"name":"Acme","version":"1.0.0"}\n';
  await fixture.write('ds-acme', 'manifest.json', manifest);
  await fixture.write('ds-acme', 'DESIGN.md', '# Acme\n');
  fixture.git('ds-acme', ['init', '-q', '-b', 'main']);
  fixture.git('ds-acme', ['add', '.']);
  fixture.git('ds-acme', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Published']);
  const base = fixture.git('ds-acme', ['rev-parse', 'HEAD']);
  const clone = await fixture.projectDir('ds-acme');
  const root = path.join(fixture.dataDir, 'design-systems');
  await mkdir(path.join(root, 'acme'), { recursive: true });
  await writeFile(path.join(root, 'acme', 'DESIGN.md'), '# Acme\n');
  const ownLine = {
    ensure: vi.fn().mockResolvedValue({ repo: { root: clone, gitDir: path.join(clone, '.git'), layout: 'in-tree' }, ref: { ref: 'refs/heads/main', slug: 'main' } }),
    push: vi.fn().mockResolvedValue(undefined),
  };
  const sync = createDesignSystemOwnLineSync({
    git: fixture.service.git!, limits: fixture.service.limits, ownLine: ownLine as never,
    catalogueBase: async () => base, refreshCatalogue: vi.fn(),
    withCatalogueLock: (_ds, fn) => fn(),
  });
  const out = await sync.applyEdit(fakeActor({ hubUserId: 'editor' }), { id: 'ds-acme', designSystemId: 'acme' } as DesignSystemGitLabRecord, {
    title: 'rename design system',
    plan: async () => (await planGitLabDesignSystemUpdate(root, 'user:acme', { title: 'Acme' })) ?? [],
  });
  expect(out.sha).toBeNull();
  expect(ownLine.push).not.toHaveBeenCalled();
  expect(fixture.git('ds-acme', ['rev-list', '--count', 'HEAD'])).toBe('1');
  expect(await readFile(path.join(clone, 'manifest.json'), 'utf8')).toBe(manifest);
});
