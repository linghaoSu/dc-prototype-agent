/**
 * F14b §3.4 / L6 — per-user budgets for `kind:'gitlab'` leases. Pure and
 * in-memory: the durable lease record is the `secret_read` row, and a restart
 * resetting the counters errs in the safe direction (fewer denials, never a
 * token handed to a caller that just reported it rejected — that decision is
 * made by the lease service AFTER `take()` says ok).
 *
 * Keyed by user id, not key id (two runtime keys of one user share a budget)
 * and not IP (the daemon is one IP for many users). Numbers are overridable
 * through `HUB_GITLAB_LEASE_RATE`; config parsing refuses zero, so the limiter
 * can never be switched off (judge M2).
 */

export const GITLAB_LEASE_LIMIT_PER_MIN = 60;
export const GITLAB_LEASE_WINDOW_MS = 60_000;
export const GITLAB_LEASE_BURST = 10;
export const GITLAB_LEASE_BURST_WINDOW_MS = 2_000;
export const GITLAB_FORCED_REFRESH_LIMIT = 5;
export const GITLAB_FORCED_REFRESH_WINDOW_MS = 5 * 60_000;
/** One `reveal_denied{rate_limited}` audit row per user per this window; further denials are silent. */
const DENIAL_AUDIT_WINDOW_MS = 60_000;

export interface LeaseRate {
  perMin: number;
  burst: number;
  forcedPer5Min: number;
}

export const DEFAULT_LEASE_RATE: LeaseRate = { perMin: GITLAB_LEASE_LIMIT_PER_MIN, burst: GITLAB_LEASE_BURST, forcedPer5Min: GITLAB_FORCED_REFRESH_LIMIT };

export type LeaseTakeResult =
  | { ok: true }
  | { ok: false; retryAfterSec: number; firstDenial: boolean };

export interface GitLabLeaseLimiterOptions extends Partial<LeaseRate> {
  /** Millisecond clock; injected so tests drive a virtual timeline. */
  now?: () => number;
}

interface UserBudget {
  /** Lease timestamps (ms) inside the last 60 s, oldest first. Serves both the minute and the burst window. */
  leases: number[];
  /** Forced-refresh timestamps inside the last 5 min. */
  forced: number[];
  lastDenialAuditAt: number | null;
}

/** Drop entries older than `windowMs` from the front of a sorted array (in place). */
function prune(times: number[], nowMs: number, windowMs: number): void {
  let drop = 0;
  while (drop < times.length && nowMs - times[drop]! >= windowMs) drop += 1;
  if (drop > 0) times.splice(0, drop);
}

export class GitLabLeaseLimiter {
  private readonly now: () => number;
  private readonly rate: LeaseRate;
  private readonly users = new Map<string, UserBudget>();

  constructor(options: GitLabLeaseLimiterOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.rate = {
      perMin: options.perMin ?? DEFAULT_LEASE_RATE.perMin,
      burst: options.burst ?? DEFAULT_LEASE_RATE.burst,
      forcedPer5Min: options.forcedPer5Min ?? DEFAULT_LEASE_RATE.forcedPer5Min,
    };
  }

  /**
   * Charge one lease (and one forced refresh when `forced`). A denial charges
   * nothing: the caller is refused, not penalised further. `firstDenial` is
   * true once per user per 60 s and gates the single audit row.
   */
  take(userId: string, input: { forced: boolean }): LeaseTakeResult {
    return this.evaluate(userId, input, true);
  }

  /**
   * Would `take()` succeed right now? Charges nothing and records no denial.
   * The lease service peeks the forced budget BEFORE a rotation and charges it
   * only when a GitLab call actually happened, so five leases that all wait
   * on one in-flight refresh spend one forced credit, not five.
   */
  peek(userId: string, input: { forced: boolean }): LeaseTakeResult {
    return this.evaluate(userId, input, false);
  }

  /** Record one forced refresh that was performed after a successful `peek`. */
  chargeForced(userId: string): void {
    this.budgetFor(userId).forced.push(this.now());
  }

  private evaluate(userId: string, input: { forced: boolean }, commit: boolean): LeaseTakeResult {
    const nowMs = this.now();
    const budget = this.budgetFor(userId);
    prune(budget.leases, nowMs, GITLAB_LEASE_WINDOW_MS);
    prune(budget.forced, nowMs, GITLAB_FORCED_REFRESH_WINDOW_MS);

    let retryAfterMs: number | null = null;
    if (budget.leases.length >= this.rate.perMin) {
      retryAfterMs = GITLAB_LEASE_WINDOW_MS - (nowMs - budget.leases[budget.leases.length - this.rate.perMin]!);
    }
    const inBurst = budget.leases.filter((t) => nowMs - t < GITLAB_LEASE_BURST_WINDOW_MS);
    if (inBurst.length >= this.rate.burst) {
      const wait = GITLAB_LEASE_BURST_WINDOW_MS - (nowMs - inBurst[inBurst.length - this.rate.burst]!);
      retryAfterMs = retryAfterMs === null ? wait : Math.max(retryAfterMs, wait);
    }
    if (input.forced && budget.forced.length >= this.rate.forcedPer5Min) {
      const wait = GITLAB_FORCED_REFRESH_WINDOW_MS - (nowMs - budget.forced[budget.forced.length - this.rate.forcedPer5Min]!);
      retryAfterMs = retryAfterMs === null ? wait : Math.max(retryAfterMs, wait);
    }
    if (retryAfterMs !== null) {
      const firstDenial = budget.lastDenialAuditAt === null || nowMs - budget.lastDenialAuditAt >= DENIAL_AUDIT_WINDOW_MS;
      if (firstDenial && commit) budget.lastDenialAuditAt = nowMs;
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)), firstDenial };
    }
    if (!commit) return { ok: true };
    budget.leases.push(nowMs);
    if (input.forced) budget.forced.push(nowMs);
    return { ok: true };
  }

  private budgetFor(userId: string): UserBudget {
    let budget = this.users.get(userId);
    if (!budget) {
      budget = { leases: [], forced: [], lastDenialAuditAt: null };
      this.users.set(userId, budget);
    }
    return budget;
  }
}
