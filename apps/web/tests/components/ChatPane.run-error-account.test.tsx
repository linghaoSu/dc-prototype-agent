// @vitest-environment jsdom
/**
 * F12b · P5 — hub credential failures on the run error card: the primary lands
 * on Settings → Account & keys, "Sign in again" navigates (multi-user) or
 * opens Models & providers (local), and the copy names the secret.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse } from '@open-design/contracts';

import { ChatPane } from '../../src/components/ChatPane';
import { en } from '../../src/i18n/locales/en';
import { authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';
import { getUserAccountSnapshot, userAccountStore } from '../../src/runtime/account/use-user-account';
import type { ChatMessage } from '../../src/types';

const translate = (key: string, vars?: Record<string, string | number>) => {
  const raw = en[key as keyof typeof en] ?? key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => (vars[name] === undefined ? `{${name}}` : String(vars[name])));
};
vi.mock('../../src/i18n', () => ({
  useI18n: () => ({ locale: 'en', setLocale: () => undefined, t: translate }),
  useT: () => translate,
}));

const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '1', via: 'cookie', user: { id: '1', email: 'a@b.c', name: 'Ada' } },
  mode: 'multi-user',
  isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false },
  hubOrigin: 'https://gitlab-hub.acme.internal',
  loginPath: '/api/auth/login',
};
const localMe: AuthMeResponse = { ...multiMe, principal: { kind: 'local-implicit' }, mode: 'local', hubOrigin: null };

function failedTurn(code: string, agentId = 'claude', eventExtra: Record<string, unknown> = {}): ChatMessage[] {
  return [
    { id: 'user-1', role: 'user', content: 'Build it', createdAt: 0 },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: '',
      createdAt: 1,
      endedAt: 2,
      runId: 'run-1',
      runStatus: 'failed',
      agentId,
      events: [{ kind: 'status', label: 'error', detail: 'x', code, ...eventExtra }],
    } as unknown as ChatMessage,
  ];
}

function renderPane(messages: ChatMessage[], extra: Record<string, unknown>) {
  return render(
    <ChatPane
      projectKindForTracking="prototype"
      messages={messages}
      streaming={false}
      projectId="project-1"
      projectFiles={[]}
      onEnsureProject={async () => 'project-1'}
      onSend={vi.fn()}
      onStop={vi.fn()}
      conversations={[{ id: 'conv-1', title: 'c', createdAt: 0, updatedAt: 0 }] as never}
      activeConversationId="conv-1"
      onSelectConversation={vi.fn()}
      onDeleteConversation={vi.fn()}
      projectMetadata={{} as never}
      error={null}
      {...extra}
    />,
  );
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('F12b · run error card → account', () => {
  beforeEach(() => {
    authSessionStore.reset();
    userAccountStore.reset();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/user/settings') {
        return json(200, {
          settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] },
          revision: 1,
          updatedAt: null,
          secrets: [{ name: 'ANTHROPIC_API_KEY', tail: 'k9Qz' }],
          catalog: { fixed: ['ANTHROPIC_API_KEY'], prefixes: [], idPattern: '^[a-z]+$' },
        });
      }
      if (url === '/api/user/keys') return json(200, { keys: [] });
      return json(404, { error: { code: 'NOT_FOUND' } });
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authSessionStore.reset();
    userAccountStore.reset();
  });

  it('SECRET_MISSING → "Open Account & keys" opens the account section and notes secret health', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    // Production order: the LoginGate renders the chat only once `/api/auth/me`
    // has answered, so the error card's health note lands on the settled actor.
    await refreshAuthSession();
    const onOpenSettings = vi.fn();
    renderPane(failedTurn('SECRET_MISSING:ANTHROPIC_API_KEY'), { onOpenSettings, onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText("Your API key isn't set up for this account")).toBeTruthy();
    expect(screen.getByText(/needs Anthropic API key \(ANTHROPIC_API_KEY\) and your account has none/)).toBeTruthy();
    const button = screen.getByTestId('chat-error-open-account');
    fireEvent.click(button);
    expect(onOpenSettings).toHaveBeenCalledWith('account');
    expect(screen.getByTestId('chat-error-retry')).toBeTruthy();
    expect(getUserAccountSnapshot().secretHealth.ANTHROPIC_API_KEY).toBe('missing');
  });

  it('SECRET_INVALID → copy carries the tail from the account store', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    // Production order: the LoginGate renders the chat only once `/api/auth/me`
    // has answered, so the error card's health note lands on the settled actor.
    await refreshAuthSession();
    renderPane(failedTurn('SECRET_INVALID:ANTHROPIC_API_KEY'), { onOpenSettings: vi.fn(), onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText(/The provider refused Anthropic API key \(ends in ••••k9Qz\)/)).toBeTruthy();
    expect(getUserAccountSnapshot().secretHealth.ANTHROPIC_API_KEY).toBe('invalid');
  });

  it('RUNTIME_KEY_REJECTED → sign in again navigates in multi-user, opens execution in local', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, assign, pathname: '/p', search: '', hash: '' } });
    try {
      renderPane(failedTurn('RUNTIME_KEY_REJECTED'), { onOpenSettings: vi.fn(), onRetry: vi.fn() });
      await act(async () => {});
      fireEvent.click(screen.getByTestId('chat-error-sign-in-again'));
      expect(assign).toHaveBeenCalledWith('/api/auth/login?next=%2Fp');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
    cleanup();
    authSessionStore.reset();
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    const onOpenSettings = vi.fn();
    renderPane(failedTurn('RUNTIME_KEY_REJECTED'), { onOpenSettings, onRetry: vi.fn() });
    await act(async () => {});
    fireEvent.click(screen.getByTestId('chat-error-sign-in-again'));
    expect(onOpenSettings).toHaveBeenCalledWith('execution');
  });

  it('ISOLATION_* → Contact admin label', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    renderPane(failedTurn('ISOLATION_UNAVAILABLE'), { onOpenSettings: vi.fn(), onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText('Sandbox unavailable')).toBeTruthy();
    expect(screen.getByTestId('chat-error-contact-support').textContent).toContain('Contact admin');
  });
});

describe('P3 · run error card → credential scopes', () => {
  beforeEach(() => {
    authSessionStore.reset();
    userAccountStore.reset();
    vi.stubGlobal('fetch', vi.fn(async () => json(404, { error: { code: 'NOT_FOUND' } })));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authSessionStore.reset();
  });

  it('USAGE_BUDGET_EXCEEDED says the workspace hit its daily budget and opens Settings → Workspace', async () => {
    const onOpenSettings = vi.fn();
    renderPane(failedTurn('USAGE_BUDGET_EXCEEDED', 'codex'), { onOpenSettings, onRetry: vi.fn() });
    expect(await screen.findByText(en['chat.runError.title.usageBudgetExceeded'])).toBeTruthy();
    expect(screen.getByText(en['chat.runError.usageBudgetExceededMessage'])).toBeTruthy();
    expect(screen.queryByTestId('chat-error-retry')).toBeNull();
    fireEvent.click(screen.getByTestId('chat-error-workspace-budget'));
    expect(onOpenSettings).toHaveBeenCalledWith('workspace');
  });

  it('BLOCKED_CREDENTIAL_SCOPE:no_binding shows the route hint and offers binding and My credentials, not the sign-in copy', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    const onOpenSettings = vi.fn();
    renderPane(failedTurn('BLOCKED_CREDENTIAL_SCOPE:no_binding', 'codex', { hintKey: 'credentialRoute.hint.noBinding' }), { onOpenSettings, onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText(en['credentialRoute.blockedTitle'])).toBeTruthy();
    expect(screen.getByText(en['credentialRoute.hint.noBinding'])).toBeTruthy();
    expect(screen.queryByText(/isn't signed in/)).toBeNull();
    fireEvent.click(screen.getByTestId('chat-error-bind-credential'));
    expect(onOpenSettings).toHaveBeenLastCalledWith('projectCredentials');
    fireEvent.click(screen.getByTestId('chat-error-my-credentials'));
    expect(onOpenSettings).toHaveBeenLastCalledWith('account');
  });

  it('PROVIDER_AUTH_FAILED sends the user to My credentials only', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    const onOpenSettings = vi.fn();
    renderPane(failedTurn('PROVIDER_AUTH_FAILED', 'claude'), { onOpenSettings, onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText(en['credentials.failure.providerAuthMessage'])).toBeTruthy();
    expect(screen.queryByTestId('chat-error-bind-credential')).toBeNull();
    fireEvent.click(screen.getByTestId('chat-error-my-credentials'));
    expect(onOpenSettings).toHaveBeenCalledWith('account');
  });
});
