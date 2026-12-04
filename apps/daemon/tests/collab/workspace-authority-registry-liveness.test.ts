// F10d review follow-ups on the per-principal registry and the ALS hygiene of
// background timers (I-H). Kept out of the landed registry spec so that file
// stays the §9 oracle.

import { describe, expect, it } from 'vitest';

import { createUserPrincipal, LOCAL_IMPLICIT, type Principal, type UserPrincipal } from '../../src/auth/principal.js';
import { currentPrincipal, hasRequestPrincipal, runWithoutPrincipal, runWithPrincipal } from '../../src/auth/principal-context.js';
import { createEventRefreshCoordinator } from '../../src/collab/event-refresh-coordinator.js';
import { createWorkspaceDirectoryAuthorityBroker } from '../../src/collab/native-hub-workspace-context.js';
import {
  createWorkspaceAuthorityRegistry,
  SINGLETON_IDENTITY_KEY,
  type WorkspaceAuthority,
} from '../../src/collab/workspace-authority-registry.js';
import { createDevWorkspaceContextProvider } from '../../src/collab/workspace-context.js';
import { createWorkspaceExactAuthorityCache } from '../../src/collab/workspace-exact-authority-cache.js';
import { createWorkspaceExactContextCache } from '../../src/collab/workspace-exact-context-cache.js';
import { createWorkspaceInvalidationPoller } from '../../src/collab/workspace-invalidation-poller.js';

const KEY_A = 'odc_' + 'a'.repeat(40);

function user(controlKey: string, via: 'cookie' | 'bearer' = 'cookie'): UserPrincipal {
  return createUserPrincipal({
    kind: 'user',
    hubUserId: 'user-a',
    user: { id: 'user-a', email: 'a@example.test' },
    source: via === 'cookie' ? { via: 'cookie', sessionId: 'sess-a' } : { via: 'bearer' },
    hubUrl: 'http://hub.test',
    controlKey,
    runtimeKey: null,
  });
}

function authority(identityKey: string, principalKind: 'user' | 'singleton'): WorkspaceAuthority {
  const identity = () => identityKey;
  const exactCache = createWorkspaceExactAuthorityCache({ identity });
  const workspaceContext = createDevWorkspaceContextProvider();
  return {
    identityKey,
    principalKind,
    nativeHubSession: () => null,
    directoryIdentity: identity,
    exactCache,
    directory: createWorkspaceDirectoryAuthorityBroker({
      fetchDirectory: async () => ({ ok: true, items: [] }),
      identityKey: identity,
    }),
    exactContextCache: createWorkspaceExactContextCache({ provider: workspaceContext, identity }),
    workspaceContext,
    activeWorkspaceId: null,
    lastUsedAt: 0,
  };
}

describe('registry.for refuses to rebuild a partition for a dead principal (I-H)', () => {
  it('a frozen cookie principal resolves to the singleton once its session is revoked', () => {
    const live = new Set<string>(['sess-a']);
    const logs: string[] = [];
    const builds: string[] = [];
    const singleton = authority(SINGLETON_IDENTITY_KEY, 'singleton');
    const registry = createWorkspaceAuthorityRegistry({
      multiUser: true,
      singleton,
      build: (p) => { builds.push(p.identityKey); return authority(p.identityKey, 'user'); },
      log: (line) => { logs.push(line); },
      isPrincipalLive: (p) => p.source.via !== 'cookie' || live.has(p.source.sessionId),
    });
    const frozen = user(KEY_A);
    const first = registry.for(frozen);
    expect(first).not.toBe(singleton);
    expect(builds).toEqual([frozen.identityKey]);
    // Logout: revoke + evict.
    live.delete('sess-a');
    registry.evict(frozen.identityKey);
    expect(registry.forIdentityKey(frozen.identityKey)).toBeNull();
    // A timer holding `frozen` cannot resurrect the partition.
    expect(registry.for(frozen)).toBe(singleton);
    expect(builds).toHaveLength(1);
    expect(registry.forIdentityKey(frozen.identityKey)).toBeNull();
    expect(logs.some((line) => line.includes('partition_rebuild_refused') && line.includes('principal_not_live'))).toBe(true);
    // No log line carries the key.
    expect(logs.join('\n')).not.toContain('odc_');
    // A bearer principal is not session-bound and still builds.
    expect(registry.for(user(KEY_A, 'bearer'))).not.toBe(singleton);
  });
});

describe('timers never inherit the request principal (I-H)', () => {
  it('runWithoutPrincipal exits the store', () => {
    runWithPrincipal(user(KEY_A), () => {
      expect(hasRequestPrincipal()).toBe(true);
      runWithoutPrincipal(() => {
        expect(hasRequestPrincipal()).toBe(false);
        expect(currentPrincipal()).toBe(LOCAL_IMPLICIT);
      });
      expect(hasRequestPrincipal()).toBe(true);
    });
  });

  it('workspace-invalidation-poller ticks run outside the store that started them', async () => {
    const seen: Principal[] = [];
    const poller = createWorkspaceInvalidationPoller({
      getWorkspaceContext: async () => { seen.push(currentPrincipal()); return null; },
      listMembers: async () => [],
      emit: () => undefined,
      pollIntervalMs: 5,
    });
    runWithPrincipal(user(KEY_A), () => poller.start());
    await new Promise((resolve) => setTimeout(resolve, 30));
    poller.stop();
    expect(seen.length).toBeGreaterThan(0);
    for (const principal of seen) expect(principal).toBe(LOCAL_IMPLICIT);
  });

  it('event-refresh-coordinator trailing tasks run outside the store', async () => {
    const seen: Principal[] = [];
    const coordinator = createEventRefreshCoordinator({ minIntervalMs: 5 });
    runWithPrincipal(user(KEY_A), () => {
      // First runs immediately (inside the store — it IS the request's work);
      // the trailing one is scheduled on a timer and must not inherit it.
      coordinator.request('k', async () => { seen.push(currentPrincipal()); }, 't1');
      coordinator.request('k', async () => { seen.push(currentPrincipal()); }, 't2');
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    coordinator.dispose();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(LOCAL_IMPLICIT);
  });

});
