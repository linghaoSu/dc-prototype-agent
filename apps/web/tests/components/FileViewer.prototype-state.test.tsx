// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePrototypeStateReference } from '@open-design/contracts';
import { FileViewer } from '../../src/components/FileViewer';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';
import { resetSharedCancellableGet } from '../../src/lib/shared-cancellable-get';
import { resetHtmlSourceSnapshotCache } from '../../src/components/html-source-snapshot-cache';
import { setMemorySubject } from '../helpers/memory-auth-session';
import type { ProjectFile } from '../../src/types';
import { emptyManualEditStyles, type ManualEditTarget } from '../../src/edit-mode/types';

const file: ProjectFile = { name: 'page.html', path: 'page.html', type: 'file', size: 120, mtime: 1, kind: 'html', mime: 'text/html', artifactManifest: { version: 1, kind: 'html', title: 'Page', entry: 'page.html', renderer: 'html', exports: ['html'] } };
const source = '<!doctype html><html><body><h1>Page</h1></body></html>';
const ref = (state: string | null) => normalizePrototypeStateReference({ file: file.name, state, viewport: { width: 1280, height: 800 } });
const json = (value: unknown) => Response.json(value);
function stubDaemon() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/text-preview/')) return json({ text: source, truncated: false, poweredPreview: { required: false } });
    if (url.includes('/raw/page.html')) return new Response(source);
    if (url.includes('/preview-url')) return json({ url: '/api/projects/p/preview/opaque-scope/page.html', file: file.name, expiresAt: Date.now() + 3_600_000 });
    if (url.split('?')[0]?.endsWith('/files')) return json({ files: [file] });
    return json({ versions: [], deployments: [] });
  }));
}
function viewer(state: string | null, extra: Record<string, unknown> = {}) { return <I18nProvider initial="en"><FileViewer projectId="p" projectKind="prototype" file={file} prototypeStateReference={ref(state)} {...extra} /></I18nProvider>; }
beforeEach(async () => { window.history.replaceState(null, '', '/'); authSessionStore.reset(); resetSharedCancellableGet(); resetHtmlSourceSnapshotCache(); await setMemorySubject(); stubDaemon(); });
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); authSessionStore.reset(); resetSharedCancellableGet(); resetHtmlSourceSnapshotCache(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const layerSource = '<!doctype html><html><body><main><h1>Page</h1></main></body></html>';
const rootLayer: ManualEditTarget = { id: 'path-0', parentId: null, kind: 'container', label: 'Main', tagName: 'main', className: '', text: 'Page', rect: { x: 0, y: 0, width: 960, height: 640 }, fields: {}, attributes: {}, styles: emptyManualEditStyles(), isLayoutContainer: false, outerHtml: '' };
const headingLayer: ManualEditTarget = { ...rootLayer, id: 'path-0-0', parentId: rootLayer.id, kind: 'text', label: 'Page', tagName: 'h1', fields: { text: 'Page' } };
async function enterLayers(writeResponse: (init: RequestInit) => Response = () => json({ file })) {
  const writes: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.split('?')[0]?.endsWith('/files') && init?.method === 'POST') { writes.push(init.body); return writeResponse(init); }
    if (url.includes('/text-preview/')) return json({ text: layerSource, truncated: false, poweredPreview: { required: false } });
    if (url.includes('/raw/page.html')) return new Response(layerSource);
    if (url.includes('/preview-url')) return json({ url: '/api/projects/p/preview/opaque-scope/page.html', file: file.name, expiresAt: Date.now() + 3_600_000 });
    if (url.split('?')[0]?.endsWith('/files')) return json({ files: [file] });
    return json({ versions: [], deployments: [] });
  }));
  const view = render(viewer('drawer'));
  const frame = await screen.findByTestId('artifact-preview-frame') as HTMLIFrameElement;
  await waitFor(() => expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer'));
  const post = (data: unknown) => act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })));
  post({ type: 'od:url-selection-bridge-ready', href: frame.src, editBridge: true });
  fireEvent.click(screen.getByTestId('manual-edit-mode-toggle'));
  post({ type: 'od-edit-targets', targets: [rootLayer, headingLayer] });
  fireEvent.click(await screen.findByRole('treeitem', { name: 'Page' }));
  await waitFor(() => expect(screen.getByRole('treeitem', { name: 'Page' })).toHaveAttribute('aria-selected', 'true'));
  return { ...view, frame, post, writes };
}

describe('Flow prototype state preview', () => {
  it('refreshes the named URL after a saved layer state while retaining its state, viewport and editor', async () => {
    const { frame, writes } = await enterLayers();
    const before = new URL(frame.src);
    fireEvent.click(within(screen.getByRole('treeitem', { name: 'Page' })).getByRole('button', { name: 'Hide layer' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(JSON.parse(String(writes[0])).content).toContain('data-od-layer-hidden="true"');
    await waitFor(() => expect(new URL(frame.src).searchParams.get('odEditStandby')).toBe('1'));
    expect(screen.getByTestId('artifact-preview-frame')).toBe(frame);
    expect(new URL(frame.src).pathname).toBe(before.pathname);
    expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer');
    expect(screen.getByTestId('prototype-state-viewport').textContent).toContain('1280 × 800');
    expect(screen.getByTestId('manual-edit-mode-toggle')).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelector('iframe[data-od-render-mode="srcdoc"]')).toBeNull();
  });

  it.each([403, 409])('keeps the named URL and layer selection when a layer save returns %s', async status => {
    const { frame, writes } = await enterLayers(() => Response.json({ error: { code: 'REFUSED', message: 'Layer save refused' } }, { status }));
    const before = frame.src;
    fireEvent.click(within(screen.getByRole('treeitem', { name: 'Page' })).getByRole('button', { name: 'Hide layer' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    await waitFor(() => expect(document.body.textContent).toContain('Layer save refused'));
    expect(frame.src).toBe(before);
    expect(screen.getByRole('treeitem', { name: 'Page' })).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps the named URL and unsaved inspector draft when hiding would discard it', async () => {
    const { frame, writes } = await enterLayers();
    const textarea = await waitFor(() => {
      const input = document.querySelector('.manual-edit-content-inspector textarea');
      if (!input) throw new Error('Text content field pending');
      return input;
    });
    fireEvent.change(textarea, { target: { value: 'My unsaved heading' } });
    const before = frame.src;
    fireEvent.click(within(screen.getByRole('treeitem', { name: 'Page' })).getByRole('button', { name: 'Hide layer' }));
    await waitFor(() => expect(document.body.textContent).toContain('Save or cancel your changes before selecting another layer.'));
    expect(frame.src).toBe(before);
    expect(textarea).toHaveValue('My unsaved heading');
    expect(writes).toEqual([]);
  });

  it('selects source Layers and keeps unsaved inspector content when parent selection would discard it', async () => {
    const { writes } = await enterLayers();
    const textarea = await waitFor(() => { const input = document.querySelector('.manual-edit-content-inspector textarea'); if (!input) throw new Error('Text content field pending'); return input; });
    fireEvent.change(textarea, { target: { value: 'My unsaved heading' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select parent' }));
    await waitFor(() => expect(document.body.textContent).toContain('Save or cancel your changes before selecting another layer.'));
    expect(screen.getByRole('treeitem', { name: 'Page' })).toHaveAttribute('aria-selected', 'true');
    expect(textarea).toHaveValue('My unsaved heading'); expect(writes).toEqual([]);
  });

  it('keeps a failed inline source commit selected before a layer switch', async () => {
    const { frame, post, writes } = await enterLayers(() => Response.json({ error: { code: 'FORBIDDEN', message: 'Source save refused' } }, { status: 403 }));
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage');
    post({ type: 'od-edit-text-session', id: headingLayer.id, active: true });
    fireEvent.click(screen.getByRole('button', { name: 'Select parent' }));
    await waitFor(() => expect(messages.mock.calls.some(([message]) => message.type === 'od-edit-text-finish' && message.commit)).toBe(true));
    post({ type: 'od-edit-text-commit', id: headingLayer.id, value: 'My inline heading' });
    post({ type: 'od-edit-text-session', id: headingLayer.id, active: false });
    await waitFor(() => expect(writes).toHaveLength(1));
    await waitFor(() => expect(document.body.textContent).toContain('Source save refused'));
    expect(screen.getByRole('treeitem', { name: 'Page' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('treeitem', { name: 'Main' })).toHaveAttribute('aria-selected', 'false');
  });

  it.each(['inactive', 'readonly', 'account'] as const)('does not switch a layer when %s authority changes during inline settlement', async boundary => {
    const { frame, post, rerender, writes } = await enterLayers();
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage');
    post({ type: 'od-edit-text-session', id: headingLayer.id, active: true });
    fireEvent.click(screen.getByRole('button', { name: 'Select parent' }));
    await waitFor(() => expect(messages.mock.calls.some(([message]) => message.type === 'od-edit-text-finish')).toBe(true));
    if (boundary === 'account') {
      authSessionStore.setFetcher(async () => ({ kind: 'ok', me: { mode: 'multi-user', principal: { kind: 'user', hubUserId: 'B', via: 'cookie', user: { id: 'B', email: 'b@example.test' } }, isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login' } }));
      await act(async () => { await refreshAuthSession(); });
    } else rerender(viewer('drawer', boundary === 'inactive' ? { workspaceActive: false } : { viewerOnly: true }));
    post({ type: 'od-edit-text-session', id: headingLayer.id, active: false });
    await act(async () => { await Promise.resolve(); });
    expect(messages.mock.calls.some(([message]) => message.type === 'od-edit-selected-target' && message.id === rootLayer.id)).toBe(false);
    expect(writes).toEqual([]);
  });

  it('requires current URL capability readiness and keeps readonly viewers gated', async () => {
    const view = render(viewer('drawer'));
    const frame = await screen.findByTestId('artifact-preview-frame') as HTMLIFrameElement;
    await waitFor(() => expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer'));
    const ready = { type: 'od:url-selection-bridge-ready', href: frame.src, editBridge: true };
    act(() => window.dispatchEvent(new MessageEvent('message', { source: window, data: ready })));
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { ...ready, href: frame.src.replace('drawer', 'other') } })));
    expect((screen.getByTestId('manual-edit-mode-toggle') as HTMLButtonElement).disabled).toBe(true);
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: ready })));
    await waitFor(() => expect((screen.getByTestId('manual-edit-mode-toggle') as HTMLButtonElement).disabled).toBe(false));
    view.rerender(viewer('drawer', { manualEditEntryAllowed: false }));
    expect((screen.getByTestId('manual-edit-mode-toggle') as HTMLButtonElement).disabled).toBe(true);
    view.rerender(viewer('confirm'));
    await waitFor(() => expect(new URL((screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement).src).searchParams.get('od-state')).toBe('confirm'));
    const currentFrame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
    act(() => window.dispatchEvent(new MessageEvent('message', { source: currentFrame.contentWindow, data: ready })));
    expect((screen.getByTestId('manual-edit-mode-toggle') as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not rewrite runtime text on Save and rejects a stale named source before a content write', async () => {
    let persisted = source; const writes: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.split('?')[0]?.endsWith('/files') && init?.method === 'POST') { writes.push(JSON.parse(String(init.body))); return json({ file }); }
      if (url.includes('/text-preview/')) return json({ text: persisted, truncated: false, poweredPreview: { required: false } });
      if (url.includes('/raw/page.html')) return new Response(persisted);
      if (url.includes('/preview-url')) return json({ url: '/api/projects/p/preview/opaque-scope/page.html', file: file.name, expiresAt: Date.now() + 3_600_000 });
      if (url.split('?')[0]?.endsWith('/files')) return json({ files: [file] });
      return json({ versions: [], deployments: [] });
    }));
    render(viewer('drawer'));
    const frame = await screen.findByTestId('artifact-preview-frame') as HTMLIFrameElement;
    await waitFor(() => expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer'));
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { type: 'od:url-selection-bridge-ready', href: frame.src, editBridge: true } })));
    fireEvent.click(screen.getByTestId('manual-edit-mode-toggle'));
    await waitFor(() => expect(screen.getByTestId('manual-edit-mode-toggle').getAttribute('aria-pressed')).toBe('true'));
    const target: ManualEditTarget = { id: 'path-0', kind: 'container', label: 'Page / drawer', tagName: 'h1', className: '', text: 'Page / drawer', rect: { x: 20, y: 20, width: 200, height: 50 }, fields: { text: 'Page / drawer' }, attributes: {}, styles: emptyManualEditStyles(), isLayoutContainer: false, runtimeTextOwned: true, outerHtml: '<h1>Page / drawer</h1>' };
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { type: 'od-edit-select', target } })));
    await screen.findByRole('note');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(screen.queryByRole('note')).toBeNull());
    expect(writes).toEqual([]);
    const textTarget = { ...target, kind: 'text', runtimeTextOwned: false, fields: { text: 'Page' }, text: 'Page', outerHtml: '<h1>Page</h1>' };
    const currentFrame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
    act(() => window.dispatchEvent(new MessageEvent('message', { source: currentFrame.contentWindow, data: { type: 'od-edit-select', target: textTarget } })));
    const textarea = await waitFor(() => { const input = document.querySelector('.manual-edit-content-inspector textarea'); if (!input) throw new Error('Text content field pending'); return input; });
    fireEvent.change(textarea, { target: { value: 'My draft' } });
    persisted = '<!doctype html><html><body><h1>Changed outside editor</h1></body></html>';
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(document.body.textContent).toContain('The file changed outside manual edit mode'));
    expect(writes).toEqual([]);
    const savedFrame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
    expect(new URL(savedFrame.src).searchParams.get('od-state')).toBe('drawer');
    expect(savedFrame.dataset.odRenderMode).toBe('url-load');
  });

  it('edits a ready named URL document without switching its state to srcdoc', async () => {
    const view = render(viewer('drawer'));
    const frame = await screen.findByTestId('artifact-preview-frame') as HTMLIFrameElement;
    await waitFor(() => expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer'));
    expect(new URL(frame.src).searchParams.getAll('odPreviewBridge')).toContain('edit');
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { type: 'od:url-selection-bridge-ready', href: frame.src, editBridge: true } })));
    const edit = screen.getByTestId('manual-edit-mode-toggle') as HTMLButtonElement;
    await waitFor(() => expect(edit.disabled).toBe(false));
    fireEvent.click(edit);
    await waitFor(() => expect(edit.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByTestId('artifact-preview-frame')).toBe(frame);
    expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer');
    expect(view.container.querySelector('iframe[data-od-render-mode="srcdoc"]')).toBeNull();
  });

  it('preserves a clicked same-file named state and reports its canonical observed tuple', async () => {
    const onObservedNavigation = vi.fn(); const onOpenFileReplacing = vi.fn();
    render(viewer('drawer', { onObservedNavigation, onOpenFileReplacing }));
    const frame = await screen.findByTestId('artifact-preview-frame') as HTMLIFrameElement;
    await waitFor(() => expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer'));
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { type: 'od:preview-open-file', fileName: file.name, search: '?od-state=confirm&token=transient', hash: '#section' } })));
    expect(onObservedNavigation).toHaveBeenCalledWith({ from: ref('drawer'), to: ref('confirm'), provenance: 'observed' });
    expect(onOpenFileReplacing).not.toHaveBeenCalled();
  });

  it('ignores foreign or inactive iframe clicks and invalid named states without falling back to default', async () => {
    const onObservedNavigation = vi.fn(); const onOpenFileReplacing = vi.fn();
    const view = render(viewer('drawer', { onObservedNavigation, onOpenFileReplacing }));
    const frame = await screen.findByTestId('artifact-preview-frame') as HTMLIFrameElement;
    await waitFor(() => expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer'));
    const data = { type: 'od:preview-open-file', fileName: file.name, search: '?od-state=confirm' };
    act(() => window.dispatchEvent(new MessageEvent('message', { source: window, data })));
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { ...data, search: '?od-state=bad%2Fstate' } })));
    view.rerender(viewer('drawer', { onObservedNavigation, onOpenFileReplacing, workspaceActive: false }));
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })));
    expect(onObservedNavigation).not.toHaveBeenCalled(); expect(onOpenFileReplacing).not.toHaveBeenCalled();
  });

  it('opens a named state through authorized URL transport at its exact viewport', async () => {
    const view = render(viewer('drawer-open'));
    const frame = await screen.findByTestId('artifact-preview-frame') as HTMLIFrameElement;
    await waitFor(() => expect(frame.dataset.odRenderMode).toBe('url-load'));
    expect(new URL(frame.src).searchParams.get('od-state')).toBe('drawer-open');
    expect(view.container.querySelector('iframe[data-od-render-mode="srcdoc"]')).toBeNull();
    expect(screen.getByTestId('prototype-state-viewport').textContent).toContain('1280 × 800');
    const canvas = screen.getByTestId('comment-preview-layout');
    expect(canvas.style.getPropertyValue('--preview-viewport-width')).toBe('1280px');
    expect(canvas.style.getPropertyValue('--preview-viewport-height')).toBe('800px');
    expect((screen.getByTestId('manual-edit-mode-toggle') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('prototype-state-preview-only').textContent).toContain('Named state');
  });

  it('does not silently execute the default srcdoc when URL transport is unavailable', async () => {
    window.history.replaceState(null, '', '/?forceInline=1');
    const view = render(viewer('drawer'));
    expect((await screen.findByTestId('prototype-state-transport-blocked')).textContent).toContain('authorized URL');
    expect(view.container.querySelector('iframe[data-od-render-mode="srcdoc"]')).toBeNull();
    expect(view.container.querySelector('iframe[data-od-active="true"]')).toBeNull();
  });

  it('changes the state query and viewport identity when the same file opens another state', async () => {
    const view = render(viewer('drawer'));
    await waitFor(() => expect(new URL((screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement).src).searchParams.get('od-state')).toBe('drawer'));
    view.rerender(viewer('confirm'));
    await waitFor(() => expect(new URL((screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement).src).searchParams.get('od-state')).toBe('confirm'));
    expect(view.container.querySelector('iframe[data-od-render-mode="srcdoc"]')).toBeNull();
  });

  it('keeps the default state editable and omits the named state query', async () => {
    render(viewer(null));
    const frame = await screen.findByTestId('artifact-preview-frame') as HTMLIFrameElement;
    await waitFor(() => expect(frame.dataset.odRenderMode).toBe('url-load'));
    expect(new URL(frame.src).searchParams.has('od-state')).toBe(false);
    expect((screen.getByTestId('manual-edit-mode-toggle') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('prototype-state-preview-only')).toBeNull();
  });
});
