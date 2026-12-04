// F14d web providers — fetchers for `/api/projects/:id/gitlab/*` and
// `/api/projects/:id/publish*`. Same headers the other project reads carry;
// `cache: 'no-store'` on status so a just-landed push is never served stale.

import type {
  ConnectProjectRequest,
  ConnectProjectResponse,
  GitLabRepositoriesResponse,
  GitLabRepositoryPreview,
  GitLabRepositoryPreviewRequest,
  CreateProjectBranchRequest,
  ProjectBranchLine,
  ProjectBranches,
  ProjectGitLabPushRequest,
  ProjectGitLabPushResponse,
  ProjectGitLabTransferRequest,
  ProjectGitLabTransferResponse,
  ProjectGitLabVisibilityResponse,
  GitLabVisibility,
  ProjectGitLabStatus,
  ProjectGitLabSetupStatus,
  ProjectReview,
  ProjectReviewList,
  PublishPreflight,
  ReviewApproveRequest,
  ReviewMergeRequest,
  ReviewRequestChangesRequest,
  PublishRequest,
  PublishResult,
  ResolutionSession,
  ResolveAcceptRequest,
  ResolveAcceptResult,
  ResolveCombineRequest,
  ResolveCombineResponse,
  ResolvePickRequest,
  WorkspaceCollabContext,
} from '@open-design/contracts';

import { workspaceProjectHeaders } from '../state/projects';
import { readApiErrorPayload } from './api-error';
import { readApiErrorBody } from './registry';

export class ProjectGitLabRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly details: Record<string, unknown> | null;
  constructor(status: number, code: string | undefined, message: string, details: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'ProjectGitLabRequestError';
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
    throw new ProjectGitLabRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`, body.details);
  }
  return (await resp.json()) as T;
}

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;

export function fetchProjectGitLabStatus(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectGitLabStatus> {
  return requestJson(`${base(projectId)}/gitlab/status`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

/** Before connect is READY, status owns only its scaffold read model. */
export function fetchProjectGitLabSetupStatus(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectGitLabSetupStatus> {
  return requestJson(`${base(projectId)}/gitlab/status`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function retryProjectScaffold(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<{ scaffold: ProjectGitLabStatus['scaffold'] }> {
  return requestJson(`${base(projectId)}/gitlab/scaffold/retry`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: '{}' });
}

// ---- F14i connect an existing project (`POST /gitlab/connect`) -------------------

export function connectProject(projectId: string, body: ConnectProjectRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ConnectProjectResponse> {
  return requestJson(`${base(projectId)}/gitlab/connect`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function resetFailedProjectGitLabConnect(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<{ reset: true }> {
  return requestJson(`${base(projectId)}/gitlab/connect/reset`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: '{}' });
}

export function transferProjectGitLab(projectId: string, body: ProjectGitLabTransferRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectGitLabTransferResponse> {
  return requestJson(`${base(projectId)}/gitlab/transfer`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

/**
 * F16b — GitLab-owned repository visibility. GET reads GitLab's current value
 * (adopting a change made directly in GitLab); PUT writes it with the
 * requester's own GitLab token. Same routes as `od project visibility`.
 */
export function fetchProjectGitLabVisibility(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectGitLabVisibilityResponse> {
  return requestJson(`${base(projectId)}/gitlab/visibility`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function updateProjectGitLabVisibility(projectId: string, visibility: GitLabVisibility, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectGitLabVisibilityResponse> {
  return requestJson(`${base(projectId)}/gitlab/visibility`, { method: 'PUT', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify({ visibility }) });
}

export function fetchProjectGitLabRepositories(projectId: string, options: {
  namespace: 'personal' | { groupId: number }; search?: string; cursor?: string | null;
}, workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal): Promise<GitLabRepositoriesResponse> {
  const query = new URLSearchParams();
  if (options.namespace === 'personal') query.set('namespace', 'personal');
  else query.set('groupId', String(options.namespace.groupId));
  if (options.search) query.set('search', options.search);
  if (options.cursor) query.set('cursor', options.cursor);
  return requestJson(`${base(projectId)}/gitlab/repositories?${query}`, { headers: headersFor(workspaceContext), cache: 'no-store', signal });
}

/** A read-only inspection. Confirmation submits these observed versions again. */
export function previewProjectGitLabRepository(projectId: string, body: GitLabRepositoryPreviewRequest,
  workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal): Promise<GitLabRepositoryPreview> {
  return requestJson(`${base(projectId)}/gitlab/connect/preview`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body), signal });
}

export function pushProjectOwnLine(projectId: string, body: ProjectGitLabPushRequest = {}, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectGitLabPushResponse> {
  return requestJson(`${base(projectId)}/gitlab/push`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function fetchProjectBranches(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectBranches> {
  return requestJson(`${base(projectId)}/gitlab/branches`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function createProjectBranch(projectId: string, body: CreateProjectBranchRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectBranchLine> {
  return requestJson(`${base(projectId)}/gitlab/branches`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function publishPreflight(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<PublishPreflight> {
  return requestJson(`${base(projectId)}/publish/preflight`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: '{}' });
}

export function publishProject(projectId: string, body: PublishRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<PublishResult> {
  return requestJson(`${base(projectId)}/publish`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

// ---- F14f reviews (`/api/projects/:id/reviews[/:iid]`) ---------------------------

export function fetchProjectReviews(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectReviewList> {
  return requestJson(`${base(projectId)}/reviews`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function fetchProjectReview(projectId: string, iid: number, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectReview> {
  return requestJson(`${base(projectId)}/reviews/${iid}`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

function reviewAction(projectId: string, iid: number, action: 'approve' | 'unapprove' | 'request-changes' | 'merge', body: unknown, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectReview> {
  return requestJson(`${base(projectId)}/reviews/${iid}/${action}`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

/** `expectedLineHead`: the version the reviewer looked at; the daemon approves exactly that one. */
export function approveProjectReview(projectId: string, iid: number, body: ReviewApproveRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectReview> {
  return reviewAction(projectId, iid, 'approve', body, workspaceContext);
}

export function unapproveProjectReview(projectId: string, iid: number, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectReview> {
  return reviewAction(projectId, iid, 'unapprove', {}, workspaceContext);
}

export function requestChangesOnProjectReview(projectId: string, iid: number, body: ReviewRequestChangesRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectReview> {
  return reviewAction(projectId, iid, 'request-changes', body, workspaceContext);
}

export function mergeProjectReview(projectId: string, iid: number, body: ReviewMergeRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectReview> {
  return reviewAction(projectId, iid, 'merge', body, workspaceContext);
}

// ---- F14g clash resolver (`/api/projects/:id/resolve*`) -----------------------------

export function openResolve(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ResolutionSession> {
  return requestJson(`${base(projectId)}/resolve`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: '{}' });
}

export function fetchResolve(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<ResolutionSession> {
  return requestJson(`${base(projectId)}/resolve`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function pickResolve(projectId: string, body: ResolvePickRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ResolutionSession> {
  return requestJson(`${base(projectId)}/resolve/picks`, { method: 'PUT', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function combineResolve(projectId: string, body: ResolveCombineRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ResolveCombineResponse> {
  return requestJson(`${base(projectId)}/resolve/combine`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function acceptResolve(projectId: string, body: ResolveAcceptRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<ResolveAcceptResult> {
  return requestJson(`${base(projectId)}/resolve/accept`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export async function discardResolve(projectId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<void> {
  const resp = await fetch(`${base(projectId)}/resolve`, { method: 'DELETE', headers: headersFor(workspaceContext) });
  if (!resp.ok && resp.status !== 404) {
    const body = await readApiErrorBody(resp);
    throw new ProjectGitLabRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`);
  }
}
