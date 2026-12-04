// @vitest-environment jsdom
//
// recvqgMWpJZqhL (P2, Feishu dogfood table): 客户端和网页端退出登录需要二次确认。
// The nav rail's account-menu 退出登录 item must not revoke the Native
// Hub session on the first click. It only arms the shared
// SignOutConfirmDialog: cancel keeps the session untouched, and only the
// dialog's confirm action performs the real logout.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EntryNavRail, resetWorkspaceDirectoryCache } from '../../src/components/EntryNavRail';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';

const originalFetch = globalThis.fetch;

function teamContext(): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-team',
    workspaceType: 'team',
    workspaceMemberId: 'wm-1',
    role: 'owner',
    gitlabAccessLevel: 50,
    memberStatus: 'active',
    lifecycleState: 'active',
    displayName: 'Leaf',
    permissions: { canInviteMembers: true, canViewWorkspaceSettings: true },
  } as unknown as WorkspaceCollabContext;
}

function renderRail(overrides: Partial<React.ComponentProps<typeof EntryNavRail>> = {}) {
  return render(
    <I18nProvider initial="zh-CN">
      <EntryNavRail
        view="home"
        onViewChange={() => {}}
        onNewProject={() => {}}
        open
        context={teamContext()}
        {...overrides}
      />
    </I18nProvider>,
  );
}

function stubFetch(onLogout: () => void) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/api/auth/logout') && init?.method === 'POST') {
      onLogout();
      return new Response(JSON.stringify({ ok: true, revoked: { local: true, hub: 'revoked' } }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  });
}

async function openAccountMenuAndClickSignOut() {
  fireEvent.click(screen.getByTestId('entry-nav-account'));
  fireEvent.click(await screen.findByRole('menuitem', { name: /退出登录/ }));
}

beforeEach(() => {
  resetWorkspaceDirectoryCache();
  authSessionStore.reset();
  authSessionStore.setFetcher(async () => ({
    kind: 'ok',
    me: {
      principal: {
        kind: 'user',
        hubUserId: 'u',
        via: 'cookie',
        user: { id: 'u', email: 'leaf@example.com', name: 'Leaf' },
      },
      mode: 'multi-user',
      isolation: { kind: 'process', sharedProcessAcknowledged: true },
      hubOrigin: 'https://hub.example.test',
      loginPath: '/api/auth/login',
    },
  }));
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  resetWorkspaceDirectoryCache();
  authSessionStore.reset();
  vi.restoreAllMocks();
});

describe('EntryNavRail account menu sign-out confirm (recvqgMWpJZqhL)', () => {
  it('clicking 退出登录 opens the confirm dialog without logging out; cancel closes it untouched', async () => {
    let logoutCalls = 0;
    globalThis.fetch = stubFetch(() => {
      logoutCalls += 1;
    }) as typeof fetch;

    renderRail();
    await openAccountMenuAndClickSignOut();

    // Dialog armed, no logout yet.
    expect(screen.getByTestId('sign-out-confirm-dialog')).toBeTruthy();
    expect(logoutCalls).toBe(0);

    fireEvent.click(screen.getByTestId('sign-out-confirm-cancel'));
    expect(screen.queryByTestId('sign-out-confirm-dialog')).toBeNull();
    // Still no logout after cancel — the session survives.
    await Promise.resolve();
    expect(logoutCalls).toBe(0);
  });

  it('confirming the dialog performs the real logout', async () => {
    let logoutCalls = 0;
    globalThis.fetch = stubFetch(() => {
      logoutCalls += 1;
    }) as typeof fetch;

    renderRail();
    await openAccountMenuAndClickSignOut();
    fireEvent.click(screen.getByTestId('sign-out-confirm-accept'));

    await waitFor(() => {
      expect(logoutCalls).toBe(1);
    });
    expect(screen.queryByTestId('sign-out-confirm-dialog')).toBeNull();
  });

});
