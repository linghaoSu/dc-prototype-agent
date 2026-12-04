// The catalogue refresh records the team commit it was taken from; edits of a
// catalogue without that record are refused until it is refreshed (see
// clone-edit.test.ts). Production lost a published cleanup when a rename
// mirrored a stale catalogue copy over 199 newer files.

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { closeDatabase, ensureWorkspaceProject, insertProject, openDatabase } from '../../../src/db.js';
import type { DesignSystemGitLabRecord } from '../../../src/services/design-systems/gitlab/layout.js';
import {
  readDesignSystemCatalogueBase,
  recoverDesignSystemCatalogue,
  refreshDesignSystemCatalogue,
} from '../../../src/services/design-systems/gitlab/catalogue-refresh.js';
import { createFixture, type Fixture } from '../../project-history/helpers.js';

let f: Fixture | undefined;
afterEach(async () => { closeDatabase(); await f?.cleanup(); f = undefined; });

const ds = { id: 'ds-acme', designSystemId: 'acme' } as DesignSystemGitLabRecord;

async function publishedRepo(fixture: Fixture, files: Record<string, string>) {
  for (const [name, body] of Object.entries(files)) await fixture.write('ds-acme', name, body);
  fixture.git('ds-acme', ['init', '-q', '-b', 'main']);
  fixture.git('ds-acme', ['add', '.']);
  fixture.git('ds-acme', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Published']);
  return { commit: fixture.git('ds-acme', ['rev-parse', 'HEAD']) };
}

it('records the refreshed commit and survives scratch debris it cannot delete', async () => {
  f = await createFixture();
  const db = openDatabase(f.dataDir, { dataDir: f.dataDir });
  const record = { ...ds, metadata: { kind: 'design-system', gitlab: { provider: 'gitlab', kind: 'design-system', workspaceId: 'personal' } } } as unknown as DesignSystemGitLabRecord;
  insertProject(db, { id: 'ds-acme', name: 'Acme', metadata: record.metadata, createdAt: 1, updatedAt: 1 });
  ensureWorkspaceProject(db, { projectId: 'ds-acme', workspaceId: 'personal', visibility: 'personal' });
  const { commit } = await publishedRepo(f, { 'DESIGN.md': '# Acme\n' });
  const clone = await f.projectDir('ds-acme');
  const root = path.join(f.dataDir, 'design-systems');
  await mkdir(path.join(root, 'acme'), { recursive: true });
  await writeFile(path.join(root, 'acme', 'DESIGN.md'), '# Stale\n');
  // Debris left by an earlier swap, owned by a principal the daemon cannot write as.
  const locked = path.join(root, '.catalogue-refresh', 'acme', 'previous', 'src', 'locked');
  await mkdir(locked, { recursive: true });
  await writeFile(path.join(locked, 'biz.js'), 'x');
  await chmod(locked, 0o555);
  try {
    await refreshDesignSystemCatalogue({ db, dataDir: f.dataDir, git: f.service.git!, repo: { root: clone, gitDir: path.join(clone, '.git'), layout: 'in-tree' } as never, ds: record, commit });
    expect(await readFile(path.join(root, 'acme', 'DESIGN.md'), 'utf8')).toBe('# Acme\n');
    expect(await readDesignSystemCatalogueBase(path.join(root, 'acme'))).toBe(commit);
    await expect(recoverDesignSystemCatalogue(root, 'acme')).resolves.toBeUndefined();
    expect(await readFile(path.join(root, 'acme', 'DESIGN.md'), 'utf8')).toBe('# Acme\n');
  } finally {
    await chmod(locked, 0o755);
  }
});
