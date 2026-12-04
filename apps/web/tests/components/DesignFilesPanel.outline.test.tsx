// @vitest-environment jsdom

// Design Files → 大纲: files by purpose with the panel's own rows, curation
// actions sent as outline ops, archive / attachments / system sections, search,
// and a read-only viewer that sees the outline without the actions.

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProjectOutline, type OutlineEntry, type OutlineOp, type ProjectOutlineResponse } from '@open-design/contracts';

import { DesignFilesPanel } from '../../src/components/DesignFilesPanel';
import type { ProjectOutlineState } from '../../src/providers/project-outline';
import type { ProjectFile, ProjectFileKind } from '../../src/types';

function file(name: string, kind: ProjectFileKind): ProjectFile {
  return { name, path: name, type: 'file', kind, size: 1024, mtime: 1700000000000, mime: 'text/plain' };
}

const FILES = [
  file('docs/requirements.md', 'text'),
  file('login.html', 'html'),
  file('list.html', 'html'),
  file('list.variants/empty.html', 'html'),
  file('old.html', 'html'),
  file('image.png', 'image'),
  file('notes.md', 'text'),
  file('AGENTS.md', 'text'),
];

function served(entries: Map<string, OutlineEntry>, writable = true): ProjectOutlineResponse {
  const { items, sections } = buildProjectOutline(FILES, entries, { pageLinks: new Map([['login.html', 'stale']]), annotations: new Map([['login.html', { open: 1, sent: 0, needsReview: 1, failed: 1, resolved: 4, verified: 2 }]]) });
  return { schema: 1, items, sections, requirements: { status: 'confirmed', current: 3, pending: null }, writable };
}

const entry = (path: string, patch: Partial<OutlineEntry>): OutlineEntry => ({ path, pinned: false, archived: false, rank: null, title: null, group: null, note: null, feature: null, ...patch });

function outlineState(entries = new Map<string, OutlineEntry>([['old.html', entry('old.html', { archived: true })]]), writable = true) {
  const apply = vi.fn(async (_ops: OutlineOp[]) => served(entries, writable));
  const state: ProjectOutlineState = { outline: served(entries, writable), status: 'ready', archived: new Set(['old.html']), apply, retry: vi.fn(), error: null };
  return { state, apply };
}

function renderPanel(overrides: Partial<ComponentProps<typeof DesignFilesPanel>> = {}) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  const props: ComponentProps<typeof DesignFilesPanel> = {
    projectId: 'outline-project', projectKind: 'prototype', files: FILES, liveArtifacts: [],
    onRefreshFiles: vi.fn(), onOpenFile: vi.fn(), onOpenLiveArtifact: vi.fn(), onRenameFile: vi.fn(), onDeleteFile: vi.fn(),
    onDeleteFiles: vi.fn(), onUpload: vi.fn(), onUploadFiles: vi.fn(), onPaste: vi.fn(), onNewSketch: vi.fn(),
    ...overrides,
  };
  return { ...render(<DesignFilesPanel {...props} />), props };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Design Files outline', () => {
  it('is the default view when an outline is provided, grouped by purpose', () => {
    const { state } = outlineState();
    renderPanel({ outline: state });
    expect(screen.getByTestId('design-files-view-outline')).toHaveAttribute('aria-pressed', 'true');
    const pages = screen.getByTestId('outline-section-pages');
    expect(within(pages).getByTestId('outline-item-list.html')).toBeTruthy();
    expect(within(pages).getByTestId('outline-item-login.html')).toBeTruthy();
    // Variants are children of their page (folded), never prototypes of their own.
    expect(within(pages).queryByTestId('design-file-row-list.variants/empty.html')).toBeNull();
    fireEvent.click(screen.getByTestId('outline-children-list.html'));
    expect(within(pages).getByTestId('design-file-row-list.variants/empty.html')).toBeTruthy();
    // Status chips from the derived facts.
    expect(screen.getByTestId('outline-stale-login.html')).toBeTruthy();
    expect(screen.getByTestId('outline-annotations-login.html').textContent).toContain('2');
    expect(screen.getByTestId('outline-needs-review-login.html').textContent).toContain('1');
    expect(screen.getByTestId('outline-requirements-status').textContent).toContain('3');
    // Archive and attachments start folded; system files are behind the toggle.
    expect(screen.queryByTestId('design-file-row-old.html')).toBeNull();
    expect(screen.queryByTestId('design-file-row-image.png')).toBeNull();
    expect(screen.queryByTestId('outline-section-system')).toBeNull();
    fireEvent.click(screen.getByTestId('outline-toggle-system'));
    expect(within(screen.getByTestId('outline-section-system')).getByTestId('design-file-row-AGENTS.md')).toBeTruthy();
    expect(within(screen.getByTestId('outline-section-documents')).getByTestId('design-file-row-notes.md')).toBeTruthy();
  });

  it('without an outline prop the panel keeps the file tree default', () => {
    renderPanel();
    expect(screen.queryByTestId('design-files-view-outline')).toBeNull();
    expect(screen.getByTestId('project-file-tree')).toBeTruthy();
  });

  it('sends pin and archive ops; buttons are never disabled while saving', async () => {
    const { state, apply } = outlineState();
    renderPanel({ outline: state });
    fireEvent.click(screen.getByTestId('outline-pin-login.html'));
    expect(screen.getByTestId('outline-archive-list.html')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('outline-archive-list.html'));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(apply.mock.calls.map((c) => c[0])).toEqual([[{ op: 'pin', path: 'login.html', value: true }], [{ op: 'archive', path: 'list.html', value: true }]]);
  });

  it('reorders with the buttons and Alt+arrows, keeping focus on the moved row', async () => {
    const { state, apply } = outlineState();
    renderPanel({ outline: state });
    // list.html is first (path order): it cannot go up; login.html cannot go down.
    expect(screen.getByTestId('outline-up-list.html')).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId('outline-item-login.html'), { key: 'ArrowDown', altKey: true });
    expect(apply).not.toHaveBeenCalled();
    screen.getByTestId('outline-down-list.html').focus();
    fireEvent.click(screen.getByTestId('outline-down-list.html'));
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith([{ op: 'reorder', section: 'pages', paths: ['login.html', 'list.html'] }]));
    // Focus stays with the moved row (its down control is now at the end, so the row itself).
    expect(document.activeElement?.getAttribute('data-testid')).toMatch(/list\.html$/);
  });

  it('refuses to move a file above a pinned one, with a hint', () => {
    const { state, apply } = outlineState(new Map([['list.html', entry('list.html', { pinned: true })], ['old.html', entry('old.html', { archived: true })]]));
    renderPanel({ outline: state });
    const up = screen.getByTestId('outline-up-login.html');
    expect(up).toBeDisabled();
    expect(up.getAttribute('title')).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId('outline-item-login.html'), { key: 'ArrowUp', altKey: true });
    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByTestId('outline-save-failed')).toBeTruthy();
  });

  it('shows loading and a retryable failure distinct from read-only access', () => {
    const { state } = outlineState();
    const retry = vi.fn();
    const { rerender, props } = renderPanel({ outline: { ...state, outline: null, status: 'loading', retry } });
    expect(screen.getByTestId('outline-loading')).toBeTruthy();
    rerender(<DesignFilesPanel {...props} outline={{ ...state, outline: null, status: 'error', retry }} />);
    fireEvent.click(screen.getByTestId('outline-retry'));
    expect(retry).toHaveBeenCalled();
    expect(screen.queryByTestId('outline-pin-login.html')).toBeNull();
  });

  it('a teammate line (outline null) is grouped by purpose, read-only, with a note', () => {
    renderPanel({ outline: null });
    expect(screen.getByTestId('design-files-view-outline')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('outline-line-view')).toBeTruthy();
    expect(screen.getByTestId('outline-item-login.html')).toBeTruthy();
    expect(screen.queryByTestId('outline-pin-login.html')).toBeNull();
  });

  it('archiving a page takes its variants into the archive', () => {
    const { state } = outlineState(new Map([['list.html', entry('list.html', { archived: true })]]));
    renderPanel({ outline: state });
    const archive = screen.getByTestId('outline-section-archive');
    fireEvent.click(within(archive).getByRole('button', { expanded: false }));
    expect(within(archive).getByTestId('outline-item-list.html')).toBeTruthy();
    expect(within(screen.getByTestId('outline-section-pages')).queryByTestId('outline-item-list.variants/empty.html')).toBeNull();
  });

  it('unarchives from the archive section', async () => {
    const { state, apply } = outlineState();
    renderPanel({ outline: state });
    fireEvent.click(within(screen.getByTestId('outline-section-archive')).getByRole('button', { expanded: false }));
    fireEvent.click(screen.getByTestId('outline-archive-old.html'));
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith([{ op: 'archive', path: 'old.html', value: false }]));
  });

  it('search filters across sections and opens folded ones', () => {
    const { state } = outlineState();
    renderPanel({ outline: state });
    fireEvent.change(screen.getByTestId('outline-search'), { target: { value: 'old' } });
    expect(screen.getByTestId('design-file-row-old.html')).toBeTruthy();
    expect(screen.queryByTestId('design-file-row-login.html')).toBeNull();
    fireEvent.change(screen.getByTestId('outline-search'), { target: { value: 'zzz' } });
    expect(screen.getByTestId('outline-empty')).toBeTruthy();
  });

  it('a read-only viewer sees the outline without curation actions', () => {
    const { state } = outlineState();
    renderPanel({ outline: state, viewerOnly: true });
    expect(screen.getByTestId('outline-item-login.html')).toBeTruthy();
    expect(screen.queryByTestId('outline-pin-login.html')).toBeNull();
    expect(screen.queryByTestId('outline-down-list.html')).toBeNull();
    expect(screen.getByTestId('outline-reveal-login.html')).toBeTruthy();
  });

  it('"show in files" switches to the tree', () => {
    const { state } = outlineState();
    renderPanel({ outline: state });
    fireEvent.click(screen.getByTestId('outline-reveal-login.html'));
    expect(screen.getByTestId('design-files-view-tree')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('project-file-tree')).toBeTruthy();
  });
});
