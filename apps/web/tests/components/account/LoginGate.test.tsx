// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import type { AuthMeResult } from '../../../src/providers/daemon';
import { authSessionStore, invalidateAuthSession } from '../../../src/runtime/auth/use-auth-session';

const { fetchAuthMeResultMock } = vi.hoisted(() => ({ fetchAuthMeResultMock: vi.fn() }));
vi.mock('../../../src/providers/daemon', async () => {
  const actual = await vi.importActual<typeof import('../../../src/providers/daemon')>('../../../src/providers/daemon');
  return { ...actual, fetchAuthMeResult: fetchAuthMeResultMock };
});

import { LoginGate, consumeAuthErrorParam } from '../../../src/components/auth/LoginGate';

const localMe: AuthMeResponse = {
  principal: { kind: 'local-implicit' },
  mode: 'local',
  isolation: { kind: 'process', sharedProcessAcknowledged: true },
  hubOrigin: null,
  loginPath: '/api/auth/login',
};
const multiNull: AuthMeResponse = { ...localMe, principal: null, mode: 'multi-user', hubOrigin: 'https://gitlab-hub.acme.internal' };
const multiUser: AuthMeResponse = {
  ...multiNull,
  principal: { kind: 'user', hubUserId: '1', via: 'cookie', user: { id: '1', email: 'ada@example.test', name: 'Ada' } },
};

function mount(navigate = vi.fn(), reload = vi.fn()) {
  render(
    <I18nProvider initial="en">
      <LoginGate navigate={navigate} reload={reload}>
        <div data-testid="app-children">app</div>
      </LoginGate>
    </I18nProvider>,
  );
  return { navigate, reload };
}

describe('LoginGate', () => {
  beforeEach(() => {
    authSessionStore.reset();
    fetchAuthMeResultMock.mockReset();
    window.history.replaceState(null, '', '/settings?x=1#frag');
  });
  afterEach(() => {
    cleanup();
    authSessionStore.reset();
  });

  it('renders children immediately in local mode', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    mount();
    await act(async () => {});
    expect(screen.getByTestId('app-children')).toBeTruthy();
    expect(screen.queryByTestId('login-gate')).toBeNull();
  });

  it('renders children for a signed-in multi-user principal', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiUser }));
    mount();
    await act(async () => {});
    expect(screen.getByTestId('app-children')).toBeTruthy();
  });

  it('lets an anonymous project deep link reach the fail-closed public GitLab bootstrap', async () => {
    window.history.replaceState(null, '', '/projects/public-design/files/preview/app-card-layout.html');
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiNull }));
    mount();
    await act(async () => {});
    expect(screen.getByTestId('app-children')).toBeTruthy();
    expect(screen.queryByTestId('login-gate')).toBeNull();
  });

  it('keeps GitLab review deep links behind sign-in', async () => {
    window.history.replaceState(null, '', '/projects/private-design/review/17');
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiNull }));
    mount();
    await act(async () => {});
    expect(screen.queryByTestId('app-children')).toBeNull();
    expect(screen.getByTestId('login-gate')).toBeTruthy();
  });

  it('state A: sign-in card whose CTA preserves next incl. hash', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiNull }));
    const { navigate } = mount();
    await act(async () => {});
    expect(screen.getByTestId('login-gate').getAttribute('data-state')).toBe('sign_in');
    expect(screen.getByText('Sign in to continue')).toBeTruthy();
    expect(screen.getByText('hub: gitlab-hub.acme.internal')).toBeTruthy();
    fireEvent.click(screen.getByTestId('login-gate-signin'));
    expect(navigate).toHaveBeenCalledWith(`/api/auth/login?next=${encodeURIComponent('/settings?x=1#frag')}`);
    expect(screen.getByText('Opening GitLab…')).toBeTruthy();
    expect((screen.getByTestId('login-gate-signin') as HTMLButtonElement).disabled).toBe(true);
  });

  it('state A + banner: ?auth_error=state_mismatch shows the banner and strips the param', async () => {
    window.history.replaceState(null, '', '/?auth_error=state_mismatch&keep=1');
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiNull }));
    mount();
    await act(async () => {});
    expect(screen.getByTestId('login-gate-banner').textContent).toContain('The sign-in link expired or was opened in another tab');
    expect(window.location.search).toBe('?keep=1');
  });

  it('state B: hub unavailable disables sign-in, counts down, and reloads when recovery has a principal', async () => {
    vi.useFakeTimers();
    try {
      authSessionStore.setFetcher(async () => ({ kind: 'hub_unavailable' }));
      const { reload } = mount();
      await act(async () => {});
      expect(screen.getByTestId('login-gate').getAttribute('data-state')).toBe('hub_unavailable');
      expect((screen.getByTestId('login-gate-signin') as HTMLButtonElement).disabled).toBe(true);
      // No host is known yet (me never arrived) → title only.
      expect(screen.getByTestId('login-gate-banner').textContent).toContain("Can't reach the identity provider");
      fetchAuthMeResultMock.mockResolvedValue({ kind: 'ok', me: multiUser } satisfies AuthMeResult);
      await act(async () => {
        fireEvent.click(screen.getByTestId('login-gate-retry'));
      });
      expect(reload).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('state B shows host + countdown when the hub host is known from an earlier read', async () => {
    let calls = 0;
    authSessionStore.setFetcher(async () => (calls++ === 0 ? { kind: 'ok', me: multiNull } : { kind: 'hub_unavailable' }));
    mount();
    await act(async () => {});
    const { invalidateAuthSession } = await import('../../../src/runtime/auth/use-auth-session');
    await act(async () => {
      await invalidateAuthSession();
    });
    expect(screen.getByTestId('login-gate-banner').textContent).toMatch(/gitlab-hub\.acme\.internal is not answering\. Retrying in \d+s…/);
  });

  it('state B: the countdown ticks and auto-retries without an injected reload', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      authSessionStore.setFetcher(async () => (calls++ === 0 ? { kind: 'ok', me: multiNull } : { kind: 'hub_unavailable' }));
      fetchAuthMeResultMock.mockResolvedValue({ kind: 'hub_unavailable' } satisfies AuthMeResult);
      render(
        <I18nProvider initial="en">
          <LoginGate>
            <div data-testid="app-children">app</div>
          </LoginGate>
        </I18nProvider>,
      );
      await act(async () => {});
      await act(async () => {
        await invalidateAuthSession();
      });
      const seen = new Set<string>();
      for (let i = 0; i < 20; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(1000);
        });
        const m = /Retrying in (\d+)s/.exec(screen.getByTestId('login-gate-banner').textContent ?? '');
        if (m) seen.add(m[1]!);
      }
      expect(seen.size).toBeGreaterThan(5);
      expect(fetchAuthMeResultMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a transient unreachable after a signed-in me keeps the app mounted', async () => {
    let calls = 0;
    authSessionStore.setFetcher(async () => (calls++ === 0 ? { kind: 'ok', me: multiUser } : { kind: 'unreachable' }));
    mount();
    await act(async () => {});
    expect(screen.getByTestId('app-children')).toBeTruthy();
    await act(async () => {
      await invalidateAuthSession();
    });
    expect(screen.getByTestId('app-children')).toBeTruthy();
    expect(screen.queryByTestId('login-gate')).toBeNull();
  });

  it('a transient unreachable in local mode keeps the app mounted', async () => {
    let calls = 0;
    authSessionStore.setFetcher(async () => (calls++ === 0 ? { kind: 'ok', me: localMe } : { kind: 'unreachable' }));
    mount();
    await act(async () => {});
    await act(async () => {
      await invalidateAuthSession();
    });
    expect(screen.getByTestId('app-children')).toBeTruthy();
    expect(screen.queryByTestId('login-gate')).toBeNull();
  });

  it('hub_unavailable after a null principal still swaps to the gate card', async () => {
    let calls = 0;
    authSessionStore.setFetcher(async () => (calls++ === 0 ? { kind: 'ok', me: multiNull } : { kind: 'unreachable' }));
    mount();
    await act(async () => {});
    await act(async () => {
      await invalidateAuthSession();
    });
    expect(screen.queryByTestId('app-children')).toBeNull();
    expect(screen.getByTestId('login-gate').getAttribute('data-state')).toBe('unreachable');
  });

  it('state C: daemon unreachable offers Retry and no sign-in', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'unreachable' }));
    mount();
    await act(async () => {});
    expect(screen.getByText("Design Loom isn't reachable right now.")).toBeTruthy();
    expect(screen.queryByTestId('login-gate-signin')).toBeNull();
    expect(screen.getByTestId('login-gate-retry')).toBeTruthy();
  });
});

describe('consumeAuthErrorParam', () => {
  it('reads once and strips', () => {
    const replace = vi.fn();
    expect(consumeAuthErrorParam({ search: '?auth_error=hub_error&a=1', pathname: '/p', hash: '#h' }, replace)).toBe('hub_error');
    expect(replace).toHaveBeenCalledWith('/p?a=1#h');
    expect(consumeAuthErrorParam({ search: '?a=1', pathname: '/p', hash: '' }, replace)).toBeNull();
    expect(consumeAuthErrorParam({ search: '?auth_error=weird', pathname: '/', hash: '' }, replace)).toBe('login_restart');
  });
});
