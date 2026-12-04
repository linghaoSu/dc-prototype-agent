// Annotation lifecycle routes: the project-scoped annotation list (filters),
// one annotation with its back-links, the per-page counts, verify / reopen
// permissions (author / Developer / Reporter / non-member), and the comment
// PATCH refusing daemon-owned statuses.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { AnnotationDetail, AnnotationSummaryResponse, PreviewComment } from '@open-design/contracts';

import {
  closeDatabase,
  deletePreviewComment,
  getConversation,
  getPreviewComment,
  insertConversation,
  insertProject,
  listPreviewComments,
  listProjectPreviewComments,
  openDatabase,
  reorderPreviewComment,
  updatePreviewCommentAnchor,
  updatePreviewCommentStatus,
  updateProject,
  upsertPreviewComment,
} from '../../src/db.js';
import { registerProjectCommentRoutes, type AnnotationSummaryForRequest } from '../../src/routes/project/comments.js';
import { applyRunAnnotationOutcome, recordRunAnnotationSends } from '../../src/services/annotations/lifecycle.js';

let server: http.Server | null = null;
let tempDir: string | null = null;
afterEach(async () => {
  if (server) { const s = server; server = null; await new Promise<void>((r) => s.close(() => r())); }
  closeDatabase();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

const V1 = 'a'.repeat(40);
const V2 = 'b'.repeat(40);
const target = (id: string, filePath = 'pages/list.html') => ({ filePath, elementId: id, selector: `#${id}`, label: 'h1', text: 'Hero', htmlHint: '<h1>', position: { x: 0, y: 0, width: 10, height: 10 } });
/** `Authorization: member:<id>` names the caller. Developers: m-olga, m-dev. Reporter: m-rita. */
const memberOf = (authorization: string | undefined) => authorization?.startsWith('member:') ? authorization.slice('member:'.length) : undefined;
const DEVELOPERS = new Set(['m-olga', 'm-dev']);
const MEMBERS = new Set(['m-olga', 'm-dev', 'm-rita']);

async function start() {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-annotation-routes-'));
  const db = openDatabase(tempDir, { dataDir: tempDir });
  insertProject(db, { id: 'p1', name: 'P', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
  insertConversation(db, { id: 'c1', projectId: 'p1', title: 'Chat', createdAt: 1, updatedAt: 1 });
  const relayed: PreviewComment[] = [];
  const app = express();
  app.use(express.json());
  const annotationSummaryReader: { current: AnnotationSummaryForRequest | null } = { current: null };
  // What the project outline receives: the reader the comment routes hand out.
  app.get('/probe/outline-annotations/:id', async (req, res) => res.json(await annotationSummaryReader.current!(req, req.params.id)));
  registerProjectCommentRoutes(app, {
    db,
    annotationSummaryReader,
    projectStore: { updateProject } as never,
    conversations: { getConversation, listPreviewComments, listProjectPreviewComments, upsertPreviewComment, getPreviewComment, updatePreviewCommentStatus, updatePreviewCommentAnchor, deletePreviewComment, reorderPreviewComment } as never,
    resolveAuthorMemberId: async (authorization: string | undefined) => {
      const member = memberOf(authorization);
      return member && MEMBERS.has(member) ? member : undefined;
    },
    resolveProjectOwnerMemberId: async () => 'm-olga',
    isSharedProject: async () => true,
    onCommentCreated: (c: PreviewComment) => { relayed.push(c); return true; },
    onCommentUpdated: (c: PreviewComment) => { relayed.push(c); return true; },
    mayReviewOthersAnnotations: async (req: { headers: { authorization?: string } }) => DEVELOPERS.has(memberOf(req.headers.authorization) ?? ''),
    callerDisplayName: (req: { headers: { authorization?: string } }) => memberOf(req.headers.authorization) ?? null,
    authorizeProjectRequest: async (req: { headers: { authorization?: string } }, res: { status: (n: number) => { json: (b: unknown) => void } }) => {
      if (MEMBERS.has(memberOf(req.headers.authorization) ?? '')) return true;
      res.status(403).json({ error: 'not a member' });
      return false;
    },
  } as never);
  server = http.createServer(app);
  await new Promise<void>((r) => server!.listen(0, r));
  const { port } = server.address() as { port: number };
  const call = async <T = Record<string, any>>(route: string, init: { method?: string; body?: unknown; member?: string } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: init.method ?? 'GET',
      headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.member ? { authorization: `member:${init.member}` } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const make = async (member: string, id: string, file?: string) => (await call<{ comment: PreviewComment }>('/api/projects/p1/conversations/c1/comments', { method: 'POST', member, body: { target: target(id, file), note: `note ${id}` } })).body.comment;
  /** Owner sends the annotations to the agent; the run produces V2 on top of V1. */
  const sendAndFix = (ids: string[], runId = 'run-1') => {
    const run = { id: runId, projectId: 'p1', conversationId: 'c1', assistantMessageId: `am-${runId}` };
    recordRunAnnotationSends(db, { run, body: { userMessageId: 'um-1', commentAttachments: ids.map((id) => ({ id, source: 'saved-comment' })) }, actor: { hubUserId: 'u-olga', displayName: 'Olga' }, lineRef: 'od/42-olga/main' });
    applyRunAnnotationOutcome(db, { ...run, status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1, historyChanges: [{ path: 'pages/list.html', status: 'M' }] });
  };
  return { db, call, make, sendAndFix, relayed };
}

describe('project annotation routes', () => {
  it('lists annotations across pages with lifecycle filters, mine, run and version', async () => {
    const { call, make, sendAndFix } = await start();
    const a = await make('m-rita', 'a');
    const b = await make('m-rita', 'b', 'pages/detail.html');
    await make('m-dev', 'c');
    sendAndFix([a.id]);
    const ids = async (query: string, member = 'm-dev') => (await call<{ annotations: PreviewComment[] }>(`/api/projects/p1/annotations${query}`, { member })).body.annotations.map((x) => x.note).sort();
    expect(await ids('')).toEqual(['note a', 'note b', 'note c']);
    expect(await ids('?status=needs_review')).toEqual(['note a']);
    expect(await ids('?status=open')).toEqual(['note b', 'note c']);
    expect(await ids('?file=pages/detail.html')).toEqual(['note b']);
    expect(await ids('?mine=1', 'm-rita')).toEqual(['note a', 'note b']);
    expect(await ids('?runId=run-1')).toEqual(['note a']);
    expect(await ids(`?versionId=${V2}`)).toEqual(['note a']);
    expect((await call('/api/projects/p1/annotations?status=bogus', { member: 'm-dev' })).status).toBe(400);
    // A non-member reads nothing.
    expect((await call('/api/projects/p1/annotations', { member: 'm-stranger' })).status).toBe(403);
    // The panel list carries the lifecycle too.
    const listed = (await call<{ comments: PreviewComment[] }>('/api/projects/p1/conversations/c1/comments', { member: 'm-dev' })).body.comments.find((x) => x.id === a.id)!;
    expect(listed.lifecycle).toMatchObject({ sendCount: 1, runIds: ['run-1'], resolution: { versionId: V2, baseVersionId: V1 } });
    void b;
  });

  it('returns one annotation with every send and its history, and per-page counts in one call', async () => {
    const { call, make, sendAndFix } = await start();
    const a = await make('m-rita', 'a');
    sendAndFix([a.id], 'run-1');
    sendAndFix([a.id], 'run-2');
    const detail = await call<AnnotationDetail>(`/api/projects/p1/annotations/${a.id}`, { member: 'm-rita' });
    expect(detail.status).toBe(200);
    expect(detail.body.sends.map((s) => s.runId)).toEqual(['run-2', 'run-1']);
    expect(detail.body.sends[0]).toMatchObject({ conversationId: 'c1', userMessageId: 'um-1', assistantMessageId: 'am-run-2', startedBy: { userId: 'u-olga', name: 'Olga' }, outcome: 'needs_review', relatedFiles: ['pages/list.html'], pageChanged: true });
    expect(detail.body.resolution).toMatchObject({ runId: 'run-2', versionId: V2, baseVersionId: V1 });
    expect((await call(`/api/projects/p1/annotations/nope`, { member: 'm-rita' })).status).toBe(404);
    const summary = await call<AnnotationSummaryResponse>('/api/projects/p1/annotations/summary', { member: 'm-rita' });
    expect(summary.body.totals).toMatchObject({ needsReview: 1, open: 0 });
  });

  it('verify / reopen: author or Developer+; a Reporter only their own; a non-member never', async () => {
    const { call, make, sendAndFix, relayed } = await start();
    const ritas = await make('m-rita', 'r');
    const devs = await make('m-dev', 'd');
    sendAndFix([ritas.id, devs.id]);
    const verify = (id: string, member?: string) => call<{ annotation: PreviewComment }>(`/api/projects/p1/annotations/${id}/verify`, { method: 'POST', ...(member ? { member } : {}), body: {} });
    const reopen = (id: string, member: string, note?: string) => call<{ annotation: PreviewComment }>(`/api/projects/p1/annotations/${id}/reopen`, { method: 'POST', member, body: note ? { note } : {} });

    // A Reporter cannot review a Developer's annotation…
    expect((await verify(devs.id, 'm-rita')).status).toBe(403);
    // …but may verify their own.
    const own = await verify(ritas.id, 'm-rita');
    expect(own.status).toBe(200);
    expect(own.body.annotation.status).toBe('verified');
    // A Developer may reopen someone else's, with a note in the history.
    const back = await reopen(ritas.id, 'm-dev', 'header still clipped');
    expect(back.body.annotation.status).toBe('reopened');
    const history = (await call<AnnotationDetail>(`/api/projects/p1/annotations/${ritas.id}`, { member: 'm-rita' })).body.history;
    expect(history.map((h) => h.kind)).toEqual(['sent', 'needs_review', 'verified', 'reopened']);
    expect(history.at(-1)).toMatchObject({ actor: { memberId: 'm-dev', name: 'm-dev' }, note: 'header still clipped' });
    // Not a member at all.
    expect((await verify(devs.id, 'm-stranger')).status).toBe(403);
    // An invalid transition.
    expect((await reopen(devs.id, 'm-dev')).status).toBe(200);
    expect((await reopen(devs.id, 'm-dev')).status).toBe(409);
    // Verify / reopen propagate to the team relay.
    expect(relayed.filter((c) => c.id === ritas.id).map((c) => c.status)).toEqual(['open', 'verified', 'reopened']);
  });

  it('the comment PATCH refuses daemon-owned statuses and records resolve in the history', async () => {
    const { call, make } = await start();
    const a = await make('m-rita', 'a');
    const item = `/api/projects/p1/conversations/c1/comments/${a.id}`;
    for (const status of ['applying', 'needs_review', 'failed', 'attached']) {
      expect((await call(item, { method: 'PATCH', member: 'm-rita', body: { status } })).status).toBe(409);
    }
    expect((await call(item, { method: 'PATCH', member: 'm-rita', body: { status: 'verified' } })).status).toBe(400);
    expect((await call(item, { method: 'PATCH', member: 'm-dev', body: { status: 'resolved' } })).status).toBe(200);
    const history = (await call<AnnotationDetail>(`/api/projects/p1/annotations/${a.id}`, { member: 'm-rita' })).body.history;
    expect(history).toEqual([expect.objectContaining({ kind: 'resolved', fromStatus: 'open', toStatus: 'resolved', actor: expect.objectContaining({ name: 'm-dev' }) })]);
  });

  it('the legacy PATCH follows the review rules: Reporter only their own, nothing while the agent works', async () => {
    const { db, call, make } = await start();
    const devs = await make('m-dev', 'd');
    const ritas = await make('m-rita', 'r');
    const item = (id: string) => `/api/projects/p1/conversations/c1/comments/${id}`;
    // A Reporter cannot close someone else's annotation…
    expect((await call(item(devs.id), { method: 'PATCH', member: 'm-rita', body: { status: 'resolved' } })).status).toBe(403);
    // …but may close their own; reopening it is a history entry too.
    expect((await call(item(ritas.id), { method: 'PATCH', member: 'm-rita', body: { status: 'resolved' } })).status).toBe(200);
    expect((await call(item(ritas.id), { method: 'PATCH', member: 'm-rita', body: { status: 'open' } })).status).toBe(200);
    expect((await call(item(ritas.id), { method: 'PATCH', member: 'm-rita', body: { status: 'open' } })).status).toBe(409);
    // A stale tab cannot close an annotation while its run works…
    const run = { id: 'run-x', projectId: 'p1', conversationId: 'c1', assistantMessageId: 'am-x' };
    recordRunAnnotationSends(db, { run, body: { commentAttachments: [{ id: devs.id, source: 'saved-comment' }] }, actor: null, lineRef: null });
    const stale = await call<{ error: string }>(item(devs.id), { method: 'PATCH', member: 'm-dev', body: { status: 'resolved' } });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('ANNOTATION_IN_FLIGHT');
    // …so the run end still reaches 待复核.
    applyRunAnnotationOutcome(db, { ...run, status: 'succeeded', historyVersionId: V2, historyParentVersionId: V1 });
    const detail = await call<AnnotationDetail>(`/api/projects/p1/annotations/${devs.id}`, { member: 'm-dev' });
    expect(detail.body.annotation.status).toBe('needs_review');
    expect((await call<AnnotationDetail>(`/api/projects/p1/annotations/${ritas.id}`, { member: 'm-rita' })).body.history.map((h) => h.kind)).toEqual(['resolved', 'opened']);
  });

  it('the project-wide list shows exactly what the per-conversation lists showed, and pages', async () => {
    const { db, call, make } = await start();
    await make('m-dev', 'a');
    await make('m-dev', 'b');
    // A second chat of the same (non-team) project: its comments were readable through its own route.
    insertConversation(db, { id: 'c2', projectId: 'p1', title: 'Other chat', createdAt: 2, updatedAt: 2 });
    upsertPreviewComment(db, 'p1', 'c2', { target: target('c2x'), note: 'note in c2' });
    // The reserved Team comment-anchor conversation is not routable: its rows never showed.
    insertConversation(db, { id: 'comment-anchor-p1', projectId: 'p1', title: null, createdAt: 3, updatedAt: 3 });
    const hidden = upsertPreviewComment(db, 'p1', 'comment-anchor-p1', { target: target('h'), note: 'anchor row' })!;
    const union = [
      ...(await call<{ comments: PreviewComment[] }>('/api/projects/p1/conversations/c1/comments', { member: 'm-dev' })).body.comments,
      ...(await call<{ comments: PreviewComment[] }>('/api/projects/p1/conversations/c2/comments', { member: 'm-dev' })).body.comments,
    ].map((c) => c.id).sort();
    const listed = (await call<{ annotations: PreviewComment[] }>('/api/projects/p1/annotations', { member: 'm-dev' })).body.annotations.map((c) => c.id).sort();
    expect(listed).toEqual(union);
    expect(listed).not.toContain(hidden.id);
    expect((await call(`/api/projects/p1/annotations/${hidden.id}`, { member: 'm-dev' })).status).toBe(404);
    expect((await call<AnnotationSummaryResponse>('/api/projects/p1/annotations/summary', { member: 'm-dev' })).body.totals.open).toBe(3);
    // The project outline's chips read the same scope: the anchor conversation's row is not counted there either.
    for (const member of ['m-dev', 'm-rita']) {
      const route = (await call<AnnotationSummaryResponse>('/api/projects/p1/annotations/summary', { member })).body;
      expect((await call<AnnotationSummaryResponse>('/probe/outline-annotations/p1', { member })).body).toEqual(route);
    }
    // Paging.
    const first = await call<{ annotations: PreviewComment[]; nextCursor: string | null }>('/api/projects/p1/annotations?limit=2', { member: 'm-dev' });
    expect(first.body.annotations).toHaveLength(2);
    expect(first.body.nextCursor).toBe('2');
    const second = await call<{ annotations: PreviewComment[]; nextCursor: string | null }>(`/api/projects/p1/annotations?limit=2&cursor=${first.body.nextCursor}`, { member: 'm-dev' });
    expect(second.body.annotations).toHaveLength(1);
    expect(second.body.nextCursor).toBeNull();
  });
});
