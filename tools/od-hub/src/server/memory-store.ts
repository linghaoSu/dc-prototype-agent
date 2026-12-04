import { createHash } from 'node:crypto';

import { versionIdFor } from '../shared/manifest.js';
import { decideCommentWrite } from './comments.js';
import { MemoryFeishuLinkStore, type FeishuLinkStore } from './feishu-link-store.js';
import { apiKeyIdFromHash, deriveMemberId, hashApiKey, mintApiKeySecret, newDigestToken } from './ids.js';
import { auditQueryActions } from './store.js';
import type {
  ApiKeyRow,
  AuditInput,
  AuditQuery,
  AuditRow,
  AuthenticateOptions,
  AuthenticatedPrincipal,
  BrowserSessionRow,
  CommentRow,
  ConsumeBrowserSessionOutcome,
  CreateBrowserSessionInput,
  CreateUserInput,
  CreateWorkspaceInput,
  DeviceAuthRow,
  FinishBrowserSessionInput,
  HubStore,
  IssueApiKeyInput,
  OAuthGrantRow,
  OutboxEventInput,
  OutboxRow,
  PublishVersionInput,
  PublishVersionOptions,
  PublishVersionResult,
  PullReceiptRow,
  PushCommentInput,
  PushCommentResult,
  RemoveTeamProjectResult,
  ResourceRow,
  ResourceVersionRow,
  SideEffects,
  StoreBatch,
  SyncDigestFace,
  SyncDigestRow,
  TeamProjectRow,
  TombstoneResult,
  UpdateWorkspaceInput,
  UpsertMemberInput,
  UpsertTeamProjectInput,
  UpsertTeamProjectResult,
  UserRow,
  UserSecretMeta,
  UserSecretRow,
  UserCredentialFileMeta,
  UserCredentialFileRow,
  PutUserCredentialFileInput,
  PutUserCredentialFileOutcome,
  UserSettingsRow,
  PutUserSettingsOutcome,
  WorkspaceDirectoryItem,
  WorkspaceKind,
  WorkspaceMemberRow,
  WorkspaceRole,
  WorkspaceRow,
  PutWorkspaceSettingsInput,
  PutWorkspaceSettingsOutcome,
  WorkspaceSettingsRow,
  CreateMessageInput,
  ListMessagesOptions,
  MessageRow,
  CredentialBindingRow,
  CredentialMeta,
  CredentialRow,
  CredentialScopeKindRow,
  InsertCredentialInput,
  PutCredentialBindingInput,
  UpdateCredentialOutcome,
  UpdateCredentialPatch,
} from './store.js';

export { deriveMemberId, hashApiKey } from './ids.js';

/** Initial digest for a workspace nobody has written to yet. */
export function freshSyncDigest(workspaceId: string): SyncDigestRow {
  return {
    workspaceId,
    catalogToken: newDigestToken(),
    membersToken: newDigestToken(),
    contextToken: newDigestToken(),
  };
}

/** Sort: personal first, then by name — deterministic for tests and UI. */
export function sortDirectory(items: WorkspaceDirectoryItem[]): WorkspaceDirectoryItem[] {
  return items.sort((a, b) =>
    a.workspaceType === b.workspaceType
      ? a.workspaceName.localeCompare(b.workspaceName)
      : a.workspaceType === 'personal' ? -1 : 1,
  );
}

export function toDirectoryItem(workspace: WorkspaceRow, member: WorkspaceMemberRow): WorkspaceDirectoryItem {
  const item: WorkspaceDirectoryItem = {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceType: workspace.gitlabKind,
    workspaceMemberId: member.memberId,
    role: member.role,
    gitlabAccessLevel: member.gitlabAccessLevel,
    memberStatus: 'active',
    lifecycleState: workspace.lifecycleState,
  };
  if (workspace.iconKey) item.workspaceIconKey = workspace.iconKey;
  return item;
}

/** Shared sliding-expiry rule so memory and SQLite agree byte-for-byte. */
export function slideExpiry(now: Date, options: AuthenticateOptions | undefined): string | undefined {
  if (!options?.slidingTtlMs) return undefined;
  return new Date(now.getTime() + options.slidingTtlMs).toISOString();
}

export interface SeedUser {
  id: string;
  email: string;
  name: string;
  /** Plain-text control key; only its hash is stored. */
  controlKey: string;
  avatarUrl?: string;
}

export interface SeedWorkspace {
  id: string;
  name: string;
  kind: WorkspaceKind;
  iconKey?: string;
  members: Array<{ userId: string; role: WorkspaceRole; gitlabAccessLevel: WorkspaceMemberRow['gitlabAccessLevel']; displayName?: string }>;
}

export interface MemoryHubStoreSeed {
  users?: SeedUser[];
  workspaces?: SeedWorkspace[];
}

/**
 * In-memory HubStore. State lives for the process lifetime; suitable for tests
 * and for pointing a dev daemon at a hub with a handful of seeded accounts.
 */
export class MemoryHubStore implements HubStore {
  /** docs/next/feishu.md §2. */
  readonly feishuLinks: FeishuLinkStore = new MemoryFeishuLinkStore();
  private readonly users = new Map<string, UserRow>();
  private readonly apiKeys = new Map<string, ApiKeyRow>(); // keyHash -> row
  private readonly workspaces = new Map<string, WorkspaceRow>();
  private readonly members = new Map<string, WorkspaceMemberRow>(); // `${ws}:${user}`
  private readonly digests = new Map<string, SyncDigestRow>();
  private readonly deviceAuths = new Map<string, DeviceAuthRow>();
  private readonly grants = new Map<string, OAuthGrantRow>();
  private readonly outbox: OutboxRow[] = [];
  private readonly resources = new Map<string, ResourceRow>(); // `${ws}\0${resourceId}`
  private readonly versions = new Map<string, ResourceVersionRow>(); // `${ws}\0${resourceId}\0${version}`
  private readonly teamProjects = new Map<string, TeamProjectRow>(); // `${ws}\0${projectId}`
  private readonly receipts = new Map<string, PullReceiptRow>();
  private readonly comments = new Map<string, CommentRow>(); // `${ws}\0${projectId}\0${id}`
  private readonly messages = new Map<string, MessageRow>(); // id (F14f)
  private readonly commentSeq = new Map<string, number>(); // `${ws}\0${projectId}`
  private readonly browserSessions = new Map<string, BrowserSessionRow>(); // codeHash
  private readonly userSecrets = new Map<string, UserSecretRow>(); // `${userId}\0${name}`
  private readonly userSettings = new Map<string, UserSettingsRow>(); // userId
  private readonly userCredentialFiles = new Map<string, UserCredentialFileRow>(); // `${userId}\0${agent}\0${fileKey}`
  private readonly workspaceSettings = new Map<string, WorkspaceSettingsRow>(); // workspaceId
  private readonly adoptedGroups = new Set<number>();
  private readonly credentials = new Map<string, CredentialRow>(); // id (P1)
  private readonly credentialBindings = new Map<string, CredentialBindingRow>(); // id (P1)
  private readonly credentialOwnerStanding = new Map<string, 'owner_blocked' | 'owner_deleted'>(); // userId
  readonly audit: AuditRow[] = [];
  private auditSeq = 0;
  private outboxSeq = 0;
  private readonly now: () => Date;

  constructor(seed: MemoryHubStoreSeed = {}, options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
    for (const user of seed.users ?? []) this.addUser(user);
    for (const workspace of seed.workspaces ?? []) this.addWorkspace(workspace);
  }

  // ---- synchronous seed helpers ------------------------------------------------

  addUser(seed: SeedUser): UserRow {
    const user = this.putUser({ id: seed.id, email: seed.email, name: seed.name, avatarUrl: seed.avatarUrl ?? null });
    this.putApiKey({ userId: user.id, kind: 'control', secret: seed.controlKey });
    return user;
  }

  addWorkspace(seed: SeedWorkspace): WorkspaceRow {
    const workspace = this.putWorkspace({ id: seed.id, name: seed.name, kind: seed.kind, iconKey: seed.iconKey ?? null });
    for (const member of seed.members) {
      this.putMember({
        workspaceId: workspace.id,
        userId: member.userId,
        role: member.role,
        gitlabAccessLevel: member.gitlabAccessLevel,
        displayName: member.displayName ?? this.users.get(member.userId)?.name ?? null,
      });
    }
    return workspace;
  }

  revokeKey(controlKey: string): void {
    const row = this.apiKeys.get(hashApiKey(controlKey));
    if (row) row.revokedAt = this.now().toISOString();
  }

  removeMember(userId: string, workspaceId: string): void {
    this.members.delete(`${workspaceId}:${userId}`);
  }

  private putUser(input: CreateUserInput): UserRow {
    const at = this.now().toISOString();
    const previous = this.users.get(input.id);
    const user: UserRow = {
      id: input.id,
      gitlabId: input.gitlabId ?? previous?.gitlabId ?? null,
      gitlabUsername: input.gitlabUsername === undefined ? (previous?.gitlabUsername ?? null) : input.gitlabUsername,
      email: input.email,
      name: input.name,
      avatarUrl: input.avatarUrl === undefined ? (previous?.avatarUrl ?? null) : input.avatarUrl,
      createdAt: previous?.createdAt ?? at,
      updatedAt: at,
    };
    this.users.set(user.id, user);
    return user;
  }

  private putApiKey(input: IssueApiKeyInput): { apiKey: ApiKeyRow; secret: string } {
    const secret = input.secret ?? mintApiKeySecret(input.kind);
    const keyHash = hashApiKey(secret);
    const existing = this.apiKeys.get(keyHash);
    if (existing) return { apiKey: existing, secret };
    const apiKey: ApiKeyRow = {
      id: apiKeyIdFromHash(keyHash),
      keyHash,
      userId: input.userId,
      kind: input.kind,
      deviceLabel: input.deviceLabel ?? null,
      createdAt: this.now().toISOString(),
      lastSeenAt: null,
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
    };
    this.apiKeys.set(keyHash, apiKey);
    return { apiKey, secret };
  }

  private putWorkspace(input: CreateWorkspaceInput): WorkspaceRow {
    const workspace: WorkspaceRow = {
      id: input.id,
      gitlabKind: input.kind,
      gitlabId: input.gitlabId ?? null,
      name: input.name,
      iconKey: input.iconKey ?? null,
      lifecycleState: input.lifecycleState ?? 'active',
      updatedAt: this.now().toISOString(),
    };
    this.workspaces.set(workspace.id, workspace);
    return workspace;
  }

  private patchWorkspace(id: string, patch: UpdateWorkspaceInput): WorkspaceRow | null {
    const row = this.workspaces.get(id);
    if (!row) return null;
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.iconKey !== undefined) row.iconKey = patch.iconKey;
    if (patch.lifecycleState !== undefined) row.lifecycleState = patch.lifecycleState;
    row.updatedAt = this.now().toISOString();
    return row;
  }

  private putMember(input: UpsertMemberInput): WorkspaceMemberRow {
    const at = this.now().toISOString();
    const key = `${input.workspaceId}:${input.userId}`;
    const previous = this.members.get(key);
    const row: WorkspaceMemberRow = {
      workspaceId: input.workspaceId,
      userId: input.userId,
      memberId: deriveMemberId(input.userId, input.workspaceId),
      role: input.role,
      gitlabAccessLevel: input.gitlabAccessLevel,
      displayName: input.displayName ?? previous?.displayName ?? null,
      avatarUrl: input.avatarUrl ?? previous?.avatarUrl ?? null,
      seenAt: at,
      updatedAt: at,
    };
    this.members.set(key, row);
    return row;
  }

  private pushOutbox(input: OutboxEventInput): OutboxRow {
    this.outboxSeq += 1;
    const row: OutboxRow = { ...input, id: this.outboxSeq, createdAt: this.now().toISOString(), publishedAt: null };
    this.outbox.push(row);
    return row;
  }

  private bumpDigestSync(workspaceId: string, face: SyncDigestFace): SyncDigestRow {
    const digest = { ...this.digestSync(workspaceId), [face]: newDigestToken() };
    this.digests.set(workspaceId, digest);
    return { ...digest };
  }

  private digestSync(workspaceId: string): SyncDigestRow {
    let digest = this.digests.get(workspaceId);
    if (!digest) {
      digest = freshSyncDigest(workspaceId);
      this.digests.set(workspaceId, digest);
    }
    return digest;
  }

  // ---- HubStore reads -----------------------------------------------------------

  async authenticate(
    bearerToken: string,
    now: Date = this.now(),
    options?: AuthenticateOptions,
  ): Promise<AuthenticatedPrincipal | null> {
    const token = bearerToken.trim();
    if (!token) return null;
    const apiKey = this.apiKeys.get(hashApiKey(token));
    if (!apiKey || apiKey.revokedAt) return null;
    if (apiKey.expiresAt && Date.parse(apiKey.expiresAt) <= now.getTime()) return null;
    const user = this.users.get(apiKey.userId);
    if (!user) return null;
    apiKey.lastSeenAt = now.toISOString();
    const slid = slideExpiry(now, options);
    if (slid && apiKey.expiresAt) apiKey.expiresAt = slid;
    return { user, apiKey: { ...apiKey } };
  }

  async listDirectory(userId: string): Promise<WorkspaceDirectoryItem[]> {
    const items: WorkspaceDirectoryItem[] = [];
    for (const member of this.members.values()) {
      if (member.userId !== userId) continue;
      const workspace = this.workspaces.get(member.workspaceId);
      if (!workspace) continue;
      items.push(toDirectoryItem(workspace, member));
    }
    return sortDirectory(items);
  }

  async listMemberships(userId: string): Promise<WorkspaceMemberRow[]> {
    return [...this.members.values()].filter((m) => m.userId === userId).map((m) => ({ ...m }));
  }

  async getMembership(userId: string, workspaceId: string): Promise<WorkspaceMemberRow | null> {
    const row = this.members.get(`${workspaceId}:${userId}`);
    return row ? { ...row } : null;
  }

  async getSyncDigest(workspaceId: string): Promise<SyncDigestRow> {
    return { ...this.digestSync(workspaceId) };
  }

  // ---- identity -------------------------------------------------------------------

  async createUser(input: CreateUserInput): Promise<UserRow> {
    if (this.users.has(input.id)) throw new Error(`user ${input.id} already exists`);
    return { ...this.putUser(input) };
  }

  async upsertUser(input: CreateUserInput): Promise<UserRow> {
    return { ...this.putUser(input) };
  }

  async getUser(id: string): Promise<UserRow | null> {
    const row = this.users.get(id);
    return row ? { ...row } : null;
  }

  async issueApiKey(input: IssueApiKeyInput): Promise<{ apiKey: ApiKeyRow; secret: string }> {
    const { apiKey, secret } = this.putApiKey(input);
    return { apiKey: { ...apiKey }, secret };
  }

  async revokeApiKey(secret: string, now: Date = this.now()): Promise<void> {
    const row = this.apiKeys.get(hashApiKey(secret));
    if (row && !row.revokedAt) row.revokedAt = now.toISOString();
  }

  async revokeAllUserKeys(userId: string, now: Date = this.now()): Promise<number> {
    let count = 0;
    for (const row of this.apiKeys.values()) {
      if (row.userId === userId && !row.revokedAt) {
        row.revokedAt = now.toISOString();
        count += 1;
      }
    }
    return count;
  }

  // ---- device flow + grants ------------------------------------------------------

  async createDeviceAuth(row: DeviceAuthRow): Promise<DeviceAuthRow> {
    this.deviceAuths.set(row.deviceCodeHash, { ...row });
    return { ...row };
  }

  async getDeviceAuth(deviceCodeHash: string): Promise<DeviceAuthRow | null> {
    const row = this.deviceAuths.get(deviceCodeHash);
    return row ? { ...row } : null;
  }

  async updateDeviceAuth(
    deviceCodeHash: string,
    patch: Partial<Pick<DeviceAuthRow, 'status' | 'userId' | 'intervalS' | 'lastPolledAt'>>,
  ): Promise<DeviceAuthRow | null> {
    const row = this.deviceAuths.get(deviceCodeHash);
    if (!row) return null;
    Object.assign(row, patch);
    return { ...row };
  }

  async putOAuthGrant(row: OAuthGrantRow): Promise<void> {
    this.grants.set(row.userId, { ...row });
  }

  async getOAuthGrant(userId: string): Promise<OAuthGrantRow | null> {
    const row = this.grants.get(userId);
    return row ? { ...row } : null;
  }

  async deleteOAuthGrant(userId: string): Promise<void> {
    this.grants.delete(userId);
  }

  // ---- workspaces -----------------------------------------------------------------

  async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRow> {
    if (this.workspaces.has(input.id)) throw new Error(`workspace ${input.id} already exists`);
    return { ...this.putWorkspace(input) };
  }

  async updateWorkspace(id: string, patch: UpdateWorkspaceInput): Promise<WorkspaceRow | null> {
    const row = this.patchWorkspace(id, patch);
    return row ? { ...row } : null;
  }

  async getWorkspace(id: string): Promise<WorkspaceRow | null> {
    const row = this.workspaces.get(id);
    return row ? { ...row } : null;
  }

  async upsertMember(input: UpsertMemberInput): Promise<WorkspaceMemberRow> {
    return { ...this.putMember(input) };
  }

  async listMembers(workspaceId: string): Promise<WorkspaceMemberRow[]> {
    return [...this.members.values()].filter((m) => m.workspaceId === workspaceId).map((m) => ({ ...m }));
  }

  async setMemberDisplayName(
    workspaceId: string,
    userId: string,
    displayName: string,
    effects: (previous: WorkspaceMemberRow, next: WorkspaceMemberRow) => SideEffects,
  ): Promise<WorkspaceMemberRow | null> {
    const row = this.members.get(`${workspaceId}:${userId}`);
    if (!row) return null;
    const previous = { ...row };
    row.displayName = displayName;
    row.updatedAt = this.now().toISOString();
    const next = { ...row };
    this.applyEffects(effects(previous, next));
    return next;
  }

  async bumpSyncDigest(workspaceId: string, face: SyncDigestFace): Promise<SyncDigestRow> {
    return this.bumpDigestSync(workspaceId, face);
  }

  // ---- outbox / audit -------------------------------------------------------------

  async applyBatch(batch: StoreBatch): Promise<{ outbox: OutboxRow[] }> {
    // Validate first so a failing batch leaves no partial state (the SQLite twin uses a transaction).
    for (const op of batch.workspaces ?? []) {
      if ('create' in op && this.workspaces.has(op.create.id)) throw new Error(`workspace ${op.create.id} already exists`);
    }
    for (const op of batch.workspaces ?? []) {
      if ('create' in op) this.putWorkspace(op.create);
      else this.patchWorkspace(op.update.id, op.update);
    }
    for (const member of batch.members ?? []) this.putMember(member);
    for (const { workspaceId, userId } of batch.memberDeletes ?? []) this.members.delete(`${workspaceId}:${userId}`);
    for (const bump of batch.digestBumps ?? []) this.bumpDigestSync(bump.workspaceId, bump.face);
    for (const entry of batch.audit ?? []) this.pushAudit(entry);
    const outbox = (batch.outbox ?? []).map((event) => ({ ...this.pushOutbox(event) }));
    return { outbox };
  }

  async listUnpublishedOutbox(limit = 500): Promise<OutboxRow[]> {
    return this.outbox.filter((row) => !row.publishedAt).slice(0, limit).map((row) => ({ ...row }));
  }

  async markOutboxPublished(ids: number[], now: Date = this.now()): Promise<void> {
    const set = new Set(ids);
    for (const row of this.outbox) if (set.has(row.id) && !row.publishedAt) row.publishedAt = now.toISOString();
  }

  async listAudit(workspaceId?: string): Promise<AuditRow[]> {
    return this.audit.filter((a) => workspaceId === undefined || a.workspaceId === workspaceId).map((a) => ({ ...a }));
  }

  async appendAudit(entry: AuditInput): Promise<void> {
    this.pushAudit(entry);
  }

  async queryAudit(query: AuditQuery): Promise<AuditRow[]> {
    const workspaces = new Set(query.visibility.kind === 'scoped' ? query.visibility.workspaceIds : []);
    const since = query.since ? Date.parse(query.since) : null;
    return this.audit
      .filter((row) => matchesAuditQuery(row, query, workspaces, since))
      .slice(0, query.limit)
      .map((row) => ({ ...row }));
  }

  private pushAudit(entry: AuditInput): void {
    this.auditSeq += 1;
    this.audit.push({ ...entry, id: this.auditSeq, at: this.now().toISOString() });
  }

  // ---- resources ------------------------------------------------------------------

  private resourceKey(workspaceId: string, resourceId: string): string {
    return `${workspaceId}\0${resourceId}`;
  }

  private applyEffects(effects: SideEffects): void {
    for (const bump of effects.digestBumps ?? []) this.bumpDigestSync(bump.workspaceId, bump.face);
    for (const entry of effects.audit ?? []) this.pushAudit(entry);
    for (const event of effects.outbox ?? []) this.pushOutbox(event);
  }

  async getResource(workspaceId: string, resourceId: string, options?: { includeDeleted?: boolean }): Promise<ResourceRow | null> {
    const row = this.resources.get(this.resourceKey(workspaceId, resourceId));
    if (!row) return null;
    if (row.deletedAt && !options?.includeDeleted) return null;
    return cloneResource(row);
  }

  async listResources(workspaceId: string): Promise<ResourceRow[]> {
    return [...this.resources.values()]
      .filter((r) => r.workspaceId === workspaceId && !r.deletedAt)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.resourceId < b.resourceId ? -1 : 1))
      .map(cloneResource);
  }

  async getResourceVersion(workspaceId: string, resourceId: string, version: number): Promise<ResourceVersionRow | null> {
    const row = this.versions.get(`${this.resourceKey(workspaceId, resourceId)}\0${version}`);
    return row ? cloneVersion(row) : null;
  }

  async getResourceVersionById(workspaceId: string, resourceId: string, versionId: string): Promise<ResourceVersionRow | null> {
    for (const row of this.versions.values()) {
      if (row.workspaceId === workspaceId && row.resourceId === resourceId && row.versionId === versionId) return cloneVersion(row);
    }
    return null;
  }

  async publishVersion(
    input: PublishVersionInput,
    options: PublishVersionOptions,
    effects: (result: { resource: ResourceRow; version: ResourceVersionRow; created: boolean; teamProjects: TeamProjectRow[] }) => SideEffects,
  ): Promise<PublishVersionResult> {
    const key = this.resourceKey(input.workspaceId, input.resourceId);
    const previous = this.resources.get(key);
    if (previous?.deletedAt) return { kind: 'not_found' };
    if (previous && previous.kind !== input.kind) return { kind: 'kind_conflict', storedKind: previous.kind };
    if (previous && !options.actorCanManageAll && previous.ownerMemberId !== input.actorMemberId) {
      return { kind: 'forbidden', ownerMemberId: previous.ownerMemberId };
    }
    const current = previous?.publishedVersion ?? 0;
    if (input.expectedVersion !== null && input.expectedVersion !== current) {
      return { kind: 'conflict', publishedVersion: current };
    }
    const at = this.now().toISOString();
    const version = current + 1;
    const versionRow: ResourceVersionRow = {
      workspaceId: input.workspaceId,
      resourceId: input.resourceId,
      version,
      versionId: versionIdFor(version, input.manifestDigest),
      manifest: input.manifest.map((e) => ({ ...e })),
      manifestDigest: input.manifestDigest,
      entryCount: input.manifest.length,
      createdByMemberId: input.actorMemberId,
      createdAt: at,
    };
    const resource: ResourceRow = {
      workspaceId: input.workspaceId,
      resourceId: input.resourceId,
      kind: input.kind,
      ownerMemberId: previous?.ownerMemberId ?? input.actorMemberId,
      metadata: input.metadata === undefined ? (previous?.metadata ?? null) : input.metadata,
      publishedVersion: version,
      publishedVersionId: versionRow.versionId,
      manifestDigest: input.manifestDigest,
      manifestEntryCount: input.manifest.length,
      createdAt: previous?.createdAt ?? at,
      updatedAt: at,
      deletedAt: null,
    };
    this.resources.set(key, resource);
    this.versions.set(`${key}\0${version}`, versionRow);
    const teamProjects = await this.listTeamProjectsByResource(input.workspaceId, input.resourceId);
    const result = { resource: cloneResource(resource), version: cloneVersion(versionRow), created: !previous, teamProjects };
    this.applyEffects(effects(result));
    return { kind: 'published', ...result };
  }

  async tombstoneResource(
    workspaceId: string,
    resourceId: string,
    actor: { memberId: string; canManageAll: boolean },
    effects: (resource: ResourceRow) => SideEffects,
  ): Promise<TombstoneResult> {
    const row = this.resources.get(this.resourceKey(workspaceId, resourceId));
    if (!row) return { kind: 'not_found' };
    if (row.deletedAt) return { kind: 'already_removed' };
    if (!actor.canManageAll && row.ownerMemberId !== actor.memberId) return { kind: 'forbidden', ownerMemberId: row.ownerMemberId };
    const at = this.now().toISOString();
    row.deletedAt = at;
    row.updatedAt = at;
    const snapshot = cloneResource(row);
    this.applyEffects(effects(snapshot));
    return { kind: 'removed', resource: snapshot };
  }

  // ---- team projects ---------------------------------------------------------------

  async getTeamProject(workspaceId: string, projectId: string): Promise<TeamProjectRow | null> {
    const row = this.teamProjects.get(`${workspaceId}\0${projectId}`);
    return row ? cloneTeamProject(row) : null;
  }

  async listTeamProjects(workspaceId: string): Promise<TeamProjectRow[]> {
    return [...this.teamProjects.values()]
      .filter((r) => r.workspaceId === workspaceId)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.projectId < b.projectId ? -1 : 1))
      .map(cloneTeamProject);
  }

  async listTeamProjectsByResource(workspaceId: string, resourceId: string): Promise<TeamProjectRow[]> {
    return (await this.listTeamProjects(workspaceId)).filter((r) => r.resourceId === resourceId);
  }

  async upsertTeamProject(
    input: UpsertTeamProjectInput,
    options: { actorCanManageAll: boolean },
    effects: (row: TeamProjectRow, created: boolean) => SideEffects,
  ): Promise<UpsertTeamProjectResult> {
    const key = `${input.workspaceId}\0${input.projectId}`;
    const previous = this.teamProjects.get(key);
    if (previous && !options.actorCanManageAll && previous.ownerMemberId !== input.actorMemberId) {
      return { kind: 'forbidden', ownerMemberId: previous.ownerMemberId };
    }
    const at = this.now().toISOString();
    const row: TeamProjectRow = {
      id: previous?.id ?? teamProjectRowId(input.workspaceId, input.projectId),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      resourceId: input.resourceId,
      ownerMemberId: previous?.ownerMemberId ?? input.actorMemberId,
      displayName: input.displayName === undefined ? (previous?.displayName ?? null) : input.displayName,
      syncState: input.syncState ?? previous?.syncState ?? 'synced',
      lastSyncedVersionId: input.lastSyncedVersionId === undefined ? (previous?.lastSyncedVersionId ?? null) : input.lastSyncedVersionId,
      metadata: input.metadata === undefined ? (previous?.metadata ?? null) : input.metadata,
      createdAt: previous?.createdAt ?? at,
      updatedAt: at,
    };
    this.teamProjects.set(key, row);
    const snapshot = cloneTeamProject(row);
    this.applyEffects(effects(snapshot, !previous));
    return { kind: 'upserted', row: snapshot, created: !previous };
  }

  async removeTeamProject(
    workspaceId: string,
    projectId: string,
    actor: { memberId: string; canManageAll: boolean },
    effects: (row: TeamProjectRow) => SideEffects,
  ): Promise<RemoveTeamProjectResult> {
    const key = `${workspaceId}\0${projectId}`;
    const row = this.teamProjects.get(key);
    if (!row) return { kind: 'not_found' };
    if (!actor.canManageAll && row.ownerMemberId !== actor.memberId) return { kind: 'forbidden', ownerMemberId: row.ownerMemberId };
    this.teamProjects.delete(key);
    const snapshot = cloneTeamProject(row);
    this.applyEffects(effects(snapshot));
    return { kind: 'removed', row: snapshot };
  }

  // ---- pull receipts ---------------------------------------------------------------

  async createPullReceipt(row: PullReceiptRow, effects?: SideEffects): Promise<void> {
    if (this.receipts.has(row.nonce)) throw new Error(`pull receipt ${row.nonce} already exists`);
    this.receipts.set(row.nonce, { ...row });
    if (effects) this.applyEffects(effects);
  }

  async getPullReceipt(nonce: string): Promise<PullReceiptRow | null> {
    const row = this.receipts.get(nonce);
    return row ? { ...row } : null;
  }

  async consumePullReceipt(nonce: string, now: Date = this.now()): Promise<boolean> {
    const row = this.receipts.get(nonce);
    if (!row || row.consumedAt) return false;
    row.consumedAt = now.toISOString();
    return true;
  }

  // ---- messages (F14f §5.2) ---------------------------------------------------------

  async createMessages(rows: CreateMessageInput[], options: { dedupeMs: number }, effects?: SideEffects): Promise<MessageRow[]> {
    const inserted: MessageRow[] = [];
    for (const row of rows) {
      if (row.messageKey) {
        const dup = [...this.messages.values()].some((m) => m.userId === row.userId && m.messageKey === row.messageKey && Math.abs(Date.parse(row.publishedAt) - Date.parse(m.publishedAt)) < options.dedupeMs);
        if (dup) continue;
      }
      const full: MessageRow = { ...row, payload: row.payload ? structuredClone(row.payload) : null, readAt: null };
      this.messages.set(full.id, full);
      inserted.push({ ...full });
    }
    if (inserted.length > 0 && effects) this.applyEffects(effects);
    return inserted;
  }

  async listMessages(userId: string, options: ListMessagesOptions = {}): Promise<MessageRow[]> {
    const filter = options.filter ?? 'all';
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const cmp = (a: MessageRow, b: MessageRow) => (a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    return [...this.messages.values()]
      .filter((m) => m.userId === userId)
      .filter((m) => filter === 'all' || (filter === 'unread' ? m.readAt === null : m.readAt !== null))
      .filter((m) => !options.before || m.publishedAt < options.before.publishedAt || (m.publishedAt === options.before.publishedAt && m.id < options.before.id))
      .sort(cmp)
      .slice(0, limit)
      .map((m) => ({ ...m }));
  }

  async countUnreadMessages(userId: string): Promise<number> {
    return [...this.messages.values()].filter((m) => m.userId === userId && m.readAt === null).length;
  }

  async markMessageRead(userId: string, id: string, at: string): Promise<MessageRow | null> {
    const row = this.messages.get(id);
    if (!row || row.userId !== userId) return null;
    if (row.readAt === null) row.readAt = at;
    return { ...row };
  }

  async markAllMessagesRead(userId: string, at: string): Promise<number> {
    let n = 0;
    for (const row of this.messages.values()) if (row.userId === userId && row.readAt === null) { row.readAt = at; n += 1; }
    return n;
  }

  // ---- comments ---------------------------------------------------------------------

  async pushComment(
    input: PushCommentInput,
    effects: (result: { row: CommentRow; created: boolean }) => SideEffects,
  ): Promise<PushCommentResult> {
    const projectKey = `${input.workspaceId}\0${input.projectId}`;
    const key = `${projectKey}\0${String(input.comment.id)}`;
    const previous = this.comments.get(key) ?? null;
    const latest = this.commentSeq.get(projectKey) ?? 0;
    const decision = decideCommentWrite(input, previous ? cloneComment(previous) : null, latest, this.now());
    if (decision.kind === 'keep_tombstone') return { kind: 'tombstoned', row: decision.row };
    this.comments.set(key, decision.row);
    this.commentSeq.set(projectKey, decision.row.seq);
    const snapshot = cloneComment(decision.row);
    this.applyEffects(effects({ row: snapshot, created: decision.created }));
    return { kind: 'stored', row: snapshot, created: decision.created };
  }

  async listCommentsSince(workspaceId: string, projectId: string, sinceSeq: number, filter: { ref?: string | null } = {}): Promise<CommentRow[]> {
    return [...this.comments.values()]
      .filter((c) => c.workspaceId === workspaceId && c.projectId === projectId && c.seq > sinceSeq)
      .filter((c) => filter.ref === undefined || (c.ref ?? null) === filter.ref)
      .sort((a, b) => a.seq - b.seq)
      .map(cloneComment);
  }

  async latestCommentSeq(workspaceId: string, projectId: string): Promise<number> {
    return this.commentSeq.get(`${workspaceId}\0${projectId}`) ?? 0;
  }

  async getComment(workspaceId: string, projectId: string, id: string): Promise<CommentRow | null> {
    const row = this.comments.get(`${workspaceId}\0${projectId}\0${id}`);
    return row ? cloneComment(row) : null;
  }

  // ---- browser login (F10b) --------------------------------------------------------------

  async createBrowserSession(row: CreateBrowserSessionInput): Promise<void> {
    if (this.browserSessions.has(row.codeHash)) throw new Error('browser session already exists');
    this.browserSessions.set(row.codeHash, { ...row, controlKeyId: null, runtimeKeyId: null, consumedAt: null, consumedResult: null });
  }

  async consumeBrowserSession(codeHash: string, now: Date): Promise<ConsumeBrowserSessionOutcome> {
    const row = this.browserSessions.get(codeHash);
    if (!row) return { kind: 'not_found' };
    const decision = decideBrowserSessionConsume(row, now);
    if (decision === 'already_consumed') return { kind: 'already_consumed' };
    // Both branches burn the row synchronously: there is no await between read and write.
    row.consumedAt = now.toISOString();
    if (decision === 'expired') {
      row.consumedResult = 'expired';
      return { kind: 'expired' };
    }
    return { kind: 'consumed', row: { ...row } };
  }

  async finishBrowserSession(codeHash: string, result: FinishBrowserSessionInput): Promise<void> {
    const row = this.browserSessions.get(codeHash);
    if (!row || !row.consumedAt) throw new Error('browser session was not consumed');
    if (result.kind === 'exchanged') {
      row.controlKeyId = result.controlKeyId;
      row.runtimeKeyId = result.runtimeKeyId;
    }
    row.consumedResult = result.kind;
    if (result.effects) this.applyEffects(result.effects);
  }

  async purgeBrowserSessions(olderThan: Date): Promise<number> {
    let count = 0;
    for (const [hash, row] of this.browserSessions) {
      // An exchanged row is the only record of the control<->runtime pair, and
      // sibling revocation (I9) reads it for as long as the keys live. Only
      // rows that never delivered keys are garbage.
      if (row.controlKeyId !== null) continue;
      if (Date.parse(row.expiresAt) < olderThan.getTime()) {
        this.browserSessions.delete(hash);
        count += 1;
      }
    }
    return count;
  }

  // ---- key self-service (F10b) ------------------------------------------------------------

  async listUserKeys(userId: string, now: Date): Promise<ApiKeyRow[]> {
    return [...this.apiKeys.values()]
      .filter((row) => row.userId === userId && isLiveApiKey(row, now))
      .sort(compareKeysNewestFirst)
      .map((row) => ({ ...row }));
  }

  async revokeApiKeyById(
    userId: string,
    keyId: string,
    now: Date,
    effects: (row: ApiKeyRow, sibling: boolean) => SideEffects,
  ): Promise<ApiKeyRow[]> {
    const byId = (id: string) => [...this.apiKeys.values()].find((row) => row.id === id);
    const target = byId(keyId);
    if (!target || target.userId !== userId || target.revokedAt) return [];
    const siblingIds = browserSessionSiblings([...this.browserSessions.values()], keyId);
    const at = now.toISOString();
    const revoked: ApiKeyRow[] = [];
    const pending: SideEffects[] = [];
    // Collect first, then apply: the memory twin of one SQLite transaction.
    for (const [id, sibling] of [[keyId, false] as const, ...siblingIds.map((id) => [id, true] as const)]) {
      const row = byId(id);
      if (!row || row.revokedAt) continue;
      row.revokedAt = at;
      const snapshot = { ...row };
      revoked.push(snapshot);
      pending.push(effects(snapshot, sibling));
    }
    for (const fx of pending) this.applyEffects(fx);
    return revoked;
  }

  // ---- user settings / secrets (F11a) -------------------------------------------------------
  // Each mutation edits the map and then applies its effects synchronously,
  // with no await in between: the memory twin of one SQLite transaction.

  private userSecretKey(userId: string, name: string): string {
    return `${userId}\0${name}`;
  }

  async listUserSecrets(userId: string): Promise<UserSecretMeta[]> {
    return [...this.userSecrets.values()]
      .filter((row) => row.userId === userId)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map(userSecretMeta);
  }

  async getUserSecrets(userId: string, names: readonly string[]): Promise<UserSecretRow[]> {
    const out: UserSecretRow[] = [];
    for (const name of [...new Set(names)].sort()) {
      const row = this.userSecrets.get(this.userSecretKey(userId, name));
      if (row) out.push({ ...row, valueEnc: Buffer.from(row.valueEnc) });
    }
    return out;
  }

  async putUserSecret(
    input: { userId: string; name: string; valueEnc: Buffer; keyId: string; tail: string },
    now: Date,
    effects: (meta: UserSecretMeta, created: boolean) => SideEffects,
  ): Promise<{ meta: UserSecretMeta; created: boolean }> {
    const key = this.userSecretKey(input.userId, input.name);
    const existing = this.userSecrets.get(key);
    const at = now.toISOString();
    const row: UserSecretRow = {
      userId: input.userId, name: input.name, valueEnc: Buffer.from(input.valueEnc), keyId: input.keyId, tail: input.tail,
      createdAt: existing?.createdAt ?? at, updatedAt: at,
    };
    this.userSecrets.set(key, row);
    const meta = userSecretMeta(row);
    this.applyEffects(effects(meta, !existing));
    return { meta, created: !existing };
  }

  async deleteUserSecret(userId: string, name: string, effects: (meta: UserSecretMeta) => SideEffects): Promise<UserSecretMeta | null> {
    const key = this.userSecretKey(userId, name);
    const row = this.userSecrets.get(key);
    if (!row) return null;
    this.userSecrets.delete(key);
    const meta = userSecretMeta(row);
    this.applyEffects(effects(meta));
    return meta;
  }

  async getUserSettings(userId: string): Promise<UserSettingsRow | null> {
    const row = this.userSettings.get(userId);
    return row ? { ...row } : null;
  }

  async putUserSettings(
    userId: string,
    settingsJson: string,
    expectedRevision: number,
    now: Date,
    effects: (row: UserSettingsRow) => SideEffects,
  ): Promise<PutUserSettingsOutcome> {
    const current = this.userSettings.get(userId);
    const live = current?.revision ?? 0;
    if (live !== expectedRevision) return { kind: 'conflict', revision: live };
    const row: UserSettingsRow = { userId, settingsJson, revision: expectedRevision + 1, updatedAt: now.toISOString() };
    this.userSettings.set(userId, row);
    this.applyEffects(effects({ ...row }));
    return { kind: 'ok', revision: row.revision, updatedAt: row.updatedAt };
  }

  // ---- user credential files (F15) --------------------------------------------------------

  private ucfKey(userId: string, agent: string, fileKey: string): string {
    return `${userId}\0${agent}\0${fileKey}`;
  }

  private ucfSorted(filter: (row: UserCredentialFileRow) => boolean): UserCredentialFileRow[] {
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return [...this.userCredentialFiles.values()].filter(filter)
      .sort((a, b) => cmp(a.userId, b.userId) || cmp(a.agent, b.agent) || cmp(a.fileKey, b.fileKey));
  }

  async listUserCredentialFiles(userId: string): Promise<UserCredentialFileMeta[]> {
    return this.ucfSorted((row) => row.userId === userId).map(userCredentialFileMeta);
  }

  async getUserCredentialFiles(userId: string, agent: string): Promise<UserCredentialFileRow[]> {
    return this.ucfSorted((row) => row.userId === userId && row.agent === agent).map((row) => ({ ...row, valueEnc: Buffer.from(row.valueEnc) }));
  }

  async putUserCredentialFile(
    input: PutUserCredentialFileInput,
    now: Date,
    expectedRevision: number | null,
    maxRows: number,
    effects: (meta: UserCredentialFileMeta, created: boolean) => SideEffects,
  ): Promise<PutUserCredentialFileOutcome> {
    const key = this.ucfKey(input.userId, input.agent, input.fileKey);
    const existing = this.userCredentialFiles.get(key);
    if (expectedRevision !== null) {
      if (!existing) return { kind: 'conflict', currentRevision: 0, fingerprint: '' };
      if (existing.revision !== expectedRevision) return { kind: 'conflict', currentRevision: existing.revision, fingerprint: existing.fingerprint };
    }
    if (!existing && this.ucfSorted((row) => row.userId === input.userId).length >= maxRows) return { kind: 'quota' };
    const at = now.toISOString();
    const row: UserCredentialFileRow = {
      userId: input.userId, agent: input.agent, fileKey: input.fileKey, method: input.method, valueEnc: Buffer.from(input.valueEnc),
      keyId: input.keyId, bytes: input.bytes, fingerprint: input.fingerprint, revision: existing ? existing.revision + 1 : 1,
      updatedBy: input.updatedBy, disabledReason: existing?.disabledReason ?? null, createdAt: existing?.createdAt ?? at, updatedAt: at,
    };
    this.userCredentialFiles.set(key, row);
    const meta = userCredentialFileMeta(row);
    this.applyEffects(effects(meta, !existing));
    return { kind: 'ok', meta, created: !existing };
  }

  async deleteUserCredentialFile(userId: string, agent: string, fileKey: string, effects: (meta: UserCredentialFileMeta) => SideEffects): Promise<UserCredentialFileMeta | null> {
    const key = this.ucfKey(userId, agent, fileKey);
    const row = this.userCredentialFiles.get(key);
    if (!row) return null;
    this.userCredentialFiles.delete(key);
    const meta = userCredentialFileMeta(row);
    this.applyEffects(effects(meta));
    return meta;
  }

  async setUserCredentialFileDisabled(userId: string, agent: string, fileKey: string, reason: UserCredentialFileMeta['disabledReason']): Promise<boolean> {
    const row = this.userCredentialFiles.get(this.ucfKey(userId, agent, fileKey));
    if (!row) return false;
    row.disabledReason = reason;
    return true;
  }

  async setUserCredentialFilesDisabledForUser(userId: string, reason: UserCredentialFileMeta['disabledReason']): Promise<UserCredentialFileMeta[]> {
    const changed: UserCredentialFileMeta[] = [];
    for (const row of this.ucfSorted((r) => r.userId === userId)) {
      if (row.disabledReason === reason) continue;
      row.disabledReason = reason;
      changed.push(userCredentialFileMeta(row));
    }
    return changed;
  }

  async listUserCredentialFilesByKeyId(keyId: string, after: { userId: string; agent: string; fileKey: string } | null, limit: number): Promise<UserCredentialFileRow[]> {
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const afterCmp = (row: UserCredentialFileRow, a: { userId: string; agent: string; fileKey: string }) =>
      cmp(row.userId, a.userId) || cmp(row.agent, a.agent) || cmp(row.fileKey, a.fileKey);
    return this.ucfSorted((row) => row.keyId === keyId && (after === null || afterCmp(row, after) > 0))
      .slice(0, limit)
      .map((row) => ({ ...row, valueEnc: Buffer.from(row.valueEnc) }));
  }

  async countUserCredentialFilesByKeyId(): Promise<Array<{ keyId: string; count: number }>> {
    const counts = new Map<string, number>();
    for (const row of this.userCredentialFiles.values()) counts.set(row.keyId, (counts.get(row.keyId) ?? 0) + 1);
    return [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([keyId, count]) => ({ keyId, count }));
  }

  async replaceUserCredentialFileEnvelope(input: {
    userId: string; agent: string; fileKey: string; expectedKeyId: string; expectedValueEnc: Buffer; valueEnc: Buffer; keyId: string;
  }): Promise<'replaced' | 'changed' | 'missing'> {
    const row = this.userCredentialFiles.get(this.ucfKey(input.userId, input.agent, input.fileKey));
    if (!row) return 'missing';
    if (row.keyId !== input.expectedKeyId || !row.valueEnc.equals(input.expectedValueEnc)) return 'changed';
    row.valueEnc = Buffer.from(input.valueEnc);
    row.keyId = input.keyId;
    return 'replaced';
  }

  // ---- workspace settings (F14b) ----------------------------------------------------------

  async listAdoptedGroupIds(): Promise<number[]> {
    return [...this.adoptedGroups].sort((a, b) => a - b);
  }

  async adoptGroup(gitlabGroupId: number, _userId: string): Promise<void> {
    this.adoptedGroups.add(gitlabGroupId);
  }

  async getWorkspaceSettings(workspaceId: string): Promise<WorkspaceSettingsRow | null> {
    const row = this.workspaceSettings.get(workspaceId);
    return row ? { ...row } : null;
  }

  async putWorkspaceSettings(
    input: PutWorkspaceSettingsInput,
    expectedRevision: number,
    now: Date,
    effects: (row: WorkspaceSettingsRow, previous: WorkspaceSettingsRow | null) => SideEffects,
  ): Promise<PutWorkspaceSettingsOutcome> {
    const current = this.workspaceSettings.get(input.workspaceId) ?? null;
    const live = current?.revision ?? 0;
    if (live !== expectedRevision) return { kind: 'conflict', revision: live };
    const row: WorkspaceSettingsRow = { ...input, revision: expectedRevision + 1, updatedAt: now.toISOString() };
    this.workspaceSettings.set(input.workspaceId, row);
    this.applyEffects(effects({ ...row }, current ? { ...current } : null));
    return { kind: 'ok', row: { ...row } };
  }

  // ---- secret rewrap (F13d) --------------------------------------------------------------

  async countUserSecretsByKeyId(): Promise<Array<{ keyId: string; count: number }>> {
    const counts = new Map<string, number>();
    for (const row of this.userSecrets.values()) counts.set(row.keyId, (counts.get(row.keyId) ?? 0) + 1);
    return [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([keyId, count]) => ({ keyId, count }));
  }

  async listUserSecretsByKeyId(keyId: string, after: { userId: string; name: string } | null, limit: number): Promise<UserSecretRow[]> {
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return [...this.userSecrets.values()]
      .filter((row) => row.keyId === keyId)
      .filter((row) => after === null || cmp(row.userId, after.userId) > 0 || (row.userId === after.userId && cmp(row.name, after.name) > 0))
      .sort((a, b) => cmp(a.userId, b.userId) || cmp(a.name, b.name))
      .slice(0, limit)
      .map((row) => ({ ...row, valueEnc: Buffer.from(row.valueEnc) }));
  }

  async replaceUserSecretEnvelope(input: {
    userId: string; name: string; expectedKeyId: string; expectedValueEnc: Buffer; valueEnc: Buffer; keyId: string;
  }): Promise<'replaced' | 'changed' | 'missing'> {
    const row = this.userSecrets.get(this.userSecretKey(input.userId, input.name));
    if (!row) return 'missing';
    if (row.keyId !== input.expectedKeyId || !row.valueEnc.equals(input.expectedValueEnc)) return 'changed';
    row.valueEnc = Buffer.from(input.valueEnc);
    row.keyId = input.keyId;
    return 'replaced';
  }

  async countOAuthGrantsByKeyId(): Promise<Array<{ keyId: string | null; count: number }>> {
    const counts = new Map<string | null, number>();
    for (const row of this.grants.values()) counts.set(row.keyId, (counts.get(row.keyId) ?? 0) + 1);
    return [...counts.entries()]
      .sort(([a], [b]) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1))
      .map(([keyId, count]) => ({ keyId, count }));
  }

  // ---- credential scopes (P1) --------------------------------------------------------------

  async listCredentialOwnerIds(): Promise<string[]> {
    const owners = new Set([...this.credentials.values()].map((row) => row.ownerUserId));
    for (const row of this.credentialBindings.values()) {
      const legacyOwner = /^legacy:(?:secret|file):([^:]+):/.exec(row.credentialId)?.[1];
      if (legacyOwner) owners.add(legacyOwner);
    }
    return [...owners].sort();
  }

  async getCredentialOwnerStanding(userId: string): Promise<'owner_blocked' | 'owner_deleted' | null> {
    return this.credentialOwnerStanding.get(userId) ?? null;
  }

  async setCredentialOwnerStanding(userId: string, reason: 'owner_blocked' | 'owner_deleted' | null): Promise<void> {
    if (reason) this.credentialOwnerStanding.set(userId, reason);
    else this.credentialOwnerStanding.delete(userId);
  }

  async listCredentials(ownerUserId: string): Promise<CredentialMeta[]> {
    return [...this.credentials.values()]
      .filter((row) => row.ownerUserId === ownerUserId)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1))
      .map(credentialMeta);
  }

  async getCredential(id: string): Promise<CredentialRow | null> {
    const row = this.credentials.get(id);
    return row ? { ...row, agents: [...row.agents], valueEnc: Buffer.from(row.valueEnc) } : null;
  }

  async insertCredential(input: InsertCredentialInput, now: Date, effects: (meta: CredentialMeta) => SideEffects): Promise<CredentialMeta> {
    if (this.credentials.has(input.id)) throw new Error('credential id collision');
    const at = now.toISOString();
    const row: CredentialRow = {
      ...input, agents: [...input.agents], valueEnc: Buffer.from(input.valueEnc), revision: 1, status: 'active', disabledReason: null,
      verificationJson: null, createdAt: at, updatedAt: at,
    };
    this.credentials.set(row.id, row);
    const meta = credentialMeta(row);
    this.applyEffects(effects(meta));
    return meta;
  }

  async updateCredential(id: string, ownerUserId: string, patch: UpdateCredentialPatch, now: Date, effects: (meta: CredentialMeta, previous: CredentialMeta) => SideEffects): Promise<UpdateCredentialOutcome> {
    const row = this.credentials.get(id);
    if (!row || row.ownerUserId !== ownerUserId) return { kind: 'not_found' };
    if (patch.expectedRevision !== undefined && row.revision !== patch.expectedRevision) return { kind: 'conflict', currentRevision: row.revision };
    const previous = credentialMeta(row);
    const next: CredentialRow = { ...row, agents: [...row.agents] };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.agents !== undefined) next.agents = [...patch.agents];
    if (patch.settingsJson !== undefined) next.settingsJson = patch.settingsJson;
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.disabledReason !== undefined) next.disabledReason = patch.disabledReason;
    if (patch.verificationJson !== undefined) next.verificationJson = patch.verificationJson;
    if (patch.secret) {
      next.valueEnc = Buffer.from(patch.secret.valueEnc);
      next.keyId = patch.secret.keyId;
      next.tail = patch.secret.tail;
      next.fingerprint = patch.secret.fingerprint;
      next.revision = row.revision + 1;
    }
    next.updatedAt = now.toISOString();
    this.credentials.set(id, next);
    const meta = credentialMeta(next);
    this.applyEffects(effects(meta, previous));
    return { kind: 'ok', meta, previous };
  }

  async deleteCredential(id: string, ownerUserId: string, effects: (meta: CredentialMeta, bindings: CredentialBindingRow[]) => SideEffects): Promise<{ meta: CredentialMeta; bindings: CredentialBindingRow[] } | null> {
    const row = this.credentials.get(id);
    if (!row || row.ownerUserId !== ownerUserId) return null;
    const bindings = [...this.credentialBindings.values()].filter((b) => b.credentialId === id).map((b) => ({ ...b }));
    for (const binding of bindings) this.credentialBindings.delete(binding.id);
    this.credentials.delete(id);
    const meta = credentialMeta(row);
    this.applyEffects(effects(meta, bindings));
    return { meta, bindings };
  }

  async listCredentialBindings(scopeKind: CredentialScopeKindRow, scopeRef: string, runner?: string): Promise<CredentialBindingRow[]> {
    return sortBindings([...this.credentialBindings.values()]
      .filter((b) => b.scopeKind === scopeKind && b.scopeRef === scopeRef && (runner === undefined || b.runner === runner)))
      .map((b) => ({ ...b }));
  }

  async listCredentialBindingsByCredential(credentialId: string): Promise<CredentialBindingRow[]> {
    return sortBindings([...this.credentialBindings.values()].filter((b) => b.credentialId === credentialId)).map((b) => ({ ...b }));
  }

  async getCredentialBinding(id: string): Promise<CredentialBindingRow | null> {
    const row = this.credentialBindings.get(id);
    return row ? { ...row } : null;
  }

  async putCredentialBinding(input: PutCredentialBindingInput, now: Date, effects: (row: CredentialBindingRow, created: boolean) => SideEffects): Promise<{ row: CredentialBindingRow; created: boolean }> {
    const siblings = [...this.credentialBindings.values()].filter((b) => b.scopeKind === input.scopeKind && b.scopeRef === input.scopeRef && b.runner === input.runner);
    const existing = siblings.find((b) => b.credentialId === input.credentialId);
    const top = siblings.reduce((min, b) => Math.min(min, b.position), 0);
    const row: CredentialBindingRow = existing
      ? { ...existing, workspaceId: input.workspaceId, modelMappingJson: input.modelMappingJson, position: siblings.length === 1 ? existing.position : top - 1 }
      : { ...input, position: top - 1, createdAt: now.toISOString() };
    this.credentialBindings.set(row.id, row);
    this.applyEffects(effects({ ...row }, !existing));
    return { row: { ...row }, created: !existing };
  }

  async setCredentialBindingModelMapping(id: string, modelMappingJson: string | null, effects: (row: CredentialBindingRow) => SideEffects): Promise<CredentialBindingRow | null> {
    const row = this.credentialBindings.get(id);
    if (!row) return null;
    const next = { ...row, modelMappingJson };
    this.credentialBindings.set(id, next);
    this.applyEffects(effects({ ...next }));
    return { ...next };
  }

  async deleteCredentialBinding(id: string, effects: (row: CredentialBindingRow) => SideEffects): Promise<CredentialBindingRow | null> {
    const row = this.credentialBindings.get(id);
    if (!row) return null;
    this.credentialBindings.delete(id);
    this.applyEffects(effects({ ...row }));
    return { ...row };
  }

  async listGitLabReadLeases(userId: string, beforeId: number | null, limit: number): Promise<AuditRow[]> {
    return this.audit
      .filter((row) => row.actorUserId === userId && row.action === 'secret_read' && row.details?.operation === 'read' && (beforeId === null || row.id < beforeId))
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async listAuditByTarget(target: string, actionPrefix: string, limit: number): Promise<AuditRow[]> {
    return this.audit
      .filter((row) => row.target === target && row.action.startsWith(actionPrefix))
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async close(): Promise<void> {
    // nothing to release
  }
}

/** Metadata projection: an explicit pick so `valueEnc` can never leak by spread. */
function userCredentialFileMeta(row: UserCredentialFileRow): UserCredentialFileMeta {
  const { valueEnc: _valueEnc, ...meta } = row;
  return { ...meta };
}

function userSecretMeta(row: UserSecretRow): UserSecretMeta {
  return { userId: row.userId, name: row.name, tail: row.tail, keyId: row.keyId, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

/**
 * Shared consume gate for browser sessions so memory and SQLite agree: a row
 * that was already touched (for any reason) reads `already_consumed`; an
 * untouched row past `expiresAt` (inclusive) reads `expired`.
 */
export function decideBrowserSessionConsume(row: Pick<BrowserSessionRow, 'consumedAt' | 'expiresAt'>, now: Date): 'ok' | 'already_consumed' | 'expired' {
  if (row.consumedAt) return 'already_consumed';
  if (Date.parse(row.expiresAt) <= now.getTime()) return 'expired';
  return 'ok';
}

/** Live = not revoked and (no expiry or expiry strictly in the future). Mirrors `authenticate`. */
export function isLiveApiKey(row: Pick<ApiKeyRow, 'revokedAt' | 'expiresAt'>, now: Date): boolean {
  if (row.revokedAt) return false;
  return !row.expiresAt || Date.parse(row.expiresAt) > now.getTime();
}

/** Newest first by `createdAt`, then by id for a stable order on equal timestamps. */
export function compareKeysNewestFirst(a: ApiKeyRow, b: ApiKeyRow): number {
  const byTime = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  return byTime !== 0 ? byTime : (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** Other key ids paired with `keyId` through browser_sessions (the recorded, not inferred, linkage). */
export function browserSessionSiblings(rows: Iterable<Pick<BrowserSessionRow, 'controlKeyId' | 'runtimeKeyId'>>, keyId: string): string[] {
  const out = new Set<string>();
  for (const row of rows) {
    if (row.controlKeyId === keyId && row.runtimeKeyId) out.add(row.runtimeKeyId);
    if (row.runtimeKeyId === keyId && row.controlKeyId) out.add(row.controlKeyId);
  }
  out.delete(keyId);
  return [...out];
}

/** Visibility + filter predicate shared with the SQLite twin's WHERE clause. */
export function matchesAuditQuery(row: AuditRow, query: AuditQuery, workspaces: Set<string>, sinceMs: number | null): boolean {
  if (query.afterId != null && row.id <= query.afterId) return false;
  if (sinceMs !== null && Date.parse(row.at) < sinceMs) return false;
  if (query.until && Date.parse(row.at) >= Date.parse(query.until)) return false;
  if (query.actorUserId && row.actorUserId !== query.actorUserId) return false;
  const actions = auditQueryActions(query);
  if (actions && !actions.includes(row.action)) return false;
  if (query.daemonInstanceId && row.details?.daemonInstanceId !== query.daemonInstanceId) return false;
  if (query.runId && row.details?.runId !== query.runId) return false;
  if (query.visibility.kind === 'all') return true;
  const visible = (row.workspaceId != null && workspaces.has(row.workspaceId)) || row.actorUserId === query.visibility.ownActorUserId;
  return visible;
}

/** Deterministic catalog row id so re-creating a removed entry yields the same id. */
export function teamProjectRowId(workspaceId: string, projectId: string): string {
  return `tp_${createHash('sha256').update(`${workspaceId}:${projectId}`).digest('hex').slice(0, 24)}`;
}

function cloneResource(row: ResourceRow): ResourceRow {
  return { ...row, metadata: row.metadata ? structuredClone(row.metadata) : null };
}

function cloneVersion(row: ResourceVersionRow): ResourceVersionRow {
  return { ...row, manifest: row.manifest.map((e) => ({ ...e })) };
}

function cloneTeamProject(row: TeamProjectRow): TeamProjectRow {
  return { ...row, metadata: row.metadata ? structuredClone(row.metadata) : null };
}

function cloneComment(row: CommentRow): CommentRow {
  return { ...row, body: structuredClone(row.body) };
}

function credentialMeta(row: CredentialRow): CredentialMeta {
  const { valueEnc: _valueEnc, ...meta } = row;
  return { ...meta, agents: [...row.agents] };
}

function sortBindings(rows: CredentialBindingRow[]): CredentialBindingRow[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return rows.sort((a, b) => cmp(a.runner, b.runner) || a.position - b.position || cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id));
}
