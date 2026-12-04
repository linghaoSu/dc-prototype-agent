// @vitest-environment jsdom
// H2 component annotations in the viewer: the toolbar toggle turns the badge
// layer on (persisted per project), forces the srcDoc transport so the badge
// bridge is present, asks the daemon which components the page uses, shows
// them in the "components on this page" dock, and comments made inside a
// component carry a chip.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageComponentsResponse, PreviewComment } from '@open-design/contracts';
import type { ProjectFile } from '../../src/types';
import type { Dict } from '../../src/i18n/types';
import { en } from '../../src/i18n/locales/en';
import { componentMarksStorageKey } from '../../src/runtime/design-components';
import { COMPONENT_MARKS_SCRIPT_ATTR } from '../../src/runtime/component-marks-bridge';

vi.mock('../../src/collab/useWorkspaceContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/collab/useWorkspaceContext')>();
  return { ...actual, useWorkspaceContext: () => ({ context: null, loading: false }) };
});

import { CommentSidePanel, FileViewer } from '../../src/components/FileViewer';

const PAGE_HTML = `<!doctype html><html><body>
  <main data-od-id="page">
    <button class="btn" data-od-id="create" data-od-component="core/button">创建集群</button>
    <span class="tag" data-od-id="state" data-od-component="core/tag">Running</span>
  </main></body></html>`;

const PAGE_COMPONENTS: PageComponentsResponse = {
  file: 'clusters.html',
  designSystemId: 'user:dce6',
  libs: [{ id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000' }],
  components: [
    { ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button', count: 1, elements: [{ odId: 'create', selector: 'body > main:nth-child(1) > button:nth-child(1)' }], known: true, previewUrl: '/api/design-systems/user%3Adce6/static/preview/components/core/button.html' },
    { ref: 'core/tag', lib: 'core', name: 'tag', displayName: '标签', libDisplayName: 'dao-style', tag: 'dao-tag', count: 1, elements: [{ odId: 'state', selector: 'body > main:nth-child(1) > span:nth-child(2)' }], known: true },
  ],
  total: 2,
};

function pageFile(): ProjectFile {
  return { name: 'clusters.html', path: 'clusters.html', type: 'file', size: PAGE_HTML.length, mtime: 1, kind: 'html', mime: 'text/html' };
}

function installFetch(componentsCalls: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    if (url.startsWith('/api/projects/project-1/raw/')) return new Response(PAGE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    if (url === '/api/projects/project-1/files/clusters.html/components') {
      componentsCalls.push(url);
      return new Response(JSON.stringify(PAGE_COMPONENTS), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('', { status: 404 });
  }));
}

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('FileViewer component-annotation layer', () => {
  it('toggles the layer from the toolbar, persists it, loads the page inventory and shows the dock', async () => {
    const componentsCalls: string[] = [];
    installFetch(componentsCalls);
    render(<FileViewer projectId="project-1" projectKind="prototype" file={pageFile()} filesRefreshKey={0} />);

    const toggle = await screen.findByTestId('component-marks-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('page-components-dock')).toBeNull();

    await act(async () => { fireEvent.click(toggle); });
    expect(screen.getByTestId('component-marks-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(window.localStorage.getItem(componentMarksStorageKey('project-1'))).toBe('1');

    await waitFor(() => expect(componentsCalls.length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getByTestId('page-components-total').textContent).toBe('2 component instances'));
    const rows = screen.getAllByTestId('page-components-row');
    expect(rows.map((row) => row.getAttribute('data-ref'))).toEqual(['core/button', 'core/tag']);
    expect(rows[0]!.textContent).toContain('按钮');

    // The badge bridge only exists on the srcDoc transport, so the layer forces it.
    await waitFor(() => {
      const frame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
      expect(frame.getAttribute('srcDoc') ?? '').toContain(COMPONENT_MARKS_SCRIPT_ATTR);
    });

    await act(async () => { fireEvent.click(screen.getByTestId('component-marks-toggle')); });
    expect(window.localStorage.getItem(componentMarksStorageKey('project-1'))).toBeNull();
    expect(screen.queryByTestId('page-components-dock')).toBeNull();
  });

  it('restores a saved layer preference for the project', async () => {
    const componentsCalls: string[] = [];
    installFetch(componentsCalls);
    window.localStorage.setItem(componentMarksStorageKey('project-1'), '1');
    render(<FileViewer projectId="project-1" projectKind="prototype" file={pageFile()} filesRefreshKey={0} />);
    const toggle = await screen.findByTestId('component-marks-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(componentsCalls.length).toBeGreaterThan(0));
  });

  it('shows a "library · component" chip on comments anchored inside a component', () => {
    const t = (key: keyof Dict, vars?: Record<string, string | number>) => {
      let value = en[key] ?? key;
      for (const [name, v] of Object.entries(vars ?? {})) value = value.replace(`{${name}}`, String(v));
      return value;
    };
    const comment: PreviewComment = {
      id: 'c1', projectId: 'project-1', conversationId: 'conv-1', filePath: 'clusters.html',
      elementId: 'create', selector: '[data-od-id="create"]', label: 'button.btn', text: '创建集群',
      htmlHint: '<button>', position: { x: 1, y: 2, width: 72, height: 30 },
      note: '主按钮颜色再深一点', status: 'open', createdAt: 1, updatedAt: 1,
      component: { lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style' },
    };
    render(
      <CommentSidePanel
        comments={[comment, { ...comment, id: 'c2', elementId: 'plain', note: 'no component', component: undefined }]}
        selectedIds={new Set()}
        activeCommentId={null}
        collapsed={false}
        onCollapsedChange={() => {}}
        onToggleSelect={() => {}}
        onSelectAll={() => {}}
        onClearSelection={() => {}}
        onReply={() => {}}
        onSendSelected={() => {}}
        sending={false}
        t={t as never}
      />,
    );
    const chips = screen.getAllByTestId('comment-component-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toBe('dao-style · 按钮');
    expect(chips[0]!.getAttribute('title')).toBe('Component: dao-style · 按钮');
  });
});
