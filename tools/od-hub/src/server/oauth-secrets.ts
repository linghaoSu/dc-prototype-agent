import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** 32 random bytes as base64url (256-bit): OAuth state, PKCE verifiers, and one-time codes. */
const SECRET_BYTES = 32;

export const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function mintSecret(): string {
  return randomBytes(SECRET_BYTES).toString('base64url');
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function secretEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
