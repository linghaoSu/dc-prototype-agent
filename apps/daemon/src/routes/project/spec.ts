// H4 — requirement spec routes (slice A, read side + the two manual edits):
//
//   GET    /api/projects/:id/spec                    the spec (or ?section= / ?screen= subset)
//   GET    /api/projects/:id/spec/outdated           which sections a page/Flow change made stale
//   GET    /api/projects/:id/spec/html               the document as the JSON renders today
//   DELETE /api/projects/:id/spec/screens/:screenId  drop a retired screen (an `edit` version)
//   PATCH  /api/projects/:id/spec/questions/:qid     close/answer a question by hand (an `edit` version)
//   POST   /api/projects/:id/spec/update             start a generation run (slice B: full / sections / migration)
//
// Authorization is the capture-route policy shared with Flow and snapshots
// (project/creator/GitLab write policy, actor-bound context rechecked before
// every write); a quarantined team mirror is 404 on every entry, and reads on
// a GitLab-backed project wait for the requester's clone. Mirrored by
// `od doc spec show|outdated|remove-screen|question`.

import type { Express, Request, Response } from 'express';
import { readAnalyticsContext, type AnalyticsContext } from '../../analytics.js';
import type { ProjectSpecQuestionPatchRequest, ProjectSpecUpdateRequest, ProjectSpecUpdateResponse } from '@open-design/contracts';

import { projectCaptureRouteContext, type ProjectCaptureRouteAuthorityDeps } from '../spec-snapshots.js';
import { NativeWorkspaceAuthorityError } from '../../services/native-workspace-authority.js';
import { ProjectSpecError, type PreparedSpecUpdate, type ProjectSpecContext, type ProjectSpecService } from '../../services/project-spec/index.js';
import { ProjectFlowError } from '../../services/project-flow.js';
import { SpecSnapshotError } from '../../services/spec-snapshots.js';

export interface StartProjectSpecRunInput {
  agentId: string | null;
  model: string | null;
  conversationId: string | null;
  /** Re-issue the request of this ended document run (the daemon derives the body from `run.specRequest`). */
  retryOfRunId: string | null;
  /**
   * Composes the request once the agent (so the execution profile) is known
   * and the lock has been checked; it records nothing before the busy check.
   */
  prepare: (executionProfile: 'filesystem' | 'text_artifact', isRunActive: (runId: string) => boolean) => Promise<PreparedSpecUpdate>;
}

export interface RegisterProjectSpecRoutesDeps extends ProjectCaptureRouteAuthorityDeps {
  projectSpec: ProjectSpecService;
  /** F14c: wait (bounded) for the requester's clone before reading, like the sibling file routes. */
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
  /** Creates the Run in the conversation, takes `od-spec/draft.lock` and starts it through the one choke point (server.ts). */
  startProjectSpecRun?: (context: ProjectSpecContext & { analytics: AnalyticsContext | null }, input: StartProjectSpecRunInput) => Promise<ProjectSpecUpdateResponse>;
}

const SCREEN_ID_RE = /^screen\.[a-z0-9][a-z0-9-]{0,80}$/;
const QUESTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SECTION_ID_RE = /^[a-z][A-Za-z0-9.-]{1,120}$/;

export function registerProjectSpecRoutes(app: Express, ctx: RegisterProjectSpecRoutesDeps): void {
  const { authorize, contextFor } = projectCaptureRouteContext(ctx);
  const { sendApiError } = ctx.http;

  const failure = (res: Response, error: unknown) => {
    if (error instanceof ProjectSpecError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message }, ...error.extra });
      return;
    }
    const coded = error as { code?: unknown; status?: unknown; message?: unknown };
    if (typeof coded?.code === 'string' && typeof coded.status === 'number' && coded.status >= 400 && coded.status < 500) {
      const details = (error as { details?: unknown }).details;
      return sendApiError(res, coded.status, coded.code, typeof coded.message === 'string' ? coded.message : 'request refused', details && typeof details === 'object' ? { details: details as Record<string, unknown> } : {});
    }
    if (error instanceof ProjectFlowError || error instanceof NativeWorkspaceAuthorityError) {
      return sendApiError(res, error.status, error.code, error.message);
    }
    if (error instanceof SpecSnapshotError) {
      const status = { DOC_NOT_FOUND: 404, CAPTURE_UNAVAILABLE: 503, BAD_REQUEST: 400, CONFLICT: 409, FORBIDDEN: 403, HUB_UNAVAILABLE: 503 } as const;
      return sendApiError(res, status[error.code], error.code, error.message);
    }
    console.warn('[project-spec] request failed:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return sendApiError(res, 500, 'INTERNAL_ERROR', 'The requirement spec request could not be completed.');
  };

  const handle = (write: boolean, operation: (req: Request, res: Response, context: ProjectSpecContext) => Promise<unknown>) => async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const project = ctx.projectStore.getProject(ctx.db, id) as { id: string; metadata?: Record<string, unknown> | null } | null;
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    try {
      const workspace = await authorize(req, res, id, write ? { mode: 'write', capability: 'writeFiles' } : { mode: 'read', allowNavigationQuery: true });
      if (workspace === false) return;
      if (project.metadata?.teamMirrorRevokedAt) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      await ctx.awaitGitLabCloneReady?.(req, project);
      res.setHeader('cache-control', 'private, no-store');
      return await operation(req, res, contextFor(req, project, workspace));
    } catch (error) {
      return failure(res, error);
    }
  };

  app.get('/api/projects/:id/spec', handle(false, async (req, res, context) => {
    const section = typeof req.query.section === 'string' ? req.query.section : null;
    const screen = typeof req.query.screen === 'string' ? req.query.screen : null;
    if (section && !SECTION_ID_RE.test(section)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid section id');
    if (screen && !SCREEN_ID_RE.test(screen)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid screen id');
    return res.json(await ctx.projectSpec.read(context, { section, screen }));
  }));

  app.get('/api/projects/:id/spec/outdated', handle(false, async (req, res, context) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    return res.json(await ctx.projectSpec.outdated(context, { refresh }));
  }));

  app.get('/api/projects/:id/spec/html', handle(false, async (req, res, context) => {
    // The document's relative URLs are written for docs/project.spec.html; the
    // served copy points them at that directory through the raw file route.
    const baseHref = `/api/projects/${encodeURIComponent(String(req.params.id))}/raw/docs/`;
    const html = await ctx.projectSpec.html(context, { baseHref });
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-src 'self'");
    return res.type('html').send(html);
  }));

  app.delete('/api/projects/:id/spec/screens/:screenId', handle(true, async (req, res, context) => {
    const screenId = String(req.params.screenId ?? '');
    if (!SCREEN_ID_RE.test(screenId)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid screen id');
    return res.json(await ctx.projectSpec.removeScreen(context, screenId));
  }));

  app.post('/api/projects/:id/spec/update', handle(true, async (req, res, context) => {
    if (!ctx.startProjectSpecRun) return sendApiError(res, 503, 'UPSTREAM_UNAVAILABLE', 'requirement-spec runs are not available on this daemon');
    const body = (req.body ?? {}) as Partial<ProjectSpecUpdateRequest>;
    if (body.retryOfRunId === undefined && body.mode !== 'full' && body.mode !== 'sections') return sendApiError(res, 400, 'BAD_REQUEST', 'mode must be full or sections');
    if (body.sectionIds !== undefined && (!Array.isArray(body.sectionIds) || body.sectionIds.some((id) => typeof id !== 'string' || !SECTION_ID_RE.test(id)))) return sendApiError(res, 400, 'BAD_REQUEST', 'sectionIds must be a list of section ids');
    if (body.agentId !== undefined && (typeof body.agentId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(body.agentId))) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid agentId');
    if (body.model !== undefined && body.model !== null && (typeof body.model !== 'string' || body.model.length > 128)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid model');
    if (body.conversationId !== undefined && (typeof body.conversationId !== 'string' || body.conversationId.length === 0 || body.conversationId.length > 128)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid conversationId');
    if (body.retryOfRunId !== undefined && (typeof body.retryOfRunId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(body.retryOfRunId))) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid retryOfRunId');
    if (!context.actor && process.env.OD_MULTI_USER === '1') return sendApiError(res, 401, 'UNAUTHORIZED', 'a signed-in user is required to start a run');
    const conversationId = body.conversationId ?? null;
    // A user-initiated HTTP request: the run is attributed to the requester.
    const response = await ctx.startProjectSpecRun({ ...context, analytics: readAnalyticsContext(req) }, {
      agentId: body.agentId ?? null,
      model: body.model ?? null,
      conversationId,
      retryOfRunId: body.retryOfRunId ?? null,
      prepare: (executionProfile, isRunActive) => ctx.projectSpec.prepareUpdate(context, body as ProjectSpecUpdateRequest, { conversationId, executionProfile, isRunActive }),
    });
    return res.status(202).json(response);
  }));

  app.patch('/api/projects/:id/spec/questions/:qid', handle(true, async (req, res, context) => {
    const qid = String(req.params.qid ?? '');
    if (!QUESTION_ID_RE.test(qid)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid question id');
    const body = (req.body ?? {}) as Partial<ProjectSpecQuestionPatchRequest>;
    if (body.status !== 'open' && body.status !== 'answered' && body.status !== 'dropped') return sendApiError(res, 400, 'BAD_REQUEST', 'status must be open, answered or dropped');
    if (body.answer !== undefined && typeof body.answer !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'answer must be a string');
    return res.json(await ctx.projectSpec.patchQuestion(context, qid, { status: body.status, ...(body.answer !== undefined ? { answer: body.answer } : {}) }));
  }));
}
