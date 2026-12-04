// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EntryNavRail, resetWorkspaceDirectoryCache } from '../../src/components/EntryNavRail';
import { I18nProvider } from '../../src/i18n';

const originalFetch = globalThis.fetch;

function teamContext(): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-team',
    workspaceType: 'team',
    workspaceMemberId: 'wm-1',
    role: 'owner',
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: {
      canInviteMembers: true,
      canViewWorkspaceSettings: true,
    },
  } as unknown as WorkspaceCollabContext;
}

function renderRail(context: WorkspaceCollabContext) {
  return render(
    <I18nProvider initial="zh-CN">
      <EntryNavRail
        view="home"
        onViewChange={() => {}}
        onNewProject={() => {}}
        open
        context={context}
      />
    </I18nProvider>,
  );
}

function menu() {
  const element = document.querySelector('.entry-nav-rail__team-menu');
  if (!element) throw new Error('switcher menu is not open');
  return within(element as HTMLElement);
}

beforeEach(() => {
  resetWorkspaceDirectoryCache();
  globalThis.fetch = vi.fn(
    async () => new Response(JSON.stringify({ items: [] }), { status: 200 }),
  ) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  resetWorkspaceDirectoryCache();
  vi.restoreAllMocks();
});

describe('EntryNavRail GitLab Group member entry', () => {
  it('uses the direct member form for an authorized team owner', () => {
    renderRail(teamContext());
    fireEvent.click(screen.getByTestId('workspace-switcher'));
    fireEvent.click(menu().getByRole('menuitem', { name: /邀请同事/ }));

    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('posts username membership to the native endpoint', async () => {
    const fetchSpy = vi.mocked(globalThis.fetch);
    renderRail(teamContext());
    fireEvent.click(screen.getByTestId('workspace-switcher'));
    fireEvent.click(menu().getByRole('menuitem', { name: /邀请同事/ }));

    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/GitLab 用户名/), {
      target: { value: '@alice' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /GitLab Group/ }));

    await vi.waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url, init]) => (
        String(url) === '/api/workspace/members'
        && (init as RequestInit | undefined)?.method === 'POST'
      ))).toBe(true);
    });
  });

  it('hides the entry without direct membership permission', () => {
    const context = teamContext();
    renderRail({
      ...context,
      permissions: { ...context.permissions, canInviteMembers: false },
    } as WorkspaceCollabContext);

    fireEvent.click(screen.getByTestId('workspace-switcher'));
    expect(menu().queryByRole('menuitem', { name: /邀请同事/ })).toBeNull();
  });

  it('hides the entry from ordinary members even if a stale permission bit is true', () => {
    renderRail({ ...teamContext(), role: 'member' } as WorkspaceCollabContext);
    fireEvent.click(screen.getByTestId('workspace-switcher'));
    expect(menu().queryByRole('menuitem', { name: /邀请同事/ })).toBeNull();
  });

  it('does not expose Group membership management from a personal workspace', () => {
    renderRail({ ...teamContext(), workspaceType: 'personal' } as WorkspaceCollabContext);
    fireEvent.click(screen.getByTestId('workspace-switcher'));
    expect(menu().queryByRole('menuitem', { name: /邀请同事/ })).toBeNull();
  });
});
