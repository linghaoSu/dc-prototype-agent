// F14c §2.5 — `withGitLabToken`: the one way the daemon holds a user's GitLab
// token, and only for the duration of `fn`. The token is a function argument
// (never a field, never logged, never cached beyond `fn`); the hub owns the
// refresh lock, so on a GitLab 401 the daemon re-reveals ONCE with
// `rejectedTokenTail` (F14b L5, D3) and treats a second rejection as a revoked
// session. This module bypasses `RunCredentialSource.revealOne` on purpose:
// that path checks `settings.doc.secretNames`, which never lists the hub-only
// lease name.
//
// Guard note: this file is in the reveal-caller allowlist ("credential env
// readers"); it never imports the agent-env seam.

import type { HubClient, HubRevealBody } from '../../auth/hub-client.js';
import type { GitLabReadVerb } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { ProjectHistoryError } from '../project-history/git.js';

export type GitLabOperation = 'clone' | 'fetch' | 'push' | 'publish' | 'approve' | 'merge' | 'resolve' | 'tag' | 'pages' | 'api' | 'read';

/**
 * #27 §6: what a read lease claims. Recorded by the hub on the `secret_read`
 * row BEFORE the read; never an authorization input. Every verb except
 * `resolve` names its target by id or by `path_with_namespace`.
 */
export interface GitLabReadLeaseOp {
  operation: 'read';
  verb: GitLabReadVerb;
  runId?: string;
  projectId?: string;
  ref?: string;
  targetRepositoryId?: number;
  targetRepositoryPath?: string;
}

export interface GitLabLeaseOp {
  operation: GitLabOperation;
  projectId?: string;
  ref?: string;
  runId?: string;
  verb?: GitLabReadVerb;
  targetRepositoryId?: number;
  targetRepositoryPath?: string;
}

/**
 * The narrowed lease the agent read seam depends on: it can only ask for
 * `operation:'read'`. `TokenLeaseService` satisfies it structurally.
 */
export interface GitLabReadLeaseService {
  withGitLabToken<T>(actor: RunActor | null, op: GitLabReadLeaseOp, fn: (lease: GitLabLease, retry: RetrySignal) => Promise<T>): Promise<T>;
}

export interface GitLabLease {
  token: string;
  /** Unix ms. */
  expiresAt: number;
  /** Last 4 chars — safe for logs and the `rejectedTokenTail` claim. */
  tail: string;
}

export type GitLabLeaseErrorCode =
  | 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE'
  | 'GITLAB_ACTOR_REQUIRED'
  | 'GITLAB_SCOPE_UPGRADE_REQUIRED'
  | 'GITLAB_SESSION_REVOKED'
  | 'GITLAB_LEASE_RATE_LIMITED'
  | 'GITLAB_UNAVAILABLE';

export class GitLabLeaseError extends ProjectHistoryError {
  constructor(code: GitLabLeaseErrorCode, status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'GitLabLeaseError';
  }
}

/** Thrown by `fn` (via `retry.rejected()`) when GitLab answered 401 to the leased token. */
export class GitLabTokenRejected extends Error {
  constructor() {
    super('GitLab rejected the leased token');
    this.name = 'GitLabTokenRejected';
  }
}

export interface RetrySignal {
  /** Returns the error to throw so `withGitLabToken` re-reveals once. */
  rejected(): GitLabTokenRejected;
}

export interface TokenLeaseDeps {
  hub: Pick<HubClient, 'reveal'>;
  multiUser: boolean;
  daemonInstanceId: string;
  timeoutMs: number;
  now?: () => number;
  /** → `server.ts` `onHubUserInvalidated` (forgets credentials, destroys subjects). */
  onSessionRevoked: (hubUserId: string) => void;
  log?: (message: string) => void;
}

export interface TokenLeaseService {
  withGitLabToken<T>(
    actor: RunActor | null,
    op: GitLabLeaseOp,
    fn: (lease: GitLabLease, retry: RetrySignal) => Promise<T>,
  ): Promise<T>;
}

const LEASE_NAME = 'GITLAB_ACCESS_TOKEN';
const PREEMPTIVE_RELEASE_MS = 60_000;

const RETRY: RetrySignal = Object.freeze({ rejected: () => new GitLabTokenRejected() });

export function isGitLabTokenRejected(err: unknown): err is GitLabTokenRejected {
  return err instanceof GitLabTokenRejected || (err instanceof Error && err.name === 'GitLabTokenRejected');
}

export function createTokenLeaseService(deps: TokenLeaseDeps): TokenLeaseService {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));

  function revoke(actor: RunActor, why: string): GitLabLeaseError {
    log(`[gitlab-lease] session revoked for ${actor.hubUserId}: ${why}`);
    deps.onSessionRevoked(actor.hubUserId);
    return new GitLabLeaseError('GITLAB_SESSION_REVOKED', 401, 'your GitLab session is no longer valid; sign in again');
  }

  async function revealOnce(actor: RunActor, op: GitLabLeaseOp, rejectedTokenTail?: string): Promise<GitLabLease> {
    const body: HubRevealBody = {
      names: [LEASE_NAME],
      purpose: {
        kind: 'gitlab',
        daemonInstanceId: deps.daemonInstanceId,
        operation: op.operation,
        ...(op.runId ? { runId: op.runId } : {}),
        ...(op.projectId ? { projectId: op.projectId } : {}),
        ...(op.ref ? { ref: op.ref } : {}),
        ...(op.operation === 'read' && op.verb ? { verb: op.verb } : {}),
        ...(op.operation === 'read' && op.targetRepositoryId !== undefined ? { targetRepositoryId: op.targetRepositoryId } : {}),
        ...(op.operation === 'read' && op.targetRepositoryPath ? { targetRepositoryPath: op.targetRepositoryPath } : {}),
        ...(rejectedTokenTail ? { rejectedTokenTail } : {}),
      },
    };
    const result = await deps.hub.reveal(actor.runtimeKey, body, deps.timeoutMs);
    if (result.status === 0) throw new GitLabLeaseError('GITLAB_UNAVAILABLE', 503, 'the hub is unreachable', { retryable: true });
    if (result.status === 401 || result.status === 403) throw revoke(actor, `hub ${result.status} on lease`);
    if (result.status === 429) {
      const retryAfterSec = readRetryAfter(result.body);
      throw new GitLabLeaseError('GITLAB_LEASE_RATE_LIMITED', 429, 'too many GitLab operations; wait a moment', { retryAfterSec, retryable: true });
    }
    if (result.status >= 500 || result.status !== 200) {
      throw new GitLabLeaseError('GITLAB_UNAVAILABLE', 503, 'GitLab access is temporarily unavailable', { retryable: true, hubStatus: result.status });
    }
    const parsed = parseLeaseBody(result.body, now());
    if (parsed.kind === 'unavailable') {
      if (parsed.reason === 'no_grant' || parsed.reason === 'scope_insufficient') {
        throw new GitLabLeaseError('GITLAB_SCOPE_UPGRADE_REQUIRED', 428, 'Design Loom needs wider access to your GitLab projects; grant it and retry', { reason: parsed.reason });
      }
      throw new GitLabLeaseError('GITLAB_UNAVAILABLE', 503, 'GitLab access is temporarily unavailable', { reason: parsed.reason });
    }
    return parsed.lease;
  }

  async function withGitLabToken<T>(
    actor: RunActor | null,
    op: GitLabLeaseOp,
    fn: (lease: GitLabLease, retry: RetrySignal) => Promise<T>,
  ): Promise<T> {
    if (!deps.multiUser) throw new GitLabLeaseError('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 409, 'GitLab projects need a multi-user daemon');
    if (actor === null) throw new GitLabLeaseError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in user');
    let lease = await revealOnce(actor, op);
    if (lease.expiresAt - now() < PREEMPTIVE_RELEASE_MS) {
      zero(lease);
      lease = await revealOnce(actor, op);
    }
    let retried = false;
    for (;;) {
      const current = lease;
      try {
        return await fn(current, RETRY);
      } catch (err) {
        if (!isGitLabTokenRejected(err)) throw err;
        if (retried) throw revoke(actor, `GitLab rejected the token twice (…${current.tail})`);
        retried = true;
        log(`[gitlab-lease] token …${current.tail} rejected for ${actor.hubUserId} (${op.operation}); re-leasing once`);
        lease = await revealOnce(actor, op, current.tail);
      } finally {
        zero(current);
      }
    }
  }

  return { withGitLabToken };
}

function zero(lease: GitLabLease): void {
  lease.token = '';
  lease.expiresAt = 0;
}

function readRetryAfter(body: unknown): number {
  const raw = (body as { retryAfterSec?: unknown } | null)?.retryAfterSec;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : 30;
}

function parseLeaseBody(body: unknown, at: number): { kind: 'ok'; lease: GitLabLease } | { kind: 'unavailable'; reason: string } {
  const b = (body ?? {}) as { values?: Record<string, unknown>; unavailable?: unknown; reasons?: Record<string, unknown>; expiresAt?: Record<string, unknown> };
  const value = b.values?.[LEASE_NAME];
  if (typeof value === 'string' && value.length > 0) {
    const iso = b.expiresAt?.[LEASE_NAME];
    const parsed = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
    const expiresAt = Number.isFinite(parsed) ? parsed : at + 2 * 60 * 60 * 1000;
    return { kind: 'ok', lease: { token: value, expiresAt, tail: value.slice(-4) } };
  }
  const reason = b.reasons?.[LEASE_NAME];
  return { kind: 'unavailable', reason: typeof reason === 'string' ? reason : 'not_set' };
}
