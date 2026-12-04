// @vitest-environment jsdom
// F12b · P4 — the avatar menu head prefers the hub principal, shows the mode /
// isolation pills, adds "Account & keys", and signs out through the daemon's
// auth logout on a multi-user daemon.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AuthMeResponse, WorkspaceCollabContext } from '@open-design/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EntryNavRail, resetWorkspaceDirectoryCache } from '../../src/components/EntryNavRail';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';

const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '4821', via: 'cookie', user: { id: '4821', email: 'ada@example.test', name: 'Ada Lovelace', image: 'https://img.example/ada.png' } },
  mode: 'multi-user',
  isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false },
  hubOrigin: 'https://gitlab-hub.acme.internal',
  loginPath: '/api/auth/login',
};
const localMe: AuthMeResponse = { ...multiMe, principal: { kind: 'local-implicit' }, mode: 'local', hubOrigin: null, isolation: { kind: 'process', sharedProcessAcknowledged: true } };

function teamContext(): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-team', workspaceType: 'team', workspaceMemberId: 'wm-1', role: 'owner', memberStatus: 'active',
    lifecycleState: 'active', displayName: 'Leaf',
    permissions: { canInviteMembers: true, canViewWorkspaceSettings: true },
  } as unknown as WorkspaceCollabContext;
}

function renderRail(overrides: Partial<React.ComponentProps<typeof EntryNavRail>> = {}) {
  return render(
    <I18nProvider initial="en">
      <EntryNavRail view="home" onViewChange={() => {}} onNewProject={() => {}} open context={teamContext()} {...overrides} />
    </I18nProvider>,
  );
}

let logoutCalls: string[] = [];
function stubFetch(hub: 'revoked' | 'unavailable' = 'revoked') {
  logoutCalls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/api/auth/logout') && init?.method === 'POST') {
      logoutCalls.push('auth');
      return new Response(JSON.stringify({ ok: true, revoked: { local: true, hub } }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  }));
}

beforeEach(() => {
  resetWorkspaceDirectoryCache();
  authSessionStore.reset();
  stubFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  authSessionStore.reset();
});

describe('EntryNavRail · account identity (F12b)', () => {
  it('multi-user principal with a null workspace context still renders the avatar cluster and Sign out', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    const onOpenSettings = vi.fn();
    renderRail({ onOpenSettings, context: null });
    await act(async () => {});
    fireEvent.click(screen.getByTestId('entry-nav-account'));
    expect(screen.getByTestId('account-mode-pill').textContent).toBe('Multi-user');
    fireEvent.click(screen.getByTestId('account-menu-account-keys'));
    expect(onOpenSettings).toHaveBeenCalledWith('account');
  });

  it('local mode with a null context keeps the pre-F12b rail (no avatar cluster)', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    renderRail({ context: null });
    await act(async () => {});
    expect(screen.queryByTestId('entry-nav-account')).toBeNull();
  });

  it('multi-user: hub name/email/image + [Multi-user][Kubernetes] + Account & keys entry', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    const onOpenSettings = vi.fn();
    renderRail({ onOpenSettings });
    await act(async () => {});
    fireEvent.click(screen.getByTestId('entry-nav-account'));
    const accountMenu = within(screen.getByRole('menu'));
    expect(accountMenu.getByText('Ada Lovelace')).toBeTruthy();
    expect(accountMenu.getByText('ada@example.test')).toBeTruthy();
    expect(screen.getByTestId('account-mode-pill').textContent).toBe('Multi-user');
    expect(screen.getByTestId('account-isolation-pill').textContent).toBe('Kubernetes');
    expect(document.querySelector('.entry-nav-rail__account-head-avatar img')?.getAttribute('src')).toBe('https://img.example/ada.png');
    fireEvent.click(screen.getByTestId('account-menu-account-keys'));
    expect(onOpenSettings).toHaveBeenCalledWith('account');
  });

  it('process → warning pill', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: { ...multiMe, isolation: { kind: 'process', sharedProcessAcknowledged: true } } }));
    renderRail();
    await act(async () => {});
    fireEvent.click(screen.getByTestId('entry-nav-account'));
    expect(screen.getByTestId('account-isolation-pill').textContent).toContain('Shared process');
  });

  it('local → [Local] only and the context display name', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    renderRail();
    await act(async () => {});
    fireEvent.click(screen.getByTestId('entry-nav-account'));
    expect(within(screen.getByRole('menu')).getByText('Leaf')).toBeTruthy();
    expect(screen.getByTestId('account-mode-pill').textContent).toBe('Local');
    expect(screen.queryByTestId('account-isolation-pill')).toBeNull();
  });

  it('multi-user sign out revokes the Native Hub session, reports an outage, then opens login', async () => {
    stubFetch('unavailable');
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, assign, pathname: '/', search: '', hash: '' } });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderRail();
      await act(async () => {});
      fireEvent.click(screen.getByTestId('entry-nav-account'));
      fireEvent.click(screen.getByRole('menuitem', { name: /Sign out/ }));
      fireEvent.click(screen.getByTestId('sign-out-confirm-accept'));
      await waitFor(() => expect(logoutCalls).toContain('auth'));
      await waitFor(() => expect(screen.getByTestId('sign-out-hub-unavailable')).toBeTruthy());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
      });
      expect(assign).toHaveBeenCalledWith('/api/auth/login?next=%2F');
    } finally {
      vi.useRealTimers();
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });
});
