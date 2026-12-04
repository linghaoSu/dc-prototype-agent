/**
 * #27 G1 — agent read-only GitLab access DTOs (specs/current/agent-gitlab-access.md §2.3).
 *
 * Every endpoint under `/api/gitlab/*` answers one of these shapes; the CLI
 * (`od gitlab …`), the MCP `gitlab_*` tools and the web UI all consume them.
 * Text content (files, issue/MR bodies, notes, diffs) is UNTRUSTED data: this
 * layer carries it verbatim and never interprets it.
 */

export type GitLabReadVerb = 'resolve' | 'refs' | 'tree' | 'read' | 'clone' | 'issue' | 'mr';
export const GITLAB_READ_VERBS: readonly GitLabReadVerb[] = ['resolve', 'refs', 'tree', 'read', 'clone', 'issue', 'mr'];

export interface GitLabRepoRef {
  repositoryId: number;
  pathWithNamespace: string;
  webUrl: string;
  defaultBranch: string | null;
  visibility: 'private' | 'internal' | 'public';
  archived: boolean;
  /** The resolved repository is the current Design Loom project's own repository. */
  isOwnProject: boolean;
}

export type GitLabReferenceTarget =
  | { kind: 'repository' }
  | { kind: 'tree' | 'file'; path: string }
  | { kind: 'commit'; sha: string }
  | { kind: 'issue' | 'merge-request'; iid: number };

export interface GitLabRepoResolution {
  repository: GitLabRepoRef;
  /** Branch or tag name; null for a commit target. */
  ref: string | null;
  /** The pinned commit. Empty only for a repository that has no commits yet. */
  sha: string;
  target: GitLabReferenceTarget;
  resolvedBy: 'url' | 'path' | 'id' | 'suffix' | 'reference-syntax';
}

export interface GitLabResolveRequest {
  /** `isOwnProject` comes from the calling run's tool token, never from the request. */
  reference: string;
}

/** `details` of a `GITLAB_REF_AMBIGUOUS` error. At most 10 candidates. */
export interface GitLabAmbiguousDetails {
  candidates: GitLabRepoRef[];
}

export interface GitLabReposResponse {
  items: GitLabRepoRef[];
  nextCursor: string | null;
}

export interface GitLabRefRow {
  kind: 'branch' | 'tag';
  name: string;
  sha: string;
  isDefault: boolean;
}

export interface GitLabRefsResponse {
  repository: GitLabRepoRef;
  items: GitLabRefRow[];
  nextCursor: string | null;
}

export interface GitLabTreeEntry {
  path: string;
  type: 'blob' | 'tree' | 'submodule' | 'symlink';
  size?: number;
}

export interface GitLabTreeResponse {
  repository: GitLabRepoRef;
  ref: string | null;
  sha: string;
  entries: GitLabTreeEntry[];
  nextCursor: string | null;
  truncated: boolean;
}

export interface GitLabReadFilesRequest {
  ref?: string;
  paths: string[];
  maxBytesPerFile?: number;
  /** Return binary files base64-encoded (the CLI sets it for `--out`); otherwise they are `status:'binary'`. */
  includeBinary?: boolean;
}

export interface GitLabReadFile {
  path: string;
  status: 'ok' | 'not_found' | 'too_large' | 'binary' | 'skipped';
  encoding?: 'utf8' | 'base64';
  content?: string;
  size?: number;
  truncated?: boolean;
}

export interface GitLabReadFilesResponse {
  repository: GitLabRepoRef;
  ref: string | null;
  sha: string;
  files: GitLabReadFile[];
}

export interface GitLabCloneRequest {
  /** Branch, tag or commit; the default branch when absent. */
  ref?: string;
  /** Materialize only this subtree (the fetch is still the whole depth-1 tree). */
  path?: string;
}

export interface GitLabCloneResponse {
  repository: GitLabRepoRef;
  sha: string;
  /** Agent-visible path under the run's scratch dir; a read-only snapshot without `.git`. */
  subjectPath: string;
  files: number;
  bytes: number;
  skipped: Array<{ path: string; reason: GitLabCloneSkipReason }>;
  /** The snapshot was already in this run's scratch directory (same repository and commit). */
  reused?: boolean;
  /**
   * How long `subjectPath` exists: `'run'` — removed when this run ends. A
   * later turn (a new run, even in the same conversation and native session)
   * must clone again instead of reusing the path.
   */
  lifetime?: 'run';
}

export type GitLabCloneSkipReason = 'too_large' | 'symlink' | 'submodule' | 'lfs_pointer' | 'reserved' | 'limit' | 'secret_like';

/**
 * §6 result side: one `gitlab_read` run diagnostic per read lease (and per
 * pre-resolution). Names only — never file content, never a credential.
 */
export interface GitLabReadDiagnostic {
  type: 'gitlab_read';
  verb: GitLabReadVerb;
  repository: { id: number | null; pathWithNamespace: string | null };
  sha: string | null;
  files: number | null;
  bytes: number | null;
  outcome: 'ok' | 'error';
  code: string | null;
  /** `true` when the daemon resolved a reference from the user's message before the run. */
  preResolution?: boolean;
}

export interface GitLabNoteView {
  author: string;
  body: string;
  createdAt: string;
  system: boolean;
}

export interface GitLabIssueSummary {
  iid: number;
  title: string;
  state: string;
  webUrl: string;
  labels: string[];
  updatedAt: string;
}

export interface GitLabIssueDetail extends GitLabIssueSummary {
  description: string;
  notes?: GitLabNoteView[];
  notesTruncated?: boolean;
}

export interface GitLabMergeRequestSummary {
  iid: number;
  title: string;
  state: string;
  webUrl: string;
  sourceBranch: string;
  targetBranch: string;
  updatedAt: string;
}

export interface GitLabMergeRequestDiff {
  oldPath: string;
  newPath: string;
  diff: string;
  truncated: boolean;
}

export interface GitLabMergeRequestDetail extends GitLabMergeRequestSummary {
  description: string;
  sha: string;
  notes?: GitLabNoteView[];
  notesTruncated?: boolean;
  diffs?: GitLabMergeRequestDiff[];
  diffsTruncated?: boolean;
}

export interface GitLabIssuesResponse {
  repository: GitLabRepoRef;
  items: GitLabIssueSummary[];
  nextCursor: string | null;
}

export interface GitLabIssueResponse {
  repository: GitLabRepoRef;
  issue: GitLabIssueDetail;
}

export interface GitLabMergeRequestsResponse {
  repository: GitLabRepoRef;
  items: GitLabMergeRequestSummary[];
  nextCursor: string | null;
}

export interface GitLabMergeRequestResponse {
  repository: GitLabRepoRef;
  mergeRequest: GitLabMergeRequestDetail;
}

/**
 * One row of "what did agents read with my GitLab account" (hub `secret_read`
 * rows with `operation:'read'`). The hub records what the daemon claimed BEFORE
 * the read: a repository reached by its path has no id yet, and a search
 * (`resolve` by suffix) has neither.
 */
export interface GitLabAgentReadRow {
  at: string;
  verb: GitLabReadVerb;
  repository: { id: number | null; pathWithNamespace: string | null };
  ref: string | null;
  odProjectId: string | null;
  runId: string | null;
}

export interface GitLabAgentReadsResponse {
  items: GitLabAgentReadRow[];
  nextCursor: string | null;
}

export const GITLAB_READ_ERROR_CODES = [
  'GITLAB_READ_DISABLED',
  'GITLAB_READ_NOT_CONFIGURED',
  'GITLAB_HOST_NOT_CONFIGURED',
  'GITLAB_REPO_UNAVAILABLE',
  'GITLAB_REF_NOT_FOUND',
  'GITLAB_REF_AMBIGUOUS',
  'GITLAB_READ_TOO_LARGE',
  'GITLAB_READ_RATE_LIMITED',
  'GITLAB_READ_RUN_REQUIRED',
  'GITLAB_READ_CONFIG_LOCAL_ONLY',
] as const;
export type GitLabReadErrorCode = (typeof GITLAB_READ_ERROR_CODES)[number];

/** §7 limits. Daemon constants; env may lower some of them, never raise or disable. */
export const GITLAB_READ_LIMITS = {
  maxPathsPerRead: 20,
  maxBytesPerFile: 1024 * 1024,
  treePageSize: 100,
  treeRecursiveMax: 5000,
  listPageSize: 50,
  reposPageSize: 20,
  maxNotes: 200,
  maxDiffBytes: 2 * 1024 * 1024,
  leasesPerMinutePerRun: 30,
  concurrentLeasesPerRun: 2,
  maxCandidates: 10,
} as const;

/** §7 clone-ro limits (daemon constants; env may lower them, never raise or disable). */
export const GITLAB_CLONE_LIMITS = {
  maxFileBytes: 5 * 1024 * 1024,
  maxBytes: 200 * 1024 * 1024,
  maxFiles: 20_000,
  maxRunBytes: 500 * 1024 * 1024,
  maxRunSnapshots: 5,
  fetchTimeoutMs: 120_000,
} as const;

/** `OD_AGENT_GITLAB_READ`. Unset → `on`; any value other than on/off fails daemon boot. */
export type AgentGitLabReadMode = 'on' | 'off';

export function parseAgentGitLabReadMode(raw: string | undefined): AgentGitLabReadMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value) return 'on';
  if (value === 'on' || value === 'off') return value;
  throw new Error(`Invalid OD_AGENT_GITLAB_READ "${raw}", expected one of: on, off`);
}

/** The daemon routes, shared by the CLI, MCP tools and web. `repo` is a path, id or any §3.1 form. */
export const GITLAB_READ_PATHS = {
  resolve: '/api/gitlab/resolve',
  repos: '/api/gitlab/repos',
  agentReads: '/api/gitlab/agent-reads',
  refs: (repo: string) => `/api/gitlab/repos/${encodeURIComponent(repo)}/refs`,
  tree: (repo: string) => `/api/gitlab/repos/${encodeURIComponent(repo)}/tree`,
  readFiles: (repo: string) => `/api/gitlab/repos/${encodeURIComponent(repo)}/files/read`,
  /** Run tool token only (`gitlab:clone`). */
  clone: (repo: string) => `/api/gitlab/repos/${encodeURIComponent(repo)}/clone`,
  issues: (repo: string) => `/api/gitlab/repos/${encodeURIComponent(repo)}/issues`,
  issue: (repo: string, iid: number) => `/api/gitlab/repos/${encodeURIComponent(repo)}/issues/${iid}`,
  mergeRequests: (repo: string) => `/api/gitlab/repos/${encodeURIComponent(repo)}/merge-requests`,
  mergeRequest: (repo: string, iid: number) => `/api/gitlab/repos/${encodeURIComponent(repo)}/merge-requests/${iid}`,
  /** G3 — single-user read source (`od gitlab config`, Settings → Integrations → GitLab). */
  config: '/api/gitlab/read-config',
  /** G3 — single-user: try the chosen tool's login against GitLab once (`od gitlab config show --check`). */
  configCheck: '/api/gitlab/read-config/check',
  /** G3 — whether agent GitLab reads are available to the caller right now (UI gates, prompt gate). */
  status: '/api/gitlab/read-status',
} as const;

// ─── G3: single-user credential source (spec §4) ──────────────────────────
//
// A single-user daemon has no hub to lease a per-user token from. It reads the
// token on every call from the user's own GitLab tooling instead: `glab` (its
// stored login for the host) or `git credential fill` (the git credential
// helper). Configuration is only the CHOICE of source plus the instance URL;
// a token is never part of it, never cached and never written to disk.

export const GITLAB_READ_SOURCES = ['glab', 'git-credential'] as const;
export type GitLabReadSource = (typeof GITLAB_READ_SOURCES)[number];

export interface GitLabReadLocalConfig {
  /** The GitLab instance, normalized: lowercase host, no trailing slash, sub-path kept. */
  url: string;
  source: GitLabReadSource;
}

/** `GET /api/gitlab/read-config` (single-user only; a multi-user daemon answers 409 `GITLAB_READ_CONFIG_LOCAL_ONLY`). */
export interface GitLabReadConfigResponse {
  config: GitLabReadLocalConfig | null;
}

/** `PUT /api/gitlab/read-config`: set the source, or `{ clear: true }`. */
export type GitLabReadConfigUpdateRequest = GitLabReadLocalConfig | { clear: true };

/** `POST /api/gitlab/read-config/check`: did the chosen tool give a token GitLab accepts? Never carries the token. */
export interface GitLabReadCheckResponse {
  ok: boolean;
  host: string | null;
  /** Why not (`GITLAB_READ_NOT_CONFIGURED`, `GITLAB_UNAVAILABLE`, …) when `ok` is false. */
  code: string | null;
  message: string | null;
}

/** `GET /api/gitlab/read-status`: one answer for the web entry points and the daemon's prompt gate. */
export interface GitLabReadStatusResponse {
  available: boolean;
  /** Why not, when `available` is false (`GITLAB_READ_DISABLED`, `GITLAB_READ_NOT_CONFIGURED`, `GITLAB_ACTOR_REQUIRED`). */
  code: string | null;
  multiUser: boolean;
  /** Host of the instance reads go to, when known. */
  host: string | null;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validate a local read configuration. Accepts exactly `{ url, source }`: an
 * extra field (a `token`, say) is refused rather than dropped, so a caller that
 * tries to store a secret finds out. Plain `http:` only on loopback (a local
 * test GitLab); credentials, query and fragment are refused.
 */
export function parseGitLabReadLocalConfig(raw: unknown): { ok: true; value: GitLabReadLocalConfig } | { ok: false; reason: 'shape' | 'url' | 'source' } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'shape' };
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'url' && key !== 'source')) return { ok: false, reason: 'shape' };
  if (typeof record.source !== 'string' || !(GITLAB_READ_SOURCES as readonly string[]).includes(record.source)) return { ok: false, reason: 'source' };
  if (typeof record.url !== 'string' || record.url.length > 512) return { ok: false, reason: 'url' };
  let url: URL;
  try {
    url = new URL(record.url.trim());
  } catch {
    return { ok: false, reason: 'url' };
  }
  const host = url.host.toLowerCase();
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase()))) return { ok: false, reason: 'url' };
  if (url.username || url.password || url.search || url.hash || !host) return { ok: false, reason: 'url' };
  const pathname = url.pathname.replace(/\/+$/u, '');
  return { ok: true, value: { url: `${url.protocol}//${host}${pathname}`, source: record.source as GitLabReadSource } };
}
