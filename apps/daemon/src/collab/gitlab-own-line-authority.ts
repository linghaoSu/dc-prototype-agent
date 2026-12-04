// Own-line write authority for GitLab-backed team projects.
//
// Product decision (2026-10-29): in a GitLab-backed TEAM project every active
// member of the bound workspace who has GitLab write access (Developer, 30, or
// higher) on the backing repository works on THEIR OWN line in a project
// someone else created — chat / runs, manual file edits, uploads, "Update from
// team", "Publish to team" (merge request + approval). Those writes resolve
// into the requester's own clone (`resolveProjectDir({ actor })`, F14c I6), so
// the creator's single-writer rule that protects a CAS team mirror does not
// apply to them. The team version (`main`) moves only through the approved
// merge request.
//
// What stays creator-only is everything that is NOT per line: the project's
// own row and metadata. Renaming the project, deleting it, duplicating it,
// patching its metadata (design-system / scenario bindings), and changing its
// repository visibility keep today's single-writer rule; moving the repository
// to another group keeps its creator-or-workspace-admin rule
// (`authorizeRelocation`). Comments keep their own broader rule (every active
// member of a team share).
//
// Non-GitLab team shares are untouched: creator-only writes, everyone else
// views and comments.
import type { WorkspaceResourceMutationCapability } from './workspace-resource-mutation.js';

/** GitLab `access_level` a member needs to work on their own line (Developer). */
export const GITLAB_OWN_LINE_MIN_ACCESS_LEVEL = 30;

/**
 * Which rule decides a project mutation capability.
 *
 * - `own-line`: lands in the requester's own clone/line. On a GitLab-backed
 *   team project any active workspace member with Developer+ GitLab access may
 *   do it.
 * - `project`: changes the project itself (row, name, metadata, visibility,
 *   existence). Stays with the project's creator exactly as for every other
 *   team share; GitLab access never widens it.
 * - `comment`: comment standing, decided by the comment rule elsewhere.
 */
export type ProjectMutationScope = 'own-line' | 'project' | 'comment';

export function projectMutationScope(
  capability: WorkspaceResourceMutationCapability,
): ProjectMutationScope {
  switch (capability) {
    case 'writeFiles':
      return 'own-line';
    case 'comment':
      return 'comment';
    case 'rename':
    case 'delete':
    case 'duplicate':
      return 'project';
  }
}

type GitLabMetadataLike = {
  provider?: unknown;
  pathWithNamespace?: unknown;
  projectId?: unknown;
  scaffold?: { state?: unknown } | null;
  kind?: unknown;
};

/**
 * Is this project's metadata a GitLab-backed project whose repository exists
 * and whose scaffold finished — i.e. a project members can have own lines in?
 * A project still being scaffolded (or whose scaffold failed) has no team
 * repository yet, so only its creator may write it.
 */
export function isGitLabOwnLineProject(metadata: unknown): boolean {
  const gitlab = (metadata as { gitlab?: GitLabMetadataLike } | null | undefined)?.gitlab;
  if (!gitlab || typeof gitlab !== 'object') return false;
  if (gitlab.provider !== 'gitlab' || typeof gitlab.pathWithNamespace !== 'string') return false;
  if (typeof gitlab.projectId !== 'number' || !Number.isSafeInteger(gitlab.projectId) || gitlab.projectId <= 0) return false;
  if (gitlab.scaffold && gitlab.scaffold.state !== 'ready') return false;
  return true;
}

/** A design system's hidden `ds-<id>` project is governed by the design-system gates. */
export function isDesignSystemGitLabProject(metadata: unknown): boolean {
  return (metadata as { gitlab?: GitLabMetadataLike } | null | undefined)?.gitlab?.kind === 'design-system';
}

export type GitLabOwnLineAccessLookup<Actor> = (
  actor: Actor,
  projectId: string,
) => Promise<number | null>;

/**
 * Cached "does this user have Developer+ on this project's repository?" check.
 *
 * Every write request and every `/collab/status` poll (5 s) asks this, so the
 * GitLab member read is cached per (user, project) for `ttlMs`. A lookup
 * failure is never cached and is rethrown, so the gate answers 503 rather than
 * guessing; a demotion is honoured within `ttlMs`.
 */
export function createGitLabOwnLineAccessCheck<Actor extends { hubUserId: string }>(deps: {
  lookup: GitLabOwnLineAccessLookup<Actor>;
  ttlMs?: number;
  now?: () => number;
  maxEntries?: number;
  /** A denied level is re-read with `refreshDenied` at most this often (hub reveals are rate-limited). */
  deniedRefreshMs?: number;
}) {
  const ttlMs = deps.ttlMs ?? 30_000;
  const deniedRefreshMs = deps.deniedRefreshMs ?? 3_000;
  const now = deps.now ?? (() => Date.now());
  const maxEntries = deps.maxEntries ?? 2_000;
  const cache = new Map<string, { level: number; at: number }>();
  const inFlight = new Map<string, Promise<number>>();
  return {
    /** `refreshDenied`: a cached level below the floor is re-read once it is `deniedRefreshMs` old (a project still preparing). */
    async accessLevel(actor: Actor, projectId: string, options: { refreshDenied?: boolean } = {}): Promise<number> {
      const key = `${actor.hubUserId}\u0000${projectId}`;
      const hit = cache.get(key);
      const age = hit ? now() - hit.at : Infinity;
      const recheckDenied = options.refreshDenied === true && hit !== undefined && hit.level < GITLAB_OWN_LINE_MIN_ACCESS_LEVEL && age >= deniedRefreshMs;
      if (hit && age < ttlMs && !recheckDenied) return hit.level;
      const pending = inFlight.get(key);
      if (pending) return pending;
      const promise = deps.lookup(actor, projectId)
        .then((level) => {
          const value = typeof level === 'number' && Number.isFinite(level) ? level : 0;
          cache.delete(key);
          cache.set(key, { level: value, at: now() });
          while (cache.size > maxEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
          return value;
        })
        .finally(() => { inFlight.delete(key); });
      inFlight.set(key, promise);
      return promise;
    },
    async allowed(actor: Actor, projectId: string, options: { refreshDenied?: boolean } = {}): Promise<boolean> {
      return (await this.accessLevel(actor, projectId, options)) >= GITLAB_OWN_LINE_MIN_ACCESS_LEVEL;
    },
    forget(projectId?: string): void {
      if (projectId === undefined) { cache.clear(); return; }
      for (const key of [...cache.keys()]) if (key.endsWith(`\u0000${projectId}`)) cache.delete(key);
    },
  };
}

export type GitLabOwnLineAccessCheck<Actor extends { hubUserId: string }> = ReturnType<typeof createGitLabOwnLineAccessCheck<Actor>>;

/** How long after the scaffold turns READY an unlisted member reads as "preparing". */
export const GITLAB_PROJECT_PREPARING_WINDOW_MS = 3 * 60_000;

/**
 * Production 2026-11-04: GitLab refreshes project authorizations
 * asynchronously, so for a short while after the scaffold creates the
 * repository its own creator can be missing from `members/all` (level 0).
 * Within this window level 0 means "not listed yet", not "not a member"; a
 * real role below Developer (1–29) is still a refusal.
 */
export function gitLabProjectPreparing(input: { scaffoldState: string | null; scaffoldUpdatedAt: number | null; level: number; now: number }): boolean {
  if (input.level !== 0 || input.scaffoldState !== 'ready' || input.scaffoldUpdatedAt === null) return false;
  return input.now - input.scaffoldUpdatedAt < GITLAB_PROJECT_PREPARING_WINDOW_MS;
}
