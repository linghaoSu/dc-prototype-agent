// @vitest-environment jsdom
// F13e §5 host gating — while a version is pinned the live viewer's toolbar
// is unreachable regardless of the History panel, its Manual Edit session is
// closed, sending a chat message clears the pin (and the composer hint is
// exposed to the host), and Undo after a restore is a CAS restore that
// reports its failure.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exampleProjectVersionSummary, type ProjectVersionSummary, type RestoreProjectVersionResponse } from '@open-design/contracts';

import { FileWorkspace, type FileWorkspaceHistoryHandle } from '../../src/components/FileWorkspace';
import { IframeKeepAliveProvider } from '../../src/components/IframeKeepAlivePool';
import { I18nProvider } from '../../src/i18n';
import * as historyProvider from '../../src/providers/project-history';
import { fetchProjectFileText } from '../../src/providers/registry';
import type { OpenTabsState, ProjectFile } from '../../src/types';

vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>('../../src/providers/registry');
  return { ...actual, fetchProjectFileText: vi.fn(), fetchProjectFolders: vi.fn(async () => []) };
});
vi.mock('../../src/components/DesignBrowserPanel', () => ({ DesignBrowserPanel: () => null }));
vi.mock('../../src/components/workspace/TerminalViewer', () => ({ TerminalViewer: () => null }));

const mockedFetchProjectFileText = vi.mocked(fetchProjectFileText);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
});
beforeEach(() => {
  mockedFetchProjectFileText.mockResolvedValue('<html><body>artifact</body></html>');
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function file(name: string): ProjectFile {
  return { name, path: name, type: 'file', size: 10, mtime: 1700000000, kind: 'html', mime: 'text/html' };
}

const V2 = 'b'.repeat(40);
const version: ProjectVersionSummary = { ...exampleProjectVersionSummary, isCurrent: false };

function Harness(props: { onHistory?: (h: FileWorkspaceHistoryHandle) => void; onRefreshFiles?: () => void }) {
  const f = file('index.html');
  const [tabsState, setTabsState] = useState<OpenTabsState>({ tabs: [f.name], active: f.name });
  return (
    <I18nProvider initial="en">
      <IframeKeepAliveProvider>
        <FileWorkspace
          projectId="p1" projectKind="prototype" files={[f]} liveArtifacts={[]}
          onRefreshFiles={props.onRefreshFiles ?? vi.fn()} isDeck={false} tabsState={tabsState} onTabsStateChange={setTabsState}
          onHistoryHandle={props.onHistory}
        />
      </IframeKeepAliveProvider>
    </I18nProvider>
  );
}

async function pin(): Promise<void> {
  vi.spyOn(historyProvider, 'fetchProjectHistory').mockResolvedValue({ available: true, readOnly: false, versions: [version], nextCursor: null, current: version.versionId });
  fireEvent.click(screen.getByTestId('project-history-entry'));
  const row = await screen.findByTestId('project-history-row');
  fireEvent.click(row);
  fireEvent.click(screen.getByTestId('project-history-preview'));
  await waitFor(() => expect(screen.getByTestId('project-version-banner').getAttribute('data-active')).toBe('true'));
}

describe('FileWorkspace history pin (W-gating)', () => {
  it('keeps the file-actions chrome hidden while pinned even after the History panel closes; Back restores it', async () => {
    const { container } = render(<Harness />);
    await waitFor(() => expect(mockedFetchProjectFileText).toHaveBeenCalled());
    const actions = container.querySelector<HTMLElement>('[data-app-chrome-file-actions="true"]')!;
    expect(actions.hidden).toBe(false);
    await pin();
    expect(actions.hidden).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('project-history-panel')).toBeNull();
    // Still pinned → still hidden, and the live viewer is inert.
    expect(screen.getByTestId('project-version-banner').getAttribute('data-active')).toBe('true');
    expect(actions.hidden).toBe(true);
    expect(screen.getByTestId('retained-file-viewer').getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByTestId('retained-version-viewer')).toBeTruthy();
    fireEvent.click(screen.getByTestId('project-version-banner-back'));
    await waitFor(() => expect(actions.hidden).toBe(false));
    expect(screen.queryByTestId('retained-version-viewer')).toBeNull();
  });

  it('exposes the pin to the host: a chat send clears it and the composer hint is available only while pinned', async () => {
    let handle: FileWorkspaceHistoryHandle | null = null;
    render(<Harness onHistory={(h) => { handle = h; }} />);
    await waitFor(() => expect(handle).not.toBeNull());
    expect(handle!.viewingVersionId).toBeNull();
    expect(handle!.composerHint).toBeNull();
    await pin();
    await waitFor(() => expect(handle!.viewingVersionId).toBe(version.versionId));
    expect(handle!.composerHint).toBe('You are viewing an earlier version. Sending a message returns to the current version.');
    expect(new URL(window.location.href).searchParams.get('version')).toBe(version.versionId);
    handle!.onChatSend();
    await waitFor(() => expect(screen.getByTestId('project-version-banner').getAttribute('data-active')).toBe('false'));
    expect(handle!.viewingVersionId).toBeNull();
    expect(handle!.composerHint).toBeNull();
    expect(new URL(window.location.href).searchParams.get('version')).toBeNull();
  });

  it('restore sends expectedCurrentVersionId; Undo is a CAS restore of the previous version and reports failure', async () => {
    const restore = vi.spyOn(historyProvider, 'restoreProjectVersion');
    const restored: RestoreProjectVersionResponse = { version: { ...version, versionId: 'c'.repeat(40) as never, kind: 'restore' }, previousVersionId: V2 as never, restoredFiles: ['index.html'] };
    restore.mockResolvedValueOnce(restored);
    vi.spyOn(historyProvider, 'fetchProjectHistory').mockResolvedValue({ available: true, readOnly: false, versions: [version], nextCursor: null, current: V2 as never });
    render(<Harness />);
    await waitFor(() => expect(mockedFetchProjectFileText).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('project-history-entry'));
    fireEvent.click(await screen.findByTestId('project-history-row'));
    fireEvent.click(screen.getByTestId('project-history-preview'));
    await waitFor(() => expect(screen.getByTestId('project-version-banner').getAttribute('data-active')).toBe('true'));
    fireEvent.click(screen.getByTestId('project-version-banner-restore'));
    fireEvent.click(await screen.findByTestId('history-restore-confirm'));
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    expect(restore.mock.calls[0]![1]).toBe(version.versionId);
    expect(restore.mock.calls[0]![2]).toEqual({ expectedCurrentVersionId: V2 });
    // Undo → restore previous with the CAS pinned to the restore we just made.
    restore.mockRejectedValueOnce(new historyProvider.ProjectHistoryRequestError(409, 'HISTORY_CONFLICT', 'moved'));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
    expect(restore.mock.calls[1]![1]).toBe(V2);
    expect(restore.mock.calls[1]![2]).toEqual({ expectedCurrentVersionId: restored.version.versionId });
    await screen.findByText(/Undo failed. Something changed meanwhile/u);
  });
});
