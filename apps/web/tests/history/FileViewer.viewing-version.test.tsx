// @vitest-environment jsdom
// F13e §5 — `viewingVersionId` makes the live FileViewer read-only: the
// mark/edit/comment toolbar is not rendered, an open Manual Edit session is
// closed when the pin lands, and no save reaches the daemon.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FileViewer } from '../../src/components/FileViewer';
import type { ProjectFile } from '../../src/types';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function htmlFile(): ProjectFile {
  return { name: 'preview.html', path: 'preview.html', type: 'file', size: 1024, mtime: 1710000000, mime: 'text/html', kind: 'html' };
}

const V = 'a'.repeat(40);
const SOURCE = '<!doctype html><html><body><main data-od-id="hero">Hero</main></body></html>';

describe('FileViewer while a version is pinned (W5 wiring)', () => {
  it('hides the interactive toolbar and closes an open Manual Edit session when the pin lands', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(SOURCE, { status: 200, headers: { 'Content-Type': 'text/html' } })));
    const { rerender } = render(<FileViewer projectId="p1" projectKind="prototype" file={htmlFile()} liveHtml={SOURCE} />);
    await waitFor(() => expect(screen.getByTestId('manual-edit-mode-toggle')).toBeTruthy());
    fireEvent.click(screen.getByTestId('manual-edit-mode-toggle'));
    await waitFor(() => expect(screen.getByTestId('manual-edit-mode-toggle').getAttribute('aria-pressed')).toBe('true'));
    rerender(<FileViewer projectId="p1" projectKind="prototype" file={htmlFile()} liveHtml={SOURCE} viewingVersionId={V} />);
    await waitFor(() => expect(screen.queryByTestId('manual-edit-mode-toggle')).toBeNull());
    expect(screen.queryByTestId('board-mode-toggle')).toBeNull();
    expect(screen.queryByTestId('draw-overlay-toggle')).toBeNull();
    expect(screen.queryByTestId('comment-panel-toggle')).toBeNull();
    expect(document.querySelector('.manual-edit-right')).toBeNull();
    // Unpin → the tools come back.
    rerender(<FileViewer projectId="p1" projectKind="prototype" file={htmlFile()} liveHtml={SOURCE} viewingVersionId={null} />);
    await waitFor(() => expect(screen.getByTestId('manual-edit-mode-toggle')).toBeTruthy());
    expect(screen.getByTestId('manual-edit-mode-toggle').getAttribute('aria-pressed')).toBe('false');
  });
});
