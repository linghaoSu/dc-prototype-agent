// H4 requirement spec providers — `/api/projects/:id/spec*`, the same routes
// `od doc spec …` and the MCP `get_spec` tool call, so the sidebar can never
// disagree with them. Reads are never cached: a report that just went stale
// must not show yesterday's ticks.
//
// `POST /spec/update` (slice B): the shared `ProjectSpecUpdateRequest`
// (with its optional `conversationId`), a 202 with
// `{ runId, conversationId, assistantMessageId }`, and 409 `SPEC_BASE_STALE`
// / `SPEC_UPDATE_BUSY` (the latter carrying `{ runId }`) / `AGENT_UNAVAILABLE`.

import type {
  ProjectSpec,
  ProjectSpecQuestionPatchRequest,
  ProjectSpecUpdateRequest,
  ProjectSpecUpdateResponse,
  SpecOutdatedReport,
  WorkspaceCollabContext,
} from '@open-design/contracts';

import { workspaceProjectHeaders } from '../state/projects';
import { readApiErrorBody } from './registry';

export class ProjectSpecRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'ProjectSpecRequestError';
    this.status = status;
    this.code = code;
  }
}

export type ProjectSpecReadResult =
  | { kind: 'ready'; spec: ProjectSpec }
  /** 404: no `docs/project.spec.json`; `legacyHtml` says an old-style document exists. */
  | { kind: 'missing'; legacyHtml: boolean };

interface RequestOptions {
  signal?: AbortSignal;
  workspaceContext?: WorkspaceCollabContext | null;
}

function headersFor(workspaceContext?: WorkspaceCollabContext | null, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = { accept: 'application/json' };
  if (workspaceContext) {
    new Headers(workspaceProjectHeaders(workspaceContext)).forEach((value, key) => { base[key] = value; });
  }
  return { ...base, ...extra };
}

function specUrl(projectId: string, suffix = ''): string {
  return `/api/projects/${encodeURIComponent(projectId)}/spec${suffix}`;
}

async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  if (!resp.ok) {
    const body = await readApiErrorBody(resp);
    throw new ProjectSpecRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`);
  }
  return (await resp.json()) as T;
}

export async function fetchProjectSpec(projectId: string, options: RequestOptions = {}): Promise<ProjectSpecReadResult> {
  const resp = await fetch(specUrl(projectId), {
    cache: 'no-store',
    headers: headersFor(options.workspaceContext),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (resp.status === 404) {
    let legacyHtml = false;
    try {
      const body = (await resp.json()) as { error?: { code?: string }; legacyHtml?: boolean };
      if (body.error?.code !== 'SPEC_NOT_FOUND') throw new ProjectSpecRequestError(404, body.error?.code, 'not found');
      legacyHtml = body.legacyHtml === true;
    } catch (error) {
      if (error instanceof ProjectSpecRequestError) throw error;
    }
    return { kind: 'missing', legacyHtml };
  }
  if (!resp.ok) {
    const body = await readApiErrorBody(resp);
    throw new ProjectSpecRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`);
  }
  return { kind: 'ready', spec: (await resp.json()) as ProjectSpec };
}

export function fetchSpecOutdated(projectId: string, options: RequestOptions & { refresh?: boolean } = {}): Promise<SpecOutdatedReport> {
  return requestJson(specUrl(projectId, options.refresh ? '/outdated?refresh=1' : '/outdated'), {
    cache: 'no-store',
    headers: headersFor(options.workspaceContext),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

/**
 * Starts a sections (or full) regeneration run (202). 409 `SPEC_BASE_STALE` /
 * `SPEC_UPDATE_BUSY` / `AGENT_UNAVAILABLE` surface as `ProjectSpecRequestError`.
 * `conversationId` attaches the run to the conversation the user is in (the
 * daemon opens one when it is absent).
 */
export function requestSpecUpdate(projectId: string, request: ProjectSpecUpdateRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectSpecUpdateResponse> {
  return requestJson(specUrl(projectId, '/update'), {
    method: 'POST',
    headers: headersFor(workspaceContext, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(request),
  });
}

export function removeSpecScreen(projectId: string, screenId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectSpec> {
  return requestJson(specUrl(projectId, `/screens/${encodeURIComponent(screenId)}`), {
    method: 'DELETE',
    headers: headersFor(workspaceContext),
  });
}

export function patchSpecQuestion(projectId: string, questionId: string, patch: ProjectSpecQuestionPatchRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectSpec> {
  return requestJson(specUrl(projectId, `/questions/${encodeURIComponent(questionId)}`), {
    method: 'PATCH',
    headers: headersFor(workspaceContext, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(patch),
  });
}
