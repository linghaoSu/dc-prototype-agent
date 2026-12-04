// H1 — `GET /api/projects/:id/files/(.+)/conformance`: the design-conformance
// report for one page, recomputed against the project's current design
// system. Registered before the generic `/files/(.+)$` reader, like
// `/history`, so a file literally named `conformance` still resolves there.

import type { Express, Request, Response } from 'express';
import type { ProjectFileConformanceResponse } from '@open-design/contracts';

import type { DesignConformanceService } from '../../services/design-conformance/index.js';

export interface ProjectConformanceRouteDeps {
  designConformance: DesignConformanceService;
  getProject: (id: string) => { id: string; designSystemId?: string | null; metadata?: Record<string, unknown> | null } | null | undefined;
  sendApiError: (res: Response, status: number, code: string, message: string) => void;
  authorizeProjectRequest: (req: Request, res: Response, projectId: string, opts: { mode: 'read'; allowNavigationQuery?: boolean }) => Promise<boolean>;
  validateProjectPath: (raw: string) => string;
  actorOf: (req: Request) => unknown;
  /** F14c: wait (bounded) for the requester's clone before reading, like the sibling file routes. */
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
}

export function registerProjectConformanceRoutes(app: Express, deps: ProjectConformanceRouteDeps): void {
  app.get(/^\/api\/projects\/([^/]+)\/files\/(.+)\/conformance$/u, async (req, res) => {
    try {
      const params = req.params as unknown as { 0?: string; 1?: string };
      const project = deps.getProject(String(params[0] ?? ''));
      if (!project) {
        deps.sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
        return;
      }
      if (!await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read', allowNavigationQuery: true })) return;
      // A quarantined team mirror is gone for every data-plane route.
      if ((project.metadata as { teamMirrorRevokedAt?: unknown } | null | undefined)?.teamMirrorRevokedAt) {
        deps.sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
        return;
      }
      let rel: string;
      try {
        rel = deps.validateProjectPath(decodeURIComponent(String(params[1] ?? '')));
      } catch (err) {
        deps.sendApiError(res, 400, 'BAD_REQUEST', err instanceof Error ? err.message : 'invalid path');
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      await deps.awaitGitLabCloneReady?.(req, project);
      let body: ProjectFileConformanceResponse;
      try {
        body = await deps.designConformance.checkProjectFile(project, rel, deps.actorOf(req));
      } catch (err) {
        // `readProjectFile` reports a missing or escaping path either as a
        // filesystem ENOENT or with its own `statusCode` (same as `/preview`).
        const failure = (err ?? {}) as { code?: unknown; statusCode?: unknown; message?: unknown };
        if (failure.code === 'ENOENT' || failure.statusCode === 404) {
          deps.sendApiError(res, 404, 'FILE_NOT_FOUND', 'file not found');
          return;
        }
        if (failure.code === 'EPATHESCAPE') {
          deps.sendApiError(res, 400, 'BAD_REQUEST', 'invalid path');
          return;
        }
        if (typeof failure.statusCode === 'number' && failure.statusCode >= 400 && failure.statusCode < 500) {
          deps.sendApiError(res, failure.statusCode, 'BAD_REQUEST', typeof failure.message === 'string' ? failure.message : 'invalid path');
          return;
        }
        throw err;
      }
      res.json(body);
    } catch (err) {
      deps.sendApiError(res, 500, 'INTERNAL_ERROR', err instanceof Error ? err.message : 'conformance check failed');
    }
  });
}
