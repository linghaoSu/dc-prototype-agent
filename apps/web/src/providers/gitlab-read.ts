// #27 G3 — web fetchers for agent GitLab reads (`/api/gitlab/*`): the repo
// picker's search, the read-status gate, the single-user read source, and the
// signed-in user's read history. Same daemon routes as `od gitlab …`.

import {
  GITLAB_READ_PATHS,
  type GitLabAgentReadsResponse,
  type GitLabReadCheckResponse,
  type GitLabReadConfigResponse,
  type GitLabReadConfigUpdateRequest,
  type GitLabReadStatusResponse,
  type GitLabRepoResolution,
  type GitLabReposResponse,
} from '@open-design/contracts';

import { readApiErrorPayload } from './api-error';

export class GitLabReadRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'GitLabReadRequestError';
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetch(url, { cache: 'no-store', ...init });
  if (!resp.ok) {
    const body = await readApiErrorPayload(resp);
    throw new GitLabReadRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`);
  }
  return (await resp.json()) as T;
}

function withQuery(path: string, query: Record<string, string | number | null | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== null && value !== undefined && value !== '') params.set(key, String(value));
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/** Only a body with the contract's page shape is used; anything else reads as a failure. */
function assertPage<T extends { items: unknown[]; nextCursor: string | null }>(body: T): T {
  if (!body || !Array.isArray(body.items)) throw new GitLabReadRequestError(0, undefined, 'unexpected response');
  return { ...body, nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null };
}

export async function searchGitLabRepos(search: string, cursor: string | null = null): Promise<GitLabReposResponse> {
  return assertPage(await requestJson<GitLabReposResponse>(withQuery(GITLAB_READ_PATHS.repos, { search: search.trim(), cursor })));
}

export function getGitLabReadStatus(): Promise<GitLabReadStatusResponse> {
  return requestJson(GITLAB_READ_PATHS.status);
}

export function getGitLabReadConfig(): Promise<GitLabReadConfigResponse> {
  return requestJson(GITLAB_READ_PATHS.config);
}

export function putGitLabReadConfig(body: GitLabReadConfigUpdateRequest): Promise<GitLabReadConfigResponse> {
  return requestJson(GITLAB_READ_PATHS.config, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

/** Single-user: try the chosen tool's login against GitLab once (same route as `od gitlab config show --check`). */
export function checkGitLabReadSource(): Promise<GitLabReadCheckResponse> {
  return requestJson(GITLAB_READ_PATHS.configCheck, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}

export async function listGitLabAgentReads(cursor: string | null = null, limit = 50): Promise<GitLabAgentReadsResponse> {
  return assertPage(await requestJson<GitLabAgentReadsResponse>(withQuery(GITLAB_READ_PATHS.agentReads, { limit, cursor })));
}

/**
 * Resolve a repository reference (`group/project`, a GitLab URL, …) to the
 * repository the signed-in user can see — read-only, the same `POST
 * /api/gitlab/resolve` as `od gitlab resolve`. Used for the component
 * library links a design system's manifest names by path.
 */
export function resolveGitLabReference(reference: string): Promise<GitLabRepoResolution> {
  return requestJson(GITLAB_READ_PATHS.resolve, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reference: reference.trim() }),
  });
}
