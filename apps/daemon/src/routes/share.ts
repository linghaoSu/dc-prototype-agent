import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import type { RequirementSummary, RequirementsStatusResponse, ShareLinkResolveResponse } from '@open-design/contracts';

import type { RunActor } from '../auth/principal.js';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import type { RouteDeps } from '../server-context.js';
import type { RequirementsDocService } from '../services/requirements-doc/index.js';
import { getShareLinkByToken } from '../storage/workbench-store.js';

export const SHARE_TOKEN_PARAM_RE = /^[A-Za-z0-9_-]{8,128}$/u;

export interface RegisterShareRoutesDeps extends RouteDeps<'db' | 'http' | 'projectStore'> {
  requirementsDoc: RequirementsDocService;
  authorizeProjectRequest: AuthorizeProjectRequest;
  runActorForRequest: (req: Request) => RunActor | null;
  listProjectPages?: (project: { id: string; metadata?: unknown }, actor: RunActor | null) => Promise<string[]>;
  mintPreviewUrl?: (req: Request, project: { id: string; metadata?: unknown }, page: string, actor: RunActor | null) => Promise<string | null>;
  multiUser?: boolean;
  isTeamAuthRequired?: (req: Request) => boolean;
}

export function registerShareRoutes(app: Express, ctx: RegisterShareRoutesDeps): void {
  const { sendApiError } = ctx.http;

  app.get('/api/share/:token', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const token = String(req.params.token ?? '');
    if (!SHARE_TOKEN_PARAM_RE.test(token)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid share token');
    }
    const found = getShareLinkByToken(ctx.db as Database.Database, token);
    if (!found) {
      return sendApiError(res, 404, 'SHARE_LINK_NOT_FOUND', 'share link not found');
    }
    if (!Number.isFinite(found.expiresAtMs) || found.expiresAtMs <= Date.now()) {
      return sendApiError(res, 410, 'SHARE_LINK_EXPIRED', 'share link has expired');
    }

    const { shareLink } = found;
    const project = ctx.projectStore.getProject(ctx.db, shareLink.projectId) as {
      id: string;
      name: string;
      metadata?: Record<string, unknown> | null;
    } | null;
    if (!project || project.metadata?.teamMirrorRevokedAt) {
      return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    }

    let actor: RunActor | null = null;
    if (shareLink.access === 'team') {
      if (ctx.multiUser) {
        const reqWithPrincipal = req as Request & { principal?: unknown };
        if (!reqWithPrincipal.principal) {
          return res.status(401).json({
            error: {
              code: 'PRINCIPAL_REQUIRED',
              message: 'sign in at /api/auth/login to view this team share link',
              details: { loginPath: '/api/auth/login' },
            },
          });
        }
      } else if (ctx.isTeamAuthRequired?.(req)) {
        return sendApiError(res, 401, 'UNAUTHORIZED', 'authentication required for team share link');
      }
      if (!(await ctx.authorizeProjectRequest(req, res, project.id, { mode: 'read', allowNavigationQuery: true }))) {
        return;
      }
      actor = ctx.runActorForRequest(req);
    }

    let requirement: RequirementSummary | null = null;
    let status: RequirementsStatusResponse | null = null;
    try {
      if (ctx.multiUser && !actor) throw new Error("no authenticated preview actor");
      const reqCtx = {
        projectId: project.id,
        metadata: project.metadata ?? null,
        actor,
        workspace: null,
        reqId: shareLink.reqId,
      };
      status = await ctx.requirementsDoc.status(reqCtx);
      requirement = await ctx.requirementsDoc.summary(reqCtx, shareLink.reqId).catch(() => null);
    } catch {
      requirement = null;
      status = null;
    }

    let pages: string[] = [];
    if (ctx.listProjectPages && (!ctx.multiUser || actor)) {
      try {
        pages = await ctx.listProjectPages(project, actor);
      } catch {
        pages = [];
      }
    }

    let previewUrl: string | null = null;
    const targetPage = shareLink.screenId && pages.includes(shareLink.screenId)
      ? shareLink.screenId
      : pages[0] ?? null;
    if (targetPage && ctx.mintPreviewUrl) {
      try {
        previewUrl = await ctx.mintPreviewUrl(req, project, targetPage, actor);
      } catch {
        previewUrl = null;
      }
    }

    const payload: ShareLinkResolveResponse = {
      shareLink,
      project: { id: project.id, name: project.name },
      requirement,
      status,
      previewUrl,
      pages,
    };
    return res.json(payload);
  });
}
