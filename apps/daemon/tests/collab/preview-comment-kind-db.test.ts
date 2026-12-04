import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  closeDatabase,
  ensureProjectCommentRoutingConversation,
  getProject,
  insertProject,
  listProjectPreviewComments,
  openDatabase,
  updatePreviewCommentStatus,
  upsertPreviewComment,
} from '../../src/db.js';

const target = {
  filePath: 'docs/spec.html',
  elementId: 'dom:body',
  selector: 'body',
  label: 'page',
  text: '',
  position: { x: 0, y: 0, width: 0, height: 0 },
  htmlHint: '',
};

let tempDir: string | null = null;
afterEach(() => {
  closeDatabase();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

describe('preview comment review kinds', () => {
  it('stores kind and suggestion, keeps them across an edit, and archives by status', () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'od-comment-kind-'));
    const db = openDatabase(tempDir, { dataDir: tempDir });
    insertProject(db, { id: 'p1', name: 'P', createdAt: 1, updatedAt: 1 });
    expect(getProject(db, 'p1')).toBeTruthy();
    const conversationId = ensureProjectCommentRoutingConversation(db, 'p1')!.conversationId;

    const created = upsertPreviewComment(db, 'p1', conversationId, {
      target, note: 'rename', kind: 'replace', suggestion: '新标题', authorMemberId: 'share:alice',
    })!;
    expect(created).toMatchObject({ kind: 'replace', suggestion: '新标题', authorMemberId: 'share:alice' });

    // An edit from a client that does not know kinds keeps the stored kind.
    const edited = upsertPreviewComment(db, 'p1', conversationId, { id: created.id, target, note: 'rename it' })!;
    expect(edited).toMatchObject({ note: 'rename it', kind: 'replace', suggestion: '新标题' });

    const legacy = upsertPreviewComment(db, 'p1', conversationId, { target, note: 'old style' })!;
    expect(legacy.kind).toBeUndefined();

    updatePreviewCommentStatus(db, 'p1', conversationId, created.id, 'resolved');
    const statuses = listProjectPreviewComments(db, 'p1').map((c) => [c.note, c.status]);
    expect(statuses).toEqual([['rename it', 'resolved'], ['old style', 'open']]);
  });
});
