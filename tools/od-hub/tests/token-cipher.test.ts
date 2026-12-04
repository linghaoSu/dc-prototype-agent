import { describe, expect, it } from 'vitest';

import { createTokenCipher, TokenCipherError } from '../src/server/token-cipher.js';

/**
 * F11a §5: TokenCipher grows a key map (current + previous) so rows sealed
 * under a retired key still decrypt during rotation, and every failure is a
 * typed `TokenCipherError` whose `reason` the secret store can audit.
 */
const kA = Buffer.alloc(32, 0xa1);
const kB = Buffer.alloc(32, 0xb2);

describe('token cipher: multi-key', () => {
  it('a bare Buffer and {current} produce the same keyId and interoperable blobs', () => {
    const bare = createTokenCipher(kA);
    const wrapped = createTokenCipher({ current: kA });
    expect(wrapped.keyId).toBe(bare.keyId);
    expect(wrapped.keyIds).toEqual([bare.keyId]);
    const blob = bare.encrypt('sk-plain');
    expect(wrapped.decrypt(blob, bare.keyId)).toBe('sk-plain');
    expect(bare.decrypt(wrapped.encrypt('other'), wrapped.keyId)).toBe('other');
  });

  it('B = {current:kB, previous:[kA]} decrypts A-sealed rows; encrypt writes only B.keyId; A cannot read B', () => {
    const a = createTokenCipher(kA);
    const b = createTokenCipher({ current: kB, previous: [kA] });
    const sealedByA = a.encrypt('rotated-secret');
    expect(b.canDecrypt(a.keyId)).toBe(true);
    expect(b.decrypt(sealedByA, a.keyId)).toBe('rotated-secret');
    expect(b.keyId).not.toBe(a.keyId);
    expect(b.keyIds).toEqual([b.keyId, a.keyId]);
    const sealedByB = b.encrypt('fresh');
    expect(b.decrypt(sealedByB, b.keyId)).toBe('fresh');
    expect(a.canDecrypt(b.keyId)).toBe(false);
    let caught: unknown;
    try {
      a.decrypt(sealedByB, b.keyId);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TokenCipherError);
    expect((caught as TokenCipherError).reason).toBe('unknown_key');
    expect((caught as TokenCipherError).keyId).toBe(b.keyId);
  });

  it("A's blob presented under B's keyId fails auth_failed; a 20-byte blob is malformed", () => {
    const a = createTokenCipher(kA);
    const b = createTokenCipher({ current: kB, previous: [kA] });
    const sealedByA = a.encrypt('sk-relabelled');
    let caught: unknown;
    try {
      b.decrypt(sealedByA, b.keyId);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TokenCipherError);
    expect((caught as TokenCipherError).reason).toBe('auth_failed');

    let short: unknown;
    try {
      b.decrypt(Buffer.alloc(20, 1), b.keyId);
    } catch (error) {
      short = error;
    }
    expect(short).toBeInstanceOf(TokenCipherError);
    expect((short as TokenCipherError).reason).toBe('malformed');
    // Tamper one ciphertext byte: still the same key id, so it is an auth failure.
    const tampered = Buffer.from(sealedByA);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    let tamper: unknown;
    try {
      b.decrypt(tampered, a.keyId);
    } catch (error) {
      tamper = error;
    }
    expect((tamper as TokenCipherError).reason).toBe('auth_failed');
  });

  it('error messages carry neither plaintext nor key material', () => {
    const a = createTokenCipher(kA);
    const b = createTokenCipher(kB);
    const blob = a.encrypt('super-secret-plaintext');
    const messages: string[] = [];
    for (const attempt of [() => b.decrypt(blob, a.keyId), () => b.decrypt(blob, b.keyId), () => b.decrypt(Buffer.alloc(3), b.keyId)]) {
      try {
        attempt();
      } catch (error) {
        messages.push((error as Error).message);
      }
    }
    expect(messages).toHaveLength(3);
    for (const message of messages) {
      expect(message).not.toContain('super-secret');
      expect(message).not.toContain(kA.toString('base64'));
      expect(message).not.toContain(kB.toString('base64'));
      expect(message).not.toContain(kA.toString('hex'));
    }
    expect(messages[0]).toContain('unknown_key');
  });

  it('dedupes a previous key equal to current, rejects non-32-byte keys, and lists current first', () => {
    const same = createTokenCipher({ current: kA, previous: [kA, kA] });
    expect(same.keyIds).toHaveLength(1);
    const dupPrev = createTokenCipher({ current: kB, previous: [kA, kA] });
    expect(dupPrev.keyIds).toHaveLength(2);
    expect(dupPrev.keyIds[0]).toBe(dupPrev.keyId);
    expect(() => createTokenCipher(Buffer.alloc(16))).toThrow(/32 bytes/);
    expect(() => createTokenCipher({ current: kA, previous: [Buffer.alloc(16)] })).toThrow(/32 bytes/);
  });
});
