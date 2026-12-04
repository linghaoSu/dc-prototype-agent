// Composition root, Collab cluster (#24b step 4 batch 2, moved out of
// `startServer` in `server.ts`).
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read. Values `startServer` declares after this cluster, and every
// root `let`, are getters on the host. Type-checked.

import { readAnalyticsContext } from '../analytics.js';
import type { AnalyticsService } from '../analytics.js';
import type { RequireGitLabScope } from '../auth/gitlab-scope.js';
import { createHubClient } from '../auth/hub-client.js';
import type { PreparedMultiUserAuth } from '../auth/multi-user-preflight.js';
import { requestPrincipal } from '../auth/principal.js';
import type { RunActor, UserPrincipal } from '../auth/principal.js';
import type { createActiveWorkspaceSelectionStore } from '../collab/active-workspace-selection.js';
import { commentRelayLocalBindingMatches, createCommentRelayOutboxStore } from '../collab/comment-relay-outbox.js';
import { createEventRefreshCoordinator } from '../collab/event-refresh-coordinator.js';
import { GITLAB_OWN_LINE_MIN_ACCESS_LEVEL, createGitLabOwnLineAccessCheck, gitLabProjectPreparing, isDesignSystemGitLabProject, isGitLabOwnLineProject } from '../collab/gitlab-own-line-authority.js';
import { AUTHORITATIVE_PROJECT_PRESENCE_CAPABILITY, WORKSPACE_DIRECTORY_EVENTS_CAPABILITY, startHubEventsSubscriber } from '../collab/hub-events-subscriber.js';
import type { createNativeHubCollabClientFromEnv } from '../collab/native-hub-collab-client.js';
import { createNativeHubCollabService } from '../collab/native-hub-service.js';
import type { createNativeHubTeamProjectCatalogClientFromEnv, createNativeHubTeamProjectCatalogFromEnv } from '../collab/native-hub-team-projects.js';
import { resolveNativeHubWorkspaceEventsEndpoint, workspaceContextFromDirectoryItem } from '../collab/native-hub-workspace-context.js';
import type { HubWorkspaceEvent } from '../collab/hub-events-subscriber.js';
import type { WorkspaceDirectoryFetchResult } from '../collab/native-hub-workspace-context.js';
import { recoverPersistedTeamShareOwnership } from '../collab/persisted-team-share.js';
import { resolveProjectShareDir } from '../collab/project-share-dir.js';
import type { ResourcePublishAdapter } from '../collab/publish-scheduler.js';
import type { ResourceHubPrincipal } from '../collab/resource-principal.js';
import { createCollabRuntime } from '../collab/runtime.js';
import { createTeamProjectsChangeEmitter } from '../collab/team-projects-change-emitter.js';
import { createTeamProjectsLister } from '../collab/team-projects.js';
import { teamResourceRequestScopeForWorkspaceId } from '../collab/team-resource-share.js';
import { impossibleTeamShareRows } from '../collab/team-share-scope.js';
import type { createWorkspaceTypeRegistry } from '../collab/team-share-scope.js';
import { createWorkspaceAuthorityHealthCoordinator } from '../collab/workspace-authority-health.js';
import type { resolveWorkspaceAuthorityCacheMode } from '../collab/workspace-authority-health.js';
import type { WorkspaceAuthority } from '../collab/workspace-authority-registry.js';
import { workspaceContextSourceIsHub } from '../collab/workspace-context-source.js';
import type { WorkspaceContextProvider } from '../collab/workspace-context.js';
import type { WorkspaceExactAuthorityCache } from '../collab/workspace-exact-authority-cache.js';
import type { WorkspaceExactContextCache } from '../collab/workspace-exact-context-cache.js';
import { createWorkspaceHubSubscriptionManager } from '../collab/workspace-hub-subscriptions.js';
import type { WorkspaceHubSubscriptionManager } from '../collab/workspace-hub-subscriptions.js';
import { createWorkspaceInvalidationPoller } from '../collab/workspace-invalidation-poller.js';
import { resolveOptionalLocalWorkspaceRequestAuthority } from '../collab/workspace-resource-mutation.js';
import { SYNC_KEEPS_UPDATED_AT, confirmPreviewCommentPinSeq, deleteProject as dbDeleteProject, ensureTeamProjectCommentConversations, ensureWorkspaceProject, findTeamWorkspaceIdForProject, getProject, getProjectCommentAnchorConversationId, getProjectGitLabScaffold, getWorkspaceProjectByProjectId, insertProject, listProjects, listTeamWorkspaceProjectShares, listWorkspaceProjects, mergeSyncedPreviewComment, rebindWorkspaceProject, setWorkspaceProjectMetadataRefreshPending, updateProject, updateWorkspaceProject } from '../db.js';
import { backfillDesignSystemWorkspaceResources } from '../design-systems/index.js';
import { readNativeHubControlApiContext } from '../integrations/native-hub-context.js';
import { projectResourceIdFor } from '../integrations/native-hub-team-projects.js';
import { recordWorkspaceAuthorityDecision, recordWorkspaceAuthorityRealtimeTransition, recordWorkspaceAuthorityRevocationClear, recordWorkspaceAuthoritySuppressedRequest } from '../metrics/workspace-authority.js';
import { ensureProject, isGitLabBacked, removeProjectDir, resolveProjectDir } from '../projects.js';
import { registerCollabContextRoutes } from '../routes/collab-context.js';
import { createCollabPresenceCloudClient, registerCollabPresenceRoutes } from '../routes/collab-presence.js';
import { registerCollabSyncRoutes } from '../routes/collab-sync.js';
import type { OwnLineWriterAnswer } from '../routes/collab-sync.js';
import type { registerProjectRoutes } from '../routes/project/index.js';
import type { BulkUpgradeService } from '../services/design-systems/gitlab/bulk-upgrade.js';
import type { DesignSystemGitLabRegistry } from '../services/design-systems/gitlab/registry.js';
import type { DesignSystemVersionsServiceWithHook } from '../services/design-systems/gitlab/versions.js';
import type { RepositoryAssociationService } from '../services/gitlab/associate.js';
import type { GitLabProjectRecord } from '../services/gitlab/clone.js';
import { creatableWorkspaceIdForGroup, workspaceIdForGroup as resolveWorkspaceIdForGroup } from '../services/gitlab/merge-policy.js';
import { gitLabWorkspaceDestination } from '../services/gitlab/workspace-destination.js';
import { NativeWorkspaceAuthorityError, freshNativePrincipalDirectory } from '../services/native-workspace-authority.js';
import type { TeamProject, WorkspaceCollabContext } from '@open-design/contracts';

import type Database from 'better-sqlite3';
import type { Express, Request } from 'express';
import type { GitLabServices } from './compose-gitlab.js';
import type { TeamResourcesServices } from './compose-team-resources.js';
import type { WorkspaceAuthorityServices } from './compose-workspace-authority.js';

import type { WorkspaceDirectoryItem } from '@open-design/contracts';
/** What the Collab cluster reads from the composition root. */
export interface CollabComposeContext {
  PROJECTS_DIR: string;
  USER_DESIGN_SYSTEMS_DIR: string;
  activeProjectEventSinks: Map<string, Set<(payload: unknown) => void>>;
  workspaceEventSinks: Map<string, Set<(payload: unknown) => void>>;
  emitProjectEvent: (projectId: string, payload: unknown) => boolean;
  /** Sinks forward the whole payload; the root only requires `type`. */
  emitWorkspaceEvent: <P extends { type: string }>(workspaceId: string, payload: P) => boolean;
  emitWorkspaceDirectoryChanged: () => boolean;
  hubEventRefreshToken: (event: HubWorkspaceEvent) => string | undefined;
  handleHubWorkspaceContextChanged: (workspaceId: string, pollWorkspaceInvalidation: () => Promise<void>, invalidateWorkspaceDirectory?: () => void) => Promise<void>;
  handleHubWorkspaceAccessRevoked: (workspaceId: string, pollWorkspaceInvalidation: () => Promise<void>, invalidateWorkspaceDirectory: () => void) => void;
  createSseResponse: (res: unknown, opts?: unknown) => { send: (event: string, data: unknown, id?: string | number | null) => boolean };
  workspaceAuthorityCacheMode: ReturnType<typeof resolveWorkspaceAuthorityCacheMode>;
  multiUser: boolean;
  principalAuth: PreparedMultiUserAuth | null;
  workspaceHubSubscriptions: WorkspaceHubSubscriptionManager | null;
  readonly workspaceAnalyticsService: AnalyticsService | null;
  projectActorForRequest: (req: any) => RunActor | null;
  app: Express;
  designSystemGitLabRef: { registry: DesignSystemGitLabRegistry | null; upgrades: BulkUpgradeService | null; versions: DesignSystemVersionsServiceWithHook | null; };
  db: Database.Database;
  describeCollabProject: WorkspaceAuthorityServices['describeCollabProject'];
  activeWorkspace: WorkspaceAuthorityServices['activeWorkspace'];
  workspaceTypes: WorkspaceAuthorityServices['workspaceTypes'];
  singletonAuthority: WorkspaceAuthorityServices['singletonAuthority'];
  isWorkspacePrincipalLive: WorkspaceAuthorityServices['isWorkspacePrincipalLive'];
  authorityForReq: WorkspaceAuthorityServices['authorityForReq'];
  contextToResourceHubPrincipal: WorkspaceAuthorityServices['contextToResourceHubPrincipal'];
  currentAuthority: WorkspaceAuthorityServices['currentAuthority'];
  workspaceExactAuthorityCache: WorkspaceAuthorityServices['workspaceExactAuthorityCache'];
  workspaceDirectoryAuthority: WorkspaceAuthorityServices['workspaceDirectoryAuthority'];
  workspaceExactContextCache: WorkspaceAuthorityServices['workspaceExactContextCache'];
  fetchWorkspaceDirectory: WorkspaceAuthorityServices['fetchWorkspaceDirectory'];
  fetchFreshBackgroundWorkspaceDirectory: WorkspaceAuthorityServices['fetchFreshBackgroundWorkspaceDirectory'];
  verifyExplicitWorkspaceRequestContext: WorkspaceAuthorityServices['verifyExplicitWorkspaceRequestContext'];
  listWorkspaceDirectory: WorkspaceAuthorityServices['listWorkspaceDirectory'];
  resolveAuthoritativeTeamWorkspaceContext: WorkspaceAuthorityServices['resolveAuthoritativeTeamWorkspaceContext'];
  nativeHubCollabClient: WorkspaceAuthorityServices['nativeHubCollabClient'];
  collabTeamProjectCatalog: WorkspaceAuthorityServices['collabTeamProjectCatalog'];
  nativeHubTeamProjectCatalog: WorkspaceAuthorityServices['nativeHubTeamProjectCatalog'];
  workspaceTeamProjectCatalog: WorkspaceAuthorityServices['workspaceTeamProjectCatalog'];
  fetchWorkspaceDirectoryForAccountSurfaceFor: WorkspaceAuthorityServices['fetchWorkspaceDirectoryForAccountSurfaceFor'];
  workspaceContextProvider: WorkspaceAuthorityServices['workspaceContextProvider'];
  cachedWorkspaceContextForRequest: WorkspaceAuthorityServices['cachedWorkspaceContextForRequest'];
  verifyWorkspaceContextReadAuthority: WorkspaceAuthorityServices['verifyWorkspaceContextReadAuthority'];
  /** Declared by the team-resources cluster after this one; read per event. */
  readonly reconcileTeamResourcesFromRemote: TeamResourcesServices['reconcileTeamResourcesFromRemote'];
  readonly gitlabClones: Pick<GitLabServices['gitlabClones'], 'removeAllClones'>;
}

export type CollabServices = ReturnType<typeof composeCollab>;

export function composeCollab(host: CollabComposeContext) {
  // `resolveProjectDir` is typed with `ResolveProjectDirOptions`; the CAS share-dir helper declares a looser `opts`.
  const resolveProjectDirForShare = resolveProjectDir as Parameters<typeof resolveProjectShareDir>[3];
  function persistWorkspaceProjectSyncState(
    projectId: string,
    workspaceId: string | null | undefined,
    syncState: 'synced' | 'sync_failed',
  ) {
    if (!workspaceId) return;
    // Where a background upload got to is sync bookkeeping, not a change to the
    // project — see SYNC_KEEPS_UPDATED_AT.
    updateWorkspaceProject(host.db, workspaceId, projectId, {
      syncState,
      updatedAt: SYNC_KEEPS_UPDATED_AT,
    });
  }
  function persistWorkspaceProjectVisibility(
    input: {
      projectId: string;
      principal?: ResourceHubPrincipal | null;
      visibility: 'personal' | 'team';
      ownerMemberId?: string | null;
      updatedByMemberId?: string | null;
    },
  ) {
    const workspaceId = input.principal?.teamId;
    if (!workspaceId) return;
    const project = getProject(host.db, input.projectId);
    // Keyed on the PROJECT, not on (workspace, project): a project belongs to
    // exactly one workspace (collab/workspace-project-home.ts), so a project
    // already bound elsewhere must not gain a second row here.
    if (project && !getWorkspaceProjectByProjectId(host.db, input.projectId)) {
      ensureWorkspaceProject(host.db, {
        projectId: input.projectId,
        workspaceId,
        visibility: 'personal',
        resourceState: 'active',
        createdByWorkspaceMemberId: input.ownerMemberId ?? input.updatedByMemberId ?? null,
        updatedByWorkspaceMemberId: input.updatedByMemberId ?? input.ownerMemberId ?? null,
        resourceHubResourceId: null,
        cloudTombstonedAt: null,
        syncState: 'local_only',
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      });
    }
    const patch = input.visibility === 'team'
      ? {
          visibility: 'team',
          createdByWorkspaceMemberId: input.ownerMemberId ?? input.updatedByMemberId ?? null,
          updatedByWorkspaceMemberId: input.updatedByMemberId ?? input.ownerMemberId ?? null,
          resourceHubResourceId: projectResourceIdFor(input.projectId, input.principal),
          cloudTombstonedAt: null,
          syncState: 'synced',
        }
      : {
          visibility: 'personal',
          updatedByWorkspaceMemberId: input.updatedByMemberId ?? input.ownerMemberId ?? null,
          resourceHubResourceId: null,
          cloudTombstonedAt: Date.now(),
          syncState: 'local_only',
        };
    const persist = host.db.transaction(() => {
      // `rebindWorkspaceProject`, not `updateWorkspaceProject`: the row this
      // event is about can predate the share — a personal draft the user made
      // before ever joining the team it just got shared into — so it sits under
      // an unrelated, stale workspace_id. Asking for an update scoped to the
      // NEW workspaceId would find nothing and silently never migrate it.
      rebindWorkspaceProject(host.db, input.projectId, { ...patch, workspaceId });
      if (input.visibility === 'team') {
        ensureTeamProjectCommentConversations(host.db, input.projectId);
      }
    });
    persist();
  }
  let invalidatePresenceReadCache = (
    _projectId: string,
    _workspaceId?: string,
  ): void => {};
  let markPresenceReadCacheStale = (
    _projectId: string,
    _workspaceId?: string,
  ): void => {};
  // F14c §7: the GitLab publish adapter is bound after the clone service exists
  // (below); the runtime picks it per project through `isGitLabProject`.
  const gitlabAdapterRef: { current: ResourcePublishAdapter | null } = { current: null };
  // F14d: late-bound scaffold entry for `POST /api/projects` gitlab mode (built below).
  const gitlabScaffoldRef: { current: Parameters<typeof registerProjectRoutes>[1]['gitlabScaffold'] extends (() => infer R) | undefined ? R : never } = { current: null };
  const gitLabDestinationForRequest = async (
    req: Express.Request,
    namespace: 'personal' | { groupId: number },
    // A number is a membership floor; `'create'` is the group's own
    // `project_creation_level` (a repository is created or moved into it).
    access: number | 'create' = 30,
  ) => {
    const principal = requestPrincipal(req);
    if (principal.kind !== 'user' || !host.isWorkspacePrincipalLive(principal)) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
    const hub = host.principalAuth?.hub ?? null;
    const groupWorkspaceId = namespace === 'personal'
      ? null
      : access === 'create'
        ? await creatableWorkspaceIdForGroup(hub, principal.controlKey, namespace.groupId)
        : await resolveWorkspaceIdForGroup(hub, principal.controlKey, namespace.groupId, access);
    const directory = await freshNativePrincipalDirectory(principal);
    if (!host.isWorkspacePrincipalLive(principal)) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
    return gitLabWorkspaceDestination(directory.items, namespace, groupWorkspaceId);
  };
  // F14i: `registerProjectRoutes`'s `gitlabConnect` dep is wired at the SAME
  // call as `gitlabScaffold` above (before `requireGitLabScopeGate` exists),
  // so its scope gate is late-bound the same way.
  const requireGitLabScopeRef: { current: RequireGitLabScope | null } = { current: null };
  const repositoryAssociationRef: { current: RepositoryAssociationService | null } = { current: null };
  // 2026-10-29: own-line write authority on GitLab-backed team projects
  // (collab/gitlab-own-line-authority.ts). The GitLab member read is bound
  // after the token lease and API client exist (below); the cache keeps the
  // 5 s status poll and every write from each costing a GitLab round trip.
  const gitLabRepositoryAccessLevelRef: { current: ((actor: RunActor, projectId: string) => Promise<number | null>) | null } = { current: null };
  const gitLabOwnLineAccess = createGitLabOwnLineAccessCheck<RunActor>({
    lookup: async (actor, projectId) => {
      const lookup = gitLabRepositoryAccessLevelRef.current;
      if (!lookup) throw new Error('GitLab repository access is not available');
      return lookup(actor, projectId);
    },
  });
  /** The scaffold turned READY within the preparing window (GitLab may not list members yet). */
  const gitLabProjectRecentlyReady = (projectId: string): boolean => {
    const row = getProjectGitLabScaffold(host.db, projectId);
    return gitLabProjectPreparing({ scaffoldState: row?.state ?? null, scaffoldUpdatedAt: row?.updatedAt ?? null, level: 0, now: Date.now() });
  };
  const gitLabProjectPreparingFor = (projectId: string, level: number): boolean => {
    const row = getProjectGitLabScaffold(host.db, projectId);
    return gitLabProjectPreparing({ scaffoldState: row?.state ?? null, scaffoldUpdatedAt: row?.updatedAt ?? null, level, now: Date.now() });
  };
  /**
   * Does the GitLab Developer floor govern this project's own-line writes?
   * A GitLab-backed TEAM project with a ready repository, bound to a team
   * workspace row. Existing-repository associations run their own (stricter)
   * `repositoryAssociation.authority(…, 30)`, and a design system's hidden
   * project is governed by the design-system gates.
   */
  const gitLabOwnLineFloorApplies = (projectId: string): boolean => {
    if (!host.multiUser) return false;
    const project = getProject(host.db, projectId);
    if (!isGitLabOwnLineProject(project?.metadata) || isDesignSystemGitLabProject(project?.metadata)) return false;
    if ((project?.metadata as { gitlab?: { association?: unknown } } | undefined)?.gitlab?.association) return false;
    const binding = getWorkspaceProjectByProjectId(host.db, projectId);
    return binding?.visibility === 'team' && binding.resourceState === 'active';
  };
  /**
   * `/collab/status` answer: may this verified caller write their own line of
   * a GitLab-backed team project someone else may have created? Same rule the
   * write gate applies (member of the bound workspace + Developer+), computed
   * without a response stream.
   */
  const gitLabOwnLineWriterForStatus = async (
    projectId: string,
    req: Express.Request,
    scope: { workspaceId: string; workspaceMemberId: string },
  ): Promise<OwnLineWriterAnswer> => {
    const denied: OwnLineWriterAnswer = { ownLineWriter: false };
    if (!host.multiUser) return denied;
    const project = getProject(host.db, projectId);
    if (isDesignSystemGitLabProject(project?.metadata)) return denied;
    const binding = getWorkspaceProjectByProjectId(host.db, projectId);
    if (!binding || binding.visibility !== 'team' || binding.resourceState !== 'active'
      || binding.workspaceId !== scope.workspaceId) return denied;
    if (!isGitLabOwnLineProject(project?.metadata)) {
      // A GitLab project whose repository is still being scaffolded (or whose
      // scaffold failed) has no team repository to work in yet.
      return isGitLabBacked(project?.metadata)
        ? { ownLineWriter: false, readOnlyReason: 'repository_not_ready' }
        : denied;
    }
    const actor = host.projectActorForRequest(req);
    if (!actor?.gitlab) return denied;
    const recentlyReady = gitLabProjectRecentlyReady(projectId);
    let level: number;
    try {
      level = await gitLabOwnLineAccess.accessLevel(actor, projectId, { refreshDenied: recentlyReady });
    } catch (error) {
      // A rate-limited or failed member read while GitLab is still settling a
      // new project is "preparing", not an outage.
      if (recentlyReady) return { ownLineWriter: false, readOnlyReason: 'repository_preparing' };
      throw error;
    }
    if (level >= GITLAB_OWN_LINE_MIN_ACCESS_LEVEL) return { ownLineWriter: true };
    if (gitLabProjectPreparingFor(projectId, level)) return { ownLineWriter: false, readOnlyReason: 'repository_preparing' };
    return level > 0
      ? { ownLineWriter: false, readOnlyReason: 'gitlab_role_below_developer', gitlabAccessLevel: level }
      : { ownLineWriter: false, readOnlyReason: 'not_member' };
  };
  const collab = createCollabRuntime({
    workspaceContext: host.workspaceContextProvider,
    // F14e K7: the heartbeat sweep is the only expiry; `OD_PRESENCE_TTL_MS` lets a
    // test shorten it (the hub's own default is the same 30 s).
    ...((() => { const raw = Number(process.env.OD_PRESENCE_TTL_MS); return Number.isFinite(raw) && raw > 0 ? { presenceTtlMs: raw } : {}; })()),
    isGitLabProject: (projectId) => isGitLabBacked(getProject(host.db, projectId)?.metadata),
    gitlabAdapter: {
      publish: (input) => gitlabAdapterRef.current?.publish(input) ?? Promise.resolve(null),
      syncLatest: (input) => gitlabAdapterRef.current?.syncLatest?.(input) ?? Promise.resolve(null),
      pull: (input) => gitlabAdapterRef.current?.pull?.(input) ?? Promise.resolve(null),
      unpublish: async (input) => { await gitlabAdapterRef.current?.unpublish?.(input); },
    },
    resolveProjectDir: async (projectId) => {
      const project = getProject(host.db, projectId);
      // F14c #22: CAS collab never resolves a GitLab project (should-publish is false for them).
      if (isGitLabBacked(project?.metadata)) throw new Error('GitLab-backed projects do not publish through the CAS hub');
      if (project) await ensureProject(host.PROJECTS_DIR, projectId, project.metadata, { actor: null });
      return resolveProjectShareDir(host.PROJECTS_DIR, projectId, project, resolveProjectDirForShare);
    },
    resolvePullDir: (projectId) => resolveProjectDir(host.PROJECTS_DIR, projectId, undefined, { actor: null }),
    describeProject: host.describeCollabProject,
    ...(host.collabTeamProjectCatalog ? { teamProjectCatalog: host.collabTeamProjectCatalog } : {}),
    onPublished: ({ projectId, principal }) => {
      persistWorkspaceProjectSyncState(projectId, principal?.teamId, 'synced');
    },
    onError: ({ projectId, principal }) => {
      persistWorkspaceProjectSyncState(projectId, principal?.teamId, 'sync_failed');
    },
    onMetadataRefreshError: ({ projectId, principal, error }) => {
      console.warn(
        `[od] team project metadata refresh will retry (${principal.teamId}/${projectId}):`,
        error,
      );
    },
    onMetadataRefreshPending: ({ projectId, principal }) => {
      setWorkspaceProjectMetadataRefreshPending(host.db, principal.teamId, projectId, true);
    },
    onMetadataRefreshComplete: ({ projectId, principal }) => {
      setWorkspaceProjectMetadataRefreshPending(host.db, principal.teamId, projectId, false);
    },
    // Collab realtime hop-2: a member joined/left this project's presence set
    // (fires only on explicit join/leave, not on every heartbeat). Push a thin
    // `presence-changed` onto the project's existing events SSE so the open
    // project view re-fetches presence instead of waiting for its poll tick.
    onPresenceChange: ({ projectId }) => {
      markPresenceReadCacheStale(projectId);
      host.emitProjectEvent(projectId, { type: 'presence-changed', projectId, at: Date.now() });
    },
  });
  for (const share of listTeamWorkspaceProjectShares(host.db)) {
    const restored = recoverPersistedTeamShareOwnership(share);
    if (!restored) continue;
    collab.rememberTeamShare(
      restored.projectId,
      restored.principal,
      share.syncState === 'synced' || share.syncState === 'sync_failed' || share.syncState === 'pending_upload'
        ? share.syncState
        : 'pending_upload',
      { metadataRefreshPending: Boolean(share.metadataRefreshPending) },
    );
  }
  /**
   * Heal `workspace_projects` rows that already violate the team-share
   * invariant: `visibility: 'team'` pinned to a PERSONAL workspace (see
   * collab/team-share-scope.ts). Older builds let a share taken while the client
   * sat on its personal workspace persist such a row, and the code guards alone
   * leave an affected user permanently stuck — the row 403s every collab call it
   * scopes and nothing ever rewrites it.
   *
   * Reconciliation at startup rather than a schema migration: the contradiction
   * is only decidable against the workspace DIRECTORY (which ids are teams),
   * which is a signed-in network fact a migration cannot see. Demotion is
   * therefore evidence-gated — a workspace the directory does not name is left
   * exactly as-is, and `visibility: 'personal'` rows are never candidates.
   *
   * A demoted row goes back to a local draft rather than being re-pointed at
   * some team: which team was intended is not recoverable, and the user can
   * simply re-share from the team workspace, which now writes a valid row. This
   * touches local state only — no hub resource is deleted — and deliberately
   * leaves `cloudTombstonedAt` null, so a copy that genuinely exists in the team
   * catalog keeps showing up instead of being suppressed as "unshared here".
   */
  const reconcileImpossibleTeamShares = async (): Promise<number> => {
    await host.listWorkspaceDirectory();
    const broken = impossibleTeamShareRows(listTeamWorkspaceProjectShares(host.db), host.workspaceTypes);
    for (const row of broken) {
      console.warn(
        `[od] healing project ${row.projectId}: its team share pointed at personal workspace ` +
          `${row.workspaceId}, which has no team plane. Re-share it from a team workspace.`,
      );
      updateWorkspaceProject(host.db, row.workspaceId, row.projectId, {
        visibility: 'personal',
        resourceHubResourceId: null,
        cloudTombstonedAt: null,
        syncState: 'local_only',
        // A startup heal of a row that was never valid; nobody changed the
        // project — see SYNC_KEEPS_UPDATED_AT.
        updatedAt: SYNC_KEEPS_UPDATED_AT,
      });
    }
    return broken.length;
  };
  // F10d: background hub jobs have no principal on a multi-user daemon. They
  // are inert there (the singleton directory is empty) and say so once, rather
  // than silently reading nothing. Per-user ownership is a documented follow-up.
  const backgroundHubJobSkipped = new Set<string>();
  const skipBackgroundHubJob = (job: string): boolean => {
    if (!host.multiUser) return false;
    if (!backgroundHubJobSkipped.has(job)) {
      backgroundHubJobSkipped.add(job);
      console.warn(`[authority] background_hub_job_skipped job=${job} reason=no_principal`);
    }
    return true;
  };
  if (!skipBackgroundHubJob('reconcile_impossible_team_shares')) {
    void reconcileImpossibleTeamShares().catch((error) => {
      console.warn('[od] team-share scope reconciliation failed:', error);
    });
  }
  // Spec 9.2 one-time backfill: claim every pre-existing user design system
  // whose metadata.json already names a workspace into the generic
  // `workspace_resources` table too. Idempotent (see
  // `backfillDesignSystemWorkspaceResources`'s own doc comment), so running
  // it unconditionally on every startup is deliberate, same as
  // `reconcileImpossibleTeamShares` just above.
  void backfillDesignSystemWorkspaceResources(host.db, host.USER_DESIGN_SYSTEMS_DIR).catch((error) => {
    console.warn('[od] design-system workspace-resource backfill failed:', error);
  });
  const resolveBoundProjectWorkspaceContext = async (
    projectId: string,
    options: { fresh?: boolean; req?: unknown } = {},
  ): Promise<WorkspaceCollabContext | null> => {
    const binding = getWorkspaceProjectByProjectId(host.db, projectId);
    const workspaceId = binding?.workspaceId?.trim();
    if (!workspaceId) return null;
    // A request-driven caller passes its `req` so the read lands on that
    // principal's partition explicitly; background callers (hub events, the
    // outbox recovery) have none and read the current (singleton) authority.
    const authority = options.req ? host.authorityForReq(options.req) : host.currentAuthority();
    const directory = await (
      options.fresh
        // `fresh` is requested only by the durable comment-outbox recovery
        // service. It must bypass a settled success lease but share the daemon's
        // account-wide outage circuit with other background recovery work.
        ? authority.directory.backgroundFresh()
        : authority.directory.read()
    ).catch(() => ({
      ok: false as const,
      items: [],
    }));
    if (!directory.ok) return null;
    const membership = directory.items.find(
      (item) =>
        item.workspaceId === workspaceId
        && item.workspaceType === 'team'
        && item.memberStatus === 'active'
        && item.lifecycleState !== 'deleted',
    );
    return membership
      ? workspaceContextFromDirectoryItem(membership, {})
      : null;
  };

  // Uncached remote catalog authority for both comment relay delivery and the
  // later project-sharing routes. A missing row is authoritative unshare;
  // transport failure throws so the durable outbox keeps the delivery pending.
  const teamProjectsLister = createTeamProjectsLister({
    ...(host.nativeHubTeamProjectCatalog ? { teamProjectCatalog: host.nativeHubTeamProjectCatalog } : {}),
  });

  // Native Hub collaboration: cross-daemon comments and member directory use
  // the same authenticated Hub authority as projects/resources. There is no
  // separately configured collaboration HTTP backend.
  const nativeHubCollab = host.nativeHubCollabClient
    ? createNativeHubCollabService({
        client: host.nativeHubCollabClient,
        commentOutbox: createCommentRelayOutboxStore(host.db),
        resolveLocalProjectRelayBinding: (projectId) => {
          const binding = getWorkspaceProjectByProjectId(host.db, projectId);
          const workspaceId = binding?.workspaceId?.trim() ?? '';
          const ownerMemberId = binding?.createdByWorkspaceMemberId?.trim() || null;
          if (
            !workspaceId
            || binding?.visibility !== 'team'
            || binding?.resourceState === 'deleted'
          ) return null;
          return { workspaceId, ownerMemberId };
        },
        validateCommentRelayProjectBinding: (record) =>
          commentRelayLocalBindingMatches(
            record,
            getWorkspaceProjectByProjectId(host.db, record.projectId),
          ),
        resolveCommentRelayWorkspaceContext: async (queuedIdentity) => {
          const context = await host.resolveAuthoritativeTeamWorkspaceContext(
            queuedIdentity.workspaceId,
            { fresh: true, backgroundFresh: true },
          );
          const principal = host.contextToResourceHubPrincipal(context);
          if (
            !context
            || !principal
            || principal.memberId !== queuedIdentity.workspaceMemberId
            || principal.teamId !== queuedIdentity.teamId
          ) return null;
          return context;
        },
        listRemoteProjectRelayBindings: async (context) =>
          (await teamProjectsLister(context.workspaceId)).map((project) => ({
            projectId: project.projectId,
            ownerMemberId: project.ownerMemberId,
          })),
        resolveRemoteProjectOwnerMemberId: async (projectId, context) =>
          (await teamProjectsLister(context.workspaceId))
            .find((project) => project.projectId === projectId)
            ?.ownerMemberId ?? null,
        workspaceContext: collab.workspaceContext,
        // Only poll comments for projects the UI is actively viewing — those
        // have a live `/api/projects/:id/events` SSE subscriber, so their id is
        // a key in activeProjectEventSinks. Polling every local project each 5s
        // cycle made one Hub pull per project and did not scale: a workspace
        // with many shared projects turned every tick into a request storm that
        // starved the pull the open project was waiting on. A member picks up a
        // project's comments when they open it
        // (a fresh sink) and stops polling it once they navigate away.
        listProjectIds: () => [...host.activeProjectEventSinks.keys()],
        resolveProjectWorkspaceContext: resolveBoundProjectWorkspaceContext,
        resolveLocalConversationId: (projectId) =>
          getProjectCommentAnchorConversationId(host.db, projectId),
        mergeComment: ({ projectId, conversationId, comment }) =>
          mergeSyncedPreviewComment(host.db, projectId, conversationId, comment),
        onError: (error) => console.warn('[od] Hub collaboration sync error:', error),
        onCommentPushed: ({ projectId, commentId, seq }) => {
          confirmPreviewCommentPinSeq(host.db, projectId, commentId, seq);
        },
        // Collab realtime hop-2 (reference path): when the ~5s comment self-poll
        // merges any teammate change into local storage (a new comment, a
        // strictly-newer edit/status change, or a delete tombstone all count),
        // push a thin `comment-changed` onto the project's existing events SSE.
        // The open project view re-fetches the comment list on receipt, so the
        // owner sees a member's freshly-synced comment without waiting for the
        // web poll tick.
        onMerged: ({ projectId }) =>
          host.emitProjectEvent(projectId, {
            type: 'comment-changed',
            projectId,
            at: Date.now(),
          }),
      })
    : null;
  // The poller registers each open project's exact bound membership before it
  // pulls. There is deliberately no ambient startup registration: no project
  // scope exists yet, so active-workspace state is not data-plane authority.
  nativeHubCollab?.start();
  /**
   * Drop catalog rows this member has already moved back to "personal".
   *
   * A move to personal deletes the hub catalog row in the same request, but
   * every display read above goes through a stale-while-revalidate cache, so
   * for up to one TTL the list still carries the row that was just deleted.
   * That is long enough to paint the "shared" badge back onto a project the
   * user just made private — the unshare looks like it silently reverted. It
   * would also let the publish watcher re-adopt the project as owned-and-
   * shared and republish it.
   *
   * `cloudTombstonedAt` on the local workspace row is the truth for "this
   * member unshared it"; a re-share clears it (see `workspaceProjectMovePatch`
   * in routes/project). The filter runs on the cache OUTPUT, not inside it, so
   * a value cached before the unshare is still gated. Owner scoping keeps a
   * teammate's own share of the same project id visible.
   */
  const withoutLocallyUnsharedProjects = async <
    T extends { projectId: string; ownerMemberId: string },
  >(
    projects: T[],
    explicitScope?: { workspaceId: string; workspaceMemberId: string },
  ): Promise<T[]> => {
    if (!explicitScope || projects.length === 0) return projects;
    const { workspaceId, workspaceMemberId: memberId } = explicitScope;
    const tombstoned = new Set(
      listWorkspaceProjects(host.db, workspaceId)
        .filter((row: any) => row.workspaceVisibility === 'personal' && row.cloudTombstonedAt != null)
        .map((row: any) => row.id),
    );
    if (tombstoned.size === 0) return projects;
    return projects.filter(
      (entry) => !(entry.ownerMemberId === memberId && tombstoned.has(entry.projectId)),
    );
  };
  /**
   * Non-destructive quarantine marker for a pulled Team mirror. The binding
   * state is the central data-plane gate; the project metadata marker also
   * protects legacy/raw read surfaces and records why the bytes remain on
   * disk. Only a later authorized materialization clears it.
   */
  const revokedTeamProjectMirrors = new Set(
    listProjects(host.db)
      .filter((project: any) => project?.metadata?.teamMirrorRevokedAt)
      .map((project: any) => project.id as string),
  );
  const setTeamProjectMirrorRevoked = (
    projectId: string,
    revoked: boolean,
  ): void => {
    const project = getProject(host.db, projectId);
    if (!project) return;
    const metadata: Record<string, unknown> = {
      ...((project.metadata as Record<string, unknown> | null) ?? {}),
    };
    if (revoked) {
      revokedTeamProjectMirrors.add(projectId);
      if (metadata.teamMirrorRevokedAt) return;
      metadata.teamMirrorRevokedAt = Date.now();
    } else {
      revokedTeamProjectMirrors.delete(projectId);
      if (!metadata.teamMirrorRevokedAt) return;
      delete metadata.teamMirrorRevokedAt;
    }
    updateProject(host.db, projectId, {
      metadata,
      updatedAt: SYNC_KEEPS_UPDATED_AT,
    });
  };
  // Security-sensitive ownership decisions stay fresh. Pull, publish,
  // presence, and mutation paths all use this exact lookup so an unshare or
  // member revocation is observed immediately.
  const resolveSharedProjectOwner = async (
    projectId: string,
    explicitScope: { workspaceId: string; workspaceMemberId: string },
  ): Promise<string | null> => {
    const list = await withoutLocallyUnsharedProjects(
      await teamProjectsLister(explicitScope.workspaceId),
      explicitScope,
    );
    return list.find((entry) => entry.projectId === projectId)?.ownerMemberId ?? null;
  };
  // Presence is project-bound data. Its relay scope comes only from the
  // persisted project binding; an ambient active workspace is never a fallback.
  const authoritativePresenceWorkspaces = new Set<string>();
  const presenceScopeFor = (projectId: string): string | undefined =>
    findTeamWorkspaceIdForProject(host.db, projectId)?.trim() || undefined;
  const verifyPresenceWorkspaceRequest = async (
    req: any,
    projectId: string,
    options: { fresh?: boolean; backgroundFresh?: boolean } = {},
  ) => {
    const verified = await host.verifyExplicitWorkspaceRequestContext(
      { req },
      options,
    );
    if (!verified.ok) return verified;
    const binding = getWorkspaceProjectByProjectId(host.db, projectId);
    if (
      binding?.workspaceId
      && binding.workspaceId !== verified.context.workspaceId
    ) {
      return {
        ok: false as const,
        status: 403 as const,
        code: 'WORKSPACE_ACCESS_DENIED' as const,
        message: 'the requested workspace does not own this project',
      };
    }
    return verified;
  };
  const presenceRoutes = registerCollabPresenceRoutes(host.app, {
    collab,
    // Null when this run has no native Hub collaboration transport, which keeps
    // the process-local presence fallback reachable. See
    // `createCollabPresenceCloudClient` for the invariant.
    cloud: createCollabPresenceCloudClient(host.nativeHubCollabClient, presenceScopeFor),
    verifyWorkspaceRequest: (req, projectId) =>
      verifyPresenceWorkspaceRequest(req, projectId, { fresh: false }),
    verifyWorkspaceLeaveRequest: (req, projectId) =>
      verifyPresenceWorkspaceRequest(req, projectId, { fresh: true }),
    verifyWorkspaceReadRequest: (req, projectId) =>
      verifyPresenceWorkspaceRequest(req, projectId, { fresh: false }),
    isProjectShared: async (projectId, context) => {
      const projectContext =
        context ?? await resolveBoundProjectWorkspaceContext(projectId);
      if (!projectContext || projectContext.workspaceType !== 'team') return false;
      // F14e: a GitLab-backed project shared in a team workspace lives in GitLab,
      // not the CAS catalog; its roster is the workspace's members.
      if (isGitLabBacked(getProject(host.db, projectId)?.metadata)) {
        return getWorkspaceProjectByProjectId(host.db, projectId)?.visibility === 'team';
      }
      return Boolean(
        await resolveSharedProjectOwner(projectId, {
          workspaceId: projectContext.workspaceId,
          workspaceMemberId: projectContext.workspaceMemberId,
        }),
      );
    },
    cloudAuthorizesProjectPresence: (projectId) => {
      const workspaceId = findTeamWorkspaceIdForProject(host.db, projectId)?.trim();
      return Boolean(
        workspaceId && authoritativePresenceWorkspaces.has(workspaceId),
      );
    },
  });
  invalidatePresenceReadCache = presenceRoutes.invalidatePresence;
  markPresenceReadCacheStale = presenceRoutes.markPresenceStale;
  const verifyProjectWorkspaceContextForRequest = async (
    req: any,
    projectId?: string,
    options: { fresh?: boolean } = {},
  ) => {
    const verified = await host.verifyExplicitWorkspaceRequestContext(
      { req },
      options,
    );
    if (!verified.ok) return verified;
    if (projectId) {
      const binding = getWorkspaceProjectByProjectId(host.db, projectId);
      if (
        binding?.workspaceId
        && binding.workspaceId !== verified.context.workspaceId
      ) {
        return {
          ok: false as const,
          status: 403 as const,
          code: 'WORKSPACE_ACCESS_DENIED' as const,
          message: 'the requested workspace does not own this project',
        };
      }
    }
    return verified;
  };
  const verifiedWorkspaceContextForRequest = (
    req: any,
    projectId?: string,
  ) => verifyProjectWorkspaceContextForRequest(req, projectId);
  const verifiedWorkspaceReadContextForRequest = (
    req: any,
    projectId?: string,
  ) => verifyProjectWorkspaceContextForRequest(
    req,
    projectId,
    { fresh: false },
  );
  const resolveLocalProjectCommentWorkspaceContext = async (
    req: any,
    projectId: string,
  ) => {
    const binding = getWorkspaceProjectByProjectId(host.db, projectId);
    if (revokedTeamProjectMirrors.has(projectId)) {
      return {
        ok: false as const,
        status: 403 as const,
        code: 'WORKSPACE_PROJECT_PERMISSION_DENIED',
        message: 'workspace project read is not allowed',
      };
    }
    if (!binding?.workspaceId) {
      return { ok: true as const, context: null };
    }
    if (binding.resourceState === 'deleted') {
      return {
        ok: false as const,
        status: 403 as const,
        code: 'WORKSPACE_PROJECT_PERMISSION_DENIED',
        message: 'workspace project read is not allowed',
      };
    }
    const local = resolveOptionalLocalWorkspaceRequestAuthority(req);
    if (!local.ok) return local;
    if (local.context) {
      if (
        local.context.workspaceId !== binding.workspaceId
        || (
          binding.visibility !== 'team'
          && binding.createdByWorkspaceMemberId
          && local.context.workspaceMemberId
            !== binding.createdByWorkspaceMemberId
        )
      ) {
        return {
          ok: false as const,
          status: 403 as const,
          code: 'WORKSPACE_PROJECT_PERMISSION_DENIED',
          message: 'workspace project access is not allowed',
        };
      }
      return {
        ok: true as const,
        context: {
          ...local.context,
          workspaceType: binding.visibility === 'team' ? 'team' : 'personal',
          ...(binding.visibility === 'team'
            ? { teamId: binding.workspaceId }
            : { teamId: null }),
        },
      };
    }
    const persistedMemberId = binding.createdByWorkspaceMemberId?.trim()
      || 'local-user';
    return {
      ok: true as const,
      // A synthesized item for a local binding: no `gitlabAccessLevel` (a directory read would carry it).
      context: workspaceContextFromDirectoryItem({
        workspaceId: binding.workspaceId,
        workspaceName: binding.workspaceId,
        workspaceType: binding.visibility === 'team' ? 'team' : 'personal',
        workspaceMemberId: persistedMemberId,
        role: 'member',
        memberStatus: 'active',
        lifecycleState: 'active',
      } as WorkspaceDirectoryItem, {}),
    };
  };
  const resolveProjectCommentWorkspaceContext = (
    req: any,
    projectId: string,
  ) => resolveLocalProjectCommentWorkspaceContext(req, projectId);
  const resolveProjectCommentReadWorkspaceContext = (
    req: any,
    projectId: string,
  ) => resolveLocalProjectCommentWorkspaceContext(req, projectId);
  const resolveFreshProjectCommentWorkspaceContext = async (
    req: any,
    projectId: string,
  ) => {
    const binding = getWorkspaceProjectByProjectId(host.db, projectId);
    if (
      revokedTeamProjectMirrors.has(projectId)
      || binding?.resourceState === 'deleted'
    ) {
      return {
        ok: false as const,
        status: 403 as const,
        code: 'WORKSPACE_PROJECT_PERMISSION_DENIED',
        message: 'workspace project read is not allowed',
      };
    }
    if (!binding?.workspaceId) {
      return { ok: true as const, context: null };
    }
    return verifiedWorkspaceContextForRequest(req, projectId);
  };
  registerCollabSyncRoutes(host.app, {
    collab,
    verifyWorkspaceReadRequest: verifiedWorkspaceReadContextForRequest,
    resolveOwnLineWriter: gitLabOwnLineWriterForStatus,
    isTeamProjectRevoked: (projectId) =>
      revokedTeamProjectMirrors.has(projectId),
    // Resolve the owner's display name + role from the Hub directory so
    // /collab/status can hand the client a named "created by" banner.
    ...(nativeHubCollab
      ? {
          resolveOwnerDisplayName: async (
            memberId: string,
            context: WorkspaceCollabContext,
          ) => {
            const entry = await nativeHubCollab.resolveMember(memberId, context);
            return entry ? { displayName: entry.displayName, role: entry.role } : null;
          },
        }
      : {}),
  });
  const localNativeHubClients = new Map<string, ReturnType<typeof createHubClient>>();
  const nativeHubForRequest = (req: Request) => {
    const principal = requestPrincipal(req);
    if (principal.kind === 'user') {
      if (!host.principalAuth) return null;
      return { hub: host.principalAuth.hub, controlKey: principal.controlKey };
    }
    if (host.multiUser || principal.kind !== 'local-implicit') return null;
    const session = readNativeHubControlApiContext(process.env, {});
    if (!session?.controlKey || !session.apiUrl) return null;
    let hub = localNativeHubClients.get(session.apiUrl);
    if (!hub) {
      hub = createHubClient(session.apiUrl, fetch, { requireNativeProtocol: true });
      localNativeHubClients.set(session.apiUrl, hub);
    }
    return { hub, controlKey: session.controlKey };
  };
  registerCollabContextRoutes(host.app, {
    workspaceContext: collab.workspaceContext,
    verifyWorkspaceReadAuthority: host.verifyWorkspaceContextReadAuthority,
    readCachedWorkspaceAuthority: host.cachedWorkspaceContextForRequest,
    // F10d: the daemon file pin is single-user only; multi-user pins live on
    // the principal's authority entry.
    ...(host.multiUser ? {} : { activeWorkspace: host.activeWorkspace }),
    multiUser: host.multiUser,
    authorityFor: (req) => host.authorityForReq(req),
    nativeHubForRequest,
    // Every hub-facing dep receives the request and resolves its partition
    // explicitly (F10d); the ALS fallback is only for callers with no `req`.
    // Same directory read the route would have made on its own, wrapped so every
    // workspace type it carries is memoized for the team-share invariant.
    listWorkspaceDirectory: host.listWorkspaceDirectory,
    fetchWorkspaceDirectory: (req) => host.fetchWorkspaceDirectoryForAccountSurfaceFor(req),
    refreshWorkspaceDirectoryAfterMutation: (req) =>
      (req ? host.authorityForReq(req) : host.currentAuthority()).directory.refreshAfterMutation(),
    // Member roster reads use the request-bound native Hub through
    // `nativeHubForRequest`; no process-global CLI member cache is injected.
    // Collab realtime hop-2: the workspace-scoped invalidation SSE. The route
    // registers/deregisters its sink here; the poller below feeds them.
    createSseResponse: host.createSseResponse,
    workspaceEventSinks: host.workspaceEventSinks,
    retainWorkspaceEventInterest: (workspaceId) =>
      host.workspaceHubSubscriptions?.retainEventInterest(workspaceId)
      ?? (() => undefined),
    observeWorkspace: async (req, context, properties) => {
      const service = host.workspaceAnalyticsService;
      const analyticsContext = readAnalyticsContext(req);
      if (!service || !analyticsContext) return;
      await service.identifyGroup({
        context: analyticsContext,
        groupType: 'workspace',
        groupKey: context.workspaceId,
        properties: properties ?? {},
      });
    },
  });
  // Reconnect/source-gap recovery belongs to the Workspace whose upstream
  // subscription observed the gap. Keep one signature state per Workspace so
  // recovering subscribed A while B is the UI selection neither compares A
  // against B's digest nor drops A's refresh.
  const scopedWorkspaceInvalidationPollers = new Map<
    string,
    ReturnType<typeof createWorkspaceInvalidationPoller>
  >();
  const workspaceInvalidationPollerFor = (workspaceIdInput: string) => {
    const workspaceId = workspaceIdInput.trim();
    let poller = scopedWorkspaceInvalidationPollers.get(workspaceId);
    if (!poller) {
      poller = createWorkspaceInvalidationPoller({
        getWorkspaceContext: async () => {
          const context =
            await host.resolveAuthoritativeTeamWorkspaceContext(workspaceId);
          host.workspaceTypes.learn(context);
          return context;
        },
        // Member reads require the browser principal's Hub control identity.
        // This background recovery poller has no principal, so it leaves member
        // invalidation to the authenticated Hub event stream and foreground
        // `/api/workspace/members` reads.
        emit: (payload) => host.emitWorkspaceEvent(workspaceId, payload),
        onPollSuppressed: () => recordWorkspaceAuthoritySuppressedRequest({
          mode: host.workspaceAuthorityCacheMode,
          source: 'directory',
          reason: 'safety_floor',
        }),
        onError: (error) =>
          console.warn(
            `[od] workspace ${workspaceId} invalidation recovery error:`,
            error,
          ),
      });
      scopedWorkspaceInvalidationPollers.set(workspaceId, poller);
    }
    return poller;
  };
  const pollWorkspaceInvalidationForWorkspace = (
    workspaceIdInput: string,
  ): Promise<void> => {
    const workspaceId = workspaceIdInput.trim();
    if (!workspaceId) return Promise.resolve();
    return workspaceInvalidationPollerFor(workspaceId).pollOnce();
  };
  const workspaceAuthorityHealth = createWorkspaceAuthorityHealthCoordinator({
    mode: host.workspaceAuthorityCacheMode,
    catchUp: async (workspaceId) => {
      // A healthy transport is not enough to suppress legacy polling. First
      // cross a fresh directory boundary and close the exact Workspace gap.
      host.workspaceDirectoryAuthority.invalidate('catch_up');
      host.workspaceExactAuthorityCache.invalidate(workspaceId);
      host.workspaceExactContextCache.invalidate(workspaceId, 'catch_up');
      const directory = await host.fetchFreshBackgroundWorkspaceDirectory();
      const membership = directory.ok
        ? directory.items.find((item) =>
            item.workspaceId === workspaceId
            && item.memberStatus === 'active'
            && item.lifecycleState !== 'deleted')
        : undefined;
      if (!membership) {
        throw new Error('exact workspace directory catch-up was unavailable');
      }
      const exactContext = await host.workspaceExactContextCache.refresh(
        { workspaceId },
        'catch_up',
      );
      if (!exactContext || exactContext.workspaceId !== workspaceId) {
        throw new Error('exact workspace catch-up was unavailable');
      }
      await pollWorkspaceInvalidationForWorkspace(workspaceId);
    },
    setDirectoryPollingHealthy: (workspaceId, healthy) =>
      workspaceInvalidationPollerFor(workspaceId).setRealtimeHealthy(healthy),
    setContextCachingHealthy: (workspaceId, healthy) => {
      host.workspaceExactAuthorityCache.setRealtimeHealthy(workspaceId, healthy);
      host.workspaceExactContextCache.setRealtimeHealthy(workspaceId, healthy);
    },
    onDecision: (input) => recordWorkspaceAuthorityDecision({
      mode: host.workspaceAuthorityCacheMode,
      ...input,
    }),
    onError: (error) => {
      console.warn(
        '[od] workspace authority catch-up failed; retaining legacy polling:',
        String(error),
      );
    },
  });
  // Collab realtime hop-1: cloud hub → daemon push channel. The hub emits the
  // same thin invalidation signals the web would otherwise discover by
  // polling. Every upstream stream comes from an explicit leased Workspace
  // interest; reconnect/source-gap handlers run one exact-scope poller cycle
  // to close the disconnect gap.
  const dirtyCommentProjects = new Set<string>();
  // Thin events are invalidation hints, so repeated events for one resource
  // may share refresh work. Authorization revocation and project content stay
  // outside this coordinator: both have immediate, domain-specific handling.
  const hubEventRefreshes = createEventRefreshCoordinator({
    onError: (error, key) => {
      console.warn(`[od] hub event refresh failed key=${key}:`, String(error));
    },
  });
  const workspaceDirectoryRefreshes = createEventRefreshCoordinator({
    // Directory events are account-wide and can be duplicated over several
    // Workspace streams. Preserve an immediate leading refresh plus the final
    // state while bounding a sustained storm to one upstream read per second.
    minIntervalMs: 1_000,
    onError: (error) => {
      console.warn('[od] workspace directory event refresh failed:', String(error));
    },
  });
  const directoryConnectionIdentities = new Map<string, string>();
  const directoryHealthyConnections = new Set<string>();
  const directoryConnectionKey = (
    workspaceId: string,
    identityKey: string,
  ) => `${identityKey}\0${workspaceId}`;
  const currentWorkspaceDirectoryIdentity = () =>
    host.currentAuthority().directoryIdentity();
  const syncWorkspaceDirectoryRealtimeHealth = (): void => {
    const currentIdentity = currentWorkspaceDirectoryIdentity();
    host.workspaceDirectoryAuthority.setRealtimeHealthy(
      [...directoryHealthyConnections].some((key) =>
        key.startsWith(`${currentIdentity}\0`)),
    );
  };
  const requestWorkspaceDirectoryRefresh = (
    reason: 'event_dirty' | 'auth_reject' | 'catch_up',
    token?: string,
    expectedIdentity = currentWorkspaceDirectoryIdentity(),
  ): void => {
    workspaceDirectoryRefreshes.request(
      'workspace-directory',
      async () => {
        if (currentWorkspaceDirectoryIdentity() !== expectedIdentity) return;
        host.workspaceDirectoryAuthority.invalidate(reason);
        const directory = await host.fetchFreshBackgroundWorkspaceDirectory();
        if (currentWorkspaceDirectoryIdentity() !== expectedIdentity) return;
        if (!directory.ok) return;
        host.emitWorkspaceDirectoryChanged();
      },
      token,
    );
  };
  const restoreDirtyCommentProject = (projectId: string) => {
    dirtyCommentProjects.add(projectId);
    // The upstream hub event has already proved that this project changed.
    // If the daemon's eager pull lost a transient race (for example a failed
    // Hub transport attempt), wake the open view once so its exact-scoped list
    // read can redeem the retained dirty mark immediately. That read awaits
    // its pull before serializing comments; a failed read deliberately does
    // not signal again, avoiding a retry storm while the 30s poll remains the
    // recovery floor.
    if (host.activeProjectEventSinks.has(projectId)) {
      host.emitProjectEvent(projectId, {
        type: 'comment-changed',
        projectId,
        at: Date.now(),
      });
    }
  };
  const emitTeamProjectsChanged = createTeamProjectsChangeEmitter({
    invalidateWorkspace: (workspaceId) => {
      host.workspaceTeamProjectCatalog?.invalidateWorkspace(workspaceId);
    },
    emit: host.emitWorkspaceEvent,
  });
  const startWorkspaceHubSubscriber = (subscribedWorkspaceId: string) =>
    startHubEventsSubscriber({
    resolveEndpoint: async () => {
      // Same gating as the workspace-context provider: only the native Hub
      // source has an endpoint (dev daemons must not dial production).
      if (!workspaceContextSourceIsHub(process.env, host.multiUser)) return null;
      // F10d: no upstream stream on a multi-user daemon this slice — the
      // daemon has no key to open one with, and a per-identity subscription
      // model is the documented follow-up. The 30 s poll floor and per-request
      // directory reads stay correct and isolated.
      if (host.multiUser) return null;
      return resolveNativeHubWorkspaceEventsEndpoint(
        subscribedWorkspaceId,
        process.env,
        {},
      );
    },
    onStateChange: (state, connection) => {
      if (state === 'disconnected') {
        authoritativePresenceWorkspaces.delete(subscribedWorkspaceId);
        const identityKey =
          connection.identityKey
          ?? directoryConnectionIdentities.get(subscribedWorkspaceId);
        if (
          !identityKey
          || directoryConnectionIdentities.get(subscribedWorkspaceId)
            === identityKey
        ) {
          directoryConnectionIdentities.delete(subscribedWorkspaceId);
        }
        if (identityKey) {
          directoryHealthyConnections.delete(
            directoryConnectionKey(subscribedWorkspaceId, identityKey),
          );
        }
        syncWorkspaceDirectoryRealtimeHealth();
      }
      console.info(`[od] hub events channel ${state}`);
    },
    onAuthorityHealthChange: ({
      workspaceId,
      identityKey,
      healthy,
      capabilities,
      listenerStatus,
    }) => {
      if (
        identityKey
        && identityKey !== currentWorkspaceDirectoryIdentity()
      ) {
        return;
      }
      const exactWorkspaceId = workspaceId ?? subscribedWorkspaceId;
      const exactIdentityKey =
        identityKey
        ?? directoryConnectionIdentities.get(exactWorkspaceId)
        ?? currentWorkspaceDirectoryIdentity();
      if (capabilities.includes(WORKSPACE_DIRECTORY_EVENTS_CAPABILITY)) {
        directoryConnectionIdentities.set(exactWorkspaceId, exactIdentityKey);
      } else {
        directoryConnectionIdentities.delete(exactWorkspaceId);
      }
      const connectionKey = directoryConnectionKey(
        exactWorkspaceId,
        exactIdentityKey,
      );
      if (
        healthy
        && capabilities.includes(WORKSPACE_DIRECTORY_EVENTS_CAPABILITY)
      ) {
        directoryHealthyConnections.add(connectionKey);
      } else {
        directoryHealthyConnections.delete(connectionKey);
      }
      syncWorkspaceDirectoryRealtimeHealth();
      recordWorkspaceAuthorityRealtimeTransition({
        mode: host.workspaceAuthorityCacheMode,
        healthy,
        memberEvents: capabilities.includes('workspace-member-events-v1'),
        listenerStatus: capabilities.includes(
          'workspace-event-listener-status-v1',
        ),
        sourceGap: listenerStatus?.sourceGap === true,
      });
      void workspaceAuthorityHealth.update({
        workspaceId: exactWorkspaceId,
        healthy,
      });
    },
    onConnect: ({ reconnect, workspaceId, identityKey, capabilities }) => {
      if (
        identityKey
        && identityKey !== currentWorkspaceDirectoryIdentity()
      ) {
        return;
      }
      const verifiedWorkspaceId = workspaceId ?? subscribedWorkspaceId;
      const verifiedIdentityKey =
        identityKey ?? currentWorkspaceDirectoryIdentity();
      if (capabilities.includes(AUTHORITATIVE_PROJECT_PRESENCE_CAPABILITY)) {
        authoritativePresenceWorkspaces.add(verifiedWorkspaceId);
      } else {
        authoritativePresenceWorkspaces.delete(verifiedWorkspaceId);
      }
      if (capabilities.includes(WORKSPACE_DIRECTORY_EVENTS_CAPABILITY)) {
        const hadDirectoryCarrier = [
          ...directoryConnectionIdentities.values(),
        ].includes(verifiedIdentityKey);
        directoryConnectionIdentities.set(
          verifiedWorkspaceId,
          verifiedIdentityKey,
        );
        // One account signal is fanned to every capable stream. Only the first
        // live carrier needs a snapshot boundary; additional Workspace streams
        // would produce the same GET and are intentionally free.
        if (!hadDirectoryCarrier) {
          requestWorkspaceDirectoryRefresh(
            'catch_up',
            undefined,
            verifiedIdentityKey,
          );
        }
      }
      console.info(
        `[od] hub events workspace verified workspaceId=${workspaceId ?? 'unknown'} reconnect=${reconnect}`,
      );
    },
    onDrop: ({ reason, eventName, expectedWorkspaceId, actualWorkspaceId }) => {
      console.warn(
        `[od] hub event dropped reason=${reason} event=${eventName} ` +
          `expectedWorkspaceId=${expectedWorkspaceId ?? 'unknown'} ` +
          `actualWorkspaceId=${actualWorkspaceId ?? 'unknown'}`,
      );
    },
    onAccessRevoked: ({ workspaceId, identityKey, reason }) => {
      if (
        identityKey
        && identityKey !== currentWorkspaceDirectoryIdentity()
      ) {
        return;
      }
      const revocationReceivedAt = performance.now();
      const exactWorkspaceId = workspaceId ?? subscribedWorkspaceId;
      console.info(
        `[od] hub workspace access revoked workspaceId=${exactWorkspaceId} reason=${reason ?? 'unknown'}`,
      );
      host.handleHubWorkspaceAccessRevoked(
        exactWorkspaceId,
        () => pollWorkspaceInvalidationForWorkspace(exactWorkspaceId),
        () => {
          host.workspaceDirectoryAuthority.invalidate('auth_reject');
          host.workspaceExactAuthorityCache.invalidate(exactWorkspaceId);
          host.workspaceExactContextCache.invalidate(
            exactWorkspaceId,
            'auth_reject',
          );
        },
      );
      recordWorkspaceAuthorityRevocationClear(
        host.workspaceAuthorityCacheMode,
        performance.now() - revocationReceivedAt,
      );
      requestWorkspaceDirectoryRefresh(
        'auth_reject',
        `revoked:${exactWorkspaceId}`,
      );
    },
    onDirectoryEvent: (event, connection) => {
      if (
        connection.identityKey
        && connection.identityKey !== currentWorkspaceDirectoryIdentity()
      ) {
        return;
      }
      requestWorkspaceDirectoryRefresh(
        'event_dirty',
        event.at
          ? [event.type, event.workspaceId, event.change, event.at].join(':')
          : undefined,
        connection.identityKey ?? currentWorkspaceDirectoryIdentity(),
      );
    },
    onEvent: (event, connection) => {
      if (
        connection.identityKey
        && connection.identityKey !== currentWorkspaceDirectoryIdentity()
      ) {
        return;
      }
      const eventWorkspaceId =
        event.workspaceId ?? subscribedWorkspaceId;
      console.info(
        `[od] hub workspace event received type=${event.type} ` +
          `workspaceId=${eventWorkspaceId} ` +
          `projectId=${event.projectId ?? 'unknown'} version=${event.version ?? 'unknown'}`,
      );
      switch (event.type) {
        case 'design-system-version-published': {
          // F14h §4.2 — leases NOTHING: mark the DS row stale (or record the tag
          // facts the event carries), tell dependents, relay the workspace event.
          if (!event.resourceId || typeof event.version !== 'string') break;
          const at = event.at ? Date.parse(event.at) : Date.now();
          try {
            host.designSystemGitLabRef.upgrades?.onVersionPublished({
              workspaceId: eventWorkspaceId,
              designSystemId: event.resourceId,
              version: event.version,
              ...(event.tag ? { tag: event.tag } : {}),
              ...(event.commit ? { commit: event.commit } : {}),
              ...(event.digest ? { digest: event.digest } : {}),
              at: Number.isFinite(at) ? at : Date.now(),
            });
          } catch (err) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
            console.warn(`[ds-gitlab] version-published handler failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          host.emitWorkspaceEvent(eventWorkspaceId, { type: 'design-system-version-published', at: Date.now() });
          break;
        }
        case 'team-projects-changed': {
          // A thin signal only: the web refreshes its local project list.
          // The hub-shared project reconciliation that used to run here was
          // retired with that lane (Q-A, 2026-11-16).
          emitTeamProjectsChanged(
            eventWorkspaceId,
            {
              ...(event.projectId ? { projectId: event.projectId } : {}),
              kind: 'catalog',
              // F14i M5: members' UI says "moved to a team space", not "removed".
              // Not a parsed `HubWorkspaceEvent` field today (the subscriber drops it) — kept as written.
              ...((event as { reason?: string }).reason ? { reason: (event as { reason?: string }).reason } : {}),
            },
          );
          break;
        }
        case 'project-metadata-changed': {
          emitTeamProjectsChanged(
            eventWorkspaceId,
            {
              ...(event.projectId ? { projectId: event.projectId } : {}),
              kind: 'metadata',
            },
          );
          if (event.projectId) {
            host.emitProjectEvent(event.projectId, {
              type: 'project-metadata-changed',
              projectId: event.projectId,
              at: Date.now(),
            });
          }
          break;
        }
        case 'comment-changed': {
          const projectId = event.projectId;
          if (!projectId) break;
          if (host.activeProjectEventSinks.has(projectId)) {
            // Project is open here — pull IT now instead of waiting for the
            // next poll tick; the merge emits `comment-changed` to the web.
            // A consumed dirty mark is only redeemed by a pull that actually
            // ran; on a no-op/failed pull restore it so the next comment read
            // retries instead of losing the event outright.
            dirtyCommentProjects.delete(projectId);
            void resolveBoundProjectWorkspaceContext(projectId)
              .then((context) =>
                context?.workspaceId === eventWorkspaceId
                  ? nativeHubCollab?.pullProject(projectId, context) ?? false
                  : false,
              )
              .then((pulled) => {
                if (!pulled) restoreDirtyCommentProject(projectId);
              })
              .catch(() => restoreDirtyCommentProject(projectId));
          } else {
            // Closed project: just mark dirty. The open-project path pulls
            // immediately, and an unopened project costs zero requests.
            dirtyCommentProjects.add(projectId);
          }
          break;
        }
        case 'presence-changed': {
          if (event.projectId) {
            const projectId = event.projectId;
            markPresenceReadCacheStale(projectId, eventWorkspaceId);
            void resolveBoundProjectWorkspaceContext(projectId)
              .then((context) => {
                if (context?.workspaceId !== eventWorkspaceId) return;
                host.emitProjectEvent(projectId, {
                  type: 'presence-changed',
                  projectId,
                  at: Date.now(),
                });
              })
              .catch(() => undefined);
          }
          break;
        }
        case 'project-content-changed': {
          // Keep the thin nudge for an OPEN project view so its status/banner
          // refreshes immediately rather than on the next ~5s poll tick.
          if (event.projectId && host.activeProjectEventSinks.has(event.projectId)) {
            host.emitProjectEvent(event.projectId, {
              type: 'project-metadata-changed',
              projectId: event.projectId,
              at: Date.now(),
            });
          }
          break;
        }
        case 'workspace-context-changed':
          // Cache invalidation is an authorization boundary and must happen for
          // every event in the caller's turn. Only the downstream snapshot work
          // is coalesced below.
          host.workspaceDirectoryAuthority.invalidate('event_dirty');
          host.workspaceExactAuthorityCache.invalidate(eventWorkspaceId);
          host.workspaceExactContextCache.invalidate(
            eventWorkspaceId,
            'event_dirty',
          );
          hubEventRefreshes.request(
            `workspace-context:${eventWorkspaceId}`,
            () => host.handleHubWorkspaceContextChanged(
              eventWorkspaceId,
              () => pollWorkspaceInvalidationForWorkspace(eventWorkspaceId),
            ),
            host.hubEventRefreshToken(event),
          );
          break;
        case 'workspace-members-changed':
          host.workspaceDirectoryAuthority.invalidate('event_dirty');
          host.workspaceExactAuthorityCache.invalidate(eventWorkspaceId);
          host.workspaceExactContextCache.invalidate(
            eventWorkspaceId,
            'event_dirty',
          );
          hubEventRefreshes.request(
            `workspace-context:${eventWorkspaceId}`,
            () => host.handleHubWorkspaceContextChanged(
              eventWorkspaceId,
              () => pollWorkspaceInvalidationForWorkspace(eventWorkspaceId),
            ),
            host.hubEventRefreshToken(event),
          );
          break;
        case 'review-changed': {
          // F14f §5.2: a teammate's daemon reported a review event. Relay onto
          // the project's SSE when this daemon has the project (open tabs
          // re-read `/work` and the review page re-GETs); otherwise drop it —
          // the message-center row is the durable copy.
          if (event.projectId && typeof event.iid === 'number' && getProject(host.db, event.projectId)) {
            host.emitProjectEvent(event.projectId, { type: 'review-changed', projectId: event.projectId, iid: event.iid, state: 'opened', approvals: { required: 0, current: 0 }, at: Date.now() });
          }
          break;
        }
        case 'team-resources-changed': {
          // Project publish/retract operations are Resource Hub mutations and
          // therefore arrive on this generic event family. Projects have their
          // own binding model and non-destructive mirror quarantine; the
          // generic resource coordinator intentionally handles only design
          // systems, plugins, and skills.
          if (event.resourceKind === 'project') {
            emitTeamProjectsChanged(
              eventWorkspaceId,
              {
                ...(event.projectId ? { projectId: event.projectId } : {}),
                kind: 'catalog',
              },
            );
            break;
          }
          // A design-system/plugin/skill resource was shared (moved the
          // 'published' ref) or retracted (removed) on the resource hub.
          // `resourceKind` routes to just that kind's reconciler instead of
          // re-checking all of them on every event — see
          // `reconcileTeamResourcesFromRemote` below (declared
          // later in this function; referencing it here is safe because this
          // callback only ever RUNS once an actual SSE event arrives, well
          // after the rest of `startServer`'s synchronous setup — including
          // that declaration — has completed).
          hubEventRefreshes.request(
            `team-resources:${eventWorkspaceId}:${event.resourceKind ?? '*'}`,
            () => host.reconcileTeamResourcesFromRemote(
              event.resourceKind,
              eventWorkspaceId,
              'push',
              event.resourceId,
            ),
            host.hubEventRefreshToken(event),
          );
          break;
        }
      }
    },
    onReconnect: (connection) => {
      if (
        connection.identityKey
        && connection.identityKey !== currentWorkspaceDirectoryIdentity()
      ) {
        return;
      }
      // Close the disconnect gap: one catch-up cycle over the same reads the
      // pollers watch, plus a comment pull for open projects.
      void pollWorkspaceInvalidationForWorkspace(subscribedWorkspaceId)
        .catch(() => undefined);
      void nativeHubCollab?.pollOnce().catch(() => undefined);
      // Same catch-up principle for the design-system/plugin/skill resource
      // reconciler: a missed 'team-resources-changed' push during the
      // disconnect window is closed by one full re-check across every kind
      // this daemon drives it for (no resourceKind => reconcile all).
      void host.reconcileTeamResourcesFromRemote(undefined, subscribedWorkspaceId, 'catch-up')
        .catch(() => undefined);
    },
    onSourceGap: ({ workspaceId, identityKey, listenerEpoch }) => {
      if (
        identityKey
        && identityKey !== currentWorkspaceDirectoryIdentity()
      ) {
        return;
      }
      console.warn(
        `[od] hub source gap detected listenerEpoch=${listenerEpoch} ` +
          `workspaceId=${workspaceId ?? 'unknown'}`,
      );
      const exactWorkspaceId = workspaceId ?? subscribedWorkspaceId;
      requestWorkspaceDirectoryRefresh(
        'catch_up',
        `source-gap:${listenerEpoch}`,
        identityKey ?? currentWorkspaceDirectoryIdentity(),
      );
      void pollWorkspaceInvalidationForWorkspace(exactWorkspaceId)
        .catch(() => undefined);
      void nativeHubCollab?.pollOnce().catch(() => undefined);
      void host.reconcileTeamResourcesFromRemote(undefined, exactWorkspaceId, 'catch-up')
        .catch(() => undefined);
    },
    onError: (error) => {
      console.warn('[od] hub events channel error (will reconnect):', String(error));
    },
  });
  host.workspaceHubSubscriptions = createWorkspaceHubSubscriptionManager({
    start: startWorkspaceHubSubscriber,
  });
  return { persistWorkspaceProjectSyncState, persistWorkspaceProjectVisibility, invalidatePresenceReadCache, markPresenceReadCacheStale, gitlabAdapterRef, gitlabScaffoldRef, gitLabDestinationForRequest, requireGitLabScopeRef, repositoryAssociationRef, gitLabRepositoryAccessLevelRef, gitLabOwnLineAccess, gitLabProjectRecentlyReady, gitLabProjectPreparingFor, gitLabOwnLineFloorApplies, gitLabOwnLineWriterForStatus, collab, reconcileImpossibleTeamShares, backgroundHubJobSkipped, skipBackgroundHubJob, resolveBoundProjectWorkspaceContext, teamProjectsLister, nativeHubCollab, withoutLocallyUnsharedProjects, revokedTeamProjectMirrors, setTeamProjectMirrorRevoked, resolveSharedProjectOwner, authoritativePresenceWorkspaces, presenceScopeFor, verifyPresenceWorkspaceRequest, presenceRoutes, verifyProjectWorkspaceContextForRequest, verifiedWorkspaceContextForRequest, verifiedWorkspaceReadContextForRequest, resolveLocalProjectCommentWorkspaceContext, resolveProjectCommentWorkspaceContext, resolveProjectCommentReadWorkspaceContext, resolveFreshProjectCommentWorkspaceContext, localNativeHubClients, nativeHubForRequest, scopedWorkspaceInvalidationPollers, workspaceInvalidationPollerFor, pollWorkspaceInvalidationForWorkspace, workspaceAuthorityHealth, dirtyCommentProjects, hubEventRefreshes, workspaceDirectoryRefreshes, directoryConnectionIdentities, directoryHealthyConnections, directoryConnectionKey, currentWorkspaceDirectoryIdentity, syncWorkspaceDirectoryRealtimeHealth, requestWorkspaceDirectoryRefresh, restoreDirtyCommentProject, emitTeamProjectsChanged, startWorkspaceHubSubscriber };
}
