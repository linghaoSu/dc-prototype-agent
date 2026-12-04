import type { AuthService } from './auth-service.js';
import type { HubConfig } from './config.js';
import { digestFacesForEvent } from './digest.js';
import { GitLabHttpError, type GitLabClient, type GitLabGroup } from './gitlab.js';
import { deriveMemberId } from './ids.js';
import { ACCESS_REVOKED_MEMBERSHIP_REMOVED, type HubDirectoryChange, type HubMemberChange } from '../shared/wire.js';
import type {
  HubStore,
  GitLabAccessLevel,
  OutboxEventInput,
  StoreBatch,
  UpsertMemberInput,
  UserRow,
  WorkspaceDirectoryItem,
  WorkspaceLifecycleState,
  WorkspaceMemberRow,
  WorkspaceRole,
  WorkspaceRow,
} from './store.js';

/** Exact GitLab authority accepted by the Hub directory (Reporter through Owner). */
export function gitLabAccessLevelForAccessLevel(accessLevel: number, minAccessLevel: number): GitLabAccessLevel | null {
  if (accessLevel < Math.max(minAccessLevel, 20)) return null;
  if (accessLevel >= 50) return 50;
  if (accessLevel >= 40) return 40;
  if (accessLevel >= 30) return 30;
  if (accessLevel >= 20) return 20;
  return null;
}

/** PLAN §5.2 coarse compatibility role derived from the exact access level. */
export function roleForAccessLevel(accessLevel: number, minAccessLevel: number): WorkspaceRole | null {
  const exact = gitLabAccessLevelForAccessLevel(accessLevel, minAccessLevel);
  if (exact === 50) return 'owner';
  if (exact === 40) return 'admin';
  return exact === 30 || exact === 20 ? 'member' : null;
}

/** PLAN §3.1 GitLab group → Workspace lifecycle mapping (`WorkspaceLifecycleState`). */
export function lifecycleForGroup(group: Pick<GitLabGroup, 'marked_for_deletion_on' | 'archived'>): WorkspaceLifecycleState {
  if (group.marked_for_deletion_on) return 'deleting';
  if (group.archived) return 'locked';
  return 'active';
}

export const personalWorkspaceId = (user: UserRow): string => `u${user.gitlabId ?? user.id}`;
export const groupWorkspaceId = (groupId: number): string => `g${groupId}`;

const isSubgroup = (group: Pick<GitLabGroup, 'parent_id'>): boolean =>
  group.parent_id !== null && group.parent_id !== undefined;

const GROUP_MEMBER_CONCURRENCY = 8;
const GROUP_DIRECTORY_DEADLINE_MS = 12_000;

async function mapBounded<T, R>(items: readonly T[], concurrency: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      out[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

/** F14b: one eligible GitLab group with the caller's effective access level. */
export interface EligibleGroup {
  group: GitLabGroup;
  accessLevel: number;
}

interface DesiredWorkspace {
  workspace: { id: string; name: string; kind: 'personal' | 'team'; gitlabId: number | null; iconKey: string | null; lifecycleState: WorkspaceLifecycleState };
  role: WorkspaceRole;
  gitlabAccessLevel: GitLabAccessLevel;
}

export interface DirectoryServiceOptions {
  store: HubStore;
  gitlab: GitLabClient | null;
  /** Owns the per-user refresh lock consulted when GitLab rejects a token the hub still believed valid. */
  auth?: AuthService | null;
  config: HubConfig;
  now?: () => Date;
  /** Called after a batch with outbox rows was committed; the server drains the relay here. */
  onOutbox?: () => Promise<void> | void;
  /** Called once per membership deleted after GitLab revoked access (presence eviction hook). */
  onMembershipRemoved?: (workspaceId: string, memberId: string) => Promise<void> | void;
  log?: (line: string) => void;
}

/**
 * Mirrors the caller's GitLab groups into `workspaces` / `workspace_members`
 * and turns each diff into outbox rows (PLAN §3.1, §4.2). All GitLab reads are
 * per-user and cached for `config.directoryCacheMs`; every write goes through
 * one `applyBatch` so directory rows and their events commit together.
 */
export class DirectoryService {
  private readonly store: HubStore;
  private readonly gitlab: GitLabClient | null;
  private readonly auth: AuthService | null;
  private readonly config: HubConfig;
  private readonly now: () => Date;
  private readonly onOutbox: () => Promise<void> | void;
  private readonly onMembershipRemoved: (workspaceId: string, memberId: string) => Promise<void> | void;
  private readonly log: (line: string) => void;
  private readonly refreshedAt = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<void>>();
  /** F14b §5: `(userId, minAccessLevel)` -> eligible groups; ids/names only, 30 s (`HUB_GITLAB_GROUPS_CACHE_MS`). */
  private readonly groupsCache = new Map<string, { at: number; items: EligibleGroup[] }>();
  private readonly groupsInFlight = new Map<string, Promise<EligibleGroup[]>>();

  constructor(options: DirectoryServiceOptions) {
    this.store = options.store;
    this.gitlab = options.gitlab;
    this.auth = options.auth ?? null;
    this.config = options.config;
    this.now = options.now ?? (() => new Date());
    this.onOutbox = options.onOutbox ?? (() => {});
    this.onMembershipRemoved = options.onMembershipRemoved ?? (() => {});
    this.log = options.log ?? (() => {});
  }

  /** Force the next `ensureFresh` (and the next groups listing) for the user to hit GitLab (tests, webhooks, `session_revoked`). */
  invalidate(userId: string): void {
    this.refreshedAt.delete(userId);
    for (const key of this.groupsCache.keys()) if (key.startsWith(`${userId}\0`)) this.groupsCache.delete(key);
  }

  /**
   * F14b §5: the caller's GitLab groups at or above `minAccessLevel`, with the
   * caller's effective access level per group. Cached per (user, floor);
   * `refresh` bypasses the cache. A 401 mid-list refreshes the token once
   * (same `desiredWithRetry` pattern); a rejected refresh surfaces as
   * `GitLabSessionRevokedError` from the auth service.
   */
  async listEligibleGroups(user: UserRow, accessToken: string | null, options: { minAccessLevel: number; refresh?: boolean }): Promise<EligibleGroup[]> {
    if (!accessToken || !this.gitlab) return [];
    const key = `${user.id}\0${options.minAccessLevel}`;
    const cached = this.groupsCache.get(key);
    const nowMs = this.now().getTime();
    if (!options.refresh && cached && nowMs - cached.at < this.config.gitlabGroupsCacheMs) return cached.items;
    const running = this.groupsInFlight.get(key);
    if (running) return running;
    const gitlab = this.gitlab;
    const task = (async (): Promise<EligibleGroup[]> => {
      let items: EligibleGroup[];
      try {
        items = await this.eligibleFromGitLab(user, accessToken, gitlab, options.minAccessLevel);
      } catch (error) {
        if (!(error instanceof GitLabHttpError) || error.status !== 401 || !this.auth) throw error;
        this.log(`[od-hub] GitLab rejected the access token of ${user.id} while listing groups; refreshing once`);
        const refreshed = await this.auth.handleRejectedToken(user, accessToken);
        items = await this.eligibleFromGitLab(user, refreshed, gitlab, options.minAccessLevel);
      }
      // Every live groups lookup projects its exact eligible rows before the
      // route reads `isWorkspace`. This also makes a forced picker refresh safe
      // when it joins a cache-miss lookup that started without `refresh`: both
      // callers await the same task and observe the projection. The update is
      // deliberately additive because this listing may use a higher access
      // floor than the complete directory and cannot prove lower-role removals.
      await this.applyDesired(user, await this.desiredFromEligible(user, items), false);
      this.groupsCache.set(key, { at: this.now().getTime(), items });
      return items;
    })().finally(() => {
      this.groupsInFlight.delete(key);
    });
    this.groupsInFlight.set(key, task);
    return task;
  }

  /** One GitLab listing + per-group member lookup, honouring `workspaceGroupMode`. Shared by the mirror and the groups route. */
  private async eligibleFromGitLab(user: UserRow, accessToken: string, gitlab: GitLabClient, minAccessLevel: number): Promise<EligibleGroup[]> {
    const signal = AbortSignal.timeout(GROUP_DIRECTORY_DEADLINE_MS);
    const groups = await gitlab.listGroups(accessToken, {
      minAccessLevel,
      topLevelOnly: this.config.workspaceGroupMode === 'top-level',
    }, signal);
    const resolved = await mapBounded(groups, GROUP_MEMBER_CONCURRENCY, async (group): Promise<EligibleGroup | null> => {
      if (this.config.workspaceGroupMode === 'top-level' && group.parent_id !== null && group.parent_id !== undefined) return null;
      // The list endpoint does not carry the caller's access level; ask per group.
      let accessLevel = minAccessLevel;
      if (user.gitlabId !== null) {
        const member = await gitlab.getGroupMember(accessToken, group.id, user.gitlabId, signal);
        if (!member) return null;
        accessLevel = member.access_level;
      }
      if (accessLevel < minAccessLevel) return null;
      return { group, accessLevel };
    });
    return resolved
      .filter((item): item is EligibleGroup => item !== null)
      .sort((a, b) => (a.group.full_path < b.group.full_path ? -1 : a.group.full_path > b.group.full_path ? 1 : 0));
  }

  /**
   * `in-use-subgroups`: the subgroups among `groups` that are Workspaces —
   * adopted through OD, or already holding hub content (team projects or
   * resources) under their Workspace id. Top-level groups are not looked at.
   */
  private async subgroupsInUse(groups: GitLabGroup[]): Promise<Set<number>> {
    const adopted = new Set(await this.store.listAdoptedGroupIds());
    const inUse = new Set<number>();
    for (const group of groups) {
      if (!isSubgroup(group)) continue;
      if (adopted.has(group.id)) {
        inUse.add(group.id);
        continue;
      }
      const workspaceId = groupWorkspaceId(group.id);
      const [projects, resources] = await Promise.all([
        this.store.listTeamProjects(workspaceId),
        this.store.listResources(workspaceId),
      ]);
      if (projects.length > 0 || resources.length > 0) inUse.add(group.id);
    }
    return inUse;
  }

  /** Mark a subgroup as a Workspace and make the caller's next directory read pick it up. */
  async adopt(user: UserRow, groupId: number): Promise<void> {
    await this.store.adoptGroup(groupId, user.id);
    this.invalidate(user.id);
  }

  /**
   * Refresh the mirror from GitLab if the cache is stale. `accessToken` null
   * means the account has no GitLab grant: nothing is fetched. HTTP callers
   * never get here with null — `gitlabAccessOr401` answers 428 first.
   */
  async ensureFresh(user: UserRow, accessToken: string | null): Promise<void> {
    if (!accessToken || !this.gitlab) return;
    const last = this.refreshedAt.get(user.id);
    if (last !== undefined && this.now().getTime() - last < this.config.directoryCacheMs) return;
    const running = this.inFlight.get(user.id);
    if (running) return running;
    const task = this.refresh(user, accessToken, this.gitlab).finally(() => {
      this.inFlight.delete(user.id);
    });
    this.inFlight.set(user.id, task);
    return task;
  }

  /** Wait for prior work, then perform this read's own GitLab refresh. Neither
   * the TTL nor a refresh that began before this request is authority evidence.
   * Failure propagates; strict callers must never serve the stored mirror. */
  async requireFresh(user: UserRow, accessToken: string | null): Promise<void> {
    if (!accessToken || !this.gitlab || user.gitlabId === null) throw new Error('Fresh GitLab authority is unavailable.');
    while (this.inFlight.has(user.id)) await this.inFlight.get(user.id)!.catch(() => undefined);
    const task = this.refresh(user, accessToken, this.gitlab).finally(() => { this.inFlight.delete(user.id); });
    this.inFlight.set(user.id, task);
    await task;
  }

  /** Visible rows are exact, active GitLab authority. */
  async directoryFor(user: UserRow): Promise<WorkspaceDirectoryItem[]> {
    return this.store.listDirectory(user.id);
  }

  /**
   * Fetch the desired state, retrying exactly once with a refreshed token when
   * GitLab answers 401 to a token the hub still considered valid. A rejected
   * refresh surfaces as GitLabSessionRevokedError from the auth service.
   */
  private async desiredWithRetry(user: UserRow, accessToken: string, gitlab: GitLabClient): Promise<Map<string, DesiredWorkspace>> {
    try {
      return await this.desiredFromGitLab(user, accessToken, gitlab);
    } catch (error) {
      if (!(error instanceof GitLabHttpError) || error.status !== 401 || !this.auth) throw error;
      this.log(`[od-hub] GitLab rejected the access token of ${user.id}; refreshing once`);
      const refreshed = await this.auth.handleRejectedToken(user, accessToken);
      return this.desiredFromGitLab(user, refreshed, gitlab);
    }
  }

  private async desiredFromGitLab(user: UserRow, accessToken: string, gitlab: GitLabClient): Promise<Map<string, DesiredWorkspace>> {
    const eligible = await this.eligibleFromGitLab(user, accessToken, gitlab, this.config.gitlabMinAccessLevel);
    return this.desiredFromEligible(user, eligible);
  }

  private async desiredFromEligible(user: UserRow, eligible: EligibleGroup[]): Promise<Map<string, DesiredWorkspace>> {
    const desired = new Map<string, DesiredWorkspace>();
    desired.set(personalWorkspaceId(user), {
      workspace: {
        id: personalWorkspaceId(user),
        name: `${user.name}'s workspace`,
        kind: 'personal',
        gitlabId: null,
        iconKey: null,
        lifecycleState: 'active',
      },
      role: 'owner',
      gitlabAccessLevel: 50,
    });
    const inUse = this.config.workspaceGroupMode === 'in-use-subgroups'
      ? await this.subgroupsInUse(eligible.map((item) => item.group))
      : null;
    for (const { group, accessLevel } of eligible) {
      if (inUse && isSubgroup(group) && !inUse.has(group.id)) continue;
      const role = roleForAccessLevel(accessLevel, this.config.gitlabMinAccessLevel);
      const gitlabAccessLevel = gitLabAccessLevelForAccessLevel(accessLevel, this.config.gitlabMinAccessLevel);
      if (!role || !gitlabAccessLevel) continue;
      const id = groupWorkspaceId(group.id);
      desired.set(id, {
        workspace: {
          id,
          name: group.full_name,
          kind: 'team',
          gitlabId: group.id,
          iconKey: group.avatar_url?.trim() || null,
          lifecycleState: lifecycleForGroup(group),
        },
        role,
        gitlabAccessLevel,
      });
    }
    return desired;
  }

  private async refresh(user: UserRow, accessToken: string, gitlab: GitLabClient): Promise<void> {
    const desired = await this.desiredWithRetry(user, accessToken, gitlab);
    await this.applyDesired(user, desired, true);
  }

  private async applyDesired(user: UserRow, desired: Map<string, DesiredWorkspace>, pruneMissing: boolean): Promise<void> {
    const existing = new Map((await this.store.listMemberships(user.id)).map((m) => [m.workspaceId, m]));
    const at = this.now().toISOString();
    const batch: StoreBatch = { workspaces: [], members: [], memberDeletes: [], outbox: [], digestBumps: [], audit: [] };
    const removed: Array<{ workspaceId: string; memberId: string }> = [];
    const directoryEvent = (workspaceId: string, change: HubDirectoryChange): OutboxEventInput => ({
      workspaceId,
      userId: user.id,
      topic: 'directory',
      eventName: 'workspace-directory-changed',
      payload: { type: 'workspace-directory-changed', workspaceId, change, at },
    });
    const membersEvent = (workspaceId: string, memberId: string, memberChange: HubMemberChange): OutboxEventInput[] => {
      const events: OutboxEventInput[] = [
        {
          workspaceId, userId: null, topic: 'workspace', eventName: 'workspace-event',
          payload: { type: 'workspace-context-changed', workspaceId, at },
        },
        {
          workspaceId, userId: null, topic: 'workspace', eventName: 'workspace-event',
          payload: { type: 'workspace-members-changed', workspaceId, memberId, memberChange, at },
        },
      ];
      for (const event of events) {
        for (const face of digestFacesForEvent(event.payload.type as string)) batch.digestBumps!.push({ workspaceId, face });
      }
      return events;
    };

    for (const [workspaceId, want] of desired) {
      const current = await this.store.getWorkspace(workspaceId);
      if (!current) {
        batch.workspaces!.push({ create: want.workspace });
        batch.outbox!.push(directoryEvent(workspaceId, 'created'));
      } else if (workspaceChanged(current, want.workspace)) {
        batch.workspaces!.push({ update: { id: workspaceId, name: want.workspace.name, iconKey: want.workspace.iconKey, lifecycleState: want.workspace.lifecycleState } });
        batch.outbox!.push(directoryEvent(workspaceId, 'updated'));
      }
      const member: UpsertMemberInput = {
        workspaceId, userId: user.id, role: want.role, gitlabAccessLevel: want.gitlabAccessLevel,
        displayName: user.name, avatarUrl: user.avatarUrl,
      };
      const previous = existing.get(workspaceId);
      const memberId = deriveMemberId(user.id, workspaceId);
      if (!previous) {
        batch.members!.push(member);
        if (current) batch.outbox!.push(directoryEvent(workspaceId, 'membership-added'));
        batch.outbox!.push(...membersEvent(workspaceId, memberId, 'added'));
      } else if (previous.role !== want.role || previous.gitlabAccessLevel !== want.gitlabAccessLevel) {
        batch.members!.push(member);
        batch.outbox!.push(directoryEvent(workspaceId, 'membership-updated'));
        batch.outbox!.push(...membersEvent(workspaceId, memberId, 'updated'));
      } else {
        // Unchanged: refresh seen_at / display fields only.
        batch.members!.push(member);
      }
    }

    if (pruneMissing) {
      for (const [workspaceId, previous] of existing) {
        if (desired.has(workspaceId)) continue;
        batch.memberDeletes!.push({ workspaceId, userId: user.id });
        batch.outbox!.push(directoryEvent(workspaceId, 'membership-removed'));
        batch.outbox!.push(...membersEvent(workspaceId, previous.memberId, 'removed'));
        batch.outbox!.push({
          workspaceId, userId: user.id, topic: 'access', eventName: 'access-revoked',
          payload: { reason: ACCESS_REVOKED_MEMBERSHIP_REMOVED },
        });
        batch.audit!.push({ actorUserId: user.id, workspaceId, action: 'membership_removed', target: previous.memberId });
        removed.push({ workspaceId, memberId: previous.memberId });
      }
    }

    const { outbox } = await this.store.applyBatch(batch);
    if (pruneMissing) this.refreshedAt.set(user.id, this.now().getTime());
    for (const entry of removed) await this.onMembershipRemoved(entry.workspaceId, entry.memberId);
    if (outbox.length > 0) {
      this.log(`[od-hub] directory refresh for ${user.id}: ${outbox.length} event(s)`);
      await this.onOutbox();
    }
  }

  /** Test/admin hook: delete one membership with the same event fan-out a GitLab diff produces. */
  async removeMembership(userId: string, workspaceId: string): Promise<WorkspaceMemberRow | null> {
    const previous = await this.store.getMembership(userId, workspaceId);
    if (!previous) return null;
    const at = this.now().toISOString();
    const batch: StoreBatch = {
      memberDeletes: [{ workspaceId, userId }],
      outbox: [
        { workspaceId, userId, topic: 'directory', eventName: 'workspace-directory-changed', payload: { type: 'workspace-directory-changed', workspaceId, change: 'membership-removed', at } },
        { workspaceId, userId: null, topic: 'workspace', eventName: 'workspace-event', payload: { type: 'workspace-context-changed', workspaceId, at } },
        { workspaceId, userId: null, topic: 'workspace', eventName: 'workspace-event', payload: { type: 'workspace-members-changed', workspaceId, memberId: previous.memberId, memberChange: 'removed', at } },
        { workspaceId, userId, topic: 'access', eventName: 'access-revoked', payload: { reason: ACCESS_REVOKED_MEMBERSHIP_REMOVED } },
      ],
      digestBumps: [
        { workspaceId, face: 'membersToken' },
        { workspaceId, face: 'contextToken' },
      ],
      audit: [{ actorUserId: userId, workspaceId, action: 'membership_removed', target: previous.memberId }],
    };
    await this.store.applyBatch(batch);
    await this.onMembershipRemoved(workspaceId, previous.memberId);
    await this.onOutbox();
    return null;
  }
}

function workspaceChanged(current: WorkspaceRow, want: DesiredWorkspace['workspace']): boolean {
  return current.name !== want.name || (current.iconKey ?? null) !== (want.iconKey ?? null) || current.lifecycleState !== want.lifecycleState;
}
