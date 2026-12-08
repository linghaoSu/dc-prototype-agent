/**
 * Browser-safe Feishu spaces & wiki nodes proxy:
 *
 *   GET /api/user/feishu/spaces
 *   GET /api/user/feishu/spaces/:spaceId/nodes
 *
 * Wraps the Hub's `/api/v1/me/feishu/docs/spaces` and `/docs/nodes` endpoints
 * via `hubTargetFor` so browser requests (which carry `Origin` / `Sec-Fetch-Site`
 * and are intentionally rejected by the CLI debug surface `POST /api/user/feishu/docs/:op`)
 * can browse spaces and nodes without hitting the Hub directly.
 */
import type { Express, Request, Response } from 'express';
import {
  FEISHU_DOC_ERROR_CODES,
  FEISHU_LINK_ERROR_CODES,
  USER_FEISHU_SPACES_PATH,
  type FeishuDocHubErrorCode,
  type FeishuHubErrorCode,
  type FeishuSpaceNodesResponse,
  type FeishuSpacesResponse,
  type FeishuWikiNode,
  type FeishuWikiSpace,
  type JsonValue,
} from '@open-design/contracts';

import { isHubUnavailable, type HubHttpResult } from '../auth/hub-client.js';
import type { HubTarget } from '../auth/hub-target.js';
import { sendApiError } from '../http/api-errors.js';
import { mapHubFailure, type RegisterUserSettingsRoutesDeps } from './user-settings.js';

export type RegisterFeishuSpacesRoutesDeps = Pick<
  RegisterUserSettingsRoutesDeps,
  'multiUser' | 'hubTargetFor' | 'clearSessionCookie'
>;

const SPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const NODE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// Feishu opaque pagination cursors can contain base64/URL-safe characters such as `+`, `/`, `.`, `=`, `:`.
const PAGE_TOKEN_PATTERN = /^[^\s\x00-\x1f]{1,512}$/;

function is2xx(result: HubHttpResult): boolean {
  return result.status >= 200 && result.status < 300;
}

function responseBody(result: HubHttpResult): unknown {
  return result.status === 0 ? null : (result as { body: unknown }).body;
}

export function registerFeishuSpacesRoutes(app: Express, deps: RegisterFeishuSpacesRoutesDeps): void {
  const mode = deps.multiUser ? 'multi-user' : 'local';

  function resolveTarget(req: Request, res: Response): { target: HubTarget; viaCookie: boolean } | null {
    res.setHeader('Cache-Control', 'no-store');
    if (!deps.multiUser) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'Feishu is available on a multi-user Design Loom server only');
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
    const b = responseBody(result) as {
      error?: unknown;
      reason?: unknown;
      missing?: unknown;
      feishuCode?: unknown;
      retryAfterSec?: unknown;
    } | null;
    const rawCode = typeof b?.error === 'string' ? b.error : null;

    if (rawCode && !isHubUnavailable(result) && result.status !== 401) {
      if (Object.prototype.hasOwnProperty.call(FEISHU_DOC_ERROR_CODES, rawCode)) {
        const spec = FEISHU_DOC_ERROR_CODES[rawCode as FeishuDocHubErrorCode];
        const details: Record<string, JsonValue> = {};
        if (typeof b?.reason === 'string') details.reason = b.reason.slice(0, 64);
        if (Array.isArray(b?.missing)) details.missing = b.missing.filter((m): m is string => typeof m === 'string').slice(0, 64);
        if (typeof b?.feishuCode === 'number') details.feishuCode = b.feishuCode;
        if (typeof b?.retryAfterSec === 'number' && Number.isFinite(b.retryAfterSec) && b.retryAfterSec > 0) {
          const secs = Math.ceil(b.retryAfterSec);
          details.retryAfterSec = secs;
          res.setHeader('Retry-After', String(secs));
        }
        sendApiError(res, spec.status, spec.code, `feishu: ${rawCode}`, {
          details,
          ...(spec.status === 503 || spec.status === 429 ? { retryable: true } : {}),
        });
        return;
      }
      if (Object.prototype.hasOwnProperty.call(FEISHU_LINK_ERROR_CODES, rawCode)) {
        const spec = FEISHU_LINK_ERROR_CODES[rawCode as FeishuHubErrorCode];
        sendApiError(res, spec.status, spec.code, `feishu: ${rawCode}`, spec.status === 503 ? { retryable: true } : {});
        return;
      }
    }

    const mapped = mapHubFailure(result, mode);
    sendApiError(res, mapped.status, mapped.code, mapped.message, {
      details: { ...mapped.details },
      ...(mapped.details.retryable ? { retryable: true } : {}),
    });
  }

  app.get(USER_FEISHU_SPACES_PATH, async (req, res) => {
    const ctx = resolveTarget(req, res);
    if (!ctx) return;
    const rawPageToken = typeof req.query.pageToken === 'string' ? req.query.pageToken.trim() : '';
    if (rawPageToken && !PAGE_TOKEN_PATTERN.test(rawPageToken)) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'invalid pageToken');
    }
    const result = await ctx.target.hub.feishu!(ctx.target.controlKey, {
      method: 'POST',
      path: '/docs/spaces',
      body: rawPageToken ? { pageToken: rawPageToken } : {},
    });
    if (!is2xx(result)) return failHub(res, ctx, result);
    const b = responseBody(result) as { items?: unknown; pageToken?: unknown } | null;
    const items = Array.isArray(b?.items) ? (b!.items as FeishuWikiSpace[]) : [];
    const payload: FeishuSpacesResponse = {
      items,
      pageToken: typeof b?.pageToken === 'string' ? b.pageToken : null,
    };
    res.json(payload);
  });

  app.get(`${USER_FEISHU_SPACES_PATH}/:spaceId/nodes`, async (req, res) => {
    const ctx = resolveTarget(req, res);
    if (!ctx) return;
    const spaceId = String(req.params.spaceId ?? '').trim();
    if (!SPACE_ID_PATTERN.test(spaceId)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid spaceId');
    }
    const parentNodeTokenRaw = typeof req.query.parentNodeToken === 'string' ? req.query.parentNodeToken.trim() : '';
    if (parentNodeTokenRaw && !NODE_TOKEN_PATTERN.test(parentNodeTokenRaw)) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'invalid parentNodeToken');
    }
    const rawPageToken = typeof req.query.pageToken === 'string' ? req.query.pageToken.trim() : '';
    if (rawPageToken && !PAGE_TOKEN_PATTERN.test(rawPageToken)) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'invalid pageToken');
    }
    const body: Record<string, unknown> = { spaceId };
    if (parentNodeTokenRaw) body.parentNodeToken = parentNodeTokenRaw;
    if (rawPageToken) body.pageToken = rawPageToken;

    const result = await ctx.target.hub.feishu!(ctx.target.controlKey, {
      method: 'POST',
      path: '/docs/nodes',
      body,
    });
    if (!is2xx(result)) return failHub(res, ctx, result);
    const b = responseBody(result) as { items?: unknown; pageToken?: unknown } | null;
    const items = Array.isArray(b?.items) ? (b!.items as FeishuWikiNode[]) : [];
    const payload: FeishuSpaceNodesResponse = {
      spaceId,
      parentNodeToken: parentNodeTokenRaw || null,
      items,
      pageToken: typeof b?.pageToken === 'string' ? b.pageToken : null,
    };
    res.json(payload);
  });
}
