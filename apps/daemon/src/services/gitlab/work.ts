// F14e §3.4 / §4.1 — the work switcher: `list` (what the team and each
// teammate are working on, read from the requester's own clone; presence
// grouped by line; one throttled fetch), `mergedInto` (a line head that is an
// ancestor of the team head is `Published`), and `copyPages` (whole-file copy
// of pages from another line onto the requester's own line as a normal F13e
// `revert` version, then the F14d own-line push).
//
// Nothing here reads another user's clone (D2 / F14c I6): every teammate fact
// comes from `refs/remotes/origin/*` of the requester's clone. Presence is
// decoration (K2): a stale or missing roster never fails a call. Every git
// spawn goes through `GitTool.run` / `GitRemote` (G1).

import { isProtectedRequirementsPath } from '../requirements-doc/protected.js';
import type {
  CopyPagesResponse,
  CopyPagesResult,
  ProjectGitLabStatus,
  ProjectVersionActor,
  ProjectVersionId,
  ProjectVersionSummary,
  ProjectWorkResponse,
  TeamRef,
  WorkAutoUpdateHold,
  WorkLine,
  WorkPresenceMember,
  WorkPresenceMode,
  WorkReviewState,
} from '@open-design/contracts';
import type { CollabPresenceMember } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { getProjectGitLabSync, upsertProjectGitLabSync } from '../../db.js';
import { ensureCurrentProjectFileVersion } from '../../project-file-versions.js';
import {
  assertVisibleForImportedProject,
  isReservedProjectFilePath,
  validateProjectPath,
  writeProjectFile,
} from '../../projects.js';
import { isProjectFileVersionPath } from '../../project-file-versions.js';
import { GIT_TIMEOUTS, ProjectHistoryError, type GitTool } from '../project-history/git.js';
import { formatCommitMessage, pageScopeFor } from '../project-history/message.js';
import { commitExists, readBlob, readCommit, treeEntry, type ReadDeps } from '../project-history/read.js';
import {
  DAEMON_OWNED_HISTORY_FILES,
  assertRefUnlocked,
  changedLinesFor,
  commitStaged,
  gitDirState,
  listTreePaths,
  readHead,
  repoRunOpts,
  stagePaths,
  withRepoLock,
  type RepoHandle,
  type RepoLimits,
} from '../project-history/repo.js';
import { PRODUCT_GIT_IDENTITY, actorTrailerId, authorIdentityFor } from '../project-history/index.js';
import type { CloneService, GitLabProjectRecord } from './clone.js';
import type { GitRemote } from './git-remote.js';
import type { OwnLineService } from './own-line.js';
import { pagesUrlForRef } from './pages-ci.js';
import { mapLimit } from '../../fs-scan-cache.js';
import { GitLabRefError, branchUsername, isDefaultBranchName, ownBranchFor, parseOwnBranch, remoteTrackingRef } from './refs.js';

const SHA_RE = /^[0-9a-f]{40}$/u;
export const COPY_PAGES_MAX = 50;

export interface WorkServiceDeps {
  db: Parameters<typeof getProjectGitLabSync>[0] & Parameters<typeof upsertProjectGitLabSync>[0];
  git: GitTool;
  remote: Pick<GitRemote, 'forEachRef' | 'isAncestor'>;
  clones: Pick<CloneService, 'cloneRootFor' | 'fetchUserClone' | 'ensureUserClone'>;
  ownLine: Pick<OwnLineService, 'ownRepo' | 'push'>;
  limits: RepoLimits;
  projectsDir: string;
  multiUser: boolean;
  /** In-process roster the hub relay already mirrors (`collab/presence-tracker.ts`); never a hub round trip. */
  presence: (projectId: string) => CollabPresenceMember[];
  /** `workspace-authority-health.ts` verdict for the project's workspace; false → `presenceStale`. */
  presenceHealthy: (projectId: string) => boolean;
  /** F14d publish facts the daemon cached (no network); null when nothing is known. */
  reviewFor?: (projectId: string, iid: number) => WorkReviewState | null;
  /**
   * F14f: open reviews by short source ref for the requester (one memoized
   * `api` lease, `review.ts openReviewsByRef`). Makes "in review · View review"
   * appear on a teammate line; a failure yields an empty map (K2).
   */
  openReviews?: (actor: RunActor, project: GitLabProjectRecord, ctx: { controlKey: string | null }) => Promise<Map<string, WorkReviewState>>;
  /** Whether `actor` has an active run on the project; a teammate's run never blocks the requester's own line (B7). */
  hasActiveRun: (projectId: string, actor: RunActor) => boolean;
  /** Synchronous durable relocation-intent gate. Called while the repo lock is held. */
  assertProjectAvailable?: (projectId: string) => void;
  /** F14g: the live clash-resolution session on an own line (one SQL read; decoration). */
  resolvingFor?: (hubUserId: string, projectId: string, ownRef: string) => WorkLine['resolving'];
  /** F14d `sync` shape of `GET /gitlab/status` for the requester; reused verbatim in `/work`. */
  syncFor?: (actor: RunActor, project: GitLabProjectRecord) => Promise<ProjectGitLabStatus['sync']>;
  /** GitLab display names by numeric id, when the daemon knows them (hub directory); falls back to the username. */
  displayNameFor?: (gitlabId: number, username: string) => string | null;
  /**
   * F14e §4.3 automatic team sync (`publish.autoSyncFromTeam`), run on every
   * `list` after its fetch: an own line with nothing ahead follows the team
   * version; `held` is reported on the current own line. Absent → off.
   */
  autoSyncFromTeam?: (actor: RunActor, project: GitLabProjectRecord) => Promise<{ kind: 'not_needed' } | { kind: 'held'; hold: WorkAutoUpdateHold } | { kind: 'fast_forwarded' }>;
  emit: (projectId: string, payload: { type: 'work-changed'; projectId: string; at: number } | { type: 'history-changed'; projectId: string; versionId: string; kind: 'revert'; at: number }) => void;
  onVersion?: (projectId: string, versionId: string, kind: 'revert') => void;
  clock?: () => number;
  log?: (message: string) => void;
}

export interface WorkService {
  /** `GET /work`: one throttled fetch, then everything local. Actor null → `mine: []`, no fetch. */
  list(actor: RunActor | null, project: GitLabProjectRecord, ctx?: { controlKey: string | null }): Promise<ProjectWorkResponse>;
  /** `POST /work/copy-page` (§4.1). */
  copyPages(actor: RunActor, project: GitLabProjectRecord, input: { fromRef: string; paths: string[]; expectedOwnHead?: string | null; acknowledgePresence?: boolean }): Promise<CopyPagesResult>;
  /** F14e K5/§4: a short ref (`main` | `od/…`) → the ref the requester's clone reads it from; throws GITLAB_REF_INVALID. */
  resolveReadRef(actor: RunActor, project: GitLabProjectRecord, shortRef: string): { ref: string; own: boolean };
  /** Head sha of the team version in the requester's clone (null before the first fetch). */
  teamHead(actor: RunActor, project: GitLabProjectRecord): Promise<string | null>;
  /** True when `versionId` is already part of the team version. */
  isPublished(actor: RunActor, project: GitLabProjectRecord, versionId: string): Promise<boolean>;
}

/** Short form of a work-line ref as the wire carries it. */
export function shortRef(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref.startsWith('refs/remotes/origin/') ? ref.slice('refs/remotes/origin/'.length) : ref;
}

function presenceMode(m: CollabPresenceMember): WorkPresenceMode {
  return m.mode === 'editing' || m.mode === 'running' ? m.mode : 'viewing';
}

function toPresenceMember(m: CollabPresenceMember): WorkPresenceMember {
  return { memberId: m.memberId, displayName: m.name ?? m.memberId, avatarUrl: m.avatarUrl ?? null, mode: presenceMode(m), heartbeatAt: m.heartbeatAt ?? new Date(0).toISOString() };
}

const SHA_FACT_CACHE_LIMIT = 4000;
const WORK_LINE_CONCURRENCY = 4;
const COUNT_UNAVAILABLE = Symbol('rev-list unavailable');

export function createWorkService(deps: WorkServiceDeps): WorkService {
  const clock = deps.clock ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const readDeps: ReadDeps = { git: deps.git, productName: PRODUCT_GIT_IDENTITY.name, productEmail: PRODUCT_GIT_IDENTITY.email };

  function cloneRepo(actor: RunActor, project: GitLabProjectRecord): RepoHandle {
    const { root, gitDir } = deps.clones.cloneRootFor(actor.hubUserId, project.id);
    return { root, gitDir, layout: 'external', remote: { name: 'origin', defaultBranch: project.metadata.gitlab.defaultBranch, ownRef: null } };
  }

  async function hasClone(repo: RepoHandle): Promise<boolean> {
    return (await gitDirState(repo)) === 'directory';
  }

  function currentOwnRef(actor: RunActor, project: GitLabProjectRecord): string | null {
    const row = getProjectGitLabSync(deps.db, project.id, actor.hubUserId);
    if (row?.currentRef) {
      const parsed = parseOwnBranch(shortRef(row.currentRef));
      if (parsed && parsed.gitlabId === actor.gitlab?.id) return parsed.ref;
    }
    try { return actor.gitlab ? ownBranchFor(actor).ref : null; } catch { return null; }
  }

  function resolveReadRef(actor: RunActor, project: GitLabProjectRecord, raw: string): { ref: string; own: boolean } {
    const short = shortRef(typeof raw === 'string' ? raw : '');
    const defaultBranch = project.metadata.gitlab.defaultBranch;
    if (short === defaultBranch && isDefaultBranchName(short)) return { ref: remoteTrackingRef(defaultBranch), own: false };
    const parsed = parseOwnBranch(short);
    if (!parsed) throw new GitLabRefError('GITLAB_REF_INVALID', 400, 'not a Design Loom work-line ref');
    if (actor.gitlab && parsed.gitlabId === actor.gitlab.id) return { ref: parsed.ref, own: true };
    return { ref: `refs/remotes/origin/${short}`, own: false };
  }

  async function sha(repo: RepoHandle, ref: string): Promise<string | null> {
    return readHead(deps.git, { ...repo, ref });
  }

  // Every fact below is a pure function of commit ids — a commit's summary,
  // `from..to` counts and ancestry never change once both ids exist — so the
  // switcher reuses them across polls instead of re-spawning ~7 git
  // processes per work line on every `GET /work`. Failures are never kept.
  const shaFacts = new Map<string, Promise<unknown>>();
  function shaFact<T>(repo: RepoHandle, key: string, load: () => Promise<T>): Promise<T> {
    const k = `${repo.gitDir}\0${key}`;
    const hit = shaFacts.get(k);
    if (hit) {
      shaFacts.delete(k);
      shaFacts.set(k, hit);
      return hit as Promise<T>;
    }
    const value = load();
    shaFacts.set(k, value);
    value.catch(() => { if (shaFacts.get(k) === value) shaFacts.delete(k); });
    while (shaFacts.size > SHA_FACT_CACHE_LIMIT) {
      const oldest = shaFacts.keys().next().value;
      if (oldest === undefined) break;
      shaFacts.delete(oldest);
    }
    return value;
  }

  async function count(repo: RepoHandle, from: string, to: string): Promise<number> {
    if (!SHA_RE.test(from) || !SHA_RE.test(to) || from === to) return 0;
    return shaFact(repo, `count\0${from}\0${to}`, async () => {
      const r = await deps.git.run('rev-list', ['--count', '--end-of-options', `${from}..${to}`], { ...repoRunOpts(repo), okExitCodes: [0, 128], timeoutMs: GIT_TIMEOUTS.read });
      // 128 = an id is not (yet) in this clone: answer 0 now, ask again next time.
      if (r.exitCode !== 0) throw COUNT_UNAVAILABLE;
      const n = Number(r.stdout.toString('utf8').trim());
      return Number.isFinite(n) ? n : 0;
    }).catch((err) => {
      if (err === COUNT_UNAVAILABLE) return 0;
      throw err;
    });
  }

  async function summaryAt(repo: RepoHandle, head: string, teamHead: string | null): Promise<ProjectVersionSummary | null> {
    try {
      const summary = SHA_RE.test(head)
        ? await shaFact(repo, `summary\0${head}`, async () => (await readCommit(readDeps, { ...repo, ref: head }, head)).summary)
        : (await readCommit(readDeps, { ...repo, ref: head }, head)).summary;
      const s: ProjectVersionSummary = { ...summary, isCurrent: false };
      if (teamHead) {
        const merged = SHA_RE.test(teamHead) && SHA_RE.test(head)
          ? await shaFact(repo, `ancestor\0${head}\0${teamHead}`, () => deps.remote.isAncestor(repo, head, teamHead))
          : await deps.remote.isAncestor(repo, head, teamHead);
        s.mergedInto = merged ? { versionId: teamHead as ProjectVersionId, at: clock() } : null;
      }
      return s;
    } catch {
      return null;
    }
  }

  async function teamHeadOf(actor: RunActor, project: GitLabProjectRecord): Promise<string | null> {
    const repo = cloneRepo(actor, project);
    if (!(await hasClone(repo))) return null;
    return sha(repo, remoteTrackingRef(project.metadata.gitlab.defaultBranch));
  }

  function ownerActor(gitlabId: number, username: string): ProjectVersionActor {
    return { kind: 'user', displayName: deps.displayNameFor?.(gitlabId, username) ?? username };
  }

  async function list(actor: RunActor | null, project: GitLabProjectRecord, ctx: { controlKey: string | null } = { controlKey: null }): Promise<ProjectWorkResponse> {
    const g = project.metadata.gitlab;
    const teamRef = g.defaultBranch as TeamRef;
    const presenceRaw = deps.presence(project.id);
    const presenceStale = !deps.presenceHealthy(project.id);
    const presenceByRef = new Map<string, WorkPresenceMember[]>();
    for (const m of presenceRaw) {
      if (typeof m.ref !== 'string') continue;
      const key = shortRef(m.ref);
      const list = presenceByRef.get(key) ?? [];
      list.push(toPresenceMember(m));
      presenceByRef.set(key, list);
    }
    const presenceFor = (ref: string) => presenceByRef.get(shortRef(ref)) ?? [];
    const emptyTeam: WorkLine = { ref: teamRef, kind: 'team', owner: null, title: g.defaultBranch, slug: null, head: null, aheadOfTeam: 0, behindTeam: 0, isCurrent: false, publish: null, mergedInto: null, pagesUrl: g.pagesUrl ?? null, presence: presenceFor(g.defaultBranch) };
    if (!actor) return { team: emptyTeam, mine: [], teammates: [], fetchedAt: null, throttled: false, presenceStale, sync: undefined };

    // K3: the switcher's own throttled fetch (≤ 1 per 30 s per clone); a failure degrades to local facts.
    let fetchedAt: number | null = null;
    let throttled = false;
    if (actor.gitlab && (g.scaffold ? g.scaffold.state === 'ready' : g.projectId > 0)) {
      try {
        const r = await deps.clones.fetchUserClone(actor, project, { force: false });
        fetchedAt = r.fetchedAt;
        throttled = r.throttled;
      } catch (err) {
        log(`[gitlab-work] ${project.id}/${actor.hubUserId}: fetch skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const repo = cloneRepo(actor, project);
    if (!(await hasClone(repo))) return { team: emptyTeam, mine: [], teammates: [], fetchedAt, throttled, presenceStale, sync: deps.syncFor ? await deps.syncFor(actor, project) : undefined };
    const row = getProjectGitLabSync(deps.db, project.id, actor.hubUserId);
    fetchedAt = fetchedAt ?? row?.lastFetchAt ?? null;
    const teamHead = await sha(repo, remoteTrackingRef(g.defaultBranch));
    const team: WorkLine = { ...emptyTeam, head: teamHead ? await summaryAt(repo, teamHead, null) : null };
    if (team.head) team.head = { ...team.head, mergedInto: { versionId: teamHead as ProjectVersionId, at: clock() } };

    const currentRef = currentOwnRef(actor, project);
    // §4.3 automatic sync: after the fetch, before the lines are read, so the counts below
    // already reflect the move. Only an existing own line (a read never creates one).
    let autoUpdate: WorkAutoUpdateHold | null = null;
    if (deps.autoSyncFromTeam && actor.gitlab && teamHead && currentRef && (await sha(repo, currentRef))) {
      try {
        const r = await deps.autoSyncFromTeam(actor, project);
        if (r.kind === 'held') autoUpdate = r.hold;
      } catch (err) {
        log(`[gitlab-work] ${project.id}/${actor.hubUserId}: automatic update skipped: ${err instanceof Error ? err.message : String(err)}`);
        autoUpdate = { reason: 'failed', paths: [] };
      }
    }

    const localLines = await deps.remote.forEachRef(repo, 'refs/heads/od/');
    const remoteLines = await deps.remote.forEachRef(repo, 'refs/remotes/origin/od/');
    let openReviews = new Map<string, WorkReviewState>();
    if (deps.openReviews && actor.gitlab && (g.scaffold ? g.scaffold.state === 'ready' : g.projectId > 0)) {
      try { openReviews = await deps.openReviews(actor, project, ctx); } catch (err) { log(`[gitlab-work] open reviews skipped: ${err instanceof Error ? err.message : String(err)}`); }
    }
    const mine: WorkLine[] = [];
    const teammates: WorkLine[] = [];
    const seen = new Set<string>();
    // The git reads for every line run concurrently (bounded); lines are
    // still assembled one by one, in listing order, below.
    const candidates: Array<{ short: string; head: string }> = [];
    {
      const queued = new Set<string>();
      for (const l of [...localLines, ...remoteLines]) {
        const short = shortRef(l.ref);
        if (!parseOwnBranch(short) || queued.has(short)) continue;
        queued.add(short);
        candidates.push({ short, head: l.sha });
      }
    }
    const lineFacts = new Map(
      (await mapLimit(candidates, WORK_LINE_CONCURRENCY, async ({ short, head }) => {
        const [ahead, behind, headSummary] = await Promise.all([
          teamHead ? count(repo, teamHead, head) : Promise.resolve(0),
          teamHead ? count(repo, head, teamHead) : Promise.resolve(0),
          summaryAt(repo, head, teamHead),
        ]);
        return [`${short}\0${head}`, { ahead, behind, headSummary }] as const;
      })),
    );
    const lineFor = async (short: string, head: string): Promise<void> => {
      const parsed = parseOwnBranch(short);
      if (!parsed || seen.has(short)) return;
      seen.add(short);
      const own = Boolean(actor.gitlab && parsed.gitlabId === actor.gitlab.id);
      const facts = lineFacts.get(`${short}\0${head}`);
      const ahead = facts ? facts.ahead : teamHead ? await count(repo, teamHead, head) : 0;
      const behind = facts ? facts.behind : teamHead ? await count(repo, head, teamHead) : 0;
      const headSummary = facts ? facts.headSummary : await summaryAt(repo, head, teamHead);
      const isCurrent = own && currentRef === parsed.ref;
      // F14f: live open review for any line (teammate or own); the cached own-line placeholder stays as the fallback.
      const live = openReviews.get(short) ?? null;
      let publish = live ?? (own && isCurrent && row?.openMrIid ? deps.reviewFor?.(project.id, row.openMrIid) ?? { iid: row.openMrIid, state: 'in-review', approvals: 0, required: 0, canMerge: false, webUrl: '', updatedAt: row.updatedAt } : null);
      // F14f D-g residual: a reviewer published this line and the daemon could not name the
      // author at merge time — the own head is now an ancestor of the team version, so the
      // cached open-review pointer is stale. Clear it here; the switcher shows "published ✓".
      if (!live && publish && own && headSummary?.mergedInto && row?.openMrIid === publish.iid) {
        upsertProjectGitLabSync(deps.db, { projectId: project.id, userId: actor.hubUserId, openMrIid: null, updatedAt: clock() });
        publish = null;
      }
      const line: WorkLine = {
        ref: short as TeamRef,
        kind: own ? 'mine' : 'teammate',
        owner: own ? { kind: 'user', displayName: actor.displayName ?? actor.username, hubUserId: actor.hubUserId } : ownerActor(parsed.gitlabId, parsed.username),
        title: own ? (parsed.slug === 'main' ? 'Your work' : parsed.slug) : parsed.slug,
        slug: parsed.slug,
        head: headSummary,
        aheadOfTeam: ahead,
        behindTeam: behind,
        isCurrent,
        publish,
        mergedInto: headSummary?.mergedInto ?? null,
        pagesUrl: pagesUrlForRef(g.pagesUrl ?? null, parsed.ref),
        presence: presenceFor(short),
        ...(own ? { resolving: deps.resolvingFor?.(actor.hubUserId, project.id, parsed.ref) ?? null } : {}),
        ...(isCurrent && autoUpdate && behind > 0 ? { autoUpdate } : {}),
      };
      (own ? mine : teammates).push(line);
    };
    // Local own lines first (they may be ahead of the remote); then remote lines not seen locally.
    for (const l of localLines) await lineFor(shortRef(l.ref), l.sha);
    for (const r of remoteLines) await lineFor(shortRef(r.ref), r.sha);
    // A first own line that exists only in the sync row (pre-first-commit) is still listed as current.
    if (actor.gitlab && currentRef && !seen.has(shortRef(currentRef))) {
      const parsed = parseOwnBranch(shortRef(currentRef));
      if (parsed) mine.push({ ref: shortRef(currentRef) as TeamRef, kind: 'mine', owner: { kind: 'user', displayName: actor.displayName ?? actor.username, hubUserId: actor.hubUserId }, title: parsed.slug === 'main' ? 'Your work' : parsed.slug, slug: parsed.slug, head: null, aheadOfTeam: 0, behindTeam: 0, isCurrent: true, publish: null, mergedInto: null, pagesUrl: pagesUrlForRef(g.pagesUrl ?? null, parsed.ref), presence: presenceFor(shortRef(currentRef)) });
    }
    mine.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.slug!.localeCompare(b.slug!));
    teammates.sort((a, b) => (b.head?.createdAt ?? 0) - (a.head?.createdAt ?? 0));
    return { team, mine, teammates, fetchedAt, throttled, presenceStale, sync: deps.syncFor ? await deps.syncFor(actor, project) : undefined };
  }

  async function isPublished(actor: RunActor, project: GitLabProjectRecord, versionId: string): Promise<boolean> {
    if (!SHA_RE.test(versionId)) return false;
    const repo = cloneRepo(actor, project);
    if (!(await hasClone(repo))) return false;
    const teamHead = await sha(repo, remoteTrackingRef(project.metadata.gitlab.defaultBranch));
    if (!teamHead) return false;
    return deps.remote.isAncestor(repo, versionId, teamHead);
  }

  function checkPath(project: GitLabProjectRecord, raw: unknown): string {
    if (typeof raw !== 'string' || !raw) throw new ProjectHistoryError('BAD_REQUEST', 400, 'path required');
    if (isProjectFileVersionPath(raw)) throw new ProjectHistoryError('BAD_REQUEST', 400, 'invalid path');
    let rel: string;
    try {
      rel = validateProjectPath(raw);
      assertVisibleForImportedProject(rel, project.metadata);
    } catch (err) {
      throw new ProjectHistoryError('BAD_REQUEST', 400, err instanceof Error ? err.message : 'invalid path');
    }
    if (rel.split('/').some((seg) => seg === '.git')) throw new ProjectHistoryError('BAD_REQUEST', 400, 'invalid path');
    return rel;
  }

  async function copyPages(actor: RunActor, project: GitLabProjectRecord, input: { fromRef: string; paths: string[]; expectedOwnHead?: string | null; acknowledgePresence?: boolean }): Promise<CopyPagesResult> {
    // 1. Grammar + ownership before any spawn.
    if (!actor.gitlab) throw new GitLabRefError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in GitLab identity');
    const source = resolveReadRef(actor, project, input.fromRef);
    const ownRef = currentOwnRef(actor, project) ?? ownBranchFor(actor).ref;
    if (source.own && source.ref === ownRef) throw new GitLabRefError('GITLAB_REF_INVALID', 400, 'those pages are already your work', { reason: 'same-line' });
    if (!Array.isArray(input.paths) || input.paths.length === 0 || input.paths.length > COPY_PAGES_MAX) throw new ProjectHistoryError('BAD_REQUEST', 400, `paths must list 1–${COPY_PAGES_MAX} files`);
    const skipped: CopyPagesResponse['skipped'] = [];
    const paths: string[] = [];
    for (const raw of input.paths) {
      const normalized = String(raw).replace(/\\/gu, '/').replace(/^\/+/u, '');
      // Reserved segments and the daemon-owned constants (`.gitlab-ci.yml`, dotfiles) never travel between lines (J7).
      // …and neither do requirements versions: each line's confirmations come only from its own confirm or the team version.
      if (isReservedProjectFilePath(normalized) || DAEMON_OWNED_HISTORY_FILES.has(normalized) || isProtectedRequirementsPath(normalized)) { skipped.push({ path: normalized, reason: 'reserved' }); continue; }
      const rel = checkPath(project, raw);
      if (!paths.includes(rel)) paths.push(rel);
    }
    if (input.expectedOwnHead !== undefined && input.expectedOwnHead !== null && !SHA_RE.test(input.expectedOwnHead)) throw new ProjectHistoryError('HISTORY_INVALID_VERSION_ID', 400, 'invalid version id');
    if (deps.hasActiveRun(project.id, actor)) throw new ProjectHistoryError('WORK_LINE_BUSY', 409, 'wait for the running task to finish');

    // 2. Source head from the requester's own clone (no network).
    const { repo: ownRepo } = { repo: await deps.ownLine.ownRepo(actor, project) };
    const fromHead = await sha(ownRepo, source.ref);
    if (!fromHead || !(await commitExists(deps.git, ownRepo, fromHead))) throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'that work is not available here yet; check for team changes and try again');

    // 4. Presence (K2: informational; never blocks once acknowledged).
    if (input.acknowledgePresence !== true) {
      const others = deps.presence(project.id)
        .filter((m) => typeof m.ref === 'string' && shortRef(m.ref) === shortRef(source.ref) && (m.mode === 'editing' || m.mode === 'running'))
        .filter((m) => m.memberId !== actor.hubUserId && (m as { hubUserId?: string }).hubUserId !== actor.hubUserId);
      if (others.length > 0) return { needsAcknowledgement: true, presence: others.map(toPresenceMember) };
    }

    const { realpath } = await import('node:fs/promises');
    const key = await realpath(ownRepo.gitDir).catch(() => ownRepo.gitDir);
    const committed = await withRepoLock(key, async (): Promise<CopyPagesResponse> => {
      deps.assertProjectAvailable?.(project.id);
      const head = await readHead(deps.git, ownRepo);
      if (!head) throw new ProjectHistoryError('HISTORY_VERSION_NOT_FOUND', 404, 'no versions yet');
      // 3. CAS before any write.
      if (input.expectedOwnHead && input.expectedOwnHead !== head) throw new ProjectHistoryError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again');
      if (deps.hasActiveRun(project.id, actor)) throw new ProjectHistoryError('WORK_LINE_BUSY', 409, 'wait for the running task to finish');
      await assertRefUnlocked(ownRepo);
      const { readFile } = await import('node:fs/promises');
      const path = await import('node:path');
      const copied: string[] = [];
      const written: string[] = [];
      // 5. Whole-file copy; identical bytes skipped; absent at source skipped (copy never deletes).
      for (const rel of paths) {
        const entry = await treeEntry(deps.git, ownRepo, fromHead, rel);
        if (!entry) { skipped.push({ path: rel, reason: 'missing' }); continue; }
        if (entry.type !== 'blob' || !(entry.mode === '100644' || entry.mode === '100755')) { skipped.push({ path: rel, reason: 'missing' }); continue; }
        if (entry.size > deps.limits.maxFileBytes) { skipped.push({ path: rel, reason: 'too-large' }); continue; }
        const { buffer } = await readBlob(deps.git, ownRepo, fromHead, rel);
        const current = await readFile(path.join(ownRepo.root, rel)).catch(() => null);
        if (current && current.equals(buffer)) { skipped.push({ path: rel, reason: 'identical' }); continue; }
        await writeProjectFile(deps.projectsDir, project.id, rel, buffer, { actor }, project.metadata);
        written.push(rel);
        copied.push(rel);
        if (/\.html?$/iu.test(rel)) {
          try {
            await ensureCurrentProjectFileVersion(deps.projectsDir, project.id, rel, buffer.toString('utf8'), { source: 'restore', promptSource: 'restore', label: 'Copied from another work line' }, project.metadata);
          } catch (err) {
            log(`[gitlab-work] legacy version pointer refresh failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const manifestPath = rel.replace(/\.[^./]+$/u, '') + '.artifact.json';
        if (manifestPath !== rel && !paths.includes(manifestPath)) {
          const m = await treeEntry(deps.git, ownRepo, fromHead, manifestPath);
          if (m && m.type === 'blob') {
            try {
              const blob = await readBlob(deps.git, ownRepo, fromHead, manifestPath);
              await writeProjectFile(deps.projectsDir, project.id, manifestPath, blob.buffer, { actor }, project.metadata);
              written.push(manifestPath);
            } catch { /* manifest optional */ }
          }
        }
      }
      if (copied.length === 0) throw new ProjectHistoryError('HISTORY_NOTHING_TO_RESTORE', 409, 'your work already has those pages');
      // 6. One commit on the own line with the F13e revert trailers + the source line.
      const headPaths = await listTreePaths(deps.git, ownRepo, head);
      const staging = await stagePaths(deps.git, ownRepo, written, deps.limits, headPaths);
      const sourceParsed = source.own ? null : parseOwnBranch(shortRef(source.ref));
      const sourceLabel = source.ref === remoteTrackingRef(project.metadata.gitlab.defaultBranch) ? 'Team version' : `${sourceParsed ? deps.displayNameFor?.(sourceParsed.gitlabId, sourceParsed.username) ?? sourceParsed.username : shortRef(source.ref)}'s work`;
      const message = formatCommitMessage({
        type: 'revert',
        scope: copied.length === 1 ? pageScopeFor(copied[0]!) : 'pages',
        title: `copy from ${sourceLabel}`,
        kind: 'revert',
        actor: actorTrailerId(actor, deps.multiUser),
        changed: changedLinesFor(staging.staged),
        skipped: staging.skipped,
        restoreOf: fromHead,
        restorePath: copied.length === 1 ? copied[0]! : null,
        restoreFromWork: sourceParsed ? sourceParsed.slug : shortRef(source.ref),
        work: ownRepo.ref ? shortRef(ownRepo.ref).split('/').pop() ?? null : null,
      });
      const now = Math.floor(clock() / 1000);
      const outcome = await commitStaged(deps.git, {
        repo: ownRepo,
        staged: staging.staged,
        message,
        author: { ...authorIdentityFor(actor, deps.multiUser), date: now },
        committer: { ...PRODUCT_GIT_IDENTITY, date: now },
        parent: head,
        indexTag: 'copy-pages',
        ...(ownRepo.ref ? { ref: ownRepo.ref } : {}),
      });
      if (outcome.kind !== 'committed') throw new ProjectHistoryError('HISTORY_NOTHING_TO_RESTORE', 409, 'your work already has those pages');
      const summary = (await readCommit(readDeps, ownRepo, outcome.sha)).summary;
      return { version: summary, copied, skipped };
    });
    const at = clock();
    deps.onVersion?.(project.id, committed.version.versionId, 'revert');
    deps.emit(project.id, { type: 'history-changed', projectId: project.id, versionId: committed.version.versionId, kind: 'revert', at });
    deps.emit(project.id, { type: 'work-changed', projectId: project.id, at });
    // 7. F14d own-line push (its own lock, after ours is released); a failure is
    // a diagnostic — the version already exists (J5).
    try {
      await deps.ownLine.push(actor, project, { versionId: committed.version.versionId, trigger: 'edit' });
    } catch (err) {
      log(`[gitlab-work] ${project.id}/${actor.hubUserId}: team_sync_failed after copy: ${err instanceof Error ? err.message : String(err)}`);
    }
    return committed;
  }

  return { list, copyPages, resolveReadRef, teamHead: teamHeadOf, isPublished };
}

/** `od/<id>-<user>/<slug>` label helper shared by CLI formatting; never returns a ref. */
export function workLineOwnerLabel(username: string): string {
  return branchUsername(username);
}
