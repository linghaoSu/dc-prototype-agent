/**
 * Workspace selector middleware (F10d §5).
 *
 * In multi-user mode the `x-od-workspace-*` headers are SELECTORS, not
 * assertions (I-C). A user principal may name a `(workspaceId,
 * workspaceMemberId)` pair from its own directory; everything else about the
 * workspace (type, role, lifecycle, member status, permissions) is written by
 * this middleware from the principal's directory row and can never be believed
 * from the client. A request naming no pair is scoped to the principal's
 * personal workspace (I-D), so the downstream authority code
 * (`project-request-authority.ts`, `workspace-resource-mutation.ts`,
 * `created-project-workspace.ts`) keeps its header-driven behaviour unedited.
 *
 * Not mounted in single-user mode (I-E).
 */
import type { NextFunction, Request, Response } from 'express';

import type { ApiError, ApiErrorCode } from '@open-design/contracts';
import type { Principal, UserPrincipal } from '../auth/principal.js';
import { identityKeyPrefix, type WorkspaceAuthority } from './workspace-authority-registry.js';
import { workspaceContextFromDirectoryItem, type WorkspaceDirectoryFetchResult } from './native-hub-workspace-context.js';
import { headerValue } from './workspace-resource-mutation.js';

export type WorkspaceSelectorSource = 'header' | 'query' | 'default';

export interface WorkspaceSelector {
  workspaceId: string;
  workspaceMemberId: string;
  source: WorkspaceSelectorSource;
}

/** Every header the middleware owns; all ten are overwritten on every user request. */
export const WORKSPACE_SELECTOR_HEADERS = [
  'x-od-workspace-id',
  'x-od-workspace-member-id',
  'x-od-workspace-type',
  'x-od-workspace-role',
  'x-od-workspace-lifecycle-state',
  'x-od-workspace-member-status',
  'x-od-workspace-can-share-projects',
  'x-od-workspace-can-write-synced-files',
  'x-od-workspace-write-enabled',
  'x-od-app-user-id',
] as const;

const SELECTOR_VALUE_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Mount-relative (`app.use('/api', …)`) paths that never need a directory read. */
const SKIP_EXACT = new Set(['/health', '/ready', '/version']);

function skipsSelector(req: Pick<Request, 'method' | 'path'>): boolean {
  if (req.path === '/auth' || req.path.startsWith('/auth/')) return true;
  if (SKIP_EXACT.has(req.path)) return true;
  if (req.method === 'GET' && req.path === '/app-config') return true;
  return false;
}

type DenyReason =
  | 'not_member'
  | 'incomplete'
  | 'conflict'
  | 'invalid'
  | 'personal_workspace_missing'
  | 'directory_unauthorized'
  | 'directory_unavailable';

export interface WorkspaceSelectorMiddlewareDeps {
  authorityFor(principal: Principal): Pick<WorkspaceAuthority, 'directory' | 'identityKey'>;
  sendApiError: (
    res: Response,
    status: number,
    code: ApiErrorCode,
    message: string,
    init?: Omit<ApiError, 'code' | 'message'>,
  ) => unknown;
  invalidateSession(sessionId: string): void;
  clearSessionCookie(res: Response): void;
  warn?: (line: string) => void;
  debug?: boolean;
  /**
   * The workspace a project is bound to, for headerless `/projects/:id/...`
   * requests. Asset loads (preview iframes, `<img>`, HEAD probes) cannot carry
   * selector headers; defaulting them to the Personal workspace refused every
   * Team project. Only a workspace already in the principal's own directory
   * is ever selected, so this widens nothing a header could not name.
   */
  projectWorkspaceId?: (projectId: string) => string | null;
  /** Resolve a headerless share URL to a project before checking the user's directory. */
  shareProjectId?: (pathname: string) => string | null;
}

const PROJECT_PATH_RE = /^\/projects\/([^/]+)(?:\/|$)/;

function queryValue(req: Request, name: string): string | null {
  const value = (req.query as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Resolve the client's selector from headers/query. Returns a denial reason when
 * the two channels disagree or a pair is half-specified.
 */
export function readWorkspaceSelectorInput(
  req: Request,
): { ok: true; pair: { workspaceId: string; workspaceMemberId: string; source: 'header' | 'query' } | null }
  | { ok: false; reason: 'incomplete' | 'conflict' | 'invalid' } {
  const headerId = headerValue(req, 'x-od-workspace-id');
  const headerMember = headerValue(req, 'x-od-workspace-member-id');
  const queryId = queryValue(req, 'workspaceId');
  const queryMember = queryValue(req, 'workspaceMemberId');
  const hasHeader = headerId !== null || headerMember !== null;
  // Query params are a selector only when BOTH are present. Several client
  // URLs such as `/api/workspaces/:id/projects?…` carry a lone `workspaceId` as a route
  // argument, not as a scope claim; the route validates it against the pair
  // this middleware injected from the header or the personal default.
  const hasQuery = queryId !== null && queryMember !== null;
  if (hasHeader && (headerId === null || headerMember === null)) return { ok: false, reason: 'incomplete' };
  if (hasHeader && hasQuery && (headerId !== queryId || headerMember !== queryMember)) {
    return { ok: false, reason: 'conflict' };
  }
  const pair = hasHeader
    ? { workspaceId: headerId!, workspaceMemberId: headerMember!, source: 'header' as const }
    : hasQuery
      ? { workspaceId: queryId!, workspaceMemberId: queryMember!, source: 'query' as const }
      : null;
  if (pair && (!SELECTOR_VALUE_RE.test(pair.workspaceId) || !SELECTOR_VALUE_RE.test(pair.workspaceMemberId))) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, pair };
}

/** Pick the principal's personal row; prefers the hub's `u<hubUserId>` convention. */
export function selectPersonalWorkspace(
  items: readonly WorkspaceDirectoryFetchResult['items'][number][],
  hubUserId: string,
) {
  const personal = items.filter(
    (item) => item.workspaceType === 'personal' && item.memberStatus === 'active' && item.lifecycleState !== 'deleted',
  );
  return personal.find((item) => item.workspaceId === `u${hubUserId}`) ?? personal[0] ?? null;
}

/**
 * Overwrite every selector-owned header from the directory row. Lower-case
 * keys: Express `req.get` reads `req.headers` case-insensitively by lowering
 * the lookup, and Node already lower-cases incoming header names.
 */
export function injectWorkspaceHeaders(
  req: Request,
  item: WorkspaceDirectoryFetchResult['items'][number],
  hubUserId: string,
): void {
  const context = workspaceContextFromDirectoryItem(item);
  const headers = req.headers as Record<string, string | string[] | undefined>;
  headers['x-od-workspace-id'] = item.workspaceId;
  headers['x-od-workspace-member-id'] = item.workspaceMemberId;
  headers['x-od-workspace-type'] = item.workspaceType;
  headers['x-od-workspace-role'] = item.role;
  headers['x-od-workspace-lifecycle-state'] = item.lifecycleState;
  headers['x-od-workspace-member-status'] = item.memberStatus;
  headers['x-od-workspace-can-share-projects'] = String(context.permissions.canShareProjects);
  headers['x-od-workspace-can-write-synced-files'] = String(context.permissions.canWriteSyncedFiles);
  // Legacy alias read by workspace-resource-mutation.ts as the fallback for
  // can-write; overwritten (never deleted) so a client-sent `true` cannot win.
  headers['x-od-workspace-write-enabled'] = String(context.permissions.canWriteSyncedFiles);
  headers['x-od-app-user-id'] = hubUserId;
}

export function createWorkspaceSelectorMiddleware(deps: WorkspaceSelectorMiddlewareDeps) {
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const logPath = (req: Request) => req.path.startsWith('/share/') ? '/share/:token' : req.path;
  const deny = (
    req: Request,
    res: Response,
    principal: UserPrincipal,
    status: number,
    code: ApiErrorCode,
    message: string,
    reason: DenyReason,
    init?: Omit<ApiError, 'code' | 'message'>,
  ) => {
    res.setHeader('Cache-Control', 'no-store');
    warn(
      `[authority] workspace_selector_denied principal=${principal.hubUserId} identityKey=${identityKeyPrefix(principal.identityKey)} `
      + `method=${req.method} path=${logPath(req)} reason=${reason}`,
    );
    return deps.sendApiError(res, status, code, message, init);
  };

  return async function workspaceSelectorMiddleware(req: Request, res: Response, next: NextFunction) {
    const principal = req.principal;
    if (!principal || principal.kind !== 'user') return next();
    if (skipsSelector(req)) return next();

    const input = readWorkspaceSelectorInput(req);
    if (!input.ok) {
      if (input.reason === 'conflict') {
        return deny(req, res, principal, 400, 'WORKSPACE_CONTEXT_CONFLICT', 'workspace header and navigation scope must match', 'conflict');
      }
      return deny(
        req, res, principal, 400, 'WORKSPACE_CONTEXT_INCOMPLETE',
        'both workspace and member identity are required',
        input.reason,
      );
    }

    let directory: WorkspaceDirectoryFetchResult;
    try {
      directory = await deps.authorityFor(principal).directory.read();
    } catch {
      directory = { ok: false, items: [], reason: 'network' };
    }
    if (!directory.ok) {
      if (directory.reason === 'unauthorized') {
        // The principal's OWN key was rejected upstream: this is revocation,
        // not an outage. Drop the cookie session so the browser signs in again.
        if (principal.source.via === 'cookie') {
          deps.invalidateSession(principal.source.sessionId);
          deps.clearSessionCookie(res);
        }
        return deny(
          req, res, principal, 401, 'PRINCIPAL_REQUIRED',
          'the hub no longer honours this credential; sign in again',
          'directory_unauthorized',
          { details: { loginPath: '/api/auth/login', reason: 'revoked' } },
        );
      }
      return deny(
        req, res, principal, 503, 'WORKSPACE_AUTHORITY_UNAVAILABLE',
        'workspace membership authority is temporarily unavailable',
        'directory_unavailable',
        { details: { retryable: true }, retryable: true },
      );
    }

    let item: WorkspaceDirectoryFetchResult['items'][number] | null;
    let source: WorkspaceSelectorSource;
    if (input.pair) {
      const { workspaceId, workspaceMemberId } = input.pair;
      item = directory.items.find(
        (row) =>
          row.workspaceId === workspaceId
          && row.workspaceMemberId === workspaceMemberId
          && row.memberStatus === 'active'
          && row.lifecycleState !== 'deleted',
      ) ?? null;
      if (!item) {
        return deny(
          req, res, principal, 403, 'WORKSPACE_ACCESS_DENIED',
          'the requested workspace is not available to this member',
          'not_member',
        );
      }
      source = input.pair.source;
    } else {
      let boundWorkspaceId: string | null = null;
      try {
        const projectParam = PROJECT_PATH_RE.exec(req.path)?.[1];
        const projectId = projectParam ? decodeURIComponent(projectParam) : deps.shareProjectId?.(req.path);
        if (projectId) boundWorkspaceId = deps.projectWorkspaceId?.(projectId) ?? null;
      } catch {
        boundWorkspaceId = null;
      }
      const bound = boundWorkspaceId
        ? directory.items.find(
            (row) =>
              row.workspaceId === boundWorkspaceId
              && row.memberStatus === 'active'
              && row.lifecycleState !== 'deleted',
          ) ?? null
        : null;
      item = bound ?? selectPersonalWorkspace(directory.items, principal.hubUserId);
      if (!item) {
        return deny(
          req, res, principal, 403, 'WORKSPACE_ACCESS_DENIED',
          'no personal workspace is available to this principal',
          'personal_workspace_missing',
          { details: { reason: 'personal_workspace_missing' } },
        );
      }
      source = 'default';
    }

    injectWorkspaceHeaders(req, item, principal.hubUserId);
    req.workspaceSelector = {
      workspaceId: item.workspaceId,
      workspaceMemberId: item.workspaceMemberId,
      source,
    };
    if (deps.debug) {
      console.info(
        `[authority] workspace_selector_injected principal=${principal.hubUserId} identityKey=${identityKeyPrefix(principal.identityKey)} `
        + `workspace=${item.workspaceId} source=${source} method=${req.method} path=${logPath(req)}`,
      );
    }
    return next();
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      workspaceSelector?: WorkspaceSelector;
    }
  }
}
