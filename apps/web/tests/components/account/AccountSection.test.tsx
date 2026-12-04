// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, HubUserSettingsSnapshot, UserKeysListResponse } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { authSessionStore } from '../../../src/runtime/auth/use-auth-session';
import { userAccountStore } from '../../../src/runtime/account/use-user-account';

vi.mock('../../../src/providers/daemon', async () => {
  const actual = await vi.importActual<typeof import('../../../src/providers/daemon')>('../../../src/providers/daemon');
  return {
    ...actual,
    authLogout: vi.fn(async () => ({ ok: true, revoked: { local: true, hub: 'revoked' } })),
  };
});

import { AccountSection } from '../../../src/components/settings/account/AccountSection';

const localMe: AuthMeResponse = {
  principal: { kind: 'local-implicit' },
  mode: 'local',
  isolation: { kind: 'process', sharedProcessAcknowledged: true },
  hubOrigin: null,
  loginPath: '/api/auth/login',
};
const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '4821', via: 'cookie', user: { id: '4821', email: 'ada@example.test', name: 'Ada Lovelace' } },
  mode: 'multi-user',
  isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false },
  hubOrigin: 'https://gitlab-hub.acme.internal',
  loginPath: '/api/auth/login',
};

const catalog = { fixed: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY'], prefixes: ['BYOK_API_KEY:', 'MEDIA_API_KEY:'], idPattern: '^[a-z0-9-]{1,32}$' };
const settingsBody = (over: Partial<HubUserSettingsSnapshot> = {}): HubUserSettingsSnapshot => ({
  settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [], defaultAgentId: 'codex' },
  revision: 3,
  updatedAt: null,
  secrets: [],
  catalog,
  ...over,
});
const keysBody: UserKeysListResponse = {
  keys: [
    { id: 'k1', kind: 'control', deviceLabel: 'MacBook-Pro · Chrome', createdAt: '2026-09-01T00:00:00Z', lastSeenAt: '2026-09-01T00:00:00Z', expiresAt: null, current: true },
    { id: 'k2', kind: 'runtime', deviceLabel: null, createdAt: '2026-09-01T00:00:00Z', lastSeenAt: null, expiresAt: null, current: false },
  ],
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const apiError = (status: number, code: string, details?: Record<string, unknown>) => json(status, { error: { code, message: code, details } });
type Route = (init?: RequestInit) => Response | Promise<Response>;
let calls: { url: string; init?: RequestInit }[] = [];
function installFetch(routes: Record<string, Route>) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    const route = routes[`${init?.method ?? 'GET'} ${url}`];
    if (!route) throw new TypeError(`unrouted ${init?.method ?? 'GET'} ${url}`);
    return route(init);
  }));
}

function mount(props: Partial<React.ComponentProps<typeof AccountSection>> = {}) {
  return render(
    <I18nProvider initial="en">
      <AccountSection navigate={vi.fn()} {...props} />
    </I18nProvider>,
  );
}

describe('AccountSection', () => {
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

  it('local mode 404 → identity + callout without a button, no tables, exactly one settings GET', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    installFetch({
      'GET /api/user/settings': () => apiError(404, 'HUB_LOGIN_REQUIRED'),
      'GET /api/user/keys': () => apiError(404, 'HUB_LOGIN_REQUIRED'),
    });
    mount();
    await act(async () => {});
    expect(screen.getByTestId('account-section').getAttribute('data-state')).toBe('local');
    expect(screen.getByTestId('account-mode-pill').textContent).toBe('Local');
    const callout = screen.getByTestId('account-hub-connect-callout');
    expect(callout.textContent).toContain('Connect to a hub');
    expect(callout.querySelector('button')).toBeNull();
    expect(screen.queryByTestId('account-secrets-table')).toBeNull();
    expect(screen.queryByTestId('account-devices-table')).toBeNull();
    expect(calls.filter((c) => c.url === '/api/user/settings')).toHaveLength(1);
  });

  it('multi-user configured: identity, rows (label/env/tail/"set"), missing row, invalid row, devices', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/user/settings': () =>
        json(200, settingsBody({
          secrets: [
            { name: 'ANTHROPIC_API_KEY', tail: 'k9Qz', updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() },
            { name: 'CODEX_API_KEY', tail: '7Fa2' },
            { name: 'BYOK_API_KEY:acme', tail: '' },
          ],
          settings: {
            schemaVersion: 1, agentEnv: {}, agentModels: {}, defaultAgentId: 'codex',
            byokProfiles: [{ id: 'acme', label: 'Acme', protocol: 'anthropic', baseUrl: 'https://llm.acme.internal', model: 'm', requiresApiKey: true }],
          },
        })),
      'GET /api/user/keys': () => json(200, keysBody),
    });
    const { noteSecretHealth } = await import('../../../src/runtime/account/use-user-account');
    mount();
    await act(async () => {});
    act(() => noteSecretHealth('CODEX_API_KEY', 'invalid'));

    expect(screen.getByText('Ada Lovelace')).toBeTruthy();
    expect(screen.getByText('Signed in through gitlab-hub.acme.internal')).toBeTruthy();
    expect(screen.getByText('ada@example.test · GitLab id 4821')).toBeTruthy();
    expect(screen.getByTestId('account-isolation-pill').textContent).toBe('Kubernetes');

    const rows = screen.getAllByTestId('account-secret-row');
    const byName = (n: string) => rows.find((r) => r.getAttribute('data-secret-name') === n)!;
    expect(within(byName('ANTHROPIC_API_KEY')).getByText('Anthropic API key')).toBeTruthy();
    expect(within(byName('ANTHROPIC_API_KEY')).getByTestId('account-secret-tail').textContent).toBe('••••k9Qz');
    expect(within(byName('ANTHROPIC_API_KEY')).getByText('2h ago')).toBeTruthy();
    expect(within(byName('BYOK_API_KEY:acme')).getByTestId('account-secret-tail').textContent).toBe('set');
    expect(within(byName('BYOK_API_KEY:acme')).getByText('BYOK key · acme')).toBeTruthy();
    const missing = byName('OPENAI_API_KEY');
    expect(missing.getAttribute('data-health')).toBe('missing');
    expect(within(missing).getByText('Missing — add it to run under your account')).toBeTruthy();
    expect(within(missing).getByTestId('account-secret-add')).toBeTruthy();
    const invalid = byName('CODEX_API_KEY');
    expect(invalid.getAttribute('data-health')).toBe('invalid');
    expect(within(invalid).getByText('Rejected by the provider on your last run')).toBeTruthy();

    const devices = screen.getAllByTestId('account-device-row');
    expect(devices).toHaveLength(2);
    expect(within(devices[0]!).getByText('This device')).toBeTruthy();
    expect(within(devices[0]!).getByText('active now')).toBeTruthy();
    expect(within(devices[0]!).getByTestId('account-device-revoke').textContent).toBe('Sign out');
    expect(within(devices[1]!).getByText('Unnamed device')).toBeTruthy();
    expect(within(devices[1]!).getByText('never')).toBeTruthy();
    expect(within(devices[1]!).getByText('Runtime')).toBeTruthy();
  });

  it('empty state renders the key icon copy and a primary Add secret', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/user/settings': () => json(200, settingsBody({ settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] } })),
      'GET /api/user/keys': () => json(200, keysBody),
    });
    mount();
    await act(async () => {});
    expect(screen.getByTestId('account-secrets-empty').textContent).toContain('No secrets yet');
  });

  it('add sheet: groups from catalog, id validation + live preview, paste replaces, saving disables, value never lands in the DOM', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    let resolvePut!: (r: Response) => void;
    installFetch({
      'GET /api/user/settings': () => json(200, settingsBody()),
      'GET /api/user/keys': () => json(200, keysBody),
      'PUT /api/user/secrets/BYOK_API_KEY%3Aacme': () => new Promise<Response>((r) => { resolvePut = r; }),
    });
    mount();
    await act(async () => {});
    fireEvent.click(screen.getByTestId('account-secrets-add'));
    const sheet = screen.getByTestId('secret-sheet');
    const select = within(sheet).getByTestId('secret-sheet-name') as HTMLSelectElement;
    expect(Array.from(select.querySelectorAll('optgroup')).map((g) => (g as HTMLOptGroupElement).label))
      .toEqual(['Provider keys', 'BYOK profile key', 'Media provider key']);
    // The hub catalog carries the prefixes WITH the trailing colon; the option
    // value is the normalized prefix and the built name has exactly one colon.
    fireEvent.change(select, { target: { value: 'BYOK_API_KEY' } });
    const idInput = within(sheet).getByTestId('secret-sheet-profile-id');
    fireEvent.change(idInput, { target: { value: 'Acme' } });
    expect(within(sheet).getByTestId('secret-sheet-error').textContent).toContain('Invalid profile id');
    fireEvent.change(idInput, { target: { value: 'acme' } });
    expect(within(sheet).getByTestId('secret-sheet-preview').textContent).toContain('BYOK_API_KEY:acme');
    const value = within(sheet).getByTestId('secret-sheet-value') as HTMLInputElement;
    fireEvent.change(value, { target: { value: 'typed' } });
    fireEvent.paste(value, { clipboardData: { getData: () => '  sk-pasted-secret-value  ' } });
    expect(value.value).toBe('sk-pasted-secret-value');
    expect(value.type).toBe('password');
    const save = within(sheet).getByTestId('secret-sheet-save') as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await act(async () => {});
    expect(save.disabled).toBe(true);
    expect(save.textContent).toContain('Saving…');
    const put = calls.find((c) => c.init?.method === 'PUT')!;
    expect(put.url).toBe('/api/user/secrets/BYOK_API_KEY%3Aacme');
    expect(JSON.parse(String(put.init?.body))).toEqual({ value: 'sk-pasted-secret-value' });
    await act(async () => {
      resolvePut(json(200, { name: 'BYOK_API_KEY:acme', tail: 'alue', createdAt: 'a', updatedAt: 'b', created: true }));
    });
    expect(screen.queryByTestId('secret-sheet')).toBeNull();
    expect(document.body.textContent).not.toContain('sk-pasted-secret-value');
    expect(document.body.innerHTML).not.toContain('sk-pasted-secret-value');
  });

  it('a deep link to BYOK_API_KEY:<id> pre-selects the prefixed group and PUTs the exact name', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/user/settings': () => json(200, settingsBody()),
      'GET /api/user/keys': () => json(200, keysBody),
      'PUT /api/user/secrets/BYOK_API_KEY%3Aacme': () => json(200, { name: 'BYOK_API_KEY:acme', tail: 'alue', createdAt: 'a', updatedAt: 'b', created: true }),
    });
    mount({ initialSheetName: 'BYOK_API_KEY:acme' });
    await act(async () => {});
    const sheet = screen.getByTestId('secret-sheet');
    const select = within(sheet).getByTestId('secret-sheet-name') as HTMLSelectElement;
    expect(select.value).toBe('BYOK_API_KEY');
    expect((within(sheet).getByTestId('secret-sheet-profile-id') as HTMLInputElement).value).toBe('acme');
    expect(within(sheet).getByTestId('secret-sheet-preview').textContent).toContain('BYOK_API_KEY:acme');
    fireEvent.change(within(sheet).getByTestId('secret-sheet-value'), { target: { value: 'sk-x' } });
    await act(async () => {
      fireEvent.click(within(sheet).getByTestId('secret-sheet-save'));
    });
    const put = calls.find((c) => c.init?.method === 'PUT')!;
    expect(put.url).toBe('/api/user/secrets/BYOK_API_KEY%3Aacme');
  });

  it('400 invalid_secret_value renders the inline notice', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/user/settings': () => json(200, settingsBody()),
      'GET /api/user/keys': () => json(200, keysBody),
      'PUT /api/user/secrets/ANTHROPIC_API_KEY': () => apiError(400, 'VALIDATION_FAILED', { hubError: 'invalid_secret_value', hubStatus: 400 }),
    });
    mount();
    await act(async () => {});
    fireEvent.click(screen.getByTestId('account-secrets-add'));
    const sheet = screen.getByTestId('secret-sheet');
    fireEvent.change(within(sheet).getByTestId('secret-sheet-value'), { target: { value: 'abc' } });
    await act(async () => {
      fireEvent.click(within(sheet).getByTestId('secret-sheet-save'));
    });
    expect(within(sheet).getByTestId('secret-sheet-error').textContent).toContain('Value must be 1–4096 characters');
  });

  it('replace locks the name; delete confirms then DELETEs', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/user/settings': () => json(200, settingsBody({ secrets: [{ name: 'ANTHROPIC_API_KEY', tail: 'k9Qz' }] })),
      'GET /api/user/keys': () => json(200, keysBody),
      'DELETE /api/user/secrets/ANTHROPIC_API_KEY': () => new Response(null, { status: 204 }),
    });
    mount();
    await act(async () => {});
    fireEvent.click(screen.getByTestId('account-secret-replace'));
    expect(screen.getByTestId('secret-sheet-locked-name').textContent).toBe('ANTHROPIC_API_KEY');
    expect(screen.getByText('Replace Anthropic API key')).toBeTruthy();
    fireEvent.click(within(screen.getByTestId('secret-sheet')).getByText('Cancel'));
    fireEvent.click(screen.getByTestId('account-secret-delete'));
    expect(screen.getByTestId('secret-delete-confirm').textContent).toContain('Delete Anthropic API key?');
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-danger-accept'));
    });
    expect(calls.some((c) => c.init?.method === 'DELETE' && c.url === '/api/user/secrets/ANTHROPIC_API_KEY')).toBe(true);
  });

  it('self-revoke navigates to the login route (multi-user)', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/user/settings': () => json(200, settingsBody()),
      'GET /api/user/keys': () => json(200, keysBody),
      'DELETE /api/user/keys/k1': () => json(200, { ok: true, id: 'k1', current: true }),
    });
    const navigate = vi.fn();
    mount({ navigate });
    await act(async () => {});
    fireEvent.click(screen.getAllByTestId('account-device-revoke')[0]!);
    expect(screen.getByTestId('key-revoke-confirm').textContent).toContain('Revoke this device?');
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-danger-accept'));
    });
    expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/api/auth/login?next='));
  });

  it('self-revoke in local mode refreshes into the Connect-to-hub callout, not stale tables', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    let revoked = false;
    installFetch({
      'GET /api/user/settings': () => (revoked ? apiError(404, 'HUB_LOGIN_REQUIRED') : json(200, settingsBody({ secrets: [{ name: 'ANTHROPIC_API_KEY', tail: 'k9Qz' }] }))),
      'GET /api/user/keys': () => (revoked ? apiError(404, 'HUB_LOGIN_REQUIRED') : json(200, keysBody)),
      'DELETE /api/user/keys/k1': () => {
        revoked = true;
        return json(200, { ok: true, id: 'k1', current: true });
      },
    });
    const navigate = vi.fn();
    mount({ navigate });
    await act(async () => {});
    expect(screen.getByTestId('account-secrets-table')).toBeTruthy();
    fireEvent.click(screen.getAllByTestId('account-device-revoke')[0]!);
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-danger-accept'));
    });
    await act(async () => {});
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('account-section').getAttribute('data-state')).toBe('local');
    expect(screen.getByTestId('account-hub-connect-callout')).toBeTruthy();
    expect(screen.queryByTestId('account-secrets-table')).toBeNull();
    expect(screen.queryByTestId('account-banner-expired')).toBeNull();
  });

  it('local Native Hub expiry retries Native Hub without navigating away', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    let expired = false;
    installFetch({
      'GET /api/user/settings': () => (expired
        ? apiError(404, 'HUB_LOGIN_REQUIRED')
        : json(200, settingsBody())),
      'GET /api/user/keys': () => json(200, keysBody),
    });
    const navigate = vi.fn();
    const { refreshUserAccount } = await import('../../../src/runtime/account/use-user-account');
    mount({ navigate });
    await act(async () => {});

    expired = true;
    await act(async () => {
      await refreshUserAccount();
    });
    const banner = screen.getByTestId('account-banner-expired');
    expect(banner.textContent).toContain('Retry');
    const readsBeforeRetry = calls.filter((call) => call.url === '/api/user/settings').length;
    await act(async () => {
      fireEvent.click(within(banner).getByText('Retry'));
    });
    expect(calls.filter((call) => call.url === '/api/user/settings')).toHaveLength(readsBeforeRetry + 1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('409 conflict → banner + reload; 503 → hub banner with degraded rows', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/user/settings': () => json(200, settingsBody({ secrets: [{ name: 'ANTHROPIC_API_KEY', tail: 'k9Qz' }] })),
      'GET /api/user/keys': () => json(200, keysBody),
      'PUT /api/user/settings': () => apiError(409, 'CONFLICT', { revision: 4, hubStatus: 409 }),
    });
    const { putSettings, refreshUserAccount } = await import('../../../src/runtime/account/use-user-account');
    mount();
    await act(async () => {});
    await act(async () => {
      await putSettings((s) => ({ ...s, defaultByokProfileId: 'x' }));
    });
    expect(screen.getByTestId('account-banner-conflict').textContent).toContain('changed somewhere else');
    expect(screen.getByText('Reload settings')).toBeTruthy();
    installFetch({
      'GET /api/user/settings': () => apiError(503, 'HUB_UNAVAILABLE', { retryable: true, hubStatus: 503 }),
      'GET /api/user/keys': () => json(200, keysBody),
    });
    await act(async () => {
      await refreshUserAccount();
    });
    expect(screen.getByTestId('account-banner-hub').textContent).toContain("Can't reach gitlab-hub.acme.internal");
    expect(screen.getByTestId('account-secret-tail').textContent).toBe('••••k9Qz');
    expect((screen.getByTestId('account-secret-replace') as HTMLButtonElement).disabled).toBe(true);
  });

  it('forbidden renders the plain note', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: { ...multiMe, principal: { kind: 'service', via: 'api-token' } } }));
    installFetch({
      'GET /api/user/settings': () => apiError(403, 'USER_PRINCIPAL_REQUIRED'),
      'GET /api/user/keys': () => apiError(403, 'USER_PRINCIPAL_REQUIRED'),
    });
    mount();
    await act(async () => {});
    expect(screen.getByText(/Signed in with a service token/)).toBeTruthy();
  });
});
