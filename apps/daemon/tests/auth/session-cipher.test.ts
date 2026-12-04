import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  SessionUndecryptable,
  createSessionCipher,
  keyIdForSessionEncKey,
  parseSessionEncKey,
} from '../../src/auth/session-cipher.js';

const KEY = Buffer.alloc(32, 7);

/** Re-implementation of the hub's `createTokenCipher` (AAD = keyId only). */
function hubEncrypt(key: Buffer, plaintext: string): { blob: Buffer; keyId: string } {
  const keyId = `k_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(keyId, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { blob: Buffer.concat([iv, cipher.getAuthTag(), body]), keyId };
}

describe('session-cipher', () => {
  it('round-trips a key bound to a session id', () => {
    const cipher = createSessionCipher(KEY);
    const blob = cipher.encrypt('odc_secret', 'sess-1');
    expect(cipher.decrypt(blob, cipher.keyId, 'sess-1')).toBe('odc_secret');
  });

  it('uses the iv(12)|tag(16)|ct layout and the hub keyId derivation', () => {
    const cipher = createSessionCipher(KEY);
    const blob = cipher.encrypt('abc', 'sess-1');
    expect(blob.length).toBe(12 + 16 + 3);
    expect(cipher.keyId).toBe(keyIdForSessionEncKey(KEY));
    expect(cipher.keyId).toMatch(/^k_[0-9a-f]{12}$/);
  });

  it('throws SessionUndecryptable on keyId mismatch', () => {
    const cipher = createSessionCipher(KEY);
    const blob = cipher.encrypt('abc', 'sess-1');
    expect(() => cipher.decrypt(blob, 'k_other', 'sess-1')).toThrow(SessionUndecryptable);
  });

  it('throws SessionUndecryptable on a tampered tag', () => {
    const cipher = createSessionCipher(KEY);
    const blob = Buffer.from(cipher.encrypt('abc', 'sess-1'));
    blob[12] = (blob[12] ?? 0) ^ 0xff;
    expect(() => cipher.decrypt(blob, cipher.keyId, 'sess-1')).toThrow(SessionUndecryptable);
  });

  it('refuses a blob transplanted to another session id (AAD binding)', () => {
    const cipher = createSessionCipher(KEY);
    const blob = cipher.encrypt('abc', 'sess-1');
    expect(() => cipher.decrypt(blob, cipher.keyId, 'sess-2')).toThrow(SessionUndecryptable);
  });

  it('refuses short blobs', () => {
    const cipher = createSessionCipher(KEY);
    expect(() => cipher.decrypt(Buffer.alloc(10), cipher.keyId, 'sess-1')).toThrow(SessionUndecryptable);
  });

  it('rejects 31/33-byte keys', () => {
    expect(() => createSessionCipher(Buffer.alloc(31))).toThrow();
    expect(() => createSessionCipher(Buffer.alloc(33))).toThrow();
  });

  it('parses 64-hex and 44-char base64/base64url keys', () => {
    const hex = KEY.toString('hex');
    expect(parseSessionEncKey(hex)).toEqual(KEY);
    expect(parseSessionEncKey(`  ${hex}  `)).toEqual(KEY);
    const b64 = KEY.toString('base64');
    expect(b64.length).toBe(44);
    expect(parseSessionEncKey(b64)).toEqual(KEY);
    const random = randomBytes(32);
    const b64url = random.toString('base64url') + '=';
    expect(parseSessionEncKey(b64url)).toEqual(random);
    expect(() => parseSessionEncKey('')).toThrow(/OD_SESSION_ENC_KEY/);
    expect(() => parseSessionEncKey('abc')).toThrow(/OD_SESSION_ENC_KEY/);
    expect(() => parseSessionEncKey(hex.slice(0, 62))).toThrow(/OD_SESSION_ENC_KEY/);
    expect(() => parseSessionEncKey(undefined)).toThrow(/OD_SESSION_ENC_KEY/);
  });

  it('documents the deviation: a hub-produced blob (AAD = keyId) does not decrypt here', () => {
    const cipher = createSessionCipher(KEY);
    const hub = hubEncrypt(KEY, 'odc_from_hub');
    expect(hub.keyId).toBe(cipher.keyId);
    expect(() => cipher.decrypt(hub.blob, hub.keyId, 'sess-1')).toThrow(SessionUndecryptable);
  });
});
