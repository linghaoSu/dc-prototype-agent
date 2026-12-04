// F13e §4 — `/api/projects/:id/history*` and the version-scoped raw route.
// Every route: project lookup → authorization → path/version validation →
// service call. Git errors surface as typed `HISTORY_*` codes; anything else
// is a 500 without leaking argv or stderr.

import type { Express, Request, Response } from 'express';
import type {
  ProjectFileHistoryResponse,
  ProjectHistoryResponse,
  ProjectVersionId,
  RestoreProjectVersionRequest,
} from '@open-design/contracts';

import { requestPrincipal, type Principal, type RunActor } from '../../auth/principal.js';
import { updateProject } from '../../db.js';
import { listProjectFileVersions, isProjectFileVersionPath } from '../../project-file-versions.js';
import {
  assertVisibleForImportedProject,
  isReservedProjectFilePath,
  mimeFor,
  validateProjectPath,
} from '../../projects.js';
import {
  GitCommandError,
  ProjectHistoryError,
  type ProjectHistoryService,
} from '../../services/project-history/index.js';

export interface ProjectHistoryRouteDeps {
  projectHistory: ProjectHistoryService;
  getProject: (db: unknown, id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  db: unknown;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
  authorizeProjectRequest: (req: Request, res: Response, projectId: string, opts: { mode: 'read'; allowNavigationQuery?: boolean }) => Promise<boolean>;
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  /** Legacy `.file-versions` fallback for the page-history bridge. */
  projectsDir: string;
  /** HTML bridge injection shared with `/raw/` (scroll/focus/observability guards). */
  applyUrlPreviewBridgesToHtml: (transformed: string | Buffer, mime: string, requestedBridge: unknown) => string | Buffer;
  /**
   * The exact preview hardening `/raw/` applies (`Content-Security-Policy:
   * sandbox …; connect-src 'none'`, nosniff). Historical HTML must never run
   * same-origin against the daemon API either.
   */
  setPreviewHeaders: (res: Response) => void;
  isMirrorRevoked?: (project: { metadata?: Record<string, unknown> | null }) => boolean;
}

function isToolTokenPrincipal(p: Principal): boolean {
  return p.kind === 'service' && p.via === 'tool-token';
}

export function registerProjectHistoryRoutes(app: Express, deps: ProjectHistoryRouteDeps): void {
  const { projectHistory, sendApiError, db } = deps;

  const sendHistoryError = (res: Response, err: unknown): void => {
    if (err instanceof ProjectHistoryError) {
      sendApiError(res, err.status, err.code, err.message, err.details ? { details: err.details } : undefined);
      return;
    }
    if (err instanceof GitCommandError) {
      const unreadable = /permission denied|EACCES/iu.test(err.stderr);
      sendApiError(res, unreadable ? 500 : 500, unreadable ? 'HISTORY_REPO_UNREADABLE' : 'INTERNAL_ERROR', unreadable ? 'the project history could not be read' : 'project history operation failed');
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/invalid file name|reserved project path|hidden path segments/u.test(message)) {
      sendApiError(res, 400, 'BAD_REQUEST', message);
      return;
    }
    sendApiError(res, 500, 'INTERNAL_ERROR', 'project history operation failed');
  };

  const loadProject = (req: Request, res: Response, id: string) => {
    const project = deps.getProject(db, id);
    if (!project) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
      return null;
    }
    if (deps.isMirrorRevoked?.(project)) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      return null;
    }
    return project;
  };

  const checkPath = (res: Response, project: { metadata?: Record<string, unknown> | null }, raw: unknown): string | null => {
    if (typeof raw !== 'string' || !raw) {
      sendApiError(res, 400, 'BAD_REQUEST', 'path required');
      return null;
    }
    if (isProjectFileVersionPath(raw) || isReservedProjectFilePath(raw)) {
      sendApiError(res, 404, 'FILE_NOT_FOUND', 'file not found');
      return null;
    }
    try {
      const rel = validateProjectPath(raw);
      assertVisibleForImportedProject(rel, project.metadata ?? undefined);
      return rel;
    } catch (err) {
      sendApiError(res, 400, 'BAD_REQUEST', err instanceof Error ? err.message : 'invalid path');
      return null;
    }
  };

  const noStore = (res: Response) => { res.setHeader('Cache-Control', 'no-store'); };

  // Page history MUST register before the generic `/files/(.+)$` reader so a
  // file literally named `history` still resolves through the generic route
  // (`/files/history` has no trailing `/history` and does not match here).
  app.get(/^\/api\/projects\/([^/]+)\/files\/(.+)\/history$/u, async (req, res) => {
    try {
      const params = req.params as unknown as { 0?: string; 1?: string };
      const projectId = String(params[0] ?? '');
      const project = loadProject(req, res, projectId);
      if (!project) return;
      if (!await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' })) return;
      const rel = checkPath(res, project, decodeURIComponent(String(params[1] ?? '')));
      if (!rel) return;
      noStore(res);
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
      const limit = Number(req.query.limit);
      // F14e §4: `?ref=<short>` reads the page's history on another work line (GitLab projects only).
      const ref = typeof req.query.ref === 'string' && req.query.ref ? req.query.ref : null;
      const result = await projectHistory.fileHistory(project, rel, { cursor, ...(Number.isFinite(limit) ? { limit } : {}), actor: deps.runActorForRequest(req), ...(ref ? { ref } : {}) });
      let legacyVersions: ProjectFileHistoryResponse['legacyVersions'];
      if (/\.html?$/iu.test(rel)) {
        try {
          const oldest = result.versions[result.versions.length - 1]?.createdAt ?? Number.POSITIVE_INFINITY;
          const legacy = await listProjectFileVersions(deps.projectsDir, project.id, rel, project.metadata ?? undefined);
          const older = legacy.filter((v) => v.createdAt < oldest);
          if (older.length > 0) legacyVersions = older;
        } catch {
          // The bridge is best-effort.
        }
      }
      const body: ProjectFileHistoryResponse = { ...result, ...(legacyVersions ? { legacyVersions } : {}) };
      res.json(body);
    } catch (err) {
      sendHistoryError(res, err);
    }
  });

  app.get('/api/projects/:id/history', async (req, res) => {
    try {
      const project = loadProject(req, res, req.params.id);
      if (!project) return;
      if (!await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' })) return;
      noStore(res);
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
      const limit = Number(req.query.limit);
      // F14e §4: `?ref=<short>` lists another work line read-only (GitLab projects only).
      const ref = typeof req.query.ref === 'string' && req.query.ref ? req.query.ref : null;
      const body: ProjectHistoryResponse = await projectHistory.list(project, { cursor, ...(Number.isFinite(limit) ? { limit } : {}), actor: deps.runActorForRequest(req), ...(ref ? { ref } : {}) });
      res.json(body);
    } catch (err) {
      sendHistoryError(res, err);
    }
  });

  app.get('/api/projects/:id/history/compare', async (req, res) => {
    try {
      const project = loadProject(req, res, req.params.id);
      if (!project) return;
      if (!await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' })) return;
      const from = typeof req.query.from === 'string' ? req.query.from : '';
      const to = typeof req.query.to === 'string' ? req.query.to : '';
      if (!from || !to) return sendApiError(res, 400, 'BAD_REQUEST', 'from and to required');
      noStore(res);
      res.json(await projectHistory.compare(project, from, to, { actor: deps.runActorForRequest(req) }));
    } catch (err) {
      sendHistoryError(res, err);
    }
  });

  app.put('/api/projects/:id/history/settings', async (req, res) => {
    try {
      const project = loadProject(req, res, req.params.id);
      if (!project) return;
      if (!await deps.enforceWriteFiles(req, res, project.id)) return;
      const enabled = req.body?.enabled;
      if (typeof enabled !== 'boolean') return sendApiError(res, 400, 'BAD_REQUEST', 'enabled must be a boolean');
      const history = await projectHistory.setEnabled(project, enabled);
      const nextMetadata: Record<string, unknown> = { ...(project.metadata ?? {}) };
      if (history) nextMetadata.history = history;
      else delete nextMetadata.history;
      updateProject(db as Parameters<typeof updateProject>[0], project.id, { metadata: nextMetadata });
      res.json({ history });
    } catch (err) {
      sendHistoryError(res, err);
    }
  });

  app.get('/api/projects/:id/history/:versionId', async (req, res) => {
    try {
      const project = loadProject(req, res, req.params.id);
      if (!project) return;
      if (!await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' })) return;
      noStore(res);
      res.json(await projectHistory.detail(project, req.params.versionId, { actor: deps.runActorForRequest(req) }));
    } catch (err) {
      sendHistoryError(res, err);
    }
  });

  const sendBlob = async (req: Request, res: Response, project: { id: string; metadata?: Record<string, unknown> | null }, versionId: string, rel: string, opts: { bridge: boolean }) => {
    const { buffer } = await projectHistory.blob(project, versionId, rel, { actor: deps.runActorForRequest(req) });
    const mime = mimeFor(rel);
    const etag = `"${versionId}:${Buffer.from(rel).toString('base64url')}"`;
    if (opts.bridge) deps.setPreviewHeaders(res);
    res.setHeader('ETag', etag);
    // Content-addressed by (version, path): immutable caching is safe and
    // overrides the live route's no-store.
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    if (req.headers.origin === 'null') res.setHeader('Access-Control-Allow-Origin', '*');
    let body: Buffer | string = buffer;
    if (opts.bridge && req.query.odPreviewBridge !== undefined && /^text\/html(?:;|$)/iu.test(mime)) {
      body = deps.applyUrlPreviewBridgesToHtml(buffer, mime, req.query.odPreviewBridge);
    }
    res.setHeader('Content-Type', mime);
    if (req.method === 'HEAD') {
      res.setHeader('Content-Length', String(Buffer.byteLength(body)));
      res.end();
      return;
    }
    res.send(body);
  };

  // F14e §5: the files of a version, for a read-only view of another work line.
  app.get('/api/projects/:id/history/:versionId/files', async (req, res) => {
    try {
      const project = loadProject(req, res, req.params.id);
      if (!project) return;
      if (!await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' })) return;
      noStore(res);
      res.json(await projectHistory.files(project, req.params.versionId, { actor: deps.runActorForRequest(req) }));
    } catch (err) {
      sendHistoryError(res, err);
    }
  });

  app.get('/api/projects/:id/history/:versionId/file', async (req, res) => {
    try {
      const project = loadProject(req, res, req.params.id);
      if (!project) return;
      if (!await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' })) return;
      const rel = checkPath(res, project, req.query.path);
      if (!rel) return;
      await sendBlob(req, res, project, req.params.versionId, rel, { bridge: false });
    } catch (err) {
      sendHistoryError(res, err);
    }
  });

  // Version-scoped static route: relative assets resolve under it, so a page
  // as it was at that version loads with the CSS/JS/images it had then.
  const rawRoute = /^\/api\/projects\/([^/]+)\/history\/([^/]+)\/raw\/(.+)$/u;
  const serveRaw = async (req: Request, res: Response) => {
    try {
      const params = req.params as unknown as { 0?: string; 1?: string; 2?: string };
      const projectId = String(params[0] ?? '');
      const versionId = String(params[1] ?? '');
      const project = loadProject(req, res, projectId);
      if (!project) return;
      if (!await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read', allowNavigationQuery: true })) return;
      const rel = checkPath(res, project, decodeURIComponent(String(params[2] ?? '')));
      if (!rel) return;
      await sendBlob(req, res, project, versionId, rel, { bridge: true });
    } catch (err) {
      sendHistoryError(res, err);
    }
  };
  app.get(rawRoute, serveRaw);
  app.head(rawRoute, serveRaw);

  app.post('/api/projects/:id/history/:versionId/restore', async (req, res) => {
    try {
      const project = loadProject(req, res, req.params.id);
      if (!project) return;
      if (!await deps.enforceWriteFiles(req, res, project.id)) return;
      if (isToolTokenPrincipal(requestPrincipal(req))) {
        return sendApiError(res, 403, 'TOOL_OPERATION_DENIED', 'restore is not available to tool tokens');
      }
      const body = (req.body ?? {}) as RestoreProjectVersionRequest;
      let rel: string | null = null;
      if (body.path !== undefined) {
        rel = checkPath(res, project, body.path);
        if (!rel) return;
      }
      const expected = typeof body.expectedCurrentVersionId === 'string' ? (body.expectedCurrentVersionId as ProjectVersionId) : null;
      const result = await projectHistory.restore(project, req.params.versionId, {
        path: rel,
        expectedCurrentVersionId: expected,
        actor: deps.runActorForRequest(req),
      });
      res.json(result);
    } catch (err) {
      sendHistoryError(res, err);
    }
  });
}
