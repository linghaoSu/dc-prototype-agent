/**
 * Storage model for od-hub. Mirrors PLAN §3.2 (Postgres schema) as TypeScript
 * rows so that an in-memory store and a SQL store expose the same shape.
 * Column names are camelCased; `migrations/0001_init.sql` (tool root) is the SQL twin.
 */

import type { ManifestEntry, ResourceKind } from '../shared/manifest.js';
import type { FeishuIntakeStore } from './feishu-intake-store.js';

export type { ManifestEntry, ResourceKind };

export type ApiKeyKind = 'control' | 'runtime';
export type WorkspaceKind = 'personal' | 'team';
export type WorkspaceRole = 'owner' | 'admin' | 'member';
/** Exact GitLab Group access levels mirrored by the Hub directory. */
export type GitLabAccessLevel = 20 | 30 | 40 | 50;
export type WorkspaceLifecycleState = 'active' | 'locked' | 'deleting' | 'deleted';

export interface UserRow {
  id: string;
  gitlabId: number | null;
  /** F14a: GitLab `username`, refreshed at every login; display only (the numeric id is the authority). */
  gitlabUsername: string | null;
  email: string;
  name: string;
  avatarUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiKeyRow {
  id: string;
  /** sha256 hex of the presented bearer token. */
  keyHash: string;
  userId: string;
  kind: ApiKeyKind;
  deviceLabel: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface WorkspaceRow {
  id: string;
  gitlabKind: WorkspaceKind;
  gitlabId: number | null;
  name: string;
  iconKey: string | null;
  lifecycleState: WorkspaceLifecycleState;
  updatedAt: string;
}

export interface WorkspaceMemberRow {
  workspaceId: string;
  userId: string;
  /** Stable (user x workspace) id shared by directory and authority responses. */
  memberId: string;
  role: WorkspaceRole;
  /** Exact GitLab authority; `role` is its coarse display projection. */
  gitlabAccessLevel: GitLabAccessLevel;
  displayName: string | null;
  avatarUrl: string | null;
  seenAt: string | null;
  updatedAt: string;
}

export interface SyncDigestRow {
  workspaceId: string;
  catalogToken: string;
  membersToken: string;
  contextToken: string;
}

/** Directory row as returned by GET /api/v1/workspaces (contracts WorkspaceDirectoryItem). */
export interface WorkspaceDirectoryItem {
  workspaceId: string;
  workspaceName: string;
  workspaceIconKey?: string;
  workspaceType: WorkspaceKind;
  workspaceMemberId: string;
  role: WorkspaceRole;
  gitlabAccessLevel: GitLabAccessLevel;
  /** A visible row always represents current GitLab membership. */
  memberStatus: 'active';
  lifecycleState: WorkspaceLifecycleState;
}

export interface AuthenticatedPrincipal {
  user: UserRow;
  apiKey: ApiKeyRow;
}

export interface CreateUserInput {
  id: string;
  email: string;
  name: string;
  gitlabId?: number | null;
  /** F14a: omitted = keep the stored value; `null` clears it. */
  gitlabUsername?: string | null;
  avatarUrl?: string | null;
}

export interface IssueApiKeyInput {
  userId: string;
  kind: ApiKeyKind;
  /** Plaintext secret to hash. When omitted a fresh `odc_`/`odr_` secret is minted. */
  secret?: string;
  deviceLabel?: string | null;
  expiresAt?: string | null;
}

export interface CreateWorkspaceInput {
  id: string;
  name: string;
  kind: WorkspaceKind;
  gitlabId?: number | null;
  iconKey?: string | null;
  lifecycleState?: WorkspaceLifecycleState;
}

export interface UpsertMemberInput {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  /** Exact GitLab authority. Every writer must state it; coarse roles are not authority. */
  gitlabAccessLevel: GitLabAccessLevel;
  displayName?: string | null;
  avatarUrl?: string | null;
}

export type SyncDigestFace = Exclude<keyof SyncDigestRow, 'workspaceId'>;

export type DeviceAuthStatus = 'pending' | 'complete' | 'denied' | 'expired';

/**
 * One hub-side device authorization (PLAN §5.1). The CLI holds a hub-minted
 * device code; only its sha256 is stored (a database read-out cannot complete
 * a login in flight). GitLab's own device_code is sealed with the TokenCipher
 * under `keyId` and never leaves the server.
 */
export interface DeviceAuthRow {
  /** sha256 hex of the hub device code presented by the CLI. */
  deviceCodeHash: string;
  userCode: string;
  gitlabDeviceCodeEnc: Buffer;
  keyId: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  intervalS: number;
  status: DeviceAuthStatus;
  userId: string | null;
  createdAt: string;
  expiresAt: string;
  lastPolledAt: string | null;
}

/** Encrypted GitLab tokens for one user. Blobs are opaque to the store (see token-cipher.ts). */
export interface OAuthGrantRow {
  userId: string;
  accessTokenEnc: Buffer;
  refreshTokenEnc: Buffer | null;
  keyId: string;
  accessExpiresAt: string | null;
  updatedAt: string;
  /** Space-separated scope GitLab granted; null when the provider omitted it. */
  scope: string | null;
}

export type OutboxTopic = 'workspace' | 'directory' | 'access';

export interface OutboxEventInput {
  /** Workspace the event is scoped to; null for account-only signals. */
  workspaceId: string | null;
  /** Target user for `directory` / `access` topics; null fans out to every stream of the workspace. */
  userId: string | null;
  topic: OutboxTopic;
  eventName: string;
  payload: Record<string, unknown>;
}

export interface OutboxRow extends OutboxEventInput {
  id: number;
  createdAt: string;
  publishedAt: string | null;
}

export interface AuditInput {
  actorUserId: string | null;
  /** memberId of the actor inside `workspaceId` when the action is workspace-scoped. */
  actorMemberId?: string | null;
  workspaceId?: string | null;
  action: string;
  target?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  details?: Record<string, unknown> | null;
}

export interface AuditRow extends AuditInput {
  /** Monotonic insertion id; the export cursor is `id`-based so paging is stable under concurrent appends. */
  id: number;
  at: string;
}

/**
 * Who may see which audit rows. `all` is the hub-operator view (`HUB_ADMIN_USERS`,
 * F13d); `scoped` is the workspace-admin view: rows in any of `workspaceIds` OR
 * authored by `ownActorUserId`.
 */
export type AuditVisibility =
  | { kind: 'all' }
  | { kind: 'scoped'; workspaceIds: string[]; ownActorUserId: string };

/** Filter for the admin audit export (`GET /api/v1/admin/audit`) and the console page. */
export interface AuditQuery {
  /** ISO timestamp; rows with `at >= since` only. */
  since?: string | null;
  /** ISO timestamp; rows with `at < until` only. */
  until?: string | null;
  actorUserId?: string | null;
  /** Single action (alias for `actions: [action]`). */
  action?: string | null;
  /** `action IN (...)`. Combined with `action` when both are given. */
  actions?: string[] | null;
  /** `json_extract(details, '$.daemonInstanceId') = ?` */
  daemonInstanceId?: string | null;
  /** `json_extract(details, '$.runId') = ?` */
  runId?: string | null;
  visibility: AuditVisibility;
  /** Rows with `id > afterId` only (cursor). */
  afterId?: number | null;
  limit: number;
}

/** Effective `action IN (...)` list of a query, or null for "any action". */
export function auditQueryActions(query: AuditQuery): string[] | null {
  const list = [...(query.actions ?? []), ...(query.action ? [query.action] : [])];
  return list.length > 0 ? [...new Set(list)] : null;
}

export interface UpdateWorkspaceInput {
  name?: string;
  iconKey?: string | null;
  lifecycleState?: WorkspaceLifecycleState;
}

/**
 * One atomic unit of work: directory mirror writes plus the outbox rows and
 * digest bumps they imply. SQLite applies it inside a single transaction so
 * an event is never visible without its mutation (or vice versa).
 */
export interface StoreBatch {
  workspaces?: Array<{ create: CreateWorkspaceInput } | { update: { id: string } & UpdateWorkspaceInput }>;
  members?: UpsertMemberInput[];
  /** Hard-delete memberships as soon as GitLab authority revokes access. */
  memberDeletes?: Array<{ workspaceId: string; userId: string }>;
  outbox?: OutboxEventInput[];
  digestBumps?: Array<{ workspaceId: string; face: SyncDigestFace }>;
  audit?: AuditInput[];
}

export interface AuthenticateOptions {
  /**
   * Sliding expiry (PLAN §5.3): on success move `expiresAt` to `now + ttl`.
   * Omitted = fixed expiry semantics (seeded keys without TTL never expire).
   */
  slidingTtlMs?: number;
}

// ---- resources / versions / catalog / receipts (PLAN §3.2, §3.4) ----------------

export interface ResourceRow {
  workspaceId: string;
  resourceId: string;
  kind: ResourceKind;
  /** memberId of the first publisher; fixed for the resource lifetime. */
  ownerMemberId: string;
  metadata: Record<string, unknown> | null;
  /** 0 until the first publish. */
  publishedVersion: number;
  publishedVersionId: string | null;
  manifestDigest: string | null;
  manifestEntryCount: number | null;
  createdAt: string;
  updatedAt: string;
  /** Tombstone: once set, every resource-scoped call answers 404 resource_not_found. */
  deletedAt: string | null;
}

export interface ResourceVersionRow {
  workspaceId: string;
  resourceId: string;
  version: number;
  versionId: string;
  manifest: ManifestEntry[];
  manifestDigest: string;
  entryCount: number;
  createdByMemberId: string;
  createdAt: string;
}

export type TeamProjectSyncState = 'pending_upload' | 'syncing' | 'synced' | 'failed';

export interface TeamProjectRow {
  id: string;
  workspaceId: string;
  projectId: string;
  resourceId: string;
  /** memberId of the first upserter; later upserts never change it. */
  ownerMemberId: string;
  displayName: string | null;
  syncState: TeamProjectSyncState;
  lastSyncedVersionId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface PullReceiptRow {
  nonce: string;
  workspaceId: string;
  projectId: string;
  resourceId: string;
  viewerMemberId: string;
  ownerMemberId: string;
  version: number;
  versionId: string;
  manifestDigest: string;
  authorizedAt: string;
  expiresAt: string;
  consumedAt: string | null;
}

/** Outbox rows, digest bumps, and audit entries committed together with a resource mutation. */
export type SideEffects = Pick<StoreBatch, 'outbox' | 'digestBumps' | 'audit'>;

export interface PublishVersionInput {
  workspaceId: string;
  resourceId: string;
  kind: ResourceKind;
  /** Already normalized (sorted, validated) — see shared/manifest.ts. */
  manifest: ManifestEntry[];
  manifestDigest: string;
  /** CAS guard: when a number, the publish is rejected unless it equals the current published version. */
  expectedVersion: number | null;
  /** Replaces the resource metadata when provided; `undefined` keeps the stored value. */
  metadata?: Record<string, unknown> | null;
  actorMemberId: string;
}

export type PublishVersionResult =
  | { kind: 'published'; resource: ResourceRow; version: ResourceVersionRow; created: boolean; teamProjects: TeamProjectRow[] }
  | { kind: 'conflict'; publishedVersion: number }
  | { kind: 'not_found' }
  | { kind: 'kind_conflict'; storedKind: ResourceKind }
  | { kind: 'forbidden'; ownerMemberId: string };

export interface PublishVersionOptions {
  /** True when the actor may publish over a resource somebody else owns (workspace owner/admin). */
  actorCanManageAll: boolean;
}

export type TombstoneResult =
  | { kind: 'removed'; resource: ResourceRow }
  | { kind: 'already_removed' | 'not_found' }
  | { kind: 'forbidden'; ownerMemberId: string };

export interface UpsertTeamProjectInput {
  workspaceId: string;
  projectId: string;
  resourceId: string;
  displayName?: string | null;
  syncState?: TeamProjectSyncState;
  lastSyncedVersionId?: string | null;
  metadata?: Record<string, unknown> | null;
  actorMemberId: string;
}

export type UpsertTeamProjectResult =
  | { kind: 'upserted'; row: TeamProjectRow; created: boolean }
  | { kind: 'forbidden'; ownerMemberId: string };

export type RemoveTeamProjectResult =
  | { kind: 'removed'; row: TeamProjectRow }
  | { kind: 'not_found' }
  | { kind: 'forbidden'; ownerMemberId: string };

// ---- messages (F14f §5.2 message center) -------------------------------------------

export interface MessageRow {
  id: string;
  userId: string;
  workspaceId: string | null;
  /** Client-visible selector; `review:<projectId>:<iid>:<kind>` for review rows. */
  messageKey: string | null;
  typeName: string;
  title: string;
  body: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  /** Structured facts the web renders its sentence from (`ReviewNotificationPayload` for `typeName:'review'`). */
  payload: Record<string, unknown> | null;
  publishedAt: string;
  readAt: string | null;
}

export type CreateMessageInput = Omit<MessageRow, 'readAt'>;

export interface ListMessagesOptions {
  filter?: 'all' | 'unread' | 'read';
  limit?: number;
  /** Return rows strictly older than this `publishedAt` (then id) cursor. */
  before?: { publishedAt: string; id: string } | null;
}

// ---- comments (PLAN §3.2 comments / comment_seq) ---------------------------------

export interface CommentRow {
  workspaceId: string;
  projectId: string;
  id: string;
  /** Monotonic within (workspace, project); reassigned on every accepted write of the id. */
  seq: number;
  /** Stored payload with projectId/seq/memberId/updatedAt/deleted rewritten to the authoritative values. */
  body: Record<string, unknown>;
  deleted: boolean;
  authorMemberId: string;
  /** Epoch ms, already clamped to `server now + 5000`. */
  updatedAt: number;
  serverReceivedAt: string;
  /** F14e K5: the work line (short ref) the comment belongs to; null = default line / legacy. */
  ref?: string | null;
}

export interface PushCommentInput {
  workspaceId: string;
  projectId: string;
  comment: Record<string, unknown>;
  authorMemberId: string;
}

export type PushCommentResult =
  | { kind: 'stored'; row: CommentRow; created: boolean }
  /** A tombstone already holds the id; nothing was written and no seq consumed. */
  | { kind: 'tombstoned'; row: CommentRow };

// ---- browser login (F10b browser_sessions) -----------------------------------------

export type BrowserSessionResult = 'exchanged' | 'pkce_mismatch' | 'redirect_mismatch' | 'expired';

/**
 * One daemon browser login in flight. `codeHash` is the sha256
 * of the `?code=` handed to the daemon; `codeChallenge` is the daemon's own
 * S256 PKCE challenge. Key ids are filled in at exchange, never before: the row
 * holds no bearer material at any point.
 */
export interface BrowserSessionRow {
  codeHash: string;
  codeChallenge: string;
  userId: string;
  redirectUri: string;
  deviceLabel: string;
  controlKeyId: string | null;
  runtimeKeyId: string | null;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedResult: BrowserSessionResult | null;
}

export type CreateBrowserSessionInput = Omit<BrowserSessionRow, 'controlKeyId' | 'runtimeKeyId' | 'consumedAt' | 'consumedResult'>;

export type ConsumeBrowserSessionOutcome =
  /** Row as read, with `consumedAt` now set and `consumedResult` still null. */
  | { kind: 'consumed'; row: BrowserSessionRow }
  | { kind: 'not_found' }
  /** Also marked consumed with result 'expired' so a later touch reads `already_consumed`. */
  | { kind: 'expired' }
  | { kind: 'already_consumed' };

export type FinishBrowserSessionInput =
  | { kind: 'exchanged'; controlKeyId: string; runtimeKeyId: string; effects: SideEffects }
  | { kind: 'pkce_mismatch' | 'redirect_mismatch'; effects?: SideEffects };

// ---- user settings / secrets (F11a user_secrets, user_settings) ---------------------

/** Row metadata: everything except the envelope. Safe to list; never carries a value. */
export interface UserSecretMeta {
  userId: string;
  name: string;
  /** Last 4 plaintext chars ('' when the value was shorter than 8). */
  tail: string;
  /** TokenCipher key id the envelope was sealed under (GCM AAD). */
  keyId: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserSecretRow extends UserSecretMeta {
  /** `<12 iv><16 tag><ct>` envelope; the store never decrypts. */
  valueEnc: Buffer;
}

// ---- user credential files (F15 user_credential_files) --------------------------------

/** Row metadata: everything except the envelope. Safe to list; never carries a value. */
export interface UserCredentialFileMeta {
  userId: string;
  agent: string;
  fileKey: string;
  method: 'oauth_file' | 'config';
  keyId: string;
  bytes: number;
  /** sha256 hex of the plaintext; the wire exposes its last 4 chars only. */
  fingerprint: string;
  revision: number;
  updatedBy: 'control' | 'run';
  disabledReason: 'owner_blocked' | 'owner_deleted' | 'unavailable' | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserCredentialFileRow extends UserCredentialFileMeta {
  /** `<12 iv><16 tag><ct>` envelope; the store never decrypts. */
  valueEnc: Buffer;
}

export interface PutUserCredentialFileInput {
  userId: string;
  agent: string;
  fileKey: string;
  method: 'oauth_file' | 'config';
  valueEnc: Buffer;
  keyId: string;
  bytes: number;
  fingerprint: string;
  updatedBy: 'control' | 'run';
}

export type PutUserCredentialFileOutcome =
  | { kind: 'ok'; meta: UserCredentialFileMeta; created: boolean }
  | { kind: 'conflict'; currentRevision: number; fingerprint: string }
  | { kind: 'quota' };

// ---- credential scopes (P1) --------------------------------------------------------------

export type CredentialKindRow = 'native-api-key' | 'native-login-json' | 'copilot' | 'custom-provider';
export type CredentialScopeKindRow = 'project' | 'workspace' | 'system';

/** Stored credential metadata: everything except the envelope. Never carries a value. */
export interface CredentialMeta {
  id: string;
  ownerUserId: string;
  name: string;
  kind: CredentialKindRow;
  agents: string[];
  envName: string | null;
  /** Non-secret provider settings (JSON object text). */
  settingsJson: string;
  keyId: string;
  tail: string;
  /** sha256 hex of the plaintext. */
  fingerprint: string;
  revision: number;
  status: 'active' | 'disabled';
  disabledReason: string | null;
  /** JSON `{lastVerifiedAt, ok, error, models?}` or null. */
  verificationJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CredentialRow extends CredentialMeta {
  valueEnc: Buffer;
}

export interface InsertCredentialInput {
  id: string;
  ownerUserId: string;
  name: string;
  kind: CredentialKindRow;
  agents: string[];
  envName: string | null;
  settingsJson: string;
  valueEnc: Buffer;
  keyId: string;
  tail: string;
  fingerprint: string;
}

export interface UpdateCredentialPatch {
  name?: string;
  agents?: string[];
  settingsJson?: string;
  status?: 'active' | 'disabled';
  disabledReason?: string | null;
  verificationJson?: string | null;
  /** Secret rotation / login write-back; bumps `revision`. */
  secret?: { valueEnc: Buffer; keyId: string; tail: string; fingerprint: string };
  /** CAS on `revision` (write-back only). */
  expectedRevision?: number;
}

export type UpdateCredentialOutcome =
  | { kind: 'ok'; meta: CredentialMeta; previous: CredentialMeta }
  | { kind: 'not_found' }
  | { kind: 'conflict'; currentRevision: number };

export interface CredentialBindingRow {
  id: string;
  scopeKind: CredentialScopeKindRow;
  /** Project or workspace id; '' for system. */
  scopeRef: string;
  /** Workspace whose membership governs a project/workspace binding; null for system. */
  workspaceId: string | null;
  runner: string;
  credentialId: string;
  /** Lower first. A new or re-selected binding is placed before every other one of its (scope, runner). */
  position: number;
  modelMappingJson: string | null;
  createdBy: string;
  createdAt: string;
}

export interface PutCredentialBindingInput {
  id: string;
  scopeKind: CredentialScopeKindRow;
  scopeRef: string;
  workspaceId: string | null;
  runner: string;
  credentialId: string;
  modelMappingJson: string | null;
  createdBy: string;
}

export interface UserSettingsRow {
  userId: string;
  settingsJson: string;
  revision: number;
  updatedAt: string;
}

export type PutUserSettingsOutcome =
  | { kind: 'ok'; revision: number; updatedAt: string }
  | { kind: 'conflict'; revision: number };

// ---- workspace settings (F14b §2) ----------------------------------------------------------
export type WorkspaceMergePolicy = 'direct_merge' | 'requires_approval';

export interface WorkspaceSettingsRow {
  workspaceId: string;
  mergePolicy: WorkspaceMergePolicy;
  /** 1..10 as stored; `direct_merge` stores 1 and is reported as 0 by the service. */
  requiredApprovals: number;
  revision: number;
  updatedBy: string;
  updatedAt: string;
}

export type PutWorkspaceSettingsInput = Pick<WorkspaceSettingsRow, 'workspaceId' | 'mergePolicy' | 'requiredApprovals' | 'updatedBy'>;

export type PutWorkspaceSettingsOutcome =
  | { kind: 'ok'; row: WorkspaceSettingsRow }
  | { kind: 'conflict'; revision: number };

/**
 * Persistence boundary shared by the HTTP server, the dev seed, and the CLI
 * facing endpoints. Every implementation (memory, SQLite) must satisfy the
 * parity suite in `tests/store.test.ts`. Presence is process-local by design
 * (see presence-service.ts).
 *
 * Mutations that take a `SideEffects` argument commit it in the same
 * transaction as the mutation: an SSE event or digest bump is never visible
 * without the row change that caused it (or vice versa).
 */
export interface HubStore {
  readonly feishuIntake?: FeishuIntakeStore;
  // ---- reads used by the server ----
  authenticate(bearerToken: string, now?: Date, options?: AuthenticateOptions): Promise<AuthenticatedPrincipal | null>;
  /** Every persisted membership row of the user. */
  listDirectory(userId: string): Promise<WorkspaceDirectoryItem[]>;
  listMemberships(userId: string): Promise<WorkspaceMemberRow[]>;
  getMembership(userId: string, workspaceId: string): Promise<WorkspaceMemberRow | null>;
  getSyncDigest(workspaceId: string): Promise<SyncDigestRow>;

  // ---- identity ----
  createUser(input: CreateUserInput): Promise<UserRow>;
  /** Insert or refresh email/name/avatar/gitlabId for an existing id. */
  upsertUser(input: CreateUserInput): Promise<UserRow>;
  getUser(id: string): Promise<UserRow | null>;
  /**
   * Idempotent on the secret: issuing the same plaintext twice returns the
   * existing row (looked up by `keyHash`) instead of failing on the UNIQUE
   * constraint, so `--seed-dev` survives a restart against a persistent store.
   */
  issueApiKey(input: IssueApiKeyInput): Promise<{ apiKey: ApiKeyRow; secret: string }>;
  revokeApiKey(secret: string, now?: Date): Promise<void>;
  /** Revoke every live key of a user (GitLab refresh failure, admin action). Returns the count revoked. */
  revokeAllUserKeys(userId: string, now?: Date): Promise<number>;

  // ---- device flow + GitLab grants ----
  createDeviceAuth(row: DeviceAuthRow): Promise<DeviceAuthRow>;
  /** Lookup by the sha256 hex of the CLI's device code. */
  getDeviceAuth(deviceCodeHash: string): Promise<DeviceAuthRow | null>;
  updateDeviceAuth(
    deviceCodeHash: string,
    patch: Partial<Pick<DeviceAuthRow, 'status' | 'userId' | 'intervalS' | 'lastPolledAt'>>,
  ): Promise<DeviceAuthRow | null>;
  putOAuthGrant(row: OAuthGrantRow): Promise<void>;
  getOAuthGrant(userId: string): Promise<OAuthGrantRow | null>;
  deleteOAuthGrant(userId: string): Promise<void>;

  // ---- workspaces ----
  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRow>;
  updateWorkspace(id: string, patch: UpdateWorkspaceInput): Promise<WorkspaceRow | null>;
  getWorkspace(id: string): Promise<WorkspaceRow | null>;
  upsertMember(input: UpsertMemberInput): Promise<WorkspaceMemberRow>;
  listMembers(workspaceId: string): Promise<WorkspaceMemberRow[]>;
  /**
   * `collab member register`: set the caller's display_name only (role and
   * status stay whatever the directory mirror says). Commits `effects` in the
   * same transaction. Returns null when the membership row does not exist.
   */
  setMemberDisplayName(workspaceId: string, userId: string, displayName: string, effects: (previous: WorkspaceMemberRow, next: WorkspaceMemberRow) => SideEffects): Promise<WorkspaceMemberRow | null>;
  bumpSyncDigest(workspaceId: string, face: SyncDigestFace): Promise<SyncDigestRow>;

  // ---- outbox / audit ----
  /** Atomic mutation + outbox append. Returns the appended outbox rows (unpublished). */
  applyBatch(batch: StoreBatch): Promise<{ outbox: OutboxRow[] }>;
  listUnpublishedOutbox(limit?: number): Promise<OutboxRow[]>;
  markOutboxPublished(ids: number[], now?: Date): Promise<void>;
  appendAudit(entry: AuditInput): Promise<void>;
  /** Audit trail, oldest first (optionally filtered by workspace). Read-only diagnostics surface shared by tests. */
  listAudit(workspaceId?: string): Promise<AuditRow[]>;
  /** Admin export: visibility-filtered, `id`-ascending, at most `limit` rows after `afterId`. */
  queryAudit(query: AuditQuery): Promise<AuditRow[]>;

  // ---- resources (PLAN §3.4) ----
  /**
   * Live (non-tombstoned) resource, or null. `includeDeleted` also returns a
   * tombstoned row (with `deletedAt` set) so callers can tell "never existed"
   * from "removed" (PLAN §3.4 tombstone gate).
   */
  getResource(workspaceId: string, resourceId: string, options?: { includeDeleted?: boolean }): Promise<ResourceRow | null>;
  /** Live resources of a workspace, oldest first. */
  listResources(workspaceId: string): Promise<ResourceRow[]>;
  getResourceVersion(workspaceId: string, resourceId: string, version: number): Promise<ResourceVersionRow | null>;
  getResourceVersionById(workspaceId: string, resourceId: string, versionId: string): Promise<ResourceVersionRow | null>;
  /**
   * Transactional publish: CAS on `published_version`, insert the immutable
   * version row, move the `published` ref, and commit `effects` — all or
   * nothing. `not_found` means the id is tombstoned. Blob existence is checked
   * by the caller BEFORE this call (the blob store is outside the transaction),
   * so a version row never references bytes the hub does not hold.
   */
  publishVersion(input: PublishVersionInput, options: PublishVersionOptions, effects: (result: { resource: ResourceRow; version: ResourceVersionRow; created: boolean; teamProjects: TeamProjectRow[] }) => SideEffects): Promise<PublishVersionResult>;
  /** Set `deleted_at`. Idempotent: a second call reports `already_removed`. */
  tombstoneResource(workspaceId: string, resourceId: string, actor: { memberId: string; canManageAll: boolean }, effects: (resource: ResourceRow) => SideEffects): Promise<TombstoneResult>;

  // ---- team project catalog ----
  getTeamProject(workspaceId: string, projectId: string): Promise<TeamProjectRow | null>;
  listTeamProjects(workspaceId: string): Promise<TeamProjectRow[]>;
  /** Catalog rows pointing at one resource (used to route project-content-changed). */
  listTeamProjectsByResource(workspaceId: string, resourceId: string): Promise<TeamProjectRow[]>;
  upsertTeamProject(input: UpsertTeamProjectInput, options: { actorCanManageAll: boolean }, effects: (row: TeamProjectRow, created: boolean) => SideEffects): Promise<UpsertTeamProjectResult>;
  removeTeamProject(workspaceId: string, projectId: string, actor: { memberId: string; canManageAll: boolean }, effects: (row: TeamProjectRow) => SideEffects): Promise<RemoveTeamProjectResult>;

  // ---- pull receipts ----
  createPullReceipt(row: PullReceiptRow, effects?: SideEffects): Promise<void>;
  getPullReceipt(nonce: string): Promise<PullReceiptRow | null>;
  /** Single use: returns false when unknown or already consumed. */
  consumePullReceipt(nonce: string, now?: Date): Promise<boolean>;

  // ---- messages (F14f §5.2) ----
  /**
   * Insert message rows (one per recipient) and commit `effects` with them.
   * A row whose `(userId, messageKey)` already exists with `publishedAt` within
   * `dedupeMs` of the new one is skipped (idempotent report). Returns the rows
   * actually inserted.
   */
  createMessages(rows: CreateMessageInput[], options: { dedupeMs: number }, effects?: SideEffects): Promise<MessageRow[]>;
  /** Newest first by `publishedAt`, then id. */
  listMessages(userId: string, options?: ListMessagesOptions): Promise<MessageRow[]>;
  countUnreadMessages(userId: string): Promise<number>;
  /** Returns the row when it belongs to `userId` (already-read rows are left as they are), else null. */
  markMessageRead(userId: string, id: string, at: string): Promise<MessageRow | null>;
  /** Returns how many rows flipped. */
  markAllMessagesRead(userId: string, at: string): Promise<number>;

  // ---- comments (PLAN §3.2) ----
  /**
   * Transactional push (see comments.ts for the rules): read latest seq +
   * the stored row for the id under one write lock, decide, write the row and
   * advance `comment_seq`, commit `effects`. `tombstoned` writes nothing.
   */
  pushComment(input: PushCommentInput, effects: (result: { row: CommentRow; created: boolean }) => SideEffects): Promise<PushCommentResult>;
  /**
   * Rows with `seq > sinceSeq`, ascending by seq, tombstones included. F14e:
   * `filter.ref` undefined → every line; a string → `ref = ?`; `null` → `ref IS NULL`.
   */
  listCommentsSince(workspaceId: string, projectId: string, sinceSeq: number, filter?: { ref?: string | null }): Promise<CommentRow[]>;
  /** Highest seq assigned in the project (0 before the first push). */
  latestCommentSeq(workspaceId: string, projectId: string): Promise<number>;
  getComment(workspaceId: string, projectId: string, id: string): Promise<CommentRow | null>;

  // ---- browser login (F10b) ----
  createBrowserSession(row: CreateBrowserSessionInput): Promise<void>;
  /**
   * Atomic single-shot: sets `consumed_at` iff unset (burn-on-first-touch, so a
   * wrong verifier spends the code). Expired rows are marked consumed with
   * result 'expired' in the same step.
   */
  consumeBrowserSession(codeHash: string, now: Date): Promise<ConsumeBrowserSessionOutcome>;
  /**
   * Record the outcome of a consumed row. For 'exchanged' the key ids and the
   * `session_issued` audit commit in the same transaction.
   */
  finishBrowserSession(codeHash: string, result: FinishBrowserSessionInput): Promise<void>;
  /**
   * Delete never-exchanged rows with `expires_at < olderThan`. Exchanged rows
   * are kept: they are the only record of the control<->runtime pair that
   * sibling revocation reads. Returns the count removed.
   */
  purgeBrowserSessions(olderThan: Date): Promise<number>;

  // ---- key self-service (F10b) ----
  /** Live (`revoked_at IS NULL` and not expired at `now`) keys of one user, newest first. */
  listUserKeys(userId: string, now: Date): Promise<ApiKeyRow[]>;
  /**
   * Revoke `keyId` when owned by `userId` and live, together with its
   * browser-session sibling (the other key id on any browser_sessions row that
   * references `keyId`). `effects(row, sibling)` is evaluated per revoked row and
   * committed in the same transaction. Returns the revoked rows; empty means
   * unknown, foreign, or already revoked — indistinguishable by design.
   */
  revokeApiKeyById(userId: string, keyId: string, now: Date, effects: (row: ApiKeyRow, sibling: boolean) => SideEffects): Promise<ApiKeyRow[]>;

  // ---- user settings / secrets (F11a) ----------------------------------------------------
  /** Metadata only (never value_enc), byte-sorted by name asc. */
  listUserSecrets(userId: string): Promise<UserSecretMeta[]>;
  /** Rows (with envelope) for `names`; missing names are simply absent. The store never decrypts. */
  getUserSecrets(userId: string, names: readonly string[]): Promise<UserSecretRow[]>;
  /** Upsert; created_at preserved on update. `effects(meta, created)` (secret_set audit) commits in the same transaction. */
  putUserSecret(
    row: { userId: string; name: string; valueEnc: Buffer; keyId: string; tail: string },
    now: Date,
    effects: (meta: UserSecretMeta, created: boolean) => SideEffects,
  ): Promise<{ meta: UserSecretMeta; created: boolean }>;
  /** Deleted row's meta, or null when absent. `effects` evaluated and committed only when a row was deleted. */
  deleteUserSecret(userId: string, name: string, effects: (meta: UserSecretMeta) => SideEffects): Promise<UserSecretMeta | null>;
  getUserSettings(userId: string): Promise<UserSettingsRow | null>;
  /**
   * CAS write. expectedRevision 0 = insert revision 1 (conflict if a row exists);
   * n > 0 = UPDATE ... WHERE revision = n -> n+1. `effects(row)` (settings_put) commits with the write;
   * on conflict nothing is written and the live revision is reported.
   */
  putUserSettings(
    userId: string,
    settingsJson: string,
    expectedRevision: number,
    now: Date,
    effects: (row: UserSettingsRow) => SideEffects,
  ): Promise<PutUserSettingsOutcome>;

  // ---- user credential files (F15) --------------------------------------------------------
  /** Metadata only (never value_enc), sorted by (agent, fileKey). */
  listUserCredentialFiles(userId: string): Promise<UserCredentialFileMeta[]>;
  /** Rows (with envelope) for one agent; the store never decrypts. */
  getUserCredentialFiles(userId: string, agent: string): Promise<UserCredentialFileRow[]>;
  /**
   * Upsert with CAS. `expectedRevision === null` (control PUT) always writes:
   * insert revision 1 or bump. A number (run write-back) writes only when the
   * row exists at exactly that revision; else `conflict` (nothing written). A
   * new row beyond `maxRows` per user is `quota`. `effects(meta, created)`
   * commits with the write.
   */
  putUserCredentialFile(
    row: PutUserCredentialFileInput,
    now: Date,
    expectedRevision: number | null,
    maxRows: number,
    effects: (meta: UserCredentialFileMeta, created: boolean) => SideEffects,
  ): Promise<PutUserCredentialFileOutcome>;
  deleteUserCredentialFile(userId: string, agent: string, fileKey: string, effects: (meta: UserCredentialFileMeta) => SideEffects): Promise<UserCredentialFileMeta | null>;
  /** Owner-side flag; the row stays (the owner keeps the bytes) but reveal refuses it. */
  setUserCredentialFileDisabled(userId: string, agent: string, fileKey: string, reason: UserCredentialFileMeta['disabledReason']): Promise<boolean>;
  /**
   * G7 producer (F15 M9): flip every row of one owner at once — `owner_blocked`
   * when the hub revokes the owner (GitLab refresh rejected), `null` when the
   * owner signs in again. Returns the rows whose flag actually changed.
   */
  setUserCredentialFilesDisabledForUser(userId: string, reason: UserCredentialFileMeta['disabledReason']): Promise<UserCredentialFileMeta[]>;
  /** Rewrap scan (keyset on the PK). */
  listUserCredentialFilesByKeyId(keyId: string, after: { userId: string; agent: string; fileKey: string } | null, limit: number): Promise<UserCredentialFileRow[]>;
  countUserCredentialFilesByKeyId(): Promise<Array<{ keyId: string; count: number }>>;
  /** CAS envelope swap for rotation; `updated_at`/`revision` untouched. */
  replaceUserCredentialFileEnvelope(input: {
    userId: string; agent: string; fileKey: string; expectedKeyId: string; expectedValueEnc: Buffer; valueEnc: Buffer; keyId: string;
  }): Promise<'replaced' | 'changed' | 'missing'>;

  // ---- credential scopes (P1) --------------------------------------------------------------
  /** Stored credentials of one owner, oldest first. Metadata only. */
  listCredentials(ownerUserId: string): Promise<CredentialMeta[]>;
  /**
   * Distinct credential owners, sorted (the owner sweep's work list): owners of
   * stored credentials and the owners named by bound migration-view ids
   * (`legacy:secret:<user>:…`, `legacy:file:<user>:…`).
   */
  listCredentialOwnerIds(): Promise<string[]>;
  /** Why an owner is out of good standing, or null (the derived status of their migration-view secrets). */
  getCredentialOwnerStanding(userId: string): Promise<'owner_blocked' | 'owner_deleted' | null>;
  /** Record (or, with null, clear) an owner's standing. */
  setCredentialOwnerStanding(userId: string, reason: 'owner_blocked' | 'owner_deleted' | null, now: Date): Promise<void>;
  /** Row with envelope; the store never decrypts. */
  getCredential(id: string): Promise<CredentialRow | null>;
  /** `effects(meta)` (credential_created audit) commits with the insert. */
  insertCredential(input: InsertCredentialInput, now: Date, effects: (meta: CredentialMeta) => SideEffects): Promise<CredentialMeta>;
  /** Owner-scoped update; a foreign or unknown id is `not_found`. */
  updateCredential(id: string, ownerUserId: string, patch: UpdateCredentialPatch, now: Date, effects: (meta: CredentialMeta, previous: CredentialMeta) => SideEffects): Promise<UpdateCredentialOutcome>;
  /** Owner-scoped delete; every binding naming the id is removed in the same transaction. */
  deleteCredential(id: string, ownerUserId: string, effects: (meta: CredentialMeta, bindings: CredentialBindingRow[]) => SideEffects): Promise<{ meta: CredentialMeta; bindings: CredentialBindingRow[] } | null>;
  /** Bindings at one scope, optionally one runner, ordered by (runner, position, createdAt). */
  listCredentialBindings(scopeKind: CredentialScopeKindRow, scopeRef: string, runner?: string): Promise<CredentialBindingRow[]>;
  listCredentialBindingsByCredential(credentialId: string): Promise<CredentialBindingRow[]>;
  getCredentialBinding(id: string): Promise<CredentialBindingRow | null>;
  /**
   * Upsert on (scope, runner, credentialId) and move the row before every
   * other binding of its (scope, runner). `effects(row, created)` commits with it.
   */
  putCredentialBinding(input: PutCredentialBindingInput, now: Date, effects: (row: CredentialBindingRow, created: boolean) => SideEffects): Promise<{ row: CredentialBindingRow; created: boolean }>;
  deleteCredentialBinding(id: string, effects: (row: CredentialBindingRow) => SideEffects): Promise<CredentialBindingRow | null>;
  /** Replace a binding's model mapping in place (order untouched); null when the id is unknown. */
  setCredentialBindingModelMapping(id: string, modelMappingJson: string | null, effects: (row: CredentialBindingRow) => SideEffects): Promise<CredentialBindingRow | null>;
  /** Audit rows whose `target` is `target` and whose action starts with `actionPrefix`, newest first. */
  listAuditByTarget(target: string, actionPrefix: string, limit: number): Promise<AuditRow[]>;
  /**
   * #27: the user's own GitLab read leases — `secret_read` rows authored by
   * `userId` whose `details.operation` is `read` — newest first, `id < beforeId`.
   */
  listGitLabReadLeases(userId: string, beforeId: number | null, limit: number): Promise<AuditRow[]>;

  // ---- workspace settings (F14b) ----------------------------------------------------------
  getWorkspaceSettings(workspaceId: string): Promise<WorkspaceSettingsRow | null>;
  /** GitLab subgroup ids adopted as Workspaces (in-use-subgroups mode). */
  listAdoptedGroupIds(): Promise<number[]>;
  /** Idempotent: re-adopting keeps the first adopter. */
  adoptGroup(gitlabGroupId: number, userId: string): Promise<void>;
  /**
   * CAS write copied from `putUserSettings`: expectedRevision 0 = INSERT revision 1
   * (conflict if a row exists); n > 0 = UPDATE ... WHERE revision = n -> n+1.
   * `effects(row, previous)` (audit + outbox) commits with the write; nothing is
   * written on conflict.
   */
  putWorkspaceSettings(
    input: PutWorkspaceSettingsInput,
    expectedRevision: number,
    now: Date,
    effects: (row: WorkspaceSettingsRow, previous: WorkspaceSettingsRow | null) => SideEffects,
  ): Promise<PutWorkspaceSettingsOutcome>;

  // ---- secret rewrap (F13d) --------------------------------------------------------------
  /** `SELECT key_id, COUNT(*) FROM user_secrets GROUP BY key_id ORDER BY key_id`. */
  countUserSecretsByKeyId(): Promise<Array<{ keyId: string; count: number }>>;
  /**
   * Rows under `keyId` with `(user_id, name) > after`, ordered by the PK, at most
   * `limit`. Keyset on the PK: rewrapped rows leave this result set, so an OFFSET
   * would skip rows; failing rows stay but the caller's cursor advances past them.
   */
  listUserSecretsByKeyId(keyId: string, after: { userId: string; name: string } | null, limit: number): Promise<UserSecretRow[]>;
  /**
   * CAS swap of one envelope: the row must still carry exactly
   * `(expectedKeyId, expectedValueEnc)`. `updated_at` and `tail` are NOT
   * touched (rotation is not a user edit). Never writes audit rows.
   */
  replaceUserSecretEnvelope(input: {
    userId: string;
    name: string;
    expectedKeyId: string;
    expectedValueEnc: Buffer;
    valueEnc: Buffer;
    keyId: string;
  }): Promise<'replaced' | 'changed' | 'missing'>;
  /** Read-only inventory of `oauth_grants` per key id (grants are NOT rewrapped by F13d). */
  countOAuthGrantsByKeyId(): Promise<Array<{ keyId: string | null; count: number }>>;

  close(): Promise<void>;
}
