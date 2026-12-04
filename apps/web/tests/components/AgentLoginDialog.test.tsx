// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentLoginDialog } from '../../src/components/settings/account/AgentLoginDialog';
import * as provider from '../../src/providers/user-account';
import { authSessionStore, invalidateAuthSession } from '../../src/runtime/auth/use-auth-session';
import { getUserAccountSnapshot, noteLoginHealth, noteSecretHealth, noteRunCredentialOrigin, refreshUserAccount, userAccountStore } from '../../src/runtime/account/use-user-account';
import { credentialBadgeFor } from '../../src/runtime/account/credential-badge';

vi.mock('../../src/providers/user-account', async (orig) => ({
  ...(await orig<typeof import('../../src/providers/user-account')>()),
  startAgentLogin: vi.fn(),
  cancelAgentLogin: vi.fn(),
  sendAgentLoginInput: vi.fn(),
}));
const terminalState = vi.hoisted(() => ({ disposed: 0 }));
vi.mock('@xterm/xterm', () => ({ Terminal: class { cols = 90; rows = 22; loadAddon() {} open() {} write() {} onData() {} dispose() { terminalState.disposed += 1; } options = {}; } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));

class FakeEventSource {
  static last: FakeEventSource | null = null;
  listeners = new Map<string, (e: MessageEvent) => void>();
  constructor(public url: string) { FakeEventSource.last = this; }
  addEventListener(type: string, fn: (e: MessageEvent) => void) { this.listeners.set(type, fn); }
  emit(type: string, data: unknown) { this.listeners.get(type)?.({ data: JSON.stringify(data) } as MessageEvent); }
  closed = false;
  close() { this.closed = true; }
}

const view = (status: string) => ({ agent: 'codex', status, startedAt: '2026-09-28T00:00:00Z', expiresAt: '2026-09-28T00:10:00Z' });

beforeEach(() => {
  userAccountStore.reset();
  authSessionStore.reset();
  vi.clearAllMocks();
  FakeEventSource.last = null;
  terminalState.disposed = 0;
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.mocked(provider.startAgentLogin).mockResolvedValue(view('running') as never);
  vi.mocked(provider.cancelAgentLogin).mockResolvedValue(view('cancelled') as never);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); userAccountStore.reset(); authSessionStore.reset(); });

describe('AgentLoginDialog', () => {
  it('starts the daemon login, streams its terminal and reports success', async () => {
    render(<AgentLoginDialog agent="codex" onClose={() => {}} />);
    await waitFor(() => expect(provider.startAgentLogin).toHaveBeenCalledWith('codex', { cols: 90, rows: 22 }));
    await waitFor(() => expect(FakeEventSource.last?.url).toBe('/api/user/agent-logins/codex/stream'));
    expect(screen.getByTestId('agent-login-status')).toHaveAttribute('data-status', 'running');
    FakeEventSource.last!.emit('status', view('succeeded'));
    await waitFor(() => expect(screen.getByTestId('agent-login-status')).toHaveAttribute('data-status', 'succeeded'));
    expect(screen.getByTestId('agent-login-close')).toBeInTheDocument();
  });


  it('mounted successful login refreshes OAuth metadata and removes the old missing-key badge under the same account', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: {
      mode: 'multi-user', principal: { kind: 'user', hubUserId: 'a', via: 'cookie', user: { id: 'a', email: 'a@example.test' } },
      isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login',
    } }));
    await invalidateAuthSession();
    const file = { agent: 'codex', fileKey: 'auth.json', method: 'oauth_file', bytes: 42,
      fingerprintTail: 'abcd', revision: 2, updatedAt: 'now', updatedBy: 'control', disabledReason: null, created: false };
    let complete = false;
    vi.stubGlobal('fetch', vi.fn(async (input: string) => new Response(JSON.stringify(input.includes('/keys') ? { keys: [] } : {
      settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] }, revision: 2,
      updatedAt: 'now', secrets: [], catalog: { fixed: [], prefixes: [], idPattern: '' }, credentialFiles: complete ? [file] : [],
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    await refreshUserAccount();
    noteLoginHealth('codex', 'missing');
    noteSecretHealth('CODEX_API_KEY', 'invalid');
    noteRunCredentialOrigin('codex', 'local-fallback');
    render(<AgentLoginDialog agent="codex" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('agent-login-status')).toHaveAttribute('data-status', 'running'));
    complete = true;
    FakeEventSource.last!.emit('status', { ...view('succeeded'), file });
    await waitFor(() => expect(getUserAccountSnapshot().data?.credentialFiles).toHaveLength(1));
    expect(getUserAccountSnapshot().loginHealth).toEqual({});
    expect(getUserAccountSnapshot().secretHealth).toEqual({});
    const account = getUserAccountSnapshot();
    expect(credentialBadgeFor('codex', { mode: 'multi-user', accountStatus: account.status,
      secrets: account.data?.secrets, credentialFiles: account.data?.credentialFiles,
      appConfigCredentialSource: {}, secretHealth: account.secretHealth, lastRunOrigin: account.lastRunOrigin }))
      .toEqual({ variant: 'hub', name: 'auth.json' });
  });


  it('retained A cancel and SSE callbacks cannot cancel B login or install A result after account change', async () => {
    let actor = 'a';
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: {
      mode: 'multi-user', principal: { kind: 'user', hubUserId: actor, via: 'cookie', user: { id: actor, email: `${actor}@example.test` } },
      isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login',
    } }));
    await invalidateAuthSession();
    const onClose = vi.fn();
    const mounted = render(<AgentLoginDialog agent="codex" onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId('agent-login-status')).toHaveAttribute('data-status', 'running'));
    const cancelButton = screen.getByTestId('agent-login-cancel');
    const source = FakeEventSource.last!;
    actor = 'b';
    await act(async () => { await invalidateAuthSession(); });
    getUserAccountSnapshot();
    noteLoginHealth('codex', 'missing');
    await act(async () => {
      cancelButton.click();
      source.emit('status', { ...view('succeeded'), file: { agent: 'codex', fileKey: 'auth.json', method: 'oauth_file',
        bytes: 42, fingerprintTail: 'abcd', revision: 2, updatedAt: 'now', updatedBy: 'control', disabledReason: null, created: false } });
    });
    expect(provider.cancelAgentLogin).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(getUserAccountSnapshot().loginHealth).toEqual({ codex: 'missing' });
    expect(screen.getByTestId('agent-login-status')).toHaveAttribute('data-status', 'running');
    mounted.unmount();
    expect(source.closed).toBe(true);
    expect(terminalState.disposed).toBe(1);
  });

  it('a late failed A start cannot set B dialog error', async () => {
    let actor = 'a';
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: {
      mode: 'multi-user', principal: { kind: 'user', hubUserId: actor, via: 'cookie', user: { id: actor, email: `${actor}@example.test` } },
      isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login',
    } }));
    await invalidateAuthSession();
    let reject!: (err: Error) => void;
    vi.mocked(provider.startAgentLogin).mockReturnValue(new Promise((_resolve, fail) => { reject = fail; }));
    render(<AgentLoginDialog agent="codex" onClose={() => {}} />);
    await waitFor(() => expect(provider.startAgentLogin).toHaveBeenCalled());
    actor = 'b';
    await act(async () => { await invalidateAuthSession(); reject(new Error('A login failed')); });
    expect(screen.getByTestId('agent-login-status')).toHaveAttribute('data-status', 'starting');
    expect(screen.queryByText(/A login failed/)).not.toBeInTheDocument();
    expect(provider.cancelAgentLogin).not.toHaveBeenCalled();
  });

  it('cancels the running session when the user backs out', async () => {
    const onClose = vi.fn();
    render(<AgentLoginDialog agent="codex" onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId('agent-login-status')).toHaveAttribute('data-status', 'running'));
    screen.getByTestId('agent-login-cancel').click();
    await waitFor(() => expect(provider.cancelAgentLogin).toHaveBeenCalledWith('codex'));
    expect(onClose).toHaveBeenCalled();
  });
});
