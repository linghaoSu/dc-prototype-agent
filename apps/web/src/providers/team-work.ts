// F14e web providers — fetchers for `/api/projects/:id/work`,
// `/api/projects/:id/work/copy-page` and `/api/projects/:id/work/update`. Same headers the other project reads
// carry; `cache: 'no-store'` so a just-landed copy or fetch is never served stale.

import type {
  CopyPagesRequest,
  CopyPagesResult,
  ProjectWorkResponse,
  WorkUpdateRequest,
  WorkUpdateResult,
  WorkspaceCollabContext,
} from '@open-design/contracts';

import { workspaceProjectHeaders } from '../state/projects';
import { readApiErrorPayload } from './api-error';

export class TeamWorkRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly details: Record<string, unknown> | null;
  constructor(status: number, code: string | undefined, message: string, details: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'TeamWorkRequestError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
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
    const body = await readApiErrorPayload(resp);
    throw new TeamWorkRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`, body.details);
  }
  return (await resp.json()) as T;
}

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;

export function fetchProjectWork(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectWorkResponse> {
  return requestJson(`${base(projectId)}/work`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function copyProjectPages(projectId: string, body: CopyPagesRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<CopyPagesResult> {
  return requestJson(`${base(projectId)}/work/copy-page`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

/** F14e §4.3 — Update from team on the requester's own line. */
export function updateProjectWorkFromTeam(projectId: string, body: WorkUpdateRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<WorkUpdateResult> {
  return requestJson(`${base(projectId)}/work/update`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}
