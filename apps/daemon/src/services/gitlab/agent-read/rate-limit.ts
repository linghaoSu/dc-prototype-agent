// #27 §7 — per-run lease budget: at most N leases per sliding minute and at
// most C in flight. Purely in memory (the durable record is the hub's
// `secret_read` row); the hub's own per-user budget stays the final gate.

export interface ReadRateLimiter {
  /** Takes a slot or answers how long to wait. */
  acquire(key: string): { ok: true; release: () => void } | { ok: false; retryAfterSec: number };
  forget(key: string): void;
}

export function createReadRateLimiter(input: { perMinute: number; concurrency: number; now?: () => number }): ReadRateLimiter {
  const now = input.now ?? Date.now;
  const windows = new Map<string, { stamps: number[]; inFlight: number }>();
  const WINDOW_MS = 60_000;

  return {
    acquire(key) {
      const at = now();
      const entry = windows.get(key) ?? { stamps: [], inFlight: 0 };
      entry.stamps = entry.stamps.filter((t) => at - t < WINDOW_MS);
      windows.set(key, entry);
      if (entry.inFlight >= input.concurrency) return { ok: false, retryAfterSec: 1 };
      if (entry.stamps.length >= input.perMinute) {
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((WINDOW_MS - (at - entry.stamps[0]!)) / 1000)) };
      }
      entry.stamps.push(at);
      entry.inFlight += 1;
      let released = false;
      return {
        ok: true,
        release: () => {
          if (released) return;
          released = true;
          entry.inFlight = Math.max(0, entry.inFlight - 1);
        },
      };
    },
    forget(key) {
      windows.delete(key);
    },
  };
}
