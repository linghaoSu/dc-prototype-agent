// @vitest-environment jsdom
// F14e §5 — viewing a teammate's work shows *their* pages, read-only: the
// Design Files listing is the files of the viewed version (not the viewer's
// own, possibly empty, files), and opening one of those pages renders it at
// that version through the version raw route. "Back to your work" restores
// the viewer's own files. Regression for the live bug where B saw "Creations
// will appear here" and A's create.html never rendered.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectVersionFilesResponse } from '@open-design/contracts';

import { FileWorkspace } from '../../src/components/FileWorkspace';
import { IframeKeepAliveProvider } from '../../src/components/IframeKeepAlivePool';
import { I18nProvider } from '../../src/i18n';
import * as historyProvider from '../../src/providers/project-history';
import { fetchProjectFileText } from '../../src/providers/registry';
import { projectWorkStore } from '../../src/runtime/team-work/team-work-store';
import type { OpenTabsState, ProjectFile } from '../../src/types';
import { M_HEAD, WORK, mei } from './fixtures';

vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>('../../src/providers/registry');
  return { ...actual, fetchProjectFileText: vi.fn(), fetchProjectFolders: vi.fn(async () => []), fetchProjectPreviewBaseHref: vi.fn(async () => ({ href: SCOPE, expiresAt: Date.now() + 60_000 })) };
});
vi.mock('../../src/components/DesignBrowserPanel', () => ({ DesignBrowserPanel: () => null }));
vi.mock('../../src/components/workspace/TerminalViewer', () => ({ TerminalViewer: () => null }));

const SCOPE = 'http://localhost/api/projects/p1/preview/scope-abcdefgh/';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
});

function page(name: string): ProjectFile {
  return { name, path: name, type: 'file', size: 10, mtime: 1700000000, kind: 'html', mime: 'text/html' };
}

const MEI_FILES: ProjectVersionFilesResponse = { version: mei.head!, files: [page('index.html'), page('create.html'), page('detail.html')] };

let filesSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.mocked(fetchProjectFileText).mockResolvedValue('<html><body>own</body></html>');
  projectWorkStore.reset();
  projectWorkStore.seed('p1', WORK);
  filesSpy = vi.fn(async () => MEI_FILES);
  vi.spyOn(historyProvider, 'fetchProjectVersionFiles').mockImplementation(filesSpy as never);
  vi.spyOn(historyProvider, 'fetchProjectVersionDetail').mockResolvedValue({ version: mei.head!, prompt: null, files: [] });
  vi.spyOn(historyProvider, 'fetchProjectVersionFile').mockResolvedValue('<h1>Mei create</h1>');
});
afterEach(() => {
  cleanup();
  projectWorkStore.reset();
  window.history.replaceState(null, '', '/');
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function Harness({ initial }: { initial: OpenTabsState }) {
  const [tabsState, setTabsState] = useState<OpenTabsState>(initial);
  return (
    <I18nProvider initial="en">
      <IframeKeepAliveProvider>
        <FileWorkspace
          projectId="p1" projectKind="prototype" files={[]} liveArtifacts={[]}
          onRefreshFiles={vi.fn()} isDeck={false} tabsState={tabsState} onTabsStateChange={setTabsState}
        />
      </IframeKeepAliveProvider>
    </I18nProvider>
  );
}

describe('FileWorkspace — viewing a teammate\'s work (F14e §5)', () => {
  it('a reload on a teammate page URL renders that page at the viewed version through the version raw route', async () => {
    window.history.replaceState(null, '', `/?version=${M_HEAD}&line=${encodeURIComponent('@Mei/main')}`);
    render(<Harness initial={{ tabs: ['create.html'], active: 'create.html' }} />);
    const viewer = await screen.findByTestId('project-version-viewer');
    expect(viewer.getAttribute('data-version-id')).toBe(M_HEAD);
    const frame = await screen.findByTestId('project-version-frame');
    // Subresources resolve through the history-scoped preview base, not the cookie-only raw route.
    expect(frame.getAttribute('srcdoc')).toContain(`<base href="${SCOPE}.od-history/${M_HEAD}/"`);
    expect(filesSpy.mock.calls[0]!.slice(0, 2)).toEqual(['p1', M_HEAD]);
    expect(screen.queryByText('Creations will appear here')).toBeNull();
  });

  it('Design Files lists the teammate\'s pages while viewing; opening one renders it at that version; Back to your work restores the own (empty) files', async () => {
    render(<Harness initial={{ tabs: [], active: null }} />);
    await screen.findByText('Creations will appear here');
    fireEvent.click(screen.getByTestId('work-switcher-trigger'));
    fireEvent.click((await screen.findAllByTestId('work-line-teammate'))[0]!);
    await waitFor(() => expect(screen.getByTestId('work-back-to-mine')).toBeTruthy());
    await screen.findByText('detail.html');
    expect(screen.getByText('create.html')).toBeTruthy();
    expect(screen.queryByText('Creations will appear here')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('create.html')); });
    const frame = await screen.findByTestId('project-version-frame');
    // Subresources resolve through the history-scoped preview base, not the cookie-only raw route.
    expect(frame.getAttribute('srcdoc')).toContain(`<base href="${SCOPE}.od-history/${M_HEAD}/"`);
    fireEvent.click(screen.getByTestId('work-back-to-mine'));
    await waitFor(() => expect(screen.queryByTestId('project-version-viewer')).toBeNull());
    await screen.findByText('Creations will appear here');
    expect(screen.queryByText('detail.html')).toBeNull();
  });

  it('S5.3: a navigation inside the session that drops the query (conversation switch, comment, tab) keeps &line=team in the URL', async () => {
    window.history.replaceState(null, '', '/projects/p1/files/index.html');
    render(<Harness initial={{ tabs: [], active: null }} />);
    fireEvent.click(await screen.findByTestId('work-switcher-trigger'));
    fireEvent.click(await screen.findByTestId('work-line-team'));
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('line')).toBe('team'));
    // e.g. ProjectView's conversation switch: `navigate({ kind: 'project', … })` pushes a path without the query.
    const { navigate } = await import('../../src/router');
    await act(async () => {
      navigate({ kind: 'project', projectId: 'p1', conversationId: 'c2', fileName: 'index.html' }, { replace: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('line')).toBe('team'));
    expect(window.location.pathname).toBe('/projects/p1/conversations/c2/files/index.html');
  });
});
