/**
 * Envelope cipher for hub keys stored in `daemon_sessions` (F10c §3).
 *
 * Independent re-implementation of the hub's `token-cipher.ts` layout:
 * AES-256-GCM, 12-byte iv, 16-byte tag, blob = `iv|tag|ct`,
 * `keyId = 'k_' + sha256hex(key).slice(0, 12)`.
 *
 * DELIBERATE DEVIATION from the hub cipher: the additional authenticated data
 * is `${keyId}:${sessionId}` instead of `${keyId}` alone. A blob copied from
 * one `daemon_sessions` row into another (or a row whose id was edited) fails
 * authentication instead of decrypting under the wrong session. Consequence: a
 * hub-produced blob (AAD = keyId) does NOT decrypt here, which the unit test
 * documents on purpose.
 *
 * There is no ephemeral fallback: a multi-user daemon without
 * OD_SESSION_ENC_KEY refuses to start (preflight `SESSION_ENC_KEY_MISSING`).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;

export class SessionUndecryptable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionUndecryptable';
  }
}

export const SESSION_ENC_KEY_HELP =
  'OD_SESSION_ENC_KEY must be 32 bytes as 64 hex chars or 44-char base64 (openssl rand -hex 32)';

/** 64 hex chars, or 44-char base64 / base64url (with `=` padding) → 32 bytes. */
export function parseSessionEncKey(raw: string | undefined): Buffer {
  const value = (raw ?? '').trim();
  if (!value) throw new Error(SESSION_ENC_KEY_HELP);
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  if (value.length === 44 && /^[A-Za-z0-9+/_-]{43}=$/.test(value)) {
    const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (decoded.length === 32) return decoded;
  }
  throw new Error(SESSION_ENC_KEY_HELP);
}

export interface SessionCipher {
  readonly keyId: string;
  encrypt(plaintext: string, sessionId: string): Buffer;
  /** Throws `SessionUndecryptable` on keyId mismatch, short blob, or auth failure. */
  decrypt(blob: Buffer, keyId: string, sessionId: string): string;
}

export function keyIdForSessionEncKey(key: Buffer): string {
  return `k_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

export function createSessionCipher(key: Buffer): SessionCipher {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('session cipher key must be 32 bytes');
  const keyId = keyIdForSessionEncKey(key);
  const aadFor = (sessionId: string): Buffer => Buffer.from(`${keyId}:${sessionId}`, 'utf8');
  return {
    keyId,
    encrypt(plaintext, sessionId) {
      if (!sessionId) throw new Error('sessionId is required to bind the envelope');
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aadFor(sessionId));
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decrypt(blob, rowKeyId, sessionId) {
      if (rowKeyId !== keyId) {
        throw new SessionUndecryptable(`session encrypted with unknown key ${rowKeyId}`);
      }
      if (!Buffer.isBuffer(blob) || blob.length < IV_BYTES + TAG_BYTES) {
        throw new SessionUndecryptable('session blob too short');
      }
      const iv = blob.subarray(0, IV_BYTES);
      const tag = blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
      const body = blob.subarray(IV_BYTES + TAG_BYTES);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(aadFor(sessionId));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      } catch {
        throw new SessionUndecryptable('session blob failed authentication');
      }
    },
  };
}
