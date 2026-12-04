/**
 * F14b §6 — workspace publishing policy + eligible-groups passthrough.
 *
 *   GET /api/workspaces/:workspaceId/settings   hub GET /workspaces/:id/settings (verbatim pick)
 *   PUT /api/workspaces/:workspaceId/settings   hub PUT /workspaces/:id/settings (revision CAS)
 *   GET /api/gitlab/groups                      hub GET /me/gitlab/groups
 *
 * Gates (B11): every route needs a user principal (`userPrincipalOr403`) and a
 * multi-user daemon (`404 NOT_AVAILABLE_IN_LOCAL_MODE`). GET settings has NO
 * scope gate. GET, PUT and groups run behind `requireGitLabScope` (428 with
 * `reconsentPath`) so an insufficient grant always enters the current
 * reconnect flow. Hub failures map through
 * `mapHubFailure` plus the three F14b codes; a hub 401 kills the credential
 * that produced it (F12a I7) through `onHubUnauthorized`. No token, key or
 * hub body is ever echoed: explicit field picks only.
 */
import type { Express, Request, Response } from 'express';
import { HUB_WORKSPACE_ID_PATTERN, type GitLabGroupItem, type GitLabGroupsResponse, type HubErrorDetails, type WorkspaceCreateResponse, type WorkspaceSettingsPutResponse, type WorkspaceSettingsResponse } from '@open-design/contracts';
import { GITLAB_GROUPS_PATH, isWorkspaceMergePolicy, normalizeGitLabProjectCreationLevel, WORKSPACE_CREATE_PATH, WORKSPACE_SETTINGS_ROUTE } from '@open-design/contracts';

import { createRequireGitLabScope, onHubUnauthorized, userPrincipalOr403, type GitLabScopeDeps } from '../auth/gitlab-scope.js';
import type { HubGitLabGroupsQuery, HubHttpResult } from '../auth/hub-client.js';
import { sendApiError } from '../http/api-errors.js';
import { mapHubFailure, type MappedHubFailure } from './user-settings.js';

/** The hub's `WORKSPACE_ID_PATTERN`, via contracts (`u<id>` / `g<id>` and dev-seed ids); anything else never reaches the hub. */
const WORKSPACE_ID_PATTERN = HUB_WORKSPACE_ID_PATTERN;

function hubBody(result: HubHttpResult): Record<string, unknown> | null {
  if (result.status === 0) return null;
  const body = (result as { body: unknown }).body;
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * F14b additions to `mapHubFailure`, applied first: the hub's typed 409/403
 * answers on the settings routes become the three F14b codes; everything else
 * falls through to the shared table.
 */
export function mapWorkspaceSettingsFailure(result: HubHttpResult, surface: 'get' | 'put' | 'groups' | 'create'): MappedHubFailure {
  const body = hubBody(result);
  const hubError = typeof body?.error === 'string' ? body.error : undefined;
  const base: HubErrorDetails = { hubStatus: result.status, ...(hubError ? { hubError } : {}) };
  if (result.status === 409 && hubError === 'personal_workspace_fixed_policy') {
    return { status: 409, code: 'WORKSPACE_PERSONAL_FIXED_POLICY', message: 'a personal workspace always publishes directly', details: base };
  }
  if (result.status === 409 && hubError === 'resource_version_conflict') {
    const revision = typeof body?.revision === 'number' && Number.isSafeInteger(body.revision) ? body.revision : undefined;
    return { status: 409, code: 'WORKSPACE_SETTINGS_CONFLICT', message: 'someone else changed this setting; review and save again', details: { ...base, ...(revision !== undefined ? { revision } : {}) } };
  }
  if (result.status === 403 && hubError === 'workspace_forbidden') {
    return surface === 'put'
      ? { status: 403, code: 'WORKSPACE_MANAGE_REQUIRED', message: 'only a workspace owner or admin can change this setting', details: base }
      : { status: 403, code: 'WORKSPACE_ACCESS_DENIED', message: 'not a member of this workspace', details: base };
  }
  if (result.status === 400 && hubError && /^invalid_/.test(hubError)) {
    return { status: 400, code: 'VALIDATION_FAILED', message: `hub rejected the request: ${hubError}`, details: base };
  }
  if (result.status === 404 && hubError === 'workspace_not_found') {
    return { status: 404, code: 'NOT_FOUND', message: 'unknown workspace', details: base };
  }
  if (result.status === 409 && hubError === 'workspace_path_taken') {
    return { status: 409, code: 'CONFLICT', message: 'that GitLab group path is already in use', details: base };
  }
  if (result.status === 403 && hubError === 'workspace_create_forbidden') {
    return { status: 403, code: 'FORBIDDEN', message: 'GitLab does not allow this account to create a group', details: base };
  }
  if (result.status === 403 && hubError === 'workspace_adopt_forbidden') {
    return { status: 403, code: 'FORBIDDEN', message: 'you need to be a member of that group (Developer or above) to use it as a workspace', details: base };
  }
  if (result.status === 404 && hubError === 'group_not_found') {
    return { status: 404, code: 'NOT_FOUND', message: 'that GitLab group was not found', details: base };
  }
  return mapHubFailure(result, 'multi-user');
}

function pickSettings(body: Record<string, unknown> | null): WorkspaceSettingsResponse {
  const policy = isWorkspaceMergePolicy(body?.mergePolicy) ? body!.mergePolicy : 'requires_approval';
  const source = body?.source === 'personal' || body?.source === 'stored' ? body.source : 'default';
  return {
    mergePolicy: policy,
    requiredApprovals: num(body?.requiredApprovals, policy === 'direct_merge' ? 0 : 1),
    revision: num(body?.revision),
    updatedAt: strOrNull(body?.updatedAt),
    updatedBy: strOrNull(body?.updatedBy),
    source,
    canEdit: body?.canEdit === true,
  };
}

function pickGroups(body: Record<string, unknown> | null): GitLabGroupsResponse {
  const personal = isPlainObject(body?.personal) ? body.personal : {};
  const items: GitLabGroupItem[] = (Array.isArray(body?.items) ? body.items : [])
    .filter(isPlainObject)
    .map((raw) => ({
      id: num(raw.id),
      fullPath: typeof raw.fullPath === 'string' ? raw.fullPath : '',
      fullName: typeof raw.fullName === 'string' ? raw.fullName : '',
      accessLevel: num(raw.accessLevel),
      workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : '',
      workspaceMemberId: typeof raw.workspaceMemberId === 'string' ? raw.workspaceMemberId : null,
      lifecycleState: raw.lifecycleState === 'active'
        || raw.lifecycleState === 'locked'
        || raw.lifecycleState === 'deleting'
        || raw.lifecycleState === 'deleted'
        ? raw.lifecycleState
        : 'deleted',
      mergePolicy: isWorkspaceMergePolicy(raw.mergePolicy) ? raw.mergePolicy : 'requires_approval',
      requiredApprovals: num(raw.requiredApprovals, isWorkspaceMergePolicy(raw.mergePolicy) && raw.mergePolicy === 'direct_merge' ? 0 : 1),
      parentId: typeof raw.parentId === 'number' && raw.parentId > 0 ? raw.parentId : null,
      // Hubs before in-use subgroups listed only Workspaces.
      isWorkspace: raw.isWorkspace !== false,
      // Hubs before it did not say: unknown, which every surface reads as GitLab's default (Maintainer).
      projectCreationLevel: normalizeGitLabProjectCreationLevel(raw.projectCreationLevel),
    }));
  return {
    personal: { workspaceId: typeof personal.workspaceId === 'string' ? personal.workspaceId : '', fullPath: strOrNull(personal.fullPath), mergePolicy: 'direct_merge' },
    items,
    page: num(body?.page, 1),
    perPage: num(body?.perPage, 100),
    total: num(body?.total, items.length),
  };
}

function intQuery(raw: unknown, min: number, max: number): number | undefined | null {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return n >= min && n <= max ? n : null;
}

export function registerWorkspaceSettingsRoutes(app: Express, deps: GitLabScopeDeps): void {
  const requireGitLabScope = createRequireGitLabScope(deps);
  const now = deps.now ?? Date.now;

  const fail = (res: Response, mapped: MappedHubFailure) =>
    sendApiError(res, mapped.status, mapped.code, mapped.message, { details: { ...mapped.details }, ...(mapped.details.retryable ? { retryable: true } : {}) });

  /** Common preamble: no-store, multi-user, auth layer ready, user principal. */
  const preamble = (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!deps.multiUser) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'workspace settings live on the hub; not available on a single-user daemon');
      return null;
    }
    const principal = userPrincipalOr403(req, res);
    if (!principal) return null;
    const ctx = deps.context();
    if (!ctx) {
      sendApiError(res, 503, 'HUB_UNAVAILABLE', 'auth layer not ready', { details: { retryable: true } });
      return null;
    }
    return { principal, ctx };
  };

  /** Forward one hub call; returns the 2xx body, or null when the response has been written. */
  const forward = async (
    res: Response,
    pre: NonNullable<ReturnType<typeof preamble>>,
    surface: 'get' | 'put' | 'groups' | 'create',
    fn: () => Promise<HubHttpResult>,
  ): Promise<Record<string, unknown> | null> => {
    const result = await fn();
    if (result.status === 401) onHubUnauthorized(pre.ctx, pre.principal, res, { secure: deps.secure, now });
    if (result.status < 200 || result.status >= 300) {
      fail(res, mapWorkspaceSettingsFailure(result, surface));
      return null;
    }
    return hubBody(result) ?? {};
  };

  const workspaceIdOr400 = (req: Request, res: Response): string | null => {
    const id = String(req.params.workspaceId ?? '');
    if (WORKSPACE_ID_PATTERN.test(id)) return id;
    sendApiError(res, 400, 'VALIDATION_FAILED', 'invalid workspace id');
    return null;
  };

  app.get(WORKSPACE_SETTINGS_ROUTE, async (req: Request, res: Response) => {
    const pre = preamble(req, res);
    if (!pre) return;
    const workspaceId = workspaceIdOr400(req, res);
    if (!workspaceId) return;
    if (!(await requireGitLabScope(req, res))) return;
    const body = await forward(res, pre, 'get', () => pre.ctx.hub.workspaceSettings(pre.principal.controlKey, workspaceId));
    if (!body) return;
    res.json(pickSettings(body));
  });

  app.put(WORKSPACE_SETTINGS_ROUTE, async (req: Request, res: Response) => {
    const pre = preamble(req, res);
    if (!pre) return;
    const workspaceId = workspaceIdOr400(req, res);
    if (!workspaceId) return;
    const raw: unknown = req.body;
    if (!isPlainObject(raw) || !isWorkspaceMergePolicy(raw.mergePolicy)) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'mergePolicy must be direct_merge or requires_approval', { details: { hubError: 'invalid_merge_policy' } });
    }
    if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'revision must be a non-negative integer', { details: { hubError: 'invalid_revision' } });
    }
    if (raw.requiredApprovals !== undefined && (typeof raw.requiredApprovals !== 'number' || !Number.isInteger(raw.requiredApprovals))) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'requiredApprovals must be an integer', { details: { hubError: 'invalid_required_approvals' } });
    }
    const body = { mergePolicy: raw.mergePolicy, ...(raw.requiredApprovals !== undefined ? { requiredApprovals: raw.requiredApprovals } : {}), revision: raw.revision };
    if (!(await requireGitLabScope(req, res))) return;
    const hub = await forward(res, pre, 'put', () => pre.ctx.hub.workspaceSettingsPut(pre.principal.controlKey, workspaceId, body));
    if (!hub) return;
    const payload: WorkspaceSettingsPutResponse = { revision: num(hub.revision, body.revision + 1), updatedAt: typeof hub.updatedAt === 'string' ? hub.updatedAt : '' };
    res.json(payload);
  });

  app.get(GITLAB_GROUPS_PATH, async (req: Request, res: Response) => {
    const pre = preamble(req, res);
    if (!pre) return;
    const minAccessLevel = intQuery(req.query.minAccessLevel, 0, 50);
    const page = intQuery(req.query.page, 1, Number.MAX_SAFE_INTEGER);
    const perPage = intQuery(req.query.perPage, 1, 100);
    if (minAccessLevel === null || page === null || perPage === null) return sendApiError(res, 400, 'VALIDATION_FAILED', 'minAccessLevel/page/perPage must be integers in range');
    const query: HubGitLabGroupsQuery = {
      ...(minAccessLevel !== undefined ? { minAccessLevel } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(perPage !== undefined ? { perPage } : {}),
      ...(req.query.refresh === '1' ? { refresh: true } : {}),
    };
    if (!(await requireGitLabScope(req, res))) return;
    const body = await forward(res, pre, 'groups', () => pre.ctx.hub.gitlabGroups(pre.principal.controlKey, query));
    if (!body) return;
    res.json(pickGroups(body));
  });

  app.post(WORKSPACE_CREATE_PATH, async (req: Request, res: Response) => {
    const pre = preamble(req, res);
    if (!pre) return;
    const raw: unknown = req.body;
    const name = isPlainObject(raw) && typeof raw.name === 'string' ? raw.name.trim() : '';
    const path = isPlainObject(raw) && typeof raw.path === 'string' ? raw.path.trim() : '';
    const visibility: 'private' | 'internal' | 'public' = isPlainObject(raw) && (raw.visibility === 'internal' || raw.visibility === 'public') ? raw.visibility : 'private';
    const positiveId = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
    const groupId = isPlainObject(raw) ? positiveId(raw.groupId) : undefined;
    const parentId = isPlainObject(raw) ? positiveId(raw.parentId) : undefined;
    if (groupId === undefined && (!name || name.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(path))) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'name and a valid GitLab group path are required');
    }
    if (!(await requireGitLabScope(req, res))) return;
    if (!pre.ctx.hub.workspaceCreate) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'hub does not support workspace creation');
    const hubBody = groupId !== undefined
      ? { groupId }
      : { name, path, visibility, ...(parentId !== undefined ? { parentId } : {}) };
    const body = await forward(res, pre, 'create', () => pre.ctx.hub.workspaceCreate!(pre.principal.controlKey, hubBody));
    if (!body) return;
    const workspace = isPlainObject(body.workspace) ? body.workspace : null;
    const gitlab = isPlainObject(body.gitlab) ? body.gitlab : null;
    if (!workspace || !gitlab) return sendApiError(res, 502, 'HUB_UNAVAILABLE', 'hub returned an invalid workspace');
    const payload: WorkspaceCreateResponse = {
      workspace: workspace as unknown as WorkspaceCreateResponse['workspace'],
      gitlab: {
        id: num(gitlab.id),
        fullPath: typeof gitlab.fullPath === 'string' ? gitlab.fullPath : '',
        webUrl: typeof gitlab.webUrl === 'string' ? gitlab.webUrl : '',
        visibility: gitlab.visibility === 'internal' || gitlab.visibility === 'public' ? gitlab.visibility : 'private',
      },
    };
    res.status(groupId !== undefined ? 200 : 201).json(payload);
  });
}
