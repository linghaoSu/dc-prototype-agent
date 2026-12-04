// F14e T-comments-b — `preview_comments.ref`: a comment made while viewing a
// teammate's line stores that line's short ref (body `ref`, else the requester's
// current line); `GET …/comments?ref=<own>` excludes it; the relay payload
// carries `ref`; a pulled comment keeps its `ref`; a single-user comment has no
// ref and lists exactly as before.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeHubComment, PreviewComment } from '@open-design/contracts';

import { previewCommentToNativeHub } from '../../src/collab/native-hub-service.js';
import {
  closeDatabase,
  deletePreviewComment,
  getConversation,
  getPreviewComment,
  insertConversation,
  insertProject,
  listPreviewComments,
  listProjectPreviewComments,
  mergeSyncedPreviewComment,
  openDatabase,
  reorderPreviewComment,
  updatePreviewCommentAnchor,
  updatePreviewCommentStatus,
  updateProject,
  upsertPreviewComment,
} from '../../src/db.js';
import { registerProjectCommentRoutes } from '../../src/routes/project/comments.js';

let server: http.Server | null = null;
let tempDir: string | null = null;
afterEach(async () => {
  if (server) { const s = server; server = null; await new Promise<void>((r) => s.close(() => r())); }
  closeDatabase();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

const target = { filePath: 'index.html', elementId: 'hero', selector: '[data-od-id="hero"]', label: 'h1.hero', text: 'Hero', htmlHint: '<h1>', position: { x: 0, y: 0, width: 0, height: 0 } };

async function start(opts: { currentRef?: (viewingRef: string | null) => string | null } = {}) {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-comments-ref-'));
  const db = openDatabase(tempDir, { dataDir: tempDir });
  insertProject(db, { id: 'p1', name: 'P', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
  insertConversation(db, { id: 'c1', projectId: 'p1', title: 'Chat', createdAt: 1, updatedAt: 1 });
  const relayed: PreviewComment[] = [];
  const app = express();
  app.use(express.json());
  registerProjectCommentRoutes(app, {
    db,
    projectStore: { updateProject } as never,
    conversations: { getConversation, listPreviewComments, listProjectPreviewComments, upsertPreviewComment, getPreviewComment, updatePreviewCommentStatus, updatePreviewCommentAnchor, deletePreviewComment, reorderPreviewComment } as never,
    resolveAuthorMemberId: async () => 'm-a',
    isSharedProject: async () => true,
    onCommentCreated: (c: PreviewComment) => { relayed.push(c); return true; },
    ...(opts.currentRef ? { currentRefFor: (req: { header(name: string): string | undefined }) => opts.currentRef!(req.header('x-od-viewing-ref') ?? null) } : {}),
  } as never);
  server = http.createServer(app);
  await new Promise<void>((r) => server!.listen(0, r));
  const { port } = server.address() as { port: number };
  const call = async (route: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { method: init.method ?? 'GET', headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
    return { status: res.status, body: (await res.json()) as { comment?: PreviewComment; comments?: PreviewComment[] } };
  };
  return { db, call, relayed };
}

const B_LINE = 'od/43-user-v/main';
const A_LINE = 'od/42-user-u/main';

describe('preview comments by ref (T-comments-b)', () => {
  it('stores body.ref (else the current line), filters GET by ?ref=, and the relay payload carries ref', async () => {
    const { db, call, relayed } = await start({ currentRef: () => A_LINE });
    const onB = await call('/api/projects/p1/conversations/c1/comments', { method: 'POST', body: { target, note: 'on B', ref: B_LINE } });
    expect(onB.status).toBe(200);
    expect(onB.body.comment?.ref).toBe(B_LINE);
    const onMine = await call('/api/projects/p1/conversations/c1/comments', { method: 'POST', body: { target: { ...target, elementId: 'x' }, note: 'on mine' } });
    expect(onMine.body.comment?.ref).toBe(A_LINE);
    // A ref that fails the grammar is not trusted: it falls back to the current line.
    const bad = await call('/api/projects/p1/conversations/c1/comments', { method: 'POST', body: { target: { ...target, elementId: 'y' }, note: 'bad', ref: '../etc' } });
    expect(bad.body.comment?.ref).toBe(A_LINE);
    // The stored row and the DB reader agree; the relay carries the same value.
    expect(getPreviewComment(db, 'p1', 'c1', onB.body.comment!.id)?.ref).toBe(B_LINE);
    expect(relayed.map((c) => c.ref)).toEqual([B_LINE, A_LINE, A_LINE]);
    expect(previewCommentToNativeHub(relayed[0]!, 'm-a').ref).toBe(B_LINE);
    expect(listPreviewComments(db, 'p1', 'c1', { ref: B_LINE }).map((c) => c.id)).toEqual([onB.body.comment!.id]);
    expect(listProjectPreviewComments(db, 'p1', { ref: A_LINE })).toHaveLength(2);
    expect(listProjectPreviewComments(db, 'p1', { ref: null })).toHaveLength(0);
    expect(listProjectPreviewComments(db, 'p1')).toHaveLength(3);

    const mine = await call('/api/projects/p1/conversations/c1/comments?ref=' + encodeURIComponent(A_LINE));
    expect(mine.body.comments!.map((c) => c.note).sort()).toEqual(['bad', 'on mine']);
    const theirs = await call('/api/projects/p1/conversations/c1/comments?ref=' + encodeURIComponent(B_LINE));
    expect(theirs.body.comments!.map((c) => c.note)).toEqual(['on B']);
    // B10: no `?ref=` lists the file's comments across EVERY line, each carrying
    // its line, so a teammate's comment is visible without switching lines.
    const all = await call('/api/projects/p1/conversations/c1/comments');
    expect(all.body.comments!.map((c) => [c.note, c.ref]).sort()).toEqual([
      ['bad', A_LINE],
      ['on B', B_LINE],
      ['on mine', A_LINE],
    ]);
  });

  it('a pulled comment keeps its ref; a comment without ref merges as legacy (null)', async () => {
    const { db } = await start();
    const wire = (id: string, ref?: string): NativeHubComment => ({ id, projectId: 'p1', conversationId: 'c1', memberId: 'm-b', seq: 1, note: 'n', filePath: 'index.html', elementId: id, selector: 's', label: 'l', text: '', htmlHint: '', position: { x: 0, y: 0, width: 0, height: 0 }, status: 'open', createdAt: 1, updatedAt: 1, ...(ref ? { ref } : {}) });
    expect(mergeSyncedPreviewComment(db, 'p1', 'c1', wire('w1', B_LINE))).toBe(true);
    expect(mergeSyncedPreviewComment(db, 'p1', 'c1', wire('w2'))).toBe(true);
    expect(getPreviewComment(db, 'p1', 'c1', 'w1')?.ref).toBe(B_LINE);
    expect(getPreviewComment(db, 'p1', 'c1', 'w2')?.ref ?? null).toBeNull();
    // An edit that moves the line updates it; one without `ref` keeps it.
    expect(mergeSyncedPreviewComment(db, 'p1', 'c1', { ...wire('w1', 'main'), updatedAt: 2 })).toBe(true);
    expect(getPreviewComment(db, 'p1', 'c1', 'w1')?.ref).toBe('main');
    expect(mergeSyncedPreviewComment(db, 'p1', 'c1', { ...wire('w1'), updatedAt: 3 })).toBe(true);
    expect(getPreviewComment(db, 'p1', 'c1', 'w1')?.ref).toBe('main');
  });

  it('single-user: no currentRef dep → ref is absent on create and list is unchanged', async () => {
    const { db, call, relayed } = await start();
    const made = await call('/api/projects/p1/conversations/c1/comments', { method: 'POST', body: { target, note: 'plain' } });
    expect(made.status).toBe(200);
    expect('ref' in made.body.comment!).toBe(false);
    expect('ref' in relayed[0]!).toBe(false);
    expect('ref' in previewCommentToNativeHub(relayed[0]!, 'm-a')).toBe(false);
    const listed = await call('/api/projects/p1/conversations/c1/comments');
    expect(listed.body.comments!.map((c) => c.id)).toEqual([made.body.comment!.id]);
    expect(listPreviewComments(db, 'p1', 'c1')).toHaveLength(1);
    // A body `ref` from a single-user client is stored (comments-by-ref works without GitLab too)…
    const withRef = await call('/api/projects/p1/conversations/c1/comments', { method: 'POST', body: { target: { ...target, elementId: 'z' }, note: 'ref', ref: 'main' } });
    expect(withRef.body.comment?.ref).toBe('main');
    // …and the unfiltered list still returns everything.
    expect((await call('/api/projects/p1/conversations/c1/comments')).body.comments).toHaveLength(2);
  });
});
