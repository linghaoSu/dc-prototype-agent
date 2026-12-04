import type { Response } from 'express';
import {
  requestWithWorkspaceNavigationScope,
  workspaceResourceContextFromRequest,
  type ResolveWorkspaceResourceReadAuthority,
  type VerifyWorkspaceRequestAuthority,
  type WorkspaceResourceAccessInput,
  type WorkspaceResourceMutationCapability,
} from './workspace-resource-mutation.js';
import { projectMutationScope } from './gitlab-own-line-authority.js';

export type AuthorizeProjectRequestOptions =
  | {
      mode: 'read';
      /** EventSource, iframe, and direct asset navigation cannot set headers. */
      allowNavigationQuery?: boolean;
    }
  | {
      mode: 'write';
      capability: WorkspaceResourceMutationCapability;
      /**
       * The caller's GitLab Group access level the daemon itself just read
       * fresh from the Native Hub directory for the project's bound workspace.
       * A Group member holds at least that level on every repository of the
       * Group, so it is a sound lower bound for the own-line Developer floor
       * when the request carries no actor that can lease a GitLab token (a
       * control-key bearer: `od run cancel`). Never read from a request.
       */
      verifiedGitLabAccessLevel?: number;
    };

export type AuthorizeProjectRequest = (
  req: any,
  res: Response,
  projectId: string,
  options: AuthorizeProjectRequestOptions,
) => Promise<boolean>;

export type AuthorizedProjectToolRequest = {
  readonly workspace: {
    readonly workspaceId: string;
    readonly workspaceMemberId: string;
  } | null;
};

export type AuthorizeProjectToolRequest = (
  res: Response,
  projectId: string,
  options: AuthorizeProjectRequestOptions,
) => Promise<AuthorizedProjectToolRequest | null>;

export async function enforceLocalProjectDataPlaneRequest(input: {
  req: any;
  projectId: string;
  options: AuthorizeProjectRequestOptions;
  db: unknown;
  getWorkspaceProject: (
    db: unknown,
    workspaceId: string,
    projectId: string,
  ) => WorkspaceResourceAccessInput | null | undefined;
  getWorkspaceProjectByProjectId: (
    db: unknown,
    projectId: string,
  ) => WorkspaceResourceAccessInput | null | undefined;
  onDenied?: (
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) => unknown;
  /**
   * F10d I-F: on a multi-user daemon a project with no `workspace_projects`
   * row belongs to nobody. Reads answer 404, mutations 403. Single-user passes
   * `undefined` and keeps the legacy "unbound is allowed" path byte-for-byte.
   */
  denyUnboundProjects?: boolean;
  /**
   * F14e K1/§5.2: a GitLab-backed project has one work line per member, each
   * write landing in the requester's own clone (`resolveProjectDir({ actor })`,
   * F14c I6), so the single-writer rule of a CAS team share does not apply —
   * every active member of the bound workspace may write their own line;
   * project-level capabilities stay creator-only (`projectMutationScope`), and
   * the GitLab Developer floor plus the ref grammar (`GITLAB_BRANCH_NOT_OWNED`)
   * narrow the rest.
   * Reads keep the same visibility rules as before.
   */
  isPerMemberWriteProject?: (db: unknown, projectId: string) => boolean;
}): Promise<boolean> {
  const {
    req,
    projectId,
    options,
    db,
    getWorkspaceProject,
    getWorkspaceProjectByProjectId,
    onDenied,
    denyUnboundProjects,
    isPerMemberWriteProject,
  } = input;
  const deny = (
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ): false => {
    onDenied?.(status, code, message, details);
    return false;
  };
  const persisted = getWorkspaceProjectByProjectId(db, projectId);
  if (!persisted?.workspaceId) {
    if (denyUnboundProjects === true) {
      return options.mode === 'read'
        ? deny(404, 'PROJECT_NOT_FOUND', 'project not found')
        : deny(
            403,
            'WORKSPACE_PROJECT_PERMISSION_DENIED',
            `workspace project ${options.mode} is not allowed`,
          );
    }
    return true;
  }

  const scopedRequest = options.mode === 'read' && options.allowNavigationQuery
    ? requestWithWorkspaceNavigationScope(req)
    : req;
  if (scopedRequest === 'conflict') {
    return deny(
      400,
      'WORKSPACE_CONTEXT_CONFLICT',
      'workspace header and navigation scope must match',
    );
  }
  const claimed = workspaceResourceContextFromRequest(scopedRequest);
  if (claimed === 'missing') {
    return deny(
      400,
      'WORKSPACE_CONTEXT_INCOMPLETE',
      'both workspace and member identity are required',
    );
  }
  // F10d I-C: on a multi-user daemon only a USER principal's pair was written
  // by the selector middleware from its directory row. A service token's
  // headers were verified by nobody, so its claim on a bound project is
  // refused. The daemon-synthesized request from `authorizeProjectToolRequest`
  // (server.ts) reads the pair from the persisted binding itself and carries
  // `daemonVouched: true`; headerless OD_TOOL_TOKEN children keep working.
  if (
    denyUnboundProjects === true
    && claimed
    && (req as { principal?: { kind?: string } })?.principal?.kind !== 'user'
    && (req as { daemonVouched?: boolean })?.daemonVouched !== true
  ) {
    return options.mode === 'read'
      ? deny(404, 'PROJECT_NOT_FOUND', 'project not found')
      : deny(
          403,
          'WORKSPACE_PROJECT_PERMISSION_DENIED',
          `workspace project ${options.mode} is not allowed`,
        );
  }
  if (claimed && claimed.workspaceId !== persisted.workspaceId) {
    return deny(
      403,
      'WORKSPACE_PROJECT_PERMISSION_DENIED',
      `workspace project ${options.mode} is not allowed`,
    );
  }

  const row = getWorkspaceProject(db, persisted.workspaceId, projectId);
  if (!row || row.resourceState === 'deleted') {
    return deny(
      403,
      'WORKSPACE_PROJECT_PERMISSION_DENIED',
      `workspace project ${options.mode} is not allowed`,
    );
  }
  if (options.mode === 'read') {
    if (
      claimed
      && row.visibility === 'personal'
      && row.createdByWorkspaceMemberId
      && row.createdByWorkspaceMemberId !== claimed.workspaceMemberId
    ) {
      return deny(
        403,
        'WORKSPACE_PROJECT_PERMISSION_DENIED',
        'workspace project read is not allowed',
      );
    }
    return true;
  }
  if (row.resourceState === 'frozen') {
    return deny(
      403,
      'WORKSPACE_LOCKED',
      'workspace project mutation is not allowed',
    );
  }
  if (options.capability === 'comment' && row.visibility === 'team') return true;
  // F10d: on a multi-user daemon a headerless mutation of a BOUND project can
  // only come from a principal with no workspace at all (service token) — the
  // selector middleware always injects a user's personal pair. Nobody without
  // a workspace may write somebody's project.
  if (!claimed && denyUnboundProjects === true) {
    return deny(
      403,
      'WORKSPACE_PROJECT_PERMISSION_DENIED',
      `workspace project ${options.mode} is not allowed`,
    );
  }
  if (!claimed && row.visibility === 'team') {
    return deny(
      400,
      'WORKSPACE_CONTEXT_REQUIRED',
      'workspace context is required',
    );
  }

  // F14e / 2026-10-29: a GitLab-backed team project is written per member
  // (own clone, own line); a claimed, verified member of the bound workspace
  // passes here for OWN-LINE capabilities only. Project-level capabilities
  // (rename/metadata, delete, duplicate) fall through to the creator rule
  // below — see `projectMutationScope`. GitLab's Developer floor is enforced
  // after this durable gate by the repository authority (server.ts).
  if (
    row.visibility === 'team'
    && claimed
    && projectMutationScope(options.capability) === 'own-line'
    && isPerMemberWriteProject?.(db, projectId)
  ) return true;
  // A Team project is single-writer. Pulled member mirrors deliberately persist
  // a null creator, so null means "no local writer", not "unattributed local
  // project". Keep those mirrors read-only from the durable row even when the Hub
  // is unavailable; only an exact persisted creator/member match may write.
  if (
    row.visibility === 'team'
    && row.createdByWorkspaceMemberId !== claimed?.workspaceMemberId
  ) {
    return deny(
      403,
      'WORKSPACE_PROJECT_PERMISSION_DENIED',
      'workspace project mutation is not allowed',
    );
  }

  // An explicit browser/tool identity must still match the persisted creator
  // for attributed Personal projects. Headerless Personal projects retain CLI
  // compatibility.
  if (
    claimed
    && row.createdByWorkspaceMemberId
    && row.createdByWorkspaceMemberId !== claimed.workspaceMemberId
  ) {
    return deny(
      403,
      'WORKSPACE_PROJECT_PERMISSION_DENIED',
      'workspace project mutation is not allowed',
    );
  }
  return true;
}

/**
 * Build the one project data-plane authority gate used by route modules.
 *
 * Persisted project binding is the local namespace and creator witness. Local
 * project data-plane requests never synchronously depend on Hub membership
 * availability; cloud share and sync boundaries perform their own fresh
 * authorization. Unbound pre-Workspace local projects retain legacy behavior.
 */
export function createAuthorizeProjectRequest(deps: {
  db: unknown;
  getWorkspaceProject: (
    db: unknown,
    workspaceId: string,
    projectId: string,
  ) => WorkspaceResourceAccessInput | null | undefined;
  getWorkspaceProjectByProjectId: (
    db: unknown,
    projectId: string,
  ) => WorkspaceResourceAccessInput | null | undefined;
  /** @deprecated Retained as an ignored compatibility seam for route fixtures. */
  verifyWorkspaceReadAuthority?: VerifyWorkspaceRequestAuthority;
  /** @deprecated Retained as an ignored compatibility seam for route fixtures. */
  resolveWorkspaceReadAuthority?: ResolveWorkspaceResourceReadAuthority;
  /** @deprecated Local project data-plane requests never call this verifier. */
  verifyWorkspaceRequestAuthority?: VerifyWorkspaceRequestAuthority;
  /**
   * Durable local quarantine witness for a pulled mirror whose authoritative
   * Team catalog row disappeared. Kept outside the generic workspace binding
   * shape because it lives on project metadata for restart-safe recovery.
   */
  isProjectRevoked?: (db: unknown, projectId: string) => boolean;
  /** F10d: legacy unbound projects are nobody's on a multi-user daemon. */
  denyUnboundProjects?: boolean;
  /** F14e: GitLab-backed projects are written per member (see `enforceLocalProjectDataPlaneRequest`). */
  isPerMemberWriteProject?: (db: unknown, projectId: string) => boolean;
  /** R3a provider authority after the durable workspace gate, before cached data. */
  authorizeRepositoryRequest?: AuthorizeProjectRequest;
  sendApiError: (
    res: Response,
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) => unknown;
}): AuthorizeProjectRequest {
  const {
    db,
    getWorkspaceProject,
    getWorkspaceProjectByProjectId,
    isProjectRevoked,
    denyUnboundProjects,
    isPerMemberWriteProject,
    sendApiError,
  } = deps;
  return async (req, res, projectId, options) => {
    if (isProjectRevoked?.(db, projectId)) {
      sendApiError(
        res,
        options.mode === 'read' ? 404 : 403,
        options.mode === 'read'
          ? 'PROJECT_NOT_FOUND'
          : 'WORKSPACE_PROJECT_PERMISSION_DENIED',
        options.mode === 'read'
          ? 'project not found'
          : 'workspace project mutation is not allowed',
      );
      return false;
    }
    const allowed = await enforceLocalProjectDataPlaneRequest({
      req,
      projectId,
      options,
      db,
      getWorkspaceProject,
      getWorkspaceProjectByProjectId,
      ...(denyUnboundProjects === undefined ? {} : { denyUnboundProjects }),
      ...(isPerMemberWriteProject ? { isPerMemberWriteProject } : {}),
      onDenied: (status, code, message, details) => details === undefined
        ? sendApiError(res, status, code, message)
        : sendApiError(res, status, code, message, details),
    });
    if (!allowed) return false;
    return deps.authorizeRepositoryRequest ? deps.authorizeRepositoryRequest(req, res, projectId, options) : true;
  };
}
