/**
 * `/api/user/feishu*` — the signed-in user's own Feishu link, proxied to the
 * hub (docs/next/feishu.md §4). Same principal rule as every `/api/user/*`
 * route (`hubTargetFor`); the hub owns tokens, state and audit.
 *
 *   GET    /api/user/feishu            hub GET    /me/feishu          → FeishuLinkStatus
 *   POST   /api/user/feishu/onboard    hub POST   /me/feishu/onboard  → FeishuOnboardSession (QR method)
 *   GET    /api/user/feishu/onboard/:id   (read)   DELETE … (cancel)
 *   POST   /api/user/feishu/link       hub POST   /me/feishu/link     → { authorizeUrl, expiresAt }
 *   DELETE /api/user/feishu            hub DELETE /me/feishu          → FeishuLinkStatus
 *   GET    /api/user/feishu/callback   hub POST   /me/feishu/callback → 302 /settings?feishu=<result>
 *   POST   /api/user/feishu/authorize  hub POST   /me/feishu/authorize → FeishuAuthorizeSession (second scan)
 *   GET|DELETE /api/user/feishu/authorize/:id
 *   POST   /api/user/feishu/docs/:op   hub POST   /me/feishu/docs/:op → op result (specs/current/feishu-requirements.md §9)
 *
 * The callback is the redirect URL registered in the Feishu console. It runs
 * in the browser's own session, so the hub can refuse a state another user
 * created (login CSRF). Code and state are forwarded once. The daemon keeps
 * only a state hash when Workbench supplies a project selection to restore.
 */
import { createHash } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import {
  ADMIN_FEISHU_WRITE_ALLOWLIST_PATH,
  FEISHU_DOC_ERROR_CODES,
  FEISHU_LINK_ERROR_CODES,
  isFeishuAuthorizationExtension,
  isFeishuDocOp,
  pickFeishuAuthorizeSession,
  USER_FEISHU_AUTHORIZE_PATH,
  USER_FEISHU_DOCS_PATH,
  type FeishuDocHubErrorCode,
  FEISHU_RETURN_PATH,
  FEISHU_RETURN_QUERY,
  pickFeishuLinkStatus,
  pickFeishuOnboardSession,
  USER_FEISHU_ONBOARD_PATH,
  USER_FEISHU_CALLBACK_PATH,
  USER_FEISHU_LINK_PATH,
  USER_FEISHU_PATH,
  type FeishuHubErrorCode,
  type FeishuReturnResult,
} from '@open-design/contracts';

import { isSameDaemonOrigin } from '../auth/csrf.js';
import { isHubUnavailable, type HubHttpResult } from '../auth/hub-client.js';
import type { HubTarget, HubTargetPrincipal } from '../auth/hub-target.js';
import { sendApiError } from '../http/api-errors.js';
import { mapHubFailure, type RegisterUserSettingsRoutesDeps } from './user-settings.js';

export type RegisterFeishuLinkRoutesDeps = Pick<RegisterUserSettingsRoutesDeps, 'multiUser' | 'hubTargetFor' | 'isLocalSameOrigin' | 'clearSessionCookie'> & {
  /** Daemon public origin for validating same-origin CLI cookie sessions on `/api/user/feishu/docs/:op`. */
  publicOrigin?: string;
  /**
   * Project authority for `/api/projects/:id/feishu/target`: `read` to see the
   * location, `manage` (project-level write) to set it. Answers the refusal
   * itself and returns false. Absent → the project routes are not registered.
   */
  authorizeProject?: (req: Request, res: Response, projectId: string, mode: 'read' | 'manage') => Promise<boolean>;
};

const SCOPE_GROUP_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const ONBOARD_ID_PATTERN = /^[0-9a-f]{32}$/;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const SETTINGS_RETURN_TTL_MS = 10 * 60_000;
const SETTINGS_RETURN_LIMIT = 5_000;

type FeishuTarget = { target: HubTarget; principal: HubTargetPrincipal };

function oauthStateHash(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

function hubError(result: HubHttpResult): FeishuHubErrorCode | null {
  if (result.status === 0) return null;
  const body = (result as { body: unknown }).body;
  const code = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(FEISHU_LINK_ERROR_CODES, code) ? (code as FeishuHubErrorCode) : null;
}

function is2xx(result: HubHttpResult): boolean {
  return result.status >= 200 && result.status < 300;
}

function body(result: HubHttpResult): unknown {
  return result.status === 0 ? null : (result as { body: unknown }).body;
}

export function registerFeishuLinkRoutes(app: Express, deps: RegisterFeishuLinkRoutesDeps): void {
  const mode = deps.multiUser ? 'multi-user' : 'local';
  const settingsReturns = new Map<string, { projectId: string; hubUserId: string; sessionId: string; expiresAt: number }>();

  /** Resolve the caller's hub target, or answer and return null. */
  function target(req: Request, res: Response): FeishuTarget | null {
    res.setHeader('Cache-Control', 'no-store');
    // A single-user daemon admits every loopback request, including an agent
    // child's (process isolation shares the host), and acts with the machine
    // owner's hub key: an agent could start a scan that links ITS scanner to
    // the owner, or unlink. Feishu linking therefore exists on a multi-user
    // daemon only, where an agent holds a tool token (a service principal that
    // `hubTargetFor` refuses) and never the user's cookie or control key.
    if (!deps.multiUser) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'Feishu linking is available on a multi-user Design Loom server only');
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
    return outcome;
  }

  /** Forward a non-2xx hub answer (a 401 also kills the credential that produced it). */
  function fail(res: Response, ctx: FeishuTarget, result: HubHttpResult): void {
    if (result.status === 401) {
      ctx.target.onUnauthorized();
      if (ctx.principal.via === 'cookie') deps.clearSessionCookie(res);
    }
    const known = hubError(result);
    if (known && !isHubUnavailable(result)) {
      const spec = FEISHU_LINK_ERROR_CODES[known];
      return void sendApiError(res, spec.status, spec.code, `feishu: ${known}`, spec.status === 503 ? { retryable: true } : {});
    }
    const mapped = mapHubFailure(result, mode);
    sendApiError(res, mapped.status, mapped.code, mapped.message, { details: { ...mapped.details }, ...(mapped.details.retryable ? { retryable: true } : {}) });
  }

  app.get(USER_FEISHU_PATH, async (req, res) => {
    const ctx = target(req, res);
    if (!ctx) return;
    const result = await ctx.target.hub.feishu!(ctx.target.controlKey, { method: 'GET', path: '' });
    if (!is2xx(result)) return fail(res, ctx, result);
    res.json(pickFeishuLinkStatus(body(result)));
  });

  app.post(USER_FEISHU_LINK_PATH, express.json({ limit: '2kb' }), async (req, res) => {
    const ctx = target(req, res);
    if (!ctx) return;
    const { scopeGroups: raw, returnProjectId } = (req.body ?? {}) as { scopeGroups?: unknown; returnProjectId?: unknown };
    if (raw !== undefined && (!Array.isArray(raw) || raw.length > 16 || !raw.every((g) => typeof g === 'string' && SCOPE_GROUP_PATTERN.test(g)))) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'scopeGroups must be a list of scope group names');
    }
    if (returnProjectId !== undefined && (typeof returnProjectId !== 'string' || !PROJECT_ID_PATTERN.test(returnProjectId))) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'returnProjectId must be a project id');
    }
    const result = await ctx.target.hub.feishu!(ctx.target.controlKey, { method: 'POST', path: '/link', body: raw === undefined ? {} : { scopeGroups: raw } });
    if (!is2xx(result)) return fail(res, ctx, result);
    const b = body(result) as { authorizeUrl?: unknown; expiresAt?: unknown } | null;
    if (typeof b?.authorizeUrl !== 'string' || !/^https?:\/\//.test(b.authorizeUrl)) {
      return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'the hub returned no authorization URL');
    }
    const expiresAt = typeof b.expiresAt === 'string' ? b.expiresAt : '';
    if (returnProjectId && ctx.principal.via === 'cookie' && URL.canParse(b.authorizeUrl)) {
      const state = new URL(b.authorizeUrl).searchParams.get('state');
      const now = Date.now();
      const deadline = Math.min(Date.parse(expiresAt), now + SETTINGS_RETURN_TTL_MS);
      if (state && state.length <= 256 && deadline > now) {
        for (const [key, pending] of settingsReturns) {
          if (pending.expiresAt <= now) settingsReturns.delete(key);
        }
        if (settingsReturns.size >= SETTINGS_RETURN_LIMIT) {
          const oldest = settingsReturns.keys().next();
          if (!oldest.done) settingsReturns.delete(oldest.value);
        }
        settingsReturns.set(oauthStateHash(state), {
          projectId: returnProjectId,
          hubUserId: ctx.target.hubUserId,
          sessionId: ctx.principal.sessionId,
          expiresAt: deadline,
        });
      }
    }
    res.json({ authorizeUrl: b.authorizeUrl, expiresAt });
  });

  // QR method: the hub runs Feishu's registration device flow; the session
  // view carries the QR URL and a status word, never the device code or secret.
  const sendSession = (res: Response, result: HubHttpResult) => {
    const session = pickFeishuOnboardSession(body(result));
    if (!session) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'the hub returned no onboarding session');
    res.json(session);
  };

  app.post(USER_FEISHU_ONBOARD_PATH, express.json({ limit: '1kb' }), async (req, res) => {
    const ctx = target(req, res);
    if (!ctx) return;
    const relink = req.body && typeof req.body === 'object' && (req.body as { relink?: unknown }).relink === true;
    const result = await ctx.target.hub.feishu!(ctx.target.controlKey, { method: 'POST', path: '/onboard', body: relink ? { relink: true } : {} });
    if (!is2xx(result)) return fail(res, ctx, result);
    sendSession(res, result);
  });

  for (const method of ['GET', 'DELETE'] as const) {
    const register = method === 'GET' ? app.get.bind(app) : app.delete.bind(app);
    register(`${USER_FEISHU_ONBOARD_PATH}/:id`, async (req: Request, res: Response) => {
      const ctx = target(req, res);
      if (!ctx) return;
      const id = String(req.params.id);
      if (!ONBOARD_ID_PATTERN.test(id)) return sendApiError(res, 404, 'FEISHU_ONBOARD_NOT_FOUND', 'no such Feishu linking session');
      const result = await ctx.target.hub.feishu!(ctx.target.controlKey, { method, path: `/onboard/${id}` });
      if (!is2xx(result)) return fail(res, ctx, result);
      sendSession(res, result);
    });
  }

  // ---- Second scan + document operations (specs/current/feishu-requirements.md) ----------
  // The hub runs every Feishu call; these routes forward the signed-in user's
  // request and the hub's answer. A run's tool token is a service principal,
  // refused by `hubTargetFor`; no Feishu token ever passes through here.
  function failDoc(res: Response, ctx: FeishuTarget, result: HubHttpResult): void {
    const b = body(result) as { error?: unknown; reason?: unknown; missing?: unknown; retryAfterSec?: unknown; feishuCode?: unknown } | null;
    const code = typeof b?.error === 'string' && Object.prototype.hasOwnProperty.call(FEISHU_DOC_ERROR_CODES, b.error) ? (b.error as FeishuDocHubErrorCode) : null;
    if (!code || isHubUnavailable(result) || result.status === 401) return fail(res, ctx, result);
    const spec = FEISHU_DOC_ERROR_CODES[code];
    const details: { reason?: string; missing?: string[]; feishuCode?: number; retryAfterSec?: number } = {};
    if (typeof b?.reason === 'string') details.reason = b.reason.slice(0, 64);
    if (Array.isArray(b?.missing)) details.missing = b.missing.filter((m): m is string => typeof m === 'string').slice(0, 64);
    if (typeof b?.feishuCode === 'number') details.feishuCode = b.feishuCode;
    if (typeof b?.retryAfterSec === 'number') {
      details.retryAfterSec = b.retryAfterSec;
      res.setHeader('Retry-After', String(b.retryAfterSec));
    }
    sendApiError(res, spec.status, spec.code, `feishu: ${code}`, { details, ...(spec.status === 503 || spec.status === 429 ? { retryable: true } : {}) });
  }

  const sendAuthorize = (res: Response, result: HubHttpResult) => {
    const session = pickFeishuAuthorizeSession(body(result));
    if (!session) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'the hub returned no authorization session');
    res.json(session);
  };

  app.post(USER_FEISHU_AUTHORIZE_PATH, express.json({ limit: '1kb' }), async (req, res) => {
    const ctx = target(req, res);
    if (!ctx) return;
    const extension = (req.body as { extension?: unknown } | undefined)?.extension;
    if (extension !== undefined && !isFeishuAuthorizationExtension(extension)) {
      return sendApiError(res, 400, 'FEISHU_INVALID_REQUEST', 'extension must be tickets or intake');
    }
    const result = await ctx.target.hub.feishu!(ctx.target.controlKey, {
      method: 'POST',
      path: '/authorize',
      body: extension ? { extension } : {},
    });
    if (!is2xx(result)) return failDoc(res, ctx, result);
    sendAuthorize(res, result);
  });

  for (const method of ['GET', 'DELETE'] as const) {
    const register = method === 'GET' ? app.get.bind(app) : app.delete.bind(app);
    register(`${USER_FEISHU_AUTHORIZE_PATH}/:id`, async (req: Request, res: Response) => {
      const ctx = target(req, res);
      if (!ctx) return;
      const id = String(req.params.id);
      if (!ONBOARD_ID_PATTERN.test(id)) return sendApiError(res, 404, 'FEISHU_ONBOARD_NOT_FOUND', 'no such Feishu authorization session');
      const result = await ctx.target.hub.feishu!(ctx.target.controlKey, { method, path: `/authorize/${id}` });
      if (!is2xx(result)) return failDoc(res, ctx, result);
      sendAuthorize(res, result);
    });
  }

  app.post(`${USER_FEISHU_DOCS_PATH}/:op`, express.json({ limit: '2mb' }), async (req, res) => {
    const op = String(req.params.op);
    if (!isFeishuDocOp(op)) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 404, 'FEISHU_INVALID_REQUEST', 'unknown Feishu document operation');
    }
    // A debug surface for `od feishu doc` / CLI verification only (review 2026-11-20):
    // product routes take a project + requirement id and resolve the document on the
    // server (step 3). Browser POSTs always carry `Sec-Fetch-Site`, which JS cannot
    // strip (note: Node's built-in undici `fetch` sets `Sec-Fetch-Mode: cors` even
    // for CLI calls, so we check `Sec-Fetch-Site` specifically); CLI cookie-session
    // callers (`OD_SESSION_COOKIE_FILE` / `verify-wiki.py`) must send the daemon's
    // own `Origin` to satisfy CSRF checks while sending no `Sec-Fetch-Site` header.
    if (req.get('sec-fetch-site')) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 403, 'FEISHU_INVALID_REQUEST', 'the Feishu document debug operations are for the od CLI only');
    }
    const ctx = target(req, res);
    if (!ctx) return;
    if (req.get('origin') && (ctx.principal.via !== 'cookie' || !isSameDaemonOrigin(req, deps.publicOrigin ?? ''))) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(res, 403, 'FEISHU_INVALID_REQUEST', 'the Feishu document debug operations are for the od CLI only');
    }
    const payload = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
    const result = await ctx.target.hub.feishu!(ctx.target.controlKey, { method: 'POST', path: `/docs/${op}`, body: payload });
    if (!is2xx(result)) return failDoc(res, ctx, result);
    res.json(body(result));
  });

  // ---- Write allow-list (hub admins) and project location (spec §3a, §4) ------------------
  for (const method of ['GET', 'POST', 'DELETE'] as const) {
    const register = method === 'GET' ? app.get.bind(app) : method === 'POST' ? app.post.bind(app) : app.delete.bind(app);
    register(ADMIN_FEISHU_WRITE_ALLOWLIST_PATH, express.json({ limit: '2kb' }), async (req: Request, res: Response) => {
      const ctx = target(req, res);
      if (!ctx) return;
      if (!ctx.target.hub.feishuWriteAllowlist) return sendApiError(res, 404, 'FEISHU_NOT_CONFIGURED', 'this hub has no Feishu write allow-list');
      const payload = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
      const result = await ctx.target.hub.feishuWriteAllowlist(ctx.target.controlKey, method === 'GET' ? { method } : { method, body: payload });
      if (!is2xx(result)) return failDoc(res, ctx, result);
      res.json(body(result));
    });
  }

  if (deps.authorizeProject) {
    const authorize = deps.authorizeProject;
    for (const method of ['GET', 'PUT'] as const) {
      const register = method === 'GET' ? app.get.bind(app) : app.put.bind(app);
      register('/api/projects/:id/feishu/target', express.json({ limit: '2kb' }), async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const id = String(req.params.id);
        if (!PROJECT_ID_PATTERN.test(id)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id');
        if (!deps.multiUser) return sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'Feishu is available on a multi-user Design Loom server only');
        if (!(await authorize(req, res, id, method === 'GET' ? 'read' : 'manage'))) return;
        const ctx = target(req, res);
        if (!ctx) return;
        const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
        if (method === 'PUT' && (typeof b.spaceId !== 'string' || typeof b.parentNodeToken !== 'string')) {
          return sendApiError(res, 400, 'BAD_REQUEST', 'spaceId and parentNodeToken are required');
        }
        const result = await ctx.target.hub.feishu!(ctx.target.controlKey, method === 'GET'
          ? { method, path: `/projects/${id}/target?labels=1` }
          : { method, path: `/projects/${id}/target`, body: { spaceId: b.spaceId, parentNodeToken: b.parentNodeToken } });
        if (!is2xx(result)) return failDoc(res, ctx, result);
        res.json(body(result));
      });
    }
  }

  app.delete(USER_FEISHU_PATH, async (req, res) => {
    const ctx = target(req, res);
    if (!ctx) return;
    const result = await ctx.target.hub.feishu!(ctx.target.controlKey, { method: 'DELETE', path: '' });
    if (!is2xx(result)) return fail(res, ctx, result);
    res.json(pickFeishuLinkStatus(body(result)));
  });

  // Browser navigation from Feishu's consent page: always answer with a
  // redirect back into Settings, never JSON, never the code or state.
  app.get(USER_FEISHU_CALLBACK_PATH, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const back = (result: FeishuReturnResult, projectId?: string) => {
      const query = new URLSearchParams({ [FEISHU_RETURN_QUERY]: result });
      if (projectId) {
        query.set('section', 'feishu');
        query.set('projectId', projectId);
      }
      return res.redirect(302, `${FEISHU_RETURN_PATH}?${query}`);
    };
    const q = (name: string) => (typeof req.query[name] === 'string' ? (req.query[name] as string) : '');
    const state = q('state');
    const code = q('code');
    const error = q('error');
    if (!deps.multiUser) return back('not_configured');
    if (!state || state.length > 256 || code.length > 1024 || error.length > 64) return back('state_invalid');
    const outcome = deps.hubTargetFor(req);
    if (!outcome.ok) return back('sign_in_required');
    const t = outcome.target;
    if (!t.hub.feishu) return back('not_configured');
    const stateHash = oauthStateHash(state);
    const pending = outcome.principal.via === 'cookie' ? settingsReturns.get(stateHash) : undefined;
    const projectId = pending && outcome.principal.via === 'cookie' && pending.sessionId === outcome.principal.sessionId
      && pending.hubUserId === t.hubUserId && pending.expiresAt > Date.now() ? pending.projectId : undefined;
    if (projectId) settingsReturns.delete(stateHash);
    const result = await t.hub.feishu(t.controlKey, {
      method: 'POST',
      path: '/callback',
      body: { state, ...(code ? { code } : {}), ...(error ? { error } : {}) },
    });
    if (is2xx(result)) return back('linked', projectId);
    if (result.status === 401) {
      t.onUnauthorized();
      if (outcome.principal.via === 'cookie') deps.clearSessionCookie(res);
      return back('sign_in_required');
    }
    const known = hubError(result);
    if (known && !isHubUnavailable(result)) return back(FEISHU_LINK_ERROR_CODES[known].result, projectId);
    return back(isHubUnavailable(result) ? 'unavailable' : 'failed', projectId);
  });
}
