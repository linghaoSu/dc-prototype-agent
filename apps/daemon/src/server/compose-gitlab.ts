// Composition root, GitLab cluster (#24b step 4 batch 1, moved out of
// `startServer` in `server.ts`).
//
// F14c–F14h and #27 G2 as the daemon wires them: the token lease, the remote
// git seam, the GitLab API client, the agent read service and its prompt
// context, per-user clones and the warm path, visibility, relocation,
// scaffold / repository association, the own line, publish and review, the
// design-system GitLab registry / versions / upgrades / own-line sync, work
// lines and clash resolution, plus the hooks it installs on project history
// and the refs the project routes read lazily. `composeGitLab(host)` runs the
// same statements in the same order (one awaited boot repair inside) and hands
// every value back under its original name.
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read; the auth `let`s the root assigns later (`sessionStore`,
// `principalResolver`, `onHubUserInvalidated`) are getters. Type-checked.

import { countDesignSystemFollowers } from '../services/design-systems/gitlab/dependents-count.js';
import { readAppConfigSync, writeAppConfig } from '../app-config.js';
import { createRequireGitLabScope } from '../auth/gitlab-scope.js';
import { requestPrincipal, type RunActor } from '../auth/principal.js';
import { lastKnownGitLabPagesUrl, lastKnownGitLabUrl } from '../auth/resolve-principal.js';
import { createGitLabResourcePublishAdapter } from '../collab/gitlab-resource-publish-adapter.js';
import {
  createPublicGitLabComment,
  deleteProjectGitLabRelocation,
  deletePublicGitLabComment,
  findTeamWorkspaceIdForProject,
  getProject,
  getProjectGitLabRelocation,
  getProjectGitLabRelocationByRemoteId,
  getProjectGitLabScaffold,
  getProjectGitLabSync as getProjectGitLabSyncRow,
  getPublicGitLabComment,
  getWorkspaceProjectByProjectId,
  getWorkspaceResourceByResourceId,
  insertProjectGitLabRelocation,
  listProjectGitLabSyncUsers,
  listProjects,
  listPublicGitLabComments,
  listWorkspaceProjects,
  rebindWorkspaceProject,
  type ProjectGitLabRelocationRow,
  updateProject,
  updatePublicGitLabComment,
} from '../db.js';
import { writeUserDesignSystemWorkspaceClaim } from '../design-systems/index.js';
import { registerGitLabReadConfigRoutes } from '../gitlab-read-config-routes.js';
import { registerGitLabReadRoutes } from '../gitlab-read-routes.js';
import { sendApiError } from '../http/api-errors.js';
import { installGitLabCloneResolver, isGitLabBacked } from '../projects.js';
import { probeScope } from '../routes/project/gitlab.js';
import { registerPublicGitLabProjectRoutes } from '../routes/public-gitlab-project.js';
import { createBulkUpgradeService } from '../services/design-systems/gitlab/bulk-upgrade.js';
import {
  readDesignSystemCatalogueBase,
  refreshDesignSystemCatalogueFromClone,
  resolveGitLabDesignSystemCatalogueRoot,
  withDesignSystemCatalogueLock,
} from '../services/design-systems/gitlab/catalogue-refresh.js';
import { designSystemBootstrapFiles } from '../services/design-systems/gitlab/bootstrap-files.js';
import { designSystemCloneId, designSystemIdFromCloneId, type DesignSystemGitLabRecord } from '../services/design-systems/gitlab/layout.js';
import { repairDesignSystemGitLabBindings } from '../services/design-systems/gitlab/lifecycle.js';
import { createDesignSystemOwnLineSync } from '../services/design-systems/gitlab/own-line-sync.js';
import { createDesignSystemGitLabRegistry } from '../services/design-systems/gitlab/registry.js';
import { createDesignSystemGitLabRelocationService } from '../services/design-systems/gitlab/relocate.js';
import { createDesignSystemVersionsService, type DesignSystemVersionsServiceWithHook } from '../services/design-systems/gitlab/versions.js';
import { createAgentReadGitTool } from '../services/gitlab/agent-read/git-tool.js';
import { createAgentGitLabRead } from '../services/gitlab/agent-read/index.js';
import { createLocalGitLabReadCredentialSource } from '../services/gitlab/agent-read/local-credential.js';
import { agentGitLabReadPromptContext } from '../services/gitlab/agent-read/prompt-context.js';
import { createRepositoryAssociationService } from '../services/gitlab/associate.js';
import { cloneMaxBytesFromEnv, createCloneService, type GitLabProjectRecord } from '../services/gitlab/clone.js';
import { finishConnectProject, patchScaffoldMetadata, projectRecordForScaffold } from '../services/gitlab/connect.js';
import { createGitRemote } from '../services/gitlab/git-remote.js';
import { createGitLabApi, createGitLabReadApi } from '../services/gitlab/gitlab-api.js';
import { mergePolicyFor as resolveMergePolicy } from '../services/gitlab/merge-policy.js';
import { createOwnLineService } from '../services/gitlab/own-line.js';
import { persistGitLabProviderMetadataRefresh } from '../services/gitlab/project-metadata-persistence.js';
import { createPublishService, type MergePolicy } from '../services/gitlab/publish.js';
import {
  GitLabRelocationError,
  createGitLabRelocationService,
  relocatedProjectMetadata,
  type GitLabRelocationIntent,
} from '../services/gitlab/relocate.js';
import { createResolveService, type ResolveService } from '../services/gitlab/resolve.js';
import { createReviewEventReporter } from '../services/gitlab/review-events.js';
import { createReviewService } from '../services/gitlab/review.js';
import {
  createScaffoldService,
  createScaffoldStore,
  slugifyProjectName,
  type ScaffoldInput,
  type ScaffoldService,
} from '../services/gitlab/scaffold-index.js';
import { createTokenLeaseService } from '../services/gitlab/token-lease.js';
import { createAuthenticatedGitLabProjectMetadataRefresh, createGitLabVisibilityService } from '../services/gitlab/visibility.js';
import { createWarmGitLabClone } from '../services/gitlab/warm.js';
import { createWorkService } from '../services/gitlab/work.js';
import { gitLabWorkspaceDestination } from '../services/gitlab/workspace-destination.js';
import { NativeWorkspaceAuthorityError, freshNativeActorDirectory } from '../services/native-workspace-authority.js';
import { ProjectHistoryError as GitLabProjectHistoryError } from '../services/project-history/git.js';
import { toolTokenRegistry } from '../tool-tokens.js';
import { buildWorkspacePermissions, executionProfileFromStreamFormat, type GitLabProjectMetadata } from '@open-design/contracts';
import path from 'node:path';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { PreparedMultiUserAuth } from '../auth/multi-user-preflight.js';
import type { UserPrincipal } from '../auth/principal.js';
import type { PrincipalResolver } from '../auth/resolve-principal.js';
import type { RequireGitLabScope } from '../auth/gitlab-scope.js';
import type { ResourcePublishAdapter } from '../collab/publish-scheduler.js';
import type { BulkUpgradeService } from '../services/design-systems/gitlab/bulk-upgrade.js';
import type { DesignSystemGitLabRegistry } from '../services/design-systems/gitlab/registry.js';
import type { RepositoryAssociationService } from '../services/gitlab/associate.js';
import type { SessionStore } from '../auth/session-store.js';
import type { createDesignRuntimeStore } from '../storage/design-runtime-store.js';
import type { ExecutionIsolation } from '../services/execution-isolation/index.js';
import type { ProjectHistoryService } from '../services/project-history/index.js';
import type { registerCollabPresenceRoutes } from '../routes/collab-presence.js';
import type { registerProjectRoutes } from '../routes/project/index.js';
import type { createProjectDesignRuntimeService } from '../services/design-runtime/project-service.js';
import type { CombineRunReservation } from '../services/gitlab/resolve.js';
import type { GitLabWorkspaceDestination } from '../services/gitlab/workspace-destination.js';
import type { RunsRegistry } from './compose-runs.js';
import type { ApiErrorCode } from '@open-design/contracts';

/** What the GitLab cluster reads from the composition root. */
export interface GitLabComposeContext {
  app: Express;
  db: Database.Database;
  design: { runs: RunsRegistry };
  PROJECTS_DIR: string;
  RUNTIME_DATA_DIR: string;
  USER_DESIGN_SYSTEMS_DIR: string;
  multiUser: boolean;
  principalAuth: PreparedMultiUserAuth | null;
  daemonInstanceId: string;
  executionIsolation: ExecutionIsolation;
  agentGitLabReadMode: 'on' | 'off';
  readonly sessionStore: SessionStore | null;
  readonly principalResolver: PrincipalResolver | null;
  readonly onHubUserInvalidated: (hubUserId: string) => void;
  sessions: () => SessionStore;
  projectActorForRequest: (req: unknown) => RunActor | null;
  isAdminUser: (hubUserId: string) => boolean;
  isWorkspacePrincipalLive: (principal: UserPrincipal) => boolean;
  /** `verifyExplicitWorkspaceRequestContext` without options; `context` carries the verified member facts when `ok`. */
  verifyWorkspaceRequestAuthority: (req: unknown) => Promise<{ ok: false } | { ok: true; context: { workspaceId: string; memberStatus?: string; lifecycleState?: string; role?: string } }>;
  authorizeProjectRequest: (req: unknown, res: unknown, projectId: string, opts: Record<string, unknown>) => Promise<boolean>;
  gitLabDestinationForRequest: (req: unknown, namespace: unknown, accessLevel: number) => Promise<GitLabWorkspaceDestination>;
  nativeHubCollabClient: unknown;
  authoritativePresenceWorkspaces: Set<string>;
  presenceRoutes: Pick<ReturnType<typeof registerCollabPresenceRoutes>, 'peekPresence'>;
  activeGitLabProjectWrites: Map<string, number>;
  designRuntimeStore: ReturnType<typeof createDesignRuntimeStore>;
  designRuntime: ReturnType<typeof createProjectDesignRuntimeService>;
  projectHistory: ProjectHistoryService;
  designSystemGitLabRef: { registry: DesignSystemGitLabRegistry | null; upgrades: BulkUpgradeService | null; versions: DesignSystemVersionsServiceWithHook | null };
  gitlabAdapterRef: { current: ResourcePublishAdapter | null };
  gitlabScaffoldRef: { current: Parameters<typeof registerProjectRoutes>[1]['gitlabScaffold'] extends (() => infer R) | undefined ? R : never };
  requireGitLabScopeRef: { current: RequireGitLabScope | null };
  repositoryAssociationRef: { current: RepositoryAssociationService | null };
  gitLabRepositoryAccessLevelRef: { current: ((actor: RunActor, projectId: string) => Promise<number | null>) | null };
  emitProjectEvent: (projectId: string, payload: unknown) => unknown;
  emitWorkspaceEvent: (workspaceId: string, payload: unknown) => unknown;
  /** Declared later in `startServer` (F14g combine run); the resolve service calls it at request time. */
  readonly reserveCombineRun: (actor: RunActor, project: { id: string; metadata: Record<string, unknown> }, input: { sessionId: string; path: string; message: string; title: string; parentRunIds: string[] }) => Promise<CombineRunReservation>;
}

export type GitLabServices = Awaited<ReturnType<typeof composeGitLab>>;

export async function composeGitLab(host: GitLabComposeContext) {
  // F14c — GitLab-backed projects: token lease (hub-owned refresh), remote git
  // seam (explicit URL per call), per-user clones. Multi-user only: the
  // resolver hook stays uninstalled on a single-user daemon (409 on any
  // GitLab metadata), and `projects.ts` never learns a data root.
  const gitlabLease = createTokenLeaseService({
    hub: host.principalAuth?.hub ?? { reveal: async () => ({ status: 0 as const, error: 'network' as const }) },
    multiUser: host.multiUser,
    daemonInstanceId: host.daemonInstanceId,
    timeoutMs: 10_000,
    onSessionRevoked: (hubUserId) => host.onHubUserInvalidated(hubUserId),
    log: (message) => console.warn(message),
  });
  const gitlabRemote = createGitRemote({
    git: host.projectHistory.git!,
    lease: gitlabLease,
    gitlabUrl: () => lastKnownGitLabUrl(),
    log: (message) => console.warn(message),
  });
  // F14a gate shared by the gitlab routes and the project-open warm (M8).
  const requireGitLabScopeGate = host.multiUser
    ? createRequireGitLabScope({
        multiUser: host.multiUser,
        context: () => {
          const hub = host.principalAuth?.hub ?? null;
          if (!host.multiUser || !hub || !host.sessionStore || !host.principalResolver) return null;
          return { hub, sessions: host.sessionStore, resolver: host.principalResolver };
        },
        secure: (host.principalAuth?.publicOrigin ?? '').startsWith('https:'),
      })
    : null;
  host.requireGitLabScopeRef.current = requireGitLabScopeGate;
  const gitlabApi = createGitLabApi({ gitlabUrl: () => lastKnownGitLabUrl() });
  // #27 G1 — agent read-only access to other repositories on the same GitLab,
  // as the requester. Its own GET-only client and `operation:'read'` leases.
  // G3 — a single-user daemon reads with the user's own glab / git credential
  // login (the source choice lives in app-config `gitlabRead`, never a token).
  const localGitLabReadConfig = () => (host.multiUser ? null : readAppConfigSync(host.RUNTIME_DATA_DIR).gitlabRead ?? null);
  const localGitLabRead = host.multiUser ? null : createLocalGitLabReadCredentialSource({ config: localGitLabReadConfig });
  const agentGitLabReadUrl = () => (host.multiUser ? lastKnownGitLabUrl() : localGitLabReadConfig()?.url ?? null);
  const agentGitLabRead = createAgentGitLabRead({
    mode: host.agentGitLabReadMode,
    multiUser: host.multiUser,
    lease: localGitLabRead ?? gitlabLease,
    local: localGitLabRead,
    api: createGitLabReadApi({ gitlabUrl: agentGitLabReadUrl }),
    gitlabUrl: agentGitLabReadUrl,
    // G2 clone-ro: the read seam's own narrowed git tool on the project-history
    // git home (same askpass, CA bundle and neutralization); null without git.
    clone: { git: host.projectHistory.git ? createAgentReadGitTool({ config: host.projectHistory.git.config }) : null },
    // §6 result side: a names-only `gitlab_read` diagnostic on the run.
    onRead: (ctx, record) => {
      const run = ctx.runId ? host.design.runs.get(ctx.runId) : null;
      if (run) host.design.runs.emit(run, 'diagnostic', record);
    },
    log: (message) => console.warn(message),
  });
  // The read routes raise codes as strings; the daemon's sender keys the API error catalogue.
  const sendGitLabReadApiError = (res: Parameters<typeof sendApiError>[0], status: number, code: string, message: string, init?: Record<string, unknown>) =>
    sendApiError(res, status, code as ApiErrorCode, message, init);
  const hubForGitLabReads = host.principalAuth?.hub ?? null;
  registerGitLabReadConfigRoutes(host.app, {
    service: agentGitLabRead,
    multiUser: host.multiUser,
    sendApiError: sendGitLabReadApiError,
    readConfig: async () => localGitLabReadConfig(),
    writeConfig: async (value) => {
      await writeAppConfig(host.RUNTIME_DATA_DIR, { gitlabRead: value });
    },
    isToolToken: (token) => toolTokenRegistry.validate(token).ok,
  });
  registerGitLabReadRoutes(host.app, {
    service: agentGitLabRead,
    sendApiError: sendGitLabReadApiError,
    ownRepositoryIdForProject: (projectId) => {
      const id = (getProject(host.db, projectId)?.metadata as { gitlab?: { projectId?: unknown } } | undefined)?.gitlab?.projectId;
      return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
    },
    agentReads: hubForGitLabReads?.gitlabReads ? (controlKey, query) => hubForGitLabReads.gitlabReads!(controlKey, query) : null,
    // G2: a snapshot goes to the live run's own F13c scratch dir and leaves with
    // its `release`; a run that has not spawned (or is gone) has none.
    scratchForRun: (runId) => {
      const run = host.design.runs.get(runId);
      if (!run?.isolationHandle) return null;
      try {
        return host.executionIsolation.runTmpDir(run.isolationHandle, run.id);
      } catch (err) {
        console.warn(`[gitlab-read] run scratch dir unavailable for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    log: (message) => console.warn(message),
  });
  // #27 G2 §3.2/§3.3 — the GitLab read prompt context for a run about to
  // start (classic/slim in `startChatRun`) or an OD Next task being frozen
  // (`prepareOdNextInitialPromptBundle`, before its run exists: `runId` null).
  const gitlabReadPromptFor = async ({ actor, runId, projectId, streamFormat, userText }: {
    actor: RunActor | null; runId: string | null; projectId: unknown; streamFormat: string; userText: string;
  }) => {
    try {
      const odProjectId = typeof projectId === 'string' && projectId ? projectId : null;
      const projectGitLab = odProjectId
        ? (getProject(host.db, odProjectId)?.metadata as { gitlab?: { projectId?: unknown; pathWithNamespace?: unknown } } | undefined)?.gitlab
        : undefined;
      const ownRepository = typeof projectGitLab?.projectId === 'number' && typeof projectGitLab.pathWithNamespace === 'string'
        ? { id: projectGitLab.projectId, pathWithNamespace: projectGitLab.pathWithNamespace }
        : null;
      return await agentGitLabReadPromptContext({
        service: agentGitLabRead,
        gitlabUrl: agentGitLabReadUrl(),
        multiUser: host.multiUser,
        actor,
        runId,
        projectId: odProjectId,
        ownRepository,
        executionProfile: executionProfileFromStreamFormat(streamFormat),
        userText,
      });
    } catch (err) {
      console.warn(`[gitlab-read] pre-resolution skipped: ${err instanceof Error ? err.name : typeof err}`);
      return null;
    }
  };
  host.gitLabRepositoryAccessLevelRef.current = async (actor, projectId) => {
    const gitlabProjectId = (getProject(host.db, projectId)?.metadata as { gitlab?: { projectId?: unknown } } | undefined)?.gitlab?.projectId;
    const gitlabUserId = actor.gitlab?.id;
    if (typeof gitlabUserId !== 'number' || typeof gitlabProjectId !== 'number' || !Number.isSafeInteger(gitlabProjectId) || gitlabProjectId <= 0) return 0;
    const member = await gitlabLease.withGitLabToken(
      actor,
      { operation: 'api', projectId },
      (lease, retry) => gitlabApi.projectMember(lease.token, gitlabProjectId, gitlabUserId, retry),
    );
    return member && member.id === gitlabUserId ? member.access_level : 0;
  };
  // The authenticated immutable-id refresh (fetch/open convergence) and the
  // F16b visibility write share one module and one persistence seam.
  const refreshAuthenticatedGitLabProjectMetadata = createAuthenticatedGitLabProjectMetadataRefresh({ db: host.db, api: gitlabApi, lease: gitlabLease });
  const gitlabVisibility = createGitLabVisibilityService({ db: host.db, api: gitlabApi, lease: gitlabLease });
  const gitlabClones = createCloneService({
    db: host.db,
    dataDir: host.RUNTIME_DATA_DIR,
    git: host.projectHistory.git!,
    remote: gitlabRemote,
    lease: gitlabLease,
    limits: host.projectHistory.limits,
    maxBytes: cloneMaxBytesFromEnv(process.env),
    refreshProjectMetadata: refreshAuthenticatedGitLabProjectMetadata,
    // F14h: a design system's team version can move outside this daemon (a
    // merge in GitLab's UI); the catalogue follows whatever fetch observes.
    // Runs under the clone lock; the refresh then takes the per-design-system
    // catalogue lock (lock order: clone, then catalogue) and only moves forward.
    onFetched: async (_actor, project, repo, fetch) => {
      const bare = designSystemIdFromCloneId(project.id);
      if ((project.metadata.gitlab as { kind?: string }).kind !== 'design-system' || !bare) return;
      const ds = host.designSystemGitLabRef.registry?.record(bare);
      if (!ds) return;
      await refreshDesignSystemCatalogueFromClone({ db: host.db, dataDir: host.RUNTIME_DATA_DIR, git: host.projectHistory.git!, repo, ds });
      // F16: every clone tag fetch (pruned `refs/tags/v*`) runs tag discovery — GitLab-created
      // tags become versions, removed or moved ones are retracted — but never a version recorded after
      // this fetch began (a concurrent publish may have pushed its tag after this fetch pruned).
      await host.designSystemGitLabRef.versions?.syncTags(repo, ds, { fetchStartedAt: fetch.startedAt });
    },
    assertProjectAvailable: (projectId) => {
      if (getProjectGitLabRelocation(host.db, projectId)) {
        throw new GitLabProjectHistoryError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'finish the repository transfer before syncing this project');
      }
    },
    log: (message) => console.warn(message),
  });
  const gitlabWarm = createWarmGitLabClone({
    multiUser: host.multiUser,
    isGitLabBacked,
    actorFor: (req) => host.projectActorForRequest(req),
    cloneState: async (actor, project) => (await gitlabClones.cloneStatus(actor, project as never, false)).clone.state,
    isBusy: (hubUserId, projectId) => gitlabClones.isBusy(hubUserId, projectId),
    scopeSufficient: async (req) => (requireGitLabScopeGate ? probeScope(requireGitLabScopeGate, req as never) : false),
    ensureUserClone: (actor, project) => gitlabClones.ensureUserClone(actor, project as never),
    onChanged: (projectId) => host.emitProjectEvent(projectId, { type: 'gitlab-sync-changed', projectId, at: Date.now() }),
    log: (message) => console.warn(message),
  });
  if (host.multiUser) {
    installGitLabCloneResolver((projectId, actor) => gitlabClones.cloneRootFor(actor!.hubUserId, projectId).root);
  }
  host.gitlabAdapterRef.current = createGitLabResourcePublishAdapter({
    remote: gitlabRemote,
    clones: gitlabClones,
    getProject: (projectId) => {
      const project = getProject(host.db, projectId);
      return project && isGitLabBacked(project.metadata) ? (project as never) : null;
    },
    // Scheduler ticks never reach GitLab projects (should-publish is false), and a
    // CAS principal is not a run actor: adapter pulls answer GITLAB_ACTOR_REQUIRED.
    // The actor-carrying path is `POST /api/projects/:id/gitlab/fetch`.
    actorFor: () => null,
    log: (message) => console.warn(message),
  });
  // F14d — scaffold state machine, own-line commits/push, publish. All
  // multi-user only; `gitlabScaffoldRef` is read lazily by the create route.
  registerPublicGitLabProjectRoutes(host.app, {
    api: gitlabApi,
    getProject: (projectId) => getProject(host.db, projectId),
    updateMetadata: (projectId, metadata) => {
      persistGitLabProviderMetadataRefresh(host.db, projectId, metadata);
    },
    currentUser: (req) => {
      const principal = requestPrincipal(req);
      return principal.kind === 'user' && host.isWorkspacePrincipalLive(principal)
        ? { hubUserId: principal.hubUserId }
        : null;
    },
    comments: {
      list: (projectId, binding, limit) => listPublicGitLabComments(host.db, projectId, binding, limit),
      create: (projectId, binding, authorUserId, input, limits) => host.db.transaction(() => {
        const comment = createPublicGitLabComment(host.db, projectId, binding, authorUserId, input, limits);
        if (comment === 'author-limit') return { status: 'limit' as const, scope: 'author' as const };
        if (comment === 'project-limit') return { status: 'limit' as const, scope: 'project' as const };
        if (!comment) return { status: 'not-found' as const };
        updateProject(host.db, projectId, {});
        return { status: 'ok' as const, comment };
      })(),
      update: (projectId, commentId, binding, authorUserId, input) => host.db.transaction(() => {
        const existing = getPublicGitLabComment(host.db, projectId, commentId, binding);
        if (!existing) return { status: 'not-found' as const };
        if (existing.authorUserId !== authorUserId) return { status: 'forbidden' as const };
        const comment = updatePublicGitLabComment(host.db, projectId, commentId, binding, input);
        if (!comment) return { status: 'not-found' as const };
        updateProject(host.db, projectId, {});
        return { status: 'ok' as const, comment };
      })(),
      remove: (projectId, commentId, binding, authorUserId, { moderator }) => host.db.transaction(() => {
        const existing = getPublicGitLabComment(host.db, projectId, commentId, binding);
        if (!existing) return { status: 'not-found' as const };
        if (existing.authorUserId !== authorUserId && !moderator) return { status: 'forbidden' as const };
        const deleted = deletePublicGitLabComment(host.db, projectId, commentId, binding);
        if (!deleted) return { status: 'not-found' as const };
        updateProject(host.db, projectId, {});
        return { status: 'ok' as const };
      })(),
    },
    // B10: the bound Workspace's active owner/admin moderates (deletes) public
    // comments. Proven per request from explicit workspace headers; the
    // persisted binding must name the same Workspace as the repository.
    canModerateComments: async (req, projectId) => {
      const authority = await host.verifyWorkspaceRequestAuthority(req);
      if (!authority.ok) return false;
      const context = authority.context;
      const binding = getWorkspaceProjectByProjectId(host.db, projectId);
      const project = getProject(host.db, projectId);
      const gitlab = project && isGitLabBacked(project.metadata)
        ? project.metadata.gitlab as GitLabProjectMetadata
        : null;
      return Boolean(
        binding
        && gitlab
        && binding.resourceState !== 'deleted'
        && binding.workspaceId === context.workspaceId
        && (!gitlab.workspaceId || gitlab.workspaceId === binding.workspaceId)
        && context.memberStatus === 'active'
        && context.lifecycleState === 'active'
        && (context.role === 'owner' || context.role === 'admin'),
      );
    },
    log: (message) => console.warn(message),
  });
  const relocationIntentFromRow = (row: ProjectGitLabRelocationRow): GitLabRelocationIntent => ({
    projectId: row.projectId,
    gitlabProjectId: row.gitlabProjectId,
    actorHubUserId: row.actorHubUserId,
    previous: row.sourceGitLab as unknown as GitLabProjectMetadata,
    target: {
      workspaceId: row.destinationWorkspaceId,
      workspaceMemberId: row.destinationWorkspaceMemberId,
      workspaceType: 'team',
      groupId: row.destinationGroupId,
    },
    createdAt: row.createdAt,
  });
  const gitlabRelocation = createGitLabRelocationService({
    api: gitlabApi,
    lease: gitlabLease,
    prepare: ({ actor, project, previous, target }) => host.db.transaction(() => {
      const active = getProjectGitLabRelocation(host.db, project.id);
      if (active) {
        if (active.gitlabProjectId !== previous.projectId
          || active.destinationGroupId !== target.groupId
          || active.destinationWorkspaceId !== target.workspaceId
          || active.destinationWorkspaceMemberId !== target.workspaceMemberId) {
          throw new GitLabRelocationError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'this project already has a different GitLab transfer in progress');
        }
        return relocationIntentFromRow(active);
      }
      const remoteClaim = getProjectGitLabRelocationByRemoteId(host.db, previous.projectId);
      if (remoteClaim && remoteClaim.projectId !== project.id) {
        throw new GitLabRelocationError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'this GitLab repository already has a transfer in progress');
      }
      const current = getProject(host.db, project.id);
      const binding = getWorkspaceProjectByProjectId(host.db, project.id);
      const gitlab = current && isGitLabBacked(current.metadata)
        ? current.metadata.gitlab as GitLabProjectMetadata
        : null;
      if (!gitlab || !binding || typeof previous.workspaceId !== 'string'
        || gitlab.projectId !== previous.projectId
        || gitlab.pathWithNamespace !== previous.pathWithNamespace
        || gitlab.workspaceId !== previous.workspaceId
        || binding.workspaceId !== previous.workspaceId
        || binding.resourceState !== 'active') {
        throw new GitLabRelocationError('GITLAB_TRANSFER_STALE', 409, 'the project or its workspace changed; refresh and try again');
      }
      const scaffold = getProjectGitLabScaffold(host.db, project.id);
      if ((host.activeGitLabProjectWrites.get(project.id) ?? 0) > 0
        || gitlabClones.isProjectBusy(project.id)
        || scaffold?.state === 'pending'
        || host.design.runs.list({ projectId: project.id, status: 'active' }).length > 0) {
        throw new GitLabRelocationError('WORK_LINE_BUSY', 409, 'this project is currently in use; try again in a moment');
      }
      const now = Date.now();
      return relocationIntentFromRow(insertProjectGitLabRelocation(host.db, {
        projectId: project.id,
        gitlabProjectId: previous.projectId,
        actorHubUserId: actor.hubUserId,
        sourceGitLab: previous as unknown as Record<string, unknown>,
        sourceWorkspaceId: previous.workspaceId,
        destinationWorkspaceId: target.workspaceId,
        destinationWorkspaceMemberId: target.workspaceMemberId,
        destinationGroupId: target.groupId,
        createdAt: now,
        updatedAt: now,
      }));
    })(),
    finalize: ({ intent, remote }) => host.db.transaction(() => {
      const active = getProjectGitLabRelocation(host.db, intent.projectId);
      const current = getProject(host.db, intent.projectId);
      const binding = getWorkspaceProjectByProjectId(host.db, intent.projectId);
      const gitlab = current && isGitLabBacked(current.metadata)
        ? current.metadata.gitlab as GitLabProjectMetadata
        : null;
      if (!active || !current || !gitlab || !binding
        || active.gitlabProjectId !== intent.gitlabProjectId
        || active.destinationGroupId !== intent.target.groupId
        || active.destinationWorkspaceId !== intent.target.workspaceId
        || gitlab.projectId !== intent.gitlabProjectId
        || gitlab.pathWithNamespace !== active.sourceGitLab.pathWithNamespace
        || gitlab.workspaceId !== active.sourceWorkspaceId
        || binding.workspaceId !== active.sourceWorkspaceId
        || binding.resourceState !== 'active'
        || remote.id !== intent.gitlabProjectId) {
        throw new GitLabRelocationError('GITLAB_TRANSFER_STALE', 409, 'the project or its workspace changed during transfer; retry the same destination to reconcile');
      }
      const target = relocationIntentFromRow(active).target;
      const metadata = relocatedProjectMetadata(
        current.metadata as Record<string, unknown>,
        remote,
        target,
      );
      const now = Date.now();
      updateProject(
        host.db,
        intent.projectId,
        { metadata, updatedAt: now },
        { allowGitLabRelocationMetadata: true },
      );
      rebindWorkspaceProject(host.db, intent.projectId, {
          workspaceId: target.workspaceId,
          visibility: 'team',
          createdByWorkspaceMemberId: target.workspaceMemberId,
          updatedByWorkspaceMemberId: target.workspaceMemberId,
          resourceState: 'active',
          resourceHubResourceId: null,
          cloudTombstonedAt: null,
          syncState: 'local_only',
          updatedAt: now,
        }, { allowGitLabRelocation: true });
      if (!deleteProjectGitLabRelocation(host.db, intent.projectId)) {
        throw new GitLabRelocationError('GITLAB_TRANSFER_STALE', 409, 'the transfer intent changed during reconciliation');
      }
      return metadata.gitlab as GitLabProjectMetadata;
    })(),
  });
  const gitlabScaffoldStore = createScaffoldStore({ db: host.db });
  // F14i M4: while a connect is in flight the project's GitLab facts live under
  // the pending key, so the machine reads and patches THAT until READY; a
  // GitLab-backed project is unchanged.
  const gitlabProjectRecord = (id: string) => projectRecordForScaffold(getProject(host.db, id) as { id: string; metadata?: Record<string, unknown> | null } | null);
  const patchGitLabMetadata = (projectId: string, patch: Record<string, unknown>) => {
    const project = getProject(host.db, projectId);
    if (!project) return;
    const next = patchScaffoldMetadata((project.metadata ?? {}) as Record<string, unknown>, patch);
    if (next) updateProject(host.db, projectId, { metadata: next, updatedAt: Date.now() });
  };
  const repositoryAssociation = createRepositoryAssociationService({
    git: host.projectHistory.git!, api: gitlabApi, remote: gitlabRemote, lease: gitlabLease,
    clones: gitlabClones, limits: host.projectHistory.limits, gitlabUrl: () => lastKnownGitLabUrl(),
    projectRoot: (id) => path.join(host.PROJECTS_DIR, id),
    repositoryInUse: (repositoryId, exceptProjectId) => host.db.prepare('SELECT id, metadata_json FROM projects WHERE id <> ?').all(exceptProjectId).some((rowValue) => {
      const row = rowValue as { metadata_json?: unknown };
      try { const metadata = JSON.parse(String(row.metadata_json ?? '{}')); return metadata?.gitlab?.projectId === repositoryId || metadata?.gitlabConnect?.projectId === repositoryId; } catch { return true; }
    }),
    persistPlan: (projectId, association) => {
      const input = gitlabScaffoldStore.input<ScaffoldInput>(projectId);
      if (!input?.association || input.association.actorId !== association.actorId) throw new Error('association plan is missing');
      gitlabScaffoldStore.replaceInput(projectId, { ...input, association });
    },
  });
  host.repositoryAssociationRef.current = repositoryAssociation;
  const gitlabScaffold: ScaffoldService = createScaffoldService({
    db: host.db,
    git: host.projectHistory.git!,
    api: gitlabApi,
    remote: gitlabRemote,
    lease: gitlabLease,
    clones: gitlabClones,
    store: gitlabScaffoldStore,
    limits: host.projectHistory.limits,
    gitlabUrl: () => lastKnownGitLabUrl(),
    pagesUrlOverride: () => lastKnownGitLabPagesUrl(),
    getProject: gitlabProjectRecord,
    patchGitLabMetadata,
    association: repositoryAssociation,
    beforeReady: async (actor, projectId, input) => {
      const directory = await freshNativeActorDirectory(actor);
      const project = gitlabProjectRecord(projectId);
      const gitlab = project?.metadata?.gitlab as GitLabProjectMetadata | undefined;
      if (!gitlab || !['personal', 'group'].includes(gitlab.namespaceKind!)
        || gitlab.scaffoldedBy !== actor.hubUserId && (input.source || !host.isAdminUser(actor.hubUserId))) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
      const assertWrite = async (member: typeof directory.items[number]) => {
        if (!buildWorkspacePermissions(member).canWriteSyncedFiles) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
        // The scope comes only from this sealed actor's fresh directory. Reuse
        // the normal creator/copy policy, including existing GitLab writes.
        const request = { daemonVouched: true, query: {}, get: (name: string) =>
          name.toLowerCase() === 'x-od-workspace-id' ? member.workspaceId
            : name.toLowerCase() === 'x-od-workspace-member-id' ? member.workspaceMemberId : undefined };
        const denied = { status: () => { throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403); } };
        if (!await host.authorizeProjectRequest(request, denied as never, projectId, { mode: 'write', capability: 'writeFiles' })) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
      };
      if (input.source) {
        const source = input.source;
        if (!source.workspaceTransition) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
        const original = source.workspaceTransition.source;
        const sourceMember = directory.items.find(item => item.workspaceId === original.workspaceId && item.workspaceMemberId === original.workspaceMemberId);
        if (!sourceMember) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
        await assertWrite(sourceMember);
        const sourceBinding = getWorkspaceProjectByProjectId(host.db, projectId);
        if (sourceBinding?.visibility !== 'personal'
          || sourceBinding.createdByWorkspaceMemberId !== sourceMember.workspaceMemberId) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
      }
      const destination = gitLabWorkspaceDestination(directory.items,
        gitlab.namespaceKind === 'personal' ? 'personal' : { groupId: gitlab.groupId! }, gitlab.workspaceId ?? null);
      if (!input.source) await assertWrite(directory.items.find(item => item.workspaceId === destination.workspaceId)!);
      const binding = getWorkspaceProjectByProjectId(host.db, projectId);
      const expected = input.source?.workspaceTransition?.destination;
      if (expected ? destination.workspaceId !== expected.workspaceId || destination.workspaceMemberId !== expected.workspaceMemberId
          || destination.workspaceType !== expected.workspaceType
        : binding?.workspaceId !== destination.workspaceId || binding.resourceState !== 'active'
          || binding.visibility !== (destination.workspaceType === 'team' ? 'team' : 'personal')) {
        throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
      }
      if (input.kind === 'design-system') {
        const designSystemId = designSystemIdFromCloneId(projectId);
        const row = designSystemId ? host.designSystemGitLabRef.registry?.row(designSystemId) : null;
        const canonical = designSystemId
          ? getWorkspaceResourceByResourceId(host.db, 'design_system', `user:${designSystemId}`)
          : null;
        if (!designSystemId
          || !row
          || row.workspaceId !== destination.workspaceId
          || gitlab.namespaceKind !== 'group'
          || gitlab.groupId !== (input.namespace === 'personal' ? null : input.namespace.groupId)
          || canonical?.workspaceId !== destination.workspaceId
          || canonical.resourceState !== 'active'
          || binding?.workspaceId !== destination.workspaceId) {
          throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
        }
      }
    },
    // F14i §3.2 — connect wiring: the in-tree F13e repo, the edit flush,
    // and the READY projection that promotes the pending record to
    // `metadata.gitlab` + `history.mode:'gitlab'` and puts the binding in its
    // destination space.
    connect: {
      projectRoot: (projectId) => path.join(host.PROJECTS_DIR, projectId),
      flushEdits: (projectId) => host.projectHistory.flushEdits(projectId),
      onReady: (projectId, source) => finishConnectProject(host.db, projectId, source, Date.now()),
    },
    emit: (projectId, payload) => {
      host.emitProjectEvent(projectId, payload);
      // F14h: a `ds-<id>` project is a design system; its scaffold progress is a DS event.
      host.designSystemGitLabRef.registry?.onScaffoldEvent(projectId, payload as { type: string; state?: string; step?: string; code?: string | null; at?: number });
    },
    log: (message) => console.warn(message),
  });
  if (host.multiUser && host.projectHistory.available) {
    const flipped = gitlabScaffold.reconcileOnBoot();
    if (flipped.length > 0) console.warn(`[gitlab-scaffold] ${flipped.length} unfinished team-space setup(s) marked failed after restart`);
    gitlabScaffold.startSweep();
  }
  const gitlabOwnLine = createOwnLineService({
    db: host.db,
    git: host.projectHistory.git!,
    remote: gitlabRemote,
    clones: gitlabClones,
    verifyRepository: (actor, project) => repositoryAssociation.mutationAuthority(actor, project),
    assertProjectAvailable: (projectId) => {
      if (getProjectGitLabRelocation(host.db, projectId)) {
        throw new GitLabProjectHistoryError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'finish the repository transfer before syncing this project');
      }
    },
    emit: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    log: (message) => console.warn(message),
  });
  const isScaffoldReady = (project: { metadata?: Record<string, unknown> | null }): boolean => {
    const g = project.metadata?.gitlab as { scaffold?: { state?: string }; projectId?: number } | undefined;
    if (!g) return false;
    if (g.scaffold) return g.scaffold.state === 'ready';
    return typeof g.projectId === 'number' && g.projectId > 0; // pre-F14d connected project
  };
  // F14d §5 step 3 — fail-closed (services/gitlab/merge-policy.ts): personal → direct; group →
  // `groupId` re-resolved through the hub on every call; any hub miss → 503, never direct.
  const mergePolicyFor = async (project: { metadata: { gitlab: { namespaceKind?: string; groupId?: number | null; workspaceId?: string | null } } }, ctx: { controlKey: string | null }): Promise<MergePolicy> =>
    resolveMergePolicy(host.principalAuth?.hub ?? null, ctx.controlKey, project.metadata.gitlab);
  // F14f §5.2 — review events reach the hub's message center best-effort with the requester's control key.
  const reportReviewEvent = createReviewEventReporter({
    hub: host.principalAuth?.hub ?? null,
    projectName: (projectId) => String((getProject(host.db, projectId)?.metadata as { name?: unknown } | null)?.name ?? getProject(host.db, projectId)?.name ?? 'Project'),
    log: (message) => console.warn(message),
  });
  const gitlabResolveRef: { current: ResolveService | null } = { current: null };
  // F14h §3.4 — a merged DS proposal becomes a version inside the merging lease,
  // whichever path performed the merge (direct publish or the F14f review merge).
  const designSystemOnMerged = async ({ actor, project, iid, token }: { actor: RunActor; project: GitLabProjectRecord; iid: number; token: string }): Promise<void> => {
    const designSystemId = designSystemIdFromCloneId(project.id);
    if (!designSystemId) return;
    const ds = host.designSystemGitLabRef.registry?.record(designSystemId);
    if (!ds) return;
    await designSystemVersions.onMerged(actor, ds, iid, token);
  };
  const gitlabPublish = createPublishService({
    db: host.db,
    git: host.projectHistory.git!,
    api: gitlabApi,
    remote: gitlabRemote,
    lease: gitlabLease,
    clones: gitlabClones,
    ownLine: gitlabOwnLine,
    limits: host.projectHistory.limits,
    // Item 5 / F14e §4.3: only the requester's own live runs block the publish auto-combine and Update from team (same rule as resolve accept).
    hasActiveRun: (projectId, actor) => host.design.runs.list({ projectId, status: 'active' }).some((r) => (r as { actor?: { hubUserId?: string } | null }).actor?.hubUserId === actor.hubUserId),
    verifyRepository: (token, project, retry) => repositoryAssociation.profile(token, project, retry),
    gitlabUrl: () => lastKnownGitLabUrl(),
    mergePolicyFor: (project, ctx) => mergePolicyFor(project as never, ctx),
    emit: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    reportReviewEvent,
    log: (message) => console.warn(message),
    // F14g §4.5: the live resolution session rides on PUBLISH_HAS_CLASHES.details.
    liveResolveSessionId: (actor, project, ownRef) => gitlabResolveRef.current?.liveFor(actor.hubUserId, project.id, ownRef)?.sessionId ?? null,
    onMerged: designSystemOnMerged,
    // F14e §4.3: Update from team moved the own line (history re-read).
    onVersion: (projectId, versionId, kind) => { host.emitProjectEvent(projectId, { type: 'history-changed', projectId, versionId, kind, at: Date.now() }); },
  });
  // F14f — reviews inside Design Loom: live GitLab facts + the requester's clone; merge only through the F14d choke point.
  const gitlabReview = createReviewService({
    db: host.db,
    git: host.projectHistory.git!,
    api: gitlabApi,
    remote: gitlabRemote,
    lease: gitlabLease,
    clones: gitlabClones,
    publish: gitlabPublish,
    mergePolicyFor: (project, ctx) => mergePolicyFor(project as never, ctx),
    emit: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    reportReviewEvent,
    log: (message) => console.warn(message),
    onMerged: designSystemOnMerged,
  });
  // F14h — design systems in GitLab: registry (hidden `ds-<id>` project row + DS row),
  // versions (annotated tags), dependents + workspace bulk upgrade. Multi-user only.
  /**
   * The hub control key of `hubUserId`'s most recent live daemon session (the
   * same VALID definition routines use, F13b). Used only to tell the hub a
   * version's tag facts; null when the user has no live session.
   */
  const controlKeyForHubUser = (hubUserId: string): string | null => {
    if (!host.multiUser) return null;
    try {
      const store = host.sessions();
      const live = store.liveSessionsForUser(hubUserId, Date.now())[0];
      if (!live) return null;
      const row = store.lookup(live.id, Date.now());
      return row ? store.decryptKeys(row).controlKey : null;
    } catch {
      return null;
    }
  };
  const listWorkspaceProjectIds = (workspaceId: string): string[] =>
    (listWorkspaceProjects(host.db, workspaceId) as Array<{ id: string }>).map((row) => String(row.id));
  const designSystemTitleFor = (designSystemId: string): string => {
    const project = getProject(host.db, designSystemCloneId(designSystemId)) as { name?: string } | null | undefined;
    return project?.name?.trim() || designSystemId;
  };
  const emitDesignSystemEvent = (payload: { type: string; designSystemId: string; at: number }) => {
    const row = host.designSystemGitLabRef.registry?.row(payload.designSystemId);
    if (row?.workspaceId) host.emitWorkspaceEvent(row.workspaceId, payload);
  };
  if (host.multiUser) await repairDesignSystemGitLabBindings({ db: host.db, userDesignSystemsRoot: host.USER_DESIGN_SYSTEMS_DIR, gitlabUrl: lastKnownGitLabUrl });
  const designSystemGitLabRegistry = createDesignSystemGitLabRegistry({
    db: host.db,
    scaffold: gitlabScaffold,
    scaffoldStore: gitlabScaffoldStore,
    titleFor: designSystemTitleFor,
    ...(host.multiUser ? { userDesignSystemsRoot: host.USER_DESIGN_SYSTEMS_DIR } : {}),
    gitlabUrl: lastKnownGitLabUrl,
    emit: (payload) => emitDesignSystemEvent(payload),
  });
  host.designSystemGitLabRef.registry = designSystemGitLabRegistry;
  const designSystemGitLabRelocation = createDesignSystemGitLabRelocationService({
    db: host.db,
    api: gitlabApi,
    lease: gitlabLease,
  });
  const designSystemVersions = createDesignSystemVersionsService({
    db: host.db,
    dataDir: host.RUNTIME_DATA_DIR,
    git: host.projectHistory.git!,
    api: gitlabApi,
    remote: gitlabRemote,
    lease: gitlabLease,
    clones: gitlabClones,
    ownLine: gitlabOwnLine,
    publish: gitlabPublish,
    limits: host.projectHistory.limits,
    titleFor: designSystemTitleFor,
    dependentsCount: (designSystemId, opts) => {
      const row = designSystemGitLabRegistry.row(designSystemId);
      if (!row) return 0;
      return countDesignSystemFollowers({
        designSystemId,
        gitlabProjectId: row.gitlabProjectId,
        workspaceIds: [row.workspaceId, opts?.alsoWorkspaceId],
        projectsOf: (workspaceId) => listWorkspaceProjectIds(workspaceId).map((id) => ({ id })),
        lockOf: (projectId) => host.designRuntimeStore.read(projectId).lock.dependencies[0],
      });
    },
    // §3.4 — the hub learns the tag facts (never a token) through the requester's control key.
    notifyHub: async (actor, ds, latest) => {
      const hub = host.principalAuth?.hub ?? null;
      const controlKey = controlKeyForHubUser(actor.hubUserId);
      if (!hub?.designSystemVersionPublish || !controlKey) throw new Error('hub notification unavailable');
      const result = await hub.designSystemVersionPublish(controlKey, ds.metadata.gitlab.workspaceId ?? '', ds.designSystemId, { version: latest.version, gitlab: { tag: latest.tag, commit: latest.commit, digest: latest.digest } });
      if (result.status < 200 || result.status >= 300) throw new Error(`hub answered ${result.status}`);
    },
    emit: (payload) => emitDesignSystemEvent(payload),
    // F16: a version discovered in GitLab reaches dependents like a published one (badge + project SSE).
    onVersionsChanged: (ds, result) => {
      if (!result.latestChanged || !result.latest) return;
      host.designSystemGitLabRef.upgrades?.onVersionPublished({
        workspaceId: ds.metadata.gitlab.workspaceId ?? '',
        designSystemId: ds.designSystemId,
        version: result.latest.version,
        tag: result.latest.tag,
        commit: result.latest.commit,
        digest: result.latest.digest,
        at: result.latest.publishedAt,
      });
    },
    log: (message) => console.warn(message),
  }) as DesignSystemVersionsServiceWithHook;
  host.designSystemGitLabRef.versions = designSystemVersions;
  const designSystemUpgrades = createBulkUpgradeService({
    db: host.db,
    git: host.projectHistory.git!,
    lease: gitlabLease,
    clones: gitlabClones,
    ownLine: gitlabOwnLine,
    publish: gitlabPublish,
    versions: designSystemVersions,
    // The runtime facade the bulk upgrade drives; `readVersion` is the store's frozen-version read.
    runtime: { ...host.designRuntime, readVersion: (projectId, designSystemId, version) => host.designRuntimeStore.readVersion(projectId, designSystemId, version), stored: (projectId) => host.designRuntimeStore.read(projectId) },
    limits: host.projectHistory.limits,
    workspaceProjects: (workspaceId) => listWorkspaceProjectIds(workspaceId).map((id) => {
      const project = getProject(host.db, id) as { id: string; name?: string; designSystemId?: string | null; metadata?: Record<string, unknown> | null } | null | undefined;
      return { id, title: project?.name?.trim() || id, gitlab: project ? gitlabProjectRecord(id) : null, designSystemId: project?.designSystemId ?? null };
    }).filter((p) => Boolean(getProject(host.db, p.id))),
    workspaceIdForProject: (projectId) => findTeamWorkspaceIdForProject(host.db, projectId),
    recordFor: (designSystemId) => designSystemGitLabRegistry.record(designSystemId),
    titleFor: designSystemTitleFor,
    emitProject: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    log: (message) => console.warn(message),
  });
  host.designSystemGitLabRef.upgrades = designSystemUpgrades;
  const designSystemScaffoldFiles = (designSystemId: string, title: string) =>
    designSystemBootstrapFiles(host.USER_DESIGN_SYSTEMS_DIR, designSystemId, title);
  const persistDesignSystemWorkspaceClaim = async (
    designSystemId: string,
    workspaceId: string,
  ): Promise<void> => {
    try {
      await writeUserDesignSystemWorkspaceClaim(
        host.USER_DESIGN_SYSTEMS_DIR,
        designSystemId,
        workspaceId,
      );
    } catch (error) {
      throw new GitLabRelocationError(
        'DS_WORKSPACE_CLAIM_SYNC_FAILED',
        503,
        'the design-system workspace claim could not be saved; retry this action',
        {
          retryable: true,
          cause: error instanceof Error ? error.name : 'unknown',
        },
      );
    }
  };
  /**
   * F14h — fetch the requester's clone of a design system now (unthrottled);
   * the after-fetch hook refreshes the catalogue forward-only. `force` (the
   * explicit "Refresh from team" action) then also accepts a team version that
   * does not descend from the catalogue's recorded one.
   */
  const refreshDesignSystemCatalogueForActor = async (actor: RunActor, ds: DesignSystemGitLabRecord, opts: { force?: boolean } = {}) => {
    await gitlabClones.fetchUserClone(actor, ds, { force: true });
    const { repo } = await gitlabClones.ensureUserClone(actor, ds);
    return refreshDesignSystemCatalogueFromClone({ db: host.db, dataDir: host.RUNTIME_DATA_DIR, git: host.projectHistory.git!, repo, ds, ...(opts.force ? { force: true } : {}) });
  };
  const designSystemOwnLineSync = createDesignSystemOwnLineSync({
    git: host.projectHistory.git!,
    ownLine: gitlabOwnLine,
    limits: host.projectHistory.limits,
    catalogueBase: (ds) => readDesignSystemCatalogueBase(path.join(resolveGitLabDesignSystemCatalogueRoot(host.db, host.USER_DESIGN_SYSTEMS_DIR, ds), ds.designSystemId)),
    refreshCatalogue: async (actor, ds) => { await refreshDesignSystemCatalogueForActor(actor, ds); },
    withCatalogueLock: (ds, fn) => withDesignSystemCatalogueLock(host.RUNTIME_DATA_DIR, ds.designSystemId, fn),
    log: (message) => console.warn(message),
  });
  // F14e — the work switcher: what the team and each teammate are working on,
  // read from the requester's clone; presence from the roster this daemon
  // already mirrors (never a hub round trip); copy-page onto the own line.
  const gitlabWork = createWorkService({
    db: host.db,
    git: host.projectHistory.git!,
    remote: gitlabRemote,
    clones: gitlabClones,
    ownLine: gitlabOwnLine,
    limits: host.projectHistory.limits,
    projectsDir: host.PROJECTS_DIR,
    multiUser: host.multiUser,
    presence: (projectId) => host.presenceRoutes.peekPresence(projectId),
    presenceHealthy: (projectId) => {
      const workspaceId = findTeamWorkspaceIdForProject(host.db, projectId)?.trim();
      // Without a Hub transport the in-process tracker is the roster and is never stale.
      return !host.nativeHubCollabClient || Boolean(workspaceId && host.authoritativePresenceWorkspaces.has(workspaceId));
    },
    // B7: copy-page writes only the requester's clone, so only the requester's own runs block it.
    hasActiveRun: (projectId, actor) => host.design.runs.list({ projectId, status: 'active' })
      .some((r) => !host.multiUser || (r as { actor?: { hubUserId?: string } | null }).actor?.hubUserId === actor.hubUserId),
    assertProjectAvailable: (projectId) => {
      if (getProjectGitLabRelocation(host.db, projectId)) {
        throw new GitLabProjectHistoryError('GITLAB_TRANSFER_IN_PROGRESS', 409, 'finish the repository transfer before changing this project');
      }
    },
    displayNameFor: () => null,
    // F14f: "in review · View review" on teammate lines (memoized `api` lease; a miss is decoration).
    openReviews: (actor, project, ctx) => gitlabReview.openReviewsByRef(actor, project, ctx),
    // F14g: `WorkLine.resolving` on own lines (one SQL read).
    resolvingFor: (hubUserId, projectId, ownRef) => gitlabResolveRef.current?.liveFor(hubUserId, projectId, ownRef) ?? null,
    // F14e §4.3: every `/work` read (project open, polls, SSE refreshes) takes the team
    // version into an own line with nothing ahead; a held move is reported on the line.
    autoSyncFromTeam: (actor, project) => gitlabPublish.autoSyncFromTeam(actor, project),
    emit: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    log: (message) => console.warn(message),
  });
  // F14g — the clash resolver: sessions over the requester's clone; the combine
  // run is a real Run started through `internalRunCreation.start` with the
  // requester's actor and cwd = the scratch tree (`reserveCombineRun`, below).
  const gitlabResolve = createResolveService({
    db: host.db,
    git: host.projectHistory.git!,
    remote: gitlabRemote,
    lease: gitlabLease,
    clones: gitlabClones,
    ownLine: gitlabOwnLine,
    limits: host.projectHistory.limits,
    multiUser: host.multiUser,
    // Item 8: only the requester's own live runs (incl. a live combine) block accept/combine.
    hasActiveRun: (projectId, actor) => host.design.runs.list({ projectId, status: 'active' }).some((r) => (r as { actor?: { hubUserId?: string } | null }).actor?.hubUserId === actor.hubUserId),
    // git < 2.38: `merge-tree --write-tree` fails with "unknown option" and the engine translates it to GITLAB_CONFLICTS_GIT_TOO_OLD (same as publish).
    combine: {
      reserve: (actor, project, input) => host.reserveCombineRun(actor, project, input),
      cancel: async (runId) => { const r = host.design.runs.get(runId); if (r && !host.design.runs.isTerminal(r.status)) await host.design.runs.cancel(r, 'user_stop'); },
      isRunAlive: (runId) => { const r = host.design.runs.get(runId); return Boolean(r && !host.design.runs.isTerminal(r.status)); },
      runPrompt: (runId) => { const r = host.design.runs.get(runId); const m = (r as { message?: unknown } | undefined)?.message; return typeof m === 'string' ? m : null; },
      // F13c: the scratch dir is the run's isolation run-tmp; the isolation layer removes it (and learns the run is gone).
      release: async (actor, projectId, runId) => {
        const handle = await host.executionIsolation.prepare({ actor, projectId, projectDir: gitlabClones.cloneRootFor(actor.hubUserId, projectId).root, projectKind: 'gitlab', extraRoots: [], reason: 'run' });
        await host.executionIsolation.release(handle, runId);
      },
    },
    // Item 24: after the push the requester's open review (if any) is no longer blocked by
    // clashes. Bust the F14f memo and tell every tab `review-changed { reason:'updated' }`
    // so ReviewView re-reads its DTO (which recomputes `mergeBlockedBy` under ITS lease)
    // — no second concurrent lease for the user, no reload. `approvals` is unknown here
    // without a GitLab call; the web reads only `iid` from this event and re-fetches, and
    // the count is carried by the DTO it fetches.
    refreshReview: async (actor, project) => {
      gitlabReview.forgetOpenReviews(project.id);
      const sync = getProjectGitLabSyncRow(host.db, project.id, actor.hubUserId);
      if (typeof sync?.openMrIid === 'number' && sync.openMrIid > 0) {
        host.emitProjectEvent(project.id, { type: 'review-changed', projectId: project.id, iid: sync.openMrIid, state: 'opened', approvals: { required: 0, current: 0 }, at: Date.now(), reason: 'updated' });
      }
    },
    emit: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    onVersion: (projectId, versionId, kind) => { host.emitProjectEvent(projectId, { type: 'history-changed', projectId, versionId, kind, at: Date.now() }); },
    log: (message) => console.warn(message),
  });
  gitlabResolveRef.current = gitlabResolve;
  if (host.multiUser && host.projectHistory.available) {
    const flipped = gitlabResolve.reconcileOnBoot();
    if (flipped.length > 0) console.warn(`[gitlab-resolve] ${flipped.length} clash resolution(s) lost their combine run over the restart`);
  }
  // History writes land on the own line and push afterwards (J5: the run already succeeded).
  if (host.multiUser) {
    host.projectHistory.setGitLabHooks({
      isScaffoldReady,
      currentOwnRef: (actor, projectId) => gitlabOwnLine.currentBranch(actor, projectId).ref,
      ownRepo: async (actor, project) => {
        const record = gitlabProjectRecord(project.id);
        if (!record) throw new Error('project is not GitLab-backed');
        return gitlabOwnLine.ownRepo(actor, record);
      },
      // Manual edits push right after the immediate commit (D7). Run versions are
      // pushed by the run-finish hook, which owns the `team_sync_failed` diagnostic.
      afterCommit: (actor, project, versionId, trigger) => {
        if (trigger !== 'edit') return;
        const record = gitlabProjectRecord(project.id);
        if (!record) return;
        void gitlabOwnLine.push(actor, record, { versionId, trigger }).catch((err) => {
          console.warn(`[gitlab-own-line] ${project.id}: push after edit failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      },
      // F14g §4.4: per-user clone repos join the maintenance sweep (staging refs, then gc).
      externalRepos: async function* () {
        for (const project of listProjects(host.db)) {
          const record = gitlabProjectRecord(project.id);
          if (!record) continue;
          for (const hubUserId of listProjectGitLabSyncUsers(host.db, project.id)) {
            const { root, gitDir } = gitlabClones.cloneRootFor(hubUserId, project.id);
            yield {
              projectId: project.id,
              repo: { root, gitDir, layout: 'external' as const, remote: { name: 'origin' as const, defaultBranch: (record as { metadata: { gitlab: { defaultBranch: string } } }).metadata.gitlab.defaultBranch, ownRef: null } },
              sweepStaging: () => gitlabResolve.sweepStagingRefs({ hubUserId }, record as never),
            };
          }
        }
      },
    });
  }
  host.gitlabScaffoldRef.current = {
    requireGitLabScope: requireGitLabScopeGate,
    start: (actor, projectId, input) => gitlabScaffold.start(actor, projectId, input),
    // Developer floor: the group's `project_creation_level` decides, live at `verify_access`.
    destinationWorkspace: (req, namespace) => host.gitLabDestinationForRequest(req, namespace, 30),
    slugify: slugifyProjectName,
  };
  return {
    gitlabLease, gitlabRemote, requireGitLabScopeGate, gitlabApi, localGitLabReadConfig, localGitLabRead,
    agentGitLabReadUrl, agentGitLabRead, gitlabReadPromptFor, refreshAuthenticatedGitLabProjectMetadata,
    gitlabVisibility, gitlabClones, gitlabWarm, relocationIntentFromRow, gitlabRelocation,
    gitlabScaffoldStore, gitlabProjectRecord, patchGitLabMetadata, repositoryAssociation, gitlabScaffold,
    gitlabOwnLine, isScaffoldReady, mergePolicyFor, reportReviewEvent, gitlabResolveRef, designSystemOnMerged,
    gitlabPublish, gitlabReview, controlKeyForHubUser, listWorkspaceProjectIds, designSystemTitleFor,
    emitDesignSystemEvent, designSystemGitLabRegistry, designSystemGitLabRelocation, designSystemVersions,
    designSystemUpgrades, designSystemScaffoldFiles, persistDesignSystemWorkspaceClaim,
    refreshDesignSystemCatalogueForActor, designSystemOwnLineSync, gitlabWork, gitlabResolve
  };
}
