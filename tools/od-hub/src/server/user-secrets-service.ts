import type { GitLabTokenLeaseService, LeaseOutcome } from './gitlab-token-lease.js';
import { FIXED_SECRET_NAMES, GITLAB_ACCESS_TOKEN_NAME, SECRET_ID_PATTERN, tailOf, type RevealPurpose } from './secret-names.js';
import type { AuditInput, AuthenticatedPrincipal, HubStore, PutUserSettingsOutcome, UserSecretMeta } from './store.js';
import { TokenCipherError, type TokenCipher } from './token-cipher.js';
import { toCredentialFileMetaWire, type CredentialFileMetaWire } from './user-credential-files-service.js';
import { DEFAULT_USER_SETTINGS, settingsAuditDetails, validateUserSettingsDoc, type UserSettingsDoc } from './user-settings.js';

/**
 * Per-user settings document and encrypted secrets (F11a §6.C). This is the
 * only place a secret's plaintext exists server-side: it enters through
 * `setSecret(value)` (sealed immediately; the effects closure never captures
 * it) and leaves only through `reveal()`'s return value. Audit rows carry
 * names and tails, never values (S1).
 */
export interface UserSecretsServiceDeps {
  store: HubStore;
  cipher: TokenCipher;
  now: () => Date;
  log: (line: string) => void;
  /** F14b: resolves `GITLAB_ACCESS_TOKEN`; null on a hub without GitLab (the name then reads `no_grant`). */
  leases?: GitLabTokenLeaseService | null;
}

/** Actor columns every route-issued audit row carries. Rows are user-scoped: `workspaceId` is always null. */
export interface AuditBase {
  actorUserId: string;
  ip: string | null;
  userAgent: string | null;
}

function userScoped(audit: AuditBase): AuditBase & { workspaceId: null; actorMemberId: null } {
  return { ...audit, workspaceId: null, actorMemberId: null };
}

/** Wire projection for `secrets[]`: an explicit pick, so `valueEnc`/`keyId` can never leak by spread. */
export interface SecretMetaWire {
  name: string;
  tail: string;
  createdAt: string;
  updatedAt: string;
}

export function toSecretMetaWire(meta: UserSecretMeta): SecretMetaWire {
  return { name: meta.name, tail: meta.tail, createdAt: meta.createdAt, updatedAt: meta.updatedAt };
}

export interface SettingsCatalogWire {
  fixed: string[];
  prefixes: string[];
  idPattern: string;
}

export function toCatalogWire(): SettingsCatalogWire {
  return { fixed: [...FIXED_SECRET_NAMES], prefixes: ['BYOK_API_KEY:', 'MEDIA_API_KEY:'], idPattern: SECRET_ID_PATTERN.source };
}

export interface SettingsSnapshot {
  settings: UserSettingsDoc | Record<string, unknown>;
  revision: number;
  updatedAt: string | null;
  secrets: SecretMetaWire[];
  catalog: SettingsCatalogWire;
  /** F15: login-file metadata (explicit pick, never a value). */
  credentialFiles: CredentialFileMetaWire[];
}

export type RevealReason = 'not_set' | 'unavailable' | 'no_grant' | 'scope_insufficient';

export interface RevealResult {
  values: Record<string, string>;
  unavailable: string[];
  reasons: Record<string, RevealReason>;
  /** F14b §3.3: present only when `GITLAB_ACCESS_TOKEN` was revealed; absent otherwise so F11 clients parse unchanged. */
  expiresAt?: Record<string, string>;
}

export class UserSecretsService {
  private readonly store: HubStore;
  private readonly cipher: TokenCipher;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly leases: GitLabTokenLeaseService | null;

  constructor(deps: UserSecretsServiceDeps) {
    this.store = deps.store;
    this.cipher = deps.cipher;
    this.now = deps.now;
    this.log = deps.log;
    this.leases = deps.leases ?? null;
  }

  /** `GET /me/settings` body. A stored document that no longer validates is served as-is (never 500 a GET). */
  async snapshot(userId: string): Promise<SettingsSnapshot> {
    const [row, secrets, credentialFiles] = await Promise.all([this.store.getUserSettings(userId), this.store.listUserSecrets(userId), this.store.listUserCredentialFiles(userId)]);
    let settings: UserSettingsDoc | Record<string, unknown> = DEFAULT_USER_SETTINGS;
    if (row) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.settingsJson);
      } catch {
        parsed = null;
      }
      const checked = parsed === null ? null : validateUserSettingsDoc(parsed);
      if (checked?.ok) {
        settings = checked.doc;
      } else {
        this.log(`[od-hub] stored settings for user=${userId} revision=${row.revision} no longer validate (${checked ? `${checked.error} at ${checked.path}` : 'unparseable'}); serving as stored`);
        settings = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : DEFAULT_USER_SETTINGS;
      }
    }
    return {
      settings,
      revision: row?.revision ?? 0,
      updatedAt: row?.updatedAt ?? null,
      secrets: secrets.map(toSecretMetaWire),
      catalog: toCatalogWire(),
      credentialFiles: credentialFiles.map(toCredentialFileMetaWire),
    };
  }

  /** CAS write of an already-validated document; the `settings_put` audit commits with the row. */
  async putSettings(userId: string, doc: UserSettingsDoc, json: string, expectedRevision: number, audit: AuditBase): Promise<PutUserSettingsOutcome> {
    return this.store.putUserSettings(userId, json, expectedRevision, this.now(), (row) => ({
      audit: [{ ...userScoped(audit), action: 'settings_put', target: null, details: settingsAuditDetails(doc, row.revision) }],
    }));
  }

  async setSecret(userId: string, name: string, value: string, audit: AuditBase): Promise<SecretMetaWire & { created: boolean }> {
    const valueEnc = this.cipher.encrypt(value);
    const keyId = this.cipher.keyId;
    const tail = tailOf(value);
    // `value` is not referenced below this line: the effects closure sees meta only.
    const { meta, created } = await this.store.putUserSecret({ userId, name, valueEnc, keyId, tail }, this.now(), (m, wasCreated) => ({
      audit: [{ ...userScoped(audit), action: 'secret_set', target: m.name, details: { name: m.name, tail: m.tail, created: wasCreated, keyId: m.keyId } }],
    }));
    return { ...toSecretMetaWire(meta), created };
  }

  /** True when a row existed (and was deleted + audited); false is the idempotent no-op. */
  async deleteSecret(userId: string, name: string, audit: AuditBase): Promise<boolean> {
    const deleted = await this.store.deleteUserSecret(userId, name, (meta) => ({
      audit: [{ ...userScoped(audit), action: 'secret_delete', target: meta.name, details: { name: meta.name, tail: meta.tail } }],
    }));
    return deleted !== null;
  }

  /**
   * Decrypt `names` for the principal. Missing rows are `not_set`; rows the
   * cipher cannot open are `unavailable` (S4: soft, audited per row, nothing
   * revoked). Exactly one `secret_read` row is written per call, after every
   * per-row `secret_unavailable`, and before the caller sends the body (S5).
   * `names` must already be deduped, sorted, and grammar-checked.
   */
  async reveal(principal: AuthenticatedPrincipal, names: readonly string[], purpose: RevealPurpose, audit: AuditBase): Promise<RevealResult> {
    // F14b: the pseudo-name is resolved by the lease service, never by user_secrets.
    // Resolve it FIRST so a 429/401/503 from the lease leaves no partial audit trail.
    let lease: LeaseOutcome | null = null;
    if (names.includes(GITLAB_ACCESS_TOKEN_NAME)) {
      lease = this.leases ? await this.leases.lease(principal, purpose) : { kind: 'unavailable', reason: 'no_grant' };
    }
    const stored = names.filter((name) => name !== GITLAB_ACCESS_TOKEN_NAME);
    const rows = new Map((await this.store.getUserSecrets(principal.user.id, stored)).map((row) => [row.name, row]));
    const values: Record<string, string> = {};
    const tails: Record<string, string> = {};
    const unavailable: string[] = [];
    const reasons: Record<string, RevealReason> = {};
    const leaseDetails: Record<string, unknown> = {};
    let expiresAt: Record<string, string> | undefined;
    for (const name of names) {
      if (name === GITLAB_ACCESS_TOKEN_NAME && lease) {
        if (lease.kind === 'ok') {
          values[name] = lease.token;
          tails[name] = lease.tail;
          expiresAt = {};
          if (lease.expiresAt) expiresAt[name] = lease.expiresAt;
          leaseDetails.expiresAt = lease.expiresAt;
          leaseDetails.refreshed = lease.refreshed;
          if (lease.rejectedTail) leaseDetails.rejectedTail = lease.rejectedTail;
        } else {
          unavailable.push(name);
          reasons[name] = lease.reason;
        }
        continue;
      }
      const row = rows.get(name);
      if (!row) {
        unavailable.push(name);
        reasons[name] = 'not_set';
        continue;
      }
      try {
        values[name] = this.cipher.decrypt(row.valueEnc, row.keyId);
        tails[name] = row.tail;
      } catch (error) {
        if (!(error instanceof TokenCipherError)) throw error;
        unavailable.push(name);
        reasons[name] = 'unavailable';
        await this.store.appendAudit({
          ...userScoped(audit),
          action: 'secret_unavailable',
          target: name,
          details: { name, keyId: row.keyId, reason: error.reason, purpose: purpose.kind, daemonInstanceId: purpose.daemonInstanceId },
        });
        this.log(`[od-hub] secret_unavailable user=${principal.user.id} name=${name} keyId=${row.keyId} reason=${error.reason}`);
      }
    }
    const details: Record<string, unknown> = {
      names: Object.keys(values),
      tails,
      unavailable,
      reasons,
      purpose: purpose.kind,
      daemonInstanceId: purpose.daemonInstanceId,
      keyId: principal.apiKey.id,
    };
    if (purpose.runId !== undefined) details.runId = purpose.runId;
    if (purpose.agentId !== undefined) details.agentId = purpose.agentId;
    // F14b L2/L7: purpose claims are recorded, never consulted; the token itself never lands here.
    if (purpose.operation !== undefined) details.operation = purpose.operation;
    if (purpose.projectId !== undefined) details.projectId = purpose.projectId;
    if (purpose.ref !== undefined) details.ref = purpose.ref;
    if (purpose.targetRepositoryId !== undefined) details.targetRepositoryId = purpose.targetRepositoryId;
    if (purpose.targetRepositoryPath !== undefined) details.targetRepositoryPath = purpose.targetRepositoryPath;
    if (purpose.verb !== undefined) details.verb = purpose.verb;
    Object.assign(details, leaseDetails);
    const entry: AuditInput = { ...userScoped(audit), action: 'secret_read', target: principal.apiKey.id, details };
    await this.store.appendAudit(entry);
    const result: RevealResult = { values, unavailable, reasons };
    if (expiresAt) result.expiresAt = expiresAt;
    return result;
  }
}
