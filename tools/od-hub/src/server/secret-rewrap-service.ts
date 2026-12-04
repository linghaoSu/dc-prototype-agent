import { credentialFileContext } from './credential-file-names.js';
import { tailOf } from './secret-names.js';
import type { HubStore } from './store.js';
import { TokenCipherError, type TokenCipher, type TokenCipherFailure } from './token-cipher.js';

/**
 * Re-seal `user_secrets` envelopes from a retired key id to the cipher's
 * current key (F13d §2.2). Envelope-only: decrypt with the row's key id,
 * encrypt with `cipher.keyId`, CAS-replace on `(key_id, value_enc)`. There is
 * no bookkeeping table — the rows still under the from key ARE the state, so
 * a rerun is idempotent and a crash mid-way is resumed by simply running again.
 *
 * Plaintext exists only inside `rewrapRow` between decrypt and encrypt and is
 * never logged; audit rows carry ids, names and counters (S1).
 */
export interface SecretRewrapDeps {
  store: HubStore;
  cipher: TokenCipher;
  now: () => Date;
  log: (line: string) => void;
}

export type RewrapRefusal = 'token_enc_key_required' | 'from_key_not_loadable' | 'from_is_current' | 'to_key_not_current';

export class RewrapError extends Error {
  constructor(readonly reason: RewrapRefusal, readonly keyId?: string) {
    super(keyId ? `rewrap refused: ${reason} (${keyId})` : `rewrap refused: ${reason}`);
    this.name = 'RewrapError';
  }
}

export interface RewrapInput {
  /** Explicit retired key ids, or every key id present in the table other than the current one. */
  fromKeyIds: string[] | 'all-retired';
  /** `cipher.encrypt` writes only the current key (W1), so nothing else is accepted. */
  toKeyId: 'current';
  /** Rows per `listUserSecretsByKeyId` page, 1..1000. */
  batch: number;
  dryRun: boolean;
  source: 'cli';
}

export type RewrapRowFailure = TokenCipherFailure | 'reencrypt_verify_failed';

export interface RewrapKeyReport {
  fromKeyId: string;
  /** False when the cipher cannot open this key id: counted, never scanned. */
  loadable: boolean;
  before: number;
  rewrapped: number;
  changed: number;
  missing: number;
  tailMismatch: number;
  failed: Array<{ userId: string; name: string; reason: RewrapRowFailure }>;
  after: number;
}

export interface RewrapReport {
  toKeyId: string;
  dryRun: boolean;
  perKey: RewrapKeyReport[];
  /** Read-only inventory; grants are not rewrapped (design §3 scopes F13d to user_secrets). */
  oauthGrantsByKeyId: Array<{ keyId: string | null; count: number }>;
  /** Σ `after` over targeted + unloadable keys: the operator's gate before removing a key. */
  remaining: number;
  durationMs: number;
}

export const REWRAP_BATCH_MIN = 1;
export const REWRAP_BATCH_MAX = 1000;
export const REWRAP_BATCH_DEFAULT = 200;

export class SecretRewrapService {
  private readonly store: HubStore;
  private readonly cipher: TokenCipher;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;

  constructor(deps: SecretRewrapDeps) {
    this.store = deps.store;
    this.cipher = deps.cipher;
    this.now = deps.now;
    this.log = deps.log;
  }

  async rewrap(input: RewrapInput): Promise<RewrapReport> {
    const startedAt = this.now().getTime();
    // Preconditions (W4): refuse before any row is read or written.
    if (input.toKeyId !== 'current') throw new RewrapError('to_key_not_current', String(input.toKeyId));
    if (!Number.isInteger(input.batch) || input.batch < REWRAP_BATCH_MIN || input.batch > REWRAP_BATCH_MAX) {
      throw new Error(`rewrap batch must be an integer between ${REWRAP_BATCH_MIN} and ${REWRAP_BATCH_MAX}`);
    }
    if (input.fromKeyIds !== 'all-retired') {
      for (const from of input.fromKeyIds) {
        if (from === this.cipher.keyId) throw new RewrapError('from_is_current', from);
        if (!this.cipher.canDecrypt(from)) throw new RewrapError('from_key_not_loadable', from);
      }
    }

    const counts = new Map<string, number>();
    // F15: login-file envelopes are rewrapped in the same pass; `before`/`after` count both tables.
    for (const c of [...(await this.store.countUserSecretsByKeyId()), ...(await this.store.countUserCredentialFilesByKeyId())]) {
      counts.set(c.keyId, (counts.get(c.keyId) ?? 0) + c.count);
    }
    const targets = input.fromKeyIds === 'all-retired'
      ? [...counts.keys()].filter((id) => id !== this.cipher.keyId)
      : [...new Set(input.fromKeyIds)];
    // W4 invariant: every key id present in the table that the cipher cannot
    // open is reported and counted toward `remaining`, whether or not the
    // operator named it. An explicit `--from` narrows what is rewrapped, never
    // what the operator is told about — otherwise exit 0 could bless a table
    // that still holds rows nobody can decrypt.
    for (const id of counts.keys()) {
      if (id === this.cipher.keyId || this.cipher.canDecrypt(id) || targets.includes(id)) continue;
      targets.push(id);
    }

    const perKey: RewrapKeyReport[] = [];
    for (const from of targets) {
      const before = counts.get(from) ?? 0;
      if (!this.cipher.canDecrypt(from)) {
        this.log(`[od-hub] rewrap: key ${from} holds ${before} row(s) but is not loadable; add it to TOKEN_ENC_KEYS_PREVIOUS`);
        perKey.push({ fromKeyId: from, loadable: false, before, rewrapped: 0, changed: 0, missing: 0, tailMismatch: 0, failed: [], after: before });
        continue;
      }
      perKey.push(await this.rewrapKey(from, before, input));
    }

    const oauthGrantsByKeyId = await this.store.countOAuthGrantsByKeyId();
    return {
      toKeyId: this.cipher.keyId,
      dryRun: input.dryRun,
      perKey,
      oauthGrantsByKeyId,
      remaining: perKey.reduce((sum, k) => sum + k.after, 0),
      durationMs: Math.max(0, this.now().getTime() - startedAt),
    };
  }

  private async rewrapKey(from: string, before: number, input: RewrapInput): Promise<RewrapKeyReport> {
    const report: RewrapKeyReport = { fromKeyId: from, loadable: true, before, rewrapped: 0, changed: 0, missing: 0, tailMismatch: 0, failed: [], after: before };
    let after: { userId: string; name: string } | null = null;
    for (;;) {
      const page = await this.store.listUserSecretsByKeyId(from, after, input.batch);
      for (const row of page) {
        // Advance BEFORE the outcome: a row that fails stays under `from`, and
        // the cursor must move past it or the loop would never terminate.
        after = { userId: row.userId, name: row.name };
        if (input.dryRun) continue;
        await this.rewrapRow(row, from, input, report);
      }
      if (page.length < input.batch) break;
    }
    let afterFile: { userId: string; agent: string; fileKey: string } | null = null;
    for (;;) {
      const page = await this.store.listUserCredentialFilesByKeyId(from, afterFile, input.batch);
      for (const row of page) {
        afterFile = { userId: row.userId, agent: row.agent, fileKey: row.fileKey };
        if (input.dryRun) continue;
        await this.rewrapFileRow(row, from, input, report);
      }
      if (page.length < input.batch) break;
    }
    if (!input.dryRun) {
      const counts = await this.store.countUserSecretsByKeyId();
      const fileCounts = await this.store.countUserCredentialFilesByKeyId();
      report.after = (counts.find((c) => c.keyId === from)?.count ?? 0) + (fileCounts.find((c) => c.keyId === from)?.count ?? 0);
      if (report.rewrapped + report.changed + report.missing + report.failed.length > 0) {
        await this.store.appendAudit({
          actorUserId: null,
          workspaceId: null,
          action: 'secrets_rewrapped',
          target: from,
          details: {
            fromKeyId: from,
            toKeyId: this.cipher.keyId,
            count: report.rewrapped,
            changed: report.changed,
            missing: report.missing,
            failed: report.failed.length,
            tailMismatch: report.tailMismatch,
            batch: input.batch,
            source: input.source,
          },
        });
      }
      this.log(`[od-hub] rewrap ${from} -> ${this.cipher.keyId}: before=${before} rewrapped=${report.rewrapped} changed=${report.changed} missing=${report.missing} failed=${report.failed.length} tailMismatch=${report.tailMismatch} after=${report.after}`);
    }
    return report;
  }

  /** F15 G1: decrypt and re-encrypt under the row's owner/pair context; never logged. */
  private async rewrapFileRow(
    row: { userId: string; agent: string; fileKey: string; valueEnc: Buffer; keyId: string },
    from: string,
    input: RewrapInput,
    report: RewrapKeyReport,
  ): Promise<void> {
    const name = `${row.agent}/${row.fileKey}`;
    const failRow = async (reason: RewrapRowFailure) => {
      report.failed.push({ userId: row.userId, name, reason });
      await this.store.appendAudit({
        actorUserId: null,
        workspaceId: null,
        action: 'secret_rewrap_failed',
        target: name,
        details: { userId: row.userId, name, table: 'user_credential_files', fromKeyId: from, reason, source: input.source },
      });
      this.log(`[od-hub] rewrap failed user=${row.userId} loginFile=${name} fromKeyId=${from} reason=${reason}`);
    };
    const context = credentialFileContext(row.userId, row.agent, row.fileKey);
    let next: Buffer;
    {
      let plaintext: string | undefined;
      try {
        plaintext = this.cipher.decrypt(row.valueEnc, row.keyId, context);
      } catch (error) {
        if (!(error instanceof TokenCipherError)) throw error;
        await failRow(error.reason);
        return;
      }
      next = this.cipher.encrypt(plaintext, context);
      let verified = false;
      try {
        verified = this.cipher.decrypt(next, this.cipher.keyId, context) === plaintext;
      } catch {
        verified = false;
      }
      plaintext = undefined;
      if (!verified) {
        await failRow('reencrypt_verify_failed');
        return;
      }
    }
    const outcome = await this.store.replaceUserCredentialFileEnvelope({
      userId: row.userId, agent: row.agent, fileKey: row.fileKey,
      expectedKeyId: row.keyId, expectedValueEnc: row.valueEnc, valueEnc: next, keyId: this.cipher.keyId,
    });
    if (outcome === 'replaced') report.rewrapped += 1;
    else if (outcome === 'changed') report.changed += 1;
    else report.missing += 1;
  }

  private async rewrapRow(
    row: { userId: string; name: string; valueEnc: Buffer; keyId: string; tail: string },
    from: string,
    input: RewrapInput,
    report: RewrapKeyReport,
  ): Promise<void> {
    const failRow = async (reason: RewrapRowFailure) => {
      report.failed.push({ userId: row.userId, name: row.name, reason });
      await this.store.appendAudit({
        actorUserId: null,
        workspaceId: null,
        action: 'secret_rewrap_failed',
        target: row.name,
        details: { userId: row.userId, name: row.name, fromKeyId: from, reason, source: input.source },
      });
      this.log(`[od-hub] rewrap failed user=${row.userId} name=${row.name} fromKeyId=${from} reason=${reason}`);
    };
    let next: Buffer;
    {
      let plaintext: string | undefined;
      try {
        // The row's own key id is provenance; the GCM AAD catches a tampered key_id column.
        plaintext = this.cipher.decrypt(row.valueEnc, row.keyId);
      } catch (error) {
        if (!(error instanceof TokenCipherError)) throw error;
        await failRow(error.reason);
        return;
      }
      if (tailOf(plaintext) !== row.tail) report.tailMismatch += 1;
      next = this.cipher.encrypt(plaintext);
      // Read-back before commit (D4): never persist an envelope that does not open.
      let verified = false;
      try {
        verified = this.cipher.decrypt(next, this.cipher.keyId) === plaintext;
      } catch {
        verified = false;
      }
      plaintext = undefined;
      if (!verified) {
        await failRow('reencrypt_verify_failed');
        return;
      }
    }
    const outcome = await this.store.replaceUserSecretEnvelope({
      userId: row.userId,
      name: row.name,
      expectedKeyId: row.keyId,
      expectedValueEnc: row.valueEnc,
      valueEnc: next,
      keyId: this.cipher.keyId,
    });
    if (outcome === 'replaced') report.rewrapped += 1;
    else if (outcome === 'changed') report.changed += 1;
    else report.missing += 1;
  }
}
