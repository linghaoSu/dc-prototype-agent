// @vitest-environment jsdom

import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

import {
  LegacyTeamShareNotice,
  isLegacyHubTeamShare,
} from '../../src/components/LegacyTeamShareNotice';
import { I18nProvider } from '../../src/i18n';

function render(ui: ReactElement) {
  return rtlRender(<I18nProvider initial="en">{ui}</I18nProvider>);
}

afterEach(() => {
  cleanup();
});

describe('isLegacyHubTeamShare', () => {
  it('is true for a team-visible project with no GitLab repository', () => {
    expect(isLegacyHubTeamShare({ workspaceVisibility: 'team' })).toBe(true);
    expect(isLegacyHubTeamShare({ workspaceVisibility: 'team', metadata: null })).toBe(true);
    expect(isLegacyHubTeamShare({ workspaceVisibility: 'team', metadata: {} })).toBe(true);
  });

  it('is false for a GitLab-backed team project', () => {
    expect(
      isLegacyHubTeamShare({
        workspaceVisibility: 'team',
        metadata: { gitlab: { repoId: 1 } },
      }),
    ).toBe(false);
  });

  it('is false for a personal project', () => {
    expect(isLegacyHubTeamShare({ workspaceVisibility: 'personal' })).toBe(false);
    expect(isLegacyHubTeamShare({})).toBe(false);
  });

  it('is false for a design system backing project', () => {
    expect(
      isLegacyHubTeamShare({ workspaceVisibility: 'team', metadata: { kind: 'design-system' } }),
    ).toBe(false);
    expect(
      isLegacyHubTeamShare({
        workspaceVisibility: 'team',
        metadata: { importedFrom: 'design-system' },
      }),
    ).toBe(false);
  });
});

describe('LegacyTeamShareNotice', () => {
  it('offers the creator a connect button that calls onConnect', async () => {
    const onConnect = vi.fn(async () => {});
    render(<LegacyTeamShareNotice onConnect={onConnect} />);

    expect(screen.getByTestId('legacy-team-share-notice').textContent).toContain(
      'connect it to GitLab to share it with your team',
    );
    const button = screen.getByRole('button', { name: 'Connect to GitLab' });
    fireEvent.click(button);

    expect(onConnect).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Connect to GitLab' }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.queryByText("Couldn't prepare this project for GitLab. Try again.")).toBeNull();
  });

  it('shows a viewer the ask-the-creator text without a button', () => {
    render(<LegacyTeamShareNotice />);

    expect(screen.getByTestId('legacy-team-share-notice').textContent).toContain(
      'Ask its creator to connect it to GitLab.',
    );
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the failure text after onConnect rejects', async () => {
    const onConnect = vi.fn(async () => {
      throw new Error('nope');
    });
    render(<LegacyTeamShareNotice onConnect={onConnect} />);

    fireEvent.click(screen.getByRole('button', { name: 'Connect to GitLab' }));

    expect(
      await screen.findByText("Couldn't prepare this project for GitLab. Try again."),
    ).toBeTruthy();
    expect(onConnect).toHaveBeenCalledTimes(1);
    // The button stays available for a retry.
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Connect to GitLab' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('explains and disables connect when the daemon refuses a share with no local content', async () => {
    const onConnect = vi.fn(async () => {
      throw Object.assign(new Error('refused'), { code: 'PROJECT_MATERIALIZATION_PENDING' });
    });
    render(<LegacyTeamShareNotice onConnect={onConnect} />);

    fireEvent.click(screen.getByRole('button', { name: 'Connect to GitLab' }));

    expect(
      await screen.findByText(/were never downloaded to this machine/),
    ).toBeTruthy();
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Connect to GitLab' }) as HTMLButtonElement).disabled).toBe(true);
    });
  });
});
