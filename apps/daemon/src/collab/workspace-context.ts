import { buildWorkspacePermissions } from '@open-design/contracts';
import type {
  CollabMemberRole,
  WorkspaceCollabContext,
  WorkspaceLifecycleState,
  WorkspaceMemberStatus,
  WorkspaceType,
} from '@open-design/contracts';
// The daemon's workspace-authority seam. Presence + sync need the caller's
// workspace identity (workspaceMemberId + role + lifecycle). In production the
// native Hub provider verifies the signed-in identity against its GitLab-backed
// membership directory, then resolves the daemon's locally persisted workspace
// selection. The dev provider below holds an in-memory context for tools-dev.

export interface WorkspaceContextRequest {
  /** The caller's bearer token (the native Hub provider verifies it). */
  authorization?: string | undefined;
  /**
   * The workspace this caller explicitly selected. Client-facing routes must
   * always provide it; it must never be inferred from daemon-global active
   * state because one daemon can serve multiple browser tabs concurrently.
   */
  workspaceId?: string | undefined;
}

export interface WorkspaceContextProvider {
  current(req: WorkspaceContextRequest): Promise<WorkspaceCollabContext | null>;
  /**
   * Resolve one request-selected Workspace without reading or mutating any
   * daemon-global selection. Client-facing routes use this API exclusively.
   */
  resolveExact?(
    req: WorkspaceContextRequest & { workspaceId: string },
  ): Promise<WorkspaceCollabContext | null>;
  /**
   * Dev/demo seam: override the returned context. Absent on a native Hub-backed
   * provider (whose context is derived per-request from the token).
   */
  set?(context: WorkspaceCollabContext | null): void;
  /**
   * Legacy synchronous observation of the most recently resolved context.
   * It performs no network I/O and is populated by `current`, `resolveExact`,
   * or the dev-only `set` seam. Request authorization must not use it because
 * it is neither keyed by Workspace nor guaranteed fresh.
   */
  lastKnown?(): WorkspaceCollabContext | null;
  /**
   * Same cached identity plus a monotonic generation that advances whenever
   * an observed authorization identity changes, including A -> B -> A between
   * two callers' snapshots.
   */
  lastKnownSnapshot?(): {
    context: WorkspaceCollabContext | null;
    generation: number;
  };
}

/**
 * Preserve the legacy observation API while client-facing routes migrate to
 * exact request authority. The wrapper performs no extra network I/O.
 *
 * `lastKnown()` reflects whichever Workspace the provider most recently
 * resolved. It is deliberately not scoped per Workspace and therefore is not
 * authority for reads, writes, or background subscriptions.
 *
 * Authorization generations have a narrower meaning than raw availability.
 * The native Hub provider maps both a transient timeout and a real signed-out response to `null`,
 * so treating every null as a new identity turns A -> transient null -> A into
 * a false workspace switch. The raw context still becomes null (and therefore
 * fails closed while unavailable), but generation advances only when a
 * non-null authoritative identity differs. A later successful A read restores
 * availability without fabricating drift. Dev/demo `set(null)` remains an
 * explicit authoritative clear and does advance the generation.
 */
export function withLastKnownWorkspaceContext(
  provider: WorkspaceContextProvider,
): WorkspaceContextProvider {
  let lastKnown: WorkspaceCollabContext | null = null;
  let lastIdentityKey: string | null | undefined;
  let generation = 0;
  const observe = (
    context: WorkspaceCollabContext | null,
    nullIsAuthoritative: boolean,
  ): void => {
    lastKnown = context;
    if (context === null && !nullIsAuthoritative) return;
    const identityKey = context
      ? JSON.stringify([
          context.workspaceId,
          context.teamId ?? context.workspaceId,
          context.workspaceMemberId,
          context.memberStatus,
          context.lifecycleState,
        ])
      : null;
    if (identityKey !== lastIdentityKey) {
      generation += 1;
      lastIdentityKey = identityKey;
    }
  };
  return {
    ...provider,
    async current(req: WorkspaceContextRequest): Promise<WorkspaceCollabContext | null> {
      const context = await provider.current(req);
      observe(context, false);
      return context;
    },
    ...(provider.resolveExact
      ? {
          async resolveExact(
            req: WorkspaceContextRequest & { workspaceId: string },
          ): Promise<WorkspaceCollabContext | null> {
            const context = await provider.resolveExact!(req);
            observe(context, false);
            return context;
          },
        }
      : {}),
    // Dev/demo provider only (see `set?` above): a direct override is also a
    // same-process source of truth, so update the observation immediately.
    ...(provider.set
      ? {
          set: (context: WorkspaceCollabContext | null) => {
            observe(context, true);
            provider.set!(context);
          },
        }
      : {}),
    lastKnown: () => lastKnown,
    lastKnownSnapshot: () => ({ context: lastKnown, generation }),
  };
}

const WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set(['personal', 'team']);
const ROLES: ReadonlySet<CollabMemberRole> = new Set(['owner', 'admin', 'member']);
const MEMBER_STATUSES: ReadonlySet<WorkspaceMemberStatus> = new Set(['active', 'removed']);
const LIFECYCLE_STATES: ReadonlySet<WorkspaceLifecycleState> = new Set([
  'active',
  'locked',
  'deleting',
  'deleted',
]);
const GITLAB_ACCESS_LEVELS = new Set([20, 30, 40, 50]);

/**
 * Validate an untrusted workspace-context payload (dev PUT body / env). Returns
 * the typed context or null if any required enum field is missing or out of enum.
 * Permissions are derived through the contract helper so a dev payload only
 * needs role + lifecycle; the native Hub proxy passes its already-derived
 * values straight through.
 */
export function parseWorkspaceCollabContext(input: unknown): WorkspaceCollabContext | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;
  const workspaceMemberId = typeof raw.workspaceMemberId === 'string' ? raw.workspaceMemberId.trim() : '';
  if (!workspaceMemberId) return null;
  if (!WORKSPACE_TYPES.has(raw.workspaceType as WorkspaceType)) return null;
  if (!ROLES.has(raw.role as CollabMemberRole)) return null;
  if (!GITLAB_ACCESS_LEVELS.has(raw.gitlabAccessLevel as number)) return null;
  if (!MEMBER_STATUSES.has(raw.memberStatus as WorkspaceMemberStatus)) return null;
  if (!LIFECYCLE_STATES.has(raw.lifecycleState as WorkspaceLifecycleState)) return null;

  const workspaceType = raw.workspaceType as WorkspaceType;
  const role = raw.role as CollabMemberRole;
  const gitlabAccessLevel = raw.gitlabAccessLevel as 20 | 30 | 40 | 50;
  const memberStatus = raw.memberStatus as WorkspaceMemberStatus;
  const lifecycleState = raw.lifecycleState as WorkspaceLifecycleState;
  const teamId = typeof raw.teamId === 'string' && raw.teamId.trim() ? raw.teamId.trim() : undefined;
  const workspaceId =
    typeof raw.workspaceId === 'string' && raw.workspaceId.trim()
      ? raw.workspaceId.trim()
      : (teamId ?? workspaceMemberId);
  const context: WorkspaceCollabContext = {
    workspaceId,
    workspaceType,
    workspaceMemberId,
    role,
    gitlabAccessLevel,
    memberStatus,
    lifecycleState,
    permissions: buildWorkspacePermissions({ role, gitlabAccessLevel, lifecycleState, memberStatus }),
  };
  if (teamId) {
    context.teamId = teamId;
  } else if (workspaceType === 'team') {
    // Invariant: a team context always carries
    // teamId — the workspace IS the team scope. Collab gates on `teamId`, so
    // a dev PUT that omits it must not silently disable the collab plane.
    context.teamId = workspaceId;
  }
  if (typeof raw.teamName === 'string' && raw.teamName.trim()) {
    context.teamName = raw.teamName.trim();
  }
  // Any workspace type may carry a name here — the dev/demo lane must be able
  // to drive a personal workspace's label the same way B does.
  if (typeof raw.workspaceName === 'string' && raw.workspaceName.trim()) {
    context.workspaceName = raw.workspaceName.trim();
  }
  if (typeof raw.displayName === 'string' && raw.displayName.trim()) {
    context.displayName = raw.displayName.trim();
  }
  if (typeof raw.lastActiveWorkspaceId === 'string' && raw.lastActiveWorkspaceId.trim()) {
    context.lastActiveWorkspaceId = raw.lastActiveWorkspaceId.trim();
  }
  return context;
}

/**
 * Dev/demo provider: holds a single in-memory context, optionally seeded from
 * `OD_DEV_WORKSPACE_CONTEXT` (JSON). Ignores the request — a native Hub-backed
 * provider derives the context per-caller from the token instead.
 */
export function createDevWorkspaceContextProvider(
  seed?: WorkspaceCollabContext | null,
): WorkspaceContextProvider {
  let context: WorkspaceCollabContext | null = seed ?? readEnvContext();
  return {
    current: () => Promise.resolve(context),
    resolveExact: ({ workspaceId }) =>
      Promise.resolve(context?.workspaceId === workspaceId ? context : null),
    set: (next) => {
      context = next;
    },
  };
}

function readEnvContext(): WorkspaceCollabContext | null {
  const raw = process.env.OD_DEV_WORKSPACE_CONTEXT;
  if (!raw) return null;
  try {
    return parseWorkspaceCollabContext(JSON.parse(raw));
  } catch {
    return null;
  }
}
