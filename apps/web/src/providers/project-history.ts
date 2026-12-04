// F13e web providers — fetchers for `/api/projects/:id/history*`. Same
// headers the other project reads carry; `cache: 'no-store'` on listings so a
// just-recorded version is never served stale.

import type {
  ProjectFileHistoryResponse,
  ProjectHistoryCompareResponse,
  ProjectHistoryResponse,
  ProjectVersionDetail,
  ProjectVersionFilesResponse,
  RestoreProjectVersionRequest,
  RestoreProjectVersionResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';

import { workspaceProjectHeaders } from '../state/projects';
import { readApiErrorBody } from './registry';

export class ProjectHistoryRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'ProjectHistoryRequestError';
    this.status = status;
    this.code = code;
  }
}

function encodePath(filePath: string): string {
  return filePath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function headersFor(workspaceContext?: WorkspaceCollabContext | null, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {};
  if (workspaceContext) {
    const init = workspaceProjectHeaders(workspaceContext);
    new Headers(init).forEach((value, key) => { base[key] = value; });
  }
  return { ...base, ...extra };
}

async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  if (!resp.ok) {
    const body = await readApiErrorBody(resp);
    throw new ProjectHistoryRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`);
  }
  return (await resp.json()) as T;
}

export function projectHistoryBase(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/history`;
}

/** Base URL under which a version's files resolve (`<base>/<path>`). */
export function projectVersionRawBase(projectId: string, versionId: string): string {
  return `${projectHistoryBase(projectId)}/${encodeURIComponent(versionId)}/raw/`;
}

export function projectVersionRawUrl(projectId: string, versionId: string, filePath: string): string {
  return `${projectVersionRawBase(projectId, versionId)}${encodePath(filePath)}`;
}

export function projectVersionFileUrl(projectId: string, versionId: string, filePath: string): string {
  return `${projectHistoryBase(projectId)}/${encodeURIComponent(versionId)}/file?path=${encodeURIComponent(filePath)}`;
}

export async function fetchProjectHistory(
  projectId: string,
  options: { cursor?: string | null; limit?: number; ref?: string | null } = {},
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<ProjectHistoryResponse> {
  const params = new URLSearchParams();
  if (options.cursor) params.set('cursor', options.cursor);
  if (options.limit) params.set('limit', String(options.limit));
  // F14e: another work line, read-only.
  if (options.ref) params.set('ref', options.ref);
  const qs = params.toString();
  return requestJson<ProjectHistoryResponse>(`${projectHistoryBase(projectId)}${qs ? `?${qs}` : ''}`, {
    headers: headersFor(workspaceContext),
    cache: 'no-store',
  });
}

export async function fetchProjectVersionDetail(
  projectId: string,
  versionId: string,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<ProjectVersionDetail> {
  return requestJson<ProjectVersionDetail>(`${projectHistoryBase(projectId)}/${encodeURIComponent(versionId)}`, {
    headers: headersFor(workspaceContext),
    cache: 'no-store',
  });
}

/** F14e §5: every file of a version — the listing of a read-only view of another work line. */
export async function fetchProjectVersionFiles(
  projectId: string,
  versionId: string,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<ProjectVersionFilesResponse> {
  return requestJson<ProjectVersionFilesResponse>(`${projectHistoryBase(projectId)}/${encodeURIComponent(versionId)}/files`, {
    headers: headersFor(workspaceContext),
    cache: 'no-store',
  });
}

export async function fetchProjectFileHistory(
  projectId: string,
  filePath: string,
  options: { cursor?: string | null; limit?: number } = {},
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<ProjectFileHistoryResponse> {
  const params = new URLSearchParams();
  if (options.cursor) params.set('cursor', options.cursor);
  if (options.limit) params.set('limit', String(options.limit));
  const qs = params.toString();
  return requestJson<ProjectFileHistoryResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/files/${encodePath(filePath)}/history${qs ? `?${qs}` : ''}`,
    { headers: headersFor(workspaceContext), cache: 'no-store' },
  );
}

export async function fetchProjectVersionFile(
  projectId: string,
  versionId: string,
  filePath: string,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<string> {
  const resp = await fetch(projectVersionFileUrl(projectId, versionId, filePath), { headers: headersFor(workspaceContext) });
  if (!resp.ok) {
    const body = await readApiErrorBody(resp);
    throw new ProjectHistoryRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`);
  }
  return await resp.text();
}

export async function compareProjectVersions(
  projectId: string,
  from: string,
  to: string,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<ProjectHistoryCompareResponse> {
  return requestJson<ProjectHistoryCompareResponse>(
    `${projectHistoryBase(projectId)}/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    { headers: headersFor(workspaceContext), cache: 'no-store' },
  );
}

export async function restoreProjectVersion(
  projectId: string,
  versionId: string,
  body: RestoreProjectVersionRequest,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<RestoreProjectVersionResponse> {
  return requestJson<RestoreProjectVersionResponse>(`${projectHistoryBase(projectId)}/${encodeURIComponent(versionId)}/restore`, {
    method: 'POST',
    headers: headersFor(workspaceContext, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
}

export async function setProjectHistoryEnabled(
  projectId: string,
  enabled: boolean,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<void> {
  await requestJson(`${projectHistoryBase(projectId)}/settings`, {
    method: 'PUT',
    headers: headersFor(workspaceContext, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ enabled }),
  });
}
