import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { versionIdFor, type ManifestEntry, type ResourceKind } from '../shared/manifest.js';
import { decideCommentWrite } from './comments.js';
import type { FeishuLinkStore } from './feishu-link-store.js';
import { SqliteFeishuIntakeStore } from './feishu-intake-store.js';
import { SqliteFeishuLinkStore } from './feishu-link-store-sqlite.js';
import { apiKeyIdFromHash, deriveMemberId, hashApiKey, isoNow, mintApiKeySecret, newDigestToken } from './ids.js';
import {
  browserSessionSiblings,
  decideBrowserSessionConsume,
  freshSyncDigest,
  slideExpiry,
  sortDirectory,
  teamProjectRowId,
  toDirectoryItem,
} from './memory-store.js';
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
  TeamProjectSyncState,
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
  WorkspaceMemberRow,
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

/**
 * Locate `migrations/` relative to the running module. Source runs from
 * `src/server/`, the esbuild bundle from `dist/`; both sit under the tool root,
 * so walk upwards until the first migration file is found.
 */
export function resolveMigrationsDir(fromUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(fromUrl));
  for (let depth = 0; depth < 4; depth += 1) {
    const candidate = join(dir, 'migrations');
    if (existsSync(join(candidate, '0001_init.sql'))) return candidate;
    dir = resolve(dir, '..');
  }
  throw new Error('migrations directory not found');
}

/**
 * Persistent Hub schema lineage. Epoch 2 is the pre-launch GitLab-native
 * store. Databases created by the retired collaboration backend deliberately
 * have no marker and are never upgraded in place.
 */
export const HUB_SCHEMA_EPOCH = 2;
export const HUB_SCHEMA_EPOCH_TABLE = 'hub_schema_epoch';

type HubSchemaEpochRow = { singleton: number; epoch: number };

/**
 * Establish the current epoch only on a genuinely empty SQLite database, or
 * verify the marker on a database already created by this epoch. This check
 * runs before `schema_migrations` is created, so an unmarked historical store
 * is rejected without any schema write or backfill.
 */
export function ensureHubSchemaEpoch(db: Database.Database): 'initialized' | 'current' {
  const marker = db.prepare("SELECT type FROM sqlite_schema WHERE name = ?").get(HUB_SCHEMA_EPOCH_TABLE) as
    | { type: string }
    | undefined;
  if (!marker) {
    const objects = db.prepare(
      "SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all() as Array<{ name: string }>;
    if (objects.length > 0) {
      throw new Error(
        `hub_schema_epoch_missing: refusing unmarked Hub database (expected epoch ${HUB_SCHEMA_EPOCH}); start with an empty v2 store`,
      );
    }
    db.transaction(() => {
      db.exec(`CREATE TABLE ${HUB_SCHEMA_EPOCH_TABLE} (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        epoch INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )`);
      db.prepare(`INSERT INTO ${HUB_SCHEMA_EPOCH_TABLE} (singleton, epoch, created_at) VALUES (1, ?, ?)`)
        .run(HUB_SCHEMA_EPOCH, isoNow());
    })();
    return 'initialized';
  }
  if (marker.type !== 'table') {
    throw new Error(`hub_schema_epoch_invalid: ${HUB_SCHEMA_EPOCH_TABLE} must be a table`);
  }
  let rows: HubSchemaEpochRow[];
  try {
    rows = db.prepare(`SELECT singleton, epoch FROM ${HUB_SCHEMA_EPOCH_TABLE}`).all() as HubSchemaEpochRow[];
  } catch {
    throw new Error(`hub_schema_epoch_invalid: malformed ${HUB_SCHEMA_EPOCH_TABLE} marker`);
  }
  if (rows.length !== 1 || Number(rows[0]!.singleton) !== 1 || !Number.isSafeInteger(Number(rows[0]!.epoch))) {
    throw new Error(`hub_schema_epoch_invalid: expected exactly one valid ${HUB_SCHEMA_EPOCH_TABLE} row`);
  }
  const actual = Number(rows[0]!.epoch);
  if (actual !== HUB_SCHEMA_EPOCH) {
    throw new Error(`hub_schema_epoch_mismatch: expected ${HUB_SCHEMA_EPOCH}, found ${actual}`);
  }
  return 'current';
}

/**
 * Apply every `NNNN_*.sql` file under `migrationsDir` that is not yet recorded
 * in `schema_migrations`, but only after the database proves current-epoch
 * lineage. Each file runs in one transaction. Returns the versions applied by
 * this call (empty on a fully migrated database).
 */
export function applyMigrations(db: Database.Database, migrationsDir: string = resolveMigrationsDir()): number[] {
  ensureHubSchemaEpoch(db);
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((r) => r.version),
  );
  const files = readdirSync(migrationsDir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  const ran: number[] = [];
  for (const file of files) {
    const version = Number.parseInt(file.slice(0, 4), 10);
    if (applied.has(version)) continue;
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(version, isoNow());
    })();
    ran.push(version);
  }
  return ran;
}

interface UserSqlRow {
  id: string; gitlab_id: number | null; gitlab_username: string | null; email: string; name: string; avatar_url: string | null;
  created_at: string; updated_at: string;
}
interface ApiKeySqlRow {
  id: string; key_hash: string; user_id: string; kind: ApiKeyRow['kind'];
  device_label: string | null; created_at: string; last_seen_at: string | null; expires_at: string | null;
  revoked_at: string | null;
}
interface WorkspaceSqlRow {
  id: string; gitlab_kind: WorkspaceRow['gitlabKind']; gitlab_id: number | null; name: string;
  icon_key: string | null; lifecycle_state: WorkspaceRow['lifecycleState']; updated_at: string;
}
interface MemberSqlRow {
  workspace_id: string; user_id: string; member_id: string; role: WorkspaceMemberRow['role'];
  gitlab_access_level: WorkspaceMemberRow['gitlabAccessLevel'];
  display_name: string | null; avatar_url: string | null;
  seen_at: string | null; updated_at: string;
}
interface DigestSqlRow {
  workspace_id: string; catalog_token: string; members_token: string; context_token: string;
}
interface DeviceAuthSqlRow {
  device_code_hash: string; user_code: string; gitlab_device_code_enc: Buffer | null; key_id: string | null; verification_uri: string | null;
  verification_uri_complete: string | null; interval_s: number; status: DeviceAuthRow['status'];
  user_id: string | null; created_at: string; expires_at: string; last_polled_at: string | null;
}
interface GrantSqlRow {
  user_id: string; access_token_enc: Buffer | null; refresh_token_enc: Buffer | null; key_id: string | null;
  access_expires_at: string | null; updated_at: string; scope: string | null;
}
interface OutboxSqlRow {
  id: number; workspace_id: string | null; user_id: string | null; topic: OutboxRow['topic']; event_name: string;
  payload: string; created_at: string; published_at: string | null;
}
interface ResourceSqlRow {
  workspace_id: string; resource_id: string; kind: ResourceKind; owner_member_id: string | null; metadata: string | null;
  published_version: number; published_version_id: string | null; manifest_digest: string | null;
  manifest_entry_count: number | null; created_at: string; updated_at: string | null; deleted_at: string | null;
}
interface ResourceVersionSqlRow {
  workspace_id: string; resource_id: string; version: number; version_id: string; manifest: string;
  manifest_digest: string; entry_count: number; created_by_member_id: string | null; created_at: string;
}
interface TeamProjectSqlRow {
  id: string; workspace_id: string; project_id: string; resource_id: string; owner_member_id: string | null;
  display_name: string | null; sync_state: string | null; last_synced_version_id: string | null;
  published_version_id: string | null; metadata: string | null; created_at: string; updated_at: string;
}
interface CommentSqlRow {
  workspace_id: string; project_id: string; id: string; seq: number; body: string; deleted: number;
  updated_at: number; server_received_at: string; author_member_id: string | null; ref?: string | null;
}
interface AuditSqlRow {
  id: number; at: string; actor_user_id: string | null; actor_member_id: string | null; workspace_id: string | null; action: string;
  target: string | null; ip: string | null; user_agent: string | null; details: string | null;
}
interface BrowserSessionSqlRow {
  code_hash: string; code_challenge: string; user_id: string; redirect_uri: string; device_label: string;
  control_key_id: string | null; runtime_key_id: string | null; created_at: string; expires_at: string;
  consumed_at: string | null; consumed_result: BrowserSessionRow['consumedResult'];
}
interface UserSecretSqlRow {
  user_id: string; name: string; value_enc: Buffer | Uint8Array; key_id: string; tail: string; created_at: string; updated_at: string;
}
interface UserSecretMetaSqlRow {
  user_id: string; name: string; key_id: string; tail: string; created_at: string; updated_at: string;
}
interface UserCredentialFileSqlRow {
  user_id: string; agent: string; file_key: string; method: 'oauth_file' | 'config'; value_enc: Buffer | Uint8Array; key_id: string;
  bytes: number; fingerprint: string; revision: number; updated_by: 'control' | 'run';
  disabled_reason: UserCredentialFileMeta['disabledReason']; created_at: string; updated_at: string;
}
interface UserSettingsSqlRow {
  user_id: string; settings_json: string; revision: number; updated_at: string;
}
interface WorkspaceSettingsSqlRow {
  workspace_id: string; merge_policy: string; required_approvals: number; revision: number; updated_by: string; updated_at: string;
}
interface PullReceiptSqlRow {
  nonce: string; workspace_id: string; project_id: string; resource_id: string | null; viewer_member_id: string;
  owner_member_id: string | null; version: number; version_id: string | null; manifest_digest: string | null;
  authorized_at: string | null; expires_at: string; consumed_at: string | null;
}

const parseJsonObject = (raw: string | null): Record<string, unknown> | null => {
  if (!raw) return null;
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
};
const resourceFromRow = (r: ResourceSqlRow): ResourceRow => ({
  workspaceId: r.workspace_id, resourceId: r.resource_id, kind: r.kind, ownerMemberId: r.owner_member_id ?? '',
  metadata: parseJsonObject(r.metadata), publishedVersion: r.published_version, publishedVersionId: r.published_version_id,
  manifestDigest: r.manifest_digest, manifestEntryCount: r.manifest_entry_count, createdAt: r.created_at,
  updatedAt: r.updated_at ?? r.created_at, deletedAt: r.deleted_at,
});
const versionFromRow = (r: ResourceVersionSqlRow): ResourceVersionRow => ({
  workspaceId: r.workspace_id, resourceId: r.resource_id, version: r.version, versionId: r.version_id,
  manifest: JSON.parse(r.manifest) as ManifestEntry[], manifestDigest: r.manifest_digest, entryCount: r.entry_count,
  createdByMemberId: r.created_by_member_id ?? '', createdAt: r.created_at,
});
const SYNC_STATES: ReadonlySet<string> = new Set(['pending_upload', 'syncing', 'synced', 'failed']);
const teamProjectFromRow = (r: TeamProjectSqlRow): TeamProjectRow => ({
  id: r.id, workspaceId: r.workspace_id, projectId: r.project_id, resourceId: r.resource_id,
  ownerMemberId: r.owner_member_id ?? '', displayName: r.display_name,
  syncState: (r.sync_state && SYNC_STATES.has(r.sync_state) ? r.sync_state : 'pending_upload') as TeamProjectSyncState,
  lastSyncedVersionId: r.last_synced_version_id, metadata: parseJsonObject(r.metadata),
  createdAt: r.created_at, updatedAt: r.updated_at,
});

const commentFromRow = (r: CommentSqlRow): CommentRow => ({
  workspaceId: r.workspace_id, projectId: r.project_id, id: r.id, seq: Number(r.seq),
  body: (parseJsonObject(r.body) ?? {}), deleted: r.deleted === 1, authorMemberId: r.author_member_id ?? '',
  updatedAt: Number(r.updated_at), serverReceivedAt: r.server_received_at, ref: r.ref ?? null,
});

const browserSessionFromRow = (r: BrowserSessionSqlRow): BrowserSessionRow => ({
  codeHash: r.code_hash, codeChallenge: r.code_challenge, userId: r.user_id, redirectUri: r.redirect_uri,
  deviceLabel: r.device_label, controlKeyId: r.control_key_id, runtimeKeyId: r.runtime_key_id,
  createdAt: r.created_at, expiresAt: r.expires_at, consumedAt: r.consumed_at, consumedResult: r.consumed_result,
});
const userSecretMetaFromRow = (r: UserSecretMetaSqlRow): UserSecretMeta => ({
  userId: r.user_id, name: r.name, tail: r.tail, keyId: r.key_id, createdAt: r.created_at, updatedAt: r.updated_at,
});
const userSecretFromRow = (r: UserSecretSqlRow): UserSecretRow => ({
  ...userSecretMetaFromRow(r), valueEnc: Buffer.from(r.value_enc),
});
const UCF_META_COLUMNS = 'user_id, agent, file_key, method, key_id, bytes, fingerprint, revision, updated_by, disabled_reason, created_at, updated_at';
const userCredentialFileMetaFromRow = (r: Omit<UserCredentialFileSqlRow, 'value_enc'>): UserCredentialFileMeta => ({
  userId: r.user_id, agent: r.agent, fileKey: r.file_key, method: r.method, keyId: r.key_id, bytes: Number(r.bytes),
  fingerprint: r.fingerprint, revision: Number(r.revision), updatedBy: r.updated_by, disabledReason: r.disabled_reason ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at,
});
const userCredentialFileFromRow = (r: UserCredentialFileSqlRow): UserCredentialFileRow => ({
  ...userCredentialFileMetaFromRow(r), valueEnc: Buffer.from(r.value_enc),
});
const userSettingsFromRow = (r: UserSettingsSqlRow): UserSettingsRow => ({
  userId: r.user_id, settingsJson: r.settings_json, revision: Number(r.revision), updatedAt: r.updated_at,
});
const workspaceSettingsFromRow = (r: WorkspaceSettingsSqlRow): WorkspaceSettingsRow => ({
  workspaceId: r.workspace_id, mergePolicy: r.merge_policy as WorkspaceSettingsRow['mergePolicy'], requiredApprovals: Number(r.required_approvals),
  revision: Number(r.revision), updatedBy: r.updated_by, updatedAt: r.updated_at,
});
const auditFromRow = (r: AuditSqlRow): AuditRow => ({
  id: Number(r.id), at: r.at, actorUserId: r.actor_user_id, actorMemberId: r.actor_member_id, workspaceId: r.workspace_id,
  action: r.action, target: r.target, ip: r.ip, userAgent: r.user_agent, details: parseJsonObject(r.details),
});

const userFromRow = (r: UserSqlRow): UserRow => ({
  id: r.id, gitlabId: r.gitlab_id, gitlabUsername: r.gitlab_username ?? null, email: r.email, name: r.name, avatarUrl: r.avatar_url,
  createdAt: r.created_at, updatedAt: r.updated_at,
});
const apiKeyFromRow = (r: ApiKeySqlRow): ApiKeyRow => ({
  id: r.id, keyHash: r.key_hash, userId: r.user_id, kind: r.kind, deviceLabel: r.device_label,
  createdAt: r.created_at, lastSeenAt: r.last_seen_at, expiresAt: r.expires_at, revokedAt: r.revoked_at,
});
const workspaceFromRow = (r: WorkspaceSqlRow): WorkspaceRow => ({
  id: r.id, gitlabKind: r.gitlab_kind, gitlabId: r.gitlab_id, name: r.name, iconKey: r.icon_key,
  lifecycleState: r.lifecycle_state, updatedAt: r.updated_at,
});
const memberFromRow = (r: MemberSqlRow): WorkspaceMemberRow => ({
  workspaceId: r.workspace_id, userId: r.user_id, memberId: r.member_id, role: r.role,
  gitlabAccessLevel: r.gitlab_access_level,
  displayName: r.display_name, avatarUrl: r.avatar_url, seenAt: r.seen_at,
  updatedAt: r.updated_at,
});
const digestFromRow = (r: DigestSqlRow): SyncDigestRow => ({
  workspaceId: r.workspace_id, catalogToken: r.catalog_token, membersToken: r.members_token,
  contextToken: r.context_token,
});
const deviceAuthFromRow = (r: DeviceAuthSqlRow): DeviceAuthRow => ({
  deviceCodeHash: r.device_code_hash, userCode: r.user_code,
  gitlabDeviceCodeEnc: r.gitlab_device_code_enc ? Buffer.from(r.gitlab_device_code_enc) : Buffer.alloc(0), keyId: r.key_id ?? '',
  verificationUri: r.verification_uri ?? '', verificationUriComplete: r.verification_uri_complete,
  intervalS: r.interval_s, status: r.status, userId: r.user_id, createdAt: r.created_at,
  expiresAt: r.expires_at, lastPolledAt: r.last_polled_at,
});
const outboxFromRow = (r: OutboxSqlRow): OutboxRow => ({
  id: r.id, workspaceId: r.workspace_id, userId: r.user_id, topic: r.topic, eventName: r.event_name,
  payload: JSON.parse(r.payload) as Record<string, unknown>, createdAt: r.created_at, publishedAt: r.published_at,
});

/**
 * SQLite-backed HubStore (better-sqlite3, synchronous under the hood). Pass
 * `':memory:'` for an ephemeral database; an empty path is initialized at the
 * current schema epoch. Existing unmarked or different-epoch files are refused
 * rather than upgraded from the retired pre-launch store.
 */
export class SqliteHubStore implements HubStore {
  private readonly db: Database.Database;
  private readonly now: () => Date;
  /** docs/next/feishu.md §2 (migration 0005). */
  readonly feishuLinks: FeishuLinkStore;
  readonly feishuIntake: SqliteFeishuIntakeStore;

  constructor(filename: string, options: { migrationsDir?: string; now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
    this.db = new Database(filename);
    try {
      // These connection-local pragmas are safe before lineage validation.
      this.db.pragma('busy_timeout = 5000');
      this.db.pragma('foreign_keys = ON');
      // Reject an old store before persistent journal or schema changes.
      ensureHubSchemaEpoch(this.db);
      if (filename !== ':memory:') this.db.pragma('journal_mode = WAL');
      applyMigrations(this.db, options.migrationsDir);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.feishuLinks = new SqliteFeishuLinkStore(this.db);
    this.feishuIntake = new SqliteFeishuIntakeStore(this.db);
  }

  // ---- HubStore reads -----------------------------------------------------------

  async authenticate(
    bearerToken: string,
    now: Date = this.now(),
    options?: AuthenticateOptions,
  ): Promise<AuthenticatedPrincipal | null> {
    const token = bearerToken.trim();
    if (!token) return null;
    const row = this.db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(hashApiKey(token)) as
      | ApiKeySqlRow
      | undefined;
    if (!row || row.revoked_at) return null;
    if (row.expires_at && Date.parse(row.expires_at) <= now.getTime()) return null;
    const user = await this.getUser(row.user_id);
    if (!user) return null;
    const seen = isoNow(now);
    const slid = slideExpiry(now, options);
    const expiresAt = slid && row.expires_at ? slid : row.expires_at;
    this.db.prepare('UPDATE api_keys SET last_seen_at = ?, expires_at = ? WHERE id = ?').run(seen, expiresAt, row.id);
    return { user, apiKey: apiKeyFromRow({ ...row, last_seen_at: seen, expires_at: expiresAt }) };
  }

  async listDirectory(userId: string): Promise<WorkspaceDirectoryItem[]> {
    const rows = this.db.prepare('SELECT * FROM workspace_members WHERE user_id = ?').all(userId) as MemberSqlRow[];
    const items: WorkspaceDirectoryItem[] = [];
    for (const row of rows) {
      const workspace = await this.getWorkspace(row.workspace_id);
      if (!workspace) continue;
      items.push(toDirectoryItem(workspace, memberFromRow(row)));
    }
    return sortDirectory(items);
  }

  async listMemberships(userId: string): Promise<WorkspaceMemberRow[]> {
    const rows = this.db.prepare('SELECT * FROM workspace_members WHERE user_id = ?').all(userId) as MemberSqlRow[];
    return rows.map(memberFromRow);
  }

  async getMembership(userId: string, workspaceId: string): Promise<WorkspaceMemberRow | null> {
    const row = this.db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(workspaceId, userId) as MemberSqlRow | undefined;
    return row ? memberFromRow(row) : null;
  }

  async getSyncDigest(workspaceId: string): Promise<SyncDigestRow> {
    return this.digestSync(workspaceId);
  }

  private digestSync(workspaceId: string): SyncDigestRow {
    const row = this.db.prepare('SELECT * FROM sync_digests WHERE workspace_id = ?').get(workspaceId) as
      | DigestSqlRow
      | undefined;
    if (row) return digestFromRow(row);
    const digest = freshSyncDigest(workspaceId);
    this.writeDigest(digest);
    return digest;
  }

  // ---- identity -------------------------------------------------------------------

  async createUser(input: CreateUserInput): Promise<UserRow> {
    const now = isoNow(this.now());
    this.db.prepare(
      'INSERT INTO users (id, gitlab_id, gitlab_username, email, name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(input.id, input.gitlabId ?? null, input.gitlabUsername ?? null, input.email, input.name, input.avatarUrl ?? null, now, now);
    return (await this.getUser(input.id))!;
  }

  async upsertUser(input: CreateUserInput): Promise<UserRow> {
    const now = isoNow(this.now());
    this.db.prepare(
      `INSERT INTO users (id, gitlab_id, gitlab_username, email, name, avatar_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         gitlab_id = COALESCE(excluded.gitlab_id, users.gitlab_id),
         gitlab_username = CASE WHEN ? THEN excluded.gitlab_username ELSE users.gitlab_username END,
         email = excluded.email,
         name = excluded.name,
         avatar_url = CASE WHEN ? THEN excluded.avatar_url ELSE users.avatar_url END,
         updated_at = excluded.updated_at`,
    ).run(input.id, input.gitlabId ?? null, input.gitlabUsername ?? null, input.email, input.name, input.avatarUrl ?? null, now, now,
      input.gitlabUsername === undefined ? 0 : 1, input.avatarUrl === undefined ? 0 : 1);
    return (await this.getUser(input.id))!;
  }

  async getUser(id: string): Promise<UserRow | null> {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserSqlRow | undefined;
    return row ? userFromRow(row) : null;
  }

  async issueApiKey(input: IssueApiKeyInput): Promise<{ apiKey: ApiKeyRow; secret: string }> {
    const secret = input.secret ?? mintApiKeySecret(input.kind);
    const keyHash = hashApiKey(secret);
    const select = this.db.prepare('SELECT * FROM api_keys WHERE key_hash = ?');
    const existing = select.get(keyHash) as ApiKeySqlRow | undefined;
    if (existing) return { apiKey: apiKeyFromRow(existing), secret };
    this.db.prepare(
      `INSERT INTO api_keys (id, key_hash, user_id, kind, device_label, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(apiKeyIdFromHash(keyHash), keyHash, input.userId, input.kind,
      input.deviceLabel ?? null, isoNow(this.now()), input.expiresAt ?? null);
    return { apiKey: apiKeyFromRow(select.get(keyHash) as ApiKeySqlRow), secret };
  }

  async revokeApiKey(secret: string, now: Date = this.now()): Promise<void> {
    this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE key_hash = ? AND revoked_at IS NULL')
      .run(isoNow(now), hashApiKey(secret));
  }

  async revokeAllUserKeys(userId: string, now: Date = this.now()): Promise<number> {
    const result = this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(isoNow(now), userId);
    return result.changes;
  }

  // ---- device flow + grants ------------------------------------------------------

  async createDeviceAuth(row: DeviceAuthRow): Promise<DeviceAuthRow> {
    this.db.prepare(
      `INSERT INTO device_auths (device_code_hash, user_code, gitlab_device_code_enc, key_id, verification_uri,
         verification_uri_complete, interval_s, status, user_id, created_at, expires_at, last_polled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.deviceCodeHash, row.userCode, row.gitlabDeviceCodeEnc, row.keyId, row.verificationUri, row.verificationUriComplete,
      row.intervalS, row.status, row.userId, row.createdAt, row.expiresAt, row.lastPolledAt);
    return (await this.getDeviceAuth(row.deviceCodeHash))!;
  }

  async getDeviceAuth(deviceCodeHash: string): Promise<DeviceAuthRow | null> {
    const row = this.db.prepare('SELECT * FROM device_auths WHERE device_code_hash = ?').get(deviceCodeHash) as
      | DeviceAuthSqlRow
      | undefined;
    return row ? deviceAuthFromRow(row) : null;
  }

  async updateDeviceAuth(
    deviceCodeHash: string,
    patch: Partial<Pick<DeviceAuthRow, 'status' | 'userId' | 'intervalS' | 'lastPolledAt'>>,
  ): Promise<DeviceAuthRow | null> {
    const existing = await this.getDeviceAuth(deviceCodeHash);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    this.db.prepare('UPDATE device_auths SET status = ?, user_id = ?, interval_s = ?, last_polled_at = ? WHERE device_code_hash = ?')
      .run(next.status, next.userId, next.intervalS, next.lastPolledAt, deviceCodeHash);
    return next;
  }

  async putOAuthGrant(row: OAuthGrantRow): Promise<void> {
    this.db.prepare(
      `INSERT INTO oauth_grants (user_id, access_token_enc, refresh_token_enc, key_id, access_expires_at, updated_at, scope)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         access_token_enc = excluded.access_token_enc, refresh_token_enc = excluded.refresh_token_enc,
         key_id = excluded.key_id, access_expires_at = excluded.access_expires_at, updated_at = excluded.updated_at,
         scope = excluded.scope`,
    ).run(row.userId, row.accessTokenEnc, row.refreshTokenEnc, row.keyId, row.accessExpiresAt, row.updatedAt, row.scope);
  }

  async getOAuthGrant(userId: string): Promise<OAuthGrantRow | null> {
    const row = this.db.prepare('SELECT * FROM oauth_grants WHERE user_id = ?').get(userId) as GrantSqlRow | undefined;
    if (!row || !row.access_token_enc || !row.key_id) return null;
    return {
      userId: row.user_id, accessTokenEnc: Buffer.from(row.access_token_enc),
      refreshTokenEnc: row.refresh_token_enc ? Buffer.from(row.refresh_token_enc) : null,
      keyId: row.key_id, accessExpiresAt: row.access_expires_at, updatedAt: row.updated_at, scope: row.scope ?? null,
    };
  }

  async deleteOAuthGrant(userId: string): Promise<void> {
    this.db.prepare('DELETE FROM oauth_grants WHERE user_id = ?').run(userId);
  }

  // ---- workspaces -----------------------------------------------------------------

  private insertWorkspace(input: CreateWorkspaceInput): void {
    this.db.prepare(
      `INSERT INTO workspaces (id, gitlab_kind, gitlab_id, name, icon_key, lifecycle_state, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(input.id, input.kind, input.gitlabId ?? null, input.name, input.iconKey ?? null,
      input.lifecycleState ?? 'active', isoNow(this.now()));
  }

  private patchWorkspace(id: string, patch: UpdateWorkspaceInput): void {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (patch.name !== undefined) { sets.push('name = ?'); values.push(patch.name); }
    if (patch.iconKey !== undefined) { sets.push('icon_key = ?'); values.push(patch.iconKey); }
    if (patch.lifecycleState !== undefined) { sets.push('lifecycle_state = ?'); values.push(patch.lifecycleState); }
    sets.push('updated_at = ?');
    values.push(isoNow(this.now()), id);
    this.db.prepare(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRow> {
    this.insertWorkspace(input);
    return (await this.getWorkspace(input.id))!;
  }

  async updateWorkspace(id: string, patch: UpdateWorkspaceInput): Promise<WorkspaceRow | null> {
    if (!(await this.getWorkspace(id))) return null;
    this.patchWorkspace(id, patch);
    return this.getWorkspace(id);
  }

  async getWorkspace(id: string): Promise<WorkspaceRow | null> {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceSqlRow | undefined;
    return row ? workspaceFromRow(row) : null;
  }

  private writeMember(input: UpsertMemberInput): void {
    const now = isoNow(this.now());
    this.db.prepare(
      `INSERT INTO workspace_members
         (workspace_id, user_id, member_id, role, gitlab_access_level, display_name, avatar_url, seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET
         role = excluded.role,
         gitlab_access_level = excluded.gitlab_access_level,
         display_name = COALESCE(excluded.display_name, workspace_members.display_name),
         avatar_url = COALESCE(excluded.avatar_url, workspace_members.avatar_url),
         seen_at = excluded.seen_at,
         updated_at = excluded.updated_at`,
    ).run(input.workspaceId, input.userId, deriveMemberId(input.userId, input.workspaceId), input.role, input.gitlabAccessLevel,
      input.displayName ?? null, input.avatarUrl ?? null, now, now);
  }

  async upsertMember(input: UpsertMemberInput): Promise<WorkspaceMemberRow> {
    this.writeMember(input);
    return (await this.getMembership(input.userId, input.workspaceId))!;
  }

  async listMembers(workspaceId: string): Promise<WorkspaceMemberRow[]> {
    const rows = this.db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ?').all(workspaceId) as MemberSqlRow[];
    return rows.map(memberFromRow);
  }

  async setMemberDisplayName(
    workspaceId: string,
    userId: string,
    displayName: string,
    effects: (previous: WorkspaceMemberRow, next: WorkspaceMemberRow) => SideEffects,
  ): Promise<WorkspaceMemberRow | null> {
    const run = this.db.transaction((): WorkspaceMemberRow | null => {
      const row = this.db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
        .get(workspaceId, userId) as MemberSqlRow | undefined;
      if (!row) return null;
      const previous = memberFromRow(row);
      const at = isoNow(this.now());
      this.db.prepare('UPDATE workspace_members SET display_name = ?, updated_at = ? WHERE workspace_id = ? AND user_id = ?')
        .run(displayName, at, workspaceId, userId);
      const next: WorkspaceMemberRow = { ...previous, displayName, updatedAt: at };
      this.applyEffects(effects(previous, next));
      return next;
    });
    return run.immediate();
  }

  private bumpDigestSync(workspaceId: string, face: SyncDigestFace): SyncDigestRow {
    const digest = { ...this.digestSync(workspaceId), [face]: newDigestToken() };
    this.writeDigest(digest);
    return digest;
  }

  async bumpSyncDigest(workspaceId: string, face: SyncDigestFace): Promise<SyncDigestRow> {
    return this.bumpDigestSync(workspaceId, face);
  }

  private writeDigest(d: SyncDigestRow): void {
    this.db.prepare(
      `INSERT INTO sync_digests (workspace_id, catalog_token, members_token, context_token)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         catalog_token = excluded.catalog_token, members_token = excluded.members_token,
         context_token = excluded.context_token`,
    ).run(d.workspaceId, d.catalogToken, d.membersToken, d.contextToken);
  }

  // ---- outbox / audit -------------------------------------------------------------

  private insertOutbox(event: OutboxEventInput): OutboxRow {
    const createdAt = isoNow(this.now());
    const result = this.db.prepare(
      `INSERT INTO events_outbox (workspace_id, user_id, topic, event_name, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(event.workspaceId, event.userId, event.topic, event.eventName, JSON.stringify(event.payload), createdAt);
    return { ...event, id: Number(result.lastInsertRowid), createdAt, publishedAt: null };
  }

  private insertAudit(entry: AuditInput): void {
    this.db.prepare(
      `INSERT INTO audit_log (at, actor_user_id, actor_member_id, workspace_id, action, target, ip, user_agent, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(isoNow(this.now()), entry.actorUserId, entry.actorMemberId ?? null, entry.workspaceId ?? null, entry.action, entry.target ?? null,
      entry.ip ?? null, entry.userAgent ?? null, entry.details ? JSON.stringify(entry.details) : null);
  }

  async applyBatch(batch: StoreBatch): Promise<{ outbox: OutboxRow[] }> {
    // One transaction: the mutation and its outbox rows commit or roll back together.
    const run = this.db.transaction((): OutboxRow[] => {
      for (const op of batch.workspaces ?? []) {
        if ('create' in op) this.insertWorkspace(op.create);
        else this.patchWorkspace(op.update.id, op.update);
      }
      for (const member of batch.members ?? []) this.writeMember(member);
      for (const { workspaceId, userId } of batch.memberDeletes ?? []) {
        this.db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(workspaceId, userId);
      }
      for (const bump of batch.digestBumps ?? []) this.bumpDigestSync(bump.workspaceId, bump.face);
      for (const entry of batch.audit ?? []) this.insertAudit(entry);
      return (batch.outbox ?? []).map((event) => this.insertOutbox(event));
    });
    return { outbox: run() };
  }

  async listUnpublishedOutbox(limit = 500): Promise<OutboxRow[]> {
    const rows = this.db.prepare('SELECT * FROM events_outbox WHERE published_at IS NULL ORDER BY id LIMIT ?')
      .all(limit) as OutboxSqlRow[];
    return rows.map(outboxFromRow);
  }

  async markOutboxPublished(ids: number[], now: Date = this.now()): Promise<void> {
    if (ids.length === 0) return;
    const stmt = this.db.prepare('UPDATE events_outbox SET published_at = ? WHERE id = ? AND published_at IS NULL');
    const at = isoNow(now);
    this.db.transaction(() => {
      for (const id of ids) stmt.run(at, id);
    })();
  }

  async listAudit(workspaceId?: string): Promise<AuditRow[]> {
    const rows = (workspaceId === undefined
      ? this.db.prepare('SELECT * FROM audit_log ORDER BY id').all()
      : this.db.prepare('SELECT * FROM audit_log WHERE workspace_id = ? ORDER BY id').all(workspaceId)) as AuditSqlRow[];
    return rows.map(auditFromRow);
  }

  async queryAudit(query: AuditQuery): Promise<AuditRow[]> {
    // Mirrors memory-store.ts matchesAuditQuery clause for clause. ISO-8601 UTC
    // strings compare lexicographically, so `at >= since` is a string compare.
    const where: string[] = [];
    const values: unknown[] = [];
    if (query.afterId != null) { where.push('id > ?'); values.push(query.afterId); }
    if (query.since) { where.push('at >= ?'); values.push(new Date(Date.parse(query.since)).toISOString()); }
    if (query.until) { where.push('at < ?'); values.push(new Date(Date.parse(query.until)).toISOString()); }
    if (query.actorUserId) { where.push('actor_user_id = ?'); values.push(query.actorUserId); }
    const actions = auditQueryActions(query);
    if (actions) { where.push(`action IN (${actions.map(() => '?').join(', ')})`); values.push(...actions); }
    if (query.daemonInstanceId) { where.push("json_extract(details, '$.daemonInstanceId') = ?"); values.push(query.daemonInstanceId); }
    if (query.runId) { where.push("json_extract(details, '$.runId') = ?"); values.push(query.runId); }
    if (query.visibility.kind === 'scoped') {
      const scope = ['actor_user_id = ?'];
      values.push(query.visibility.ownActorUserId);
      if (query.visibility.workspaceIds.length > 0) {
        scope.push(`workspace_id IN (${query.visibility.workspaceIds.map(() => '?').join(', ')})`);
        values.push(...query.visibility.workspaceIds);
      }
      where.push(`(${scope.join(' OR ')})`);
    }
    values.push(query.limit);
    const sql = `SELECT * FROM audit_log${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id LIMIT ?`;
    const rows = this.db.prepare(sql).all(...values) as AuditSqlRow[];
    return rows.map(auditFromRow);
  }

  async appendAudit(entry: AuditInput): Promise<void> {
    this.insertAudit(entry);
  }

  // ---- resources ------------------------------------------------------------------

  private applyEffects(effects: SideEffects): void {
    for (const bump of effects.digestBumps ?? []) this.bumpDigestSync(bump.workspaceId, bump.face);
    for (const entry of effects.audit ?? []) this.insertAudit(entry);
    for (const event of effects.outbox ?? []) this.insertOutbox(event);
  }

  private resourceRowSync(workspaceId: string, resourceId: string, includeDeleted: boolean): ResourceRow | null {
    const row = this.db.prepare('SELECT * FROM resources WHERE workspace_id = ? AND resource_id = ?')
      .get(workspaceId, resourceId) as ResourceSqlRow | undefined;
    if (!row) return null;
    if (row.deleted_at && !includeDeleted) return null;
    return resourceFromRow(row);
  }

  async getResource(workspaceId: string, resourceId: string, options?: { includeDeleted?: boolean }): Promise<ResourceRow | null> {
    return this.resourceRowSync(workspaceId, resourceId, options?.includeDeleted === true);
  }

  async listResources(workspaceId: string): Promise<ResourceRow[]> {
    const rows = this.db.prepare(
      'SELECT * FROM resources WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY created_at, resource_id',
    ).all(workspaceId) as ResourceSqlRow[];
    return rows.map(resourceFromRow);
  }

  async getResourceVersion(workspaceId: string, resourceId: string, version: number): Promise<ResourceVersionRow | null> {
    const row = this.db.prepare('SELECT * FROM resource_versions WHERE workspace_id = ? AND resource_id = ? AND version = ?')
      .get(workspaceId, resourceId, version) as ResourceVersionSqlRow | undefined;
    return row ? versionFromRow(row) : null;
  }

  async getResourceVersionById(workspaceId: string, resourceId: string, versionId: string): Promise<ResourceVersionRow | null> {
    const row = this.db.prepare('SELECT * FROM resource_versions WHERE workspace_id = ? AND resource_id = ? AND version_id = ?')
      .get(workspaceId, resourceId, versionId) as ResourceVersionSqlRow | undefined;
    return row ? versionFromRow(row) : null;
  }

  async publishVersion(
    input: PublishVersionInput,
    options: PublishVersionOptions,
    effects: (result: { resource: ResourceRow; version: ResourceVersionRow; created: boolean; teamProjects: TeamProjectRow[] }) => SideEffects,
  ): Promise<PublishVersionResult> {
    // IMMEDIATE transaction: the read of published_version and the write of
    // version+1 happen under one write lock, so two concurrent publishers
    // cannot both pass the CAS check (PLAN §3.4 `SELECT ... FOR UPDATE`).
    const run = this.db.transaction((): PublishVersionResult => {
      const previous = this.resourceRowSync(input.workspaceId, input.resourceId, true);
      if (previous?.deletedAt) return { kind: 'not_found' };
      if (previous && previous.kind !== input.kind) return { kind: 'kind_conflict', storedKind: previous.kind };
      if (previous && !options.actorCanManageAll && previous.ownerMemberId !== input.actorMemberId) {
        return { kind: 'forbidden', ownerMemberId: previous.ownerMemberId };
      }
      const current = previous?.publishedVersion ?? 0;
      if (input.expectedVersion !== null && input.expectedVersion !== current) {
        return { kind: 'conflict', publishedVersion: current };
      }
      const at = isoNow(this.now());
      const version = current + 1;
      const versionId = versionIdFor(version, input.manifestDigest);
      const metadata = input.metadata === undefined ? (previous?.metadata ?? null) : input.metadata;
      this.db.prepare(
        `INSERT INTO resource_versions
           (workspace_id, resource_id, version, version_id, manifest, manifest_digest, entry_count, created_by_member_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.workspaceId, input.resourceId, version, versionId, JSON.stringify(input.manifest), input.manifestDigest,
        input.manifest.length, input.actorMemberId, at);
      if (previous) {
        const updated = this.db.prepare(
          `UPDATE resources SET metadata = ?, published_version = ?, published_version_id = ?, manifest_digest = ?,
             manifest_entry_count = ?, updated_at = ?
           WHERE workspace_id = ? AND resource_id = ? AND published_version = ? AND deleted_at IS NULL`,
        ).run(metadata ? JSON.stringify(metadata) : null, version, versionId, input.manifestDigest, input.manifest.length, at,
          input.workspaceId, input.resourceId, current);
        // Cannot happen under the IMMEDIATE lock, but a silent no-op here would
        // leave a version row pointing past the published ref: abort loudly.
        if (updated.changes !== 1) throw new Error(`publish lost the CAS race on ${input.resourceId}`);
      } else {
        this.db.prepare(
          `INSERT INTO resources
             (workspace_id, resource_id, kind, owner_member_id, metadata, published_version, published_version_id,
              manifest_digest, manifest_entry_count, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(input.workspaceId, input.resourceId, input.kind, input.actorMemberId, metadata ? JSON.stringify(metadata) : null,
          version, versionId, input.manifestDigest, input.manifest.length, at, at);
      }
      const resource = this.resourceRowSync(input.workspaceId, input.resourceId, false)!;
      const versionRow = versionFromRow(
        this.db.prepare('SELECT * FROM resource_versions WHERE workspace_id = ? AND resource_id = ? AND version = ?')
          .get(input.workspaceId, input.resourceId, version) as ResourceVersionSqlRow,
      );
      const teamProjects = this.teamProjectsByResourceSync(input.workspaceId, input.resourceId);
      const result = { resource, version: versionRow, created: !previous, teamProjects };
      this.applyEffects(effects(result));
      return { kind: 'published', ...result };
    });
    return run.immediate();
  }

  async tombstoneResource(
    workspaceId: string,
    resourceId: string,
    actor: { memberId: string; canManageAll: boolean },
    effects: (resource: ResourceRow) => SideEffects,
  ): Promise<TombstoneResult> {
    const run = this.db.transaction((): TombstoneResult => {
      const row = this.resourceRowSync(workspaceId, resourceId, true);
      if (!row) return { kind: 'not_found' };
      if (row.deletedAt) return { kind: 'already_removed' };
      if (!actor.canManageAll && row.ownerMemberId !== actor.memberId) return { kind: 'forbidden', ownerMemberId: row.ownerMemberId };
      const at = isoNow(this.now());
      this.db.prepare('UPDATE resources SET deleted_at = ?, updated_at = ? WHERE workspace_id = ? AND resource_id = ? AND deleted_at IS NULL')
        .run(at, at, workspaceId, resourceId);
      const snapshot: ResourceRow = { ...row, deletedAt: at, updatedAt: at };
      this.applyEffects(effects(snapshot));
      return { kind: 'removed', resource: snapshot };
    });
    return run.immediate();
  }

  // ---- team projects ---------------------------------------------------------------

  private teamProjectSync(workspaceId: string, projectId: string): TeamProjectRow | null {
    const row = this.db.prepare('SELECT * FROM team_projects WHERE workspace_id = ? AND project_id = ?')
      .get(workspaceId, projectId) as TeamProjectSqlRow | undefined;
    return row ? teamProjectFromRow(row) : null;
  }

  private teamProjectsByResourceSync(workspaceId: string, resourceId: string): TeamProjectRow[] {
    const rows = this.db.prepare(
      'SELECT * FROM team_projects WHERE workspace_id = ? AND resource_id = ? ORDER BY created_at, project_id',
    ).all(workspaceId, resourceId) as TeamProjectSqlRow[];
    return rows.map(teamProjectFromRow);
  }

  async getTeamProject(workspaceId: string, projectId: string): Promise<TeamProjectRow | null> {
    return this.teamProjectSync(workspaceId, projectId);
  }

  async listTeamProjects(workspaceId: string): Promise<TeamProjectRow[]> {
    const rows = this.db.prepare('SELECT * FROM team_projects WHERE workspace_id = ? ORDER BY created_at, project_id')
      .all(workspaceId) as TeamProjectSqlRow[];
    return rows.map(teamProjectFromRow);
  }

  async listTeamProjectsByResource(workspaceId: string, resourceId: string): Promise<TeamProjectRow[]> {
    return this.teamProjectsByResourceSync(workspaceId, resourceId);
  }

  async upsertTeamProject(
    input: UpsertTeamProjectInput,
    options: { actorCanManageAll: boolean },
    effects: (row: TeamProjectRow, created: boolean) => SideEffects,
  ): Promise<UpsertTeamProjectResult> {
    const run = this.db.transaction((): UpsertTeamProjectResult => {
      const previous = this.teamProjectSync(input.workspaceId, input.projectId);
      if (previous && !options.actorCanManageAll && previous.ownerMemberId !== input.actorMemberId) {
        return { kind: 'forbidden', ownerMemberId: previous.ownerMemberId };
      }
      const at = isoNow(this.now());
      const next: TeamProjectRow = {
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
      this.db.prepare(
        `INSERT INTO team_projects
           (id, workspace_id, project_id, resource_id, owner_member_id, display_name, sync_state, last_synced_version_id,
            published_version_id, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT (workspace_id, project_id) DO UPDATE SET
           resource_id = excluded.resource_id, display_name = excluded.display_name, sync_state = excluded.sync_state,
           last_synced_version_id = excluded.last_synced_version_id, metadata = excluded.metadata, updated_at = excluded.updated_at`,
      ).run(next.id, next.workspaceId, next.projectId, next.resourceId, next.ownerMemberId, next.displayName, next.syncState,
        next.lastSyncedVersionId, next.metadata ? JSON.stringify(next.metadata) : null, next.createdAt, next.updatedAt);
      this.applyEffects(effects(next, !previous));
      return { kind: 'upserted', row: next, created: !previous };
    });
    return run.immediate();
  }

  async removeTeamProject(
    workspaceId: string,
    projectId: string,
    actor: { memberId: string; canManageAll: boolean },
    effects: (row: TeamProjectRow) => SideEffects,
  ): Promise<RemoveTeamProjectResult> {
    const run = this.db.transaction((): RemoveTeamProjectResult => {
      const row = this.teamProjectSync(workspaceId, projectId);
      if (!row) return { kind: 'not_found' };
      if (!actor.canManageAll && row.ownerMemberId !== actor.memberId) return { kind: 'forbidden', ownerMemberId: row.ownerMemberId };
      this.db.prepare('DELETE FROM team_projects WHERE workspace_id = ? AND project_id = ?').run(workspaceId, projectId);
      this.applyEffects(effects(row));
      return { kind: 'removed', row };
    });
    return run.immediate();
  }

  // ---- pull receipts ---------------------------------------------------------------

  async createPullReceipt(row: PullReceiptRow, effects?: SideEffects): Promise<void> {
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO pull_receipts
           (nonce, workspace_id, project_id, resource_id, viewer_member_id, owner_member_id, version, version_id,
            manifest_digest, authorized_at, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(row.nonce, row.workspaceId, row.projectId, row.resourceId, row.viewerMemberId, row.ownerMemberId, row.version,
        row.versionId, row.manifestDigest, row.authorizedAt, row.expiresAt, row.consumedAt);
      if (effects) this.applyEffects(effects);
    }).immediate();
  }

  async getPullReceipt(nonce: string): Promise<PullReceiptRow | null> {
    const row = this.db.prepare('SELECT * FROM pull_receipts WHERE nonce = ?').get(nonce) as PullReceiptSqlRow | undefined;
    if (!row) return null;
    return {
      nonce: row.nonce, workspaceId: row.workspace_id, projectId: row.project_id, resourceId: row.resource_id ?? '',
      viewerMemberId: row.viewer_member_id, ownerMemberId: row.owner_member_id ?? '', version: row.version,
      versionId: row.version_id ?? '', manifestDigest: row.manifest_digest ?? '', authorizedAt: row.authorized_at ?? '',
      expiresAt: row.expires_at, consumedAt: row.consumed_at,
    };
  }

  async consumePullReceipt(nonce: string, now: Date = this.now()): Promise<boolean> {
    const result = this.db.prepare('UPDATE pull_receipts SET consumed_at = ? WHERE nonce = ? AND consumed_at IS NULL')
      .run(isoNow(now), nonce);
    return result.changes === 1;
  }

  // ---- messages (F14f §5.2) ---------------------------------------------------------

  async createMessages(rows: CreateMessageInput[], options: { dedupeMs: number }, effects?: SideEffects): Promise<MessageRow[]> {
    const run = this.db.transaction((): MessageRow[] => {
      const inserted: MessageRow[] = [];
      for (const row of rows) {
        if (row.messageKey) {
          const existing = this.db.prepare('SELECT published_at FROM messages WHERE user_id = ? AND message_key = ? ORDER BY published_at DESC LIMIT 1')
            .get(row.userId, row.messageKey) as { published_at: string } | undefined;
          if (existing && Math.abs(Date.parse(row.publishedAt) - Date.parse(existing.published_at)) < options.dedupeMs) continue;
        }
        this.db.prepare(
          `INSERT INTO messages (id, user_id, workspace_id, message_key, type_name, title, body, cta_label, cta_url, payload, published_at, read_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(row.id, row.userId, row.workspaceId, row.messageKey, row.typeName, row.title, row.body, row.ctaLabel, row.ctaUrl, row.payload ? JSON.stringify(row.payload) : null, row.publishedAt);
        inserted.push({ ...row, readAt: null });
      }
      if (inserted.length > 0 && effects) this.applyEffects(effects);
      return inserted;
    });
    return run.immediate();
  }

  async listMessages(userId: string, options: ListMessagesOptions = {}): Promise<MessageRow[]> {
    const filter = options.filter ?? 'all';
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const where = ['user_id = ?'];
    const args: unknown[] = [userId];
    if (filter === 'unread') where.push('read_at IS NULL');
    if (filter === 'read') where.push('read_at IS NOT NULL');
    if (options.before) { where.push('(published_at < ? OR (published_at = ? AND id < ?))'); args.push(options.before.publishedAt, options.before.publishedAt, options.before.id); }
    const rows = this.db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY published_at DESC, id DESC LIMIT ?`).all(...args, limit) as MessageSqlRow[];
    return rows.map(messageFromRow);
  }

  async countUnreadMessages(userId: string): Promise<number> {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND read_at IS NULL').get(userId) as { n: number };
    return Number(row.n);
  }

  async markMessageRead(userId: string, id: string, at: string): Promise<MessageRow | null> {
    this.db.prepare('UPDATE messages SET read_at = ? WHERE user_id = ? AND id = ? AND read_at IS NULL').run(at, userId, id);
    const row = this.db.prepare('SELECT * FROM messages WHERE user_id = ? AND id = ?').get(userId, id) as MessageSqlRow | undefined;
    return row ? messageFromRow(row) : null;
  }

  async markAllMessagesRead(userId: string, at: string): Promise<number> {
    return Number(this.db.prepare('UPDATE messages SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(at, userId).changes);
  }

  // ---- comments ---------------------------------------------------------------------

  private commentSync(workspaceId: string, projectId: string, id: string): CommentRow | null {
    const row = this.db.prepare('SELECT * FROM comments WHERE workspace_id = ? AND project_id = ? AND id = ?')
      .get(workspaceId, projectId, id) as CommentSqlRow | undefined;
    return row ? commentFromRow(row) : null;
  }

  private latestSeqSync(workspaceId: string, projectId: string): number {
    const row = this.db.prepare('SELECT latest_seq FROM comment_seq WHERE workspace_id = ? AND project_id = ?')
      .get(workspaceId, projectId) as { latest_seq: number } | undefined;
    return row ? Number(row.latest_seq) : 0;
  }

  async pushComment(
    input: PushCommentInput,
    effects: (result: { row: CommentRow; created: boolean }) => SideEffects,
  ): Promise<PushCommentResult> {
    // IMMEDIATE transaction: latest_seq read + seq+1 write under one write lock
    // so two concurrent pushes to a project never share a seq (PLAN §3.2).
    const run = this.db.transaction((): PushCommentResult => {
      const id = String(input.comment.id);
      const previous = this.commentSync(input.workspaceId, input.projectId, id);
      const latest = this.latestSeqSync(input.workspaceId, input.projectId);
      const decision = decideCommentWrite(input, previous, latest, this.now());
      if (decision.kind === 'keep_tombstone') return { kind: 'tombstoned', row: decision.row };
      const row = decision.row;
      this.db.prepare(
        `INSERT INTO comments (workspace_id, project_id, id, seq, body, deleted, updated_at, server_received_at, author_member_id, ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, project_id, id) DO UPDATE SET
           seq = excluded.seq, body = excluded.body, deleted = excluded.deleted, updated_at = excluded.updated_at,
           server_received_at = excluded.server_received_at, author_member_id = excluded.author_member_id, ref = excluded.ref`,
      ).run(row.workspaceId, row.projectId, row.id, row.seq, JSON.stringify(row.body), row.deleted ? 1 : 0, row.updatedAt,
        row.serverReceivedAt, row.authorMemberId, row.ref ?? null);
      this.db.prepare(
        `INSERT INTO comment_seq (workspace_id, project_id, latest_seq) VALUES (?, ?, ?)
         ON CONFLICT (workspace_id, project_id) DO UPDATE SET latest_seq = excluded.latest_seq`,
      ).run(row.workspaceId, row.projectId, row.seq);
      this.applyEffects(effects({ row, created: decision.created }));
      return { kind: 'stored', row, created: decision.created };
    });
    return run.immediate();
  }

  async listCommentsSince(workspaceId: string, projectId: string, sinceSeq: number, filter: { ref?: string | null } = {}): Promise<CommentRow[]> {
    // F14e K5: `ref IS ?` matches NULL for legacy/default rows and the exact line otherwise.
    const rows = filter.ref === undefined
      ? this.db.prepare('SELECT * FROM comments WHERE workspace_id = ? AND project_id = ? AND seq > ? ORDER BY seq').all(workspaceId, projectId, sinceSeq) as CommentSqlRow[]
      : this.db.prepare('SELECT * FROM comments WHERE workspace_id = ? AND project_id = ? AND seq > ? AND ref IS ? ORDER BY seq').all(workspaceId, projectId, sinceSeq, filter.ref) as CommentSqlRow[];
    return rows.map(commentFromRow);
  }

  async latestCommentSeq(workspaceId: string, projectId: string): Promise<number> {
    return this.latestSeqSync(workspaceId, projectId);
  }

  async getComment(workspaceId: string, projectId: string, id: string): Promise<CommentRow | null> {
    return this.commentSync(workspaceId, projectId, id);
  }

  // ---- browser login (F10b) --------------------------------------------------------------

  async createBrowserSession(row: CreateBrowserSessionInput): Promise<void> {
    this.db.prepare(
      `INSERT INTO browser_sessions (code_hash, code_challenge, user_id, redirect_uri, device_label, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.codeHash, row.codeChallenge, row.userId, row.redirectUri, row.deviceLabel, row.createdAt, row.expiresAt);
  }

  async consumeBrowserSession(codeHash: string, now: Date): Promise<ConsumeBrowserSessionOutcome> {
    const run = this.db.transaction((): ConsumeBrowserSessionOutcome => {
      const raw = this.db.prepare('SELECT * FROM browser_sessions WHERE code_hash = ?').get(codeHash) as BrowserSessionSqlRow | undefined;
      if (!raw) return { kind: 'not_found' };
      const row = browserSessionFromRow(raw);
      const decision = decideBrowserSessionConsume(row, now);
      if (decision === 'already_consumed') return { kind: 'already_consumed' };
      const at = isoNow(now);
      if (decision === 'expired') {
        this.db.prepare("UPDATE browser_sessions SET consumed_at = ?, consumed_result = 'expired' WHERE code_hash = ? AND consumed_at IS NULL").run(at, codeHash);
        return { kind: 'expired' };
      }
      const result = this.db.prepare('UPDATE browser_sessions SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL').run(at, codeHash);
      // The read and the write sit in one immediate transaction, so a second
      // consumer cannot slip in between; a zero here would be a store bug.
      if (result.changes !== 1) throw new Error(`browser session ${codeHash.slice(0, 8)} burned twice`);
      return { kind: 'consumed', row: { ...row, consumedAt: at } };
    });
    return run.immediate();
  }

  async finishBrowserSession(codeHash: string, result: FinishBrowserSessionInput): Promise<void> {
    this.db.transaction(() => {
      const changes = result.kind === 'exchanged'
        ? this.db.prepare("UPDATE browser_sessions SET control_key_id = ?, runtime_key_id = ?, consumed_result = 'exchanged' WHERE code_hash = ? AND consumed_at IS NOT NULL")
          .run(result.controlKeyId, result.runtimeKeyId, codeHash).changes
        : this.db.prepare('UPDATE browser_sessions SET consumed_result = ? WHERE code_hash = ? AND consumed_at IS NOT NULL')
          .run(result.kind, codeHash).changes;
      if (changes !== 1) throw new Error('browser session was not consumed');
      if (result.effects) this.applyEffects(result.effects);
    }).immediate();
  }

  async purgeBrowserSessions(olderThan: Date): Promise<number> {
    // Exchanged rows carry the pair linkage sibling revocation (I9) depends
    // on; keep them for the life of the keys. Only never-exchanged rows expire.
    return this.db.prepare('DELETE FROM browser_sessions WHERE expires_at < ? AND control_key_id IS NULL').run(isoNow(olderThan)).changes;
  }

  // ---- key self-service (F10b) ------------------------------------------------------------

  async listUserKeys(userId: string, now: Date): Promise<ApiKeyRow[]> {
    const rows = this.db.prepare(
      `SELECT * FROM api_keys WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC, id DESC`,
    ).all(userId, isoNow(now)) as ApiKeySqlRow[];
    return rows.map(apiKeyFromRow);
  }

  async revokeApiKeyById(
    userId: string,
    keyId: string,
    now: Date,
    effects: (row: ApiKeyRow, sibling: boolean) => SideEffects,
  ): Promise<ApiKeyRow[]> {
    const run = this.db.transaction((): ApiKeyRow[] => {
      const select = this.db.prepare('SELECT * FROM api_keys WHERE id = ? AND revoked_at IS NULL');
      const target = select.get(keyId) as ApiKeySqlRow | undefined;
      if (!target || target.user_id !== userId) return [];
      const links = this.db.prepare('SELECT control_key_id, runtime_key_id FROM browser_sessions WHERE control_key_id = ? OR runtime_key_id = ?')
        .all(keyId, keyId) as Array<Pick<BrowserSessionSqlRow, 'control_key_id' | 'runtime_key_id'>>;
      const siblings = browserSessionSiblings(links.map((l) => ({ controlKeyId: l.control_key_id, runtimeKeyId: l.runtime_key_id })), keyId);
      const at = isoNow(now);
      const update = this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');
      const revoked: ApiKeyRow[] = [];
      for (const [id, sibling] of [[keyId, false] as const, ...siblings.map((id) => [id, true] as const)]) {
        const raw = select.get(id) as ApiKeySqlRow | undefined;
        if (!raw) continue;
        if (update.run(at, id).changes !== 1) continue;
        const row = { ...apiKeyFromRow(raw), revokedAt: at };
        revoked.push(row);
        this.applyEffects(effects(row, sibling));
      }
      return revoked;
    });
    return run.immediate();
  }

  // ---- user settings / secrets (F11a) -------------------------------------------------------

  async listUserSecrets(userId: string): Promise<UserSecretMeta[]> {
    const rows = this.db.prepare(
      'SELECT user_id, name, tail, key_id, created_at, updated_at FROM user_secrets WHERE user_id = ? ORDER BY name',
    ).all(userId) as UserSecretMetaSqlRow[];
    return rows.map(userSecretMetaFromRow);
  }

  async getUserSecrets(userId: string, names: readonly string[]): Promise<UserSecretRow[]> {
    if (names.length === 0) return [];
    const placeholders = names.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT * FROM user_secrets WHERE user_id = ? AND name IN (${placeholders}) ORDER BY name`)
      .all(userId, ...names) as UserSecretSqlRow[];
    return rows.map(userSecretFromRow);
  }

  async putUserSecret(
    row: { userId: string; name: string; valueEnc: Buffer; keyId: string; tail: string },
    now: Date,
    effects: (meta: UserSecretMeta, created: boolean) => SideEffects,
  ): Promise<{ meta: UserSecretMeta; created: boolean }> {
    const run = this.db.transaction((): { meta: UserSecretMeta; created: boolean } => {
      const existing = this.db.prepare('SELECT created_at FROM user_secrets WHERE user_id = ? AND name = ?')
        .get(row.userId, row.name) as { created_at: string } | undefined;
      const created = !existing;
      const at = isoNow(now);
      this.db.prepare(
        `INSERT INTO user_secrets (user_id, name, value_enc, key_id, tail, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, name) DO UPDATE SET
           value_enc = excluded.value_enc, key_id = excluded.key_id, tail = excluded.tail, updated_at = excluded.updated_at`,
      ).run(row.userId, row.name, row.valueEnc, row.keyId, row.tail, at, at);
      const meta: UserSecretMeta = {
        userId: row.userId, name: row.name, tail: row.tail, keyId: row.keyId,
        createdAt: existing?.created_at ?? at, updatedAt: at,
      };
      this.applyEffects(effects(meta, created));
      return { meta, created };
    });
    return run.immediate();
  }

  async deleteUserSecret(userId: string, name: string, effects: (meta: UserSecretMeta) => SideEffects): Promise<UserSecretMeta | null> {
    const run = this.db.transaction((): UserSecretMeta | null => {
      const raw = this.db.prepare('SELECT user_id, name, tail, key_id, created_at, updated_at FROM user_secrets WHERE user_id = ? AND name = ?')
        .get(userId, name) as UserSecretMetaSqlRow | undefined;
      if (!raw) return null;
      const result = this.db.prepare('DELETE FROM user_secrets WHERE user_id = ? AND name = ?').run(userId, name);
      if (result.changes !== 1) throw new Error('user secret vanished inside its own transaction');
      const meta = userSecretMetaFromRow(raw);
      this.applyEffects(effects(meta));
      return meta;
    });
    return run.immediate();
  }

  async getUserSettings(userId: string): Promise<UserSettingsRow | null> {
    const raw = this.db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as UserSettingsSqlRow | undefined;
    return raw ? userSettingsFromRow(raw) : null;
  }

  async putUserSettings(
    userId: string,
    settingsJson: string,
    expectedRevision: number,
    now: Date,
    effects: (row: UserSettingsRow) => SideEffects,
  ): Promise<PutUserSettingsOutcome> {
    const run = this.db.transaction((): PutUserSettingsOutcome => {
      const current = this.db.prepare('SELECT revision FROM user_settings WHERE user_id = ?').get(userId) as { revision: number } | undefined;
      const live = current ? Number(current.revision) : 0;
      if (live !== expectedRevision) return { kind: 'conflict', revision: live };
      const at = isoNow(now);
      if (expectedRevision === 0) {
        this.db.prepare('INSERT INTO user_settings (user_id, settings_json, revision, updated_at) VALUES (?, ?, 1, ?)').run(userId, settingsJson, at);
      } else {
        const result = this.db.prepare(
          'UPDATE user_settings SET settings_json = ?, revision = revision + 1, updated_at = ? WHERE user_id = ? AND revision = ?',
        ).run(settingsJson, at, userId, expectedRevision);
        // The read and the write share one immediate transaction; a miss here is a store bug, not a race.
        if (result.changes !== 1) throw new Error('user settings CAS write missed inside its own transaction');
      }
      const row: UserSettingsRow = { userId, settingsJson, revision: expectedRevision + 1, updatedAt: at };
      this.applyEffects(effects(row));
      return { kind: 'ok', revision: row.revision, updatedAt: at };
    });
    return run.immediate();
  }

  // ---- user credential files (F15) --------------------------------------------------------

  async listUserCredentialFiles(userId: string): Promise<UserCredentialFileMeta[]> {
    const rows = this.db.prepare(`SELECT ${UCF_META_COLUMNS} FROM user_credential_files WHERE user_id = ? ORDER BY agent, file_key`)
      .all(userId) as UserCredentialFileSqlRow[];
    return rows.map(userCredentialFileMetaFromRow);
  }

  async getUserCredentialFiles(userId: string, agent: string): Promise<UserCredentialFileRow[]> {
    const rows = this.db.prepare('SELECT * FROM user_credential_files WHERE user_id = ? AND agent = ? ORDER BY file_key')
      .all(userId, agent) as UserCredentialFileSqlRow[];
    return rows.map(userCredentialFileFromRow);
  }

  async putUserCredentialFile(
    row: PutUserCredentialFileInput,
    now: Date,
    expectedRevision: number | null,
    maxRows: number,
    effects: (meta: UserCredentialFileMeta, created: boolean) => SideEffects,
  ): Promise<PutUserCredentialFileOutcome> {
    const run = this.db.transaction((): PutUserCredentialFileOutcome => {
      const existing = this.db.prepare(`SELECT ${UCF_META_COLUMNS} FROM user_credential_files WHERE user_id = ? AND agent = ? AND file_key = ?`)
        .get(row.userId, row.agent, row.fileKey) as UserCredentialFileSqlRow | undefined;
      const at = isoNow(now);
      if (expectedRevision !== null) {
        if (!existing) return { kind: 'conflict', currentRevision: 0, fingerprint: '' };
        if (Number(existing.revision) !== expectedRevision) return { kind: 'conflict', currentRevision: Number(existing.revision), fingerprint: existing.fingerprint };
      }
      if (!existing) {
        const count = this.db.prepare('SELECT COUNT(*) AS n FROM user_credential_files WHERE user_id = ?').get(row.userId) as { n: number };
        if (Number(count.n) >= maxRows) return { kind: 'quota' };
        this.db.prepare(
          `INSERT INTO user_credential_files (user_id, agent, file_key, method, value_enc, key_id, bytes, fingerprint, revision, updated_by, disabled_reason, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?)`,
        ).run(row.userId, row.agent, row.fileKey, row.method, row.valueEnc, row.keyId, row.bytes, row.fingerprint, row.updatedBy, at, at);
      } else {
        const result = this.db.prepare(
          `UPDATE user_credential_files SET method = ?, value_enc = ?, key_id = ?, bytes = ?, fingerprint = ?, revision = revision + 1, updated_by = ?, updated_at = ?
           WHERE user_id = ? AND agent = ? AND file_key = ? AND revision = ?`,
        ).run(row.method, row.valueEnc, row.keyId, row.bytes, row.fingerprint, row.updatedBy, at, row.userId, row.agent, row.fileKey, Number(existing.revision));
        if (result.changes !== 1) throw new Error('user credential file CAS write missed inside its own transaction');
      }
      const meta: UserCredentialFileMeta = {
        userId: row.userId, agent: row.agent, fileKey: row.fileKey, method: row.method, keyId: row.keyId, bytes: row.bytes,
        fingerprint: row.fingerprint, revision: existing ? Number(existing.revision) + 1 : 1, updatedBy: row.updatedBy,
        disabledReason: existing?.disabled_reason ?? null, createdAt: existing?.created_at ?? at, updatedAt: at,
      };
      this.applyEffects(effects(meta, !existing));
      return { kind: 'ok', meta, created: !existing };
    });
    return run.immediate();
  }

  async deleteUserCredentialFile(userId: string, agent: string, fileKey: string, effects: (meta: UserCredentialFileMeta) => SideEffects): Promise<UserCredentialFileMeta | null> {
    const run = this.db.transaction((): UserCredentialFileMeta | null => {
      const raw = this.db.prepare(`SELECT ${UCF_META_COLUMNS} FROM user_credential_files WHERE user_id = ? AND agent = ? AND file_key = ?`)
        .get(userId, agent, fileKey) as UserCredentialFileSqlRow | undefined;
      if (!raw) return null;
      const result = this.db.prepare('DELETE FROM user_credential_files WHERE user_id = ? AND agent = ? AND file_key = ?').run(userId, agent, fileKey);
      if (result.changes !== 1) throw new Error('user credential file vanished inside its own transaction');
      const meta = userCredentialFileMetaFromRow(raw);
      this.applyEffects(effects(meta));
      return meta;
    });
    return run.immediate();
  }

  async setUserCredentialFileDisabled(userId: string, agent: string, fileKey: string, reason: UserCredentialFileMeta['disabledReason']): Promise<boolean> {
    const result = this.db.prepare('UPDATE user_credential_files SET disabled_reason = ? WHERE user_id = ? AND agent = ? AND file_key = ?')
      .run(reason, userId, agent, fileKey);
    return result.changes === 1;
  }

  async setUserCredentialFilesDisabledForUser(userId: string, reason: UserCredentialFileMeta['disabledReason']): Promise<UserCredentialFileMeta[]> {
    return this.db.transaction(() => {
      const rows = (this.db.prepare(`SELECT ${UCF_META_COLUMNS} FROM user_credential_files WHERE user_id = ? AND disabled_reason IS NOT ? ORDER BY agent, file_key`)
        .all(userId, reason) as UserCredentialFileSqlRow[]);
      if (rows.length === 0) return [];
      this.db.prepare('UPDATE user_credential_files SET disabled_reason = ? WHERE user_id = ? AND disabled_reason IS NOT ?').run(reason, userId, reason);
      return rows.map((r) => userCredentialFileMetaFromRow({ ...r, disabled_reason: reason }));
    })();
  }

  async listUserCredentialFilesByKeyId(keyId: string, after: { userId: string; agent: string; fileKey: string } | null, limit: number): Promise<UserCredentialFileRow[]> {
    const rows = (after === null
      ? this.db.prepare('SELECT * FROM user_credential_files WHERE key_id = ? ORDER BY user_id, agent, file_key LIMIT ?').all(keyId, limit)
      : this.db.prepare(
        `SELECT * FROM user_credential_files WHERE key_id = ?
           AND (user_id > ? OR (user_id = ? AND agent > ?) OR (user_id = ? AND agent = ? AND file_key > ?))
         ORDER BY user_id, agent, file_key LIMIT ?`,
      ).all(keyId, after.userId, after.userId, after.agent, after.userId, after.agent, after.fileKey, limit)) as UserCredentialFileSqlRow[];
    return rows.map(userCredentialFileFromRow);
  }

  async countUserCredentialFilesByKeyId(): Promise<Array<{ keyId: string; count: number }>> {
    const rows = this.db.prepare('SELECT key_id, COUNT(*) AS count FROM user_credential_files GROUP BY key_id ORDER BY key_id')
      .all() as Array<{ key_id: string; count: number }>;
    return rows.map((r) => ({ keyId: r.key_id, count: Number(r.count) }));
  }

  async replaceUserCredentialFileEnvelope(input: {
    userId: string; agent: string; fileKey: string; expectedKeyId: string; expectedValueEnc: Buffer; valueEnc: Buffer; keyId: string;
  }): Promise<'replaced' | 'changed' | 'missing'> {
    const run = this.db.transaction((): 'replaced' | 'changed' | 'missing' => {
      const result = this.db.prepare(
        'UPDATE user_credential_files SET value_enc = ?, key_id = ? WHERE user_id = ? AND agent = ? AND file_key = ? AND key_id = ? AND value_enc = ?',
      ).run(input.valueEnc, input.keyId, input.userId, input.agent, input.fileKey, input.expectedKeyId, input.expectedValueEnc);
      if (result.changes === 1) return 'replaced';
      const present = this.db.prepare('SELECT 1 AS one FROM user_credential_files WHERE user_id = ? AND agent = ? AND file_key = ?').get(input.userId, input.agent, input.fileKey);
      return present ? 'changed' : 'missing';
    });
    return run.immediate();
  }

  // ---- workspace settings (F14b) ----------------------------------------------------------

  async listAdoptedGroupIds(): Promise<number[]> {
    const rows = this.db.prepare('SELECT gitlab_group_id FROM adopted_groups ORDER BY gitlab_group_id').all() as Array<{ gitlab_group_id: number }>;
    return rows.map((r) => Number(r.gitlab_group_id));
  }

  async adoptGroup(gitlabGroupId: number, userId: string): Promise<void> {
    this.db.prepare('INSERT OR IGNORE INTO adopted_groups (gitlab_group_id, adopted_by, adopted_at) VALUES (?, ?, ?)')
      .run(gitlabGroupId, userId, isoNow(this.now()));
  }

  async getWorkspaceSettings(workspaceId: string): Promise<WorkspaceSettingsRow | null> {
    const raw = this.db.prepare('SELECT * FROM workspace_settings WHERE workspace_id = ?').get(workspaceId) as WorkspaceSettingsSqlRow | undefined;
    return raw ? workspaceSettingsFromRow(raw) : null;
  }

  async putWorkspaceSettings(
    input: PutWorkspaceSettingsInput,
    expectedRevision: number,
    now: Date,
    effects: (row: WorkspaceSettingsRow, previous: WorkspaceSettingsRow | null) => SideEffects,
  ): Promise<PutWorkspaceSettingsOutcome> {
    const run = this.db.transaction((): PutWorkspaceSettingsOutcome => {
      const raw = this.db.prepare('SELECT * FROM workspace_settings WHERE workspace_id = ?').get(input.workspaceId) as WorkspaceSettingsSqlRow | undefined;
      const previous = raw ? workspaceSettingsFromRow(raw) : null;
      const live = previous?.revision ?? 0;
      if (live !== expectedRevision) return { kind: 'conflict', revision: live };
      const at = isoNow(now);
      if (expectedRevision === 0) {
        this.db.prepare('INSERT INTO workspace_settings (workspace_id, merge_policy, required_approvals, revision, updated_by, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
          .run(input.workspaceId, input.mergePolicy, input.requiredApprovals, input.updatedBy, at);
      } else {
        const result = this.db.prepare(
          'UPDATE workspace_settings SET merge_policy = ?, required_approvals = ?, revision = revision + 1, updated_by = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?',
        ).run(input.mergePolicy, input.requiredApprovals, input.updatedBy, at, input.workspaceId, expectedRevision);
        // The read and the write share one immediate transaction; a miss here is a store bug, not a race.
        if (result.changes !== 1) throw new Error('workspace settings CAS write missed inside its own transaction');
      }
      const row: WorkspaceSettingsRow = { ...input, revision: expectedRevision + 1, updatedAt: at };
      this.applyEffects(effects(row, previous));
      return { kind: 'ok', row };
    });
    return run.immediate();
  }

  // ---- secret rewrap (F13d) --------------------------------------------------------------

  async countUserSecretsByKeyId(): Promise<Array<{ keyId: string; count: number }>> {
    const rows = this.db.prepare('SELECT key_id, COUNT(*) AS count FROM user_secrets GROUP BY key_id ORDER BY key_id')
      .all() as Array<{ key_id: string; count: number }>;
    return rows.map((r) => ({ keyId: r.key_id, count: Number(r.count) }));
  }

  async listUserSecretsByKeyId(keyId: string, after: { userId: string; name: string } | null, limit: number): Promise<UserSecretRow[]> {
    const rows = (after === null
      ? this.db.prepare('SELECT * FROM user_secrets WHERE key_id = ? ORDER BY user_id, name LIMIT ?').all(keyId, limit)
      : this.db.prepare(
        'SELECT * FROM user_secrets WHERE key_id = ? AND (user_id > ? OR (user_id = ? AND name > ?)) ORDER BY user_id, name LIMIT ?',
      ).all(keyId, after.userId, after.userId, after.name, limit)) as UserSecretSqlRow[];
    return rows.map(userSecretFromRow);
  }

  async replaceUserSecretEnvelope(input: {
    userId: string; name: string; expectedKeyId: string; expectedValueEnc: Buffer; valueEnc: Buffer; keyId: string;
  }): Promise<'replaced' | 'changed' | 'missing'> {
    const run = this.db.transaction((): 'replaced' | 'changed' | 'missing' => {
      const result = this.db.prepare(
        'UPDATE user_secrets SET value_enc = ?, key_id = ? WHERE user_id = ? AND name = ? AND key_id = ? AND value_enc = ?',
      ).run(input.valueEnc, input.keyId, input.userId, input.name, input.expectedKeyId, input.expectedValueEnc);
      if (result.changes === 1) return 'replaced';
      const present = this.db.prepare('SELECT 1 AS one FROM user_secrets WHERE user_id = ? AND name = ?').get(input.userId, input.name);
      return present ? 'changed' : 'missing';
    });
    return run.immediate();
  }

  async countOAuthGrantsByKeyId(): Promise<Array<{ keyId: string | null; count: number }>> {
    const rows = this.db.prepare('SELECT key_id, COUNT(*) AS count FROM oauth_grants GROUP BY key_id ORDER BY key_id')
      .all() as Array<{ key_id: string | null; count: number }>;
    return rows.map((r) => ({ keyId: r.key_id, count: Number(r.count) }));
  }

  // ---- credential scopes (P1) --------------------------------------------------------------

  async listCredentialOwnerIds(): Promise<string[]> {
    const owners = new Set((this.db.prepare('SELECT DISTINCT owner_user_id AS owner FROM credentials').all() as Array<{ owner: string }>).map((row) => row.owner));
    const legacy = this.db.prepare("SELECT DISTINCT credential_id AS id FROM credential_bindings WHERE credential_id LIKE 'legacy:%'").all() as Array<{ id: string }>;
    for (const row of legacy) {
      const legacyOwner = /^legacy:(?:secret|file):([^:]+):/.exec(row.id)?.[1];
      if (legacyOwner) owners.add(legacyOwner);
    }
    return [...owners].sort();
  }

  async getCredentialOwnerStanding(userId: string): Promise<'owner_blocked' | 'owner_deleted' | null> {
    const row = this.db.prepare('SELECT reason FROM credential_owner_standing WHERE user_id = ?').get(userId) as { reason: 'owner_blocked' | 'owner_deleted' } | undefined;
    return row?.reason ?? null;
  }

  async setCredentialOwnerStanding(userId: string, reason: 'owner_blocked' | 'owner_deleted' | null, now: Date): Promise<void> {
    if (!reason) {
      this.db.prepare('DELETE FROM credential_owner_standing WHERE user_id = ?').run(userId);
      return;
    }
    this.db.prepare(`INSERT INTO credential_owner_standing (user_id, reason, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET reason = excluded.reason, updated_at = excluded.updated_at`).run(userId, reason, now.toISOString());
  }

  async listCredentials(ownerUserId: string): Promise<CredentialMeta[]> {
    const rows = this.db.prepare('SELECT * FROM credentials WHERE owner_user_id = ? ORDER BY created_at, id').all(ownerUserId) as CredentialSqlRow[];
    return rows.map((row) => credentialMetaOf(credentialFromRow(row)));
  }

  async getCredential(id: string): Promise<CredentialRow | null> {
    const row = this.db.prepare('SELECT * FROM credentials WHERE id = ?').get(id) as CredentialSqlRow | undefined;
    return row ? credentialFromRow(row) : null;
  }

  async insertCredential(input: InsertCredentialInput, now: Date, effects: (meta: CredentialMeta) => SideEffects): Promise<CredentialMeta> {
    const run = this.db.transaction((): CredentialMeta => {
      const at = isoNow(now);
      this.db.prepare(
        `INSERT INTO credentials (id, owner_user_id, name, kind, agents_json, env_name, settings_json, value_enc, key_id, tail, fingerprint,
           revision, status, disabled_reason, verification_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', NULL, NULL, ?, ?)`,
      ).run(input.id, input.ownerUserId, input.name, input.kind, JSON.stringify(input.agents), input.envName, input.settingsJson,
        input.valueEnc, input.keyId, input.tail, input.fingerprint, at, at);
      const meta = credentialMetaOf(credentialFromRow(this.db.prepare('SELECT * FROM credentials WHERE id = ?').get(input.id) as CredentialSqlRow));
      this.applyEffects(effects(meta));
      return meta;
    });
    return run.immediate();
  }

  async updateCredential(id: string, ownerUserId: string, patch: UpdateCredentialPatch, now: Date, effects: (meta: CredentialMeta, previous: CredentialMeta) => SideEffects): Promise<UpdateCredentialOutcome> {
    const run = this.db.transaction((): UpdateCredentialOutcome => {
      const raw = this.db.prepare('SELECT * FROM credentials WHERE id = ? AND owner_user_id = ?').get(id, ownerUserId) as CredentialSqlRow | undefined;
      if (!raw) return { kind: 'not_found' };
      const row = credentialFromRow(raw);
      if (patch.expectedRevision !== undefined && row.revision !== patch.expectedRevision) return { kind: 'conflict', currentRevision: row.revision };
      const previous = credentialMetaOf(row);
      const sets: string[] = ['updated_at = ?'];
      const values: unknown[] = [isoNow(now)];
      if (patch.name !== undefined) { sets.push('name = ?'); values.push(patch.name); }
      if (patch.agents !== undefined) { sets.push('agents_json = ?'); values.push(JSON.stringify(patch.agents)); }
      if (patch.settingsJson !== undefined) { sets.push('settings_json = ?'); values.push(patch.settingsJson); }
      if (patch.status !== undefined) { sets.push('status = ?'); values.push(patch.status); }
      if (patch.disabledReason !== undefined) { sets.push('disabled_reason = ?'); values.push(patch.disabledReason); }
      if (patch.verificationJson !== undefined) { sets.push('verification_json = ?'); values.push(patch.verificationJson); }
      if (patch.secret) {
        sets.push('value_enc = ?', 'key_id = ?', 'tail = ?', 'fingerprint = ?', 'revision = revision + 1');
        values.push(patch.secret.valueEnc, patch.secret.keyId, patch.secret.tail, patch.secret.fingerprint);
      }
      this.db.prepare(`UPDATE credentials SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
      const meta = credentialMetaOf(credentialFromRow(this.db.prepare('SELECT * FROM credentials WHERE id = ?').get(id) as CredentialSqlRow));
      this.applyEffects(effects(meta, previous));
      return { kind: 'ok', meta, previous };
    });
    return run.immediate();
  }

  async deleteCredential(id: string, ownerUserId: string, effects: (meta: CredentialMeta, bindings: CredentialBindingRow[]) => SideEffects): Promise<{ meta: CredentialMeta; bindings: CredentialBindingRow[] } | null> {
    const run = this.db.transaction((): { meta: CredentialMeta; bindings: CredentialBindingRow[] } | null => {
      const raw = this.db.prepare('SELECT * FROM credentials WHERE id = ? AND owner_user_id = ?').get(id, ownerUserId) as CredentialSqlRow | undefined;
      if (!raw) return null;
      const bindings = (this.db.prepare('SELECT * FROM credential_bindings WHERE credential_id = ? ORDER BY runner, position, created_at, id').all(id) as CredentialBindingSqlRow[]).map(bindingFromRow);
      this.db.prepare('DELETE FROM credential_bindings WHERE credential_id = ?').run(id);
      this.db.prepare('DELETE FROM credentials WHERE id = ?').run(id);
      const meta = credentialMetaOf(credentialFromRow(raw));
      this.applyEffects(effects(meta, bindings));
      return { meta, bindings };
    });
    return run.immediate();
  }

  async listCredentialBindings(scopeKind: CredentialScopeKindRow, scopeRef: string, runner?: string): Promise<CredentialBindingRow[]> {
    const rows = (runner === undefined
      ? this.db.prepare('SELECT * FROM credential_bindings WHERE scope_kind = ? AND scope_ref = ? ORDER BY runner, position, created_at, id').all(scopeKind, scopeRef)
      : this.db.prepare('SELECT * FROM credential_bindings WHERE scope_kind = ? AND scope_ref = ? AND runner = ? ORDER BY runner, position, created_at, id').all(scopeKind, scopeRef, runner)) as CredentialBindingSqlRow[];
    return rows.map(bindingFromRow);
  }

  async listCredentialBindingsByCredential(credentialId: string): Promise<CredentialBindingRow[]> {
    return (this.db.prepare('SELECT * FROM credential_bindings WHERE credential_id = ? ORDER BY runner, position, created_at, id').all(credentialId) as CredentialBindingSqlRow[]).map(bindingFromRow);
  }

  async getCredentialBinding(id: string): Promise<CredentialBindingRow | null> {
    const row = this.db.prepare('SELECT * FROM credential_bindings WHERE id = ?').get(id) as CredentialBindingSqlRow | undefined;
    return row ? bindingFromRow(row) : null;
  }

  async putCredentialBinding(input: PutCredentialBindingInput, now: Date, effects: (row: CredentialBindingRow, created: boolean) => SideEffects): Promise<{ row: CredentialBindingRow; created: boolean }> {
    const run = this.db.transaction((): { row: CredentialBindingRow; created: boolean } => {
      const siblings = (this.db.prepare('SELECT * FROM credential_bindings WHERE scope_kind = ? AND scope_ref = ? AND runner = ?')
        .all(input.scopeKind, input.scopeRef, input.runner) as CredentialBindingSqlRow[]).map(bindingFromRow);
      const existing = siblings.find((b) => b.credentialId === input.credentialId);
      const top = siblings.reduce((min, b) => Math.min(min, b.position), 0);
      let id: string;
      if (existing) {
        id = existing.id;
        const position = siblings.length === 1 ? existing.position : top - 1;
        this.db.prepare('UPDATE credential_bindings SET workspace_id = ?, model_mapping_json = ?, position = ? WHERE id = ?')
          .run(input.workspaceId, input.modelMappingJson, position, id);
      } else {
        id = input.id;
        this.db.prepare(
          `INSERT INTO credential_bindings (id, scope_kind, scope_ref, workspace_id, runner, credential_id, position, model_mapping_json, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, input.scopeKind, input.scopeRef, input.workspaceId, input.runner, input.credentialId, top - 1, input.modelMappingJson, input.createdBy, isoNow(now));
      }
      const row = bindingFromRow(this.db.prepare('SELECT * FROM credential_bindings WHERE id = ?').get(id) as CredentialBindingSqlRow);
      this.applyEffects(effects(row, !existing));
      return { row, created: !existing };
    });
    return run.immediate();
  }

  async setCredentialBindingModelMapping(id: string, modelMappingJson: string | null, effects: (row: CredentialBindingRow) => SideEffects): Promise<CredentialBindingRow | null> {
    const run = this.db.transaction((): CredentialBindingRow | null => {
      const changed = this.db.prepare('UPDATE credential_bindings SET model_mapping_json = ? WHERE id = ?').run(modelMappingJson, id);
      if (changed.changes === 0) return null;
      const row = bindingFromRow(this.db.prepare('SELECT * FROM credential_bindings WHERE id = ?').get(id) as CredentialBindingSqlRow);
      this.applyEffects(effects(row));
      return row;
    });
    return run.immediate();
  }

  async deleteCredentialBinding(id: string, effects: (row: CredentialBindingRow) => SideEffects): Promise<CredentialBindingRow | null> {
    const run = this.db.transaction((): CredentialBindingRow | null => {
      const raw = this.db.prepare('SELECT * FROM credential_bindings WHERE id = ?').get(id) as CredentialBindingSqlRow | undefined;
      if (!raw) return null;
      this.db.prepare('DELETE FROM credential_bindings WHERE id = ?').run(id);
      const row = bindingFromRow(raw);
      this.applyEffects(effects(row));
      return row;
    });
    return run.immediate();
  }

  async listGitLabReadLeases(userId: string, beforeId: number | null, limit: number): Promise<AuditRow[]> {
    const rows = this.db.prepare("SELECT * FROM audit_log WHERE actor_user_id = ? AND action = 'secret_read' AND json_extract(details, '$.operation') = 'read' AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?")
      .all(userId, beforeId, beforeId, limit) as AuditSqlRow[];
    return rows.map(auditFromRow);
  }

  async listAuditByTarget(target: string, actionPrefix: string, limit: number): Promise<AuditRow[]> {
    const rows = this.db.prepare("SELECT * FROM audit_log WHERE target = ? AND substr(action, 1, ?) = ? ORDER BY id DESC LIMIT ?")
      .all(target, actionPrefix.length, actionPrefix, limit) as AuditSqlRow[];
    return rows.map(auditFromRow);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

// ---- messages (F14f) ----------------------------------------------------------------

interface MessageSqlRow {
  id: string;
  user_id: string;
  workspace_id: string | null;
  message_key: string | null;
  type_name: string;
  title: string;
  body: string;
  cta_label: string | null;
  cta_url: string | null;
  payload: string | null;
  published_at: string;
  read_at: string | null;
}

function messageFromRow(row: MessageSqlRow): MessageRow {
  let payload: Record<string, unknown> | null = null;
  if (row.payload) {
    try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { payload = null; }
  }
  return {
    id: row.id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    messageKey: row.message_key,
    typeName: row.type_name,
    title: row.title,
    body: row.body,
    ctaLabel: row.cta_label,
    ctaUrl: row.cta_url,
    payload,
    publishedAt: row.published_at,
    readAt: row.read_at,
  };
}

interface CredentialSqlRow {
  id: string; owner_user_id: string; name: string; kind: string; agents_json: string; env_name: string | null; settings_json: string;
  value_enc: Buffer; key_id: string; tail: string; fingerprint: string; revision: number; status: string; disabled_reason: string | null;
  verification_json: string | null; created_at: string; updated_at: string;
}

interface CredentialBindingSqlRow {
  id: string; scope_kind: string; scope_ref: string; workspace_id: string | null; runner: string; credential_id: string; position: number;
  model_mapping_json: string | null; created_by: string; created_at: string;
}

function credentialFromRow(row: CredentialSqlRow): CredentialRow {
  let agents: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.agents_json);
    if (Array.isArray(parsed)) agents = parsed.filter((a): a is string => typeof a === 'string');
  } catch { /* stored by this module only; tolerate a hand-edited row */ }
  return {
    id: row.id, ownerUserId: row.owner_user_id, name: row.name, kind: row.kind as CredentialRow['kind'], agents, envName: row.env_name,
    settingsJson: row.settings_json, valueEnc: Buffer.from(row.value_enc), keyId: row.key_id, tail: row.tail, fingerprint: row.fingerprint,
    revision: row.revision, status: row.status === 'disabled' ? 'disabled' : 'active', disabledReason: row.disabled_reason,
    verificationJson: row.verification_json, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function credentialMetaOf(row: CredentialRow): CredentialMeta {
  const { valueEnc: _valueEnc, ...meta } = row;
  return meta;
}

function bindingFromRow(row: CredentialBindingSqlRow): CredentialBindingRow {
  return {
    id: row.id, scopeKind: row.scope_kind as CredentialBindingRow['scopeKind'], scopeRef: row.scope_ref, workspaceId: row.workspace_id,
    runner: row.runner, credentialId: row.credential_id, position: row.position, modelMappingJson: row.model_mapping_json,
    createdBy: row.created_by, createdAt: row.created_at,
  };
}
