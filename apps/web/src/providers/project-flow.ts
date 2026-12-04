import type {
  ProjectFlowEdgeEditRequest, ProjectFlowEdgeRequest, ProjectFlowEntryRequest, ProjectFlowLayout, ProjectFlowLayoutRequest,
  ProjectFlowObserveRequest, ProjectFlowObserveResponse, ProjectFlowResponse, ProjectFlowSyncRequest, ProjectFlowSyncResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { workspaceProjectHeaders } from '../state/projects';
import { readApiErrorBody } from './registry';

export class ProjectFlowRequestError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string) {
    super(message);
    this.name = 'ProjectFlowRequestError';
  }
}

export interface ProjectFlowRequestOptions {
  workspaceContext?: WorkspaceCollabContext | null;
  signal?: AbortSignal;
}

function headersFor(options: ProjectFlowRequestOptions, json = false): Headers {
  const headers = new Headers(options.workspaceContext ? workspaceProjectHeaders(options.workspaceContext) : undefined);
  if (json) headers.set('Content-Type', 'application/json');
  return headers;
}

function base(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/flow`;
}

async function request<T>(url: string, options: ProjectFlowRequestOptions, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method, headers: headersFor(options, body !== undefined), signal: options.signal,
    cache: 'no-store', ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const error = await readApiErrorBody(response);
    throw new ProjectFlowRequestError(response.status, error.code, error.message ?? `HTTP ${response.status}`);
  }
  return await response.json() as T;
}

export function fetchProjectFlow(projectId: string, options: ProjectFlowRequestOptions = {}) {
  return request<ProjectFlowResponse>(base(projectId), options);
}

export function saveProjectFlowLayout(projectId: string, body: ProjectFlowLayoutRequest, options: ProjectFlowRequestOptions = {}) {
  return request<ProjectFlowLayout>(`${base(projectId)}/layout`, options, 'PUT', body);
}

export function syncProjectFlow(projectId: string, body: ProjectFlowSyncRequest, options: ProjectFlowRequestOptions = {}) {
  return request<ProjectFlowSyncResponse>(`${base(projectId)}/sync`, options, 'POST', body);
}

export function addProjectFlowEdge(projectId: string, body: ProjectFlowEdgeRequest, options: ProjectFlowRequestOptions = {}) {
  return request<ProjectFlowResponse>(`${base(projectId)}/edges`, options, 'POST', body);
}

export function editProjectFlowEdge(projectId: string, body: ProjectFlowEdgeEditRequest, options: ProjectFlowRequestOptions = {}) {
  return request<ProjectFlowResponse>(`${base(projectId)}/edges`, options, 'PATCH', body);
}

export function setProjectFlowEntry(projectId: string, body: ProjectFlowEntryRequest, options: ProjectFlowRequestOptions = {}) {
  return request<ProjectFlowResponse>(`${base(projectId)}/entry`, options, 'PUT', body);
}

export function observeProjectFlow(projectId: string, body: ProjectFlowObserveRequest, options: ProjectFlowRequestOptions = {}) {
  return request<ProjectFlowObserveResponse>(`${base(projectId)}/observe`, options, 'POST', body);
}

/** Images need the same principal/workspace headers as JSON. The component owns
 * the temporary object URL; a raw URL must never become an unauthenticated img. */
export async function fetchProjectFlowPng(projectId: string, imageUrl: string, options: ProjectFlowRequestOptions = {}): Promise<Blob> {
  const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  const url = new URL(imageUrl, origin);
  const rawPrefix = `/api/projects/${encodeURIComponent(projectId)}/raw/`;
  const imagePrefix = `/api/projects/${encodeURIComponent(projectId)}/flow/images/`;
  const dedicatedImage = url.pathname.startsWith(imagePrefix)
    && /^[a-f0-9]{64}\.png$/.test(url.pathname.slice(imagePrefix.length));
  if (url.origin !== origin || url.username || url.password
    || !(url.pathname.startsWith(rawPrefix) || dedicatedImage)) {
    throw new ProjectFlowRequestError(400, 'INVALID_FLOW_IMAGE', 'Invalid project snapshot URL.');
  }
  const response = await fetch(`${url.pathname}${url.search}`, {
    headers: headersFor(options), signal: options.signal, cache: 'no-store', redirect: 'error',
  });
  if (!response.ok) {
    const error = await readApiErrorBody(response);
    throw new ProjectFlowRequestError(response.status, error.code, error.message ?? `HTTP ${response.status}`);
  }
  if (response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'image/png') {
    throw new ProjectFlowRequestError(502, 'INVALID_FLOW_IMAGE', 'Snapshot is not a PNG image.');
  }
  return await response.blob();
}
