import type { Express, Request, Response } from 'express';
import type { RouteDeps } from '../../server-context.js';
import { projectCaptureRouteContext, type ProjectCaptureRouteAuthorityDeps } from '../spec-snapshots.js';
import type { DevHandoffContext, DevHandoffService } from '../../services/dev-handoff/index.js';
import { NativeWorkspaceAuthorityError } from '../../services/native-workspace-authority.js';

export interface RegisterDevHandoffRoutesDeps extends ProjectCaptureRouteAuthorityDeps, RouteDeps<'db' | 'http' | 'projectStore'> {
  devHandoff: DevHandoffService;
  /** F14c: wait (bounded) for the requester's clone before reading, like the sibling file routes. */
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
}

/**
 * H6 — developer handoff.
 *
 *   GET /api/projects/:id/components   what the whole project uses (lib/name/tag/preview page, per page)
 *   GET /api/projects/:id/dev-handoff  the one-read bundle (pages + conformance + screenshots, components, tokens, spec)
 *
 * Mirrored by `od handoff bundle`, MCP `get_component_map` / `get_handoff`,
 * and the "开发交付包" export. Read-only; authorization is the capture-route
 * policy (browser headers or a run's tool bearer), as for the spec routes.
 */
export function registerDevHandoffRoutes(app: Express, ctx: RegisterDevHandoffRoutesDeps): void {
  const { authorize, contextFor } = projectCaptureRouteContext(ctx);
  const { sendApiError } = ctx.http;

  // Same mapping as the spec routes: a refusal keeps its status and code
  // (authority errors, coded 4xx from the file layer); only the unexpected
  // becomes a 500.
  const failure = (res: Response, error: unknown) => {
    const coded = error as { code?: unknown; status?: unknown; message?: unknown };
    if (typeof coded?.code === 'string' && typeof coded.status === 'number' && coded.status >= 400 && coded.status < 500) {
      return sendApiError(res, coded.status, coded.code, typeof coded.message === 'string' ? coded.message : 'request refused');
    }
    if (error instanceof NativeWorkspaceAuthorityError) return sendApiError(res, error.status, error.code, error.message);
    console.warn('[dev-handoff] request failed:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return sendApiError(res, 500, 'INTERNAL_ERROR', 'The handoff could not be assembled.');
  };

  const handle = (operation: (req: Request, res: Response, context: DevHandoffContext) => Promise<unknown>) => async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const project = ctx.projectStore.getProject(ctx.db, id) as { id: string; metadata?: Record<string, unknown> | null } | null;
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    try {
      const workspace = await authorize(req, res, id, { mode: 'read', allowNavigationQuery: true });
      if (workspace === false) return;
      if (project.metadata?.teamMirrorRevokedAt) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      await ctx.awaitGitLabCloneReady?.(req, project);
      res.setHeader('cache-control', 'private, no-store');
      const context = contextFor(req, project, workspace);
      return await operation(req, res, { projectId: context.projectId, metadata: context.metadata, actor: context.actor, workspace: context.workspace });
    } catch (error) {
      return failure(res, error);
    }
  };

  app.get('/api/projects/:id/components', handle(async (_req, res, context) => {
    res.json(await ctx.devHandoff.componentMap(context));
  }));

  app.get('/api/projects/:id/dev-handoff', handle(async (req, res, context) => {
    // H5 V3: `?variants=none|indexed|all` — which page states the bundle lists (default: the sidecar-indexed ones).
    const raw = typeof req.query?.variants === 'string' ? req.query.variants : 'indexed';
    if (raw !== 'none' && raw !== 'indexed' && raw !== 'all') return sendApiError(res, 400, 'BAD_REQUEST', 'variants must be none, indexed or all');
    res.json(await ctx.devHandoff.bundle(context, { variants: raw }));
  }));
}
