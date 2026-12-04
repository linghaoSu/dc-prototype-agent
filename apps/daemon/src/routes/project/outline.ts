// Project outline routes:
//
//   GET  /api/projects/:id/outline   files grouped by purpose + curation + derived facts
//   POST /api/projects/:id/outline   { ops: OutlineOp[] } — pin, archive, set, move, reorder
//
// Authorization is the capture-route policy the requirements, spec and Flow
// routes share: read for GET (Reporter included), `writeFiles` for POST (on a
// team project: anyone with an own line). Mirrored by `od project outline …`.

import type { Express, Request, Response } from 'express';
import { OutlineOpError, parseOutlineOps, type AnnotationSummaryResponse } from '@open-design/contracts';

import { projectCaptureRouteContext, type ProjectCaptureRouteAuthorityDeps } from '../spec-snapshots.js';
import { NativeWorkspaceAuthorityError } from '../../services/native-workspace-authority.js';
import { ProjectOutlineError, type ProjectOutlineContext, type ProjectOutlineService } from '../../services/project-outline/index.js';

export interface RegisterProjectOutlineRoutesDeps extends ProjectCaptureRouteAuthorityDeps {
  projectOutline: ProjectOutlineService;
  /** The requester's `/annotations/summary` (same scope), or null when it cannot be read. */
  annotationSummaryFor?: (req: Request, projectId: string) => Promise<AnnotationSummaryResponse | null>;
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
}

export function registerProjectOutlineRoutes(app: Express, ctx: RegisterProjectOutlineRoutesDeps): void {
  const { authorize, contextFor } = projectCaptureRouteContext(ctx);
  const { sendApiError } = ctx.http;

  const failure = (res: Response, error: unknown) => {
    // Outline codes (`OUTLINE_*`, contracts `OUTLINE_ERROR_CODES`) are answered in the API error shape directly.
    if (error instanceof ProjectOutlineError) return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    if (error instanceof OutlineOpError) return res.status(400).json({ error: { code: error.code, message: error.message } });
    if (error instanceof NativeWorkspaceAuthorityError) return sendApiError(res, error.status, error.code, error.message);
    const coded = error as { code?: unknown; status?: unknown; message?: unknown };
    if (typeof coded?.code === 'string' && typeof coded.status === 'number' && coded.status >= 400 && coded.status < 600) {
      return sendApiError(res, coded.status, coded.code, typeof coded.message === 'string' ? coded.message : 'request refused');
    }
    console.warn('[project-outline] request failed:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return sendApiError(res, 500, 'INTERNAL_ERROR', 'The project outline request could not be completed.');
  };

  type Project = { id: string; metadata?: Record<string, unknown> | null };
  const handle = (write: boolean, operation: (req: Request, res: Response, context: ProjectOutlineContext) => Promise<unknown>) => async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const project = ctx.projectStore.getProject(ctx.db, id) as Project | null;
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    try {
      const workspace = await authorize(req, res, id, write ? { mode: 'write', capability: 'writeFiles' } : { mode: 'read', allowNavigationQuery: true });
      if (workspace === false) return;
      if (project.metadata?.teamMirrorRevokedAt) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      await ctx.awaitGitLabCloneReady?.(req, project);
      res.setHeader('cache-control', 'private, no-store');
      const context = contextFor(req, project, workspace) as ProjectOutlineContext;
      // Page chips use exactly the requester's annotation summary (ref filter, anchor exclusion).
      if (ctx.annotationSummaryFor) context.annotationSummary = () => ctx.annotationSummaryFor!(req, id);
      return await operation(req, res, context);
    } catch (error) {
      return failure(res, error);
    }
  };

  app.get('/api/projects/:id/outline', handle(false, async (_req, res, context) => res.json(await ctx.projectOutline.show(context))));

  app.post('/api/projects/:id/outline', handle(true, async (req, res, context) => {
    const ops = parseOutlineOps(req.body ?? {});
    return res.json(await ctx.projectOutline.apply(context, ops));
  }));
}
