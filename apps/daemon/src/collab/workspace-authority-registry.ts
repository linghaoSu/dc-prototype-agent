/**
 * Per-principal workspace authority registry (F10d §2.1).
 *
 * One `WorkspaceAuthority` bundles every broker/cache that used to be a
 * process-wide singleton in server.ts: the directory authority broker, the
 * exact authority and exact context caches, and the Native Hub session used
 * for collaboration calls. Partitions are
 * keyed by `principal.identityKey` (sha256 of the presented control key), so
 * two keys of one user are two partitions and a cookie session and a CLI
 * bearer of the same person never share a lease (I-B).
 *
 * Non-user principals (service tokens, single-user local) share the
 * `singleton`, which server.ts builds from the existing closures. In
 * multi-user mode the singleton is a SIGNED-OUT authority: it holds no key and
 * its directory is empty, so work that has no principal fails closed (I-H).
 *
 * Eviction is an insertion-order LRU sized by `maxActive`, mirroring
 * auth/resolve-principal.ts. Nothing evicts on a timer.
 */
import { identityKeyOf, type Principal, type UserPrincipal } from '../auth/principal.js';
import type { NativeHubControlApiContext } from '../integrations/native-hub-context.js';
import type { createWorkspaceDirectoryAuthorityBroker } from './native-hub-workspace-context.js';
import type { WorkspaceContextProvider } from './workspace-context.js';
import type { WorkspaceExactAuthorityCache } from './workspace-exact-authority-cache.js';
import type { WorkspaceExactContextCache } from './workspace-exact-context-cache.js';

export const SINGLETON_IDENTITY_KEY = '__singleton__';

export type WorkspaceDirectoryAuthorityBroker = ReturnType<
  typeof createWorkspaceDirectoryAuthorityBroker
>;

export interface WorkspaceAuthority {
  /** `identityKeyOf(principal)`; `'__singleton__'` for non-user principals. */
  readonly identityKey: string;
  readonly principalKind: 'user' | 'singleton';
  /** The hub session hub calls on behalf of this principal are made with. */
  nativeHubSession(): NativeHubControlApiContext | null;
  /** Non-secret cache identity of the partition. */
  directoryIdentity(): string;
  readonly exactCache: WorkspaceExactAuthorityCache;
  readonly directory: WorkspaceDirectoryAuthorityBroker;
  readonly exactContextCache: WorkspaceExactContextCache;
  /** Read-only observation provider wrapped by the exact context cache. */
  readonly workspaceContext: WorkspaceContextProvider;
  /** Per-entry in-memory pin (user entries only; the singleton uses the file store). */
  activeWorkspaceId: string | null;
  lastUsedAt: number;
}

export interface WorkspaceAuthorityRegistry {
  /** Authority for this principal; touches the LRU and builds on miss. */
  for(principal: Principal): WorkspaceAuthority;
  /** Existing authority by identity key; never builds (F11c seam). */
  forIdentityKey(identityKey: string): WorkspaceAuthority | null;
  readonly singleton: WorkspaceAuthority;
  evict(identityKey: string): void;
  size(): number;
}

export const DEFAULT_MAX_ACTIVE_PRINCIPALS = 256;
export const MIN_ACTIVE_PRINCIPALS = 8;

export function readMaxActivePrincipals(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OD_MAX_ACTIVE_PRINCIPALS?.trim();
  if (!raw) return DEFAULT_MAX_ACTIVE_PRINCIPALS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_ACTIVE_PRINCIPALS;
  return Math.max(MIN_ACTIVE_PRINCIPALS, parsed);
}

/** Short, non-secret identity for log lines (I-I). */
export function identityKeyPrefix(identityKey: string): string {
  return identityKey === SINGLETON_IDENTITY_KEY ? identityKey : identityKey.slice(0, 12);
}

/**
 * A user entry's session closures read the principal through this accessor so
 * the key they carry is always the most recently presented one. The field is
 * non-enumerable and has no `toJSON`, so serializing an authority never leaks
 * a principal (and a principal's own toJSON strips its keys anyway).
 */
const ENTRY_PRINCIPAL = Symbol('od.workspace-authority.principal');

type UserEntry = WorkspaceAuthority & { [ENTRY_PRINCIPAL]?: UserPrincipal };

/**
 * Read the principal currently bound to a user authority. `build(p)` receives
 * the first principal; later `for(p)` hits rebind through this accessor.
 */
export function boundPrincipalOf(authority: WorkspaceAuthority): UserPrincipal | null {
  return (authority as UserEntry)[ENTRY_PRINCIPAL] ?? null;
}

function bindPrincipal(authority: WorkspaceAuthority, principal: UserPrincipal): void {
  Object.defineProperty(authority, ENTRY_PRINCIPAL, {
    value: principal,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

export function createWorkspaceAuthorityRegistry(deps: {
  multiUser: boolean;
  singleton: WorkspaceAuthority;
  build: (principal: UserPrincipal) => WorkspaceAuthority;
  maxActive?: number;
  now?: () => number;
  onEvict?: (authority: WorkspaceAuthority) => void;
  log?: (line: string) => void;
  /**
   * F10d I-H: whether a principal may still (re)build a partition. A cookie
   * principal frozen inside a timer/poller closure outlives its session; once
   * that session is revoked or evicted, `for(p)` must answer the signed-out
   * singleton instead of resurrecting the user's key. Defaults to "live".
   */
  isPrincipalLive?: (principal: UserPrincipal) => boolean;
}): WorkspaceAuthorityRegistry {
  const now = deps.now ?? Date.now;
  const maxActive = Math.max(1, deps.maxActive ?? DEFAULT_MAX_ACTIVE_PRINCIPALS);
  const log = deps.log ?? ((line: string) => console.info(line));
  // Insertion-order LRU: a hit is re-inserted so the oldest untouched entry is at the front.
  const entries = new Map<string, WorkspaceAuthority>();

  function touch(identityKey: string, entry: WorkspaceAuthority): void {
    entries.delete(identityKey);
    entries.set(identityKey, entry);
    entry.lastUsedAt = now();
  }

  function evict(identityKey: string): void {
    if (identityKey === SINGLETON_IDENTITY_KEY) return;
    const entry = entries.get(identityKey);
    if (!entry) return;
    // Remove from the map FIRST so a `for(p)` racing on the same key during the
    // reset callbacks builds a fresh partition instead of re-touching a dying one.
    entries.delete(identityKey);
    const idleMs = Math.max(0, now() - entry.lastUsedAt);
    // Fence every cache before the caller learns about the eviction: a late
    // in-flight directory read on this partition must land in a retired
    // generation, not seed a lease somebody could still be reading.
    const failures: unknown[] = [];
    for (const reset of [
      () => entry.directory.resetIdentity(),
      () => entry.exactCache.resetIdentity(),
      () => entry.exactContextCache.resetIdentity(),
    ]) {
      try {
        reset();
      } catch (error) {
        failures.push(error);
      }
    }
    // Drop the bound principal so the retained closure cannot keep the key alive.
    bindPrincipalNull(entry);
    log(`[authority] partition_evicted identityKey=${identityKeyPrefix(identityKey)} idleMs=${idleMs}`);
    try {
      deps.onEvict?.(entry);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) throw failures[0];
  }

  function bindPrincipalNull(entry: WorkspaceAuthority): void {
    Object.defineProperty(entry, ENTRY_PRINCIPAL, {
      value: undefined,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }

  return {
    singleton: deps.singleton,
    for(principal) {
      const identityKey = identityKeyOf(principal);
      if (identityKey === SINGLETON_IDENTITY_KEY || principal.kind !== 'user') {
        return deps.singleton;
      }
      const existing = entries.get(identityKey);
      if (existing) {
        // Same sha256 ⇒ same key material; rebind so the closures read the
        // request that is actually doing the work (I-A).
        bindPrincipal(existing, principal);
        touch(identityKey, existing);
        return existing;
      }
      if (deps.isPrincipalLive && !deps.isPrincipalLive(principal)) {
        log(`[authority] partition_rebuild_refused identityKey=${identityKeyPrefix(identityKey)} reason=principal_not_live`);
        return deps.singleton;
      }
      const built = deps.build(principal);
      bindPrincipal(built, principal);
      touch(identityKey, built);
      log(`[authority] partition_created identityKey=${identityKeyPrefix(identityKey)}`);
      while (entries.size > maxActive) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        evict(oldest);
      }
      return built;
    },
    forIdentityKey(identityKey) {
      if (identityKey === SINGLETON_IDENTITY_KEY) return deps.singleton;
      const entry = entries.get(identityKey);
      if (!entry) return null;
      touch(identityKey, entry);
      return entry;
    },
    evict,
    size() {
      return entries.size;
    },
  };
}
