// The annotation lifecycle's run seams, wired the way `server/compose-runs.ts`
// wires them: `internalRunCreation.start` records the sends (no bypass), a
// stale browser tab's PATCH is refused while the run works, and the run
// service's terminal hook settles the annotations — with nobody's tab open.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { PreviewComment } from '@open-design/contracts';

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
import { registerProjectCommentRoutes } from '../../src/routes/project/comments.js';
import { createAnnotationLifecycleService, type AnnotationRunLike } from '../../src/services/annotations/lifecycle.js';
import { createInternalRunCreationService } from '../../src/services/internal-run-service.js';
import type { RunActor } from '../../src/auth/principal.js';

let server: http.Server | null = null;
let tempDir: string | null = null;
afterEach(async () => {
  if (server) { const s = server; server = null; await new Promise<void>((r) => s.close(() => r())); }
  closeDatabase();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

type FakeRun = AnnotationRunLike & { status: string; actor?: RunActor | null; actorUserId?: string | null };

describe('annotation lifecycle run wiring', () => {
  it('start hook records the send, a stale-tab PATCH gets 409, the terminal hook settles 待复核', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-annotation-wiring-'));
    const db = openDatabase(tempDir, { dataDir: tempDir });
    insertProject(db, { id: 'p1', name: 'P', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
    insertConversation(db, { id: 'c1', projectId: 'p1', title: 'Chat', createdAt: 1, updatedAt: 1 });
    const a = upsertPreviewComment(db, 'p1', 'c1', { target: { filePath: 'index.html', elementId: 'h', selector: '#h', label: 'h1', text: 'Hi', htmlHint: '', position: { x: 0, y: 0, width: 1, height: 1 } }, note: 'smaller' })!;

    const runs = new Map<string, FakeRun>();
    const lifecycle = createAnnotationLifecycleService({
      db,
      getRun: (id) => runs.get(id) ?? null,
      isTerminal: (status) => ['succeeded', 'failed', 'canceled'].includes(status),
      sweepIntervalMs: 0,
    });
    // The run registry's terminal hook, as compose-runs wires it.
    const onTerminal = (run: FakeRun, status: string) => lifecycle.settleRun({ ...run, status });
    const internal = createInternalRunCreationService<Record<string, unknown>, FakeRun & { id: string; status: string }>({
      runs: {
        createOrReuse: () => { throw new Error('unused'); },
        prepareRestart: (run) => run,
        get: (id) => runs.get(id) ?? null,
        drop: () => undefined,
        start: (run, starter) => { runs.set(run.id, run); void starter(); return run; },
        isTerminal: (status) => ['succeeded', 'failed', 'canceled'].includes(status),
      },
      claimAssistantMessage: () => ({ ok: true }),
      analyticsLifecycle: { install: () => undefined },
      recordRunAnnotations: (run, body, actor) => lifecycle.recordRunStart(run, body, actor),
    });

    const app = express();
    app.use(express.json());
    registerProjectCommentRoutes(app, {
      db,
      projectStore: { updateProject } as never,
      conversations: { getConversation, listPreviewComments, listProjectPreviewComments, upsertPreviewComment, getPreviewComment, updatePreviewCommentStatus, updatePreviewCommentAnchor, deletePreviewComment, reorderPreviewComment } as never,
    } as never);
    server = http.createServer(app);
    await new Promise<void>((r) => server!.listen(0, r));
    const { port } = server.address() as { port: number };
    const status = () => (getPreviewComment(db, 'p1', 'c1', a.id) as PreviewComment).status;

    // 1. The run starts through the choke point carrying the annotation.
    const run: FakeRun = { id: 'run-1', projectId: 'p1', conversationId: 'c1', assistantMessageId: 'am-1', status: 'running' };
    internal.start(run, { body: { userMessageId: 'um-1', commentAttachments: [{ id: a.id, source: 'saved-comment' }] }, requestAnalyticsContext: null } as never, async () => undefined, null);
    expect(run.annotationIds).toEqual([a.id]);
    expect(status()).toBe('applying');

    // 2. A stale tab tries to close it while the agent works: refused.
    const patch = await fetch(`http://127.0.0.1:${port}/api/projects/p1/conversations/c1/comments/${a.id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'resolved' }),
    });
    expect(patch.status).toBe(409);
    expect(status()).toBe('applying');

    // 3. The run ends (tab closed, nobody watching): the terminal hook settles it.
    run.status = 'succeeded';
    run.historyVersionId = 'b'.repeat(40);
    run.historyParentVersionId = 'a'.repeat(40);
    onTerminal(run, 'succeeded');
    expect(status()).toBe('needs_review');
    const sends = db.prepare(`SELECT run_id AS runId, user_message_id AS um, outcome, version_id AS v FROM preview_comment_sends WHERE comment_id = ?`).all(a.id);
    expect(sends).toEqual([{ runId: 'run-1', um: 'um-1', outcome: 'needs_review', v: 'b'.repeat(40) }]);
  });
});
