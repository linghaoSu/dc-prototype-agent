// Composition root, design-systems cluster (#24b step 4 batch 2, moved out of
// `startServer` in `server.ts`).
//
// Two entry points because the root builds them at two different moments:
// `composeDesignSystemCatalog(host)` is the early block (the catalogue read
// model over built-in + user + workspace design systems, skills and templates,
// `designSystemGitLabRef` filled later by the GitLab cluster), which the
// workspace cluster already depends on; `composeDesignSystems(host)` is the
// route block (static resource catalogue, design-system routes, GitLab
// copy/refresh/authority + routes, brand routes, the H1 conformance loader and
// service, the H3 template-page loader).
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read. Values `startServer` declares after a block, and every root
// `let`, are getters on its host. Type-checked.

import { detectAgents, getAgentDef } from '../agents.js';
import type { AnalyticsContext, AnalyticsService, readAnalyticsContext } from '../analytics.js';
import { readAppConfig } from '../app-config.js';
import { requestPrincipal } from '../auth/principal.js';
import { runWithPrincipal } from '../auth/principal-context.js';
import type { Principal, RunActor } from '../auth/principal.js';
import { registerBrandRoutes } from '../brand-routes.js';
import type { createCreatedProjectWorkspaceResolver } from '../collab/created-project-workspace.js';
import type { createAuthorizeProjectRequest } from '../collab/project-request-authority.js';
import type { ResourceHubPrincipal } from '../collab/resource-principal.js';
import type { createCollabRuntime } from '../collab/runtime.js';
import { teamResourceRequestScopeFromContext, unshareIfCurrentlyShared } from '../collab/team-resource-share.js';
import type { TeamResourceRequestScope } from '../collab/team-resource-share.js';
import { workspaceResourceContextFromRequest } from '../collab/workspace-resource-mutation.js';
import type { resolveDaemonResourceDir, resolveDataDir } from '../daemon-paths.js';
import { deleteWorkspaceResourceByResourceId, ensureWorkspaceProject, getDesignSystemGitLab, getProject, getWorkspaceProjectByProjectId, getWorkspaceResource, getWorkspaceResourceByResourceId, insertProject, listTeamWorkspaceResourceWorkspaceIds, updateProject } from '../db.js';
import type { countWorkspaceProjectRefs, deleteProject as dbDeleteProject, deleteWorkspaceProject, findTeamWorkspaceIdForProject, getWorkspaceProject, listTabs, listWorkspaceProjectBindings, listWorkspaceProjects, openDatabase, rebindWorkspaceProject, setTabs, updateWorkspaceProject } from '../db.js';
import type { createDesignSystemGenerationJobStore } from '../design-systems/generation-jobs.js';
import { LEGACY_DESIGN_SYSTEM_ARTIFACTS, buildUserDesignSystemArchive, deleteUserDesignSystem, isTeamSyncedUserDesignSystem, linkUserDesignSystemProject, listDesignSystems, listUserDesignSystemFiles, listUserDesignSystemRevisions, readDesignSystem, readDesignSystemConformanceSources, readDesignSystemPackageInfo, readDesignSystemStaticFile, readDesignSystemTemplatePage, readDesignSystemTemplatePages, readUserDesignSystemFile, readUserDesignSystemFileBytes, syncUserDesignSystemAssetsFromFiles, updateUserDesignSystem, updateUserDesignSystemRevisionStatus, writeUserDesignSystemWorkspaceClaim } from '../design-systems/index.js';
import type { UserDesignSystemInput } from '../design-systems/index.js';
import { renderDesignSystemPreview } from '../design-systems/preview.js';
import { createDesignSystemServerServices } from '../design-systems/server-services.js';
import { renderDesignSystemShowcase } from '../design-systems/showcase.js';
import type { createLinkedProjectTeamResourceShareService } from '../design-systems/team-project-share.js';
import { prepareDesignTokenContractRebuild } from '../design-systems/token-contract-rebuild.js';
import { deleteWorkspaceOwnedDesignSystem as removeWorkspaceOwnedDesignSystem } from '../design-systems/workspace-owned-create.js';
import { workspaceTeamDesignSystemBindingResourceId } from '../design-systems/workspace-team-binding.js';
import { sendApiError } from '../http/api-errors.js';
import type { requireLocalDaemonRequest } from '../http/local-daemon-request.js';
import type { validateLinkedDirs } from '../linked-dirs.js';
import type { sendLiveArtifactRouteError } from '../live-artifacts/http-helpers.js';
import type { isLocalSameOrigin } from '../origin-validation.js';
import { isSafeId, listFiles, mimeFor, patchArtifactManifestMetadata, readProjectFile, resolveProjectDir, writeProjectFile } from '../projects.js';
import type { FLOW_INTERNAL_ACCESS, createProjectFolder, deleteProjectFile, deleteProjectFolder, ensureProject, listProjectFolders, parseByteRange, removeProjectDir, renameProjectFile, resolveProjectFilePath, sanitizeName, sanitizePath, searchProjectFiles, stageProjectDirsForDelete } from '../projects.js';
import { registerDesignSystemGitLabRoutes, registerDesignSystemUpdatesRoute } from '../routes/design-system-gitlab.js';
import { registerDesignSystemRoutes } from '../routes/design-systems.js';
import type { RegisterDesignSystemRoutesDeps } from '../routes/design-systems.js';
import { registerStaticResourceRoutes } from '../routes/static-resource.js';
import { createDesignConformanceService, createDesignSystemConformanceLoader } from '../services/design-conformance/index.js';
import { createDesignSystemGitLabAuthorityGate } from '../services/design-systems/gitlab/authority.js';
import { createDesignSystemRepairService } from '../services/design-systems/gitlab/repair.js';
import type { BulkUpgradeService } from '../services/design-systems/gitlab/bulk-upgrade.js';
import { readDesignSystemCatalogueBase, resolveGitLabDesignSystemCatalogueRoot, withDesignSystemCatalogueLock } from '../services/design-systems/gitlab/catalogue-refresh.js';
import { createDesignSystemGitLabCopyService } from '../services/design-systems/gitlab/copy.js';
import { designSystemCloneId } from '../services/design-systems/gitlab/layout.js';
import type { DesignSystemGitLabRecord } from '../services/design-systems/gitlab/layout.js';
import { createDesignSystemGitLabDeleteGate } from '../services/design-systems/gitlab/lifecycle.js';
import { createDesignSystemGitLabRefreshService } from '../services/design-systems/gitlab/refresh.js';
import type { DesignSystemGitLabRegistry } from '../services/design-systems/gitlab/registry.js';
import type { DesignSystemVersionsServiceWithHook } from '../services/design-systems/gitlab/versions.js';
import { createDesignTemplatePageLoader } from '../services/design-templates/loader.js';
import type { GitLabProjectRecord } from '../services/gitlab/clone.js';
import { GitLabRelocationError } from '../services/gitlab/relocate.js';
import { slugifyProjectName } from '../services/gitlab/scaffold-index.js';
import { NativeWorkspaceAuthorityError } from '../services/native-workspace-authority.js';
import { ProjectHistoryError as GitLabProjectHistoryError } from '../services/project-history/git.js';
import type { ProjectHistoryService } from '../services/project-history/index.js';
import type { ProjectPreviewScopeHolder, ProjectPreviewWorkspace, createProjectPreviewScopeRegistry } from '../services/project-preview-scopes.js';
import type { WorkspaceAuthorityServices } from './compose-workspace-authority.js';
import type { RunActorWorkspaceMembership, SkillCatalogWorkspaceBinding } from '../skill-catalog-scope.js';
import { findSkillById, listSkills } from '../skills.js';
import type { ApiErrorCode, GitLabProjectMetadata, ProjectMetadata, WorkspaceCollabContext } from '@open-design/contracts';
import fs from 'node:fs';
import path from 'node:path';

import type { Express, Request } from 'express';
import type Database from 'better-sqlite3';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import type { VerifiedWorkspaceRequestContextResult } from '../collab/request-workspace-context.js';
import type { TeamResourceListCache } from '../collab/team-resource-list-cache.js';
import type { DesignSystemSummary } from '../design-systems/index.js';
import type { ResourceDeps, RouteDeps } from '../server-context.js';
import type { DesignSystemCatalogPartition } from '../services/design-conformance/loader.js';
import type { GitLabWorkspaceDestination } from '../services/gitlab/workspace-destination.js';
import type { GitLabServices } from './compose-gitlab.js';
import type { RunsRegistry } from './compose-runs.js';

/** What the DesignSystemCatalog cluster reads from the composition root. */
export interface DesignSystemCatalogComposeContext {
  DESIGN_SYSTEMS_DIR: ReturnType<typeof resolveDaemonResourceDir>;
  PROJECTS_DIR: string;
  USER_DESIGN_SYSTEMS_DIR: string;
  SKILL_ROOTS: string[];
  DESIGN_TEMPLATE_ROOTS: string[];
  ALL_SKILL_LIKE_ROOTS: string[];
  readonly db: ReturnType<typeof openDatabase>;
}


export type DesignSystemCatalogDeps = Parameters<typeof createDesignSystemServerServices>[0];
type DesignSystemRouteCatalog = RegisterDesignSystemRoutesDeps['designSystems'];
/**
 * The catalogue as its typed consumers require it. `server-services.ts`
 * declares its deps and results with its own structural shapes (`SkillEntry &
 * JsonRecord`, a partial `DesignSystemSummary`, a mutable
 * `LEGACY_DESIGN_SYSTEM_ARTIFACTS`); under `@ts-nocheck` every consumer in
 * `startServer` was typed against the real catalogue types instead
 * (`ResourceDeps`, `RegisterDesignSystemRoutesDeps['designSystems']`). The
 * intersection below is that contract; the one cast at the factory call is the
 * `@ts-nocheck` boundary, the same shape as `RunsRegistry` in compose-runs.
 * Aligning `server-services.ts`'s declarations is a follow-up.
 */
export type DesignSystemCatalog =
  Omit<ReturnType<typeof createDesignSystemServerServices>,
    'listAllDesignSystems' | 'listAllSkills' | 'listAllDesignTemplates' | 'listAllSkillLikeEntries'
    | 'ensureUserDesignSystemWorkspaceProject' | 'readAvailableDesignSystem' | 'readAvailableDesignSystemPackageInfo'
    | 'readAvailableDesignSystemStaticFile' | 'readDesignSystemWorkspaceTextFile' | 'syncUserDesignSystemAssetsFromWorkspace'>
  & Pick<ResourceDeps, 'listAllDesignSystems' | 'listAllSkills' | 'listAllDesignTemplates' | 'listAllSkillLikeEntries'>
  & Pick<DesignSystemRouteCatalog, 'ensureUserDesignSystemWorkspaceProject' | 'readAvailableDesignSystem' | 'readAvailableDesignSystemPackageInfo'
    | 'readAvailableDesignSystemStaticFile' | 'readDesignSystemWorkspaceTextFile' | 'syncUserDesignSystemAssetsFromWorkspace'>;

export interface DesignSystemCatalogServices extends DesignSystemCatalog {
  designSystemGitLabRef: { registry: DesignSystemGitLabRegistry | null; upgrades: BulkUpgradeService | null; versions: DesignSystemVersionsServiceWithHook | null };
  designSystemServices: DesignSystemCatalog;
}

export function composeDesignSystemCatalog(host: DesignSystemCatalogComposeContext): DesignSystemCatalogServices {

  // F14h: late-bound catalogue decoration (`gitlab` read model) and the H3 tag-tree
  // lock loader; both are filled once the GitLab services exist below.
  const designSystemGitLabRef: { registry: DesignSystemGitLabRegistry | null; upgrades: BulkUpgradeService | null; versions: DesignSystemVersionsServiceWithHook | null } = { registry: null, upgrades: null, versions: null };
  const designSystemServices = createDesignSystemServerServices({
    decorateDesignSystem: () => {
      const registry = designSystemGitLabRef.registry;
      if (!registry) return null;
      return (summary) => {
        // Catalogue ids are `user:<dir>`; the registry (like the lock and the package) uses the bare id.
        const id = String(summary.id);
        const gitlab = registry.metadata(id.startsWith('user:') ? id.slice(5) : id);
        return gitlab ? { ...summary, gitlab } : summary;
      };
    },
    // `db` (below) is not initialized yet at this point in `startServer` —
    // pass a getter so `listAllSkills`'s workspace filter reads it lazily,
    // once the first request that needs it actually arrives.
    getDb: () => host.db,
    roots: { SKILL_ROOTS: host.SKILL_ROOTS, DESIGN_TEMPLATE_ROOTS: host.DESIGN_TEMPLATE_ROOTS, ALL_SKILL_LIKE_ROOTS: host.ALL_SKILL_LIKE_ROOTS },
    paths: { PROJECTS_DIR: host.PROJECTS_DIR, DESIGN_SYSTEMS_DIR: host.DESIGN_SYSTEMS_DIR, USER_DESIGN_SYSTEMS_DIR: host.USER_DESIGN_SYSTEMS_DIR },
    skills: { listSkills, findSkillById } as unknown as DesignSystemCatalogDeps['skills'],
    designSystems: {
      listDesignSystems,
      readDesignSystem,
      readDesignSystemPackageInfo,
      readDesignSystemStaticFile,
      readDesignSystemTemplatePages,
      listUserDesignSystemFiles,
      readUserDesignSystemFile,
      readUserDesignSystemFileBytes,
      linkUserDesignSystemProject,
      syncUserDesignSystemAssetsFromFiles,
      LEGACY_DESIGN_SYSTEM_ARTIFACTS,
    } as unknown as DesignSystemCatalogDeps['designSystems'],
    projects: {
      getProject,
      insertProject,
      updateProject,
      readProjectFile,
      writeProjectFile,
      listFiles,
      resolveProjectDir,
      isSafeId,
    },
    bindProjectToWorkspace: (projectId, createdAt, designSystem) => {
      const workspaceId = designSystem.workspaceId?.trim();
      if (!workspaceId) return;
      const binding = getWorkspaceResource(
        host.db,
        'design_system',
        workspaceId,
        designSystem.teamSynced === true
          ? workspaceTeamDesignSystemBindingResourceId(workspaceId, designSystem.id)
          : designSystem.id,
      );
      const memberId = binding?.createdByWorkspaceMemberId?.trim();
      if (!memberId) return;
      ensureWorkspaceProject(host.db, {
        projectId,
        workspaceId,
        visibility: designSystem.teamSynced === true ? 'team' : 'personal',
        resourceState: 'active',
        createdByWorkspaceMemberId: memberId,
        updatedByWorkspaceMemberId: memberId,
        syncState: 'local_only',
        resourceHubResourceId: null,
        cloudTombstonedAt: null,
        createdAt,
        updatedAt: createdAt,
      });
    },
  });
  const {
    ensureUserDesignSystemWorkspaceProject,
    isProjectUsableDesignSystem,
    listAllDesignSystems,
    listAllDesignTemplates,
    listAllSkillLikeEntries,
    listAllSkills,
    readAvailableDesignSystem,
    readAvailableDesignSystemPackageInfo,
    readAvailableDesignSystemStaticFile,
    readAvailableDesignSystemTemplatePages,
    readDesignSystemWorkspaceTextFile,
    resolveUserDesignSystemShareDirectory,
    syncUserDesignSystemAssetsFromWorkspace,
    validateProjectDesignSystemId,
    validateProjectSkillId,
  } = designSystemServices as unknown as DesignSystemCatalog;
  return { designSystemGitLabRef, designSystemServices: designSystemServices as unknown as DesignSystemCatalog, ensureUserDesignSystemWorkspaceProject, isProjectUsableDesignSystem, listAllDesignSystems, listAllDesignTemplates, listAllSkillLikeEntries, listAllSkills, readAvailableDesignSystem, readAvailableDesignSystemPackageInfo, readAvailableDesignSystemStaticFile, readAvailableDesignSystemTemplatePages, readDesignSystemWorkspaceTextFile, resolveUserDesignSystemShareDirectory, syncUserDesignSystemAssetsFromWorkspace, validateProjectDesignSystemId, validateProjectSkillId };
}

/** What the DesignSystems cluster reads from the composition root. */
export interface DesignSystemsComposeContext {
  SKILLS_DIR: string;
  DESIGN_SYSTEMS_DIR: string;
  RUNTIME_DATA_DIR: string;
  PROJECTS_DIR: string;
  USER_DESIGN_SYSTEMS_DIR: string;
  BRANDS_DIR: string;
  designSystemGenerationJobs: ReturnType<typeof createDesignSystemGenerationJobStore>;
  multiUser: boolean;
  /** #39: the preview-scope holder's own directory, for the membership recheck. */
  authorityFor: WorkspaceAuthorityServices['authorityFor'];
  projectHistoryRef: { current: ProjectHistoryService | null };
  runActorForRequest: (req: unknown) => RunActor | null;
  memoryDataDirForRequest: (req: unknown) => string | null;
  app: Express;
  designSystemPreviewScopes: ReturnType<typeof createProjectPreviewScopeRegistry>;
  ensureUserDesignSystemWorkspaceProject: DesignSystemCatalogServices['ensureUserDesignSystemWorkspaceProject'];
  listAllDesignSystems: DesignSystemCatalogServices['listAllDesignSystems'];
  listAllDesignTemplates: DesignSystemCatalogServices['listAllDesignTemplates'];
  listAllSkillLikeEntries: DesignSystemCatalogServices['listAllSkillLikeEntries'];
  listAllSkills: DesignSystemCatalogServices['listAllSkills'];
  readAvailableDesignSystem: DesignSystemCatalogServices['readAvailableDesignSystem'];
  readAvailableDesignSystemPackageInfo: DesignSystemCatalogServices['readAvailableDesignSystemPackageInfo'];
  readAvailableDesignSystemStaticFile: DesignSystemCatalogServices['readAvailableDesignSystemStaticFile'];
  readAvailableDesignSystemTemplatePages: DesignSystemCatalogServices['readAvailableDesignSystemTemplatePages'];
  readDesignSystemWorkspaceTextFile: DesignSystemCatalogServices['readDesignSystemWorkspaceTextFile'];
  syncUserDesignSystemAssetsFromWorkspace: DesignSystemCatalogServices['syncUserDesignSystemAssetsFromWorkspace'];
  db: Database.Database;
  // Workspace cluster (still in `startServer`; typed here until it moves).
  bindResourceAuthority: (resourcePrincipal: ResourceHubPrincipal, principal?: Principal) => ResourceHubPrincipal;
  verifyExplicitWorkspaceRequestContext: (input: { req: unknown; requireTeam?: boolean }, options?: { fresh?: boolean; backgroundFresh?: boolean }) => Promise<VerifiedWorkspaceRequestContextResult>;
  verifyWorkspaceReadAuthority: (req: unknown) => Promise<VerifiedWorkspaceRequestContextResult>;
  verifyWorkspaceRequestAuthority: (req: unknown) => Promise<VerifiedWorkspaceRequestContextResult>;
  resolveDesignSystemWorkspaceContext: (req: unknown) => Promise<WorkspaceCollabContext | null>;
  resolveDesignSystemWorkspaceScope: (req: unknown) => Promise<string | null>;
  reservedDesignSystemResourceIds: () => Set<string>;
  createWorkspaceOwnedDesignSystemForContext: (root: string, input: UserDesignSystemInput, context: Pick<WorkspaceCollabContext, 'workspaceId' | 'workspaceMemberId'> | null) => Promise<DesignSystemSummary>;
  createWorkspaceOwnedDesignSystem: (root: string, input: UserDesignSystemInput, req: unknown) => Promise<DesignSystemSummary>;
  resolveCreatedProjectHome: ReturnType<typeof createCreatedProjectWorkspaceResolver>;
  gitLabDestinationForRequest: (req: Request, namespace: 'personal' | { groupId: number }, access?: number | 'create') => Promise<GitLabWorkspaceDestination>;
  collab: ReturnType<typeof createCollabRuntime>;
  rememberTeamResourceScope: (scope: TeamResourceRequestScope) => TeamResourceRequestScope;
  resolveTeamResourceScope: (req: unknown) => Promise<
    | Extract<VerifiedWorkspaceRequestContextResult, { ok: false }>
    | { ok: false; status: 403; code: 'WORKSPACE_ACCESS_DENIED'; message: string }
    | { ok: true; scope: TeamResourceRequestScope }
  >;
  designSystemsTeamShare: ReturnType<typeof createLinkedProjectTeamResourceShareService>;
  designSystemsTeamList: TeamResourceListCache;
  notifyDesignSystemLinkedMutation: (resourceId: string, scope: TeamResourceRequestScope, visibility: 'personal' | 'team') => void;
  // Runs cluster and the route dependency bundles.
  design: { runs: RunsRegistry };
  httpDeps: RouteDeps<'http'>['http'];
  pathDeps: RouteDeps<'paths'>['paths'];
  projectStoreDeps: RouteDeps<'projectStore'>['projectStore'];
  authorizeProjectRequest: AuthorizeProjectRequest;
  projectFileDeps: RouteDeps<'projectFiles'>['projectFiles'];
  projectHistory: ProjectHistoryService;
  // GitLab cluster.
  gitlabLease: GitLabServices['gitlabLease'];
  gitlabApi: GitLabServices['gitlabApi'];
  requireGitLabScopeGate: GitLabServices['requireGitLabScopeGate'];
  gitlabVisibility: GitLabServices['gitlabVisibility'];
  gitlabClones: GitLabServices['gitlabClones'];
  designSystemTitleFor: GitLabServices['designSystemTitleFor'];
  designSystemGitLabRegistry: GitLabServices['designSystemGitLabRegistry'];
  designSystemGitLabRelocation: GitLabServices['designSystemGitLabRelocation'];
  designSystemVersions: GitLabServices['designSystemVersions'];
  designSystemUpgrades: GitLabServices['designSystemUpgrades'];
  designSystemScaffoldFiles: GitLabServices['designSystemScaffoldFiles'];
  persistDesignSystemWorkspaceClaim: GitLabServices['persistDesignSystemWorkspaceClaim'];
  designSystemOwnLineSync: GitLabServices['designSystemOwnLineSync'];
  /** #65: the repair publishes its own line through the ordinary merge path. */
  gitlabPublish: GitLabServices['gitlabPublish'];
  refreshDesignSystemCatalogueForActor: GitLabServices['refreshDesignSystemCatalogueForActor'];
  /** Declared after this cluster in `startServer`; read per request. */
  readonly runActorMembershipReader: (runActor: RunActor | null | undefined) => () => Promise<readonly RunActorWorkspaceMembership[]>;
  readonly runDesignSystemCatalog: (input: {
    metadata: ProjectMetadata | null | undefined;
    workspaceBinding: SkillCatalogWorkspaceBinding | null | undefined;
    readActorMemberships: () => Promise<readonly RunActorWorkspaceMembership[]>;
  }) => Promise<DesignSystemCatalogPartition>;
  randomId: () => string;
}

export type DesignSystemsServices = ReturnType<typeof composeDesignSystems>;

export function composeDesignSystems(host: DesignSystemsComposeContext) {

  // Whether the caller may mutate (edit / publish-toggle / delete) a design
  // system. A system pulled from a teammate's team share (`teamSynced` in its
  // metadata.json — see `isTeamSyncedUserDesignSystem`) is only mutable by
  // whoever `canManageSharedResource` says may manage the share — the same
  // principal check `unshare` already enforces. Anything not teamSynced is
  // the caller's own, so it stays unrestricted.
  //
  // Hoisted out of `registerDesignSystemRoutes`'s deps (recvqb6mfyqXLD) so
  // `registerStaticResourceRoutes`'s design-system LIST route can decorate
  // every teamSynced entry with the same verdict — any detail surface a
  // design system's summary reaches (not just the single-item GET) can then
  // gate its own edit/publish/delete affordances on the authority the
  // backend actually enforces, instead of re-deriving (or forgetting to
  // derive) an equivalent check per surface.
  const canMutateUserDesignSystem = async (
    root: string,
    id: string,
    req: any,
  ): Promise<boolean> => {
    const synced = await isTeamSyncedUserDesignSystem(root, id);
    if (!synced) return true;
    const resolution = await host.resolveTeamResourceScope(req);
    if (!resolution.ok) return false;
    const resources = await host.designSystemsTeamShare.sharedResources(resolution.scope);
    return resources.find((resource) => resource.id === id)?.canUnshare === true;
  };

  // Resource catalog
  registerStaticResourceRoutes(host.app, {
    db: host.db,
    http: host.httpDeps,
    paths: host.pathDeps,
    gitTool: () => host.projectHistoryRef.current?.git ?? null,
    verifyWorkspaceReadAuthority: host.verifyWorkspaceReadAuthority,
    verifyWorkspaceRequestAuthority: host.verifyWorkspaceRequestAuthority,
    multiUser: host.multiUser,
    teamResources: host.collab.teamResources,
    resources: {
      listAllSkills: host.listAllSkills,
      listAllDesignTemplates: host.listAllDesignTemplates,
      listAllSkillLikeEntries: host.listAllSkillLikeEntries,
      listAllDesignSystems: host.listAllDesignSystems,
      resolveWorkspaceScope: host.resolveDesignSystemWorkspaceScope,
      canMutateUserDesignSystem,
      mimeFor,
    },
    tokenContractRebuild: {
      maybeStartForImportedDesignSystem: async (designSystemId) => {
        const preparation = await prepareDesignTokenContractRebuild(
          host.USER_DESIGN_SYSTEMS_DIR,
          designSystemId,
        );
        if (!preparation.revision) return { decision: preparation.decision };
        const job = host.designSystemGenerationJobs.rebuildTokenContract({
          designSystemId,
          decision: preparation.decision,
          ...preparation.revision,
        });
        return { decision: preparation.decision, job };
      },
    },
  });
  // These routes declare `code: string`; the contract table is `ApiErrorCode`.
  const sendDesignSystemApiError = (res: Parameters<typeof sendApiError>[0], status: number, code: string, message: string, init?: Record<string, unknown>) =>
    sendApiError(res, status, code as ApiErrorCode, message, init);
  // F14h §6.1 — `/api/design-systems/updates` precedes the catalogue's `/:id` route.
  const designSystemWorkspaceIdForRequest = async (req: unknown): Promise<string | null> => {
    try { return await host.resolveDesignSystemWorkspaceScope(req); } catch { return null; }
  };
  registerDesignSystemUpdatesRoute(host.app, {
    multiUser: host.multiUser,
    sendApiError: sendDesignSystemApiError,
    runActorForRequest: host.runActorForRequest,
    workspaceIdForRequest: designSystemWorkspaceIdForRequest,
    upgrades: host.designSystemUpgrades,
  });
  // #39 — before a user-held design-system preview scope is served past its
  // verification window or renewed, the holder must STILL be an active member
  // of the workspace the scope was minted in, read from their own directory
  // (the same test `previewHolderAccess` applies to project previews). The
  // scope's stored pair + `daemonVouched` alone would skip the F10d selector
  // and let a removed member keep reading a team's package.
  const designSystemPreviewHolderMember = async (
    holder: Extract<ProjectPreviewScopeHolder, { kind: 'user' }>,
    workspace: ProjectPreviewWorkspace | null,
  ): Promise<'allowed' | 'denied' | 'unavailable'> => {
    if (!host.multiUser) return 'allowed';
    if (!workspace) return 'denied';
    let directory: Awaited<ReturnType<ReturnType<typeof host.authorityFor>['directory']['read']>>;
    try {
      directory = await host.authorityFor(holder.principal).directory.read();
    } catch {
      return 'unavailable';
    }
    if (!directory.ok) return directory.reason === 'unauthorized' ? 'denied' : 'unavailable';
    const member = directory.items.find((row) =>
      row.workspaceId === workspace.workspaceId
      && row.workspaceMemberId === workspace.workspaceMemberId
      && row.memberStatus === 'active'
      && row.lifecycleState !== 'deleted');
    return member ? 'allowed' : 'denied';
  };
  const designSystemRouteServices = registerDesignSystemRoutes(host.app, {
    designSystemPreviewScopes: host.designSystemPreviewScopes,
    designSystemPreviewHolderMember,
    db: host.db,
    paths: host.pathDeps,
    projectStore: host.projectStoreDeps,
    projectFiles: host.projectFileDeps,
    verifyWorkspaceRequestAuthority: host.verifyWorkspaceRequestAuthority,
    workspaceResources: { getWorkspaceResource, getWorkspaceResourceByResourceId },
    designSystems: {
      buildUserDesignSystemArchive,
      // Hoisted above (before `registerStaticResourceRoutes`) so the
      // design-system LIST route can reuse the exact same verdict.
      canMutateUserDesignSystem,
      createUserDesignSystem: host.createWorkspaceOwnedDesignSystem,
      deleteUserDesignSystem,
      // spec 04 §11: unshare `id` from the team hub before DELETE proceeds
      // locally, but ONLY when it is on the LIVE team share list — never
      // `isTeamSyncedUserDesignSystem` alone. That flag is
      // true only for a teammate's PULLED copy; the sharer deleting their own
      // original always reads `teamSynced: false`, so a check gated on it
      // would keep letting the sharer's own delete sail past unnoticed, which
      // is exactly how the hub index used to survive this route untouched
      // and `syncSharedTeamDesignSystem` kept re-stamping `markTeamSynced()`
      // onto every teammate forever.
      unshareTeamDesignSystemIfShared: async (id, req) => {
        const requestContext = workspaceResourceContextFromRequest(req);
        const hasWorkspaceContextHeaders = Object.keys(req.headers ?? {}).some(
          (name) => name.startsWith('x-od-workspace-') || name === 'x-od-app-user-id',
        );
        if (requestContext === null && !hasWorkspaceContextHeaders) return false;
        const verified = await host.verifyExplicitWorkspaceRequestContext({
          req,
          requireTeam: false,
        });
        if (!verified.ok) {
          throw Object.assign(new Error(verified.message), {
            status: verified.status,
            code: verified.code,
            ...(verified.retryable ? { retryable: true } : {}),
          });
        }
        // Personal resources have no Team hub partition to retract. Their
        // authoritative Personal scope is still verified above, then local
        // deletion proceeds without issuing a Team command.
        if (verified.context.workspaceType !== 'team') return false;
        const scope = teamResourceRequestScopeFromContext(verified.context);
        if (!scope) {
          throw Object.assign(new Error('the requested workspace is not available to this member'), {
            status: 403,
            code: 'WORKSPACE_ACCESS_DENIED',
          });
        }
        // Bind the requester's hub session like every other Team resource
        // route; an unbound principal falls back to the process singleton,
        // which a multi-user daemon refuses, so delete answered 503 forever.
        const rememberedScope = host.rememberTeamResourceScope({ ...scope, principal: host.bindResourceAuthority(scope.principal, requestPrincipal(req)) });
        const unshared = await unshareIfCurrentlyShared(
          host.designSystemsTeamShare,
          id,
          rememberedScope,
        );
        if (unshared) {
          host.designSystemsTeamList.invalidate(rememberedScope);
          host.notifyDesignSystemLinkedMutation(id, rememberedScope, 'personal');
        }
        return unshared;
      },
      ensureUserDesignSystemWorkspaceProject: host.ensureUserDesignSystemWorkspaceProject,
      listAllDesignSystems: host.listAllDesignSystems,
      listUserDesignSystemFiles,
      listUserDesignSystemRevisions,
      prepareDesignTokenContractRebuild,
      readAvailableDesignSystem: host.readAvailableDesignSystem,
      readAvailableDesignSystemPackageInfo: host.readAvailableDesignSystemPackageInfo,
      readAvailableDesignSystemStaticFile: host.readAvailableDesignSystemStaticFile,
      readAvailableDesignSystemTemplatePages: host.readAvailableDesignSystemTemplatePages,
      readDesignSystemWorkspaceTextFile: host.readDesignSystemWorkspaceTextFile,
      readUserDesignSystemFile,
      renderDesignSystemPreview,
      renderDesignSystemShowcase,
      syncUserDesignSystemAssetsFromWorkspace: host.syncUserDesignSystemAssetsFromWorkspace,
      updateUserDesignSystem,
      updateUserDesignSystemRevisionStatus,
    },
    generationJobs: host.designSystemGenerationJobs,
    // B15 — deleting a design system in GitLab removes it for the team.
    ...(host.multiUser ? { authorizeDesignSystemDelete: createDesignSystemGitLabDeleteGate({
      db: host.db,
      workspaceRole: async (req) => {
        const auth = await host.verifyWorkspaceRequestAuthority(req);
        if (!auth.ok) return null;
        const role = auth.context.role;
        return { workspaceId: auth.context.workspaceId, role: role === 'owner' || role === 'admin' ? role : 'member' };
      },
      repositoryAccessLevel: async (req, gitlabProjectId, backingProjectId) => {
        const actor = host.runActorForRequest(req as Express.Request);
        if (!actor?.gitlab) {
          throw new GitLabProjectHistoryError('GITLAB_ACTOR_REQUIRED', 403, 'deleting a design system in GitLab needs a signed-in GitLab identity');
        }
        const gitlabId = actor.gitlab.id;
        const member = await host.gitlabLease.withGitLabToken(
          actor,
          { operation: 'api', projectId: backingProjectId },
          (lease, retry) => host.gitlabApi.projectMember(lease.token, gitlabProjectId, gitlabId, retry),
        );
        return member?.access_level ?? null;
      },
    }) } : {}),
    // F14h §3.2 — a design system in GitLab is edited in the requester's clone:
    // each catalogue edit becomes changes to specific files on their own line.
    isGitLabDesignSystem: (id) => {
      if (!host.multiUser) return false;
      const bare = String(id).startsWith('user:') ? String(id).slice(5) : String(id);
      return Boolean(isSafeId(bare) && getDesignSystemGitLab(host.db, bare));
    },
    gitlabCatalogueEditor: async (req, id) => {
      if (!host.multiUser) return null;
      const bare = String(id).startsWith('user:') ? String(id).slice(5) : String(id);
      if (!isSafeId(bare)) return null;
      const ds = host.designSystemGitLabRegistry.record(bare);
      if (!ds) {
        if (getDesignSystemGitLab(host.db, bare)) {
          throw new GitLabProjectHistoryError('DS_GITLAB_AUTHORITY_STALE', 409, 'the design-system GitLab binding changed; refresh and try again');
        }
        return null;
      }
      const actor = host.runActorForRequest(req);
      if (!actor?.gitlab) {
        throw new GitLabProjectHistoryError('GITLAB_ACTOR_REQUIRED', 403, 'editing a design system in GitLab needs a signed-in GitLab identity');
      }
      const scaffold = ds.metadata.gitlab.scaffold;
      if ((scaffold && scaffold.state !== 'ready') || !(ds.metadata.gitlab.projectId > 0)) {
        throw new GitLabProjectHistoryError('PROJECT_SCAFFOLD_PENDING', 409, 'the team space is still being set up', scaffold ? { scaffold } : undefined);
      }
      return {
        root: resolveGitLabDesignSystemCatalogueRoot(host.db, host.USER_DESIGN_SYSTEMS_DIR, ds),
        apply: async (input) => {
          try {
            return await host.designSystemOwnLineSync.applyEdit(actor, ds, input);
          } catch (err) {
            const status = (err as { status?: unknown }).status;
            if (typeof (err as { code?: unknown }).code === 'string' && typeof status === 'number' && status < 500) throw err;
            console.warn(`[ds-gitlab] ${bare}: edit on the work line failed: ${err instanceof Error ? err.message : String(err)}`);
            throw new GitLabProjectHistoryError(
              'DS_GITLAB_SYNC_FAILED',
              503,
              'the change could not be recorded in GitLab; retry this change',
              { retryable: true },
            );
          }
        },
        withLock: (fn) => withDesignSystemCatalogueLock(host.RUNTIME_DATA_DIR, bare, fn),
        renamed: (title) => {
          // D13: dependents, upgrade rows and version titles read the hidden project's name.
          const project = getProject(host.db, ds.id);
          if (project && title.trim() && project.name !== title) {
            updateProject(host.db, ds.id, { name: title, metadata: { ...(project.metadata ?? {}), name: title }, updatedAt: Date.now() });
          }
        },
      };
    },
    // F14h §3.1 — `POST /api/design-systems { gitlab }`: the scaffold runs on the roster of the freshly written system.
    gitlabCreate: () => (host.multiUser && host.projectHistory.available ? {
      requireGitLabScope: host.requireGitLabScopeGate,
      actorForRequest: (req) => host.runActorForRequest(req),
      destinationForGroup: (req, groupId) => host.gitLabDestinationForRequest(req, { groupId }, 'create'),
      slugify: slugifyProjectName,
      templateFiles: async (_root, id, title) => host.designSystemScaffoldFiles(
        id.startsWith('user:') ? id.slice(5) : id,
        title,
      ),
      create: async (actor, input) => {
        const resourceId = `user:${input.designSystemId}`;
        const source = getWorkspaceResourceByResourceId(host.db, 'design_system', resourceId);
        if (!source
          || source.resourceState !== 'active'
          || typeof source.workspaceId !== 'string') {
          throw new GitLabRelocationError(
            'DS_GITLAB_AUTHORITY_STALE',
            409,
            'the design-system workspace owner changed; refresh and try again',
          );
        }
        let claimMoved = false;
        try {
          await host.persistDesignSystemWorkspaceClaim(
            input.designSystemId,
            input.destination.workspaceId,
          );
          claimMoved = true;
          return await host.designSystemGitLabRegistry.create(actor as RunActor, {
            ...input,
            source: {
              workspaceId: source.workspaceId,
            },
          });
        } catch (error) {
          if (claimMoved) {
            await writeUserDesignSystemWorkspaceClaim(
              host.USER_DESIGN_SYSTEMS_DIR,
              input.designSystemId,
              source.workspaceId,
            ).catch(() => undefined);
          }
          throw error;
        }
      },
    } : null),
  });
  const designSystemGitLabCopy = createDesignSystemGitLabCopyService({
    db: host.db,
    userDesignSystemsRoot: host.USER_DESIGN_SYSTEMS_DIR,
    registry: host.designSystemGitLabRegistry,
    titleFor: host.designSystemTitleFor,
    reservedResourceIds: host.reservedDesignSystemResourceIds,
    persistWorkspaceClaim: host.persistDesignSystemWorkspaceClaim,
    scaffoldFiles: host.designSystemScaffoldFiles,
  });
  const designSystemGitLabRefresh = createDesignSystemGitLabRefreshService({
    db: host.db,
    api: host.gitlabApi,
    lease: host.gitlabLease,
    registry: host.designSystemGitLabRegistry,
  });
  // F14h / F16 — a Group design system needs the requester's exact team
  // workspace; a personal-namespace one needs its owner's personal workspace.
  const assertDesignSystemGitLabAuthority = createDesignSystemGitLabAuthorityGate({
    db: host.db,
    row: (designSystemId) => host.designSystemGitLabRegistry.row(designSystemId),
    destinationFor: (req, namespace, minAccessLevel) => host.gitLabDestinationForRequest(req, namespace, minAccessLevel),
    requestedContext: (req) => host.resolveDesignSystemWorkspaceContext(req),
    sendApiError: sendDesignSystemApiError,
  });
  /** #65: may this request's principal read that design system in ANY workspace they are an active member of? */
  const canReadDesignSystemAnywhere = async (req: Request, catalogueId: string): Promise<boolean> => {
    // The read gate answers through the response; a discard sink turns it into a yes/no.
    const sink = { status() { return sink; }, json() { return sink; }, setHeader() { return sink; } };
    const readable = async (request: unknown) => {
      try {
        return await designSystemRouteServices.authorizeDesignSystemRead(request, sink as never, catalogueId);
      } catch {
        return false;
      }
    };
    if (await readable(req)) return true;
    // The request names ONE workspace, and the gate only sees design systems bound there. A
    // repair source is usually elsewhere — a team copy is made from the requester's personal
    // design system — so the same principal is also judged in each workspace their own
    // directory lists them as an active member of.
    if (!host.multiUser) return false;
    const principal = requestPrincipal(req as never);
    if (principal.kind !== 'user') return false;
    let directory: Awaited<ReturnType<ReturnType<typeof host.authorityFor>['directory']['read']>>;
    try {
      directory = await host.authorityFor(principal).directory.read();
    } catch {
      return false;
    }
    if (!directory.ok) return false;
    for (const row of directory.items) {
      if (row.memberStatus !== 'active' || row.lifecycleState === 'deleted') continue;
      const scoped = {
        principal,
        method: 'GET',
        query: { workspaceId: row.workspaceId, workspaceMemberId: row.workspaceMemberId },
        daemonVouched: true,
        get: (name: string) => {
          const normalized = name.toLowerCase();
          if (normalized === 'x-od-workspace-id') return row.workspaceId;
          if (normalized === 'x-od-workspace-member-id') return row.workspaceMemberId;
          return undefined;
        },
      };
      if (await runWithPrincipal(principal, () => readable(scoped))) return true;
    }
    return false;
  };
  // #65: the same Maintainer test without a response, for the check's `canRepair`.
  const designSystemGitLabAuthorityProbe = createDesignSystemGitLabAuthorityGate({
    db: host.db,
    row: (designSystemId) => host.designSystemGitLabRegistry.row(designSystemId),
    destinationFor: (req, namespace, minAccessLevel) => host.gitLabDestinationForRequest(req, namespace, minAccessLevel),
    requestedContext: (req) => host.resolveDesignSystemWorkspaceContext(req),
    sendApiError: () => {},
  });
  const designSystemRepair = createDesignSystemRepairService({
    git: host.projectHistory.git!,
    clones: host.gitlabClones,
    ownLineSync: host.designSystemOwnLineSync,
    publish: host.gitlabPublish,
    catalogueDir: (ds) => path.join(resolveGitLabDesignSystemCatalogueRoot(host.db, host.USER_DESIGN_SYSTEMS_DIR, ds), ds.designSystemId),
    userDesignSystemsRoot: host.USER_DESIGN_SYSTEMS_DIR,
    refreshCatalogue: (actor, ds) => host.refreshDesignSystemCatalogueForActor(actor, ds, { force: true }),
  });
  // F14h §6.1 — publish / publish-finish / dependents / upgrades for a design system in GitLab.
  registerDesignSystemGitLabRoutes(host.app, {
    repair: designSystemRepair,
    assertGitLabMaintainerAuthority: (req, res, ds) => assertDesignSystemGitLabAuthority(req, res, ds, 40),
    canReadDesignSystem: canReadDesignSystemAnywhere,
    isGitLabMaintainer: async (req, ds) => {
      try {
        return await designSystemGitLabAuthorityProbe(req, {} as never, ds, 40);
      } catch {
        return false;
      }
    },
    multiUser: host.multiUser,
    sendApiError: sendDesignSystemApiError,
    authorizeDesignSystemRead: (req, res, id) => designSystemRouteServices.authorizeDesignSystemRead(req, res, id),
    authorizeDesignSystemMutation: (req, res, id) => designSystemRouteServices.authorizeDesignSystemMutation(req, res, id),
    canMutateUserDesignSystem: (id, req) => canMutateUserDesignSystem(host.USER_DESIGN_SYSTEMS_DIR, id, req),
    assertGitLabReadAuthority: (req, res, ds) => assertDesignSystemGitLabAuthority(req, res, ds, 20),
    assertGitLabAuthority: (req, res, ds) => assertDesignSystemGitLabAuthority(req, res, ds, 30),
    destinationForGroup: async (req, groupId) => {
      const destination = await host.gitLabDestinationForRequest(req, { groupId }, 'create');
      if (destination.workspaceType !== 'team') {
        throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
      }
      return { ...destination, workspaceType: 'team', groupId };
    },
    refreshDesignSystem: (actor, ds) => designSystemGitLabRefresh.refresh(actor, ds),
    setVisibility: async (actor, ds, visibility) => {
      await host.gitlabVisibility.set(actor, ds.id, visibility);
      const gitlab = host.designSystemGitLabRegistry.metadata(ds.designSystemId);
      if (!gitlab) {
        throw new GitLabProjectHistoryError('DS_GITLAB_AUTHORITY_STALE', 409, 'the design-system GitLab binding could not be read back');
      }
      return { designSystemId: ds.designSystemId, backingProjectId: ds.id, gitlab };
    },
    refreshCatalogue: async (actor, ds) => {
      const baseNow = () => readDesignSystemCatalogueBase(path.join(resolveGitLabDesignSystemCatalogueRoot(host.db, host.USER_DESIGN_SYSTEMS_DIR, ds), ds.designSystemId));
      const before = await baseNow();
      const outcome = await host.refreshDesignSystemCatalogueForActor(actor, ds, { force: true });
      const base = await baseNow();
      // The fetch hook may already have moved it forward before the forced pass.
      return { outcome: base !== before ? 'refreshed' : outcome, base };
    },
    connectDesignSystem: async (actor, designSystemId, input, target) => {
      const resourceId = `user:${designSystemId}`;
      const source = getWorkspaceResourceByResourceId(host.db, 'design_system', resourceId);
      if (!source
        || source.resourceState !== 'active'
        || typeof source.workspaceId !== 'string') {
        throw new GitLabRelocationError(
          'DS_GITLAB_AUTHORITY_STALE',
          409,
          'the design-system workspace owner changed; refresh and try again',
        );
      }
      const summary = (await listDesignSystems(host.USER_DESIGN_SYSTEMS_DIR, {
        idPrefix: 'user:',
        source: 'user',
        isEditable: true,
        defaultStatus: 'draft',
        workspaceId: source.workspaceId,
      })).find((item) => item.id === resourceId);
      if (!summary) {
        throw new GitLabRelocationError('DESIGN_SYSTEM_NOT_FOUND', 404, 'design system not found');
      }
      const templateFiles = await host.designSystemScaffoldFiles(designSystemId, summary.title);
      let claimMoved = false;
      try {
        await host.persistDesignSystemWorkspaceClaim(designSystemId, target.workspaceId);
        claimMoved = true;
        const gitlab = await host.designSystemGitLabRegistry.create(actor, {
          designSystemId,
          title: summary.title,
          groupId: target.groupId,
          destination: target,
          source: {
            workspaceId: source.workspaceId,
          },
          slug: input.slug ?? slugifyProjectName(summary.title),
          templateFiles,
        });
        return {
          designSystemId,
          backingProjectId: designSystemCloneId(designSystemId),
          gitlab,
        };
      } catch (error) {
        if (claimMoved) {
          await writeUserDesignSystemWorkspaceClaim(
            host.USER_DESIGN_SYSTEMS_DIR,
            designSystemId,
            source.workspaceId,
          ).catch(() => undefined);
        }
        throw error;
      }
    },
    moveDesignSystem: async (actor, ds, target) => {
      await host.persistDesignSystemWorkspaceClaim(ds.designSystemId, target.workspaceId);
      let gitlab: GitLabProjectMetadata;
      try {
        gitlab = await host.designSystemGitLabRelocation.move(actor, ds, target);
      } catch (error) {
        // The provider/database relocation did not finalize, so put the
        // catalogue claim back with the still-authoritative source binding.
        await writeUserDesignSystemWorkspaceClaim(
          host.USER_DESIGN_SYSTEMS_DIR,
          ds.designSystemId,
          // A design-system roster always carries its workspace; the claim restores it as written.
          ds.metadata.gitlab.workspaceId as string,
        ).catch(() => undefined);
        throw error;
      }
      const metadata = host.designSystemGitLabRegistry.metadata(ds.designSystemId);
      if (!metadata || metadata.projectId !== gitlab.projectId
        || metadata.workspaceId !== target.workspaceId) {
        throw new GitLabRelocationError(
          'GITLAB_TRANSFER_STALE',
          409,
          'the design-system relocation could not be read back atomically',
        );
      }
      return {
        designSystemId: ds.designSystemId,
        backingProjectId: ds.id,
        gitlab: metadata,
      };
    },
    copyDesignSystem: (actor, ds, input, target) =>
      designSystemGitLabCopy.copy(actor, ds, input, target),
    enforceWriteFiles: (req, res, projectId) => host.authorizeProjectRequest(req, res, projectId, { mode: 'write', capability: 'writeFiles' }),
    runActorForRequest: host.runActorForRequest,
    controlKeyForRequest: (req) => { const p = requestPrincipal(req); return p.kind === 'user' ? p.controlKey : null; },
    requireGitLabScope: host.requireGitLabScopeGate,
    workspaceIdForRequest: designSystemWorkspaceIdForRequest,
    isCloneBusy: (hubUserId, cloneId) => host.gitlabClones.isBusy(hubUserId, cloneId),
    hasUserDesignSystem: async (designSystemId) => {
      if (!isSafeId(designSystemId)) return false;
      try { return (await fs.promises.stat(path.join(host.USER_DESIGN_SYSTEMS_DIR, designSystemId, 'DESIGN.md'))).isFile(); } catch { return false; }
    },
    registry: host.designSystemGitLabRegistry,
    versions: host.designSystemVersions,
    upgrades: host.designSystemUpgrades,
  });
  registerBrandRoutes(host.app, {
    resolveCreatedProjectHome: host.resolveCreatedProjectHome,
    brandsRoot: host.BRANDS_DIR,
    userDesignSystemsRoot: host.USER_DESIGN_SYSTEMS_DIR,
    resolveDesignSystemWorkspaceId: host.resolveDesignSystemWorkspaceScope,
    authorizeDesignSystemRead: designSystemRouteServices.authorizeDesignSystemRead,
    deleteDesignSystemForRequest: designSystemRouteServices.deleteDesignSystemForRequest,
    isDesignSystemWorkspaceBound: (designSystemId) =>
      Boolean(getWorkspaceResourceByResourceId(host.db, 'design_system', designSystemId))
      || listTeamWorkspaceResourceWorkspaceIds(host.db).some((workspaceId) =>
        Boolean(getWorkspaceResource(
          host.db,
          'design_system',
          workspaceId,
          workspaceTeamDesignSystemBindingResourceId(workspaceId, designSystemId),
        )),
      ),
    authorizeProjectRequest: host.authorizeProjectRequest,
    createWorkspaceOwnedDesignSystem: host.createWorkspaceOwnedDesignSystemForContext,
    deleteWorkspaceOwnedDesignSystem: (root, designSystemId) =>
      removeWorkspaceOwnedDesignSystem(root, designSystemId, {
        deleteUserDesignSystem,
        deleteWorkspaceResourceByResourceId: (resourceType, resourceId) =>
          deleteWorkspaceResourceByResourceId(host.db, resourceType, resourceId),
      }),
    projectsRoot: host.PROJECTS_DIR,
    skillsRoot: host.SKILLS_DIR,
    dataDir: host.RUNTIME_DATA_DIR,
    memoryDataDirForRequest: host.memoryDataDirForRequest,
    db: host.db,
    runs: host.design.runs,
    randomId: host.randomId,
    resolveTranscriptAgent: async () => {
      const config = await readAppConfig(host.RUNTIME_DATA_DIR);
      let agentId = typeof config.agentId === 'string' && config.agentId
        ? config.agentId
        : null;
      let detectedAgentName: string | null = null;
      if (!agentId) {
        const agents = await detectAgents(config.agentCliEnv ?? {}).catch(() => []);
        const available = agents.find((agent) => agent.available);
        agentId = available?.id ?? null;
        detectedAgentName = available?.name ?? null;
      }
      if (!agentId) return null;
      return {
        agentId,
        agentName: getAgentDef(agentId)?.name ?? detectedAgentName ?? agentId,
      };
    },
  });
  // H1 — design conformance. The checker is pure; this service only knows
  // how to resolve a project's design system the way the run prompt does
  // (A1: the request actor's catalogue partition, then that partition's root)
  // and how to read and annotate a project page.
  const loadConformanceDesignSystem = createDesignSystemConformanceLoader({
    multiUser: host.multiUser,
    builtInRoot: host.DESIGN_SYSTEMS_DIR,
    catalogFor: (project, actor) => host.runDesignSystemCatalog({
      metadata: project?.metadata as ProjectMetadata | null | undefined,
      workspaceBinding: project ? getWorkspaceProjectByProjectId(host.db, project.id) : null,
      readActorMemberships: host.runActorMembershipReader((actor as RunActor | null) ?? null),
    }),
    listDesignSystems: (listOptions) => host.listAllDesignSystems(listOptions),
    readSources: readDesignSystemConformanceSources,
  });
  const designConformance = createDesignConformanceService({
    loadDesignSystem: loadConformanceDesignSystem,
    readProjectFile: async (project, name, actor) => {
      const file = await readProjectFile(host.PROJECTS_DIR, project.id, name, project.metadata ?? undefined, { actor: (actor as RunActor | null) ?? null });
      if (!file || !/^text\//.test(file.mime ?? '')) return null;
      return { content: file.buffer.toString('utf8'), size: file.size, mtime: file.mtime, artifactManifest: (file.artifactManifest ?? null) as { designSystemId?: string | null } | null };
    },
    patchArtifactManifestMetadata: (project, name, patch, actor) =>
      patchArtifactManifestMetadata(host.PROJECTS_DIR, project.id, name, patch, project.metadata ?? undefined, { actor: (actor as RunActor | null) ?? null }),
    log: (message) => console.warn(message),
  });
  // H3 — template pages. `/based-on` and the run-end fallback resolve the
  // design system through the requester's partition, exactly like the H1
  // conformance loader above; the sidecar's id never becomes a path by itself.
  const loadDesignTemplatePage = createDesignTemplatePageLoader({
    multiUser: host.multiUser,
    builtInRoot: host.DESIGN_SYSTEMS_DIR,
    catalogFor: (project, actor) => host.runDesignSystemCatalog({
      metadata: project?.metadata as ProjectMetadata | null | undefined,
      workspaceBinding: project ? getWorkspaceProjectByProjectId(host.db, project.id) : null,
      readActorMemberships: host.runActorMembershipReader((actor as RunActor | null) ?? null),
    }),
    listDesignSystems: (listOptions) => host.listAllDesignSystems(listOptions),
    readTemplatePage: (root, designSystemId, templateId) => readDesignSystemTemplatePage(root, designSystemId, templateId),
  });
  return { canReadDesignSystemAnywhere, canMutateUserDesignSystem, designSystemWorkspaceIdForRequest, designSystemRouteServices, designSystemGitLabCopy, designSystemGitLabRefresh, assertDesignSystemGitLabAuthority, loadConformanceDesignSystem, designConformance, loadDesignTemplatePage };
}
