/**
 * `/api/auth/*` routes (F10c §4).
 *
 *   GET  /api/auth/login?next=     start the browser code flow (open path)
 *   GET  /api/auth/callback        finish it, mint a session cookie (open path)
 *   POST /api/auth/logout          revoke local session + hub keys (behind middleware)
 *   GET  /api/auth/me              who am I (open path; resolves itself)
 *   GET  /api/auth/gitlab          F14a: the hub's view of my GitLab grant (scope, sufficiency)
 *   POST /api/auth/gitlab/reconsent  F14a: ask the hub for a consent URL that widens the grant
 *   GET  /api/auth/gitlab/callback   F14a: where the hub lands the browser afterwards (open path)
 *
 * In single-user mode the first three answer `404 NOT_AVAILABLE_IN_LOCAL_MODE`
 * and `me` returns the static local response, so the web/CLI can probe mode
 * with one call in either deployment.
 *
 * Every response is `Cache-Control: no-store`. Nothing here logs a cookie,
 * bearer, code, verifier, state, or email.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type { AuthGitLabReconsentResponse, AuthGitLabResponse, AuthIsolationSummary, AuthLogoutResponse, AuthMeResponse } from '@open-design/contracts';
import { AUTH_GITLAB_CALLBACK_PATH, AUTH_GITLAB_PATH, AUTH_GITLAB_RECONSENT_PATH } from '@open-design/contracts';

import { sendApiError } from '../http/api-errors.js';
import { renderOAuthResultPage } from '../http/oauth-result-page.js';
import { clearCookie, parseCookieHeader, serializeCookie, SESSION_COOKIE, STATE_COOKIE } from '../auth/cookies.js';
import { isHubUnavailable, type HubClient } from '../auth/hub-client.js';
import { newPendingLoginId, type PendingLoginCache } from '../auth/pending-login.js';
import { toWirePrincipal } from '../auth/principal.js';
import type { PrincipalResolver } from '../auth/resolve-principal.js';
import { safeNextPath } from '../auth/safe-next.js';
import { hubUserFromMeBody } from '../auth/resolve-principal.js';
import { fetchGitLabAccess, onHubUnauthorized, userPrincipalOr403, type GitLabScopeDeps } from '../auth/gitlab-scope.js';
import { mapHubFailure } from './user-settings.js';
import { SESSION_TTL_MS, type SessionStore } from '../auth/session-store.js';
import { registerDeviceLoginRoutes } from './auth-device.js';

export type RegisterAuthRoutesDeps = {
  multiUser: boolean;
  publicOrigin: string | null;
  hub: HubClient | null;
  /** Explicit native control-plane metadata for a local owner, without any credential. */
  localHubOrigin?: () => string | null;
  sessions: () => SessionStore | null;
  resolver: () => PrincipalResolver | null;
  /**
   * Static summary, or (F13c) a function producing the live report for the
   * requesting principal: image digest, subject scope, the caller's subjects
   * and the mode's documented weaknesses. Called per `/api/auth/me` request.
   */
  isolation: AuthIsolationSummary | ((hubUserId: string | null) => AuthIsolationSummary);
  pendingLogins: PendingLoginCache;
  /** F13c S3: fire-and-forget subject prewarm after a successful login callback. */
  onLoginPrewarm?: (hubUserId: string) => void;
  /** F13c S3: awaited before the logout response so the user's subjects are torn down. */
  onLogout?: (hubUserId: string) => Promise<void>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  log?: { info: (message: string) => void; warn: (message: string) => void };
};

export const AUTH_LOGIN_PATH = '/api/auth/login';
export const AUTH_CALLBACK_PATH = '/api/auth/callback';
export const AUTH_LOGOUT_PATH = '/api/auth/logout';
export const AUTH_ME_PATH = '/api/auth/me';
export { AUTH_GITLAB_CALLBACK_PATH, AUTH_GITLAB_PATH, AUTH_GITLAB_RECONSENT_PATH };

const STATE_COOKIE_PATH = '/api/auth';
/**
 * F14a: where the reconsent result page sends the user back. The web router
 * (`apps/web/src/router.ts`) routes by pathname only — `/settings` is the
 * personal Settings view that hosts Account & keys; it reads no hash/query.
 */
export const AUTH_GITLAB_CALLBACK_RETURN_PATH = '/settings';
const STATE_COOKIE_MAX_AGE_S = 600;
const AUTH_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const LOCAL_ISOLATION: AuthIsolationSummary = { kind: 'process', sharedProcessAcknowledged: true };

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function deviceLabel(env: NodeJS.ProcessEnv, publicOrigin: string): string {
  const raw = (env.OD_DEVICE_LABEL ?? '').trim() || new URL(publicOrigin).host;
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 64) || 'daemon';
}

function localModeUnavailable(res: Response): void {
  noStore(res);
  sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'browser sign-in is not available on a single-user daemon');
}

export function registerAuthRoutes(app: Express, deps: RegisterAuthRoutesDeps): void {
  registerDeviceLoginRoutes(app, deps);
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  const log = deps.log ?? { info: (m: string) => console.info(m), warn: (m: string) => console.warn(m) };
  const publicOrigin = deps.publicOrigin;
  const secure = publicOrigin ? new URL(publicOrigin).protocol === 'https:' : false;

  const clearStateCookie = (res: Response): void => {
    res.append('Set-Cookie', clearCookie(STATE_COOKIE, STATE_COOKIE_PATH, { secure }));
  };

  const failurePage = (
    res: Response,
    status: number,
    message: string,
    options: { withLoginLink?: boolean } = {},
  ): void => {
    noStore(res);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.status(status).type('text/html').send(
      renderOAuthResultPage({
        ok: false,
        title: 'Sign-in failed',
        heading: 'Sign-in failed',
        message,
        ...(options.withLoginLink ? { linkHref: AUTH_LOGIN_PATH, linkLabel: 'Sign in again' } : {}),
      }),
    );
  };

  const requireMultiUser = (): { hub: HubClient; sessions: SessionStore; resolver: PrincipalResolver; publicOrigin: string } | null => {
    const hub = deps.hub;
    const sessions = deps.sessions();
    const resolver = deps.resolver();
    if (!deps.multiUser || !hub || !sessions || !resolver || !publicOrigin) return null;
    return { hub, sessions, resolver, publicOrigin };
  };

  // ---------------------------------------------------------------------------
  app.get(AUTH_LOGIN_PATH, async (req: Request, res: Response) => {
    if (!deps.multiUser) return localModeUnavailable(res);
    const ctx = requireMultiUser();
    if (!ctx) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'auth layer not ready', { details: { retryable: true } });
    noStore(res);

    const next = safeNextPath(typeof req.query.next === 'string' ? req.query.next : undefined, ctx.publicOrigin);

    // Already signed in via cookie → no state churn, straight to `next`.
    const existing = await ctx.resolver.resolve(req);
    if (existing.ok && existing.principal.kind === 'user' && existing.principal.source.via === 'cookie') {
      return res.redirect(302, next);
    }

    const verifierB = base64url(randomBytes(32));
    const stateB = base64url(randomBytes(32));
    const challenge = base64url(createHash('sha256').update(verifierB, 'ascii').digest());
    const pendingId = newPendingLoginId();
    deps.pendingLogins.set(pendingId, { verifierB, stateB, next, createdAt: now() });

    res.append(
      'Set-Cookie',
      serializeCookie(STATE_COOKIE, pendingId, {
        path: STATE_COOKIE_PATH,
        maxAge: STATE_COOKIE_MAX_AGE_S,
        httpOnly: true,
        sameSite: 'Lax',
        secure,
      }),
    );
    const authorize = new URL('/console/oauth/authorize', ctx.hub.hubUrl);
    authorize.searchParams.set('redirect_uri', `${ctx.publicOrigin}${AUTH_CALLBACK_PATH}`);
    authorize.searchParams.set('state', stateB);
    authorize.searchParams.set('code_challenge', challenge);
    authorize.searchParams.set('code_challenge_method', 'S256');
    authorize.searchParams.set('device_label', deviceLabel(env, ctx.publicOrigin));
    log.info(`[auth] login_started next=${next}`);
    return res.redirect(302, authorize.toString());
  });

  // ---------------------------------------------------------------------------
  app.get(AUTH_CALLBACK_PATH, async (req: Request, res: Response) => {
    if (!deps.multiUser) return localModeUnavailable(res);
    const ctx = requireMultiUser();
    if (!ctx) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'auth layer not ready', { details: { retryable: true } });
    noStore(res);
    res.setHeader('Referrer-Policy', 'no-referrer');
    clearStateCookie(res);

    const cookies = parseCookieHeader(req.get('cookie'));
    const pending = deps.pendingLogins.consume(cookies.get(STATE_COOKIE), now());
    if (!pending) {
      log.info('[auth] login_callback_rejected reason=state_missing');
      return failurePage(res, 400, 'Sign-in state missing or expired.', { withLoginLink: true });
    }
    if (typeof req.query.error === 'string' && req.query.error.length > 0) {
      log.info('[auth] login_callback_rejected reason=hub_error');
      return failurePage(res, 403, 'The identity provider refused the sign-in.', { withLoginLink: true });
    }
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!state || !timingSafeStringEqual(state, pending.stateB)) {
      log.info('[auth] login_callback_rejected reason=state_mismatch');
      return failurePage(res, 400, 'AUTH_STATE_MISMATCH: sign-in state did not match.', { withLoginLink: true });
    }
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    if (!AUTH_CODE_RE.test(code)) {
      log.info('[auth] login_callback_rejected reason=code_malformed');
      return failurePage(res, 400, 'Sign-in code is malformed.', { withLoginLink: true });
    }

    const redirectUri = `${ctx.publicOrigin}${AUTH_CALLBACK_PATH}`;
    const exchange = await ctx.hub.exchange({ code, code_verifier: pending.verifierB, redirect_uri: redirectUri });
    if (exchange.status === 400 || exchange.status === 410) {
      const hubError = exchange.status === 410 ? 'code_consumed' : 'invalid_grant';
      log.info(`[auth] login_callback_rejected reason=${hubError}`);
      return failurePage(res, 400, 'AUTH_LOGIN_RESTART: sign-in could not be completed. Sign in again.', {
        withLoginLink: true,
      });
    }
    if (isHubUnavailable(exchange) || exchange.status !== 200) {
      log.warn(`[auth] login_callback_rejected reason=hub_unavailable status=${exchange.status}`);
      return failurePage(res, 503, 'Identity provider unavailable. Retry shortly.', { withLoginLink: true });
    }
    const body = (exchange.body ?? {}) as { controlKey?: unknown; runtimeKey?: unknown; user?: unknown; gitlab?: unknown };
    const controlKey = typeof body.controlKey === 'string' && /^odc_/.test(body.controlKey) ? body.controlKey : null;
    const runtimeKey = typeof body.runtimeKey === 'string' && /^odr_/.test(body.runtimeKey) ? body.runtimeKey : null;
    let user = hubUserFromMeBody({ user: body.user, ...(body.gitlab ? { gitlab: body.gitlab } : {}) });
    if (controlKey && user && !user.gitlab) {
      // F14c: the login result carries no GitLab identity; one `/me` round-trip
      // seeds `user.gitlab` (id/username) so the first run actor already has it.
      const me = await ctx.hub.me(controlKey);
      if (me.status === 200) {
        const enriched = hubUserFromMeBody(me.body);
        if (enriched && enriched.id === user.id) user = enriched;
      }
    }
    if (!controlKey || !runtimeKey || !user) {
      log.warn('[auth] login_callback_rejected reason=hub_unavailable detail=malformed_login_result');
      return failurePage(res, 503, 'Identity provider returned an unusable response. Retry shortly.', {
        withLoginLink: true,
      });
    }

    let created: { cookieValue: string; id: string; expiresAt: number };
    try {
      created = ctx.sessions.create({ hubUserId: user.id, controlKey, runtimeKey, user });
    } catch (error) {
      log.warn(`[auth] session_create_failed: ${error instanceof Error ? error.message : String(error)}`);
      await Promise.allSettled([ctx.hub.revoke(controlKey), ctx.hub.revoke(runtimeKey)]);
      return failurePage(res, 500, 'Could not persist the session. Sign in again.', { withLoginLink: true });
    }
    // Any pre-existing od_session on the request is ignored: the token is
    // minted server-side only (session fixation defence).
    res.append(
      'Set-Cookie',
      serializeCookie(SESSION_COOKIE, created.cookieValue, {
        path: '/',
        maxAge: Math.floor(SESSION_TTL_MS / 1000),
        httpOnly: true,
        sameSite: 'Lax',
        secure,
      }),
    );
    log.info(`[auth] session_created hubUserId=${user.id} sessionId=${created.id.slice(0, 8)}`);
    try {
      deps.onLoginPrewarm?.(user.id);
    } catch {
      // Prewarm is best-effort; the run seam prepares on demand.
    }
    return res.redirect(302, `${ctx.publicOrigin}${safeNextPath(pending.next, ctx.publicOrigin)}`);
  });

  // ---------------------------------------------------------------------------
  app.post(AUTH_LOGOUT_PATH, async (req: Request, res: Response) => {
    if (!deps.multiUser) return localModeUnavailable(res);
    const ctx = requireMultiUser();
    if (!ctx) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'auth layer not ready', { details: { retryable: true } });
    noStore(res);
    const principal = req.principal;
    if (!principal || principal.kind !== 'user') {
      return sendApiError(res, 400, 'BAD_REQUEST', 'logout requires a signed-in user principal');
    }
    const hubOutcome = (results: PromiseSettledResult<{ status: number }>[]): 'revoked' | 'unavailable' =>
      results.every((r) => r.status === 'fulfilled' && r.value.status >= 200 && r.value.status < 300)
        ? 'revoked'
        : 'unavailable';

    if (deps.onLogout) {
      try {
        await deps.onLogout(principal.hubUserId);
      } catch (error) {
        log.warn(`[auth] isolation logout teardown failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (principal.source.via === 'cookie') {
      const sessionId = principal.source.sessionId;
      ctx.sessions.revoke(sessionId, 'logout', now());
      ctx.resolver.invalidateSession(sessionId);
      const results = await Promise.allSettled([
        ctx.hub.revoke(principal.controlKey),
        ctx.hub.revoke(principal.runtimeKey ?? principal.controlKey),
      ]);
      res.append('Set-Cookie', clearCookie(SESSION_COOKIE, '/', { secure }));
      log.info(`[auth] session_revoked via=cookie sessionId=${sessionId.slice(0, 8)}`);
      const payload: AuthLogoutResponse = { ok: true, revoked: { local: true, hub: hubOutcome(results) } };
      return res.json(payload);
    }
    const results = await Promise.allSettled([ctx.hub.revoke(principal.controlKey)]);
    ctx.resolver.invalidateBearer(principal.controlKey);
    log.info('[auth] session_revoked via=bearer');
    const payload: AuthLogoutResponse = { ok: true, revoked: { local: false, hub: hubOutcome(results) } };
    return res.json(payload);
  });

  // ---------------------------------------------------------------------------
  app.get(AUTH_ME_PATH, async (req: Request, res: Response) => {
    noStore(res);
    if (!deps.multiUser) {
      const payload: AuthMeResponse = {
        principal: { kind: 'local-implicit' },
        mode: 'local',
        isolation: LOCAL_ISOLATION,
        hubOrigin: deps.localHubOrigin?.() ?? null,
        loginPath: '/api/auth/login',
      };
      return res.json(payload);
    }
    const ctx = requireMultiUser();
    if (!ctx) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'auth layer not ready', { details: { retryable: true } });
    // The middleware may already have resolved this request (bearer/tool
    // token); `me` is an open path so it resolves itself otherwise.
    const outcome = req.principal ? { ok: true as const, principal: req.principal } : await ctx.resolver.resolve(req);
    if (!outcome.ok && outcome.reason === 'hub_unavailable') {
      return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'identity provider unavailable', { details: { retryable: true } });
    }
    const hubUserId = outcome.ok && outcome.principal.kind === 'user' ? outcome.principal.hubUserId : null;
    const payload: AuthMeResponse = {
      principal: outcome.ok ? toWirePrincipal(outcome.principal) : null,
      mode: 'multi-user',
      isolation: typeof deps.isolation === 'function' ? deps.isolation(hubUserId) : deps.isolation,
      hubOrigin: ctx.hub.hubUrl,
      loginPath: '/api/auth/login',
    };
    return res.json(payload);
  });

  // ---------------------------------------------------------------------------
  // F14a — GitLab grant status + consent. Both routes run behind the principal
  // middleware and act as the request's user principal (service and tool-token
  // principals have no grant). The hub fetch, the field-by-field pick and the
  // hub-401 credential drop live in `auth/gitlab-scope.ts`, shared with the
  // `requireGitLabScope` gate later slices put in front of feature routes.
  const gitlabScopeDeps: GitLabScopeDeps = { multiUser: deps.multiUser, context: requireMultiUser, secure, now };

  app.get(AUTH_GITLAB_PATH, async (req: Request, res: Response) => {
    const outcome = await fetchGitLabAccess(req, res, gitlabScopeDeps);
    if (!outcome.ok) return;
    // Consent is a decision surface: the status is 200 even when the scope is
    // insufficient — the 428 belongs to feature routes, not to the probe.
    const payload: AuthGitLabResponse = { ...outcome.access, reconsentPath: AUTH_GITLAB_RECONSENT_PATH };
    return res.json(payload);
  });

  app.post(AUTH_GITLAB_RECONSENT_PATH, async (req: Request, res: Response) => {
    if (!deps.multiUser) return localModeUnavailable(res);
    const ctx = requireMultiUser();
    if (!ctx) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'auth layer not ready', { details: { retryable: true } });
    noStore(res);
    const principal = userPrincipalOr403(req, res);
    if (!principal) return;
    const result = await ctx.hub.reconsent(principal.controlKey, { redirect_uri: `${ctx.publicOrigin}${AUTH_GITLAB_CALLBACK_PATH}` });
    if (result.status === 401) onHubUnauthorized(ctx, principal, res, { secure, now });
    if (result.status !== 200) {
      const mapped = mapHubFailure(result, 'multi-user');
      return sendApiError(res, mapped.status, mapped.code, mapped.message, { details: { ...mapped.details }, ...(mapped.details.retryable ? { retryable: true } : {}) });
    }
    const body = (result.body ?? {}) as { authorizationUrl?: unknown; scope?: unknown };
    const authorizationUrl = typeof body.authorizationUrl === 'string' && /^https?:\/\//.test(body.authorizationUrl) ? body.authorizationUrl : null;
    if (!authorizationUrl) {
      return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'hub returned an unusable consent URL', { details: { hubStatus: result.status } });
    }
    const payload: AuthGitLabReconsentResponse = {
      authorizationUrl,
      scope: Array.isArray(body.scope) ? body.scope.filter((s): s is string => typeof s === 'string') : [],
    };
    log.info(`[auth] gitlab_reconsent_started hubUserId=${principal.hubUserId}`);
    return res.json(payload);
  });

  // Where the hub lands the browser after consent. Open path: no key is minted
  // and no session is touched here, so there is no state to verify — the only
  // information is the hub's `reconsent=ok|error` flag.
  app.get(AUTH_GITLAB_CALLBACK_PATH, (req: Request, res: Response) => {
    if (!deps.multiUser) return localModeUnavailable(res);
    noStore(res);
    res.setHeader('Referrer-Policy', 'no-referrer');
    const ok = req.query.reconsent === 'ok';
    log.info(`[auth] gitlab_reconsent_finished ok=${ok}`);
    return res.status(ok ? 200 : 403).type('text/html').send(
      renderOAuthResultPage({
        ok,
        channel: 'gitlab-reconsent',
        title: ok ? 'Access granted' : 'Access not granted',
        heading: ok ? 'Access granted' : 'Access not granted',
        bodyText: ok ? 'Design Loom can now save your work to your projects on GitLab. You can close this tab.' : null,
        message: ok ? null : 'GitLab did not grant the additional access. Nothing about your account changed.',
        linkHref: AUTH_GITLAB_CALLBACK_RETURN_PATH,
        linkLabel: 'Back to Account & keys',
      }),
    );
  });
}
