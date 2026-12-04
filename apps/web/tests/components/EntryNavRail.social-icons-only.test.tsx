// @vitest-environment jsdom
//
// OPEND-3180: the Discord / X / mail links at the foot of the entry rail show
// only their icons. The visible names are gone on both the signed-in account
// dock and its signed-out (local shell) twin; each link keeps an accessible
// name and surfaces the same copy through the shared `.od-tooltip` layer, and
// the click targets are unchanged.

import { act, cleanup, render, screen, within } from '@testing-library/react';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EntryNavRail, resetWorkspaceDirectoryCache } from '../../src/components/EntryNavRail';
import { WORKSPACE_CHROME_ACCOUNT_ACTIONS_ID } from '../../src/components/workspaceChromeActions';
import { resetProjectRunStatusStore } from '../../src/hooks/useProjectRunStatuses';
import { I18nProvider } from '../../src/i18n';

const SOCIAL_LINKS = [
  { href: 'https://discord.gg/mHAjSMV6gz', label: 'Join Discord' },
  { href: 'https://x.com/OpenDesignHQ', label: 'Follow @OpenDesignHQ for updates' },
  { href: 'mailto:support@open-design.ai', label: 'Questions? Email our team' },
];

function teamContext(): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-team',
    workspaceType: 'team',
    workspaceMemberId: 'wm-1',
    role: 'owner',
    memberStatus: 'active',
    lifecycleState: 'active',
    displayName: 'Leaf',
    permissions: { canInviteMembers: true, canViewWorkspaceSettings: true },
  } as unknown as WorkspaceCollabContext;
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/messages?')) {
        return Response.json({ messages: [], nextCursor: null, unreadCount: 0 });
      }
      if (url.includes('/status')) return Response.json({ loggedIn: false });
      if (url.includes('/api/runs?')) return Response.json({ runs: [], awaitingInputProjectIds: [] });
      return Response.json({ items: [] });
    }),
  );
}

function renderRail(context: WorkspaceCollabContext | null) {
  return render(
    <I18nProvider initial="en">
      <EntryNavRail
        view="home"
        onViewChange={() => {}}
        onNewProject={() => {}}
        open
        context={context}
        footerNotice={context ? undefined : <div data-testid="local-sign-in-card">Sign in</div>}
      />
    </I18nProvider>,
  );
}

let chromeActionsHost: HTMLDivElement;

beforeEach(() => {
  localStorage.clear();
  resetWorkspaceDirectoryCache();
  resetProjectRunStatusStore();
  stubFetch();
  const chrome = document.createElement('header');
  chrome.className = 'workspace-tabs-chrome';
  chromeActionsHost = document.createElement('div');
  chromeActionsHost.id = WORKSPACE_CHROME_ACCOUNT_ACTIONS_ID;
  chrome.append(chromeActionsHost);
  document.body.append(chrome);
});

afterEach(() => {
  cleanup();
  resetWorkspaceDirectoryCache();
  resetProjectRunStatusStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.querySelector('.workspace-tabs-chrome')?.remove();
});

describe('Design Loom rail promotion retirement', () => {
  it('keeps authenticated identity without upstream promotional links', async () => {
    renderRail(teamContext());
    await act(async () => {});
    expect(screen.getByTestId('entry-nav-account')).not.toBeNull();
    expect(screen.queryByTestId('entry-nav-rail-social')).toBeNull();
    for (const { href } of SOCIAL_LINKS) {
      expect(document.querySelector(`a[href="${href}"]`)).toBeNull();
    }
    expect(screen.queryByTestId('entry-top-right-github')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('github.com/repos/nexu-io'))).toBe(false);
  });

  it('keeps the local configuration entry without upstream promotional links', async () => {
    renderRail(null);
    await act(async () => {});
    expect(screen.getByTestId('entry-nav-local-account-dock')).not.toBeNull();
    expect(screen.queryByTestId('entry-nav-rail-social')).toBeNull();
    for (const { href } of SOCIAL_LINKS) {
      expect(document.querySelector(`a[href="${href}"]`)).toBeNull();
    }
  });
});
