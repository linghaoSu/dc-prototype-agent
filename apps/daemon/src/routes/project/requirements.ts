// Document-first lifecycle — the requirements routes, MANY requirements per
// project (`specs/current/multi-requirements.md`):
//
//   GET   /api/projects/:id/requirements                          list (one summary per requirement)
//   POST  /api/projects/:id/requirements                          create { title, id?, group?, order?, content? }
//   GET   /api/projects/:id/requirements/pages[?file=]            every linked page × requirement (or one page's)
//   GET   /api/projects/:id/requirements/:reqId                   status, sections, version history
//   PATCH /api/projects/:id/requirements/:reqId                   rename / regroup / reorder / archive
//   GET   /api/projects/:id/requirements/:reqId/versions/:n       one confirmed / pending version with its text
//   GET   /api/projects/:id/requirements/:reqId/pages             pages designed from it, current / stale
//   GET   /api/projects/:id/requirements/:reqId/confirm-preview   what a confirmation would do (number, other changes, role)
//   POST  /api/projects/:id/requirements/:reqId/confirm           confirm directly or through a review
//   POST  /api/projects/:id/requirements/:reqId/withdraw          drop a pending version from the requester's line
//   POST  /api/projects/:id/requirements/:reqId/draft             put version N's text back as the working draft
//   POST  /api/projects/:id/requirements/:reqId/pages/align       mark a page as in line with the current version
//   POST  /api/projects/:id/requirements/:reqId/reid              move my requirement to a new id (the way out of REQ_ID_COLLISION)
//
// Requirement `main` is the original single document (`docs/requirements.md`).
// The pre-multi un-scoped routes (`/requirements/confirm` …) are gone: every
// caller on this branch addresses `/requirements/main/…` instead. There is no
// delete: a requirement is archived (`PATCH { archived: true }`).
//
// Authorization is the capture-route policy shared with the spec, Flow and
// snapshots (read for GETs, `writeFiles` for mutations; a run's tool bearer is
// authorized against the project's binding). On a team project the lifecycle
// mutations (confirm, withdraw, draft, align) additionally pass the publish
// gates (GitLab scope, scaffold ready, clone not busy) and the Developer+ check
// — both confirm modes included. Create and PATCH edit metadata only and need
// just `writeFiles`, like editing a draft. Mirrored by `od doc req …` and MCP
// `get_requirements` / `list_requirements`.

import type { Express, Request, Response } from 'express';
import { isValidRequirementId, type ApiErrorCode, type JsonValue, type RequirementsAlignRequest, type RequirementsConfirmRequest, type RequirementsConfirmResponse, type RequirementsCreateRequest, type RequirementsDraftRequest, type RequirementsDraftSaveRequest, type RequirementsReidRequest, type RequirementsUpdateRequest, type RequirementsWithdrawRequest } from '@open-design/contracts';

import { projectCaptureRouteContext, type ProjectCaptureRouteAuthorityDeps } from '../spec-snapshots.js';
import { NativeWorkspaceAuthorityError } from '../../services/native-workspace-authority.js';
import { RequirementsDocError, type RequirementsDocContext, type RequirementsDocService, type RequirementsFeishuDeps, type RequirementsGitLabDeps } from '../../services/requirements-doc/index.js';

export interface RegisterRequirementsDocRoutesDeps extends ProjectCaptureRouteAuthorityDeps {
  requirementsDoc: RequirementsDocService;
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
  /**
   * Team projects: runs the publish gates for this request and returns the
   * request-bound publish + member-level calls; `false` = a response was sent;
   * null = not a team project / no GitLab on this daemon.
   */
  gitlabForRequest?: (req: Request, res: Response, project: { id: string; metadata?: Record<string, unknown> | null }) => Promise<RequirementsGitLabDeps | false | null>;
  /** The requester's GitLab level for reads (permissions in the status); undefined = not a team project. */
  memberLevelForRequest?: (req: Request, project: { id: string; metadata?: Record<string, unknown> | null }) => Promise<number | null | undefined | 'no-identity'>;
  /** Request-bound Feishu Hub seam used when confirming a Feishu-backed requirement. */
  feishuForRequest?: (req: Request, res: Response, project: { id: string; metadata?: Record<string, unknown> | null }) => RequirementsFeishuDeps | Promise<RequirementsFeishuDeps | false | null> | null;
  notifyRequirementOutcome?: (req: Request, context: RequirementsDocContext, result: RequirementsConfirmResponse) => Promise<void>;
}

const VERSION_RE = /^[1-9][0-9]{0,5}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

export function registerRequirementsDocRoutes(app: Express, ctx: RegisterRequirementsDocRoutesDeps): void {
  const { authorize, contextFor } = projectCaptureRouteContext(ctx);
  const { sendApiError } = ctx.http;

  const failure = (res: Response, error: unknown) => {
    if (error instanceof RequirementsDocError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message }, ...error.extra });
      return;
    }
    if (error instanceof NativeWorkspaceAuthorityError) return sendApiError(res, error.status, error.code, error.message);
    const coded = error as { code?: unknown; status?: unknown; message?: unknown; details?: unknown; retryable?: unknown; retryAfterSec?: unknown };
    if (typeof coded?.code === 'string' && typeof coded.status === 'number' && coded.status >= 400 && coded.status < 600) {
      if (typeof coded.retryAfterSec === 'number' && Number.isFinite(coded.retryAfterSec) && coded.retryAfterSec > 0) {
        res.setHeader('Retry-After', String(Math.ceil(coded.retryAfterSec)));
      }
      return sendApiError(res, coded.status, coded.code as ApiErrorCode, typeof coded.message === 'string' ? coded.message : 'request refused', {
        ...(coded.details !== undefined ? { details: coded.details as JsonValue } : {}),
        ...(typeof coded.retryable === 'boolean' ? { retryable: coded.retryable } : {}),
      });
    }
    console.warn('[requirements-doc] request failed:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return sendApiError(res, 500, 'INTERNAL_ERROR', 'The requirements document request could not be completed.');
  };

  type Project = { id: string; metadata?: Record<string, unknown> | null };
  /** `scoped`: the route names a requirement (`:reqId`), validated BEFORE anything reads a path. */
  const handle = (write: boolean, operation: (req: Request, res: Response, context: RequirementsDocContext, project: Project) => Promise<unknown>, scoped = true) => async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const reqId = scoped ? String(req.params.reqId ?? '') : undefined;
    if (reqId !== undefined && !isValidRequirementId(reqId)) return sendApiError(res, 400, 'REQ_INVALID_ID', 'invalid requirement id');
    const project = ctx.projectStore.getProject(ctx.db, id) as Project | null;
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    try {
      const workspace = await authorize(req, res, id, write ? { mode: 'write', capability: 'writeFiles' } : { mode: 'read', allowNavigationQuery: true });
      if (workspace === false) return;
      if (project.metadata?.teamMirrorRevokedAt) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      await ctx.awaitGitLabCloneReady?.(req, project);
      res.setHeader('cache-control', 'private, no-store');
      const context = contextFor(req, project, workspace) as RequirementsDocContext;
      return await operation(req, res, reqId !== undefined ? { ...context, reqId } : context, project);
    } catch (error) {
      return failure(res, error);
    }
  };
  const accessOf = (level: number | null | undefined | 'no-identity') => (level === undefined ? undefined : level === 'no-identity' ? { level: null, noIdentity: true as const } : { level });

  // ---- project level (registered before `/:reqId` so `pages` is never read as an id; it is reserved anyway)

  app.get('/api/projects/:id/requirements', handle(false, async (req, res, context, project) => {
    const level = ctx.memberLevelForRequest ? await ctx.memberLevelForRequest(req, project) : undefined;
    const plan = await ctx.requirementsDoc.list(context, accessOf(level));
    const { includeFigSummaries } = await import('../../services/fig-prototype/summary.js');
    includeFigSummaries(ctx.db, context.projectId, plan.requirements);
    return res.json(plan);
  }, false));

  app.post('/api/projects/:id/requirements', handle(true, async (req, res, context) => {
    const body = (req.body ?? {}) as Partial<RequirementsCreateRequest>;
    if (typeof body.title !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'title is required');
    if (body.id !== undefined && typeof body.id !== 'string') return sendApiError(res, 400, 'REQ_INVALID_ID', 'id must be a string');
    if (body.group !== undefined && typeof body.group !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'group must be a string');
    if (body.content !== undefined && typeof body.content !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'content must be a string');
    return res.status(201).json(await ctx.requirementsDoc.create(context, {
      title: body.title,
      ...(body.id !== undefined ? { id: body.id } : {}),
      ...(body.group !== undefined ? { group: body.group } : {}),
      ...(body.order !== undefined ? { order: body.order } : {}),
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.titleI18n !== undefined ? { titleI18n: body.titleI18n } : {}),
      ...(body.groupId !== undefined ? { groupId: body.groupId } : {}),
      ...(body.sections !== undefined ? { sections: body.sections } : {}),
      ...(body.draftPrototypeData !== undefined ? { draftPrototypeData: body.draftPrototypeData } : {}),
      ...(body.feishuDoc !== undefined ? { feishuDoc: body.feishuDoc } : {}),
    }));
  }, false));

  app.get('/api/projects/:id/requirements/pages', handle(false, async (req, res, context) => {
    const file = typeof req.query.file === 'string' && req.query.file.length > 0 ? req.query.file : undefined;
    return res.json(await ctx.requirementsDoc.projectPages(context, file !== undefined ? { file } : {}));
  }, false));

  // ---- one requirement

  app.get('/api/projects/:id/requirements/:reqId', handle(false, async (req, res, context, project) => {
    const level = ctx.memberLevelForRequest ? await ctx.memberLevelForRequest(req, project) : undefined;
    res.set('Cache-Control', 'private, no-store');
    return res.json(await ctx.requirementsDoc.status(context, accessOf(level), true));
  }));

  app.patch('/api/projects/:id/requirements/:reqId', handle(true, async (req, res, context) => {
    const body = (req.body ?? {}) as Partial<RequirementsUpdateRequest>;
    if (body.title !== undefined && typeof body.title !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'title must be a string');
    if (body.group !== undefined && body.group !== null && typeof body.group !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'group must be a string or null');
    if (body.archived !== undefined && typeof body.archived !== 'boolean') return sendApiError(res, 400, 'BAD_REQUEST', 'archived must be a boolean');
    if (body.content !== undefined && typeof body.content !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'content must be a string');
    if (
      body.title === undefined
      && body.group === undefined
      && body.order === undefined
      && body.archived === undefined
      && body.titleI18n === undefined
      && body.groupId === undefined
      && body.sections === undefined
      && body.draftPrototypeData === undefined
      && body.feishuDoc === undefined
      && body.content === undefined
    ) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'nothing to change');
    }
    return res.json(await ctx.requirementsDoc.update(context, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.group !== undefined ? { group: body.group } : {}),
      ...(body.order !== undefined ? { order: body.order } : {}),
      ...(body.archived !== undefined ? { archived: body.archived } : {}),
      ...(body.titleI18n !== undefined ? { titleI18n: body.titleI18n } : {}),
      ...(body.groupId !== undefined ? { groupId: body.groupId } : {}),
      ...(body.sections !== undefined ? { sections: body.sections } : {}),
      ...(body.draftPrototypeData !== undefined ? { draftPrototypeData: body.draftPrototypeData } : {}),
      ...(body.feishuDoc !== undefined ? { feishuDoc: body.feishuDoc } : {}),
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.expectedContentSha256 !== undefined ? { expectedContentSha256: body.expectedContentSha256 } : {}),
    }));
  }));

  app.get('/api/projects/:id/requirements/:reqId/confirm-preview', handle(false, async (req, res, context, project) => {
    const gitlab = ctx.gitlabForRequest ? await ctx.gitlabForRequest(req, res, project) : null;
    if (gitlab === false) return;
    return res.json(await ctx.requirementsDoc.preview(context, gitlab));
  }));

  app.get('/api/projects/:id/requirements/:reqId/versions/:n', handle(false, async (req, res, context) => {
    const raw = String(req.params.n ?? '').replace(/^v/i, '');
    if (!VERSION_RE.test(raw)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid version');
    return res.json(await ctx.requirementsDoc.version(context, Number(raw)));
  }));

  app.get('/api/projects/:id/requirements/:reqId/pages', handle(false, async (_req, res, context) => res.json(await ctx.requirementsDoc.pages(context))));

  app.post('/api/projects/:id/requirements/:reqId/confirm', handle(true, async (req, res, context, project) => {
    const body = (req.body ?? {}) as Partial<RequirementsConfirmRequest>;
    if (body.mode !== 'direct' && body.mode !== 'review') return sendApiError(res, 400, 'BAD_REQUEST', 'mode must be direct or review');
    if (typeof body.expectedContentSha256 !== 'string' || !SHA_RE.test(body.expectedContentSha256)) return sendApiError(res, 400, 'BAD_REQUEST', 'expectedContentSha256 is required');
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 4000)) return sendApiError(res, 400, 'BAD_REQUEST', 'note must be a string of at most 4000 characters');
    if (!context.actor && process.env.OD_MULTI_USER === '1') return sendApiError(res, 401, 'UNAUTHORIZED', 'a signed-in user is required to confirm');
    const gitlab = ctx.gitlabForRequest ? await ctx.gitlabForRequest(req, res, project) : null;
    if (gitlab === false) return;
    const feishu = ctx.feishuForRequest ? await ctx.feishuForRequest(req, res, project) : null;
    if (feishu === false) return;
    if (body.includeOtherChanges !== undefined && typeof body.includeOtherChanges !== 'boolean') return sendApiError(res, 400, 'BAD_REQUEST', 'includeOtherChanges must be a boolean');
    const result = await ctx.requirementsDoc.confirm(context, { mode: body.mode, expectedContentSha256: body.expectedContentSha256, ...(body.note !== undefined ? { note: body.note } : {}), ...(body.includeOtherChanges === true ? { includeOtherChanges: true } : {}) }, gitlab, feishu);
    res.json(result);
    void ctx.notifyRequirementOutcome?.(req, context, result).catch(() => {
      console.warn('[requirements] Could not record a Feishu notification', { projectId: project.id, version: result.version });
    });
  }));

  app.post('/api/projects/:id/requirements/:reqId/withdraw', handle(true, async (req, res, context, project) => {
    const body = (req.body ?? {}) as Partial<RequirementsWithdrawRequest>;
    if (!Number.isInteger(body.version) || (body.version as number) < 1 || (body.version as number) > 999_999) return sendApiError(res, 400, 'BAD_REQUEST', 'version must be a version number');
    const gitlab = ctx.gitlabForRequest ? await ctx.gitlabForRequest(req, res, project) : null;
    if (gitlab === false) return;
    return res.json(await ctx.requirementsDoc.withdraw(context, { version: body.version as number }, gitlab));
  }));

  app.post('/api/projects/:id/requirements/:reqId/pages/align', handle(true, async (req, res, context, project) => {
    const body = (req.body ?? {}) as Partial<RequirementsAlignRequest>;
    if (typeof body.file !== 'string' || body.file.length === 0 || body.file.length > 512 || body.file.split('/').some((seg) => seg === '..' || seg.startsWith('.'))) return sendApiError(res, 400, 'BAD_REQUEST', 'file must be a project page path');
    const gitlab = ctx.gitlabForRequest ? await ctx.gitlabForRequest(req, res, project) : null;
    if (gitlab === false) return;
    return res.json(await ctx.requirementsDoc.align(context, { file: body.file }, gitlab));
  }));

  app.post('/api/projects/:id/requirements/:reqId/reid', handle(true, async (req, res, context) => {
    const body = (req.body ?? {}) as Partial<RequirementsReidRequest>;
    if (body.newId !== undefined && typeof body.newId !== 'string') return sendApiError(res, 400, 'REQ_INVALID_ID', 'newId must be a string');
    return res.json(await ctx.requirementsDoc.reid(context, body.newId !== undefined ? { newId: body.newId } : {}));
  }));

  const handleSaveDraft = async (req: Request, res: Response, context: RequirementsDocContext, project: Project) => {
    const body = (req.body ?? {}) as Partial<RequirementsDraftSaveRequest>;
    if (body.content !== undefined && typeof body.content !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'content must be a string');
    if (body.expectedContentSha256 !== undefined && body.expectedContentSha256 !== null && (typeof body.expectedContentSha256 !== 'string' || !SHA_RE.test(body.expectedContentSha256))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid expectedContentSha256');
    }
    const level = ctx.memberLevelForRequest ? await ctx.memberLevelForRequest(req, project) : undefined;
    return res.json(await ctx.requirementsDoc.saveDraft(context, {
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.expectedContentSha256 !== undefined ? { expectedContentSha256: body.expectedContentSha256 } : {}),
      ...(body.titleI18n !== undefined ? { titleI18n: body.titleI18n } : {}),
      ...(body.groupId !== undefined ? { groupId: body.groupId } : {}),
      ...(body.sections !== undefined ? { sections: body.sections } : {}),
      ...(body.draftPrototypeData !== undefined ? { draftPrototypeData: body.draftPrototypeData } : {}),
      ...(body.feishuDoc !== undefined ? { feishuDoc: body.feishuDoc } : {}),
    }, accessOf(level)));
  };

  app.put('/api/projects/:id/requirements/:reqId/draft', handle(true, handleSaveDraft));

  app.post('/api/projects/:id/requirements/:reqId/draft', handle(true, async (req, res, context, project) => {
    const body = (req.body ?? {}) as Partial<RequirementsDraftRequest> & Partial<RequirementsDraftSaveRequest>;
    if (body.fromVersion === undefined) {
      const hasRichSave =
        body.content !== undefined
        || body.sections !== undefined
        || body.draftPrototypeData !== undefined
        || body.titleI18n !== undefined
        || body.groupId !== undefined
        || body.feishuDoc !== undefined;
      if (hasRichSave) return handleSaveDraft(req, res, context, project);
    }
    if (!Number.isInteger(body.fromVersion) || (body.fromVersion as number) < 1 || (body.fromVersion as number) > 999_999) return sendApiError(res, 400, 'BAD_REQUEST', 'fromVersion must be a version number');
    if (body.expectedContentSha256 !== undefined && body.expectedContentSha256 !== null && (typeof body.expectedContentSha256 !== 'string' || !SHA_RE.test(body.expectedContentSha256))) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid expectedContentSha256');
    const gitlab = ctx.gitlabForRequest ? await ctx.gitlabForRequest(req, res, project) : null;
    if (gitlab === false) return;
    return res.json(await ctx.requirementsDoc.restoreDraft(context, {
      fromVersion: body.fromVersion as number,
      ...(body.expectedContentSha256 !== undefined ? { expectedContentSha256: body.expectedContentSha256 } : {}),
    }, gitlab));
  }));
}
