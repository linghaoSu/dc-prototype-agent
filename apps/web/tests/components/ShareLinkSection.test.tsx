// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

import { I18nProvider } from '../../src/i18n';
import { ShareLinkSection } from '../../src/components/ShareLinkSection';
import { shareLinkModel } from '../../src/runtime/gitlab/share-link';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderSection(node: ReactElement) {
  return render(<I18nProvider initial="en">{node}</I18nProvider>);
}

const base = { projectId: 'p1', fileName: 'index.html', origin: 'https://loom.example' };

describe('ShareLinkSection', () => {
  it('copies the project page link and states who can open it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderSection(<ShareLinkSection model={shareLinkModel({ ...base, gitlab: { visibility: 'private', webUrl: 'https://git.example/g/p', namespaceKind: 'group' } })} />);
    expect(screen.getByTestId('share-link-audience').dataset.audience).toBe('group');
    expect(screen.getByTestId('share-link-change-visibility').getAttribute('href'))
      .toBe('https://git.example/g/p/edit#js-shared-permissions');
    fireEvent.click(screen.getByTestId('share-link-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://loom.example/projects/p1/files/index.html'));
    await waitFor(() => expect(screen.getByTestId('share-link-copy').textContent).toContain('Copied'));
  });

  it('has no visibility pointer for a public repository', () => {
    renderSection(<ShareLinkSection model={shareLinkModel({ ...base, gitlab: { visibility: 'public', webUrl: 'https://git.example/g/p' } })} />);
    expect(screen.getByTestId('share-link-audience').dataset.audience).toBe('anyone');
    expect(screen.queryByTestId('share-link-change-visibility')).toBeNull();
  });

  it('explains and offers connect for a project without GitLab', () => {
    const onConnect = vi.fn();
    renderSection(<ShareLinkSection model={{ kind: 'needs-gitlab' }} onConnect={onConnect} connectLabel="Connect" />);
    expect(screen.queryByTestId('share-link-copy')).toBeNull();
    expect(screen.getByTestId('share-link-unavailable')).toBeTruthy();
    fireEvent.click(screen.getByTestId('share-link-connect'));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it('shows the pending line without a connect action while the repository is created', () => {
    renderSection(<ShareLinkSection model={{ kind: 'pending' }} onConnect={() => {}} />);
    expect(screen.getByTestId('share-link-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('share-link-connect')).toBeNull();
  });
});
