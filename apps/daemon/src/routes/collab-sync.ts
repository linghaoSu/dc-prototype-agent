import type { Express, Request, Response } from 'express';
import {
  type CollabReadOnlyReason,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import type {
  VerifiedWorkspaceRequestContextResult,
} from '../collab/request-workspace-context.js';
import type { CollabRuntime } from '../collab/runtime.js';
import {
  contextToResourceHubPrincipal,
  type ResourceHubPrincipal,
} from '../collab/resource-principal.js';

// GET /api/projects/:id/collab/status — the project-page status read. Its one
// live job is the GitLab own-line answer (`ownLineWriter` / `readOnlyReason` /
// `gitlabAccessLevel`) that drives the read-only banner and write gates, plus
// the share owner of a team project for the "created by" banner.
//
// The hub-shared project lane that used to live here (`POST /collab/pull`,
// `PUT /collab/bootstrap`, the team-mirror materializer, published-head
// enrichment and the first-open placeholder) was retired in Q-A (2026-11-16):
// team projects are GitLab-backed and refresh through
// `POST /api/projects/:id/gitlab/fetch`.

/** `/collab/status` own-line answer: may the caller write, and if not, why. */
export interface OwnLineWriterAnswer {
  ownLineWriter: boolean;
  readOnlyReason?: CollabReadOnlyReason;
  gitlabAccessLevel?: number;
}

export interface RegisterCollabSyncRoutesDeps {
  collab: Pick<
    CollabRuntime,
    | 'publishedVersion'
    | 'projectSyncState'
    | 'projectOwnerMemberId'
  >;
  /**
   * 2026-10-29 product decision: may this verified caller write THEIR OWN LINE
   * of this project even though someone else created it? True only for a
   * GitLab-backed team project bound to the caller's workspace where the
   * caller has GitLab Developer+ access (see
   * `collab/gitlab-own-line-authority.ts`). Status reports it as
   * `ownLineWriter: true` so the web drives its read-only banner and write
   * gates from the daemon's own answer. Must never throw for a denial; a
   * lookup failure is reported as false (the client stays fail-closed and
   * re-polls). A non-writer answer may name WHY (`readOnlyReason`, plus the
   * GitLab `access_level` for a role below Developer) so the read-only banner
   * can say so; the reason is display only.
   */
  resolveOwnLineWriter?: (
    projectId: string,
    req: Request,
    scope: { workspaceId: string; workspaceMemberId: string },
  ) => Promise<boolean | OwnLineWriterAnswer>;
  /**
   * Bounded successful authority lease for the read-only status surface.
   * The directory-derived context is the only authority; client-supplied
   * role/permission headers never are. Null is a fail-closed denial.
   */
  verifyWorkspaceReadRequest?: (
    req: Request,
    projectId?: string,
  ) => Promise<
    | VerifiedWorkspaceRequestContextResult
    | WorkspaceCollabContext
    | null
  >;
  /** Durable "team mirror revoked" marker: status answers 404 while it is set. */
  isTeamProjectRevoked?: (projectId: string) => boolean;
  resolveOwnerDisplayName?: (
    memberId: string,
    context: WorkspaceCollabContext,
  ) => Promise<{ displayName: string; role: 'owner' | 'admin' | 'member' } | null>;
}

const STATUS_ENRICHMENT_CACHE_LIMIT = 256;

function readLruEntry<K, V>(cache: Map<K, V>, key: K): V | undefined {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key)!;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function writeLruEntry<K, V>(cache: Map<K, V>, key: K, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > STATUS_ENRICHMENT_CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (oldest.done) return;
    cache.delete(oldest.value);
  }
}

type RouteWorkspaceVerification =
  | { ok: true; context: WorkspaceCollabContext | null }
  | Exclude<VerifiedWorkspaceRequestContextResult, { ok: true }>;

function normalizeWorkspaceVerification(
  value:
    | VerifiedWorkspaceRequestContextResult
    | WorkspaceCollabContext
    | null,
): RouteWorkspaceVerification {
  if (value && 'ok' in value) return value;
  if (value) return { ok: true, context: value };
  // Lightweight injected adapters use null as a route-specific denial;
  // production supplies the structured verifier result above.
  return { ok: true, context: null };
}

function sendWorkspaceVerificationFailure(
  res: Response,
  verification: Exclude<RouteWorkspaceVerification, { ok: true }>,
) {
  return res.status(verification.status).json({
    error: verification.code,
    message: verification.message,
    ...(verification.retryable ? { retryable: true } : {}),
  });
}

export function registerCollabSyncRoutes(
  app: Express,
  deps: RegisterCollabSyncRoutesDeps,
): void {
  const {
    publishedVersion,
    projectSyncState,
    projectOwnerMemberId,
  } = deps.collab;
  const { resolveOwnLineWriter, isTeamProjectRevoked, resolveOwnerDisplayName } = deps;
  const ownerEnrichmentCache = new Map<
    string,
    {
      entry: { displayName: string; role: 'owner' | 'admin' | 'member' } | null;
      resolvedAt: number;
    }
  >();
  const ownerEnrichmentInFlight = new Map<string, Promise<void>>();
  const OWNER_ENRICHMENT_TTL_MS = 30_000;

  async function statusIdentityForRequest(projectId: string, req: Request): Promise<{
    verification: RouteWorkspaceVerification;
    context: WorkspaceCollabContext | null;
    principal: ResourceHubPrincipal | null;
    workspaceId: string | null;
  }> {
    let verification: RouteWorkspaceVerification;
    if (!deps.verifyWorkspaceReadRequest) {
      verification = { ok: true, context: null };
    } else {
      try {
        verification = normalizeWorkspaceVerification(
          await deps.verifyWorkspaceReadRequest(req, projectId),
        );
      } catch {
        verification = {
          ok: false,
          status: 503,
          code: 'WORKSPACE_AUTHORITY_UNAVAILABLE',
          message: 'workspace membership authority is temporarily unavailable',
          retryable: true,
        };
      }
    }
    const context = verification.ok ? verification.context : null;
    return {
      verification,
      context,
      principal: contextToResourceHubPrincipal(context),
      workspaceId: context?.workspaceId?.trim() || null,
    };
  }

  app.get('/api/projects/:id/collab/status', async (req, res) => {
    const projectId = req.params.id;
    if (isTeamProjectRevoked?.(projectId)) {
      return res.status(404).json({ error: 'PROJECT_NOT_FOUND' });
    }
    const {
      verification,
      context,
      principal,
      workspaceId: resolvedWorkspaceId,
    } = await statusIdentityForRequest(projectId, req);
    if (!verification.ok) {
      return sendWorkspaceVerificationFailure(res, verification);
    }
    if (!context || !resolvedWorkspaceId) {
      return res.status(403).json({ error: 'WORKSPACE_PROJECT_STATUS_DENIED' });
    }
    const syncState = projectSyncState(projectId, principal);
    const ownerMemberId = projectOwnerMemberId(projectId, principal);
    let ownerDisplayName: string | undefined;
    let ownerRole: 'owner' | 'admin' | 'member' | undefined;
    const callerIsOwner =
      ownerMemberId != null && principal?.memberId != null && ownerMemberId === principal.memberId;
    // The owner's display name is remote enrichment and must never hold this
    // response open: it is cached by the exact viewer/team/owner/project tuple
    // and becomes visible on the next poll.
    const enrichmentKey = JSON.stringify([
      resolvedWorkspaceId ?? '',
      principal?.teamId ?? '',
      principal?.memberId ?? '',
      ownerMemberId ?? '',
      projectId,
    ]);
    const cachedOwnerName = readLruEntry(ownerEnrichmentCache, enrichmentKey);
    const ownerNameEntry = cachedOwnerName?.entry ?? null;
    if (ownerNameEntry) {
      ownerDisplayName = ownerNameEntry.displayName;
      ownerRole = ownerNameEntry.role;
    }
    if (
      ownerMemberId &&
      resolvedWorkspaceId &&
      context &&
      principal &&
      !callerIsOwner &&
      resolveOwnerDisplayName &&
      (!cachedOwnerName || Date.now() - cachedOwnerName.resolvedAt >= OWNER_ENRICHMENT_TTL_MS) &&
      !ownerEnrichmentInFlight.has(enrichmentKey)
    ) {
      const refreshOwner = resolveOwnerDisplayName(ownerMemberId, context)
        .then((entry) => {
          writeLruEntry(ownerEnrichmentCache, enrichmentKey, {
            entry,
            resolvedAt: Date.now(),
          });
        })
        .catch(() => undefined)
        .finally(() => {
          if (ownerEnrichmentInFlight.get(enrichmentKey) === refreshOwner) {
            ownerEnrichmentInFlight.delete(enrichmentKey);
          }
        });
      ownerEnrichmentInFlight.set(enrichmentKey, refreshOwner);
    }

    let ownLineAnswer: OwnLineWriterAnswer = { ownLineWriter: false };
    if (resolveOwnLineWriter && principal?.memberId) {
      try {
        const answer = await resolveOwnLineWriter(projectId, req, {
          workspaceId: resolvedWorkspaceId,
          workspaceMemberId: principal.memberId,
        });
        ownLineAnswer = typeof answer === 'boolean' ? { ownLineWriter: answer } : answer;
      } catch {
        ownLineAnswer = { ownLineWriter: false };
      }
    }
    const ownLineWriter = ownLineAnswer.ownLineWriter === true;
    const readOnlyReason = ownLineWriter ? undefined : ownLineAnswer.readOnlyReason;
    res.json({
      publishedVersion: publishedVersion(projectId, principal),
      materializedVersion: null,
      syncState,
      ownerMemberId,
      ...(ownerDisplayName ? { ownerDisplayName } : {}),
      ...(ownerRole ? { ownerRole } : {}),
      ...(ownLineWriter ? { ownLineWriter: true } : {}),
      ...(readOnlyReason ? { readOnlyReason } : {}),
      ...(readOnlyReason === 'gitlab_role_below_developer'
        && typeof ownLineAnswer.gitlabAccessLevel === 'number'
        ? { gitlabAccessLevel: ownLineAnswer.gitlabAccessLevel }
        : {}),
    });
  });

}
