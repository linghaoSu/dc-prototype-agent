// @vitest-environment jsdom

// F10a — Settings → Local CLI → Advanced renders stored credentials as a
// "configured" affordance instead of a password input carrying the value.
//
// The daemon sends `od:masked:<tail>` for every stored credential; this dialog
// must (a) show the tail only, (b) echo the placeholder back unchanged when
// autosaving an unrelated field, (c) send the plaintext only for a key the
// user actually typed, and (d) clear by omitting the key.
//
// Conventions from SettingsDialog.execution.test.tsx (mocks + render helper).

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../../src/i18n/locales/en';

const {
  fetchCodexPetsMock,
  syncCommunityPetsMock,
  fetchSkillsMock,
  fetchDesignSystemsMock,
  fetchSkillMock,
  fetchDesignSystemMock,
  fetchProviderModelsMock,
  fetchLatestGithubReleaseInfoMock,
  openExternalUrlMock,
  analyticsTrackMock,
} = vi.hoisted(() => ({
  fetchCodexPetsMock: vi.fn(),
  syncCommunityPetsMock: vi.fn(),
  fetchSkillsMock: vi.fn(),
  fetchDesignSystemsMock: vi.fn(),
  fetchSkillMock: vi.fn(),
  fetchDesignSystemMock: vi.fn(),
  fetchProviderModelsMock: vi.fn(),
  fetchLatestGithubReleaseInfoMock: vi.fn(),
  openExternalUrlMock: vi.fn(),
  analyticsTrackMock: vi.fn(),
}));

vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>(
    '../../src/providers/registry',
  );
  return {
    ...actual,
    fetchCodexPets: fetchCodexPetsMock,
    syncCommunityPets: syncCommunityPetsMock,
    fetchSkills: fetchSkillsMock,
    fetchDesignSystems: fetchDesignSystemsMock,
    fetchSkill: fetchSkillMock,
    fetchDesignSystem: fetchDesignSystemMock,
    fetchLatestGithubReleaseInfo: fetchLatestGithubReleaseInfoMock,
    openExternalUrl: openExternalUrlMock,
    codexPetSpritesheetUrl: (pet: { spritesheetUrl: string }) => pet.spritesheetUrl,
  };
});

vi.mock('../../src/providers/provider-models', () => ({
  fetchProviderModels: fetchProviderModelsMock,
}));

vi.mock('../../src/analytics/provider', () => ({
  useAnalytics: () => ({
    track: analyticsTrackMock,
    setConsent: () => undefined,
    setIdentity: () => undefined,
    setConfigureGlobals: () => undefined,
    anonymousId: 'test-anonymous',
    sessionId: 'test-session',
    newRequestId: () => 'test-request',
  }),
}));

import { SettingsDialog } from '../../src/components/SettingsDialog';
import type { AgentInfo, AppConfig } from '../../src/types';

const PLACEHOLDER = 'od:masked:k9Qz';

const claudeAgent: AgentInfo = {
  id: 'claude',
  name: 'Claude Code',
  bin: 'claude',
  available: true,
  version: '2.1.196',
  models: [{ id: 'default', label: 'Default' }],
};

const baseConfig: AppConfig = {
  mode: 'daemon',
  apiKey: '',
  apiProtocol: 'anthropic',
  apiVersion: '',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-sonnet-4-5',
  apiProviderBaseUrl: 'https://api.anthropic.com',
  apiProtocolConfigs: {},
  agentId: 'claude',
  skillId: null,
  designSystemId: null,
  agentCliEnv: {
    claude: { ANTHROPIC_BASE_URL: 'https://proxy.example', ANTHROPIC_API_KEY: PLACEHOLDER },
  },
  agentCliEnvIntent: { claude: { apiKeyOverride: true } },
  credentialSource: { claude: { ANTHROPIC_API_KEY: 'app-config' } },
};

function renderDialog(initial: Partial<AppConfig> = {}) {
  const onPersist = vi.fn(async () => undefined);
  render(
    <SettingsDialog
      initial={{ ...baseConfig, ...initial }}
      agents={[claudeAgent]}
      daemonLive={true}
      appVersionInfo={null}
      initialSection="execution"
      onPersist={onPersist}
      onClose={vi.fn()}
      onRefreshAgents={vi.fn()}
    />,
  );
  return { onPersist };
}

function openAdvanced(): HTMLElement {
  const details = screen.getByTestId('settings-cli-env');
  const summary = details.querySelector('summary');
  if (summary && !(details as HTMLDetailsElement).open) fireEvent.click(summary);
  return details;
}

async function flushAutosave(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(450);
  });
}

function lastPersisted(onPersist: ReturnType<typeof vi.fn>): AppConfig {
  const call = onPersist.mock.calls.at(-1);
  if (!call) throw new Error('nothing persisted');
  return call[0] as AppConfig;
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchCodexPetsMock.mockResolvedValue({ pets: [], rootDir: '/tmp/pets' });
  syncCommunityPetsMock.mockResolvedValue({ wrote: 0, skipped: 0, failed: 0, total: 0, rootDir: '/tmp/pets', errors: [] });
  fetchSkillsMock.mockResolvedValue([]);
  fetchDesignSystemsMock.mockResolvedValue([]);
  fetchSkillMock.mockResolvedValue({ id: 'x', body: '' });
  fetchDesignSystemMock.mockResolvedValue({ id: 'x', body: '' });
  fetchLatestGithubReleaseInfoMock.mockResolvedValue(null);
  fetchProviderModelsMock.mockResolvedValue({ ok: true, kind: 'success', latencyMs: 1, models: [] });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('SettingsDialog CLI env credentials (F10a)', () => {
  it('renders a stored credential as "configured" with its tail and no password input', () => {
    renderDialog();
    const section = openAdvanced();
    const configured = within(section).getByTestId('cli-env-secret-configured');
    expect(configured.textContent).toContain('k9Qz');
    expect(within(section).queryByTestId('cli-env-secret-input')).toBeNull();
    const passwordInputs = section.querySelectorAll('input[type="password"]');
    for (const input of passwordInputs) {
      expect((input as HTMLInputElement).value).not.toContain('od:masked');
    }
    expect(section.textContent).not.toContain(PLACEHOLDER);
  });

  it('echoes the placeholder verbatim when an unrelated field autosaves (§9 acceptance)', async () => {
    const { onPersist } = renderDialog();
    const section = openAdvanced();
    const baseUrl = within(section).getByLabelText(en['settings.cliEnvClaudeBaseUrl']) as HTMLInputElement;
    fireEvent.change(baseUrl, { target: { value: 'https://proxy2.example' } });
    await flushAutosave();
    const persisted = lastPersisted(onPersist);
    expect(persisted.agentCliEnv?.claude).toEqual({
      ANTHROPIC_BASE_URL: 'https://proxy2.example',
      ANTHROPIC_API_KEY: PLACEHOLDER,
    });
    expect(persisted.agentCliEnvIntent?.claude?.apiKeyOverride).toBe(true);
  });

  it('Replace → type → persists the plaintext the user typed', async () => {
    const { onPersist } = renderDialog();
    const section = openAdvanced();
    fireEvent.click(within(section).getByRole('button', { name: en['settings.cliEnvSecretReplace'] }));
    const input = within(section).getByTestId('cli-env-secret-input') as HTMLInputElement;
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'sk-new' } });
    await flushAutosave();
    expect(lastPersisted(onPersist).agentCliEnv?.claude?.ANTHROPIC_API_KEY).toBe('sk-new');
    expect(lastPersisted(onPersist).agentCliEnvIntent?.claude?.apiKeyOverride).toBe(true);
  });

  it('Cancel with an empty draft persists nothing and stays configured', async () => {
    const { onPersist } = renderDialog();
    const section = openAdvanced();
    fireEvent.click(within(section).getByRole('button', { name: en['settings.cliEnvSecretReplace'] }));
    fireEvent.click(within(section).getByRole('button', { name: en['settings.cliEnvSecretCancel'] }));
    await flushAutosave();
    expect(onPersist).not.toHaveBeenCalled();
    expect(within(section).getByTestId('cli-env-secret-configured').textContent).toContain('k9Qz');
  });

  it('once a draft exists the button becomes Done and leaving editing keeps the typed value (Cancel is not an undo)', async () => {
    // Autosave may already have PUT the draft; emitting the OLD placeholder
    // here would make the row claim a tail the daemon no longer has.
    const { onPersist } = renderDialog();
    const section = openAdvanced();
    fireEvent.click(within(section).getByRole('button', { name: en['settings.cliEnvSecretReplace'] }));
    fireEvent.change(within(section).getByTestId('cli-env-secret-input'), { target: { value: 'sk-half' } });
    expect(within(section).queryByRole('button', { name: en['settings.cliEnvSecretCancel'] })).toBeNull();
    fireEvent.click(within(section).getByRole('button', { name: en['settings.cliEnvSecretDone'] }));
    await flushAutosave();
    expect(lastPersisted(onPersist).agentCliEnv?.claude?.ANTHROPIC_API_KEY).toBe('sk-half');
    expect(lastPersisted(onPersist).agentCliEnv?.claude?.ANTHROPIC_API_KEY).not.toBe(PLACEHOLDER);
    // Plaintext lingers in the draft until the next daemon round-trip; the
    // field renders it as an ordinary password input, never as a stale tail.
    expect(within(section).queryByTestId('cli-env-secret-configured')).toBeNull();
    expect((within(section).getByTestId('cli-env-secret-input') as HTMLInputElement).value).toBe('sk-half');
    expect(within(section).queryByRole('button', { name: en['settings.cliEnvSecretDone'] })).toBeNull();
  });

  it('backspacing the draft to empty restores the placeholder instead of clearing', async () => {
    const { onPersist } = renderDialog();
    const section = openAdvanced();
    fireEvent.click(within(section).getByRole('button', { name: en['settings.cliEnvSecretReplace'] }));
    const input = within(section).getByTestId('cli-env-secret-input');
    fireEvent.change(input, { target: { value: 'sk-half' } });
    fireEvent.change(input, { target: { value: '' } });
    await flushAutosave();
    // Net value is the original placeholder, so either nothing was persisted
    // or the last persisted value is the placeholder — never '' (a clear).
    if (onPersist.mock.calls.length > 0) {
      expect(lastPersisted(onPersist).agentCliEnv?.claude?.ANTHROPIC_API_KEY).toBe(PLACEHOLDER);
    }
    // Empty draft again → the button is Cancel and leaving editing emits nothing new.
    fireEvent.click(within(section).getByRole('button', { name: en['settings.cliEnvSecretCancel'] }));
    expect(within(section).getByTestId('cli-env-secret-configured').textContent).toContain('k9Qz');
  });

  it('Clear omits the key and drops the agent intent', async () => {
    const { onPersist } = renderDialog();
    const section = openAdvanced();
    fireEvent.click(within(section).getByRole('button', { name: en['settings.cliEnvSecretClear'] }));
    await flushAutosave();
    const persisted = lastPersisted(onPersist);
    expect(persisted.agentCliEnv?.claude).toEqual({ ANTHROPIC_BASE_URL: 'https://proxy.example' });
    expect(persisted.agentCliEnvIntent?.claude).toBeUndefined();
    // With nothing stored the field is an ordinary empty password input again.
    expect(within(section).queryByTestId('cli-env-secret-configured')).toBeNull();
  });

  it('shows a plain password input for a key that is not yet stored', () => {
    renderDialog({
      agentCliEnv: { claude: { ANTHROPIC_BASE_URL: 'https://proxy.example' } },
      agentCliEnvIntent: {},
      credentialSource: {},
    });
    const section = openAdvanced();
    expect(within(section).queryByTestId('cli-env-secret-configured')).toBeNull();
    const input = within(section).getByLabelText(en['settings.cliEnvClaudeApiKey']) as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.value).toBe('');
  });
});
