import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import type { RequirementSummary, RequirementsStatusResponse, ShareLinkResolveResponse } from '@open-design/contracts';

import type { RunActor } from '../auth/principal.js';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import { workspaceResourceContextFromRequest } from '../collab/workspace-resource-mutation.js';
import type { RouteDeps } from '../server-context.js';
import type { RequirementsDocService } from '../services/requirements-doc/index.js';
import { getShareLinkByToken, listWorkbenchPins } from '../storage/workbench-store.js';

export const SHARE_TOKEN_PARAM_RE = /^[A-Za-z0-9_-]{8,128}$/u;
export const PUBLIC_SHARE_API_PATH_RE = /^\/share\/([A-Za-z0-9_-]{8,128})$/u;

export function teamShareProjectId(db: Database.Database, pathname: string): string | null {
  const token = PUBLIC_SHARE_API_PATH_RE.exec(pathname)?.[1];
  if (!token) return null;
  const found = getShareLinkByToken(db, token);
  return found?.shareLink.access === 'team' && found.expiresAtMs > Date.now() ? found.shareLink.projectId : null;
}

export interface RegisterShareRoutesDeps extends RouteDeps<'db' | 'http' | 'projectStore'> {
  requirementsDoc: RequirementsDocService;
  authorizeProjectRequest: AuthorizeProjectRequest;
  runActorForRequest: (req: Request) => RunActor | null;
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
  listProjectPages?: (project: { id: string; metadata?: unknown }, actor: RunActor | null) => Promise<string[]>;
  mintPreviewUrl?: (req: Request, project: { id: string; metadata?: unknown }, page: string, actor: RunActor | null) => Promise<string | null>;
  multiUser?: boolean;
  isTeamAuthRequired?: (req: Request) => boolean;
}

export function registerShareRoutes(app: Express, ctx: RegisterShareRoutesDeps): void {
  const { sendApiError } = ctx.http;

  app.get('/api/share/:token', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const token = String(req.params.token ?? '');
    if (!SHARE_TOKEN_PARAM_RE.test(token)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid share token');
    }
    const db = ctx.db as Database.Database;
    const found = getShareLinkByToken(db, token);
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

    const isTeamLink = shareLink.access === 'team';
    let actor: RunActor | null = null;
    if (isTeamLink) {
      if (ctx.multiUser) {
        if (req.principal?.kind !== 'user') {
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
      await ctx.awaitGitLabCloneReady?.(req, project);
    }

    const canReadWorkingTree = !ctx.multiUser || actor !== null;
    let requirement: RequirementSummary | null = null;
    let status: RequirementsStatusResponse | null = null;
    if (canReadWorkingTree) {
      const workspace = isTeamLink ? workspaceResourceContextFromRequest(req) : null;
      const reqCtx = {
        projectId: project.id,
        metadata: project.metadata ?? null,
        actor,
        workspace: workspace && workspace !== 'missing' ? workspace : null,
        reqId: shareLink.reqId,
      };
      status = await ctx.requirementsDoc.status(reqCtx).catch(() => null);
      if (status) {
        requirement = await ctx.requirementsDoc.summary(reqCtx, shareLink.reqId).catch(() => null);
      }
    }

    const requestedPage = isTeamLink ? req.query.screen : undefined;
    if (requestedPage !== undefined && typeof requestedPage !== 'string') {
      return sendApiError(res, 400, 'BAD_REQUEST', 'screen must be a project page');
    }
    let pages: string[] = [];
    if (canReadWorkingTree && ctx.listProjectPages) {
      try {
        pages = await ctx.listProjectPages(project, actor);
      } catch {
        pages = [];
      }
    }
    if (isTeamLink && shareLink.screenId) {
      pages = pages.filter((page) => page === shareLink.screenId);
    }
    if (requestedPage !== undefined && !pages.includes(requestedPage)) {
      return sendApiError(res, 404, 'FILE_NOT_FOUND', 'the page is unavailable for this share link');
    }

    let previewUrl: string | null = null;
    const linkedPage = shareLink.screenId && pages.includes(shareLink.screenId) ? shareLink.screenId : null;
    const targetPage = requestedPage ?? linkedPage ?? pages.find((page) => page === 'index.html') ?? pages[0];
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
      ...(targetPage ? { selectedPage: targetPage } : {}),
      ...(isTeamLink && canReadWorkingTree && targetPage ? {
        pins: listWorkbenchPins(db, project.id, { reqId: shareLink.reqId, screenId: targetPage }),
      } : {}),
    };
    return res.json(payload);
  });
}
