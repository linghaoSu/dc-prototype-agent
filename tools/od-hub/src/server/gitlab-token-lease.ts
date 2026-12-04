import { type AuthService, scopeSufficient } from './auth-service.js';
import type { GitLabLeaseLimiter } from './gitlab-lease-limiter.js';
import { tailOf, type RevealPurpose } from './secret-names.js';
import type { AuthenticatedPrincipal, HubStore } from './store.js';

/**
 * F14b §3.2 — resolve the pseudo-secret `GITLAB_ACCESS_TOKEN` for a reveal.
 *
 * This is the ONLY module that calls `AuthService.ensureGitLabAccess` /
 * `handleRejectedToken` on behalf of a reveal. The refresh token never leaves
 * the hub; the per-user lock in the auth service serialises refreshes; the
 * limiter bounds abuse. A lease requires the complete current OAuth scope;
 * insufficient grants follow the same reauthorization path as every other
 * GitLab-dependent route.
 *
 * State machine (per user, under `refreshLocks`):
 *   FRESH ─(tail==current)─▶ FORCED_REFRESH ─ok─▶ FRESH(new tail) ─rejected─▶ REVOKED (401)
 *   FRESH ─(tail==tail the last rotation replaced)─▶ FRESH (no call, 'matched': joined that rotation)
 *   FRESH ─(tail!=current)─▶ FRESH (no call, 'stale')
 *   FRESH ─(expiry)─▶ REFRESH ─ok─▶ FRESH ; ─rejected─▶ REVOKED ; ─unreachable─▶ FRESH (503)
 */
export type LeaseRefreshed = false | 'expiry' | 'forced';
export type LeaseUnavailableReason = 'no_grant' | 'scope_insufficient';

export type LeaseOutcome =
  | { kind: 'ok'; token: string; expiresAt: string | null; tail: string; refreshed: LeaseRefreshed; rejectedTail?: 'matched' | 'stale' }
  | { kind: 'unavailable'; reason: LeaseUnavailableReason };

/** Thrown before any store/GitLab work when the caller's budget is spent (→ 429 `rate_limited`). */
export class LeaseRateLimitedError extends Error {
  constructor(readonly userId: string, readonly retryAfterSec: number, readonly firstDenial: boolean) {
    super(`GitLab lease budget exceeded for ${userId}; retry after ${retryAfterSec}s`);
  }
}

export interface GitLabTokenLeaseServiceDeps {
  store: HubStore;
  auth: AuthService;
  limiter: GitLabLeaseLimiter;
}

export class GitLabTokenLeaseService {
  private readonly store: HubStore;
  private readonly auth: AuthService;
  private readonly limiter: GitLabLeaseLimiter;

  constructor(deps: GitLabTokenLeaseServiceDeps) {
    this.store = deps.store;
    this.auth = deps.auth;
    this.limiter = deps.limiter;
  }

  /**
   * Charge the caller's budget FIRST (§3.4 ordering: runtimeKeyOr403 →
   * parseRevealBody → limiter → store/GitLab). A bad body is 400, never 429,
   * because `parseRevealBody` runs before this method; a denied caller is
   * refused before any store read or `/oauth/token` call, so an over-budget
   * `odr_` cannot burn refresh tokens (L6) or trigger a revoke. `forced` is
   * charged only when the presented tail actually matches the current token —
   * an unknown tail costs nothing extra because it triggers nothing.
   */
  async lease(principal: AuthenticatedPrincipal, purpose: RevealPurpose): Promise<LeaseOutcome> {
    const userId = principal.user.id;
    this.charge(userId, false);
    const grant = await this.store.getOAuthGrant(userId);
    if (!grant) return { kind: 'unavailable', reason: 'no_grant' };
    if (!scopeSufficient(grant.scope)) return { kind: 'unavailable', reason: 'scope_insufficient' };
    const current = await this.auth.ensureGitLabAccessDetailed(principal.user, 'lease');
    if (!current) return { kind: 'unavailable', reason: 'no_grant' };
    const wantsForce = purpose.rejectedTokenTail !== undefined;
    const matches = wantsForce && purpose.rejectedTokenTail === tailOf(current.token);
    if (!matches) {
      // A tail that names the token the latest rotation REPLACED is the same
      // claim as the lease that rotated it (T5-e race: this request read the
      // grant after a concurrent forced refresh landed). It shares that
      // outcome — 'matched', current token, no second GitLab call.
      const joinedRotation = wantsForce && this.auth.wasRotatedFrom(userId, purpose.rejectedTokenTail!);
      return this.ok(userId, current.token, current.refreshed ? 'expiry' : false, wantsForce ? (joinedRotation ? 'matched' : 'stale') : undefined);
    }
    // B3: when the caller reports THIS token rejected and the forced budget is
    // spent, answer 429 — never the token it just said does not work. The
    // forced credit is peeked here and charged only if this lease really made
    // GitLab rotate (concurrent matched leases share one rotation, one credit).
    const peeked = this.limiter.peek(userId, { forced: true });
    if (!peeked.ok) {
      // Commit the denial so the once-a-minute audit row is written.
      const denied = this.limiter.take(userId, { forced: true });
      throw new LeaseRateLimitedError(userId, denied.ok ? peeked.retryAfterSec : denied.retryAfterSec, denied.ok ? peeked.firstDenial : denied.firstDenial);
    }
    const { token: rotated, started } = await this.auth.handleRejectedTokenDetailed(principal.user, current.token, 'lease');
    if (started && rotated !== current.token) this.limiter.chargeForced(userId);
    return this.ok(userId, rotated, rotated === current.token ? (current.refreshed ? 'expiry' : false) : 'forced', 'matched');
  }

  private charge(userId: string, forced: boolean): void {
    const taken = this.limiter.take(userId, { forced });
    if (!taken.ok) throw new LeaseRateLimitedError(userId, taken.retryAfterSec, taken.firstDenial);
  }

  private async ok(userId: string, token: string, refreshed: LeaseRefreshed, rejectedTail: 'matched' | 'stale' | undefined): Promise<LeaseOutcome> {
    // Re-read for the wire `expiresAt`: a refresh may just have rewritten the row (L8: GitLab's TTL, no hub clamp).
    const grant = await this.store.getOAuthGrant(userId);
    const outcome: LeaseOutcome = { kind: 'ok', token, expiresAt: grant?.accessExpiresAt ?? null, tail: tailOf(token), refreshed };
    if (rejectedTail) outcome.rejectedTail = rejectedTail;
    return outcome;
  }
}
