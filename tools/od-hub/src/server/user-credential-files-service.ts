import { createHash } from 'node:crypto';

import {
  CREDENTIAL_FILE_MAX_ROWS,
  credentialFileContext,
  type CredentialFileDisabledReason,
  type CredentialFileMethod,
  type CredentialFileUpdatedBy,
} from './credential-file-names.js';
import type { RevealPurpose } from './secret-names.js';
import type { AuthenticatedPrincipal, HubStore, UserCredentialFileMeta } from './store.js';
import { TokenCipherError, type TokenCipher } from './token-cipher.js';
import type { AuditBase } from './user-secrets-service.js';

/**
 * Per-user agent login files (F15 §3.5). The only place a login file's
 * plaintext exists hub-side: it enters through `put(value)` (sealed at once
 * with the owner/pair-bound AAD, G1) and leaves only through `reveal()`'s
 * return value to an `odr_` bearer. Audit rows carry names, byte counts and
 * 4-char fingerprint tails, never values (L2).
 */
export interface UserCredentialFilesServiceDeps {
  store: HubStore;
  cipher: TokenCipher;
  now: () => Date;
  log: (line: string) => void;
}

/** Wire projection: an explicit pick, so `valueEnc`/`keyId`/full fingerprint can never leak by spread. */
export interface CredentialFileMetaWire {
  agent: string;
  fileKey: string;
  method: CredentialFileMethod;
  bytes: number;
  fingerprintTail: string;
  revision: number;
  updatedAt: string;
  updatedBy: CredentialFileUpdatedBy;
  disabledReason: CredentialFileDisabledReason | null;
}

export interface RevealedCredentialFile {
  value: string;
  fingerprint: string;
  revision: number;
  method: CredentialFileMethod;
}

export type PutCredentialFileOpts =
  | { by: 'control' }
  | { by: 'run'; expectedRevision: number; purpose: RevealPurpose };

export type PutCredentialFileOutcome =
  | (CredentialFileMetaWire & { kind: 'ok'; created: boolean })
  | { kind: 'conflict'; currentRevision: number; fpTail: string }
  | { kind: 'quota' };

export class CredentialFileDisabledError extends Error {
  constructor(readonly reason: CredentialFileDisabledReason, readonly fileKey: string) {
    super(`credential file disabled: ${reason}`);
    this.name = 'CredentialFileDisabledError';
  }
}

export function fingerprintOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function toCredentialFileMetaWire(meta: UserCredentialFileMeta): CredentialFileMetaWire {
  return {
    agent: meta.agent,
    fileKey: meta.fileKey,
    method: meta.method,
    bytes: meta.bytes,
    fingerprintTail: meta.fingerprint.slice(-4),
    revision: meta.revision,
    updatedAt: meta.updatedAt,
    updatedBy: meta.updatedBy,
    disabledReason: meta.disabledReason,
  };
}

function userScoped(audit: AuditBase): AuditBase & { workspaceId: null; actorMemberId: null } {
  return { ...audit, workspaceId: null, actorMemberId: null };
}

export class UserCredentialFilesService {
  private readonly store: HubStore;
  private readonly cipher: TokenCipher;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;

  constructor(deps: UserCredentialFilesServiceDeps) {
    this.store = deps.store;
    this.cipher = deps.cipher;
    this.now = deps.now;
    this.log = deps.log;
  }

  async list(userId: string): Promise<CredentialFileMetaWire[]> {
    return (await this.store.listUserCredentialFiles(userId)).map(toCredentialFileMetaWire);
  }

  /** `value` must already pass `checkCredentialFileValue`; it is dead after `encrypt`. */
  async put(userId: string, agent: string, fileKey: string, method: CredentialFileMethod, value: string, audit: AuditBase, opts: PutCredentialFileOpts): Promise<PutCredentialFileOutcome> {
    if (opts.by === 'run') {
      // G7 (M9): a run that materialized before the owner was blocked must not overwrite a disabled row.
      const disabled = (await this.store.getUserCredentialFiles(userId, agent)).find((row) => row.fileKey === fileKey && row.disabledReason !== null);
      if (disabled) throw new CredentialFileDisabledError(disabled.disabledReason!, disabled.fileKey);
    }
    const valueEnc = this.cipher.encrypt(value, credentialFileContext(userId, agent, fileKey));
    const keyId = this.cipher.keyId;
    const bytes = Buffer.byteLength(value, 'utf8');
    const fingerprint = fingerprintOf(value);
    // `value` is not referenced below this line: the effects closure sees meta only.
    const expectedRevision = opts.by === 'run' ? opts.expectedRevision : null;
    const outcome = await this.store.putUserCredentialFile(
      { userId, agent, fileKey, method, valueEnc, keyId, bytes, fingerprint, updatedBy: opts.by },
      this.now(),
      expectedRevision,
      CREDENTIAL_FILE_MAX_ROWS,
      (m, created) => {
        const details: Record<string, unknown> = { agent: m.agent, fileKey: m.fileKey, method: m.method, bytes: m.bytes, fpTail: m.fingerprint.slice(-4), revision: m.revision, created, keyId: m.keyId };
        if (opts.by === 'run') {
          details.purpose = opts.purpose.kind;
          details.daemonInstanceId = opts.purpose.daemonInstanceId;
          if (opts.purpose.runId !== undefined) details.runId = opts.purpose.runId;
          if (opts.purpose.agentId !== undefined) details.agentId = opts.purpose.agentId;
        }
        return { audit: [{ ...userScoped(audit), action: opts.by === 'run' ? 'login_file_writeback' : 'login_file_set', target: `${m.agent}/${m.fileKey}`, details }] };
      },
    );
    if (outcome.kind === 'conflict') {
      const fpTail = outcome.fingerprint.slice(-4);
      await this.store.appendAudit({
        ...userScoped(audit),
        action: 'login_file_conflict',
        target: `${agent}/${fileKey}`,
        details: { agent, fileKey, expectedRevision, currentRevision: outcome.currentRevision, fpTail, attemptedFpTail: fingerprint.slice(-4) },
      });
      return { kind: 'conflict', currentRevision: outcome.currentRevision, fpTail };
    }
    if (outcome.kind === 'quota') return { kind: 'quota' };
    return { kind: 'ok', ...toCredentialFileMetaWire(outcome.meta), created: outcome.created };
  }

  /** True when a row existed (deleted + audited); false is the idempotent no-op. */
  async delete(userId: string, agent: string, fileKey: string, audit: AuditBase): Promise<boolean> {
    const deleted = await this.store.deleteUserCredentialFile(userId, agent, fileKey, (meta) => ({
      audit: [{ ...userScoped(audit), action: 'login_file_delete', target: `${meta.agent}/${meta.fileKey}`, details: { agent: meta.agent, fileKey: meta.fileKey, fpTail: meta.fingerprint.slice(-4), revision: meta.revision } }],
    }));
    return deleted !== null;
  }

  /**
   * Decrypt every file of `agent` for the principal. Rows the cipher cannot
   * open (including a row copied from another user/pair, G1) land in
   * `unavailable` with one `login_file_unavailable` audit row each. A row with
   * `disabled_reason` set refuses the whole reveal (G7, fail closed). Exactly
   * one `login_file_read` row per 200, written before the caller answers.
   * @throws CredentialFileDisabledError
   */
  async reveal(principal: AuthenticatedPrincipal, agent: string, purpose: RevealPurpose, audit: AuditBase): Promise<{ files: Record<string, RevealedCredentialFile>; unavailable: string[] }> {
    const rows = await this.store.getUserCredentialFiles(principal.user.id, agent);
    const disabled = rows.find((row) => row.disabledReason !== null);
    if (disabled) throw new CredentialFileDisabledError(disabled.disabledReason!, disabled.fileKey);
    const files: Record<string, RevealedCredentialFile> = {};
    const unavailable: string[] = [];
    const fpTails: Record<string, string> = {};
    for (const row of rows) {
      try {
        const value = this.cipher.decrypt(row.valueEnc, row.keyId, credentialFileContext(row.userId, row.agent, row.fileKey));
        files[row.fileKey] = { value, fingerprint: row.fingerprint, revision: row.revision, method: row.method };
        fpTails[row.fileKey] = row.fingerprint.slice(-4);
      } catch (error) {
        if (!(error instanceof TokenCipherError)) throw error;
        unavailable.push(row.fileKey);
        await this.store.appendAudit({
          ...userScoped(audit),
          action: 'login_file_unavailable',
          target: `${row.agent}/${row.fileKey}`,
          details: { agent: row.agent, fileKey: row.fileKey, keyId: row.keyId, reason: error.reason, purpose: purpose.kind, daemonInstanceId: purpose.daemonInstanceId },
        });
        this.log(`[od-hub] login_file_unavailable user=${principal.user.id} agent=${row.agent} fileKey=${row.fileKey} keyId=${row.keyId} reason=${error.reason}`);
      }
    }
    const details: Record<string, unknown> = {
      agent,
      fileKeys: Object.keys(files),
      fpTails,
      unavailable,
      purpose: purpose.kind,
      daemonInstanceId: purpose.daemonInstanceId,
      keyId: principal.apiKey.id,
    };
    if (purpose.runId !== undefined) details.runId = purpose.runId;
    if (purpose.agentId !== undefined) details.agentId = purpose.agentId;
    await this.store.appendAudit({ ...userScoped(audit), action: 'login_file_read', target: principal.apiKey.id, details });
    return { files, unavailable };
  }
}

/**
 * Per-user budgets for the credential-file routes (G6), on the
 * `GitLabLeaseLimiter` shape: fixed sliding windows per surface, one
 * `login_file_denied{rate_limited}` audit row per user per window.
 */
export type CredentialFileSurface = 'put' | 'writeback' | 'reveal';

export const CREDENTIAL_FILE_RATE: Record<CredentialFileSurface, number> = { put: 30, writeback: 120, reveal: 300 };
const CREDENTIAL_FILE_WINDOW_MS = 60 * 60_000;
const DENIAL_AUDIT_WINDOW_MS = 60 * 60_000;

export class CredentialFileLimiter {
  private readonly now: () => number;
  private readonly rate: Record<CredentialFileSurface, number>;
  private readonly users = new Map<string, { hits: Record<CredentialFileSurface, number[]>; lastDenialAuditAt: number | null }>();

  constructor(options: { now?: () => number; rate?: Partial<Record<CredentialFileSurface, number>> } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.rate = { ...CREDENTIAL_FILE_RATE, ...options.rate };
  }

  take(userId: string, surface: CredentialFileSurface): { ok: true } | { ok: false; retryAfterSec: number; firstDenial: boolean } {
    const nowMs = this.now();
    let budget = this.users.get(userId);
    if (!budget) {
      budget = { hits: { put: [], writeback: [], reveal: [] }, lastDenialAuditAt: null };
      this.users.set(userId, budget);
    }
    const hits = budget.hits[surface];
    let drop = 0;
    while (drop < hits.length && nowMs - hits[drop]! >= CREDENTIAL_FILE_WINDOW_MS) drop += 1;
    if (drop > 0) hits.splice(0, drop);
    if (hits.length >= this.rate[surface]) {
      const retryAfterSec = Math.max(1, Math.ceil((hits[0]! + CREDENTIAL_FILE_WINDOW_MS - nowMs) / 1000));
      const firstDenial = budget.lastDenialAuditAt === null || nowMs - budget.lastDenialAuditAt >= DENIAL_AUDIT_WINDOW_MS;
      if (firstDenial) budget.lastDenialAuditAt = nowMs;
      return { ok: false, retryAfterSec, firstDenial };
    }
    hits.push(nowMs);
    return { ok: true };
  }
}
