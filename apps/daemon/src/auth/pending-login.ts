/**
 * One-shot server-side PKCE state for the browser login flow (F10c §4).
 *
 * The `od_login` cookie carries only an opaque `pendingId`; the verifier, the
 * `state` nonce and the `next` path stay in this process. `consume` deletes on
 * first read, so a replayed callback URL cannot exchange twice. Multi-replica
 * daemons are unsupported by design (in-process map) — see spec §11.
 */
import { randomBytes } from 'node:crypto';

export interface PendingLogin {
  verifierB: string;
  stateB: string;
  next: string;
  createdAt: number;
}

export interface PendingLoginCache {
  set(id: string, entry: PendingLogin): void;
  /** Returns and deletes; null when missing or expired. */
  consume(id: string | undefined | null, nowMs?: number): PendingLogin | null;
  readonly size: number;
}

export const PENDING_LOGIN_TTL_MS = 600_000;
export const PENDING_LOGIN_CAP = 5_000;

export function newPendingLoginId(): string {
  return randomBytes(32).toString('base64url');
}

export function createPendingLoginCache(
  opts: { now?: () => number; ttlMs?: number; cap?: number } = {},
): PendingLoginCache {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? PENDING_LOGIN_TTL_MS;
  const cap = opts.cap ?? PENDING_LOGIN_CAP;
  const map = new Map<string, PendingLogin>();

  function sweep(at: number): void {
    for (const [id, entry] of map) {
      if (at - entry.createdAt >= ttlMs) map.delete(id);
    }
    // Insertion order == age order, so evicting from the front drops the oldest.
    while (map.size >= cap) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  return {
    set(id, entry) {
      sweep(now());
      map.set(id, entry);
    },
    consume(id, nowMs = now()) {
      if (typeof id !== 'string' || id.length === 0) return null;
      const entry = map.get(id);
      if (!entry) return null;
      map.delete(id);
      if (nowMs - entry.createdAt >= ttlMs) return null;
      return entry;
    },
    get size() {
      return map.size;
    },
  };
}
