// @vitest-environment jsdom
// H3 — a page whose sidecar records `basedOn` shows the template chip in the
// viewer toolbar; the chip asks `/based-on` for the template's current state
// and the "components on this page" dock repeats the template line.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageBasedOnResponse } from '@open-design/contracts';
import type { ProjectFile } from '../../src/types';
import { DESIGN_TEMPLATE_PICK_INTENT_EVENT } from '../../src/runtime/design-template-intent';

vi.mock('../../src/collab/useWorkspaceContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/collab/useWorkspaceContext')>();
  return { ...actual, useWorkspaceContext: () => ({ context: null, loading: false }) };
});

import { FileViewer } from '../../src/components/FileViewer';

const PAGE_HTML = `<!doctype html><html><body data-od-template-page="app-create"><main data-od-id="main"></main></body></html>`;

const BASED_ON: PageBasedOnResponse = {
  file: 'cluster-create.html',
  basedOn: { version: 1, designSystemId: 'user:dce6', templateId: 'app-create', templatePage: 'preview/app-create.html', displayName: '创建命名空间', at: '2026-11-02T08:00:00.000Z' },
  template: { id: 'app-create', displayName: '创建命名空间', page: 'preview/app-create.html', kind: 'form', tags: [], source: 'inferred', previewUrl: '/api/design-systems/user%3Adce6/static/preview/app-create.html' },
  missingRegions: ['form-footer'],
  skeletonRegions: 6,
};

function pageFile(withBasedOn: boolean): ProjectFile {
  return {
    name: 'cluster-create.html', path: 'cluster-create.html', type: 'file', size: PAGE_HTML.length, mtime: 1, kind: 'html', mime: 'text/html',
    ...(withBasedOn
      ? { artifactManifest: { version: 1, kind: 'html', title: '创建集群', entry: 'cluster-create.html', renderer: 'html', exports: [], metadata: { basedOn: BASED_ON.basedOn } } as never }
      : {}),
  };
}

function installFetch(calls: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url.startsWith('/api/projects/project-1/raw/')) return new Response(PAGE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    if (url === '/api/projects/project-1/files/cluster-create.html/based-on') {
      return new Response(JSON.stringify(BASED_ON), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === '/api/projects/project-1/files/cluster-create.html/components') {
      return new Response(JSON.stringify({ file: 'cluster-create.html', designSystemId: 'user:dce6', libs: [], components: [], total: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('', { status: 404 });
  }));
}

beforeEach(() => { window.localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('FileViewer template chip', () => {
  it('shows the chip for a page based on a template, loads its current state, and asks the composer to switch', async () => {
    const calls: string[] = [];
    installFetch(calls);
    const intents: unknown[] = [];
    const onIntent = (event: Event) => intents.push((event as CustomEvent).detail);
    window.addEventListener(DESIGN_TEMPLATE_PICK_INTENT_EVENT, onIntent);
    try {
      render(<FileViewer projectId="project-1" projectKind="prototype" designSystemId="user:dce6" file={pageFile(true)} filesRefreshKey={0} />);
      const chip = await screen.findByTestId('template-chip');
      expect(chip.textContent).toContain('Template page: 创建命名空间');
      await waitFor(() => expect(calls).toContain('/api/projects/project-1/files/cluster-create.html/based-on'));
      await act(async () => { fireEvent.click(chip); });
      await waitFor(() => expect(screen.getByTestId('template-card-open').getAttribute('href')).toBe(BASED_ON.template!.previewUrl));
      expect(screen.getByTestId('template-card-drift').textContent).toContain('1 of the template');
      await act(async () => { fireEvent.click(screen.getByTestId('template-card-switch')); });
      expect(intents).toEqual([{ currentTemplateId: 'app-create' }]);

      // The components dock repeats the template line above the list.
      await act(async () => { fireEvent.click(screen.getByTestId('component-marks-toggle')); });
      await waitFor(() => expect(screen.getByTestId('page-components-based-on').textContent).toContain('创建命名空间'));
    } finally {
      window.removeEventListener(DESIGN_TEMPLATE_PICK_INTENT_EVENT, onIntent);
    }
  });

  it('shows no chip and asks nothing for a page without basedOn', async () => {
    const calls: string[] = [];
    installFetch(calls);
    render(<FileViewer projectId="project-1" projectKind="prototype" designSystemId="user:dce6" file={pageFile(false)} filesRefreshKey={0} />);
    await screen.findByTestId('component-marks-toggle');
    expect(screen.queryByTestId('template-chip')).toBeNull();
    expect(calls.some((url) => url.endsWith('/based-on'))).toBe(false);
  });
});
