// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse } from '@open-design/contracts';

import type { AuthMeResult } from '../../../src/providers/daemon';
import {
  AUTH_SESSION_STALE_MS,
  authSessionAuthorityGeneration,
  authSessionStore,
  hubHost,
  invalidateAuthSession,
  isMultiUser,
  principalUser,
  refreshAuthSession,
  useAuthSession,
} from '../../../src/runtime/auth/use-auth-session';

const localMe: AuthMeResponse = {
  principal: { kind: 'local-implicit' },
  mode: 'local',
  isolation: { kind: 'process', sharedProcessAcknowledged: true },
  hubOrigin: null,
  loginPath: '/api/auth/login',
};

const multiNull: AuthMeResponse = {
  ...localMe,
  principal: null,
  mode: 'multi-user',
  hubOrigin: 'https://gitlab-hub.acme.internal',
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('useAuthSession', () => {
  let now = 1_000_000;
  beforeEach(() => {
    authSessionStore.reset();
    now = 1_000_000;
    authSessionStore.setNow(() => now);
  });
  afterEach(() => authSessionStore.reset());

  it('200 local → ready/local', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    const { result } = renderHook(() => useAuthSession());
    await act(async () => {});
    expect(result.current.status).toBe('ready');
    expect(result.current.me?.mode).toBe('local');
    expect(isMultiUser(result.current.me)).toBe(false);
  });

  it('200 multi-user with a null principal is ready with me.principal === null', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiNull }));
    const { result } = renderHook(() => useAuthSession());
    await act(async () => {});
    expect(result.current.status).toBe('ready');
    expect(result.current.me?.principal).toBeNull();
    expect(isMultiUser(result.current.me)).toBe(true);
    expect(hubHost(result.current.me)).toBe('gitlab-hub.acme.internal');
  });

  it('503 HUB_UNAVAILABLE → hub_unavailable; network → unreachable', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'hub_unavailable' }));
    const a = renderHook(() => useAuthSession());
    await act(async () => {});
    expect(a.result.current.status).toBe('hub_unavailable');
    a.unmount();
    authSessionStore.reset();
    authSessionStore.setFetcher(async () => ({ kind: 'unreachable' }));
    const b = renderHook(() => useAuthSession());
    await act(async () => {});
    expect(b.result.current.status).toBe('unreachable');
  });

  it('two subscribers mounting together produce one fetch', async () => {
    const d = deferred<AuthMeResult>();
    const fetcher = vi.fn(() => d.promise);
    authSessionStore.setFetcher(fetcher);
    const a = renderHook(() => useAuthSession());
    const b = renderHook(() => useAuthSession());
    await act(async () => {
      d.resolve({ kind: 'ok', me: localMe });
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(a.result.current.status).toBe('ready');
    expect(b.result.current.status).toBe('ready');
  });

  it('invalidateAuthSession refetches', async () => {
    const fetcher = vi.fn(async (): Promise<AuthMeResult> => ({ kind: 'ok', me: localMe }));
    authSessionStore.setFetcher(fetcher);
    renderHook(() => useAuthSession());
    await act(async () => {});
    await act(async () => {
      await invalidateAuthSession();
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not let a late auth read restore a previous principal after invalidation', async () => {
    const old = deferred<AuthMeResult>();
    authSessionStore.setFetcher(() => old.promise);
    const aRead = refreshAuthSession();
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiNull }));
    await invalidateAuthSession();
    old.resolve({ kind: 'ok', me: localMe });
    await aRead;
    const hook = renderHook(() => useAuthSession());
    expect(hook.result.current.me?.mode).toBe('multi-user');
    expect(hook.result.current.me?.principal).toBeNull();
  });

  it('a refresh that discovers a different user bumps the authority epoch', async () => {
    // Account-bound work (an account read, a run error card's health note)
    // fenced under the previous epoch must read as foreign once another user
    // owns the cookie — e.g. a sign-in from another tab seen by a background
    // refresh, with no `invalidateAuthSession` in between.
    const userMe = (id: string): AuthMeResponse => ({
      ...multiNull,
      principal: { kind: 'user', hubUserId: id, via: 'cookie', user: { id, email: `${id}@example.test`, name: id } },
    });
    let me = userMe('u-a');
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me }));
    await refreshAuthSession();
    const settled = authSessionAuthorityGeneration();
    await refreshAuthSession();
    expect(authSessionAuthorityGeneration()).toBe(settled);
    me = userMe('u-b');
    await refreshAuthSession();
    expect(authSessionAuthorityGeneration()).toBe(settled + 1);
  });

  it('visibilitychange refetches only when the snapshot is older than 30 s', async () => {
    const fetcher = vi.fn(async (): Promise<AuthMeResult> => ({ kind: 'ok', me: localMe }));
    authSessionStore.setFetcher(fetcher);
    renderHook(() => useAuthSession());
    await act(async () => {});
    expect(fetcher).toHaveBeenCalledTimes(1);
    now += AUTH_SESSION_STALE_MS - 1;
    await act(async () => {
      authSessionStore.handleVisibility();
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    now += 2;
    await act(async () => {
      authSessionStore.handleVisibility();
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('principalUser only for kind user', () => {
    expect(principalUser(localMe)).toBeNull();
    expect(
      principalUser({
        ...multiNull,
        principal: { kind: 'user', hubUserId: '4821', via: 'cookie', user: { id: '4821', email: 'ada@example.test', name: 'Ada' } },
      }),
    ).toMatchObject({ hubUserId: '4821', name: 'Ada', email: 'ada@example.test' });
  });
});
