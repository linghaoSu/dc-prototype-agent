// Composition root, TeamResources cluster (#24b step 4 batch 2, moved out of
// `startServer` in `server.ts`).
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read. Values `startServer` declares after this cluster, and every
// root `let`, are getters on the host. Type-checked.

import { currentPrincipal, hasRequestPrincipal, runWithoutPrincipal } from '../auth/principal-context.js';
import { requestPrincipal } from '../auth/principal.js';
import type { Principal } from '../auth/principal.js';
import { COLLAB_HUB_FANOUT_CONCURRENCY, ConcurrencyGate } from '../collab/concurrency-gate.js';
import { createNativeHubResourcePullBatcher } from '../collab/native-hub-resource-pull-batcher.js';
import { createRememberedTeamResourceScopes } from '../collab/remembered-team-resource-scopes.js';
import type { RememberedTeamResourceScopeLease } from '../collab/remembered-team-resource-scopes.js';
import { resourceHubAuthorityPartitionKey, resourceHubSessionReader } from '../collab/resource-principal.js';
import type { ResourceHubPrincipal } from '../collab/resource-principal.js';
import type { createCollabRuntime } from '../collab/runtime.js';
import { createSwrCache } from '../collab/swr-cache.js';
import type { createTeamProjectsChangeEmitter } from '../collab/team-projects-change-emitter.js';
import { createTeamResourceListCache, invalidateTeamResourceListingCaches } from '../collab/team-resource-list-cache.js';
import { materializeWorkspaceScopedTeamResource, readTeamResourceMaterialization, teamResourceMaterializationDir, teamResourceSourceKey, teamResourceWorkspaceRoot } from '../collab/team-resource-materialization.js';
import { createTeamResourceShareService, teamResourceRequestScopeForWorkspaceId, teamResourceRequestScopeFromContext } from '../collab/team-resource-share.js';
import type { TeamResourceRequestScope, TeamResourceShareRecord, TeamResourceShareService, TeamResourceSharedReadOptions } from '../collab/team-resource-share.js';
import type { createTeamResourceVersionStore } from '../collab/team-resource-version-store.js';
import type { WorkspaceAuthority } from '../collab/workspace-authority-registry.js';
import type { WorkspaceHubSubscriptionManager } from '../collab/workspace-hub-subscriptions.js';
import { createWorkspaceTeamResourceEventCoordinator, reconcileWorkspaceResourcesWithRemote } from '../collab/workspace-resources-reconciler.js';
import type { LocalTeamResourceBinding, MaterializedTeamResourceRef, WorkspaceTeamResourceRefreshReason } from '../collab/workspace-resources-reconciler.js';
import { ensureWorkspaceResource, getDesignSystemGitLab, getProject, getWorkspaceProjectByProjectId, getWorkspaceResourceByResourceId, listTeamWorkspaceProjectShares, listTeamWorkspaceResourceWorkspaceIds, listWorkspaceResources, updateWorkspaceResource } from '../db.js';
import { stripPrefixAndValidateId } from '../design-systems/index.js';
import { designSystemLivesInGitLab, ownedDesignSystemSourceIsReady } from '../design-systems/team-owner-materialization.js';
import type { WorkspaceDesignSystemBindingWitness } from '../design-systems/team-owner-materialization.js';
import { createDesignSystemBackingProjectPreparer, createLinkedProjectTeamResourceShareService } from '../design-systems/team-project-share.js';
import { designSystemIdFromWorkspaceTeamBinding, workspaceTeamDesignSystemBindingResourceId } from '../design-systems/workspace-team-binding.js';
import { createNativeHubCommandRunner } from '../integrations/native-hub-command.js';
import { getInstalledPlugin } from '../plugins/index.js';
import type { registryRootsForDataDir } from '../plugins/index.js';
import { activateWorkspaceTeamPluginIfStillShared, pluginIdFromWorkspaceTeamPluginBinding, resolveAndActivateWorkspaceTeamPlugin, resolvePluginFolder, workspaceTeamPluginBindingActivationFence, workspaceTeamPluginBindingResourceId } from '../plugins/registry.js';
import { registerTeamResourceShareRoutes } from '../routes/team-resource-share.js';
import { registerTeamResourceRoutes } from '../routes/team-resources.js';
import { findSkillById, listSkills } from '../skills.js';
import { activateWorkspaceTeamSkillIfStillShared, resolveAndActivateWorkspaceTeamSkill, skillIdFromWorkspaceTeamBinding, workspaceTeamSkillBindingActivationFence, workspaceTeamSkillBindingResourceId } from '../skills/workspace-team-binding.js';
import fs from 'node:fs';
import path from 'node:path';

import type Database from 'better-sqlite3';
import type { Express } from 'express';
import type { CollabServices } from './compose-collab.js';
import type { DesignSystemCatalogServices } from './compose-design-systems.js';
import type { WorkspaceAuthorityServices } from './compose-workspace-authority.js';

/** What the TeamResources cluster reads from the composition root. */
export interface TeamResourcesComposeContext {
  USER_SKILLS_DIR: string;
  USER_DESIGN_SYSTEMS_DIR: string;
  PLUGIN_REGISTRY_ROOTS: ReturnType<typeof registryRootsForDataDir>;
  /** Sinks forward the whole payload; the root only requires `type`. */
  emitWorkspaceEvent: <P extends { type: string }>(workspaceId: string, payload: P) => boolean;
  readonly workspaceHubSubscriptions: WorkspaceHubSubscriptionManager | null;
  app: Express;
  ensureUserDesignSystemWorkspaceProject: DesignSystemCatalogServices['ensureUserDesignSystemWorkspaceProject'];
  listAllDesignSystems: DesignSystemCatalogServices['listAllDesignSystems'];
  listAllSkills: DesignSystemCatalogServices['listAllSkills'];
  resolveUserDesignSystemShareDirectory: DesignSystemCatalogServices['resolveUserDesignSystemShareDirectory'];
  db: Database.Database;
  authorityForReq: WorkspaceAuthorityServices['authorityForReq'];
  resourceAuthorities: WorkspaceAuthorityServices['resourceAuthorities'];
  bindResourceAuthority: WorkspaceAuthorityServices['bindResourceAuthority'];
  currentAuthority: WorkspaceAuthorityServices['currentAuthority'];
  verifyExplicitWorkspaceRequestContext: WorkspaceAuthorityServices['verifyExplicitWorkspaceRequestContext'];
  teamResourceVersions: WorkspaceAuthorityServices['teamResourceVersions'];
  persistWorkspaceProjectVisibility: CollabServices['persistWorkspaceProjectVisibility'];
  collab: CollabServices['collab'];
  skipBackgroundHubJob: CollabServices['skipBackgroundHubJob'];
  emitTeamProjectsChanged: CollabServices['emitTeamProjectsChanged'];
}

export type TeamResourcesServices = ReturnType<typeof composeTeamResources>;

export function composeTeamResources(host: TeamResourcesComposeContext) {

  registerTeamResourceRoutes(host.app, { teamResources: host.collab.teamResources });

  // Team resource sharing is request-scoped. The browser's explicit Workspace
  // headers choose a membership, then the signed-in account's authoritative
  // directory supplies the principal and permissions. Never consult the
  // daemon-wide active Workspace here: another tab may switch it while this
  // request is awaiting the hub.
  const rememberedTeamResourceScopes = createRememberedTeamResourceScopes();
  const rememberTeamResourceScope = (
    scope: TeamResourceRequestScope,
  ): TeamResourceRequestScope => {
    return rememberedTeamResourceScopes.remember(scope);
  };
  const resolveTeamResourceScope = async (req: any) => {
    const verified = await host.verifyExplicitWorkspaceRequestContext({
      req,
      requireTeam: true,
    });
    if (!verified.ok) return verified;
    const scope = teamResourceRequestScopeFromContext(verified.context);
    if (!scope) {
      return {
        ok: false as const,
        status: 403 as const,
        code: 'WORKSPACE_ACCESS_DENIED',
        message: 'the requested workspace is not available to this member',
      };
    }
    return {
      ok: true as const,
      scope: rememberTeamResourceScope({ ...scope, principal: host.bindResourceAuthority(scope.principal, requestPrincipal(req)) }),
    };
  };
  const resolveTeamResourceScopeForWorkspaceId = async (
    workspaceId: string,
    req?: unknown,
  ): Promise<TeamResourceRequestScope | null> => {
    const requestedWorkspaceId = workspaceId.trim();
    if (!requestedWorkspaceId) return null;
    const directory = await (req ? host.authorityForReq(req) : host.currentAuthority()).directory.read().catch(() => ({
      ok: false,
      items: [],
    }));
    if (!directory.ok) return null;
    const scope = teamResourceRequestScopeForWorkspaceId(
      directory.items,
      requestedWorkspaceId,
    );
    return scope ? { ...scope, principal: host.bindResourceAuthority(scope.principal, req ? requestPrincipal(req as any) : currentPrincipal()) } : null;
  };
  const teamResourceScopeStillAuthorized = async (
    scope: TeamResourceRequestScope,
  ): Promise<boolean> => {
    const reader = resourceHubSessionReader(scope.principal);
    const authority = host.resourceAuthorities.get(scope.principal);
    if (!reader?.() || !authority) return false;
    const directory = await authority.directory.fresh().catch(() => ({ ok: false, items: [] }));
    const refreshed = directory.ok ? teamResourceRequestScopeForWorkspaceId(directory.items, scope.principal.teamId) : null;
    if (!reader()) return false;
    return Boolean(
      refreshed &&
      refreshed.principal.teamId === scope.principal.teamId &&
      refreshed.principal.memberId === scope.principal.memberId &&
      refreshed.principal.lifecycleState === 'active',
    );
  };
  const teamResourceStillShared = async (
    kind: 'design_system' | 'plugin' | 'skill',
    resource: TeamResourceShareRecord,
    scope: TeamResourceRequestScope,
  ): Promise<boolean> => {
    const stdout = await runTeamResourceCommand(
      ['shared', '--json'],
      scope.principal.teamId,
      { authoritative: true, principal: scope.principal },
    );
    const idPrefix = kind === 'design_system' ? 'ds' : kind;
    const sanitizeResourceSegment = (value: string) =>
      value.replace(/[^a-zA-Z0-9_-]/g, '-');
    const expectedHubId =
      resource.hubResourceId ??
      `${idPrefix}-${sanitizeResourceSegment(scope.principal.teamId)}-${sanitizeResourceSegment(resource.id)}`;
    const parsed = JSON.parse(stdout) as {
      resources?: Array<{
        id?: unknown;
        kind?: unknown;
        deletedAt?: unknown;
        metadata?: unknown;
      }>;
    };
    return (parsed.resources ?? []).some((candidate) => {
      if (candidate.kind !== kind || candidate.deletedAt != null) return false;
      return candidate.id === expectedHubId;
    });
  };
  async function syncSharedTeamPlugin(
    resource: TeamResourceShareRecord,
    scope: TeamResourceRequestScope,
  ): Promise<void> {
    const workspaceId = scope.principal.teamId;
    const isOwnedByCurrentMember =
      typeof resource.ownerMemberId === 'string' &&
      resource.ownerMemberId === scope.principal.memberId;
    if (isOwnedByCurrentMember) return;
    const hubResourceId =
      resource.hubResourceId ??
      `plugin-${workspaceId.replace(/[^a-zA-Z0-9_-]/g, '-')}-${resource.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    const targetDir = teamResourceMaterializationDir(
      host.PLUGIN_REGISTRY_ROOTS.userPluginsRoot,
      workspaceId,
      resource.id,
      resource.id,
    );
    const bindingResourceId = workspaceTeamPluginBindingResourceId(
      workspaceId,
      resource.id,
    );
    const captureActivationFence = (): string | null =>
      workspaceTeamPluginBindingActivationFence(host.db, workspaceId, resource.id);
    const markTeamSynced = (): boolean => {
      const existingBinding = getWorkspaceResourceByResourceId(
        host.db,
        'plugin',
        bindingResourceId,
      );
      if (
        existingBinding &&
        (existingBinding.workspaceId !== workspaceId ||
          existingBinding.visibility !== 'team')
      ) {
        return false;
      }
      ensureWorkspaceResource(host.db, 'plugin', workspaceId, bindingResourceId, {
        visibility: 'team',
        resourceState: 'active',
        createdByWorkspaceMemberId: scope.principal.memberId,
        updatedByWorkspaceMemberId: scope.principal.memberId,
        resourceHubResourceId: hubResourceId,
      });
      updateWorkspaceResource(host.db, 'plugin', workspaceId, bindingResourceId, {
        visibility: 'team',
        resourceState: 'active',
        updatedByWorkspaceMemberId: scope.principal.memberId,
        resourceHubResourceId: hubResourceId,
      });
      return true;
    };
    if (
      fs.existsSync(targetDir) &&
      resource.versionId &&
      host.teamResourceVersions.get(workspaceId, 'plugin', resource.id) === resource.versionId
    ) {
      await activateWorkspaceTeamPluginIfStillShared({
        captureActivationFence,
        stillShared: () => teamResourceStillShared('plugin', resource, scope),
        activationFenceIsCurrent: (fence) => captureActivationFence() === fence,
        activate: markTeamSynced,
      });
      return;
    }
    const existing = getInstalledPlugin(host.db, resource.id);
    const remoteDescription = typeof resource.description === 'string' ? resource.description.trim() : '';
    const localDescription = typeof existing?.manifest?.description === 'string'
      ? existing.manifest.description.trim()
      : '';
    if (fs.existsSync(targetDir) && !resource.versionId && (!remoteDescription || localDescription === remoteDescription)) {
      await activateWorkspaceTeamPluginIfStillShared({
        captureActivationFence,
        stillShared: () => teamResourceStillShared('plugin', resource, scope),
        activationFenceIsCurrent: (fence) => captureActivationFence() === fence,
        activate: markTeamSynced,
      });
      return;
    }

    try {
      const materialized = await materializeWorkspaceScopedTeamResource({
        kindRoot: host.PLUGIN_REGISTRY_ROOTS.userPluginsRoot,
        storageName: resource.id,
        identity: {
          kind: 'plugin',
          workspaceId,
          resourceId: resource.id,
          hubResourceId,
        },
        pullInto: (stagedFolder) =>
          pullTeamResource(scope, {
            workspaceId,
            kind: 'plugin',
            resourceId: hubResourceId,
            dir: stagedFolder,
            ref: 'published',
          }),
        verifyWorkspaceScope: () => teamResourceScopeStillAuthorized(scope),
        verifyStillShared: () => teamResourceStillShared('plugin', resource, scope),
      });
      if (materialized.status !== 'committed') return;
      const activated = await resolveAndActivateWorkspaceTeamPlugin({
        resolve: async () => {
          const resolved = await resolvePluginFolder({
            folder: materialized.targetDir,
            folderId: resource.id,
            sourceKind: 'user',
            source: teamResourceSourceKey({
              kind: 'plugin',
              workspaceId,
              resourceId: resource.id,
            }),
          });
          if (!resolved.ok) {
            console.warn(
              `[team-resources] failed to register shared plugin ${resource.id}: ${resolved.errors.join('; ')}`,
            );
            return null;
          }
          return resolved.record;
        },
        captureActivationFence,
        stillShared: () => teamResourceStillShared('plugin', resource, scope),
        activationFenceIsCurrent: (fence) => captureActivationFence() === fence,
        activate: markTeamSynced,
      });
      if (!activated) return;
      if (resource.versionId) {
        await host.teamResourceVersions.set(
          workspaceId,
          'plugin',
          resource.id,
          resource.versionId,
        );
      }
    } catch (error) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
      console.warn(
        `[team-resources] failed to pull shared plugin ${resource.id}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  async function syncSharedTeamDesignSystem(
    resource: TeamResourceShareRecord,
    scope: TeamResourceRequestScope,
  ): Promise<void> {
    const dirId = stripPrefixAndValidateId(resource.id, 'user:');
    if (!dirId) return;
    // A9: GitLab is the only source of a design system that lives there.
    if (designSystemLivesInGitLab((bare) => getDesignSystemGitLab(host.db, bare), resource.id)) return;
    const targetDir = teamResourceMaterializationDir(
      host.USER_DESIGN_SYSTEMS_DIR,
      scope.principal.teamId,
      resource.id,
      dirId,
    );
    const workspaceId = scope.principal.teamId;
    const ownerLocalSourceReady = ownedDesignSystemSourceIsReady({
      ownerMemberId: resource.ownerMemberId,
      currentMemberId: scope.principal.memberId,
      workspaceId,
      localSourceExists: fs.existsSync(path.join(host.USER_DESIGN_SYSTEMS_DIR, dirId)),
      binding: getWorkspaceResourceByResourceId(host.db, 'design_system', resource.id) as WorkspaceDesignSystemBindingWitness | undefined,
    });
    const hubResourceId =
      resource.hubResourceId ??
      `ds-${workspaceId.replace(/[^a-zA-Z0-9_-]/g, '-')}-${resource.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    const bindingResourceId = workspaceTeamDesignSystemBindingResourceId(
      workspaceId,
      resource.id,
    );
    async function markTeamSynced(): Promise<void> {
      const metadataPath = path.join(targetDir, 'metadata.json');
      let metadata: Record<string, unknown> = {};
      try {
        const raw = await fs.promises.readFile(metadataPath, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        metadata = {};
      }
      await fs.promises.writeFile(
        metadataPath,
        // Claim the pulled copy for the workspace whose hub served it (#145).
        // A team-shared system is workspace-owned by construction, so leaving
        // it unclaimed would keep leaking one team's library into the next
        // workspace the user switches to.
        `${JSON.stringify(
          { ...metadata, teamSynced: true, ...(workspaceId ? { workspaceId } : {}) },
          null,
          2,
        )}\n`,
        'utf8',
      );
      // Envelope double-write (spec 9.2): stamp the same claim into
      // `workspace_resources` as `visibility: 'team'`, mirroring what
      // syncSharedTeamSkill's own markTeamSynced already does for skill.
      if (workspaceId) {
        ensureWorkspaceResource(host.db, 'design_system', workspaceId, bindingResourceId, {
          visibility: 'team',
          resourceState: 'active',
          createdByWorkspaceMemberId: resource.ownerMemberId ?? scope.principal.memberId,
          updatedByWorkspaceMemberId: scope.principal.memberId,
          resourceHubResourceId: hubResourceId,
        });
        updateWorkspaceResource(host.db, 'design_system', workspaceId, bindingResourceId, {
          visibility: 'team',
          resourceState: 'active',
          updatedByWorkspaceMemberId: scope.principal.memberId,
          resourceHubResourceId: hubResourceId,
        });
      }
    }
    // The hub naming this member as owner is not proof that this device still
    // has the author's local source. A fresh data root (or a second device)
    // must pull the published Team copy just like any teammate. Skip only when
    // the exact Workspace's original Personal binding and directory are both
    // present; the predicate rejects foreign, Team-mirror, and retired rows.
    if (ownerLocalSourceReady) return;
    if (
      fs.existsSync(targetDir) &&
      workspaceId &&
      resource.versionId &&
      host.teamResourceVersions.get(
        workspaceId,
        'design_system',
        resource.id,
      ) === resource.versionId
    ) {
      await markTeamSynced();
      return;
    }
    if (fs.existsSync(targetDir) && !resource.versionId) {
      await markTeamSynced();
      return;
    }
    try {
      const materialized = await materializeWorkspaceScopedTeamResource({
        kindRoot: host.USER_DESIGN_SYSTEMS_DIR,
        storageName: dirId,
        identity: {
          kind: 'design_system',
          workspaceId,
          resourceId: resource.id,
          hubResourceId,
        },
        pullInto: (stagedFolder) =>
          pullTeamResource(scope, {
            workspaceId,
            kind: 'design_system',
            resourceId: hubResourceId,
            dir: stagedFolder,
            ref: 'published',
          }),
        verifyWorkspaceScope: () => teamResourceScopeStillAuthorized(scope),
        verifyStillShared: () =>
          teamResourceStillShared('design_system', resource, scope),
      });
      if (materialized.status !== 'committed') return;
      await markTeamSynced();
      if (workspaceId && resource.versionId) {
        await host.teamResourceVersions.set(
          workspaceId,
          'design_system',
          resource.id,
          resource.versionId,
        );
      }
    } catch (error) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
      console.warn(
        `[team-resources] failed to pull shared design system ${resource.id}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  async function syncSharedTeamSkill(
    resource: TeamResourceShareRecord,
    scope: TeamResourceRequestScope,
  ): Promise<void> {
    const dirId = stripPrefixAndValidateId(
      resource.id,
      resource.id.startsWith('user:') ? 'user:' : '',
    );
    if (!dirId) return;
    const targetDir = teamResourceMaterializationDir(
      host.USER_SKILLS_DIR,
      scope.principal.teamId,
      resource.id,
      dirId,
    );
    const workspaceId = scope.principal.teamId;
    const hubResourceId =
      resource.hubResourceId ??
      `skill-${workspaceId.replace(/[^a-zA-Z0-9_-]/g, '-')}-${resource.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    const isOwnedByCurrentMember =
      typeof resource.ownerMemberId === 'string' &&
      resource.ownerMemberId === scope.principal.memberId;
    const bindingResourceId = workspaceTeamSkillBindingResourceId(
      workspaceId,
      resource.id,
    );
    const captureActivationFence = (): string | null =>
      workspaceTeamSkillBindingActivationFence(host.db, workspaceId, resource.id);
    // Claim the pulled copy for the workspace whose hub served it — a
    // team-shared skill is workspace-owned by construction, same rule
    // syncSharedTeamDesignSystem's markTeamSynced already ships (#145).
    // Fills the gap this resource type previously had no binding row at
    // all: `enforceSkillWorkspaceMutation` (routes/static-resource.ts) and
    // `listSkills`'s workspace filter (skills.ts) both read this row.
    function markTeamSynced(): boolean {
      if (isOwnedByCurrentMember || !workspaceId) return false;
      const existingBinding = getWorkspaceResourceByResourceId(
        host.db,
        'skill',
        bindingResourceId,
      );
      if (
        existingBinding
        && (
          existingBinding.workspaceId !== workspaceId
          || existingBinding.visibility !== 'team'
        )
      ) return false;
      ensureWorkspaceResource(host.db, 'skill', workspaceId, bindingResourceId, {
        visibility: 'team',
        resourceState: 'active',
        createdByWorkspaceMemberId: resource.ownerMemberId ?? scope.principal.memberId,
        updatedByWorkspaceMemberId: scope.principal.memberId,
        resourceHubResourceId: hubResourceId,
      });
      updateWorkspaceResource(host.db, 'skill', workspaceId, bindingResourceId, {
        visibility: 'team',
        resourceState: 'active',
        updatedByWorkspaceMemberId: scope.principal.memberId,
        resourceHubResourceId: hubResourceId,
      });
      return true;
    }
    if (isOwnedByCurrentMember) return;
    if (
      fs.existsSync(targetDir) &&
      workspaceId &&
      resource.versionId &&
      host.teamResourceVersions.get(workspaceId, 'skill', resource.id) === resource.versionId
    ) {
      await activateWorkspaceTeamSkillIfStillShared({
        captureActivationFence,
        stillShared: () => teamResourceStillShared('skill', resource, scope),
        activationFenceIsCurrent: (fence) => captureActivationFence() === fence,
        activate: markTeamSynced,
      });
      return;
    }
    if (fs.existsSync(targetDir) && !resource.versionId) {
      await activateWorkspaceTeamSkillIfStillShared({
        captureActivationFence,
        stillShared: () => teamResourceStillShared('skill', resource, scope),
        activationFenceIsCurrent: (fence) => captureActivationFence() === fence,
        activate: markTeamSynced,
      });
      return;
    }

    try {
      const materialized = await materializeWorkspaceScopedTeamResource({
        kindRoot: host.USER_SKILLS_DIR,
        storageName: dirId,
        identity: {
          kind: 'skill',
          workspaceId,
          resourceId: resource.id,
          hubResourceId,
        },
        pullInto: (stagedFolder) =>
          pullTeamResource(scope, {
            workspaceId,
            kind: 'skill',
            resourceId: hubResourceId,
            dir: stagedFolder,
            ref: 'published',
          }),
        verifyWorkspaceScope: () => teamResourceScopeStillAuthorized(scope),
        verifyStillShared: () => teamResourceStillShared('skill', resource, scope),
      });
      if (materialized.status !== 'committed') return;
      const activated = await resolveAndActivateWorkspaceTeamSkill({
        resolve: async () => {
          const resolved = await listSkills([
            teamResourceWorkspaceRoot(host.USER_SKILLS_DIR, workspaceId),
          ]);
          return resolved.find(
            (skill) => skill.id === resource.id && skill.dir === materialized.targetDir,
          ) ?? null;
        },
        captureActivationFence,
        stillShared: () => teamResourceStillShared('skill', resource, scope),
        activationFenceIsCurrent: (fence) => captureActivationFence() === fence,
        activate: markTeamSynced,
      });
      if (!activated) return;
      if (workspaceId && resource.versionId) {
        await host.teamResourceVersions.set(
          workspaceId,
          'skill',
          resource.id,
          resource.versionId,
        );
      }
    } catch (error) { /* guard:swallow-ok pre-existing before #24a; audit when touched */
      console.warn(
        `[team-resources] failed to pull shared skill ${resource.id}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  // Stale-while-revalidate a kind's `/team` listing (hub read + resource
  // materialization) keyed on the verified Workspace/member scope. The
  // workspace shell reads all three kinds on navigation; without this each read
  // re-hit the hub on the request path (~1.5-2.5s each) and serialized behind
  // the browser's 6-connection cap. Materialization still runs, but on the
  // background refresh rather than the hot read.
  //
  // `invalidate()` is consumed by registerTeamResourceShareRoutes' share/
  // unshare handlers below (a local mutation this daemon just made). It has to
  // drop TWO layers, not one: this cache's own parsed-and-materialized entry,
  // AND `sharedTeamResourcesCommand` underneath it — `share.sharedResources()`
  // reads the raw Hub shared-resource listing through that second SWR cache
  // (shared by all three kinds), so a bare reset of this layer alone would
  // still hand the immediate post-share/unshare refetch the pre-change hub
  // listing for up to that cache's own freshMs.
  const sharedTeamResourcesCommands = new Map<string, ReturnType<typeof createSwrCache<string>>>();
  const nativeResourceRunner = (principal?: ResourceHubPrincipal, input?: string) => {
    const reader = resourceHubSessionReader(principal);
    if (!reader && process.env.OD_MULTI_USER === '1') throw new Error('captured native Hub authority is required');
    const captured = reader ? null : host.currentAuthority();
    return createNativeHubCommandRunner({ readSession: reader ?? (() => captured!.nativeHubSession()), ...(input !== undefined ? { input } : {}) });
  };
  const sharedTeamResourcesCommand = Object.assign(
    async (workspaceId: string, principal?: ResourceHubPrincipal): Promise<string> => {
      const workspace = workspaceId.trim();
      if (!workspace) throw new Error('explicit workspace scope is required');
      const key = JSON.stringify([workspace, principal ? resourceHubAuthorityPartitionKey(principal) : host.currentAuthority().identityKey]);
      let command = sharedTeamResourcesCommands.get(key);
      if (!command) {
        const run = nativeResourceRunner(principal);
        command = createSwrCache(() => run('resource', ['shared', '--json'], workspace), () => key, 3000);
        sharedTeamResourcesCommands.set(key, command);
      }
      return command();
    },
    {
      invalidate(workspaceId: string) {
        for (const [key, command] of sharedTeamResourcesCommands) {
          if (JSON.parse(key)[0] === workspaceId.trim()) { command.invalidate(); sharedTeamResourcesCommands.delete(key); }
        }
      },
    },
  );
  // ONE materialization budget for the whole daemon, not one per resource kind.
  // Design systems, plugins, and skills are three separate listing caches that
  // a single client poll refreshes together, so a gate owned by each cache
  // would bound each kind on its own and let the real peak reach the cap times
  // three. The gate lives here, at the composition root, because here is the
  // only place that can see all three.
  const teamResourceMaterializationGate = new ConcurrencyGate(
    COLLAB_HUB_FANOUT_CONCURRENCY,
  );
  // Batching is partitioned by the existing authority generation, including
  // two sessions of the same workspace member. A timer cannot borrow ALS.
  const teamResourcePullBatchers = new WeakMap<WorkspaceAuthority, ReturnType<typeof createNativeHubResourcePullBatcher>>();
  const pullTeamResource = (scope: TeamResourceRequestScope, request: Parameters<ReturnType<typeof createNativeHubResourcePullBatcher>['pull']>[0]) => {
    const authority = host.resourceAuthorities.get(scope.principal);
    if (!authority || !resourceHubSessionReader(scope.principal)?.()) return Promise.reject(new Error('captured native Hub authority is required'));
    let batcher = teamResourcePullBatchers.get(authority);
    if (!batcher) {
      const principal = scope.principal;
      batcher = createNativeHubResourcePullBatcher((requests, workspaceId) => nativeResourceRunner(principal, JSON.stringify({ requests }))('resource', ['pull-batch', '--requests-file', '-', '--json'], workspaceId));
      teamResourcePullBatchers.set(authority, batcher);
    }
    return batcher.pull(request);
  };
  const cachedTeamResourceList = (
    share: TeamResourceShareService,
    sync?: (
      resource: TeamResourceShareRecord,
      scope: TeamResourceRequestScope,
    ) => Promise<void>,
  ) =>
    createTeamResourceListCache({
      share,
      ...(sync ? { sync } : {}),
      gate: teamResourceMaterializationGate,
      invalidateSharedCommand: (workspaceId) =>
        sharedTeamResourcesCommand.invalidate(workspaceId),
    });
  const runTeamResourceCommand = async (
    args: string[],
    workspaceId?: string,
    readOptions?: TeamResourceSharedReadOptions,
  ) => {
    if (args.length === 2 && args[0] === 'shared' && args[1] === '--json' && !readOptions?.authoritative) {
      if (!workspaceId?.trim()) throw new Error('explicit workspace scope is required');
      return sharedTeamResourcesCommand(workspaceId, readOptions?.principal);
    }
    return nativeResourceRunner(readOptions?.principal)('resource', args, workspaceId);
  };
  const designSystemsTeamResourceShare = createTeamResourceShareService({
    kind: 'design_system',
    idPrefix: 'ds',
    resolveDir: (id) => host.resolveUserDesignSystemShareDirectory(host.db, id),
    describeResource: async (id) => {
      const system = (await host.listAllDesignSystems()).find((candidate) => candidate.id === id);
      return {
        localId: id,
        ...(system?.title ? { title: system.title } : {}),
        ...(system?.summary ? { description: system.summary } : {}),
      };
    },
    run: runTeamResourceCommand,
  });
  const designSystemBackingProjects = new Map<string, string>();
  const designSystemBackingProjectKey = (
    workspaceId: string,
    resourceId: string,
  ) => JSON.stringify([workspaceId, resourceId]);
  const designSystemsTeamShare = createLinkedProjectTeamResourceShareService({
    resource: designSystemsTeamResourceShare,
    prepare: createDesignSystemBackingProjectPreparer({
      resolveProjectId: async (resourceId, scope) =>
        (await host.listAllDesignSystems({
          workspaceId: scope.principal.teamId,
          workspaceMemberId: scope.principal.memberId,
        }))
          .find((candidate) => candidate.id === resourceId)
          ?.projectId ?? null,
      ensureProjectId: async (resourceId, scope) =>
        (await host.ensureUserDesignSystemWorkspaceProject(host.db, resourceId, {
          workspaceId: scope.principal.teamId,
          workspaceMemberId: scope.principal.memberId,
        }))?.project.id ?? null,
      projectExists: (projectId) => Boolean(getProject(host.db, projectId)),
      getProjectBinding: (projectId) =>
        getWorkspaceProjectByProjectId(host.db, projectId),
      publishProject: (projectId, scope) =>
        host.collab.requestTeamShare(projectId, scope.principal),
      unpublishProject: (projectId, scope) =>
        host.collab.requestTeamUnshare(projectId, scope.principal),
      persistVisibility: ({ projectId, scope, visibility }) =>
        host.persistWorkspaceProjectVisibility({
          projectId,
          principal: scope.principal,
          visibility,
          ownerMemberId: scope.principal.memberId,
          updatedByMemberId: scope.principal.memberId,
        }),
      onPrepared: ({ resourceId, projectId, scope }) => {
        designSystemBackingProjects.set(
          designSystemBackingProjectKey(scope.principal.teamId, resourceId),
          projectId,
        );
      },
    }),
  });
  const designSystemsTeamList = cachedTeamResourceList(
    designSystemsTeamShare,
    syncSharedTeamDesignSystem,
  );
  const notifyDesignSystemLinkedMutation = (
    resourceId: string,
    scope: TeamResourceRequestScope,
    visibility: 'personal' | 'team',
  ) => {
    const workspaceId = scope.principal.teamId;
    const key = designSystemBackingProjectKey(workspaceId, resourceId);
    const projectId = designSystemBackingProjects.get(key);
    // The linked service already persisted the backing project before it
    // resolved. `emitTeamProjectsChanged` invalidates the exact Workspace's
    // project catalogs before emitting; the resource route invalidates its
    // own listing before it calls this helper.
    host.emitTeamProjectsChanged(workspaceId, {
      ...(projectId ? { projectId } : {}),
      kind: 'catalog',
    });
    host.emitWorkspaceEvent(workspaceId, {
      type: 'team-resources-changed',
      resourceKind: 'design_system',
      resourceId,
      at: Date.now(),
    });
    if (visibility === 'personal') designSystemBackingProjects.delete(key);
  };
  registerTeamResourceShareRoutes(host.app, {
    basePath: 'design-systems',
    resolveScope: resolveTeamResourceScope,
    authorizeShare: (resourceId, scope) => {
      const binding = getWorkspaceResourceByResourceId(
        host.db,
        'design_system',
        resourceId,
      );
      return binding?.workspaceId === scope.principal.teamId
        && binding.visibility === 'personal'
        && binding.resourceState !== 'deleted'
        && binding.createdByWorkspaceMemberId === scope.principal.memberId;
    },
    syncSharedResource: syncSharedTeamDesignSystem,
    share: designSystemsTeamShare,
    listTeam: designSystemsTeamList,
    onMutationCommitted: notifyDesignSystemLinkedMutation,
  });
  const pluginsTeamShare = createTeamResourceShareService({
    kind: 'plugin',
    idPrefix: 'plugin',
    resolveDir: (id) => {
      const plugin = getInstalledPlugin(host.db, id);
      if (!plugin || typeof plugin.fsPath !== 'string') throw new Error('plugin not found');
      return plugin.fsPath;
    },
    describeResource: (id) => {
      const plugin = getInstalledPlugin(host.db, id);
      if (!plugin) return null;
      return {
        localId: id,
        title: plugin.manifest?.title ?? plugin.manifest?.name ?? plugin.title ?? id,
        ...(plugin.manifest?.description ? { description: plugin.manifest.description } : {}),
      };
    },
    run: runTeamResourceCommand,
  });
  const pluginsTeamList = cachedTeamResourceList(
    pluginsTeamShare,
    syncSharedTeamPlugin,
  );
  registerTeamResourceShareRoutes(host.app, {
    basePath: 'plugins',
    resolveScope: resolveTeamResourceScope,
    authorizeShare: (id, scope) => {
      const binding = getWorkspaceResourceByResourceId(host.db, 'plugin', id);
      return Boolean(
        binding
        && binding.workspaceId === scope.principal.teamId
        && binding.visibility === 'personal'
        && binding.resourceState === 'active'
        && binding.createdByWorkspaceMemberId === scope.principal.memberId
      );
    },
    syncSharedResource: syncSharedTeamPlugin,
    share: pluginsTeamShare,
    listTeam: pluginsTeamList,
  });
  const skillsTeamShare = createTeamResourceShareService({
    kind: 'skill',
    idPrefix: 'skill',
    resolveDir: async (id) => {
      const skill = findSkillById(await host.listAllSkills(), id);
      if (!skill || typeof skill.dir !== 'string') throw new Error('skill not found');
      return skill.dir;
    },
    describeResource: async (id) => {
      const skill = findSkillById(await host.listAllSkills(), id);
      if (!skill) return null;
      return {
        localId: id,
        title: skill.name || id,
        ...(skill.description ? { description: skill.description } : {}),
      };
    },
    run: runTeamResourceCommand,
  });
  const skillsTeamList = cachedTeamResourceList(
    skillsTeamShare,
    syncSharedTeamSkill,
  );
  registerTeamResourceShareRoutes(host.app, {
    basePath: 'skills',
    resolveScope: resolveTeamResourceScope,
    authorizeShare: (id, scope) => {
      const binding = getWorkspaceResourceByResourceId(host.db, 'skill', id);
      return Boolean(
        binding
        && binding.workspaceId === scope.principal.teamId
        && binding.visibility === 'personal'
        && binding.resourceState === 'active'
        && binding.createdByWorkspaceMemberId === scope.principal.memberId
      );
    },
    syncSharedResource: syncSharedTeamSkill,
    share: skillsTeamShare,
    listTeam: skillsTeamList,
  });
  const teamResourceListByKind = {
    design_system: designSystemsTeamList,
    plugin: pluginsTeamList,
    skill: skillsTeamList,
  };

  // Collab realtime for design-system/plugin/skill "team resource" sharing: react
  // to a `team-resources-changed` signal (hub push, wired above, OR the
  // dedicated poll fallback below) by reconciling this workspace's
  // `workspace_resources` rows against each kind's live shared listing. See
  // `collab/workspace-resources-reconciler.ts` for the full design —
  // in particular why retraction marks `resourceState: 'deleted'` and leaves
  // `visibility: 'team'` alone, instead of demoting to `visibility:
  // 'personal'` the way the retired workspace_projects reconciler did for
  // `workspace_projects` (that would misattribute a teammate's pulled copy
  // as caller-authored — the exact bug `SkillSummary.teamSynced` exists to
  // prevent).
  //
  const RECONCILED_TEAM_RESOURCE_KINDS = ['design_system', 'plugin', 'skill'] as const;
  type ReconciledTeamResourceKind = (typeof RECONCILED_TEAM_RESOURCE_KINDS)[number];
  const adoptLegacyWorkspaceTeamPluginBindings = async (
    scope: TeamResourceRequestScope,
  ): Promise<void> => {
    const workspaceId = scope.principal.teamId;
    const workspaceRoot = teamResourceWorkspaceRoot(
      host.PLUGIN_REGISTRY_ROOTS.userPluginsRoot,
      workspaceId,
    );
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(workspaceRoot, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
        const marker = await readTeamResourceMaterialization(
          host.PLUGIN_REGISTRY_ROOTS.userPluginsRoot,
          workspaceId,
          entry.name,
          entry.name,
        );
        if (!marker || marker.kind !== 'plugin') return;
        ensureWorkspaceResource(
          host.db,
          'plugin',
          workspaceId,
          workspaceTeamPluginBindingResourceId(workspaceId, marker.resourceId),
          {
            visibility: 'team',
            resourceState: 'active',
            createdByWorkspaceMemberId: scope.principal.memberId,
            updatedByWorkspaceMemberId: scope.principal.memberId,
            resourceHubResourceId: marker.hubResourceId,
          },
        );
      }),
    );
  };
  const adoptLegacyWorkspaceTeamDesignSystemBindings = async (
    scope: TeamResourceRequestScope,
  ): Promise<void> => {
    const workspaceId = scope.principal.teamId;
    const workspaceRoot = teamResourceWorkspaceRoot(
      host.USER_DESIGN_SYSTEMS_DIR,
      workspaceId,
    );
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(workspaceRoot, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
        const marker = await readTeamResourceMaterialization(
          host.USER_DESIGN_SYSTEMS_DIR,
          workspaceId,
          `user:${entry.name}`,
          entry.name,
        );
        if (!marker || marker.kind !== 'design_system') return;
        ensureWorkspaceResource(
          host.db,
          'design_system',
          workspaceId,
          workspaceTeamDesignSystemBindingResourceId(workspaceId, marker.resourceId),
          {
            visibility: 'team',
            resourceState: 'active',
            createdByWorkspaceMemberId: scope.principal.memberId,
            updatedByWorkspaceMemberId: scope.principal.memberId,
            resourceHubResourceId: marker.hubResourceId,
          },
        );
      }),
    );
  };
  const adoptLegacyWorkspaceTeamSkillBindings = async (
    scope: TeamResourceRequestScope,
  ): Promise<void> => {
    const workspaceId = scope.principal.teamId;
    const workspaceRoot = teamResourceWorkspaceRoot(host.USER_SKILLS_DIR, workspaceId);
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(workspaceRoot, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
        let marker = await readTeamResourceMaterialization(
          host.USER_SKILLS_DIR,
          workspaceId,
          entry.name,
          entry.name,
        );
        if (!marker) {
          marker = await readTeamResourceMaterialization(
            host.USER_SKILLS_DIR,
            workspaceId,
            `user:${entry.name}`,
            entry.name,
          );
        }
        if (!marker || marker.kind !== 'skill') return;
        ensureWorkspaceResource(
          host.db,
          'skill',
          workspaceId,
          workspaceTeamSkillBindingResourceId(workspaceId, marker.resourceId),
          {
            visibility: 'team',
            resourceState: 'active',
            createdByWorkspaceMemberId: scope.principal.memberId,
            updatedByWorkspaceMemberId: scope.principal.memberId,
            resourceHubResourceId: marker.hubResourceId,
          },
        );
      }),
    );
  };
  const reconcileTeamResourceKind = async (
    resourceType: ReconciledTeamResourceKind,
    scope: TeamResourceRequestScope,
    resources: readonly MaterializedTeamResourceRef[],
  ) => {
    if (resourceType === 'plugin') {
      await adoptLegacyWorkspaceTeamPluginBindings(scope);
    }
    if (resourceType === 'design_system') {
      await adoptLegacyWorkspaceTeamDesignSystemBindings(scope);
    }
    if (resourceType === 'skill') {
      await adoptLegacyWorkspaceTeamSkillBindings(scope);
    }
    let reconciliationError: unknown;
    const result = await reconcileWorkspaceResourcesWithRemote({
      getWorkspaceIdentity: async () => ({ workspaceId: scope.principal.teamId }),
      listRemoteTeamResources: async () => resources,
      listLocalActiveTeamRows: (workspaceId): LocalTeamResourceBinding[] =>
        listWorkspaceResources(host.db, resourceType, workspaceId)
          .filter((row: any) => row.visibility === 'team' && row.resourceState !== 'deleted')
          .flatMap((row: any) => {
            const logicalResourceId = resourceType === 'plugin'
              ? pluginIdFromWorkspaceTeamPluginBinding(workspaceId, row.resourceId)
              : resourceType === 'design_system'
                ? designSystemIdFromWorkspaceTeamBinding(workspaceId, row.resourceId)
                  ?? (row.resourceId.startsWith('user:') ? row.resourceId : null)
                : skillIdFromWorkspaceTeamBinding(workspaceId, row.resourceId)
                  ?? (row.resourceId.startsWith('team-mirror:') ? null : row.resourceId);
            if (!logicalResourceId) return [];
            return [
              {
                resourceId: logicalResourceId,
                workspaceId: row.workspaceId,
                visibility: row.visibility,
                resourceState: row.resourceState ?? null,
              },
            ];
          }),
      applyRetire: (workspaceId, resourceId) => {
        const bindingResourceId = resourceType === 'plugin'
          ? workspaceTeamPluginBindingResourceId(workspaceId, resourceId)
          : resourceType === 'design_system'
            ? workspaceTeamDesignSystemBindingResourceId(workspaceId, resourceId)
            : workspaceTeamSkillBindingResourceId(workspaceId, resourceId);
        updateWorkspaceResource(host.db, resourceType, workspaceId, bindingResourceId, {
          resourceState: 'deleted',
        });
      },
      onError: (error) => {
        reconciliationError ??= error;
        console.warn(`[od] workspace-resources (${resourceType}) reconciliation error:`, error);
      },
    });
    if (reconciliationError) throw reconciliationError;
    return result;
  };
  const teamResourceMaterializationIsReady = (
    resourceType: ReconciledTeamResourceKind,
    resource: TeamResourceShareRecord,
    scope: TeamResourceRequestScope,
  ): boolean => {
    const workspaceId = scope.principal.teamId;
    if (resourceType === 'design_system') {
      const dirId = stripPrefixAndValidateId(resource.id, 'user:');
      if (
        dirId
        && ownedDesignSystemSourceIsReady({
          ownerMemberId: resource.ownerMemberId,
          currentMemberId: scope.principal.memberId,
          workspaceId,
          localSourceExists: fs.existsSync(path.join(host.USER_DESIGN_SYSTEMS_DIR, dirId)),
          binding: getWorkspaceResourceByResourceId(host.db, 'design_system', resource.id) as WorkspaceDesignSystemBindingWitness | undefined,
        })
      ) return true;
    } else if (resource.ownerMemberId === scope.principal.memberId) {
      return true;
    }
    const bindingResourceId = resourceType === 'plugin'
      ? workspaceTeamPluginBindingResourceId(workspaceId, resource.id)
      : resourceType === 'design_system'
        ? workspaceTeamDesignSystemBindingResourceId(workspaceId, resource.id)
        : workspaceTeamSkillBindingResourceId(workspaceId, resource.id);
    const binding = getWorkspaceResourceByResourceId(
      host.db,
      resourceType,
      bindingResourceId,
    );
    if (
      binding?.workspaceId !== workspaceId
      || binding.visibility !== 'team'
      || binding.resourceState !== 'active'
    ) return false;
    return !resource.versionId
      || host.teamResourceVersions.get(workspaceId, resourceType, resource.id) === resource.versionId;
  };
  const teamResourceEventCoordinator = createWorkspaceTeamResourceEventCoordinator<TeamResourceRequestScope>({
    materializeAndList: async ({ resourceKind, scope }) => {
      const listing = await teamResourceListByKind[resourceKind].authoritative(scope);
      const incomplete = listing.resources.find(
        (resource) => !teamResourceMaterializationIsReady(resourceKind, resource, scope),
      );
      if (incomplete) {
        throw new Error(
          `team resource ${resourceKind}/${incomplete.id} was not materialized`,
        );
      }
      return listing.resources.map((resource) => ({
        resourceId: resource.id,
        ...(resource.versionId ? { versionId: resource.versionId } : {}),
      }));
    },
    reconcile: ({ resourceKind, scope, resources }) =>
      reconcileTeamResourceKind(resourceKind, scope, resources),
    emit: host.emitWorkspaceEvent,
    onError: (error, resourceKind) =>
      console.warn(`[od] workspace-resources (${resourceKind}) refresh error:`, error),
  });
  // `resourceKind` scopes the pass to just the kind the event was about;
  // omitted (hub reconnect catch-up, the poll fallback) reconciles every
  // kind this daemon drives it for.
  const reconcileTeamResourcesFromRemote = async (
    resourceKind?: string,
    workspaceId?: string,
    reason: WorkspaceTeamResourceRefreshReason = 'poll',
    resourceId?: string,
    rememberedLease?: RememberedTeamResourceScopeLease,
  ): Promise<void> => {
    const requestedWorkspaceId = workspaceId?.trim();
    if (!requestedWorkspaceId) return;
    // Background events carry only a Workspace id, not an HTTP request. Resolve
    // that exact membership from the directory at execution time rather than
    // relying on whichever resource request happened to run first in this
    // process (or on the daemon's mutable active context).
    const scope = await resolveTeamResourceScopeForWorkspaceId(requestedWorkspaceId);
    if (!scope) return;
    // The authority read above may finish after an offscreen compatibility
    // lease expired or was LRU-evicted. Do not let that late completion keep
    // prewarming the scope. Subscribed and persisted workspace polls do not
    // carry this token and therefore retain their existing correctness floor.
    if (
      rememberedLease &&
      !rememberedTeamResourceScopes.isLeaseCurrent(rememberedLease)
    ) return;
    const kinds = resourceKind
      ? RECONCILED_TEAM_RESOURCE_KINDS.filter((kind) => kind === resourceKind)
      : RECONCILED_TEAM_RESOURCE_KINDS;
    if (kinds.length === 0) return;
    // A Team listing has two SWR layers: the per-kind parsed/materialized
    // response and the raw shared command underneath it. Drop both before the
    // authoritative reconciliation pass so the next UI read cannot keep
    // serving a pre-retraction outer response after the binding is tombstoned.
    invalidateTeamResourceListingCaches({
      ...(resourceKind ? { resourceKind } : {}),
      scope,
      providers: teamResourceListByKind,
      invalidateSharedCommand: (exactWorkspaceId) =>
        sharedTeamResourcesCommand.invalidate(exactWorkspaceId),
    });
    await teamResourceEventCoordinator.refresh({
      workspaceId: requestedWorkspaceId,
      scope,
      ...(resourceKind ? { resourceKind } : {}),
      ...(resourceId ? { resourceId } : {}),
      reason,
      ...(rememberedLease
        ? {
            isRefreshCurrent: () =>
              rememberedTeamResourceScopes.isLeaseCurrent(rememberedLease),
          }
        : {}),
    });
  };
  const persistentTeamResourceBackgroundWorkspaceIds = (): string[] => {
    const ids = new Set<string>();
    for (const workspaceId of host.workspaceHubSubscriptions?.activeWorkspaceIds() ?? []) {
      if (workspaceId.trim()) ids.add(workspaceId.trim());
    }
    for (const share of listTeamWorkspaceProjectShares(host.db)) {
      const workspaceId = String(share.workspaceId ?? '').trim();
      if (workspaceId) ids.add(workspaceId);
    }
    for (const workspaceId of listTeamWorkspaceResourceWorkspaceIds(host.db)) {
      if (workspaceId.trim()) ids.add(workspaceId.trim());
    }
    return [...ids];
  };
  const teamResourceBackgroundWorkspaceIds = (
    rememberedLeases = rememberedTeamResourceScopes.activeWorkspaceLeases(),
    persistentWorkspaceIds = persistentTeamResourceBackgroundWorkspaceIds(),
  ): string[] => {
    const ids = new Set(persistentWorkspaceIds);
    for (const lease of rememberedLeases) ids.add(lease.workspaceId);
    return [...ids];
  };
  // Dedicated ~15s poll fallback — the "poll-as-floor" half of the same
  // architecture principle `workspaceInvalidationPoller` follows for
  // project/member/context signals (push accelerates delivery; the poll
  // remains a floor for subscribed, persisted, or briefly prewarmed scopes).
  // Kept as its own timer rather than folded into that
  // poller's deps: `workspaceInvalidationPoller` decides whether to emit by
  // diffing a cheap SIGNATURE against the previous one (see its
  // `emitIfChanged`), and there is no equivalent cheap "did the team-shared
  // resource set change" digest in the Hub's `/api/v1/collab/sync-digest`, so
  // this re-reads on its own cadence. The coordinator derives a stable
  // id+version signature after materialization and suppresses unchanged emits.
  const teamResourcesPollTimer = setInterval(() => {
    // Background work: never inherits a request principal (F10d I-H), and a
    // multi-user daemon has no principal to poll team resources with.
    if (hasRequestPrincipal()) return runWithoutPrincipal(pollTeamResources);
    pollTeamResources();
  }, 15_000);
  function pollTeamResources(): void {
    if (host.skipBackgroundHubJob('team_resources_poll')) return;
    const rememberedLeases = rememberedTeamResourceScopes.activeWorkspaceLeases();
    const rememberedLeasesByWorkspace = new Map(
      rememberedLeases.map((lease) => [lease.workspaceId, lease]),
    );
    const persistentWorkspaceIds = persistentTeamResourceBackgroundWorkspaceIds();
    const persistentWorkspaceIdSet = new Set(persistentWorkspaceIds);
    for (const workspaceId of teamResourceBackgroundWorkspaceIds(
      rememberedLeases,
      persistentWorkspaceIds,
    )) {
      const rememberedLease = persistentWorkspaceIdSet.has(workspaceId)
        ? undefined
        : rememberedLeasesByWorkspace.get(workspaceId);
      void reconcileTeamResourcesFromRemote(
        undefined,
        workspaceId,
        'poll',
        undefined,
        rememberedLease,
      ).catch((error) =>
        console.warn(
          `[od] workspace ${workspaceId} resources poll error:`,
          error,
        ),
       );
    }
  }
  teamResourcesPollTimer.unref?.();
  return { rememberedTeamResourceScopes, rememberTeamResourceScope, resolveTeamResourceScope, resolveTeamResourceScopeForWorkspaceId, teamResourceScopeStillAuthorized, teamResourceStillShared, syncSharedTeamPlugin, syncSharedTeamDesignSystem, syncSharedTeamSkill, sharedTeamResourcesCommands, nativeResourceRunner, sharedTeamResourcesCommand, teamResourceMaterializationGate, teamResourcePullBatchers, pullTeamResource, cachedTeamResourceList, runTeamResourceCommand, designSystemsTeamResourceShare, designSystemBackingProjects, designSystemBackingProjectKey, designSystemsTeamShare, designSystemsTeamList, notifyDesignSystemLinkedMutation, pluginsTeamShare, pluginsTeamList, skillsTeamShare, skillsTeamList, teamResourceListByKind, RECONCILED_TEAM_RESOURCE_KINDS, adoptLegacyWorkspaceTeamPluginBindings, adoptLegacyWorkspaceTeamDesignSystemBindings, adoptLegacyWorkspaceTeamSkillBindings, reconcileTeamResourceKind, teamResourceMaterializationIsReady, teamResourceEventCoordinator, reconcileTeamResourcesFromRemote, persistentTeamResourceBackgroundWorkspaceIds, teamResourceBackgroundWorkspaceIds, teamResourcesPollTimer, pollTeamResources };
}
