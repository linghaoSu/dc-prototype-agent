import {
  ADMIN_FEISHU_WRITE_ALLOWLIST_PATH,
  USER_FEISHU_GATE_PATH,
  USER_FEISHU_SPACES_PATH,
  projectFeishuTargetPath,
  projectRequirementFeishuCommentResolvePath,
  projectRequirementFeishuCommentsPath,
  projectRequirementFeishuDocPath,
  projectRequirementFeishuDriftPath,
  projectRequirementFeishuPreviewPath,
  projectRequirementFeishuRefsPath,
  projectRequirementFeishuWritePath,
  userFeishuSpaceNodesPath,
  type FeishuCommentCreateOrReplyRequest,
  type FeishuCommentCreateOrReplyResponse,
  type FeishuCommentResolveResponse,
  type FeishuCommentSolvedFilter,
  type FeishuCommentsListResponse,
  type FeishuDriftRequest,
  type FeishuGateOperation,
  type FeishuGateStatus,
  type FeishuProjectTargetRequest,
  type FeishuProjectTargetResponse,
  type FeishuRequirementDocResponse,
  type FeishuRequirementDriftResponse,
  type FeishuRequirementPreviewRequest,
  type FeishuRequirementPreviewResponse,
  type FeishuRequirementRefsResponse,
  type FeishuRequirementWriteRequest,
  type FeishuRequirementWriteResponse,
  type FeishuSpaceNodesResponse,
  type FeishuSpacesResponse,
  type FeishuWriteAllowlist,
  type WorkspaceCollabContext,
} from '@open-design/contracts';

import { workspaceProjectHeaders, workspaceResourceUrl } from '../collab/workspace-identity';
import { apiErrorPayloadFromJson, readApiErrorPayload } from './api-error';

/**
 * Typed HTTP error thrown by Feishu workbench client helpers on non-2xx responses.
 */
export class FeishuWorkbenchError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | null;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = 'FeishuWorkbenchError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function buildHeaders(
  workspaceContext: WorkspaceCollabContext | null | undefined,
  hasBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = workspaceContext
    ? Object.fromEntries(new Headers(workspaceProjectHeaders(workspaceContext)).entries())
    : {};
  headers.accept = 'application/json';
  if (hasBody) {
    headers['content-type'] = 'application/json';
  }
  return headers;
}

async function parseErrorResponse(resp: Response): Promise<FeishuWorkbenchError> {
  const payload = typeof resp.clone === 'function'
    ? await readApiErrorPayload(resp)
    : apiErrorPayloadFromJson(await resp.json().catch(() => null));
  return new FeishuWorkbenchError(
    resp.status,
    payload.code ?? `HTTP_${resp.status}`,
    payload.message ?? `HTTP ${resp.status}`,
    payload.details,
  );
}

async function requestJson<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  options: {
    body?: unknown;
    workspaceContext?: WorkspaceCollabContext | null;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const hasBody = options.body !== undefined;
  const url = workspaceResourceUrl(path, options.workspaceContext ?? null);
  const resp = await fetch(url, {
    method,
    cache: 'no-store',
    headers: buildHeaders(options.workspaceContext, hasBody),
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!resp.ok) {
    throw await parseErrorResponse(resp);
  }
  return (await resp.json()) as T;
}

export function listFeishuWikiSpaces(pageToken: string | null, signal: AbortSignal): Promise<FeishuSpacesResponse> {
  const query = pageToken ? `?${new URLSearchParams({ pageToken })}` : '';
  return requestJson('GET', `${USER_FEISHU_SPACES_PATH}${query}`, { signal });
}

export function listFeishuWriteAllowlist(signal?: AbortSignal): Promise<FeishuWriteAllowlist> {
  return requestJson('GET', ADMIN_FEISHU_WRITE_ALLOWLIST_PATH, { ...(signal ? { signal } : {}) });
}

export function addFeishuWriteAllowlistEntry(entry: {
  spaceId: string;
  parentNodeToken?: string | null;
}): Promise<FeishuWriteAllowlist> {
  return requestJson('POST', ADMIN_FEISHU_WRITE_ALLOWLIST_PATH, {
    body: {
      spaceId: entry.spaceId,
      ...(entry.parentNodeToken ? { parentNodeToken: entry.parentNodeToken } : {}),
    },
  });
}

export function removeFeishuWriteAllowlistEntry(entry: {
  spaceId: string;
  parentNodeToken?: string | null;
}): Promise<FeishuWriteAllowlist> {
  return requestJson('DELETE', ADMIN_FEISHU_WRITE_ALLOWLIST_PATH, {
    body: {
      spaceId: entry.spaceId,
      ...(entry.parentNodeToken ? { parentNodeToken: entry.parentNodeToken } : {}),
    },
  });
}

export function listFeishuWikiNodes(
  spaceId: string,
  parentNodeToken: string | null,
  pageToken: string | null,
  signal: AbortSignal,
): Promise<FeishuSpaceNodesResponse> {
  const query = new URLSearchParams();
  if (parentNodeToken) query.set('parentNodeToken', parentNodeToken);
  if (pageToken) query.set('pageToken', pageToken);
  const search = query.toString();
  const path = userFeishuSpaceNodesPath(spaceId);
  return requestJson('GET', search ? `${path}?${search}` : path, { signal });
}

/**
 * Probes the current user's Feishu authorization gate for an operation (`GET /api/user/feishu/gate`).
 */
export async function fetchFeishuGate(
  operation?: FeishuGateOperation,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuGateStatus> {
  const path = operation
    ? `${USER_FEISHU_GATE_PATH}?op=${encodeURIComponent(operation)}`
    : USER_FEISHU_GATE_PATH;
  return requestJson<FeishuGateStatus>('GET', path, { workspaceContext, signal });
}

/**
 * Reads the configured Feishu wiki space + parent node target for a project.
 */
export async function fetchProjectFeishuTarget(
  projectId: string,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuProjectTargetResponse> {
  return requestJson<FeishuProjectTargetResponse>('GET', projectFeishuTargetPath(projectId), {
    workspaceContext,
    signal,
  });
}

/**
 * Updates the configured Feishu wiki space + parent node target for a project.
 */
export async function updateProjectFeishuTarget(
  projectId: string,
  body: FeishuProjectTargetRequest,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuProjectTargetResponse> {
  return requestJson<FeishuProjectTargetResponse>('PUT', projectFeishuTargetPath(projectId), {
    body,
    workspaceContext,
    signal,
  });
}

/**
 * Reads the live Feishu requirement document, section drift, and lazy child snapshot drift.
 */
export async function fetchRequirementFeishuDoc(
  projectId: string,
  reqId: string,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuRequirementDocResponse> {
  return requestJson<FeishuRequirementDocResponse>(
    'GET',
    projectRequirementFeishuDocPath(projectId, reqId),
    { workspaceContext, signal },
  );
}

/**
 * Previews a Feishu requirement write plan and section diff without mutating Feishu.
 */
export async function previewRequirementFeishuWrite(
  projectId: string,
  reqId: string,
  body: FeishuRequirementPreviewRequest = {},
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuRequirementPreviewResponse> {
  return requestJson<FeishuRequirementPreviewResponse>(
    'POST',
    projectRequirementFeishuPreviewPath(projectId, reqId),
    { body, workspaceContext, signal },
  );
}

/**
 * Executes a confirmed Feishu requirement write (create/bind/write/status).
 */
export async function writeRequirementFeishuDoc(
  projectId: string,
  reqId: string,
  body: FeishuRequirementWriteRequest = {},
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuRequirementWriteResponse> {
  return requestJson<FeishuRequirementWriteResponse>(
    'POST',
    projectRequirementFeishuWritePath(projectId, reqId),
    { body, workspaceContext, signal },
  );
}

/**
 * Reads Feishu document references and page-level section bindings for a requirement.
 */
export async function fetchRequirementFeishuRefs(
  projectId: string,
  reqId: string,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuRequirementRefsResponse> {
  return requestJson<FeishuRequirementRefsResponse>(
    'GET',
    projectRequirementFeishuRefsPath(projectId, reqId),
    { workspaceContext, signal },
  );
}

/**
 * Computes which linked prototype pages become stale for the given changed section/block IDs.
 */
export async function checkRequirementFeishuDrift(
  projectId: string,
  reqId: string,
  body: FeishuDriftRequest,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuRequirementDriftResponse> {
  return requestJson<FeishuRequirementDriftResponse>(
    'POST',
    projectRequirementFeishuDriftPath(projectId, reqId),
    { body, workspaceContext, signal },
  );
}

/**
 * Lists live Feishu document comments for a requirement, filtered by solved status.
 */
export async function fetchRequirementComments(
  projectId: string,
  reqId: string,
  solved?: FeishuCommentSolvedFilter,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuCommentsListResponse> {
  const basePath = projectRequirementFeishuCommentsPath(projectId, reqId);
  const path = solved !== undefined
    ? `${basePath}?solved=${encodeURIComponent(solved)}`
    : basePath;
  return requestJson<FeishuCommentsListResponse>('GET', path, { workspaceContext, signal });
}

/**
 * Creates a new comment or replies to an existing comment on the requirement's Feishu document.
 */
export async function postRequirementComment(
  projectId: string,
  reqId: string,
  body: FeishuCommentCreateOrReplyRequest,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuCommentCreateOrReplyResponse> {
  return requestJson<FeishuCommentCreateOrReplyResponse>(
    'POST',
    projectRequirementFeishuCommentsPath(projectId, reqId),
    { body, workspaceContext, signal },
  );
}

/**
 * Resolves or reopens a live Feishu comment on the requirement's document.
 */
export async function resolveRequirementComment(
  projectId: string,
  reqId: string,
  commentId: string,
  solved: boolean = true,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<FeishuCommentResolveResponse> {
  return requestJson<FeishuCommentResolveResponse>(
    'POST',
    projectRequirementFeishuCommentResolvePath(projectId, reqId, commentId),
    { body: { solved }, workspaceContext, signal },
  );
}
