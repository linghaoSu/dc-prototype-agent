import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Envelope encryption for GitLab access/refresh tokens and user secrets at
 * rest (PLAN §5.3, F11a §5). AES-256-GCM via node:crypto; the ciphertext blob
 * is `<12-byte iv><16-byte tag><ciphertext>` and the row stores `key_id` so a
 * rotation can decrypt old rows with a retired key listed under `previous`.
 *
 * The key id is bound into the GCM tag as additional authenticated data, so a
 * blob copied next to a different `key_id` (or a `key_id` column edited to
 * point at another key) fails authentication instead of decrypting.
 *
 * Every decrypt failure is a `TokenCipherError` whose `reason` a caller may
 * audit; the message never carries plaintext or key bytes.
 */
export interface TokenCipherKeys {
  current: Buffer;
  previous?: readonly Buffer[];
}

export type TokenCipherFailure = 'unknown_key' | 'malformed' | 'auth_failed';

export class TokenCipherError extends Error {
  constructor(readonly reason: TokenCipherFailure, readonly keyId: string) {
    super(`token cipher: ${reason} (key ${keyId})`);
    this.name = 'TokenCipherError';
  }
}

export interface TokenCipher {
  /** Current id — the only id `encrypt()` writes. */
  readonly keyId: string;
  /** Current first, then previous (deduped). */
  readonly keyIds: readonly string[];
  canDecrypt(keyId: string): boolean;
  /**
   * `context` (F15 G1) is bound into the GCM AAD as `key_id || 0x00 || context`,
   * so a blob copied to another row context fails authentication. Omitted
   * context keeps AAD = `key_id` byte-identical to every existing envelope.
   */
  encrypt(plaintext: string, context?: Buffer): Buffer;
  /** @throws TokenCipherError */
  decrypt(blob: Buffer, keyId: string, context?: Buffer): string;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

function keyIdOf(key: Buffer): string {
  return `k_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function aadFor(keyIdAad: Buffer, context: Buffer | undefined): Buffer {
  return context ? Buffer.concat([keyIdAad, Buffer.from([0]), context]) : keyIdAad;
}

function assertKeyLength(key: Buffer): void {
  if (key.length !== 32) throw new Error('token cipher key must be 32 bytes');
}

export function createTokenCipher(input: Buffer | TokenCipherKeys): TokenCipher {
  const keys: TokenCipherKeys = Buffer.isBuffer(input) ? { current: input } : input;
  assertKeyLength(keys.current);
  const map = new Map<string, { key: Buffer; aad: Buffer }>();
  const add = (key: Buffer) => {
    assertKeyLength(key);
    const id = keyIdOf(key);
    if (!map.has(id)) map.set(id, { key, aad: Buffer.from(id, 'utf8') });
  };
  add(keys.current);
  for (const key of keys.previous ?? []) add(key);
  const keyId = keyIdOf(keys.current);
  const current = map.get(keyId)!;
  const keyIds = Object.freeze([...map.keys()]);
  return {
    keyId,
    keyIds,
    canDecrypt(id) {
      return map.has(id);
    },
    encrypt(plaintext, context) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', current.key, iv);
      cipher.setAAD(aadFor(current.aad, context));
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decrypt(blob, rowKeyId, context) {
      const entry = map.get(rowKeyId);
      if (!entry) throw new TokenCipherError('unknown_key', rowKeyId);
      if (blob.length < IV_BYTES + TAG_BYTES) throw new TokenCipherError('malformed', rowKeyId);
      const iv = blob.subarray(0, IV_BYTES);
      const tag = blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
      const body = blob.subarray(IV_BYTES + TAG_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', entry.key, iv);
      decipher.setAAD(aadFor(entry.aad, context));
      decipher.setAuthTag(tag);
      try {
        return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      } catch {
        throw new TokenCipherError('auth_failed', rowKeyId);
      }
    },
  };
}

/**
 * Without TOKEN_ENC_KEY the hub still runs, but with a process-lifetime random
 * key: tokens and user secrets survive only until restart, after which the
 * refresh path fails (re-login) and every stored secret reads `unavailable`.
 * Logged once at startup; refused outright under HUB_REQUIRE_TOKEN_ENC_KEY.
 */
export function createEphemeralTokenCipher(): TokenCipher {
  return createTokenCipher(randomBytes(32));
}
