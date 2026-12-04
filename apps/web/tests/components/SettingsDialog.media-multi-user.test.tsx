// @vitest-environment jsdom
// F13a §8.5 · Settings → Media providers on a multi-user daemon: the API key
// input is replaced by the hub badge + "Manage in Account & keys" (the key is
// `MEDIA_API_KEY:<id>` in the user's hub account), the badge deep-links into
// the pre-filled SecretSheet, Base URL / Model stay editable, and the pure
// local card is byte-identical to today (no badge, key input present).
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, HubUserSettingsSnapshot } from '@open-design/contracts';

const {
  fetchCodexPetsMock, syncCommunityPetsMock, fetchSkillsMock, fetchDesignSystemsMock, fetchSkillMock,
  fetchDesignSystemMock, fetchProviderModelsMock, fetchLatestGithubReleaseInfoMock, openExternalUrlMock, analyticsTrackMock,
} = vi.hoisted(() => ({
  fetchCodexPetsMock: vi.fn(), syncCommunityPetsMock: vi.fn(), fetchSkillsMock: vi.fn(), fetchDesignSystemsMock: vi.fn(),
  fetchSkillMock: vi.fn(), fetchDesignSystemMock: vi.fn(), fetchProviderModelsMock: vi.fn(), fetchLatestGithubReleaseInfoMock: vi.fn(),
  openExternalUrlMock: vi.fn(), analyticsTrackMock: vi.fn(),
}));

vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>('../../src/providers/registry');
  return {
    ...actual,
    fetchCodexPets: fetchCodexPetsMock, syncCommunityPets: syncCommunityPetsMock, fetchSkills: fetchSkillsMock,
    fetchDesignSystems: fetchDesignSystemsMock, fetchSkill: fetchSkillMock, fetchDesignSystem: fetchDesignSystemMock,
    fetchLatestGithubReleaseInfo: fetchLatestGithubReleaseInfoMock, openExternalUrl: openExternalUrlMock,
    codexPetSpritesheetUrl: (pet: { spritesheetUrl: string }) => pet.spritesheetUrl,
  };
});
vi.mock('../../src/providers/provider-models', () => ({ fetchProviderModels: fetchProviderModelsMock }));
vi.mock('../../src/analytics/provider', () => ({
  useAnalytics: () => ({
    track: analyticsTrackMock, setConsent: () => undefined, setIdentity: () => undefined, setConfigureGlobals: () => undefined,
    anonymousId: 'test-anonymous', sessionId: 'test-session', newRequestId: () => 'test-request',
  }),
}));

import { SettingsDialog } from '../../src/components/SettingsDialog';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { noteSecretHealth, userAccountStore } from '../../src/runtime/account/use-user-account';
import { DEFAULT_CONFIG } from '../../src/state/config';
import type { AgentInfo, AppConfig } from '../../src/types';

const codexAgent: AgentInfo = { id: 'codex', name: 'Codex CLI', bin: 'codex', available: true, version: '0.148.0', models: [{ id: 'default', label: 'Default' }] };

const localMe: AuthMeResponse = { principal: { kind: 'local-implicit' }, mode: 'local', isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: null, loginPath: '/api/auth/login' };
const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '1', via: 'cookie', user: { id: '1', email: 'ada@example.test', name: 'Ada' } },
  mode: 'multi-user', isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false }, hubOrigin: 'https://gitlab-hub.acme.internal', loginPath: '/api/auth/login',
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const snapshot = (over: Partial<HubUserSettingsSnapshot> = {}): HubUserSettingsSnapshot => ({
  settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] },
  revision: 2, updatedAt: null, secrets: [],
  catalog: { fixed: ['CODEX_API_KEY', 'OPENAI_API_KEY'], prefixes: ['BYOK_API_KEY:', 'MEDIA_API_KEY:'], idPattern: '^[a-z0-9-]{1,32}$' },
  ...over,
});
function stubUserApi(settings: () => Response) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/user/settings' && (init?.method ?? 'GET') === 'GET') return settings();
    if (url === '/api/user/keys') return json(200, { keys: [] });
    // F13c Account & keys isolation block (multi-user only).
    if (url === '/api/daemon/isolation/subjects') return json(200, { kind: 'kubernetes', subjects: [] });
    return new Response('{}', { status: 200 });
  }));
}
const hubLoginRequired = () => json(404, { error: { code: 'HUB_LOGIN_REQUIRED', message: 'x' } });

function renderMedia(mediaProviders: AppConfig['mediaProviders'] = {}) {
  render(
    <SettingsDialog
      initial={{ ...DEFAULT_CONFIG, agentId: 'codex', mediaProviders }}
      agents={[codexAgent]}
      daemonLive
      appVersionInfo={null}
      initialSection="media"
      onPersist={vi.fn(async () => undefined)}
      onClose={vi.fn()}
      onRefreshAgents={vi.fn()}
    />,
  );
}

/** The provider pill selector: click the OpenAI tab so the detail card is OpenAI's. */
function selectOpenAi() {
  const tab = screen.getAllByRole('tab').find((el) => el.textContent?.includes('OpenAI'));
  if (!tab) throw new Error('no OpenAI provider tab');
  fireEvent.click(tab);
}

beforeEach(() => {
  fetchCodexPetsMock.mockResolvedValue({ pets: [], rootDir: '/tmp/pets' });
  syncCommunityPetsMock.mockResolvedValue({ wrote: 0, skipped: 0, failed: 0, total: 0, rootDir: '/tmp/pets', errors: [] });
  fetchSkillsMock.mockResolvedValue([]); fetchDesignSystemsMock.mockResolvedValue([]);
  fetchSkillMock.mockResolvedValue({ id: 'x', body: '' }); fetchDesignSystemMock.mockResolvedValue({ id: 'x', body: '' });
  fetchLatestGithubReleaseInfoMock.mockResolvedValue(null);
  fetchProviderModelsMock.mockResolvedValue({ ok: true, kind: 'success', latencyMs: 1, models: [] });
  authSessionStore.reset(); userAccountStore.reset();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); authSessionStore.reset(); userAccountStore.reset(); });

describe('Settings → Media providers on a multi-user daemon (F13a)', () => {
  it('local, not logged in: today\'s card — key input present, no badge, no managed row', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    stubUserApi(hubLoginRequired);
    renderMedia({ openai: { apiKey: '', apiKeyConfigured: true, apiKeyTail: '1234', baseUrl: '', source: 'stored' } });
    await act(async () => {});
    selectOpenAi();
    expect(screen.getByLabelText('OpenAI API key')).toBeTruthy();
    expect(screen.queryByTestId('credential-source-badge')).toBeNull();
    expect(screen.queryByTestId('media-provider-key-managed')).toBeNull();
    expect(screen.queryByTestId('media-provider-hub-unreachable')).toBeNull();
    expect(document.querySelector('.field-status-badge--inline')?.textContent).toBe('Configured');
  });

  it('multi-user with no key: Missing badge, key input hidden, Manage button pre-fills the sheet with MEDIA_API_KEY:openai', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    stubUserApi(() => json(200, snapshot()));
    renderMedia({});
    await act(async () => {});
    selectOpenAi();
    expect(screen.queryByLabelText('OpenAI API key')).toBeNull();
    const badge = screen.getByTestId('credential-source-badge');
    expect(badge.getAttribute('data-variant')).toBe('missing');
    expect(badge.textContent).toContain('MEDIA_API_KEY:openai');
    const managed = screen.getByTestId('media-provider-key-managed');
    expect(managed.textContent).toContain('MEDIA_API_KEY:openai');
    // Base URL / Model stay editable (saved through PUT /api/media/config → hub mediaProviders).
    expect(screen.getByLabelText('OpenAI Base URL')).toBeTruthy();
    expect(screen.getByLabelText('OpenAI Model')).toBeTruthy();
    fireEvent.click(screen.getByTestId('media-provider-manage-key'));
    await act(async () => {});
    expect(screen.getByTestId('account-section')).toBeTruthy();
    // Add mode (the name is not in the hub yet): prefix + id pre-selected.
    expect((screen.getByTestId('secret-sheet-name') as HTMLSelectElement).value).toBe('MEDIA_API_KEY');
    expect((screen.getByTestId('secret-sheet-profile-id') as HTMLInputElement).value).toBe('openai');
    expect(screen.getByTestId('secret-sheet-preview').textContent).toContain('MEDIA_API_KEY:openai');
  });

  it('multi-user with the hub secret: From hub badge (from the account read or the daemon source); invalid health wins', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    stubUserApi(() => json(200, snapshot({ secrets: [{ name: 'MEDIA_API_KEY:openai', tail: 'Ab12' }] })));
    renderMedia({ openai: { apiKey: '', apiKeyConfigured: true, apiKeyTail: '', baseUrl: 'https://gw.example/v1', source: 'hub' } });
    await act(async () => {});
    selectOpenAi();
    const badge = screen.getByTestId('credential-source-badge');
    expect(badge.getAttribute('data-variant')).toBe('hub');
    expect(badge.textContent).toContain('From hub · MEDIA_API_KEY:openai');
    expect(screen.queryByLabelText('OpenAI API key')).toBeNull();
    // No tail is ever shown for a hub-held key.
    expect(document.body.textContent).not.toContain('Ab12');
    act(() => noteSecretHealth('MEDIA_API_KEY:openai', 'invalid'));
    expect(screen.getByTestId('credential-source-badge').getAttribute('data-variant')).toBe('invalid');
  });

  it('badge click on the missing card deep-links into Account & keys with the name pre-filled', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    stubUserApi(() => json(200, snapshot()));
    renderMedia({});
    await act(async () => {});
    selectOpenAi();
    fireEvent.click(screen.getByTestId('credential-source-badge'));
    await act(async () => {});
    expect(screen.getByTestId('secret-sheet-preview').textContent).toContain('MEDIA_API_KEY:openai');
  });

  it('a hub-held key: "Manage" opens Account & keys without a pre-filled sheet (nothing to add)', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    stubUserApi(() => json(200, snapshot({ secrets: [{ name: 'MEDIA_API_KEY:openai', tail: 'Ab12' }] })));
    renderMedia({ openai: { apiKey: '', apiKeyConfigured: true, apiKeyTail: '', baseUrl: '', source: 'hub' } });
    await act(async () => {});
    selectOpenAi();
    fireEvent.click(screen.getByTestId('media-provider-manage-key'));
    await act(async () => {});
    expect(screen.getByTestId('account-section')).toBeTruthy();
    expect(screen.queryByTestId('secret-sheet')).toBeNull();
  });
});
