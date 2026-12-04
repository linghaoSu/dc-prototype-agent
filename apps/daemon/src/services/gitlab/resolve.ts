// F14g §4–§6 — the resolution session service. One live session per
// (project, user, own line); every step is plumbing over the requester's own
// clone under the shared repo lock (`realpath(gitDir)`, the F14d/F14e key).
//
//   open     → fetch (one `fetch` lease), heads, merge-tree, classify, row, staging
//   pick     → DB write of the side (K2), staging rebuild
//   combine  → scratch tree + a real Run through `deps.startCombineRun` (K4)
//   harvest  → hash the agent's bytes into the clone, `combined` pick
//   accept   → §6.1 preconditions in order, two-parent resolution version on
//              the OWN line (K8), CAS, staging deleted (K5), materialize (K10),
//              own-line push (K7), MR refresh; `main` untouched (K6)
//   discard  → terminal, staging deleted, live combine cancelled
//
// Vocabulary on the wire and in messages: clash / your work / team version.

import { isRequirementsVersionPath } from '@open-design/contracts';
import { isProtectedRequirementsPath } from '../requirements-doc/protected.js';
import { requirementIdCollisions } from '../requirements-doc/line-versions.js';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import type {
  ProjectVersionId,
  ProjectVersionSummary,
  ResolutionClash,
  ResolutionPick,
  ResolutionSession,
  ResolutionSessionState,
  ResolveAcceptResult,
} from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import {
  getLiveProjectResolveSession,
  getProjectResolveSession,
  insertProjectResolveSession,
  listLiveProjectResolveSessions,
  listProjectResolveSessionsForUser,
  updateProjectResolveSession,
  type ProjectResolveSessionRow,
} from '../../db.js';
import { writeManagedProjectFileNoFollow } from '../execution-isolation/nofollow.js';
import { GIT_TIMEOUTS, GitCommandError, ProjectHistoryError, identityEnv, parseGitVersion, splitNul, type GitTool } from '../project-history/git.js';
import { PRODUCT_GIT_IDENTITY, actorTrailerId, authorIdentityFor } from '../project-history/index.js';
import { formatCommitMessage, pageScopeFor, type ChangedFileLine, type ResolvePickTrailer } from '../project-history/message.js';
import { compareToWorking, readCommit, treeEntry, type ReadDeps } from '../project-history/read.js';
import { DAEMON_OWNED_HISTORY_FILES, PROJECT_HISTORY_GITATTRIBUTES_LEGACY, PROJECT_HISTORY_GITATTRIBUTES_V1, gitDirState, readHead, repoRunOpts, withRepoLock, writeTreeFromEntries, type RepoHandle, type RepoLimits } from '../project-history/repo.js';
import {
  MARKER_RE,
  ResolveEngineError,
  assertNoMarkers,
  autoKeptPaths,
  buildStagingTree,
  classifyClashes,
  computeMergeTree,
  providerOnlyClashes,
  isCombineEligible,
  isResolvedPick,
  pendingCount,
  stagingRefFor,
  type StagingTreeInput,
} from './clashes.js';
import type { CloneService, GitLabProjectRecord } from './clone.js';
import type { GitRemote } from './git-remote.js';
import { materializeTreeInto } from './materialize-tree.js';
import type { OwnLineService } from './own-line.js';
import type { PublishContext, PublishError } from './publish.js';
import { remoteTrackingRef } from './refs.js';
import { composeCombinePrompt } from './resolve-prompt.js';
import { GitLabTokenRejected, type RetrySignal, type TokenLeaseService } from './token-lease.js';

const ZERO_SHA = '0'.repeat(40);
const SHA_RE = /^[0-9a-f]{40}$/u;
export const RESOLVE_SESSION_TTL_MS = 24 * 60 * 60_000;
/** §4.4: a staging ref older than this with no live `combining` run is swept. */
export const STAGING_SWEEP_AGE_MS = 60 * 60_000;

export class ResolveError extends ProjectHistoryError {
  constructor(code: 'REQ_ID_COLLISION' | 'RESOLVE_NO_SESSION' | 'RESOLVE_NO_CLASHES' | 'RESOLVE_INCOMPLETE' | 'RESOLVE_PICK_UNSUPPORTED' | 'RESOLVE_RUN_ACTIVE' | 'RESOLVE_TEAM_MOVED' | 'RESOLVE_UNSAVED_EDITS' | 'RESOLVE_ALREADY_ACCEPTED' | 'HISTORY_REF_MOVED' | 'WORK_LINE_BUSY' | 'GITLAB_UNAVAILABLE' | 'GITLAB_CONFLICTS_GIT_TOO_OLD' | 'BAD_REQUEST', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'ResolveError';
  }
}

export interface CombineRunStart {
  sessionId: string;
  path: string;
  message: string;
  title: string;
  parentRunIds: string[];
}

/**
 * §5.3 — a reserved combine run: the Run object exists (so its REAL id keys the
 * F13c scratch dir `runTmpDir(handle, runId).host + '/tree'`) but nothing has
 * been started. The service materializes the scratch tree into `scratchRoot`,
 * then calls `launch()`; `abort()` drops the never-started run and its dir.
 */
export interface CombineRunReservation {
  runId: string;
  conversationId: string;
  /** Host path of the scratch tree the run uses as cwd (inside the run's isolation run-tmp). */
  scratchRoot: string;
  launch(): Promise<void>;
  abort(): Promise<void>;
}

export interface ResolveDeps {
  db: Parameters<typeof getProjectResolveSession>[0];
  git: GitTool;
  remote: Pick<GitRemote, 'mergeBase' | 'fetchAllWithToken' | 'isAncestor' | 'forEachRef'>;
  lease: TokenLeaseService;
  clones: Pick<CloneService, 'ensureUserClone' | 'cloneRootFor'>;
  ownLine: Pick<OwnLineService, 'ensure' | 'push'>;
  limits: RepoLimits;
  multiUser: boolean;
  /**
   * Item 8: a live run OF THIS USER on the project blocks accept/combine (a live
   * combine counts — §4.5); a teammate's ordinary run does not (the repo lock
   * protects the clone).
   */
  hasActiveRun: (projectId: string, actor: RunActor) => boolean;
  gitVersion?: () => Promise<[number, number] | null>;
  /**
   * §5.3 — the combine run seam: `reserve` creates the Run (real id) and hands
   * back the F13c scratch root; the service materializes the tree into it and
   * then `launch`es through `internalRunCreation.start(run, analytics, starter, actor)`
   * with cwd = `scratchRoot`.
   */
  combine?: {
    /** Creates the Run + conversation and the isolation subject; nothing starts until `launch()`. */
    reserve: (actor: RunActor, project: GitLabProjectRecord, input: CombineRunStart) => Promise<CombineRunReservation>;
    cancel: (runId: string) => Promise<void>;
    isRunAlive: (runId: string) => boolean;
    /** In-memory run record's prompt for `mine` (preferred when it still exists). */
    runPrompt: (runId: string) => string | null;
    /** `executionIsolation.release(handle, runId)` — removes the run's scratch dir through the isolation layer. */
    release: (actor: RunActor, projectId: string, runId: string) => Promise<void>;
  };
  /** F14d review refresh after the push (drops `mergeBlockedBy:'conflicts'`); best-effort. */
  refreshReview?: (actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext) => Promise<void>;
  emit: (projectId: string, payload:
    | { type: 'resolve-changed'; projectId: string; sessionId: string; state: ResolutionSessionState; pending: number; at: number }
    | { type: 'history-changed'; projectId: string; versionId: string; kind: 'chore'; at: number }
    | { type: 'work-changed'; projectId: string; at: number }
    | { type: 'gitlab-sync-changed'; projectId: string; at: number }) => void;
  onVersion?: (projectId: string, versionId: string, kind: 'chore') => void;
  now?: () => number;
  log?: (message: string) => void;
  /** @internal Test seam (R-01 at the service level): mutates staging entries before write-tree. */
  tamperStaging?: StagingTreeInput['tamper'];
}

export interface ResolveService {
  open(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext): Promise<ResolutionSession>;
  get(actor: RunActor, project: GitLabProjectRecord): Promise<ResolutionSession>;
  pick(actor: RunActor, project: GitLabProjectRecord, input: { path: string; choice: 'mine' | 'theirs' }): Promise<ResolutionSession>;
  combine(actor: RunActor, project: GitLabProjectRecord, input: { path: string; note?: string }): Promise<{ runId: string; conversationId: string; session: ResolutionSession }>;
  /** Run-terminal hook (server.ts): harvests `<scratch>/<path>` for a `resolve` run. */
  harvest(runId: string, outcome: 'succeeded' | 'failed' | 'cancelled'): Promise<void>;
  accept(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, input: { expectedOwnHead: string; expectedTeamHead: string }): Promise<ResolveAcceptResult>;
  discard(actor: RunActor, project: GitLabProjectRecord): Promise<void>;
  /** F14g `WorkLine.resolving` (one SQL read). */
  liveFor(hubUserId: string, projectId: string, ownRef: string): { sessionId: string; clashes: number; state: 'picking' | 'combining' | 'ready' } | null;
  /** §4.4 — reconciles `refs/od-staging/*` of one clone against the rows; returns deleted refs. */
  sweepStagingRefs(actor: { hubUserId: string }, project: GitLabProjectRecord): Promise<string[]>;
  /** Daemon restart: `combining` rows whose run is unknown → `picking` + `unresolved{failed}`. */
  reconcileOnBoot(): string[];
  /** @internal Test seam only — registered combine runs by id. Never read by routes or the CLI. */
  readonly runs: Map<string, { sessionId: string; path: string; scratchRoot: string; actor: RunActor; project: GitLabProjectRecord; note?: string }>;
}

type PromptBodies = Record<string, { mine: string | null; theirs: string | null }>;

interface Loaded {
  row: ProjectResolveSessionRow;
  clashes: ResolutionClash[];
  /** Verbatim prompt bodies per clash path — `bodies_json`, daemon-side only. */
  bodies: PromptBodies;
  autoKept: string[];
  picks: Record<string, ResolutionPick>;
}

function load(row: ProjectResolveSessionRow): Loaded {
  return {
    row,
    clashes: JSON.parse(row.clashesJson) as ResolutionClash[],
    bodies: JSON.parse(row.bodiesJson || '{}') as PromptBodies,
    autoKept: JSON.parse(row.autoKeptJson) as string[],
    picks: JSON.parse(row.picksJson) as Record<string, ResolutionPick>,
  };
}

function toWire(l: Loaded): ResolutionSession {
  const { row } = l;
  const extra = row.extraWritesJson ? (JSON.parse(row.extraWritesJson) as string[]) : [];
  return {
    id: row.id, projectId: row.projectId,
    ownHead: row.ownHead as ProjectVersionId, teamHead: row.teamHead as ProjectVersionId, mergeBase: row.mergeBase as ProjectVersionId,
    clashes: l.clashes,
    autoKept: l.autoKept,
    picks: l.picks,
    staging: row.staging,
    pending: pendingCount(l.clashes, l.picks),
    state: row.state,
    extraWrites: extra,
    createdAt: row.createdAt, updatedAt: row.updatedAt, expiresAt: row.expiresAt,
  };
}

function stateFor(clashes: readonly ResolutionClash[], picks: Record<string, ResolutionPick>): 'picking' | 'combining' | 'ready' {
  if (Object.values(picks).some((p) => p.choice === 'combining')) return 'combining';
  return pendingCount(clashes, picks) === 0 ? 'ready' : 'picking';
}

export function createResolveService(deps: ResolveDeps): ResolveService {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const readDeps: ReadDeps = { git: deps.git, productName: PRODUCT_GIT_IDENTITY.name, productEmail: PRODUCT_GIT_IDENTITY.email };
  const runs: ResolveService['runs'] = new Map();

  async function lockKey(repo: RepoHandle): Promise<string> {
    try { return await fs.realpath(repo.gitDir); } catch { return repo.gitDir; }
  }

  function emitChanged(row: ProjectResolveSessionRow, pending: number): void {
    deps.emit(row.projectId, { type: 'resolve-changed', projectId: row.projectId, sessionId: row.id, state: row.state, pending, at: now() });
  }

  async function shaOf(repo: RepoHandle, ref: string): Promise<string | null> {
    return readHead(deps.git, { ...repo, ref });
  }

  // ------------------------------------------------------------ refs -----

  /**
   * CAS delete of a staging ref. Returns `true` only when git deleted it; a
   * mismatch (the ref moved under us — a concurrent rebuild) or an absent ref is
   * tolerated for idempotency and logged, never reported as a deletion.
   */
  async function deleteStagingRef(repo: RepoHandle, refName: string, expected: string | null): Promise<boolean> {
    const args = expected && SHA_RE.test(expected) ? ['-d', '--end-of-options', refName, expected] : ['-d', '--end-of-options', refName];
    const r = await deps.git.run('update-ref', args, { ...repoRunOpts(repo), okExitCodes: [0, 1, 128], timeoutMs: GIT_TIMEOUTS.commit });
    if (r.exitCode === 0) return true;
    const still = await shaOf(repo, refName);
    if (still) log(`[gitlab-resolve] ${repo.gitDir}: ${refName} moved under the delete (expected ${expected?.slice(0, 12) ?? 'any'}, now ${still.slice(0, 12)}); not deleted`);
    return false;
  }

  async function deleteStaging(repo: RepoHandle, sessionId: string, expected: string | null): Promise<void> {
    await deleteStagingRef(repo, stagingRefFor(sessionId), expected);
  }

  /** §4.3 steps 6–7 — commit-tree on the staging tree + CAS update-ref of the staging ref. Caller holds the lock. */
  async function writeStaging(actor: RunActor, repo: RepoHandle, l: Loaded, tree: string): Promise<string> {
    const { row } = l;
    const message = resolutionMessage(actor, l, pendingCount(l.clashes, l.picks), null);
    const at = Math.floor(now() / 1000);
    const c = await deps.git.run('commit-tree', ['-p', row.ownHead, '-p', row.teamHead, '-F', '-', '--end-of-options', tree], {
      ...repoRunOpts(repo), env: identityEnv({ ...authorIdentityFor(actor, deps.multiUser), date: at }, { ...PRODUCT_GIT_IDENTITY, date: at }), stdin: message, timeoutMs: GIT_TIMEOUTS.commit,
    });
    const sha = c.stdout.toString('utf8').trim();
    const ref = stagingRefFor(row.id);
    const current = await shaOf(repo, ref);
    try {
      await deps.git.run('update-ref', ['--end-of-options', ref, sha, current ?? ZERO_SHA], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
    } catch (err) {
      if (!(err instanceof GitCommandError)) throw err;
      // CAS mismatch: recompute the old value once.
      const again = await shaOf(repo, ref);
      await deps.git.run('update-ref', ['--end-of-options', ref, sha, again ?? ZERO_SHA], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
    }
    return sha;
  }

  /** §4.3 — rebuild the staging tree from the row; `failed` on a K1 hit. Caller holds the lock. */
  async function rebuildStaging(actor: RunActor, repo: RepoHandle, l: Loaded): Promise<{ tree: string; commit: string }> {
    try {
      const tree = await buildStagingTree(deps.git, repo, { rawMergedTree: l.row.rawMergedTree, clashes: l.clashes, picks: l.picks, indexTag: `resolve-${l.row.id.slice(0, 8)}`, tamper: deps.tamperStaging ?? null });
      const commit = await writeStaging(actor, repo, l, tree);
      return { tree, commit };
    } catch (err) {
      if (err instanceof ResolveEngineError && err.code === 'RESOLVE_ENGINE_INVARIANT') {
        updateProjectResolveSession(deps.db, l.row.id, { state: 'failed', updatedAt: now() });
        l.row.state = 'failed';
        await deleteStaging(repo, l.row.id, l.row.staging).catch(() => undefined);
        emitChanged(l.row, pendingCount(l.clashes, l.picks));
      }
      throw err;
    }
  }

  function resolutionMessage(actor: RunActor, l: Loaded, pending: number, changed: ChangedFileLine[] | null): string {
    const picks: ResolvePickTrailer[] = l.clashes.map((c) => {
      const p = l.picks[c.path];
      if (!p || p.choice === 'combining' || p.choice === 'unresolved') return { path: c.path, pick: 'pending' };
      if (p.choice === 'combined') return { path: c.path, pick: 'combined', runId: p.runId };
      return { path: c.path, pick: p.choice };
    });
    const lastCombine = Object.values(l.picks).filter((p): p is Extract<ResolutionPick, { choice: 'combined' }> => p.choice === 'combined').at(-1)?.runId ?? null;
    const pages = l.clashes.filter((c) => c.fileKind === 'page');
    return formatCommitMessage({
      type: 'chore',
      scope: pages.length === 1 ? pageScopeFor(pages[0]!.path) : pages.length > 1 ? 'pages' : null,
      title: 'combine with team version',
      kind: 'resolve',
      actor: actorTrailerId(actor, deps.multiUser),
      work: l.row.ownRef.split('/').pop() ?? 'main',
      mergeBase: l.row.mergeBase,
      resolveSession: l.row.id,
      resolvePicks: picks,
      resolvePending: pending,
      parentRunId: lastCombine,
      changed: changed ?? [],
    });
  }

  // ------------------------------------------------------------ heads -----

  async function fetchWithToken(actor: RunActor, project: GitLabProjectRecord, token: string, retry: RetrySignal | null): Promise<RepoHandle> {
    const clone = await deps.clones.ensureUserClone(actor, project);
    const g = project.metadata.gitlab;
    try {
      await deps.remote.fetchAllWithToken(clone.repo, g.pathWithNamespace, token, retry);
    } catch (err) {
      if (retry && err instanceof GitLabTokenRejected) throw err;
      const code = (err as { code?: unknown }).code;
      if (code === 'GITLAB_FORBIDDEN') throw err;
      throw new ResolveError('GITLAB_UNAVAILABLE', 503, 'could not check the team version', { retryable: true });
    }
    return clone.repo;
  }

  interface Heads { repo: RepoHandle; ownRef: string; ownHead: string; teamHead: string; mergeBase: string }

  async function heads(actor: RunActor, project: GitLabProjectRecord): Promise<Heads> {
    const { repo, ref } = await deps.ownLine.ensure(actor, project);
    const ownHead = await readHead(deps.git, repo);
    const teamHead = await shaOf(repo, remoteTrackingRef(project.metadata.gitlab.defaultBranch));
    if (!ownHead || !teamHead) throw new ResolveError('GITLAB_UNAVAILABLE', 503, 'the team version or your work has no content yet');
    const mergeBase = (await deps.remote.mergeBase(repo, ownHead, teamHead)) ?? teamHead;
    return { repo, ownRef: ref.ref, ownHead, teamHead, mergeBase };
  }

  /** `heads` re-read under the repo lock from an already-ensured handle. */
  async function headsLocked(h: Heads): Promise<Heads> {
    const ownHead = await readHead(deps.git, h.repo);
    const teamHead = await shaOf(h.repo, h.repo.remote ? remoteTrackingRef(h.repo.remote.defaultBranch) : 'refs/remotes/origin/main');
    if (!ownHead || !teamHead) throw new ResolveError('GITLAB_UNAVAILABLE', 503, 'the team version or your work has no content yet');
    if (ownHead === h.ownHead && teamHead === h.teamHead) return h;
    const mergeBase = (await deps.remote.mergeBase(h.repo, ownHead, teamHead)) ?? teamHead;
    return { ...h, ownHead, teamHead, mergeBase };
  }

  async function assertGitNew(): Promise<void> {
    const v = deps.gitVersion ? await deps.gitVersion() : null;
    if (v && (v[0] < 2 || (v[0] === 2 && v[1] < 38))) throw new ResolveError('GITLAB_CONFLICTS_GIT_TOO_OLD', 501, 'combining with the team version needs git 2.38 or newer on the daemon host');
  }

  // -------------------------------------------------------- lifecycle -----

  async function terminate(repo: RepoHandle | null, l: Loaded, state: 'discarded' | 'stale' | 'expired' | 'failed'): Promise<void> {
    const live = Object.values(l.picks).find((p): p is Extract<ResolutionPick, { choice: 'combining' }> => p.choice === 'combining');
    if (live && deps.combine) await deps.combine.cancel(live.runId).catch(() => undefined);
    updateProjectResolveSession(deps.db, l.row.id, { state, updatedAt: now() });
    l.row.state = state;
    if (repo) await deleteStaging(repo, l.row.id, l.row.staging).catch(() => undefined);
    emitChanged(l.row, pendingCount(l.clashes, l.picks));
  }

  /** Picks whose mine/theirs blobs are unchanged on the new heads carry over (§4.2). */
  function carryPicks(previous: Loaded | null, clashes: readonly ResolutionClash[]): Record<string, ResolutionPick> {
    const picks: Record<string, ResolutionPick> = {};
    for (const c of clashes) {
      const old = previous?.clashes.find((x) => x.path === c.path);
      const oldPick = old ? previous!.picks[c.path] : undefined;
      const same = old && old.mine?.blob === c.mine?.blob && old.theirs?.blob === c.theirs?.blob;
      // A requirements version keeps the team's copy. A requirement's metadata (`requirement.json`: title,
      // group, order, archived — both sides renamed or archived it) starts on the team's copy but stays a
      // listed clash the requester may switch to theirs/mine, so a concurrent rename is never lost unseen.
      if (isRequirementsVersionPath(c.path)) { picks[c.path] = { choice: c.theirs ? 'theirs' : 'mine' }; continue; }
      if (isProtectedRequirementsPath(c.path)) {
        picks[c.path] = same && oldPick && (oldPick.choice === 'mine' || oldPick.choice === 'theirs') ? oldPick : { choice: c.theirs ? 'theirs' : 'mine' };
        continue;
      }
      picks[c.path] = same && oldPick && (oldPick.choice === 'mine' || oldPick.choice === 'theirs' || oldPick.choice === 'combined') ? oldPick : { choice: 'mine' };
    }
    return picks;
  }

  async function openLocked(actor: RunActor, project: GitLabProjectRecord, h: Heads, previous: Loaded | null): Promise<Loaded> {
    await assertGitNew();
    // Two requirements created with one id on both sides are never resolved into one (publish refuses too).
    const collisions = await requirementIdCollisions(deps.git, h.repo, h.mergeBase, h.ownHead, h.teamHead);
    if (collisions.length > 0) throw new ResolveError('REQ_ID_COLLISION', 409, `a requirement with the same id (${collisions.join(', ')}) was created on your work and on the team version; renumber yours first (POST /api/projects/:id/requirements/<id>/reid, \`od doc req <id> reid\`)`, { requirements: collisions, action: 'reid' });
    const mt = await computeMergeTree(deps.git, h.repo, h.ownHead, h.teamHead, h.mergeBase);
    // B5: no clash the daemon must ask about, but GitLab's own merge (no `merge=ours`
    // driver) would refuse a code file both sides changed — a zero-clash session
    // still writes the two-parent combine, keeping yours for those files (autoKept).
    if (mt.clashes.length === 0 && (await providerOnlyClashes(deps.git, h.repo, h.ownHead, h.teamHead, h.mergeBase, [])).length === 0) {
      throw new ResolveError('RESOLVE_NO_CLASHES', 409, 'your work combines cleanly with the team version; publish it');
    }
    const classified = await classifyClashes(readDeps, h.repo, { mergeBase: h.mergeBase, ownHead: h.ownHead, teamHead: h.teamHead }, mt.clashes);
    const clashes: ResolutionClash[] = classified.map(({ bodies: _b, ...c }) => c);
    const bodies: PromptBodies = Object.fromEntries(classified.map((c) => [c.path, c.bodies]));
    const autoKept = await autoKeptPaths(deps.git, h.repo, { mergeBase: h.mergeBase, ownHead: h.ownHead, teamHead: h.teamHead }, mt.clashes);
    const picks = carryPicks(previous, clashes);
    const at = now();
    const row: ProjectResolveSessionRow = {
      id: randomUUID(), projectId: project.id, hubUserId: actor.hubUserId, ownRef: h.ownRef,
      ownHead: h.ownHead, teamHead: h.teamHead, mergeBase: h.mergeBase, rawMergedTree: mt.tree,
      clashesJson: JSON.stringify(clashes), bodiesJson: JSON.stringify(bodies), autoKeptJson: JSON.stringify(autoKept), picksJson: JSON.stringify(picks),
      staging: null, state: stateFor(clashes, picks), acceptedVersionId: null, extraWritesJson: null,
      createdAt: at, updatedAt: at, expiresAt: at + RESOLVE_SESSION_TTL_MS,
    };
    insertProjectResolveSession(deps.db, row);
    const l = load(row);
    const { commit } = await rebuildStaging(actor, h.repo, l);
    updateProjectResolveSession(deps.db, row.id, { staging: commit, updatedAt: now() });
    l.row.staging = commit;
    emitChanged(l.row, pendingCount(l.clashes, l.picks));
    return l;
  }

  /**
   * M1 — `merge-tree` reads attributes from the COMMITTED `.gitattributes` of the
   * own head (`attr.tree`), and pre-F14g lines carry the legacy multi-pattern text
   * that git rejects line by line (so `merge=ours` / `-merge` / `binary` are all
   * unset). When the own head's blob equals that text, ONE daemon-owned own-line
   * version `chore: refresh attributes` with the fixed blob is written through
   * plumbing (private index, `commit-tree`, CAS `update-ref`) and the work-tree
   * copy follows, before anything is classified. Any other text is left alone —
   * the daemon never rewrites a `.gitattributes` it does not recognise. Caller
   * holds the repo lock. Returns the (possibly new) own head.
   */
  async function refreshLegacyAttributes(actor: RunActor, h: Heads): Promise<string> {
    const entry = await treeEntry(deps.git, h.repo, h.ownHead, '.gitattributes').catch(() => null);
    if (!entry || entry.type !== 'blob') return h.ownHead;
    const current = await deps.git.run('cat-file', ['blob', '--end-of-options', entry.sha], { ...repoRunOpts(h.repo), timeoutMs: GIT_TIMEOUTS.read });
    if (current.stdout.toString('utf8') !== PROJECT_HISTORY_GITATTRIBUTES_LEGACY) return h.ownHead;
    const hashed = await deps.git.run('hash-object', ['-w', '--no-filters', '--stdin'], { ...repoRunOpts(h.repo), stdin: PROJECT_HISTORY_GITATTRIBUTES_V1, timeoutMs: GIT_TIMEOUTS.commit });
    const blob = hashed.stdout.toString('utf8').trim();
    if (!SHA_RE.test(blob)) throw new Error('hash-object returned no object id');
    const tree = await writeTreeFromEntries(deps.git, h.repo, `${h.ownHead}^{tree}`, [{ path: '.gitattributes', mode: '100644', sha: blob }], 'resolve-attrs');
    const message = formatCommitMessage({
      type: 'chore', scope: null, title: 'refresh attributes', kind: 'chore',
      actor: actorTrailerId(actor, deps.multiUser), work: h.ownRef.split('/').pop() ?? 'main',
      changed: [{ status: 'M', path: '.gitattributes' }],
    });
    const at = Math.floor(now() / 1000);
    const c = await deps.git.run('commit-tree', ['-p', h.ownHead, '-F', '-', '--end-of-options', tree], {
      ...repoRunOpts(h.repo), env: identityEnv({ ...authorIdentityFor(actor, deps.multiUser), date: at }, { ...PRODUCT_GIT_IDENTITY, date: at }), stdin: message, timeoutMs: GIT_TIMEOUTS.commit,
    });
    const sha = c.stdout.toString('utf8').trim();
    await deps.git.run('update-ref', ['--end-of-options', h.ownRef, sha, h.ownHead], { ...repoRunOpts(h.repo), timeoutMs: GIT_TIMEOUTS.commit });
    // The work-tree copy follows (K3: restoreDaemonOwned would otherwise put the legacy text back).
    const target = path.join(h.repo.root, '.gitattributes');
    const st = await fs.lstat(target).catch(() => null);
    if (!st || st.isFile() || st.isSymbolicLink()) {
      if (st?.isSymbolicLink()) await fs.unlink(target);
      await writeManagedProjectFileNoFollow(target, Buffer.from(PROJECT_HISTORY_GITATTRIBUTES_V1, 'utf8'));
    }
    log(`[gitlab-resolve] ${h.repo.root}: refreshed the legacy .gitattributes on the own line (${sha.slice(0, 12)})`);
    return sha;
  }

  async function open(actor: RunActor, project: GitLabProjectRecord, _ctx: PublishContext): Promise<ResolutionSession> {
    if (!actor.gitlab) throw new ResolveError('BAD_REQUEST', 403, 'this action needs a signed-in GitLab identity');
    return deps.lease.withGitLabToken(actor, { operation: 'fetch', projectId: project.id }, async (lease, retry) => {
      await fetchWithToken(actor, project, lease.token, retry);
      const h0 = await heads(actor, project);
      const key = await lockKey(h0.repo);
      return withRepoLock(key, async () => {
        // Re-read the heads under the lock (no `ensure`: it takes this lock), then M1.
        let h = await headsLocked(h0);
        const refreshed = await refreshLegacyAttributes(actor, h);
        if (refreshed !== h.ownHead) {
          h = { ...h, ownHead: refreshed, mergeBase: (await deps.remote.mergeBase(h.repo, refreshed, h.teamHead)) ?? h.teamHead };
          const t = now();
          deps.emit(project.id, { type: 'history-changed', projectId: project.id, versionId: refreshed, kind: 'chore', at: t });
          deps.emit(project.id, { type: 'work-changed', projectId: project.id, at: t });
        }
        const live = getLiveProjectResolveSession(deps.db, project.id, actor.hubUserId, h.ownRef);
        // §4.2 carry-over source: the live session being flipped, else the most recent `stale` one
        // (accept/get already flipped it when the heads moved) — never an accepted/discarded one.
        let previous: Loaded | null = (() => {
          const recent = listProjectResolveSessionsForUser(deps.db, project.id, actor.hubUserId)
            .filter((x) => x.ownRef === h.ownRef && x.state === 'stale' && x.updatedAt >= now() - RESOLVE_SESSION_TTL_MS)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
          return recent ? load(recent) : null;
        })();
        if (live) {
          const l = load(live);
          if (live.ownHead === h.ownHead && live.teamHead === h.teamHead) {
            if (!live.staging) {
              const { commit } = await rebuildStaging(actor, h.repo, l);
              updateProjectResolveSession(deps.db, live.id, { staging: commit, updatedAt: now() });
              l.row.staging = commit;
            }
            return toWire(l);
          }
          await terminate(h.repo, l, 'stale');
          previous = l;
        }
        return toWire(await openLocked(actor, project, h, previous));
      });
    });
  }

  function requireLive(actor: RunActor, project: GitLabProjectRecord, ownRef: string): Loaded {
    const live = getLiveProjectResolveSession(deps.db, project.id, actor.hubUserId, ownRef);
    if (!live) throw new ResolveError('RESOLVE_NO_SESSION', 404, 'no clashes are being resolved on your work');
    return load(live);
  }

  async function get(actor: RunActor, project: GitLabProjectRecord): Promise<ResolutionSession> {
    const { repo, ref } = await deps.ownLine.ensure(actor, project);
    const l = requireLive(actor, project, ref.ref);
    // §4.5: a run/edit on the line since → stale (the UI re-opens).
    const ownHead = await readHead(deps.git, repo);
    if (ownHead !== l.row.ownHead) {
      const key = await lockKey(repo);
      await withRepoLock(key, () => terminate(repo, l, 'stale'));
      throw new ResolveError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again', { sessionId: l.row.id });
    }
    if (l.row.expiresAt <= now()) {
      const key = await lockKey(repo);
      await withRepoLock(key, () => terminate(repo, l, 'expired'));
      throw new ResolveError('RESOLVE_NO_SESSION', 404, 'that clash resolution expired; start again');
    }
    // §4.2 / A-M2: the sweeper aged the ref away → rebuilt lazily on this read.
    if (!l.row.staging) {
      const key = await lockKey(repo);
      return withRepoLock(key, async () => {
        const fresh = requireLive(actor, project, ref.ref);
        if (fresh.row.staging) return toWire(fresh);
        const { commit } = await rebuildStaging(actor, repo, fresh);
        updateProjectResolveSession(deps.db, fresh.row.id, { staging: commit, updatedAt: now() });
        fresh.row.staging = commit;
        return toWire(fresh);
      });
    }
    return toWire(l);
  }

  async function pick(actor: RunActor, project: GitLabProjectRecord, input: { path: string; choice: 'mine' | 'theirs' }): Promise<ResolutionSession> {
    if (input.choice !== 'mine' && input.choice !== 'theirs') throw new ResolveError('BAD_REQUEST', 400, 'choice must be mine or theirs');
    const { repo, ref } = await deps.ownLine.ensure(actor, project);
    const key = await lockKey(repo);
    return withRepoLock(key, async () => {
      const l = requireLive(actor, project, ref.ref);
      const clash = l.clashes.find((c) => c.path === input.path);
      if (!clash) throw new ResolveError('BAD_REQUEST', 400, 'that file is not a clash');
      const current = l.picks[input.path];
      if (current?.choice === 'combining') throw new ResolveError('RESOLVE_RUN_ACTIVE', 409, 'the agent is still combining this page; cancel it first');
      // A requirements version is never taken from this line over the team's (`requirements-doc/protected.ts`).
      if (isRequirementsVersionPath(input.path) && clash.theirs && input.choice !== 'theirs') throw new ResolveError('RESOLVE_PICK_UNSUPPORTED', 409, 'the team already confirmed this requirements version; keep the team version and confirm your text again', { path: input.path });
      l.picks[input.path] = { choice: input.choice };
      const { commit } = await rebuildStaging(actor, repo, l);
      const state = stateFor(l.clashes, l.picks);
      updateProjectResolveSession(deps.db, l.row.id, { picksJson: JSON.stringify(l.picks), staging: commit, state, updatedAt: now() });
      l.row.picksJson = JSON.stringify(l.picks); l.row.staging = commit; l.row.state = state; l.row.updatedAt = now();
      emitChanged(l.row, pendingCount(l.clashes, l.picks));
      return toWire(l);
    });
  }

  // ---------------------------------------------------------- combine -----

  /** §5.3 / §6.3 — shared with the publish auto-combine (`materialize-tree.ts`). */
  function materializeTree(repo: RepoHandle, fromTree: string | null, toTree: string, root: string, opts: { skipDaemonOwned: boolean }): Promise<string[]> {
    return materializeTreeInto({ git: deps.git, limits: deps.limits }, repo, fromTree, toTree, root, opts);
  }

  async function combine(actor: RunActor, project: GitLabProjectRecord, input: { path: string; note?: string }): Promise<{ runId: string; conversationId: string; session: ResolutionSession }> {
    if (!deps.combine) throw new ResolveError('RESOLVE_PICK_UNSUPPORTED', 409, 'combining with the agent is not available on this daemon');
    const { repo, ref } = await deps.ownLine.ensure(actor, project);
    const key = await lockKey(repo);
    const cb = deps.combine;
    let reservation: CombineRunReservation | null = null;
    let prepared: { sessionId: string; path: string; previous: ResolutionPick };
    try {
      prepared = await withRepoLock(key, async () => {
        const l = requireLive(actor, project, ref.ref);
        const clash = l.clashes.find((c) => c.path === input.path);
        if (!clash) throw new ResolveError('BAD_REQUEST', 400, 'that file is not a clash');
        if (isProtectedRequirementsPath(clash.path)) throw new ResolveError('RESOLVE_PICK_UNSUPPORTED', 409, 'a requirements version or requirement metadata file is never combined; pick yours or the team\'s', { path: clash.path });
        if (!isCombineEligible(clash) || !clash.theirs) throw new ResolveError('RESOLVE_PICK_UNSUPPORTED', 409, 'only a page that exists on both sides can be combined with the agent', { path: clash.path });
        if (Object.values(l.picks).some((p) => p.choice === 'combining')) throw new ResolveError('RESOLVE_RUN_ACTIVE', 409, 'the agent is already combining a page; wait for it to finish');
        if (deps.hasActiveRun(project.id, actor)) throw new ResolveError('WORK_LINE_BUSY', 409, 'wait for the running task to finish');
        // Base tree for the scratch: the current staging tree with THEIRS at `path` (D-F4).
        const picks = { ...l.picks, [clash.path]: { choice: 'theirs' as const } };
        const tree = await buildStagingTree(deps.git, repo, { rawMergedTree: l.row.rawMergedTree, clashes: l.clashes, picks, indexTag: `resolve-scratch-${l.row.id.slice(0, 8)}` });
        const mineBody = (clash.prompts.mine ? cb.runPrompt(clash.prompts.mine.runId) : null) ?? l.bodies[clash.path]?.mine ?? null;
        const theirsBody = l.bodies[clash.path]?.theirs ?? null;
        const message = composeCombinePrompt({
          path: clash.path,
          mine: { body: mineBody, actor: clash.prompts.mine?.actor.displayName ?? null, at: clash.prompts.mine?.createdAt ?? null },
          theirs: { body: theirsBody, actor: clash.prompts.theirs?.actor.displayName ?? null, at: clash.prompts.theirs?.createdAt ?? null },
          note: input.note ?? null,
          now: now(),
        });
        const parentRunIds = [clash.prompts.theirs?.runId, clash.prompts.mine?.runId].filter((x): x is string => Boolean(x));
        // The Run exists from here (real id → F13c `run-tmp/<runId>/tree`), but nothing starts yet.
        reservation = await cb.reserve(actor, project, { sessionId: l.row.id, path: clash.path, message, title: `Combine ${clash.path} with the team version`, parentRunIds });
        const scratchRoot = reservation.scratchRoot;
        await fs.mkdir(scratchRoot, { recursive: true, mode: 0o700 });
        await materializeTree(repo, null, tree, scratchRoot, { skipDaemonOwned: true });
        // `mine` beside it, for reference only.
        if (clash.mine) {
          const mineDir = path.join(scratchRoot, '.od', 'resolve', 'mine', path.dirname(clash.path));
          await fs.mkdir(mineDir, { recursive: true, mode: 0o755 });
          const blob = await deps.git.run('cat-file', ['blob', '--end-of-options', clash.mine.blob], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
          await writeManagedProjectFileNoFollow(path.join(scratchRoot, '.od', 'resolve', 'mine', clash.path), blob.stdout);
        }
        // §4.5: the row is marked `combining` INSIDE this lock, before `launch`, so a
        // concurrent combine() sees RESOLVE_RUN_ACTIVE instead of starting a second run.
        const previous = l.picks[clash.path] ?? { choice: 'mine' as const };
        l.picks[clash.path] = { choice: 'combining', runId: reservation.runId, conversationId: reservation.conversationId };
        updateProjectResolveSession(deps.db, l.row.id, { picksJson: JSON.stringify(l.picks), state: 'combining', updatedAt: now() });
        runs.set(reservation.runId, { sessionId: l.row.id, path: clash.path, scratchRoot, actor, project, ...(input.note ? { note: input.note } : {}) });
        return { sessionId: l.row.id, path: clash.path, previous };
      });
    } catch (err) {
      if (reservation) { const r = reservation as CombineRunReservation; runs.delete(r.runId); await r.abort().catch(() => undefined); }
      throw err;
    }
    const res = reservation as unknown as CombineRunReservation;
    const restorePick = async (): Promise<void> => {
      await withRepoLock(key, async () => {
        const row = getProjectResolveSession(deps.db, prepared.sessionId);
        if (!row || !['picking', 'combining', 'ready'].includes(row.state)) return;
        const l = load(row);
        const cur = l.picks[prepared.path];
        if (!cur || cur.choice !== 'combining' || cur.runId !== res.runId) return;
        l.picks[prepared.path] = prepared.previous;
        updateProjectResolveSession(deps.db, l.row.id, { picksJson: JSON.stringify(l.picks), state: stateFor(l.clashes, l.picks), updatedAt: now() });
      });
    };
    try {
      await res.launch();
    } catch (err) {
      runs.delete(res.runId);
      await restorePick().catch(() => undefined);
      await res.abort().catch(() => undefined);
      throw err;
    }
    return withRepoLock(key, async () => {
      const row = getProjectResolveSession(deps.db, prepared.sessionId);
      if (!row || !['picking', 'combining', 'ready'].includes(row.state)) {
        // Discarded/stale while launching: `terminate` already cancelled the run through the pick.
        runs.delete(res.runId);
        await cb.cancel(res.runId).catch(() => undefined);
        throw new ResolveError('RESOLVE_NO_SESSION', 404, 'no clashes are being resolved on your work');
      }
      const l = load(row);
      emitChanged(l.row, pendingCount(l.clashes, l.picks));
      return { runId: res.runId, conversationId: res.conversationId, session: toWire(l) };
    });
  }

  /** §5.4 — the harvest. */
  async function harvest(runId: string, outcome: 'succeeded' | 'failed' | 'cancelled'): Promise<void> {
    const reg = runs.get(runId);
    if (!reg) return;
    runs.delete(runId);
    const { actor, project } = reg;
    const { repo } = await deps.ownLine.ensure(actor, project);
    const key = await lockKey(repo);
    try {
      await withRepoLock(key, async () => {
        const row = getProjectResolveSession(deps.db, reg.sessionId);
        if (!row || !['picking', 'combining', 'ready'].includes(row.state)) return;
        const l = load(row);
        const clash = l.clashes.find((c) => c.path === reg.path);
        const current = l.picks[reg.path];
        if (!clash || !current || current.choice !== 'combining' || current.runId !== runId) return;
        let pick: ResolutionPick;
        const extra: string[] = [];
        if (outcome !== 'succeeded') {
          pick = { choice: 'unresolved', lastRunId: runId, reason: outcome };
        } else {
          const target = path.join(reg.scratchRoot, reg.path);
          const st = await fs.lstat(target).catch(() => null);
          if (!st) pick = { choice: 'unresolved', lastRunId: runId, reason: 'no-output' };
          else if (st.isSymbolicLink() || !st.isFile()) pick = { choice: 'unresolved', lastRunId: runId, reason: 'no-output' };
          else if (st.size > deps.limits.maxFileBytes) pick = { choice: 'unresolved', lastRunId: runId, reason: 'too-large' };
          else {
            const bytes = await fs.readFile(target);
            if (!clash.binary && MARKER_RE.test(bytes.toString('utf8'))) pick = { choice: 'unresolved', lastRunId: runId, reason: 'markers' };
            else {
              const h = await deps.git.run('hash-object', ['-w', '--no-filters', '--stdin'], { ...repoRunOpts(repo), stdin: bytes, timeoutMs: GIT_TIMEOUTS.commit });
              const blob = h.stdout.toString('utf8').trim();
              if (!SHA_RE.test(blob)) throw new Error('hash-object returned no object id');
              pick = blob === clash.theirs?.blob ? { choice: 'unresolved', lastRunId: runId, reason: 'unchanged' } : { choice: 'combined', blob, runId };
            }
          }
          // Extra writes outside `path`: ignored, logged, listed.
          const walk = async (dir: string, rel: string): Promise<void> => {
            const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const d of dirents) {
              if (d.name === '.od' || d.name === '.git') continue;
              const r = rel ? `${rel}/${d.name}` : d.name;
              if (d.isDirectory()) await walk(path.join(dir, d.name), r);
              else if (d.isFile() && r !== reg.path && !DAEMON_OWNED_HISTORY_FILES.has(r)) {
                const inTree = await treeEntry(deps.git, repo, row.staging ?? row.rawMergedTree, r).catch(() => null);
                if (!inTree) extra.push(r);
                else {
                  const bytes = await fs.readFile(path.join(dir, d.name)).catch(() => null);
                  if (bytes) {
                    const h = await deps.git.run('hash-object', ['--no-filters', '--stdin'], { ...repoRunOpts(repo), stdin: bytes });
                    if (h.stdout.toString('utf8').trim() !== inTree.sha) extra.push(r);
                  }
                }
              }
            }
          };
          await walk(reg.scratchRoot, '');
          if (extra.length > 0) log(`[gitlab-resolve] ${project.id}/${actor.hubUserId}: combine run ${runId} wrote outside ${reg.path}: ${extra.join(', ')} (ignored)`);
        }
        l.picks[reg.path] = pick;
        let staging = l.row.staging;
        if (pick.choice === 'combined') {
          try {
            staging = (await rebuildStaging(actor, repo, l)).commit;
          } catch (err) {
            if (!(err instanceof ResolveEngineError)) throw err;
            return;
          }
        }
        const state = stateFor(l.clashes, l.picks);
        const prevExtra = l.row.extraWritesJson ? (JSON.parse(l.row.extraWritesJson) as string[]) : [];
        updateProjectResolveSession(deps.db, l.row.id, { picksJson: JSON.stringify(l.picks), staging, state, extraWritesJson: JSON.stringify(Array.from(new Set([...prevExtra, ...extra]))), updatedAt: now() });
        l.row.state = state; l.row.staging = staging;
        emitChanged(l.row, pendingCount(l.clashes, l.picks));
      });
    } finally {
      if (deps.combine) await deps.combine.release(actor, project.id, runId).catch(() => undefined);
    }
  }

  // ----------------------------------------------------------- accept -----

  async function accept(actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, input: { expectedOwnHead: string; expectedTeamHead: string }): Promise<ResolveAcceptResult> {
    if (!SHA_RE.test(input.expectedOwnHead) || !SHA_RE.test(input.expectedTeamHead)) throw new ResolveError('BAD_REQUEST', 400, 'expectedOwnHead and expectedTeamHead are required');
    const g = project.metadata.gitlab;
    const result = await deps.lease.withGitLabToken(actor, { operation: 'resolve', projectId: project.id }, async (lease, retry) => {
      const { repo, ref } = await deps.ownLine.ensure(actor, project);
      const key = await lockKey(repo);
      // 3 (network part): fresh fetch under this one lease, before the lock.
      await fetchWithToken(actor, project, lease.token, retry);
      return withRepoLock(key, async () => {
        const live = getLiveProjectResolveSession(deps.db, project.id, actor.hubUserId, ref.ref);
        if (!live) {
          const any = listProjectResolveSessionsForUser(deps.db, project.id, actor.hubUserId).filter((r) => r.ownRef === ref.ref).sort((a, b) => b.updatedAt - a.updatedAt)[0];
          if (any?.state === 'accepted' && any.ownHead === input.expectedOwnHead) throw new ResolveError('RESOLVE_ALREADY_ACCEPTED', 409, 'this resolution was already accepted');
          throw new ResolveError('RESOLVE_NO_SESSION', 404, 'no clashes are being resolved on your work');
        }
        const l = load(live);
        // 1. state + picks.
        const unresolved = l.clashes.filter((c) => !isResolvedPick(l.picks[c.path])).map((c) => c.path);
        if (unresolved.length > 0 || live.state !== 'ready') throw new ResolveError('RESOLVE_INCOMPLETE', 409, 'choose what to keep for every clash first', { unresolved });
        // 2. own head pinned.
        const ownHead = await readHead(deps.git, repo);
        if (ownHead !== input.expectedOwnHead || ownHead !== live.ownHead) {
          await terminate(repo, l, 'stale');
          throw new ResolveError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again', { sessionId: live.id });
        }
        // 3. team head pinned (post-fetch).
        const teamHead = await shaOf(repo, remoteTrackingRef(g.defaultBranch));
        if (teamHead !== input.expectedTeamHead || teamHead !== live.teamHead) {
          await terminate(repo, l, 'stale');
          throw new ResolveError('RESOLVE_TEAM_MOVED', 409, 'the team version changed while you were resolving; checking again', { sessionId: live.id });
        }
        // 4. no active run.
        if (deps.hasActiveRun(project.id, actor)) throw new ResolveError('WORK_LINE_BUSY', 409, 'wait for the running task to finish');
        // Rebuild from scratch (never trust the ref).
        const tree = await buildStagingTree(deps.git, repo, { rawMergedTree: live.rawMergedTree, clashes: l.clashes, picks: l.picks, indexTag: `resolve-accept-${live.id.slice(0, 8)}` }).catch(async (err) => {
          if (err instanceof ResolveEngineError) await terminate(repo, l, 'failed');
          throw err;
        });
        // 5. unsaved edits on paths the resolution changes.
        const ownTree = (await deps.git.run('rev-parse', ['--verify', '--end-of-options', `${ownHead}^{tree}`], repoRunOpts(repo))).stdout.toString('utf8').trim();
        const changedR = await deps.git.run('diff-tree', ['-r', '-z', '--name-status', '--no-renames', '--end-of-options', ownTree, tree], repoRunOpts(repo));
        const changedFields = splitNul(changedR.stdout);
        const changed: ChangedFileLine[] = [];
        for (let i = 0; i + 1 < changedFields.length; i += 2) {
          const s = changedFields[i]![0];
          changed.push({ status: s === 'A' || s === 'D' ? s : 'M', path: changedFields[i + 1]! });
        }
        const changedPaths = new Set(changed.map((c) => c.path));
        // K1, second pass: every changed non-binary path of the resolution tree, not only the clashes.
        await assertNoMarkers(deps.git, repo, tree, changed.filter((c) => c.status !== 'D').map((c) => c.path)).catch(async (err) => {
          if (err instanceof ResolveEngineError) await terminate(repo, l, 'failed');
          throw err;
        });
        const working = await compareToWorking(readDeps, repo, ownHead);
        const unsaved = working.filter((w) => changedPaths.has(w.path) || (w.from ? changedPaths.has(w.from) : false)).map((w) => w.path);
        if (unsaved.length > 0) throw new ResolveError('RESOLVE_UNSAVED_EDITS', 409, 'save or discard your unsaved edits first', { paths: unsaved });
        // Commit (two parents, K8) + CAS on the own ref + staging delete (K5).
        const message = resolutionMessage(actor, l, 0, changed);
        const at = Math.floor(now() / 1000);
        const c = await deps.git.run('commit-tree', ['-p', ownHead, '-p', teamHead, '-F', '-', '--end-of-options', tree], {
          ...repoRunOpts(repo), env: identityEnv({ ...authorIdentityFor(actor, deps.multiUser), date: at }, { ...PRODUCT_GIT_IDENTITY, date: at }), stdin: message, timeoutMs: GIT_TIMEOUTS.commit,
        });
        const sha = c.stdout.toString('utf8').trim();
        // A-M1: the row is written BEFORE the ref moves. A failed SQLite write leaves
        // the ref where it was and the row live; a failed CAS puts the row back to
        // `stale`. Either way the ref and the row never disagree.
        updateProjectResolveSession(deps.db, live.id, { state: 'accepted', acceptedVersionId: sha, updatedAt: now() });
        try {
          await deps.git.run('update-ref', ['--end-of-options', ref.ref, sha, ownHead], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.commit });
        } catch (err) {
          updateProjectResolveSession(deps.db, live.id, { state: 'ready', acceptedVersionId: null, updatedAt: now() });
          if (err instanceof GitCommandError) { await terminate(repo, l, 'stale'); throw new ResolveError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again'); }
          throw err;
        }
        await deleteStaging(repo, live.id, live.staging).catch(() => undefined);
        l.row.state = 'accepted';
        const t = now();
        deps.onVersion?.(project.id, sha, 'chore');
        deps.emit(project.id, { type: 'history-changed', projectId: project.id, versionId: sha, kind: 'chore', at: t });
        deps.emit(project.id, { type: 'work-changed', projectId: project.id, at: t });
        emitChanged(l.row, 0);
        // §6.3 materialize (still under the lock: no run can start meanwhile).
        const materialized = await materializeTree(repo, ownTree, tree, repo.root, { skipDaemonOwned: true });
        const summary = (await readCommit(readDeps, { ...repo, ref: ref.ref }, sha)).summary;
        return { sha, summary, materialized };
      });
    });
    // K7: the normal own-line push (its own lock + `push` lease); failure is a diagnostic.
    let pushed = false;
    try {
      await deps.ownLine.push(actor, project, { versionId: result.sha, trigger: 'publish' });
      pushed = true;
    } catch (err) {
      log(`[gitlab-resolve] ${project.id}/${actor.hubUserId}: push after accept failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (pushed && deps.refreshReview) {
      try { await deps.refreshReview(actor, project, ctx); } catch (err) { log(`[gitlab-resolve] review refresh skipped: ${err instanceof Error ? err.message : String(err)}`); }
    }
    return { version: result.summary as ProjectVersionSummary, pushed, materialized: result.materialized };
  }

  async function discard(actor: RunActor, project: GitLabProjectRecord): Promise<void> {
    const { repo, ref } = await deps.ownLine.ensure(actor, project);
    const key = await lockKey(repo);
    await withRepoLock(key, async () => {
      const live = getLiveProjectResolveSession(deps.db, project.id, actor.hubUserId, ref.ref);
      if (!live) throw new ResolveError('RESOLVE_NO_SESSION', 404, 'no clashes are being resolved on your work');
      await terminate(repo, load(live), 'discarded');
    });
  }

  function liveFor(hubUserId: string, projectId: string, ownRef: string): { sessionId: string; clashes: number; state: 'picking' | 'combining' | 'ready' } | null {
    const live = getLiveProjectResolveSession(deps.db, projectId, hubUserId, ownRef);
    if (!live) return null;
    return { sessionId: live.id, clashes: (JSON.parse(live.clashesJson) as unknown[]).length, state: live.state as 'picking' | 'combining' | 'ready' };
  }

  async function sweepStagingRefs(actor: { hubUserId: string }, project: GitLabProjectRecord): Promise<string[]> {
    const { root, gitDir } = deps.clones.cloneRootFor(actor.hubUserId, project.id);
    const repo: RepoHandle = { root, gitDir, layout: 'external', remote: { name: 'origin', defaultBranch: project.metadata.gitlab.defaultBranch, ownRef: null } };
    if ((await gitDirState(repo)) !== 'directory') return [];
    const key = await lockKey(repo);
    return withRepoLock(key, async () => {
      const r = await deps.git.run('for-each-ref', ['--format=%(objectname)%00%(refname)%00%(committerdate:unix)', 'refs/od-staging/'], { ...repoRunOpts(repo), okExitCodes: [0, 128] });
      const deleted: string[] = [];
      const rows = new Map(listProjectResolveSessionsForUser(deps.db, project.id, actor.hubUserId).map((x) => [x.id, x]));
      for (const line of r.stdout.toString('utf8').split('\n')) {
        const [sha, refName, dateRaw] = line.split('\0');
        if (!sha || !refName || !refName.startsWith('refs/od-staging/')) continue;
        const id = refName.slice('refs/od-staging/'.length);
        const row = rows.get(id) ?? null;
        const ageMs = now() - Number(dateRaw) * 1000;
        const liveRun = row?.state === 'combining' && deps.combine && Object.values(JSON.parse(row.picksJson) as Record<string, ResolutionPick>).some((p) => p.choice === 'combining' && deps.combine!.isRunAlive(p.runId));
        const terminal = !row || !['picking', 'combining', 'ready'].includes(row.state);
        if (row && !terminal && row.expiresAt <= now()) {
          await terminate(null, load(row), 'expired');
          if (await deleteStagingRef(repo, refName, sha)) deleted.push(refName);
          continue;
        }
        if (terminal || (ageMs > STAGING_SWEEP_AGE_MS && !liveRun)) {
          // A-M3: report a ref only when the CAS delete actually removed it.
          if (!(await deleteStagingRef(repo, refName, sha))) continue;
          deleted.push(refName);
          if (row && !terminal) { updateProjectResolveSession(deps.db, row.id, { staging: null, updatedAt: now() }); }
        }
      }
      return deleted;
    });
  }

  function reconcileOnBoot(): string[] {
    const flipped: string[] = [];
    for (const row of listLiveProjectResolveSessions(deps.db)) {
      if (row.state !== 'combining') continue;
      const picks = JSON.parse(row.picksJson) as Record<string, ResolutionPick>;
      let changed = false;
      for (const [p, pick] of Object.entries(picks)) {
        if (pick.choice === 'combining' && !(deps.combine?.isRunAlive(pick.runId) ?? false)) { picks[p] = { choice: 'unresolved', lastRunId: pick.runId, reason: 'failed' }; changed = true; }
      }
      if (!changed) continue;
      updateProjectResolveSession(deps.db, row.id, { picksJson: JSON.stringify(picks), state: 'picking', staging: null, updatedAt: now() });
      flipped.push(row.id);
    }
    return flipped;
  }

  return { open, get, pick, combine, harvest, accept, discard, liveFor, sweepStagingRefs, reconcileOnBoot, runs };
}

export type { PublishError };
export { parseGitVersion };
