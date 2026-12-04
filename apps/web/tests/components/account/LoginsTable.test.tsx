// @vitest-environment jsdom
/**
 * F15 §8 web — Logins block on Account & keys: rows grouped by agent with
 * tails, "refreshed by a run", the disabled badge, the empty-state command +
 * copy, Remove → confirm → DELETE, block placement (after Secrets, before
 * Devices), never in local mode, and a DOM that never holds a value.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, HubCredentialFileMeta, HubUserSettingsSnapshot } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { authSessionStore } from '../../../src/runtime/auth/use-auth-session';
import { getUserAccountSnapshot, userAccountActions, userAccountStore } from '../../../src/runtime/account/use-user-account';

vi.mock('../../../src/providers/daemon', async () => {
  const actual = await vi.importActual<typeof import('../../../src/providers/daemon')>('../../../src/providers/daemon');
  return { ...actual, authLogout: vi.fn(async () => ({ ok: true })) };
});

import { AccountSection } from '../../../src/components/settings/account/AccountSection';
import { LoginsTable } from '../../../src/components/settings/account/LoginsTable';

const SECRET_VALUE = 'eyJ-secret-token-ALPHA';
const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '4821', via: 'cookie', user: { id: '4821', email: 'ada@example.test', name: 'Ada' } },
  mode: 'multi-user',
  isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false },
  hubOrigin: 'https://gitlab-hub.acme.internal',
  loginPath: '/api/auth/login',
};
const localMe: AuthMeResponse = { ...multiMe, principal: { kind: 'local-implicit' }, mode: 'local', hubOrigin: null };

const files: HubCredentialFileMeta[] = [
  { agent: 'codex', fileKey: 'auth.json', method: 'oauth_file', bytes: 1843, fingerprintTail: 'a9f2', revision: 4, updatedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), updatedBy: 'run', disabledReason: null },
  { agent: 'claude', fileKey: '.credentials.json', method: 'oauth_file', bytes: 512, fingerprintTail: '0c1d', revision: 1, updatedAt: new Date().toISOString(), updatedBy: 'control', disabledReason: 'owner_blocked' },
];

const settingsBody = (credentialFiles: HubCredentialFileMeta[]): HubUserSettingsSnapshot => ({
  settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] },
  revision: 3,
  updatedAt: null,
  secrets: [],
  catalog: { fixed: [], prefixes: [], idPattern: '^[a-z0-9-]{1,32}$' },
  credentialFiles,
});
const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let calls: { url: string; method: string; body?: string }[] = [];
const OPENCODE_AUTH = '{"anthropic":{"type":"oauth","access":"sk-live-TOKEN-ALPHA"}}';
function installFetch(initial: HubCredentialFileMeta[], opts: { quota?: boolean } = {}) {
  calls = [];
  let credentialFiles = [...initial];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, body });
    if (url === '/api/user/settings' && method === 'GET') return json(200, settingsBody(credentialFiles));
    if (url === '/api/user/keys') return json(200, { keys: [] });
    if (url.startsWith('/api/user/credential-files/') && method === 'PUT') {
      if (opts.quota) {
        return json(409, { error: { code: 'CONFLICT', message: 'quota', details: { hubError: 'credential_file_quota' } } });
      }
      const [agent, fileKey] = url.slice('/api/user/credential-files/'.length).split('/');
      const decodedKey = decodeURIComponent(fileKey ?? '');
      credentialFiles = [
        ...credentialFiles.filter((f) => !(f.agent === agent && f.fileKey === decodedKey)),
        { agent: agent as HubCredentialFileMeta['agent'], fileKey: decodedKey, method: 'oauth_file', bytes: 64, fingerprintTail: 'b00b', revision: 1, updatedAt: new Date().toISOString(), updatedBy: 'control', disabledReason: null },
      ];
      const row = credentialFiles.find((f) => f.agent === agent && f.fileKey === decodedKey)!;
      return json(200, { ...row, created: true });
    }
    if (url.startsWith('/api/user/credential-files/') && method === 'DELETE') {
      const [agent, fileKey] = url.slice('/api/user/credential-files/'.length).split('/');
      credentialFiles = credentialFiles.filter((f) => !(f.agent === agent && f.fileKey === decodeURIComponent(fileKey ?? '')));
      return json(204, null);
    }
    // P1 migration view: each F15 oauth_file agent is a read-only native-login-json row.
    if (url === '/api/credentials' && method === 'GET') {
      return json(200, {
        credentials: credentialFiles.filter((f) => f.method === 'oauth_file').map((f) => ({
          id: `legacy:file:4821:${f.agent}`, ownerHubUserId: '4821', name: `${f.agent} login`, kind: 'native-login-json', agents: [f.agent],
          status: 'active', disabledReason: null, envName: null, tail: '', settings: {}, verification: { lastVerifiedAt: null, ok: null, error: null },
          origin: 'legacy-login-file', readOnly: true, createdAt: '', updatedAt: '',
        })),
      });
    }
    if (url === '/api/auth/gitlab') return json(200, { connected: false });
    if (url === '/api/daemon/isolation/subjects') return json(200, { subjects: [] });
    return json(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
  }));
}
const mount = (ui: React.ReactElement) => render(<I18nProvider initial="en">{ui}</I18nProvider>);

describe('F15 LoginsTable', () => {
  afterEach(() => cleanup());

  it('rows grouped by agent: tail, size, method, "refreshed by a run", disabled badge; DOM has no value', () => {
    const onRemove = vi.fn();
    const { container } = mount(<LoginsTable files={files} loginHealth={{}} pending={new Set()} onRecheck={vi.fn()} onRemove={onRemove} />);
    const groups = screen.getAllByTestId('account-login-group').map((g) => g.getAttribute('data-agent'));
    expect(groups).toEqual(['claude', 'codex']);
    const codex = screen.getAllByTestId('account-login-row').find((r) => r.getAttribute('data-agent') === 'codex')!;
    expect(within(codex).getByTestId('account-login-tail').textContent).toBe('••••a9f2');
    expect(codex.textContent).toContain('1.8 KiB');
    expect(within(codex).getByTestId('account-login-by').textContent).toBe('refreshed by a run');
    expect(screen.getByText('Codex — ChatGPT login')).toBeTruthy();
    const claudeRow = screen.getAllByTestId('account-login-row').find((r) => r.getAttribute('data-agent') === 'claude')!;
    expect(within(claudeRow).getByTestId('account-login-disabled').textContent).toBe('Disabled — owner account blocked');
    fireEvent.click(within(codex).getByTestId('account-login-remove'));
    expect(onRemove).toHaveBeenCalledWith(files[0]);
    expect(container.innerHTML).not.toContain(SECRET_VALUE);
    expect(container.innerHTML).not.toContain('/tmp');
  });

  it('empty state offers only the in-browser Add (no local od command); Re-check triggers the callback', async () => {
    const onAdd = vi.fn();
    mount(<LoginsTable files={[]} loginHealth={{}} pending={new Set()} onAdd={onAdd} onRecheck={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByText('No agent logins yet')).toBeTruthy();
    expect(screen.getByTestId('account-logins-empty-add')).toBeTruthy();
    expect(screen.queryByTestId('account-logins-command')).toBeNull();
    expect(screen.getByTestId('account-logins-empty').textContent).not.toMatch(/\bod auth\b/);
    fireEvent.click(screen.getByTestId('account-logins-empty-add'));
    expect(onAdd).toHaveBeenCalledTimes(1);
    const onRecheck = vi.fn();
    cleanup();
    mount(<LoginsTable files={[files[0]!]} loginHealth={{ codex: 'invalid' }} pending={new Set()} onRecheck={onRecheck} onRemove={vi.fn()} />);
    expect(screen.getByText('Updated elsewhere — re-check')).toBeTruthy();
    fireEvent.click(screen.getByTestId('account-login-recheck'));
    expect(onRecheck).toHaveBeenCalledTimes(1);
    // M8: a write-back conflict (E4) shows the same hint on the row.
    cleanup();
    mount(<LoginsTable files={[files[0]!]} loginHealth={{ codex: 'conflict' }} pending={new Set()} onRecheck={onRecheck} onRemove={vi.fn()} />);
    expect(screen.getByText('Updated elsewhere — re-check')).toBeTruthy();
    expect(screen.getByTestId('account-login-row').className).toContain('rowInvalid');
  });
});

describe('F15 AccountSection · Logins block', () => {
  beforeEach(() => {
    authSessionStore.reset();
    userAccountStore.reset();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authSessionStore.reset();
    userAccountStore.reset();
  });

  it('local mode renders no Logins block at all', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    installFetch(files);
    mount(<AccountSection navigate={vi.fn()} />);
    await act(async () => {});
    expect(screen.queryByTestId('account-logins-block')).toBeNull();
    expect(screen.queryByText('Logins')).toBeNull();
    expect(screen.queryByTestId('account-logins-add')).toBeNull();
  });

  it('T-quota: mocked 409 credential_file_quota keeps the value in the sheet', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch([], { quota: true });
    mount(<AccountSection navigate={vi.fn()} />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('account-logins-add'));
    const sheet = screen.getByTestId('login-file-sheet');
    fireEvent.paste(within(sheet).getByTestId('login-file-sheet-value'), { clipboardData: { getData: () => OPENCODE_AUTH } });
    await act(async () => {});
    fireEvent.click(within(sheet).getByTestId('login-file-sheet-save'));
    await act(async () => {});
    expect(within(sheet).getByTestId('login-file-sheet-error').textContent).toContain('This account already has 8 logins');
    expect((within(sheet).getByTestId('login-file-sheet-value') as HTMLTextAreaElement).value).toBe(OPENCODE_AUTH);
  });
});
