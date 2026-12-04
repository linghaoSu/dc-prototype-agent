// @vitest-environment jsdom
/**
 * P3 · when the project's route for the active agent is a Copilot / custom
 * provider binding, its model mapping decides the model: the composer picker
 * names whose mapping it is and offers no model choice.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AvatarMenu } from '../../src/components/AvatarMenu';
import type { AppConfig } from '../../src/types';

vi.mock('../../src/i18n', () => ({
  useI18n: () => ({ locale: 'en', setLocale: () => undefined, t: (k: string, v?: Record<string, string>) => (v ? `${k}:${JSON.stringify(v)}` : k) }),
  useT: () => ((k: string, v?: Record<string, string>) => (v ? `${k}:${JSON.stringify(v)}` : k)),
}));

afterEach(() => cleanup());

const config = { mode: 'daemon', agentId: 'codex', agentModels: {} } as unknown as AppConfig;
const agents = [{ id: 'codex', name: 'Codex', available: true, models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }, { id: 'gpt-5.4-mini', label: 'mini' }] }] as never;

function renderMenu(lock: { credentialName: string; model: string | null } | null) {
  return render(
    <AvatarMenu
      config={config}
      agents={agents}
      daemonLive
      onModeChange={vi.fn()}
      onAgentChange={vi.fn()}
      onAgentModelChange={vi.fn()}
      onOpenSettings={vi.fn()}
      onRefreshAgents={vi.fn()}
      providerModelLock={lock}
    />,
  );
}

describe('AvatarMenu · provider model lock', () => {
  it('without a lock the model list is offered', () => {
    renderMenu(null);
    fireEvent.click(screen.getByTestId('avatar-agent-trigger'));
    expect(screen.getByTestId('avatar-model-list')).toBeTruthy();
    expect(screen.queryByTestId('avatar-model-locked')).toBeNull();
  });

  it('with a lock the picker shows the mapped model, names the credential and offers no choice', () => {
    renderMenu({ credentialName: 'Team Copilot', model: 'gpt-5.4' });
    expect(screen.getByTestId('avatar-agent-trigger').innerHTML).toContain('gpt-5.4');
    fireEvent.click(screen.getByTestId('avatar-agent-trigger'));
    expect(screen.queryByTestId('avatar-model-list')).toBeNull();
    expect(screen.getByTestId('avatar-model-locked-note').textContent).toBe('credentials.composer.lockedByMapping:{"name":"Team Copilot"}');
  });
});
