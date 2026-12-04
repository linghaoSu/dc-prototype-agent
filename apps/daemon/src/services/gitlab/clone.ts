// F14c §4.2–§4.3 — per-user clones of GitLab-backed projects. Layout (§4.1):
//
//   RUNTIME_DATA_DIR/users/<hubUserId>/clones/<projectId>/       work tree (rw-mounted), NO .git
//   RUNTIME_DATA_DIR/users/<hubUserId>/clones/<projectId>.git/   git dir, 0700, daemon-only
//
// `ensureUserClone` runs only on explicit triggers (POST fetch, run start,
// project open) — never from `resolveProjectDir`/`ensureProject` (I8). The
// materializer uses the F13e plumbing path (`ls-tree` + `cat-file` +
// nofollow writes), never `checkout`/`read-tree -u` (D5). `dataDir` is the
// resolved daemon data root passed in by the caller; this module never reads
// `process.env.OD_DATA_DIR`.

import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';

import type { GitLabProjectMetadata, ProjectGitLabStatus } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import {
  deleteProjectGitLabSync,
  getProjectGitLabSync,
  listProjectGitLabSyncUsers,
  sumUserCloneBytes,
  upsertProjectGitLabSync,
} from '../../db.js';
import { FLOW_INTERNAL_ACCESS, isSafeId, validateProjectPath } from '../../projects.js';
import { isMaterializedTreePath, restoreMissingFlowFiles } from './materialize-tree.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import { ensureUserRuntimeHomes, isValidHubUserId } from '../user-runtime-homes.js';
import { GIT_TIMEOUTS, ProjectHistoryError, type GitTool } from '../project-history/git.js';
import { countObjects } from '../project-history/maintenance.js';
import { listTreeEntries } from '../project-history/read.js';
import {
  PROJECT_HISTORY_GITATTRIBUTES_V1,
  PROJECT_HISTORY_GITIGNORE_V2,
  RepoIntegrityError,
  ensureRepoInitialized,
  gitDirState,
  isRepoLockHeld,
  repoRunOpts,
  verifyRepoIsOwn,
  withRepoLock,
  type RepoHandle,
  type RepoLimits,
} from '../project-history/repo.js';
import type { GitRemote } from './git-remote.js';
import { assertOwnBranchRef, isDefaultBranchName, localDefaultBranchRef, ownBranchFor, remoteTrackingRef } from './refs.js';
import { cloneRootFor } from './layout.js';
import type { TokenLeaseService } from './token-lease.js';

export const OD_CLONE_STATE_FILE = '.od-clone.json';
export const DEFAULT_CLONE_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const FETCH_THROTTLE_MS = 30_000;

export interface OdCloneState {
  v: 1;
  projectId: string;
  gitlabProjectId: number;
  /** The requester's default work line; F14d creates it on the first own commit. */
  currentRef: string;
  defaultBranch: string;
  lastFetchAt: number | null;
  lastPushAt: number | null;
  /**
   * 40-hex sha of the default-branch commit whose tree is on disk. Deletions on
   * the next materialize are computed by re-listing THIS commit's tree from
   * the daemon-only git dir and re-validating every path — never from a path
   * list in this (subject-writable) file.
   */
  materializedTree: string | null;
}

const SHA_RE = /^[0-9a-f]{40}$/u;

export class GitLabCloneError extends ProjectHistoryError {
  constructor(code: 'GITLAB_CLONE_QUOTA' | 'GITLAB_ACTOR_REQUIRED' | 'HISTORY_REPO_INVALID' | 'WORK_LINE_BUSY', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'GitLabCloneError';
  }
}

export interface CloneDeps {
  db: Parameters<typeof getProjectGitLabSync>[0];
  dataDir: string;
  git: GitTool;
  remote: GitRemote;
  lease: TokenLeaseService;
  limits: RepoLimits;
  /** `OD_GITLAB_CLONE_MAX_BYTES`, default 4 GiB. */
  maxBytes: number;
  /**
   * Authenticated immutable-id refresh immediately before clone/fetch work.
   * The composition root persists only provider-owned fields and returns the
   * authoritative project snapshot that this operation must use.
   */
  refreshProjectMetadata?: (actor: RunActor, project: GitLabProjectRecord) => Promise<GitLabProjectRecord>;
  /** Synchronous durable relocation-intent gate. Called while the repo lock is held. */
  assertProjectAvailable?: (projectId: string) => void;
  /**
   * After every completed (non-throttled) fetch and after the first clone,
   * with the repo lock held; the hook decides whether anything moved.
   * Failures are logged and never fail the fetch.
   */
  /**
   * After every completed fetch. `fetch.startedAt` is when that fetch began
   * (this service's clock), so a consumer can tell which of its own records
   * the fetched refs could reflect (F16 tag discovery never retracts a version
   * recorded after the fetch began).
   */
  onFetched?: (actor: RunActor, project: GitLabProjectRecord, repo: RepoHandle, fetch: { startedAt: number }) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

export function cloneMaxBytesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OD_GITLAB_CLONE_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CLONE_MAX_BYTES;
}

export { cloneRootFor, isUserCloneCwd } from './layout.js';

export type GitLabProjectRecord = { id: string; metadata: { gitlab: GitLabProjectMetadata } & Record<string, unknown> };

export interface UserClone {
  repo: RepoHandle;
  state: OdCloneState;
  /** True when this call created the clone (init + first fetch just happened). */
  created: boolean;
}

function requireActor(actor: RunActor | null): RunActor {
  if (!actor) throw new GitLabCloneError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in user');
  return actor;
}

function repoFor(root: string, gitDir: string, gitlab: GitLabProjectMetadata, ownRef: string | null): RepoHandle {
  // F14h H4: the record's kind rides on the handle so only a design-system repo can push a version tag.
  const kind = (gitlab as { kind?: string }).kind === 'design-system' ? 'design-system' : 'project';
  return { root, gitDir, layout: 'external', remote: { name: 'origin', defaultBranch: gitlab.defaultBranch, ownRef, kind } };
}

async function readState(root: string): Promise<OdCloneState | null> {
  try {
    const st = await fs.lstat(path.join(root, OD_CLONE_STATE_FILE));
    if (!st.isFile()) return null;
    // The file sits in the rw work tree, so every field is untrusted input: per-field
    // normalization, and the tree pointer must be a sha the git dir can re-list.
    const parsed = JSON.parse(await fs.readFile(path.join(root, OD_CLONE_STATE_FILE), 'utf8')) as Partial<OdCloneState> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || typeof parsed.projectId !== 'string') return null;
    return {
      v: 1,
      projectId: parsed.projectId,
      gitlabProjectId: Number.isSafeInteger(parsed.gitlabProjectId) ? (parsed.gitlabProjectId as number) : 0,
      currentRef: typeof parsed.currentRef === 'string' ? parsed.currentRef : '',
      defaultBranch: typeof parsed.defaultBranch === 'string' ? parsed.defaultBranch : 'main',
      lastFetchAt: typeof parsed.lastFetchAt === 'number' ? parsed.lastFetchAt : null,
      lastPushAt: typeof parsed.lastPushAt === 'number' ? parsed.lastPushAt : null,
      materializedTree: typeof parsed.materializedTree === 'string' && SHA_RE.test(parsed.materializedTree) ? parsed.materializedTree : null,
    };
  } catch {
    return null;
  }
}

async function writeState(root: string, state: OdCloneState): Promise<void> {
  await writeManagedProjectFileNoFollow(path.join(root, OD_CLONE_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, 0o644);
}

async function lockKey(gitDir: string): Promise<string> {
  try { return await fs.realpath(gitDir); } catch { return gitDir; }
}

export function createCloneService(deps: CloneDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));

  function defaultBranchOf(gitlab: GitLabProjectMetadata): string {
    if (!isDefaultBranchName(gitlab.defaultBranch)) throw new ProjectHistoryError('GITLAB_REF_INVALID', 400, 'invalid default branch on project metadata');
    return gitlab.defaultBranch;
  }

  async function headOfDefault(repo: RepoHandle, defaultBranch: string): Promise<string | null> {
    const refs = await deps.remote.forEachRef(repo, remoteTrackingRef(defaultBranch));
    return refs.find((r) => r.ref === remoteTrackingRef(defaultBranch))?.sha ?? null;
  }

  /**
   * §4.3 — writes the default branch's tree into the work tree through the
   * plumbing path. Symlinks/submodules skipped; reserved segments skipped;
   * deletions limited to paths of the PREVIOUS materialized commit (re-listed
   * from the git dir by sha, each re-validated) that are absent now, so
   * agent-created files are untouched and a crafted state file cannot name a
   * path. `refs/heads/<default>` follows by CAS when fast-forward.
   */
  async function materializeDefaultBranch(repo: RepoHandle, previousTree: string | null, defaultBranch: string, ownSha?: string): Promise<{ sha: string | null; written: string[]; deleted: string[]; skipped: string[] }> {
    const sha = ownSha ?? await headOfDefault(repo, defaultBranch);
    if (!sha) {
      // Empty remote: the F13e dotfiles only.
      const dotfiles: Array<[string, string]> = [['.gitattributes', PROJECT_HISTORY_GITATTRIBUTES_V1], ['.gitignore', PROJECT_HISTORY_GITIGNORE_V2]];
      const written: string[] = [];
      for (const [name, body] of dotfiles) {
        try { await fs.lstat(path.join(repo.root, name)); } catch { await writeManagedProjectFileNoFollow(path.join(repo.root, name), body); written.push(name); }
      }
      return { sha: null, written, deleted: [], skipped: [] };
    }
    if (previousTree === sha) return { sha, written: [], deleted: [], skipped: [] };
    const entries = await listTreeEntries(deps.git, repo, sha);
    const written: string[] = [];
    const skipped: string[] = [];
    const present = new Set<string>();
    for (const entry of entries.values()) {
      if (entry.type !== 'blob' || !(entry.mode === '100644' || entry.mode === '100755')) { skipped.push(entry.path); continue; }
      const rel = safeMaterializedPath(entry.path);
      if (!rel) { skipped.push(entry.path); continue; }
      if (entry.size > deps.limits.maxFileBytes) { skipped.push(rel); continue; }
      present.add(rel);
      const target = path.join(repo.root, rel);
      const blob = await deps.git.run('cat-file', ['blob', '--end-of-options', entry.sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
      await mkdirNoFollow(repo.root, path.dirname(rel));
      const existingStat = await fs.lstat(target).catch(() => null);
      if (existingStat && !existingStat.isFile()) { skipped.push(rel); continue; }
      const existing = existingStat ? await fs.readFile(target).catch(() => null) : null;
      if (existing && existing.equals(blob.stdout)) continue;
      await writeManagedProjectFileNoFollow(target, blob.stdout, entry.mode === '100755' ? 0o755 : 0o644);
      written.push(rel);
    }
    const deleted: string[] = [];
    if (previousTree && SHA_RE.test(previousTree)) {
      const previous = await listTreeEntries(deps.git, repo, previousTree).catch(() => new Map<string, never>());
      for (const prev of previous.values()) {
        const rel = safeMaterializedPath(prev.path);
        if (!rel || present.has(rel)) continue;
        const target = path.join(repo.root, rel);
        const st = await fs.lstat(target).catch(() => null);
        if (st && st.isFile()) { await fs.unlink(target).catch(() => undefined); deleted.push(rel); }
      }
    }
    if (ownSha === undefined) await fastForwardLocalDefault(repo, defaultBranch, sha);
    return { sha, written, deleted, skipped };
  }

  /** CAS: only fast-forward the local default branch pointer (the F13e reader of the team version). */
  async function fastForwardLocalDefault(repo: RepoHandle, defaultBranch: string, sha: string): Promise<void> {
    const localRef = localDefaultBranchRef(defaultBranch);
    const local = (await deps.remote.forEachRef(repo, localRef)).find((r) => r.ref === localRef)?.sha ?? null;
    if (local === null) {
      await deps.git.run('update-ref', ['--end-of-options', localRef, sha, '0000000000000000000000000000000000000000'], { ...repoRunOpts(repo), okExitCodes: [0, 128] });
    } else if (local !== sha && (await deps.remote.isAncestor(repo, local, sha))) {
      await deps.git.run('update-ref', ['--end-of-options', localRef, sha, local], { ...repoRunOpts(repo), okExitCodes: [0, 128] });
    }
  }

  /**
   * F14d: once the requester's own line exists locally, the work tree IS that
   * line (runs and edits commit from it), so a fetch must not write the team
   * version's blobs over it. Only the local default-branch pointer follows.
   */
  async function ownLineExists(repo: RepoHandle, actor: RunActor): Promise<boolean> {
    if (!actor.gitlab) return false;
    const prefix = `refs/heads/od/${actor.gitlab.id}-`;
    const refs = await deps.remote.forEachRef(repo, 'refs/heads/od/').catch(() => [] as Array<{ ref: string; sha: string }>);
    return refs.some((r) => r.ref.startsWith(prefix));
  }

  /** A tree path the daemon may write/unlink under the work tree, else null. */
  function safeMaterializedPath(treePath: string): string | null {
    let rel: string;
    try {
      rel = validateProjectPath(treePath, { [FLOW_INTERNAL_ACCESS]: true });
    } catch {
      return null;
    }
    if (!isMaterializedTreePath(rel) || rel === OD_CLONE_STATE_FILE) return null;
    return rel;
  }

  async function mkdirNoFollow(root: string, relDir: string): Promise<void> {
    if (!relDir || relDir === '.') return;
    let cur = root;
    for (const seg of relDir.split('/')) {
      cur = path.join(cur, seg);
      const st = await fs.lstat(cur).catch(() => null);
      if (!st) await fs.mkdir(cur, { mode: 0o755 });
      else if (!st.isDirectory()) throw new ProjectHistoryError('HISTORY_UNAVAILABLE', 503, 'a materialized directory is shadowed by a non-directory');
    }
  }

  async function quotaCheck(hubUserId: string, extra: number): Promise<void> {
    const total = sumUserCloneBytes(deps.db, hubUserId) + extra;
    if (total > deps.maxBytes) throw new GitLabCloneError('GITLAB_CLONE_QUOTA', 413, 'your GitLab clones exceed the per-user quota', { maxBytes: deps.maxBytes, usedBytes: total });
  }

  async function removeFresh(root: string, gitDir: string): Promise<void> {
    await fs.rm(gitDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }

  async function syncAfterFetch(actor: RunActor, project: GitLabProjectRecord, repo: RepoHandle, previous: OdCloneState | null, op: 'clone' | 'fetch'): Promise<{ state: OdCloneState; head: string | null; materializedFiles: number }> {
    const gitlab = project.metadata.gitlab;
    const defaultBranch = defaultBranchOf(gitlab);
    // Post-fetch quota (D9): bytes are bounded once the pack lands.
    const counts = await countObjects(deps.git, repo);
    const others = sumUserCloneBytes(deps.db, actor.hubUserId) - (getProjectGitLabSync(deps.db, project.id, actor.hubUserId)?.cloneBytes ?? 0);
    if (others + counts.sizeBytes > deps.maxBytes) {
      if (op === 'clone') await removeFresh(repo.root, repo.gitDir);
      throw new GitLabCloneError('GITLAB_CLONE_QUOTA', 413, 'your GitLab clones exceed the per-user quota', { maxBytes: deps.maxBytes, usedBytes: others + counts.sizeBytes });
    }
    const row = getProjectGitLabSync(deps.db, project.id, actor.hubUserId);
    // `currentRef` is authoritative in SQLite and is never carried over from the subject-writable
    // file. It is written once (first clone, from the actor); later fetches keep the recorded line
    // so a branch create / push of another line is not undone by the next fetch.
    const ownRef = row?.currentRef ?? (actor.gitlab ? ownBranchFor(actor).ref : '');
    let materialized: { sha: string | null; written: string[]; deleted: string[]; skipped: string[] };
    if (op === 'fetch' && (await ownLineExists(repo, actor))) {
      // The work tree is the user's own line: leave its bytes alone; only the team pointer moves.
      const sha = await headOfDefault(repo, defaultBranch);
      if (sha) await fastForwardLocalDefault(repo, defaultBranch, sha);
      // Flow files the line tracks but an older materializer left out come back (bytes only, never over a file).
      const ownHead = ownRef ? (await deps.remote.forEachRef(repo, ownRef)).find((r) => r.ref === ownRef)?.sha ?? null : null;
      const restored = ownHead ? await restoreMissingFlowFiles({ git: deps.git, limits: deps.limits }, repo, ownHead, repo.root) : [];
      materialized = { sha, written: restored, deleted: [], skipped: [] };
    } else {
      materialized = await materializeDefaultBranch(repo, previous?.materializedTree ?? null, defaultBranch);
    }
    if (materialized.skipped.length > 0) log(`[gitlab-clone] ${project.id}/${actor.hubUserId}: skipped ${materialized.skipped.length} tree entries (symlink/submodule/reserved/too large)`);
    const at = now();
    const state: OdCloneState = {
      v: 1,
      projectId: project.id,
      gitlabProjectId: gitlab.projectId,
      currentRef: ownRef,
      defaultBranch,
      lastFetchAt: at,
      lastPushAt: previous?.lastPushAt ?? null,
      materializedTree: materialized.sha ?? previous?.materializedTree ?? null,
    };
    await writeState(repo.root, state);
    upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, lastFetchAt: at, cloneBytes: counts.sizeBytes, lastErrorCode: null, updatedAt: at, ...(ownRef && !row?.currentRef ? { currentRef: ownRef } : {}) });
    return { state, head: materialized.sha, materializedFiles: materialized.written.length + materialized.deleted.length };
  }

  interface LockedResult {
    clone: UserClone;
    head: string | null;
    updatedRefs: string[];
    throttled: boolean;
    materializedFiles: number;
    fetchedAt: number;
  }

  /**
   * Under the (user, project) repo lock — acquired ONCE per public call.
   * `mode: 'clone'` = ensure present (init + first fetch only when absent);
   * `mode: 'fetch'` = additionally fetch an existing clone unless throttled
   * (or `force`).
   */
  async function notifyFetched(actor: RunActor, project: GitLabProjectRecord, repo: RepoHandle, fetchStartedAt: number): Promise<void> {
    if (!deps.onFetched) return;
    try {
      await deps.onFetched(actor, project, repo, { startedAt: fetchStartedAt });
    } catch (err) {
      (deps.log ?? ((m: string) => console.warn(m)))(`[gitlab-clone] ${project.id}: after-fetch hook failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function ensureUserCloneLocked(actor: RunActor, project: GitLabProjectRecord, mode: 'clone' | 'fetch', force: boolean): Promise<LockedResult> {
    const gitlab = project.metadata.gitlab;
    const defaultBranch = defaultBranchOf(gitlab);
    const { root, gitDir } = cloneRootFor(deps.dataDir, actor.hubUserId, project.id);
    ensureUserRuntimeHomes(deps.dataDir, actor.hubUserId);
    await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const locator = { root, gitDir, layout: 'external' as const };
    const state = await gitDirState(locator);
    if (state === 'invalid') throw new GitLabCloneError('HISTORY_REPO_INVALID', 503, 'the clone is in an unexpected state; ask an operator to inspect it', { projectId: project.id });
    const ownRef = actor.gitlab ? ownBranchFor(actor).ref : null;
    if (state === 'absent') {
      // Pre-network quota (cached from prior fetches).
      await quotaCheck(actor.hubUserId, 0);
      const { repo: initialized } = await ensureRepoInitialized(deps.git, { root, gitDir, layout: 'external', defaultBranch });
      const repo = repoFor(initialized.root, initialized.gitDir, gitlab, ownRef);
      const fetchStartedAt = now();
      try {
        await deps.remote.remoteAdd(repo, gitlab.pathWithNamespace);
        await deps.remote.fetchAll(actor, repo, gitlab.pathWithNamespace, 'clone', project.id);
      } catch (err) {
        // A non-member gets no local trace (no user data exists yet).
        await removeFresh(root, gitDir);
        throw err;
      }
      const synced = await syncAfterFetch(actor, project, repo, null, 'clone');
      await notifyFetched(actor, project, repo, fetchStartedAt);
      // The clone's own first fetch IS this fetch: report it instead of throttling it.
      return { clone: { repo, state: synced.state, created: true }, head: synced.head, updatedRefs: synced.head ? [remoteTrackingRef(defaultBranch)] : [], throttled: false, materializedFiles: synced.materializedFiles, fetchedAt: synced.state.lastFetchAt ?? now() };
    }
    await verifyRepoIsOwn(deps.git, locator);
    const repo = repoFor(root, gitDir, gitlab, ownRef);
    const previous = await readState(root);
    const existing: OdCloneState = previous ?? {
      v: 1, projectId: project.id, gitlabProjectId: gitlab.projectId, currentRef: ownRef ?? '', defaultBranch,
      lastFetchAt: null, lastPushAt: null, materializedTree: null,
    };
    const row = getProjectGitLabSync(deps.db, project.id, actor.hubUserId);
    const at = now();
    if (mode === 'clone' || (!force && row?.lastFetchAt && at - row.lastFetchAt < FETCH_THROTTLE_MS)) {
      return { clone: { repo, state: existing, created: false }, head: existing.materializedTree, updatedRefs: [], throttled: mode === 'fetch', materializedFiles: 0, fetchedAt: row?.lastFetchAt ?? existing.lastFetchAt ?? at };
    }
    let updated: string[] = [];
    const fetchStartedAt = now();
    try {
      updated = (await deps.remote.fetchAll(actor, repo, gitlab.pathWithNamespace, 'fetch', project.id)).updated;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (typeof code === 'string') {
        try { upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, lastErrorCode: code, updatedAt: at }); } catch { /* non-code → not stored */ }
      }
      throw err;
    }
    const synced = await syncAfterFetch(actor, project, repo, previous, 'fetch');
    // Every completed fetch: refs may already have moved through another path (the work switcher's own fetch).
    await notifyFetched(actor, project, repo, fetchStartedAt);
    return { clone: { repo, state: synced.state, created: false }, head: synced.head, updatedRefs: updated, throttled: false, materializedFiles: synced.materializedFiles, fetchedAt: synced.state.lastFetchAt ?? at };
  }

  async function ensureUserClone(actorIn: RunActor | null, project: GitLabProjectRecord): Promise<UserClone> {
    const actor = requireActor(actorIn);
    const { gitDir } = cloneRootFor(deps.dataDir, actor.hubUserId, project.id);
    return withRepoLock(await lockKey(gitDir), async () => {
      deps.assertProjectAvailable?.(project.id);
      const current = deps.refreshProjectMetadata
        ? await deps.refreshProjectMetadata(actor, project)
        : project;
      return (await ensureUserCloneLocked(actor, current, 'clone', false)).clone;
    });
  }

  async function fetchUserClone(actorIn: RunActor | null, project: GitLabProjectRecord, opts: { force?: boolean } = {}): Promise<{ head: string | null; updatedRefs: string[]; throttled: boolean; materializedFiles: number; fetchedAt: number }> {
    const actor = requireActor(actorIn);
    const { gitDir } = cloneRootFor(deps.dataDir, actor.hubUserId, project.id);
    return withRepoLock(await lockKey(gitDir), async () => {
      deps.assertProjectAvailable?.(project.id);
      const current = deps.refreshProjectMetadata
        ? await deps.refreshProjectMetadata(actor, project)
        : project;
      const r = await ensureUserCloneLocked(actor, current, 'fetch', opts.force === true);
      return { head: r.head, updatedRefs: r.updatedRefs, throttled: r.throttled, materializedFiles: r.materializedFiles, fetchedAt: r.fetchedAt };
    });
  }

  /** Local-only status: no lease, no network, no host paths. */
  async function cloneStatus(actor: RunActor | null, project: GitLabProjectRecord, scopeSufficient: boolean): Promise<ProjectGitLabStatus> {
    const gitlab = project.metadata.gitlab;
    const base: ProjectGitLabStatus = {
      projectId: project.id,
      gitlab: {
        provider: 'gitlab',
        projectId: gitlab.projectId,
        pathWithNamespace: gitlab.pathWithNamespace,
        webUrl: gitlab.webUrl,
        defaultBranch: gitlab.defaultBranch,
        visibility: gitlab.visibility,
        namespaceId: gitlab.namespaceId,
      },
      clone: { state: 'absent', bytes: null, lastFetchAt: null, lastPushAt: null, pushFailures: 0, lastErrorCode: null },
      defaultBranchHead: null,
      ownBranch: null,
      scopeSufficient,
    };
    if (!actor) return base;
    const { root, gitDir } = cloneRootFor(deps.dataDir, actor.hubUserId, project.id);
    const state = await gitDirState({ root, gitDir, layout: 'external' });
    const row = getProjectGitLabSync(deps.db, project.id, actor.hubUserId);
    base.clone = {
      state: state === 'directory' ? 'ready' : state,
      bytes: row?.cloneBytes ?? null,
      lastFetchAt: row?.lastFetchAt ?? null,
      lastPushAt: row?.lastPushAt ?? null,
      pushFailures: row?.pushFailures ?? 0,
      lastErrorCode: row?.lastErrorCode ?? null,
    };
    base.ownBranch = row?.currentRef ?? null;
    if (state === 'directory') {
      try {
        base.defaultBranchHead = await headOfDefault(repoFor(root, gitDir, gitlab, null), defaultBranchOf(gitlab));
      } catch {
        base.defaultBranchHead = null;
      }
    }
    return base;
  }

  /** Project delete (#13): every user's clone + git dir + sync rows. */
  async function removeAllClones(projectId: string): Promise<{ removedUsers: string[] }> {
    if (!isSafeId(projectId)) throw new Error('invalid project id');
    const users = new Set(listProjectGitLabSyncUsers(deps.db, projectId));
    const usersRoot = path.join(deps.dataDir, 'users');
    const dirents = await fs.readdir(usersRoot, { withFileTypes: true }).catch(() => [] as import('node:fs').Dirent[]);
    for (const d of dirents) if (d.isDirectory() && isValidHubUserId(d.name)) users.add(d.name);
    const removed: string[] = [];
    for (const hubUserId of users) {
      const { root, gitDir } = cloneRootFor(deps.dataDir, hubUserId, projectId);
      let touched = false;
      for (const target of [gitDir, root]) {
        const st = await fs.lstat(target).catch(() => null);
        if (!st) continue;
        touched = true;
        await fs.rm(target, { recursive: true, force: true });
      }
      if (touched) removed.push(hubUserId);
    }
    deleteProjectGitLabSync(deps.db, projectId);
    return { removedUsers: removed };
  }

  /** Route gate: a fetch/clone of this (user, project) is in flight. Sync probe (realpath'd key when the dir exists). */
  function isBusy(hubUserId: string, projectId: string): boolean {
    let key: string;
    try {
      key = cloneRootFor(deps.dataDir, hubUserId, projectId).gitDir;
    } catch {
      return false;
    }
    let real = key;
    try { real = fsSync.realpathSync(key); } catch { /* absent → key as-is */ }
    return isRepoLockHeld(real) || isRepoLockHeld(key);
  }

  /** A namespace transfer must wait for every known user's clone operation. */
  function isProjectBusy(projectId: string): boolean {
    const users = new Set(listProjectGitLabSyncUsers(deps.db, projectId));
    try {
      for (const entry of fsSync.readdirSync(path.join(deps.dataDir, 'users'), { withFileTypes: true })) {
        if (entry.isDirectory() && isValidHubUserId(entry.name)) users.add(entry.name);
      }
    } catch {
      // No users root yet means there cannot be a user clone lock.
    }
    return [...users].some((hubUserId) => isBusy(hubUserId, projectId));
  }

  /** R3a: install an already-prepared exact own ref using the existing safe materializer and quota. */
  async function materializeWorkLine(actor: RunActor, project: GitLabProjectRecord, ref: string, sha: string): Promise<void> {
    const own = assertOwnBranchRef(actor, ref);
    if (!SHA_RE.test(sha)) throw new ProjectHistoryError('GITLAB_REF_INVALID', 400, 'invalid work line version');
    const { root, gitDir } = cloneRootFor(deps.dataDir, actor.hubUserId, project.id);
    await withRepoLock(await lockKey(gitDir), async () => {
      deps.assertProjectAvailable?.(project.id);
      const repo = repoFor(root, gitDir, project.metadata.gitlab, own.ref);
      const actual = (await deps.git.run('rev-parse', ['--verify', '--end-of-options', own.ref], repoRunOpts(repo))).stdout.toString('utf8').trim();
      if (actual !== sha) throw new ProjectHistoryError('HISTORY_REF_MOVED', 409, 'the work line changed');
      const bytes = await countObjects(deps.git, repo);
      const others = sumUserCloneBytes(deps.db, actor.hubUserId) - (getProjectGitLabSync(deps.db, project.id, actor.hubUserId)?.cloneBytes ?? 0);
      if (others + bytes.sizeBytes > deps.maxBytes) throw new GitLabCloneError('GITLAB_CLONE_QUOTA', 413, 'your GitLab clones exceed the per-user quota');
      const previous = await readState(root);
      const result = await materializeDefaultBranch(repo, previous?.materializedTree ?? null, project.metadata.gitlab.defaultBranch, sha);
      if (result.skipped.length) throw new ProjectHistoryError('GITLAB_ASSOCIATION_UNSUPPORTED', 409, 'the repository contains files that cannot be materialized');
      if (!previous) throw new ProjectHistoryError('HISTORY_REPO_INVALID', 503, 'clone state is missing');
      const at = now();
      await writeState(root, { ...previous, currentRef: own.ref, materializedTree: sha, lastPushAt: at });
      upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, currentRef: own.ref, cloneBytes: bytes.sizeBytes, lastPushAt: at, lastPushVersionId: sha, pushFailures: 0, lastErrorCode: null, updatedAt: at });
    });
  }
  return { ensureUserClone, fetchUserClone, cloneStatus, materializeDefaultBranch, materializeWorkLine, removeAllClones, isBusy, isProjectBusy, cloneRootFor: (hubUserId: string, projectId: string) => cloneRootFor(deps.dataDir, hubUserId, projectId) };
}

export type CloneService = ReturnType<typeof createCloneService>;

export { RepoIntegrityError };
