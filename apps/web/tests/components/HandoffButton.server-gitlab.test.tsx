// @vitest-environment jsdom

// On a multi-user daemon whose agents run in an isolated subject, nothing can
// be opened on the user's machine; the hand-off button opens the project's
// GitLab page instead of calling the refused host-editor route.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HandoffButton } from '../../src/components/HandoffButton';
import { I18nProvider } from '../../src/i18n';
import type { HostEditorsResponse } from '@open-design/contracts';

const fetchHostEditors = vi.fn<() => Promise<HostEditorsResponse>>();
const openProjectInEditor = vi.fn();

vi.mock('../../src/providers/registry', () => ({
  fetchHostEditors: () => fetchHostEditors(),
  openProjectInEditor: (...args: unknown[]) => openProjectInEditor(...args),
}));

afterEach(() => {
  cleanup();
  fetchHostEditors.mockReset();
  openProjectInEditor.mockReset();
});

describe('HandoffButton on a server deployment', () => {
  it('links to the GitLab project instead of opening a host editor', async () => {
    fetchHostEditors.mockResolvedValue({ platform: 'unknown', editors: [], hostOpen: false });
    render(
      <I18nProvider initial="en">
        <HandoffButton projectId="p1" projectKind="prototype" gitlabWebUrl="https://gitlab.example.com/team/jenkins" />
      </I18nProvider>,
    );
    const link = await screen.findByTestId('handoff-open-gitlab');
    expect(link).toHaveAttribute('href', 'https://gitlab.example.com/team/jenkins');
    expect(link).toHaveAttribute('target', '_blank');
    expect(screen.queryByText('Finder')).toBeNull();
    expect(openProjectInEditor).not.toHaveBeenCalled();
  });

  it('renders nothing when the project has no GitLab repository', async () => {
    fetchHostEditors.mockResolvedValue({ platform: 'unknown', editors: [], hostOpen: false });
    render(
      <I18nProvider initial="en">
        <HandoffButton projectId="p1" projectKind="prototype" />
      </I18nProvider>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('handoff-wrap')).toBeNull();
  });
});
