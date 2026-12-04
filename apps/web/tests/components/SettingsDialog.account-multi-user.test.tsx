// @vitest-environment jsdom
// F12b · Settings: the Account & keys nav item (second, both modes), the
// "credential in effect" line on the runner card (P1 route, replaces the old
// badge), and the Advanced secret field swap.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
import { authSessionStore, invalidateAuthSession, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';
import { isolationSubjectsStore } from '../../src/runtime/account/use-isolation-subjects';
import { noteSecretHealth, refreshUserAccount, userAccountStore } from '../../src/runtime/account/use-user-account';
import type { AgentInfo, AppConfig } from '../../src/types';

const codexAgent: AgentInfo = { id: 'codex', name: 'Codex CLI', bin: 'codex', available: true, version: '0.148.0', models: [{ id: 'default', label: 'Default' }] };

const baseConfig: AppConfig = {
  mode: 'daemon', apiKey: '', apiProtocol: 'anthropic', apiVersion: '', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5',
  apiProviderBaseUrl: 'https://api.anthropic.com', apiProtocolConfigs: {}, agentId: 'codex', skillId: null, designSystemId: null,
  agentCliEnv: { codex: { CODEX_API_KEY: 'od:masked:7Fa2' } }, agentCliEnvIntent: {},
  credentialSource: { codex: { CODEX_API_KEY: 'app-config' } },
};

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
let requests: { url: string; init?: RequestInit }[] = [];
function stubUserApi(settings: () => Response, putSettings: () => Response = () => json(200, { revision: 3, updatedAt: 'z' })) {
  requests = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (url === '/api/user/settings' && (init?.method ?? 'GET') === 'GET') return settings();
    if (url === '/api/user/settings' && init?.method === 'PUT') return putSettings();
    if (url === '/api/daemon/isolation/subjects') return json(200, { kind: 'kubernetes', admin: false, subjects: [] });
    if (url === '/api/user/keys') return json(200, { keys: [] });
    if (url.startsWith('/api/credential-route')) return credentialRoute(url);
    if (url.startsWith('/api/credential-bindings')) return json(200, { scope: 'system', bindings: [], canBind: false });
    if (url === '/api/credentials') return json(200, { credentials: [] });
    return new Response('{}', { status: 200 });
  }));
}
let credentialRoute: (url: string) => Response = () => json(200, { projectId: null, workspaceId: null, agent: 'codex', mode: 'prefer', route: { ok: false, code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', layer: null, retryable: false, hintKey: 'credentialRoute.hint.no_binding' }, fallback: 'personal' });
const hubLoginRequired = () => json(404, { error: { code: 'HUB_LOGIN_REQUIRED', message: 'x' } });

const cursorAgent: AgentInfo = { id: 'cursor-agent', name: 'Cursor Agent', bin: 'cursor-agent', available: true, version: '2026.11.17-f532c45', models: [{ id: 'default', label: 'Default' }] };

function renderDialog(initial: Partial<AppConfig> = {}, agents: AgentInfo[] = [codexAgent]) {
  const onPersist = vi.fn<(config: AppConfig) => Promise<void>>(async () => undefined);
  const view = render(
    <SettingsDialog
      initial={{ ...baseConfig, ...initial }}
      agents={agents}
      daemonLive
      appVersionInfo={null}
      initialSection="execution"
      onPersist={onPersist}
      onClose={vi.fn()}
      onRefreshAgents={vi.fn()}
    />,
  );
  return { ...view, onPersist };
}

function navLabels(): string[] {
  return Array.from(document.querySelectorAll('.settings-nav-item strong')).map((n) => n.textContent ?? '');
}

beforeEach(() => {
  fetchCodexPetsMock.mockResolvedValue({ pets: [], rootDir: '/tmp/pets' });
  syncCommunityPetsMock.mockResolvedValue({ wrote: 0, skipped: 0, failed: 0, total: 0, rootDir: '/tmp/pets', errors: [] });
  fetchSkillsMock.mockResolvedValue([]); fetchDesignSystemsMock.mockResolvedValue([]);
  fetchSkillMock.mockResolvedValue({ id: 'x', body: '' }); fetchDesignSystemMock.mockResolvedValue({ id: 'x', body: '' });
  fetchLatestGithubReleaseInfoMock.mockResolvedValue(null);
  fetchProviderModelsMock.mockResolvedValue({ ok: true, kind: 'success', latencyMs: 1, models: [] });
  authSessionStore.reset(); userAccountStore.reset(); isolationSubjectsStore.reset();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); authSessionStore.reset(); userAccountStore.reset(); isolationSubjectsStore.reset(); });

describe('Settings → Account & keys nav (F12b)', () => {


  it('is the second nav item in local mode and shows the callout; no badge; CliEnvSecretField stays', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    stubUserApi(hubLoginRequired);
    renderDialog();
    await act(async () => {});
    expect(navLabels().slice(0, 2)).toEqual(['Runners & models', 'Account & keys']);
    expect(screen.queryByTestId('credential-source-badge')).toBeNull();
    const details = screen.getByTestId('settings-cli-env');
    const summary = details.querySelector('summary');
    if (summary) fireEvent.click(summary);
    expect(within(details).getByTestId('cli-env-secret-configured')).toBeTruthy();
    fireEvent.click(screen.getByTestId('settings-nav-account'));
    await act(async () => {});
    expect(screen.getByTestId('account-hub-connect-callout')).toBeTruthy();
    // Invariant 1: across Models & providers AND Account & keys, one settings GET and nothing else.
    expect(requests.filter((r) => r.url.startsWith('/api/user/')).map((r) => r.url)).toEqual(['/api/user/settings']);
  });

  it('multi-user: the Codex card says which credential runs use here, never nested in the select button', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    stubUserApi(() => json(200, snapshot({ secrets: [{ name: 'CODEX_API_KEY', tail: '7Fa2' }] })));
    renderDialog();
    await act(async () => {});
    expect(navLabels().slice(0, 2)).toEqual(['Runners & models', 'Account & keys']);
    expect(screen.queryByTestId('credential-source-badge')).toBeNull();
    const line = screen.getByTestId('runner-credential-line-codex');
    expect(line.getAttribute('data-state')).toBe('personal');
    expect(line.textContent).toContain('Not bound · runs use your personal CODEX_API_KEY');
    expect(line.closest('button')).toBeNull();
    expect(screen.getByTestId('settings-agent-select-codex').querySelector('button')).toBeNull();
    expect(screen.queryByText('Test')).toBeNull();
    // BYOK lives in My credentials on a shared daemon: no API providers tab, a pointer instead.
    expect(screen.queryByRole('tab', { name: /API providers/ })).toBeNull();
    expect(screen.getByTestId('byok-moved-hint').textContent).toContain('custom providers in My credentials');
    fireEvent.click(screen.getByTestId('runner-credential-manage-codex'));
    await act(async () => {});
    expect(screen.getByTestId('settings-system-credentials')).toBeTruthy();
  });

  it.each([
    { label: 'daemon mode', initial: {} },
    // A saved preference that names a removed agent (the old BYOK OpenCode
    // runner) must not hide the shipped runners or come back as a card.
    { label: 'a former API-provider (BYOK) user', initial: { mode: 'api' as const, agentId: 'byok-opencode' } },
  ])('multi-user: an available non-default runner (Cursor) stays a selectable runner card ($label)', async ({ initial }) => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    stubUserApi(() => json(200, snapshot({ credentialFiles: [{ agent: 'cursor-agent', fileKey: 'auth.json', method: 'oauth_file', tail: '', revision: 1, updatedAt: 'z' }] } as never)));
    renderDialog({ ...initial, agentCliEnv: {}, credentialSource: {} }, [codexAgent, cursorAgent]);
    await act(async () => {});
    expect(screen.getByTestId('settings-agent-card-cursor-agent')).toBeTruthy();
    expect(screen.getByTestId('settings-agent-select-cursor-agent')).toBeTruthy();
    expect(screen.queryByTestId('settings-agent-card-byok-opencode')).toBeNull();
    // Nothing bound: the line names the login file Cursor actually runs with;
    // Codex, with no key and no login, is told runs will fail.
    const cursorSource = screen.getByTestId('runner-credential-personal-cursor-agent');
    expect(cursorSource.getAttribute('data-source')).toBe('hub');
    expect(cursorSource.textContent).toContain('auth.json');
    expect(screen.getByTestId('runner-credential-personal-codex').getAttribute('data-source')).toBe('missing');
  });

  it('multi-user: a provider route names the credential and locks the model picker', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    credentialRoute = () => json(200, {
      projectId: null, workspaceId: null, agent: 'codex', mode: 'prefer', fallback: null,
      route: { ok: true, layer: 'system', scope: 'system', bindingId: 'cbd_1', modelMapping: { model: 'gpt-4.1' },
        credential: { id: 'cred_cp', name: 'Team Copilot', kind: 'copilot', ownerHubUserId: '9', status: 'active', origin: 'stored', tail: 'abcd' } },
    });
    try {
      stubUserApi(() => json(200, snapshot()));
      renderDialog({ agentModels: { codex: { model: 'default' } } });
      await act(async () => {});
      const line = screen.getByTestId('runner-credential-line-codex');
      expect(line.getAttribute('data-state')).toBe('routed');
      expect(line.textContent).toContain('Credential in effect here: Team Copilot');
      expect(screen.getByTestId('settings-agent-model-locked-codex').textContent).toContain('Decided by the model mapping of Team Copilot');
      expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
    } finally {
      credentialRoute = () => json(200, { projectId: null, workspaceId: null, agent: 'codex', mode: 'prefer', route: { ok: false, code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', layer: null, retryable: false, hintKey: 'credentialRoute.hint.no_binding' }, fallback: 'personal' });
    }
  });

  it('multi-user with no key: Advanced shows a read-only hub row instead of CliEnvSecretField', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    stubUserApi(() => json(200, snapshot()));
    renderDialog({ agentCliEnv: {}, credentialSource: {} });
    await act(async () => {});
    const details = screen.getByTestId('settings-cli-env');
    const summary = details.querySelector('summary');
    if (summary) fireEvent.click(summary);
    expect(within(details).queryByTestId('cli-env-secret-configured')).toBeNull();
    expect(within(details).queryByTestId('cli-env-secret-input')).toBeNull();
    expect(within(details).getAllByTestId('cli-env-secret-hub')[0]!.textContent).toContain('Manage in Account & keys');
  });




});
