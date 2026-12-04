// @vitest-environment jsdom

// 关闭其他 / 关闭右侧 / 关闭全部 on the workspace tab strip: a tab's context
// menu (right-click or the keyboard) and the strip's ⋯ button commit one new
// tab set, and the fixed tabs (Design Files, Flow) never close.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileWorkspace } from '../../src/components/FileWorkspace';
import { fetchProjectFileText } from '../../src/providers/registry';
import type { OpenTabsState, ProjectFile } from '../../src/types';

vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>(
    '../../src/providers/registry',
  );
  return {
    ...actual,
    fetchProjectFileText: vi.fn(),
    uploadProjectFiles: vi.fn(),
    writeProjectBase64File: vi.fn(),
    writeProjectTextFile: vi.fn(),
    fetchProjectFolders: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('../../src/components/workspace/TerminalViewer', () => ({
  TerminalViewer: ({ terminalId }: { terminalId: string }) => <div data-testid="terminal-viewer">{terminalId}</div>,
}));

vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: () => null,
  MainMenu: Object.assign(() => null, { Item: () => null, DefaultItems: {}, Separator: () => null }),
  convertToExcalidrawElements: vi.fn((elements: unknown[]) => elements),
  exportToBlob: vi.fn(async () => new Blob([''], { type: 'image/png' })),
}));

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
    unobserve() {}
  };
});
beforeEach(() => {
  vi.mocked(fetchProjectFileText).mockResolvedValue('');
});
afterEach(() => cleanup());

function image(name: string): ProjectFile {
  return { name, path: name, type: 'file', size: 10, mtime: 1710000000, kind: 'image', mime: 'image/png' };
}

const files = ['a.png', 'b.png', 'c.png', 'd.png'].map(image);

function mount(tabsState: OpenTabsState) {
  const onTabsStateChange = vi.fn();
  render(
    <FileWorkspace
      projectId="project-1"
      projectKind="prototype"
      files={files}
      liveArtifacts={[]}
      onRefreshFiles={vi.fn()}
      isDeck={false}
      tabsState={tabsState}
      onTabsStateChange={onTabsStateChange}
    />,
  );
  return onTabsStateChange;
}

function tab(label: string): HTMLElement {
  return screen.getAllByRole('tab').find((el) => el.textContent?.includes(label))!;
}

describe('bulk tab close actions', () => {
  it('关闭其他 from a tab context menu keeps only that tab and focuses it', async () => {
    const onTabsStateChange = mount({ tabs: ['a.png', 'b.png', 'c.png', 'd.png'], active: 'a.png' });
    fireEvent.contextMenu(tab('c.png'), { clientX: 40, clientY: 30 });
    fireEvent.click(await screen.findByTestId('workspace-tab-close-others'));
    await waitFor(() => expect(onTabsStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabs: ['c.png'], active: 'c.png' }),
    ));
  });

  it('关闭右侧 opens from the keyboard (Shift+F10) and keeps the active tab', async () => {
    const onTabsStateChange = mount({ tabs: ['a.png', 'b.png', 'c.png', 'd.png'], active: 'a.png' });
    fireEvent.keyDown(tab('b.png'), { key: 'F10', shiftKey: true });
    const right = await screen.findByTestId('workspace-tab-close-right');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('workspace-tab-close-others')));
    fireEvent.click(right);
    await waitFor(() => expect(onTabsStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabs: ['a.png', 'b.png'], active: 'a.png' }),
    ));
  });

  it('关闭全部 from the strip ⋯ button closes every file tab', async () => {
    const onTabsStateChange = mount({ tabs: ['a.png', 'b.png', 'c.png'], active: 'b.png' });
    fireEvent.click(screen.getByTestId('workspace-tab-actions'));
    fireEvent.click(await screen.findByTestId('workspace-tab-close-all'));
    await waitFor(() => expect(onTabsStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabs: [], active: null }),
    ));
    expect(screen.getByTestId('design-files-tab')).toBeTruthy();
  });

  it('offers only actions that would close something', async () => {
    mount({ tabs: ['a.png', 'b.png'], active: 'a.png' });
    fireEvent.contextMenu(tab('b.png'), { clientX: 10, clientY: 10 });
    expect((await screen.findByTestId('workspace-tab-close-right') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('workspace-tab-close-others') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(screen.getByTestId('workspace-tab-close-menu'), { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(tab('b.png')));
  });
});
