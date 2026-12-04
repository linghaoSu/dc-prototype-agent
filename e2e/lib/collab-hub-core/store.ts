// In-memory hub state.
//
// `HubStore` is the persistence seam a real self-hosted hub can implement on
// top of Postgres/Redis; `InMemoryHubStore` is the reference implementation the
// fake hub and the conformance suite run against. Command and HTTP handlers only
// talk to the interface, never to the maps below.

import { createHash, randomBytes } from 'node:crypto';

import type {
  AddedWorkspace,
  ClientIdentity,
  CommentRecord,
  HubEvent,
  HubMemberRole,
  PresenceEntry,
  ResourceRecord,
  SyncDigest,
  TeamProjectRecord,
  FakeCredentialFileRow,
} from './types.ts';

export const DEFAULT_PRESENCE_TTL_MS = 30_000;
export const AUTH_CODE_TTL_MS = 300_000;

export function hashAuthCode(code: string): string {
  return createHash('sha256').update(code, 'ascii').digest('hex');
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export type PendingAuthCode = {
  challenge: string;
  memberId: string;
  redirectUri: string;
  expiresAt: number;
  consumedAt: number | null;
};

export type IssuedKeyPair = { controlKey: string; runtimeKey: string };

/** Wire-shaped key row for `GET /api/v1/me/keys` (mirrors `toKeyWire` in tools/od-hub). */
export type ApiKeyMeta = {
  id: string;
  kind: 'control' | 'runtime';
  deviceLabel: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  expiresAt: string | null;
  /** The raw key, kept store-side only so `current` can be derived from the bearer. */
  key: string;
};

/** F11ab per-user settings document as the fake hub stores it (non-secret). */
export type UserSettingsDoc = {
  schemaVersion: 1;
  agentEnv: Record<string, Record<string, string>>;
  agentModels: Record<string, Record<string, unknown>>;
  byokProfiles: Array<Record<string, unknown>>;
  defaultAgentId?: string;
  defaultByokProfileId?: string;
  /** F13a: `{ [providerId]: { baseUrl?, model? } }` — the real hub's shape. */
  mediaProviders?: Record<string, { baseUrl?: string; model?: string }>;
};

export const DEFAULT_USER_SETTINGS: UserSettingsDoc = { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] };

export type HubStore = {
  // --- identity / membership ------------------------------------------------
  identityForControlKey(controlKey: string): ClientIdentity | null;
  /** Mint an `odc_`/`odr_` pair for `memberId`; the control key becomes a live identity. */
  issueKeyPair(memberId: string): IssuedKeyPair;
  /** Revoke a control or runtime key. Returns whether anything changed. */
  revokeKey(key: string): boolean;
  isRuntimeKey(key: string): boolean;
  /** F11c: the member an issued odr_ runtime key belongs to (with its role), else null. */
  identityForRuntimeKey(runtimeKey: string): ClientIdentity | null;
  /** All key pairs issued through `issueKeyPair`, newest last. */
  issuedKeyPairs(): readonly (IssuedKeyPair & { memberId: string })[];
  // --- F11ab user settings / secrets ------------------------------------------
  /** memberId → (secret name → value). Values never leave via any log. */
  readonly userSecrets: Map<string, Map<string, string>>;
  /** F15: memberId → `agent/fileKey` → row. */
  readonly userCredentialFiles: Map<string, Map<string, FakeCredentialFileRow>>;
  /** F15: members whose NEXT odr_ write-back answers 409 login_file_conflict (one-shot). */
  readonly loginFileConflictNext: Set<string>;
  readonly userSettings: Map<string, UserSettingsDoc>;
  /** memberId → CAS revision of `userSettings` (0 = never written). */
  readonly userSettingsRevision: Map<string, number>;
  /** memberId → `updatedAt` ISO of the last settings write. */
  readonly userSettingsUpdatedAt: Map<string, string>;
  /** F10b/F12b `/me/keys` self-service: live key rows a member owns (control + runtime kinds). */
  listUserKeys(memberId: string): readonly ApiKeyMeta[];
  /** Revoke one own key row by id (and its paired sibling). Returns whether anything changed. */
  revokeOwnKey(memberId: string, keyId: string): boolean;
  /** When true, `POST /api/v1/me/secrets/reveal` answers 503. */
  secretsUnavailable: boolean;
  /** Browser-login authorization codes keyed by sha256(code). */
  readonly pendingCodes: Map<string, PendingAuthCode>;
  /** When true, `GET /api/v1/me` answers 503 (hub cannot reach its identity source). */
  gitlabUnavailable: boolean;
  /** All accounts known to this hub (the roster of `options.clients`). */
  members(): readonly ClientIdentity[];
  hasMember(memberId: string): boolean;
  roleOf(memberId: string): HubMemberRole;
  setRole(memberId: string, role: HubMemberRole): void;
  isRemoved(memberId: string): boolean;
  markRemoved(memberId: string): void;

  // --- account-level workspace directory -----------------------------------
  addedWorkspaces(memberId: string): readonly AddedWorkspace[];
  addWorkspace(memberId: string, workspace: AddedWorkspace): void;

  // --- team projects ---------------------------------------------------------
  getProject(projectId: string): TeamProjectRecord | undefined;
  listProjects(workspaceId: string): TeamProjectRecord[];
  putProject(record: TeamProjectRecord): void;
  deleteProject(projectId: string): boolean;

  // --- resources -------------------------------------------------------------
  getResource(workspaceId: string, resourceId: string): ResourceRecord | undefined;
  listResources(workspaceId: string): ResourceRecord[];
  putResource(record: ResourceRecord): void;
  deleteResource(workspaceId: string, resourceId: string): ResourceRecord | undefined;

  // --- comments --------------------------------------------------------------
  comments(projectId: string): CommentRecord[];
  /** Upsert by `id`, assigning `seq = latest + 1`. Returns the assigned seq. */
  pushComment(projectId: string, comment: Record<string, unknown>): number;

  // --- presence --------------------------------------------------------------
  /** Live roster for a project after sweeping expired leases. */
  presence(projectId: string, now?: number): Map<string, PresenceEntry>;
  /**
   * Whether the most recent `presence(projectId, now)` sweep evicted at least
   * one lease. Consumed once: the flag resets on the next sweep.
   */
  sweptPresence(projectId: string, now?: number): boolean;
  setPresence(projectId: string, clientId: string, entry: PresenceEntry): void;
  deletePresence(projectId: string, clientId: string): boolean;
  /** Remove every lease held by `memberId` across all projects. */
  evictMemberPresence(memberId: string): string[];

  // --- sync digest -----------------------------------------------------------
  /**
   * Advance the digest tokens implied by an emitted workspace event. The hub
   * calls this from its single emit path so control-plane mutations
   * (`removeMember`, resource writes, ...) and command-side mutations move
   * tokens through one rule instead of each mutation bumping its own counter.
   */
  noteEvent(event: HubEvent): void;
  syncDigest(workspaceId: string): SyncDigest;
};

type DigestCounters = { catalog: number; members: number; context: number };

export type InMemoryHubStoreOptions = {
  workspaceId: string;
  clients: readonly ClientIdentity[];
  presenceTtlMs?: number;
  now?: () => number;
};

export class InMemoryHubStore implements HubStore {
  private readonly identities: Map<string, ClientIdentity>;
  private readonly clients: readonly ClientIdentity[];
  private readonly memberRoles: Map<string, HubMemberRole>;
  private readonly removedMembers = new Set<string>();
  private readonly added = new Map<string, Map<string, AddedWorkspace>>();
  private readonly projects = new Map<string, TeamProjectRecord>();
  private readonly resources = new Map<string, ResourceRecord>();
  private readonly commentsByProject = new Map<string, CommentRecord[]>();
  private readonly presenceByProject = new Map<string, Map<string, PresenceEntry>>();
  private readonly presenceSwept = new Set<string>();
  private readonly presenceTtlMs: number;
  private readonly now: () => number;
  private readonly issued: Array<IssuedKeyPair & { memberId: string }> = [];
  private readonly runtimeKeys = new Set<string>();
  private readonly runtimeKeyOwners = new Map<string, string>();
  readonly pendingCodes = new Map<string, PendingAuthCode>();
  gitlabUnavailable = false;
  readonly userSecrets = new Map<string, Map<string, string>>();
  readonly userCredentialFiles = new Map<string, Map<string, FakeCredentialFileRow>>();
  readonly loginFileConflictNext = new Set<string>();
  readonly userSettings = new Map<string, UserSettingsDoc>();
  readonly userSettingsRevision = new Map<string, number>();
  readonly userSettingsUpdatedAt = new Map<string, string>();
  private readonly keyRows: ApiKeyMeta[] = [];
  private readonly keyOwners = new Map<string, string>();
  secretsUnavailable = false;
  // Digest counters, advanced by `noteEvent`. Tokens are opaque
  // `${eventCount}:${structuralCount}` strings; the daemon only compares them
  // for equality.
  private readonly digestCounters = new Map<string, DigestCounters>();

  constructor(options: InMemoryHubStoreOptions) {
    this.clients = options.clients;
    this.identities = new Map(options.clients.map((client) => [client.controlKey, client]));
    this.memberRoles = new Map(options.clients.map((client) => [client.memberId, client.role]));
    this.presenceTtlMs = options.presenceTtlMs ?? DEFAULT_PRESENCE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  identityForControlKey(controlKey: string): ClientIdentity | null {
    const identity = this.identities.get(controlKey);
    if (!identity) return null;
    return { ...identity, role: this.roleOf(identity.memberId) };
  }

  issueKeyPair(memberId: string): IssuedKeyPair {
    const base = this.clients.find((client) => client.memberId === memberId);
    if (!base) throw new Error(`unknown fake collaboration member: ${memberId}`);
    const controlKey = `odc_e2e_${randomBytes(24).toString('base64url')}`;
    const runtimeKey = `odr_e2e_${randomBytes(24).toString('base64url')}`;
    this.identities.set(controlKey, { ...base, controlKey, runtimeKey });
    this.runtimeKeys.add(runtimeKey);
    this.runtimeKeyOwners.set(runtimeKey, memberId);
    this.issued.push({ controlKey, runtimeKey, memberId });
    const createdAt = new Date(this.now()).toISOString();
    const suffix = randomBytes(8).toString('hex');
    this.keyRows.push(
      { id: `key_${suffix}`, kind: 'control', deviceLabel: 'e2e browser', createdAt, lastSeenAt: createdAt, expiresAt: null, key: controlKey },
      { id: `key_${randomBytes(8).toString('hex')}`, kind: 'runtime', deviceLabel: 'e2e browser', createdAt, lastSeenAt: null, expiresAt: null, key: runtimeKey },
    );
    this.keyOwners.set(controlKey, memberId);
    this.keyOwners.set(runtimeKey, memberId);
    return { controlKey, runtimeKey };
  }

  revokeKey(key: string): boolean {
    const rowIndex = this.keyRows.findIndex((row) => row.key === key);
    if (rowIndex !== -1) this.keyRows.splice(rowIndex, 1);
    if (this.identities.delete(key)) return true;
    this.runtimeKeyOwners.delete(key);
    return this.runtimeKeys.delete(key);
  }

  listUserKeys(memberId: string): readonly ApiKeyMeta[] {
    return this.keyRows.filter((row) => this.keyOwners.get(row.key) === memberId);
  }

  revokeOwnKey(memberId: string, keyId: string): boolean {
    const row = this.keyRows.find((candidate) => candidate.id === keyId);
    if (!row || this.keyOwners.get(row.key) !== memberId) return false;
    // A pair issued together dies together (the real hub revokes the browser-session sibling).
    const pair = this.issued.find((issued) => issued.controlKey === row.key || issued.runtimeKey === row.key);
    this.revokeKey(row.key);
    if (pair) {
      this.revokeKey(pair.controlKey);
      this.revokeKey(pair.runtimeKey);
    }
    return true;
  }

  isRuntimeKey(key: string): boolean {
    return this.runtimeKeys.has(key);
  }

  identityForRuntimeKey(runtimeKey: string): ClientIdentity | null {
    const memberId = this.runtimeKeyOwners.get(runtimeKey);
    if (!memberId) return null;
    const base = this.clients.find((client) => client.memberId === memberId);
    if (!base) return null;
    return { ...base, runtimeKey, role: this.roleOf(memberId) };
  }

  issuedKeyPairs(): readonly (IssuedKeyPair & { memberId: string })[] {
    return this.issued;
  }

  members(): readonly ClientIdentity[] {
    return this.clients;
  }

  hasMember(memberId: string): boolean {
    return this.memberRoles.has(memberId);
  }

  roleOf(memberId: string): HubMemberRole {
    return this.memberRoles.get(memberId)
      ?? this.clients.find((client) => client.memberId === memberId)?.role
      ?? 'member';
  }

  setRole(memberId: string, role: HubMemberRole): void {
    this.memberRoles.set(memberId, role);
  }

  isRemoved(memberId: string): boolean {
    return this.removedMembers.has(memberId);
  }

  markRemoved(memberId: string): void {
    this.removedMembers.add(memberId);
  }

  addedWorkspaces(memberId: string): readonly AddedWorkspace[] {
    return [...(this.added.get(memberId)?.values() ?? [])];
  }

  addWorkspace(memberId: string, workspace: AddedWorkspace): void {
    const memberships = this.added.get(memberId) ?? new Map<string, AddedWorkspace>();
    memberships.set(workspace.workspaceId, workspace);
    this.added.set(memberId, memberships);
  }

  getProject(projectId: string): TeamProjectRecord | undefined {
    return this.projects.get(projectId);
  }

  listProjects(workspaceId: string): TeamProjectRecord[] {
    return [...this.projects.values()].filter((project) => project.workspaceId === workspaceId);
  }

  putProject(record: TeamProjectRecord): void {
    this.projects.set(record.projectId, record);
  }

  deleteProject(projectId: string): boolean {
    return this.projects.delete(projectId);
  }

  getResource(workspaceId: string, resourceId: string): ResourceRecord | undefined {
    return this.resources.get(resourceKey(workspaceId, resourceId));
  }

  listResources(workspaceId: string): ResourceRecord[] {
    return [...this.resources.values()].filter((resource) => resource.workspaceId === workspaceId);
  }

  putResource(record: ResourceRecord): void {
    this.resources.set(resourceKey(record.workspaceId, record.resourceId), record);
  }

  deleteResource(workspaceId: string, resourceId: string): ResourceRecord | undefined {
    const key = resourceKey(workspaceId, resourceId);
    const previous = this.resources.get(key);
    this.resources.delete(key);
    return previous;
  }

  comments(projectId: string): CommentRecord[] {
    return this.commentsByProject.get(projectId) ?? [];
  }

  pushComment(projectId: string, comment: Record<string, unknown>): number {
    const list = this.commentsByProject.get(projectId) ?? [];
    const seq = latestSeq(list) + 1;
    const next: CommentRecord = { ...comment, projectId, seq };
    const existingIndex = list.findIndex((entry) => entry.id === next.id);
    if (existingIndex >= 0) list[existingIndex] = next;
    else list.push(next);
    this.commentsByProject.set(projectId, list);
    return seq;
  }

  presence(projectId: string, now = this.now()): Map<string, PresenceEntry> {
    const roster = this.presenceByProject.get(projectId) ?? new Map<string, PresenceEntry>();
    this.presenceByProject.set(projectId, roster);
    if (this.presenceTtlMs > 0) {
      const cutoff = now - this.presenceTtlMs;
      let swept = false;
      for (const [clientId, entry] of roster) {
        const at = Date.parse(entry.heartbeatAt);
        if (Number.isFinite(at) && at < cutoff) {
          roster.delete(clientId);
          swept = true;
        }
      }
      if (swept) this.presenceSwept.add(projectId);
    }
    return roster;
  }

  sweptPresence(projectId: string, now = this.now()): boolean {
    this.presence(projectId, now);
    return this.presenceSwept.delete(projectId);
  }

  setPresence(projectId: string, clientId: string, entry: PresenceEntry): void {
    this.presence(projectId).set(clientId, entry);
  }

  deletePresence(projectId: string, clientId: string): boolean {
    return this.presence(projectId).delete(clientId);
  }

  evictMemberPresence(memberId: string): string[] {
    const touched: string[] = [];
    for (const [projectId, roster] of this.presenceByProject) {
      for (const [clientId, entry] of roster) {
        if (entry.memberId === memberId) {
          roster.delete(clientId);
          if (!touched.includes(projectId)) touched.push(projectId);
        }
      }
    }
    return touched;
  }

  noteEvent(event: HubEvent): void {
    const counters = this.countersFor(event.workspaceId);
    switch (event.type) {
      case 'team-projects-changed':
      case 'project-metadata-changed':
      case 'project-content-changed':
      case 'team-resources-changed':
        counters.catalog += 1;
        break;
      case 'workspace-members-changed':
        counters.members += 1;
        break;
      case 'workspace-context-changed':
        counters.members += 1;
        counters.context += 1;
        break;
      default:
        break;
    }
  }

  syncDigest(workspaceId: string): SyncDigest {
    const counters = this.countersFor(workspaceId);
    // Structural counts ride along so a mutation that produced no event (for
    // example `resource remove` of a project-kind resource) still moves the
    // token the daemon compares.
    const projects = this.listProjects(workspaceId).length;
    const resources = this.listResources(workspaceId).length;
    const activeMembers = this.clients.filter((c) => !this.removedMembers.has(c.memberId)).length;
    return {
      catalogToken: `${counters.catalog}:${projects + resources}`,
      membersToken: `${counters.members}:${activeMembers}`,
      contextToken: `${counters.context}`,
    };
  }

  private countersFor(workspaceId: string): DigestCounters {
    const existing = this.digestCounters.get(workspaceId);
    if (existing) return existing;
    const created: DigestCounters = { catalog: 0, members: 0, context: 0 };
    this.digestCounters.set(workspaceId, created);
    return created;
  }
}

export function latestSeq(comments: readonly CommentRecord[]): number {
  return comments.reduce(
    (latest, comment) => (typeof comment.seq === 'number' ? Math.max(latest, comment.seq) : latest),
    0,
  );
}

function resourceKey(workspaceId: string, resourceId: string): string {
  return `${workspaceId}\0${resourceId}`;
}
