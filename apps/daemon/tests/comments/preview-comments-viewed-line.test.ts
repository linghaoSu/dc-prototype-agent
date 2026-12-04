// Comments follow the page, not the line: a reviewer looking at the Team
// version (or a teammate's line) in the read-only viewer can comment there.
// The comment is stored on the reviewer's OWN line (`ref` — they cannot write
// the line they look at) and records what they were looking at
// (`viewedRef` + `viewedVersion`). Every member reads it back, the relay and a
// pulled copy keep both fields, and `?ref=<line>` selects comments ABOUT that
// line. Resolve / reopen is collaboration: any identified member may do it;
// the agent lifecycle statuses stay with the author and the project owner.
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
const A_LINE = 'od/42-alice/main';
const B_LINE = 'od/43-bob/main';
const TEAM_VERSION = '0123456789abcdef0123456789abcdef01234567';

/** `Authorization: member:<id>` names the caller; each member's current line is their own. */
const memberOf = (authorization: string | undefined) => authorization?.startsWith('member:') ? authorization.slice('member:'.length) : undefined;

async function start() {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-comments-viewed-'));
  const db = openDatabase(tempDir, { dataDir: tempDir });
  insertProject(db, { id: 'p1', name: 'P', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
  insertConversation(db, { id: 'c1', projectId: 'p1', title: 'Chat', createdAt: 1, updatedAt: 1 });
  const relayed: PreviewComment[] = [];
  const lines: Record<string, string> = { 'm-alice': A_LINE, 'm-bob': B_LINE, 'm-reporter': 'od/44-rita/main' };
  const app = express();
  app.use(express.json());
  registerProjectCommentRoutes(app, {
    db,
    projectStore: { updateProject } as never,
    conversations: { getConversation, listPreviewComments, listProjectPreviewComments, upsertPreviewComment, getPreviewComment, updatePreviewCommentStatus, updatePreviewCommentAnchor, deletePreviewComment, reorderPreviewComment } as never,
    resolveAuthorMemberId: async (authorization: string | undefined) => memberOf(authorization),
    resolveProjectOwnerMemberId: async () => 'm-alice',
    isSharedProject: async () => true,
    onCommentCreated: (c: PreviewComment) => { relayed.push(c); return true; },
    onCommentUpdated: (c: PreviewComment) => { relayed.push(c); return true; },
    currentRefFor: (req: { headers: { authorization?: string } }) => lines[memberOf(req.headers.authorization) ?? ''] ?? null,
  } as never);
  server = http.createServer(app);
  await new Promise<void>((r) => server!.listen(0, r));
  const { port } = server.address() as { port: number };
  const call = async (route: string, init: { method?: string; body?: unknown; member?: string } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: init.method ?? 'GET',
      headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.member ? { authorization: `member:${init.member}` } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as { comment?: PreviewComment; comments?: PreviewComment[] } };
  };
  return { db, call, relayed };
}

const COMMENTS = '/api/projects/p1/conversations/c1/comments';

describe('comments made from a read-only line view', () => {
  it('stores the viewer’s own line plus the viewed line/version and returns it to other members', async () => {
    const { db, call, relayed } = await start();
    // Bob reviews the Team version; the client even (wrongly) claims the team line as `ref`.
    const made = await call(COMMENTS, { method: 'POST', member: 'm-bob', body: { target, note: 'Hero too tall', ref: 'main', viewedRef: 'main', viewedVersion: TEAM_VERSION } });
    expect(made.status).toBe(200);
    expect(made.body.comment).toMatchObject({ ref: B_LINE, viewedRef: 'main', viewedVersion: TEAM_VERSION, authorMemberId: 'm-bob' });
    expect(getPreviewComment(db, 'p1', 'c1', made.body.comment!.id)).toMatchObject({ ref: B_LINE, viewedRef: 'main', viewedVersion: TEAM_VERSION });

    // Alice (another member) sees it with every field.
    const seen = await call(COMMENTS, { member: 'm-alice' });
    expect(seen.body.comments).toHaveLength(1);
    expect(seen.body.comments![0]).toMatchObject({ note: 'Hero too tall', ref: B_LINE, viewedRef: 'main', viewedVersion: TEAM_VERSION });

    // The relay carries both fields; a pulled copy keeps them.
    expect(previewCommentToNativeHub(relayed[0]!, 'm-bob')).toMatchObject({ ref: B_LINE, viewedRef: 'main', viewedVersion: TEAM_VERSION });
    const wire: NativeHubComment = { ...previewCommentToNativeHub(relayed[0]!, 'm-bob'), id: 'pulled', seq: 9 };
    expect(mergeSyncedPreviewComment(db, 'p1', 'c1', wire)).toBe(true);
    expect(getPreviewComment(db, 'p1', 'c1', 'pulled')).toMatchObject({ ref: B_LINE, viewedRef: 'main', viewedVersion: TEAM_VERSION });
  });

  it('?ref=<line> lists the comments ABOUT that line (viewed line, else the line it was left on)', async () => {
    const { call } = await start();
    await call(COMMENTS, { method: 'POST', member: 'm-bob', body: { target, note: 'on team', viewedRef: 'main', viewedVersion: TEAM_VERSION } });
    await call(COMMENTS, { method: 'POST', member: 'm-bob', body: { target: { ...target, elementId: 'b' }, note: 'on alice', viewedRef: A_LINE } });
    await call(COMMENTS, { method: 'POST', member: 'm-alice', body: { target: { ...target, elementId: 'a' }, note: 'alice own' } });
    const about = async (ref: string) => (await call(`${COMMENTS}?ref=${encodeURIComponent(ref)}`, { member: 'm-alice' })).body.comments!.map((c) => c.note).sort();
    expect(await about('main')).toEqual(['on team']);
    expect(await about(A_LINE)).toEqual(['alice own', 'on alice']);
    expect(await about(B_LINE)).toEqual([]);
  });

  it('an edit keeps the viewed line and version', async () => {
    const { call } = await start();
    const made = await call(COMMENTS, { method: 'POST', member: 'm-bob', body: { target, note: 'v1', viewedRef: 'main', viewedVersion: TEAM_VERSION } });
    const edited = await call(COMMENTS, { method: 'POST', member: 'm-bob', body: { id: made.body.comment!.id, target, note: 'v2' } });
    expect(edited.body.comment).toMatchObject({ note: 'v2', ref: B_LINE, viewedRef: 'main', viewedVersion: TEAM_VERSION });
  });

  it('rejects malformed viewed fields instead of storing them', async () => {
    const { call } = await start();
    const made = await call(COMMENTS, { method: 'POST', member: 'm-bob', body: { target, note: 'x', viewedRef: '../etc', viewedVersion: 'not a version!' } });
    expect(made.status).toBe(200);
    expect(made.body.comment?.ref).toBe(B_LINE);
    expect('viewedRef' in made.body.comment!).toBe(false);
    expect('viewedVersion' in made.body.comment!).toBe(false);
  });

  it('any identified member may resolve and reopen; agent statuses stay author/owner-only', async () => {
    const { call } = await start();
    const made = await call(COMMENTS, { method: 'POST', member: 'm-bob', body: { target, note: 'review me', viewedRef: 'main' } });
    const item = `${COMMENTS}/${made.body.comment!.id}`;
    // A Reporter-level reviewer (no write access to any line) resolves and reopens.
    expect((await call(item, { method: 'PATCH', member: 'm-reporter', body: { status: 'resolved' } })).body.comment?.status).toBe('resolved');
    expect((await call(item, { method: 'PATCH', member: 'm-reporter', body: { status: 'open' } })).body.comment?.status).toBe('open');
    expect((await call(item, { method: 'PATCH', member: 'm-reporter', body: { status: 'applying' } })).status).toBe(403);
    // Without a caller identity even resolve stays closed.
    expect((await call(item, { method: 'PATCH', body: { status: 'resolved' } })).status).toBe(403);
    // And the reporter can leave their own comment on the team version.
    const own = await call(COMMENTS, { method: 'POST', member: 'm-reporter', body: { target: { ...target, elementId: 'r' }, note: 'from reporter', viewedRef: 'main' } });
    expect(own.body.comment).toMatchObject({ ref: 'od/44-rita/main', viewedRef: 'main' });
  });
});
