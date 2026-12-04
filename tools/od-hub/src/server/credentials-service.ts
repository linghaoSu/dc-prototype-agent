import { randomBytes } from 'node:crypto';

import { credentialFileContext, lookupCredentialFile, type CredentialFileMethod } from './credential-file-names.js';
import { FIXED_SECRET_NAMES, GITLAB_ACCESS_TOKEN_NAME, tailOf, type RevealPurpose } from './secret-names.js';
import type {
  AuditInput,
  AuditRow,
  AuthenticatedPrincipal,
  CredentialBindingRow,
  CredentialKindRow,
  CredentialMeta,
  CredentialScopeKindRow,
  HubStore,
  SideEffects,
  UserCredentialFileMeta,
  UserSecretMeta,
} from './store.js';
import { TokenCipherError, type TokenCipher } from './token-cipher.js';
import { fingerprintOf } from './user-credential-files-service.js';
import type { AuditBase } from './user-secrets-service.js';

/**
 * Credential scopes (P1): owner-managed credentials, scope bindings, run-time
 * route resolution and its audit. The hub is the authority for every rule
 * that guards a secret:
 *
 *   - a credential is created, edited, verified and deleted by its owner only;
 *   - a binding names the caller's OWN credential; project/workspace bindings
 *     need Developer+ (GitLab 30) in the governing workspace, system bindings
 *     need `HUB_ADMIN_USERS`; a binding is removed by its creator, a
 *     Maintainer+ (40) of its workspace, or an admin;
 *   - a route resolves `explicit > project > workspace > system`; the FIRST
 *     layer that holds a binding decides: its top binding either routes or the
 *     run fails (`BLOCKED_CREDENTIAL_SCOPE`, no fallback to a wider layer);
 *   - plaintext leaves only in a 200 of a `reveal` route to an `odr_` bearer
 *     whose route the hub resolved itself, and every such reveal (or refusal)
 *     is one `credential_used` / `credential_denied` audit row.
 *
 * The owner's existing secrets (F11) and login files (F15) appear as
 * read-only migration-view credentials (`legacy:secret:<user>:<NAME>`,
 * `legacy:file:<user>:<agent>`): listable, bindable and routable without a
 * rewrite of either table.
 */

export const CREDENTIAL_KINDS: readonly CredentialKindRow[] = ['native-api-key', 'native-login-json', 'copilot', 'custom-provider'];
export const CREDENTIAL_ID_PATTERN = /^(cred_[A-Za-z0-9_-]{8,64}|legacy:(secret|file):[A-Za-z0-9._-]{1,128}:[A-Za-z0-9._-]{1,64})$/;
export const RUNNER_PATTERN = /^[a-z0-9-]{1,32}$/;
const SCOPE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const CREDENTIAL_NAME_MAX = 80;
export const CREDENTIAL_SECRET_MAX_BYTES = 65536;
export const CREDENTIALS_PER_USER_MAX = 64;
const DEVELOPER = 30;
const MAINTAINER = 40;
const AUDIT_PAGE_MAX = 200;

export type CredentialDeniedReason =
  | 'no_binding'
  | 'credential_disabled'
  | 'credential_missing'
  | 'owner_not_member'
  | 'owner_not_manager'
  | 'actor_not_member'
  | 'explicit_not_allowed'
  | 'runner_mismatch';

export type RouteLayer = 'explicit' | 'project' | 'workspace' | 'system';

export interface CredentialWire {
  id: string;
  ownerHubUserId: string;
  name: string;
  kind: CredentialKindRow;
  agents: string[];
  status: 'active' | 'disabled';
  disabledReason: string | null;
  envName: string | null;
  tail: string;
  settings: Record<string, unknown>;
  verification: { lastVerifiedAt: string | null; ok: boolean | null; error: string | null; models?: string[] };
  origin: 'stored' | 'legacy-secret' | 'legacy-login-file';
  readOnly: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Display facts of a credential's owner (never the email): what a binding row or route line names. */
export interface OwnerWire {
  hubUserId: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
}

export interface BindingWire {
  id: string;
  scope: string;
  workspaceId: string | null;
  runner: string;
  credentialId: string;
  order: number;
  createdBy: string;
  createdAt: string;
  modelMapping: Record<string, string> | null;
  credential: Pick<CredentialWire, 'id' | 'name' | 'kind' | 'ownerHubUserId' | 'status' | 'origin' | 'tail'> | null;
  /** The bound credential's owner; null when the credential or its user row is gone. */
  owner: OwnerWire | null;
  canUnbind: boolean;
}

export type RevealedSecret =
  | { type: 'value'; value: string; envName: string | null; fingerprint: string; revision: number }
  | { type: 'files'; files: Record<string, { value: string; fingerprint: string; revision: number; method: CredentialFileMethod }> };

export type RouteOutcome =
  | {
    ok: true;
    layer: RouteLayer;
    scope: string | null;
    bindingId: string | null;
    credential: CredentialWire;
    modelMapping: Record<string, string> | null;
    /** Set by `resolve` (not by the internal `decide`). */
    owner?: OwnerWire | null;
    secret?: RevealedSecret;
  }
  | { ok: false; reason: CredentialDeniedReason; layer: RouteLayer | null };

export interface RouteRequest {
  projectId: string | null;
  workspaceId: string | null;
  runner: string;
  explicitCredentialId: string | null;
}

/** Where an owner stands upstream, as the sweep sees it. `unknown` is never acted on (fail-open). */
export type OwnerStanding = 'active' | 'blocked' | 'deleted' | 'unknown';

/** Hub-side `disabledReason` values the owner sweep sets (and a fresh grant lifts `owner_blocked`). */
export type OwnerDisabledReason = 'owner_blocked' | 'owner_deleted';

export interface OwnerSweepResult {
  ownersQueried: number;
  disabledBlocked: number;
  disabledDeleted: number;
  /** Owners whose standing could not be decided this round (GitLab unreachable, no grant, unknown state). */
  skippedOwners: number;
  disabledCredentialIds: string[];
  durationMs: number;
}

export class CredentialServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'CredentialServiceError';
  }
}

export interface CredentialsServiceDeps {
  store: HubStore;
  cipher: TokenCipher;
  now: () => Date;
  adminUserIds: () => readonly string[];
  log: (line: string) => void;
}

/** Parsed `project:<id>` / `workspace:<id>` / `system`. */
export function parseScope(raw: unknown): { kind: CredentialScopeKindRow; ref: string } | null {
  if (raw === 'system') return { kind: 'system', ref: '' };
  if (typeof raw !== 'string') return null;
  const colon = raw.indexOf(':');
  if (colon <= 0) return null;
  const kind = raw.slice(0, colon);
  const ref = raw.slice(colon + 1);
  if ((kind !== 'project' && kind !== 'workspace') || !SCOPE_REF_PATTERN.test(ref)) return null;
  return { kind, ref };
}

export function formatScope(kind: CredentialScopeKindRow, ref: string): string {
  return kind === 'system' ? 'system' : `${kind}:${ref}`;
}

export function isWorkspaceIdLike(raw: unknown): raw is string {
  return typeof raw === 'string' && WORKSPACE_ID_RE.test(raw);
}

function credentialContext(id: string, ownerUserId: string): Buffer {
  return Buffer.from(`cred:${ownerUserId}:${id}`, 'utf8');
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function verificationOf(raw: string | null): CredentialWire['verification'] {
  const parsed = parseJsonObject(raw);
  if (!parsed) return { lastVerifiedAt: null, ok: null, error: null };
  return {
    lastVerifiedAt: typeof parsed.lastVerifiedAt === 'string' ? parsed.lastVerifiedAt : null,
    ok: typeof parsed.ok === 'boolean' ? parsed.ok : null,
    error: typeof parsed.error === 'string' ? parsed.error : null,
    ...(Array.isArray(parsed.models) ? { models: parsed.models.filter((m): m is string => typeof m === 'string').slice(0, 200) } : {}),
  };
}

function modelMappingOf(raw: string | null): Record<string, string> | null {
  const parsed = parseJsonObject(raw);
  if (!parsed) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) if (typeof value === 'string') out[key] = value;
  return out;
}

export function storedToWire(meta: CredentialMeta): CredentialWire {
  return {
    id: meta.id,
    ownerHubUserId: meta.ownerUserId,
    name: meta.name,
    kind: meta.kind,
    agents: [...meta.agents],
    status: meta.status,
    disabledReason: meta.disabledReason,
    envName: meta.envName,
    tail: meta.tail,
    settings: parseJsonObject(meta.settingsJson) ?? {},
    verification: verificationOf(meta.verificationJson),
    origin: 'stored',
    readOnly: false,
    revision: meta.revision,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

/** Legacy env secrets that can drive an agent (BYOK/MEDIA prefixes and the GitLab lease name never route). */
const LEGACY_SECRET_NAMES: ReadonlySet<string> = new Set(FIXED_SECRET_NAMES.filter((name) => name !== GITLAB_ACCESS_TOKEN_NAME));

/**
 * An F11 secret has no status of its own: it is disabled exactly while its
 * owner is out of good standing (`standing`, recorded by the owner sweep or a
 * revoked session, cleared by a fresh grant) — the same rule a stored
 * credential and a login file follow.
 */
function legacySecretWire(meta: UserSecretMeta, standing: OwnerDisabledReason | null): CredentialWire {
  return {
    id: `legacy:secret:${meta.userId}:${meta.name}`,
    ownerHubUserId: meta.userId,
    name: meta.name,
    kind: 'native-api-key',
    // The hub does not own the env → agent table; the daemon derives `agents` from `envName`.
    agents: [],
    status: standing ? 'disabled' : 'active',
    disabledReason: standing,
    envName: meta.name,
    tail: meta.tail,
    settings: {},
    verification: { lastVerifiedAt: null, ok: null, error: null },
    origin: 'legacy-secret',
    readOnly: true,
    revision: 0,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

function legacyFileWire(userId: string, agent: string, rows: UserCredentialFileMeta[]): CredentialWire {
  const oauth = rows.find((row) => row.method === 'oauth_file') ?? rows[0]!;
  const disabled = rows.find((row) => row.disabledReason !== null);
  return {
    id: `legacy:file:${userId}:${agent}`,
    ownerHubUserId: userId,
    name: `${agent} login`,
    kind: 'native-login-json',
    agents: [agent],
    status: disabled ? 'disabled' : 'active',
    disabledReason: disabled?.disabledReason ?? null,
    envName: null,
    tail: '',
    settings: {},
    verification: { lastVerifiedAt: null, ok: null, error: null },
    origin: 'legacy-login-file',
    readOnly: true,
    revision: oauth.revision,
    createdAt: oauth.createdAt,
    updatedAt: oauth.updatedAt,
  };
}

type LegacyId = { kind: 'secret'; userId: string; name: string } | { kind: 'file'; userId: string; agent: string };

export function parseLegacyId(id: string): LegacyId | null {
  const match = /^legacy:(secret|file):([A-Za-z0-9._-]{1,128}):([A-Za-z0-9._-]{1,64})$/.exec(id);
  if (!match) return null;
  return match[1] === 'secret'
    ? { kind: 'secret', userId: match[2]!, name: match[3]! }
    : { kind: 'file', userId: match[2]!, agent: match[3]! };
}

function userScoped(audit: AuditBase): AuditBase & { workspaceId: null; actorMemberId: null } {
  return { ...audit, workspaceId: null, actorMemberId: null };
}

export class CredentialsService {
  private readonly store: HubStore;
  private readonly cipher: TokenCipher;
  private readonly now: () => Date;
  private readonly adminUserIds: () => readonly string[];
  private readonly log: (line: string) => void;

  constructor(deps: CredentialsServiceDeps) {
    this.store = deps.store;
    this.cipher = deps.cipher;
    this.now = deps.now;
    this.adminUserIds = deps.adminUserIds;
    this.log = deps.log;
  }

  isAdmin(userId: string): boolean {
    return this.adminUserIds().includes(userId);
  }

  /** Owner display facts from the hub user table; the email never leaves. */
  private async ownerWire(userId: string): Promise<OwnerWire | null> {
    const user = await this.store.getUser(userId);
    if (!user) return null;
    return { hubUserId: user.id, name: user.name || user.gitlabUsername || user.id, username: user.gitlabUsername, avatarUrl: user.avatarUrl };
  }

  // ---- owner surface -------------------------------------------------------------------------

  async list(userId: string): Promise<CredentialWire[]> {
    const [stored, secrets, files] = await Promise.all([
      this.store.listCredentials(userId),
      this.store.listUserSecrets(userId),
      this.store.listUserCredentialFiles(userId),
    ]);
    const out = stored.map(storedToWire);
    const standing = secrets.some((meta) => LEGACY_SECRET_NAMES.has(meta.name)) ? await this.store.getCredentialOwnerStanding(userId) : null;
    for (const meta of secrets) if (LEGACY_SECRET_NAMES.has(meta.name)) out.push(legacySecretWire(meta, standing));
    const byAgent = new Map<string, UserCredentialFileMeta[]>();
    for (const row of files) byAgent.set(row.agent, [...(byAgent.get(row.agent) ?? []), row]);
    for (const [agent, rows] of byAgent) if (rows.some((row) => row.method === 'oauth_file')) out.push(legacyFileWire(userId, agent, rows));
    return out;
  }

  /** Metadata of any credential (stored or migration view); null when it does not exist. */
  async describe(id: string): Promise<CredentialWire | null> {
    const legacy = parseLegacyId(id);
    if (!legacy) {
      const row = await this.store.getCredential(id);
      return row ? storedToWire(row) : null;
    }
    if (legacy.kind === 'secret') {
      if (!LEGACY_SECRET_NAMES.has(legacy.name)) return null;
      const meta = (await this.store.listUserSecrets(legacy.userId)).find((m) => m.name === legacy.name);
      return meta ? legacySecretWire(meta, await this.store.getCredentialOwnerStanding(legacy.userId)) : null;
    }
    const rows = (await this.store.listUserCredentialFiles(legacy.userId)).filter((row) => row.agent === legacy.agent);
    return rows.some((row) => row.method === 'oauth_file') ? legacyFileWire(legacy.userId, legacy.agent, rows) : null;
  }

  async create(
    userId: string,
    input: { name: string; kind: CredentialKindRow; agents: string[]; envName: string | null; settings: Record<string, unknown>; secret: string },
    audit: AuditBase,
  ): Promise<CredentialWire> {
    if ((await this.store.listCredentials(userId)).length >= CREDENTIALS_PER_USER_MAX) throw new CredentialServiceError(409, 'credential_quota');
    const id = `cred_${randomBytes(12).toString('base64url')}`;
    const valueEnc = this.cipher.encrypt(input.secret, credentialContext(id, userId));
    const tail = input.kind === 'native-login-json' ? '' : tailOf(input.secret);
    const fingerprint = fingerprintOf(input.secret);
    // `input.secret` is not referenced below this line.
    const meta = await this.store.insertCredential(
      { id, ownerUserId: userId, name: input.name, kind: input.kind, agents: input.agents, envName: input.envName, settingsJson: JSON.stringify(input.settings), valueEnc, keyId: this.cipher.keyId, tail, fingerprint },
      this.now(),
      (m) => ({ audit: [this.auditRow(audit, 'credential_created', m.id, { ownerUserId: m.ownerUserId, kind: m.kind, agents: m.agents, tail: m.tail, keyId: m.keyId })] }),
    );
    return storedToWire(meta);
  }

  async update(
    userId: string,
    id: string,
    patch: { name?: string; status?: 'active' | 'disabled'; agents?: string[]; settings?: Record<string, unknown>; secret?: string },
    audit: AuditBase,
  ): Promise<CredentialWire> {
    if (parseLegacyId(id)) throw new CredentialServiceError(409, 'credential_read_only');
    let secret: { valueEnc: Buffer; keyId: string; tail: string; fingerprint: string } | undefined;
    if (patch.secret !== undefined) {
      const row = await this.store.getCredential(id);
      if (!row || row.ownerUserId !== userId) throw new CredentialServiceError(404, 'credential_not_found');
      secret = {
        valueEnc: this.cipher.encrypt(patch.secret, credentialContext(id, userId)),
        keyId: this.cipher.keyId,
        tail: row.kind === 'native-login-json' ? '' : tailOf(patch.secret),
        fingerprint: fingerprintOf(patch.secret),
      };
    }
    const outcome = await this.store.updateCredential(
      id,
      userId,
      {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.agents !== undefined ? { agents: patch.agents } : {}),
        ...(patch.settings !== undefined ? { settingsJson: JSON.stringify(patch.settings) } : {}),
        ...(patch.status !== undefined ? { status: patch.status, disabledReason: patch.status === 'disabled' ? 'owner' : null } : {}),
        ...(secret ? { secret } : {}),
      },
      this.now(),
      (meta, previous) => {
        const rows: AuditInput[] = [];
        if (patch.status !== undefined && patch.status !== previous.status) {
          rows.push(this.auditRow(audit, patch.status === 'disabled' ? 'credential_disabled' : 'credential_enabled', id, { ownerUserId: meta.ownerUserId }));
        }
        if (secret) rows.push(this.auditRow(audit, 'credential_rotated', id, { ownerUserId: meta.ownerUserId, tail: meta.tail, revision: meta.revision }));
        if (patch.name !== undefined || patch.agents !== undefined || patch.settings !== undefined) {
          rows.push(this.auditRow(audit, 'credential_updated', id, { ownerUserId: meta.ownerUserId, fields: Object.keys(patch).filter((k) => k !== 'secret' && k !== 'status') }));
        }
        return { audit: rows };
      },
    );
    if (outcome.kind !== 'ok') throw new CredentialServiceError(404, 'credential_not_found');
    return storedToWire(outcome.meta);
  }

  async remove(userId: string, id: string, audit: AuditBase): Promise<boolean> {
    if (parseLegacyId(id)) throw new CredentialServiceError(409, 'credential_read_only');
    const deleted = await this.store.deleteCredential(id, userId, (meta, bindings) => ({
      audit: [
        this.auditRow(audit, 'credential_deleted', meta.id, { ownerUserId: meta.ownerUserId, bindings: bindings.map((b) => b.id) }),
        ...bindings.map((b) => this.auditRow(audit, 'credential_unbound', meta.id, { ownerUserId: meta.ownerUserId, bindingId: b.id, scope: formatScope(b.scopeKind, b.scopeRef), runner: b.runner, reason: 'credential_deleted' })),
      ],
    }));
    return deleted !== null;
  }

  async recordVerification(
    userId: string,
    id: string,
    result: { ok: boolean; error: string | null; models?: string[] },
    audit: AuditBase,
  ): Promise<{ verification: CredentialWire['verification']; persisted: boolean }> {
    const verification = {
      lastVerifiedAt: this.now().toISOString(),
      ok: result.ok,
      error: result.ok ? null : (result.error ?? 'verification failed').slice(0, 300),
      ...(result.models ? { models: result.models.slice(0, 200) } : {}),
    };
    const described = await this.describe(id);
    if (!described || described.ownerHubUserId !== userId) throw new CredentialServiceError(404, 'credential_not_found');
    if (described.readOnly) {
      await this.store.appendAudit(this.auditRow(audit, 'credential_verified', id, { ownerUserId: userId, ok: verification.ok, persisted: false }));
      return { verification, persisted: false };
    }
    const outcome = await this.store.updateCredential(id, userId, { verificationJson: JSON.stringify(verification) }, this.now(), (meta) => ({
      audit: [this.auditRow(audit, 'credential_verified', id, { ownerUserId: meta.ownerUserId, ok: verification.ok, persisted: true })],
    }));
    if (outcome.kind !== 'ok') throw new CredentialServiceError(404, 'credential_not_found');
    return { verification, persisted: true };
  }

  /** Owner reveal for a verify probe (odr_ only). Audited as `credential_used{purpose:'verify'}`. */
  async revealOwn(principal: AuthenticatedPrincipal, id: string, purpose: RevealPurpose, audit: AuditBase): Promise<{ credential: CredentialWire; secret: RevealedSecret }> {
    const credential = await this.describe(id);
    if (!credential || credential.ownerHubUserId !== principal.user.id) throw new CredentialServiceError(404, 'credential_not_found');
    const secret = await this.decrypt(credential, null);
    if (!secret) throw new CredentialServiceError(409, 'credential_unavailable');
    await this.store.appendAudit(this.auditRow(audit, 'credential_used', id, { ownerUserId: credential.ownerHubUserId, purpose: 'verify', daemonInstanceId: purpose.daemonInstanceId, ...(purpose.agentId ? { runner: purpose.agentId } : {}) }));
    return { credential, secret };
  }

  async auditFor(userId: string, id: string, limit: number): Promise<AuditRow[]> {
    const credential = await this.describe(id);
    const ownerId = credential?.ownerHubUserId ?? parseLegacyId(id)?.userId ?? null;
    // A deleted credential's history stays readable to an admin; its owner id is in the rows.
    if (!this.isAdmin(userId)) {
      if (ownerId !== userId) {
        const rows = await this.store.listAuditByTarget(id, 'credential_', 1);
        const recordedOwner = rows[0]?.details && typeof rows[0].details.ownerUserId === 'string' ? rows[0].details.ownerUserId : null;
        if (recordedOwner !== userId) throw new CredentialServiceError(404, 'credential_not_found');
      }
    }
    return this.store.listAuditByTarget(id, 'credential_', Math.max(1, Math.min(AUDIT_PAGE_MAX, limit)));
  }

  // ---- bindings ------------------------------------------------------------------------------

  /** Developer+ (or the personal owner) in `workspaceId`. */
  private async memberLevel(userId: string, workspaceId: string | null): Promise<number> {
    if (!workspaceId) return 0;
    const membership = await this.store.getMembership(userId, workspaceId);
    return membership ? membership.gitlabAccessLevel : 0;
  }

  async canBind(userId: string, scope: { kind: CredentialScopeKindRow; ref: string }, workspaceId: string | null): Promise<boolean> {
    if (scope.kind === 'system') return this.isAdmin(userId);
    const governing = scope.kind === 'workspace' ? scope.ref : workspaceId;
    return (await this.memberLevel(userId, governing)) >= DEVELOPER;
  }

  private async canUnbind(userId: string, row: CredentialBindingRow): Promise<boolean> {
    if (row.createdBy === userId) return true;
    if (this.isAdmin(userId)) return true;
    if (row.scopeKind === 'system') return false;
    return (await this.memberLevel(userId, row.workspaceId)) >= MAINTAINER;
  }

  /**
   * Bindings visible at one scope. Project/workspace scopes are readable by
   * members of the governing workspace; the system scope by everyone signed in.
   */
  async listBindings(userId: string, scope: { kind: CredentialScopeKindRow; ref: string }, workspaceId: string | null): Promise<{ bindings: BindingWire[]; canBind: boolean }> {
    const governing = scope.kind === 'workspace' ? scope.ref : scope.kind === 'project' ? workspaceId : null;
    if (scope.kind !== 'system' && !this.isAdmin(userId) && (await this.memberLevel(userId, governing)) <= 0) {
      throw new CredentialServiceError(403, 'workspace_forbidden');
    }
    let rows = await this.store.listCredentialBindings(scope.kind, scope.ref);
    if (scope.kind === 'project') rows = rows.filter((row) => row.workspaceId === workspaceId);
    const bindings: BindingWire[] = [];
    for (const row of rows) bindings.push(await this.bindingWire(row, userId));
    return { bindings, canBind: await this.canBind(userId, scope, workspaceId) };
  }

  private async bindingWire(row: CredentialBindingRow, viewerId: string): Promise<BindingWire> {
    const credential = await this.describe(row.credentialId);
    return {
      id: row.id,
      scope: formatScope(row.scopeKind, row.scopeRef),
      workspaceId: row.workspaceId,
      runner: row.runner,
      credentialId: row.credentialId,
      order: row.position,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      modelMapping: modelMappingOf(row.modelMappingJson),
      credential: credential
        ? { id: credential.id, name: credential.name, kind: credential.kind, ownerHubUserId: credential.ownerHubUserId, status: credential.status, origin: credential.origin, tail: credential.tail }
        : null,
      owner: credential ? await this.ownerWire(credential.ownerHubUserId) : null,
      canUnbind: await this.canUnbind(viewerId, row),
    };
  }

  async bind(
    userId: string,
    input: { scope: { kind: CredentialScopeKindRow; ref: string }; workspaceId: string | null; runner: string; credentialId: string; modelMapping: Record<string, string> | null },
    audit: AuditBase,
  ): Promise<{ binding: BindingWire; created: boolean }> {
    const credential = await this.describe(input.credentialId);
    // Only one's own credential can be bound; a foreign id reads as missing.
    if (!credential || credential.ownerHubUserId !== userId) throw new CredentialServiceError(404, 'credential_not_found');
    if (credential.status !== 'active') throw new CredentialServiceError(409, 'credential_disabled');
    if (credential.origin === 'stored' && (credential.kind === 'native-api-key' || credential.kind === 'native-login-json') && !credential.agents.includes(input.runner)) {
      throw new CredentialServiceError(400, 'runner_mismatch');
    }
    if (credential.origin === 'legacy-login-file' && !credential.agents.includes(input.runner)) throw new CredentialServiceError(400, 'runner_mismatch');
    const workspaceId = input.scope.kind === 'workspace' ? input.scope.ref : input.scope.kind === 'project' ? input.workspaceId : null;
    if (input.scope.kind === 'project' && !workspaceId) throw new CredentialServiceError(400, 'workspace_required');
    if (!(await this.canBind(userId, input.scope, workspaceId))) {
      throw new CredentialServiceError(403, input.scope.kind === 'system' ? 'admin_required' : 'developer_required');
    }
    const scopeLabel = formatScope(input.scope.kind, input.scope.ref);
    const { row, created } = await this.store.putCredentialBinding(
      {
        id: `cbd_${randomBytes(12).toString('base64url')}`,
        scopeKind: input.scope.kind,
        scopeRef: input.scope.ref,
        workspaceId,
        runner: input.runner,
        credentialId: input.credentialId,
        modelMappingJson: input.modelMapping ? JSON.stringify(input.modelMapping) : null,
        createdBy: userId,
      },
      this.now(),
      (r, wasCreated) => ({
        audit: [this.auditRow(audit, 'credential_bound', r.credentialId, { ownerUserId: credential.ownerHubUserId, bindingId: r.id, scope: scopeLabel, workspaceId, runner: r.runner, created: wasCreated, order: r.position })],
      }),
    );
    return { binding: await this.bindingWire(row, userId), created };
  }

  /** One binding, visible under the same rule as `listBindings`; `canEdit` per `canEditMapping`. */
  async getBinding(userId: string, bindingId: string): Promise<(BindingWire & { canEdit: boolean }) | null> {
    const row = await this.store.getCredentialBinding(bindingId);
    if (!row) return null;
    if (row.scopeKind !== 'system' && !this.isAdmin(userId) && (await this.memberLevel(userId, row.workspaceId)) <= 0) return null;
    return { ...(await this.bindingWire(row, userId)), canEdit: await this.canEditMapping(userId, row) };
  }

  /**
   * Who changes a binding's model mapping: its creator, a hub admin, or a
   * Maintainer+ (40) of the workspace that governs a project / workspace
   * binding — the same people who may remove it. The mapping names models,
   * never the secret, so editing it does not need the credential's owner.
   */
  private async canEditMapping(userId: string, row: CredentialBindingRow): Promise<boolean> {
    return this.canUnbind(userId, row);
  }

  /** Model mapping lives on the binding; see `canEditMapping` for who edits it. */
  async setModelMapping(userId: string, bindingId: string, modelMapping: Record<string, string> | null, audit: AuditBase): Promise<BindingWire & { canEdit: boolean }> {
    const current = await this.getBinding(userId, bindingId);
    if (!current) throw new CredentialServiceError(404, 'binding_not_found');
    if (!current.canEdit) throw new CredentialServiceError(403, 'mapping_forbidden');
    const row = await this.store.setCredentialBindingModelMapping(bindingId, modelMapping ? JSON.stringify(modelMapping) : null, (r) => ({
      audit: [this.auditRow(audit, 'credential_mapping_set', r.credentialId, { bindingId: r.id, scope: formatScope(r.scopeKind, r.scopeRef), runner: r.runner, slots: modelMapping ? Object.keys(modelMapping) : [] })],
    }));
    if (!row) throw new CredentialServiceError(404, 'binding_not_found');
    return { ...(await this.bindingWire(row, userId)), canEdit: true };
  }

  async unbind(userId: string, bindingId: string, audit: AuditBase): Promise<boolean> {
    const row = await this.store.getCredentialBinding(bindingId);
    if (!row) return false;
    if (!(await this.canUnbind(userId, row))) throw new CredentialServiceError(403, 'unbind_forbidden');
    const owner = (await this.describe(row.credentialId))?.ownerHubUserId ?? parseLegacyId(row.credentialId)?.userId ?? null;
    const deleted = await this.store.deleteCredentialBinding(bindingId, (r) => ({
      audit: [this.auditRow(audit, 'credential_unbound', r.credentialId, { ownerUserId: owner, bindingId: r.id, scope: formatScope(r.scopeKind, r.scopeRef), workspaceId: r.workspaceId, runner: r.runner, createdBy: r.createdBy })],
    }));
    return deleted !== null;
  }

  // ---- routing -------------------------------------------------------------------------------

  /**
   * Resolve the run route for `actor`. `reveal` decrypts the winner (callers
   * gate it to an odr_ bearer) and writes exactly one `credential_used` /
   * `credential_denied` row; a preview (`reveal:false`) writes none.
   */
  async resolve(actor: AuthenticatedPrincipal, request: RouteRequest, options: { reveal: boolean; purpose: RevealPurpose | null; audit: AuditBase }): Promise<RouteOutcome> {
    const decided = await this.decide(actor.user.id, request);
    const outcome: RouteOutcome = decided.ok ? { ...decided, owner: await this.ownerWire(decided.credential.ownerHubUserId) } : decided;
    if (!options.reveal) return outcome;
    const purposeDetails = options.purpose
      ? { purpose: options.purpose.kind, daemonInstanceId: options.purpose.daemonInstanceId, ...(options.purpose.runId ? { runId: options.purpose.runId } : {}) }
      : {};
    if (!outcome.ok) {
      await this.store.appendAudit(this.auditRow(options.audit, 'credential_denied', outcome.reason === 'no_binding' ? `route:${request.runner}` : (request.explicitCredentialId ?? `route:${request.runner}`), {
        reason: outcome.reason, layer: outcome.layer, runner: request.runner, projectId: request.projectId, workspaceId: request.workspaceId, ...purposeDetails,
      }));
      return outcome;
    }
    const secret = await this.decrypt(outcome.credential, options.purpose);
    if (!secret) {
      await this.store.appendAudit(this.auditRow(options.audit, 'credential_denied', outcome.credential.id, {
        ownerUserId: outcome.credential.ownerHubUserId, reason: 'credential_missing', layer: outcome.layer, runner: request.runner, ...purposeDetails,
      }));
      return { ok: false, reason: 'credential_missing', layer: outcome.layer };
    }
    await this.store.appendAudit(this.auditRow(options.audit, 'credential_used', outcome.credential.id, {
      ownerUserId: outcome.credential.ownerHubUserId, bindingId: outcome.bindingId, layer: outcome.layer, scope: outcome.scope, runner: request.runner,
      projectId: request.projectId, workspaceId: request.workspaceId, ...purposeDetails,
    }));
    return { ...outcome, secret };
  }

  private async decide(actorId: string, request: RouteRequest): Promise<RouteOutcome> {
    if (request.explicitCredentialId) {
      const credential = await this.describe(request.explicitCredentialId);
      // An explicit pick is the caller's own credential or nothing (never widens to a foreign one).
      if (!credential || credential.ownerHubUserId !== actorId) return { ok: false, reason: 'explicit_not_allowed', layer: 'explicit' };
      if (credential.status !== 'active') return { ok: false, reason: 'credential_disabled', layer: 'explicit' };
      if (!this.runnerFits(credential, request.runner)) return { ok: false, reason: 'runner_mismatch', layer: 'explicit' };
      return { ok: true, layer: 'explicit', scope: null, bindingId: null, credential, modelMapping: null };
    }
    const layers: Array<{ layer: RouteLayer; kind: CredentialScopeKindRow; ref: string }> = [];
    if (request.projectId && request.workspaceId) layers.push({ layer: 'project', kind: 'project', ref: request.projectId });
    if (request.workspaceId) layers.push({ layer: 'workspace', kind: 'workspace', ref: request.workspaceId });
    layers.push({ layer: 'system', kind: 'system', ref: '' });
    for (const candidate of layers) {
      let rows = await this.store.listCredentialBindings(candidate.kind, candidate.ref, request.runner);
      // A project binding only counts inside the workspace it was made in.
      if (candidate.kind === 'project') rows = rows.filter((row) => row.workspaceId === request.workspaceId);
      const top = rows[0];
      if (!top) continue;
      return this.checkBinding(actorId, candidate.layer, top, request.runner);
    }
    return { ok: false, reason: 'no_binding', layer: null };
  }

  private runnerFits(credential: CredentialWire, runner: string): boolean {
    if (credential.kind === 'copilot' || credential.kind === 'custom-provider') return true;
    // Migration-view secrets carry no agent list on the hub; the daemon checks the env name.
    if (credential.origin === 'legacy-secret') return true;
    return credential.agents.includes(runner);
  }

  private async checkBinding(actorId: string, layer: RouteLayer, row: CredentialBindingRow, runner: string): Promise<RouteOutcome> {
    const scope = formatScope(row.scopeKind, row.scopeRef);
    const credential = await this.describe(row.credentialId);
    if (!credential) return { ok: false, reason: 'credential_missing', layer };
    if (credential.status !== 'active') return { ok: false, reason: 'credential_disabled', layer };
    if (!this.runnerFits(credential, runner)) return { ok: false, reason: 'runner_mismatch', layer };
    if (row.scopeKind === 'system') {
      if (!this.isAdmin(credential.ownerHubUserId)) return { ok: false, reason: 'owner_not_manager', layer };
    } else {
      if ((await this.memberLevel(credential.ownerHubUserId, row.workspaceId)) < DEVELOPER) return { ok: false, reason: 'owner_not_member', layer };
      if ((await this.memberLevel(actorId, row.workspaceId)) < DEVELOPER) return { ok: false, reason: 'actor_not_member', layer };
    }
    return { ok: true, layer, scope, bindingId: row.id, credential, modelMapping: modelMappingOf(row.modelMappingJson) };
  }

  /** Decrypt one credential. Null when the backing row is gone or the cipher cannot open it. */
  private async decrypt(credential: CredentialWire, purpose: RevealPurpose | null): Promise<RevealedSecret | null> {
    const legacy = parseLegacyId(credential.id);
    try {
      if (!legacy) {
        const row = await this.store.getCredential(credential.id);
        if (!row) return null;
        const value = this.cipher.decrypt(row.valueEnc, row.keyId, credentialContext(row.id, row.ownerUserId));
        return { type: 'value', value, envName: row.envName, fingerprint: row.fingerprint, revision: row.revision };
      }
      if (legacy.kind === 'secret') {
        // Defence in depth: the route already refused a disabled secret.
        if (await this.store.getCredentialOwnerStanding(legacy.userId)) return null;
        const [row] = await this.store.getUserSecrets(legacy.userId, [legacy.name]);
        if (!row) return null;
        const value = this.cipher.decrypt(row.valueEnc, row.keyId);
        return { type: 'value', value, envName: legacy.name, fingerprint: fingerprintOf(value), revision: 0 };
      }
      const rows = await this.store.getUserCredentialFiles(legacy.userId, legacy.agent);
      if (rows.length === 0 || rows.some((row) => row.disabledReason !== null)) return null;
      const files: Record<string, { value: string; fingerprint: string; revision: number; method: CredentialFileMethod }> = {};
      for (const row of rows) {
        files[row.fileKey] = { value: this.cipher.decrypt(row.valueEnc, row.keyId, credentialFileContext(row.userId, row.agent, row.fileKey)), fingerprint: row.fingerprint, revision: row.revision, method: row.method };
      }
      return { type: 'files', files };
    } catch (error) {
      if (!(error instanceof TokenCipherError)) throw error;
      this.log(`[od-hub] credential_unavailable id=${credential.id} reason=${error.reason}${purpose?.runId ? ` run=${purpose.runId}` : ''}`);
      return null;
    }
  }

  // ---- owner standing ------------------------------------------------------------------------

  /**
   * Disable every active stored credential of an owner who is no longer in
   * good standing (`owner_blocked` / `owner_deleted`), one system
   * `credential_disabled` row each. An owner's own `disabled` row is left as
   * it is; the owner's standing is recorded, which disables their
   * migration-view F11 secrets too. Returns the ids it disabled. Routes refuse them at once
   * (`credential_disabled`); daemons stop the live runs on their re-check.
   */
  async disableForOwner(ownerUserId: string, reason: OwnerDisabledReason, via: string): Promise<string[]> {
    // Their migration-view F11 secrets follow this record (derived status).
    // `owner_deleted` is final: a later `owner_blocked` never downgrades it,
    // or a fresh grant (`liftOwnerBlocked`) could revive a removed owner's secrets.
    const standing = await this.store.getCredentialOwnerStanding(ownerUserId);
    if (standing !== reason && standing !== 'owner_deleted') {
      await this.store.setCredentialOwnerStanding(ownerUserId, reason, this.now());
    }
    const disabled: string[] = [];
    for (const meta of await this.store.listCredentials(ownerUserId)) {
      if (meta.status !== 'active') continue;
      const outcome = await this.store.updateCredential(meta.id, ownerUserId, { status: 'disabled', disabledReason: reason }, this.now(), (next) => ({
        audit: [{ actorUserId: null, workspaceId: null, actorMemberId: null, action: 'credential_disabled', target: next.id, details: { ownerUserId, reason, via } }],
      }));
      if (outcome.kind === 'ok') disabled.push(meta.id);
    }
    if (disabled.length > 0) this.log(`[od-hub] disabled ${disabled.length} credential(s) of owner ${ownerUserId}: ${reason} (${via})`);
    return disabled;
  }

  /** A fresh GitLab grant proves the owner is back: lift `owner_blocked` (never an owner's own disable). */
  async liftOwnerBlocked(ownerUserId: string): Promise<string[]> {
    if ((await this.store.getCredentialOwnerStanding(ownerUserId)) === 'owner_blocked') {
      await this.store.setCredentialOwnerStanding(ownerUserId, null, this.now());
    }
    const lifted: string[] = [];
    for (const meta of await this.store.listCredentials(ownerUserId)) {
      if (meta.status !== 'disabled' || meta.disabledReason !== 'owner_blocked') continue;
      const outcome = await this.store.updateCredential(meta.id, ownerUserId, { status: 'active', disabledReason: null }, this.now(), (next) => ({
        audit: [{ actorUserId: ownerUserId, workspaceId: null, actorMemberId: null, action: 'credential_enabled', target: next.id, details: { ownerUserId, previousReason: 'owner_blocked' } }],
      }));
      if (outcome.kind === 'ok') lifted.push(meta.id);
    }
    return lifted;
  }

  /**
   * Owner sweep (ci-agent `credential-owner-sweep` parity): ask where every
   * credential owner stands and disable the credentials of a blocked or
   * removed one. `standing` must only answer `blocked` / `deleted` when it is
   * sure — anything uncertain is `unknown` and skipped until the next round,
   * because a wrong verdict disables someone's credentials.
   */
  async sweepOwners(
    standing: (ownerUserId: string) => Promise<OwnerStanding>,
    onOwnerOut?: (ownerUserId: string, verdict: 'blocked' | 'deleted') => Promise<unknown>,
  ): Promise<OwnerSweepResult> {
    const startedAt = this.now().getTime();
    const result: OwnerSweepResult = { ownersQueried: 0, disabledBlocked: 0, disabledDeleted: 0, skippedOwners: 0, disabledCredentialIds: [], durationMs: 0 };
    for (const ownerUserId of await this.store.listCredentialOwnerIds()) {
      result.ownersQueried += 1;
      let verdict: OwnerStanding;
      try {
        verdict = await standing(ownerUserId);
      } catch {
        verdict = 'unknown';
      }
      if (verdict === 'active') continue;
      if (verdict === 'unknown') {
        result.skippedOwners += 1;
        continue;
      }
      try {
        const ids = await this.disableForOwner(ownerUserId, verdict === 'blocked' ? 'owner_blocked' : 'owner_deleted', 'owner-sweep');
        if (verdict === 'blocked') result.disabledBlocked += ids.length;
        else result.disabledDeleted += ids.length;
        result.disabledCredentialIds.push(...ids);
        await onOwnerOut?.(ownerUserId, verdict);
      } catch (error) {
        // One owner's failure never starves the owners after it.
        this.log(`[od-hub] owner sweep could not disable credentials of ${ownerUserId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    result.durationMs = this.now().getTime() - startedAt;
    return result;
  }

  /**
   * A daemon reports that a live run of `actor` may have lost `credentialId`
   * (its binding removed, the credential disabled or deleted, its owner
   * blocked or demoted). The hub re-checks the run's OWN grant — the binding
   * it was routed through (`bindingId`), or its explicit pick — with the same
   * checks a new route applies. A newer binding that would route a fresh run
   * elsewhere does not revoke a live one. While the grant holds nothing is
   * written; otherwise one `credential_revoked_running` row records why and
   * the daemon stops the run, so a caller can never write the row for a grant
   * that is still valid.
   */
  async confirmRevokedRunning(
    actor: AuthenticatedPrincipal,
    credentialId: string,
    input: { route: RouteRequest; bindingId: string | null; runId: string; purpose: RevealPurpose },
    audit: AuditBase,
  ): Promise<{ revoked: false } | { revoked: true; reason: string }> {
    let outcome: RouteOutcome | { ok: false; reason: 'binding_removed'; layer: null };
    if (input.bindingId) {
      const row = await this.store.getCredentialBinding(input.bindingId);
      outcome = !row || row.credentialId !== credentialId || row.runner !== input.route.runner
        ? { ok: false, reason: 'binding_removed', layer: null }
        : await this.checkBinding(actor.user.id, row.scopeKind, row, input.route.runner);
    } else {
      outcome = await this.decide(actor.user.id, { ...input.route, explicitCredentialId: credentialId });
    }
    if (outcome.ok && outcome.credential.id === credentialId) return { revoked: false };
    const reason = outcome.ok ? 'route_changed' : outcome.reason;
    const ownerUserId = (await this.describe(credentialId))?.ownerHubUserId ?? parseLegacyId(credentialId)?.userId ?? (await this.recordedOwner(credentialId));
    await this.store.appendAudit(this.auditRow(audit, 'credential_revoked_running', credentialId, {
      ownerUserId, runId: input.runId, runner: input.route.runner, projectId: input.route.projectId, workspaceId: input.route.workspaceId,
      bindingId: input.bindingId, reason, layer: outcome.layer, daemonInstanceId: input.purpose.daemonInstanceId,
    }));
    return { revoked: true, reason };
  }

  /** Owner recorded on the newest audit row (that names one) of a credential that no longer exists. */
  private async recordedOwner(credentialId: string): Promise<string | null> {
    for (const row of await this.store.listAuditByTarget(credentialId, 'credential_', AUDIT_PAGE_MAX)) {
      const owner = row.details?.ownerUserId;
      if (typeof owner === 'string') return owner;
    }
    return null;
  }

  /**
   * CAS write-back of a CLI-refreshed login routed to `actor`. The hub
   * re-resolves the route itself; the write lands only when it still picks
   * `credentialId`, whatever the caller claims.
   */
  async writeBackLogin(
    actor: AuthenticatedPrincipal,
    credentialId: string,
    input: { route: RouteRequest; fileKey: string; value: string; expectedRevision: number; purpose: RevealPurpose },
    audit: AuditBase,
  ): Promise<{ kind: 'ok'; revision: number } | { kind: 'conflict'; currentRevision: number } | { kind: 'denied'; reason: string }> {
    const outcome = await this.decide(actor.user.id, input.route);
    if (!outcome.ok || outcome.credential.id !== credentialId || outcome.credential.kind !== 'native-login-json') return { kind: 'denied', reason: outcome.ok ? 'route_changed' : outcome.reason };
    const credential = outcome.credential;
    const legacy = parseLegacyId(credentialId);
    const details = { ownerUserId: credential.ownerHubUserId, purpose: input.purpose.kind, daemonInstanceId: input.purpose.daemonInstanceId, ...(input.purpose.runId ? { runId: input.purpose.runId } : {}), fpTail: fingerprintOf(input.value).slice(-4) };
    if (!legacy) {
      const result = await this.store.updateCredential(
        credentialId,
        credential.ownerHubUserId,
        {
          expectedRevision: input.expectedRevision,
          secret: { valueEnc: this.cipher.encrypt(input.value, credentialContext(credentialId, credential.ownerHubUserId)), keyId: this.cipher.keyId, tail: '', fingerprint: fingerprintOf(input.value) },
        },
        this.now(),
        (meta) => ({ audit: [this.auditRow(audit, 'credential_rotated', credentialId, { ...details, revision: meta.revision, by: 'run' })] }),
      );
      if (result.kind === 'conflict') return { kind: 'conflict', currentRevision: result.currentRevision };
      if (result.kind !== 'ok') return { kind: 'denied', reason: 'credential_missing' };
      return { kind: 'ok', revision: result.meta.revision };
    }
    if (legacy.kind !== 'file') return { kind: 'denied', reason: 'runner_mismatch' };
    const spec = lookupCredentialFile(legacy.agent, input.fileKey);
    if (!spec || spec.method !== 'oauth_file') return { kind: 'denied', reason: 'unknown_login_file' };
    const result = await this.store.putUserCredentialFile(
      {
        userId: legacy.userId, agent: spec.agent, fileKey: spec.fileKey, method: spec.method,
        valueEnc: this.cipher.encrypt(input.value, credentialFileContext(legacy.userId, spec.agent, spec.fileKey)), keyId: this.cipher.keyId,
        bytes: Buffer.byteLength(input.value, 'utf8'), fingerprint: fingerprintOf(input.value), updatedBy: 'run',
      },
      this.now(),
      input.expectedRevision,
      Number.MAX_SAFE_INTEGER,
      (meta) => ({ audit: [this.auditRow(audit, 'credential_rotated', credentialId, { ...details, revision: meta.revision, by: 'run', fileKey: meta.fileKey })] }),
    );
    if (result.kind === 'conflict') return { kind: 'conflict', currentRevision: result.currentRevision };
    if (result.kind !== 'ok') return { kind: 'denied', reason: 'credential_missing' };
    return { kind: 'ok', revision: result.meta.revision };
  }

  // ---- helpers -------------------------------------------------------------------------------

  private auditRow(audit: AuditBase, action: string, target: string, details: Record<string, unknown>): AuditInput {
    return { ...userScoped(audit), action, target, details };
  }

  /** For `SideEffects` callers that need the row shape. */
  static effects(rows: AuditInput[]): SideEffects {
    return { audit: rows };
  }
}

/** Validation for the create body; returns the cleaned input or an error code. */
export function validateCreateCredential(body: Record<string, unknown>):
  | { ok: true; input: { name: string; kind: CredentialKindRow; agents: string[]; envName: string | null; settings: Record<string, unknown>; secret: string } }
  | { ok: false; error: string } {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > CREDENTIAL_NAME_MAX || /[\x00-\x1f\x7f]/.test(name)) return { ok: false, error: 'invalid_credential_name' };
  const kind = body.kind;
  if (typeof kind !== 'string' || !(CREDENTIAL_KINDS as readonly string[]).includes(kind)) return { ok: false, error: 'invalid_credential_kind' };
  const agents = validateAgents(body.agents);
  if (!agents) return { ok: false, error: 'invalid_agents' };
  if ((kind === 'native-api-key' || kind === 'native-login-json') && agents.length === 0) return { ok: false, error: 'agents_required' };
  if ((kind === 'copilot' || kind === 'custom-provider') && agents.length > 0) return { ok: false, error: 'agents_not_allowed' };
  let envName: string | null = null;
  if (body.envName !== undefined && body.envName !== null) {
    if (kind !== 'native-api-key' || typeof body.envName !== 'string' || !ENV_NAME_PATTERN.test(body.envName)) return { ok: false, error: 'invalid_env_name' };
    envName = body.envName;
  }
  const settings = validateSettings(body.settings);
  if (!settings) return { ok: false, error: 'invalid_settings' };
  const secret = body.secret;
  if (typeof secret !== 'string' || secret.length === 0 || Buffer.byteLength(secret, 'utf8') > CREDENTIAL_SECRET_MAX_BYTES) return { ok: false, error: 'invalid_secret_value' };
  if (kind === 'native-login-json') {
    try {
      JSON.parse(secret);
    } catch {
      return { ok: false, error: 'login_file_not_json' };
    }
  } else if (secret.length > 4096 || /[\s"'\x00-\x1f\x7f]/.test(secret)) {
    // Keys and tokens: no whitespace, quotes or control characters (ci-agent rule).
    return { ok: false, error: 'invalid_secret_value' };
  }
  return { ok: true, input: { name, kind: kind as CredentialKindRow, agents, envName, settings, secret } };
}

export function validateAgents(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 8) return null;
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !RUNNER_PATTERN.test(entry)) return null;
    if (!out.includes(entry)) out.push(entry);
  }
  return out.sort();
}

const SECRET_SHAPED_KEY = /(api[_-]?key|token|secret|password|authorization)$/i;

/** Non-secret settings: a flat-ish JSON object (≤ 4 KiB) with no credential-shaped keys. */
export function validateSettings(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const json = JSON.stringify(raw);
  if (json.length > 4096) return null;
  const walk = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.every(walk);
    if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (SECRET_SHAPED_KEY.test(key)) return false;
        if (!walk(inner)) return false;
      }
    }
    return true;
  };
  return walk(raw) ? (JSON.parse(json) as Record<string, unknown>) : null;
}

export function validateModelMapping(raw: unknown): Record<string, string> | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
  const entries = Object.entries(raw);
  if (entries.length > 16) return 'invalid';
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(key) || typeof value !== 'string' || value.length === 0 || value.length > 128 || /[\s\x00-\x1f]/.test(value)) return 'invalid';
    out[key] = value;
  }
  return out;
}
