// Shared primitives for the catalogue scans behind hot read routes
// (`GET /api/design-systems`, `GET /api/skills`, `GET /api/projects/:id/files`).
//
// Those routes used to re-read and re-parse every manifest on every request,
// one strictly sequential `await` after another. Each fs call is a round trip
// through libuv's small shared thread pool, so a page open that fires a few
// dozen of them at once queued thousands of serial fs operations behind each
// other and every one of them came back in seconds.
//
// Two invariants make the cached form exactly as fresh as the uncached one:
//   1. A cached parse is reused only while every input file's stat signature
//      (inode, size, mtime, ctime) is unchanged — a write through any path
//      (daemon, agent CLI, git checkout) changes at least one of them.
//   2. Directory listings are never cached: entry add/remove is always seen.
//      The one exception is the app's own bundled catalogue roots (see
//      `registerBundledScanRoot` below), shared for a couple of seconds.

import { stat } from 'node:fs/promises';

/**
 * A string that changes whenever the file (or directory) at `p` changes:
 * content writes bump mtime/size, renames/replacements bump ino/ctime, and a
 * directory's mtime moves when an entry is added or removed. `'-'` stands for
 * "absent or unreadable" so appearing/disappearing files invalidate too.
 */
export async function statSignature(p: string): Promise<string> {
  try {
    const st = await stat(p, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return '-';
  }
}

/**
 * `items.map(fn)` with at most `limit` calls in flight, results in input
 * order. Keeps a scan from being one serial chain of thread-pool round trips
 * without letting a single request flood the pool for every other request.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T, i);
    }
  };
  const workers: Promise<void>[] = [];
  for (let w = 0; w < Math.min(Math.max(1, limit), items.length); w++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

export type Limiter = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * A concurrency gate: at most `limit` calls of `fn` run at once, the rest
 * wait in FIFO order. Pass one gate down a recursive walk so the bound holds
 * for the whole walk rather than per level. Never hold a gate slot while
 * awaiting another call through the same gate.
 */
export function createLimiter(limit: number): Limiter {
  const max = Math.max(1, limit);
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    // A released slot is handed straight to the next waiter (active is not
    // decremented), so a caller arriving in between cannot overshoot `max`.
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * A bounded map from a key (usually an absolute directory) to a parsed value
 * plus the signature it was parsed under. Concurrent misses for the same key
 * and signature share one parse.
 */
export class SignatureCache<V> {
  private readonly entries = new Map<string, { signature: string; value: Promise<V> }>();

  constructor(private readonly limit = 2000) {}

  get(key: string, signature: string, load: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key);
    if (hit && hit.signature === signature) return hit.value;
    const value = load();
    this.entries.delete(key);
    this.entries.set(key, { signature, value });
    // A failed parse must not be pinned: drop it so the next call retries.
    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}

// Roots whose content ships with the app (bundled design systems, skills and
// design templates). In a packaged or container install they are read-only;
// in a source checkout they change only when a developer edits the repo. Their
// scans are shared for a short window instead of re-validated per request, so
// a burst of catalogue reads costs one scan, not one per request. Every other
// root (user, team and project directories the daemon and agents write to)
// is never registered and stays validated on every call.
const bundledScanRoots = new Set<string>();
export const BUNDLED_SCAN_TTL_MS = 2_000;

export function registerBundledScanRoot(root: string): void {
  if (root) bundledScanRoots.add(root);
}

export function isBundledScanRoot(root: string): boolean {
  return bundledScanRoots.has(root);
}

/**
 * Share `scan(root)` for `ttlMs` when `root` is a registered bundled root;
 * call it straight through otherwise. Concurrent callers share one scan.
 */
export class BundledRootSnapshots<V> {
  private readonly snapshots = new Map<string, { at: number; value: Promise<V> }>();

  constructor(private readonly now: () => number = Date.now) {}

  get(root: string, scan: () => Promise<V>, ttlMs = BUNDLED_SCAN_TTL_MS): Promise<V> {
    if (!isBundledScanRoot(root)) return scan();
    const hit = this.snapshots.get(root);
    const t = this.now();
    if (hit && t - hit.at < ttlMs) return hit.value;
    const value = scan();
    this.snapshots.set(root, { at: t, value });
    value.catch(() => {
      if (this.snapshots.get(root)?.value === value) this.snapshots.delete(root);
    });
    return value;
  }

  clear(): void {
    this.snapshots.clear();
  }
}
