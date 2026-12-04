// @vitest-environment jsdom

// Onboarding model source per deployment: single-user keeps BYOK; a
// multi-user daemon refuses client-held keys, so its second option sends the
// user to My credentials (Settings → Account & keys) on the local runtime.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OnboardingView } from '../../src/components/EntryShell';
import { DEFAULT_CONFIG } from '../../src/state/config';
import type { AgentInfo } from '../../src/types';

const authMode = vi.hoisted(() => ({ value: 'local' as 'local' | 'multi-user' }));

vi.mock('../../src/runtime/auth/use-auth-session', () => ({
  useAuthSession: () => ({ status: 'ready', fetchedAt: 1, me: { mode: authMode.value } }),
}));

afterEach(() => {
  cleanup();
  authMode.value = 'local';
});

const agents = [{ id: 'claude', name: 'Claude Code', available: true }] as unknown as AgentInfo[];

function renderView() {
  const handlers = {
    onModeChange: vi.fn(),
    onAgentChange: vi.fn(),
    onFinish: vi.fn(),
    onOpenMyCredentials: vi.fn(),
  };
  render(<OnboardingView config={{ ...DEFAULT_CONFIG, agentId: 'claude' }} agents={agents} {...handlers} />);
  return handlers;
}

describe('OnboardingView model source', () => {
  it('single-user keeps Bring Your Own Key and finishes in API mode', () => {
    const handlers = renderView();
    expect(screen.getByRole('radio', { name: /Bring Your Own Key/ })).toBeTruthy();
    expect(screen.queryByText('My credentials')).toBeNull();

    fireEvent.click(screen.getByTestId('onboarding-source-byok'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(handlers.onModeChange).toHaveBeenCalledWith('api');
    expect(handlers.onFinish).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenMyCredentials).not.toHaveBeenCalled();
  });

  it('multi-user replaces BYOK with an entry into My credentials', () => {
    authMode.value = 'multi-user';
    const handlers = renderView();
    expect(screen.queryByRole('radio', { name: /Bring Your Own Key/ })).toBeNull();
    expect(screen.queryByTestId('onboarding-source-byok')).toBeNull();
    const credentials = screen.getByTestId('onboarding-source-credentials');
    expect(credentials.textContent).toContain('My credentials');

    fireEvent.click(credentials);
    fireEvent.click(screen.getByRole('button', { name: 'Open My credentials' }));

    // Never API mode: the run uses the local runtime and a routed credential.
    expect(handlers.onModeChange).toHaveBeenCalledWith('daemon');
    expect(handlers.onModeChange).not.toHaveBeenCalledWith('api');
    expect(handlers.onFinish).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenMyCredentials).toHaveBeenCalledTimes(1);
  });

  it('multi-user arrow keys move between the local runtime and My credentials', () => {
    authMode.value = 'multi-user';
    renderView();
    const local = screen.getByRole('radio', { name: /local|CLI|agent/i });
    fireEvent.keyDown(local, { key: 'ArrowRight' });
    expect(screen.getByTestId('onboarding-source-credentials').getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(screen.getByTestId('onboarding-source-credentials'), { key: 'ArrowLeft' });
    expect(local.getAttribute('aria-checked')).toBe('true');
  });

  it('the local runtime still finishes without opening My credentials', () => {
    authMode.value = 'multi-user';
    const handlers = renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(handlers.onModeChange).toHaveBeenCalledWith('daemon');
    expect(handlers.onFinish).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenMyCredentials).not.toHaveBeenCalled();
  });
});
