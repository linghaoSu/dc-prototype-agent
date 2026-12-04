// #27 G1 — the agent read seam (specs/current/agent-gitlab-access.md §1–§3, §6, §7).
//
// Agents read other repositories on the same GitLab instance AS THE REQUESTER
// (the run's pinned actor, or the signed-in user), and only read:
//   - the only GitLab client here is `GitLabReadApi` (GET-only transport);
//   - the only lease is `operation:'read'` (`GitLabReadLeaseService`);
//   - the only git tool is the narrowed one in `./git-tool.ts` (G2 clone-ro).
// `pnpm guard`'s "agent gitlab read seam" check keeps it that way.
//
// G2: `clone` fetches one commit depth 1 inside the lease and materialises it
// (no `.git`) into the run's F13c scratch dir after the lease (`./clone.ts`);
// every lease reports one names-only `gitlab_read` diagnostic through `onRead`.
//
// Every call leases the user's token exactly once (`withGitLabToken`), and does
// both the repository lookup and the read inside that one lease. GitLab decides
// visibility on every call; nothing here caches an authorization. Within a run
// the resolved repository and ref → sha pins are cached so one run reads one
// consistent snapshot (never across runs, never for direct user requests).
// The token never leaves `fn`: errors are rebuilt with a scrubbed message.

import fs from 'node:fs';

import {
  GITLAB_CLONE_LIMITS,
  GITLAB_READ_LIMITS,
  gitlabUrls,
  gitLabPathMatchesSuffix,
  isSafeGitLabRepositoryPath,
  parseGitLabReference,
  type AgentGitLabReadMode,
  type GitLabCloneRequest,
  type GitLabCloneResponse,
  type GitLabReadDiagnostic,
  type GitLabIssueResponse,
  type GitLabIssueSummary,
  type GitLabIssuesResponse,
  type GitLabMergeRequestDiff,
  type GitLabMergeRequestResponse,
  type GitLabMergeRequestSummary,
  type GitLabMergeRequestsResponse,
  type GitLabNoteView,
  type GitLabReadFile,
  type GitLabReadFilesRequest,
  type GitLabReadFilesResponse,
  type GitLabReadVerb,
  type GitLabRefRow,
  type GitLabRefsResponse,
  type GitLabRepoLocator,
  type GitLabRepoRef,
  type GitLabRepoResolution,
  type GitLabReposResponse,
  type GitLabReadLocalConfig,
  type GitLabReadStatusResponse,
  type GitLabReadCheckResponse,
  type GitLabTreeEntry,
  type GitLabTreeResponse,
  type ParsedGitLabTarget,
} from '@open-design/contracts';

import type { RunActor } from '../../../auth/principal.js';
import { ProjectHistoryError, scrubCredential, type GitTool } from '../../project-history/git.js';
import { GitLabApiError, type GitLabProject, type GitLabReadApi, type GitLabReadNote, type GitLabRepositoryTreeEntry } from '../gitlab-api.js';
import { GitLabLeaseError, type GitLabLease, type GitLabReadLeaseOp, type GitLabReadLeaseService, type RetrySignal } from '../token-lease.js';
import { CloneRefusedError, fetchSnapshot, materializeSnapshot, snapshotDirName, type CloneLimits, type FetchedSnapshot, type SnapshotScratch } from './clone.js';
import { createReadRateLimiter, type ReadRateLimiter } from './rate-limit.js';

export class AgentGitLabReadError extends ProjectHistoryError {
  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'AgentGitLabReadError';
  }
}

export interface AgentReadContext {
  actor: RunActor | null;
  /** Set for an agent child calling back with its run's tool token. */
  runId: string | null;
  /** The Design Loom project the request is about (tool grant or explicit). */
  projectId: string | null;
  /** That project's own GitLab repository id, for `isOwnProject`. */
  ownRepositoryId: number | null;
  /** The daemon resolving a user's references before the run (§3.2); only marks the diagnostics. */
  preResolution?: boolean;
}

export interface AgentGitLabReadDeps {
  mode: AgentGitLabReadMode;
  multiUser: boolean;
  /** Multi-user: the hub token lease. Single-user (G3): the local credential source. */
  lease: GitLabReadLeaseService;
  /**
   * G3 — single-user only: the saved read source (spec §4). Reads are available
   * once it is configured; there is no per-user actor to require.
   */
  local?: { configured(): GitLabReadLocalConfig | null } | null;
  api: GitLabReadApi;
  /** Hub `/me.gitlab.url`; null when the hub reports no GitLab. */
  gitlabUrl: () => string | null;
  now?: () => number;
  log?: (message: string) => void;
  limits?: Partial<{ leasesPerMinutePerRun: number; concurrentLeasesPerRun: number }>;
  /** G2 clone-ro. Absent (or `git: null`) → clone answers GITLAB_UNAVAILABLE. */
  clone?: {
    /** The narrowed read git tool (`createAgentReadGitTool`). */
    git: GitTool | null;
    /** Token-free clone URL; default derives it from `gitlabUrl` (https only unless the git tool allows insecure remotes). */
    cloneUrl?: (pathWithNamespace: string) => string;
    /** Parent of the throwaway git dirs (daemon-private); default `os.tmpdir()`. */
    gitTmpRoot?: string;
    limits?: Partial<CloneLimits & { maxRunBytes: number; maxRunSnapshots: number }>;
  };
  /** §6 result side: one names-only record per read lease (the server turns it into a run diagnostic). */
  onRead?: (ctx: AgentReadContext, record: GitLabReadDiagnostic) => void;
}

export interface AgentGitLabRead {
  readonly mode: AgentGitLabReadMode;
  /** Throws the gate error (disabled / not configured / no actor) or returns. */
  assertAvailable(ctx: AgentReadContext): void;
  /**
   * The same gate as an answer, for the web entry points and the prompt gate
   * (spec §3.3 render gate: on ∧ (multi-user: a GitLab identity; single-user:
   * a configured source)). Never leases.
   */
  status(actor: RunActor | null): GitLabReadStatusResponse;
  /**
   * G3 — lease once and make the cheapest authenticated GitLab read, so a
   * user can tell "the source is chosen" from "the source has a login GitLab
   * accepts". Returns the reason instead of throwing.
   */
  check(ctx: AgentReadContext): Promise<GitLabReadCheckResponse>;
  resolve(ctx: AgentReadContext, reference: string): Promise<GitLabRepoResolution>;
  repos(ctx: AgentReadContext, input: { search: string; cursor: string | null }): Promise<GitLabReposResponse>;
  refs(ctx: AgentReadContext, repo: string, input: { type: 'branch' | 'tag'; search: string; cursor: string | null }): Promise<GitLabRefsResponse>;
  tree(ctx: AgentReadContext, repo: string, input: { ref?: string; path?: string; recursive: boolean; cursor: string | null }): Promise<GitLabTreeResponse>;
  readFiles(ctx: AgentReadContext, repo: string, input: GitLabReadFilesRequest): Promise<GitLabReadFilesResponse>;
  issues(ctx: AgentReadContext, repo: string, input: { state?: string; search?: string; cursor: string | null }): Promise<GitLabIssuesResponse>;
  issue(ctx: AgentReadContext, repo: string, iid: number, input: { notes: boolean }): Promise<GitLabIssueResponse>;
  mergeRequests(ctx: AgentReadContext, repo: string, input: { state?: string; search?: string; cursor: string | null }): Promise<GitLabMergeRequestsResponse>;
  mergeRequest(ctx: AgentReadContext, repo: string, iid: number, input: { notes: boolean; diffs: boolean }): Promise<GitLabMergeRequestResponse>;
  /**
   * G2: a read-only depth-1 snapshot in the run's scratch dir. `scratch` is
   * null for a caller without a run (user principal) → GITLAB_READ_RUN_REQUIRED.
   */
  clone(ctx: AgentReadContext, repo: string, input: GitLabCloneRequest, scratch: SnapshotScratch | null): Promise<GitLabCloneResponse>;
  /** Drop a finished run's cache and budget. */
  forgetRun(runId: string): void;
}

interface RunCache {
  /** `id:<n>` / `path:<lower>` → project. */
  projects: Map<string, GitLabProject>;
  /** `<projectId>\0<ref or ''>` → pin. */
  pins: Map<string, { ref: string | null; sha: string }>;
  resolutions: Map<string, GitLabRepoResolution>;
  /** Snapshot dir name → what was materialised (the dir itself may be gone after a release). */
  snapshots: Map<string, GitLabCloneResponse & { hostPath: string }>;
  /** Clones of one run run one at a time, so a repeat of an in-flight (repo, sha, path) reuses it. */
  cloneQueue: Promise<void>;
  touchedAt: number;
}

const REPO_UNAVAILABLE = 'the repository does not exist or your GitLab account cannot read it';
const RUN_CACHE_IDLE_MS = 2 * 60 * 60 * 1000;
const MAX_RUN_CACHES = 256;
const MAX_REF_SPLIT_SEGMENTS = 8;
const FULL_SHA_RE = /^[0-9a-f]{40}$/iu;
const SHORT_SHA_RE = /^[0-9a-f]{7,39}$/iu;
const REF_CLAIM_RE = /^[\x21-\x7e]{1,256}$/u;
const PROJECT_CLAIM_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const RUN_CLAIM_RE = /^[\x21-\x7e]{1,128}$/u;
const PATH_CLAIM_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/u;

/** Names and counts for the `gitlab_read` diagnostic; never content. */
function summarizeRead(result: unknown, op: Pick<GitLabReadLeaseOp, 'targetRepositoryId' | 'targetRepositoryPath'>): Pick<GitLabReadDiagnostic, 'repository' | 'sha' | 'files' | 'bytes'> {
  const r = (result ?? {}) as {
    repository?: GitLabRepoRef; sha?: unknown; files?: unknown; bytes?: unknown; entries?: unknown[];
    mergeRequest?: { sha?: unknown };
  };
  const repository = r.repository
    ? { id: r.repository.repositoryId, pathWithNamespace: r.repository.pathWithNamespace }
    : { id: op.targetRepositoryId ?? null, pathWithNamespace: op.targetRepositoryPath ?? null };
  const sha = typeof r.sha === 'string' && r.sha ? r.sha : typeof r.mergeRequest?.sha === 'string' ? r.mergeRequest.sha : null;
  if (Array.isArray(r.files)) {
    const ok = (r.files as GitLabReadFile[]).filter((f) => f.status === 'ok');
    const bytes = ok.reduce((sum, f) => sum + (f.content === undefined ? 0 : f.encoding === 'base64' ? Buffer.from(f.content, 'base64').length : Buffer.byteLength(f.content, 'utf8')), 0);
    return { repository, sha, files: ok.length, bytes };
  }
  if (typeof r.files === 'number') return { repository, sha, files: r.files, bytes: typeof r.bytes === 'number' ? r.bytes : null };
  if (Array.isArray(r.entries)) return { repository, sha, files: r.entries.length, bytes: null };
  return { repository, sha, files: null, bytes: null };
}

function fail(code: string, status: number, message: string, details?: Record<string, unknown>): never {
  throw new AgentGitLabReadError(code, status, message, details);
}

function repoRefOf(project: GitLabProject, ctx: AgentReadContext): GitLabRepoRef {
  const visibility = project.visibility === 'public' || project.visibility === 'internal' ? project.visibility : 'private';
  return {
    repositoryId: project.id,
    pathWithNamespace: project.path_with_namespace,
    webUrl: project.web_url,
    defaultBranch: project.default_branch ?? null,
    visibility,
    archived: project.archived === true,
    isOwnProject: ctx.ownRepositoryId !== null && ctx.ownRepositoryId === project.id,
  };
}

function cursorPage(cursor: string | null): number {
  if (cursor === null || cursor === '') return 1;
  if (!/^[1-9][0-9]{0,5}$/u.test(cursor)) fail('BAD_REQUEST', 400, 'cursor is not valid');
  return Number(cursor);
}

function treeEntryOf(entry: GitLabRepositoryTreeEntry): GitLabTreeEntry {
  const type = entry.type === 'tree' ? 'tree' : entry.type === 'commit' ? 'submodule' : entry.mode === '120000' ? 'symlink' : 'blob';
  return { path: entry.path, type };
}

function noteOf(note: GitLabReadNote): GitLabNoteView {
  return { author: note.author?.username ?? '', body: note.body ?? '', createdAt: note.created_at, system: note.system === true };
}

/** UTF-8 text unless it has a NUL or does not decode; a truncated tail may end mid-character. */
function decodeText(bytes: Buffer, truncated: boolean): string | null {
  if (bytes.includes(0)) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let cut = 0; cut <= (truncated ? 3 : 0); cut += 1) {
    try {
      return decoder.decode(bytes.subarray(0, bytes.length - cut));
    } catch {
      // try a shorter tail
    }
  }
  return null;
}

/** Map a failure inside a lease to the read seam's vocabulary, with `token` scrubbed out. */
function translate(err: unknown, token: string | null): unknown {
  if (err instanceof AgentGitLabReadError) return err;
  if (err instanceof CloneRefusedError) return new AgentGitLabReadError(err.code, err.status, scrubCredential(err.message, token ?? undefined), err.details);
  if (err instanceof GitLabLeaseError) {
    if (err.code === 'GITLAB_LEASE_RATE_LIMITED') {
      return new AgentGitLabReadError('GITLAB_READ_RATE_LIMITED', 429, 'too many GitLab reads; wait a moment', { retryAfterSec: (err.details?.retryAfterSec as number | undefined) ?? 30, retryable: true });
    }
    return err;
  }
  if (err instanceof GitLabApiError) {
    if (err.code === 'GITLAB_FORBIDDEN') return new AgentGitLabReadError('GITLAB_REPO_UNAVAILABLE', 404, REPO_UNAVAILABLE);
    return new AgentGitLabReadError(err.code, err.status, scrubCredential(err.message, token ?? undefined), err.details?.retryable ? { retryable: true } : undefined);
  }
  if (err instanceof Error && err.name === 'GitLabTokenRejected') return err;
  if (err instanceof Error) {
    const scrubbed = new Error(scrubCredential(err.message, token ?? undefined));
    scrubbed.name = err.name;
    return scrubbed;
  }
  return err;
}

export function createAgentGitLabRead(deps: AgentGitLabReadDeps): AgentGitLabRead {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const limiter: ReadRateLimiter = createReadRateLimiter({
    perMinute: deps.limits?.leasesPerMinutePerRun ?? GITLAB_READ_LIMITS.leasesPerMinutePerRun,
    concurrency: deps.limits?.concurrentLeasesPerRun ?? GITLAB_READ_LIMITS.concurrentLeasesPerRun,
    now,
  });
  const runCaches = new Map<string, RunCache>();

  function cacheFor(ctx: AgentReadContext): RunCache | null {
    if (!ctx.runId) return null;
    const at = now();
    let cache = runCaches.get(ctx.runId);
    if (!cache) {
      for (const [runId, entry] of runCaches) {
        if (at - entry.touchedAt > RUN_CACHE_IDLE_MS || runCaches.size >= MAX_RUN_CACHES) runCaches.delete(runId);
        else break;
      }
      cache = { projects: new Map(), pins: new Map(), resolutions: new Map(), snapshots: new Map(), cloneQueue: Promise.resolve(), touchedAt: at };
      runCaches.set(ctx.runId, cache);
    }
    cache.touchedAt = at;
    return cache;
  }

  function assertAvailable(ctx: AgentReadContext): void {
    if (deps.mode === 'off') fail('GITLAB_READ_DISABLED', 409, 'reading GitLab repositories is turned off on this Design Loom (OD_AGENT_GITLAB_READ=off)');
    if (!deps.multiUser) {
      // G3: single-user reads with the user's own glab / git credential login.
      if (!deps.local?.configured()) fail('GITLAB_READ_NOT_CONFIGURED', 409, 'reading GitLab is not set up on this Design Loom; run `od gitlab config set --url <gitlab> --source glab|git-credential` or use Settings → Integrations → GitLab');
      return;
    }
    if (!deps.gitlabUrl()) fail('GITLAB_READ_NOT_CONFIGURED', 409, 'this Design Loom server has no GitLab instance configured');
    if (ctx.actor === null) fail('GITLAB_ACTOR_REQUIRED', 403, 'reading GitLab needs a signed-in user');
  }

  /** Parse a `<repo>` argument (any §3.1 form); only the repository part is used. */
  function locatorOf(repo: string): GitLabRepoLocator {
    const parsed = parseGitLabReference(repo, { gitlabUrl: deps.gitlabUrl() });
    if (!parsed.ok) {
      if (parsed.reason === 'host') fail('GITLAB_HOST_NOT_CONFIGURED', 400, 'that address is not on the GitLab instance this Design Loom uses');
      fail('BAD_REQUEST', 400, 'not a GitLab repository reference');
    }
    return parsed.repo;
  }

  function claimsFor(ctx: AgentReadContext, verb: GitLabReadVerb, target: { id?: number; path?: string }, ref?: string | null): GitLabReadLeaseOp {
    const op: GitLabReadLeaseOp = { operation: 'read', verb };
    if (ctx.runId && RUN_CLAIM_RE.test(ctx.runId)) op.runId = ctx.runId;
    if (ctx.projectId && PROJECT_CLAIM_RE.test(ctx.projectId)) op.projectId = ctx.projectId;
    if (ref && REF_CLAIM_RE.test(ref) && !ref.includes('..') && !ref.startsWith('-')) op.ref = ref;
    if (target.id !== undefined) op.targetRepositoryId = target.id;
    if (target.path && target.path.length <= 256 && PATH_CLAIM_RE.test(target.path)) op.targetRepositoryPath = target.path;
    return op;
  }

  function report(ctx: AgentReadContext, op: Pick<GitLabReadLeaseOp, 'verb' | 'targetRepositoryId' | 'targetRepositoryPath'>, outcome: { result: unknown } | { error: unknown }, preResolution = false): void {
    if (!deps.onRead) return;
    const record: GitLabReadDiagnostic = 'result' in outcome
      ? { type: 'gitlab_read', verb: op.verb, ...summarizeRead(outcome.result, op), outcome: 'ok', code: null }
      : {
          type: 'gitlab_read',
          verb: op.verb,
          repository: { id: op.targetRepositoryId ?? null, pathWithNamespace: op.targetRepositoryPath ?? null },
          sha: null, files: null, bytes: null, outcome: 'error',
          code: outcome.error instanceof ProjectHistoryError ? outcome.error.code : 'error',
        };
    if (preResolution || ctx.preResolution) record.preResolution = true;
    try { deps.onRead(ctx, record); } catch { /* diagnostics never fail a read */ }
  }

  /** One lease, inside the per-run budget, with errors mapped and scrubbed. `quiet`: the caller reports. */
  async function leased<T>(ctx: AgentReadContext, op: GitLabReadLeaseOp, fn: (token: string, retry: RetrySignal) => Promise<T>, quiet = false): Promise<T> {
    assertAvailable(ctx);
    const key = ctx.runId ? `run:${ctx.runId}` : ctx.actor ? `user:${ctx.actor.hubUserId}` : 'user:local';
    const slot = limiter.acquire(key);
    if (!slot.ok) fail('GITLAB_READ_RATE_LIMITED', 429, 'too many GitLab reads in this run; wait a moment', { retryAfterSec: slot.retryAfterSec, retryable: true });
    const target = op.targetRepositoryId ?? op.targetRepositoryPath ?? '-';
    try {
      const result = await deps.lease.withGitLabToken(ctx.actor, op, async (lease: GitLabLease, retry) => {
        const token = lease.token;
        try {
          return await fn(token, retry);
        } catch (err) {
          throw translate(err, token);
        }
      });
      log(`[gitlab-read] verb=${op.verb} repo=${target} run=${ctx.runId ?? '-'} outcome=ok`);
      if (!quiet) report(ctx, op, { result });
      return result;
    } catch (err) {
      const mapped = translate(err, null);
      log(`[gitlab-read] verb=${op.verb} repo=${target} run=${ctx.runId ?? '-'} outcome=${mapped instanceof ProjectHistoryError ? mapped.code : 'error'}`);
      report(ctx, op, { error: mapped });
      throw mapped;
    } finally {
      if (slot.ok) slot.release();
    }
  }

  function remember(cache: RunCache | null, project: GitLabProject): GitLabProject {
    if (cache) {
      cache.projects.set(`id:${project.id}`, project);
      cache.projects.set(`path:${project.path_with_namespace.toLowerCase()}`, project);
    }
    return project;
  }

  function cachedProject(cache: RunCache | null, locator: GitLabRepoLocator): GitLabProject | null {
    if (!cache) return null;
    if (locator.by === 'id') return cache.projects.get(`id:${locator.id}`) ?? null;
    if (locator.by === 'path') return cache.projects.get(`path:${locator.path.toLowerCase()}`) ?? null;
    return null;
  }

  async function searchBySuffix(ctx: AgentReadContext, token: string, retry: RetrySignal, locator: Extract<GitLabRepoLocator, { by: 'suffix' }>): Promise<GitLabProject> {
    const term = locator.suffix.split('/').pop() ?? locator.suffix;
    const matches: GitLabProject[] = [];
    for (let page = 1; page <= 5; page += 1) {
      const result = await deps.api.searchProjects(token, term, page, 100, retry);
      for (const project of result.items) {
        if (gitLabPathMatchesSuffix(project.path_with_namespace, locator.suffix, locator.anchored) && !matches.some((m) => m.id === project.id)) matches.push(project);
      }
      if (result.nextPage === null) break;
    }
    if (matches.length === 0) fail('GITLAB_REPO_UNAVAILABLE', 404, REPO_UNAVAILABLE);
    if (matches.length > 1) {
      fail('GITLAB_REF_AMBIGUOUS', 409, `"${locator.suffix}" matches more than one repository you can read`, {
        candidates: matches.slice(0, GITLAB_READ_LIMITS.maxCandidates).map((project) => repoRefOf(project, ctx)),
      });
    }
    return matches[0]!;
  }

  async function locate(ctx: AgentReadContext, token: string, retry: RetrySignal, locator: GitLabRepoLocator): Promise<GitLabProject> {
    const cache = cacheFor(ctx);
    const hit = cachedProject(cache, locator);
    if (hit) return hit;
    if (locator.by === 'suffix') return remember(cache, await searchBySuffix(ctx, token, retry, locator));
    const project = await deps.api.project(token, locator.by === 'id' ? locator.id : locator.path, retry);
    if (!project) fail('GITLAB_REPO_UNAVAILABLE', 404, REPO_UNAVAILABLE);
    return remember(cache, project!);
  }

  /** ref (or the default branch) → a pinned commit, cached per run. */
  async function pin(ctx: AgentReadContext, token: string, retry: RetrySignal, project: GitLabProject, ref: string | undefined): Promise<{ ref: string | null; sha: string }> {
    const cache = cacheFor(ctx);
    const key = `${project.id}\0${ref ?? ''}`;
    const hit = cache?.pins.get(key);
    if (hit) return hit;
    let result: { ref: string | null; sha: string };
    if (ref === undefined || ref === '') {
      const branch = project.default_branch;
      if (!branch) fail('GITLAB_REF_NOT_FOUND', 404, 'this repository has no commits yet');
      const found = await deps.api.branch(token, project.id, branch!, retry);
      if (!found) fail('GITLAB_REF_NOT_FOUND', 404, 'the default branch was not found');
      result = { ref: branch!, sha: found!.commit.id };
      // An explicit `--ref <default>` later in the run reads the same snapshot.
      cache?.pins.set(`${project.id}\0${branch}`, result);
    } else {
      if (ref.length > 256 || ref.includes('\0') || ref.includes('..') || ref.startsWith('-')) fail('BAD_REQUEST', 400, 'ref is not valid');
      result = await refToSha(token, retry, project, ref);
    }
    cache?.pins.set(key, result);
    return result;
  }

  async function refToSha(token: string, retry: RetrySignal, project: GitLabProject, ref: string): Promise<{ ref: string | null; sha: string }> {
    if (FULL_SHA_RE.test(ref)) {
      const commit = await deps.api.commit(token, project.id, ref.toLowerCase(), retry);
      if (!commit) fail('GITLAB_REF_NOT_FOUND', 404, `no branch, tag or commit "${ref}"`);
      return { ref: null, sha: commit!.id };
    }
    const branch = await deps.api.branch(token, project.id, ref, retry);
    if (branch) return { ref, sha: branch.commit.id };
    const tag = await deps.api.tag(token, project.id, ref, retry);
    if (tag) return { ref, sha: tag.commit.id };
    if (SHORT_SHA_RE.test(ref)) {
      const commit = await deps.api.commit(token, project.id, ref.toLowerCase(), retry);
      if (commit) return { ref: null, sha: commit.id };
    }
    return fail('GITLAB_REF_NOT_FOUND', 404, `no branch, tag or commit "${ref}"`);
  }

  /** GitLab's own rule for `<ref>/<path>`: the longest real branch or tag prefix wins. */
  async function splitRefAndPath(token: string, retry: RetrySignal, project: GitLabProject, refAndPath: string): Promise<{ ref: string | null; sha: string; path: string }> {
    const segments = refAndPath.split('/');
    for (let k = Math.min(MAX_REF_SPLIT_SEGMENTS, segments.length); k >= 1; k -= 1) {
      const candidate = segments.slice(0, k).join('/');
      const branch = await deps.api.branch(token, project.id, candidate, retry);
      const hit = branch ?? await deps.api.tag(token, project.id, candidate, retry);
      if (hit) return { ref: candidate, sha: hit.commit.id, path: segments.slice(k).join('/') };
    }
    if (SHORT_SHA_RE.test(segments[0]!) || FULL_SHA_RE.test(segments[0]!)) {
      const commit = await deps.api.commit(token, project.id, segments[0]!.toLowerCase(), retry);
      if (commit) return { ref: null, sha: commit.id, path: segments.slice(1).join('/') };
    }
    return fail('GITLAB_REF_NOT_FOUND', 404, 'no branch, tag or commit matches that address');
  }

  function targetClaim(locator: GitLabRepoLocator, cache: RunCache | null): { id?: number; path?: string } {
    const hit = cachedProject(cache, locator);
    if (hit) return { id: hit.id, path: hit.path_with_namespace };
    if (locator.by === 'id') return { id: locator.id };
    if (locator.by === 'path') return { path: locator.path };
    return {};
  }

  /**
   * Every verb but `resolve` must name its target in the lease claim. A suffix
   * `<repo>` that this run has not resolved yet is resolved first (its own
   * `resolve` lease), then read by id.
   */
  async function namedLocator(ctx: AgentReadContext, repo: string): Promise<GitLabRepoLocator> {
    const locator = locatorOf(repo);
    // A path the hub could not record as the lease's target is refused before any lease.
    if (locator.by === 'path' && (locator.path.length > 256 || !PATH_CLAIM_RE.test(locator.path))) fail('BAD_REQUEST', 400, 'repository path is too long or not valid');
    if (locator.by !== 'suffix') return locator;
    const resolution = await resolve(ctx, repo);
    return { by: 'id', id: resolution.repository.repositoryId };
  }

  async function withRepo<T>(
    ctx: AgentReadContext,
    repo: string,
    verb: GitLabReadVerb,
    ref: string | null | undefined,
    fn: (token: string, retry: RetrySignal, project: GitLabProject) => Promise<T>,
    quiet = false,
  ): Promise<T> {
    assertAvailable(ctx);
    const locator = await namedLocator(ctx, repo);
    const cache = cacheFor(ctx);
    return leased(ctx, claimsFor(ctx, verb, targetClaim(locator, cache), ref), async (token, retry) => fn(token, retry, await locate(ctx, token, retry, locator)), quiet);
  }

  async function resolve(ctx: AgentReadContext, reference: string): Promise<GitLabRepoResolution> {
    assertAvailable(ctx);
    if (typeof reference !== 'string' || !reference.trim()) fail('BAD_REQUEST', 400, 'reference is required');
    const parsed = parseGitLabReference(reference, { gitlabUrl: deps.gitlabUrl() });
    if (!parsed.ok) {
      if (parsed.reason === 'host') fail('GITLAB_HOST_NOT_CONFIGURED', 400, 'that address is not on the GitLab instance this Design Loom uses');
      fail('BAD_REQUEST', 400, 'not a GitLab repository reference');
    }
    const ok = parsed as Extract<typeof parsed, { ok: true }>;
    const cache = cacheFor(ctx);
    const cacheKey = reference.trim();
    const hit = cache?.resolutions.get(cacheKey);
    if (hit) return { ...hit, repository: { ...hit.repository, isOwnProject: ctx.ownRepositoryId === hit.repository.repositoryId } };
    const resolution = await leased(ctx, claimsFor(ctx, 'resolve', targetClaim(ok.repo, cache)), async (token, retry) => {
      const project = await locate(ctx, token, retry, ok.repo);
      const target: ParsedGitLabTarget = ok.target;
      if (target.kind === 'tree' || target.kind === 'file') {
        const split = await splitRefAndPath(token, retry, project, target.refAndPath);
        cache?.pins.set(`${project.id}\0${split.ref ?? split.sha}`, { ref: split.ref, sha: split.sha });
        return { repository: repoRefOf(project, ctx), ref: split.ref, sha: split.sha, target: { kind: target.kind, path: split.path }, resolvedBy: ok.resolvedBy };
      }
      if (target.kind === 'commit') {
        const commit = await deps.api.commit(token, project.id, target.sha, retry);
        if (!commit) fail('GITLAB_REF_NOT_FOUND', 404, `no commit "${target.sha}"`);
        return { repository: repoRefOf(project, ctx), ref: null, sha: commit!.id, target: { kind: 'commit', sha: commit!.id }, resolvedBy: ok.resolvedBy };
      }
      if (!project.default_branch) {
        return { repository: repoRefOf(project, ctx), ref: null, sha: '', target, resolvedBy: ok.resolvedBy };
      }
      const pinned = await pin(ctx, token, retry, project, undefined);
      return { repository: repoRefOf(project, ctx), ref: pinned.ref, sha: pinned.sha, target, resolvedBy: ok.resolvedBy };
    }) as GitLabRepoResolution;
    cache?.resolutions.set(cacheKey, resolution);
    return resolution;
  }

  async function repos(ctx: AgentReadContext, input: { search: string; cursor: string | null }): Promise<GitLabReposResponse> {
    assertAvailable(ctx);
    const page = cursorPage(input.cursor);
    const search = typeof input.search === 'string' ? input.search.trim().slice(0, 200) : '';
    return leased(ctx, claimsFor(ctx, 'resolve', {}), async (token, retry) => {
      const result = await deps.api.searchProjects(token, search, page, GITLAB_READ_LIMITS.reposPageSize, retry);
      return { items: result.items.map((project) => repoRefOf(project, ctx)), nextCursor: result.nextPage === null ? null : String(result.nextPage) };
    });
  }

  async function refs(ctx: AgentReadContext, repo: string, input: { type: 'branch' | 'tag'; search: string; cursor: string | null }): Promise<GitLabRefsResponse> {
    assertAvailable(ctx);
    const page = cursorPage(input.cursor);
    return withRepo(ctx, repo, 'refs', null, async (token, retry, project) => {
      const list = input.type === 'tag'
        ? await deps.api.tags(token, project.id, input.search, page, GITLAB_READ_LIMITS.listPageSize, retry)
        : await deps.api.branches(token, project.id, input.search, page, GITLAB_READ_LIMITS.listPageSize, retry);
      const items: GitLabRefRow[] = list.items.map((row) => ({
        kind: input.type,
        name: row.name,
        sha: row.commit.id,
        isDefault: input.type === 'branch' && row.name === project.default_branch,
      }));
      return { repository: repoRefOf(project, ctx), items, nextCursor: list.nextPage === null ? null : String(list.nextPage) };
    });
  }

  async function tree(ctx: AgentReadContext, repo: string, input: { ref?: string; path?: string; recursive: boolean; cursor: string | null }): Promise<GitLabTreeResponse> {
    assertAvailable(ctx);
    const path = (input.path ?? '').replace(/\/+$/u, '');
    if (path && !isSafeGitLabRepositoryPath(path)) fail('BAD_REQUEST', 400, 'path is not valid');
    let page = cursorPage(input.cursor);
    return withRepo(ctx, repo, 'tree', input.ref ?? null, async (token, retry, project) => {
      const pinned = await pin(ctx, token, retry, project, input.ref);
      const entries: GitLabTreeEntry[] = [];
      let nextCursor: string | null = null;
      let truncated = false;
      for (;;) {
        const result = await deps.api.tree(token, project.id, pinned.sha, path, input.recursive, page, GITLAB_READ_LIMITS.treePageSize, retry);
        if (!result) fail('GITLAB_REF_NOT_FOUND', 404, `"${path}" does not exist at this version`, { path });
        entries.push(...result!.items.map(treeEntryOf));
        if (result!.nextPage === null) break;
        if (!input.recursive || entries.length >= GITLAB_READ_LIMITS.treeRecursiveMax) {
          nextCursor = String(result!.nextPage);
          truncated = input.recursive;
          break;
        }
        page = result!.nextPage;
      }
      return { repository: repoRefOf(project, ctx), ref: pinned.ref, sha: pinned.sha, entries, nextCursor, truncated };
    });
  }

  async function readFiles(ctx: AgentReadContext, repo: string, input: GitLabReadFilesRequest): Promise<GitLabReadFilesResponse> {
    assertAvailable(ctx);
    const paths = Array.isArray(input?.paths) ? input.paths : null;
    if (!paths || paths.length === 0) fail('BAD_REQUEST', 400, 'paths must be a non-empty list');
    if (paths!.length > GITLAB_READ_LIMITS.maxPathsPerRead) fail('BAD_REQUEST', 400, `read at most ${GITLAB_READ_LIMITS.maxPathsPerRead} paths per call; use clone for more`);
    for (const p of paths!) if (typeof p !== 'string' || !isSafeGitLabRepositoryPath(p)) fail('BAD_REQUEST', 400, 'a path is not valid (no "..", no leading "/")');
    const rawMax = input.maxBytesPerFile;
    if (rawMax !== undefined && (typeof rawMax !== 'number' || !Number.isSafeInteger(rawMax) || rawMax < 1)) fail('BAD_REQUEST', 400, 'maxBytesPerFile must be a positive integer');
    const maxBytes = Math.min(rawMax ?? GITLAB_READ_LIMITS.maxBytesPerFile, GITLAB_READ_LIMITS.maxBytesPerFile);
    const ref = typeof input.ref === 'string' && input.ref ? input.ref : undefined;
    return withRepo(ctx, repo, 'read', ref ?? null, async (token, retry, project) => {
      const pinned = await pin(ctx, token, retry, project, ref);
      const files: GitLabReadFile[] = [];
      for (const filePath of [...new Set(paths!)]) {
        const raw = await deps.api.rawFile(token, project.id, filePath, pinned.sha, maxBytes, retry);
        if (!raw) {
          files.push({ path: filePath, status: 'not_found' });
          continue;
        }
        const size = raw.size ?? undefined;
        const text = decodeText(raw.bytes, raw.truncated);
        if (text === null) {
          if (input.includeBinary !== true) files.push({ path: filePath, status: 'binary', ...(size !== undefined ? { size } : {}) });
          else if (raw.truncated) files.push({ path: filePath, status: 'too_large', ...(size !== undefined ? { size } : {}) });
          else files.push({ path: filePath, status: 'ok', encoding: 'base64', content: raw.bytes.toString('base64'), ...(size !== undefined ? { size } : {}) });
          continue;
        }
        files.push({ path: filePath, status: 'ok', encoding: 'utf8', content: text, ...(size !== undefined ? { size } : {}), ...(raw.truncated ? { truncated: true } : {}) });
      }
      return { repository: repoRefOf(project, ctx), ref: pinned.ref, sha: pinned.sha, files };
    });
  }

  async function collectNotes(fetchPage: (page: number) => Promise<{ items: GitLabReadNote[]; nextPage: number | null }>): Promise<{ notes: GitLabNoteView[]; truncated: boolean }> {
    const notes: GitLabNoteView[] = [];
    let page = 1;
    for (;;) {
      const result = await fetchPage(page);
      notes.push(...result.items.map(noteOf));
      if (notes.length >= GITLAB_READ_LIMITS.maxNotes) return { notes: notes.slice(0, GITLAB_READ_LIMITS.maxNotes), truncated: true };
      if (result.nextPage === null) return { notes, truncated: false };
      page = result.nextPage;
    }
  }

  const issueSummary = (row: { iid: number; title: string; state: string; web_url: string; labels?: string[]; updated_at: string }): GitLabIssueSummary => ({
    iid: row.iid, title: row.title, state: row.state, webUrl: row.web_url, labels: Array.isArray(row.labels) ? row.labels : [], updatedAt: row.updated_at,
  });
  const mrSummary = (row: { iid: number; title: string; state: string; web_url: string; source_branch: string; target_branch: string; updated_at: string }): GitLabMergeRequestSummary => ({
    iid: row.iid, title: row.title, state: row.state, webUrl: row.web_url, sourceBranch: row.source_branch, targetBranch: row.target_branch, updatedAt: row.updated_at,
  });
  const listState = (state: string | undefined): string | undefined => {
    if (state === undefined || state === '') return undefined;
    if (!['opened', 'closed', 'merged', 'locked', 'all'].includes(state)) fail('BAD_REQUEST', 400, 'state must be opened, closed, merged, locked or all');
    return state;
  };
  const iidOf = (iid: number): number => {
    if (!Number.isSafeInteger(iid) || iid <= 0) fail('BAD_REQUEST', 400, 'iid must be a positive integer');
    return iid;
  };

  async function issues(ctx: AgentReadContext, repo: string, input: { state?: string; search?: string; cursor: string | null }): Promise<GitLabIssuesResponse> {
    assertAvailable(ctx);
    const page = cursorPage(input.cursor);
    const state = listState(input.state);
    return withRepo(ctx, repo, 'issue', null, async (token, retry, project) => {
      const result = await deps.api.issues(token, project.id, { ...(state ? { state } : {}), ...(input.search ? { search: input.search } : {}) }, page, GITLAB_READ_LIMITS.listPageSize, retry);
      return { repository: repoRefOf(project, ctx), items: result.items.map(issueSummary), nextCursor: result.nextPage === null ? null : String(result.nextPage) };
    });
  }

  async function issue(ctx: AgentReadContext, repo: string, iid: number, input: { notes: boolean }): Promise<GitLabIssueResponse> {
    assertAvailable(ctx);
    iidOf(iid);
    return withRepo(ctx, repo, 'issue', null, async (token, retry, project) => {
      const row = await deps.api.issue(token, project.id, iid, retry);
      if (!row) fail('GITLAB_REF_NOT_FOUND', 404, `issue #${iid} was not found`, { kind: 'issue', iid });
      const detail: GitLabIssueResponse['issue'] = { ...issueSummary(row!), description: row!.description ?? '' };
      if (input.notes) {
        const { notes, truncated } = await collectNotes((page) => deps.api.issueNotes(token, project.id, iid, page, 100, retry));
        detail.notes = notes;
        if (truncated) detail.notesTruncated = true;
      }
      return { repository: repoRefOf(project, ctx), issue: detail };
    });
  }

  async function mergeRequests(ctx: AgentReadContext, repo: string, input: { state?: string; search?: string; cursor: string | null }): Promise<GitLabMergeRequestsResponse> {
    assertAvailable(ctx);
    const page = cursorPage(input.cursor);
    const state = listState(input.state);
    return withRepo(ctx, repo, 'mr', null, async (token, retry, project) => {
      const result = await deps.api.mergeRequestList(token, project.id, { ...(state ? { state } : {}), ...(input.search ? { search: input.search } : {}) }, page, GITLAB_READ_LIMITS.listPageSize, retry);
      return { repository: repoRefOf(project, ctx), items: result.items.map(mrSummary), nextCursor: result.nextPage === null ? null : String(result.nextPage) };
    });
  }

  async function mergeRequest(ctx: AgentReadContext, repo: string, iid: number, input: { notes: boolean; diffs: boolean }): Promise<GitLabMergeRequestResponse> {
    assertAvailable(ctx);
    iidOf(iid);
    return withRepo(ctx, repo, 'mr', null, async (token, retry, project) => {
      const row = await deps.api.mergeRequestDetail(token, project.id, iid, retry);
      if (!row) fail('GITLAB_REF_NOT_FOUND', 404, `merge request !${iid} was not found`, { kind: 'merge-request', iid });
      const detail: GitLabMergeRequestResponse['mergeRequest'] = { ...mrSummary(row!), description: row!.description ?? '', sha: row!.sha };
      if (input.notes) {
        const { notes, truncated } = await collectNotes((page) => deps.api.mergeRequestNotes(token, project.id, iid, page, 100, retry));
        detail.notes = notes;
        if (truncated) detail.notesTruncated = true;
      }
      if (input.diffs) {
        const diffs: GitLabMergeRequestDiff[] = [];
        let budget = GITLAB_READ_LIMITS.maxDiffBytes;
        let page = 1;
        let truncated = false;
        while (budget > 0) {
          const result = await deps.api.mergeRequestDiffs(token, project.id, iid, page, 100, retry);
          for (const d of result.items) {
            const text = typeof d.diff === 'string' ? d.diff : '';
            const bytes = Buffer.byteLength(text, 'utf8');
            if (budget <= 0) { truncated = true; break; }
            const cut = bytes > budget;
            const kept = cut ? Buffer.from(text, 'utf8').subarray(0, budget).toString('utf8') : text;
            diffs.push({ oldPath: d.old_path, newPath: d.new_path, diff: kept, truncated: cut });
            budget -= Math.min(bytes, budget);
            if (cut) truncated = true;
          }
          if (result.nextPage === null) break;
          page = result.nextPage;
        }
        detail.diffs = diffs;
        if (truncated) detail.diffsTruncated = true;
      }
      return { repository: repoRefOf(project, ctx), mergeRequest: detail };
    });
  }

  function status(actor: RunActor | null): GitLabReadStatusResponse {
    const url = deps.multiUser ? deps.gitlabUrl() : deps.local?.configured()?.url ?? null;
    let host: string | null = null;
    try {
      host = url ? new URL(url).host : null;
    } catch {
      host = null;
    }
    try {
      assertAvailable({ actor, runId: null, projectId: null, ownRepositoryId: null });
      return { available: true, code: null, multiUser: deps.multiUser, host };
    } catch (err) {
      return { available: false, code: err instanceof ProjectHistoryError ? err.code : 'GITLAB_READ_NOT_CONFIGURED', multiUser: deps.multiUser, host };
    }
  }

  const cloneLimits = {
    maxFileBytes: Math.min(deps.clone?.limits?.maxFileBytes ?? GITLAB_CLONE_LIMITS.maxFileBytes, GITLAB_CLONE_LIMITS.maxFileBytes),
    maxBytes: Math.min(deps.clone?.limits?.maxBytes ?? GITLAB_CLONE_LIMITS.maxBytes, GITLAB_CLONE_LIMITS.maxBytes),
    maxFiles: Math.min(deps.clone?.limits?.maxFiles ?? GITLAB_CLONE_LIMITS.maxFiles, GITLAB_CLONE_LIMITS.maxFiles),
    fetchTimeoutMs: Math.min(deps.clone?.limits?.fetchTimeoutMs ?? GITLAB_CLONE_LIMITS.fetchTimeoutMs, GITLAB_CLONE_LIMITS.fetchTimeoutMs),
    maxRunBytes: Math.min(deps.clone?.limits?.maxRunBytes ?? GITLAB_CLONE_LIMITS.maxRunBytes, GITLAB_CLONE_LIMITS.maxRunBytes),
    maxRunSnapshots: Math.min(deps.clone?.limits?.maxRunSnapshots ?? GITLAB_CLONE_LIMITS.maxRunSnapshots, GITLAB_CLONE_LIMITS.maxRunSnapshots),
  };

  function cloneUrlFor(git: GitTool, pathWithNamespace: string): string {
    if (deps.clone?.cloneUrl) return deps.clone.cloneUrl(pathWithNamespace);
    const base = deps.gitlabUrl();
    if (!base) fail('GITLAB_READ_NOT_CONFIGURED', 409, 'this Design Loom server has no GitLab instance configured');
    const url = new URL(gitlabUrls({ gitlabUrl: base! }).cloneHttps(pathWithNamespace));
    if (url.username || url.password || url.search || url.hash) fail('GITLAB_UNAVAILABLE', 503, 'the GitLab URL is not usable for a snapshot');
    if (url.protocol !== 'https:' && !(git.config.allowInsecureRemote && url.protocol === 'http:')) fail('GITLAB_UNAVAILABLE', 503, 'GitLab must be reachable over https for a snapshot');
    return url.toString();
  }

  const snapshotOnDisk = (hostPath: string): boolean => {
    try { return fs.lstatSync(hostPath).isDirectory() || fs.lstatSync(hostPath).isFile(); } catch { return false; }
  };

  async function clone(ctx: AgentReadContext, repo: string, input: GitLabCloneRequest, scratch: SnapshotScratch | null): Promise<GitLabCloneResponse> {
    assertAvailable(ctx);
    if (!ctx.runId || !scratch) fail('GITLAB_READ_RUN_REQUIRED', 409, 'a snapshot is made inside a run only; use tree / read, or clone the repository yourself');
    const git = deps.clone?.git ?? null;
    if (!git) fail('GITLAB_UNAVAILABLE', 503, 'git is not available on this Design Loom server', { retryable: false });
    const subdir = typeof input?.path === 'string' && input.path ? input.path.replace(/\/+$/u, '') : null;
    if (subdir !== null && !isSafeGitLabRepositoryPath(subdir)) fail('BAD_REQUEST', 400, 'path is not valid');
    const ref = typeof input?.ref === 'string' && input.ref ? input.ref : undefined;
    const cache = cacheFor(ctx)!;
    const prior = cache.cloneQueue;
    let done!: () => void;
    cache.cloneQueue = new Promise<void>((resolve) => { done = resolve; });
    await prior;
    // Owned here until materialised: whatever fails after the fetch, the
    // throwaway git dir never outlives the request (discard is idempotent).
    let fetched: FetchedSnapshot | null = null;
    try {
      return await cloneOnce(ctx, repo, ref, subdir, scratch!, git!, cache, (f) => { fetched = f; });
    } finally {
      await (fetched as FetchedSnapshot | null)?.discard();
      done();
    }
  }

  async function cloneOnce(
    ctx: AgentReadContext,
    repo: string,
    ref: string | undefined,
    subdir: string | null,
    scratch: SnapshotScratch,
    git: GitTool,
    cache: RunCache,
    own: (fetched: FetchedSnapshot) => void,
  ): Promise<GitLabCloneResponse> {
    let fetched: FetchedSnapshot | null = null;
    const op = { verb: 'clone' as const };
    const leasedPart = await withRepo(ctx, repo, 'clone', ref ?? null, async (token, retry, project) => {
      const pinned = await pin(ctx, token, retry, project, ref);
      const name = snapshotDirName(project.id, pinned.sha, subdir);
      const known = cache.snapshots.get(name);
      if (known && snapshotOnDisk(known.hostPath)) return { project, pinned, name, reused: known };
      // Snapshots still on disk (a `release` removes them all at once).
      const live = [...cache.snapshots.entries()].filter(([key, s]) => key !== name && snapshotOnDisk(s.hostPath));
      if (live.length >= cloneLimits.maxRunSnapshots) fail('GITLAB_READ_TOO_LARGE', 413, `a run keeps at most ${cloneLimits.maxRunSnapshots} repository snapshots`, { snapshots: live.length });
      fetched = await fetchSnapshot({ git, url: cloneUrlFor(git, project.path_with_namespace), token, sha: pinned.sha, ref: pinned.ref, gitTmpRoot: deps.clone?.gitTmpRoot, timeoutMs: cloneLimits.fetchTimeoutMs, retry });
      own(fetched);
      return { project, pinned, name, reused: null, usedBytes: live.reduce((sum, [, s]) => sum + s.bytes, 0) };
    }, true);
    const claim = { ...op, targetRepositoryId: leasedPart.project.id, targetRepositoryPath: leasedPart.project.path_with_namespace };
    if (leasedPart.reused) {
      const { hostPath: _hostPath, ...response } = leasedPart.reused;
      const result: GitLabCloneResponse = { ...response, repository: repoRefOf(leasedPart.project, ctx), reused: true };
      report(ctx, claim, { result });
      return result;
    }
    try {
      const made = await materializeSnapshot({
        git,
        fetched: fetched!,
        sha: leasedPart.pinned.sha,
        repositoryId: leasedPart.project.id,
        subdir,
        scratch,
        limits: cloneLimits,
        runBudget: { usedBytes: leasedPart.usedBytes ?? 0, maxBytes: cloneLimits.maxRunBytes },
      });
      const result: GitLabCloneResponse = {
        repository: repoRefOf(leasedPart.project, ctx),
        sha: leasedPart.pinned.sha,
        subjectPath: made.subjectPath,
        lifetime: 'run',
        files: made.files,
        bytes: made.bytes,
        skipped: made.skipped,
      };
      cache.snapshots.set(leasedPart.name, { ...result, hostPath: made.hostPath });
      log(`[gitlab-read] verb=clone repo=${leasedPart.project.id} run=${ctx.runId} files=${made.files} bytes=${made.bytes} skipped=${made.skipped.length}`);
      report(ctx, claim, { result });
      return result;
    } catch (err) {
      const mapped = translate(err, null);
      log(`[gitlab-read] verb=clone repo=${leasedPart.project.id} run=${ctx.runId} outcome=${mapped instanceof ProjectHistoryError ? mapped.code : 'error'}`);
      report(ctx, claim, { error: mapped });
      throw mapped;
    }
  }

  async function check(ctx: AgentReadContext): Promise<GitLabReadCheckResponse> {
    const host = status(ctx.actor).host;
    try {
      await leased(ctx, claimsFor(ctx, 'resolve', {}), (token, retry) => deps.api.searchProjects(token, '', 1, 1, retry));
      return { ok: true, host, code: null, message: null };
    } catch (err) {
      if (err instanceof ProjectHistoryError) return { ok: false, host, code: err.code, message: err.message };
      return { ok: false, host, code: 'GITLAB_UNAVAILABLE', message: 'GitLab could not be reached' };
    }
  }

  return {
    mode: deps.mode,
    assertAvailable,
    status,
    clone,
    check,
    resolve,
    repos,
    refs,
    tree,
    readFiles,
    issues,
    issue,
    mergeRequests,
    mergeRequest,
    forgetRun(runId) {
      runCaches.delete(runId);
      limiter.forget(`run:${runId}`);
    },
  };
}
