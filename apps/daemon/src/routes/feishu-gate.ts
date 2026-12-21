/**
 * Feishu Step 5 routes (`specs/current/feishu-requirements.md` §7 Step 5):
 *
 *   GET  /api/user/feishu/gate
 *   GET  /api/projects/:id/requirements/:reqId/feishu/refs
 *   POST /api/projects/:id/requirements/:reqId/feishu/refs/drift
 *
 * Mounted alongside `feishu-link.ts` in `server.ts` so `requirements.ts` and
 * `feishu-link.ts` stay untouched.
 */
import express, { type Express, type Request, type Response } from 'express';
import {
  USER_FEISHU_GATE_PATH,
  isFeishuGateOperation,
  isValidRequirementId,
  type FeishuGateOperation,
} from '@open-design/contracts';

import { sendApiError } from '../http/api-errors.js';
import { NativeWorkspaceAuthorityError } from '../services/native-workspace-authority.js';
import {
  FeishuRefsError,
  computeRequirementFeishuDrift,
  probeFeishuGate,
  readRequirementFeishuRefs,
  type FeishuGateContext,
  type RequirementFeishuRefsDeps,
} from '../services/feishu-gate.js';
import { projectCaptureRouteContext, type ProjectCaptureRouteAuthorityDeps } from './spec-snapshots.js';
import type { RegisterUserSettingsRoutesDeps } from './user-settings.js';

export type RegisterFeishuGateRoutesDeps = Pick<
  RegisterUserSettingsRoutesDeps,
  'multiUser' | 'hubTargetFor' | 'clearSessionCookie'
> & Partial<ProjectCaptureRouteAuthorityDeps> & {
  projectsRoot?: string;
  readProjectFile?: RequirementFeishuRefsDeps['readProjectFile'];
  listFiles?: RequirementFeishuRefsDeps['listFiles'];
  readFigRefs?: RequirementFeishuRefsDeps['readFigRefs'];
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
};

const MAX_DRIFT_SECTIONS = 1000;
const MAX_SECTION_ID_CHARS = 256;

export function registerFeishuGateRoutes(app: Express, deps: RegisterFeishuGateRoutesDeps): void {
  const gateCtx: FeishuGateContext = {
    multiUser: deps.multiUser,
    hubTargetFor: deps.hubTargetFor,
    clearSessionCookie: deps.clearSessionCookie,
  };

  app.get(USER_FEISHU_GATE_PATH, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawOp = req.query.op;
    let operation: FeishuGateOperation = 'write';
    if (rawOp !== undefined) {
      if (typeof rawOp !== 'string' || !isFeishuGateOperation(rawOp)) {
        return sendApiError(
          res,
          400,
          'VALIDATION_FAILED',
          'op must be one of read, write, confirm, comment, generate',
        );
      }
      operation = rawOp;
    }
    const outcome = await probeFeishuGate(gateCtx, req, res, operation);
    if (!outcome) return;
    res.status(outcome.status).json(outcome.body);
  });

  if (
    !deps.projectsRoot
    || !deps.db
    || !deps.http
    || !deps.projectStore
    || !deps.authorizeProjectRequest
    || !deps.authorizeProjectToolRequest
    || !deps.runActorForRequest
  ) {
    return;
  }

  const authorityDeps: ProjectCaptureRouteAuthorityDeps = {
    db: deps.db,
    http: deps.http,
    projectStore: deps.projectStore,
    authorizeProjectRequest: deps.authorizeProjectRequest,
    authorizeProjectToolRequest: deps.authorizeProjectToolRequest,
    runActorForRequest: deps.runActorForRequest,
    ...(deps.assertCaptureAuthority ? { assertCaptureAuthority: deps.assertCaptureAuthority } : {}),
  };
  const { authorize, contextFor } = projectCaptureRouteContext(authorityDeps);
  const refsDeps: RequirementFeishuRefsDeps = {
    projectsRoot: deps.projectsRoot,
    ...(deps.readProjectFile ? { readProjectFile: deps.readProjectFile } : {}),
    ...(deps.listFiles ? { listFiles: deps.listFiles } : {}),
    ...(deps.readFigRefs ? { readFigRefs: deps.readFigRefs } : {}),
  };

  type Project = { id: string; metadata?: Record<string, unknown> | null };

  const handleRefs = (
    operation: (req: Request, res: Response, context: { projectId: string; metadata: unknown; actor: ReturnType<ProjectCaptureRouteAuthorityDeps['runActorForRequest']>; reqId: string }) => Promise<unknown>,
  ) => async (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const reqId = String(req.params.reqId ?? '');
    if (!isValidRequirementId(reqId)) {
      return authorityDeps.http.sendApiError(res, 400, 'REQ_INVALID_ID', 'invalid requirement id');
    }
    const project = authorityDeps.projectStore.getProject(authorityDeps.db, id) as Project | null;
    if (!project) {
      return authorityDeps.http.sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    }
    try {
      const workspace = await authorize(req, res, id, { mode: 'read' });
      if (workspace === false) return;
      if (project.metadata?.teamMirrorRevokedAt) {
        return authorityDeps.http.sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      }
      await deps.awaitGitLabCloneReady?.(req, project);
      res.setHeader('Cache-Control', 'private, no-store');
      const context = contextFor(req, project, workspace);
      return await operation(req, res, {
        projectId: context.projectId,
        metadata: context.metadata,
        actor: context.actor,
        reqId,
      });
    } catch (error) {
      if (error instanceof FeishuRefsError) {
        return res.status(error.status).json({ error: { code: error.code, message: error.message } });
      }
      if (error instanceof NativeWorkspaceAuthorityError) {
        return authorityDeps.http.sendApiError(res, error.status, error.code, error.message);
      }
      const coded = error as { code?: unknown; status?: unknown; message?: unknown };
      if (typeof coded?.code === 'string' && typeof coded.status === 'number' && coded.status >= 400 && coded.status < 600) {
        return authorityDeps.http.sendApiError(res, coded.status, coded.code as never, typeof coded.message === 'string' ? coded.message : 'request refused');
      }
      console.warn('[feishu-refs] request failed:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      return authorityDeps.http.sendApiError(res, 500, 'INTERNAL_ERROR', 'The Feishu references request could not be completed.');
    }
  };

  app.get(
    '/api/projects/:id/requirements/:reqId/feishu/refs',
    handleRefs(async (_req, res, context) => {
      const refs = await readRequirementFeishuRefs(refsDeps, context);
      return res.json(refs);
    }),
  );

  app.post(
    '/api/projects/:id/requirements/:reqId/feishu/refs/drift',
    express.json({ limit: '64kb' }),
    handleRefs(async (req, res, context) => {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as { changedSectionIds?: unknown })
        : null;
      const rawIds = body?.changedSectionIds;
      if (
        !Array.isArray(rawIds)
        || rawIds.length > MAX_DRIFT_SECTIONS
        || !rawIds.every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= MAX_SECTION_ID_CHARS)
      ) {
        return authorityDeps.http.sendApiError(
          res,
          400,
          'VALIDATION_FAILED',
          'changedSectionIds must be an array of non-empty section or block IDs',
        );
      }
      const report = await computeRequirementFeishuDrift(refsDeps, context, rawIds);
      return res.json(report);
    }),
  );
}
