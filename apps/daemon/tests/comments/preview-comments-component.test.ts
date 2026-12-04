// H2 — a comment whose anchor sits inside a design-system component carries
// `component: { lib, name, displayName?, libDisplayName? }` so the side panel
// can show which component it is about even after the page changes.

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  closeDatabase,
  getPreviewComment,
  insertConversation,
  insertProject,
  listPreviewComments,
  openDatabase,
  upsertPreviewComment,
} from '../../src/db.js';

let tempDir: string | null = null;

afterEach(() => {
  closeDatabase();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

function seededDb() {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-comment-component-'));
  const db = openDatabase(tempDir, { dataDir: tempDir });
  insertProject(db, { id: 'project-1', name: 'Project', createdAt: 1, updatedAt: 1 });
  insertConversation(db, { id: 'conversation-1', projectId: 'project-1', title: 'Chat', createdAt: 1, updatedAt: 1 });
  return db;
}

function target(patch: Record<string, unknown> = {}) {
  return {
    filePath: 'index.html',
    elementId: 'create-cluster',
    selector: '[data-od-id="create-cluster"]',
    label: 'button.btn',
    text: '创建集群',
    position: { x: 10, y: 20, width: 72, height: 30 },
    htmlHint: '<button data-od-id="create-cluster">',
    ...patch,
  };
}

describe('preview comment component ref', () => {
  it('stores and reads back the component the anchor sits in', () => {
    const db = seededDb();
    const saved = upsertPreviewComment(db, 'project-1', 'conversation-1', {
      target: target({ component: { lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style' } }),
      note: '主按钮应该更醒目',
    });
    expect(saved?.component).toEqual({ lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style' });
    const listed = listPreviewComments(db, 'project-1', 'conversation-1');
    expect(listed[0]?.component).toEqual({ lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style' });
  });

  it('omits the field for comments outside any component and drops malformed refs', () => {
    const db = seededDb();
    const plain = upsertPreviewComment(db, 'project-1', 'conversation-1', { target: target(), note: 'no component' });
    expect(plain && 'component' in plain).toBe(false);
    const malformed = upsertPreviewComment(db, 'project-1', 'conversation-1', {
      target: target({ elementId: 'other', component: { lib: 'core' } }),
      note: 'half a ref',
    });
    expect(malformed && 'component' in malformed).toBe(false);
    const stringy = upsertPreviewComment(db, 'project-1', 'conversation-1', {
      target: target({ elementId: 'third', component: 'core/button' }),
      note: 'wrong shape',
    });
    expect(stringy && 'component' in stringy).toBe(false);
  });

  it('an edit whose snapshot carries no component keeps the stored one', () => {
    const db = seededDb();
    const saved = upsertPreviewComment(db, 'project-1', 'conversation-1', {
      target: target({ component: { lib: 'core', name: 'button', displayName: '按钮' } }),
      note: 'first',
    });
    const edited = upsertPreviewComment(db, 'project-1', 'conversation-1', { id: saved!.id, target: target(), note: 'edited text only' });
    expect(edited?.component).toEqual({ lib: 'core', name: 'button', displayName: '按钮' });
  });

  it('an edit re-anchored into a different component replaces the ref', () => {
    const db = seededDb();
    const saved = upsertPreviewComment(db, 'project-1', 'conversation-1', {
      target: target({ component: { lib: 'core', name: 'button' } }),
      note: 'first',
    });
    const edited = upsertPreviewComment(db, 'project-1', 'conversation-1', {
      id: saved!.id,
      target: target({ component: { lib: 'core', name: 'tag' } }),
      note: 'second',
    });
    expect(edited?.component).toEqual({ lib: 'core', name: 'tag' });
    expect(getPreviewComment(db, 'project-1', 'conversation-1', saved!.id)?.component).toEqual({ lib: 'core', name: 'tag' });
  });
});
