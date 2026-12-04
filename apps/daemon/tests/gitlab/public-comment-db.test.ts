import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PublicGitLabCommentWriteRequest } from '@open-design/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  closeDatabase,
  createPublicGitLabComment,
  insertProject,
  listPublicGitLabComments,
  openDatabase,
} from '../../src/db.js';

const input: PublicGitLabCommentWriteRequest = {
  target: {
    filePath: 'index.html',
    elementId: 'title',
    selector: '#title',
    label: 'Title',
    text: 'Hello',
    position: { x: 0, y: 0, width: 100, height: 20 },
    htmlHint: '<h1 id="title">Hello</h1>',
  },
  note: 'Use the accessible token.',
};

describe('public GitLab comment storage identity and quota', () => {
  let dataDir: string | null = null;

  afterEach(async () => {
    closeDatabase();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = null;
  });

  async function database() {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'design-loom-public-comments-'));
    const db = openDatabase(dataDir, { dataDir });
    insertProject(db, { id: 'p1', name: 'Public project', metadata: {}, createdAt: 1, updatedAt: 1 });
    return db;
  }

  it('keeps comments across a controlled namespace move but never exposes them after provider or project reassociation', async () => {
    const db = await database();
    const original = { providerUrl: 'https://gitlab.example.test', gitlabProjectId: 42 };
    expect(createPublicGitLabComment(db, 'p1', original, 'alice', input, { perAuthor: 20, total: 500 })).toMatchObject({ authorUserId: 'alice' });

    // Namespace is deliberately absent from the identity: an authorized Group
    // move preserves the immutable GitLab project and its discussion.
    expect(listPublicGitLabComments(db, 'p1', original, 100)).toHaveLength(1);
    expect(listPublicGitLabComments(db, 'p1', { ...original, gitlabProjectId: 43 }, 100)).toEqual([]);
    expect(listPublicGitLabComments(db, 'p1', { ...original, providerUrl: 'https://other.gitlab.test' }, 100)).toEqual([]);
  });

  it('enforces the per-author and per-repository quotas atomically and bounds every list query', async () => {
    const db = await database();
    const binding = { providerUrl: 'https://gitlab.example.test', gitlabProjectId: 42 };
    const limits = { perAuthor: 2, total: 3 };
    expect(createPublicGitLabComment(db, 'p1', binding, 'alice', input, limits)).toMatchObject({ authorUserId: 'alice' });
    expect(createPublicGitLabComment(db, 'p1', binding, 'alice', input, limits)).toMatchObject({ authorUserId: 'alice' });
    // alice is at her own cap; bob still has room in the repository.
    expect(createPublicGitLabComment(db, 'p1', binding, 'alice', input, limits)).toBe('author-limit');
    expect(createPublicGitLabComment(db, 'p1', binding, 'bob', input, limits)).toMatchObject({ authorUserId: 'bob' });
    // The repository total now refuses everyone, including a first-time author.
    expect(createPublicGitLabComment(db, 'p1', binding, 'carol', input, limits)).toBe('project-limit');
    // Another repository's comments never count toward this one's quotas.
    expect(createPublicGitLabComment(db, 'p1', { ...binding, gitlabProjectId: 43 }, 'alice', input, limits)).toMatchObject({ authorUserId: 'alice' });
    expect(listPublicGitLabComments(db, 'p1', binding, 10)).toHaveLength(3);
    expect(listPublicGitLabComments(db, 'p1', binding, 1)).toHaveLength(1);
    expect(listPublicGitLabComments(db, 'p1', binding, 0)).toEqual([]);
  });
});
