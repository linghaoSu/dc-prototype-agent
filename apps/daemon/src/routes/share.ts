import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import type { RequirementSummary, RequirementsStatusResponse, ShareLinkResolveResponse } from '@open-design/contracts';

import type { RunActor } from '../auth/principal.js';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import { workspaceResourceContextFromRequest } from '../collab/workspace-resource-mutation.js';
import { isGitLabBacked } from '../projects.js';
import type { RouteDeps } from '../server-context.js';
import { createProjectPreviewScopeRegistry, isPreviewDocumentLoad, type PreviewHolderAccessCheck } from '../services/project-preview-scopes.js';
import type { RequirementsDocService } from '../services/requirements-doc/index.js';
import {
  rewritePublicWorkbenchHtml,
  rewriteWorkbenchSnapshotCss,
  type WorkbenchShareSnapshot,
} from '../services/workbench-public-share.js';
import { addWorkbenchPinPreviewBridge } from '../services/workbench-pin-preview.js';
import { getShareLinkByToken, getShareSnapshot, getShareSnapshotFile, listWorkbenchPins } from '../storage/workbench-store.js';

export const SHARE_TOKEN_PARAM_RE = /^[A-Za-z0-9_-]{8,128}$/u;
export const PUBLIC_SHARE_API_PATH_RE = /^\/share\/([A-Za-z0-9_-]{8,128})$/u;
export const PUBLIC_SHARE_FILE_API_PATH_RE = /^\/share\/[A-Za-z0-9_-]{8,128}(?:\/view\/[A-Za-z0-9_-]{8,128})?\/files\/.+$/u;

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
  publicOriginForRequest?: (req: Request) => string;
  isTeamAuthRequired?: (req: Request) => boolean;
  previewHolderAccess?: PreviewHolderAccessCheck;
  resolveLivePublicSnapshot?: (
    project: { id: string; metadata?: Record<string, unknown> | null },
    reqId: string,
    page?: string,
    documentOnly?: boolean,
  ) => Promise<WorkbenchShareSnapshot | null>;
}

export function registerShareRoutes(app: Express, ctx: RegisterShareRoutesDeps): void {
  const { sendApiError } = ctx.http;
  const db = ctx.db as Database.Database;
  const teamSnapshotScopes = createProjectPreviewScopeRegistry();

  function activeLink(req: Request, res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const token = String(req.params.token ?? '');
    if (!SHARE_TOKEN_PARAM_RE.test(token)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'invalid share token');
      return null;
    }
    const found = getShareLinkByToken(db, token);
    if (!found) {
      sendApiError(res, 404, 'SHARE_LINK_NOT_FOUND', 'share link not found');
      return null;
    }
    if (!Number.isFinite(found.expiresAtMs) || found.expiresAtMs <= Date.now()) {
      sendApiError(res, 410, 'SHARE_LINK_EXPIRED', 'share link has expired');
      return null;
    }

    const { shareLink } = found;
    const project = ctx.projectStore.getProject(ctx.db, shareLink.projectId) as {
      id: string;
      name: string;
      metadata?: Record<string, unknown> | null;
    } | null;
    if (!project || project.metadata?.teamMirrorRevokedAt) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
      return null;
    }
    return {
      token,
      shareLink,
      project,
      livePreview: found.livePreview,
      explicitVersionMode: found.explicitVersionMode,
    };
  }

  const fileRoot = (token: string, scope?: string) => `/api/share/${token}${scope ? `/view/${scope}` : ''}/files/`;

  async function sendSnapshotFile(req: Request, res: Response) {
    const link = activeLink(req, res);
    if (!link) return;
    if (link.shareLink.documentOnly) return sendApiError(res, 404, 'FILE_NOT_FOUND', 'No files were shared.');
    const parameter = req.params.file;
    const name = Array.isArray(parameter) ? parameter.join('/') : String(parameter ?? '');
    const scopeId = req.params.scope === undefined ? undefined : String(req.params.scope);
    if (link.shareLink.access === 'team' && ctx.multiUser) {
      const view = scopeId ? teamSnapshotScopes.describe(link.shareLink.id, scopeId) : undefined;
      if (!scopeId || !view || view.holder.kind !== 'user') {
        return sendApiError(res, 404, 'FILE_NOT_FOUND', 'this preview scope is unavailable');
      }
      if (isPreviewDocumentLoad(req.get('sec-fetch-dest'), name) || view.holderVerifiedUntil <= Date.now()) {
        const decision = await ctx.previewHolderAccess?.({
          holder: view.holder, workspace: view.workspace, projectId: link.project.id,
        });
        if (decision === 'unavailable') {
          return sendApiError(res, 503, 'WORKSPACE_AUTHORITY_UNAVAILABLE', 'workspace membership is temporarily unavailable', { retryable: true });
        }
        if (decision !== 'allowed') {
          teamSnapshotScopes.revoke(scopeId);
          return sendApiError(res, 404, 'FILE_NOT_FOUND', 'this preview scope is unavailable');
        }
        teamSnapshotScopes.noteHolderVerified(link.shareLink.id, scopeId);
      }
    } else if (scopeId !== undefined) {
      return sendApiError(res, 404, 'FILE_NOT_FOUND', 'this preview scope is unavailable');
    } else if (link.shareLink.access === 'team') {
      if (ctx.isTeamAuthRequired?.(req)) return sendApiError(res, 401, 'UNAUTHORIZED', 'authentication required for team share link');
      if (!(await ctx.authorizeProjectRequest(req, res, link.project.id, { mode: 'read', allowNavigationQuery: true }))) return;
    }
    let file = getShareSnapshotFile(db, link.shareLink.id, name);
    if (!file && link.livePreview && link.shareLink.access === 'public' && link.shareLink.reqId && ctx.resolveLivePublicSnapshot) {
      try {
        const live = await ctx.resolveLivePublicSnapshot(link.project, link.shareLink.reqId, link.shareLink.screenId);
        const matched = live?.files.find((entry) => entry.name === name);
        if (matched) file = { mime: matched.mime, bytes: matched.bytes };
      } catch {
        file = null;
      }
    }
    if (!file) return sendApiError(res, 404, 'FILE_NOT_FOUND', 'this preview file was not published');
    const rootPath = fileRoot(link.token, scopeId);
    const publicOrigin = ctx.publicOriginForRequest?.(req);
    const parsedOrigin = publicOrigin && URL.canParse(publicOrigin) ? new URL(publicOrigin) : null;
    const source = parsedOrigin && (parsedOrigin.protocol === 'https:' || parsedOrigin.protocol === 'http:')
      ? new URL(rootPath, parsedOrigin.origin).href
      : null;
    const scope = source ? ` ${source}` : '';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', [
      'sandbox allow-scripts', "default-src 'none'", `script-src 'unsafe-inline'${scope}`,
      `style-src 'unsafe-inline'${scope}`, `img-src data: blob:${scope}`, `font-src data:${scope}`,
      ...(source ? [`media-src ${source}`, `connect-src ${source}`] : []),
      "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'",
    ].join('; '));
    res.setHeader('Content-Type', file.mime);
    if (file.mime.startsWith('text/html')) {
      const html = rewritePublicWorkbenchHtml(file.bytes.toString('utf8'), name, rootPath);
      return res.send(link.shareLink.access === 'team'
        ? addWorkbenchPinPreviewBridge(html, req.query.odWorkbenchPins) : html);
    }
    if (file.mime.startsWith('text/css')) {
      return res.send(rewriteWorkbenchSnapshotCss(file.bytes.toString('utf8'), name, rootPath));
    }
    return res.send(file.bytes);
  }
  app.get('/api/share/:token/files/*file', sendSnapshotFile);
  app.get('/api/share/:token/view/:scope/files/*file', sendSnapshotFile);

  app.get('/api/share/:token', async (req: Request, res: Response) => {
    const link = activeLink(req, res);
    if (!link) return;
    const { shareLink, project, token } = link;
    const isTeamLink = shareLink.access === 'team';
    const snapshot = getShareSnapshot(db, shareLink.id);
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
    }

    if (shareLink.fig && shareLink.reqId) {
      res.setHeader('Cache-Control', 'private, no-store');
      const { figStore } = await import('../services/fig-prototype/store.js');
      const version = shareLink.lockedVersion ?? undefined;
      if ((!isTeamLink || shareLink.versionMode === 'locked') && !version)
        return sendApiError(res, 404, 'FILE_NOT_FOUND', 'FIG unavailable');
      const store = figStore(db, project.id, shareLink.reqId);
      const revision = store.currentRevision(version);
      if (!revision) return sendApiError(res, 404, 'FILE_NOT_FOUND', 'FIG unavailable');
      // Only after checking the token, expiry, and team membership. A locked
      // link must still go through those checks on every poll.
      const tag = `W/"fig-${revision}"`;
      res.setHeader('ETag', tag);
      if (req.get('If-None-Match') === tag) return res.status(304).end();
      const doc = await store.read(revision).catch(() => null);
      if (!doc) return sendApiError(res, 404, 'FILE_NOT_FOUND', 'FIG unavailable');
      const { createdBy: _author, ...exposed } = shareLink;
      const payload: ShareLinkResolveResponse = {
        shareLink: exposed, project: { id: project.id, name: isTeamLink ? project.name : '' },
        requirement: null, status: null, previewUrl: null, pages: [],
        fig: { revision: doc.revision, source: doc.source, screens: doc.screens, ...(doc.states ? { states: doc.states } : {}) },
      };
      return res.json(payload);
    }
    let liveSnapshot: Omit<WorkbenchShareSnapshot, 'files'> | null = null;
    if (!snapshot && link.livePreview && !isTeamLink && shareLink.reqId && ctx.resolveLivePublicSnapshot) {
      try {
        const resolved = await ctx.resolveLivePublicSnapshot(project, shareLink.reqId, shareLink.screenId, shareLink.documentOnly);
        if (resolved) {
          const { files: _ignored, ...rest } = resolved;
          liveSnapshot = rest;
        }
      } catch {
        liveSnapshot = null;
      }
    }

    const activeSnapshot = snapshot ?? liveSnapshot;
    if (shareLink.documentOnly && ((!isTeamLink && !activeSnapshot?.version) ||
        (isTeamLink && shareLink.versionMode === 'locked' && !activeSnapshot) || activeSnapshot?.pages.length)) {
      return sendApiError(res, 409, 'CONFLICT', 'The confirmed document is unavailable.');
    }
    if (activeSnapshot) {
      const { pages, ...document } = activeSnapshot;
      const requested = req.query.screen;
      if (requested !== undefined && (typeof requested !== 'string' || !pages.includes(requested))) {
        return sendApiError(res, 404, 'FILE_NOT_FOUND', 'the page is unavailable for this share link');
      }
      const selectedPage = requested ?? pages.find((page) => page === 'index.html') ?? pages[0];
      let scopeId: string | undefined;
      if (isTeamLink && selectedPage && ctx.multiUser) {
        const principal = req.principal;
        const workspace = workspaceResourceContextFromRequest(req);
        if (principal?.kind !== 'user' || !workspace || workspace === 'missing') {
          return sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'previewing this team link requires a verified project member');
        }
        scopeId = teamSnapshotScopes.acquire(shareLink.id, {
          workspaceId: workspace.workspaceId, workspaceMemberId: workspace.workspaceMemberId,
        }, { holder: { kind: 'user', hubUserId: principal.hubUserId, principal } });
        teamSnapshotScopes.noteHolderVerified(shareLink.id, scopeId, principal);
      }
      const exposedLink = { ...shareLink };
      if (!isTeamLink) delete exposedLink.createdBy;
      const payload: ShareLinkResolveResponse = {
        shareLink: exposedLink,
        project: { id: project.id, name: project.name },
        requirement: null,
        status: null,
        pages,
        ...(shareLink.reqId && isTeamLink ? { teamRequirement: document } : {}),
        ...(!isTeamLink && document.version !== null ? { publicRequirement: { ...document, version: document.version } } : {}),
        ...(selectedPage ? { selectedPage } : {}),
        previewUrl: selectedPage ? fileRoot(token, scopeId) + selectedPage.split('/').map(encodeURIComponent).join('/') : null,
        ...(isTeamLink && selectedPage && shareLink.reqId
          ? { pins: listWorkbenchPins(db, project.id, { reqId: shareLink.reqId, screenId: selectedPage }) } : {}),
      };
      return res.json(payload);
    }

    let actor: RunActor | null = null;
    if (isTeamLink) {
      if (ctx.multiUser && isGitLabBacked(project.metadata) && link.explicitVersionMode !== 'latest') {
        return sendApiError(res, 409, 'CONFLICT', 'Create a new team share link from the saved project version.');
      }
      actor = ctx.runActorForRequest(req);
      await ctx.awaitGitLabCloneReady?.(req, project);
    }

    const canReadWorkingTree = !ctx.multiUser || actor !== null;
    let requirement: RequirementSummary | null = null;
    let status: RequirementsStatusResponse | null = null;
    if (canReadWorkingTree && shareLink.reqId) {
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
    if (!shareLink.documentOnly && canReadWorkingTree && ctx.listProjectPages) {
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

    let previewChanges: ShareLinkResolveResponse['previewChanges'];
    if (isTeamLink && canReadWorkingTree && shareLink.reqId && targetPage?.endsWith('.html')
      && !targetPage.includes('..') && targetPage.length <= 512) {
      const { figStore } = await import('../services/fig-prototype/store.js');
      const saved = await figStore(db, project.id, shareLink.reqId, targetPage).read();
      previewChanges = saved?.previewChanges;
    }
    const payload: ShareLinkResolveResponse = {
      shareLink,
      project: { id: project.id, name: project.name },
      requirement,
      status,
      previewUrl,
      pages,
      ...(targetPage ? { selectedPage: targetPage } : {}),
      ...(isTeamLink && canReadWorkingTree && targetPage && shareLink.reqId ? {
        ...(previewChanges?.length ? { previewChanges } : {}),
        pins: listWorkbenchPins(db, project.id, { reqId: shareLink.reqId, screenId: targetPage }),
      } : {}),
    };
    return res.json(payload);
  });
}
