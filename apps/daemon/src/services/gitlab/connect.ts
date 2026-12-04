// F14i §3 — connect an existing project to GitLab without losing a version.
//
// `preflightConnect` decides, before any row is written, whether a managed
// local project (F13e in-tree history) may become a GitLab-backed project and
// records the head it will be connected from (M8, M9). Prelaunch shared
// projects are rejected rather than migrated. `connectBootstrap` is the
// scaffold machine's `bootstrap` step when
// `ScaffoldInput.source` is set (M1–M3): it commits the three daemon-owned
// files as ONE commit on top of the prior head (`OD-Kind: connect`,
// `OD-Connect-From: <priorHead>`) inside the project's existing in-tree repo
// and pushes `main` verbatim through the F14d `BootstrapTicket` — the same
// branded refspec, the same SQL CAS, the same `pushKind:'bootstrap'` gate. It
// adds no second default-branch push path (M2) and never writes
// `metadata.gitlab` (M4: `scaffold.ts` owns that at READY).

import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { GitLabProjectMetadata } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { getProject, getWorkspaceProjectByProjectId, rebindWorkspaceProject, updateProject } from '../../db.js';
import { isGitLabBacked } from '../../projects.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import { GIT_TIMEOUTS, ProjectHistoryError, type GitTool } from '../project-history/git.js';
import { formatCommitMessage, parseCommitMessage } from '../project-history/message.js';
import {
  changedLinesFor,
  commitStaged,
  MAIN_REF,
  readHead,
  repoRunOpts,
  stagePaths,
  withRepoLock,
  writeHistoryDotfiles,
  type RepoHandle,
  type RepoLimits,
} from '../project-history/repo.js';
import type { GitRemote } from './git-remote.js';
import { ciFileFor } from './pages-ci.js';
import { bootstrapRefspec } from './refs.js';
import type { GitLabWorkspaceDestination } from './workspace-destination.js';
import type { ScaffoldStore } from './scaffold-store.js';

const SHA_RE = /^[0-9a-f]{40}$/u;

/**
 * M4 — while a connect is in flight the project keeps NO `metadata.gitlab`
 * (every read/write path stays the pre-connect one). The scaffold machine's
 * own read model lives under this sibling key instead, in the same shape, and
 * `finishConnectMetadata` promotes it to `metadata.gitlab` at READY. Like
 * `gitlab`, it is daemon-written and never accepted from a request body.
 */
export const CONNECT_PENDING_KEY = 'gitlabConnect';

/** The scaffold machine's view of a project: `metadata.gitlab`, or the pending connect record projected into its place. */
export function projectRecordForScaffold<T extends { id: string; metadata?: Record<string, unknown> | null }>(project: T | null | undefined): (T & { metadata: { gitlab: GitLabProjectMetadata } & Record<string, unknown> }) | null {
  if (!project) return null;
  const meta = (project.metadata ?? {}) as Record<string, unknown>;
  if (isGitLabBacked(meta)) return project as never;
  const pending = meta[CONNECT_PENDING_KEY];
  if (pending && typeof pending === 'object' && (pending as { provider?: unknown }).provider === 'gitlab') {
    return { ...project, metadata: { ...meta, gitlab: pending as GitLabProjectMetadata } } as never;
  }
  return null;
}

/** Applies a `patchGitLabMetadata` patch to whichever key the project currently keeps its GitLab facts under. */
export function patchScaffoldMetadata(metadata: Record<string, unknown>, patch: Partial<GitLabProjectMetadata>): Record<string, unknown> | null {
  if (isGitLabBacked(metadata)) return { ...metadata, gitlab: { ...(metadata.gitlab as object), ...patch } };
  const pending = metadata[CONNECT_PENDING_KEY];
  if (pending && typeof pending === 'object') return { ...metadata, [CONNECT_PENDING_KEY]: { ...(pending as object), ...patch } };
  return null;
}

/**
 * READY (D4): the pending record becomes `metadata.gitlab`, `history` flips to
 * `gitlab` with `connectedFrom`, and the pending key is dropped. Pure.
 */
export function finishConnectMetadata(metadata: Record<string, unknown>, source: ConnectSource, now: number): Record<string, unknown> {
  const pending = metadata[CONNECT_PENDING_KEY];
  if (!pending || typeof pending !== 'object') return metadata;
  const { [CONNECT_PENDING_KEY]: _dropped, ...rest } = metadata;
  return { ...rest, gitlab: pending as GitLabProjectMetadata, history: { mode: 'gitlab', enabledAt: now, connectedFrom: source.priorHead } };
}

/** READY promotes the GitLab metadata and the one durable namespace binding together. */
export function finishConnectProject(db: Parameters<typeof getProject>[0], projectId: string, source: ConnectSource, now: number): void {
  db.transaction(() => {
    const project = getProject(db, projectId);
    const binding = getWorkspaceProjectByProjectId(db, projectId);
    const transition = source.workspaceTransition;
    const metadata = project?.metadata as Record<string, unknown> | undefined;
    const pending = metadata?.[CONNECT_PENDING_KEY] as GitLabProjectMetadata | undefined;
    if (!project || !metadata || !pending || pending.provider !== 'gitlab' || !binding || !transition
      || binding.workspaceId !== transition.source.workspaceId
      || binding.createdByWorkspaceMemberId !== transition.source.createdByWorkspaceMemberId
      || binding.resourceState !== 'active'
      || pending.workspaceId !== transition.destination.workspaceId
      || pending.namespaceKind !== (transition.destination.workspaceType === 'team' ? 'group' : 'personal')) {
      throw new ConnectError('GITLAB_CONNECT_FORBIDDEN', 403, 'the project or repository destination changed during connection');
    }
    updateProject(db, projectId, { metadata: finishConnectMetadata(metadata, source, now), updatedAt: now });
    rebindWorkspaceProject(db, projectId, {
      workspaceId: transition.destination.workspaceId,
      visibility: transition.destination.workspaceType === 'team' ? 'team' : 'personal',
      createdByWorkspaceMemberId: transition.destination.workspaceMemberId,
      updatedByWorkspaceMemberId: transition.destination.workspaceMemberId,
      resourceState: 'active', resourceHubResourceId: null, cloudTombstonedAt: null, syncState: 'local_only', updatedAt: now,
    });
  })();
}

/** A failed / abandoned connect drops the pending record; the project is exactly what it was (M4, §3.4). */
export function clearConnectMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const { [CONNECT_PENDING_KEY]: _dropped, ...rest } = metadata;
  return rest;
}

export class ConnectError extends ProjectHistoryError {
  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'ConnectError';
  }
}

/** What the scaffold machine carries for a connect (persisted in the row's `input`, JSON). */
export interface ConnectSource {
  kind: 'existing';
  /** The F13e head at preflight; `connectBootstrap` refuses to push when it moved (`HISTORY_REF_MOVED`). */
  priorHead: string;
  /** Daemon-resolved source binding and fresh destination; never accepted from a request body. */
  workspaceTransition?: {
    source: { workspaceId: string; workspaceMemberId: string; createdByWorkspaceMemberId: string | null };
    destination: GitLabWorkspaceDestination;
  };
}

export type ConnectHistoryClass =
  | { kind: 'managed'; repoRoot: string }
  | { kind: 'not-enabled'; repoRoot: string }
  | { kind: 'read-only' | 'invalid' | 'outside' | 'mirror' | 'gitlab' | 'unavailable' };

export interface PreflightConnectInput {
  /** R3 preview must never create a repository or initial version. */
  readOnly?: boolean;
  project: { id: string; metadata?: Record<string, unknown> | null };
  /** F13e classification of the project's own history, without a GitLab actor. */
  classify: () => Promise<ConnectHistoryClass>;
  /** Makes the in-tree repo exist with a first version and returns its head (the `not-enabled` case). */
  ensureHistory: () => Promise<string | null>;
  /** Current head of the in-tree `main`. */
  readHead: () => Promise<string | null>;
  /** Detects prelaunch shared data so it can be rejected, never migrated. */
  sharedOwnerMemberId: () => Promise<string | null>;
  /** Managed case: the existing personal-copy creator and source write permission. */
  managedMoveAllowed: () => boolean;
  /** This daemon's copy is a placeholder / revoked mirror / inactive binding, never content authority. */
  isNotOwnerCopy: () => boolean;
  /** True while a scaffold machine runs or a `pending` row exists for the project. */
  scaffoldBusy: () => boolean;
}

export interface PreflightConnectResult {
  source: ConnectSource;
}

/**
 * §3.3 — M8/M9 in order, every refusal typed and before any write. The
 * `not-enabled` case (a managed project whose repo was never initialized) is
 * the one place a first version is created here, so the push has a head.
 */
export async function preflightConnect(input: PreflightConnectInput): Promise<PreflightConnectResult> {
  const { project } = input;
  const metadata = project.metadata ?? {};
  if (isGitLabBacked(metadata)) throw new ConnectError('GITLAB_CONNECT_ALREADY_GITLAB', 409, 'this project already lives in a team space');
  if (typeof metadata.baseDir === 'string' && metadata.baseDir.length > 0) {
    throw new ConnectError('GITLAB_CONNECT_IMPORTED_FOLDER', 409, 'a folder you imported keeps its own history and cannot move to a team');
  }
  if (input.isNotOwnerCopy() || metadata.teamMirrorRevokedAt) {
    throw new ConnectError('GITLAB_CONNECT_NOT_OWNER_COPY', 409, 'only the owner\'s copy of a shared project can move to a team');
  }
  const c = await input.classify();
  if (c.kind === 'invalid' || c.kind === 'read-only' || c.kind === 'outside') {
    throw new ConnectError('GITLAB_CONNECT_HISTORY_INVALID', 409, 'this project\'s version history cannot be moved as it is', { reason: c.kind });
  }
  if (c.kind === 'mirror' || c.kind === 'unavailable') {
    throw new ConnectError('GITLAB_CONNECT_NOT_OWNER_COPY', 409, 'only the owner\'s copy of a shared project can move to a team');
  }
  if (c.kind === 'gitlab') throw new ConnectError('GITLAB_CONNECT_ALREADY_GITLAB', 409, 'this project already lives in a team space');
  const legacySharedOwner = await input.sharedOwnerMemberId();
  if (legacySharedOwner !== null) {
    throw new ConnectError(
      'GITLAB_CONNECT_HISTORY_INVALID',
      409,
      'prelaunch shared projects are not supported; create a fresh managed project before connecting GitLab',
      { reason: 'prelaunch-shared-project' },
    );
  }
  if (!input.managedMoveAllowed()) throw new ConnectError('GITLAB_CONNECT_FORBIDDEN', 403, 'only the project\'s owner can move it to a team');
  if (input.scaffoldBusy()) throw new ConnectError('SCAFFOLD_IN_PROGRESS', 409, 'this project is already being moved');
  if (input.readOnly && c.kind === 'not-enabled') throw new ConnectError('GITLAB_ASSOCIATION_UNSUPPORTED', 409, 'save a local version before checking a repository', { blockers: ['history_unavailable'] });
  let priorHead = c.kind === 'not-enabled' ? await input.ensureHistory() : await input.readHead();
  if (!priorHead && !input.readOnly) priorHead = await input.ensureHistory();
  if (!priorHead || !SHA_RE.test(priorHead)) throw new ConnectError('GITLAB_CONNECT_HISTORY_INVALID', 409, 'this project has no version to move yet', { reason: 'invalid' });
  return {
    source: { kind: 'existing', priorHead },
  };
}

export interface ConnectBootstrapDeps {
  git: GitTool;
  remote: GitRemote;
  store: ScaffoldStore;
  limits: RepoLimits;
  /** Lands any debounced edit commit first so the 1.5 s coalescer cannot move `main` mid-connect. */
  flushEdits: (projectId: string) => Promise<void>;
  now: () => number;
  /** Test hook (F14d `afterPush`). */
  afterPush?: (step: 'bootstrap', attempt: number) => Promise<void> | void;
}

export interface ConnectBootstrapInput {
  actor: RunActor;
  projectId: string;
  /** `PROJECTS_DIR/<id>` — the F13e in-tree repo root. */
  projectRoot: string;
  source: ConnectSource;
  gitlab: { pathWithNamespace: string; defaultBranch: string; pagesMode?: string | null };
  /** True when the machine resumes at `bootstrap` on attempt > 1 (F14d §3.2 adopt rule). */
  resumed: boolean;
}

export interface ConnectBootstrapResult {
  /** The sha now on GitLab's `main`: the connect commit, or the prior head when the tree was already identical. */
  sha: string;
  /** False when the daemon-owned tree matched the prior head (`no-changes`, re-connect after failure). */
  committed: boolean;
}

/** The in-tree repo handle a connect operates on. */
export function inTreeRepo(projectRoot: string): RepoHandle {
  return { root: projectRoot, gitDir: path.join(projectRoot, '.git'), layout: 'in-tree', ref: MAIN_REF };
}

async function lockKey(repo: RepoHandle): Promise<string> {
  // Same key `doCommit` uses for managed repos (the root realpath): a run's
  // version and the connect commit serialize on the same lock.
  try { return await fs.realpath(repo.root); } catch { return repo.root; }
}

/**
 * §3.2 step 3 — `bootstrap(connect)`. Returns the sha pushed to `main`;
 * `scaffold.ts` advances the row to `protect` with it. The push is refused by
 * the seam unless the store minted the ticket while the row is at `bootstrap`.
 */
export async function connectBootstrap(deps: ConnectBootstrapDeps, input: ConnectBootstrapInput): Promise<ConnectBootstrapResult> {
  const { actor, projectId, source, gitlab } = input;
  const defaultBranch = gitlab.defaultBranch || 'main';
  const repo = inTreeRepo(input.projectRoot);
  await deps.flushEdits(projectId);
  return withRepoLock(await lockKey(repo), async () => {
    const head = await readHead(deps.git, repo);
    if (!head) throw new ConnectError('GITLAB_CONNECT_HISTORY_INVALID', 409, 'this project has no version to move yet', { reason: 'invalid' });
    // A previous attempt may have committed (and maybe pushed) already: the connect
    // commit for `priorHead` sits on top of it. Anything else moved `main` → 409.
    let priorHead = source.priorHead;
    let existingConnect: string | null = null;
    if (head !== priorHead) {
      const message = (await deps.git.run('log', ['-1', '--format=%B', '--end-of-options', head], repoRunOpts(repo))).stdout.toString('utf8');
      const parsed = parseCommitMessage(message);
      if (parsed.kind === 'connect' && parsed.connectFrom === priorHead) existingConnect = head;
      else throw new ConnectError('HISTORY_REF_MOVED', 409, 'a new version landed meanwhile; try again', { expected: priorHead, actual: head });
    }
    if (input.resumed) {
      // F14d §3.2 resume: `main` already on GitLab at our commit (or the prior head) → adopt; a stranger's → refuse.
      const heads = await deps.remote.lsRemoteHeads(actor, repo, gitlab.pathWithNamespace, projectId);
      const remoteHead = heads.get(defaultBranch);
      if (remoteHead) {
        if (remoteHead === head || remoteHead === priorHead) return { sha: remoteHead, committed: remoteHead !== priorHead };
        throw new ConnectError('GITLAB_PROJECT_EXISTS', 409, 'the team version already has content that Design Loom did not create', { pathWithNamespace: gitlab.pathWithNamespace });
      }
    }
    let sha = existingConnect;
    if (!sha) {
      // M3: the three daemon-owned files, one commit, parent = prior head. `writeHistoryDotfiles`
      // rewrites the F14g one-pattern-per-line `.gitattributes` and the current `.gitignore`.
      await writeHistoryDotfiles(repo.root, { force: true });
      await writeManagedProjectFileNoFollow(path.join(repo.root, '.gitlab-ci.yml'), ciFileFor((gitlab.pagesMode as 'path-prefix' | 'subfolder' | 'none' | 'unknown' | null | undefined) ?? 'unknown'));
      const files = ['.gitattributes', '.gitignore', '.gitlab-ci.yml'];
      const staging = await stagePaths(deps.git, repo, files, deps.limits, new Set());
      const message = formatCommitMessage({
        type: 'chore',
        title: 'connect to team version',
        kind: 'connect',
        actor: actor.hubUserId,
        connectFrom: priorHead,
        changed: changedLinesFor(staging.staged),
        skipped: staging.skipped,
      });
      const at = Math.floor(deps.now() / 1000);
      const identity = { name: actor.displayName ?? actor.username, email: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, date: at };
      const outcome = await commitStaged(deps.git, { repo, staged: staging.staged, message, author: identity, committer: identity, parent: priorHead, indexTag: 'connect', ref: MAIN_REF });
      sha = outcome.kind === 'committed' ? outcome.sha : priorHead;
    }
    // M2 / J1: the one push that targets the default branch, behind the store's ticket.
    const ticket = deps.store.claimBootstrapTicket(projectId);
    try {
      await deps.remote.pushBootstrap(actor, repo, gitlab.pathWithNamespace, bootstrapRefspec(defaultBranch), ticket, projectId);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'GITLAB_PUSH_REJECTED') throw new ConnectError('GITLAB_PROJECT_EXISTS', 409, 'someone else started the team version first', { pathWithNamespace: gitlab.pathWithNamespace });
      throw err;
    }
    await deps.afterPush?.('bootstrap', deps.store.get(projectId)?.attempt ?? 1);
    // Bookkeeping only (the in-tree repo has no `origin`): remember what GitLab holds.
    await deps.git.run('update-ref', ['--end-of-options', `refs/remotes/origin/${defaultBranch}`, sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit, okExitCodes: [0, 128] }).catch(() => undefined);
    return { sha, committed: sha !== priorHead };
  });
}
