// @vitest-environment jsdom
/**
 * Run preferences in the composer: the picker says where the runner / model
 * it shows comes from (project, workspace, personal, system) and, once the
 * user picked something themselves, that the pick overrides those defaults —
 * with a way back to the team defaults.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AvatarMenu } from '../../src/components/AvatarMenu';
import type { ComposerRunSource } from '../../src/runtime/run-preferences/composer-selection';
import type { AppConfig } from '../../src/types';

vi.mock('../../src/i18n', () => ({
  useI18n: () => ({ locale: 'en', setLocale: () => undefined, t: (k: string, v?: Record<string, string>) => (v ? `${k}:${JSON.stringify(v)}` : k) }),
  useT: () => ((k: string, v?: Record<string, string>) => (v ? `${k}:${JSON.stringify(v)}` : k)),
}));

afterEach(() => cleanup());

const config = { mode: 'daemon', agentId: 'codex', agentModels: { codex: { model: 'gpt-5.4' } } } as unknown as AppConfig;
const agents = [{ id: 'codex', name: 'Codex', available: true, models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }] }] as never;

function renderMenu(runSource: ComposerRunSource, onResetRunOverride = vi.fn()) {
  render(
    <AvatarMenu
      config={config}
      agents={agents}
      daemonLive
      onModeChange={vi.fn()}
      onAgentChange={vi.fn()}
      onAgentModelChange={vi.fn()}
      onOpenSettings={vi.fn()}
      onRefreshAgents={vi.fn()}
      runSource={runSource}
      onResetRunOverride={onResetRunOverride}
    />,
  );
  fireEvent.click(screen.getByTestId('avatar-agent-trigger'));
  return onResetRunOverride;
}

describe('AvatarMenu · run-preference source', () => {
  it('names the layers the effective runner and model come from', () => {
    renderMenu({ kind: 'effective', runner: 'project', model: 'workspace' });
    expect(screen.getByTestId('avatar-run-source').textContent).toBe('runPrefs.composer.effective:{"runner":"credentials.layer.project","model":"credentials.layer.workspace"}');
    expect(screen.queryByTestId('avatar-run-source-reset')).toBeNull();
  });

  it('a manual pick is labelled as this run\'s override and can go back to the defaults', () => {
    const reset = renderMenu({ kind: 'override' });
    expect(screen.getByTestId('avatar-run-source').textContent).toContain('runPrefs.composer.override');
    fireEvent.click(screen.getByTestId('avatar-run-source-reset'));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('says nothing while the effective answer is unknown', () => {
    renderMenu({ kind: 'local' });
    expect(screen.queryByTestId('avatar-run-source')).toBeNull();
  });
});
