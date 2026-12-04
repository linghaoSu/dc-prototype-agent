/**
 * Request → principal resolution for multi-user mode (F10c §2).
 *
 * Identity is derived ONLY from `Authorization` and `Cookie` (I4). First
 * credential wins with no fall-through (I5): a present-but-invalid bearer is
 * answered `invalid` even when a valid cookie rides along, and vice versa.
 *
 * Caching: bearer principals are cached by `sha256hex(bearer)` for `cacheMs`
 * (positive) or `negativeCacheMs` (hub 401/403). The cache value holds only the
 * hub user summary — never the key — and the principal is rebuilt from the
 * token that was presented, so a cache hit can never hand one request another
 * request's key. Hub 5xx / network failures are NEVER cached (I9): the next
 * request retries, and a healthy hub clears the outage immediately.
 *
 * Cookie liveness probes treat hub 401 AND 403 as a dead key (every session of
 * that user is revoked locally); only 5xx / network / malformed 200 count as
 * an outage that falls back to last-good within the grace window.
 */
import type { Request } from 'express';
import { createHash } from 'node:crypto';
import type { AuthGitLabAccess } from '@open-design/contracts';

import { secretsMatch } from '../api-token-auth.js';
import { bearerTokenFromRequest } from '../http/tool-request-auth.js';
import { parseCookieHeader, SESSION_COOKIE } from './cookies.js';
import { isHubUnavailable, type HubClient } from './hub-client.js';
import { createUserPrincipal, type HubUserSummary, type Principal } from './principal.js';
import { SessionUndecryptable } from './session-cipher.js';
import type { SessionStore } from './session-store.js';

/**
 * Which presented credential produced a failure. `'bearer'` covers every
 * `Authorization` header (Bearer or otherwise), `'cookie'` the `od_session`
 * cookie, `'none'` the absence of both. First-credential-wins (I5) means a
 * failed bearer says nothing about a cookie riding along, so consumers must
 * key "clear the session cookie" off this field, not off `hadCookie`.
 */
export type FailedCredential = 'bearer' | 'cookie' | 'none';

export type ResolveOutcome =
  | { ok: true; principal: Principal }
  | {
      ok: false;
      reason: 'none' | 'invalid' | 'expired' | 'revoked' | 'hub_unavailable';
      hadCookie: boolean;
      failedCredential: FailedCredential;
    };

/**
 * Invariant: the `od_session` cookie is cleared only when the cookie itself
 * was the credential that failed and the failure is definitive (not a hub
 * outage). A request that carries a bad Bearer next to a still-valid cookie
 * keeps its cookie.
 */
export function shouldClearSessionCookie(outcome: ResolveOutcome): boolean {
  if (outcome.ok) return false;
  if (outcome.reason === 'hub_unavailable') return false;
  return outcome.failedCredential === 'cookie' && outcome.hadCookie;
}

export interface PrincipalResolver {
  resolve(req: Request): Promise<ResolveOutcome>;
  invalidateBearer(token: string): void;
  invalidateSession(sessionId: string): void;
}

export const CONTROL_KEY_RE = /^odc_[A-Za-z0-9_-]{20,128}$/;
export const RUNTIME_KEY_PREFIX_RE = /^odr_/;

export const PRINCIPAL_CACHE_MS_DEFAULT = 60_000;
export const PRINCIPAL_NEGATIVE_CACHE_MS_DEFAULT = 5_000;
export const PRINCIPAL_CACHE_MAX_DEFAULT = 1024;
export const HUB_GRACE_MS_DEFAULT = 60_000;
/** Cookie sessions re-check the hub at most this often. */
export const SESSION_LIVENESS_INTERVAL_MS = 60_000;

type CacheEntry =
  | { kind: 'positive'; user: HubUserSummary; expiresAt: number }
  | { kind: 'negative'; expiresAt: number };

export type ResolverRequestView = Pick<Request, 'get'> & { headers: Request['headers'] };

function sha256hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Hub `/me` 200 body must carry `user.id`; anything else is treated as unavailable. */
export function hubUserFromMeBody(body: unknown): HubUserSummary | null {
  if (!body || typeof body !== 'object') return null;
  const user = (body as { user?: unknown }).user;
  if (!user || typeof user !== 'object') return null;
  const id = (user as { id?: unknown }).id;
  if (typeof id !== 'string' || id.length === 0) return null;
  const email = (user as { email?: unknown }).email;
  const name = (user as { name?: unknown }).name;
  const image = (user as { image?: unknown }).image;
  // F14c: the top-level `/me.gitlab` object rides on the user summary so the
  // run actor can carry the numeric GitLab id (branch grammar authority).
  const gitlab = hubGitLabFromMeBody(body);
  return {
    id,
    email: typeof email === 'string' ? email : '',
    ...(typeof name === 'string' ? { name } : {}),
    ...(image === null || typeof image === 'string' ? { image } : {}),
    ...(gitlab ? { gitlab: { id: gitlab.id, username: gitlab.username, url: gitlab.url } } : {}),
  };
}

// F14c: the daemon has no GitLab config of its own; the hub's `/me.gitlab.url`
// is the one seed of every remote URL. Every parsed `/me` body refreshes this
// snapshot; `git-remote.ts` reads it on every call (I3).
let gitlabUrlSnapshot: string | null = null;
let gitlabPagesUrlSnapshot: string | null = null;

/** The last `/me.gitlab.url` the hub reported to this daemon, or null. */
export function lastKnownGitLabUrl(): string | null {
  return gitlabUrlSnapshot;
}

/** F14d: the hub's `GITLAB_PAGES_URL` override (`/me.gitlab.pagesUrl`), or null. */
export function lastKnownGitLabPagesUrl(): string | null {
  return gitlabPagesUrlSnapshot;
}

/** Test seam. */
export function __setGitLabUrlSnapshotForTests(url: string | null, pagesUrl: string | null = null): void {
  gitlabUrlSnapshot = url;
  gitlabPagesUrlSnapshot = pagesUrl;
}

/**
 * F14a: the hub `/me` → `gitlab` object, picked field-by-field (A8). Null when
 * the hub has no GitLab configured (no `gitlab` key) or the shape is off.
 */
export function hubGitLabFromMeBody(body: unknown): AuthGitLabAccess | null {
  if (!body || typeof body !== 'object') return null;
  const gitlab = (body as { gitlab?: unknown }).gitlab;
  if (!gitlab || typeof gitlab !== 'object') return null;
  const g = gitlab as Record<string, unknown>;
  if (typeof g.url !== 'string' || !g.url) return null;
  gitlabUrlSnapshot = g.url;
  gitlabPagesUrlSnapshot = typeof g.pagesUrl === 'string' && g.pagesUrl ? g.pagesUrl : null;
  const scope = Array.isArray(g.scope) ? g.scope.filter((s): s is string => typeof s === 'string') : [];
  return {
    url: g.url,
    pagesUrl: typeof g.pagesUrl === 'string' ? g.pagesUrl : null,
    id: typeof g.id === 'number' && Number.isSafeInteger(g.id) ? g.id : null,
    username: typeof g.username === 'string' ? g.username : null,
    scope,
    scopeSufficient: g.scopeSufficient === true,
  };
}

export function createPrincipalResolver(deps: {
  hub: HubClient;
  sessions: () => SessionStore;
  apiToken: string | null;
  publicOrigin: string;
  now?: () => number;
  cacheMs?: number;
  negativeCacheMs?: number;
  cacheMax?: number;
  graceMs?: number;
  livenessIntervalMs?: number;
  warn?: (message: string) => void;
  /**
   * F10d: fired with the identity key (sha256 of the control key) whose
   * cached principal is being dropped by `invalidateBearer` /
   * `invalidateSession`, so per-principal authority partitions can be evicted
   * alongside. Never receives the key itself.
   */
  onIdentityInvalidated?: (identityKey: string) => void;
  /**
   * F11c §4 L: the hub user whose bearer/session was invalidated, so the
   * per-user settings cache in `run-credentials` can be dropped. Bearer
   * invalidation only knows the user when the principal was cached.
   */
  onUserInvalidated?: (hubUserId: string) => void;
}): PrincipalResolver {
  const now = deps.now ?? Date.now;
  const cacheMs = deps.cacheMs ?? PRINCIPAL_CACHE_MS_DEFAULT;
  const negativeCacheMs = deps.negativeCacheMs ?? PRINCIPAL_NEGATIVE_CACHE_MS_DEFAULT;
  const cacheMax = deps.cacheMax ?? PRINCIPAL_CACHE_MAX_DEFAULT;
  const graceMs = deps.graceMs ?? HUB_GRACE_MS_DEFAULT;
  const livenessIntervalMs = deps.livenessIntervalMs ?? SESSION_LIVENESS_INTERVAL_MS;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const hubUrl = deps.hub.hubUrl;

  // Insertion-order LRU: a hit is re-inserted so the oldest untouched entry is at the front.
  const cache = new Map<string, CacheEntry>();
  // Per-session "last failed probe" so a hub outage does not turn every request
  // of an idle-past-60s session into a 5 s hub timeout. Bounded like the cache.
  const failedProbeAt = new Map<string, number>();
  const FAILED_PROBE_BACKOFF_MS = Math.min(5_000, negativeCacheMs);

  function cacheGet(key: string, at: number): CacheEntry | null {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= at) {
      cache.delete(key);
      return null;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }

  function cacheSet(key: string, entry: CacheEntry): void {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > cacheMax) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  async function resolveBearer(bearer: string, hadCookie: boolean): Promise<ResolveOutcome> {
    const failedCredential = 'bearer' as const;
    if (deps.apiToken !== null && deps.apiToken.length > 0 && secretsMatch(bearer, deps.apiToken)) {
      return { ok: true, principal: { kind: 'service', via: 'api-token' } };
    }
    if (RUNTIME_KEY_PREFIX_RE.test(bearer)) return { ok: false, reason: 'invalid', hadCookie, failedCredential };
    if (!CONTROL_KEY_RE.test(bearer)) return { ok: false, reason: 'invalid', hadCookie, failedCredential };

    const key = sha256hex(bearer);
    const at = now();
    const cached = cacheGet(key, at);
    let user: HubUserSummary | null = null;
    if (cached?.kind === 'negative') return { ok: false, reason: 'invalid', hadCookie, failedCredential };
    if (cached?.kind === 'positive') {
      user = cached.user;
    } else {
      const result = await deps.hub.me(bearer);
      if (isHubUnavailable(result)) return { ok: false, reason: 'hub_unavailable', hadCookie, failedCredential };
      if (result.status === 401 || result.status === 403) {
        cacheSet(key, { kind: 'negative', expiresAt: at + negativeCacheMs });
        return { ok: false, reason: 'invalid', hadCookie, failedCredential };
      }
      if (result.status !== 200) return { ok: false, reason: 'hub_unavailable', hadCookie, failedCredential };
      user = hubUserFromMeBody(result.body);
      if (!user) return { ok: false, reason: 'hub_unavailable', hadCookie, failedCredential };
      cacheSet(key, { kind: 'positive', user, expiresAt: at + cacheMs });
    }
    return {
      ok: true,
      principal: createUserPrincipal({
        kind: 'user',
        hubUserId: user.id,
        user,
        source: { via: 'bearer' },
        hubUrl,
        controlKey: bearer,
        runtimeKey: null,
      }),
    };
  }

  async function resolveCookie(cookieValue: string): Promise<ResolveOutcome> {
    const hadCookie = true;
    const failedCredential = 'cookie' as const;
    const sessions = deps.sessions();
    const id = sha256hex(cookieValue);
    const at = now();
    const row = sessions.lookup(id, at);
    if (!row) return { ok: false, reason: 'invalid', hadCookie, failedCredential };
    if (row.revoked_at !== null) return { ok: false, reason: 'revoked', hadCookie, failedCredential };
    if (row.revoke_reason === 'expired') return { ok: false, reason: 'expired', hadCookie, failedCredential };

    let keys: { controlKey: string; runtimeKey: string };
    try {
      keys = sessions.decryptKeys(row);
    } catch (error) {
      if (error instanceof SessionUndecryptable) {
        warn(`[auth] session_undecryptable key_id=${row.key_id}`);
        sessions.revoke(id, 'undecryptable', at);
        return { ok: false, reason: 'invalid', hadCookie, failedCredential };
      }
      throw error;
    }

    let user: HubUserSummary;
    try {
      user = JSON.parse(row.user_json) as HubUserSummary;
    } catch {
      sessions.revoke(id, 'undecryptable', at);
      return { ok: false, reason: 'invalid', hadCookie, failedCredential };
    }

    if (at - row.last_seen_at >= livenessIntervalMs) {
      // DEVIATION (documented): the spec measures grace as
      // `now - last_seen_at < graceMs`, which with the default 60 s grace can
      // never hold once the 60 s liveness interval has elapsed. Grace is
      // therefore measured from the END of the liveness interval, so
      // revoke latency stays max(cache, liveness + grace) and an outage does
      // not 503 an idle tab at exactly the moment it would have re-probed.
      const pastGrace = at - row.last_seen_at >= livenessIntervalMs + graceMs;
      const lastFailed = failedProbeAt.get(id);
      const skipProbe = lastFailed !== undefined && at - lastFailed < FAILED_PROBE_BACKOFF_MS;
      const result = skipProbe ? null : await deps.hub.me(keys.controlKey);
      // 401 and 403 both mean the hub no longer honours this key (deleted,
      // disabled, or the account lost access). Neither is an outage: revoke
      // locally so the cookie is cleared, mirroring the bearer path that
      // negative-caches both statuses as `invalid`.
      if (result && (result.status === 401 || result.status === 403)) {
        failedProbeAt.delete(id);
        sessions.revokeAllForUser(row.hub_user_id, result.status === 401 ? 'hub_401' : 'hub_403', at);
        return { ok: false, reason: 'revoked', hadCookie, failedCredential };
      }
      if (result === null || isHubUnavailable(result) || result.status !== 200) {
        if (result !== null) {
          failedProbeAt.set(id, at);
          if (failedProbeAt.size > cacheMax) {
            const oldest = failedProbeAt.keys().next().value;
            if (oldest !== undefined) failedProbeAt.delete(oldest);
          }
        }
        if (pastGrace) return { ok: false, reason: 'hub_unavailable', hadCookie, failedCredential };
        // continue with last-good
      } else {
        failedProbeAt.delete(id);
        const fresh = hubUserFromMeBody(result.body);
        if (fresh) user = fresh;
        // Force the write so the next probe is a full interval away (the
        // 5-minute touch throttle would otherwise re-probe on every request
        // between 60 s and 5 min).
        sessions.touch(id, at, { force: true });
      }
    } else {
      sessions.touch(id, at);
    }

    return {
      ok: true,
      principal: createUserPrincipal({
        kind: 'user',
        hubUserId: row.hub_user_id,
        user,
        source: { via: 'cookie', sessionId: id },
        hubUrl,
        controlKey: keys.controlKey,
        runtimeKey: keys.runtimeKey,
      }),
    };
  }

  return {
    async resolve(req) {
      const cookies = parseCookieHeader(req.get('cookie'));
      const sessionCookie = cookies.get(SESSION_COOKIE);
      const hadCookie = typeof sessionCookie === 'string' && sessionCookie.length > 0;

      const bearer = bearerTokenFromRequest(req);
      if (typeof bearer === 'string' && bearer.length > 0) {
        return resolveBearer(bearer.trim(), hadCookie);
      }
      // A non-Bearer Authorization header (Basic, Digest, garbage) is a
      // present-but-unusable credential: refused, no cookie fall-through (I6).
      const authorization = req.get('authorization');
      if (typeof authorization === 'string' && authorization.trim().length > 0) {
        return { ok: false, reason: 'invalid', hadCookie, failedCredential: 'bearer' };
      }
      if (hadCookie) return resolveCookie(sessionCookie);
      return { ok: false, reason: 'none', hadCookie: false, failedCredential: 'none' };
    },
    invalidateBearer(token) {
      const identityKey = sha256hex(token);
      const cached = cache.get(identityKey);
      cache.delete(identityKey);
      deps.onIdentityInvalidated?.(identityKey);
      if (cached?.kind === 'positive') deps.onUserInvalidated?.(cached.user.id);
    },
    invalidateSession(sessionId) {
      // Cookie principals are not cached in-process; the store row is the truth.
      failedProbeAt.delete(sessionId);
      // The partition is keyed by the control key, which the row still holds
      // (encrypted). Resolve it once so the authority can be evicted too; a row
      // that cannot be decrypted has no live partition to evict.
      try {
        const row = deps.sessions().lookup(sessionId, now());
        if (row) {
          deps.onUserInvalidated?.(row.hub_user_id);
          deps.onIdentityInvalidated?.(sha256hex(deps.sessions().decryptKeys(row).controlKey));
        }
      } catch {
        // undecryptable / missing store: nothing to evict
      }
    },
  };
}
