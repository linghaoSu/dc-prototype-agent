import type { Express } from 'express';
import type { SpecSnapshotSyncRequest } from '@open-design/contracts';
import type { RunActor } from '../auth/principal.js';
import type {
  AuthorizeProjectRequest,
  AuthorizeProjectRequestOptions,
  AuthorizeProjectToolRequest,
} from '../collab/project-request-authority.js';
import { workspaceResourceContextFromRequest } from '../collab/workspace-resource-mutation.js';
import type { RouteDeps } from '../server-context.js';
import { SpecSnapshotError, type SpecSnapshotContext, type SpecSnapshotService } from '../services/spec-snapshots.js';
import { NativeWorkspaceAuthorityError } from '../services/native-workspace-authority.js';

export interface ProjectCaptureRouteAuthorityDeps extends RouteDeps<'db' | 'http' | 'projectStore'> {
  authorizeProjectRequest: AuthorizeProjectRequest;
  /** A run's tool bearer carries no workspace headers; authorize from the project's own binding. */
  authorizeProjectToolRequest: AuthorizeProjectToolRequest;
  runActorForRequest: (req: any) => RunActor | null;
  assertCaptureAuthority?: (req: any, context: SpecSnapshotContext) => Promise<void>;
}

export interface RegisterSpecSnapshotRoutesDeps extends ProjectCaptureRouteAuthorityDeps {
  specSnapshots: SpecSnapshotService;
}

const STATUS_BY_CODE = { DOC_NOT_FOUND: 404, CAPTURE_UNAVAILABLE: 503, BAD_REQUEST: 400, CONFLICT: 409, FORBIDDEN: 403, HUB_UNAVAILABLE: 503 } as const;

export function projectCaptureRouteContext(ctx: ProjectCaptureRouteAuthorityDeps) {
  const { authorizeProjectRequest } = ctx;
  const { sendApiError } = ctx.http;

  type Workspace = SpecSnapshotContext['workspace'];

  /**
   * Browser requests carry their workspace headers; a run's `od doc` call
   * carries only the tool bearer (checked to name this project), so it is
   * authorized against the project's persisted binding, as export does.
   * Returns the workspace to scope the preview with, or `false` when refused.
   */
  async function authorize(req: any, res: any, projectId: string, options: AuthorizeProjectRequestOptions): Promise<Workspace | false> {
    const grant = req.toolGrant as { projectId?: string } | undefined;
    if (grant) {
      if (grant.projectId !== projectId) {
        sendApiError(res, 403, 'FORBIDDEN', 'tool token belongs to a different project');
        return false;
      }
      const authority = await ctx.authorizeProjectToolRequest(res, projectId, options);
      return authority ? authority.workspace : false;
    }
    if (!await authorizeProjectRequest(req, res, projectId, options)) return false;
    const workspace = workspaceResourceContextFromRequest(req);
    return workspace === null || workspace === 'missing'
      ? null
      : { workspaceId: workspace.workspaceId, workspaceMemberId: workspace.workspaceMemberId };
  }

  function contextFor(req: any, project: { id: string; metadata?: unknown }, workspace: Workspace): SpecSnapshotContext {
    const context: SpecSnapshotContext = { projectId: project.id, metadata: project.metadata ?? null, actor: ctx.runActorForRequest(req), workspace };
    if (ctx.assertCaptureAuthority) context.assertAuthorized = () => ctx.assertCaptureAuthority!(req, context);
    return context;
  }

  return { authorize, contextFor };
}

export function registerSpecSnapshotRoutes(app: Express, ctx: RegisterSpecSnapshotRoutesDeps): void {
  const { db, specSnapshots } = ctx;
  const { getProject } = ctx.projectStore;
  const { sendApiError } = ctx.http;
  const { authorize, contextFor } = projectCaptureRouteContext(ctx);

  function fail(res: any, error: unknown) {
    if (error instanceof NativeWorkspaceAuthorityError) return sendApiError(res, error.status, error.code, error.message);
    if (error instanceof SpecSnapshotError) {
      return sendApiError(res, STATUS_BY_CODE[error.code], error.code, error.message);
    }
    return sendApiError(res, 400, 'BAD_REQUEST', error instanceof Error ? error.message : String(error));
  }

  function readDoc(value: unknown): string | null {
    return typeof value === 'string' && /\.html?$/i.test(value.trim()) ? value.trim().replace(/^\/+/, '') : null;
  }

  app.get('/api/projects/:id/spec-snapshots', async (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    const workspace = await authorize(req, res, project.id, { mode: 'read' });
    if (workspace === false) return;
    const doc = readDoc(req.query.doc);
    if (!doc) return sendApiError(res, 400, 'BAD_REQUEST', 'doc must be an .html project path');
    try {
      res.json(await specSnapshots.status(contextFor(req, project, workspace), doc));
    } catch (error) {
      fail(res, error);
    }
  });

  app.get('/api/projects/:id/prototype-thumbnail', async (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    const workspace = await authorize(req, res, project.id, { mode: 'read' });
    if (workspace === false) return;
    const file = readDoc(req.query.file);
    if (!file) return sendApiError(res, 400, 'BAD_REQUEST', 'file must be an .html project path');
    try {
      const { png, digest } = await specSnapshots.captureThumbnail(contextFor(req, project, workspace), file);
      const etag = `"${digest}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.get('if-none-match') === etag) return res.status(304).end();
      res.setHeader('Content-Type', 'image/png');
      return res.send(png);
    } catch (error) {
      return fail(res, error);
    }
  });

  app.post('/api/projects/:id/spec-snapshots/sync', async (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    const workspace = await authorize(req, res, project.id, { mode: 'write', capability: 'writeFiles' });
    if (workspace === false) return;
    const body = (req.body ?? {}) as Partial<SpecSnapshotSyncRequest>;
    const doc = readDoc(body.doc);
    if (!doc) return sendApiError(res, 400, 'BAD_REQUEST', 'doc must be an .html project path');
    if (body.ids !== undefined && (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== 'string'))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'ids must be an array of strings');
    }
    try {
      res.json(await specSnapshots.sync(contextFor(req, project, workspace), {
        doc,
        ...(body.ids ? { ids: body.ids } : {}),
        force: body.force === true,
      }));
    } catch (error) {
      fail(res, error);
    }
  });
}
