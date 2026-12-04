// F14d §3 — the scaffold state machine for `POST /api/projects` gitlab mode.
//
//   verify_access → create_repo → bootstrap → protect → protect_tags → own_line → probe_pages → READY
//
// F14i: with `ScaffoldInput.source` set the machine connects an EXISTING
// project — `bootstrap` delegates to `connect.ts` (one daemon-owned commit on
// the in-tree F13e repo, pushed verbatim through the same ticket). Prelaunch
// collaboration data is rejected by connect preflight and never enters this
// state machine.
//
// Persisted authority is `project_gitlab_scaffold` (scaffold-store.ts);
// `metadata.gitlab` is the read model. One `withGitLabToken` lease per step in
// a fixed order (`api, clone, push, api, push, api`, D13); every REST call goes
// through `gitlab-api.ts` with `lease.token`. The bootstrap push is the only
// push that targets the default branch and needs the single-use ticket the
// store mints by SQL CAS while the row is at step `bootstrap` (J1). Failure at
// any step keeps the local project row as `failed{step, code}` with a Retry
// that resumes at `step`; the GitLab repo is never deleted by the daemon.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { API_ERROR_CODES, canCreateProjectInGroup, normalizeGitLabProjectCreationLevel, type GitLabProjectMetadata, type GitLabScaffoldStep } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { upsertProjectGitLabSync } from '../../db.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import { GIT_TIMEOUTS, ProjectHistoryError, type GitTool } from '../project-history/git.js';
import { formatCommitMessage, parseCommitMessage } from '../project-history/message.js';
import {
  changedLinesFor,
  commitStaged,
  isRepoLockHeld,
  readHead,
  repoRunOpts,
  stagePaths,
  withRepoLock,
  writeHistoryDotfiles,
  type RepoHandle,
  type RepoLimits,
} from '../project-history/repo.js';
import type { CloneService, GitLabProjectRecord } from './clone.js';
import { connectBootstrap, type ConnectSource } from './connect.js';
import type { GitRemote } from './git-remote.js';
import { GitLabApiError, type GitLabApi } from './gitlab-api.js';
import { ciFileFor, probePagesMode } from './pages-ci.js';
import { bootstrapRefspec, localDefaultBranchRef, ownBranchFor, pushRefspec, remoteTrackingRef } from './refs.js';
import { ScaffoldStoreError, type ScaffoldStore } from './scaffold-store.js';
import type { TokenLeaseService } from './token-lease.js';
import type { RepositoryAssociationInput, RepositoryAssociationService } from './associate.js';

export const SCAFFOLD_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/u;
/** A `pending` row with no machine behind it for this long is an orphan (crash/restart) → `failed{DAEMON_RESTARTED}`. */
export const SCAFFOLD_STALE_PENDING_MS = 30_000;
/** How often the sweep looks for orphaned `pending` rows after boot. */
export const SCAFFOLD_SWEEP_INTERVAL_MS = 60_000;
const ZERO_SHA = '0'.repeat(40);

export class ScaffoldError extends ProjectHistoryError {
  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'ScaffoldError';
  }
}

/** How many suffixed candidates a derived slug tries before the collision is reported. */
const DERIVED_SLUG_ATTEMPTS = 20;

/** The `n`th candidate for a derived slug: `base` itself, then `base-2`, `base-3`, … (kept ≤ 63). */
export function derivedSlugCandidate(base: string, n: number): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  return `${base.slice(0, 63 - suffix.length).replace(/[-._]+$/u, '')}${suffix}`;
}

/** Which candidate `slug` is for `base` (a resumed create continues from there); 1 when it is not one. */
function derivedSlugIndex(base: string, slug: string): number {
  const n = Number(/-(\d+)$/u.exec(slug)?.[1]);
  return Number.isSafeInteger(n) && n > 1 && derivedSlugCandidate(base, n) === slug ? n : 1;
}

/** `slugify(name)` for the GitLab `path`: lowercase, `[^a-z0-9._-]` → `-`, trimmed, ≤ 63. */
export function slugifyProjectName(name: string): string {
  const out = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^[-._]+|[-._]+$/gu, '').slice(0, 63).replace(/[-._]+$/u, '');
  return SCAFFOLD_SLUG_RE.test(out) ? out : `project-${Date.now().toString(36)}`;
}

export interface ScaffoldInput {
  /** R3a server-sealed strategy: never enters create/bootstrap/protection. */
  association?: RepositoryAssociationInput;
  namespace: 'personal' | { groupId: number };
  slug: string;
  /**
   * Set when nobody chose the repo name (the create derived it from the project
   * name): a path already taken in the namespace is then suffixed (`-2`, `-3`, …)
   * instead of failing. Absent = the slug is the user's and stays exact.
   */
  derivedSlugBase?: string;
  /** Template files deferred into the bootstrap commit (D9). */
  templateFiles: Array<{ name: string; content: string | Buffer }>;
  visibility?: 'private' | 'internal' | 'public';
  /**
   * F14h §3.1: a design-system repository runs the same machine plus
   * `protect_tags` (`v*`, create level 30) and skips the Pages probe. The
   * bootstrap commit carries the importer's file roster in `templateFiles`.
   */
  kind?: 'project' | 'design-system';
  /**
   * F14i §3.2: connect an existing managed project. `bootstrap` runs
   * `connectBootstrap` on the project's in-tree F13e repo instead of a fresh
   * first version.
   */
  source?: ConnectSource;
}

export interface ScaffoldDeps {
  db: Parameters<typeof upsertProjectGitLabSync>[0];
  git: GitTool;
  api: GitLabApi;
  remote: GitRemote;
  lease: TokenLeaseService;
  clones: CloneService;
  store: ScaffoldStore;
  limits: RepoLimits;
  gitlabUrl: () => string | null;
  pagesUrlOverride: () => string | null;
  getProject: (id: string) => GitLabProjectRecord | null;
  /** Writes `metadata.gitlab` fields (daemon-owned). */
  patchGitLabMetadata: (projectId: string, patch: Partial<GitLabProjectMetadata>) => void;
  association?: RepositoryAssociationService;
  /** Project-specific fresh sealed actor authority immediately before the synchronous READY transaction. */
  beforeReady?: (actor: RunActor, projectId: string, input: ScaffoldInput) => Promise<void>;
  /**
   * F14i (connect only). `projectRoot(id)` is `PROJECTS_DIR/<id>` (the in-tree
   * repo); `flushEdits` lands the debounced edit commit; `onReady` writes
   * `history.mode:'gitlab'` + `connectedFrom` and the team binding at READY
   * (the projection of a successful connect onto the project row).
   */
  connect?: {
    projectRoot: (projectId: string) => string;
    flushEdits: (projectId: string) => Promise<void>;
    onReady: (projectId: string, source: ConnectSource, actor: RunActor) => void;
  };
  emit: (projectId: string, payload: { type: 'scaffold-changed'; projectId: string; state: 'pending' | 'ready' | 'failed'; step: GitLabScaffoldStep; code: string | null; at: number } | { type: 'gitlab-sync-changed'; projectId: string; at: number } | { type: 'history-changed'; projectId: string; versionId: string; kind: 'import'; at: number }) => void;
  now?: () => number;
  log?: (message: string) => void;
  /** Test hook: throws to inject a fault before the named step runs its calls. */
  beforeStep?: (step: GitLabScaffoldStep, attempt: number) => Promise<void> | void;
  /** Test hook: throws to inject a fault right after a step's push landed on GitLab, before the row advances. */
  afterPush?: (step: 'bootstrap' | 'own_line', attempt: number) => Promise<void> | void;
}

export interface ScaffoldService {
  /** Starts (or resumes) the detached machine; resolves to the tracking promise. Never throws synchronously. */
  start(actor: RunActor, projectId: string, input: ScaffoldInput): Promise<void>;
  /**
   * `POST …/scaffold/retry`: same gates as create; 409 while running. F14i: a
   * connect retry re-preflights and passes the fresh `source` (the head may
   * have moved, R2); the persisted input is updated before the machine resumes.
   */
  retry(actor: RunActor, projectId: string, patch?: Pick<ScaffoldInput, 'source'>): Promise<void>;
  isRunning(projectId: string): boolean;
  /** Awaits a running machine (tests, shutdown). */
  settle(projectId: string): Promise<void>;
  /** Daemon boot: every `pending` row (no machine can be running yet) → `failed{DAEMON_RESTARTED}`. */
  reconcileOnBoot(): string[];
  /** Periodic sweep: `pending` rows with no in-flight machine and no update for `SCAFFOLD_STALE_PENDING_MS` → `failed{DAEMON_RESTARTED}`. */
  sweep(): string[];
  /** Starts the periodic sweep; returns the stopper. */
  startSweep(intervalMs?: number): () => void;
}

const STEP_ORDER: readonly GitLabScaffoldStep[] = ['verify_access', 'create_repo', 'bootstrap', 'protect', 'protect_tags', 'own_line', 'probe_pages'];
const ASSOCIATION_STEPS: readonly GitLabScaffoldStep[] = ['inspect_repo', 'import_history', 'prepare_work_line', 'probe_pages'];

function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : 'GITLAB_UNAVAILABLE';
}

const API_CODES: ReadonlySet<string> = new Set<string>(API_ERROR_CODES);

/**
 * The store accepts API error codes only (I10). A Node fs code (`ENOENT`,
 * `EACCES`, …) or a git command code must still land the row at
 * `failed{step}` so Retry exists: they become `SCAFFOLD_FAILED`.
 */
function storableCodeOf(err: unknown): string {
  const code = codeOf(err);
  return API_CODES.has(code) ? code : 'SCAFFOLD_FAILED';
}

export function createScaffoldService(deps: ScaffoldDeps): ScaffoldService {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const inFlight = new Map<string, Promise<void>>();
  /** Inputs of the original create, kept so a retry can redo `create_repo`/`bootstrap` (templates, slug). */
  const inputs = new Map<string, ScaffoldInput>();

  function gitlabOf(projectId: string): GitLabProjectMetadata {
    const project = deps.getProject(projectId);
    if (!project) throw new ScaffoldError('PROJECT_NOT_FOUND', 404, 'project not found');
    return project.metadata.gitlab;
  }

  function record(projectId: string): GitLabProjectRecord {
    const project = deps.getProject(projectId);
    if (!project) throw new ScaffoldError('PROJECT_NOT_FOUND', 404, 'project not found');
    return project;
  }

  function emitStep(projectId: string, state: 'pending' | 'ready' | 'failed', step: GitLabScaffoldStep, code: string | null): void {
    deps.emit(projectId, { type: 'scaffold-changed', projectId, state, step, code, at: now() });
  }

  async function lockKey(repo: RepoHandle): Promise<string> {
    try { return await fs.realpath(repo.gitDir); } catch { return repo.gitDir; }
  }

  // ------------------------------------------------------------ steps -----

  interface NamespaceFacts { namespaceId: number | null; nsPath: string; visibility: 'private' | 'internal' | 'public' }

  /**
   * `verify_access` (live check, J3/D5) inside an already-held `api` lease: the
   * requester's membership against the group's own `project_creation_level`
   * (a Developer may create where the team allows it). The code stays
   * `GITLAB_MAINTAINER_REQUIRED` for compatibility with every reader of it.
   */
  async function verifyAccessLeased(actor: RunActor, input: ScaffoldInput, lease: { token: string }, retry: import('./token-lease.js').RetrySignal): Promise<NamespaceFacts> {
    if (input.namespace === 'personal') return { namespaceId: null, nsPath: actor.gitlab!.username, visibility: input.visibility ?? 'private' };
    const groupId = input.namespace.groupId;
    const member = await deps.api.groupMember(lease.token, groupId, actor.gitlab!.id, retry);
    const refuse = (): never => {
      throw new ScaffoldError('GITLAB_MAINTAINER_REQUIRED', 403, 'this team does not let you create projects in it', { groupId, accessLevel: member?.access_level ?? null });
    };
    // Below Developer no creation level admits; skip the group read.
    if (!member || member.access_level < 30) refuse();
    const group = await deps.api.group(lease.token, groupId, retry);
    if (!canCreateProjectInGroup({ accessLevel: member!.access_level, projectCreationLevel: normalizeGitLabProjectCreationLevel(group.project_creation_level) })) refuse();
    // Group repositories inherit the provider's exact visibility. Silently
    // downgrading a public Group to internal made public designs unreachable.
    return { namespaceId: group.id, nsPath: group.full_path, visibility: group.visibility };
  }

  /**
   * `verify_access` + `create_repo` share ONE `api` lease (D13). Resume at
   * `create_repo` re-verifies (cheap, and access may have changed) and adopts
   * an orphan only when this creator made it and it is still empty (D6).
   */
  async function verifyAndCreate(actor: RunActor, projectId: string, input: ScaffoldInput, hookAlreadyRan: boolean): Promise<void> {
    const row = deps.store.get(projectId);
    if (row?.gitlabProjectId && row.pathWithNamespace) { deps.store.setStep(projectId, 'bootstrap', now()); return; }
    await deps.lease.withGitLabToken(actor, { operation: 'api', projectId }, async (lease, retry) => {
      const ns = await verifyAccessLeased(actor, input, lease, retry);
      deps.store.setStep(projectId, 'create_repo', now());
      emitStep(projectId, 'pending', 'create_repo', null);
      if (!hookAlreadyRan) await deps.beforeStep?.('create_repo', deps.store.get(projectId)?.attempt ?? 1);
      const name = record(projectId).metadata.name;
      const baseTitle = typeof name === 'string' && name.trim() ? name.trim() : input.slug;
      // A previous attempt may have created the repo and died before persisting the id.
      const resuming = (row?.attempt ?? 1) > 1 || row?.step === 'create_repo';
      // A derived slug walks `base`, `base-2`, … past paths (and names) already taken;
      // the candidate is persisted BEFORE its create so a resume adopts the right path.
      const base = input.derivedSlugBase;
      const firstN = base ? derivedSlugIndex(base, input.slug) : 1;
      let created: Awaited<ReturnType<GitLabApi['createProject']>> | null = null;
      for (let n = firstN; ; n++) {
        const slug = base ? derivedSlugCandidate(base, n) : input.slug;
        if (slug !== input.slug) {
          input = { ...input, slug };
          inputs.set(projectId, input);
          deps.store.replaceInput(projectId, input);
        }
        const exhausted = !base || n >= DERIVED_SLUG_ATTEMPTS;
        const existing = resuming || n > firstN ? await deps.api.project(lease.token, `${ns.nsPath}/${slug}`, retry) : null;
        if (existing) {
          // Only the resumed candidate can be our own orphan; any other taken path is skipped.
          if (n === firstN && existing.creator_id === actor.gitlab!.id && existing.empty_repo) { created = existing; break; }
          if (exhausted) throw new ScaffoldError('GITLAB_PROJECT_EXISTS', 409, 'a GitLab project already exists at that path', { pathWithNamespace: existing.path_with_namespace });
          continue;
        }
        try {
          created = await deps.api.createProject(lease.token, {
            name: n > 1 ? `${baseTitle} ${n}` : baseTitle,
            path: slug,
            ...(ns.namespaceId !== null ? { namespace_id: ns.namespaceId } : {}),
            default_branch: 'main',
            initialize_with_readme: false,
            squash_option: 'never',
            merge_method: 'merge',
            remove_source_branch_after_merge: false,
            only_allow_merge_if_pipeline_succeeds: false,
            visibility: ns.visibility,
          }, retry);
          break;
        } catch (err) {
          if (exhausted || (err as { code?: unknown } | null)?.code !== 'GITLAB_PROJECT_EXISTS') throw err;
        }
      }
      const p = created!;
      if (!p.namespace || !Number.isSafeInteger(p.namespace.id) || p.namespace.id <= 0
        || (input.namespace === 'personal'
          ? p.namespace.kind !== 'user'
          : p.namespace.kind !== 'group' || p.namespace.id !== ns.namespaceId)) {
        throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'GitLab returned an inconsistent project namespace');
      }
      if (!['private', 'internal', 'public'].includes(p.visibility ?? '') || p.visibility !== ns.visibility) {
        throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'GitLab returned an inconsistent project visibility', {
          expectedVisibility: ns.visibility,
        });
      }
      // Same tick as the parse: the row and the read model learn the id together.
      deps.store.setStep(projectId, 'bootstrap', now(), { gitlabProjectId: p.id, pathWithNamespace: p.path_with_namespace });
      deps.patchGitLabMetadata(projectId, {
        projectId: p.id,
        pathWithNamespace: p.path_with_namespace,
        webUrl: p.web_url,
        defaultBranch: 'main',
        visibility: p.visibility as GitLabProjectMetadata['visibility'],
        namespaceId: p.namespace.id,
      });
    });
  }

  /** F14i §3.2 — `bootstrap(connect)`: the in-tree repo pushes `main` verbatim + one connect commit. */
  async function bootstrapConnect(actor: RunActor, projectId: string, source: ConnectSource, resumed: boolean): Promise<void> {
    const connect = deps.connect;
    if (!connect) throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'connecting existing projects is not wired on this daemon');
    const gitlab = gitlabOf(projectId);
    const result = await connectBootstrap({
      git: deps.git,
      remote: deps.remote,
      store: deps.store,
      limits: deps.limits,
      flushEdits: connect.flushEdits,
      now,
      ...(deps.afterPush ? { afterPush: (step: 'bootstrap', attempt: number) => deps.afterPush!(step, attempt) } : {}),
    }, {
      actor,
      projectId,
      projectRoot: connect.projectRoot(projectId),
      source,
      gitlab: { pathWithNamespace: gitlab.pathWithNamespace, defaultBranch: gitlab.defaultBranch || 'main', pagesMode: gitlab.pagesMode ?? 'unknown' },
      resumed,
    });
    deps.store.setStep(projectId, 'protect', now(), { bootstrapSha: result.sha });
    deps.emit(projectId, { type: 'history-changed', projectId, versionId: result.sha, kind: 'import', at: now() });
  }

  async function bootstrap(actor: RunActor, projectId: string, input: ScaffoldInput, resumed: boolean): Promise<void> {
    if (input.source) return bootstrapConnect(actor, projectId, input.source, resumed);
    const project = record(projectId);
    const gitlab = project.metadata.gitlab;
    const defaultBranch = gitlab.defaultBranch || 'main';
    // `clone` lease: ensures the per-user clone (init + first fetch; empty remote → no default sha).
    const clone = await deps.clones.ensureUserClone(actor, project);
    const repo: RepoHandle = { ...clone.repo, ref: localDefaultBranchRef(defaultBranch) };
    if (resumed) {
      // §3.2 resume: a previous attempt may have pushed main before dying, or a stranger may have.
      // `empty_repo:false ∧ main head has trailer OD-Kind: bootstrap` → adopt; otherwise refuse.
      const heads = await deps.remote.lsRemoteHeads(actor, repo, gitlab.pathWithNamespace, projectId);
      const remoteHead = heads.get(defaultBranch);
      if (remoteHead) {
        await deps.remote.fetchAll(actor, repo, gitlab.pathWithNamespace, 'fetch', projectId).catch(() => undefined);
        let ours = false;
        try {
          const message = (await deps.git.run('log', ['-1', '--format=%B', '--end-of-options', remoteHead], repoRunOpts(repo))).stdout.toString('utf8');
          ours = parseCommitMessage(message).kind === 'bootstrap';
        } catch { ours = false; }
        if (!ours) throw new ScaffoldError('GITLAB_PROJECT_EXISTS', 409, 'the team version already has content that Design Loom did not create', { pathWithNamespace: gitlab.pathWithNamespace });
        await deps.git.run('update-ref', ['--end-of-options', localDefaultBranchRef(defaultBranch), remoteHead], { ...repoRunOpts(repo), okExitCodes: [0, 128] });
        deps.store.setStep(projectId, 'protect', now(), { bootstrapSha: remoteHead });
        return;
      }
    }
    await withRepoLock(await lockKey(repo), async () => {
      // Files of the bootstrap commit: the two F13e dotfiles, the CI file, and the deferred templates (D9).
      await writeHistoryDotfiles(repo.root, { force: true });
      const files = ['.gitattributes', '.gitignore'];
      if (input.kind !== 'design-system') {
        const currentMode = gitlab.pagesMode ?? 'unknown';
        await writeManagedProjectFileNoFollow(path.join(repo.root, '.gitlab-ci.yml'), ciFileFor(currentMode));
        files.push('.gitlab-ci.yml');
      }
      for (const f of input.templateFiles) {
        const rel = f.name.replace(/\\/gu, '/').replace(/^\/+/u, '');
        if (!rel || rel.split('/').some((seg) => seg === '..' || seg === '.git' || seg === '')) continue;
        await fs.mkdir(path.dirname(path.join(repo.root, rel)), { recursive: true });
        await writeManagedProjectFileNoFollow(path.join(repo.root, rel), f.content);
        files.push(rel);
      }
      const staging = await stagePaths(deps.git, repo, files, deps.limits, new Set());
      const message = formatCommitMessage({
        type: 'chore',
        title: 'start version history',
        kind: 'bootstrap',
        actor: actor.hubUserId,
        changed: changedLinesFor(staging.staged),
        skipped: staging.skipped,
      });
      const at = Math.floor(now() / 1000);
      const identity = { name: actor.displayName ?? actor.username, email: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, date: at };
      const local = await readHead(deps.git, repo);
      let sha: string;
      if (local) {
        sha = local; // a previous attempt committed locally and died before pushing
      } else {
        const outcome = await commitStaged(deps.git, { repo, staged: staging.staged, message, author: identity, committer: identity, parent: null, indexTag: 'bootstrap', ref: repo.ref! });
        if (outcome.kind !== 'committed') throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'the first version could not be recorded');
        sha = outcome.sha;
      }
      // J1: the ticket is claimable only while the row is at step `bootstrap`.
      const ticket = deps.store.claimBootstrapTicket(projectId);
      try {
        await deps.remote.pushBootstrap(actor, repo, gitlab.pathWithNamespace, bootstrapRefspec(defaultBranch), ticket, projectId);
      } catch (err) {
        if (codeOf(err) === 'GITLAB_PUSH_REJECTED') {
          throw new ScaffoldError('GITLAB_PROJECT_EXISTS', 409, 'someone else started the team version first', { pathWithNamespace: gitlab.pathWithNamespace });
        }
        throw err;
      }
      await deps.afterPush?.('bootstrap', deps.store.get(projectId)?.attempt ?? 1);
      await deps.git.run('update-ref', ['--end-of-options', remoteTrackingRef(defaultBranch), sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
      deps.store.setStep(projectId, 'protect', now(), { bootstrapSha: sha });
      deps.emit(projectId, { type: 'history-changed', projectId, versionId: sha, kind: 'import', at: now() });
    });
  }

  async function protect(actor: RunActor, projectId: string): Promise<void> {
    const gitlab = gitlabOf(projectId);
    const rules = [
      { name: gitlab.defaultBranch || 'main', push_access_level: 0, merge_access_level: 30, allow_force_push: false as const },
      { name: 'od/*', push_access_level: 30, merge_access_level: 30, allow_force_push: false as const },
    ];
    await deps.lease.withGitLabToken(actor, { operation: 'api', projectId }, async (lease, retry) => {
      for (const rule of rules) {
        const existing = await deps.api.protectedBranch(lease.token, gitlab.projectId, rule.name, retry);
        const matches = (branch: typeof existing): boolean => Boolean(branch
          && branch.name === rule.name
          && branch.push_access_levels?.length === 1
          && branch.push_access_levels[0]?.access_level === rule.push_access_level
          && branch.merge_access_levels?.length === 1
          && branch.merge_access_levels[0]?.access_level === rule.merge_access_level
          && branch.allow_force_push !== true);
        if (matches(existing)) continue;
        // GitLab installs its default `main` rule asynchronously after the
        // first push, so it can reappear between our unprotect and protect
        // more than once. Converge on the stored rule a few times; a rule that
        // still differs is a provider race, not missing permission — a real
        // permission refusal surfaces as the API's own 403.
        let current = existing;
        let converged = false;
        for (let round = 0; round < 4 && !converged; round += 1) {
          if (current) await deps.api.unprotectBranch(lease.token, gitlab.projectId, rule.name, retry);
          const applied = await deps.api.protectBranch(lease.token, gitlab.projectId, rule, retry);
          if (applied !== 'exists' && matches(applied)) { converged = true; break; }
          current = await deps.api.protectedBranch(lease.token, gitlab.projectId, rule.name, retry);
          converged = matches(current);
        }
        if (!converged) {
          throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'GitLab kept replacing the branch protection; try again', { name: rule.name });
        }
      }
    });
    deps.store.setStep(projectId, 'protect_tags', now());
  }

  /** F14h H2 — DS repos only: `protected_tags { name:'v*', create_access_level:30 }`. Projects pass straight through. */
  async function protectTags(actor: RunActor, projectId: string, input: ScaffoldInput): Promise<void> {
    if (input.kind === 'design-system') {
      const gitlab = gitlabOf(projectId);
      await deps.lease.withGitLabToken(actor, { operation: 'api', projectId }, async (lease, retry) => {
        const existing = await deps.api.protectedTag(lease.token, gitlab.projectId, 'v*', retry);
        if (existing?.create_access_levels?.some((l) => l.access_level === 30)) return;
        const r = await deps.api.protectTag(lease.token, gitlab.projectId, { name: 'v*', create_access_level: 30 }, retry);
        if (r === 'exists') {
          const again = await deps.api.protectedTag(lease.token, gitlab.projectId, 'v*', retry);
          if (!again) throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'published versions could not be protected; try again', { name: 'v*' });
        }
      });
    }
    deps.store.setStep(projectId, 'own_line', now());
  }

  async function ownLine(actor: RunActor, projectId: string, resumed: boolean): Promise<void> {
    const project = record(projectId);
    const gitlab = project.metadata.gitlab;
    const row = deps.store.get(projectId);
    const bootstrapSha = row?.bootstrapSha;
    if (!bootstrapSha) throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'the first version is missing; retry from the start', { step: 'own_line' });
    const clone = await deps.clones.ensureUserClone(actor, project);
    const own = ownBranchFor(actor);
    const repo: RepoHandle = { ...clone.repo, ref: own.ref };
    await withRepoLock(await lockKey(repo), async () => {
      const short = own.ref.slice('refs/heads/'.length);
      // Resume only: the previous attempt may have pushed the line before dying.
      const heads = resumed ? await deps.remote.lsRemoteHeads(actor, repo, gitlab.pathWithNamespace, projectId) : new Map<string, string>();
      let pushedSha: string;
      if (!heads.has(short)) {
        const local = await readHead(deps.git, repo);
        if (!local) await deps.git.run('update-ref', ['--end-of-options', own.ref, bootstrapSha, ZERO_SHA], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
        await deps.remote.push(actor, repo, gitlab.pathWithNamespace, pushRefspec(actor, own.ref), projectId);
        await deps.afterPush?.('own_line', row?.attempt ?? 1);
        pushedSha = local ?? bootstrapSha;
        await deps.git.run('update-ref', ['--end-of-options', `refs/remotes/origin/${short}`, pushedSha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
      } else {
        const remoteSha = heads.get(short)!;
        const local = await readHead(deps.git, repo);
        if (!local) await deps.git.run('update-ref', ['--end-of-options', own.ref, remoteSha, ZERO_SHA], { ...repoRunOpts(repo), okExitCodes: [0, 128] });
        pushedSha = local ?? remoteSha;
      }
      const at = now();
      // The line is on GitLab at `pushedSha`: the sync read model says `pushed`, not `pending`.
      upsertProjectGitLabSync(deps.db, { projectId, userId: actor.hubUserId, currentRef: own.ref, lastPushAt: at, lastPushVersionId: pushedSha, pushFailures: 0, lastErrorCode: null, updatedAt: at });
      await writeCloneCurrentRef(repo.root, own.ref);
    });
    deps.store.setStep(projectId, 'probe_pages', now());
  }

  async function writeCloneCurrentRef(root: string, ref: string): Promise<void> {
    const file = path.join(root, '.od-clone.json');
    try {
      const st = await fs.lstat(file);
      if (!st.isFile()) return;
      const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
      await writeManagedProjectFileNoFollow(file, `${JSON.stringify({ ...parsed, currentRef: ref }, null, 2)}\n`, 0o644);
    } catch {
      // best-effort: the SQLite row is the authority
    }
  }

  async function probePages(actor: RunActor, projectId: string): Promise<string[]> {
    const gitlab = gitlabOf(projectId);
    const base = deps.gitlabUrl();
    const result = await deps.lease.withGitLabToken(actor, { operation: 'api', projectId }, async (lease) =>
      probePagesMode(deps.api, lease.token, gitlab.projectId, { pagesUrlOverride: deps.pagesUrlOverride(), pathWithNamespace: gitlab.pathWithNamespace, gitlabUrl: base ?? 'https://invalid.invalid' }),
    ).catch(() => ({ pagesMode: 'unknown' as const, pagesUrl: null, warnings: ['pages_probe_failed'] }));
    deps.patchGitLabMetadata(projectId, { pagesMode: result.pagesMode, pagesUrl: result.pagesUrl });
    return result.warnings;
  }

  // ---------------------------------------------------------- machine -----

  async function runMachine(actor: RunActor, projectId: string, input: ScaffoldInput): Promise<void> {
    let row = deps.store.get(projectId) ?? deps.store.begin(projectId, now());
    let step = row.step as GitLabScaffoldStep;
    const resumeStep = step;
    const order = input.association ? ASSOCIATION_STEPS : STEP_ORDER;
    emitStep(projectId, 'pending', step, null);
    try {
      if (order.indexOf(step) < 0) throw new ScaffoldError('GITLAB_ASSOCIATION_REF_MOVED', 409, 'the saved repository setup strategy is invalid');
      for (let i = order.indexOf(step); i < order.length; i += 1) {
        step = order[i]!;
        row = deps.store.get(projectId)!;
        if (row.step !== step) deps.store.setStep(projectId, step, now());
        emitStep(projectId, 'pending', step, null);
        await deps.beforeStep?.(step, row.attempt);
        switch (step) {
          case 'inspect_repo':
            if (!input.association || !deps.association) throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'repository association is unavailable');
            await deps.association.verify(actor, projectId, input.association);
            deps.patchGitLabMetadata(projectId, deps.association.metadata(input.association));
            deps.store.setStep(projectId, 'import_history', now(), { gitlabProjectId: input.association.repository.repositoryId, pathWithNamespace: input.association.repository.pathWithNamespace });
            break;
          case 'import_history': {
            if (!input.association || !deps.association) throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'repository association is unavailable');
            const prepared = await deps.association.prepare(actor, record(projectId), input.association);
            deps.store.setStep(projectId, 'prepare_work_line', now(), { bootstrapSha: prepared });
            break;
          }
          case 'prepare_work_line':
            if (!input.association || !deps.association) throw new ScaffoldError('GITLAB_UNAVAILABLE', 503, 'repository association is unavailable');
            await deps.association.push(actor, record(projectId), input.association);
            deps.store.setStep(projectId, 'probe_pages', now());
            break;
          case 'verify_access':
          case 'create_repo':
            await verifyAndCreate(actor, projectId, input, step === 'create_repo');
            // Both steps ran inside one lease; the row is at `bootstrap` now.
            i = order.indexOf('bootstrap') - 1;
            break;
          case 'bootstrap':
            await bootstrap(actor, projectId, input, resumeStep === 'bootstrap' && row.attempt > 1);
            break;
          case 'protect':
            await protect(actor, projectId);
            break;
          case 'protect_tags':
            await protectTags(actor, projectId, input);
            break;
          case 'own_line':
            await ownLine(actor, projectId, resumeStep === 'own_line' && row.attempt > 1);
            break;
          case 'probe_pages': {
            // F14h: a design-system repo has no per-line previews; nothing to probe.
            const warnings = input.kind === 'design-system' ? [] : await probePages(actor, projectId);
            if (input.association) await deps.association!.verify(actor, projectId, input.association);
            if (input.kind === 'design-system') deps.patchGitLabMetadata(projectId, { pagesMode: 'none', pagesUrl: null });
            // F14i M4: a connect's `metadata.gitlab`, `history.mode:'gitlab'` and destination binding appear
            // only now — before `ready()` so the read model lands on the promoted key.
            // READY is the authority promotion point for every repository kind.
            // Design systems have a hidden backing project plus a canonical
            // resource row, so skipping this hook lets those authorities drift.
            await deps.beforeReady?.(actor, projectId, input);
            deps.db.transaction(() => {
              if (input.source) deps.connect?.onReady(projectId, input.source, actor);
              deps.store.ready(projectId, now(), warnings);
            })();
            break;
          }
        }
      }
      emitStep(projectId, 'ready', 'probe_pages', null);
      deps.emit(projectId, { type: 'gitlab-sync-changed', projectId, at: now() });
    } catch (err) {
      const code = storableCodeOf(err);
      const message = err instanceof Error ? err.message : String(err);
      // The row already names the sub-step that was running (verify_access → create_repo share a lease).
      const failedStep = (deps.store.get(projectId)?.step ?? step) as GitLabScaffoldStep;
      // Messages of typed errors are ours or GitLab's (token-scrubbed); anything else is summarized by class.
      const safe = err instanceof GitLabApiError || err instanceof ScaffoldError || err instanceof ScaffoldStoreError || err instanceof ProjectHistoryError ? message : (err instanceof Error ? `${err.name}: ${message.slice(0, 300)}` : '');
      log(`[gitlab-scaffold] ${projectId} failed at ${failedStep}: ${code}${code !== codeOf(err) ? ` (${codeOf(err)})` : ''} ${safe}`.trimEnd());
      try {
        deps.store.fail(projectId, failedStep, code, now());
      } catch (storeErr) {
        // Last resort: never leave the row `pending` with no machine behind it.
        log(`[gitlab-scaffold] ${projectId}: could not record the failure: ${storeErr instanceof Error ? storeErr.message : String(storeErr)}`);
        deps.store.fail(projectId, failedStep, 'SCAFFOLD_FAILED', now());
      }
      emitStep(projectId, 'failed', failedStep, code);
    }
  }

  function launch(actor: RunActor, projectId: string, input: ScaffoldInput): Promise<void> {
    const p = runMachine(actor, projectId, input).catch((err) => log(`[gitlab-scaffold] ${projectId} machine crashed: ${err instanceof Error ? err.message : String(err)}`)).finally(() => {
      if (inFlight.get(projectId) === p) inFlight.delete(projectId);
    });
    inFlight.set(projectId, p);
    return p;
  }

  return {
    async start(actor, projectId, input) {
      if (!actor.gitlab) throw new ScaffoldError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in GitLab identity');
      if (!SCAFFOLD_SLUG_RE.test(input.slug)) throw new ScaffoldError('BAD_REQUEST', 400, 'invalid project slug', { slug: input.slug });
      inputs.set(projectId, input);
      const existing = deps.store.get(projectId);
      if (input.association) {
        if (!input.source || input.association.actorId !== actor.hubUserId || input.association.localVersionId !== input.source.priorHead) throw new ScaffoldError('GITLAB_ASSOCIATION_UNSUPPORTED', 409, 'the association source is invalid');
        if (inFlight.has(projectId) || existing?.state === 'pending' || existing?.state === 'ready') throw new ScaffoldStoreError('SCAFFOLD_IN_PROGRESS', 409, 'repository setup is already active');
        deps.association!.assertAvailable(input.association.repository.repositoryId, projectId);
        deps.store.begin(projectId, now(), input);
        if (existing?.state === 'failed') deps.store.retry(projectId, now());
        deps.store.replaceInput(projectId, input);
        deps.patchGitLabMetadata(projectId, deps.association!.metadata(input.association));
        deps.store.setStep(projectId, 'inspect_repo', now(), { gitlabProjectId: input.association.repository.repositoryId, pathWithNamespace: input.association.repository.pathWithNamespace, bootstrapSha: null });
      } else deps.store.begin(projectId, now(), input);
      launch(actor, projectId, input);
    },
    async retry(actor, projectId, patch) {
      if (!actor.gitlab) throw new ScaffoldError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in GitLab identity');
      if (inFlight.has(projectId)) throw new ScaffoldStoreError('SCAFFOLD_IN_PROGRESS', 409, 'the team space is still being set up');
      const sealed = inputs.get(projectId) ?? deps.store.input<ScaffoldInput>(projectId);
      if (sealed?.association) {
        if (sealed.association.actorId !== actor.hubUserId) throw new ScaffoldError('GITLAB_FORBIDDEN', 403, 'only the original user can retry this association');
        if (patch?.source && patch.source.priorHead !== sealed.association.localVersionId) throw new ScaffoldError('GITLAB_ASSOCIATION_REF_MOVED', 409, 'the local version changed; check the association again');
        await deps.association!.verify(actor, projectId, sealed.association);
      }
      const project = record(projectId);
      const gitlab = project.metadata.gitlab;
      // A pending row with no machine behind it (crash, restart within the sweep window) is an orphan: flip it so the retry can proceed.
      const stale = deps.store.get(projectId);
      if (stale?.state === 'pending') {
        deps.store.fail(projectId, stale.step as GitLabScaffoldStep, 'DAEMON_RESTARTED', now());
        emitStep(projectId, 'failed', stale.step as GitLabScaffoldStep, 'DAEMON_RESTARTED');
      }
      deps.store.retry(projectId, now());
      // The persisted create input survives a daemon restart (template snapshot, slug); the in-memory
      // map is only a shortcut. A pre-persistence row falls back to what metadata can tell.
      const persisted = inputs.get(projectId) ?? deps.store.input<ScaffoldInput>(projectId) ?? {
        namespace: gitlab.namespaceKind === 'group' && typeof gitlab.groupId === 'number' ? { groupId: gitlab.groupId } : 'personal',
        slug: gitlab.pathWithNamespace ? gitlab.pathWithNamespace.split('/').pop()! : slugifyProjectName(String(project.metadata.name ?? projectId)),
        templateFiles: [],
      };
      const input: ScaffoldInput = patch?.source && persisted.source ? { ...persisted, source: patch.source } : persisted;
      if (input !== persisted) { inputs.set(projectId, input); deps.store.replaceInput(projectId, input); }
      launch(actor, projectId, input);
    },
    isRunning: (projectId) => inFlight.has(projectId),
    async settle(projectId) {
      await (inFlight.get(projectId) ?? Promise.resolve());
    },
    reconcileOnBoot() {
      // Nothing is in flight at boot: any pending row is an orphan, whatever its age.
      const flipped = deps.store.failStalePending(now(), 0, () => true);
      for (const id of flipped) emitStep(id, 'failed', (deps.store.get(id)?.step ?? 'verify_access') as GitLabScaffoldStep, 'DAEMON_RESTARTED');
      return flipped;
    },
    sweep() {
      const flipped = deps.store.failStalePending(now(), SCAFFOLD_STALE_PENDING_MS, (id) => !inFlight.has(id));
      for (const id of flipped) {
        log(`[gitlab-scaffold] ${id}: pending with no machine behind it; marked failed`);
        emitStep(id, 'failed', (deps.store.get(id)?.step ?? 'verify_access') as GitLabScaffoldStep, 'DAEMON_RESTARTED');
      }
      return flipped;
    },
    startSweep(intervalMs = SCAFFOLD_SWEEP_INTERVAL_MS) {
      const timer = setInterval(() => { try { this.sweep(); } catch (err) { log(`[gitlab-scaffold] sweep failed: ${err instanceof Error ? err.message : String(err)}`); } }, intervalMs);
      timer.unref?.();
      return () => clearInterval(timer);
    },
  };
}

/** Route gate: is a scaffold (or any clone op) holding this user's repo lock for the project? */
export function scaffoldBusy(clones: Pick<CloneService, 'isBusy'>, hubUserId: string, projectId: string): boolean {
  return clones.isBusy(hubUserId, projectId);
}

export { isRepoLockHeld };
