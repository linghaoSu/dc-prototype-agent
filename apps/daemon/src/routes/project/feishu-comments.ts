/**
 * Feishu requirement comments — specs/current/feishu-requirements.md (§3, §4, §7 Step 4).
 *
 *   GET  /api/projects/:id/requirements/:reqId/comments
 *   POST /api/projects/:id/requirements/:reqId/comments
 *   POST /api/projects/:id/requirements/:reqId/comments/:cid/resolve
 *
 * Resolves `docs/requirements/<reqId>/requirement.json` -> `feishu.docToken`,
 * enforces project read (GET) / comment write (POST) permission, refuses tool tokens,
 * and proxies live comment operations to the Hub with the caller's control key.
 * Comment bodies are NEVER written to git or logged.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  FEISHU_DOC_ERROR_CODES,
  FEISHU_LINK_ERROR_CODES,
  isFeishuCommentSolvedFilter,
  isValidRequirementId,
  requirementsMetaPath,
  type ApiErrorCode,
  type FeishuCommentCreateOrReplyResponse,
  type FeishuCommentResolveResponse,
  type FeishuCommentSolvedFilter,
  type FeishuCommentsListResponse,
  type FeishuDocComment,
  type FeishuDocHubErrorCode,
  type FeishuHubErrorCode,
} from '@open-design/contracts';

import { isHubUnavailable, type HubHttpResult } from '../../auth/hub-client.js';
import type { HubTarget, HubTargetOutcome } from '../../auth/hub-target.js';
import type { RunActor } from '../../auth/principal.js';
import type { AuthorizeProjectRequest } from '../../collab/project-request-authority.js';
import { getProject } from '../../db.js';
import { sendApiError } from '../../http/api-errors.js';
import { isGitLabBacked, isSafeId, readProjectFile } from '../../projects.js';
import type { ProjectHistoryService } from '../../services/project-history/index.js';
import { mapHubFailure } from '../user-settings.js';
import { feishuCommentSyncEnabled } from './feishu-bot.js';

export interface RegisterFeishuCommentsRoutesDeps {
  multiUser: boolean;
  db: Parameters<typeof getProject>[0];
  projectsRoot: string;
  hubTargetFor: (req: Request) => HubTargetOutcome;
  clearSessionCookie: (res: Response) => void;
  authorizeProjectRequest: AuthorizeProjectRequest;
  runActorForRequest: (req: Request) => RunActor | null;
  readProjectFile?: typeof readProjectFile;
  projectHistory?: Pick<ProjectHistoryService, 'list' | 'blob'> | null;
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
}

const DOC_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
// eslint-disable-next-line no-control-regex
const COMMENT_ID_PATTERN = /^[^\s\u0000-\u001f\u007f/\\]{1,256}$/;
const MAX_COMMENT_TEXT_CHARS = 8000;

export const FEISHU_COMMENTS_CREATE_MAX_BODY_BYTES = 32 * 1024;
export const FEISHU_COMMENTS_RESOLVE_MAX_BODY_BYTES = 2 * 1024;
export const FEISHU_COMMENTS_CREATE_PATH_RE =
  /^\/api\/projects\/[^/]+\/requirements\/[^/]+\/comments\/?$/u;
export const FEISHU_COMMENTS_RESOLVE_PATH_RE =
  /^\/api\/projects\/[^/]+\/requirements\/[^/]+\/comments\/[^/]+\/resolve\/?$/u;

const parseCreateBody = express.json({ limit: FEISHU_COMMENTS_CREATE_MAX_BODY_BYTES });
const parseResolveBody = express.json({ limit: FEISHU_COMMENTS_RESOLVE_MAX_BODY_BYTES });

/**
 * Claims Feishu requirement comment POST bodies before the daemon's generic 4 MiB parser
 * so oversized payloads are rejected with 413 PAYLOAD_TOO_LARGE at the 32 KiB / 2 KiB limits.
 */
export function feishuCommentsBodyParser(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'POST') {
    next();
    return;
  }
  const parser = FEISHU_COMMENTS_CREATE_PATH_RE.test(req.path)
    ? parseCreateBody
    : FEISHU_COMMENTS_RESOLVE_PATH_RE.test(req.path)
      ? parseResolveBody
      : null;
  if (!parser) {
    next();
    return;
  }
  parser(req, res, (error?: unknown) => {
    if (!error) {
      next();
      return;
    }
    const errType = (error as { type?: unknown } | null)?.type;
    if (errType === 'entity.too.large') {
      res.setHeader('Cache-Control', 'no-store');
      sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', 'request payload is too large');
      return;
    }
    if (errType === 'entity.parse.failed') {
      res.setHeader('Cache-Control', 'no-store');
      sendApiError(res, 400, 'BAD_REQUEST', 'invalid JSON request body');
      return;
    }
    next(error);
  });
}

function is2xx(result: HubHttpResult): boolean {
  return result.status >= 200 && result.status < 300;
}

function responseBody(result: HubHttpResult): unknown {
  return result.status === 0 ? null : (result as { body: unknown }).body;
}

function linkErrorCode(result: HubHttpResult): FeishuHubErrorCode | null {
  const b = responseBody(result);
  const code = b && typeof b === 'object' ? (b as { error?: unknown }).error : undefined;
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(FEISHU_LINK_ERROR_CODES, code)
    ? (code as FeishuHubErrorCode)
    : null;
}

function extractDocToken(rawJson: string): string | null {
  try {
    const parsed = JSON.parse(rawJson) as { feishu?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const feishu = parsed.feishu;
    if (!feishu || typeof feishu !== 'object' || Array.isArray(feishu)) return null;
    const token = (feishu as { docToken?: unknown }).docToken;
    if (typeof token !== 'string') return null;
    const trimmed = token.trim();
    return DOC_TOKEN_PATTERN.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

function isFileNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  const status = (error as { status?: unknown }).status;
  return (
    code === 'ENOENT'
    || code === 'ENOTDIR'
    || code === 'NOT_FOUND'
    || code === 'HISTORY_FILE_NOT_IN_VERSION'
    || status === 404
  );
}

function sendTypedLookupError(res: Response, error: unknown): void {
  const coded = error as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (coded && typeof coded.code === 'string' && typeof coded.status === 'number' && coded.status >= 400 && coded.status < 600) {
    sendApiError(
      res,
      coded.status,
      coded.code as ApiErrorCode,
      typeof coded.message === 'string' ? coded.message : 'request refused',
    );
    return;
  }
  sendApiError(res, 500, 'INTERNAL_ERROR', 'could not resolve requirement Feishu document');
}

export function registerFeishuCommentsRoutes(app: Express, deps: RegisterFeishuCommentsRoutesDeps): void {
  const readFile = deps.readProjectFile ?? readProjectFile;

  function resolveHubTarget(req: Request, res: Response): { target: HubTarget; viaCookie: boolean } | null {
    if (!deps.multiUser) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'Feishu comments are available on a multi-user Design Loom server only');
      return null;
    }
    if ((req as { toolGrant?: unknown }).toolGrant) {
      sendApiError(res, 403, 'USER_PRINCIPAL_REQUIRED', 'a run tool token cannot access Feishu comments directly');
      return null;
    }
    const outcome = deps.hubTargetFor(req);
    if (!outcome.ok) {
      sendApiError(res, outcome.status, outcome.code, outcome.message);
      return null;
    }
    if (!outcome.target.hub.feishu) {
      sendApiError(res, 404, 'FEISHU_NOT_CONFIGURED', 'this hub has no Feishu integration');
      return null;
    }
    return { target: outcome.target, viaCookie: outcome.principal.via === 'cookie' };
  }

  function failHub(res: Response, ctx: { target: HubTarget; viaCookie: boolean }, result: HubHttpResult): void {
    if (result.status === 401) {
      ctx.target.onUnauthorized();
      if (ctx.viaCookie) deps.clearSessionCookie(res);
    }
    const raw = responseBody(result) as { error?: unknown; reason?: unknown; missing?: unknown; retryAfterSec?: unknown; feishuCode?: unknown } | null;
    const docCode = typeof raw?.error === 'string' && Object.prototype.hasOwnProperty.call(FEISHU_DOC_ERROR_CODES, raw.error)
      ? (raw.error as FeishuDocHubErrorCode)
      : null;
    if (docCode && !isHubUnavailable(result) && result.status !== 401) {
      const spec = FEISHU_DOC_ERROR_CODES[docCode];
      const details: { reason?: string; missing?: string[]; feishuCode?: number; retryAfterSec?: number } = {};
      if (typeof raw?.reason === 'string') details.reason = raw.reason.slice(0, 64);
      if (Array.isArray(raw?.missing)) details.missing = raw.missing.filter((m): m is string => typeof m === 'string').slice(0, 64);
      if (typeof raw?.feishuCode === 'number') details.feishuCode = raw.feishuCode;
      if (typeof raw?.retryAfterSec === 'number') {
        details.retryAfterSec = raw.retryAfterSec;
        res.setHeader('Retry-After', String(raw.retryAfterSec));
      }
      sendApiError(res, spec.status, spec.code, `feishu: ${docCode}`, {
        details,
        ...(spec.status === 503 || spec.status === 429 ? { retryable: true } : {}),
      });
      return;
    }
    const linkCode = linkErrorCode(result);
    if (linkCode && !isHubUnavailable(result)) {
      const spec = FEISHU_LINK_ERROR_CODES[linkCode];
      sendApiError(res, spec.status, spec.code, `feishu: ${linkCode}`, spec.status === 503 ? { retryable: true } : {});
      return;
    }
    const mapped = mapHubFailure(result, 'multi-user');
    sendApiError(res, mapped.status, mapped.code, mapped.message, {
      details: { ...mapped.details },
      ...(mapped.details.retryable ? { retryable: true } : {}),
    });
  }

  async function resolveRequirementDocToken(
    req: Request,
    project: { id: string; metadata?: Record<string, unknown> | null },
    reqId: string,
  ): Promise<string | null> {
    const actor = deps.runActorForRequest(req);
    const metaRel = requirementsMetaPath(reqId);
    try {
      const file = await readFile(deps.projectsRoot, project.id, metaRel, project.metadata ?? undefined, { actor });
      return extractDocToken(file.buffer.toString('utf8'));
    } catch (error) {
      if (!isFileNotFoundError(error)) throw error;
      // Fall back to the team branch when the requirement metadata has not been checked out locally.
    }
    if (deps.multiUser && deps.projectHistory && isGitLabBacked(project.metadata as never)) {
      const g = (project.metadata as { gitlab?: { defaultBranch?: unknown } } | null)?.gitlab;
      const teamRef = typeof g?.defaultBranch === 'string' && g.defaultBranch ? g.defaultBranch : 'main';
      try {
        const head = (await deps.projectHistory.list(project as { id: string; metadata: Record<string, unknown> }, { actor, ref: teamRef, limit: 1 })).current;
        if (head) {
          const { buffer } = await deps.projectHistory.blob(project as { id: string; metadata: Record<string, unknown> }, head, metaRel, { actor });
          return extractDocToken(buffer.toString('utf8'));
        }
      } catch (error) {
        if (!isFileNotFoundError(error)) throw error;
        return null;
      }
    }
    return null;
  }

  async function prepareContext(
    req: Request,
    res: Response,
    write: boolean,
  ): Promise<{ ctx: { target: HubTarget; viaCookie: boolean }; reqId: string; docToken: string } | null> {
    res.setHeader('Cache-Control', 'no-store');
    const projectId = String(req.params.id ?? '');
    const reqId = String(req.params.reqId ?? '');
    if (!isSafeId(projectId)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id');
      return null;
    }
    if (!isValidRequirementId(reqId)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'invalid requirement id');
      return null;
    }
    if (!deps.multiUser) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'Feishu comments are available on a multi-user Design Loom server only');
      return null;
    }
    const project = getProject(deps.db, projectId) as { id: string; metadata?: Record<string, unknown> | null } | null;
    if (!project || project.metadata?.teamMirrorRevokedAt) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
      return null;
    }
    if ((req as { toolGrant?: unknown }).toolGrant) {
      sendApiError(res, 403, 'USER_PRINCIPAL_REQUIRED', 'a run tool token cannot access Feishu comments directly');
      return null;
    }
    const allowed = await deps.authorizeProjectRequest(
      req,
      res,
      projectId,
      write ? { mode: 'write', capability: 'comment' } : { mode: 'read' },
    );
    if (!allowed) return null;

    const ctx = resolveHubTarget(req, res);
    if (!ctx) return null;

    let docToken: string | null;
    try {
      await deps.awaitGitLabCloneReady?.(req, project);
      docToken = await resolveRequirementDocToken(req, project, reqId);
    } catch (error) {
      sendTypedLookupError(res, error);
      return null;
    }
    if (!docToken) {
      sendApiError(res, 404, 'FEISHU_DOC_NOT_FOUND', `requirement ${reqId} has no linked Feishu document`);
      return null;
    }
    return { ctx, reqId, docToken };
  }

  app.get('/api/projects/:id/requirements/:reqId/comments', async (req, res) => {
    const rawSolved = req.query.solved;
    const solved: FeishuCommentSolvedFilter | null = rawSolved === undefined
      ? 'false'
      : (isFeishuCommentSolvedFilter(rawSolved) ? rawSolved : null);
    if (!solved) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'solved must be false, true, or all');
    }

    const prepared = await prepareContext(req, res, false);
    if (!prepared) return;

    const result = await prepared.ctx.target.hub.feishu!(prepared.ctx.target.controlKey, {
      method: 'POST',
      path: '/docs/comments',
      body: { doc: prepared.docToken, includeSolved: solved !== 'false' },
    });
    if (!is2xx(result)) return failHub(res, prepared.ctx, result);

    const b = responseBody(result) as { items?: unknown } | null;
    if (!b || !Array.isArray(b.items)) {
      return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'the hub returned an invalid comments response', { retryable: true });
    }
    const rawItems = b.items as FeishuDocComment[];
    const items = solved === 'all'
      ? rawItems
      : solved === 'true'
        ? rawItems.filter((item) => item?.solved === true)
        : rawItems.filter((item) => item?.solved !== true);

    const autoRefresh = feishuCommentSyncEnabled(deps.db, String(req.params.id));
    const payload: FeishuCommentsListResponse = {
      reqId: prepared.reqId,
      docToken: prepared.docToken,
      solved,
      items,
      ...(autoRefresh ? { autoRefresh: true } : {}),
    };
    return res.json(payload);
  });

  app.post('/api/projects/:id/requirements/:reqId/comments', feishuCommentsBodyParser, async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'request body must be a JSON object');
    }
    const rawText = (body as { text?: unknown }).text;
    const rawReplyTo = (body as { replyTo?: unknown }).replyTo;
    if (typeof rawText !== 'string' || rawText.trim().length === 0 || rawText.length > MAX_COMMENT_TEXT_CHARS) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 400, 'VALIDATION_FAILED', `text must be a non-empty string of at most ${MAX_COMMENT_TEXT_CHARS} characters`);
    }
    let replyTo: string | undefined;
    if (rawReplyTo !== undefined) {
      if (typeof rawReplyTo !== 'string' || !COMMENT_ID_PATTERN.test(rawReplyTo)) {
        res.setHeader('Cache-Control', 'no-store');
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'replyTo must be a valid comment id');
      }
      replyTo = rawReplyTo;
    }

    const prepared = await prepareContext(req, res, true);
    if (!prepared) return;

    if (replyTo !== undefined) {
      const result = await prepared.ctx.target.hub.feishu!(prepared.ctx.target.controlKey, {
        method: 'POST',
        path: '/docs/comment-reply',
        body: { doc: prepared.docToken, commentId: replyTo, text: rawText },
      });
      if (!is2xx(result)) return failHub(res, prepared.ctx, result);
      const b = responseBody(result) as { replyId?: unknown } | null;
      if (typeof b?.replyId !== 'string' || b.replyId.length === 0) {
        return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'the hub returned no reply id', { retryable: true });
      }
      const payload: FeishuCommentCreateOrReplyResponse = {
        action: 'reply',
        commentId: replyTo,
        replyId: b.replyId,
      };
      return res.json(payload);
    }

    const result = await prepared.ctx.target.hub.feishu!(prepared.ctx.target.controlKey, {
      method: 'POST',
      path: '/docs/comment-create',
      body: { doc: prepared.docToken, text: rawText },
    });
    if (!is2xx(result)) return failHub(res, prepared.ctx, result);
    const b = responseBody(result) as { commentId?: unknown } | null;
    if (typeof b?.commentId !== 'string' || b.commentId.length === 0) {
      return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'the hub returned no comment id', { retryable: true });
    }
    const payload: FeishuCommentCreateOrReplyResponse = {
      action: 'create',
      commentId: b.commentId,
    };
    return res.status(201).json(payload);
  });

  app.post('/api/projects/:id/requirements/:reqId/comments/:cid/resolve', feishuCommentsBodyParser, async (req, res) => {
    const cid = String(req.params.cid ?? '');
    if (!COMMENT_ID_PATTERN.test(cid)) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'invalid comment id');
    }
    const body = req.body === undefined ? {} : req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'request body must be a JSON object');
    }
    const rawSolved = (body as { solved?: unknown }).solved;
    if (rawSolved !== undefined && typeof rawSolved !== 'boolean') {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'solved must be a boolean');
    }
    const solved = rawSolved === undefined ? true : rawSolved;

    const prepared = await prepareContext(req, res, true);
    if (!prepared) return;

    const result = await prepared.ctx.target.hub.feishu!(prepared.ctx.target.controlKey, {
      method: 'POST',
      path: '/docs/comment-resolve',
      body: { doc: prepared.docToken, commentId: cid, solved },
    });
    if (!is2xx(result)) return failHub(res, prepared.ctx, result);
    const b = responseBody(result) as { solved?: unknown } | null;
    const payload: FeishuCommentResolveResponse = {
      commentId: cid,
      solved: typeof b?.solved === 'boolean' ? b.solved : solved,
    };
    return res.json(payload);
  });
}
