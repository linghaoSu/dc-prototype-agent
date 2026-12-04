import { useEffect, useRef, useState } from 'react';
import type {
  CollabMemberRole,
  CollabReadOnlyReason,
  CollabPresenceMember,
  ProjectVisibility,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { resolveCollabSession } from './collab-session';
import { useCollab } from './useCollab';
import { workspaceIdentityCacheKey } from './workspace-identity';

// Workspace-scoped project ids the current viewer created in THIS browser
// session, tracked at module scope. `createProject()` (`state/projects.ts`)
// calls `markProjectCreatedByViewer` with the exact context used for the create
// request — before this project's own `/collab/status` has had any chance to
// answer. The marker only relaxes that initial UNKNOWN window; an explicit
// daemon status always remains authoritative.
const projectScopesCreatedByViewerThisSession = new Set<string>();

function projectCreationScopeKey(
  projectId: string,
  workspaceContext: WorkspaceCollabContext | null,
): string {
  return JSON.stringify([workspaceIdentityCacheKey(workspaceContext), projectId]);
}

/**
 * Mark `projectId` as created under the exact Workspace authority used by its
 * create request. Call this the moment that request resolves. Idempotent; safe
 * to call more than once for the same identity and id.
 */
export function markProjectCreatedByViewer(
  projectId: string,
  workspaceContext: WorkspaceCollabContext | null,
): void {
  projectScopesCreatedByViewerThisSession.add(
    projectCreationScopeKey(projectId, workspaceContext),
  );
}

/** Test seam: clear the module-level creation cache between tests. */
export function resetProjectsCreatedByViewerCache(): void {
  projectScopesCreatedByViewerThisSession.clear();
}

export interface UseProjectCollabOptions {
  /**
   * Project-bound Workspace authority. Production project views pass the
   * persisted project's resolved context here so ambient navigation cannot
   * retarget status, presence, or pull requests.
   *
   * Omitted or explicit `null` means the project scope is unresolved/refused
   * and keeps collab dormant. There is intentionally no shell-context fallback.
   */
  workspaceContext?: WorkspaceCollabContext | null;
  workspaceContextLoading?: boolean;
  /**
   * `ProjectWorkspaceScope.visibility` for this exact project, as answered by
   * `GET /api/projects/:id/workspace-scope`. See
   * {@link projectIsDaemonConfirmedPersonal} for why the single-writer gate
   * consumes it. Null/omitted while the scope read is pending, or for a legacy
   * unbound project that has no workspace row at all.
   */
  projectVisibility?: ProjectVisibility | null;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  baseUrl?: string;
  heartbeatMs?: number;
  statusPollMs?: number;
  presenceFilePath?: string | null;
  presenceActivity?: CollabPresenceMember['activity'];
  /** F14e: short ref of the line being viewed (pinned line else own line); absent on non-GitLab projects. */
  presenceRef?: string | null;
  /** F14e: what the viewer is doing on that line. */
  presenceMode?: CollabPresenceMember['mode'];
}

interface WorkspaceContextState {
  context: WorkspaceCollabContext | null;
  loading: boolean;
}

function useWorkspaceContextState(options: UseProjectCollabOptions = {}): WorkspaceContextState {
  const hasExplicitWorkspaceContext =
    Object.prototype.hasOwnProperty.call(options, 'workspaceContext');
  const [state, setState] = useState<WorkspaceContextState>(() => {
    return hasExplicitWorkspaceContext
      ? {
          context: options.workspaceContext ?? null,
          loading: options.workspaceContextLoading ?? false,
        }
      : { context: null, loading: true };
  });

  useEffect(() => {
    setState(
      hasExplicitWorkspaceContext
        ? {
            context: options.workspaceContext ?? null,
            loading: options.workspaceContextLoading ?? false,
          }
        : { context: null, loading: true },
    );
  }, [
    hasExplicitWorkspaceContext,
    options.workspaceContext,
    options.workspaceContextLoading,
  ]);

  return state;
}

/**
 * Return the exact project Workspace supplied by the caller. There is no
 * ambient self-fetch fallback: a project must never borrow shell navigation.
 */
export function useWorkspaceContext(options: UseProjectCollabOptions = {}): WorkspaceCollabContext | null {
  return useWorkspaceContextState(options).context;
}

export interface ProjectCollab {
  /** Whether collab (presence + sync) is active for this project + viewer. */
  enabled: boolean;
  /** The viewer's presence identity, when enabled. */
  member: CollabPresenceMember | null;
  present: CollabPresenceMember[];
  publishedVersion: number | null;
  syncState: ReturnType<typeof useCollab>['syncState'];
  /**
   * Whether the viewer should see this project single-writer/read-only. Two
   * independent gates make it read-only:
   *  1. Workspace-level — the workspace is not writable (`permissions
   *     .canWriteSyncedFiles` is false: a locked workspace, or the member was
   *     removed). This freezes EVERYONE, the project owner included.
   *  2. Project-level — the project is shared to the team and the viewer is not
   *     its owner (the member who shared it). Ownership, not workspace role, is
   *     the determinant, so the sharer keeps editing while everyone else views.
   * A personal / unshared project in a writable workspace is never read-only.
   */
  viewerOnly: boolean;
  /**
   * Positive project-writer authority for mutations that must not be inferred
   * from `!viewerOnly`. `pending` covers the status window where the UI may
   * provisionally remain editable but ownership has not been proven yet.
   */
  writerAuthority: 'allowed' | 'denied' | 'pending';
  /**
   * The daemon's own answer (`/collab/status` `ownLineWriter`) that this
   * viewer works on THEIR OWN LINE of a GitLab-backed team project someone
   * else created (GitLab Developer+). It outranks the single-writer reading of
   * the owner id: such a viewer is not read-only, gets the composer, editing,
   * Update from team and Publish. Project-level actions (rename, delete,
   * visibility) are still the creator's — the daemon refuses them.
   */
  ownLineWriter?: boolean;
  /** Why a shared non-owner may only view and comment, when the daemon names it. */
  readOnlyReason?: CollabReadOnlyReason | null;
  /**
   * The viewer's authority here has not resolved — see
   * {@link projectAuthorityPending}. Surfaces that EXPLAIN read-only state
   * (`projectReadOnlyClaim`) say nothing meanwhile; surfaces that DISABLE
   * keep following `viewerOnly`.
   */
  authorityPending?: boolean;
  /** The viewer's GitLab access level reported with `gitlab_role_below_developer`. */
  gitlabAccessLevel?: number | null;
  /**
   * Whether the viewer is this project's OWNER — the member who shared it (its
   * single writer). True only when the polled `ownerMemberId` explicitly matches
   * the current member; it fails closed during the status-load window and for
   * every non-owner. Distinct from `!viewerOnly`, which a workspace-level freeze
   * (locked workspace / removed member) can also flip. Drives per-comment
   * permission gates (the owner may delete or send any member's comment) without
   * re-deriving ownership at the call site.
   */
  isOwner: boolean;
  /**
   * Effective project ownership for UX that must not wait on `/collab/status`.
   * True when status confirms the viewer is the single writer **or** this tab
   * created the project this session. Prefer this over raw `isOwner` for sticky defaults
   * (e.g. default chat open/collapsed) that would otherwise latch wrong while
   * `ownerMemberId` is still missing from a shared status payload.
   */
  isEffectiveOwner: boolean;
  /**
   * Confirmed: this is a shared team project the viewer did **not** create.
   * Requires positive evidence of a different owner (status `ownerMemberId`
   * or a previously confirmed non-owner relationship) — never
   * mere `!isOwner` during the status-unknown window.
   */
  isSharedNonOwner: boolean;
  /**
   * Display name of the member who shared this project (its owner), resolved
   * server-side from the Native Hub member directory. Drives the "这是 {owner}
   * 创建的共享项目" read-only banner. Null when the project is unshared, off-team,
   * or the owner is not in the directory — the banner then falls back to its
   * name-less copy.
   */
  ownerDisplayName: string | null;
  /** The owner's team role (owner/admin/member); null when unresolved. */
  ownerRole: CollabMemberRole | null;
  /** Refresh the presence roster now (hub push-channel consumer). */
  refreshPresence: () => void;
  /** Run one status check now (hub push-channel consumer). */
  checkStatusNow: () => void;
}

/**
 * Whether the daemon has already answered that this project is a private
 * draft — nobody's team share, therefore nobody else's single-writer project.
 *
 * `ProjectWorkspaceScope.visibility` is the `workspace_projects` row itself:
 * the row a share/unshare mutation writes, and the row the daemon's own write
 * gate reads before it allows a file write, rename, or run. It is also the
 * only surface that can answer `personal` — `materializePulledTeamMirror`
 * stamps `visibility: 'team'` on every pulled mirror AND on the placeholder it
 * creates before the first pull, so a project someone else shared is never
 * recorded personal on this daemon.
 *
 * That makes it the right authority for the single-writer gate, and it must
 * outrank `/collab/status`. Status has to consult the remote hub catalog for
 * ownership, so it can fail (403/404/5xx, or simply never answer), and its
 * catalog read is served from a stale-while-revalidate + persisted snapshot
 * cache. The gate below used to fall back to the browser's team-project
 * catalog cache in that window, which for a workspace owner/admin never
 * matches: that cache is keyed by the full workspace identity, and the
 * project-scope context carries the daemon's hardcoded `role: 'member'` while
 * the shell context that filled the cache carries the member's REAL role. With
 * no catalog and no status the gate failed closed forever, and the creator of
 * a personal, local-only project was shown 「这是共享项目」 with Chat, upload,
 * editing and export all disabled while the daemon would have accepted every
 * one of those writes (OPEND-2624).
 */
export function projectIsDaemonConfirmedPersonal(
  visibility: ProjectVisibility | null | undefined,
): boolean {
  return visibility === 'personal';
}

export function resolveProjectWriterAuthority(options: {
  workspaceReadOnly: boolean;
  workspaceContextReadOnly: boolean;
  lostAccessAfterUnshare: boolean;
  shared: boolean;
  isOwner: boolean;
  createdByViewerThisSession: boolean;
  daemonConfirmedPersonal?: boolean;
  /** Daemon-granted own-line write authority (see `ProjectCollab.ownLineWriter`). */
  ownLineWriter?: boolean;
  syncState: ProjectCollab['syncState'];
}): ProjectCollab['writerAuthority'] {
  if (options.workspaceReadOnly || options.lostAccessAfterUnshare) return 'denied';
  if (options.workspaceContextReadOnly) return 'pending';
  // The project's own workspace row already settled this: a private draft has
  // exactly one writer and it is whoever is looking at it.
  if (options.daemonConfirmedPersonal) return 'allowed';
  // A settled daemon status outranks every provisional browser-side witness.
  // Same-session creation exists only to bridge the UNKNOWN window; once
  // status names another writer it must not keep write authority alive.
  if (options.shared) {
    return options.isOwner || options.ownLineWriter ? 'allowed' : 'denied';
  }
  if (options.syncState === 'local_only') return 'allowed';
  if (options.syncState === null && options.createdByViewerThisSession) {
    return 'allowed';
  }
  return 'pending';
}

/**
 * Is the viewer's authority on this project still unresolved, so that no
 * read-only REASON may be stated yet?
 *
 * A reason describes an authority; until that authority is settled, any
 * reason is a guess, and the guess that used to show was "You are not a
 * member of this project's GitLab repository…" for 1–2 s before the project
 * turned editable. Two things settle it, and both must have happened:
 *
 * - the first `/collab/status` request for this project settled — answered
 *   OR failed (a status that keeps failing must not hide the generic
 *   shared-project notice for good);
 * - the project's own workspace scope is no longer being read. The scope read
 *   and the status poll race on open; a status answer that lands first
 *   describes a scope the page has not settled, and the scope's own answer
 *   (`personal`, another workspace) can retract it.
 *
 * Off when collab is not running for this context: there is no authority to
 * wait for, and the surfaces' own fail-closed flags decide alone.
 */
export function projectAuthorityPending(input: {
  collabEnabled: boolean;
  /** `/collab/status` requests for this project that answered or failed. */
  statusAttempts: number;
  workspaceContextLoading: boolean;
}): boolean {
  if (!input.collabEnabled) return false;
  return input.statusAttempts === 0 || input.workspaceContextLoading;
}

/**
 * Real-product collab integration for a project : resolves the workspace
 * context → decides whether collab runs (team member of a live workspace) → runs
 * presence + sync for the viewer. Dormant (enabled=false, no heartbeat) when the
 * project is personal / the viewer is not a team member — so it is safe to mount
 * unconditionally in the project view.
 */
export function useProjectCollab(
  projectId: string | null | undefined,
  options: UseProjectCollabOptions = {},
): ProjectCollab {
  const { context, loading: workspaceContextLoading } = useWorkspaceContextState(options);
  const decision = resolveCollabSession(context);
  const member = decision.member
    ? {
        ...decision.member,
        ...(options.presenceFilePath ? { filePath: options.presenceFilePath } : {}),
        ...(options.presenceActivity !== undefined ? { activity: options.presenceActivity } : {}),
        ...(options.presenceRef !== undefined ? { ref: options.presenceRef } : {}),
        ...(options.presenceMode !== undefined ? { mode: options.presenceMode } : {}),
      }
    : null;
  const collab = useCollab({
    projectId: projectId ?? null,
    member,
    workspaceContext: context,
    enabled: decision.enabled,
    // Collab routes fail closed without an explicit workspace identity. Wait
    // for context, then bind every status/presence request to that exact
    // identity; switching workspace recreates the client and tombstones the
    // old response stream.
    statusEnabled: Boolean(projectId) && decision.enabled,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
    ...(options.statusPollMs !== undefined ? { statusPollMs: options.statusPollMs } : {}),
  });
  const workspaceIdentity = workspaceIdentityCacheKey(context);
  const daemonConfirmedPersonal = projectIsDaemonConfirmedPersonal(
    options.projectVisibility,
  );
  // Gate 1 (workspace-level): a non-writable workspace (locked workspace or
  // a removed member) freezes everyone — consume the Hub's `canWriteSyncedFiles` bit
  // rather than re-deriving from lifecycle so the two lanes cannot drift.
  const workspaceReadOnly = context != null && !context.permissions.canWriteSyncedFiles;
  // Gate 2 (project-level): a project shared to the team (syncState past
  // `local_only`) is read-only for everyone except the member who shared it — the
  // single writer keeps editing their own project. This fails closed: it stays
  // read-only until the polled owner id EXPLICITLY matches the current member, so
  // a non-owner (of any workspace role — including admin/owner) never gets edit
  // affordances during the load window or when a `/collab/status` payload is
  // briefly missing `ownerMemberId`. The real owner sees a momentary read-only
  // state until their id is confirmed, then flips to editable. A personal /
  // unshared project is never read-only on this gate.
  const statusUnknown = decision.enabled && collab.syncState === null;
  const shared = collab.syncState !== 'local_only' && collab.syncState !== null;
  const collabEnabled = decision.enabled && (statusUnknown || shared);
  const isOwner = collab.ownerMemberId != null && collab.ownerMemberId === context?.workspaceMemberId;
  // The daemon settled that this viewer writes their own line here (GitLab
  // team project, Developer+), so the single-writer gate does not apply.
  const ownLineWriter = shared && collab.ownLineWriter;
  // A project this browser tab created moments ago was not shared at create
  // time. Scope the signal to the exact Workspace identity used by the create
  // request so switching to a different Workspace with the same project id
  // cannot inherit it.
  const createdByViewerThisSession =
    Boolean(projectId)
    && projectScopesCreatedByViewerThisSession.has(
      projectCreationScopeKey(projectId as string, context),
    );
  // Context loading is not the same as confirmed off-team. Fail closed during
  // the initial workspace-context request so an already-pulled shared project
  // never flashes writable controls before B confirms the current member.
  // Once the same exact request identity has also received a fresh collab
  // status naming it as owner, however, the single-writer proof is complete:
  // a concurrent project-scope revalidation must not demote that owner to a
  // viewer until the redundant read settles.
  const workspaceContextReadOnly =
    Boolean(projectId)
    && workspaceContextLoading
    && !isOwner
    && !createdByViewerThisSession;
  // Status-confirmed ownership OR the same-session creation shortcut.
  const isEffectiveOwner = isOwner || createdByViewerThisSession;
  const statusNamedDifferentOwner =
    collab.ownerMemberId != null
    && context?.workspaceMemberId != null
    && collab.ownerMemberId !== context.workspaceMemberId;
  // Once `/collab/status` has EXPLICITLY named another member
  // as this project's owner, remember it for as long as this
  // component stays mounted on this projectId. The owner unsharing later
  // makes `/collab/status` regress to the exact same shape as a project that
  // was NEVER shared (syncState: 'local_only', ownerMemberId: null) —
  // `shared && !isOwner` alone cannot tell those two cases apart, and briefly
  // unlocked full edit access (including sending chat messages) for a member
  // who had just lost read access entirely. A project once confirmed to be
  // someone else's must never look like the viewer's own personal project
  // again, no matter what a later poll reports.
  const relationshipScopeKey = projectId
    ? `${workspaceIdentity}:${projectId}`
    : null;
  const confirmedOwnedBySomeoneElseRef = useRef<string | null>(null);
  if (
    confirmedOwnedBySomeoneElseRef.current !== null
    && confirmedOwnedBySomeoneElseRef.current !== relationshipScopeKey
  ) {
    confirmedOwnedBySomeoneElseRef.current = null;
  }
  if (
    projectId
    && shared
    && statusNamedDifferentOwner
  ) {
    confirmedOwnedBySomeoneElseRef.current = relationshipScopeKey;
  }
  const lostAccessAfterUnshare =
    !daemonConfirmedPersonal
    && confirmedOwnedBySomeoneElseRef.current === relationshipScopeKey
    && collab.syncState === 'local_only'
    && !isOwner;
  // The project-level (single-writer) gate. The same-session creation marker
  // is provisional evidence used only while status is UNKNOWN, removing the
  // on-open flash. Once daemon status resolves, its shared/owner facts win.
  const unknownStatusReadOnly =
    statusUnknown
    && !createdByViewerThisSession;
  const sharedReadOnly =
    !daemonConfirmedPersonal
    && (unknownStatusReadOnly || (shared && !isOwner && !ownLineWriter) || lostAccessAfterUnshare);
  const viewerOnly = workspaceContextReadOnly || workspaceReadOnly || sharedReadOnly;
  const writerAuthority = resolveProjectWriterAuthority({
    workspaceReadOnly,
    workspaceContextReadOnly,
    lostAccessAfterUnshare,
    shared,
    isOwner,
    createdByViewerThisSession,
    daemonConfirmedPersonal,
    ownLineWriter,
    syncState: collab.syncState,
  });
  // Positive non-owner evidence only — sticky UX (default-collapsed chat) must
  // not latch on `shared && !isOwner` while ownerMemberId is still missing from
  // an otherwise-shared status payload for the real owner.
  const isSharedNonOwner =
    !daemonConfirmedPersonal
    && !isEffectiveOwner
    && !ownLineWriter
    && ((shared && statusNamedDifferentOwner)
      || lostAccessAfterUnshare);

  return {
    enabled: collabEnabled,
    member,
    present: collab.present,
    publishedVersion: collab.publishedVersion,
    syncState: collab.syncState,
    viewerOnly,
    writerAuthority,
    ownLineWriter,
    readOnlyReason: collab.readOnlyReason ?? null,
    authorityPending: projectAuthorityPending({
      collabEnabled: decision.enabled,
      statusAttempts: collab.statusAttempts,
      workspaceContextLoading,
    }),
    gitlabAccessLevel: collab.gitlabAccessLevel ?? null,
    isOwner,
    isEffectiveOwner,
    isSharedNonOwner,
    ownerDisplayName: collab.ownerDisplayName,
    ownerRole: collab.ownerRole,
    refreshPresence: collab.refreshPresence,
    checkStatusNow: collab.checkStatusNow,
  };
}
