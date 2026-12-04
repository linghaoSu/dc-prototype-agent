// F10d §2.1 — the per-principal authority registry. Uses the REAL directory
// broker and caches so partition isolation is tested end-to-end in-process.

import { describe, expect, it, vi } from 'vitest';

import { createUserPrincipal, LOCAL_IMPLICIT, type Principal, type UserPrincipal } from '../../src/auth/principal.js';
import { currentPrincipal, hasRequestPrincipal, runWithPrincipal } from '../../src/auth/principal-context.js';
import { nativeHubContextFor } from '../../src/collab/principal-native-hub-context.js';
import {
  createWorkspaceDirectoryAuthorityBroker,
  type WorkspaceDirectoryFetchResult,
} from '../../src/collab/native-hub-workspace-context.js';
import {
  boundPrincipalOf,
  createWorkspaceAuthorityRegistry,
  readMaxActivePrincipals,
  SINGLETON_IDENTITY_KEY,
  type WorkspaceAuthority,
} from '../../src/collab/workspace-authority-registry.js';
import { createWorkspaceExactAuthorityCache } from '../../src/collab/workspace-exact-authority-cache.js';
import { createWorkspaceExactContextCache } from '../../src/collab/workspace-exact-context-cache.js';
import { createDevWorkspaceContextProvider } from '../../src/collab/workspace-context.js';

const KEY_A = 'odc_' + 'a'.repeat(40);
const KEY_B = 'odc_' + 'b'.repeat(40);
const KEY_C = 'odc_' + 'c'.repeat(40);

function user(controlKey: string, via: 'cookie' | 'bearer' = 'bearer'): UserPrincipal {
  const id = `user-${controlKey.slice(4, 5)}`;
  return createUserPrincipal({
    kind: 'user',
    hubUserId: id,
    user: { id, email: `${id}@example.test` },
    source: via === 'cookie' ? { via: 'cookie', sessionId: `sess-${id}` } : { via: 'bearer' },
    hubUrl: 'http://hub.test',
    controlKey,
    runtimeKey: null,
  });
}

type Seen = { authorization: string | null };

function directoryFor(hubUserId: string): WorkspaceDirectoryFetchResult {
  return {
    ok: true,
    items: [{
      workspaceId: `u${hubUserId}`,
      workspaceName: 'personal',
      workspaceType: 'personal',
      workspaceMemberId: `mem-${hubUserId}`,
      role: 'owner',
      gitlabAccessLevel: 50 as const,
      memberStatus: 'active',
      lifecycleState: 'active',
    }],
  };
}

function buildAuthority(options: {
  identityKey: string;
  principalKind: 'user' | 'singleton';
  session: () => ReturnType<typeof nativeHubContextFor> | null;
  fetchDirectory: () => Promise<WorkspaceDirectoryFetchResult>;
  decisions?: Array<{ reason: string }>;
}): WorkspaceAuthority {
  const identity = () => options.identityKey;
  const exactCache = createWorkspaceExactAuthorityCache({ identity });
  const directory = createWorkspaceDirectoryAuthorityBroker({
    fetchDirectory: options.fetchDirectory,
    identityKey: identity,
    onDecision: (input) => options.decisions?.push({ reason: input.reason }),
    onAcceptedResult: (result, id) => exactCache.observe(id, result.items),
  });
  const workspaceContext = createDevWorkspaceContextProvider();
  return {
    identityKey: options.identityKey,
    principalKind: options.principalKind,
    nativeHubSession: options.session,
    directoryIdentity: identity,
    exactCache,
    directory,
    exactContextCache: createWorkspaceExactContextCache({ provider: workspaceContext, identity }),
    workspaceContext,
    activeWorkspaceId: null,
    lastUsedAt: 0,
  };
}

function harness(options: { maxActive?: number; multiUser?: boolean } = {}) {
  const fetches: Array<{ identityKey: string; seen: Seen }> = [];
  const singleton = buildAuthority({
    identityKey: SINGLETON_IDENTITY_KEY,
    principalKind: 'singleton',
    session: () => null,
    fetchDirectory: async () => ({ ok: true, items: [] }),
  });
  const evicted: string[] = [];
  const logs: string[] = [];
  const registry = createWorkspaceAuthorityRegistry({
    multiUser: options.multiUser ?? true,
    singleton,
    ...(options.maxActive === undefined ? {} : { maxActive: options.maxActive }),
    log: (line) => { logs.push(line); },
    onEvict: (authority) => { evicted.push(authority.identityKey); },
    build: (principal) => {
      const decisions: Array<{ reason: string }> = [];
      let authority!: WorkspaceAuthority;
      authority = buildAuthority({
        identityKey: principal.identityKey,
        principalKind: 'user',
        session: () => nativeHubContextFor(boundPrincipalOf(authority) ?? principal),
        decisions,
        fetchDirectory: async () => {
          const bound = boundPrincipalOf(authority) ?? principal;
          fetches.push({
            identityKey: principal.identityKey,
            seen: { authorization: `Bearer ${bound.controlKey}` },
          });
          await new Promise((resolve) => setTimeout(resolve, 5));
          return directoryFor(bound.hubUserId);
        },
      });
      (authority as WorkspaceAuthority & { decisions: typeof decisions }).decisions = decisions;
      return authority;
    },
  });
  return { registry, singleton, fetches, evicted, logs };
}

describe('createWorkspaceAuthorityRegistry', () => {
  it('two keys → two partitions with distinct broker/cache objects', () => {
    const { registry } = harness();
    const a = registry.for(user(KEY_A));
    const b = registry.for(user(KEY_B));
    expect(a).not.toBe(b);
    expect(a.directory).not.toBe(b.directory);
    expect(a.exactCache).not.toBe(b.exactCache);
    expect(a.exactContextCache).not.toBe(b.exactContextCache);
    expect(registry.size()).toBe(2);
  });

  it('interleaved reads never cross keys and each partition sees only its own rows', async () => {
    const { registry, fetches } = harness();
    const a = registry.for(user(KEY_A));
    const b = registry.for(user(KEY_B));
    const [ra, rb] = await Promise.all([a.directory.read(), b.directory.read()]);
    expect(ra.items[0]?.workspaceId).toBe('uuser-a');
    expect(rb.items[0]?.workspaceId).toBe('uuser-b');
    expect(fetches).toHaveLength(2);
    for (const fetched of fetches) {
      const expectedKey = fetched.identityKey === a.identityKey ? KEY_A : KEY_B;
      expect(fetched.seen.authorization).toBe(`Bearer ${expectedKey}`);
    }
  });

  it("B's invalidate leaves A's lease intact", async () => {
    const { registry } = harness();
    const a = registry.for(user(KEY_A)) as WorkspaceAuthority & { decisions: Array<{ reason: string }> };
    const b = registry.for(user(KEY_B));
    await a.directory.read();
    await b.directory.read();
    b.directory.invalidate('event_dirty');
    a.decisions.length = 0;
    await a.directory.read();
    expect(a.decisions.map((d) => d.reason)).toContain('lease_hit');
  });

  it('cookie and bearer principals with one control key share one partition', () => {
    const { registry } = harness();
    const viaCookie = registry.for(user(KEY_A, 'cookie'));
    const viaBearer = registry.for(user(KEY_A, 'bearer'));
    expect(viaCookie).toBe(viaBearer);
    expect(registry.size()).toBe(1);
    // The most recently presented principal is the one the closures read.
    expect(boundPrincipalOf(viaCookie)?.source.via).toBe('bearer');
  });

  it('service and LOCAL_IMPLICIT map to the singleton', () => {
    const { registry, singleton } = harness();
    expect(registry.for({ kind: 'service', via: 'api-token' })).toBe(singleton);
    expect(registry.for(LOCAL_IMPLICIT)).toBe(singleton);
    expect(registry.forIdentityKey(SINGLETON_IDENTITY_KEY)).toBe(singleton);
    expect(registry.size()).toBe(0);
  });

  it('LRU eviction at maxActive resets every cache, fires onEvict, and forgets the key', async () => {
    const { registry, evicted, logs } = harness({ maxActive: 2 });
    const a = registry.for(user(KEY_A));
    const resets = [
      vi.spyOn(a.directory, 'resetIdentity'),
      vi.spyOn(a.exactCache, 'resetIdentity'),
      vi.spyOn(a.exactContextCache, 'resetIdentity'),
    ];
    registry.for(user(KEY_B));
    registry.for(user(KEY_C));
    expect(registry.size()).toBe(2);
    expect(registry.forIdentityKey(a.identityKey)).toBeNull();
    for (const spy of resets) expect(spy).toHaveBeenCalledTimes(1);
    expect(evicted).toEqual([a.identityKey]);
    expect(boundPrincipalOf(a)).toBeNull();
    expect(logs.some((l) => l.includes(`partition_evicted identityKey=${a.identityKey.slice(0, 12)}`))).toBe(true);
    expect(logs.join('\n')).not.toContain(KEY_A);
  });

  it('touching an entry keeps it alive past newer untouched ones', () => {
    const { registry } = harness({ maxActive: 2 });
    const a = registry.for(user(KEY_A));
    registry.for(user(KEY_B));
    registry.for(user(KEY_A)); // touch → B is now oldest
    registry.for(user(KEY_C));
    expect(registry.forIdentityKey(a.identityKey)).toBe(a);
    expect(registry.forIdentityKey(user(KEY_B).identityKey)).toBeNull();
  });

  it('the singleton is never evicted and forIdentityKey never builds', () => {
    const { registry, singleton } = harness({ maxActive: 1 });
    registry.evict(SINGLETON_IDENTITY_KEY);
    expect(registry.singleton).toBe(singleton);
    registry.for(user(KEY_A));
    registry.for(user(KEY_B));
    expect(registry.singleton).toBe(singleton);
    expect(registry.forIdentityKey(user(KEY_C).identityKey)).toBeNull();
    expect(registry.size()).toBe(1);
  });

  it('no enumerable string reachable from the registry equals a control key', () => {
    const { registry } = harness();
    registry.for(user(KEY_A));
    registry.for(user(KEY_B));
    const seen = new Set<unknown>();
    const walk = (value: unknown, depth: number): void => {
      if (depth > 6 || value === null || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      for (const child of Object.values(value as Record<string, unknown>)) {
        if (typeof child === 'string') {
          expect(child).not.toBe(KEY_A);
          expect(child).not.toBe(KEY_B);
        } else {
          walk(child, depth + 1);
        }
      }
    };
    walk(registry.for(user(KEY_A)), 0);
    walk(registry.for(user(KEY_B)), 0);
    expect(JSON.stringify(registry.for(user(KEY_A)))).not.toContain(KEY_A);
  });
});

describe('principal context (ALS)', () => {
  it('resolves to LOCAL_IMPLICIT outside a request and to the run principal inside', async () => {
    expect(hasRequestPrincipal()).toBe(false);
    expect(currentPrincipal()).toBe(LOCAL_IMPLICIT);
    const p = user(KEY_A);
    await runWithPrincipal(p, async () => {
      expect(hasRequestPrincipal()).toBe(true);
      expect(currentPrincipal()).toBe(p);
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(currentPrincipal()).toBe(p);
    });
    expect(hasRequestPrincipal()).toBe(false);
  });

  it('a timer scheduled outside a request never borrows a user partition', async () => {
    const { registry, singleton } = harness();
    const p = user(KEY_A);
    const fromTimer = await new Promise<Principal>((resolve) => {
      // Schedule OUTSIDE any store, then enter a store while it is pending.
      setTimeout(() => resolve(currentPrincipal()), 2);
      void runWithPrincipal(p, () => new Promise((r) => setTimeout(r, 5)));
    });
    expect(fromTimer).toBe(LOCAL_IMPLICIT);
    expect(registry.for(fromTimer)).toBe(singleton);
  });
});

describe('readMaxActivePrincipals', () => {
  it('defaults to 256, floors at 8, ignores garbage', () => {
    expect(readMaxActivePrincipals({})).toBe(256);
    expect(readMaxActivePrincipals({ OD_MAX_ACTIVE_PRINCIPALS: '2' })).toBe(8);
    expect(readMaxActivePrincipals({ OD_MAX_ACTIVE_PRINCIPALS: '512' })).toBe(512);
    expect(readMaxActivePrincipals({ OD_MAX_ACTIVE_PRINCIPALS: 'lots' })).toBe(256);
  });
});
