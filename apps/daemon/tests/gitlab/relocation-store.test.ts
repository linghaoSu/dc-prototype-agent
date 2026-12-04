import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  closeDatabase,
  deleteProject,
  deleteProjectGitLabRelocation,
  deleteWorkspaceProject,
  ensureWorkspaceProject,
  getProject,
  getProjectGitLabRelocation,
  getProjectGitLabRelocationByRemoteId,
  getWorkspaceProjectByProjectId,
  insertProject,
  insertProjectGitLabRelocation,
  openDatabase,
  rebindWorkspaceProject,
  updateProject,
  updateWorkspaceProject,
} from '../../src/db.js';

describe('project_gitlab_relocations durable mutation lock', () => {
  let dir: string | null = null;
  afterEach(async () => {
    closeDatabase();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it('persists the immutable remote id and blocks delete/workspace mutations until finalize', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-relocation-'));
    const db = openDatabase(dir, { dataDir: dir });
    const gitlab = {
      provider: 'gitlab', projectId: 17, pathWithNamespace: 'source/design', webUrl: 'https://gitlab.example.test/source/design',
      defaultBranch: 'main', visibility: 'internal', namespaceKind: 'group', groupId: 100, workspaceId: 'g100',
    };
    insertProject(db, { id: 'p1', name: 'p1', metadata: { kind: 'prototype', gitlab }, createdAt: 1, updatedAt: 1 });
    ensureWorkspaceProject(db, { projectId: 'p1', workspaceId: 'g100', visibility: 'team', resourceState: 'active', createdByWorkspaceMemberId: 'm1', createdAt: 1, updatedAt: 1 });
    insertProjectGitLabRelocation(db, {
      projectId: 'p1', gitlabProjectId: 17, actorHubUserId: 'u1', sourceGitLab: gitlab,
      sourceWorkspaceId: 'g100', destinationWorkspaceId: 'g200', destinationWorkspaceMemberId: 'm1', destinationGroupId: 200,
      createdAt: 2, updatedAt: 2,
    });

    expect(getProjectGitLabRelocation(db, 'p1')).toMatchObject({ projectId: 'p1', gitlabProjectId: 17, destinationGroupId: 200 });
    expect(getProjectGitLabRelocationByRemoteId(db, 17)?.projectId).toBe('p1');
    expect(() => deleteProject(db, 'p1')).toThrow(/GITLAB_TRANSFER_IN_PROGRESS/u);
    expect(() => updateProject(db, 'p1', { metadata: { kind: 'prototype' } })).toThrow(/GITLAB_TRANSFER_IN_PROGRESS/u);
    expect(() => updateWorkspaceProject(db, 'g100', 'p1', { visibility: 'personal' })).toThrow(/GITLAB_TRANSFER_IN_PROGRESS/u);
    expect(() => rebindWorkspaceProject(db, 'p1', { workspaceId: 'g200' })).toThrow(/GITLAB_TRANSFER_IN_PROGRESS/u);
    expect(() => deleteWorkspaceProject(db, 'g100', 'p1')).toThrow(/GITLAB_TRANSFER_IN_PROGRESS/u);

    expect(() => db.transaction(() => {
      updateProject(
        db,
        'p1',
        { metadata: { kind: 'prototype', gitlab: { ...gitlab, workspaceId: 'g200' } } },
        { allowGitLabRelocationMetadata: true },
      );
      rebindWorkspaceProject(db, 'p1', { workspaceId: 'g200', visibility: 'team' }, { allowGitLabRelocation: true });
      deleteProjectGitLabRelocation(db, 'p1');
      throw new Error('simulated crash');
    })()).toThrow(/simulated crash/u);
    expect(getProject(db, 'p1')?.metadata?.gitlab).toMatchObject({ workspaceId: 'g100' });
    expect(getWorkspaceProjectByProjectId(db, 'p1')?.workspaceId).toBe('g100');
    expect(getProjectGitLabRelocation(db, 'p1')).not.toBeNull();

    expect(rebindWorkspaceProject(db, 'p1', { workspaceId: 'g200', visibility: 'team' }, { allowGitLabRelocation: true })?.workspaceId).toBe('g200');
    expect(updateProject(
      db,
      'p1',
      { metadata: { kind: 'prototype', gitlab: { ...gitlab, workspaceId: 'g200' } } },
      { allowGitLabRelocationMetadata: true },
    )?.metadata?.gitlab).toMatchObject({ projectId: 17, workspaceId: 'g200' });
    expect(getWorkspaceProjectByProjectId(db, 'p1')?.workspaceId).toBe('g200');
    expect(deleteProjectGitLabRelocation(db, 'p1')).toBe(true);
    expect(() => deleteProject(db, 'p1')).not.toThrow();
  });

  it('allows only one local row to claim an immutable GitLab project id', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-relocation-'));
    const db = openDatabase(dir, { dataDir: dir });
    for (const id of ['p1', 'p2']) insertProject(db, { id, name: id, createdAt: 1, updatedAt: 1 });
    const input = {
      gitlabProjectId: 17, actorHubUserId: 'u1', sourceGitLab: { provider: 'gitlab', projectId: 17 },
      sourceWorkspaceId: 'g100', destinationWorkspaceId: 'g200', destinationWorkspaceMemberId: 'm1', destinationGroupId: 200,
      createdAt: 2, updatedAt: 2,
    };
    insertProjectGitLabRelocation(db, { ...input, projectId: 'p1' });
    expect(() => insertProjectGitLabRelocation(db, { ...input, projectId: 'p2' })).toThrow();
    expect(getProjectGitLabRelocationByRemoteId(db, 17)?.projectId).toBe('p1');
  });
});
