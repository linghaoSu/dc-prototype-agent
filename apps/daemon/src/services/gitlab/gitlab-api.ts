// F14d §2 — the typed GitLab REST v4 client. The ONLY module in `src/` that
// spells `/api/v4` (guard G8). Every method takes the leased `token` as an
// argument (J6: no helper leases on its own); every non-2xx maps to a typed
// `GitLabApiError` carrying GitLab's `message` verbatim, token-scrubbed (J8).
// 401 becomes `retry.rejected()` when a `RetrySignal` is supplied so
// `withGitLabToken` re-leases once. No retry under another identity, no admin
// token, and `DELETE /projects` does not exist here on purpose.

import { gitlabUrls } from '@open-design/contracts';

import { ProjectHistoryError, scrubCredential } from '../project-history/git.js';
import { GitLabTokenRejected, type RetrySignal } from './token-lease.js';

export type GitLabApiErrorCode =
  | 'GITLAB_FORBIDDEN'
  | 'GITLAB_UNAVAILABLE'
  | 'GITLAB_MAINTAINER_REQUIRED'
  | 'GITLAB_PROJECT_EXISTS'
  | 'GITLAB_MERGE_BLOCKED'
  | 'GITLAB_PUSH_REJECTED'
  | 'GITLAB_VISIBILITY_FORBIDDEN'
  | 'GITLAB_VISIBILITY_REJECTED';

export class GitLabApiError extends ProjectHistoryError {
  readonly httpStatus: number;
  constructor(code: GitLabApiErrorCode, status: number, message: string, httpStatus: number, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'GitLabApiError';
    this.httpStatus = httpStatus;
  }
}

export interface GitLabApiDeps {
  /** The hub's `/me.gitlab.url` snapshot (F14a); read on every call. */
  gitlabUrl: () => string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface GitLabMember { id: number; username: string; access_level: number }
export interface GitLabGroup { id: number; full_path: string; visibility: 'private' | 'internal' | 'public'; project_creation_level?: string | null }
export interface GitLabProject {
  id: number;
  path_with_namespace: string;
  web_url: string;
  default_branch: string | null;
  empty_repo: boolean;
  creator_id: number | null;
  visibility?: string;
  pages_access_level?: string;
  namespace?: { id: number; kind: 'user' | 'group'; full_path: string };
  owner?: { id: number };
  archived?: boolean;
  merge_method?: string;
  squash_option?: string;
  ci_config_path?: string | null;
  repository_access_level?: string;
  merge_requests_access_level?: string;
}
export interface GitLabRepositoryTreeEntry { id: string; name: string; path: string; type: 'blob' | 'tree' | 'commit'; mode: string }
/** Fixed DCE6 files, updated together with per-file last_commit_id preconditions. */
export type LibraryPath = 'library.fig' | 'manifest.json' | 'preview.json';
export interface GitLabLibraryApi {
  libraryFile(token: string, project: number, ref: string, file: LibraryPath, retry?: RetrySignal | null): Promise<{ encoding: string; content: string; last_commit_id: string; content_sha256: string }>;
  updateLibrary(token: string, project: number, branch: string, sha256: string, files: Record<Exclude<LibraryPath,'preview.json'>,{content:string; previous:string}>, retry?: RetrySignal | null): Promise<{ id: string }>;
}
export interface GitLabRepositoryApi {
  repositories(token: string, search: string, page: number, retry?: RetrySignal | null): Promise<GitLabProject[]>;
  projectMember(token: string, projectId: number, userId: number, retry?: RetrySignal | null): Promise<GitLabMember | null>;
  branch(token: string, projectId: number, branch: string, retry?: RetrySignal | null): Promise<{ name: string; commit: { id: string } } | null>;
  repositoryTree(token: string, projectId: number, ref: string, page: number, retry?: RetrySignal | null): Promise<GitLabRepositoryTreeEntry[]>;
  repositoryBlob(token: string, projectId: number, sha: string, retry?: RetrySignal | null): Promise<{ size: number; encoding: string; content: string }>;
}
export interface GitLabProtectedBranch { name: string; push_access_levels: Array<{ access_level: number }>; merge_access_levels: Array<{ access_level: number }>; allow_force_push?: boolean }
export interface GitLabMergeRequest {
  iid: number;
  state: 'opened' | 'merged' | 'closed' | 'locked';
  sha: string;
  web_url: string;
  author: { id: number };
  detailed_merge_status?: string;
  merge_commit_sha?: string | null;
  updated_at?: string;
  merged_at?: string | null;
  title?: string;
  description?: string;
  source_branch: string;
  target_branch: string;
}
/** F14f: CE `…/approvals`. Only `approved_by` is trusted for the count; `user_can_approve` is ignored (CE lets the author approve). */
export interface GitLabApprovalUser { id: number; username?: string; name?: string }
export interface GitLabApprovals {
  approved_by: Array<{ user: GitLabApprovalUser; approved_at?: string }>;
  approvals_required?: number;
  approvals_left?: number;
  user_has_approved?: boolean;
  user_can_approve?: boolean;
}
export interface GitLabNote { id: number; body: string; author: GitLabApprovalUser; created_at: string }
/** CE `…/versions`: one row per diff version GitLab recorded after a push; `created_at` is GitLab's own clock. */
export interface GitLabMergeRequestVersion { id: number; head_commit_sha: string; created_at: string }
export interface GitLabMetadata { version: string; enterprise?: boolean }
export interface GitLabPages { url: string }
export interface GitLabIssue {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description?: string | null;
  state: 'opened' | 'closed';
  labels: string[];
  web_url: string;
  updated_at: string;
  created_at: string;
}

export interface CreateProjectBody {
  name: string;
  path: string;
  namespace_id?: number;
  default_branch: string;
  initialize_with_readme: false;
  squash_option: 'never';
  merge_method: 'merge';
  remove_source_branch_after_merge: false;
  only_allow_merge_if_pipeline_succeeds: false;
  visibility: 'private' | 'internal' | 'public';
}

export interface ProtectBranchBody { name: string; push_access_level: number; merge_access_level: number; allow_force_push: false }
/** F14h H2: `protected_tags` rule — versions are created by Developers+ and never moved. */
export interface ProtectTagBody { name: string; create_access_level: number }
export interface GitLabProtectedTag { name: string; create_access_levels: Array<{ access_level: number }> }
export interface GitLabTag { name: string; target: string; commit?: { id: string } }

export interface GitLabApi {
  /** Anonymous provider reads used only by the isolated public repository surface. */
  publicProject(projectId: number, providerUrl?: string): Promise<GitLabProject | null>;
  publicRepositoryTree(projectId: number, ref: string, page: number, providerUrl?: string): Promise<GitLabRepositoryTreeEntry[] | null>;
  publicRawFile(projectId: number, ref: string, filePath: string, maxBytes: number, providerUrl?: string): Promise<{ bytes: Buffer; contentType: string | null } | null>;
  metadata(token: string, retry?: RetrySignal | null): Promise<GitLabMetadata>;
  groupMember(token: string, groupId: number, userId: number, retry?: RetrySignal | null): Promise<GitLabMember | null>;
  group(token: string, groupId: number, retry?: RetrySignal | null): Promise<GitLabGroup>;
  project(token: string, idOrPath: number | string, retry?: RetrySignal | null): Promise<GitLabProject | null>;
  createProject(token: string, body: CreateProjectBody, retry?: RetrySignal | null): Promise<GitLabProject>;
  /**
   * F16b: `PUT /projects/:id { visibility }` with the requester's own token.
   * 403 → `GITLAB_VISIBILITY_FORBIDDEN` (403); 400 (namespace cap, instance
   * policy, restricted level) → `GITLAB_VISIBILITY_REJECTED` (409) carrying
   * GitLab's message. GitLab, not the daemon, decides who may change it.
   */
  setProjectVisibility(token: string, projectId: number, visibility: 'private' | 'internal' | 'public', retry?: RetrySignal | null): Promise<GitLabProject>;
  /** Move an existing project into a verified destination namespace. */
  transferProject(token: string, projectId: number, namespaceId: number, retry?: RetrySignal | null): Promise<GitLabProject>;
  protectedBranch(token: string, projectId: number, name: string, retry?: RetrySignal | null): Promise<GitLabProtectedBranch | null>;
  protectBranch(token: string, projectId: number, body: ProtectBranchBody, retry?: RetrySignal | null): Promise<GitLabProtectedBranch | 'exists'>;
  unprotectBranch(token: string, projectId: number, name: string, retry?: RetrySignal | null): Promise<void>;
  /** F14h: `GET /projects/:id/protected_tags/:name`; 404 → null. */
  protectedTag(token: string, projectId: number, name: string, retry?: RetrySignal | null): Promise<GitLabProtectedTag | null>;
  /** F14h: `POST /projects/:id/protected_tags`; 409 → 'exists'. */
  protectTag(token: string, projectId: number, body: ProtectTagBody, retry?: RetrySignal | null): Promise<GitLabProtectedTag | 'exists'>;
  /** F14h: `GET /projects/:id/repository/tags/:name`; 404 → null. */
  tag(token: string, projectId: number, name: string, retry?: RetrySignal | null): Promise<GitLabTag | null>;
  pages(token: string, projectId: number, retry?: RetrySignal | null): Promise<GitLabPages | null>;
  openMergeRequest(token: string, projectId: number, source: string, target: string, retry?: RetrySignal | null): Promise<GitLabMergeRequest | null>;
  mergeRequest(token: string, projectId: number, iid: number, retry?: RetrySignal | null): Promise<GitLabMergeRequest>;
  createMergeRequest(token: string, projectId: number, body: { source_branch: string; target_branch: string; title: string; description?: string; squash: false; remove_source_branch: false }, retry?: RetrySignal | null): Promise<GitLabMergeRequest>;
  updateMergeRequest(token: string, projectId: number, iid: number, body: { title?: string; description?: string }, retry?: RetrySignal | null): Promise<GitLabMergeRequest>;
  approvals(token: string, projectId: number, iid: number, retry?: RetrySignal | null): Promise<GitLabApprovals>;
  /** `PUT …/merge { sha }`; 405/422 → `GITLAB_MERGE_BLOCKED{blocked}`, 409 sha → `{moved}`. */
  merge(token: string, projectId: number, iid: number, sha: string, retry?: RetrySignal | null): Promise<GitLabMergeRequest>;
  // F14f review surface.
  /** `GET merge_requests?state=`; every open (or merged / all) MR of the project. */
  mergeRequests(token: string, projectId: number, state: 'opened' | 'merged' | 'all', retry?: RetrySignal | null): Promise<GitLabMergeRequest[]>;
  /**
   * `POST …/approve { sha? }` (201); 403 → verbatim `GITLAB_FORBIDDEN`. With `sha`, GitLab
   * refuses (409) when the source head moved — mapped to `GITLAB_MERGE_BLOCKED{moved}`.
   */
  approve(token: string, projectId: number, iid: number, retry?: RetrySignal | null, opts?: { sha?: string }): Promise<GitLabApprovals>;
  /** `GET …/versions` (newest first); 404 → []. */
  mergeRequestVersions(token: string, projectId: number, iid: number, retry?: RetrySignal | null): Promise<GitLabMergeRequestVersion[]>;
  /** `POST …/unapprove` (201); a 404 (nothing to withdraw) resolves to the current approvals. */
  unapprove(token: string, projectId: number, iid: number, retry?: RetrySignal | null): Promise<GitLabApprovals | null>;
  createNote(token: string, projectId: number, iid: number, body: string, retry?: RetrySignal | null): Promise<GitLabNote>;
  listNotes(token: string, projectId: number, iid: number, retry?: RetrySignal | null): Promise<GitLabNote[]>;
  getIssue(token: string, projectId: number | string, iid: number, retry?: RetrySignal | null): Promise<GitLabIssue | null>;
  listIssues(
    token: string,
    projectId: number | string,
    opts?: { state?: 'opened' | 'closed' | 'all'; labels?: string; page?: number; perPage?: number },
    retry?: RetrySignal | null,
  ): Promise<GitLabIssue[]>;
  createIssue(
    token: string,
    projectId: number | string,
    body: { title: string; description?: string; labels?: string },
    retry?: RetrySignal | null,
  ): Promise<GitLabIssue>;
  updateIssue(
    token: string,
    projectId: number | string,
    iid: number,
    body: { title?: string; description?: string; labels?: string; state_event?: 'close' | 'reopen' },
    retry?: RetrySignal | null,
  ): Promise<GitLabIssue>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PUBLIC_JSON_BYTES = 2 * 1024 * 1024;
const MAX_AUTHENTICATED_JSON_BYTES = 8 * 1024 * 1024;
const MAX_AUTHENTICATED_ERROR_BYTES = 256 * 1024;
// Repository blobs carry base64 in JSON. The product's default 25 MiB file
// limit expands to about 33.4 MiB before the small JSON envelope is added.
const MAX_AUTHENTICATED_BLOB_BYTES = 40 * 1024 * 1024;

/** GitLab validation errors are `{ message: { field: [reason, ...] } }`; render them as one sentence. */
function validationMessageOf(body: unknown): string {
  const m = body && typeof body === 'object' ? (body as { message?: unknown }).message : undefined;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return Array.isArray(m) ? m.filter((x) => typeof x === 'string').join('; ') : '';
  const parts: string[] = [];
  for (const value of Object.values(m as Record<string, unknown>)) {
    if (Array.isArray(value)) parts.push(...value.filter((x): x is string => typeof x === 'string'));
    else if (typeof value === 'string') parts.push(value);
  }
  return parts.join('; ');
}

function messageOf(body: unknown): string {
  if (!body || typeof body !== 'object') return typeof body === 'string' ? body : '';
  const m = (body as { message?: unknown; error?: unknown }).message ?? (body as { error?: unknown }).error;
  if (typeof m === 'string') return m;
  if (m && typeof m === 'object') {
    try { return JSON.stringify(m); } catch { return ''; }
  }
  return '';
}

interface TransportResp { status: number; body: unknown; text: string; headers: Headers }
interface TransportCallOptions { successMaxBytes?: number }

/**
 * The one authenticated HTTP path to GitLab REST v4. `getOnly` (the #27 agent
 * read client) refuses every other method before anything is sent, so a read
 * client cannot be talked into a write even by a bug in its own code.
 */
export function createGitLabTransport(deps: GitLabApiDeps, opts: { getOnly: boolean; defaultTimeoutMs: number }) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? opts.defaultTimeoutMs;

  function apiUrl(path: string, providerUrl?: string): string {
    const base = providerUrl ?? deps.gitlabUrl();
    if (!base) throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'this hub has no GitLab configured', 0);
    return gitlabUrls({ gitlabUrl: base }).api(path);
  }

  function assertMethod(method: string): void {
    if (opts.getOnly && method !== 'GET') throw new Error(`GitLab read client refuses ${method}: only GET is allowed`);
  }

  async function call(
    token: string,
    method: string,
    path: string,
    body?: unknown,
    retry?: RetrySignal | null,
    options: TransportCallOptions = {},
  ): Promise<TransportResp> {
    assertMethod(method);
    if (typeof token !== 'string' || token.length === 0) throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'no GitLab credential leased', 0);
    const url = apiUrl(path);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ctrl.signal,
        redirect: 'manual',
      });
      const bytes = await readBoundedBody(
        res,
        res.ok ? (options.successMaxBytes ?? MAX_AUTHENTICATED_JSON_BYTES) : MAX_AUTHENTICATED_ERROR_BYTES,
        ctrl.signal,
        503,
        'GitLab response was too large',
      );
      const rawText = bytes.toString('utf8');
      const text = scrubCredential(rawText, token);
      let parsed: unknown = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch { parsed = null; }
      if (res.status === 401) {
        if (retry) throw retry.rejected();
        throw new GitLabApiError('GITLAB_FORBIDDEN', 403, 'GitLab refused the credentials', 401);
      }
      return { status: res.status, body: parsed, text, headers: res.headers };
    } catch (err) {
      if (err instanceof GitLabApiError || err instanceof GitLabTokenRejected) throw err;
      throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, `GitLab is unreachable (${method} ${path})`, 0, { retryable: true, cause: scrubCredential(err instanceof Error ? err.message : String(err), token) });
    } finally {
      clearTimeout(timer);
      // Cancel a response body left open by a timeout, cap failure or parser
      // failure even when a custom fetch implementation ignores the signal.
      ctrl.abort();
    }
  }

  /**
   * #27: a raw (non-JSON) GET that reads at most `maxBytes` and reports
   * whether more was available, instead of failing on an over-size body.
   * 404 → null; every other non-2xx is returned as `status` for the caller.
   */
  async function callRaw(
    token: string,
    path: string,
    maxBytes: number,
    retry?: RetrySignal | null,
  ): Promise<{ status: number; bytes: Buffer; truncated: boolean; size: number | null }> {
    assertMethod('GET');
    if (typeof token !== 'string' || token.length === 0) throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'no GitLab credential leased', 0);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(apiUrl(path), {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        signal: ctrl.signal,
        redirect: 'manual',
      });
      if (res.status === 401) {
        await res.body?.cancel().catch(() => undefined);
        if (retry) throw retry.rejected();
        throw new GitLabApiError('GITLAB_FORBIDDEN', 403, 'GitLab refused the credentials', 401);
      }
      const sizeHeader = res.headers.get('x-gitlab-size') ?? res.headers.get('content-length');
      const declared = sizeHeader !== null && /^\d+$/u.test(sizeHeader) ? Number(sizeHeader) : null;
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { status: res.status, bytes: Buffer.alloc(0), truncated: false, size: null };
      }
      const reader = res.body?.getReader();
      if (!reader) return { status: res.status, bytes: Buffer.alloc(0), truncated: false, size: declared ?? 0 };
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const chunk = Buffer.from(next.value);
        if (total + chunk.length > maxBytes) {
          chunks.push(chunk.subarray(0, maxBytes - total));
          total = maxBytes;
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(chunk);
        total += chunk.length;
      }
      return { status: res.status, bytes: Buffer.concat(chunks, total), truncated, size: truncated ? declared : (declared ?? total) };
    } catch (err) {
      if (err instanceof GitLabApiError || err instanceof GitLabTokenRejected) throw err;
      throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'GitLab is unreachable (GET raw file)', 0, { retryable: true, cause: scrubCredential(err instanceof Error ? err.message : String(err), token) });
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
  }

  async function readBoundedBody(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
    tooLargeStatus: 413 | 503,
    tooLargeMessage: string,
  ): Promise<Buffer> {
    const reader = response.body?.getReader();
    const declaredHeader = response.headers.get('content-length');
    const declared = declaredHeader === null ? null : Number(declaredHeader);
    if (declared !== null && Number.isFinite(declared) && declared > maxBytes) {
      if (reader) await reader.cancel().catch(() => undefined);
      throw new GitLabApiError('GITLAB_UNAVAILABLE', tooLargeStatus, tooLargeMessage, response.status);
    }
    if (!reader) return Buffer.alloc(0);

    let rejectAbort: ((reason: Error) => void) | null = null;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const onAbort = () => {
      rejectAbort?.(new Error('GitLab response timed out'));
      void reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await Promise.race([reader.read(), aborted]);
        if (signal.aborted) throw new Error('GitLab response timed out');
        if (next.done) break;
        total += next.value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw new GitLabApiError('GITLAB_UNAVAILABLE', tooLargeStatus, tooLargeMessage, response.status);
        }
        chunks.push(Buffer.from(next.value));
      }
      return Buffer.concat(chunks, total);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  return { fetchImpl, timeoutMs, apiUrl, call, callRaw, readBoundedBody };
}

export function createGitLabApi(deps: GitLabApiDeps): GitLabApi & GitLabRepositoryApi & GitLabLibraryApi {
  const { fetchImpl, timeoutMs, apiUrl, call, readBoundedBody } = createGitLabTransport(deps, { getOnly: false, defaultTimeoutMs: DEFAULT_TIMEOUT_MS });
  type Resp = TransportResp;

  async function publicFetch<T>(
    path: string,
    providerUrl: string | undefined,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const response = await fetchImpl(apiUrl(path, providerUrl), {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: ctrl.signal,
      });
      return await consume(response, ctrl.signal);
    } catch (error) {
      if (error instanceof GitLabApiError) throw error;
      throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'GitLab public read failed', 0);
    } finally {
      clearTimeout(timer);
      // Also tear down a response body that a status-only branch deliberately
      // did not consume (private/deleted repositories, provider errors).
      ctrl.abort();
    }
  }

  async function publicJson<T>(path: string, providerUrl?: string): Promise<T | null> {
    return publicFetch(path, providerUrl, async (response, signal) => {
      if (response.status === 401 || response.status === 403 || response.status === 404) return null;
      if (!response.ok) throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'GitLab public read failed', response.status);
      const bytes = await readBoundedBody(
        response,
        MAX_PUBLIC_JSON_BYTES,
        signal,
        503,
        'GitLab public response was too large',
      );
      try { return JSON.parse(bytes.toString('utf8')) as T; }
      catch { throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'GitLab returned invalid public data', response.status); }
    });
  }

  function fail(code: GitLabApiErrorCode, status: number, r: Resp, fallback: string, token: string, extra?: Record<string, unknown>): never {
    const gitlabMessage = scrubCredential(messageOf(r.body) || r.text.slice(0, 300), token);
    throw new GitLabApiError(code, status, gitlabMessage ? `GitLab: ${gitlabMessage}` : fallback, r.status, { gitlabMessage, ...(extra ?? {}) });
  }

  /** Default mapping for a read/write that has no route-specific meaning. */
  function expectOk<T>(r: Resp, token: string, path: string): T {
    if (r.status >= 200 && r.status < 300) return r.body as T;
    if (r.status === 403) fail('GITLAB_FORBIDDEN', 403, r, `GitLab forbade ${path}`, token);
    if (r.status === 404) fail('GITLAB_FORBIDDEN', 403, r, `GitLab could not find ${path}`, token);
    if (r.status >= 500 || r.status === 429) fail('GITLAB_UNAVAILABLE', 503, r, 'GitLab is temporarily unavailable', token, { retryable: true });
    fail('GITLAB_UNAVAILABLE', 502, r, `GitLab answered ${r.status} to ${path}`, token);
  }

  const enc = (s: string) => encodeURIComponent(s);

  return {
    async publicProject(projectId, providerUrl) {
      return publicJson<GitLabProject>(`projects/${projectId}`, providerUrl);
    },
    async publicRepositoryTree(projectId, ref, page, providerUrl) {
      return publicJson<GitLabRepositoryTreeEntry[]>(`projects/${projectId}/repository/tree?ref=${enc(ref)}&recursive=true&per_page=100&page=${page}`, providerUrl);
    },
    async publicRawFile(projectId, ref, filePath, maxBytes, providerUrl) {
      return publicFetch(
        `projects/${projectId}/repository/files/${enc(filePath)}/raw?ref=${enc(ref)}`,
        providerUrl,
        async (response, signal) => {
          if (response.status === 401 || response.status === 403 || response.status === 404) return null;
          if (!response.ok) throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'GitLab public file read failed', response.status);
          const bytes = await readBoundedBody(
            response,
            maxBytes,
            signal,
            413,
            'GitLab public file is too large',
          );
          return { bytes, contentType: response.headers.get('content-type') };
        },
      );
    },
    async libraryFile(token, project, ref, file, retry) {
      const query = new URLSearchParams({ ref });
      const path = 'projects/' + project + '/repository/files/' + enc('dce6/' + file) + '?' + query;
      return expectOk<Awaited<ReturnType<GitLabLibraryApi['libraryFile']>>>(await call(token, 'GET', path, undefined, retry), token, 'library file');
    },
    async updateLibrary(token, project, branch, sha256, files, retry) {
      const actions = (['library.fig', 'manifest.json'] as const).map(name => ({
        action: 'update', file_path: 'dce6/' + name, encoding: 'base64',
        content: files[name].content, last_commit_id: files[name].previous,
      }));
      const result = await call(token, 'POST', 'projects/' + project + '/repository/commits', {
        branch, commit_message: 'Publish DCE6 library ' + sha256.slice(0,12), actions,
      }, retry);
      if (result.status === 400 || result.status === 409) throw new GitLabApiError('GITLAB_PUSH_REJECTED',409,'GitLab 拒绝了组件库更新，请刷新后核对文件版本和分支权限。',result.status);
      return expectOk<{id:string}>(result, token, 'library update');
    },
    async repositories(token, search, page, retry) {
      const query = new URLSearchParams({ membership: 'true', min_access_level: '40', archived: 'false', per_page: '100', page: String(page), search });
      return expectOk<GitLabProject[]>(await call(token, 'GET', `projects?${query}`, undefined, retry), token, 'repositories');
    },
    async projectMember(token, projectId, userId, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/members/all/${userId}`, undefined, retry);
      return r.status === 404 ? null : expectOk<GitLabMember>(r, token, 'project member');
    },
    async branch(token, projectId, name, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/repository/branches/${enc(name)}`, undefined, retry);
      return r.status === 404 ? null : expectOk<{ name: string; commit: { id: string } }>(r, token, 'branch');
    },
    async repositoryTree(token, projectId, ref, page, retry) {
      const query = new URLSearchParams({ ref, recursive: 'true', per_page: '100', page: String(page) });
      return expectOk<GitLabRepositoryTreeEntry[]>(await call(token, 'GET', `projects/${projectId}/repository/tree?${query}`, undefined, retry), token, 'repository tree');
    },
    async repositoryBlob(token, projectId, sha, retry) {
      return expectOk<{ size: number; encoding: string; content: string }>(await call(
        token,
        'GET',
        `projects/${projectId}/repository/blobs/${enc(sha)}`,
        undefined,
        retry,
        { successMaxBytes: MAX_AUTHENTICATED_BLOB_BYTES },
      ), token, 'repository blob');
    },
    async metadata(token, retry) {
      const r = await call(token, 'GET', 'metadata', undefined, retry);
      if (r.status === 404 || r.status === 403) return { version: '0.0.0', enterprise: false };
      return expectOk<GitLabMetadata>(r, token, 'metadata');
    },
    async groupMember(token, groupId, userId, retry) {
      const r = await call(token, 'GET', `groups/${groupId}/members/all/${userId}`, undefined, retry);
      if (r.status === 404) return null;
      return expectOk<GitLabMember>(r, token, 'group member');
    },
    async group(token, groupId, retry) {
      return expectOk<GitLabGroup>(await call(token, 'GET', `groups/${groupId}`, undefined, retry), token, 'group');
    },
    async project(token, idOrPath, retry) {
      const r = await call(token, 'GET', `projects/${typeof idOrPath === 'number' ? idOrPath : enc(idOrPath)}`, undefined, retry);
      if (r.status === 404) return null;
      return expectOk<GitLabProject>(r, token, 'project');
    },
    async createProject(token, body, retry) {
      const r = await call(token, 'POST', 'projects', body, retry);
      if (r.status === 201 || r.status === 200) return r.body as GitLabProject;
      if (r.status === 400 && /has already been taken/iu.test(r.text)) fail('GITLAB_PROJECT_EXISTS', 409, r, 'a GitLab project already exists at that path', token);
      if (r.status === 403) fail('GITLAB_MAINTAINER_REQUIRED', 403, r, 'this team does not let you create projects in it', token);
      return expectOk<GitLabProject>(r, token, 'create project');
    },
    async setProjectVisibility(token, projectId, visibility, retry) {
      const r = await call(token, 'PUT', `projects/${projectId}`, { visibility }, retry);
      if (r.status === 200) return r.body as GitLabProject;
      if (r.status === 403) fail('GITLAB_VISIBILITY_FORBIDDEN', 403, r, 'you need to be a Maintainer of this GitLab repository to change its visibility', token);
      if (r.status === 400 || r.status === 422) {
        const flattened = validationMessageOf(r.body);
        fail('GITLAB_VISIBILITY_REJECTED', 409, flattened ? { ...r, body: { message: flattened } } : r, 'GitLab refused this visibility', token);
      }
      return expectOk<GitLabProject>(r, token, 'project visibility');
    },
    async transferProject(token, projectId, namespaceId, retry) {
      const r = await call(token, 'PUT', `projects/${projectId}/transfer`, { namespace: namespaceId }, retry);
      if (r.status === 403) fail('GITLAB_MAINTAINER_REQUIRED', 403, r, 'you need to be able to manage the destination team to move this project', token);
      return expectOk<GitLabProject>(r, token, 'transfer project');
    },
    async protectedBranch(token, projectId, name, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/protected_branches/${enc(name)}`, undefined, retry);
      if (r.status === 404) return null;
      return expectOk<GitLabProtectedBranch>(r, token, 'protected branch');
    },
    async protectBranch(token, projectId, body, retry) {
      const r = await call(token, 'POST', `projects/${projectId}/protected_branches`, body, retry);
      if (r.status === 201 || r.status === 200) return r.body as GitLabProtectedBranch;
      if (r.status === 409) return 'exists';
      if (r.status === 403) fail('GITLAB_MAINTAINER_REQUIRED', 403, r, 'you need to be able to manage this team\'s settings to protect the team version', token);
      return expectOk<GitLabProtectedBranch>(r, token, 'protect branch');
    },
    async unprotectBranch(token, projectId, name, retry) {
      const r = await call(token, 'DELETE', `projects/${projectId}/protected_branches/${enc(name)}`, undefined, retry);
      if (r.status === 204 || r.status === 200 || r.status === 404) return;
      if (r.status === 403) fail('GITLAB_MAINTAINER_REQUIRED', 403, r, 'you need to be able to manage this team\'s settings', token);
      expectOk(r, token, 'unprotect branch');
    },
    async protectedTag(token, projectId, name, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/protected_tags/${enc(name)}`, undefined, retry);
      if (r.status === 404) return null;
      return expectOk<GitLabProtectedTag>(r, token, 'protected tag');
    },
    async protectTag(token, projectId, body, retry) {
      const r = await call(token, 'POST', `projects/${projectId}/protected_tags`, body, retry);
      if (r.status === 201 || r.status === 200) return r.body as GitLabProtectedTag;
      if (r.status === 409) return 'exists';
      if (r.status === 403) fail('GITLAB_MAINTAINER_REQUIRED', 403, r, 'you need to be able to manage this team\'s settings to protect published versions', token);
      return expectOk<GitLabProtectedTag>(r, token, 'protect tag');
    },
    async tag(token, projectId, name, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/repository/tags/${enc(name)}`, undefined, retry);
      if (r.status === 404) return null;
      return expectOk<GitLabTag>(r, token, 'tag');
    },
    async pages(token, projectId, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/pages`, undefined, retry);
      if (r.status === 404 || r.status === 403) return null;
      return expectOk<GitLabPages>(r, token, 'pages');
    },
    async openMergeRequest(token, projectId, source, target, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/merge_requests?source_branch=${enc(source)}&target_branch=${enc(target)}&state=opened`, undefined, retry);
      const list = expectOk<GitLabMergeRequest[]>(r, token, 'merge requests');
      return Array.isArray(list) && list.length > 0 ? list[0]! : null;
    },
    async mergeRequest(token, projectId, iid, retry) {
      return expectOk<GitLabMergeRequest>(await call(token, 'GET', `projects/${projectId}/merge_requests/${iid}`, undefined, retry), token, 'merge request');
    },
    async createMergeRequest(token, projectId, body, retry) {
      const r = await call(token, 'POST', `projects/${projectId}/merge_requests`, body, retry);
      if (r.status === 201 || r.status === 200) return r.body as GitLabMergeRequest;
      if (r.status === 409) fail('GITLAB_MERGE_BLOCKED', 409, r, 'a review for this work already exists', token, { reason: 'blocked' });
      return expectOk<GitLabMergeRequest>(r, token, 'create merge request');
    },
    async updateMergeRequest(token, projectId, iid, body, retry) {
      return expectOk<GitLabMergeRequest>(await call(token, 'PUT', `projects/${projectId}/merge_requests/${iid}`, body, retry), token, 'update merge request');
    },
    async approvals(token, projectId, iid, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/merge_requests/${iid}/approvals`, undefined, retry);
      if (r.status === 404) return { approved_by: [], approvals_required: 0 };
      const body = expectOk<GitLabApprovals>(r, token, 'approvals');
      return { approved_by: Array.isArray(body?.approved_by) ? body.approved_by : [], approvals_required: body?.approvals_required ?? 0 };
    },
    async merge(token, projectId, iid, sha, retry) {
      const r = await call(token, 'PUT', `projects/${projectId}/merge_requests/${iid}/merge`, { sha, squash: false, should_remove_source_branch: false, merge_when_pipeline_succeeds: false }, retry);
      if (r.status === 200) return r.body as GitLabMergeRequest;
      if (r.status === 405 || r.status === 422) fail('GITLAB_MERGE_BLOCKED', 409, r, 'the team version changed; publish again', token, { reason: 'blocked' });
      if (r.status === 409) fail('GITLAB_MERGE_BLOCKED', 409, r, 'your work changed while publishing; publish again', token, { reason: 'moved' });
      if (r.status === 403) fail('GITLAB_FORBIDDEN', 403, r, 'GitLab did not allow this merge', token);
      if (r.status === 401) throw retry ? retry.rejected() : new GitLabTokenRejected();
      return expectOk<GitLabMergeRequest>(r, token, 'merge');
    },
    async mergeRequests(token, projectId, state, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/merge_requests?state=${state}&per_page=100`, undefined, retry);
      const list = expectOk<GitLabMergeRequest[]>(r, token, 'merge requests');
      return Array.isArray(list) ? list : [];
    },
    async approve(token, projectId, iid, retry, opts) {
      const r = await call(token, 'POST', `projects/${projectId}/merge_requests/${iid}/approve`, opts?.sha ? { sha: opts.sha } : {}, retry);
      if (r.status === 201 || r.status === 200) return { approved_by: Array.isArray((r.body as GitLabApprovals)?.approved_by) ? (r.body as GitLabApprovals).approved_by : [] };
      if (r.status === 403) fail('GITLAB_FORBIDDEN', 403, r, 'GitLab did not allow this approval', token);
      if (r.status === 409 && opts?.sha) fail('GITLAB_MERGE_BLOCKED', 409, r, 'this work moved since you opened it; refresh to review the latest', token, { reason: 'moved' });
      if (r.status === 401) throw retry ? retry.rejected() : new GitLabTokenRejected();
      return expectOk<GitLabApprovals>(r, token, 'approve');
    },
    async unapprove(token, projectId, iid, retry) {
      const r = await call(token, 'POST', `projects/${projectId}/merge_requests/${iid}/unapprove`, {}, retry);
      if (r.status === 201 || r.status === 200) return { approved_by: Array.isArray((r.body as GitLabApprovals)?.approved_by) ? (r.body as GitLabApprovals).approved_by : [] };
      if (r.status === 404) return null;
      if (r.status === 403) fail('GITLAB_FORBIDDEN', 403, r, 'GitLab did not allow withdrawing this approval', token);
      return expectOk<GitLabApprovals>(r, token, 'unapprove');
    },
    async createNote(token, projectId, iid, body, retry) {
      const r = await call(token, 'POST', `projects/${projectId}/merge_requests/${iid}/notes`, { body }, retry);
      if (r.status === 201 || r.status === 200) return r.body as GitLabNote;
      return expectOk<GitLabNote>(r, token, 'create note');
    },
    async mergeRequestVersions(token, projectId, iid, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/merge_requests/${iid}/versions?per_page=100`, undefined, retry);
      if (r.status === 404) return [];
      const list = expectOk<GitLabMergeRequestVersion[]>(r, token, 'merge request versions');
      return Array.isArray(list) ? list : [];
    },
    async listNotes(token, projectId, iid, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/merge_requests/${iid}/notes?per_page=100&sort=asc&order_by=created_at`, undefined, retry);
      if (r.status === 404) return [];
      const list = expectOk<GitLabNote[]>(r, token, 'notes');
      return Array.isArray(list) ? list : [];
    },
    async getIssue(token, projectId, iid, retry) {
      const proj = typeof projectId === 'number' ? projectId : enc(projectId);
      const r = await call(token, 'GET', `projects/${proj}/issues/${iid}`, undefined, retry);
      if (r.status === 404) return null;
      return expectOk<GitLabIssue>(r, token, 'issue');
    },
    async listIssues(token, projectId, opts, retry) {
      const proj = typeof projectId === 'number' ? projectId : enc(projectId);
      const query = new URLSearchParams();
      if (opts?.state) query.set('state', opts.state);
      if (opts?.labels) query.set('labels', opts.labels);
      query.set('page', String(opts?.page ?? 1));
      query.set('per_page', String(opts?.perPage ?? 50));
      const r = await call(token, 'GET', `projects/${proj}/issues?${query}`, undefined, retry);
      if (r.status === 404) return [];
      const list = expectOk<GitLabIssue[]>(r, token, 'issues');
      return Array.isArray(list) ? list : [];
    },
    async createIssue(token, projectId, body, retry) {
      const proj = typeof projectId === 'number' ? projectId : enc(projectId);
      const r = await call(token, 'POST', `projects/${proj}/issues`, body, retry);
      if (r.status === 201 || r.status === 200) return r.body as GitLabIssue;
      return expectOk<GitLabIssue>(r, token, 'create issue');
    },
    async updateIssue(token, projectId, iid, body, retry) {
      const proj = typeof projectId === 'number' ? projectId : enc(projectId);
      const r = await call(token, 'PUT', `projects/${proj}/issues/${iid}`, body, retry);
      if (r.status === 200) return r.body as GitLabIssue;
      return expectOk<GitLabIssue>(r, token, 'update issue');
    },
  };
}

// ---------------------------------------------------------------------------
// #27 G1 — the agent read client (specs/current/agent-gitlab-access.md §1.3).
// `services/gitlab/agent-read/` may depend on THIS type only, never on
// `GitLabApi` (guard "agent gitlab read seam"). Its transport is GET-only.
// 403 and 404 on the repository itself are indistinguishable by design: both
// throw `GITLAB_FORBIDDEN` with one fixed message and no GitLab text.

export interface GitLabPage<T> { items: T[]; nextPage: number | null }
export interface GitLabRefCommit { name: string; commit: { id: string }; default?: boolean }
export interface GitLabReadIssue {
  iid: number;
  title: string;
  state: string;
  web_url: string;
  labels?: string[];
  updated_at: string;
  description?: string | null;
}
export interface GitLabReadMergeRequest {
  iid: number;
  title: string;
  state: string;
  web_url: string;
  source_branch: string;
  target_branch: string;
  updated_at: string;
  description?: string | null;
  sha: string;
}
export interface GitLabReadNote { body: string; author?: { username?: string }; created_at: string; system?: boolean }
export interface GitLabReadDiff { old_path: string; new_path: string; diff: string }
export interface GitLabRawFile { bytes: Buffer; truncated: boolean; size: number | null }

export interface GitLabReadApi {
  /** 403 / 404 → null. */
  project(token: string, idOrPath: number | string, retry?: RetrySignal | null): Promise<GitLabProject | null>;
  /** Projects the token can see whose name or namespace matches `search`. */
  searchProjects(token: string, search: string, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabProject>>;
  branch(token: string, projectId: number, name: string, retry?: RetrySignal | null): Promise<GitLabRefCommit | null>;
  tag(token: string, projectId: number, name: string, retry?: RetrySignal | null): Promise<GitLabRefCommit | null>;
  commit(token: string, projectId: number, sha: string, retry?: RetrySignal | null): Promise<{ id: string } | null>;
  branches(token: string, projectId: number, search: string, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabRefCommit>>;
  tags(token: string, projectId: number, search: string, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabRefCommit>>;
  /** 404 (unknown path at that commit) → null. */
  tree(token: string, projectId: number, sha: string, path: string, recursive: boolean, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabRepositoryTreeEntry> | null>;
  /** At most `maxBytes`; 404 → null. */
  rawFile(token: string, projectId: number, filePath: string, sha: string, maxBytes: number, retry?: RetrySignal | null): Promise<GitLabRawFile | null>;
  issues(token: string, projectId: number, query: { state?: string; search?: string }, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabReadIssue>>;
  issue(token: string, projectId: number, iid: number, retry?: RetrySignal | null): Promise<GitLabReadIssue | null>;
  issueNotes(token: string, projectId: number, iid: number, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabReadNote>>;
  mergeRequestList(token: string, projectId: number, query: { state?: string; search?: string }, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabReadMergeRequest>>;
  mergeRequestDetail(token: string, projectId: number, iid: number, retry?: RetrySignal | null): Promise<GitLabReadMergeRequest | null>;
  mergeRequestNotes(token: string, projectId: number, iid: number, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabReadNote>>;
  mergeRequestDiffs(token: string, projectId: number, iid: number, page: number, perPage: number, retry?: RetrySignal | null): Promise<GitLabPage<GitLabReadDiff>>;
}

const READ_TIMEOUT_MS = 20_000;
const REPO_UNAVAILABLE_MESSAGE = 'the repository does not exist or your GitLab account cannot read it';

export function createGitLabReadApi(deps: GitLabApiDeps): GitLabReadApi {
  const { call, callRaw } = createGitLabTransport(deps, { getOnly: true, defaultTimeoutMs: READ_TIMEOUT_MS });
  const enc = (s: string) => encodeURIComponent(s);

  function nextPageOf(headers: Headers): number | null {
    const raw = headers.get('x-next-page');
    return raw && /^[1-9]\d*$/u.test(raw) ? Number(raw) : null;
  }

  /** Unreadable repository: one code, one message, nothing from GitLab's body. */
  function unavailable(httpStatus: number): never {
    throw new GitLabApiError('GITLAB_FORBIDDEN', 403, REPO_UNAVAILABLE_MESSAGE, httpStatus);
  }

  function upstream(r: TransportResp, what: string): never {
    if (r.status === 429 || r.status >= 500) throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'GitLab is temporarily unavailable', r.status, { retryable: true });
    throw new GitLabApiError('GITLAB_UNAVAILABLE', 502, `GitLab answered ${r.status} to ${what}`, r.status);
  }

  async function getOrNull<T>(token: string, path: string, what: string, retry?: RetrySignal | null): Promise<T | null> {
    const r = await call(token, 'GET', path, undefined, retry);
    if (r.status >= 200 && r.status < 300) return r.body as T;
    if (r.status === 404) return null;
    if (r.status === 403) unavailable(403);
    return upstream(r, what);
  }

  /**
   * Lists are only ever requested after the repository itself was read in the
   * same lease, so a 404 here means the repository (or its feature, e.g.
   * issues turned off) vanished or became unreadable between the two calls:
   * it maps to the same unreadable-repository error as a 403, never an empty page.
   */
  async function getPage<T>(token: string, path: string, what: string, retry?: RetrySignal | null): Promise<GitLabPage<T>> {
    const r = await call(token, 'GET', path, undefined, retry);
    if (r.status >= 200 && r.status < 300) return { items: Array.isArray(r.body) ? (r.body as T[]) : [], nextPage: nextPageOf(r.headers) };
    if (r.status === 403 || r.status === 404) unavailable(r.status);
    return upstream(r, what);
  }

  const pageQuery = (page: number, perPage: number, extra: Record<string, string | undefined> = {}) => {
    const q = new URLSearchParams({ page: String(page), per_page: String(perPage) });
    for (const [key, value] of Object.entries(extra)) if (value !== undefined && value !== '') q.set(key, value);
    return q.toString();
  };

  return {
    async project(token, idOrPath, retry) {
      const r = await call(token, 'GET', `projects/${typeof idOrPath === 'number' ? idOrPath : enc(idOrPath)}`, undefined, retry);
      if (r.status >= 200 && r.status < 300) return r.body as GitLabProject;
      if (r.status === 403 || r.status === 404) return null;
      return upstream(r, 'project');
    },
    async searchProjects(token, search, page, perPage, retry) {
      const query = pageQuery(page, perPage, { search, search_namespaces: search ? 'true' : undefined, order_by: 'last_activity_at', simple: 'false' });
      return getPage<GitLabProject>(token, `projects?${query}`, 'project search', retry);
    },
    async branch(token, projectId, name, retry) {
      return getOrNull<GitLabRefCommit>(token, `projects/${projectId}/repository/branches/${enc(name)}`, 'branch', retry);
    },
    async tag(token, projectId, name, retry) {
      return getOrNull<GitLabRefCommit>(token, `projects/${projectId}/repository/tags/${enc(name)}`, 'tag', retry);
    },
    async commit(token, projectId, sha, retry) {
      return getOrNull<{ id: string }>(token, `projects/${projectId}/repository/commits/${enc(sha)}`, 'commit', retry);
    },
    async branches(token, projectId, search, page, perPage, retry) {
      return getPage<GitLabRefCommit>(token, `projects/${projectId}/repository/branches?${pageQuery(page, perPage, { search })}`, 'branches', retry);
    },
    async tags(token, projectId, search, page, perPage, retry) {
      return getPage<GitLabRefCommit>(token, `projects/${projectId}/repository/tags?${pageQuery(page, perPage, { search, order_by: 'updated' })}`, 'tags', retry);
    },
    async tree(token, projectId, sha, path, recursive, page, perPage, retry) {
      const r = await call(token, 'GET', `projects/${projectId}/repository/tree?${pageQuery(page, perPage, { ref: sha, path: path || undefined, recursive: recursive ? 'true' : undefined })}`, undefined, retry);
      if (r.status >= 200 && r.status < 300) return { items: Array.isArray(r.body) ? (r.body as GitLabRepositoryTreeEntry[]) : [], nextPage: nextPageOf(r.headers) };
      if (r.status === 404) return null;
      if (r.status === 403) unavailable(403);
      return upstream(r, 'repository tree');
    },
    async rawFile(token, projectId, filePath, sha, maxBytes, retry) {
      const r = await callRaw(token, `projects/${projectId}/repository/files/${enc(filePath)}/raw?ref=${enc(sha)}`, maxBytes, retry);
      if (r.status >= 200 && r.status < 300) return { bytes: r.bytes, truncated: r.truncated, size: r.size };
      if (r.status === 404) return null;
      if (r.status === 403) unavailable(403);
      if (r.status === 429 || r.status >= 500) throw new GitLabApiError('GITLAB_UNAVAILABLE', 503, 'GitLab is temporarily unavailable', r.status, { retryable: true });
      throw new GitLabApiError('GITLAB_UNAVAILABLE', 502, `GitLab answered ${r.status} to raw file`, r.status);
    },
    async issues(token, projectId, query, page, perPage, retry) {
      return getPage<GitLabReadIssue>(token, `projects/${projectId}/issues?${pageQuery(page, perPage, { state: query.state, search: query.search, order_by: 'updated_at' })}`, 'issues', retry);
    },
    async issue(token, projectId, iid, retry) {
      return getOrNull<GitLabReadIssue>(token, `projects/${projectId}/issues/${iid}`, 'issue', retry);
    },
    async issueNotes(token, projectId, iid, page, perPage, retry) {
      return getPage<GitLabReadNote>(token, `projects/${projectId}/issues/${iid}/notes?${pageQuery(page, perPage, { sort: 'asc', order_by: 'created_at' })}`, 'issue notes', retry);
    },
    async mergeRequestList(token, projectId, query, page, perPage, retry) {
      return getPage<GitLabReadMergeRequest>(token, `projects/${projectId}/merge_requests?${pageQuery(page, perPage, { state: query.state, search: query.search, order_by: 'updated_at' })}`, 'merge requests', retry);
    },
    async mergeRequestDetail(token, projectId, iid, retry) {
      return getOrNull<GitLabReadMergeRequest>(token, `projects/${projectId}/merge_requests/${iid}`, 'merge request', retry);
    },
    async mergeRequestNotes(token, projectId, iid, page, perPage, retry) {
      return getPage<GitLabReadNote>(token, `projects/${projectId}/merge_requests/${iid}/notes?${pageQuery(page, perPage, { sort: 'asc', order_by: 'created_at' })}`, 'merge request notes', retry);
    },
    async mergeRequestDiffs(token, projectId, iid, page, perPage, retry) {
      return getPage<GitLabReadDiff>(token, `projects/${projectId}/merge_requests/${iid}/diffs?${pageQuery(page, perPage)}`, 'merge request diffs', retry);
    },
  };
}
