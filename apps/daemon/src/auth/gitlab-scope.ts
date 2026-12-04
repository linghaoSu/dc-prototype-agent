/**
 * F14a — the daemon's one way of learning a user's GitLab grant status, and
 * the one emitter of `428 GITLAB_SCOPE_UPGRADE_REQUIRED`.
 *
 * `GET /api/auth/gitlab` (the status probe) and `requireGitLabScope` (the
 * gate feature routes of F14b+ put in front of anything that *uses* the
 * wider scope) share `fetchGitLabAccess`, so there is exactly one place that
 * asks the hub, picks `/me.gitlab` field-by-field (A8), and turns a hub 401
 * into a dropped credential (F12a I7). The sufficiency verdict itself is the
 * hub's `scopeSufficient` (A3) — nothing here re-derives it from `scope[]`.
 */
import type { Request, Response } from 'express';
import type { AuthGitLabAccess } from '@open-design/contracts';
import { AUTH_GITLAB_RECONSENT_PATH } from '@open-design/contracts';

import { sendApiError } from '../http/api-errors.js';
import { clearCookie, SESSION_COOKIE } from './cookies.js';
import { isHubUnavailable, type HubClient } from './hub-client.js';
import type { Principal } from './principal.js';
import type { PrincipalResolver } from './resolve-principal.js';
import { hubGitLabFromMeBody } from './resolve-principal.js';
import type { SessionStore } from './session-store.js';
import { mapHubFailure } from '../routes/user-settings.js';

export type UserPrincipal = Extract<Principal, { kind: 'user' }>;

export type GitLabScopeDeps = {
  multiUser: boolean;
  /** Null until the auth layer is ready (mirrors `requireMultiUser()` in routes/auth.ts). */
  context: () => { hub: HubClient; sessions: SessionStore; resolver: PrincipalResolver } | null;
  /** Whether the session cookie is `Secure` (derived from the public origin). */
  secure: boolean;
  now?: () => number;
};

export type GitLabAccessOutcome =
  | { ok: true; access: AuthGitLabAccess }
  /** The response has already been written; the caller returns. */
  | { ok: false };

/**
 * Answer `403 USER_PRINCIPAL_REQUIRED` unless the request carries a user
 * principal. Service (`OD_API_TOKEN`) and run-scoped tool tokens have no hub
 * account, hence no grant to inspect or widen.
 */
export function userPrincipalOr403(req: Request, res: Response): UserPrincipal | null {
  const principal = req.principal;
  if (!principal || principal.kind !== 'user') {
    sendApiError(res, 403, 'USER_PRINCIPAL_REQUIRED', 'GitLab consent needs a signed-in user; OD_API_TOKEN and tool tokens have no account');
    return null;
  }
  return principal;
}

/** A hub 401 kills the credential that produced it (F12a I7), same as `/api/user/*`. */
export function onHubUnauthorized(
  ctx: { sessions: SessionStore; resolver: PrincipalResolver },
  principal: UserPrincipal,
  res: Response,
  options: { secure: boolean; now: () => number },
): void {
  if (principal.source.via === 'cookie') {
    ctx.sessions.revoke(principal.source.sessionId, 'hub_401', options.now());
    ctx.resolver.invalidateSession(principal.source.sessionId);
    res.append('Set-Cookie', clearCookie(SESSION_COOKIE, '/', { secure: options.secure }));
  } else {
    ctx.resolver.invalidateBearer(principal.controlKey);
  }
}

/**
 * Fetch the request's GitLab grant status from the hub. Never cached: this is
 * a consent decision surface. On any failure the API error has already been
 * sent (`404 NOT_AVAILABLE_IN_LOCAL_MODE`, `503 HUB_UNAVAILABLE`,
 * `403 USER_PRINCIPAL_REQUIRED`, mapped hub failures, `404 GITLAB_NOT_CONFIGURED`).
 */
export async function fetchGitLabAccess(req: Request, res: Response, deps: GitLabScopeDeps): Promise<GitLabAccessOutcome> {
  const now = deps.now ?? Date.now;
  res.setHeader('Cache-Control', 'no-store');
  if (!deps.multiUser) {
    sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'browser sign-in is not available on a single-user daemon');
    return { ok: false };
  }
  const ctx = deps.context();
  if (!ctx) {
    sendApiError(res, 503, 'HUB_UNAVAILABLE', 'auth layer not ready', { details: { retryable: true } });
    return { ok: false };
  }
  const principal = userPrincipalOr403(req, res);
  if (!principal) return { ok: false };
  const result = await ctx.hub.me(principal.controlKey);
  if (result.status === 401) {
    onHubUnauthorized(ctx, principal, res, { secure: deps.secure, now });
    const mapped = mapHubFailure(result, 'multi-user');
    sendApiError(res, mapped.status, mapped.code, mapped.message, { details: { ...mapped.details } });
    return { ok: false };
  }
  if (isHubUnavailable(result) || result.status !== 200) {
    const mapped = mapHubFailure(result, 'multi-user');
    sendApiError(res, mapped.status, mapped.code, mapped.message, { details: { ...mapped.details }, ...(mapped.details.retryable ? { retryable: true } : {}) });
    return { ok: false };
  }
  const access = hubGitLabFromMeBody(result.body);
  if (!access) {
    sendApiError(res, 404, 'GITLAB_NOT_CONFIGURED', 'this hub has no GitLab configured');
    return { ok: false };
  }
  return { ok: true, access };
}

/**
 * Gate for routes that *use* the F14 scope (F14b+). Resolves to the access
 * summary when the grant is sufficient; otherwise the response has been
 * written — `428 GITLAB_SCOPE_UPGRADE_REQUIRED { details: { reconsentPath } }`
 * when the grant is merely too narrow (A5: the daemon never reconsents on its
 * own; the web/CLI ask the user), or whatever `fetchGitLabAccess` answered.
 * Unused by any F14a route on purpose: the status probe stays 200.
 */
export function createRequireGitLabScope(deps: GitLabScopeDeps) {
  return async function requireGitLabScope(req: Request, res: Response): Promise<AuthGitLabAccess | null> {
    const outcome = await fetchGitLabAccess(req, res, deps);
    if (!outcome.ok) return null;
    if (!outcome.access.scopeSufficient) {
      sendApiError(res, 428, 'GITLAB_SCOPE_UPGRADE_REQUIRED', 'Design Loom needs wider access to your GitLab projects; grant it and retry', {
        details: { reconsentPath: AUTH_GITLAB_RECONSENT_PATH, scope: outcome.access.scope },
      });
      return null;
    }
    return outcome.access;
  };
}

export type RequireGitLabScope = ReturnType<typeof createRequireGitLabScope>;
