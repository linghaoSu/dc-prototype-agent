import type { Express, Request, Response } from 'express';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { RouteDeps } from '../server-context.js';
import type {
  DesignSystemFileDetail,
  DesignSystemFileSummary,
  DesignSystemPackageInfo,
  DesignSystemRevision,
  DesignSystemSummary,
  UserDesignSystemInput,
} from '../design-systems/index.js';
import type { DesignTokenContractRebuildPreparation } from '../design-systems/token-contract-rebuild.js';
import { workspaceTeamDesignSystemBindingResourceId } from '../design-systems/workspace-team-binding.js';
import { teamResourceWorkspaceRoot } from '../collab/team-resource-materialization.js';
import type {
  DesignSystemGenerationJob,
  DesignSystemRevisionInput,
  DesignSystemTokenContractRebuildInput,
} from '../design-systems/generation-jobs.js';
import { deleteWorkspaceResourceByResourceId, type openDatabase } from '../db.js';
import {
  enforceVerifiedWorkspaceResourceMutation,
  enforceVerifiedWorkspaceResourceRead,
  headerValue,
  requestWithWorkspaceNavigationScope,
  resolveOptionalLocalWorkspaceRequestAuthority,
  workspaceResourceContextFromRequest,
  type VerifyWorkspaceRequestAuthority,
  type WorkspaceResourceAccessInput,
} from '../collab/workspace-resource-mutation.js';
import type { ApiError, ApiErrorCode, DesignTemplatePage, Project, ProjectFile } from '@open-design/contracts';
import { listDesignTemplatePages } from '../services/design-templates/index.js';
import type { ProjectPreviewScopeHolder, ProjectPreviewScopeRegistry, ProjectPreviewWorkspace } from '../services/project-preview-scopes.js';
import { runWithPrincipal } from '../auth/principal-context.js';
import { requestPrincipal } from '../auth/principal.js';
import { designSystemPreviewScopeRoot, designSystemPreviewUrlFor, previewHolderForRequest } from '../design-systems/preview-scope.js';
import { designSystemStaticBaseHref, rewriteDesignSystemPreviewBase } from '../design-systems/preview-base.js';
import { DesignSystemGitLabDeleteError, deleteDesignSystemGitLabBinding } from '../services/design-systems/gitlab/lifecycle.js';
import { ProjectHistoryError } from '../services/project-history/git.js';
import type { DesignSystemEditChange, DesignSystemEditOutcome } from '../services/design-systems/gitlab/own-line-sync.js';
import {
  planGitLabDesignSystemRevisionAccept,
  planGitLabDesignSystemUpdate,
} from '../design-systems/index.js';
import { sendApiError } from '../http/api-errors.js';

type DbHandle = ReturnType<typeof openDatabase>;

type DesignSystemWorkspaceProject = {
  project: Project;
  files: ProjectFile[];
};

type AvailableDesignSystemSummary = DesignSystemSummary & {
  source?: 'built-in' | 'installed' | 'user';
};

const PACKAGED_SHOWCASE_PATH = 'system/kit.html';

export interface RegisterDesignSystemRoutesDeps extends RouteDeps<'db' | 'paths' | 'projectFiles' | 'projectStore'> {
  verifyWorkspaceRequestAuthority: VerifyWorkspaceRequestAuthority;
  /**
   * Preview scopes for package pages (`/preview/<scope>/…`, see
   * `design-systems/preview-scope.ts`). Absent → listings keep handing out
   * authenticated `/static/` URLs and the scoped route is not registered.
   */
  designSystemPreviewScopes?: ProjectPreviewScopeRegistry;
  /** #39: is the user holder still an active member of the scope's workspace (read from their directory)? */
  designSystemPreviewHolderMember?: (holder: Extract<ProjectPreviewScopeHolder, { kind: 'user' }>, workspace: ProjectPreviewWorkspace | null) => Promise<'allowed' | 'denied' | 'unavailable'>;
  workspaceResources: {
    getWorkspaceResource: (
      db: DbHandle,
      resourceType: string,
      workspaceId: string,
      resourceId: string,
    ) => WorkspaceResourceAccessInput | null | undefined;
    getWorkspaceResourceByResourceId: (
      db: DbHandle,
      resourceType: string,
      resourceId: string,
    ) => WorkspaceResourceAccessInput | null | undefined;
  };
  designSystems: {
    buildUserDesignSystemArchive: (
      root: string,
      id: string,
    ) => Promise<{ buffer: Buffer; baseName: string; title: string } | null>;
    /**
     * Whether the caller may mutate (edit / publish-toggle / delete) `id`.
     * Always true for a system the caller authored themselves. For a system
     * materialized locally from a teammate's team share, true only when the
     * caller can manage that share — the original sharer, or a workspace
     * owner/admin (see `canManageSharedResource` in
     * `collab/team-resource-share.ts`) — mirroring the "who can unshare"
     * rule exactly. Without this gate, a plain member with a synced local
     * copy could PATCH/DELETE a design system that was never theirs
     * (recvqb6mfyqXLD): the UI hides the affordances, but nothing stopped a
     * direct API call.
     *
     * `req` (spec 9.2) lets the implementation also refuse when the caller's
     * own workspace is locked or being deleted
     * — a check design system never had, unlike project/plugin.
     */
    canMutateUserDesignSystem: (root: string, id: string, req: any) => Promise<boolean>;
    createUserDesignSystem: (
      root: string,
      input: UserDesignSystemInput,
      req: any,
    ) => Promise<DesignSystemSummary>;
    deleteUserDesignSystem: (root: string, id: string) => Promise<boolean>;
    ensureUserDesignSystemWorkspaceProject: (
      db: DbHandle,
      id: string,
      options?: {
        workspaceId?: string | null;
        workspaceMemberId?: string | null;
        exactTeam?: boolean;
        actor?: { hubUserId: string } | null;
      },
    ) => Promise<DesignSystemWorkspaceProject | null>;
    listAllDesignSystems: (options?: {
      workspaceId?: string | null;
      workspaceMemberId?: string | null;
      exactTeam?: boolean;
    }) => Promise<AvailableDesignSystemSummary[]>;
    listUserDesignSystemFiles: (root: string, id: string) => Promise<DesignSystemFileSummary[] | null>;
    listUserDesignSystemRevisions: (root: string, id: string) => Promise<DesignSystemRevision[] | null>;
    prepareDesignTokenContractRebuild: (root: string, id: string, options?: { force?: boolean }) => Promise<DesignTokenContractRebuildPreparation>;
    readAvailableDesignSystem: (
      id: string,
      options?: { workspaceId?: string | null; workspaceMemberId?: string | null; exactTeam?: boolean },
    ) => Promise<string | null>;
    readAvailableDesignSystemPackageInfo: (
      id: string,
      options?: { workspaceId?: string | null; workspaceMemberId?: string | null; exactTeam?: boolean },
    ) => Promise<DesignSystemPackageInfo | null>;
    readAvailableDesignSystemStaticFile: (
      id: string,
      filePath: string,
      options?: { workspaceId?: string | null; workspaceMemberId?: string | null; exactTeam?: boolean },
    ) => Promise<{
      bytes: Buffer;
      contentType: string;
      updatedAt: string;
    } | null>;
    /** H3 — the package's template pages (declared or inferred), same root walk as the static file reader; absent → route not registered. */
    readAvailableDesignSystemTemplatePages?: (
      id: string,
      options?: { workspaceId?: string | null; workspaceMemberId?: string | null; exactTeam?: boolean },
    ) => Promise<DesignTemplatePage[] | null>;
    readDesignSystemWorkspaceTextFile: (db: DbHandle, summary: AvailableDesignSystemSummary | undefined, filePath: string) => Promise<string | null>;
    readUserDesignSystemFile: (root: string, id: string, filePath: string) => Promise<DesignSystemFileDetail | null>;
    renderDesignSystemPreview: (id: string, body: string) => string;
    renderDesignSystemShowcase: (id: string, body: string) => string;
    /**
     * Physically copies the real `assets/` files out of a user design
     * system's workspace project (where an agent's Write/Edit tool calls
     * actually land) into the canonical directory — the fix for spec 04
     * §9.3 (recvqb1t4FrckM): canonical is the only directory
     * `team-resource-share` and the download archive read from, and until
     * this existed nothing ever copied a regenerated logo back into it.
     */
    syncUserDesignSystemAssetsFromWorkspace: (
      db: DbHandle,
      id: string,
      options?: {
        workspaceId?: string | null;
        workspaceMemberId?: string | null;
        exactTeam?: boolean;
      },
    ) => Promise<{ ok: true; synced: string[] } | { ok: false; reason: 'not-found' | 'no-workspace-project' }>;
    updateUserDesignSystem: (root: string, id: string, input: UserDesignSystemInput) => Promise<DesignSystemSummary | null>;
    updateUserDesignSystemRevisionStatus: (
      root: string,
      id: string,
      revisionId: string,
      status: 'accepted' | 'rejected',
      committed?: { body?: string; files?: ReadonlyMap<string, string> },
    ) => Promise<DesignSystemRevision | null>;
    /**
     * spec 04 §11: unshare `id` from the team hub BEFORE the local delete
     * proceeds, but only when it is CURRENTLY on the live team share list
     * (`designSystemsTeamShare.sharedResources()` in server.ts) — never on
     * `isTeamSyncedUserDesignSystem` alone. That flag is true only on a
     * teammate's PULLED copy; the sharer deleting their OWN original always
     * reads `teamSynced: false`, which is exactly why the hub index used to
     * survive this route untouched and teammates kept seeing the deleted
     * design system. Returns whether an unshare actually ran (false when the
     * system was never shared, or team sharing isn't configured) so tests can
     * assert on the real state transition instead of a call-was-made mock.
     */
    unshareTeamDesignSystemIfShared: (id: string, req: any) => Promise<boolean>;
  };
  /**
   * F14h §3.1 — `POST /api/design-systems { gitlab: { namespace: { groupId }, slug? } }`
   * creates the local design system, then scaffolds a GitLab repository for it
   * (kind `design-system`, protected `v*` tags). Late-bound: the GitLab services
   * are created after the routes. Absent in single-user mode.
   */
  /**
   * F14h §3.2 — the editor of a design system that lives in GitLab, or null
   * when `id` does not (or the daemon is single-user) and the catalogue is
   * written directly. A GitLab-backed edit is applied to the requester's clone
   * and recorded on their own line; the catalogue is updated from the committed
   * content and is never the source of a commit. Throws (with `code`/`status`)
   * when the requester cannot edit it in GitLab right now.
   */
  gitlabCatalogueEditor?: (req: any, id: string) => Promise<GitLabCatalogueEditor | null>;
  /** Whether `id` lives in GitLab (no actor needed): its assets reach the catalogue by refresh only. */
  isGitLabDesignSystem?: (id: string) => boolean;
  /**
   * B15 — extra authority to delete a design system that lives in GitLab
   * (repository Maintainer or Workspace owner/admin). Throws a coded error to
   * refuse; resolves for anything else.
   */
  authorizeDesignSystemDelete?: (req: any, id: string) => Promise<void>;
  gitlabCreate?: () => {
    /** The F14a gate: a non-null access record when the scope is present; it has already answered `res` otherwise. */
    requireGitLabScope: ((req: any, res: Response) => Promise<unknown>) | null;
    actorForRequest: (req: any) => { hubUserId: string; gitlab?: { id: number; username: string } } | null;
    destinationForGroup: (req: any, groupId: number) => Promise<{
      workspaceId: string;
      workspaceMemberId: string;
      workspaceType: 'personal' | 'team';
    }>;
    slugify: (name: string) => string;
    /** The importer roster of the freshly created system (bootstrap commit files). */
    templateFiles: (root: string, id: string, title: string) => Promise<Array<{ name: string; content: string | Buffer }>>;
    create: (actor: any, input: { designSystemId: string; title: string; groupId: number; destination: { workspaceId: string; workspaceMemberId: string; workspaceType: 'personal' | 'team' }; slug: string; templateFiles: Array<{ name: string; content: string | Buffer }> }) => Promise<unknown>;
  } | null;
  generationJobs: {
    get: (jobId: string) => DesignSystemGenerationJob | null;
    rebuildTokenContract: (input: DesignSystemTokenContractRebuildInput) => DesignSystemGenerationJob;
    revise: (input: DesignSystemRevisionInput) => DesignSystemGenerationJob;
    start: (
      input: UserDesignSystemInput,
      createDesignSystemForJob?: (
        root: string,
        input: UserDesignSystemInput,
      ) => Promise<DesignSystemSummary>,
    ) => DesignSystemGenerationJob;
  };
};

export interface GitLabCatalogueEditor {
  /** The catalogue directory root of this design system (Team materialization or canonical). */
  root: string;
  apply(input: {
    title: string;
    plan: () => Promise<DesignSystemEditChange[]>;
    afterCommit: (outcome: DesignSystemEditOutcome) => Promise<void>;
  }): Promise<DesignSystemEditOutcome>;
  /** The per-design-system catalogue lock, for catalogue-only writes (a rejected revision). */
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  /** A rename reached the own line: the hidden `ds-<id>` project follows the title. */
  renamed(title: string): void;
}

/** A coded daemon error (`ProjectHistoryError` and friends) keeps its code, status and retryable flag over HTTP. */
export function sendCodedDesignSystemError(res: Response, err: unknown): boolean {
  if (!(err instanceof ProjectHistoryError) && !(err instanceof DesignSystemGitLabDeleteError)) return false;
  const e = err as { code?: unknown; status?: unknown; message?: unknown; details?: unknown };
  if (typeof e.code !== 'string' || typeof e.status !== 'number' || e.status < 400 || e.status > 599) return false;
  const details = e.details && typeof e.details === 'object' ? e.details as Record<string, unknown> : undefined;
  const retryable = details?.retryable === true;
  sendApiError(res, e.status, e.code as ApiErrorCode, typeof e.message === 'string' ? e.message : e.code, {
    ...(details ? { details: details as NonNullable<ApiError['details']> } : {}),
    ...(retryable ? { retryable: true } : {}),
  });
  return true;
}

// Strip a brand title down to a safe download filename stem (no path
// separators, control chars, or trailing dashes; capped so the OS accepts it).
function sanitizeArchiveFilename(raw: string): string {
  return String(raw ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export interface DesignSystemRouteServices {
  authorizeDesignSystemRead: (
    req: any,
    res: Response,
    id: string,
    allowNavigationQuery?: boolean,
  ) => Promise<boolean>;
  authorizeDesignSystemMutation: (
    req: any,
    res: Response,
    id: string,
  ) => Promise<boolean>;
  deleteDesignSystemForRequest: (
    req: Request,
    res: Response,
    id: string,
    options?: { beforeDelete?: () => Promise<boolean> },
  ) => Promise<boolean>;
  /** F14h — a project rename of the hidden `ds-<id>` project, committed in GitLab. */
  renameGitLabDesignSystemForRequest: (
    req: any,
    res: Response,
    id: string,
    title: string,
  ) => Promise<'renamed' | 'not-found' | 'not-gitlab' | 'responded'>;
}

export function registerDesignSystemRoutes(
  app: Express,
  ctx: RegisterDesignSystemRoutesDeps,
): DesignSystemRouteServices {
  const { db } = ctx;
  const { CRAFT_DIR, USER_DESIGN_SYSTEMS_DIR } = ctx.paths;
  const {
    buildUserDesignSystemArchive,
    canMutateUserDesignSystem,
    createUserDesignSystem,
    deleteUserDesignSystem,
    ensureUserDesignSystemWorkspaceProject,
    listAllDesignSystems,
    listUserDesignSystemFiles,
    listUserDesignSystemRevisions,
    prepareDesignTokenContractRebuild,
    readAvailableDesignSystem,
    readAvailableDesignSystemPackageInfo,
    readAvailableDesignSystemStaticFile,
    readAvailableDesignSystemTemplatePages,
    readDesignSystemWorkspaceTextFile,
    readUserDesignSystemFile,
    renderDesignSystemPreview,
    renderDesignSystemShowcase,
    syncUserDesignSystemAssetsFromWorkspace,
    unshareTeamDesignSystemIfShared,
    updateUserDesignSystem,
    updateUserDesignSystemRevisionStatus,
  } = ctx.designSystems;
  const designSystemGenerationJobs = ctx.generationJobs;
  const generationJobScopes = new Map<
    string,
    { workspaceId: string; workspaceMemberId: string } | null
  >();

  const getBoundDesignSystem = (
    dbHandle: unknown,
    workspaceId: string,
    resourceId: string,
  ) => ctx.workspaceResources.getWorkspaceResource(
    dbHandle as DbHandle,
    'design_system',
    workspaceId,
    resourceId,
  );
  const getDesignSystemBinding = (
    dbHandle: unknown,
    resourceId: string,
  ) => ctx.workspaceResources.getWorkspaceResourceByResourceId(
    dbHandle as DbHandle,
    'design_system',
    resourceId,
  );

  function resolveDesignSystemStorage(
    req: any,
    id: string,
    allowNavigationQuery = false,
  ): { root: string; bindingResourceId: string; exactTeam: boolean } {
    const workspaceId = (
      headerValue(req, 'x-od-workspace-id')
      ?? (allowNavigationQuery
        ? designSystemNavigationWorkspaceQuery(req)?.workspaceId
        : null)
      ?? ''
    ).trim();
    if (!workspaceId) {
      return { root: USER_DESIGN_SYSTEMS_DIR, bindingResourceId: id, exactTeam: false };
    }
    const teamBindingResourceId = workspaceTeamDesignSystemBindingResourceId(
      workspaceId,
      id,
    );
    const teamBinding = getBoundDesignSystem(db, workspaceId, teamBindingResourceId);
    return teamBinding?.visibility === 'team'
      ? {
          root: teamResourceWorkspaceRoot(USER_DESIGN_SYSTEMS_DIR, workspaceId),
          bindingResourceId: teamBindingResourceId,
          exactTeam: true,
        }
      : { root: USER_DESIGN_SYSTEMS_DIR, bindingResourceId: id, exactTeam: false };
  }

  async function authorizeDesignSystemRead(
    req: any,
    res: Response,
    id: string,
    allowNavigationQuery = false,
  ): Promise<boolean> {
    const scopedRequest = allowNavigationQuery
      ? requestWithWorkspaceNavigationScope(req)
      : req;
    if (scopedRequest === 'conflict') {
      res.status(400).json({
        error: 'WORKSPACE_CONTEXT_CONFLICT',
        message: 'workspace header and navigation scope must match',
      });
      return false;
    }
    const resolution = resolveOptionalLocalWorkspaceRequestAuthority(scopedRequest);
    if (!resolution.ok) {
      res.status(resolution.status).json({
        error: resolution.code,
        message: resolution.message,
        ...(resolution.retryable ? { retryable: true } : {}),
      });
      return false;
    }
    let bindingResourceId = id;
    let binding = getDesignSystemBinding(db, id);
    if (resolution.context) {
      const teamBindingResourceId = workspaceTeamDesignSystemBindingResourceId(
        resolution.context.workspaceId,
        id,
      );
      const teamBinding = getBoundDesignSystem(
        db,
        resolution.context.workspaceId,
        teamBindingResourceId,
      );
      const personalBinding = getBoundDesignSystem(
        db,
        resolution.context.workspaceId,
        id,
      );
      if (teamBinding?.visibility === 'team') {
        bindingResourceId = teamBindingResourceId;
        binding = teamBinding;
      } else {
        binding = personalBinding;
      }
    }
    const isPublicBuiltIn = resolution.context && !binding
      ? (await listAllDesignSystems({
          workspaceId: resolution.context.workspaceId,
        })).some((system) => system.id === id && system.source === 'built-in')
      : false;
    // Explicit Workspace requests never inherit ownerless legacy resources.
    // A Personal design system is private to its exact persisted creator even
    // when the caller is an owner/admin in the same Workspace. Team resources
    // remain readable by every verified active member through the shared gate.
    if (resolution.context && (
      (!binding && !isPublicBuiltIn)
      || (
        binding
        && binding.visibility !== 'team'
        && binding.createdByWorkspaceMemberId !== resolution.context.workspaceMemberId
      )
    )) {
      res.status(403).json({
        error: 'WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED',
        message: 'workspace design_system read is not allowed',
      });
      return false;
    }
    if (binding && !resolution.context) {
      res.status(400).json({
        error: 'WORKSPACE_CONTEXT_REQUIRED',
        message: 'an explicit workspace context is required',
      });
      return false;
    }
    return enforceVerifiedWorkspaceResourceRead(
      'design_system',
      req,
      res,
      (_res, status, code, message, details) =>
        res.status(status).json({ error: code, message, ...details }),
      getBoundDesignSystem,
      getDesignSystemBinding,
      db,
      bindingResourceId,
      resolution.context
        ? async () => ({ ok: true as const, context: resolution.context! })
        : ctx.verifyWorkspaceRequestAuthority,
      { allowNavigationQuery },
    );
  }

  async function authorizeDesignSystemMutation(
    req: any,
    res: Response,
    id: string,
  ): Promise<boolean> {
    const resolution = resolveOptionalLocalWorkspaceRequestAuthority(req);
    if (!resolution.ok) {
      res.status(resolution.status).json({
        error: resolution.code,
        message: resolution.message,
        ...(resolution.retryable ? { retryable: true } : {}),
      });
      return false;
    }
    let bindingResourceId = id;
    let binding = getDesignSystemBinding(db, id);
    if (resolution.context) {
      const teamBindingResourceId = workspaceTeamDesignSystemBindingResourceId(
        resolution.context.workspaceId,
        id,
      );
      const teamBinding = getBoundDesignSystem(
        db,
        resolution.context.workspaceId,
        teamBindingResourceId,
      );
      const personalBinding = getBoundDesignSystem(
        db,
        resolution.context.workspaceId,
        id,
      );
      if (teamBinding?.visibility === 'team') {
        bindingResourceId = teamBindingResourceId;
        binding = teamBinding;
      } else {
        binding = personalBinding;
      }
    }
    if (resolution.context && (
      !binding
      || (
        binding.visibility !== 'team'
        && binding.createdByWorkspaceMemberId !== resolution.context.workspaceMemberId
      )
    )) {
      res.status(403).json({
        error: 'WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED',
        message: 'workspace design_system mutation is not allowed',
      });
      return false;
    }
    if (binding && !resolution.context) {
      res.status(400).json({
        error: 'WORKSPACE_CONTEXT_REQUIRED',
        message: 'an explicit workspace context is required',
      });
      return false;
    }
    return enforceVerifiedWorkspaceResourceMutation(
      'design_system',
      req,
      res,
      (_res, status, code, message) =>
        res.status(status).json({ error: code, message }),
      getBoundDesignSystem,
      getDesignSystemBinding,
      db,
      bindingResourceId,
      'writeFiles',
      resolution.context
        ? async () => ({ ok: true as const, context: resolution.context! })
        : ctx.verifyWorkspaceRequestAuthority,
    );
  }

  /**
   * The verdict `authorizeDesignSystemMutation` would reach, without answering
   * the request: the read path reports the same authority the write routes
   * enforce (a team member who is not the author reads `canMutate: false`).
   */
  async function designSystemMutationAllowed(req: any, id: string): Promise<boolean> {
    let refused = false;
    const probe = {
      status() { refused = true; return probe; },
      json() { return probe; },
      setHeader() { return probe; },
    } as unknown as Response;
    return (await authorizeDesignSystemMutation(req, probe, id)) && !refused;
  }

  async function resolveGenerationJobScope(
    req: any,
    res: Response,
  ): Promise<{ workspaceId: string; workspaceMemberId: string } | null | 'denied'> {
    const resolution = resolveOptionalLocalWorkspaceRequestAuthority(req);
    if (!resolution.ok) {
      res.status(resolution.status).json({
        error: resolution.code,
        message: resolution.message,
        ...(resolution.retryable ? { retryable: true } : {}),
      });
      return 'denied';
    }
    return resolution.context
      ? {
          workspaceId: resolution.context.workspaceId,
          workspaceMemberId: resolution.context.workspaceMemberId,
        }
      : null;
  }

  async function authorizeGenerationJobRead(
    req: any,
    res: Response,
    job: DesignSystemGenerationJob,
  ): Promise<boolean> {
    const scope = generationJobScopes.get(job.id);
    if (scope) {
      const resolution = await resolveGenerationJobScope(req, res);
      if (resolution === 'denied') return false;
      if (
        !resolution
        || resolution.workspaceId !== scope.workspaceId
        || resolution.workspaceMemberId !== scope.workspaceMemberId
      ) {
        res.status(403).json({ error: 'WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED' });
        return false;
      }
      return true;
    }
    return job.designSystemId
      ? authorizeDesignSystemRead(req, res, job.designSystemId)
      : true;
  }

  function sendWorkspaceScopeError(res: Response, error: unknown): boolean {
    if (
      !error ||
      typeof error !== 'object' ||
      !('status' in error) ||
      (error.status !== 400 && error.status !== 403 && error.status !== 503) ||
      !('code' in error) ||
      typeof error.code !== 'string'
    ) {
      return false;
    }
    res.status(error.status).json({
      error: error.code,
      message: error instanceof Error ? error.message : String(error.code),
      ...('retryable' in error && error.retryable === true ? { retryable: true } : {}),
    });
    return true;
  }

  app.post('/api/design-systems', async (req, res) => {
    try {
      // F14h §3.1 — gitlab mode: every gate runs before any directory or row is written.
      const gitlabBody = req.body?.gitlab;
      let gitlab: { groupId: number; slug: string | undefined; actor: { hubUserId: string }; destination: { workspaceId: string; workspaceMemberId: string; workspaceType: 'personal' | 'team' } } | null = null;
      if (gitlabBody !== undefined && gitlabBody !== null) {
        res.setHeader('Cache-Control', 'no-store');
        const deps = ctx.gitlabCreate?.() ?? null;
        if (!deps) return res.status(409).json({ error: { code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', message: 'design systems in GitLab need a multi-user daemon' } });
        if (typeof gitlabBody !== 'object' || Array.isArray(gitlabBody)) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'gitlab must be an object' } });
        const ns = (gitlabBody as { namespace?: unknown }).namespace;
        const groupId = ns && typeof ns === 'object' ? (ns as { groupId?: unknown }).groupId : undefined;
        if (!Number.isSafeInteger(groupId) || (groupId as number) <= 0) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'gitlab.namespace must be { groupId }' } });
        const rawSlug = (gitlabBody as { slug?: unknown }).slug;
        if (rawSlug !== undefined && (typeof rawSlug !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,62}$/u.test(rawSlug))) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'gitlab.slug must match /^[a-z0-9][a-z0-9._-]{0,62}$/' } });
        const actor = deps.actorForRequest(req);
        if (!actor) return res.status(403).json({ error: { code: 'GITLAB_ACTOR_REQUIRED', message: 'this action needs a signed-in user' } });
        if (!actor.gitlab) return res.status(403).json({ error: { code: 'GITLAB_ACTOR_REQUIRED', message: 'this action needs a signed-in GitLab identity' } });
        if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
        let destination: { workspaceId: string; workspaceMemberId: string; workspaceType: 'personal' | 'team' };
        try { destination = await deps.destinationForGroup(req, groupId as number); }
        catch (err) {
          if (sendWorkspaceScopeError(res, err)) return;
          return res.status(503).json({ error: { code: 'GITLAB_UNAVAILABLE', message: 'the team workspace could not be resolved; try again', retryable: true } });
        }
        if (destination.workspaceType !== 'team') return res.status(403).json({ error: { code: 'WORKSPACE_ACCESS_DENIED', message: 'the selected GitLab Group is not the active team workspace' } });
        gitlab = { groupId: groupId as number, slug: rawSlug as string | undefined, actor, destination };
      }
      const { gitlab: _ignored, ...body } = (req.body || {}) as Record<string, unknown>;
      const created = await createUserDesignSystem(
        USER_DESIGN_SYSTEMS_DIR,
        body,
        req,
      );
      if (gitlab) {
        const deps = ctx.gitlabCreate!()!;
        const bare = created.id.startsWith('user:') ? created.id.slice(5) : created.id;
        const templateFiles = await deps.templateFiles(USER_DESIGN_SYSTEMS_DIR, created.id, created.title);
        const meta = await deps.create(gitlab.actor, { designSystemId: bare, title: created.title, groupId: gitlab.groupId, destination: gitlab.destination, slug: gitlab.slug ?? deps.slugify(created.title), templateFiles });
        const withGitLab = { ...created as object, gitlab: meta };
        return res.status(202).json({ ...withGitLab, designSystem: withGitLab });
      }
      res.status(201).json({ ...created as object, designSystem: created });
    } catch (err) {
      if (sendWorkspaceScopeError(res, err)) return;
      res.status(400).json({ error: String(err) });
    }
  });

  app.post('/api/design-systems/generation-jobs', async (req, res) => {
    try {
      const scope = await resolveGenerationJobScope(req, res);
      if (scope === 'denied') return;
      const job = designSystemGenerationJobs.start(
        req.body || {},
        (root, input) => createUserDesignSystem(root, input, req),
      );
      generationJobScopes.set(job.id, scope);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/generation-jobs/:jobId', async (req, res) => {
    try {
      const job = designSystemGenerationJobs.get(req.params.jobId);
      if (!job) {
        return res.status(404).json({ error: 'design system generation job not found' });
      }
      if (!(await authorizeGenerationJobRead(req, res, job))) return;
      res.json({ job });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.post('/api/design-systems/:id/revision-jobs', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemMutation(req, res, req.params.id))) return;
      const scope = await resolveGenerationJobScope(req, res);
      if (scope === 'denied') return;
      const storage = resolveDesignSystemStorage(req, req.params.id);
      const feedback = typeof req.body?.feedback === 'string' ? req.body.feedback : '';
      if (!feedback.trim()) return res.status(400).json({ error: 'feedback is required' });
      const job = designSystemGenerationJobs.revise({
        root: storage.root,
        designSystemId: req.params.id,
        feedback,
        sectionTitle: typeof req.body?.sectionTitle === 'string' ? req.body.sectionTitle : undefined,
        body: typeof req.body?.body === 'string' ? req.body.body : undefined,
      });
      generationJobScopes.set(job.id, scope);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  app.post('/api/design-systems/:id/token-contract/rebuild-jobs', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemMutation(req, res, req.params.id))) return;
      const scope = await resolveGenerationJobScope(req, res);
      if (scope === 'denied') return;
      const storage = resolveDesignSystemStorage(req, req.params.id);
      const preparation = await prepareDesignTokenContractRebuild(
        storage.root,
        req.params.id,
        { force: req.body?.force === true },
      );
      if (!preparation.decision.available) {
        return res.status(200).json({ decision: preparation.decision });
      }
      if (!preparation.revision) {
        return res.status(200).json({ decision: preparation.decision });
      }
      const job = designSystemGenerationJobs.rebuildTokenContract({
        root: storage.root,
        designSystemId: req.params.id,
        decision: preparation.decision,
        ...preparation.revision,
      });
      generationJobScopes.set(job.id, scope);
      res.status(202).json({ decision: preparation.decision, job });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id/revisions', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id))) return;
      const storage = resolveDesignSystemStorage(req, req.params.id);
      const revisions = await listUserDesignSystemRevisions(
        storage.root,
        req.params.id,
      );
      if (!revisions) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.json({ revisions });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.patch('/api/design-systems/:id/revisions/:revisionId', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemMutation(req, res, req.params.id))) return;
      // recvqb6mfyqXLD: accepting a revision commits its proposed body onto
      // the canonical design system — the same "edit" this route family
      // gates everywhere else (PATCH/DELETE/sync-assets above). Without this,
      // a plain member viewing a teammate's team-synced design system could
      // accept/reject its pending revision (surfaced to anyone who can read
      // the system, not just the owner) with no server-side check at all,
      // even after the UI stopped showing it as editable.
      const storage = resolveDesignSystemStorage(req, req.params.id);
      if (!(await canMutateUserDesignSystem(storage.root, req.params.id, req))) {
        return res.status(403).json({ error: 'WORKSPACE_RESOURCE_MANAGE_DENIED' });
      }
      const status = typeof req.body?.status === 'string' ? req.body.status : '';
      if (status !== 'accepted' && status !== 'rejected') {
        return res.status(400).json({ error: 'status must be accepted or rejected' });
      }
      const editor = await ctx.gitlabCatalogueEditor?.(req, req.params.id) ?? null;
      const result: { revision: DesignSystemRevision | null } = { revision: null };
      if (editor && status === 'accepted') {
        // Every proposed file is merged three-way onto the clone against the
        // content the revision was generated from; the catalogue then records
        // what was committed.
        await editor.apply({
          title: 'accept design system revision',
          plan: async () => (await planGitLabDesignSystemRevisionAccept(editor.root, req.params.id, req.params.revisionId)) ?? [],
          afterCommit: async (outcome) => {
            const files = new Map<string, string>();
            for (const [filePath, bytes] of outcome.files) {
              if (filePath !== 'DESIGN.md' && bytes) files.set(filePath, bytes.toString('utf8'));
            }
            const body = outcome.files.get('DESIGN.md');
            result.revision = await updateUserDesignSystemRevisionStatus(
              editor.root,
              req.params.id,
              req.params.revisionId,
              status,
              { ...(body ? { body: body.toString('utf8') } : {}), files },
            );
          },
        });
      } else if (editor) {
        result.revision = await editor.withLock(() => updateUserDesignSystemRevisionStatus(
          editor.root,
          req.params.id,
          req.params.revisionId,
          status,
        ));
      } else {
        result.revision = await updateUserDesignSystemRevisionStatus(
          storage.root,
          req.params.id,
          req.params.revisionId,
          status,
        );
      }
      const revision = result.revision;
      if (!revision) {
        return res.status(404).json({ error: 'design system revision not found' });
      }
      res.json({ revision });
    } catch (err) {
      if (sendCodedDesignSystemError(res, err)) return;
      if (sendWorkspaceScopeError(res, err)) return;
      res.status(400).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id))) return;
      const workspaceId = headerValue(req, 'x-od-workspace-id');
      const workspaceMemberId = headerValue(req, 'x-od-workspace-member-id');
      const storage = resolveDesignSystemStorage(req, req.params.id);
      const systems = await listAllDesignSystems({
        workspaceId,
        workspaceMemberId,
        exactTeam: storage.exactTeam,
      });
      const summary = systems.find((s) => s.id === req.params.id);
      const projectBody = await readDesignSystemWorkspaceTextFile(db, summary, 'DESIGN.md');
      const body = projectBody ?? await readAvailableDesignSystem(req.params.id, {
        workspaceId,
        workspaceMemberId,
        exactTeam: storage.exactTeam,
      });
      if (body === null || !summary) {
        return res.status(404).json({ error: 'design system not found' });
      }
      const packageInfo = await readAvailableDesignSystemPackageInfo(req.params.id, {
        workspaceId,
        workspaceMemberId,
        exactTeam: storage.exactTeam,
      });
      // recvqb6mfyqXLD: mirror the exact PATCH/DELETE verdict onto the read
      // path too. `DesignSystemsTab` already re-derives an equivalent verdict
      // from the separate `/team` share listing for its own list+detail pane,
      // but a design system reached any other way — e.g. the direct
      // `/design-systems/:id` route the Library's "Open design system" link
      // and `LibrarySection` navigate to, which renders `DesignSystemFlow`
      // directly — had no ownership signal at all and fell back to treating
      // any non-built-in system as fully editable. Computing it once here,
      // from the same `canMutateUserDesignSystem` the mutation routes below
      // already gate on, means every detail surface can hide/disable its
      // Publish toggle and Save button on the same authority the backend
      // enforces, instead of each surface re-deriving (or forgetting to
      // derive) its own verdict.
      const canMutate = await designSystemMutationAllowed(req, req.params.id)
        && await canMutateUserDesignSystem(storage.root, req.params.id, req);
      // The kit tab embeds template pages in a sandboxed frame (opaque origin,
      // no cookie), so hand it the same holder-bound scope the listing routes
      // mint (0cba0f5818) instead of the authenticated /static URL it cannot load.
      const previewScopes = ctx.designSystemPreviewScopes;
      const scopedPackageInfo = packageInfo && previewScopes
        ? {
            ...packageInfo,
            previewBase: designSystemPreviewScopeRoot(
              req.params.id,
              previewScopes.acquire(req.params.id, workspaceId && workspaceMemberId ? { workspaceId, workspaceMemberId } : null, { holder: previewHolderForRequest(req) }),
            ),
          }
        : packageInfo;
      const detail = { ...summary, body, canMutate, ...(scopedPackageInfo ? { packageInfo: scopedPackageInfo } : {}) };
      res.json({ ...detail, designSystem: detail });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id/preview', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id, true))) return;
      const workspaceId =
        headerValue(req, 'x-od-workspace-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceId
        ?? null;
      const workspaceMemberId =
        headerValue(req, 'x-od-workspace-member-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceMemberId
        ?? null;
      const storage = resolveDesignSystemStorage(req, req.params.id, true);
      const body = await readAvailableDesignSystem(req.params.id, {
        workspaceId,
        workspaceMemberId,
        exactTeam: storage.exactTeam,
      });
      if (body === null) return res.status(404).type('text/plain').send('not found');
      const html = renderDesignSystemPreview(req.params.id, body);
      res.type('text/html').send(html);
    } catch (err) {
      res.status(500).type('text/plain').send(String(err));
    }
  });

  app.get('/api/design-systems/:id/showcase', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id, true))) return;
      const workspaceId =
        headerValue(req, 'x-od-workspace-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceId
        ?? null;
      const workspaceMemberId =
        headerValue(req, 'x-od-workspace-member-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceMemberId
        ?? null;
      const storage = resolveDesignSystemStorage(req, req.params.id, true);
      const packaged = await readAvailableDesignSystemStaticFile(
        req.params.id,
        PACKAGED_SHOWCASE_PATH,
        { workspaceId, workspaceMemberId, exactTeam: storage.exactTeam },
      );
      if (packaged?.contentType.startsWith('text/html')) {
        const workspaceQuery = designSystemNavigationWorkspaceQuery(req);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Last-Modified', packaged.updatedAt);
        return res.type('text/html').send(
          rewriteDesignSystemShowcaseAssetUrls(
            packaged.bytes.toString('utf8'),
            req.params.id,
            path.posix.dirname(PACKAGED_SHOWCASE_PATH),
            workspaceQuery,
          ),
        );
      }
      const body = await readAvailableDesignSystem(req.params.id, {
        workspaceId,
        workspaceMemberId,
        exactTeam: storage.exactTeam,
      });
      if (body === null) return res.status(404).type('text/plain').send('not found');
      const html = renderDesignSystemShowcase(req.params.id, body);
      res.type('text/html').send(html);
    } catch (err) {
      res.status(500).type('text/plain').send(String(err));
    }
  });

  // Path-style twin of `/static?path=`: a preview page served from
  // `/api/design-systems/:id/static/preview/components/core/button.html`
  // resolves its relative `../../../tokens.css` against the same allowlist,
  // which the query form cannot do. Used by the H2 component card.
  // Package HTML is user/team content: sandbox it like a project preview, but
  // keep `base-uri 'self'` because package pages carry their own same-origin
  // <base> (F14h `ds-<id>` project route).
  const designSystemStaticCsp = [
    'sandbox allow-scripts allow-forms',
    "default-src 'self' data: blob:",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'self'",
    "object-src 'none'",
  ].join('; ');
  app.get(/^\/api\/design-systems\/([^/]+)\/static\/(.+)$/u, async (req, res) => {
    try {
      // Express 5 hands regex captures already percent-decoded.
      const params = req.params as unknown as { 0?: string; 1?: string };
      const id = String(params[0] ?? '');
      const requestedPath = String(params[1] ?? '');
      if (!(await authorizeDesignSystemRead(req, res, id, true))) return;
      const workspaceId =
        headerValue(req, 'x-od-workspace-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceId
        ?? null;
      const workspaceMemberId =
        headerValue(req, 'x-od-workspace-member-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceMemberId
        ?? null;
      const storage = resolveDesignSystemStorage(req, id, true);
      const file = await readAvailableDesignSystemStaticFile(
        id,
        requestedPath,
        { workspaceId, workspaceMemberId, exactTeam: storage.exactTeam },
      );
      if (!file) return res.status(404).type('text/plain').send('not found');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Last-Modified', file.updatedAt);
      if (/^text\/html\b/i.test(file.contentType)) {
        res.setHeader('Content-Security-Policy', designSystemStaticCsp);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // Relative assets must resolve inside the package on THIS route, not
        // on whatever `<base>` the package shipped (see `preview-base.ts`).
        const rewritten = rewriteDesignSystemPreviewBase(
          file.bytes.toString('utf8'),
          designSystemStaticBaseHref(id, requestedPath),
        );
        return res.type(file.contentType).send(rewritten);
      }
      res.type(file.contentType).send(file.bytes);
    } catch (err) {
      res.status(500).type('text/plain').send(String(err));
    }
  });

  // H3 — the template pages (样板页) a designer can start a page from.
  // Mirrored by `od ds templates <id>`.
  if (readAvailableDesignSystemTemplatePages) app.get('/api/design-systems/:id/templates', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id, true))) return;
      const workspaceId =
        headerValue(req, 'x-od-workspace-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceId
        ?? null;
      const workspaceMemberId =
        headerValue(req, 'x-od-workspace-member-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceMemberId
        ?? null;
      const storage = resolveDesignSystemStorage(req, req.params.id, true);
      const previewScopes = ctx.designSystemPreviewScopes;
      const listing = await listDesignTemplatePages(
        { listTemplatePages: (id, scope) => readAvailableDesignSystemTemplatePages(id, scope) },
        req.params.id,
        { workspaceId, workspaceMemberId, exactTeam: storage.exactTeam },
        previewScopes
          ? { previewUrlFor: designSystemPreviewUrlFor(previewScopes, req, req.params.id, workspaceId && workspaceMemberId ? { workspaceId, workspaceMemberId } : null) }
          : {},
      );
      if (!listing) return res.status(404).json({ error: 'design system not found' });
      res.setHeader('Cache-Control', 'no-store');
      res.json(listing);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Bearer capability for package pages shown in sandboxed frames / new tabs
  // (no cookie, no headers). The auth middleware admits the path once the
  // scope validates; the route re-checks the HOLDER's current read access the
  // way project previews do, then serves through the scope's workspace.
  if (ctx.designSystemPreviewScopes) {
    const previewScopes = ctx.designSystemPreviewScopes;
    // #39 — renewal. A picker or thumbnail panel left open past the scope's hour
    // used to 404 for good. The host (never a frame: the header cannot be set
    // cross-origin without a preflight this route does not grant) asks for the
    // scope it holds; a live scope is extended, an expired one in its grace is
    // replaced by a fresh scope for the same holder and workspace, and the old
    // one keeps serving until the grace ends.
    app.post('/api/design-systems/:id/preview/:scope/renew', async (req, res) => {
      try {
        const id = String(req.params.id ?? '');
        const scope = String(req.params.scope ?? '');
        if (req.get('x-od-preview-scope-renewal') !== '1') return sendApiError(res, 403, 'FORBIDDEN', 'preview scope renewal requires host authorization');
        if (!/^[A-Za-z0-9_-]{8,128}$/u.test(scope)) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid preview scope');
        const view = previewScopes.describe(id, scope);
        if (!view) return sendApiError(res, 404, 'PREVIEW_SCOPE_NOT_FOUND', 'preview scope not found');
        const principal = requestPrincipal(req as never);
        if (view.holder.kind === 'daemon') return sendApiError(res, 403, 'FORBIDDEN', 'this preview scope belongs to a daemon job and cannot be renewed');
        if (view.holder.kind === 'user' && (principal.kind !== 'user' || principal.hubUserId !== view.holder.hubUserId)) return sendApiError(res, 403, 'FORBIDDEN', 'only the preview holder may renew this scope');
        if (view.holder.kind === 'user') {
          // Renewal extends a capability: the REAL request must still read the
          // package (the F10d selector has rewritten its workspace pair from
          // this principal's own directory), in the very workspace the scope
          // was minted for, and the holder must still be an active member
          // there. A removed member therefore cannot keep a team package open
          // by renewing; the scope runs out with its hour.
          const member = ctx.designSystemPreviewHolderMember ? await ctx.designSystemPreviewHolderMember(view.holder, view.workspace) : 'allowed';
          if (member === 'unavailable') return sendApiError(res, 503, 'UPSTREAM_UNAVAILABLE', 'workspace directory unavailable; try again');
          if (member === 'denied') return sendApiError(res, 403, 'FORBIDDEN', 'the preview holder no longer has this workspace membership');
          if (!(await authorizeDesignSystemRead(req, res, id, false))) return;
          const current = workspaceResourceContextFromRequest(req);
          const same = view.workspace
            ? current !== null && current !== 'missing' && current.workspaceId === view.workspace.workspaceId && current.workspaceMemberId === view.workspace.workspaceMemberId
            : current === null;
          if (!same) return sendApiError(res, 403, 'FORBIDDEN', 'the preview holder no longer has this workspace membership');
        } else {
          // `local` (single-user semantics; a `tool` principal — the run's own
          // `od` subprocess — may renew it too, as on the project route): the
          // scope's persisted pair stands in for headers a tool never sends.
          if (principal.kind === 'user') return sendApiError(res, 403, 'FORBIDDEN', 'only the preview holder may renew this scope');
          const authorityRequest = {
            principal,
            method: 'GET',
            query: { ...req.query, ...(view.workspace ? { workspaceId: view.workspace.workspaceId, workspaceMemberId: view.workspace.workspaceMemberId } : {}) },
            get: (name: string) => {
              const normalized = name.toLowerCase();
              if (normalized === 'x-od-workspace-id') return view.workspace?.workspaceId;
              if (normalized === 'x-od-workspace-member-id') return view.workspace?.workspaceMemberId;
              return req.get(name);
            },
            daemonVouched: true,
          };
          if (!(await authorizeDesignSystemRead(authorityRequest as never, res, id, true))) return;
        }
        let expiresAt = previewScopes.renew(id, scope);
        let next = scope;
        if (expiresAt === undefined) {
          // Expired but within the grace: hand out a replacement for the same holder; the old one serves on.
          next = previewScopes.acquire(id, view.workspace, { holder: view.holder, ...(view.actor ? { actor: view.actor } : {}) });
          expiresAt = previewScopes.expiresAt(id, next);
          if (expiresAt === undefined) return sendApiError(res, 404, 'PREVIEW_SCOPE_NOT_FOUND', 'preview scope not found');
        } else {
          previewScopes.noteHolderVerified(id, scope);
        }
        /** @type {import('@open-design/contracts').DesignSystemPreviewScopeRenewResponse} */
        const body = { scope: next, expiresAt, replaced: next !== scope };
        res.setHeader('Cache-Control', 'no-store');
        res.json(body);
      } catch (err) {
        sendApiError(res, 400, 'BAD_REQUEST', String(err));
      }
    });
    // #72 — a fresh scope for a host whose scope the daemon no longer knows
    // (a restart forgets every in-memory scope, and renewal then answers 404).
    // The same mint the detail and listing routes do, for this request's holder
    // and workspace pair; host-only for the same reason renewal is.
    app.post('/api/design-systems/:id/preview-scope', async (req, res) => {
      try {
        const id = String(req.params.id ?? '');
        if (req.get('x-od-preview-scope-renewal') !== '1') return sendApiError(res, 403, 'FORBIDDEN', 'preview scope minting requires host authorization');
        if (!(await authorizeDesignSystemRead(req, res, id, false))) return;
        const workspaceId = headerValue(req, 'x-od-workspace-id') ?? null;
        const workspaceMemberId = headerValue(req, 'x-od-workspace-member-id') ?? null;
        const scope = previewScopes.acquire(id, workspaceId && workspaceMemberId ? { workspaceId, workspaceMemberId } : null, { holder: previewHolderForRequest(req) });
        const expiresAt = previewScopes.expiresAt(id, scope);
        if (expiresAt === undefined) return sendApiError(res, 404, 'PREVIEW_SCOPE_NOT_FOUND', 'preview scope not found');
        /** @type {import('@open-design/contracts').DesignSystemPreviewScopeRenewResponse} */
        const body = { scope, expiresAt, replaced: true };
        res.setHeader('Cache-Control', 'no-store');
        res.json(body);
      } catch (err) {
        sendApiError(res, 400, 'BAD_REQUEST', String(err));
      }
    });
    app.get(/^\/api\/design-systems\/([^/]+)\/preview\/([^/]+)\/(.+)$/u, async (req, res) => {
      try {
        const params = req.params as unknown as { 0?: string; 1?: string; 2?: string };
        const id = String(params[0] ?? '');
        const scope = String(params[1] ?? '');
        const requestedPath = String(params[2] ?? '');
        const view = previewScopes.describe(id, scope);
        if (!view) return res.status(404).type('text/plain').send('not found');
        const { holder, workspace } = view;
        if (holder.kind === 'user') {
          if (view.holderVerifiedUntil <= Date.now()) {
            // #39: the holder must still be an active member of the scope's workspace (their directory says), not just hold a pair that once worked.
            const member = ctx.designSystemPreviewHolderMember ? await ctx.designSystemPreviewHolderMember(holder, workspace) : 'allowed';
            if (member === 'denied') {
              previewScopes.revoke(scope);
              return res.status(403).type('text/plain').send('forbidden');
            }
            if (member === 'unavailable') return res.status(503).type('text/plain').send('workspace directory unavailable');
            const synthetic = {
              principal: holder.principal,
              method: 'GET',
              query: workspace ? { workspaceId: workspace.workspaceId, workspaceMemberId: workspace.workspaceMemberId } : {},
              daemonVouched: true,
              get: (name: string) => {
                const normalized = name.toLowerCase();
                if (normalized === 'x-od-workspace-id') return workspace?.workspaceId;
                if (normalized === 'x-od-workspace-member-id') return workspace?.workspaceMemberId;
                return undefined;
              },
            };
            const allowed = await runWithPrincipal(holder.principal, () => authorizeDesignSystemRead(synthetic, res, id, true));
            if (!allowed) {
              previewScopes.revoke(scope);
              return;
            }
            previewScopes.noteHolderVerified(id, scope);
          }
        } else if (!(await authorizeDesignSystemRead(req, res, id, true))) {
          return;
        }
        const file = await readAvailableDesignSystemStaticFile(
          id,
          requestedPath,
          { workspaceId: workspace?.workspaceId ?? null, workspaceMemberId: workspace?.workspaceMemberId ?? null },
        );
        if (!file) return res.status(404).type('text/plain').send('not found');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Last-Modified', file.updatedAt);
        if (/^text\/html\b/i.test(file.contentType)) {
          res.setHeader('Content-Security-Policy', designSystemStaticCsp);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          const dir = requestedPath.split('/').slice(0, -1).map(encodeURIComponent).join('/');
          const base = `${designSystemPreviewScopeRoot(id, scope)}${dir ? `${dir}/` : ''}`;
          return res.type(file.contentType).send(rewriteDesignSystemPreviewBase(file.bytes.toString('utf8'), base));
        }
        res.type(file.contentType).send(file.bytes);
      } catch (err) {
        res.status(500).type('text/plain').send(String(err));
      }
    });
  }

  app.get('/api/design-systems/:id/static', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id, true))) return;
      const workspaceId =
        headerValue(req, 'x-od-workspace-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceId
        ?? null;
      const workspaceMemberId =
        headerValue(req, 'x-od-workspace-member-id')
        ?? designSystemNavigationWorkspaceQuery(req)?.workspaceMemberId
        ?? null;
      const storage = resolveDesignSystemStorage(req, req.params.id, true);
      const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
      const file = await readAvailableDesignSystemStaticFile(
        req.params.id,
        requestedPath,
        { workspaceId, workspaceMemberId, exactTeam: storage.exactTeam },
      );
      if (!file) return res.status(404).type('text/plain').send('not found');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Last-Modified', file.updatedAt);
      res.type(file.contentType).send(file.bytes);
    } catch (err) {
      res.status(500).type('text/plain').send(String(err));
    }
  });

  app.post('/api/design-systems/:id/workspace', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemMutation(req, res, req.params.id))) return;
      const workspaceId = headerValue(req, 'x-od-workspace-id');
      const workspaceMemberId = headerValue(req, 'x-od-workspace-member-id');
      const storage = resolveDesignSystemStorage(req, req.params.id);
      // The requester's clone is the only listing a GitLab-backed backing project has (F14h).
      const actor = ctx.gitlabCreate?.()?.actorForRequest(req) ?? null;
      const workspace = await ensureUserDesignSystemWorkspaceProject(
        db,
        req.params.id,
        workspaceId || workspaceMemberId
          ? { workspaceId, workspaceMemberId, exactTeam: storage.exactTeam, actor }
          : { actor },
      );
      if (!workspace) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.status(201).json(workspace);
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id/files', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id))) return;
      const storage = resolveDesignSystemStorage(req, req.params.id);
      const files = await listUserDesignSystemFiles(storage.root, req.params.id);
      if (!files) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.json({ files });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id/file', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id, true))) return;
      const storage = resolveDesignSystemStorage(req, req.params.id, true);
      const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
      const file = await readUserDesignSystemFile(
        storage.root,
        req.params.id,
        requestedPath,
      );
      if (!file) return res.status(404).json({ error: 'design system file not found' });
      res.json({ file });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Streams a .zip of the whole user design system directory plus a generated
  // SKILLS.md usage guide, so the "Download brand" action (and `od
  // design-systems download`) hand the recipient a self-contained, shareable
  // brand package. Only user systems have an editable dir; presets resolve to
  // null and surface as 404.
  app.get('/api/design-systems/:id/archive', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemRead(req, res, req.params.id, true))) return;
      const storage = resolveDesignSystemStorage(req, req.params.id, true);
      const archive = await buildUserDesignSystemArchive(storage.root, req.params.id);
      if (!archive) {
        return res.status(404).json({ error: 'downloadable design system not found' });
      }
      const fileSlug = sanitizeArchiveFilename(archive.baseName) || 'design-system';
      const filename = `${fileSlug}.zip`;
      // RFC 5987: ASCII `filename=` fallback plus UTF-8 `filename*=` so brand
      // names with non-ASCII characters (CJK, accents) download without mojibake.
      const asciiFallback =
        filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '_') || 'design-system.zip';
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );
      res.send(archive.buffer);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  /**
   * Applies a design-system edit (`PATCH /api/design-systems/:id`) for this
   * request: authorization, then either the GitLab editor (the change lands on
   * the requester's own line in their clone; the catalogue follows the
   * committed content) or a direct catalogue write. Resolves to the updated
   * summary, `null` when the design system is missing, or `'responded'` when
   * an error has already been written to `res`.
   */
  async function updateDesignSystemForRequest(
    req: any,
    res: Response,
    id: string,
    input: UserDesignSystemInput,
  ): Promise<DesignSystemSummary | null | 'responded'> {
    try {
      if (!(await authorizeDesignSystemMutation(req, res, id))) return 'responded';
      const storage = resolveDesignSystemStorage(req, id);
      if (!(await canMutateUserDesignSystem(storage.root, id, req))) {
        res.status(403).json({ error: 'WORKSPACE_RESOURCE_MANAGE_DENIED' });
        return 'responded';
      }
      const editor = await ctx.gitlabCatalogueEditor?.(req, id) ?? null;
      const saved: { summary: DesignSystemSummary | null } = { summary: null };
      if (editor) {
        const renaming = input.title !== undefined && input.body === undefined;
        await editor.apply({
          title: renaming ? 'rename design system' : 'edit design system',
          plan: async () => (await planGitLabDesignSystemUpdate(editor.root, id, input)) ?? [],
          afterCommit: async (outcome) => {
            // The catalogue shows what was committed: the clone's DESIGN.md
            // (with the agent's newer text), never the catalogue's older copy.
            const committed = outcome.files.get('DESIGN.md');
            saved.summary = await updateUserDesignSystem(
              editor.root,
              id,
              committed ? { ...input, body: committed.toString('utf8') } : input,
            );
          },
        });
        if (saved.summary && input.title !== undefined) editor.renamed(saved.summary.title);
      } else {
        saved.summary = await updateUserDesignSystem(storage.root, id, input);
      }
      return saved.summary;
    } catch (err) {
      if (sendCodedDesignSystemError(res, err)) return 'responded';
      if (sendWorkspaceScopeError(res, err)) return 'responded';
      throw err;
    }
  }

  /**
   * The rename of a design system that lives in GitLab, reached from a
   * project rename of its hidden `ds-<id>` workspace project
   * (`PATCH /api/projects/:id { name }`). It takes exactly the path of
   * `PATCH /api/design-systems/:id { title }` so the new name is committed in
   * GitLab, not only written to the catalogue. `'not-gitlab'` leaves a
   * catalogue-only design system to the caller's existing write-through.
   */
  async function renameGitLabDesignSystemForRequest(
    req: any,
    res: Response,
    id: string,
    title: string,
  ): Promise<'renamed' | 'not-found' | 'not-gitlab' | 'responded'> {
    if (!ctx.isGitLabDesignSystem?.(id)) return 'not-gitlab';
    const updated = await updateDesignSystemForRequest(req, res, id, { title });
    if (updated === 'responded') return 'responded';
    return updated ? 'renamed' : 'not-found';
  }

  app.patch('/api/design-systems/:id', async (req, res) => {
    try {
      const input = (req.body || {}) as UserDesignSystemInput;
      const updated = await updateDesignSystemForRequest(req, res, req.params.id, input);
      if (updated === 'responded') return;
      if (!updated) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.json({ ...updated as object, designSystem: updated });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  // Asset sync (spec 04 §9.3, recvqb1t4FrckM): a signal-only endpoint — the
  // browser never uploads file bytes here. The daemon locates the design
  // system's workspace project itself (same lookup
  // `ensureUserDesignSystemWorkspaceProject` uses) and copies real files
  // under that project's `assets/` directory into the canonical design
  // system directory, entirely on the daemon side of the data-directory
  // boundary. Gated the same way as PATCH/DELETE: a locked workspace or a
  // caller who cannot manage the (possibly team-synced) design system may
  // not trigger a write to canonical.
  app.post('/api/design-systems/:id/sync-assets', async (req, res) => {
    try {
      if (!(await authorizeDesignSystemMutation(req, res, req.params.id))) return;
      const storage = resolveDesignSystemStorage(req, req.params.id);
      if (!(await canMutateUserDesignSystem(storage.root, req.params.id, req))) {
        return res.status(403).json({ error: 'WORKSPACE_RESOURCE_MANAGE_DENIED' });
      }
      // A design system in GitLab is edited in the requester's clone, where
      // uploaded assets are recorded on their own line; the catalogue receives
      // them only through a refresh from the team version.
      if (ctx.isGitLabDesignSystem?.(req.params.id)) return res.json({ synced: [] });
      const workspaceId = headerValue(req, 'x-od-workspace-id');
      const workspaceMemberId = headerValue(req, 'x-od-workspace-member-id');
      const outcome = await syncUserDesignSystemAssetsFromWorkspace(
        db,
        req.params.id,
        workspaceId || workspaceMemberId
          ? { workspaceId, workspaceMemberId, exactTeam: storage.exactTeam }
          : undefined,
      );
      if (!outcome.ok) {
        if (outcome.reason === 'not-found') {
          return res.status(404).json({ error: 'editable design system not found' });
        }
        // No workspace project to sync from yet — a benign no-op, not an
        // error; the trigger sites call this speculatively on every asset
        // write and run-end.
        return res.json({ synced: [] });
      }
      res.json({ synced: outcome.synced });
    } catch (err) {
      if (sendWorkspaceScopeError(res, err)) return;
      res.status(500).json({ error: String(err) });
    }
  });

  async function deleteDesignSystemForRequest(
    req: Request,
    res: Response,
    id: string,
    options: { beforeDelete?: () => Promise<boolean> } = {},
  ): Promise<boolean> {
    try {
      if (!(await authorizeDesignSystemMutation(req, res, id))) return false;
      const storage = resolveDesignSystemStorage(req, id);
      if (!(await canMutateUserDesignSystem(storage.root, id, req))) {
        res.status(403).json({ error: 'WORKSPACE_RESOURCE_MANAGE_DENIED' });
        return false;
      }
      await ctx.authorizeDesignSystemDelete?.(req, id);
      if (options.beforeDelete && !(await options.beforeDelete())) return false;
      // spec 04 §11: drop the hub-side share BEFORE the local delete, so a
      // sharer deleting their OWN design system does not leave the hub index
      // pointing at a canonical directory that is about to stop existing —
      // otherwise `syncSharedTeamDesignSystem` (server.ts) keeps re-stamping
      // `markTeamSynced()` onto every teammate's already-synced local copy
      // forever, because the hub still reports the resource as shared. A
      // thrown error here (e.g. the caller cannot actually manage the share)
      // aborts before `deleteUserDesignSystem` runs, matching "unshare must
      // succeed before the local delete proceeds".
      await unshareTeamDesignSystemIfShared(id, req);
      const bareId = id.startsWith('user:') ? id.slice(5) : null;
      const deletedGitLab = bareId ? await deleteDesignSystemGitLabBinding(
        { db, userDesignSystemsRoot: USER_DESIGN_SYSTEMS_DIR }, bareId, storage.bindingResourceId,
      ) : false;
      const ok = deletedGitLab || await deleteUserDesignSystem(storage.root, id);
      if (!ok) {
        res.status(404).json({ error: 'editable design system not found' });
        return false;
      }
      // Envelope cleanup (spec 9.2): drop the `workspace_resources` binding
      // row too, mirroring skill's DELETE route (routes/static-resource.ts)
      // and plugin uninstall (plugins/installer.ts) — the generic table has
      // no ON DELETE CASCADE, so skipping this leaves an orphan row pointing
      // at a design system that no longer exists on disk.
      deleteWorkspaceResourceByResourceId(db, 'design_system', storage.bindingResourceId);
      return true;
    } catch (err) {
      if (sendCodedDesignSystemError(res, err)) return false;
      if (sendWorkspaceScopeError(res, err)) return false;
      res.status(500).json({ error: String(err) });
      return false;
    }
  }

  app.delete('/api/design-systems/:id', async (req, res) => {
    if (!(await deleteDesignSystemForRequest(req, res, req.params.id))) return;
    res.status(204).end();
  });

  app.get('/api/craft', async (_req, res) => {
    try {
      let entries;
      try {
        entries = await fsp.readdir(CRAFT_DIR, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return res.json({ craft: [] });
        }
        throw err;
      }
      const out = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const slug = entry.name.replace(/\.md$/, '');
        try {
          const fullPath = `${CRAFT_DIR}/${entry.name}`;
          const text = await fsp.readFile(fullPath, 'utf8');
          const heading = text.split('\n').find((line) => line.startsWith('# '));
          out.push({
            id: slug,
            label: heading ? heading.replace(/^#+\s*/, '').trim() : slug,
            bytes: Buffer.byteLength(text, 'utf8'),
          });
        } catch {
          // Skip unreadable files; surface what we can.
        }
      }
      res.json({ craft: out });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.get('/api/craft/:id', async (req, res) => {
    try {
      const slug = req.params.id;
      if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
        return res.status(400).json({ error: 'invalid craft id' });
      }
      try {
        const text = await fsp.readFile(`${CRAFT_DIR}/${slug}.md`, 'utf8');
        res.json({ id: slug, body: text });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return res.status(404).json({ error: 'craft section not found' });
        }
        throw err;
      }
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  return { authorizeDesignSystemRead, authorizeDesignSystemMutation, deleteDesignSystemForRequest, renameGitLabDesignSystemForRequest };
}

export function rewriteDesignSystemShowcaseAssetUrls(
  html: string,
  designSystemId: string,
  baseDir: string,
  workspaceQuery?: { workspaceId: string; workspaceMemberId: string } | null,
): string {
  if (!html) return html;
  return html
    .replace(/\b(src|href)=(["'])([^"']+)\2/gi, (match, attr: string, quote: string, raw: string) => {
      const rewritten = rewriteDesignSystemShowcaseAssetUrl(
        raw,
        designSystemId,
        baseDir,
        workspaceQuery,
      );
      return rewritten === raw ? match : `${attr}=${quote}${rewritten}${quote}`;
    })
    .replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (match, quote: string, raw: string) => {
      const rewritten = rewriteDesignSystemShowcaseAssetUrl(
        raw,
        designSystemId,
        baseDir,
        workspaceQuery,
      );
      return rewritten === raw ? match : `url(${quote}${rewritten}${quote})`;
    });
}

function rewriteDesignSystemShowcaseAssetUrl(
  rawUrl: string,
  designSystemId: string,
  baseDir: string,
  workspaceQuery?: { workspaceId: string; workspaceMemberId: string } | null,
): string {
  const value = rawUrl.trim();
  if (
    value.length === 0
    || value.startsWith('#')
    || value.startsWith('/')
    || /^[a-z][a-z0-9+.-]*:/i.test(value)
  ) {
    return rawUrl;
  }

  const match = /^([^?#]+)([?#].*)?$/.exec(value);
  if (!match) return rawUrl;
  const [, rawPath, suffix = ''] = match;
  if (!rawPath) return rawUrl;
  const relativePath = path.posix.normalize(path.posix.join(baseDir, rawPath));
  if (
    relativePath === '.'
    || relativePath.startsWith('../')
    || path.posix.isAbsolute(relativePath)
  ) {
    return rawUrl;
  }

  const staticUrl =
    `/api/design-systems/${encodeURIComponent(designSystemId)}/static`
    + `?path=${encodeURIComponent(relativePath)}`
    + (workspaceQuery
      ? `&workspaceId=${encodeURIComponent(workspaceQuery.workspaceId)}`
        + `&workspaceMemberId=${encodeURIComponent(workspaceQuery.workspaceMemberId)}`
      : '');
  if (suffix.startsWith('?')) return `${staticUrl}&${suffix.slice(1)}`;
  return `${staticUrl}${suffix}`;
}

function designSystemNavigationWorkspaceQuery(
  req: any,
): { workspaceId: string; workspaceMemberId: string } | null {
  const workspaceId =
    typeof req.query?.workspaceId === 'string' ? req.query.workspaceId.trim() : '';
  const workspaceMemberId =
    typeof req.query?.workspaceMemberId === 'string'
      ? req.query.workspaceMemberId.trim()
      : '';
  return workspaceId && workspaceMemberId
    ? { workspaceId, workspaceMemberId }
    : null;
}
