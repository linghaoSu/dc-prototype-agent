// F14h §4–§5 — dependents, the derived `updateAvailable` badge (H6) and the
// workspace bulk upgrade (H5). Everything here is keyed off the project's
// design-runtime lock: a dependent is a project whose `lock.dependencies[0]`
// names the design system — `source.type:'gitlab'` (upgradable) or a legacy
// `bundle` (listed only, F14i). The badge is COMPUTED from the lock version vs
// the DS row's `latest_version`; nothing persists it. `apply` runs the existing
// reviewed upgrade (`applyUpgrade`) and then records ONE own-line commit
// (`OD-Kind: ds-upgrade`) + push + F14d publish per project, each inside one
// `withGitLabToken` closure held by the panel user. The hub event handler
// leases nothing: it marks the row stale and emits the project SSE.
//
// Selecting a GitLab design system on a project (create, the project picker)
// records the dependency through `selectDesignSystem`: the same tag lock
// `connectTeamVersion` writes, declared `^<version>` (follow the team) or
// exact `<version>` (pinned). Follow-team locks of projects outside GitLab
// move to a newly published version on their own when the upgrade review
// finds no impact; a GitLab-backed project's lock moves only through the
// reviewed apply (H5), so it — like a pinned lock or a follow lock a review
// flags — keeps the derived `updateAvailable` badge. Every lock write here is
// serialized per project.

import { designSystemCandidateProjects } from './dependents-count.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  type DesignSystemDependentRow,
  type DesignSystemDependentsResponse,
  type DesignSystemLockedDependency,
  type DesignSystemUpgradeJob,
  type DesignSystemUpgradeJobReview,
  type DesignSystemUpdateAvailable,
  type DesignSystemVersion,
  type DesignSystemVersionWarning,
  type DesignSystemMigrationPlan,
  type DesignSystemDependencyMode,
  type ProjectDesignRuntimeState,
  type ProjectDesignSystemDependency,
  canonicalDesignSystemVersion,
  compareDesignSystemVersions,
  designSystemDependentKind,
  designSystemVersionLabel,
} from '@open-design/contracts';

import type { RunActor } from '../../../auth/principal.js';
import {
  findDesignSystemUpgradeJob,
  getDesignSystemGitLab,
  getDesignSystemUpgradeJob,
  getDesignSystemVersionRow,
  listDesignSystemGitLab,
  listDesignSystemUpgradeJobs,
  listDesignSystemVersionRows,
  upsertDesignSystemGitLab,
  upsertDesignSystemUpgradeJob,
  type DesignSystemGitLabRow,
  type DesignSystemUpgradeJobRow,
} from '../../../db.js';
import { DesignRuntimeRevisionConflictError } from '../../../storage/design-runtime-store.js';
import { DesignSystemUpgradeError } from '../../design-runtime/design-system-upgrade.js';
import type { CloneService, GitLabProjectRecord } from '../../gitlab/clone.js';
import type { OwnLineService } from '../../gitlab/own-line.js';
import type { PublishContext, PublishService } from '../../gitlab/publish.js';
import type { TokenLeaseService } from '../../gitlab/token-lease.js';
import { ProjectHistoryError, type GitTool } from '../../project-history/git.js';
import { formatCommitMessage } from '../../project-history/message.js';
import { changedLinesFor, commitStaged, readHead, stagePaths, withRepoLock, type RepoHandle, type RepoLimits } from '../../project-history/repo.js';
import { designSystemCloneId, latestFromRow, type DesignSystemGitLabRecord } from './layout.js';
import type { DesignSystemVersionsService } from './versions.js';

export class DesignSystemUpgradeJobError extends ProjectHistoryError {
  constructor(code: 'DS_UPGRADE_NEEDS_REGENERATION' | 'DS_NOT_GITLAB' | 'DS_VERSION_INVALID' | 'GITLAB_UNAVAILABLE', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'DesignSystemUpgradeJobError';
  }
}

/** The slice of the design-runtime service the bulk upgrade drives (all existing, `project-service.ts`). */
export interface RuntimeForUpgrade {
  get(projectId: string): ProjectDesignRuntimeState;
  importVersion(projectId: string, input: { expectedRevision: number; package: DesignSystemVersion['package'] }): { state: ProjectDesignRuntimeState };
  reviewUpgrade(projectId: string, input: { expectedRevision: number; plan: DesignSystemMigrationPlan }): Promise<{ revision: number; review: { id: string; baseDigest: string; planDigest: string; affectedScreens: Array<{ screenId: string }>; invalidOverrides: unknown[]; canApply: boolean } }>;
  applyUpgrade(projectId: string, input: { expectedRevision: number; reviewId: string; baseDigest: string; planDigest: string; plan: DesignSystemMigrationPlan }): Promise<{ state: ProjectDesignRuntimeState }>;
  migrationRecipes(projectId: string, designSystemId: string, version: string): { recipes: Array<{ id: string }> };
  instantiateMigrationRecipe(projectId: string, input: { expectedRevision: number; designSystemId: string; version: string; recipeId: string; planId: string; targetRange: string }): { plan: DesignSystemMigrationPlan };
  /** F14h H3: a gitlab lock resolves through the versions service; the cache feeds `loadGitLabVersion`. */
  readVersion(projectId: string, designSystemId: string, version: string): DesignSystemVersion | null;
  activateDependency(projectId: string, input: { expectedRevision: number; designSystemId: string; version: string; range: string }): ProjectDesignRuntimeState;
  /** Swaps the lock entry of the SAME identity/digests for one with another `source` shape (bundle → gitlab). */
  setLock(projectId: string, input: { expectedRevision: number; lock: DesignSystemLockedDependency }): ProjectDesignRuntimeState;
  /** Unpins the active dependency (a project switched to another design system, or to none). */
  clearDependency?(projectId: string, input: { expectedRevision: number }): ProjectDesignRuntimeState;
  /**
   * The stored state WITHOUT resolving the lock (a cold H3 cache must not hide
   * a dependency). Falls back to `get` when absent.
   */
  stored?(projectId: string): ProjectDesignRuntimeState;
}

/** A project the service may list or move: `designSystemId` is the catalogue selection (`user:<id>` or bare). */
export interface UpgradeProject {
  id: string;
  title: string;
  gitlab: GitLabProjectRecord | null;
  designSystemId?: string | null;
}

export interface BulkUpgradeDeps {
  db: Parameters<typeof getDesignSystemGitLab>[0];
  git: GitTool;
  lease: TokenLeaseService;
  clones: Pick<CloneService, 'ensureUserClone' | 'cloneRootFor'>;
  ownLine: OwnLineService;
  publish: PublishService;
  versions: DesignSystemVersionsService;
  runtime: RuntimeForUpgrade;
  limits: RepoLimits;
  /** Projects of the workspace (id, title, GitLab record when backed, design-system selection). */
  workspaceProjects: (workspaceId: string) => UpgradeProject[];
  workspaceIdForProject: (projectId: string) => string | null;
  /** The DS record for `designSystemId` (row + read model), or null when it is not a GitLab DS. */
  recordFor: (designSystemId: string) => DesignSystemGitLabRecord | null;
  titleFor: (designSystemId: string) => string;
  /** Project-scoped SSE. */
  emitProject: (projectId: string, payload: { type: 'design-system-update-available'; projectId: string; designSystemId: string; from: string; to: string; at: number }) => void;
  now?: () => number;
  log?: (message: string) => void;
}

export interface BulkUpgradeService {
  /** H6: derived, never stored. Null when the lock is not a gitlab lock, or the version is current. */
  updateAvailable(projectId: string): DesignSystemUpdateAvailable | null;
  /** §4.2 — hub `design-system-version-published`: mark stale + notify dependents; leases NOTHING. */
  onVersionPublished(input: { workspaceId: string; designSystemId: string; version: string; tag?: string; commit?: string; digest?: string; at: number }): { notified: string[] };
  /**
   * `alsoWorkspaceId` — the requester's active workspace: its projects that use
   * this design system are listed too (a personal project using a team system).
   */
  dependents(actor: RunActor | null, designSystemId: string, opts?: { refresh?: boolean; alsoWorkspaceId?: string | null }): Promise<DesignSystemDependentsResponse>;
  updates(actor: RunActor | null, workspaceId: string): Promise<DesignSystemDependentsResponse[]>;
  /** The project's dependency on the GitLab design system it uses (`selected`: its catalogue selection). */
  dependency(projectId: string, selected: string | null): ProjectDesignSystemDependency | null;
  /**
   * A project selected `selected` (or cleared it): record the dependency — a
   * follow-team tag lock at the latest version, or a pending selection while
   * the design system has no version — and unpin a GitLab lock of another one.
   * Never throws for a design system that does not live in GitLab.
   */
  selectDesignSystem(actor: RunActor | null, projectId: string, selected: string | null): Promise<ProjectDesignSystemDependency | null>;
  /** Awaits the follow-team moves `onVersionPublished` scheduled; returns how many settled. Test/diagnostic seam. */
  pendingFollowers(): Promise<number>;
  /** §5.1 — `review` classifies; `apply` runs the upgrade + own-line commit + push + publish. */
  upgrade(actor: RunActor, ctx: PublishContext, designSystemId: string, input: { targets: 'all' | string[]; mode: 'review' | 'apply'; version?: string }): Promise<{ version: string; jobs: DesignSystemUpgradeJob[]; warnings: Array<{ projectId: string } & DesignSystemVersionWarning> }>;
  job(id: string): DesignSystemUpgradeJob | null;
  jobs(designSystemId: string, version?: string): DesignSystemUpgradeJob[];
  /**
   * Pins a project (no lock yet, or the same identity) to the team version's
   * latest published version through a `gitlab` tag lock — the seam F14i's
   * "Connect to team version" extends to migrate a legacy `bundle` lock.
   */
  connectTeamVersion(actor: RunActor | null, projectId: string, designSystemId: string, version?: string, mode?: DesignSystemDependencyMode): Promise<{ revision: number; lock: DesignSystemLockedDependency }>;
  /**
   * H3 cache: the recomputed tag-tree version for `loadGitLabVersion`. The
   * loader is synchronous, so a miss answers `null` (the resolve reports the
   * version as unavailable) AND schedules one materialization from the
   * daemon-only mirror (no requester, no token) so the next read is served.
   * Without this a daemon restart would leave every gitlab lock unresolvable
   * until some write happened to warm the cache.
   */
  cachedGitLabVersion(projectId: string, entry: DesignSystemLockedDependency): DesignSystemVersion | null;
  /** Fills the H3 cache for a lock entry (async materialization); returns the version or null. */
  warmGitLabVersion(actor: RunActor | null, entry: DesignSystemLockedDependency): Promise<DesignSystemVersion | null>;
  /** Awaits every materialization a cache miss scheduled; returns how many settled. Test/diagnostic seam. */
  pendingGitLabVersions(): Promise<number>;
}

const SHA_RE = /^[0-9a-f]{40}$/u;

export function createBulkUpgradeService(deps: BulkUpgradeDeps): BulkUpgradeService {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));
  /** H3 cache keyed by `<dsId>@<tag>@<commit>`: versions recomputed from the tag tree. */
  const treeVersions = new Map<string, DesignSystemVersion>();

  function cacheKey(entry: DesignSystemLockedDependency): string | null {
    if (entry.source.type !== 'gitlab') return null;
    return `${entry.designSystemId}@${entry.source.tag}@${entry.source.commit}`;
  }

  /** In-flight mirror materializations keyed like `treeVersions`; one per key at a time. */
  const inflight = new Map<string, Promise<DesignSystemVersion | null>>();

  function cachedGitLabVersion(_projectId: string, entry: DesignSystemLockedDependency): DesignSystemVersion | null {
    const key = cacheKey(entry);
    if (!key) return null;
    const hit = treeVersions.get(key);
    if (hit) return hit;
    // Cold cache (daemon restart): materialize from the mirror in the background; no actor, no lease.
    if (!inflight.has(key)) {
      const job = warmGitLabVersion(null, entry).finally(() => { inflight.delete(key); });
      inflight.set(key, job);
    }
    return null;
  }

  async function pendingGitLabVersions(): Promise<number> {
    let settled = 0;
    while (inflight.size > 0) {
      const batch = [...inflight.values()];
      await Promise.allSettled(batch);
      settled += batch.length;
    }
    return settled;
  }

  async function warmGitLabVersion(actor: RunActor | null, entry: DesignSystemLockedDependency): Promise<DesignSystemVersion | null> {
    const key = cacheKey(entry);
    if (!key || entry.source.type !== 'gitlab') return null;
    const ds = deps.recordFor(entry.designSystemId);
    if (!ds) return null;
    try {
      // Recomputed from the tree every call (H3): the cache holds what the tree said, never what the lock claims.
      const v = await deps.versions.materializeVersion(actor, ds, entry.source.tag, entry.source.commit);
      treeVersions.set(key, v);
      return v;
    } catch (err) {
      log(`[ds-upgrade] ${entry.designSystemId}@${entry.version}: could not read the version tree: ${err instanceof Error ? err.message : String(err)}`);
      treeVersions.delete(key);
      return null;
    }
  }

  /**
   * Every write to a project's design-runtime state in this service (review
   * imports, applies, follow-team moves, selections, connects) runs one at a
   * time per project: each one reads the lock / revision it then writes
   * against, so two interleaved ones fail each other's CAS or plan check.
   */
  const projectQueues = new Map<string, Promise<unknown>>();
  function withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const previous = projectQueues.get(projectId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    projectQueues.set(projectId, tail);
    void tail.then(() => { if (projectQueues.get(projectId) === tail) projectQueues.delete(projectId); });
    return run;
  }

  function storedOf(projectId: string): ProjectDesignRuntimeState | null {
    try { return deps.runtime.stored ? deps.runtime.stored(projectId) : deps.runtime.get(projectId); } catch { return null; }
  }

  function lockOf(projectId: string): DesignSystemLockedDependency | null {
    return storedOf(projectId)?.lock.dependencies[0] ?? null;
  }

  /** `^`/`~` ranges follow the team; an exact version is pinned. */
  function modeOf(projectId: string): DesignSystemDependencyMode | null {
    const range = storedOf(projectId)?.dependencies.dependencies[0]?.version;
    if (!range) return null;
    return /^[~^]/u.test(range) ? 'follow' : 'pinned';
  }

  function bareId(selected: string | null | undefined): string | null {
    if (!selected) return null;
    return selected.startsWith('user:') ? selected.slice(5) : selected;
  }

  function rowFor(designSystemId: string): DesignSystemGitLabRow | null {
    return getDesignSystemGitLab(deps.db, designSystemId);
  }

  function updateAvailable(projectId: string): DesignSystemUpdateAvailable | null {
    const lock = lockOf(projectId);
    if (!lock || lock.source.type !== 'gitlab') return null;
    const row = rowFor(lock.designSystemId);
    if (!row || !row.latestVersion || row.gitlabProjectId !== lock.source.gitlabProjectId) return null;
    if (compareDesignSystemVersions(row.latestVersion, lock.version) <= 0) return null;
    return { designSystemId: lock.designSystemId, version: row.latestVersion, publishedAt: row.latestAt ?? row.updatedAt };
  }

  function isTeamLock(lock: DesignSystemLockedDependency | null, row: DesignSystemGitLabRow): lock is DesignSystemLockedDependency & { source: { type: 'gitlab' } } {
    return Boolean(lock && lock.designSystemId === row.designSystemId && lock.source.type === 'gitlab' && lock.source.gitlabProjectId === row.gitlabProjectId);
  }

  function dependency(projectId: string, selected: string | null): ProjectDesignSystemDependency | null {
    const lock = lockOf(projectId);
    const designSystemId = bareId(selected) ?? (lock?.source.type === 'gitlab' ? lock.designSystemId : null);
    if (!designSystemId) return null;
    const row = rowFor(designSystemId);
    if (!row) return null;
    const latest = row.latestVersion && row.latestTag ? { version: row.latestVersion, label: designSystemVersionLabel(row.latestTag) } : null;
    if (isTeamLock(lock, row)) {
      return {
        designSystemId,
        mode: modeOf(projectId) ?? 'follow',
        version: lock.version,
        label: designSystemVersionLabel(lock.source.tag),
        latest,
        updateAvailable: Boolean(latest && compareDesignSystemVersions(latest.version, lock.version) > 0),
      };
    }
    return { designSystemId, mode: 'follow', version: null, label: null, latest, updateAvailable: false };
  }

  function selectDesignSystem(actor: RunActor | null, projectId: string, selected: string | null): Promise<ProjectDesignSystemDependency | null> {
    return withProjectLock(projectId, () => selectDesignSystemLocked(actor, projectId, selected));
  }

  async function selectDesignSystemLocked(actor: RunActor | null, projectId: string, selected: string | null): Promise<ProjectDesignSystemDependency | null> {
    const target = bareId(selected);
    const lock = lockOf(projectId);
    // Unpin a team lock of a design system the project no longer uses.
    if (lock && lock.source.type === 'gitlab' && lock.designSystemId !== target && deps.runtime.clearDependency) {
      const state = storedOf(projectId);
      if (state) {
        try { deps.runtime.clearDependency(projectId, { expectedRevision: state.revision }); } catch (err) { log(`[ds-dependency] ${projectId}: could not unpin ${lock.designSystemId}: ${err instanceof Error ? err.message : String(err)}`); }
      }
    }
    if (!target) return null;
    const row = rowFor(target);
    if (!row) return null;
    if (isTeamLock(lockOf(projectId), row)) return dependency(projectId, target);
    if (row.latestVersion) {
      try {
        await connectTeamVersionLocked(actor, projectId, target, undefined, 'follow');
      } catch (err) {
        log(`[ds-dependency] ${projectId}: could not record ${target}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return dependency(projectId, target);
  }

  /** In-flight follow-team moves. */
  const followers = new Set<Promise<void>>();

  async function pendingFollowers(): Promise<number> {
    let settled = 0;
    while (followers.size > 0) {
      const batch = [...followers];
      await Promise.allSettled(batch);
      settled += batch.length;
    }
    return settled;
  }

  /**
   * After a version is published: projects that selected the design system
   * before it had a version get their follow-team lock; follow-team locks of
   * projects outside GitLab behind it move when the upgrade review finds no impact (no requester, no
   * token — the version comes from the daemon-only mirror). Anything else keeps
   * the `updateAvailable` badge.
   */
  async function followTeam(workspaceId: string, designSystemId: string): Promise<void> {
    const ds = deps.recordFor(designSystemId);
    const row = rowFor(designSystemId);
    if (!ds || !row?.latestVersion || !row.latestTag || !row.latestCommit) return;
    const version = row.latestVersion;
    for (const project of deps.workspaceProjects(workspaceId)) {
      await withProjectLock(project.id, () => followOne(project, ds, row, version));
    }
  }

  async function followOne(project: UpgradeProject, ds: DesignSystemGitLabRecord, row: DesignSystemGitLabRow, version: string): Promise<void> {
    const designSystemId = ds.designSystemId;
    {
      try {
        const lock = lockOf(project.id);
        if (!lock) {
          if (bareId(project.designSystemId) === designSystemId) await connectTeamVersionLocked(null, project.id, designSystemId, undefined, 'follow');
          return;
        }
        // A project in GitLab moves its lock only through the reviewed apply (own-line version + one review, H5);
        // follow-team there means the badge, never a silent lock change its team version does not record.
        if (project.gitlab) return;
        if (!isTeamLock(lock, row) || modeOf(project.id) !== 'follow' || compareDesignSystemVersions(version, lock.version) <= 0) return;
        await warmGitLabVersion(null, lock);
        const { to, state } = await ensureTarget(null, project.id, ds, row, version);
        const plan: DesignSystemMigrationPlan = { schemaVersion: 1, id: `ds-follow-${version.replace(/\./gu, '-')}`, from: lock, to, targetRange: `^${version}`, rules: [], bindingDecisions: [] };
        const reviewed = await deps.runtime.reviewUpgrade(project.id, { expectedRevision: state.revision, plan });
        if (classify(reviewed.review, false).impact !== 'none') return;
        await deps.runtime.applyUpgrade(project.id, { expectedRevision: reviewed.revision, reviewId: reviewed.review.id, baseDigest: reviewed.review.baseDigest, planDigest: reviewed.review.planDigest, plan });
      } catch (err) {
        log(`[ds-dependency] ${designSystemId}→${project.id}: follow-team move failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  function onVersionPublished(input: { workspaceId: string; designSystemId: string; version: string; tag?: string; commit?: string; digest?: string; at: number }): { notified: string[] } {
    const row = rowFor(input.designSystemId);
    if (!row || row.workspaceId !== input.workspaceId) return { notified: [] };
    // F16: a tag this daemon already knows as retracted or invalid is never offered as an update.
    if (input.tag) {
      const known = getDesignSystemVersionRow(deps.db, input.designSystemId, input.tag);
      if (known && (known.state !== 'current' || (input.commit && known.commit !== input.commit))) return { notified: [] };
    }
    // Refresh `latest_*` from the event facts when they are complete (they are the tag's facts, not a token);
    // otherwise only mark stale — the next requester's fetch fills it in.
    if (input.tag && input.commit && SHA_RE.test(input.commit) && input.digest && (!row.latestVersion || compareDesignSystemVersions(input.version, row.latestVersion) > 0)) {
      upsertDesignSystemGitLab(deps.db, { designSystemId: input.designSystemId, latestVersion: input.version, latestTag: input.tag, latestCommit: input.commit, latestDigest: input.digest, latestAt: input.at, latestStale: false, updatedAt: now() });
    } else if (!row.latestVersion || compareDesignSystemVersions(input.version, row.latestVersion) > 0) {
      upsertDesignSystemGitLab(deps.db, { designSystemId: input.designSystemId, latestStale: true, updatedAt: now() });
    }
    const notified: string[] = [];
    for (const project of deps.workspaceProjects(input.workspaceId)) {
      const lock = lockOf(project.id);
      if (!lock || designSystemDependentKind({ projectId: project.id, lock, designSystemId: input.designSystemId, gitlabProjectId: row.gitlabProjectId }) !== 'follows') continue;
      if (compareDesignSystemVersions(input.version, lock.version) <= 0) continue;
      deps.emitProject(project.id, { type: 'design-system-update-available', projectId: project.id, designSystemId: input.designSystemId, from: lock.version, to: input.version, at: input.at });
      notified.push(project.id);
    }
    const move = followTeam(input.workspaceId, input.designSystemId).finally(() => { followers.delete(move); });
    followers.add(move);
    return { notified };
  }

  function jobView(row: DesignSystemUpgradeJobRow): DesignSystemUpgradeJob {
    let review: DesignSystemUpgradeJobReview | null = null;
    if (row.reviewJson) {
      try { review = JSON.parse(row.reviewJson) as DesignSystemUpgradeJobReview; } catch { review = null; }
    }
    return { id: row.id, designSystemId: row.designSystemId, version: row.version, projectId: row.projectId, requesterHubUserId: row.requesterHubUserId, phase: row.phase, impact: row.impact, review, iid: row.mrIid, ownHead: row.ownHead, errorCode: row.errorCode, updatedAt: row.updatedAt };
  }

  /**
   * F16 — a lock pinned to a version that was retracted in GitLab: `version-retracted`
   * while the recorded commit still resolves from the daemon's copy (the project keeps
   * that digest), `version-unavailable` once it cannot. Never resolves the moved tag.
   */
  async function versionWarning(actor: RunActor | null, ds: DesignSystemGitLabRecord | null, lock: DesignSystemLockedDependency): Promise<DesignSystemVersionWarning | null> {
    if (lock.source.type !== 'gitlab') return null;
    const known = getDesignSystemVersionRow(deps.db, lock.designSystemId, lock.source.tag);
    if (!known || known.state === 'current') return null;
    if (!ds) return { code: 'version-unavailable', version: lock.version };
    try {
      const r = await deps.versions.resolveVersion(actor, ds, lock.source.tag, lock.source.commit);
      return { code: r.state === 'unavailable' ? 'version-unavailable' : 'version-retracted', version: lock.version };
    } catch (err) {
      log(`[ds-upgrade] ${lock.designSystemId}@${lock.version}: ${err instanceof Error ? err.message : String(err)}`);
      return { code: 'version-unavailable', version: lock.version };
    }
  }

  function candidateProjects(row: DesignSystemGitLabRow, alsoWorkspaceId?: string | null): UpgradeProject[] {
    return designSystemCandidateProjects(row.designSystemId, [row.workspaceId, alsoWorkspaceId], deps.workspaceProjects);
  }

  async function dependentRows(actor: RunActor | null, ds: DesignSystemGitLabRecord | null, row: DesignSystemGitLabRow, version: string | null, alsoWorkspaceId?: string | null): Promise<DesignSystemDependentRow[]> {
    const out: DesignSystemDependentRow[] = [];
    for (const project of candidateProjects(row, alsoWorkspaceId)) {
      const lock = lockOf(project.id);
      const kind = designSystemDependentKind({ projectId: project.id, lock, designSystemId: row.designSystemId, gitlabProjectId: row.gitlabProjectId });
      if (!lock || kind === 'self' || kind === 'unrelated') continue;
      const gitlabLock = kind === 'follows';
      const warning = gitlabLock ? await versionWarning(actor, ds, lock) : null;
      const job = version ? findDesignSystemUpgradeJob(deps.db, row.designSystemId, version, project.id) : null;
      const view = job ? jobView(job) : null;
      out.push({
        projectId: project.id,
        title: project.title,
        current: { version: lock.version },
        mode: gitlabLock ? modeOf(project.id) ?? 'follow' : null,
        updateAvailable: gitlabLock && version !== null && compareDesignSystemVersions(version, lock.version) > 0,
        warning,
        localCopy: !gitlabLock,
        job: view,
        review: view?.review ?? null,
        publish: view?.iid ? { iid: view.iid, state: view.phase === 'published' ? 'opened' : 'opened', approvals: { required: 0, current: 0 } } : null,
      });
    }
    return out.sort((a, b) => a.title.localeCompare(b.title));
  }

  async function dependents(actor: RunActor | null, designSystemId: string, opts: { refresh?: boolean; alsoWorkspaceId?: string | null } = {}): Promise<DesignSystemDependentsResponse> {
    const ds = deps.recordFor(designSystemId);
    const row = rowFor(designSystemId);
    if (!ds || !row) throw new DesignSystemUpgradeJobError('DS_NOT_GITLAB', 409, 'this design system does not live in GitLab');
    let pending: { version: string; iid: number } | null = null;
    if (actor && (opts.refresh || row.latestStale)) {
      try {
        const r = await deps.versions.refresh(actor, ds);
        if (r.pending) pending = { version: r.pending.version, iid: r.pending.mrIid };
        if (row.latestStale) upsertDesignSystemGitLab(deps.db, { designSystemId, latestStale: false, updatedAt: now() });
      } catch (err) {
        log(`[ds-upgrade] ${designSystemId}: refresh failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      const merged = deps.versions.proposals(designSystemId).find((p) => p.state === 'merged');
      if (merged) pending = { version: merged.version, iid: merged.mrIid };
    }
    const fresh = rowFor(designSystemId) ?? row;
    const latest = latestFromRow(fresh);
    return {
      designSystem: { id: designSystemId, title: deps.titleFor(designSystemId), latest },
      pendingVersion: pending ? { ...pending, finishPublishing: actor?.gitlab ? 'available' : 'maintainer-required' } : null,
      dependents: await dependentRows(actor, ds, fresh, latest?.version ?? null, opts.alsoWorkspaceId),
    };
  }

  async function updates(actor: RunActor | null, workspaceId: string): Promise<DesignSystemDependentsResponse[]> {
    const out: DesignSystemDependentsResponse[] = [];
    for (const row of listDesignSystemGitLab(deps.db, workspaceId)) {
      try { out.push(await dependents(actor, row.designSystemId)); } catch (err) { log(`[ds-upgrade] ${row.designSystemId}: ${err instanceof Error ? err.message : String(err)}`); }
    }
    return out;
  }

  function classify(review: { affectedScreens: Array<{ screenId: string }>; invalidOverrides: unknown[]; canApply: boolean }, recipesCover: boolean): DesignSystemUpgradeJobReview {
    const screens = [...new Set(review.affectedScreens.map((s) => s.screenId))];
    if (screens.length === 0 && review.invalidOverrides.length === 0 && review.canApply) return { impact: 'none', affectedScreens: [], uncovered: [] };
    if (recipesCover && review.canApply && review.invalidOverrides.length === 0) return { impact: 'recipes', affectedScreens: screens, uncovered: [] };
    return { impact: 'needs-regeneration', affectedScreens: screens, uncovered: screens.length > 0 ? screens : ['*'] };
  }

  /** Puts the target version into the project's catalog (idempotent: identities are immutable) and returns the `to` lock entry. */
  async function ensureTarget(actor: RunActor | null, projectId: string, ds: DesignSystemGitLabRecord, row: DesignSystemGitLabRow, version: string): Promise<{ to: DesignSystemLockedDependency; toVersion: DesignSystemVersion; state: ProjectDesignRuntimeState }> {
    // The latest version, or (a pin to an earlier one) any version still current in GitLab.
    const known = row.latestVersion === version && row.latestTag && row.latestCommit
      ? { tag: row.latestTag, commit: row.latestCommit }
      : listDesignSystemVersionRows(deps.db, ds.designSystemId).find((v) => v.version === version && v.state === 'current') ?? null;
    if (!known) throw new DesignSystemUpgradeJobError('DS_VERSION_INVALID', 400, `version ${version} is not a published version of this design system`, { latest: row.latestVersion });
    const toVersion = await deps.versions.materializeVersion(actor, ds, known.tag, known.commit);
    const entry: DesignSystemLockedDependency = { designSystemId: ds.designSystemId, version, digest: toVersion.digest, source: { type: 'gitlab', gitlabProjectId: row.gitlabProjectId, tag: known.tag, commit: known.commit, digest: toVersion.sourceDigest } };
    treeVersions.set(cacheKey(entry)!, toVersion);
    let state = deps.runtime.get(projectId);
    if (!deps.runtime.readVersion(projectId, ds.designSystemId, version)) {
      state = deps.runtime.importVersion(projectId, { expectedRevision: state.revision, package: toVersion.package }).state;
    }
    return { to: entry, toVersion, state };
  }

  async function reviewOne(actor: RunActor, ds: DesignSystemGitLabRecord, row: DesignSystemGitLabRow, version: string, project: { id: string; title: string }, jobId: string): Promise<{ job: DesignSystemUpgradeJobRow; plan: DesignSystemMigrationPlan | null; proof: { reviewId: string; baseDigest: string; planDigest: string } | null; revision: number }> {
    const lock = lockOf(project.id);
    if (!lock || lock.source.type !== 'gitlab' || lock.designSystemId !== ds.designSystemId) {
      const job = upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId: ds.designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'failed', errorCode: 'DS_NOT_GITLAB', updatedAt: now() });
      return { job, plan: null, proof: null, revision: 0 };
    }
    await warmGitLabVersion(actor, lock);
    const { to, state } = await ensureTarget(actor, project.id, ds, row, version);
    // Recipes: any recipe the target ships that instantiates cleanly covers the affected usages.
    const recipes = deps.runtime.migrationRecipes(project.id, ds.designSystemId, version).recipes;
    const planId = `ds-upgrade-${version.replace(/\./gu, '-')}`;
    // The declared range keeps the project's mode: a follow-team project still follows after the upgrade.
    const targetRange = modeOf(project.id) === 'follow' ? `^${version}` : version;
    let plan: DesignSystemMigrationPlan = { schemaVersion: 1, id: planId, from: lock, to, targetRange, rules: [], bindingDecisions: [] };
    let recipesCover = false;
    for (const recipe of recipes) {
      try {
        const instantiated = deps.runtime.instantiateMigrationRecipe(project.id, { expectedRevision: state.revision, designSystemId: ds.designSystemId, version, recipeId: recipe.id, planId, targetRange }).plan;
        // The recipe names the frozen-bundle endpoints; the lock this project keeps is the gitlab tag lock (H3/H6).
        plan = { ...instantiated, from: lock, to };
        recipesCover = true;
        break;
      } catch { /* next recipe */ }
    }
    const reviewed = await deps.runtime.reviewUpgrade(project.id, { expectedRevision: state.revision, plan });
    const cls = classify(reviewed.review, recipesCover);
    const job = upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId: ds.designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: cls.impact === 'needs-regeneration' ? 'needs-regeneration' : 'review', impact: cls.impact, reviewJson: JSON.stringify(cls), errorCode: null, updatedAt: now() });
    return { job, plan, proof: { reviewId: reviewed.review.id, baseDigest: reviewed.review.baseDigest, planDigest: reviewed.review.planDigest }, revision: reviewed.revision };
  }

  async function lockKey(repo: RepoHandle): Promise<string> {
    try { return await fs.realpath(repo.gitDir); } catch { return repo.gitDir; }
  }

  async function applyOne(actor: RunActor, ctx: PublishContext, ds: DesignSystemGitLabRecord, row: DesignSystemGitLabRow, version: string, project: UpgradeProject, jobId: string): Promise<DesignSystemUpgradeJobRow> {
    const reviewed = await reviewOne(actor, ds, row, version, project, jobId);
    if (reviewed.job.phase === 'failed') return reviewed.job;
    if (reviewed.job.impact === 'needs-regeneration' || !reviewed.plan || !reviewed.proof) {
      throw new DesignSystemUpgradeJobError('DS_UPGRADE_NEEDS_REGENERATION', 409, 'some pages need a look before this project can move to the new version', { projectId: project.id, uncovered: jobView(reviewed.job).review?.uncovered ?? [] });
    }
    if (!project.gitlab) {
      // A project that does not live in GitLab has no team line: the reviewed upgrade moves its lock, nothing is published.
      try {
        const current = deps.runtime.get(project.id).revision;
        if (current !== reviewed.revision) throw new DesignRuntimeRevisionConflictError(reviewed.revision, current);
        await deps.runtime.applyUpgrade(project.id, { expectedRevision: current, ...reviewed.proof, plan: reviewed.plan });
        return upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId: ds.designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'published', mrIid: null, ownHead: null, errorCode: null, updatedAt: now() });
      } catch (err) {
        const code = err instanceof DesignRuntimeRevisionConflictError ? 'DESIGN_RUNTIME_REVISION_CONFLICT' : err instanceof DesignSystemUpgradeError ? (err.code === 'CONFLICT' ? 'DESIGN_RUNTIME_UPGRADE_CONFLICT' : 'DESIGN_RUNTIME_UPGRADE_INVALID') : 'DESIGN_RUNTIME_UPGRADE_INVALID';
        log(`[ds-upgrade] ${ds.designSystemId}→${project.id}: apply failed: ${err instanceof Error ? err.message : String(err)}`);
        return upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId: ds.designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'failed', errorCode: code, updatedAt: now() });
      }
    }
    const record = project.gitlab;
    upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId: ds.designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'apply', updatedAt: now() });
    try {
      // H5 step 1 — the runtime's reviewed upgrade persists the lock (revision re-read right before).
      const current = deps.runtime.get(project.id).revision;
      if (current !== reviewed.revision) throw new DesignRuntimeRevisionConflictError(reviewed.revision, current);
      const applied = await deps.runtime.applyUpgrade(project.id, { expectedRevision: current, ...reviewed.proof, plan: reviewed.plan });
      const from = reviewed.plan.from.version;
      // H5 step 2 — own-line commit of the design-runtime manifest the upgrade wrote + push + publish, ONE lease closure.
      const { repo, ref } = await deps.ownLine.ensure(actor, record);
      const ownHead = await withRepoLock(await lockKey(repo), async () => {
        const head = await readHead(deps.git, repo);
        const manifestPath = 'DESIGN-MANIFEST.json';
        const manifest = { schemaVersion: 1, designSystem: { id: ds.designSystemId, version, tag: row.latestTag, digest: applied.state.lock.dependencies[0]?.digest ?? null }, upgradedAt: new Date(now()).toISOString() };
        await fs.mkdir(repo.root, { recursive: true });
        await fs.writeFile(path.join(repo.root, manifestPath), `${JSON.stringify(manifest, null, 2)}\n`);
        const staging = await stagePaths(deps.git, repo, [manifestPath], deps.limits, new Set());
        const message = formatCommitMessage({ type: 'chore', title: `${deps.titleFor(ds.designSystemId)} ${version}`, kind: 'ds-upgrade', actor: actor.hubUserId, work: ref.slug, dsUpgrade: { id: ds.designSystemId, from, to: version }, designSystem: { id: ds.designSystemId, version, digest: applied.state.lock.dependencies[0]?.digest ?? null }, changed: changedLinesFor(staging.staged) });
        const identity = { name: actor.displayName ?? actor.username, email: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, date: Math.floor(now() / 1000) };
        const out = await commitStaged(deps.git, { repo, staged: staging.staged, message, author: identity, committer: identity, parent: head, indexTag: `ds-upgrade-${version}`, ref: ref.ref });
        return out.kind === 'committed' ? out.sha : (head ?? '');
      });
      await deps.ownLine.push(actor, record, { versionId: ownHead, trigger: 'publish', ref: ref.ref });
      const result = await deps.publish.publish(actor, record, ctx, { title: `${deps.titleFor(ds.designSystemId)} ${version}`, note: `Update ${deps.titleFor(ds.designSystemId)} from ${from} to ${version}.`, expectedOwnHead: ownHead });
      const iid = result.kind === 'nothing_to_publish' ? null : result.iid;
      return upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId: ds.designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'published', mrIid: iid, ownHead: SHA_RE.test(ownHead) ? ownHead : null, errorCode: null, updatedAt: now() });
    } catch (err) {
      if (err instanceof DesignSystemUpgradeJobError) throw err;
      const code = err instanceof DesignRuntimeRevisionConflictError ? 'DESIGN_RUNTIME_REVISION_CONFLICT' : err instanceof DesignSystemUpgradeError ? (err.code === 'CONFLICT' ? 'DESIGN_RUNTIME_UPGRADE_CONFLICT' : 'DESIGN_RUNTIME_UPGRADE_INVALID') : typeof (err as { code?: unknown }).code === 'string' ? String((err as { code: string }).code) : 'GITLAB_UNAVAILABLE';
      let stored: DesignSystemUpgradeJobRow;
      try {
        stored = upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId: ds.designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'failed', errorCode: code, updatedAt: now() });
      } catch {
        stored = upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId: ds.designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'failed', errorCode: 'GITLAB_UNAVAILABLE', updatedAt: now() });
      }
      log(`[ds-upgrade] ${ds.designSystemId}→${project.id}: apply failed: ${err instanceof Error ? err.message : String(err)}`);
      return stored;
    }
  }

  async function upgrade(actor: RunActor, ctx: PublishContext, designSystemId: string, input: { targets: 'all' | string[]; mode: 'review' | 'apply'; version?: string }): Promise<{ version: string; jobs: DesignSystemUpgradeJob[]; warnings: Array<{ projectId: string } & DesignSystemVersionWarning> }> {
    const ds = deps.recordFor(designSystemId);
    const row = rowFor(designSystemId);
    if (!ds || !row) throw new DesignSystemUpgradeJobError('DS_NOT_GITLAB', 409, 'this design system does not live in GitLab');
    const version = input.version ? canonicalDesignSystemVersion(input.version) : row.latestVersion;
    if (!version) throw new DesignSystemUpgradeJobError('DS_VERSION_INVALID', 400, input.version ? 'version must be <major>.<minor>.<patch> or a whole number' : 'this design system has no published version yet');
    const all = deps.workspaceProjects(row.workspaceId).filter((p) => p.id !== designSystemCloneId(designSystemId));
    const targets = input.targets === 'all'
      ? all.filter((p) => { const l = lockOf(p.id); return l && l.designSystemId === designSystemId && l.source.type === 'gitlab' && compareDesignSystemVersions(version, l.version) > 0; })
      : all.filter((p) => (input.targets as string[]).includes(p.id));
    const jobs: DesignSystemUpgradeJob[] = [];
    let firstError: unknown = null;
    // Concurrency 2, per-project (the repo lock serializes any clash).
    const queue = [...targets];
    const worker = async () => {
      for (;;) {
        const project = queue.shift();
        if (!project) return;
        const existing = findDesignSystemUpgradeJob(deps.db, designSystemId, version, project.id);
        const jobId = existing?.id ?? randomUUID();
        try {
          const job = await withProjectLock(project.id, async () => (input.mode === 'review' ? (await reviewOne(actor, ds, row, version, project, jobId)).job : await applyOne(actor, ctx, ds, row, version, project, jobId)));
          jobs.push(jobView(job));
        } catch (err) {
          if (err instanceof DesignSystemUpgradeJobError && err.code === 'DS_UPGRADE_NEEDS_REGENERATION') {
            if (input.targets !== 'all' && (input.targets as string[]).length === 1) { firstError ??= err; }
            const job = getDesignSystemUpgradeJob(deps.db, jobId);
            if (job) jobs.push(jobView(job));
            continue;
          }
          const code = typeof (err as { code?: unknown }).code === 'string' ? String((err as { code: string }).code) : 'GITLAB_UNAVAILABLE';
          let job: DesignSystemUpgradeJobRow;
          try { job = upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'failed', errorCode: code, updatedAt: now() }); }
          catch { job = upsertDesignSystemUpgradeJob(deps.db, { id: jobId, designSystemId, version, projectId: project.id, requesterHubUserId: actor.hubUserId, phase: 'failed', errorCode: 'GITLAB_UNAVAILABLE', updatedAt: now() }); }
          log(`[ds-upgrade] ${designSystemId}→${project.id} (${input.mode}): ${err instanceof Error ? err.message : String(err)}`);
          jobs.push(jobView(job));
        }
      }
    };
    await Promise.all([worker(), worker()]);
    if (firstError) throw firstError;
    // F16: surface every target still pinned to a version retracted in GitLab.
    const warnings: Array<{ projectId: string } & DesignSystemVersionWarning> = [];
    for (const project of targets) {
      const lock = lockOf(project.id);
      if (!lock || lock.designSystemId !== designSystemId) continue;
      const w = await versionWarning(actor, ds, lock);
      if (w) warnings.push({ projectId: project.id, ...w });
    }
    return { version, jobs: jobs.sort((a, b) => a.projectId.localeCompare(b.projectId)), warnings };
  }

  function connectTeamVersion(actor: RunActor | null, projectId: string, designSystemId: string, requested?: string, mode?: DesignSystemDependencyMode): Promise<{ revision: number; lock: DesignSystemLockedDependency }> {
    return withProjectLock(projectId, () => connectTeamVersionLocked(actor, projectId, designSystemId, requested, mode));
  }

  async function connectTeamVersionLocked(actor: RunActor | null, projectId: string, designSystemId: string, requested?: string, mode?: DesignSystemDependencyMode): Promise<{ revision: number; lock: DesignSystemLockedDependency }> {
    const ds = deps.recordFor(designSystemId);
    const row = rowFor(designSystemId);
    if (!ds || !row) throw new DesignSystemUpgradeJobError('DS_NOT_GITLAB', 409, 'this design system does not live in GitLab');
    let version = requested ? canonicalDesignSystemVersion(requested) : row.latestVersion;
    if (!version) throw new DesignSystemUpgradeJobError('DS_VERSION_INVALID', 400, requested ? 'version must be <major>.<minor>.<patch> or a whole number' : 'this design system has no published version yet');
    const existing = lockOf(projectId);
    // Without a requested version an existing team lock keeps its version (a mode change only).
    if (!requested && existing && isTeamLock(existing, row)) version = existing.version;
    if (existing && (existing.designSystemId !== designSystemId || existing.version !== version)) {
      throw new ProjectHistoryError('DESIGN_RUNTIME_REGISTRY_CHANGE_REQUIRES_UPGRADE', 409, 'this project already uses another version; move it through an upgrade');
    }
    const { to } = await ensureTarget(actor, projectId, ds, row, version);
    const keep = mode ?? (existing && isTeamLock(existing, row) ? modeOf(projectId) : null) ?? 'follow';
    const state = deps.runtime.activateDependency(projectId, { expectedRevision: deps.runtime.get(projectId).revision, designSystemId, version, range: keep === 'pinned' ? version : `^${version}` });
    // The runtime pins with a frozen-bundle lock; the team version's lock is the tag lock (H3/H6).
    const next = deps.runtime.setLock(projectId, { expectedRevision: state.revision, lock: to });
    return { revision: next.revision, lock: to };
  }

  return {
    updateAvailable,
    onVersionPublished,
    connectTeamVersion,
    dependency,
    selectDesignSystem,
    pendingFollowers,
    dependents,
    updates,
    upgrade,
    job: (id) => { const r = getDesignSystemUpgradeJob(deps.db, id); return r ? jobView(r) : null; },
    jobs: (id, version) => listDesignSystemUpgradeJobs(deps.db, id, version).map(jobView),
    cachedGitLabVersion,
    warmGitLabVersion,
    pendingGitLabVersions,
  };
}
