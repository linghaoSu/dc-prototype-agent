import type { Express, Request, Response } from 'express';
import { projectCaptureRouteContext, type ProjectCaptureRouteAuthorityDeps } from './spec-snapshots.js';
import { ProjectFlowError, type ProjectFlowService } from '../services/project-flow.js';
import { SpecSnapshotError } from '../services/spec-snapshots.js';
import { NativeWorkspaceAuthorityError } from '../services/native-workspace-authority.js';
import { renderProjectFlowViewer } from '../services/project-flow-viewer.js';

export interface RegisterProjectFlowRoutesDeps extends ProjectCaptureRouteAuthorityDeps {
  projectFlow: ProjectFlowService;
}

/** Every entry uses the existing project/creator/GitLab policy. The service
 * holds the original actor across capture and rechecks fresh authority before
 * publishing or returning bytes; neither image hashes nor authored JSON grant
 * access to a clone. */
export function registerProjectFlowRoutes(app: Express, ctx: RegisterProjectFlowRoutesDeps): void {
  const { authorize, contextFor } = projectCaptureRouteContext(ctx);
  const { sendApiError } = ctx.http;
  const failure = (res: Response, error: unknown) => {
    if (error instanceof ProjectFlowError || error instanceof NativeWorkspaceAuthorityError) {
      return sendApiError(res, error.status, error.code, error.message);
    }
    if (error instanceof SpecSnapshotError) {
      const status = { DOC_NOT_FOUND: 404, CAPTURE_UNAVAILABLE: 503, BAD_REQUEST: 400, CONFLICT: 409, FORBIDDEN: 403, HUB_UNAVAILABLE: 503 } as const;
      return sendApiError(res, status[error.code], error.code, error.message);
    }
    // Unexpected failures stay opaque to the client but must be diagnosable.
    console.warn('[project-flow] request failed:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return sendApiError(res, 400, 'BAD_REQUEST', 'The project Flow request could not be completed.');
  };
  const handle = (write: boolean, operation: (req: Request, res: Response, context: ReturnType<typeof contextFor>) => Promise<unknown>) => async (req: Request, res: Response) => {
    const id = String(req.params.id), project = ctx.projectStore.getProject(ctx.db, id);
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    try {
      const workspace = await authorize(req, res, id, write ? { mode: 'write', capability: 'writeFiles' } : { mode: 'read' });
      if (workspace === false) return;
      return await operation(req, res, contextFor(req, project, workspace));
    } catch (error) { return failure(res, error); }
  };
  app.get('/api/projects/:id/flow', handle(false, async (_req, res, context) => {
    res.setHeader('cache-control', 'private, no-store');
    return res.json(await ctx.projectFlow.status(context));
  }));
  app.get('/api/projects/:id/flow/viewer', handle(false, async (req, res, context) => {
    if (typeof req.query.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(req.query.expectedRevision)
      || req.query.locale !== undefined && (typeof req.query.locale !== 'string' || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,2}$/u.test(req.query.locale))
      || req.query.presentation !== undefined && req.query.presentation !== 'business' && req.query.presentation !== 'original') throw new ProjectFlowError('BAD_REQUEST', 400, 'Invalid Flow reader request.');
    const flow = await ctx.projectFlow.status(context);
    if (flow.revision !== req.query.expectedRevision) throw new ProjectFlowError('CONFLICT', 409, 'The project Flow changed. Reload the reader.');
    const viewer = await renderProjectFlowViewer(flow.nodes, flow.edges, flow.layout.positions, { locale: req.query.locale as string | undefined,
      semanticSummary: flow.semanticSummary, presentation: req.query.presentation as 'business' | 'original' | undefined });
    await context.assertAuthorized?.();
    if ((await ctx.projectFlow.status(context)).revision !== flow.revision) throw new ProjectFlowError('CONFLICT', 409, 'The project Flow changed. Reload the reader.');
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    return res.json({ revision: flow.revision, ...viewer });
  }));
  app.put('/api/projects/:id/flow/layout', handle(true, async (req, res, context) => res.json(await ctx.projectFlow.saveLayout(context, req.body))));
  app.post('/api/projects/:id/flow/edges', handle(true, async (req, res, context) => res.json(await ctx.projectFlow.addEdge(context, req.body))));
  app.patch('/api/projects/:id/flow/edges', handle(true, async (req, res, context) => res.json(await ctx.projectFlow.editEdge(context, req.body))));
  app.put('/api/projects/:id/flow/entry', handle(true, async (req, res, context) => res.json(await ctx.projectFlow.setEntry(context, req.body))));
  app.post('/api/projects/:id/flow/observe', handle(true, async (req, res, context) => res.json(await ctx.projectFlow.observe(context, req.body ?? {}))));
  app.post('/api/projects/:id/flow/sync', handle(true, async (req, res, context) => res.json(await ctx.projectFlow.sync(context, req.body ?? {}))));
  app.get('/api/projects/:id/flow/images/:image', handle(false, async (req, res, context) => {
    const png = await ctx.projectFlow.image(context, String(req.params.image));
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    return res.type('png').send(png);
  }));
}
