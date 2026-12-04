// @vitest-environment jsdom
// H4 requirement spec in the viewer: opening `docs/project.spec.html` with a
// `docs/project.spec.json` beside it shows the section panel fed by the
// read-only `/spec` + `/spec/outdated` routes (slice A), the toolbar wears the
// outdated count, a row click posts `od:spec-locate` to the document, and an
// element click opens the page beside it with the element hand-off recorded.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectFile } from '../../src/types';
import { SPEC_LOCATE_MESSAGE, SPEC_PINS_SCRIPT_ATTR } from '../../src/runtime/spec-pins-bridge';
import { _resetProjectSpecIntentsForTests, consumeElementHighlight } from '../../src/runtime/project-spec';
import { buildFixtureReport, buildFixtureSpec, ORDER_PAGE } from '../fixtures/project-spec';

vi.mock('../../src/collab/useWorkspaceContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/collab/useWorkspaceContext')>();
  return { ...actual, useWorkspaceContext: () => ({ context: null, loading: false }) };
});

import { FileViewer } from '../../src/components/FileViewer';

const DOC_HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body>
  <article data-od-spec-screen="screen.order-list">
    <section data-od-spec-section="screen.order-list.fields" data-od-spec-fingerprint="x">fields</section>
    <figure class="snap" data-od-snapshot="order-list-drawer" data-src="../pages/order-list.html" data-state="drawer-open" data-viewport="1440x900"></figure>
  </article></body></html>`;

function docFile(): ProjectFile {
  return { name: 'docs/project.spec.html', path: 'docs/project.spec.html', type: 'file', size: DOC_HTML.length, mtime: 1, kind: 'html', mime: 'text/html' };
}

function installFetch(calls: string[]) {
  const spec = buildFixtureSpec();
  const report = buildFixtureReport(spec);
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url.startsWith('/api/projects/project-1/raw/')) return new Response(DOC_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    if (url === '/api/projects/project-1/spec') return new Response(JSON.stringify(spec), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url === '/api/projects/project-1/spec/outdated') return new Response(JSON.stringify(report), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('', { status: 404 });
  }));
}

beforeEach(() => { window.localStorage.clear(); _resetProjectSpecIntentsForTests(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('FileViewer requirement-spec panel', () => {
  it('shows the section tree with outdated marks from the read-only routes and wears the count on the toolbar', async () => {
    const calls: string[] = [];
    installFetch(calls);
    render(<FileViewer projectId="project-1" projectKind="prototype" file={docFile()} filesRefreshKey={0} projectSpecAvailable />);

    const panel = await screen.findByTestId('spec-sections-panel');
    expect(panel).toBeTruthy();
    await waitFor(() => expect(calls).toContain('/api/projects/project-1/spec/outdated'));
    await waitFor(() => expect(screen.getByTestId('spec-panel-summary').textContent).toContain('3 sections outdated'));
    const rows = screen.getAllByTestId('spec-section-row');
    const fields = rows.find((row) => row.getAttribute('data-section-id') === 'screen.order-list.fields')!;
    expect(fields.getAttribute('data-status')).toBe('outdated');
    expect(fields.querySelector('[data-testid="spec-section-badge"]')!.getAttribute('data-status')).toBe('outdated');
    expect((fields.querySelector('input') as HTMLInputElement).checked).toBe(true);
    const toggle = screen.getByTestId('spec-panel-toggle');
    expect(toggle.getAttribute('data-outdated')).toBe('3');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    // The pin bridge is on the srcDoc transport the document is forced onto.
    await waitFor(() => {
      const frame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
      expect(frame.getAttribute('srcDoc') ?? '').toContain(SPEC_PINS_SCRIPT_ATTR);
    });
    await act(async () => { fireEvent.click(toggle); });
    expect(screen.queryByTestId('spec-sections-panel')).toBeNull();
  });

  it('does not show the panel for a plain document without a spec.json', async () => {
    const calls: string[] = [];
    installFetch(calls);
    render(<FileViewer projectId="project-1" projectKind="prototype" file={docFile()} filesRefreshKey={0} />);
    await screen.findByTestId('artifact-preview-frame');
    expect(screen.queryByTestId('spec-sections-panel')).toBeNull();
    expect(screen.queryByTestId('spec-panel-toggle')).toBeNull();
    expect(calls).not.toContain('/api/projects/project-1/spec');
  });

  it('posts od:spec-locate to the document on a row click and hands an element off to the page viewer', async () => {
    const calls: string[] = [];
    installFetch(calls);
    const onOpenPrototypeState = vi.fn();
    render(<FileViewer projectId="project-1" projectKind="prototype" file={docFile()} filesRefreshKey={0} projectSpecAvailable onOpenPrototypeState={onOpenPrototypeState} />);
    await waitFor(() => expect(screen.getByTestId('spec-panel-summary').textContent).toContain('outdated'));
    const frame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
    const posted: unknown[] = [];
    const win = frame.contentWindow!;
    const original = win.postMessage.bind(win);
    win.postMessage = ((message: unknown, ...rest: unknown[]) => { posted.push(message); return (original as (...a: unknown[]) => void)(message, ...rest); }) as typeof win.postMessage;

    const rows = screen.getAllByTestId('spec-section-row');
    const rules = rows.find((row) => row.getAttribute('data-section-id') === 'screen.order-list.rules')!;
    await act(async () => { fireEvent.click(rules.querySelector('[data-testid="spec-section-locate"]')!); });
    await waitFor(() => expect(posted).toContainEqual({ type: SPEC_LOCATE_MESSAGE, sectionId: 'screen.order-list.rules', screenId: 'screen.order-list' }));

    const annotations = rows.find((row) => row.getAttribute('data-section-id') === 'screen.order-list.annotations')!;
    fireEvent.click(annotations.querySelector('[data-testid="spec-section-elements-toggle"]')!);
    fireEvent.click(annotations.querySelectorAll('[data-testid="spec-element"]')[0]!);
    expect(onOpenPrototypeState).toHaveBeenCalledTimes(1);
    expect(onOpenPrototypeState.mock.calls[0]![0]).toMatchObject({ file: ORDER_PAGE, state: null, viewport: { width: 1440, height: 900 } });
    expect(consumeElementHighlight('project-1', ORDER_PAGE)).toEqual({
      odId: 'status-filter',
      pins: [
        { n: 1, elementId: 'status-filter', label: '状态筛选', lost: false },
        { n: 2, elementId: 'approve-note-input', label: '审批意见', lost: false },
      ],
    });
  });
});
