// @vitest-environment jsdom
/**
 * F15 §8 web — `LOGIN_*:<agentId>` on the run error card: title names the
 * agent, body points to Account & keys (no local `od` command) and never a
 * filesystem path, the
 * primary opens Account & keys, tampered/disabled cards have no fix action, and
 * the store records login health for the agent.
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

function failedTurn(code: string, agentId = 'claude'): ChatMessage[] {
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
      events: [{ kind: 'status', label: 'error', detail: 'x', code }],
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

describe('F15 · run error card → logins', () => {
  beforeEach(() => {
    authSessionStore.reset();
    userAccountStore.reset();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/user/settings') {
        return json(200, { settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] }, revision: 1, updatedAt: null, secrets: [], catalog: { fixed: [], prefixes: [], idPattern: '^[a-z]+$' }, credentialFiles: [] });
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

  it('LOGIN_MISSING:codex → title, body points to Account & keys, no command or path, primary opens Account & keys, health noted', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    // Production order: the LoginGate renders the chat only once `/api/auth/me`
    // has answered, so the error card's health note lands on the settled actor.
    await refreshAuthSession();
    const onOpenSettings = vi.fn();
    const { container } = renderPane(failedTurn('LOGIN_MISSING:codex', 'codex'), { onOpenSettings, onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText("Codex isn't signed in for this account")).toBeTruthy();
    expect(screen.getByText(/upload the Codex login file in Account & keys/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/\bod auth\b/);
    expect(container.textContent).not.toMatch(/\/tmp|~\/\.codex|auth\.json/);
    fireEvent.click(screen.getByTestId('chat-error-open-account'));
    expect(onOpenSettings).toHaveBeenCalledWith('account');
    expect(screen.getByTestId('chat-error-retry')).toBeTruthy();
    expect(getUserAccountSnapshot().loginHealth.codex).toBe('missing');
  });

  it('LOGIN_INVALID / LOGIN_FILE_INVALID name the agent and send it to Account & keys', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    // Production order: the LoginGate renders the chat only once `/api/auth/me`
    // has answered, so the error card's health note lands on the settled actor.
    await refreshAuthSession();
    renderPane(failedTurn('LOGIN_INVALID:claude', 'claude'), { onOpenSettings: vi.fn(), onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText('Your Claude login has expired')).toBeTruthy();
    expect(screen.getByText(/Sign in to Claude again and upload the new login file/)).toBeTruthy();
    expect(getUserAccountSnapshot().loginHealth.claude).toBe('invalid');
    cleanup();
    renderPane(failedTurn('LOGIN_FILE_INVALID:byok-opencode', 'byok-opencode'), { onOpenSettings: vi.fn(), onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText(/login file isn't usable/)).toBeTruthy();
    expect(screen.getByText(/Upload a fresh .* login file in Account & keys/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\bod auth\b/);
  });

  it('LOGIN_FILE_TAMPERED / LOGIN_DISABLED → contact admin, no account/retry action', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    renderPane(failedTurn('LOGIN_FILE_TAMPERED:codex', 'codex'), { onOpenSettings: vi.fn(), onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText('The login location in your workspace was altered; the run was not started')).toBeTruthy();
    expect(screen.queryByTestId('chat-error-open-account')).toBeNull();
    expect(screen.getByTestId('chat-error-contact-support')).toBeTruthy();
    cleanup();
    renderPane(failedTurn('LOGIN_DISABLED:codex', 'codex'), { onOpenSettings: vi.fn(), onRetry: vi.fn() });
    await act(async () => {});
    expect(screen.getByText('This login is disabled on the hub')).toBeTruthy();
    expect(screen.queryByTestId('chat-error-open-account')).toBeNull();
    expect(getUserAccountSnapshot().loginHealth.codex).toBe('disabled');
  });
});
