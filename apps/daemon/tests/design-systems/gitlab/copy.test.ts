import type { DesignSystemGitLabMetadata } from '@open-design/contracts';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sealRunActor } from '../../../src/auth/principal.js';
import {
  closeDatabase,
  ensureWorkspaceProject,
  ensureWorkspaceResource,
  insertProject,
  openDatabase,
  upsertDesignSystemGitLab,
  upsertProjectGitLabScaffold,
} from '../../../src/db.js';
import { resolveWorkspaceProjectDesignSystemRoot } from '../../../src/design-systems/index.js';
import { createDesignSystemGitLabCopyService } from '../../../src/services/design-systems/gitlab/copy.js';
import type { DesignSystemGitLabRecord } from '../../../src/services/design-systems/gitlab/layout.js';

let dataDir: string | undefined;
afterEach(async () => {
  closeDatabase();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
  dataDir = undefined;
});

describe('GitLab design-system copy identity', () => {
  it.each(['registry', 'hidden project', 'scaffold', 'directory'] as const)(
    'uses the requested title and slug without adopting a stale %s id',
    async (staleKind) => {
      dataDir = await mkdtemp(path.join(tmpdir(), 'od-ds-copy-'));
      const db = openDatabase(dataDir, { dataDir });
      const root = path.join(dataDir, 'design-systems');
      const source = path.join(root, 'acme');
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, 'DESIGN.md'), '# Acme\n');
      await writeFile(path.join(source, 'manifest.json'), JSON.stringify({
        schemaVersion: 'od-design-system-project/v1', id: 'acme', name: 'Acme',
        files: { design: 'DESIGN.md' },
      }));
      if (staleKind === 'registry') {
        upsertDesignSystemGitLab(db, { designSystemId: 'new-brand', updatedAt: 1 });
      } else if (staleKind === 'hidden project') {
        insertProject(db, { id: 'ds-new-brand', name: 'Old copy', createdAt: 1, updatedAt: 1 });
      } else if (staleKind === 'scaffold') {
        // Legacy debris can predate today's foreign-key constraint.
        db.pragma('foreign_keys = OFF');
        upsertProjectGitLabScaffold(db, { projectId: 'ds-new-brand', state: 'ready', updatedAt: 1 });
        db.pragma('foreign_keys = ON');
      } else {
        await mkdir(path.join(root, 'new-brand'));
        await writeFile(path.join(root, 'new-brand', 'keep.txt'), 'old contents');
      }
      const create = vi.fn(async () => ({} as DesignSystemGitLabMetadata));
      const copy = createDesignSystemGitLabCopyService({
        db, userDesignSystemsRoot: root, registry: { create },
        titleFor: () => 'Acme', reservedResourceIds: () => [],
        persistWorkspaceClaim: async () => {}, scaffoldFiles: async () => [],
      });
      const actor = sealRunActor({
        hubUserId: 'user-u', hubUrl: 'https://hub.test', username: 'u',
        origin: 'principal', runtimeKey: 'test-key', gitlab: { id: 1, username: 'u' },
      });
      const result = await copy.copy(actor, { designSystemId: 'acme' },
        { title: 'New Brand', slug: 'requested-repo-path' },
        { workspaceId: 'team', workspaceMemberId: 'member', workspaceType: 'team', groupId: 100 });

      expect(result.designSystemId).toBe('new-brand-2');
      expect(create).toHaveBeenCalledWith(actor, expect.objectContaining({
        designSystemId: 'new-brand-2', title: 'New Brand', slug: 'requested-repo-path',
      }));
      expect(JSON.parse(await readFile(path.join(root, result.designSystemId, 'manifest.json'), 'utf8')))
        .toMatchObject({ id: 'new-brand-2', name: 'New Brand' });
      expect(JSON.parse(await readFile(path.join(source, 'manifest.json'), 'utf8')))
        .toMatchObject({ id: 'acme', name: 'Acme' });
      if (staleKind === 'directory') {
        expect(await readFile(path.join(root, 'new-brand', 'keep.txt'), 'utf8')).toBe('old contents');
      }
    },
  );

  it('copies the catalogue the source actually reads (its Team materialization) and never carries daemon files (B13)', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'od-ds-copy-'));
    const db = openDatabase(dataDir, { dataDir });
    const root = path.join(dataDir, 'design-systems');
    insertProject(db, { id: 'ds-acme', name: 'Acme', createdAt: 1, updatedAt: 1 });
    ensureWorkspaceProject(db, { projectId: 'ds-acme', workspaceId: 'team', visibility: 'team' });
    ensureWorkspaceResource(db, 'design_system', 'team', 'team-mirror:team:user%3Aacme', { visibility: 'team', resourceState: 'active' });
    const teamRoot = resolveWorkspaceProjectDesignSystemRoot(root, { workspaceId: 'team', visibility: 'team' });
    await mkdir(path.join(root, 'acme'), { recursive: true });
    await writeFile(path.join(root, 'acme', 'DESIGN.md'), '# Acme\n\nStale personal copy.\n');
    await mkdir(path.join(teamRoot, 'acme'), { recursive: true });
    await writeFile(path.join(teamRoot, 'acme', 'DESIGN.md'), '# Acme\n\nCurrent team version.\n');
    await writeFile(path.join(teamRoot, 'acme', '.od-catalogue-base.json'), `${JSON.stringify({ commit: 'a'.repeat(40) })}\n`);
    await writeFile(path.join(teamRoot, 'acme', '.od-team-resource.json'), '{}');
    const create = vi.fn(async () => ({} as DesignSystemGitLabMetadata));
    const copy = createDesignSystemGitLabCopyService({
      db, userDesignSystemsRoot: root, registry: { create },
      titleFor: () => 'Acme', reservedResourceIds: () => [],
      persistWorkspaceClaim: async () => {}, scaffoldFiles: async () => [],
    });
    const actor = sealRunActor({
      hubUserId: 'user-u', hubUrl: 'https://hub.test', username: 'u',
      origin: 'principal', runtimeKey: 'test-key', gitlab: { id: 1, username: 'u' },
    });
    const source = { id: 'ds-acme', designSystemId: 'acme', metadata: { kind: 'design-system', name: 'Acme', gitlab: { provider: 'gitlab', kind: 'design-system', workspaceId: 'team' } } } as unknown as DesignSystemGitLabRecord;
    const result = await copy.copy(actor, source, { title: 'Acme Copy' },
      { workspaceId: 'team', workspaceMemberId: 'member', workspaceType: 'team', groupId: 100 });

    const copied = path.join(root, result.designSystemId);
    expect(await readFile(path.join(copied, 'DESIGN.md'), 'utf8')).toContain('Current team version.');
    expect(await readdir(copied)).not.toEqual(expect.arrayContaining(['.od-catalogue-base.json']));
    expect((await readdir(copied)).filter((name) => name.startsWith('.od-'))).toEqual([]);
  });
});

